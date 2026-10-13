import { verifyToken } from '../services/ai-token.js';
import { toolsFor, invoke } from '../services/ai-tools.js';
import { writeAudit } from '../lib/audit.js';

// 阶段4：REST AI 网关。不经 JWT，按 Bearer ai_token 的角色（viewer<editor<admin）鉴权。
function bearer(req) { const h = String(req.headers.authorization || ''); return h.startsWith('Bearer ') ? h.slice(7).trim() : ''; }

export default async function aiRoutes(fastify) {
  fastify.get('/api/ai/tools', async (req, reply) => {
    const ctx = verifyToken(bearer(req)); if (!ctx) return reply.status(401).send({ error: '无效令牌' });
    return { role: ctx.role, tools: toolsFor(ctx.role) };
  });
  fastify.post('/api/ai/invoke', async (req, reply) => {
    const ctx = verifyToken(bearer(req)); if (!ctx) return reply.status(401).send({ error: '无效令牌' });
    const { tool, args } = req.body || {}; const res = invoke(tool, args, ctx);
    writeAudit({ table: 'ai_invoke', recordId: ctx.id, action: 'INVOKE', req, after: { tool, ok: res.ok, role: ctx.role, name: ctx.name } });
    return res;
  });
}
