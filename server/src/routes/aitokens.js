import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { issue, list } from '../services/ai-token.js';
import { run } from '../db/connection.js';

export default async function aiTokenRoutes(fastify) {
  // revoke/disable/enable 是无请求体的 POST 动作；带 content-type: application/json 的空体
  // 会被 Fastify 默认解析器以 FST_ERR_CTP_EMPTY_JSON_BODY 拒绝。此解析器仅在插件作用域内
  // 覆盖默认 JSON 解析：空体归一为 {}，其余行为不变（不影响其他路由）。
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '' || body == null) return done(null, {});
    try { done(null, JSON.parse(body)); } catch (e) { e.statusCode = 400; done(e); }
  });
  fastify.get('/api/ai/tokens', { preHandler: [authMiddleware, adminOnly] }, async () => ({ tokens: list() }));
  fastify.post('/api/ai/tokens', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    const { name, role, scopes, expires_at } = req.body || {};
    const r = issue({ name, role, scopes: scopes || [], expiresAt: expires_at || null, createdBy: req.user?.id });
    writeAudit({ table: 'ai_token', recordId: r.id, action: 'CREATE', req, after: { name, role } });
    return { id: r.id, plain: r.plain };
  });
  fastify.post('/api/ai/tokens/:id/revoke', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    run("UPDATE ai_token SET status='revoked' WHERE id=?", [req.params.id]); return { success: true }; });
  fastify.post('/api/ai/tokens/:id/disable', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    run("UPDATE ai_token SET status='disabled' WHERE id=?", [req.params.id]); return { success: true }; });
  fastify.post('/api/ai/tokens/:id/enable', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    run("UPDATE ai_token SET status='active' WHERE id=?", [req.params.id]); return { success: true }; });
}
