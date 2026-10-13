import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { renderHtml, previewItems } from '../services/label-render.js';

// 标签模板 CRUD（共享：所有角色可读，admin/editor 可写）。渲染/预览为后续任务。
export default async function labelRoutes(fastify) {
  fastify.get('/api/labels/preview', { preHandler: [authMiddleware] }, async (req, reply) => {
    const t = get('SELECT * FROM label_template WHERE id=?', [req.query.template]);
    if (!t) return reply.status(404).send({ error: '无模板' });
    const items = await previewItems(req.query.kind || 'culture', req.query.ids);
    const { labelsHtml } = await renderHtml(t, items);
    return { labelsHtml, count: items.length };
  });
  fastify.get('/api/labels/templates', { preHandler: [authMiddleware] }, async () =>
    ({ templates: all('SELECT * FROM label_template ORDER BY is_preset DESC, created_at DESC') }));
  fastify.get('/api/labels/templates/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const t = get('SELECT * FROM label_template WHERE id=?', [req.params.id]);
    if (!t) return reply.status(404).send({ error: '未找到' }); return { template: t };
  });
  fastify.post('/api/labels/templates', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = crypto.randomUUID();
    run("INSERT INTO label_template (id,name,type,width,height,shape,dpi,output_kind,elements_json,is_preset,created_by,updated_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,0,?,?,datetime('now'))",
      [id, d.name, d.type || 'culture', +d.width || 50, +d.height || 30, d.shape || 'rect', +d.dpi || 203, d.output_kind || 'html', JSON.stringify(d.elements || []), req.user.id, req.user.id]);
    writeAudit({ table: 'label_template', recordId: id, action: 'CREATE', req, after: { name: d.name } });
    return { id };
  });
  fastify.put('/api/labels/templates/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body;
    run("UPDATE label_template SET name=?,type=?,width=?,height=?,shape=?,dpi=?,output_kind=?,elements_json=?,updated_by=?,version=version+1,updated_at=datetime('now') WHERE id=?",
      [d.name, d.type || 'culture', +d.width || 50, +d.height || 30, d.shape || 'rect', +d.dpi || 203, d.output_kind || 'html', JSON.stringify(d.elements || []), req.user.id, req.params.id]);
    return { success: true };
  });
  fastify.delete('/api/labels/templates/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const t = get('SELECT is_preset FROM label_template WHERE id=?', [req.params.id]);
    if (t && t.is_preset) return reply.status(400).send({ error: '预设模板不可删除' });
    run('DELETE FROM label_template WHERE id=?', [req.params.id]); return { success: true };
  });
}
