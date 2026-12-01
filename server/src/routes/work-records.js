import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canOperate } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { clampLimit } from '../lib/pagination.js';
import { sortSlots, nodePath } from '../services/fta-dna.js';
import { computeIsolateDue } from '../services/isolate.js';
import { normalizeDateValue } from '../lib/date-normalize.js';

// 阶段N（操作员工作流）B2：批量补录工作记录。
// 一次提交把同一操作（转板/活化/转管/淘汰…）落到多株菌株上：写 work_record + 每株一条 subculture_event；
// - discard（淘汰/丢弃）：置菌株状态为「污染淘汰」（或指定失活/移出）、释放其在存冻存管孔位，不刷新最近活化日期；
// - 其余操作：仅当 op_date >= 原 last_activation_date 时推进时钟（补录历史不倒退时钟）；
// - op_type='tube' 且给了 box_id 时按 A1, A2, ..., A10 自然孔位序占用空闲孔位放管，并回填 new_tube_id。
const uuid = () => crypto.randomUUID();
const DISCARD_STATUSES = new Set(['污染淘汰', '失活', '移出']);
// 业务“今天”取本地时钟（toISOString 是 UTC，北京时间 0–8 点会默认到昨天）
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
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
    for (const id of ids) {
      if (!get('SELECT id FROM isolate WHERE id=?', [id])) return reply.status(400).send({ error: `菌株不存在：${id}` });
    }

    // 存储分域守卫：转管入盒的盒必须在菌域（isolate）——FTA DNA 域的盒不收菌株冻存管。
    if (opType === 'tube' && d.box_id) {
      const boxDomain = (get('SELECT domain FROM storage_node WHERE id=?', [d.box_id]) || {}).domain || 'isolate';
      if (boxDomain !== 'isolate') return reply.status(400).send({ error: '该盒在 FTA DNA 域。菌株与 FTA DNA 分开存放，请选择菌域的冻存盒' });
    }

    const opDateRaw = d.op_date || todayISO();
    const opDate = normalizeDateValue(opDateRaw);
    if (!opDate) return reply.status(400).send({ error: '操作日期格式须为 YYYY-MM-DD' });
    const discardStatus = DISCARD_STATUSES.has(d.discard_status) ? d.discard_status : '污染淘汰';
    const operator = req.user.display_name || req.user.username;
    const wrId = uuid();
    let tubesPlaced = 0;
    let tubesReleased = 0;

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
          const rel = tRun("UPDATE tube SET status='移出' WHERE isolate_id=? AND status='在存'", [id]);
          tubesReleased += rel.changes || 0;
        } else {
          // 仅推进不倒退：补录历史记录不会把最近活化日期覆盖成更早的日期
          tRun("UPDATE isolate SET last_activation_date=? WHERE id=? AND (last_activation_date IS NULL OR last_activation_date='' OR last_activation_date <= ?)", [opDate, id, opDate]);
        }
      }
    });

    writeAudit({ table: 'work_record', recordId: wrId, action: 'CREATE', req,
      after: { op_type: opType, op_date: opDate, count: ids.length, tubesPlaced, tubesReleased } });
    return { id: wrId, count: ids.length, tubesPlaced, tubesReleased };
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

  // 操作员「今日待办」聚合接口：把到期/逾期冻存管、未闭环转板/活化、未解决异常巡检汇总给工作台，附库位路径。
  fastify.get('/api/operator/todo', { preHandler: [authMiddleware] }, async () => {
    const today = todayISO();
    const active = all("SELECT id, isolate_no, last_activation_date FROM isolate WHERE status IS NULL OR status='在保'");
    const latestTubeByIso = new Map();
    for (const t of all("SELECT isolate_id, medium, storage_node_id, filled_date FROM tube WHERE status='在存' ORDER BY filled_date DESC, created_at DESC")) {
      if (!latestTubeByIso.has(t.isolate_id)) latestTubeByIso.set(t.isolate_id, t);
    }
    const pathCache = new Map();
    const locOf = (nid) => {
      if (!nid) return null;
      if (!pathCache.has(nid)) pathCache.set(nid, nodePath(nid).path || null);
      return pathCache.get(nid);
    };

    const overdue = [], due_soon = [];
    for (const iso of active) {
      const t = latestTubeByIso.get(iso.id);
      const d = computeIsolateDue(iso.last_activation_date, t?.medium, today);
      if (!d.due_date || !(d.overdue || d.due_soon)) continue;
      const item = {
        isolate_id: iso.id, isolate_no: iso.isolate_no, medium: t?.medium || 'water',
        location: locOf(t?.storage_node_id), last_activation_date: iso.last_activation_date,
        due_date: d.due_date, days_left: d.days_left,
      };
      if (d.overdue) overdue.push(item);
      else due_soon.push(item);
    }
    overdue.sort((a, b) => (a.days_left ?? 0) - (b.days_left ?? 0));
    due_soon.sort((a, b) => (a.days_left ?? 0) - (b.days_left ?? 0));

    const open_inspections = all(
      `SELECT i.id, i.isolate_id, i.isolate_no, i.inspect_date, i.category, i.issue, i.note, i.operator,
              (SELECT title_zh FROM code_value WHERE group_code='inspect_issue' AND code=i.issue) AS issue_zh
         FROM inspection i WHERE i.status='open' ORDER BY i.inspect_date DESC, i.created_at DESC LIMIT 50`,
    ).map((r) => ({ ...r, location: locOf(latestTubeByIso.get(r.isolate_id)?.storage_node_id) }));

    const pending_plate = [], pending_activate = [];
    const plateCfg = get("SELECT days FROM threshold_rule WHERE key='plate.check' AND enabled=1");
    const actCfg = get("SELECT days FROM threshold_rule WHERE key='activate.to_tube' AND enabled=1");
    for (const iso of active) {
      if (plateCfg?.days > 0) {
        const ev = get("SELECT activation_date FROM subculture_event WHERE isolate_id=? AND kind='plate' AND activation_date IS NOT NULL ORDER BY activation_date DESC, created_at DESC LIMIT 1", [iso.id]);
        const d0 = normalizeDateValue(ev?.activation_date);
        if (d0) {
          const closed = get('SELECT 1 FROM inspection WHERE isolate_id=? AND inspect_date >= ? LIMIT 1', [iso.id, d0])
            || get("SELECT 1 FROM subculture_event WHERE isolate_id=? AND kind='tube' AND activation_date >= ? LIMIT 1", [iso.id, d0]);
          if (!closed) {
            const daysSince = Math.floor((new Date(today) - new Date(d0)) / 86400000);
            if (daysSince > plateCfg.days) {
              pending_plate.push({ isolate_id: iso.id, isolate_no: iso.isolate_no, event_date: d0, days_since: daysSince, threshold_days: plateCfg.days, location: locOf(latestTubeByIso.get(iso.id)?.storage_node_id) });
            }
          }
        }
      }
      if (actCfg?.days > 0) {
        const ev = get("SELECT activation_date FROM subculture_event WHERE isolate_id=? AND kind='activate' AND activation_date IS NOT NULL ORDER BY activation_date DESC, created_at DESC LIMIT 1", [iso.id]);
        const d0 = normalizeDateValue(ev?.activation_date);
        if (d0) {
          const closed = get("SELECT 1 FROM subculture_event WHERE isolate_id=? AND kind='tube' AND activation_date >= ? LIMIT 1", [iso.id, d0])
            || get('SELECT 1 FROM tube WHERE isolate_id=? AND filled_date >= ? LIMIT 1', [iso.id, d0]);
          if (!closed) {
            const daysSince = Math.floor((new Date(today) - new Date(d0)) / 86400000);
            if (daysSince > actCfg.days) {
              pending_activate.push({ isolate_id: iso.id, isolate_no: iso.isolate_no, event_date: d0, days_since: daysSince, threshold_days: actCfg.days, location: locOf(latestTubeByIso.get(iso.id)?.storage_node_id) });
            }
          }
        }
      }
    }

    return {
      date: today,
      counts: {
        overdue: overdue.length,
        due_soon: due_soon.length,
        open_inspections: open_inspections.length,
        pending_plate: pending_plate.length,
        pending_activate: pending_activate.length,
      },
      overdue: overdue.slice(0, 50),
      due_soon: due_soon.slice(0, 50),
      open_inspections,
      pending_plate: pending_plate.slice(0, 50),
      pending_activate: pending_activate.slice(0, 50),
    };
  });
}
