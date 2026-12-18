import crypto from 'crypto';
import { all, get, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { computeIsolateDue, mayRestoreIsolateStatus, mayApplyNormalOperation, setIsolateStatus } from '../services/isolate.js';
import { nodePath } from '../services/fta-dna.js';
import { localTodayISO } from '../services/todos.js';
import { clampLimit, clampOffset } from '../lib/pagination.js';
import { normalizeDateValue } from '../lib/date-normalize.js';

const uuid = () => crypto.randomUUID();
const ISOLATE_STATUSES = new Set(['在保', '长势不良', '失活', '丢失', '污染停保', '污染淘汰', '移出']);
const STOPPED_STATUSES = new Set(['失活', '丢失', '污染停保', '污染淘汰', '移出']);
function like(v) { return `%${String(v ?? '')}%`; }

export default async function isolatesRoutes(fastify) {
  fastify.get('/api/isolates', { preHandler: [authMiddleware] }, async (req) => {
    const { q, country, status, attention, limit = 50, offset = 0 } = req.query;
    const exact = req.query.exact === '1' || req.query.exact === 'true';
    const lim = clampLimit(limit, 50, 500);
    const off = clampOffset(offset);
    const conds = [], params = [];
    // v1.30.7：扫码精确优先——exact=1 时只按 isolate_no 完全相等（trim、不区分大小写）匹配；
    // 默认仍为原有的 isolate_no / region / source_org 模糊搜索，兼容台账搜索与既有调用方。
    if (q && exact) { conds.push('lower(trim(i.isolate_no)) = lower(?)'); params.push(String(q).trim()); }
    else if (q) { conds.push('(i.isolate_no LIKE ? OR i.region LIKE ? OR i.source_org LIKE ?)'); params.push(like(q), like(q), like(q)); }
    if (country) { conds.push('i.country=?'); params.push(country); }
    if (status && ISOLATE_STATUSES.has(status)) { conds.push("COALESCE(i.status,'在保')=?"); params.push(status); }
    if (attention === '1' || attention === 'true') {
      conds.push(
        "(COALESCE(i.status,'在保') IN ('长势不良','失活','丢失','污染停保','污染淘汰') " +
        "OR EXISTS (SELECT 1 FROM inspection ix WHERE ix.isolate_id=i.id AND ix.status='open') " +
        "OR (SELECT se.result FROM subculture_event se WHERE se.isolate_id=i.id ORDER BY COALESCE(se.activation_date,'') DESC, se.created_at DESC LIMIT 1)='未成功')",
      );
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    // 最新一次巡检状态（v1.20.10）：按业务日期取最新一条，状态/问题/日期随行返回，
    // 台账列表与卡片直接展示（正常=绿，异常=红），不用前端再拉详情。
    // v1.20.14 需求 1a：状态口径只认「冻存管检查」（category='tube'）——活化/转板巡检
    // 是作业过程检查，只留痕不改菌株状态；其异常统一进 /api/todos 让管理员知情。
    const inspCols = `(SELECT i2.status FROM inspection i2 WHERE i2.isolate_id=i.id AND i2.category='tube' ORDER BY i2.inspect_date DESC, i2.created_at DESC, i2.rowid DESC LIMIT 1) AS last_insp_status,
    (SELECT i2.issue FROM inspection i2 WHERE i2.isolate_id=i.id AND i2.category='tube' ORDER BY i2.inspect_date DESC, i2.created_at DESC, i2.rowid DESC LIMIT 1) AS last_insp_issue,
    (SELECT i2.inspect_date FROM inspection i2 WHERE i2.isolate_id=i.id AND i2.category='tube' ORDER BY i2.inspect_date DESC, i2.created_at DESC, i2.rowid DESC LIMIT 1) AS last_insp_date,
    (SELECT COUNT(*) FROM inspection i3 WHERE i3.isolate_id=i.id AND i3.status='open') AS open_insp_count`;
    return { rows: all(`SELECT i.*, ${inspCols} FROM isolate i ${where} ORDER BY i.isolate_no LIMIT ? OFFSET ?`, [...params, lim, off]),
      total: get(`SELECT COUNT(*) c FROM isolate i ${where}`, params).c };
  });
  fastify.get('/api/isolates/due', { preHandler: [authMiddleware] }, async () => {
    const latestTube = new Map();
    for (const t of all("SELECT isolate_id, medium FROM tube WHERE status='在存' ORDER BY filled_date DESC, created_at DESC")) {
      if (!latestTube.has(t.isolate_id)) latestTube.set(t.isolate_id, t);
    }
    const rows = all("SELECT * FROM isolate WHERE status IS NULL OR status='' OR status IN ('在保','长势不良')").map(r => {
      const cur = latestTube.get(r.id);
      const d = computeIsolateDue(r.last_activation_date, cur?.medium);
      return { ...r, due_date: d.due_date, overdue: d.overdue, due_soon: d.due_soon, days_left: d.days_left };
    }).filter(r => r.due_date && (r.overdue || r.due_soon)).sort((a, b) => (a.days_left ?? 0) - (b.days_left ?? 0));
    return { rows };
  });
  fastify.get('/api/isolates/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const iso = get('SELECT * FROM isolate WHERE id=?', [req.params.id]);
    if (!iso) return reply.status(404).send({ error: '未找到' });
    // 冻存管附完整存储路径（沿 storage_node 向上回溯，如 "冰箱 / 二层 / 盒A / C3"）
    const tubes = all('SELECT * FROM tube WHERE isolate_id=? ORDER BY filled_date DESC', [req.params.id])
      .map(t => ({ ...t, storage_path: t.storage_node_id ? nodePath(t.storage_node_id).path : null }));
    const events = all('SELECT * FROM subculture_event WHERE isolate_id=? ORDER BY activation_date DESC', [req.params.id]);
    // 巡检记录：未解决在前，再按登记时间倒序；issue 中文由字典联查带出
    const inspections = all(
      `SELECT i.id, i.inspect_date, i.category, i.issue, i.note, i.status, i.operator, i.created_at, i.batch_id,
        (SELECT title_zh FROM code_value WHERE group_code='inspect_issue' AND code=i.issue) AS issue_zh
       FROM inspection i WHERE i.isolate_id=?
       ORDER BY (i.status='open') DESC, i.created_at DESC, i.inspect_date DESC LIMIT 20`,
      [req.params.id]);
    const cur = tubes.find(t => t.status === '在存');
    const due = computeIsolateDue(iso.last_activation_date, cur?.medium);
    // 最近一次巡检（按业务日期最新，不看 open/resolved）：详情综述卡的「最近巡检」用；
    // inspections 数组是 open 优先排序，第一个不一定是时间上最新的，所以单独取。
    // v1.20.14：与列表口径一致，只认冻存管检查（category='tube'）。
    const lastInspection = get(
      `SELECT i.id, i.inspect_date, i.category, i.issue, i.note, i.status, i.operator, i.batch_id,
        (SELECT title_zh FROM code_value WHERE group_code='inspect_issue' AND code=i.issue) AS issue_zh
       FROM inspection i WHERE i.isolate_id=? AND i.category='tube'
       ORDER BY i.inspect_date DESC, i.created_at DESC, i.rowid DESC LIMIT 1`, [req.params.id]) || null;
    return { isolate: iso, tubes, events, due, inspections, lastInspection };
  });
  fastify.post('/api/isolates', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const d = req.body || {}; const id = uuid();
    const status = d.status && ISOLATE_STATUSES.has(d.status) ? d.status : '在保';
    let lastAct = d.last_activation_date || null;
    if (lastAct) {
      const norm = normalizeDateValue(lastAct);
      if (!norm) return reply.status(400).send({ error: '最近活化日期格式须为 YYYY-MM-DD' });
      lastAct = norm;
    }
    const srcSampleRaw = d.source_sample_id ? String(d.source_sample_id).trim() : null;
    let srcSampleId = null;
    if (srcSampleRaw) {
      const smp = get('SELECT id FROM fta_sample WHERE id=? OR sample_no=? LIMIT 1', [srcSampleRaw, srcSampleRaw]);
      if (!smp) return reply.status(400).send({ error: '关联的来源 FTA 样品不存在' });
      srcSampleId = smp.id;
    }
    // status_date：当前状态的生效业务日期。新建时以最近活化日期为准，没有则记为今天（本次录入即当前动作）。
    const statusDate = lastAct || localTodayISO();
    tx((h) => {
      if (srcSampleId) h.run('UPDATE isolate SET source_sample_id=NULL WHERE source_sample_id=?', [srcSampleId]);
      h.run('INSERT INTO isolate (id,isolate_no,isolation_year,country,region,host,source_sample_id,source_org,note,last_activation_date,status,status_date,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [id, d.isolate_no, d.isolation_year || null, d.country || null, d.region || null, d.host || null, srcSampleId, d.source_org || null, d.note || null, lastAct, status, statusDate, req.user.id]);
      if (srcSampleId) h.run("UPDATE fta_sample SET isolate_id=?, updated_at=datetime('now') WHERE id=?", [id, srcSampleId]);
    });
    writeAudit({ table: 'isolate', recordId: id, action: 'CREATE', req, after: { isolate_no: d.isolate_no, status, status_date: statusDate, source_sample_id: srcSampleId } });
    return { id };
  });
  fastify.patch('/api/isolates/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT * FROM isolate WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '未找到' });
    const body = { ...(req.body || {}) };
    if ('status' in body && body.status !== null && !ISOLATE_STATUSES.has(body.status)) {
      return reply.status(400).send({ error: '菌株状态只能是 在保 / 长势不良 / 失活 / 丢失 / 污染停保 / 移出' });
    }
    if ('last_activation_date' in body && body.last_activation_date) {
      const norm = normalizeDateValue(body.last_activation_date);
      if (!norm) return reply.status(400).send({ error: '最近活化日期格式须为 YYYY-MM-DD' });
      body.last_activation_date = norm;
    }
    if ('source_sample_id' in body) {
      const raw = body.source_sample_id ? String(body.source_sample_id).trim() : null;
      if (raw) {
        const smp = get('SELECT id FROM fta_sample WHERE id=? OR sample_no=? LIMIT 1', [raw, raw]);
        if (!smp) return reply.status(400).send({ error: '关联的来源 FTA 样品不存在' });
        body.source_sample_id = smp.id;
      } else {
        body.source_sample_id = null;
      }
    }
    const cols = Object.keys(body).filter(k => ['isolation_year','country','region','host','source_sample_id','source_org','note','last_activation_date','status'].includes(k));
    if (cols.length) {
      const statusChanging = cols.includes('status') && body.status !== cur.status;
      const today = localTodayISO();
      const before = Object.fromEntries(cols.map(c => [c, cur[c] ?? null]));
      const after = Object.fromEntries(cols.map(c => [c, body[c] ?? null]));
      if (cols.includes('status')) {
        // v1.30.4（C2）：改状态的审计必须带上状态生效日期的前后值——停保守卫要核对 status_date
        // 与停保事件的先后，缺 before 就还原不了「人工改状态前状态时钟是什么」。
        before.status_date = cur.status_date ?? null;
        after.status_date = statusChanging ? today : before.status_date;
      }
      tx((h) => {
        // 双向同步 isolate.source_sample_id ↔ fta_sample.isolate_id（含清掉被抢绑菌株的旧反向指针）
        if ('source_sample_id' in body && body.source_sample_id !== cur.source_sample_id) {
          if (cur.source_sample_id) h.run("UPDATE fta_sample SET isolate_id=NULL, updated_at=datetime('now') WHERE id=? AND isolate_id=?", [cur.source_sample_id, cur.id]);
          if (body.source_sample_id) {
            h.run('UPDATE isolate SET source_sample_id=NULL WHERE source_sample_id=? AND id!=?', [body.source_sample_id, cur.id]);
            h.run("UPDATE fta_sample SET isolate_id=?, updated_at=datetime('now') WHERE id=?", [cur.id, body.source_sample_id]);
          }
        }
        // 人工改状态属于「当前动作」，同步写入生效日期；改回同一状态不重置（避免无谓改写状态时钟）。
        const setCols = statusChanging ? [...cols, 'status_date'] : cols;
        h.run(`UPDATE isolate SET ${setCols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...setCols.map(c => after[c]), req.params.id]);
        // v1.30.8（H1）：人工状态更正独立留痕（来源/前后状态/生效日/操作人），与审计同事务。
        if (statusChanging) {
          h.run('INSERT INTO isolate_status_correction (id,isolate_id,from_status,to_status,effective_date,source,note,created_by) VALUES (?,?,?,?,?,?,?,?)',
            [uuid(), cur.id, cur.status ?? null, body.status ?? null, today, 'manual_patch', null, req.user.id]);
        }
        // v1.29.2：审计与业务同事务写入——审计失败则整笔回滚，不再出现「改成功但无留痕」。
        writeAudit({ table: 'isolate', recordId: cur.id, action: 'UPDATE', req, before, after, handle: h });
      });
    }
    return { isolate: get('SELECT * FROM isolate WHERE id=?', [req.params.id]) };
  });
  // 批量编辑：仅白名单字段，同一事务内按 id 逐条更新
  fastify.post('/api/isolates/batch', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(x => typeof x === 'string' && x) : [];
    const patch = req.body?.patch || {};
    if ('status' in patch && patch.status !== null && !ISOLATE_STATUSES.has(patch.status)) {
      return reply.status(400).send({ error: '菌株状态只能是 在保 / 长势不良 / 失活 / 丢失 / 污染停保 / 移出' });
    }
    const fields = ['isolation_year','country','region','host','source_org','note','status'].filter(k => k in patch);
    if (!ids.length || !fields.length) return { updated: 0 };
    const statusChanging = fields.includes('status');
    const today = localTodayISO();
    let updated = 0;
    const changed = [];
    tx((h) => {
      for (const id of ids) {
        const row = h.get('SELECT * FROM isolate WHERE id=?', [id]);
        if (!row) continue;
        const before = Object.fromEntries(fields.map(f => [f, row[f] ?? null]));
        const after = Object.fromEntries(fields.map(f => [f, patch[f] ?? null]));
        const statusChangesHere = statusChanging && row.status !== patch.status;
        if (fields.includes('status')) {
          // v1.30.4（C2）：同 PATCH——批量审计逐行带状态生效日期前后值（改回同值的行也带上，
          // 便于逐行核对状态时钟确实没有被重置）。
          before.status_date = row.status_date ?? null;
          after.status_date = statusChangesHere ? today : before.status_date;
        }
        const setCols = fields.slice();
        const vals = fields.map(f => patch[f] ?? null);
        if (statusChangesHere) {
          setCols.push('status_date');
          vals.push(today);
        }
        const res = h.run(`UPDATE isolate SET ${setCols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...vals, id]);
        if (res.changes) {
          // v1.30.8（H1）：批量人工状态更正逐行独立记录来源与生效日期。
          if (statusChangesHere) {
            h.run('INSERT INTO isolate_status_correction (id,isolate_id,from_status,to_status,effective_date,source,note,created_by) VALUES (?,?,?,?,?,?,?,?)',
              [uuid(), id, row.status ?? null, patch.status ?? null, today, 'manual_batch', null, req.user.id]);
          }
          updated += res.changes;
          changed.push({ id, isolate_no: row.isolate_no, before, after });
        }
      }
      // v1.29.2：批量审计记录「实际命中的行」及前后值，而不是仅回显请求里的 id；
      // 与业务同事务写入，审计失败整批回滚。
      writeAudit({ table: 'isolate', recordId: ids.join(','), action: 'BATCH_UPDATE', req,
        before: { requestedIds: ids, fields }, after: { updated, rows: changed }, handle: h });
    });
    return { updated };
  });
  // 存储分域守卫 + 孔位防碰撞守卫：
  // 1) 菌株冻存管只能放菌域（isolate）位置，放进 FTA DNA 域一律拒绝（用户裁决：分开存放）；
  // 2) 若目标节点是具体孔位（kind='slot'）且管状态为「在存」，同一孔位不允许重叠放两支在存冻存管。
  function tubePlaceError(nodeId, status, excludeTubeId = null) {
    if (!nodeId) return null;
    const node = get('SELECT id, kind, domain, name FROM storage_node WHERE id=?', [nodeId]);
    if (!node) return { code: 400, error: '目标存储位置不存在' };
    if ((node.domain || 'isolate') !== 'isolate') {
      return { code: 400, error: '该位置在 FTA DNA 域。菌株与 FTA DNA 分开存放，冻存管请选择菌域的位置' };
    }
    if (node.kind === 'slot' && (status || '在存') === '在存') {
      const occ = excludeTubeId
        ? get("SELECT id FROM tube WHERE storage_node_id=? AND status='在存' AND id<>? LIMIT 1", [nodeId, excludeTubeId])
        : get("SELECT id FROM tube WHERE storage_node_id=? AND status='在存' LIMIT 1", [nodeId]);
      if (occ) return { code: 409, error: `孔位 ${node.name || nodeId} 已被其他在存冻存管占用，请先移出原管或选择空孔` };
    }
    return null;
  }
  fastify.post('/api/isolates/:id/tubes', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const d = req.body || {}; const id = uuid();
    const tubeStatus = d.status || '在存';
    // v1.29.2：装管日期先归一化再落库；非法日期一律 400，避免污染库存与状态守卫。
    let filledDate = null;
    if (d.filled_date !== undefined && d.filled_date !== null && d.filled_date !== '') {
      filledDate = normalizeDateValue(d.filled_date);
      if (!filledDate) return reply.status(400).send({ error: '装管日期格式须为 YYYY-MM-DD' });
    }
    // v1.29.2：未填日期视为本次当前动作，以今天参与比较。
    const guardDate = filledDate || localTodayISO();
    let autoRestored = false;
    let restoreSkipped = false;
    let historyOnly = false;
    let placeErrOut = null;
    // v1.30.2（事务化/P1-04B）：守卫判定整体移入事务——「读菌株状态 → 判守卫 → 写管」对同一份
    // 最新数据生效，消除并发 TOCTOU。口径：
    // - 恢复守卫（v1.29.2）：停保/长势不良菌株补录太早的在存管 → 只留历史（移出、不占孔）；
    // - 新增（P1-04B）：在保菌株补录早于最新已生效事件的在存管 → 同样只留历史（不占孔、不推时钟）；
    // - 非「在存」状态或孔位校验失败：维持原有行为不变。
    tx((h) => {
      const iso = h.get('SELECT id, status FROM isolate WHERE id=?', [req.params.id]);
      const restoreCandidate = tubeStatus === '在存' && !!iso && (STOPPED_STATUSES.has(iso.status) || iso.status === '长势不良');
      if (restoreCandidate) {
        historyOnly = !mayRestoreIsolateStatus(req.params.id, guardDate);
      } else if (tubeStatus === '在存' && !!iso && !STOPPED_STATUSES.has(iso.status) && iso.status !== '长势不良'
        && !mayApplyNormalOperation(req.params.id, guardDate)) {
        historyOnly = true;
      }
      if (!historyOnly) {
        placeErrOut = tubePlaceError(d.storage_node_id, tubeStatus);
        if (placeErrOut) return;
      }
      h.run('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status,note) VALUES (?,?,?,?,?,?,?)',
        [id, req.params.id, historyOnly ? null : (d.storage_node_id || null), d.medium || 'water', filledDate, historyOnly ? '移出' : tubeStatus, d.note || null]);
      // 新增在存冻存管时：若此前处于失活/丢失/停保/长势不良，自动恢复为「在保」（保留全部历史留痕）。
      // P1-04：补录的装管日期早于（或等于）当前状态生效日期时，只留管记录，不覆盖当前状态。
      if (restoreCandidate) {
        if (!historyOnly) {
          setIsolateStatus(h.run, req.params.id, '在保', guardDate);
          autoRestored = true;
        } else {
          restoreSkipped = true;
        }
      }
    });
    if (placeErrOut) return reply.status(placeErrOut.code).send({ error: placeErrOut.error });
    writeAudit({ table: 'tube', recordId: id, action: 'CREATE', req, after: { isolate_id: req.params.id, storage_node_id: historyOnly ? null : (d.storage_node_id || null), medium: d.medium || 'water', status: historyOnly ? '移出' : tubeStatus, ...(autoRestored ? { auto_restored_status: '在保' } : {}), ...(restoreSkipped ? { status_restore_skipped: 'backdated_before_status_date', history_only: true } : {}) } });
    return { id, autoRestored, restoreSkipped, historyOnly };
  });
  fastify.patch('/api/tubes/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT * FROM tube WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '未找到' });
    const body = { ...(req.body || {}) };
    // v1.29.2：装管日期统一归一化；非法日期 400，允许显式清空。
    if ('filled_date' in body) {
      if (body.filled_date === null || body.filled_date === '') body.filled_date = null;
      else {
        const norm = normalizeDateValue(body.filled_date);
        if (!norm) return reply.status(400).send({ error: '装管日期格式须为 YYYY-MM-DD' });
        body.filled_date = norm;
      }
    }
    const cols = Object.keys(body).filter(k => ['storage_node_id','medium','filled_date','status','note'].includes(k));
    const nextNodeId = cols.includes('storage_node_id') ? body.storage_node_id : cur.storage_node_id;
    const nextStatus = cols.includes('status') ? body.status : cur.status;
    if (cols.includes('storage_node_id') || cols.includes('status')) {
      const placeErr = tubePlaceError(nextNodeId, nextStatus, cur.id);
      if (placeErr) return reply.status(placeErr.code).send({ error: placeErr.error });
    }
    if (cols.length) {
      const before = Object.fromEntries(cols.map(c => [c, cur[c] ?? null]));
      const after = Object.fromEntries(cols.map(c => [c, body[c] ?? null]));
      tx((h) => {
        h.run(`UPDATE tube SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
        writeAudit({ table: 'tube', recordId: cur.id, action: 'UPDATE', req, before, after, handle: h });
      });
    }
    return { success: true };
  });
  fastify.post('/api/isolates/:id/subcultures', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const d = req.body || {}; const iid = req.params.id; const eid = uuid(); let tubeId = null;
    // v1.29.2：所有业务日期先归一化再落库；显式给了非法日期一律 400，绝不写乱码。
    let activationDate = null, returnDate = null, newTubeFilled = null;
    if (d.activation_date) {
      activationDate = normalizeDateValue(d.activation_date);
      if (!activationDate) return reply.status(400).send({ error: '活化日期格式须为 YYYY-MM-DD' });
    }
    if (d.return_date) {
      returnDate = normalizeDateValue(d.return_date);
      if (!returnDate) return reply.status(400).send({ error: '回管日期格式须为 YYYY-MM-DD' });
    }
    if (d.new_tube?.filled_date) {
      newTubeFilled = normalizeDateValue(d.new_tube.filled_date);
      if (!newTubeFilled) return reply.status(400).send({ error: '装管日期格式须为 YYYY-MM-DD' });
    }
    // v1.30.7（P1-14）：守卫业务日期口径与 eventBusinessDate 保持一致——activation_date 优先、
    // return_date 兜底，两者都没填但建了新管时用 new_tube.filled_date；全为空才视为本次当前动作取今天。
    // 注意：last_activation_date 时钟仍沿用既有语义（return_date 优先，补齐 filled_date 兜底），
    // 不改动旧测试已锁定的「双日期取回管日更时钟」行为；守卫只认业务日期，避免较早的活化作业误恢复状态。
    const guardDate = activationDate || returnDate || newTubeFilled || localTodayISO();
    const clock = returnDate || activationDate || newTubeFilled || null;
    // v1.30.8（H5）：事件业务日期写入时固化（与守卫业务日期同口径），后续普通编辑关联管不追溯改变。
    const eventSnapshot = activationDate || returnDate || newTubeFilled || null;
    const eventSnapshotSource = activationDate ? 'activation_date'
      : returnDate ? 'return_date'
      : newTubeFilled ? 'new_tube.filled_date' : null;
    const failed = d.result === '未成功';
    // 操作人一律归属登录用户（忽略客户端传入的 operator）
    const operator = req.user.display_name || req.user.username;
    const kind = d.kind === 'tube' ? 'tube' : 'plate';
    let autoRestored = false;
    let restoreSkipped = false;
    let historyOnly = false;
    let placeErrOut = null;
    // v1.30.2（事务化/P1-04B）：守卫判定整体移入事务——「读菌株状态 → 判守卫 → 写事件/管/状态」
    // 对同一份最新数据生效，消除并发 TOCTOU。口径：
    // - 恢复守卫（v1.29.2）：停保/长势不良菌株补录太早 → 只留历史事件与历史管记录；
    // - 新增（P1-04B）：在保菌株补录早于最新已生效事件的传代 → 同样只留历史（不写在存管、不推时钟）；
    // - 拍板④（2026-12-09）/ v1.30.8（H2）：补录「未成功」事件同样只留历史——不占孔、不推时钟、
    //   不关待办/提醒；响应仍保留 historyOnly=false 外形以兼容既有调用与测试断言。
    tx((h) => {
      const curIso = h.get('SELECT id, status, last_activation_date FROM isolate WHERE id=?', [iid]);
      const restoreCandidate = !!curIso && !failed
        && (STOPPED_STATUSES.has(curIso.status) || (curIso.status === '长势不良' && (kind === 'tube' || !!d.new_tube)));
      if (!failed) {
        if (restoreCandidate) {
          historyOnly = !mayRestoreIsolateStatus(iid, guardDate);
        } else if (!mayApplyNormalOperation(iid, guardDate)) {
          historyOnly = true;
        }
      }
      // 数据库落盘口径：未成功事件永远 applied=0 + 历史管；正常事件按守卫 historyOnly 判定。
      const persistHistory = failed || historyOnly;
      if (d.new_tube && !persistHistory) {
        placeErrOut = tubePlaceError(d.new_tube.storage_node_id, '在存');
        if (placeErrOut) return;
      }
      if (d.new_tube) {
        tubeId = uuid();
        h.run('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES (?,?,?,?,?,?)',
          [tubeId, iid, persistHistory ? null : (d.new_tube.storage_node_id || null), d.new_tube.medium || d.medium || 'water', newTubeFilled || clock || null, persistHistory ? '移出' : '在存']);
      }
      h.run('INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,return_date,new_tube_id,medium,note,created_by,kind,applied,business_date,business_date_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [eid, iid, operator, activationDate, d.result || null, returnDate, tubeId, d.medium || null, d.note || null, req.user.id, kind, persistHistory ? 0 : 1, eventSnapshot, eventSnapshotSource]);
      // 传代未成功时不刷新时钟；补录更早日期时不倒退时钟（先归一化存量日期再比较）。
      if (clock && !failed && !persistHistory) {
        const prevClock = normalizeDateValue(curIso?.last_activation_date);
        if (!prevClock || clock >= prevClock) {
          h.run('UPDATE isolate SET last_activation_date=? WHERE id=?', [clock, iid]);
        }
      }
      // P1-04：补录的业务日期早于（或等于）当前状态生效日期时，只留传代历史，不覆盖当前状态。
      if (restoreCandidate) {
        if (!persistHistory) {
          setIsolateStatus(h.run, iid, '在保', guardDate);
          autoRestored = true;
        } else {
          restoreSkipped = true;
        }
      }
      writeAudit({ table: 'subculture_event', recordId: eid, action: 'CREATE', req,
        after: { isolate_id: iid, kind, activation_date: activationDate, return_date: returnDate, result: d.result, applied: persistHistory ? 0 : 1, business_date: eventSnapshot, business_date_source: eventSnapshotSource, ...(autoRestored ? { auto_restored_status: '在保' } : {}), ...(restoreSkipped ? { status_restore_skipped: 'backdated_before_status_date', history_only: true } : {}) }, handle: h });
    });
    if (placeErrOut) return reply.status(placeErrOut.code).send({ error: placeErrOut.error });
    return { id: eid, tubeId, autoRestored, restoreSkipped, historyOnly };
  });
  // 操作记录：最近传代事件（转平板/转冻存管），联表取菌株号，供「操作记录」页与管理员核查
  fastify.get('/api/isolate-events', { preHandler: [authMiddleware] }, async (req) => {
    const { limit = 100, operator } = req.query;
    const lim = clampLimit(limit, 100, 500);
    const conds = [], params = [];
    // operator 角色仅见本人记录（与 /api/work-records 一致）
    if (req.user.role === 'operator') { conds.push('e.created_by = ?'); params.push(req.user.id); }
    else if (operator) { conds.push('e.operator LIKE ?'); params.push(like(operator)); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const rows = all(`SELECT e.id, i.isolate_no AS isolate_no, e.kind, e.operator, e.activation_date, e.return_date, e.result, e.medium, e.created_at,
        e.business_date, e.business_date_source, e.new_tube_id, e.applied
      FROM subculture_event e LEFT JOIN isolate i ON i.id = e.isolate_id ${where} ORDER BY e.created_at DESC LIMIT ?`, [...params, lim]);
    return { rows };
  });
}
