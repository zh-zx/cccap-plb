import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { issue, list } from '../services/ai-token.js';
import { get, run } from '../db/connection.js';

const ALLOWED_ROLES = ['viewer', 'editor', 'admin'];

export default async function aiTokenRoutes(fastify) {
  // revoke/disable/enable 是无请求体的 POST 动作；带 content-type: application/json 的空体
  // 会被 Fastify 默认解析器以 FST_ERR_CTP_EMPTY_JSON_BODY 拒绝。此解析器仅在插件作用域内
  // 覆盖默认 JSON 解析：空体归一为 {}，其余行为不变（不影响其他路由）。
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '' || body == null) return done(null, {});
    try { done(null, JSON.parse(body)); } catch (e) { e.statusCode = 400; done(e); }
  });
  fastify.get('/api/ai/tokens', { preHandler: [authMiddleware, adminOnly] }, async () => ({ tokens: list() }));
  fastify.post('/api/ai/tokens', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const { name, role = 'viewer', scopes, expires_at } = req.body || {};
    if (!ALLOWED_ROLES.includes(role)) return reply.status(400).send({ error: '无效的令牌角色（须为 viewer/editor/admin）' });
    const safeName = String(name || '').trim().slice(0, 100);
    const r = issue({ name: safeName, role, scopes: Array.isArray(scopes) ? scopes : [], expiresAt: expires_at || null, createdBy: req.user?.id });
    writeAudit({ table: 'ai_token', recordId: r.id, action: 'CREATE', req, after: { name: safeName, role } });
    return { id: r.id, plain: r.plain };
  });
  fastify.post('/api/ai/tokens/:id/revoke', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT id, status, name FROM ai_token WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '令牌不存在' });
    run("UPDATE ai_token SET status='revoked' WHERE id=?", [cur.id]);
    writeAudit({ table: 'ai_token', recordId: cur.id, action: 'REVOKE', req, before: { status: cur.status }, after: { status: 'revoked' } });
    return { success: true };
  });
  fastify.post('/api/ai/tokens/:id/disable', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT id, status, name FROM ai_token WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '令牌不存在' });
    if (cur.status === 'revoked') return reply.status(400).send({ error: '已吊销的令牌不可修改状态' });
    run("UPDATE ai_token SET status='disabled' WHERE id=?", [cur.id]);
    writeAudit({ table: 'ai_token', recordId: cur.id, action: 'DISABLE', req, before: { status: cur.status }, after: { status: 'disabled' } });
    return { success: true };
  });
  fastify.post('/api/ai/tokens/:id/enable', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT id, status, name FROM ai_token WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '令牌不存在' });
    if (cur.status === 'revoked') return reply.status(400).send({ error: '已吊销的令牌不可重新启用，请重新签发' });
    run("UPDATE ai_token SET status='active' WHERE id=?", [cur.id]);
    writeAudit({ table: 'ai_token', recordId: cur.id, action: 'ENABLE', req, before: { status: cur.status }, after: { status: 'active' } });
    return { success: true };
  });
}
