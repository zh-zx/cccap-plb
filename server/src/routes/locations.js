import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
const uuid = () => crypto.randomUUID();

export default async function locationsRoutes(fastify) {
  fastify.get('/api/locations', { preHandler: [authMiddleware] }, async (req) => {
    const { parent, root } = req.query;
    if (root) return { rows: all('SELECT * FROM storage_node WHERE parent_id IS NULL ORDER BY kind, name') };
    if (parent) return { rows: all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY name', [parent]) };
    return { rows: all('SELECT * FROM storage_node ORDER BY name LIMIT 500') };
  });
  fastify.get('/api/locations/:id/path', { preHandler: [authMiddleware] }, async (req) => {
    const parts = []; let cur = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    while (cur) { parts.unshift(cur.name || cur.code); cur = cur.parent_id ? get('SELECT * FROM storage_node WHERE id=?', [cur.parent_id]) : null; }
    return { path: parts.join(' / ') };
  });
  fastify.post('/api/locations', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run('INSERT INTO storage_node (id,parent_id,kind,code,name,meta_json) VALUES (?,?,?,?,?,?)',
      [id, d.parent_id || null, d.kind || 'device', d.code || null, d.name || d.code || '', d.meta ? JSON.stringify(d.meta) : null]);
    return { id };
  });
  fastify.delete('/api/locations/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const kids = get('SELECT COUNT(*) c FROM storage_node WHERE parent_id=?', [req.params.id]).c;
    if (kids) return reply.status(400).send({ error: '请先删除子节点' });
    const used = get('SELECT COUNT(*) c FROM tube WHERE storage_node_id=?', [req.params.id]).c;
    if (used) return reply.status(400).send({ error: '该位置仍有冻存管' });
    run('DELETE FROM storage_node WHERE id=?', [req.params.id]);
    return { success: true };
  });
}
