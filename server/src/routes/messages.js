import { all, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

export default async function messagesRoutes(fastify) {
  fastify.get('/api/messages', { preHandler: [authMiddleware] }, async (req) => {
    const uid = req.user.id, role = req.user.role;
    const items = all(
      `SELECT m.*, CASE WHEN r.read_at IS NULL AND m.is_read = 0 THEN 0 ELSE 1 END AS read_flag
       FROM sys_message m
       LEFT JOIN sys_message_read r ON r.message_id = m.id AND r.user_id = ?
       WHERE m.user_id = ? OR m.role = ? OR (m.user_id IS NULL AND m.role IS NULL)
       ORDER BY m.created_at DESC LIMIT 100`, [uid, uid, role]);
    return { items, unread: items.filter(i => !i.read_flag).length };
  });
  fastify.post('/api/messages/:id/read', { preHandler: [authMiddleware] }, async (req) => {
    run('INSERT OR IGNORE INTO sys_message_read (user_id, message_id) VALUES (?,?)', [req.user.id, req.params.id]);
    return { success: true };
  });
  // 全部标为已读：对当前用户可见且未读的消息逐个补写已读记录
  fastify.post('/api/messages/read-all', { preHandler: [authMiddleware] }, async (req) => {
    const uid = req.user.id, role = req.user.role;
    const r = run(
      `INSERT OR IGNORE INTO sys_message_read (user_id, message_id)
       SELECT ?, m.id FROM sys_message m
       LEFT JOIN sys_message_read mr ON mr.message_id = m.id AND mr.user_id = ?
       WHERE (m.user_id = ? OR m.role = ? OR (m.user_id IS NULL AND m.role IS NULL))
         AND mr.read_at IS NULL AND m.is_read = 0`, [uid, uid, uid, role]);
    return { success: true, marked: r.changes };
  });
}
