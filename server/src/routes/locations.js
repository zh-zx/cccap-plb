import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { computeDue, cycleMonths } from '../services/isolate.js';
const uuid = () => crypto.randomUUID();
function safeMeta(s){ try { return JSON.parse(s) || {}; } catch { return {}; } }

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
  // 顶层设备（根）作为瓦片
  fastify.get('/api/locations/grid', { preHandler: [authMiddleware] }, async () => {
    const devices = all('SELECT * FROM storage_node WHERE parent_id IS NULL ORDER BY kind, name');
    return { node: null, view: 'tiles', childKind: 'device',
      tiles: devices.map(d => ({ id: d.id, kind: d.kind, name: d.name, code: d.code, meta: safeMeta(d.meta_json) })) };
  });
  // 某个节点的网格：box→孔位格(带占用/逾期)；device/其它→子节点瓦片
  fastify.get('/api/locations/:id/grid', { preHandler: [authMiddleware] }, async (req, reply) => {
    const node = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    if (!node) return reply.status(404).send({ error: '未找到' });
    if (node.kind === 'box') {
      const slots = all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY name', [node.id]);
      const cells = slots.map(s => {
        const tube = get("SELECT * FROM tube WHERE storage_node_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [s.id]);
        let occ = null;
        if (tube) {
          const iso = get('SELECT id,isolate_no,country,last_activation_date FROM isolate WHERE id=?', [tube.isolate_id]);
          const due = iso ? computeDue(iso.last_activation_date, cycleMonths(tube.medium)) : null;
          // 异常：该菌株是否有未解决的巡检（open）。实验室规模下每孔一次 EXISTS 足够。
          const abnormal = iso ? !!get("SELECT 1 FROM inspection WHERE isolate_id=? AND status='open' LIMIT 1", [iso.id]) : false;
          occ = { tubeId: tube.id, medium: tube.medium, isolateId: iso?.id || null, isolate_no: iso?.isolate_no || null, country: iso?.country || null, overdue: due?.overdue || false, due_soon: due?.due_soon || false, abnormal };
        }
        return { slotId: s.id, name: s.name, code: s.code, occupancy: occ };
      });
      const meta = safeMeta(node.meta_json);
      return { node: { id: node.id, name: node.name, kind: 'box' }, view: 'cells', rows: meta.rows || null, cols: meta.cols || null, cells };
    }
    const kids = all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY kind, name', [node.id]);
    const tiles = kids.map(k => {
      const occupied = get("SELECT COUNT(*) c FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE s.parent_id=? AND t.status='在存'", [k.id]).c;
      const total = get('SELECT COUNT(*) c FROM storage_node WHERE parent_id=?', [k.id]).c;
      return { id: k.id, kind: k.kind, name: k.name, code: k.code, occupied, total, meta: safeMeta(k.meta_json) };
    });
    const childKind = kids[0]?.kind || null;
    return { node: { id: node.id, name: node.name, kind: node.kind }, view: 'tiles', childKind, tiles };
  });
  fastify.post('/api/locations', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid(); const kind = d.kind || 'device';
    run('INSERT INTO storage_node (id,parent_id,kind,code,name,meta_json) VALUES (?,?,?,?,?,?)',
      [id, d.parent_id || null, kind, d.code || null, d.name || d.code || '', d.meta ? JSON.stringify(d.meta) : null]);
    let generated = 0;
    if (kind === 'box' && d.meta && d.meta.rows && d.meta.cols) {   // 建盒带行列 → 自动生成 A1.. 孔位
      const rows = Math.min(26, +d.meta.rows), cols = Math.min(60, +d.meta.cols);
      for (let r = 0; r < rows; r++) for (let c = 1; c <= cols; c++) {
        run('INSERT INTO storage_node (id,parent_id,kind,name) VALUES (?,?,?,?)', [uuid(), id, 'slot', `${String.fromCharCode(65 + r)}${c}`]);
        generated++;
      }
    }
    return { id, generated };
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
