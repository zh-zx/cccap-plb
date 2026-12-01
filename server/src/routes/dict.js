import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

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
    const dup = get('SELECT id FROM code_value WHERE group_code=? AND code=?', [group_code, code]);
    if (dup) return reply.status(400).send({ error: `分组「${group_code}」下已存在代码「${code}」` });
    const id = crypto.randomUUID();
    run('INSERT INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [id, group_code, code, title_zh || code, title_en || '', sort_order || 0]);
    writeAudit({ table: 'code_value', recordId: id, action: 'CREATE', req, after: { group_code, code, title_zh: title_zh || code } });
    return { id };
  });
  // 编辑既有项（改代码会牵动已引用该代码的记录，故仅管理员；与新增/删除同权限档）
  fastify.put('/api/dict/:id', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT * FROM code_value WHERE id = ?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '字典项不存在' });
    const b = req.body || {};
    const group_code = b.group_code !== undefined ? String(b.group_code).trim() : cur.group_code;
    const code = b.code !== undefined ? String(b.code).trim() : cur.code;
    if (!group_code || !code) return reply.status(400).send({ error: 'group_code 与 code 不能为空' });
    const dup = get('SELECT id FROM code_value WHERE group_code=? AND code=? AND id<>?', [group_code, code, cur.id]);
    if (dup) return reply.status(400).send({ error: `分组「${group_code}」下已存在代码「${code}」` });
    const title_zh = b.title_zh !== undefined ? String(b.title_zh).trim() : cur.title_zh;
    const title_en = b.title_en !== undefined ? String(b.title_en).trim() : cur.title_en;
    const sort_order = b.sort_order !== undefined ? (+b.sort_order || 0) : cur.sort_order;
    run('UPDATE code_value SET group_code=?, code=?, title_zh=?, title_en=?, sort_order=? WHERE id=?',
      [group_code, code, title_zh, title_en, sort_order, cur.id]);
    writeAudit({ table: 'code_value', recordId: cur.id, action: 'UPDATE', req, before: { group_code: cur.group_code, code: cur.code, title_zh: cur.title_zh }, after: { group_code, code, title_zh } });
    return { success: true };
  });
  fastify.delete('/api/dict/:id', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    const cur = get('SELECT group_code, code, title_zh FROM code_value WHERE id = ?', [req.params.id]);
    run('DELETE FROM code_value WHERE id = ?', [req.params.id]);
    if (cur) writeAudit({ table: 'code_value', recordId: req.params.id, action: 'DELETE', req, before: cur });
    return { success: true };
  });
}
