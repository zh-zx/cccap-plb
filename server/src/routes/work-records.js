import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canOperate } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { clampLimit } from '../lib/pagination.js';
import { sortSlots } from '../services/fta-dna.js';
import { computeIsolateDue } from '../services/isolate.js';
import { normalizeDateValue } from '../lib/date-normalize.js';
import { ACTIVE_ISOLATE_SQL, buildTubeLocationLookup, collectTodos, localTodayISO } from '../services/todos.js';

// 阶段N（操作员工作流）B2：批量补录工作记录。
// 一次提交把同一操作（转板/活化/转管/状态留痕…）落到多株菌株上：写 work_record + 每株一条 subculture_event；
// - discard（停保/状态标记，绝不删除任何数据）：更新菌株状态（长势不良/失活/丢失/污染停保/污染淘汰/移出）；
//   仅当非「长势不良」时才将在存冻存管标为「移出」以腾出物理孔位（旧管记录保留留痕），不刷新活化日期；
// - 其余操作（活化/转板/转冻存管/转接培养基）：推进时钟不倒退；若原菌株曾失活/丢失/污染停保/移出
//   （如从原保存单位重新引回），自动恢复为「在保」；长势不良菌株在成功转冻存管时自动恢复「在保」。
const uuid = () => crypto.randomUUID();
const DISCARD_STATUSES = new Set(['长势不良', '失活', '丢失', '污染停保', '污染淘汰', '移出']);
const STOPPED_STATUSES = new Set(['失活', '丢失', '污染停保', '污染淘汰', '移出']);
const todayISO = localTodayISO;
function like(v) { return `%${String(v ?? '')}%`; }

export default async function workRecordsRoutes(fastify) {
  fastify.post('/api/work-records', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const d = req.body || {};
    const opType = String(d.op_type || '').trim();
    if (!opType) return reply.status(400).send({ error: '缺少 op_type' });
    if (!get('SELECT code FROM code_value WHERE group_code=? AND code=?', ['op_type', opType]))
      return reply.status(400).send({ error: '无效的 op_type' });

    const ids = Array.isArray(d.isolate_ids) ? [...new Set(d.isolate_ids.filter((x) => typeof x === 'string' && x))] : [];
    if (!ids.length) return reply.status(400).send({ error: 'isolate_ids 不能为空' });
    const isoById = new Map();
    for (const id of ids) {
      const row = get('SELECT id, status FROM isolate WHERE id=?', [id]);
      if (!row) return reply.status(400).send({ error: `菌株不存在：${id}` });
      isoById.set(id, row);
    }

    // 存储分域守卫：转管入盒的盒必须在菌域（isolate）——FTA DNA 域的盒不收菌株冻存管。
    if (opType === 'tube' && d.box_id) {
      const boxDomain = (get('SELECT domain FROM storage_node WHERE id=?', [d.box_id]) || {}).domain || 'isolate';
      if (boxDomain !== 'isolate') return reply.status(400).send({ error: '该盒在 FTA DNA 域。菌株与 FTA DNA 分开存放，请选择菌域的冻存盒' });
    }

    const opDateRaw = d.op_date || todayISO();
    const opDate = normalizeDateValue(opDateRaw);
    if (!opDate) return reply.status(400).send({ error: '操作日期格式须为 YYYY-MM-DD' });
    const discardStatus = DISCARD_STATUSES.has(d.discard_status) ? d.discard_status : '污染停保';
    const operator = req.user.display_name || req.user.username;
    const wrId = uuid();
    let tubesPlaced = 0;
    let tubesReleased = 0;
    let statusRestored = 0;

    tx(({ run: tRun, all: tAll }) => {
      tRun('INSERT INTO work_record (id,user_id,operator,op_date,op_type,count,isolate_ids_json,note) VALUES (?,?,?,?,?,?,?,?)',
        [wrId, req.user.id, operator, opDate, opType, ids.length, JSON.stringify(ids), d.note || null]);

      // 转管且指定盒：先按 A1, A2, ..., A10 自然序取空闲孔位
      let freeSlots = [];
      if (opType === 'tube' && d.box_id) {
        freeSlots = sortSlots(tAll(
          "SELECT s.id, s.name FROM storage_node s WHERE s.parent_id=? AND s.kind='slot' " +
          "AND NOT EXISTS (SELECT 1 FROM tube t WHERE t.storage_node_id=s.id AND t.status='在存')",
          [d.box_id],
        ));
      }

      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const curStatus = String(isoById.get(id)?.status || '在保');
        let newTubeId = null;
        if (opType === 'tube' && i < freeSlots.length) {
          newTubeId = uuid();
          tRun('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES (?,?,?,?,?,?)',
            [newTubeId, id, freeSlots[i].id, d.medium || 'water', opDate, '在存']);
          tubesPlaced++;
        }
        tRun('INSERT INTO subculture_event (id,isolate_id,operator,activation_date,return_date,result,new_tube_id,medium,kind,work_record_id,note,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          [uuid(), id, operator, opDate, opType === 'tube' ? opDate : null, null, newTubeId, d.medium || null, opType, wrId, d.note || null, req.user.id]);
        if (opType === 'discard') {
          tRun('UPDATE isolate SET status=? WHERE id=?', [discardStatus, id]);
          if (discardStatus !== '长势不良') {
            const rel = tRun("UPDATE tube SET status='移出' WHERE isolate_id=? AND status='在存'", [id]);
            tubesReleased += rel.changes || 0;
          }
        } else {
          // 仅推进不倒退：补录历史记录不会把最近活化日期覆盖成更早的日期
          tRun("UPDATE isolate SET last_activation_date=? WHERE id=? AND (last_activation_date IS NULL OR last_activation_date='' OR last_activation_date <= ?)", [opDate, id, opDate]);
          // 全周期闭环：曾失活/丢失/停保菌株重新引回后录活化/转板/转管自动恢复「在保」；长势不良菌株转冻存管成功恢复「在保」
          if (STOPPED_STATUSES.has(curStatus) || (curStatus === '长势不良' && opType === 'tube')) {
            tRun("UPDATE isolate SET status='在保' WHERE id=?", [id]);
            statusRestored++;
          }
        }
      }
    });

    writeAudit({ table: 'work_record', recordId: wrId, action: 'CREATE', req,
      after: { op_type: opType, op_date: opDate, count: ids.length, tubesPlaced, tubesReleased, statusRestored } });
    return { id: wrId, count: ids.length, tubesPlaced, tubesReleased, statusRestored };
  });

  fastify.get('/api/work-records', { preHandler: [authMiddleware] }, async (req) => {
    const { limit = 50, operator } = req.query || {};
    const lim = clampLimit(limit, 50, 500);
    const conds = [], params = [];
    // operator 角色仅见本人记录；admin/editor 可见全部，可选按操作人模糊过滤
    if (req.user.role === 'operator') { conds.push('user_id=?'); params.push(req.user.id); }
    else if (operator) { conds.push('operator LIKE ?'); params.push(like(operator)); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM work_record ${where} ORDER BY op_date DESC, created_at DESC LIMIT ?`, [...params, lim]) };
  });

  // 操作员「今日待办」聚合接口：与 /api/todos 复用同一套异常与传代窗口算法（保证首页与待办页数字完全一致），
  // 额外叠加冻存管到期/逾期列表并附带库位路径。
  fastify.get('/api/operator/todo', { preHandler: [authMiddleware] }, async () => {
    const today = todayISO();
    const lookup = buildTubeLocationLookup();
    const { latestTubeByIso, locOf } = lookup;
    const active = all(`SELECT id, isolate_no, status, last_activation_date FROM isolate WHERE ${ACTIVE_ISOLATE_SQL}`);

    const overdue = [], due_soon = [];
    for (const iso of active) {
      const t = latestTubeByIso.get(iso.id);
      const d = computeIsolateDue(iso.last_activation_date, t?.medium, today);
      if (!d.due_date || !(d.overdue || d.due_soon)) continue;
      const item = {
        isolate_id: iso.id, isolate_no: iso.isolate_no, isolate_status: iso.status || '在保',
        medium: t?.medium || 'water', location: locOf(t?.storage_node_id),
        last_activation_date: iso.last_activation_date, due_date: d.due_date, days_left: d.days_left,
      };
      if (d.overdue) overdue.push(item);
      else due_soon.push(item);
    }
    overdue.sort((a, b) => (a.days_left ?? 0) - (b.days_left ?? 0));
    due_soon.sort((a, b) => (a.days_left ?? 0) - (b.days_left ?? 0));

    const { anomalies, windows } = collectTodos({ today, lookup });
    const pending_plate = windows.filter(w => w.kind === 'plate');
    const pending_activate = windows.filter(w => w.kind === 'activate');

    return {
      date: today,
      counts: {
        overdue: overdue.length,
        due_soon: due_soon.length,
        open_inspections: anomalies.length,
        pending_plate: pending_plate.length,
        pending_activate: pending_activate.length,
      },
      overdue: overdue.slice(0, 50),
      due_soon: due_soon.slice(0, 50),
      open_inspections: anomalies.slice(0, 50),
      pending_plate: pending_plate.slice(0, 50),
      pending_activate: pending_activate.slice(0, 50),
    };
  });
}
