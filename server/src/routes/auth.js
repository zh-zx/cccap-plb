import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { get, run } from '../db/connection.js';
import { getSettingInt } from '../db/settings.js';
import { signToken, authMiddleware } from '../middleware/auth.js';
import { writeAudit } from '../lib/audit.js';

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
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return reply.status(400).send({ error: '请输入用户名和密码' });
    }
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

  // 自助改密：核验原密码 → 要求新密码 ≥8 位 → 递增 token_version 使旧会话失效并签发新令牌。
  fastify.post('/api/auth/change-password', { preHandler: [authMiddleware] }, async (request, reply) => {
    const { old_password, new_password } = request.body || {};
    if (typeof old_password !== 'string' || typeof new_password !== 'string' || !old_password || !new_password) {
      return reply.status(400).send({ error: '请输入原密码和新密码' });
    }
    if (new_password.length < 8) return reply.status(400).send({ error: '新密码至少 8 位' });
    if (new_password === old_password) return reply.status(400).send({ error: '新密码不能与原密码相同' });
    const user = get('SELECT * FROM user WHERE id = ?', [request.user.id]);
    if (!user || !bcrypt.compareSync(old_password, user.password_hash)) {
      return reply.status(401).send({ error: '原密码错误' });
    }
    run('UPDATE user SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?',
      [bcrypt.hashSync(new_password, 10), user.id]);
    const fresh = get('SELECT * FROM user WHERE id = ?', [user.id]);
    writeAudit({ table: 'user', recordId: user.id, action: 'CHANGE_PASSWORD', req: request, after: { password: 'changed' } });
    return { success: true, token: signToken(fresh) };
  });
}
