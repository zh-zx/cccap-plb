import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canOperate } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { nodePath } from '../services/fta-dna.js';
import { clampLimit } from '../lib/pagination.js';

// 巡检批次（v1.20.9）：操作员实际每支菌都看、只上报异常。批次先圈定检查范围（默认
// 全库在存，可选按存储位置），批内异常照常上报；「提交」时范围内未上报的菌株自动补
// 「正常」记录（issue 为空、status='normal'），让每支菌每次巡检都有迹可循。
const uuid = () => crypto.randomUUID();
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const CATEGORIES = ['activate', 'plate', 'tube'];

// 批次范围圈定的菌株集合：scope_type='all' → 全库在存；'location' → 定位节点及其全部
// 子节点（设备/层/盒任一档）下挂着在存冻存管的菌株。只有「在存」冻存管才算在库。
function scopeIsolates(b) {
  if (b.scope_type === 'location' && b.scope_node_id) {
    return all(`
      WITH RECURSIVE sub(id, depth) AS (
        SELECT id, 0 FROM storage_node WHERE id=?
        UNION ALL
        SELECT s.id, sub.depth + 1 FROM storage_node s JOIN sub ON s.parent_id = sub.id
        WHERE sub.depth < 16
      )
      SELECT DISTINCT i.id, i.isolate_no FROM isolate i
        JOIN tube t ON t.isolate_id = i.id AND t.status='在存'
       WHERE t.storage_node_id IN (SELECT id FROM sub)
       ORDER BY i.isolate_no`, [b.scope_node_id]);
  }
  return all(`SELECT DISTINCT i.id, i.isolate_no FROM isolate i
    JOIN tube t ON t.isolate_id = i.id AND t.status='在存' ORDER BY i.isolate_no`);
}

function batchView(b) {
  return { ...b, summary: b.status === 'submitted' ? { checked: b.checked_count, abnormal: b.abnormal_count, normal: b.normal_count } : null };
}

export default async function inspectionBatchRoutes(fastify) {
  // 创建批次（开始巡检）
  fastify.post('/api/inspection-batches', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const d = req.body || {};
    const scopeType = d.scope_type === 'location' ? 'location' : 'all';
    const category = CATEGORIES.includes(d.category) ? d.category : 'tube';
    let node = null;
    if (scopeType === 'location') {
      if (!d.scope_node_id) return reply.status(400).send({ error: '按位置巡检需选择存储位置' });
      node = get('SELECT id, name, domain FROM storage_node WHERE id=?', [d.scope_node_id]);
      if (!node) return reply.status(404).send({ error: '未找到存储位置' });
      if (req.user.role === 'operator' && (node.domain || 'isolate') === 'fta_dna') {
        return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
      }
    }
    const id = uuid();
    const operator = req.user.display_name || req.user.username;
    run('INSERT INTO inspection_batch (id,user_id,operator,inspect_date,scope_type,scope_node_id,scope_path,category,status) VALUES (?,?,?,?,?,?,?,?,?)',
      [id, req.user.id, operator, d.inspect_date || todayISO(), scopeType, scopeType === 'location' ? node.id : null,
        scopeType === 'location' ? (nodePath(node.id).path || node.name) : null, category, 'open']);
    writeAudit({ table: 'inspection_batch', recordId: id, action: 'CREATE', req, after: { scope_type: scopeType, scope_node_id: d.scope_node_id } });
    return batchView(get('SELECT * FROM inspection_batch WHERE id=?', [id]));
  });

  // 批次列表（?status=open | ?mine=1 本人 | limit）——操作员恢复中断批次、批次历史共用
  fastify.get('/api/inspection-batches', { preHandler: [authMiddleware] }, async (req) => {
    const { status, mine, limit = 30 } = req.query || {};
    const lim = clampLimit(limit, 30, 500);
    const conds = [], params = [];
    if (status) { conds.push('status=?'); params.push(status); }
    if (mine) { conds.push('user_id=?'); params.push(req.user.id); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM inspection_batch ${where} ORDER BY created_at DESC LIMIT ?`, [...params, lim]).map(batchView) };
  });

  fastify.get('/api/inspection-batches/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const b = get('SELECT * FROM inspection_batch WHERE id=?', [req.params.id]);
    if (!b) return reply.status(404).send({ error: '未找到' });
    const reported = get('SELECT COUNT(DISTINCT isolate_id) c FROM inspection WHERE batch_id=? AND issue IS NOT NULL', [b.id]).c;
    return { ...batchView(b), reported_count: reported };
  });

  // 提交批次：范围内未上报异常的菌株自动补「正常」记录（幂等拒绝重复提交）
  fastify.post('/api/inspection-batches/:id/submit', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const b = get('SELECT * FROM inspection_batch WHERE id=?', [req.params.id]);
    if (!b) return reply.status(404).send({ error: '未找到' });
    if (req.user.role === 'operator' && b.user_id !== req.user.id) {
      return reply.status(403).send({ error: '只能提交本人创建的巡检批次' });
    }
    if (b.status !== 'open') return reply.status(400).send({ error: '该批次已提交或已放弃' });

    const scoped = scopeIsolates(b);
    const reported = all('SELECT DISTINCT isolate_id, isolate_no FROM inspection WHERE batch_id=? AND issue IS NOT NULL', [b.id]);
    const reportedIds = new Set(reported.map(r => r.isolate_id));
    const normals = scoped.filter(s => !reportedIds.has(s.id));
    const operator = req.user.display_name || req.user.username;

    tx(() => {
      for (const s of normals) {
        run('INSERT INTO inspection (id,user_id,operator,inspect_date,category,isolate_id,isolate_no,issue,note,status,batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [uuid(), req.user.id, operator, b.inspect_date, b.category, s.id, s.isolate_no, null, null, 'normal', b.id]);
      }
      run("UPDATE inspection_batch SET status='submitted', submitted_at=datetime('now'), checked_count=?, abnormal_count=?, normal_count=? WHERE id=?",
        [scoped.length, reported.length, normals.length, b.id]);
    });
    writeAudit({ table: 'inspection_batch', recordId: b.id, action: 'SUBMIT', req,
      after: { checked: scoped.length, abnormal: reported.length, normal: normals.length } });
    return { checked: scoped.length, abnormal: reported.length, normal: normals.length,
      batch: batchView(get('SELECT * FROM inspection_batch WHERE id=?', [b.id])) };
  });

  // 放弃批次：直接关掉，不补任何「正常」记录（写错范围/临时中断的安全阀）
  fastify.post('/api/inspection-batches/:id/cancel', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const b = get('SELECT * FROM inspection_batch WHERE id=?', [req.params.id]);
    if (!b) return reply.status(404).send({ error: '未找到' });
    if (req.user.role === 'operator' && b.user_id !== req.user.id) {
      return reply.status(403).send({ error: '只能放弃本人创建的巡检批次' });
    }
    if (b.status !== 'open') return reply.status(400).send({ error: '该批次已提交或已放弃' });
    run("UPDATE inspection_batch SET status='cancelled', submitted_at=datetime('now') WHERE id=?", [b.id]);
    writeAudit({ table: 'inspection_batch', recordId: b.id, action: 'CANCEL', req });
    return { success: true };
  });
}
