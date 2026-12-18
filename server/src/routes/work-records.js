import crypto from 'crypto';
import { all, get, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canOperate } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { clampLimit } from '../lib/pagination.js';
import { sortSlots } from '../services/fta-dna.js';
import { computeIsolateDue, mayRestoreIsolateStatus, mayApplyDiscardStatus, mayApplyNormalOperation, setIsolateStatus } from '../services/isolate.js';
import { normalizeDateValue } from '../lib/date-normalize.js';
import { ACTIVE_ISOLATE_SQL, buildTubeLocationLookup, collectTodos, localTodayISO } from '../services/todos.js';

// 阶段N（操作员工作流）B2：批量补录工作记录。
// 一次提交把同一操作（转板/活化/转管/状态留痕…）落到多株菌株上：写 work_record + 每株一条 subculture_event；
// - discard（停保/状态标记，绝不删除任何数据）：更新菌株状态（长势不良/失活/丢失/污染停保/污染淘汰/移出）；
//   仅当非「长势不良」时才将在存冻存管标为「移出」以腾出物理孔位（旧管记录保留留痕），不刷新活化日期；
// - 其余操作（活化/转板/转冻存管/转接培养基）：推进时钟不倒退；若原菌株曾失活/丢失/污染停保/移出
//   （如从原保存单位重新引回），自动恢复为「在保」；长势不良菌株在成功转冻存管时自动恢复「在保」。
//   P1-04：补录业务日期早于（或等于）最近一次停保日期的作业时，只留历史事件、不恢复状态，避免旧账覆盖当前状态。
//   P1-04 镜像（业务拍板 2A）：补录的停保日期若严格早于之后已有的作业事件，只留历史事件，不改当前状态、不移出在存管。
const uuid = () => crypto.randomUUID();
const DISCARD_STATUSES = new Set(['长势不良', '失活', '丢失', '污染停保', '污染淘汰', '移出']);
const STOPPED_STATUSES = new Set(['失活', '丢失', '污染停保', '污染淘汰', '移出']);
const todayISO = localTodayISO;
function like(v) { return `%${String(v ?? '')}%`; }

export default async function workRecordsRoutes(fastify) {
  fastify.post('/api/work-records', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const d = req.body || {};
    // v1.30.9（S4）：可选幂等键 client_request_id（1–128 字符字符串）。不传时行为与旧版完全一致。
    let clientRequestId = null;
    if (d.client_request_id !== undefined && d.client_request_id !== null) {
      if (typeof d.client_request_id !== 'string') return reply.status(400).send({ error: 'client_request_id 必须为 1–128 个字符的字符串' });
      const trimmed = d.client_request_id.trim();
      if (!trimmed || trimmed.length > 128) return reply.status(400).send({ error: 'client_request_id 必须为 1–128 个字符的字符串' });
      clientRequestId = trimmed;
    }
    const opType = String(d.op_type || '').trim();
    if (!opType) return reply.status(400).send({ error: '缺少 op_type' });
    if (!get('SELECT code FROM code_value WHERE group_code=? AND code=?', ['op_type', opType]))
      return reply.status(400).send({ error: '无效的 op_type' });

    const ids = Array.isArray(d.isolate_ids) ? [...new Set(d.isolate_ids.filter((x) => typeof x === 'string' && x))] : [];
    if (!ids.length) return reply.status(400).send({ error: 'isolate_ids 不能为空' });
    const isoById = new Map();
    for (const id of ids) {
      const row = get('SELECT id, isolate_no, status, last_activation_date FROM isolate WHERE id=?', [id]);
      if (!row) return reply.status(400).send({ error: `菌株不存在：${id}` });
      isoById.set(id, row);
    }

    // 存储分域与节点合法性守卫：转管指定盒时必须真实存在、节点类型为 box 且属于菌株域（isolate）。
    const wantBox = opType === 'tube' && Boolean(String(d.box_id || '').trim());
    const boxId = wantBox ? String(d.box_id).trim() : null;
    if (wantBox) {
      const box = get('SELECT id, kind, domain, name FROM storage_node WHERE id=?', [boxId]);
      if (!box) return reply.status(400).send({ error: '指定的冻存盒不存在，请刷新存储列表后重试' });
      if (box.kind !== 'box') return reply.status(400).send({ error: '只能选择冻存盒（不能选择设备或层）' });
      if ((box.domain || 'isolate') !== 'isolate') return reply.status(400).send({ error: '该盒在 FTA DNA 域。菌株与 FTA DNA 分开存放，请选择菌域的冻存盒' });
    }

    const opDateRaw = d.op_date || todayISO();
    const opDate = normalizeDateValue(opDateRaw);
    if (!opDate) return reply.status(400).send({ error: '操作日期格式须为 YYYY-MM-DD' });
    const discardStatus = DISCARD_STATUSES.has(d.discard_status) ? d.discard_status : '污染停保';
    const operator = req.user.display_name || req.user.username;

    // 校验全部通过后才查幂等缓存：400 校验失败不占键；命中缓存直接回放首次响应（不写记录、不写审计）。
    if (clientRequestId) {
      const cached = get('SELECT status, response_json FROM work_record_dedupe WHERE user_id=? AND request_id=?', [req.user.id, clientRequestId]);
      if (cached) return reply.status(cached.status).send(JSON.parse(cached.response_json));
    }

    const wrId = uuid();
    let tubesPlaced = 0;
    let tubesReleased = 0;
    let statusRestored = 0;
    let statusRestoreSkipped = 0;
    let discardSkipped = 0;
    let historyOnlyCount = 0;
    const placed = [];
    const unplaced = [];
    let boxFull = false;
    let validationError = null;
    const buildProcessedIds = () => ids.filter((id) => !unplaced.some((u) => u.id === id));
    const buildBoxFullBody = () => ({
      error: `该冻存盒已满（剩余 0 个空孔）：${unplaced.length} 株未能入库，请更换有空位的冻存盒后重试` +
        (historyOnlyCount > 0 ? `；另有 ${historyOnlyCount} 条历史补录已正常留痕（不占孔位）` : ''),
      count: historyOnlyCount,
      requested: ids.length,
      tubesPlaced,
      tubesReleased,
      statusRestored,
      statusRestoreSkipped,
      discardSkipped,
      historyOnlyCount,
      placed,
      unplaced,
      processedIds: buildProcessedIds(),
    });
    const buildOkBody = () => ({
      id: wrId,
      count: ids.length - unplaced.length,
      requested: ids.length,
      tubesPlaced,
      tubesReleased,
      statusRestored,
      statusRestoreSkipped,
      discardSkipped,
      historyOnlyCount,
      placed,
      unplaced,
      processedIds: buildProcessedIds(),
    });

    // v1.30.2（事务化）：补录守卫的「读-判-写」整体放在同一事务里——事务内重读菌株状态，
    // 判定与库存写入对同一份最新数据生效，消除并发下的 TOCTOU 窗口。
    // v1.29.2 补录守卫：先判定「本次作业是否只算历史」（applied=0），再落任何库存/状态/时钟。
    // - 停保：业务日期早于当前状态生效日期（及之后已有最晚作业）→ 只留历史，不改状态、不移出管；
    // - 停保/长势不良菌株的其他作业：恢复守卫判定为「补录太早」→ 只留历史（严格晚于才恢复）；
    // - v1.30.2（P1-04B）在保菌株：补录业务日期早于最新已生效事件 → 只留历史，
    //   不写「在存」管（不占孔）、不推时钟、不关待办；同日多笔作业正常生效（>=）。
    tx(({ run: tRun, get: tGet, all: tAll }) => {
      const isoTx = new Map();
      for (const id of ids) {
        const row = tGet('SELECT id, isolate_no, status, last_activation_date FROM isolate WHERE id=?', [id]);
        if (!row) { validationError = `菌株不存在：${id}`; return; }
        isoTx.set(id, row);
      }
      const historyOnly = new Set();
      for (const id of ids) {
        const curStatus = String(isoTx.get(id)?.status || '在保');
        if (opType === 'discard') {
          if (!mayApplyDiscardStatus(id, opDate)) historyOnly.add(id);
        } else if (STOPPED_STATUSES.has(curStatus) || (curStatus === '长势不良' && opType === 'tube')) {
          if (!mayRestoreIsolateStatus(id, opDate)) historyOnly.add(id);
        } else if (!mayApplyNormalOperation(id, opDate)) {
          historyOnly.add(id);
        }
      }
      historyOnlyCount = historyOnly.size;

      // 转管且指定盒：在事务内按 A1, A2, ..., A10 自然序取空闲孔位，避免并发抢孔。
      // v1.29.2：历史补录（applied=0）不占孔——只有真正生效的转管才分配孔位。
      let freeSlots = [];
      const activeIds = [];
      const slotById = new Map();
      if (wantBox) {
        freeSlots = sortSlots(tAll(
          "SELECT s.id, s.name FROM storage_node s WHERE s.parent_id=? AND s.kind='slot' " +
          "AND NOT EXISTS (SELECT 1 FROM tube t WHERE t.storage_node_id=s.id AND t.status='在存')",
          [boxId],
        ));
        const needSlot = ids.filter((id) => !historyOnly.has(id));
        if (freeSlots.length === 0 && needSlot.length > 0) {
          // v1.30.2（P2-08）：整盒已满时，纯历史补录项照常留痕（不占孔），
          // 只把需要落槽的菌株列入未入库，不再整批连带拒收历史项。
          boxFull = true;
          for (const id of ids) {
            if (historyOnly.has(id)) { activeIds.push(id); continue; }
            unplaced.push({ id, isolate_no: isoTx.get(id)?.isolate_no || id });
          }
        } else {
          // 允许部分放入：只为实际落槽的菌株分配孔位；历史补录照记事件但不占孔；
          // 未放下的原样保留待换盒续提交。
          let slotCursor = 0;
          for (const id of ids) {
            if (historyOnly.has(id)) { activeIds.push(id); continue; }
            if (slotCursor < freeSlots.length) {
              activeIds.push(id);
              slotById.set(id, freeSlots[slotCursor++]);
            } else {
              unplaced.push({ id, isolate_no: isoTx.get(id)?.isolate_no || id });
            }
          }
        }
      } else {
        activeIds.push(...ids);
      }

      if (activeIds.length) {
        tRun('INSERT INTO work_record (id,user_id,operator,op_date,op_type,count,isolate_ids_json,note) VALUES (?,?,?,?,?,?,?,?)',
          [wrId, req.user.id, operator, opDate, opType, activeIds.length, JSON.stringify(activeIds), d.note || null]);
      }

      for (const id of activeIds) {
        const iso = isoTx.get(id);
        const curStatus = String(iso?.status || '在保');
        const isHistory = historyOnly.has(id);
        const applied = isHistory ? 0 : 1;
        let newTubeId = null;
        const slot = slotById.get(id) || null;
        if (opType === 'tube') {
          if (slot) {
            newTubeId = uuid();
            tRun('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES (?,?,?,?,?,?)',
              [newTubeId, id, slot.id, d.medium || 'water', opDate, '在存']);
            tubesPlaced++;
            placed.push({ id, isolate_no: iso?.isolate_no || id, tube_id: newTubeId, slot_name: slot.name });
          } else if (isHistory) {
            // 历史补录的转管：管记录保留留痕，但标「移出」且不占孔位（当前库存以现状为准）
            newTubeId = uuid();
            tRun('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES (?,?,?,?,?,?)',
              [newTubeId, id, null, d.medium || 'water', opDate, '移出']);
          }
        }
        tRun('INSERT INTO subculture_event (id,isolate_id,operator,activation_date,return_date,result,new_tube_id,medium,kind,work_record_id,note,created_by,applied,business_date,business_date_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [uuid(), id, operator, opDate, opType === 'tube' ? opDate : null, null, newTubeId, d.medium || null, opType, wrId, d.note || null, req.user.id, applied, opDate, 'op_date']);
        if (opType === 'discard') {
          if (!isHistory) {
            setIsolateStatus(tRun, id, discardStatus, opDate);
            if (discardStatus !== '长势不良') {
              const rel = tRun("UPDATE tube SET status='移出' WHERE isolate_id=? AND status='在存'", [id]);
              tubesReleased += rel.changes || 0;
            }
          } else {
            discardSkipped++;
          }
        } else if (isHistory) {
          statusRestoreSkipped++;
        } else {
          // 仅推进不倒退：先归一化存量日期再比较，避免混合格式（2026/11/20 vs 2026-11-30）误判。
          const prevClock = normalizeDateValue(iso?.last_activation_date);
          if (!prevClock || opDate >= prevClock) {
            tRun('UPDATE isolate SET last_activation_date=? WHERE id=?', [opDate, id]);
          }
          if (STOPPED_STATUSES.has(curStatus) || (curStatus === '长势不良' && opType === 'tube')) {
            setIsolateStatus(tRun, id, '在保', opDate);
            statusRestored++;
          }
        }
      }
      // 同一事务写入幂等缓存：业务落库与缓存同生共死（回滚则键不被占用）。
      if (!validationError && clientRequestId) {
        const status = boxFull ? 409 : 200;
        const body = boxFull ? buildBoxFullBody() : buildOkBody();
        tRun('INSERT OR IGNORE INTO work_record_dedupe (user_id, request_id, status, response_json) VALUES (?,?,?,?)',
          [req.user.id, clientRequestId, status, JSON.stringify(body)]);
      }
    });

    // 事务内重读发现菌株不存在（TOCTOU 兜底）：整批 400，未写任何记录。
    if (validationError) return reply.status(400).send({ error: validationError });

    if (boxFull) {
      // v1.30.2（P2-08）：满盒不再「零写入」——历史补录项已在事务内留痕（不占孔），
      // 只有需要落槽的菌株被拒。审计照写（partial: true），响应带 processedIds 供前端移除已处理项。
      writeAudit({ table: 'work_record', recordId: wrId, action: 'CREATE', req,
        after: { op_type: opType, op_date: opDate, count: historyOnlyCount, requested: ids.length, partial: true, boxFull: true, tubesPlaced, tubesReleased, statusRestored, statusRestoreSkipped, discardSkipped, historyOnlyCount, unplacedCount: unplaced.length } });
      return reply.status(409).send(buildBoxFullBody());
    }

    const processedCount = ids.length - unplaced.length;
    writeAudit({ table: 'work_record', recordId: wrId, action: 'CREATE', req,
      after: { op_type: opType, op_date: opDate, count: processedCount, requested: ids.length, tubesPlaced, tubesReleased, statusRestored, statusRestoreSkipped, discardSkipped, historyOnlyCount, unplacedCount: unplaced.length } });
    return buildOkBody();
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
