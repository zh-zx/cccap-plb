import crypto from 'crypto';
import { all, run, get } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { normalizeSample } from '../services/fta.js';

const uuid = () => crypto.randomUUID();
function like(v) { return `%${String(v ?? '')}%`; }

export default async function ftaRoutes(fastify) {
  // ---- 批次 ----
  fastify.get('/api/fta/batches', { preHandler: [authMiddleware] }, async (req) => {
    const { q, limit = 50, offset = 0 } = req.query;
    const where = q ? 'WHERE b.recipient LIKE ? OR b.batch_no LIKE ? OR b.country LIKE ?' : '';
    const params = q ? [like(q), like(q), like(q)] : [];
    const rows = all(`SELECT b.*, (SELECT SUM(quantity) FROM fta_return WHERE batch_id=b.id) AS returned_qty FROM fta_batch b ${where} ORDER BY b.created_at DESC LIMIT ? OFFSET ?`, [...params, +limit, +offset]);
    const total = get(`SELECT COUNT(*) c FROM fta_batch b ${where}`, params).c;
    return { rows, total };
  });
  fastify.post('/api/fta/batches', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run(`INSERT INTO fta_batch (id,batch_no,send_date,send_year,card_type,quantity,card_no_start,card_no_end,recipient,country,contact,address,courier,tracking_no,status,note,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, d.batch_no || d.card_no_start || id.slice(0, 8), d.send_date || null, d.send_year || null, d.card_type || null, +d.quantity || 0,
       d.card_no_start || null, d.card_no_end || null, d.recipient || null, d.country || null, d.contact || null, d.address || null,
       d.courier || null, d.tracking_no || null, d.status || 'issued', d.note || null, req.user.id]);
    return { id };
  });
  fastify.put('/api/fta/batches/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const cols = Object.keys(d).filter(k => ['send_date','send_year','card_type','quantity','card_no_start','card_no_end','recipient','country','contact','address','courier','tracking_no','status','note'].includes(k));
    if (cols.length) run(`UPDATE fta_batch SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => d[c]), req.params.id]);
    return { success: true };
  });
  fastify.get('/api/fta/batches/:id/returns', { preHandler: [authMiddleware] }, async (req) =>
    ({ rows: all('SELECT * FROM fta_return WHERE batch_id=? ORDER BY return_date DESC', [req.params.id]) }));
  fastify.post('/api/fta/batches/:id/returns', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run(`INSERT INTO fta_return (id,batch_id,return_date,return_year,sender,quantity,country,province,courier,tracking_no,note,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, req.params.id, d.return_date || null, d.return_year || null, d.sender || null, +d.quantity || 0, d.country || null, d.province || null, d.courier || null, d.tracking_no || null, d.note || null, req.user.id]);
    writeAudit({ table: 'fta_return', recordId: id, action: 'CREATE', req, after: { batch_id: req.params.id, quantity: d.quantity } });
    return { id };
  });

  // ---- 卡片 ----
  fastify.get('/api/fta/cards', { preHandler: [authMiddleware] }, async (req) => {
    const { q, batch_id, limit = 100, offset = 0 } = req.query;
    const conds = [], params = [];
    if (batch_id) { conds.push('batch_id=?'); params.push(batch_id); }
    if (q) { conds.push('card_no LIKE ?'); params.push(like(q)); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM fta_card ${where} ORDER BY card_no LIMIT ? OFFSET ?`, [...params, +limit, +offset]),
      total: get(`SELECT COUNT(*) c FROM fta_card ${where}`, params).c };
  });
  fastify.post('/api/fta/cards', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run(`INSERT INTO fta_card (id,card_no,batch_id,sample_count,storage_node_id,country,sample_year,province,return_date,note) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, d.card_no, d.batch_id || null, +d.sample_count || 1, d.storage_node_id || null, d.country || null, d.sample_year || null, d.province || null, d.return_date || null, d.note || null]);
    return { id };
  });

  // ---- 样品 ----
  fastify.get('/api/fta/samples', { preHandler: [authMiddleware] }, async (req) => {
    const { q, country, host, collect_year, result_status, limit = 50, offset = 0 } = req.query;
    const conds = [], params = [];
    if (q) { conds.push('(sample_no LIKE ? OR variety LIKE ? OR sampler LIKE ?)'); params.push(like(q), like(q), like(q)); }
    const filters = { country, host, collect_year, result_status };
    for (const [col, val] of Object.entries(filters)) if (val) { conds.push(`${col}=?`); params.push(val); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return {
      rows: all(`SELECT * FROM fta_sample ${where} ORDER BY sample_no LIMIT ? OFFSET ?`, [...params, +limit, +offset]),
      total: get(`SELECT COUNT(*) c FROM fta_sample ${where}`, params).c,
    };
  });
  fastify.get('/api/fta/samples/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const row = get('SELECT * FROM fta_sample WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到' }); return row;
  });
  fastify.post('/api/fta/samples', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const s = normalizeSample(req.body); const id = uuid();
    run(`INSERT INTO fta_sample (id,sample_no,card_id,well_no,host,variety,sampler,collect_year,collect_month,collect_day,nearby_town,longitude,latitude,country,province,old_card_no,note,extract_status,extract_date,extract_operator,dna_location_node_id,pcr_status,pcr_date,seq_status,seq_date,result_status,genotype_json,isolate_id,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, s.sample_no, s.card_id || null, s.well_no, s.host || null, s.variety || null, s.sampler || null, s.collect_year || null, s.collect_month || null, s.collect_day || null, s.nearby_town || null, s.longitude, s.latitude, s.country || null, s.province || null, s.old_card_no || null, s.note || null, s.extract_status || '未开始', s.extract_date || null, s.extract_operator || null, s.dna_location_node_id || null, s.pcr_status || '未开始', s.pcr_date || null, s.seq_status || '未开始', s.seq_date || null, s.result_status, s.genotype_json, s.isolate_id || null, req.user.id]);
    return { id };
  });
  fastify.patch('/api/fta/samples/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const allowed = ['host','variety','sampler','collect_year','collect_month','collect_day','nearby_town','longitude','latitude','country','province','old_card_no','note','extract_status','extract_date','extract_operator','dna_location_node_id','pcr_status','pcr_date','seq_status','seq_date','result_status','isolate_id','well_no'];
    const body = { ...req.body };
    if ('genotype' in body) { const n = normalizeSample({ genotype: body.genotype, result_status: body.result_status }); body.genotype_json = n.genotype_json; body.result_status = n.result_status; delete body.genotype; }
    const cols = Object.keys(body).filter(k => allowed.includes(k));
    if (cols.length) run(`UPDATE fta_sample SET ${cols.map(c => `${c}=?`).join(',')}, updated_at=datetime('now') WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    writeAudit({ table: 'fta_sample', recordId: req.params.id, action: 'UPDATE', req, after: body });
    return { sample: get('SELECT * FROM fta_sample WHERE id=?', [req.params.id]) };
  });
}
