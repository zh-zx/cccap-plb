import crypto from 'crypto';
import { all, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';

export default async function dictRoutes(fastify) {
  fastify.get('/api/dict', { preHandler: [authMiddleware] }, async (req) => {
    const { group } = req.query || {};
    const items = group
      ? all('SELECT * FROM code_value WHERE group_code = ? ORDER BY sort_order, code', [group])
      : all('SELECT * FROM code_value ORDER BY group_code, sort_order, code');
    return { items };
  });
  fastify.get('/api/dict/groups', { preHandler: [authMiddleware] }, async () => ({
    groups: all('SELECT DISTINCT group_code FROM code_value ORDER BY group_code').map(r => r.group_code)
  }));
  fastify.post('/api/dict', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const { group_code, code, title_zh, title_en, sort_order } = req.body || {};
    if (!group_code || !code) return reply.status(400).send({ error: '缺少 group_code 或 code' });
    const id = crypto.randomUUID();
    run('INSERT INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [id, group_code, code, title_zh || code, title_en || '', sort_order || 0]);
    return { id };
  });
  fastify.delete('/api/dict/:id', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    run('DELETE FROM code_value WHERE id = ?', [req.params.id]);
    return { success: true };
  });
}
