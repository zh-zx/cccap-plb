import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canOperate } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

// 阶段N（操作员工作流）B2：巡检异常登记/查询/解决。
// 未解决（status='open'）对所有登录用户可见，供存储树高亮。
const uuid = () => crypto.randomUUID();
const todayISO = () => new Date().toISOString().slice(0, 10);
const CATEGORIES = ['activate', 'plate', 'tube'];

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

    const id = uuid();
    const operator = req.user.display_name || req.user.username;
    run('INSERT INTO inspection (id,user_id,operator,inspect_date,category,isolate_id,isolate_no,issue,note,status) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, req.user.id, operator, todayISO(), category, iso.id, iso.isolate_no, issue, d.note || null, 'open']);
    writeAudit({ table: 'inspection', recordId: id, action: 'CREATE', req,
      after: { category, isolate_no: iso.isolate_no, issue } });
    return { id };
  });

  fastify.get('/api/inspections', { preHandler: [authMiddleware] }, async (req) => {
    const { status = 'open', limit = 100 } = req.query || {};
    const conds = [], params = [];
    if (status) { conds.push('status=?'); params.push(status); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM inspection ${where} ORDER BY created_at DESC LIMIT ?`, [...params, +limit]) };
  });

  fastify.patch('/api/inspections/:id/resolve', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const row = get('SELECT id FROM inspection WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到' });
    run("UPDATE inspection SET status='resolved' WHERE id=?", [req.params.id]);
    writeAudit({ table: 'inspection', recordId: req.params.id, action: 'RESOLVE', req });
    return { success: true };
  });
}
