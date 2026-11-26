import { get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

// per-user 偏好（v1.20.12 需求 7：管理员工作台自定义）：key 是偏好名（如 dashboard），
// value 存 JSON 字符串；每个登录用户只能读写本人的（user_id 来自令牌，不接受参数指定）。
export default async function prefRoutes(fastify) {
  fastify.get('/api/prefs/:key', { preHandler: [authMiddleware] }, async (req) => {
    const row = get('SELECT value FROM user_pref WHERE user_id=? AND key=?', [req.user.id, String(req.params.key)]);
    if (!row) return { key: req.params.key, value: null };
    try { return { key: req.params.key, value: JSON.parse(row.value) }; }
    catch { return { key: req.params.key, value: null }; }
  });
  fastify.put('/api/prefs/:key', { preHandler: [authMiddleware] }, async (req) => {
    const { value } = req.body || {};
    run('INSERT INTO user_pref (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value',
      [req.user.id, String(req.params.key), JSON.stringify(value ?? null)]);
    return { success: true };
  });
}
