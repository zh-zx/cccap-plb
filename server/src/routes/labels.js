import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { renderHtml, previewItems } from '../services/label-render.js';

const SHAPES = new Set(['rect', 'rounded', 'circle']);
const OUTPUT_KINDS = new Set(['html', 'zpl']);

function clampNum(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function validateTemplateBody(d) {
  if (!d || typeof d !== 'object') return { error: '参数无效' };
  const name = String(d.name || '').trim();
  if (!name || name.length > 100) return { error: '模板名称须为 1–100 字符' };
  const elements = d.elements === undefined ? [] : d.elements;
  if (!Array.isArray(elements) || elements.length > 200) return { error: 'elements 须为不超过 200 项的数组' };
  const shape = SHAPES.has(d.shape) ? d.shape : 'rect';
  const output_kind = OUTPUT_KINDS.has(d.output_kind) ? d.output_kind : 'html';
  return {
    v: {
      name,
      type: String(d.type || 'culture').slice(0, 32),
      width: clampNum(d.width, 50, 5, 300),
      height: clampNum(d.height, 30, 5, 300),
      shape,
      dpi: clampNum(d.dpi, 203, 72, 1200),
      output_kind,
      elements_json: JSON.stringify(elements),
    },
  };
}

// 标签模板 CRUD（共享：所有角色可读，admin/editor 可写）。渲染/预览为后续任务。
export default async function labelRoutes(fastify) {
  fastify.get('/api/labels/preview', { preHandler: [authMiddleware] }, async (req, reply) => {
    const kind = req.query.kind || 'culture';
    if (req.user.role === 'operator' && kind === 'fta_sample') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const t = get('SELECT * FROM label_template WHERE id=?', [req.query.template]);
    if (!t) return reply.status(404).send({ error: '无模板' });
    const items = await previewItems(kind, req.query.ids, { isolateOnly: req.user.role === 'operator' });
    const { labelsHtml } = await renderHtml(t, items);
    return { labelsHtml, count: items.length };
  });
  fastify.get('/api/labels/templates', { preHandler: [authMiddleware] }, async () =>
    ({ templates: all('SELECT * FROM label_template ORDER BY is_preset DESC, created_at DESC') }));
  fastify.get('/api/labels/templates/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const t = get('SELECT * FROM label_template WHERE id=?', [req.params.id]);
    if (!t) return reply.status(404).send({ error: '未找到' }); return { template: t };
  });
  fastify.post('/api/labels/templates', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const chk = validateTemplateBody(req.body);
    if (chk.error) return reply.status(400).send({ error: chk.error });
    const v = chk.v; const id = crypto.randomUUID();
    run("INSERT INTO label_template (id,name,type,width,height,shape,dpi,output_kind,elements_json,is_preset,created_by,updated_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,0,?,?,datetime('now'))",
      [id, v.name, v.type, v.width, v.height, v.shape, v.dpi, v.output_kind, v.elements_json, req.user.id, req.user.id]);
    writeAudit({ table: 'label_template', recordId: id, action: 'CREATE', req, after: { name: v.name } });
    return { id };
  });
  fastify.put('/api/labels/templates/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT id, name, is_preset FROM label_template WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '模板不存在' });
    if (cur.is_preset) return reply.status(400).send({ error: '预设模板不可修改，请另存为新模板' });
    const chk = validateTemplateBody(req.body);
    if (chk.error) return reply.status(400).send({ error: chk.error });
    const v = chk.v;
    run("UPDATE label_template SET name=?,type=?,width=?,height=?,shape=?,dpi=?,output_kind=?,elements_json=?,updated_by=?,version=version+1,updated_at=datetime('now') WHERE id=?",
      [v.name, v.type, v.width, v.height, v.shape, v.dpi, v.output_kind, v.elements_json, req.user.id, cur.id]);
    writeAudit({ table: 'label_template', recordId: cur.id, action: 'UPDATE', req, before: { name: cur.name }, after: { name: v.name } });
    return { success: true };
  });
  fastify.delete('/api/labels/templates/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const t = get('SELECT id, name, is_preset FROM label_template WHERE id=?', [req.params.id]);
    if (!t) return reply.status(404).send({ error: '模板不存在' });
    if (t.is_preset) return reply.status(400).send({ error: '预设模板不可删除' });
    run('DELETE FROM label_template WHERE id=?', [req.params.id]);
    writeAudit({ table: 'label_template', recordId: req.params.id, action: 'DELETE', req, before: { name: t.name } });
    return { success: true };
  });
}
