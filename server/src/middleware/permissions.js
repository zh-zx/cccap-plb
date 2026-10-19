export function requireRole(...roles) {
  return async function (request, reply) {
    if (!request.user) return reply.status(401).send({ error: '未登录' });
    if (!roles.includes(request.user.role)) return reply.status(403).send({ error: '权限不足' });
  };
}
export const adminOnly = requireRole('admin');
export const canEdit = requireRole('admin', 'editor');
export const canOperate = requireRole('admin', 'editor', 'operator');
