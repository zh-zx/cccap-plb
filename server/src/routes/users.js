import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

// v2.19 用户管理：仅 admin。list 永不返回 password_hash；任何操作都不得使系统
// 失去最后一名启用状态的管理员（防自锁）。
const ROLES = ['admin', 'editor', 'operator', 'viewer'];
const STATUSES = ['active', 'disabled'];
const COLS = 'id,username,role,display_name,status,last_login_at,created_at';

function isActiveAdmin(row) {
  return !!row && row.role === 'admin' && (row.status == null || row.status === 'active');
}
function countActiveAdmins() {
  return get("SELECT COUNT(*) c FROM user WHERE role='admin' AND (status='active' OR status IS NULL)").c;
}

export default async function usersRoutes(fastify) {
  const guard = { preHandler: [authMiddleware, adminOnly] };

  fastify.get('/api/users', guard, async () => ({
    users: all(`SELECT ${COLS} FROM user ORDER BY created_at`),
  }));

  fastify.post('/api/users', guard, async (req, reply) => {
    const { username, password, role, display_name } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
      return reply.status(400).send({ error: '用户名和密码不能为空' });
    }
    if (password.length < 8) return reply.status(400).send({ error: '密码至少 8 位' });
    if (!ROLES.includes(role)) return reply.status(400).send({ error: '角色无效' });
    if (get('SELECT id FROM user WHERE username = ?', [username])) return reply.status(409).send({ error: '用户名已存在' });
    const id = crypto.randomUUID();
    const name = display_name || username;
    run('INSERT INTO user (id, username, password_hash, role, display_name, status) VALUES (?,?,?,?,?,?)',
      [id, username, bcrypt.hashSync(password, 10), role, name, 'active']);
    writeAudit({ table: 'user', recordId: id, action: 'CREATE', req, after: { username, role, display_name: name } });
    return { id };
  });

  fastify.patch('/api/users/:id', guard, async (req, reply) => {
    const { id } = req.params;
    const target = get('SELECT * FROM user WHERE id = ?', [id]);
    if (!target) return reply.status(404).send({ error: '用户不存在' });
    const { role, display_name, status } = req.body || {};
    if (role !== undefined && !ROLES.includes(role)) return reply.status(400).send({ error: '角色无效' });
    if (status !== undefined && !STATUSES.includes(status)) return reply.status(400).send({ error: '状态无效' });
    const cols = [], params = [];
    if (role !== undefined) { cols.push('role = ?'); params.push(role); }
    if (display_name !== undefined) { cols.push('display_name = ?'); params.push(display_name); }
    if (status !== undefined) { cols.push('status = ?'); params.push(status); }
    if (!cols.length) return reply.status(400).send({ error: '没有可更新的字段' });
    // 保留至少一名启用管理员：仅当本次改动使 target 从"启用管理员"变为非启用管理员时校验。
    const nextRole = role !== undefined ? role : target.role;
    const nextStatus = status !== undefined ? status : target.status;
    const nextIsActiveAdmin = nextRole === 'admin' && (nextStatus == null || nextStatus === 'active');
    if (isActiveAdmin(target) && !nextIsActiveAdmin) {
      const remaining = countActiveAdmins() - 1;
      if (remaining <= 0) return reply.status(400).send({ error: '至少保留一个启用管理员' });
    }
    // 角色或状态发生变化时递增 token_version，令旧令牌立即失效。
    if ((role !== undefined && role !== target.role) || (status !== undefined && status !== target.status)) {
      cols.push('token_version = COALESCE(token_version, 0) + 1');
    }
    params.push(id);
    run(`UPDATE user SET ${cols.join(', ')} WHERE id = ?`, params);
    const user = get(`SELECT ${COLS} FROM user WHERE id = ?`, [id]);
    writeAudit({
      table: 'user', recordId: id, action: 'UPDATE', req,
      before: { role: target.role, display_name: target.display_name, status: target.status },
      after: { role: user.role, display_name: user.display_name, status: user.status },
    });
    return { success: true, user };
  });

  fastify.post('/api/users/:id/password', guard, async (req, reply) => {
    const { id } = req.params;
    const { password } = req.body || {};
    if (typeof password !== 'string' || !password) return reply.status(400).send({ error: '密码不能为空' });
    if (password.length < 8) return reply.status(400).send({ error: '密码至少 8 位' });
    if (!get('SELECT id FROM user WHERE id = ?', [id])) return reply.status(404).send({ error: '用户不存在' });
    run('UPDATE user SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?',
      [bcrypt.hashSync(password, 10), id]);
    writeAudit({ table: 'user', recordId: id, action: 'UPDATE', req, after: { password: 'changed' } });
    return { success: true };
  });

  fastify.delete('/api/users/:id', guard, async (req, reply) => {
    const { id } = req.params;
    if (id === req.user.id) return reply.status(400).send({ error: '不能删除自己' });
    const target = get('SELECT * FROM user WHERE id = ?', [id]);
    if (!target) return reply.status(404).send({ error: '用户不存在' });
    const remaining = countActiveAdmins() - (isActiveAdmin(target) ? 1 : 0);
    if (remaining <= 0) return reply.status(400).send({ error: '至少保留一个启用管理员' });
    run('DELETE FROM user WHERE id = ?', [id]);
    writeAudit({ table: 'user', recordId: id, action: 'DELETE', req, before: { username: target.username, role: target.role, status: target.status } });
    return { success: true };
  });
}
