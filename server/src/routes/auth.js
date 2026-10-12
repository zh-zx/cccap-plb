import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { get, run } from '../db/connection.js';
import { getSettingInt } from '../db/settings.js';
import { signToken, authMiddleware } from '../middleware/auth.js';

function logLogin(username, userId, action, ip, detail = '') {
  run('INSERT INTO login_log (id, user_id, username, action, ip, detail) VALUES (?,?,?,?,?,?)',
    [crypto.randomUUID(), userId || '', username, action, ip || '', detail]);
}
function isLocked(username) {
  const row = get('SELECT locked_until FROM login_lock WHERE username = ? ORDER BY created_at DESC LIMIT 1', [username]);
  return row && row.locked_until && new Date(row.locked_until) > new Date();
}

export default async function authRoutes(fastify) {
  fastify.post('/api/auth/login', async (request, reply) => {
    const { username, password } = request.body || {};
    if (!username || !password) return reply.status(400).send({ error: '请输入用户名和密码' });
    if (isLocked(username)) { logLogin(username, '', 'locked_blocked', request.ip); return reply.status(423).send({ error: '账号已锁定，请稍后再试' }); }

    const user = get('SELECT * FROM user WHERE username = ?', [username]);
    const okPwd = user && bcrypt.compareSync(password, user.password_hash);
    if (!okPwd) {
      logLogin(username, user?.id, 'fail', request.ip);
      const threshold = getSettingInt('auth.lock_threshold', 5);
      const fails = get("SELECT COUNT(*) c FROM login_log WHERE username = ? AND action = 'fail' AND created_at > datetime('now','-10 minutes')", [username]).c;
      if (fails >= threshold) {
        const mins = getSettingInt('auth.lock_minutes', 10);
        const until = new Date(Date.now() + mins * 60000).toISOString();
        run('INSERT INTO login_lock (id, username, locked_until, reason) VALUES (?,?,?,?)',
          [crypto.randomUUID(), username, until, '连续登录失败']);
        logLogin(username, user?.id, 'lock', request.ip, `${mins}分钟`);
      }
      return reply.status(401).send({ error: '用户名或密码错误' });
    }
    if (user.status && user.status !== 'active') { logLogin(username, user.id, 'disabled', request.ip); return reply.status(403).send({ error: '账号已被禁用' }); }

    run("UPDATE user SET last_login_at = datetime('now') WHERE id = ?", [user.id]);
    logLogin(username, user.id, 'login', request.ip);
    return { token: signToken(user), user: { id: user.id, username: user.username, role: user.role, display_name: user.display_name } };
  });

  fastify.get('/api/auth/me', { preHandler: [authMiddleware] }, async (request) => ({ user: request.user }));
}
