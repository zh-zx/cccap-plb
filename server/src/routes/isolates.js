import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { cycleMonths, computeDue } from '../services/isolate.js';
import { nodePath } from '../services/fta-dna.js';
import { clampLimit, clampOffset } from '../lib/pagination.js';
const uuid = () => crypto.randomUUID();
function like(v) { return `%${String(v ?? '')}%`; }

export default async function isolatesRoutes(fastify) {
  fastify.get('/api/isolates', { preHandler: [authMiddleware] }, async (req) => {
    const { q, country, limit = 50, offset = 0 } = req.query;
    const lim = clampLimit(limit, 50, 500);
    const off = clampOffset(offset);
    const conds = [], params = [];
    if (q) { conds.push('(isolate_no LIKE ? OR region LIKE ? OR source_org LIKE ?)'); params.push(like(q), like(q), like(q)); }
    if (country) { conds.push('country=?'); params.push(country); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    // 最新一次巡检状态（v1.20.10）：按业务日期取最新一条，状态/问题/日期随行返回，
    // 台账列表与卡片直接展示（正常=绿，异常=红），不用前端再拉详情。
    // v1.20.14 需求 1a：状态口径只认「冻存管检查」（category='tube'）——活化/转板巡检
    // 是作业过程检查，只留痕不改菌株状态；其异常统一进 /api/todos 让管理员知情。
    const inspCols = `(SELECT i2.status FROM inspection i2 WHERE i2.isolate_id=i.id AND i2.category='tube' ORDER BY i2.inspect_date DESC, i2.created_at DESC, i2.rowid DESC LIMIT 1) AS last_insp_status,
    (SELECT i2.issue FROM inspection i2 WHERE i2.isolate_id=i.id AND i2.category='tube' ORDER BY i2.inspect_date DESC, i2.created_at DESC, i2.rowid DESC LIMIT 1) AS last_insp_issue,
    (SELECT i2.inspect_date FROM inspection i2 WHERE i2.isolate_id=i.id AND i2.category='tube' ORDER BY i2.inspect_date DESC, i2.created_at DESC, i2.rowid DESC LIMIT 1) AS last_insp_date`;
    return { rows: all(`SELECT i.*, ${inspCols} FROM isolate i ${where} ORDER BY i.isolate_no LIMIT ? OFFSET ?`, [...params, lim, off]),
      total: get(`SELECT COUNT(*) c FROM isolate ${where}`, params).c };
  });
  fastify.get('/api/isolates/due', { preHandler: [authMiddleware] }, async () => {
    const rows = all('SELECT * FROM isolate').map(r => {
      const cur = get("SELECT medium FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id]);
      const d = computeDue(r.last_activation_date, cycleMonths(cur?.medium));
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
    const due = computeDue(iso.last_activation_date, cycleMonths(cur?.medium));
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
  fastify.post('/api/isolates', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run('INSERT INTO isolate (id,isolate_no,isolation_year,country,region,host,source_sample_id,source_org,note,last_activation_date,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [id, d.isolate_no, d.isolation_year || null, d.country || null, d.region || null, d.host || null, d.source_sample_id || null, d.source_org || null, d.note || null, d.last_activation_date || null, req.user.id]);
    return { id };
  });
  fastify.patch('/api/isolates/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const body = req.body; const cols = Object.keys(body).filter(k => ['isolation_year','country','region','host','source_sample_id','source_org','note','last_activation_date'].includes(k));
    if (cols.length) run(`UPDATE isolate SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    return { isolate: get('SELECT * FROM isolate WHERE id=?', [req.params.id]) };
  });
  // 批量编辑：仅白名单字段，同一事务内按 id 逐条更新
  fastify.post('/api/isolates/batch', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(x => typeof x === 'string' && x) : [];
    const patch = req.body?.patch || {};
    const fields = ['isolation_year','country','region','host','source_org','note'].filter(k => k in patch);
    if (!ids.length || !fields.length) return { updated: 0 };
    const setSql = `UPDATE isolate SET ${fields.map(f => `${f}=?`).join(',')} WHERE id=?`;
    let updated = 0;
    tx(({ run: tRun }) => {
      for (const id of ids) updated += tRun(setSql, [...fields.map(f => patch[f] ?? null), id]).changes;
    });
    writeAudit({ table: 'isolate', recordId: ids.join(','), action: 'BATCH_UPDATE', req,
      after: { ids, patch: Object.fromEntries(fields.map(f => [f, patch[f] ?? null])) } });
    return { updated };
  });
  // 存储分域守卫：菌株冻存管只能放菌域（isolate）位置，放进 FTA DNA 域一律拒绝（用户裁决：分开存放）。
  // nodeId 是 slot/盒/层任一节点；空 = 未定位置，放行；历史 NULL 按菌域处理。
  function tubeDomainError(nodeId) {
    if (!nodeId) return null;
    const d = (get('SELECT domain FROM storage_node WHERE id=?', [nodeId]) || {}).domain || 'isolate';
    return d === 'isolate' ? null : '该位置在 FTA DNA 域。菌株与 FTA DNA 分开存放，冻存管请选择菌域的位置';
  }
  fastify.post('/api/isolates/:id/tubes', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const d = req.body; const id = uuid();
    const domErr = tubeDomainError(d.storage_node_id);
    if (domErr) return reply.status(400).send({ error: domErr });
    run('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status,note) VALUES (?,?,?,?,?,?,?)',
      [id, req.params.id, d.storage_node_id || null, d.medium || 'water', d.filled_date || null, d.status || '在存', d.note || null]);
    return { id };
  });
  fastify.patch('/api/tubes/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const body = req.body; const cols = Object.keys(body).filter(k => ['storage_node_id','medium','filled_date','status','note'].includes(k));
    if (cols.includes('storage_node_id')) {
      const domErr = tubeDomainError(body.storage_node_id);
      if (domErr) return reply.status(400).send({ error: domErr });
    }
    if (cols.length) run(`UPDATE tube SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    return { success: true };
  });
  fastify.post('/api/isolates/:id/subcultures', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const d = req.body; const iid = req.params.id; const eid = uuid(); let tubeId = null;
    if (d.new_tube) {
      const domErr = tubeDomainError(d.new_tube.storage_node_id);
      if (domErr) return reply.status(400).send({ error: domErr });
    }
    const clock = d.return_date || d.activation_date;
    // 操作人一律归属登录用户（忽略客户端传入的 operator）
    const operator = req.user.display_name || req.user.username;
    const kind = d.kind === 'tube' ? 'tube' : 'plate';
    tx(() => {
      if (d.new_tube) { tubeId = uuid(); run('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES (?,?,?,?,?,?)',
        [tubeId, iid, d.new_tube.storage_node_id || null, d.new_tube.medium || d.medium || 'water', d.new_tube.filled_date || clock || null, '在存']); }
      run('INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,return_date,new_tube_id,medium,note,created_by,kind) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [eid, iid, operator, d.activation_date || null, d.result || null, d.return_date || null, tubeId, d.medium || null, d.note || null, req.user.id, kind]);
      run('UPDATE isolate SET last_activation_date=? WHERE id=?', [clock, iid]);
    });
    writeAudit({ table: 'subculture_event', recordId: eid, action: 'CREATE', req, after: { isolate_id: iid, kind, activation_date: d.activation_date, result: d.result } });
    return { id: eid, tubeId };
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
    const rows = all(`SELECT e.id, i.isolate_no AS isolate_no, e.kind, e.operator, e.activation_date, e.return_date, e.result, e.medium, e.created_at
      FROM subculture_event e LEFT JOIN isolate i ON i.id = e.isolate_id ${where} ORDER BY e.created_at DESC LIMIT ?`, [...params, lim]);
    return { rows };
  });
}
