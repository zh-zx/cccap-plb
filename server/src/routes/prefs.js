import { get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

const KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const MAX_PREF_BYTES = 32 * 1024;

// per-user 偏好（v1.20.12 需求 7：管理员工作台自定义）：key 是偏好名（如 dashboard），
// value 存 JSON 字符串；每个登录用户只能读写本人的（user_id 来自令牌，不接受参数指定）。
export default async function prefRoutes(fastify) {
  fastify.get('/api/prefs/:key', { preHandler: [authMiddleware] }, async (req, reply) => {
    const key = String(req.params.key || '');
    if (!KEY_RE.test(key)) return reply.status(400).send({ error: '偏好键名不合法' });
    const row = get('SELECT value FROM user_pref WHERE user_id=? AND key=?', [req.user.id, key]);
    if (!row) return { key, value: null };
    try { return { key, value: JSON.parse(row.value) }; }
    catch { return { key, value: null }; }
  });
  fastify.put('/api/prefs/:key', { preHandler: [authMiddleware] }, async (req, reply) => {
    const key = String(req.params.key || '');
    if (!KEY_RE.test(key)) return reply.status(400).send({ error: '偏好键名不合法' });
    const { value } = req.body || {};
    const serialized = JSON.stringify(value ?? null);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PREF_BYTES) {
      return reply.status(400).send({ error: '偏好数据过大（上限 32KB）' });
    }
    run('INSERT INTO user_pref (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value',
      [req.user.id, key, serialized]);
    return { success: true };
  });
}
