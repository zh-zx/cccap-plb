import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { normalizeSequence, calcTm, calcMW } from '../services/primer.js';

import { clampLimit, clampOffset } from '../lib/pagination.js';

// 引物库（B 阶段）：单体 /api/primers 与引物对 /api/primer-pairs 的 CRUD。
// 读=登录、写=canEdit，写操作进审计。序列存库前大写归一；MW/Tm 未显式提供时按序列自动算，
// 显式带值视为手改覆盖直接存（显式传空 = 清除手改、回到自动算值）。
const PRIMER_COLS = ['name', 'sequence', 'mod_5p', 'mod_3p', 'purity', 'form', 'scale_nmol', 'od260', 'mw', 'tm',
  'conc', 'conc_unit', 'remaining', 'remaining_unit', 'low_threshold', 'tubes_remaining', 'location', 'supplier', 'order_no', 'order_date', 'note'];
const NUMERIC_COLS = new Set(['scale_nmol', 'od260', 'mw', 'tm', 'conc', 'remaining', 'low_threshold', 'tubes_remaining']);

const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
// 预期产物大小可填范围（如 450-500），按文本原样存；空串归 null
const strOrNull = (v) => { const s = String(v ?? '').trim(); return s === '' ? null : s; };
const sendSeqError = (reply, e) => reply.status(e.statusCode || 400).send({ error: e.message });

function validatePairIds(reply, forwardId, reverseId) {
  if (!forwardId || !reverseId) { reply.status(400).send({ error: '请选择正向与反向引物' }); return false; }
  if (forwardId === reverseId) { reply.status(400).send({ error: '正向与反向不能是同一条引物' }); return false; }
  const f = get('SELECT id FROM primer WHERE id=?', [forwardId]);
  const r = get('SELECT id FROM primer WHERE id=?', [reverseId]);
  if (!f || !r) { reply.status(400).send({ error: '正向或反向引物不存在（可能已被删除）' }); return false; }
  return true;
}

export default async function primerRoutes(fastify) {
  // ---- 引物单体 ----
  fastify.get('/api/primers', { preHandler: [authMiddleware] }, async (req) => {
    const { q, low, limit, offset } = req.query || {};
    const cond = [], params = [];
    if (q) {
      cond.push('(name LIKE ? OR sequence LIKE ? OR location LIKE ? OR supplier LIKE ? OR note LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like, like);
    }
    if (low) cond.push('remaining IS NOT NULL AND low_threshold IS NOT NULL AND remaining < low_threshold');
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const total = get(`SELECT COUNT(*) c FROM primer ${where}`, params).c;
    const lim = limit !== undefined ? clampLimit(limit, 100, 1000) : 1000;
    const off = offset !== undefined ? clampOffset(offset) : 0;
    return {
      total,
      rows: all(`SELECT * FROM primer ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [...params, lim, off]),
    };
  });

  fastify.get('/api/primers/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const row = get('SELECT * FROM primer WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '引物不存在' });
    return row;
  });

  fastify.post('/api/primers', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const b = req.body || {};
    if (!String(b.name || '').trim()) return reply.status(400).send({ error: '名称不能为空' });
    let seq;
    try { seq = normalizeSequence(b.sequence); } catch (e) { return sendSeqError(reply, e); }
    const id = crypto.randomUUID();
    const tm = numOrNull(b.tm) ?? calcTm(seq);
    const mw = numOrNull(b.mw) ?? calcMW(seq);
    run(`INSERT INTO primer (id, ${PRIMER_COLS.join(',')}) VALUES (?, ${PRIMER_COLS.map(() => '?').join(',')})`,
      [id, String(b.name).trim(), seq, b.mod_5p || null, b.mod_3p || null, b.purity || null, b.form || null,
        numOrNull(b.scale_nmol), numOrNull(b.od260), mw, tm,
        numOrNull(b.conc), b.conc_unit || null, numOrNull(b.remaining), b.remaining_unit || null, numOrNull(b.low_threshold), numOrNull(b.tubes_remaining),
        b.location || null, b.supplier || null, b.order_no || null, b.order_date || null, b.note || null]);
    writeAudit({ table: 'primer', recordId: id, action: 'CREATE', after: { name: b.name, sequence: seq }, req });
    return { id };
  });

  fastify.patch('/api/primers/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT * FROM primer WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '引物不存在' });
    const b = req.body || {};
    let seq = cur.sequence, seqChanged = false;
    if (b.sequence !== undefined) {
      try { seq = normalizeSequence(b.sequence); } catch (e) { return sendSeqError(reply, e); }
      seqChanged = seq !== cur.sequence;
    }
    // tm/mw：显式带数值=手改覆盖；显式传空=清手改回自动；改序列且未显式带=重算
    const tm = b.tm !== undefined ? (numOrNull(b.tm) ?? calcTm(seq)) : (seqChanged ? calcTm(seq) : cur.tm);
    const mw = b.mw !== undefined ? (numOrNull(b.mw) ?? calcMW(seq)) : (seqChanged ? calcMW(seq) : cur.mw);
    const name = b.name !== undefined ? String(b.name || '').trim() : cur.name;
    if (!name) return reply.status(400).send({ error: '名称不能为空' });
    const val = (f) => {
      if (b[f] === undefined) return cur[f];
      return NUMERIC_COLS.has(f) ? numOrNull(b[f]) : (String(b[f] ?? '') || null);
    };
    run(`UPDATE primer SET ${PRIMER_COLS.map(c => `${c}=?`).join(',')}, updated_at=datetime('now') WHERE id=?`,
      [name, seq, val('mod_5p'), val('mod_3p'), val('purity'), val('form'),
        val('scale_nmol'), val('od260'), mw, tm,
        val('conc'), val('conc_unit'), val('remaining'), val('remaining_unit'), val('low_threshold'), val('tubes_remaining'),
        val('location'), val('supplier'), val('order_no'), val('order_date'), val('note'), cur.id]);
    writeAudit({ table: 'primer', recordId: cur.id, action: 'UPDATE',
      before: { sequence: cur.sequence, tm: cur.tm, mw: cur.mw }, after: { sequence: seq, tm, mw }, req });
    return { success: true };
  });

  fastify.delete('/api/primers/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT id, name FROM primer WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '引物不存在' });
    const refs = all('SELECT name FROM primer_pair WHERE forward_id=? OR reverse_id=?', [cur.id, cur.id]);
    if (refs.length) return reply.status(400).send({ error: `该引物被引物对引用（${refs.map(r => r.name).join('、')}），请先删除对应引物对` });
    run('DELETE FROM primer WHERE id=?', [cur.id]);
    writeAudit({ table: 'primer', recordId: cur.id, action: 'DELETE', before: { name: cur.name }, req });
    return { success: true };
  });

  // ---- 引物对 ----
  const PAIR_JOIN = `SELECT pp.*, f.name AS forward_name, f.mod_5p AS forward_mod, f.mod_3p AS forward_mod_3p, f.tm AS forward_tm, f.sequence AS forward_sequence,
      r.name AS reverse_name, r.mod_3p AS reverse_mod, r.mod_5p AS reverse_mod_5p, r.tm AS reverse_tm, r.sequence AS reverse_sequence
    FROM primer_pair pp
    LEFT JOIN primer f ON f.id = pp.forward_id
    LEFT JOIN primer r ON r.id = pp.reverse_id`;

  fastify.get('/api/primer-pairs', { preHandler: [authMiddleware] }, async (req) => {
    const { q, limit, offset } = req.query || {};
    const cond = [], params = [];
    if (q) {
      cond.push('(pp.name LIKE ? OR pp.target LIKE ? OR pp.marker LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const total = get(`SELECT COUNT(*) c FROM primer_pair pp ${where}`, params).c;
    const lim = limit !== undefined ? clampLimit(limit, 100, 1000) : 1000;
    const off = offset !== undefined ? clampOffset(offset) : 0;
    return {
      total,
      rows: all(`${PAIR_JOIN} ${where} ORDER BY pp.created_at DESC LIMIT ? OFFSET ?`, [...params, lim, off]),
    };
  });

  fastify.post('/api/primer-pairs', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const b = req.body || {};
    if (!String(b.name || '').trim()) return reply.status(400).send({ error: '名称不能为空' });
    if (!validatePairIds(reply, b.forward_id, b.reverse_id)) return;
    const id = crypto.randomUUID();
    run('INSERT INTO primer_pair (id,name,forward_id,reverse_id,target,marker,expected_size,note) VALUES (?,?,?,?,?,?,?,?)',
      [id, String(b.name).trim(), b.forward_id, b.reverse_id, b.target || null, b.marker || null,
        strOrNull(b.expected_size), b.note || null]);
    writeAudit({ table: 'primer_pair', recordId: id, action: 'CREATE', after: { name: b.name }, req });
    return { id };
  });

  fastify.patch('/api/primer-pairs/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT * FROM primer_pair WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '引物对不存在' });
    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name || '').trim() : cur.name;
    if (!name) return reply.status(400).send({ error: '名称不能为空' });
    const forward_id = b.forward_id !== undefined ? b.forward_id : cur.forward_id;
    const reverse_id = b.reverse_id !== undefined ? b.reverse_id : cur.reverse_id;
    if (!validatePairIds(reply, forward_id, reverse_id)) return;
    run(`UPDATE primer_pair SET name=?, forward_id=?, reverse_id=?, target=?, marker=?, expected_size=?, note=?, updated_at=datetime('now') WHERE id=?`,
      [name, forward_id, reverse_id,
        b.target !== undefined ? (b.target || null) : cur.target,
        b.marker !== undefined ? (b.marker || null) : cur.marker,
        b.expected_size !== undefined ? strOrNull(b.expected_size) : cur.expected_size,
        b.note !== undefined ? (b.note || null) : cur.note,
        cur.id]);
    writeAudit({ table: 'primer_pair', recordId: cur.id, action: 'UPDATE', req });
    return { success: true };
  });

  fastify.delete('/api/primer-pairs/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT id, name FROM primer_pair WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '引物对不存在' });
    run('DELETE FROM primer_pair WHERE id=?', [cur.id]);
    writeAudit({ table: 'primer_pair', recordId: cur.id, action: 'DELETE', before: { name: cur.name }, req });
    return { success: true };
  });
}
