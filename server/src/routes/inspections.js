import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canOperate } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { clampLimit } from '../lib/pagination.js';

// 阶段N（操作员工作流）B2：巡检异常登记/查询/解决。
// 未解决（status='open'）对所有登录用户可见，供存储树高亮。
const uuid = () => crypto.randomUUID();
// 业务“今天”取服务器本地日期：datetime('now')/toISOString 都是 UTC，
// 北京时间 0–8 点会把巡检登记日期落到昨天，这里统一本地时钟。
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const CATEGORIES = ['activate', 'plate', 'tube'];

// 上报挂到巡检批次（可选）：批次须存在且 open；operator 仅可向本人创建的批次上报。
// 返回 { id: batchId|null } 或 { error, status }。
function batchGuard(d, user) {
  const batchId = String(d.batch_id || '').trim();
  if (!batchId) return { id: null, batch: null }; // 不带批次 = 老用法（游离异常上报），照旧
  const b = get('SELECT id, user_id, status, inspect_date, category FROM inspection_batch WHERE id=?', [batchId]);
  if (!b) return { error: '未找到巡检批次', status: 400 };
  if (user?.role === 'operator' && b.user_id !== user.id) {
    return { error: '无权向他人创建的巡检批次上报', status: 403 };
  }
  if (b.status !== 'open') return { error: '该巡检批次已提交或已放弃，不能再上报', status: 400 };
  return { id: batchId, batch: b };
}

export default async function inspectionsRoutes(fastify) {
  fastify.post('/api/inspections', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const d = req.body || {};
    const category = String(d.category || '').trim();
    if (!CATEGORIES.includes(category)) return reply.status(400).send({ error: '无效的 category' });

    const code = String(d.isolate_code || '').trim();
    if (!code) return reply.status(400).send({ error: '缺少 isolate_code' });
    const iso = get('SELECT id, isolate_no FROM isolate WHERE isolate_no=? OR id=?', [code, code]);
    if (!iso) return reply.status(404).send({ error: '未找到菌株' });

    const issue = String(d.issue || '').trim();
    if (!issue || !get('SELECT code FROM code_value WHERE group_code=? AND code=?', ['inspect_issue', issue]))
      return reply.status(400).send({ error: '无效的 issue' });

    const bg = batchGuard(d, req.user);
    if (bg.error) return reply.status(bg.status || 400).send({ error: bg.error });
    const batchId = bg.id;
    const inspectDate = bg.batch?.inspect_date || todayISO();

    const id = uuid();
    const operator = req.user.display_name || req.user.username;
    run('INSERT INTO inspection (id,user_id,operator,inspect_date,category,isolate_id,isolate_no,issue,note,status,batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [id, req.user.id, operator, inspectDate, category, iso.id, iso.isolate_no, issue, d.note || null, 'open', batchId]);
    writeAudit({ table: 'inspection', recordId: id, action: 'CREATE', req,
      after: { category, isolate_no: iso.isolate_no, issue, batch_id: batchId || null, inspect_date: inspectDate } });
    return { id };
  });

  // 批量上报：一次提交多个编号，共用同一类别与问题；逐个校验，未找到的编号不阻断其余。
  fastify.post('/api/inspections/batch', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const d = req.body || {};
    const category = String(d.category || '').trim();
    if (!CATEGORIES.includes(category)) return reply.status(400).send({ error: '无效的 category' });

    const issue = String(d.issue || '').trim();
    if (!issue || !get('SELECT code FROM code_value WHERE group_code=? AND code=?', ['inspect_issue', issue]))
      return reply.status(400).send({ error: '无效的 issue' });

    const items = Array.isArray(d.items) ? d.items.map((c) => String(c || '').trim()).filter(Boolean) : [];
    if (!items.length) return reply.status(400).send({ error: '缺少 items' });
    if (items.length > 200) return reply.status(400).send({ error: '一次最多 200 个编号' });
    const bg = batchGuard(d, req.user);
    if (bg.error) return reply.status(bg.status || 400).send({ error: bg.error });
    const batchId = bg.id;
    const codes = [...new Set(items)]; // 同批去重
    const note = d.note || null;
    const operator = req.user.display_name || req.user.username;
    const inspectDate = bg.batch?.inspect_date || todayISO();

    const results = [];
    tx(() => {
      for (const code of codes) {
        const iso = get('SELECT id, isolate_no FROM isolate WHERE isolate_no=? OR id=?', [code, code]);
        if (!iso) { results.push({ code, ok: false, error: '未找到菌株' }); continue; }
        const id = uuid();
        run('INSERT INTO inspection (id,user_id,operator,inspect_date,category,isolate_id,isolate_no,issue,note,status,batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [id, req.user.id, operator, inspectDate, category, iso.id, iso.isolate_no, issue, note, 'open', batchId]);
        writeAudit({ table: 'inspection', recordId: id, action: 'CREATE', req,
          after: { category, isolate_no: iso.isolate_no, issue, batch: true, inspect_date: inspectDate } });
        results.push({ code, ok: true, id, isolate_no: iso.isolate_no });
      }
    });
    return { results, inserted: results.filter((r) => r.ok).length };
  });

  fastify.get('/api/inspections', { preHandler: [authMiddleware] }, async (req) => {
    const { status = 'open', limit = 100 } = req.query || {};
    const lim = clampLimit(limit, 100, 500);
    const conds = [], params = [];
    if (status) { conds.push('status=?'); params.push(status); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM inspection ${where} ORDER BY created_at DESC LIMIT ?`, [...params, lim]) };
  });

  fastify.patch('/api/inspections/:id/resolve', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const row = get('SELECT id, status FROM inspection WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到' });
    if (row.status !== 'open') return reply.status(400).send({ error: '只能解决未解决（open）状态的异常记录' });
    run("UPDATE inspection SET status='resolved' WHERE id=?", [req.params.id]);
    writeAudit({ table: 'inspection', recordId: req.params.id, action: 'RESOLVE', req });
    return { success: true };
  });
}
