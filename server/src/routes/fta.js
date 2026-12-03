import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { all, run, get, tx, tableSignature } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { clampLimit, clampOffset } from '../lib/pagination.js';
import { normalizeSample, serializeGenotypes } from '../services/fta.js';
import { PROVINCE_CODE, allocateMany, previewAllocation, parseSampleNo } from '../services/fta-numbering.js';
import { analyzeSampling, confirmSampling, uploadDir, buildSamplingTemplate } from '../services/fta-sampling-import.js';
import { analyzeSsr, confirmSsr } from '../services/fta-ssr-import.js';
import { nodePath, dnaBoxStats, parseWell } from '../services/fta-dna.js';
import { archiveBoxes, archiveBoxDetail, cardSamples, resolveCardLocation, locateCard } from '../services/fta-archive.js';
import { getSettingInt } from '../db/settings.js';
import { readPartWithLimit } from '../lib/upload-safety.js';

const uuid = () => crypto.randomUUID();
function like(v) { return `%${String(v ?? '')}%`; }

// 年份下拉选项缓存（v1.25.5 资源占用加固）：两条全表 DISTINCT 扫描在每次列表请求都会执行，
// 而结果几乎不变。以 fta_card + fta_sample 的表版本签名（COUNT + MAX(rowid) + 写入代数）为键缓存，
// 任意写入（含 UPDATE 采集年/卡年份）都会立刻使缓存失效，读到的永远是最新选项；JSON 结构不变。
let sampleYearOptionsCache = null;
function sampleYearOptions() {
  const sig = `${tableSignature('fta_card')}|${tableSignature('fta_sample')}`;
  if (sampleYearOptionsCache && sampleYearOptionsCache.sig === sig) return sampleYearOptionsCache;
  // 年份下拉选项：全表去重（不随筛选缩水），与 year 筛选同口径（卡 sample_year ∪ 散样 collect_year），降序
  const year_options = all(`SELECT DISTINCT y FROM (
    SELECT sample_year AS y FROM fta_card WHERE sample_year IS NOT NULL AND sample_year != ''
    UNION SELECT collect_year AS y FROM fta_sample WHERE card_id IS NULL AND collect_year IS NOT NULL AND collect_year != ''
  ) ORDER BY CAST(y AS INTEGER) DESC`).map((r) => String(r.y));
  // 采集年份下拉选项：全样品 collect_year 去重（挂卡样品的采集年可能与卡批次年份不同），降序
  const collect_year_options = all("SELECT DISTINCT collect_year AS y FROM fta_sample WHERE collect_year IS NOT NULL AND collect_year != '' ORDER BY CAST(y AS INTEGER) DESC").map((r) => String(r.y));
  sampleYearOptionsCache = { sig, year_options, collect_year_options };
  return sampleYearOptionsCache;
}

// 样品列表「进度」档位（7 档，顺序即流程序）：推算规则与 client/src/pages/fta/Samples.tsx 的
// StageProgress 语义一致（结果已出 > 任一阶段失败 > 任一阶段进行中 > 最远已完成阶段的下一步 > 未开始）。
// PROGRESS_SQL 主查询与 progress_counts 计数查询复用同一常量，避免两处漂移。
const PROGRESS_STAGES = ['未开始', '进行中', '失败', '已到 PCR', '已到 测序', '待出结果', '已出结果'];
const PROGRESS_SQL = `CASE
  WHEN f.result_status IN ('成功','Failed','存疑','对照') THEN '已出结果'
  WHEN '失败' IN (f.extract_status, f.pcr_status, f.seq_status) THEN '失败'
  WHEN '进行中' IN (f.extract_status, f.pcr_status, f.seq_status) THEN '进行中'
  WHEN f.seq_status = '完成' THEN '待出结果'
  WHEN f.pcr_status = '完成' THEN '已到 测序'
  WHEN f.extract_status = '完成' THEN '已到 PCR'
  ELSE '未开始'
END`;

// F1 收样登记参数校验（preview 与 registries 共用）；通过返回 v，失败返回 error（中文）
function validateRegistry(input = {}) {
  const country = String(input.country || '').trim().toUpperCase();
  if (!country) return { error: '来源地区必填' };
  // 地区码统一 ISO 3166-1 alpha-2（2 位字母）；3 位码防再犯（2026-11-13 字典 IDN/GEO/IND 曾混 3 位）
  if (!/^[A-Z]{2}$/.test(country)) return { error: '地区码必须是 2 位字母（ISO 3166-1 alpha-2，如 ID、TH、CN）' };
  const year = String(input.year ?? '').trim();
  if (!/^\d{4}$/.test(year)) return { error: '样品年份必须是 4 位数字（如 2026）' };
  const sampleCount = input.sample_count === undefined || input.sample_count === '' ? 2 : Number(input.sample_count);
  if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 4) return { error: '每卡样品数必须是 1–4 的整数' };
  const quantity = Number(input.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 200) return { error: '卡片数量必须是 1–200 的整数' };
  let provCode = null, provName = null;
  if (country === 'CN') {
    provName = String(input.province || '').trim();
    provCode = provName ? PROVINCE_CODE[provName] : null;
    if (!provCode) return { error: '来源地区为中国时，省份必填且须在省码映射表内（请从下拉选择）' };
  }
  return { v: { country, year, sampleCount, quantity, provCode, provName } };
}

export default async function ftaRoutes(fastify) {
  // v1.20.12 需求 6：FTA 卡管理对 operator 全面关闭——前端隐藏不算防护，后端 403 是最终防线。
  // 插件级 hook 先跑 authMiddleware（查库核验账号状态、token_version 与实时 role），再拦 operator，
  // 杜绝旧 JWT 中过期角色或已禁用账号绕过。
  fastify.addHook('preHandler', async (req, reply) => {
    await authMiddleware(req, reply);
    if (reply.sent) return;
    if (req.user?.role === 'operator') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
  });
  // ---- 批次 ----
  fastify.get('/api/fta/batches', { preHandler: [authMiddleware] }, async (req) => {
    const { q, limit = 50, offset = 0, sort, dir } = req.query;
    const lim = clampLimit(limit, 50, 500), off = clampOffset(offset);
    const where = q ? 'WHERE b.recipient LIKE ? OR b.batch_no LIKE ? OR b.country LIKE ?' : '';
    const params = q ? [like(q), like(q), like(q)] : [];
    // 排序白名单（returned_qty 是聚合别名，ORDER BY 别名合法）；未指定 = 默认建批时间倒序（现行为）
    const SORT_COLS = { batch_no: 'b.batch_no', card_no_start: 'b.card_no_start', send_date: 'b.send_date', send_year: 'b.send_year', card_type: 'b.card_type', quantity: 'b.quantity', returned_qty: 'returned_qty', recipient: 'b.recipient', country: 'b.country', tracking_no: 'b.tracking_no' };
    const sortCol = SORT_COLS[sort] || 'b.created_at';
    const sortDir = dir === 'asc' ? 'ASC' : 'DESC';
    const rows = all(`SELECT b.*, (SELECT SUM(quantity) FROM fta_return WHERE batch_id=b.id) AS returned_qty FROM fta_batch b ${where} ORDER BY ${sortCol} ${sortDir}, b.created_at DESC LIMIT ? OFFSET ?`, [...params, lim, off]);
    const total = get(`SELECT COUNT(*) c FROM fta_batch b ${where}`, params).c;
    return { rows, total };
  });
  fastify.post('/api/fta/batches', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run(`INSERT INTO fta_batch (id,batch_no,send_date,send_year,card_type,quantity,card_no_start,card_no_end,recipient,country,contact,address,courier,tracking_no,status,note,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, d.batch_no || d.card_no_start || id.slice(0, 8), d.send_date || null, d.send_year || null, d.card_type || null, +d.quantity || 0,
       d.card_no_start || null, d.card_no_end || null, d.recipient || null, d.country || null, d.contact || null, d.address || null,
       d.courier || null, d.tracking_no || null, d.status || 'issued', d.note || null, req.user.id]);
    writeAudit({ table: 'fta_batch', recordId: id, action: 'CREATE', req, after: { batch_no: d.batch_no || d.card_no_start, quantity: +d.quantity || 0, country: d.country } });
    return { id };
  });
  fastify.put('/api/fta/batches/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const cols = Object.keys(d).filter(k => ['send_date','send_year','card_type','quantity','card_no_start','card_no_end','recipient','country','contact','address','courier','tracking_no','status','note'].includes(k));
    if (cols.length) {
      run(`UPDATE fta_batch SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => d[c]), req.params.id]);
      writeAudit({ table: 'fta_batch', recordId: req.params.id, action: 'UPDATE', req, after: Object.fromEntries(cols.map(c => [c, d[c]])) });
    }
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

  // ---- 收样台账（按回收流水聚合）+ 回收流水编辑 ----
  // 行 = fta_return 回收流水；卡/样品聚合用相关子查询（fta_card.return_id 关联），无 GROUP BY 对齐问题。
  // sampled_count = 流水下样品中已补采样信息（host 非空）的数量，前端用它算采样信息比例。
  fastify.get('/api/fta/ledger', { preHandler: [authMiddleware] }, async (req) => {
    const { q, country, year, limit = 50, offset = 0 } = req.query;
    const lim = clampLimit(limit, 50, 500), off = clampOffset(offset);
    const conds = [], params = [];
    if (q) { conds.push('(r.sender LIKE ? OR r.tracking_no LIKE ? OR r.country LIKE ? OR r.note LIKE ?)'); params.push(like(q), like(q), like(q), like(q)); }
    if (country) { conds.push('r.country=?'); params.push(country); }
    if (year) { conds.push('r.return_year=?'); params.push(year); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const rows = all(`SELECT r.*,
      (SELECT COUNT(*) FROM fta_card c WHERE c.return_id=r.id) AS card_count,
      (SELECT COUNT(*) FROM fta_sample s JOIN fta_card c2 ON s.card_id=c2.id WHERE c2.return_id=r.id) AS sample_count,
      (SELECT MIN(c3.card_no) FROM fta_card c3 WHERE c3.return_id=r.id) AS card_no_first,
      (SELECT MAX(c4.card_no) FROM fta_card c4 WHERE c4.return_id=r.id) AS card_no_last,
      (SELECT COUNT(*) FROM fta_sample s2 JOIN fta_card c5 ON s2.card_id=c5.id WHERE c5.return_id=r.id AND s2.host IS NOT NULL AND s2.host!='') AS sampled_count
      FROM fta_return r ${where} ORDER BY COALESCE(r.return_date,'') DESC, r.created_at DESC LIMIT ? OFFSET ?`,
      [...params, lim, off]);
    const total = get(`SELECT COUNT(*) c FROM fta_return r ${where}`, params).c;
    return { rows, total };
  });

  // 手动补录回收流水（历史收样补账）：不分配编号、不建卡建样。可选「首卡号–末卡号」把段内
  // 尚未挂在其它流水上的既有卡挂到本流水（已挂的跳过），让台账的卡数/样品数/编号段/查看样品生效。
  fastify.post('/api/fta/returns', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const d = req.body || {};
    if (!/^\d{4}$/.test(String(d.return_year || ''))) return reply.status(400).send({ error: '样品年份必须是 4 位数字（如 2019）' });
    if (!d.country) return reply.status(400).send({ error: '请选择来源地区' });
    const first = String(d.card_no_first || '').trim(), last = String(d.card_no_last || '').trim();
    if (!!first !== !!last) return reply.status(400).send({ error: '首卡号与末卡号要同时填写（或都留空）' });
    const pf = first ? parseSampleNo(first) : null;
    const pl = last ? parseSampleNo(last) : null;
    const sameNumericScope = !!(pf && pl && pf.cc === pl.cc && pf.year === pl.year && (pf.prov || '') === (pl.prov || ''));
    if (first && last) {
      if (sameNumericScope) {
        if (pf.serial > pl.serial) return reply.status(400).send({ error: '首卡号序号应不大于末卡号（如 TH-2019-01 至 TH-2019-40）' });
      } else if (first > last) {
        return reply.status(400).send({ error: '首卡号应不大于末卡号（如 TH-2019-01 至 TH-2019-40）' });
      }
    }
    const id = uuid();
    const out = tx((h) => {
      h.run(`INSERT INTO fta_return (id,batch_id,return_date,return_year,sender,quantity,country,province,courier,tracking_no,note,created_by) VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?)`,
        [id, d.return_date || null, String(d.return_year), d.sender || null, +d.quantity || 0, String(d.country), d.province || null, d.courier || null, d.tracking_no || null, d.note || null, req.user.id]);
      let linked = 0, skipped = 0;
      if (first && last) {
        let candidates;
        if (sameNumericScope) {
          // 按标准编号数值序比对：避免字典序把 TH-2019-100..399 误吞进 TH-2019-01..40
          const prefix = pf.cc === 'CN' ? `CN-${pf.year}-${pf.prov}%` : `${pf.cc}-${pf.year}-%`;
          candidates = h.all('SELECT id, card_no, return_id FROM fta_card WHERE card_no LIKE ?', [prefix]).filter((c) => {
            const p = parseSampleNo(c.card_no);
            return p && p.cc === pf.cc && p.year === pf.year && (p.prov || '') === (pf.prov || '') && p.serial >= pf.serial && p.serial <= pl.serial;
          });
        } else {
          candidates = h.all('SELECT id, card_no, return_id FROM fta_card WHERE card_no>=? AND card_no<=?', [first, last]);
        }
        for (const c of candidates) {
          if (c.return_id) { skipped++; continue; }
          h.run('UPDATE fta_card SET return_id=? WHERE id=?', [id, c.id]);
          linked++;
        }
      }
      return { linked, skipped };
    });
    writeAudit({ table: 'fta_return', recordId: id, action: 'CREATE', req, after: { return_year: d.return_year, country: d.country, quantity: d.quantity, linked_cards: out.linked } });
    return { id, linked_cards: out.linked, skipped_cards: out.skipped };
  });

  // 编辑回收流水：白名单列；quantity 转 Number（非法/负数忽略该项，不强转）；其余字符串 trim 后空串归 null。
  // 白名单不含 return_year/batch_id/created_by 等派生与系统列，传入即忽略。
  fastify.put('/api/fta/returns/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const row = get('SELECT * FROM fta_return WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到该回收流水' });
    const b = req.body || {};
    const body = {};
    if ('quantity' in b) {
      const qn = Number(b.quantity);
      if (String(b.quantity).trim() !== '' && Number.isFinite(qn) && qn >= 0) body.quantity = qn;
    }
    for (const col of ['return_date', 'sender', 'courier', 'tracking_no', 'note', 'country', 'province']) {
      if (col in b) body[col] = String(b[col] ?? '').trim() || null;
    }
    const cols = Object.keys(body);
    if (cols.length) run(`UPDATE fta_return SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    writeAudit({ table: 'fta_return', recordId: req.params.id, action: 'UPDATE', req, after: body });
    return { return: get('SELECT * FROM fta_return WHERE id=?', [req.params.id]) };
  });

  // ---- 卡片 ----
  fastify.get('/api/fta/cards', { preHandler: [authMiddleware] }, async (req) => {
    const { q, batch_id, limit = 100, offset = 0 } = req.query;
    const lim = clampLimit(limit, 100, 500), off = clampOffset(offset);
    const conds = [], params = [];
    if (batch_id) { conds.push('batch_id=?'); params.push(batch_id); }
    if (q) { conds.push('card_no LIKE ?'); params.push(like(q)); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM fta_card ${where} ORDER BY card_no LIMIT ? OFFSET ?`, [...params, lim, off]),
      total: get(`SELECT COUNT(*) c FROM fta_card ${where}`, params).c };
  });
  fastify.post('/api/fta/cards', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run(`INSERT INTO fta_card (id,card_no,batch_id,sample_count,storage_node_id,country,sample_year,province,return_date,note) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, d.card_no, d.batch_id || null, +d.sample_count || 1, d.storage_node_id || null, d.country || null, d.sample_year || null, d.province || null, d.return_date || null, d.note || null]);
    writeAudit({ table: 'fta_card', recordId: id, action: 'CREATE', req, after: { card_no: d.card_no, country: d.country, sample_year: d.sample_year } });
    return { id };
  });

  // ---- 样品 ----
  // F5：列表带孔位数据（dna_well=孔位名 / dna_box=所属盒名），未入盒为 null；JOIN 只加列不动原字段。
  // 进度筛选/计数复用 PROGRESS_SQL；year=样品年份：挂卡样品取所属卡的 sample_year，散样（card_id 为空）取自身 collect_year。
  fastify.get('/api/fta/samples', { preHandler: [authMiddleware] }, async (req) => {
    const { q, country, host, collect_year, result_status, progress, year, sort, dir, limit = 50, offset = 0 } = req.query;
    const lim = clampLimit(limit, 50, 500), off = clampOffset(offset);
    const conds = [], params = [];
    if (q) { conds.push('(f.sample_no LIKE ? OR f.variety LIKE ? OR f.sampler LIKE ?)'); params.push(like(q), like(q), like(q)); }
    const filters = { country: 'f.country', host: 'f.host', collect_year: 'f.collect_year', result_status: 'f.result_status' };
    for (const [key, col] of Object.entries(filters)) if (req.query[key]) { conds.push(`${col}=?`); params.push(req.query[key]); }
    if (year) { conds.push('(c.sample_year=? OR (f.card_id IS NULL AND f.collect_year=?))'); params.push(year, year); }
    // 列头排序白名单（防注入：只认表内键）。sample_no 用自然序三键——纯字典序会让 BD-2024-10 排到 BD-2024-100 后面；
    // 键序 = 前缀（CC-YYYY-）+ 序号位数 + 序号，本库 1545 行全部满足 8 字符前缀结构。
    const SAMPLE_SORTS = {
      sample_no: (d) => `substr(f.sample_no,1,8) ${d}, length(substr(f.sample_no,9)) ${d}, substr(f.sample_no,9) ${d}`,
      country: (d) => `f.country ${d}`,
      host: (d) => `f.host ${d}`,
      collect_year: (d) => `f.collect_year ${d}`,
      result_status: (d) => `f.result_status ${d}`,
    };
    const sortFn = SAMPLE_SORTS[sort] || SAMPLE_SORTS.sample_no;
    const dirSql = dir === 'desc' ? 'DESC' : 'ASC';
    // 计数用快照：progress_counts 不受 progress 自身筛选影响（受其余全部筛选影响）
    const baseConds = [...conds], baseParams = [...params];
    // 进度筛选：白名单外的值忽略不报错（宽容处理，避免前端状态不同步炸列表）
    if (PROGRESS_STAGES.includes(progress)) { conds.push(`${PROGRESS_SQL}=?`); params.push(progress); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const baseWhere = baseConds.length ? 'WHERE ' + baseConds.join(' AND ') : '';
    const rows = all(`SELECT f.*, sn.name AS dna_well, sn.parent_id AS dna_box_id, bx.name AS dna_box FROM fta_sample f
      LEFT JOIN storage_node sn ON sn.id=f.dna_location_node_id
      LEFT JOIN storage_node bx ON bx.id=sn.parent_id
      LEFT JOIN fta_card c ON f.card_id=c.id ${where} ORDER BY ${sortFn(dirSql)}, f.rowid LIMIT ? OFFSET ?`, [...params, lim, off]);
    // total 与 rows 同 WHERE（JOIN fta_card 供 year 条件使用；card.id 主键不会造成行翻倍）
    const total = get(`SELECT COUNT(*) c FROM fta_sample f
      LEFT JOIN fta_card c ON f.card_id=c.id ${where}`, params).c;
    // 各进度档计数：7 档键齐全（0 也给）
    const progress_counts = Object.fromEntries(PROGRESS_STAGES.map((p) => [p, 0]));
    for (const r of all(`SELECT ${PROGRESS_SQL} AS progress, COUNT(*) AS n FROM fta_sample f
      LEFT JOIN fta_card c ON f.card_id=c.id ${baseWhere} GROUP BY ${PROGRESS_SQL}`, baseParams)) {
      if (r.progress in progress_counts) progress_counts[r.progress] = r.n;
    }
    // 年份下拉选项：全表去重（不随筛选缩水），与 year 筛选同口径（卡 sample_year ∪ 散样 collect_year），降序；
    // 下拉选项与「采集年份」选项按表签名缓存，写入后立即可见最新值（v1.25.5）
    const { year_options, collect_year_options } = sampleYearOptions();
    return { rows, total, progress_counts, year_options, collect_year_options };
  });
  fastify.get('/api/fta/samples/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const row = get('SELECT * FROM fta_sample WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到' });
    // F3 时间线：样品挂卡时带回卡号与卡片回收日期（「收样」一环）；散样 card=null
    let card = null;
    if (row.card_id) {
      const c = get('SELECT card_no, return_date FROM fta_card WHERE id=?', [row.card_id]);
      if (c) card = { card_no: c.card_no, return_date: c.return_date };
    }
    // F5：DNA 孔位解析成完整位置路径（设备 / 层 / 盒 / 孔），未入盒为 null
    let dna_location = null;
    if (row.dna_location_node_id) {
      const w = nodePath(row.dna_location_node_id);
      if (w.node) dna_location = { node_id: row.dna_location_node_id, well: w.node.name || w.node.code || null, path: w.path };
    }
    return { ...row, card, dna_location };
  });
  fastify.post('/api/fta/samples', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const s = normalizeSample(req.body); const id = uuid();
    if (s.dna_location_node_id) {
      const n = get('SELECT id, domain FROM storage_node WHERE id=?', [s.dna_location_node_id]);
      if (!n) return reply.status(400).send({ error: 'DNA 存储位置不存在' });
      if ((n.domain || 'isolate') !== 'fta_dna') return reply.status(400).send({ error: 'DNA 只能存放在 FTA DNA 域的存储位置中' });
    }
    if (s.card_id && s.well_no != null) {
      const dup = get('SELECT id, sample_no FROM fta_sample WHERE card_id=? AND well_no=? LIMIT 1', [s.card_id, s.well_no]);
      if (dup) return reply.status(409).send({ error: `该 FTA 卡的 ${s.well_no} 号孔已有样品 ${dup.sample_no}，请更换孔位` });
    }
    const isoId = s.isolate_id ? String(s.isolate_id).trim() : null;
    if (isoId && !get('SELECT id FROM isolate WHERE id=?', [isoId])) {
      return reply.status(400).send({ error: '关联的菌株不存在' });
    }
    tx((h) => {
      if (isoId) h.run("UPDATE fta_sample SET isolate_id=NULL, updated_at=datetime('now') WHERE isolate_id=?", [isoId]);
      h.run(`INSERT INTO fta_sample (id,sample_no,card_id,well_no,host,variety,sampler,collect_year,collect_month,collect_day,nearby_town,longitude,latitude,country,province,old_card_no,note,extract_status,extract_date,extract_operator,dna_location_node_id,pcr_status,pcr_date,seq_status,seq_date,result_status,genotype_json,isolate_id,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, s.sample_no, s.card_id || null, s.well_no, s.host || null, s.variety || null, s.sampler || null, s.collect_year || null, s.collect_month || null, s.collect_day || null, s.nearby_town || null, s.longitude, s.latitude, s.country || null, s.province || null, s.old_card_no || null, s.note || null, s.extract_status || '未开始', s.extract_date || null, s.extract_operator || null, s.dna_location_node_id || null, s.pcr_status || '未开始', s.pcr_date || null, s.seq_status || '未开始', s.seq_date || null, s.result_status, s.genotype_json, isoId, req.user.id]);
      if (isoId) h.run('UPDATE isolate SET source_sample_id=? WHERE id=?', [id, isoId]);
    });
    writeAudit({ table: 'fta_sample', recordId: id, action: 'CREATE', req, after: { sample_no: s.sample_no, country: s.country, result_status: s.result_status } });
    return { id };
  });
  fastify.patch('/api/fta/samples/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = get('SELECT * FROM fta_sample WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '未找到' });
    const allowed = ['host','variety','sampler','collect_year','collect_month','collect_day','nearby_town','longitude','latitude','country','province','old_card_no','note','extract_status','extract_date','extract_operator','dna_location_node_id','pcr_status','pcr_date','seq_status','seq_date','result_status','genotype_json','isolate_id','well_no','seq_batch_id','result_file_path'];
    const body = { ...(req.body || {}) };
    if ('genotype' in body) { const n = normalizeSample({ genotype: body.genotype, result_status: body.result_status }); body.genotype_json = n.genotype_json; body.result_status = n.result_status; delete body.genotype; }
    else if ('genotype_json' in body) {
      // 直接传 genotype_json 时必须校验/规整为合法 JSON 字符串数组，避免损坏统计页 json_each
      if (body.genotype_json === null || body.genotype_json === '') body.genotype_json = '[]';
      else if (Array.isArray(body.genotype_json)) body.genotype_json = serializeGenotypes(body.genotype_json);
      else if (typeof body.genotype_json === 'string') {
        try {
          const parsed = JSON.parse(body.genotype_json);
          if (!Array.isArray(parsed)) return reply.status(400).send({ error: 'genotype_json 必须是 JSON 字符串数组' });
          body.genotype_json = serializeGenotypes(parsed);
        } catch {
          return reply.status(400).send({ error: 'genotype_json 不是合法的 JSON 数组' });
        }
      } else {
        return reply.status(400).send({ error: 'genotype_json 必须是 JSON 字符串数组' });
      }
    }
    // 经纬度边界守卫
    if ('latitude' in body && body.latitude !== null && body.latitude !== '') {
      const lat = Number(body.latitude);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) return reply.status(400).send({ error: '纬度必须在 -90 到 90 之间' });
      body.latitude = lat;
    } else if (body.latitude === '') body.latitude = null;
    if ('longitude' in body && body.longitude !== null && body.longitude !== '') {
      const lng = Number(body.longitude);
      if (!Number.isFinite(lng) || lng < -180 || lng > 180) return reply.status(400).send({ error: '经度必须在 -180 到 180 之间' });
      body.longitude = lng;
    } else if (body.longitude === '') body.longitude = null;
    // FTA 同卡同孔唯一守卫
    if ('well_no' in body) {
      if (body.well_no === null || body.well_no === '') {
        body.well_no = null;
      } else {
        const w = Number(body.well_no);
        if (!Number.isInteger(w) || w < 1 || w > 96) return reply.status(400).send({ error: 'FTA 卡孔号须为 1–96 的正整数' });
        body.well_no = w;
        if (cur.card_id) {
          const dup = get('SELECT id, sample_no FROM fta_sample WHERE card_id=? AND well_no=? AND id!=? LIMIT 1', [cur.card_id, w, cur.id]);
          if (dup) return reply.status(409).send({ error: `该 FTA 卡的 ${w} 号孔已有样品 ${dup.sample_no}，请更换孔位` });
        }
      }
    }
    // DNA 存储分域守卫：单样编辑同样只能绑定 fta_dna 域节点（空/null = 清空位置）
    if ('dna_location_node_id' in body) {
      const nid = body.dna_location_node_id ? String(body.dna_location_node_id).trim() : null;
      if (nid) {
        const node = get('SELECT id, domain FROM storage_node WHERE id=?', [nid]);
        if (!node) return reply.status(400).send({ error: 'DNA 存储位置不存在' });
        if ((node.domain || 'isolate') !== 'fta_dna') return reply.status(400).send({ error: 'DNA 只能存放在 FTA DNA 域的存储位置中' });
      }
      body.dna_location_node_id = nid;
    }
    // 菌株关联校验与双向同步准备
    if ('isolate_id' in body) {
      const iid = body.isolate_id ? String(body.isolate_id).trim() : null;
      if (iid && !get('SELECT id FROM isolate WHERE id=?', [iid])) {
        return reply.status(400).send({ error: '关联的菌株不存在' });
      }
      body.isolate_id = iid;
    }
    // F6：seq_batch_id 非空时必须是真实存在的送测批次（空/null = 移出批次）；result_file_path 限长
    if ('seq_batch_id' in body && body.seq_batch_id != null && String(body.seq_batch_id).trim() !== '') {
      const bid = String(body.seq_batch_id).trim();
      if (!get('SELECT id FROM fta_seq_batch WHERE id=?', [bid])) return reply.status(400).send({ error: '送测批次不存在，请刷新送测批次列表后重试' });
      body.seq_batch_id = bid;
    }
    if ('result_file_path' in body && body.result_file_path != null) {
      const p = String(body.result_file_path).trim();
      if (p.length > 500) return reply.status(400).send({ error: '结果文件路径过长（最多 500 个字符）' });
      body.result_file_path = p || null;
    }
    const cols = Object.keys(body).filter(k => allowed.includes(k));
    if (cols.length) {
      tx((h) => {
        if ('isolate_id' in body && body.isolate_id !== cur.isolate_id) {
          if (cur.isolate_id) h.run('UPDATE isolate SET source_sample_id=NULL WHERE id=? AND source_sample_id=?', [cur.isolate_id, cur.id]);
          if (body.isolate_id) {
            h.run("UPDATE fta_sample SET isolate_id=NULL, updated_at=datetime('now') WHERE isolate_id=? AND id!=?", [body.isolate_id, cur.id]);
            h.run('UPDATE isolate SET source_sample_id=? WHERE id=?', [cur.id, body.isolate_id]);
          }
        }
        h.run(`UPDATE fta_sample SET ${cols.map(c => `${c}=?`).join(',')}, updated_at=datetime('now') WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
      });
    }
    writeAudit({ table: 'fta_sample', recordId: req.params.id, action: 'UPDATE', req, after: body });
    return { sample: get('SELECT * FROM fta_sample WHERE id=?', [req.params.id]) };
  });

  // ---- F3 阶段流转：批量阶段更新（轻量列，不建流转表）----
  // 阶段 → 列名固定白名单（列名不进 SQL 拼接的动态面）；pcr/seq 无操作人列，忽略传入的 operator
  const STAGE_COLS = {
    extract: { status: 'extract_status', date: 'extract_date', operator: 'extract_operator' },
    pcr: { status: 'pcr_status', date: 'pcr_date' },
    seq: { status: 'seq_status', date: 'seq_date' },
  };
  fastify.post('/api/fta/samples/batch-stage', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const b = req.body || {};
    // ids：非空数组，去重（元素逐个转字符串，空值剔除），上限 500
    if (!Array.isArray(b.ids) || b.ids.length === 0) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    const ids = [...new Set(b.ids.map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!ids.length) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    if (ids.length > 500) return reply.status(400).send({ error: '一次最多批量更新 500 个样品' });
    const cols = STAGE_COLS[b.stage];
    if (!cols) return reply.status(400).send({ error: 'stage 只能是 extract（提取）/pcr/seq' });
    const status = String(b.status ?? '').trim();
    if (!status || status.length > 20) return reply.status(400).send({ error: '状态必填且不超过 20 个字符' });
    // 业务日期：可空=只改状态（该阶段日期列保持原值，操作人也一并跳过）
    const date = b.date == null || b.date === '' ? null : String(b.date);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply.status(400).send({ error: '日期格式须为 YYYY-MM-DD（如 2026-11-12）' });
    const operator = String(b.operator ?? '').trim();
    if (operator.length > 50) return reply.status(400).send({ error: '操作人不超过 50 个字符' });
    const setPairs = [[cols.status, status]];
    if (date) {
      setPairs.push([cols.date, date]);
      if (cols.operator) setPairs.push([cols.operator, operator || null]);
    }
    const setSql = setPairs.map(([c]) => `${c}=?`).join(', ');
    const setVals = setPairs.map(([, v]) => v);
    let updated = 0;
    tx((h) => {
      for (const id of ids) {
        const r = h.run(`UPDATE fta_sample SET ${setSql}, updated_at=datetime('now') WHERE id=?`, [...setVals, id]);
        updated += r.changes || 0;
      }
    });
    writeAudit({ table: 'fta_sample', recordId: `batch-stage:${b.stage}`, action: 'BATCH_STAGE', req, after: { ids, stage: b.stage, status, date, operator: cols.operator ? operator : undefined, updated } });
    return { updated, ids };
  });

  // ---- F1 编号引擎：预览（不落库）+ 收样登记 ----
  fastify.get('/api/fta/numbering/preview', { preHandler: [authMiddleware] }, async (req, reply) => {
    const chk = validateRegistry(req.query);
    if (chk.error) return reply.status(400).send({ error: chk.error });
    const { country, year, sampleCount, quantity, provName } = chk.v;
    const total = sampleCount * quantity;
    const sample_nos = previewAllocation({ country, year, province: provName, count: total });
    // 卡号 = 该卡首样品号（存量惯例）
    const card_nos = sample_nos.filter((_, i) => i % sampleCount === 0);
    return { card_nos, sample_nos, total_samples: total };
  });

  fastify.post('/api/fta/registries', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const chk = validateRegistry(req.body);
    if (chk.error) return reply.status(400).send({ error: chk.error });
    const { country, year, sampleCount, quantity, provCode, provName } = chk.v;
    const d = req.body || {};
    // 省份按卡存「国标码 省名」（如「53 云南省」，与存量样品一致）；非 CN 为 null
    const cardProvince = country === 'CN' ? `${provCode} ${provName}` : null;
    const result = tx((h) => {
      const total = sampleCount * quantity;
      // 计数器分配与建卡建样同事务：中途失败整体回滚，不产生空洞编号
      const sample_nos = allocateMany({ country, year, province: provName, count: total }, h);
      // 收样登记即一次回收事件：总是建一条 fta_return 流水（quantity=卡片数）
      const return_id = uuid();
      h.run(`INSERT INTO fta_return (id,batch_id,return_date,return_year,sender,quantity,country,province,courier,tracking_no,note,created_by) VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?)`,
        [return_id, d.received_date || null, year, d.sender || null, quantity, country, cardProvince, d.courier || null, d.tracking_no || null, d.note || null, req.user.id]);
      const card_nos = [];
      for (let i = 0; i < quantity; i++) {
        const nos = sample_nos.slice(i * sampleCount, (i + 1) * sampleCount);
        const cardId = uuid();
        h.run(`INSERT INTO fta_card (id,card_no,sample_count,country,sample_year,province,return_date,return_id) VALUES (?,?,?,?,?,?,?,?)`,
          [cardId, nos[0], sampleCount, country, year, cardProvince, d.received_date || null, return_id]);
        nos.forEach((no, w) => h.run(`INSERT INTO fta_sample (id,sample_no,card_id,well_no,country,province,created_by) VALUES (?,?,?,?,?,?,?)`,
          [uuid(), no, cardId, w + 1, country, cardProvince, req.user.id]));
        card_nos.push(nos[0]);
      }
      writeAudit({ table: 'fta_registry', recordId: return_id, action: 'CREATE', req, after: { country, year, quantity, sample_count: sampleCount, card_nos } });
      return { return_id, card_nos, sample_nos };
    });
    return { return_id: result.return_id, card_count: quantity, sample_count_total: quantity * sampleCount, card_nos: result.card_nos, sample_nos: result.sample_nos };
  });

  // ---- F2 采样信息表导入（AsiaBlight Sampling Form）----
  const SAMPLING_MODES = ['fill_blank', 'overwrite'];
  // 预览响应用轻量字段（provided/sampling_json 只留内部写入用，不回传）
  const pubMatch = ({ row_index, sample_no, card_no, will_update, skipped_existing }) => ({ row_index, sample_no, card_no, will_update, skipped_existing });

  fastify.post('/api/fta/sampling-import', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const maxMb = getSettingInt('upload.max_mb', 30);
    const maxBytes = maxMb * 1024 * 1024;
    let buf = null, filename = '';
    const fields = {};
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') { buf = await readPartWithLimit(part, maxBytes); filename = part.filename || ''; }
        else fields[part.fieldname] = part.value;
      }
    } catch (e) {
      if (e.statusCode === 413) return reply.status(413).send({ error: `文件超过上传上限（${maxMb}MB）` });
      throw e;
    }
    if (!buf || !buf.length) return reply.status(400).send({ error: '没有文件' });
    const mode = fields.mode || 'fill_blank';
    if (!SAMPLING_MODES.includes(mode)) return reply.status(400).send({ error: 'mode 只能是 fill_blank（仅补空）或 overwrite（覆盖）' });
    let plan;
    try { plan = analyzeSampling(buf, { mode }); } catch (e) { return reply.status(400).send({ error: `解析失败：${e.message}` }); }
    // 归档：文件存 uploads/ + fta_import 档案（needs_prep 也留档，便于追溯前置处理）
    const dir = uploadDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const id = uuid();
    const rawExt = path.extname(filename || '').toLowerCase();
    const safeExt = ['.xlsx', '.xls', '.csv'].includes(rawExt) ? rawExt : '.xlsx';
    const storedPath = path.join(dir, `${id}${safeExt}`);
    fs.writeFileSync(storedPath, buf);
    const meta = { identity: plan.identity, mode, country_map: plan.country_map, country_unknown: plan.country_unknown };
    run(`INSERT INTO fta_import (id, kind, filename, stored_path, meta_json, total_rows, matched_count, unmatched_json, imported_by, note) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, 'sampling', filename, storedPath, JSON.stringify(meta), plan.total_rows, plan.matched.length, JSON.stringify(plan.unmatched), req.user.id, plan.identity.kind === 'none' ? 'needs_prep' : null]);
    if (plan.identity.kind === 'none') {
      // 诊断文案：带出最接近的候选列命中情况，提示常见踩坑（前导零 / 全角字符 / 样品未登记）
      const cand = (plan.needs_prep.column_candidates || [])[0];
      const diag = cand
        ? `共识别 ${plan.needs_prep.columns_seen || plan.headers.length} 列 × ${plan.total_rows} 行数据，最接近的一列「${cand.column}」也只命中 ${Math.max(cand.s_hit, cand.c_hit)}/${cand.total} 行。`
        : '';
      return reply.status(422).send({
        import_id: id, needs_prep: true,
        form_card_nos: plan.needs_prep.form_card_nos, system_cards: plan.needs_prep.system_cards,
        year_mode: plan.needs_prep.year_mode, country_mode: plan.needs_prep.country_mode,
        columns_seen: plan.needs_prep.columns_seen, column_candidates: plan.needs_prep.column_candidates,
        total_rows: plan.total_rows,
        error: `请先做前置处理：在表中加一列填入系统样品编号（或卡号）再上传。${diag} 常见原因：编号写法与系统不一致（少了前导零如 TH-2026-1，或混入全角横线如 TH—2026—01），或这批样品还没登记进系统。表内「FTA Card No.」与系统现有卡号的对照见下方清单。`,
      });
    }
    return { import_id: id, total_rows: plan.total_rows, identity: plan.identity, mode, matched: plan.matched.map(pubMatch), unmatched: plan.unmatched, country_map: plan.country_map };
  });

  // 采样信息空白模板下载：内容见 buildSamplingTemplate（service，可直测）
  fastify.get('/api/fta/sampling-template', { preHandler: [authMiddleware] }, async (req, reply) => {
    const buffer = buildSamplingTemplate();
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('Content-Disposition', 'attachment; filename="sampling-form-template.xlsx"');
    return reply.send(buffer);
  });

  fastify.post('/api/fta/sampling-import/:id/confirm', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const rec = get('SELECT * FROM fta_import WHERE id=? AND kind=?', [req.params.id, 'sampling']);
    if (!rec) return reply.status(404).send({ error: '导入记录不存在' });
    const mode = (req.body && req.body.mode) || 'fill_blank';
    if (!SAMPLING_MODES.includes(mode)) return reply.status(400).send({ error: 'mode 只能是 fill_blank（仅补空）或 overwrite（覆盖）' });
    // 按归档文件重新分析再写入：不依赖预览时点的库状态，确认即所见
    let result;
    try { result = confirmSampling(rec.stored_path, mode); } catch (e) {
      if (e.needs_prep) return reply.status(422).send({ needs_prep: true, form_card_nos: e.needs_prep.form_card_nos, system_cards: e.needs_prep.system_cards, error: e.message });
      return reply.status(400).send({ error: e.message });
    }
    writeAudit({ table: 'fta_sampling_import', recordId: rec.id, action: 'CONFIRM', req, after: { filename: rec.filename, mode, updated: result.updated, total_rows: rec.total_rows } });
    let meta = {};
    try { meta = rec.meta_json ? JSON.parse(rec.meta_json) : {}; } catch { /* meta 损坏则重建 */ }
    meta.confirmed_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
    meta.confirmed_mode = mode;
    meta.confirmed_updated = result.updated;
    run('UPDATE fta_import SET meta_json=? WHERE id=?', [JSON.stringify(meta), rec.id]);
    return { import_id: rec.id, mode, filename: rec.filename, updated: result.updated, details: result.items };
  });

  fastify.get('/api/fta/imports', { preHandler: [authMiddleware] }, async () => ({
    rows: all('SELECT id, kind, filename, stored_path, meta_json, total_rows, matched_count, imported_by, imported_at, note FROM fta_import ORDER BY imported_at DESC, rowid DESC LIMIT 200'),
  }));

  // ---- F4 SSR 结果 xlsx 自动导入（两阶段，与 F2 同款；mode 复用 SAMPLING_MODES）----
  // 预览响应用轻量字段（_genotype/_alleles_json 只留内部写入用，不回传）
  const pubSsrMatch = ({ row_index, sample_id, sample_no, card_no, genotype_old, genotype_new, result_status_new, alleles_old, alleles_new, duplicates, writes }) =>
    ({ row_index, sample_id, sample_no, card_no, genotype_old, genotype_new, result_status_new, alleles_old, alleles_new, duplicates, writes });

  fastify.post('/api/fta/ssr-import', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const maxMb = getSettingInt('upload.max_mb', 30);
    const maxBytes = maxMb * 1024 * 1024;
    let buf = null, filename = '';
    const fields = {};
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') { buf = await readPartWithLimit(part, maxBytes); filename = part.filename || ''; }
        else fields[part.fieldname] = part.value;
      }
    } catch (e) {
      if (e.statusCode === 413) return reply.status(413).send({ error: `文件超过上传上限（${maxMb}MB）` });
      throw e;
    }
    if (!buf || !buf.length) return reply.status(400).send({ error: '没有文件' });
    const mode = fields.mode || 'fill_blank';
    if (!SAMPLING_MODES.includes(mode)) return reply.status(400).send({ error: 'mode 只能是 fill_blank（仅补空）或 overwrite（覆盖）' });
    // override：手动指定列（0 起列序号），前端解析失败面板的下拉传来
    let override = null;
    if (fields.override) {
      try { override = JSON.parse(fields.override); } catch { return reply.status(400).send({ error: 'override 不是合法的 JSON' }); }
      if (override === null || typeof override !== 'object' || Array.isArray(override)) return reply.status(400).send({ error: 'override 必须是对象（{ sample_col, genotype_col }，0 起列序号或 null）' });
      const okCol = (v) => v == null || (Number.isInteger(v) && v >= 0);
      if (!okCol(override.sample_col) || !okCol(override.genotype_col)) return reply.status(400).send({ error: 'override 的 sample_col/genotype_col 必须是 ≥0 的整数或 null' });
      if (override.sample_col == null && override.genotype_col == null) override = null;
    }
    // 归档（成功与解析失败都留档；note='parse_failed' 便于追溯）
    const archiveFile = () => {
      const dir = uploadDir();
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const id = uuid();
      const rawExt = path.extname(filename || '').toLowerCase();
      const safeExt = ['.xlsx', '.xls', '.csv'].includes(rawExt) ? rawExt : '.xlsx';
      const storedPath = path.join(dir, `${id}${safeExt}`);
      fs.writeFileSync(storedPath, buf);
      return { id, storedPath };
    };
    let plan;
    try { plan = analyzeSsr(buf, { mode, override }); } catch (e) {
      // e.headers 存在 = 列探测失败（422，带 detected headers 让前端手动指定列）；否则文件损坏（400）
      const { id, storedPath } = archiveFile();
      run(`INSERT INTO fta_import (id, kind, filename, stored_path, meta_json, total_rows, matched_count, unmatched_json, imported_by, note) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [id, 'ssr', filename, storedPath, JSON.stringify({ mode, override, error: e.message }), null, 0, '[]', req.user.id, 'parse_failed']);
      if (e.headers !== undefined) {
        return reply.status(422).send({ import_id: id, error: e.message, headers: e.headers, mode, override: override || null });
      }
      return reply.status(400).send({ error: `解析失败：${e.message}` });
    }
    const { id, storedPath } = archiveFile();
    const meta = { mode, override, identity: plan.identity, genotype_dist: plan.genotype_dist };
    run(`INSERT INTO fta_import (id, kind, filename, stored_path, meta_json, total_rows, matched_count, unmatched_json, imported_by, note) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, 'ssr', filename, storedPath, JSON.stringify(meta), plan.total_rows, plan.matched.length, JSON.stringify(plan.unmatched), req.user.id, null]);
    return { import_id: id, headers: plan.headers, total_rows: plan.total_rows, identity: plan.identity, mode, matched: plan.matched.map(pubSsrMatch), unmatched: plan.unmatched, genotype_dist: plan.genotype_dist };
  });

  fastify.post('/api/fta/ssr-import/:id/confirm', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const rec = get('SELECT * FROM fta_import WHERE id=? AND kind=?', [req.params.id, 'ssr']);
    if (!rec) return reply.status(404).send({ error: '导入记录不存在' });
    const mode = (req.body && req.body.mode) || 'fill_blank';
    if (!SAMPLING_MODES.includes(mode)) return reply.status(400).send({ error: 'mode 只能是 fill_blank（仅补空）或 overwrite（覆盖）' });
    // 按归档文件重新分析再写入：不依赖预览时点的库状态；override 与预览一致（body 优先，缺省回落档案 meta）
    let meta = {};
    try { meta = rec.meta_json ? JSON.parse(rec.meta_json) : {}; } catch { /* meta 损坏则重建 */ }
    const override = (req.body && req.body.override) || meta.override || null;
    let result;
    try { result = confirmSsr(rec.stored_path, mode, override); } catch (e) {
      if (e.headers !== undefined) return reply.status(422).send({ error: e.message, headers: e.headers });
      return reply.status(400).send({ error: e.message });
    }
    writeAudit({ table: 'fta_ssr_import', recordId: rec.id, action: 'CONFIRM', req, after: { filename: rec.filename, mode, updated: result.updated, total_rows: rec.total_rows } });
    meta.confirmed_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
    meta.confirmed_mode = mode;
    meta.confirmed_updated = result.updated;
    run('UPDATE fta_import SET meta_json=? WHERE id=?', [JSON.stringify(meta), rec.id]);
    return { import_id: rec.id, mode, filename: rec.filename, updated: result.updated, details: result.items };
  });

  // ---- F5 DNA 96 孔盒：批量入盒 + 盒清单 + 盒网格 ----
  // 非实时补录原则：不强制「提取完成才能入盒」，UI 引导从已提取样品批量入盒，但接口不做流程门。
  const MAX_DNA_LOAD = 96;

  // 批量入盒：ids 逐个落到盒内空孔。自动分配 = 从盒内第一个空孔起按 A1..H12 行列序连续排；
  // start_well（如 'B3'）指定起始孔；孔被任何东西占着（在存冻存管 / 已有 DNA）就跳过继续找下一个空孔。
  fastify.post('/api/fta/samples/batch-dna-load', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const b = req.body || {};
    // ids：非空数组，去重去空，上限 96（一盒最多 96 孔，多于此数必然放不下）
    if (!Array.isArray(b.ids) || b.ids.length === 0) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    const ids = [...new Set(b.ids.map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!ids.length) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    if (ids.length > MAX_DNA_LOAD) return reply.status(400).send({ error: `一次最多入盒 ${MAX_DNA_LOAD} 个样品（一盒最多 96 孔）` });
    const boxNodeId = String(b.box_node_id ?? '').trim();
    if (!boxNodeId) return reply.status(400).send({ error: 'box_node_id 必填（要放入的存储盒）' });
    const box = get('SELECT * FROM storage_node WHERE id=?', [boxNodeId]);
    if (!box || box.kind !== 'box') return reply.status(400).send({ error: 'box_node_id 必须是存储盒（kind=box）节点' });
    // 分域守卫（最终防线）：FTA DNA 只能入 FTA DNA 域的盒——防止前端筛选失效或旧缓存把 DNA 放进菌域盒。
    if ((box.domain || 'isolate') !== 'fta_dna') return reply.status(400).send({ error: '该盒不在 FTA DNA 域。FTA DNA 与菌株分开存放，请到「存储位置」切到 FTA DNA 域后选择或新建保存盒' });
    // 样品存在性：不存在的 id 拒绝（避免静默漏放）
    const phIds = ids.map(() => '?').join(',');
    const sampleRows = all(`SELECT id, sample_no FROM fta_sample WHERE id IN (${phIds})`, ids);
    const found = new Map(sampleRows.map(r => [r.id, r]));
    const missing = ids.filter(id => !found.has(id));
    if (missing.length) return reply.status(400).send({ error: `有 ${missing.length} 个样品 id 不存在（如 ${missing[0]}），请刷新列表后重试` });

    const st = dnaBoxStats(boxNodeId);
    if (!st.slots.length) return reply.status(400).send({ error: '该盒没有任何孔位（slot），请先在存储模块给盒生成孔位' });
    if (st.free < ids.length) return reply.status(400).send({ error: `该盒空孔不足：剩 ${st.free} 个空孔，还差 ${ids.length - st.free} 个孔` });

    // 起始孔：默认从盒头扫描（首个空孔自然成为第一个落点）；给 start_well 则从该孔起（不存在则 400）
    let startIdx = 0;
    if (b.start_well != null && String(b.start_well).trim() !== '') {
      const sw = String(b.start_well).trim().toUpperCase();
      const idx = st.slots.findIndex(s => String(s.name || '').trim().toUpperCase() === sw);
      if (idx < 0) return reply.status(400).send({ error: `起始孔 ${sw} 在该盒中不存在（盒内孔位形如 ${st.slots[0]?.name || 'A1'}…）` });
      startIdx = idx;
    }
    // 从起始孔起逐孔扫描（走到盒尾自动回绕到盒头一遍）：空孔依序落样；被占的孔记入 skipped_wells
    const chosen = [], skippedWells = [];
    for (let i = 0; chosen.length < ids.length && i < st.slots.length; i++) {
      const s = st.slots[(startIdx + i) % st.slots.length];
      if (st.ftaMap.has(s.id) || st.tubeSet.has(s.id)) { skippedWells.push(s.name); continue; }
      chosen.push(s);
    }

    // tx 内逐样品写 dna_location_node_id（指向 slot 节点）+ updated_at；输入顺序 = 孔位顺序
    const loaded = tx((h) => {
      const out = [];
      for (let i = 0; i < ids.length; i++) {
        const sm = found.get(ids[i]); const slot = chosen[i];
        h.run(`UPDATE fta_sample SET dna_location_node_id=?, updated_at=datetime('now') WHERE id=?`, [slot.id, sm.id]);
        out.push({ sample_id: sm.id, sample_no: sm.sample_no, well: slot.name });
      }
      return out;
    });
    writeAudit({
      table: 'fta_sample', recordId: `batch-dna-load:${boxNodeId}`, action: 'BATCH_DNA_LOAD', req,
      after: { box_node_id: boxNodeId, box_name: box.name || box.code || '', ids, mapping: loaded.map(l => ({ sample_no: l.sample_no, well: l.well })), skipped_wells: skippedWells },
    });
    return {
      loaded: loaded.map(l => ({ sample_id: l.sample_id, sample_no: l.sample_no, well: l.well })),
      box: { node_id: boxNodeId, title: nodePath(boxNodeId).path },
      skipped_wells: skippedWells,
    };
  });

  // 可用 DNA 盒清单：只列 FTA DNA 域的盒（用户裁决：FTA DNA 与菌株分开存放，不混域；含空盒——空盒才能作为入盒目标）。
  // title=「设备 / 层 / 盒」完整路径；fta_used=已有 FTA DNA 的孔数；tube_used=被在存冻存管占的孔数。
  fastify.get('/api/fta/dna-boxes', { preHandler: [authMiddleware] }, async () => {
    const boxes = all("SELECT * FROM storage_node WHERE kind='box' AND COALESCE(domain,'isolate')='fta_dna' ORDER BY name");
    const rows = boxes.map(bx => {
      const st = dnaBoxStats(bx.id);
      return {
        node_id: bx.id, name: bx.name || bx.code || '', title: nodePath(bx.id).path,
        capacity: st.capacity, used: st.used, free: st.free, fta_used: st.fta_used, tube_used: st.tube_used,
      };
    });
    return { rows };
  });

  // 单盒 96 孔网格：每孔 well 名 + 占用者（FTA DNA：样品号+结果状态；空孔 sample=null）。
  // tube=true 表示该孔被在存冻存管占着（对 DNA 不可用）。rows/cols 由孔名推导（非规则命名的盒为 null，前端流式排）。
  fastify.get('/api/fta/dna-boxes/:nodeId', { preHandler: [authMiddleware] }, async (req, reply) => {
    const box = get('SELECT * FROM storage_node WHERE id=?', [req.params.nodeId]);
    if (!box || box.kind !== 'box') return reply.status(404).send({ error: '未找到该存储盒' });
    const st = dnaBoxStats(box.id);
    const cells = st.slots.map(s => {
      const fta = st.ftaMap.get(s.id) || null;
      return {
        slot_id: s.id, well: s.name,
        sample: fta ? { sample_id: fta.sample_id, sample_no: fta.sample_no, result_status: fta.result_status } : null,
        tube: st.tubeSet.has(s.id),
      };
    });
    let rows = null, cols = null;
    const parsed = st.slots.map(s => parseWell(s.name));
    // 矩阵化只在「单字母行 + 数字列」的规则命名下进行；st001 这类历史前缀名 parseWell 会宽容解析成
    // 「第 S 行」，推导出的行列矩阵失真 → 退回流式排（cells 原序，前端按 rows/cols=null 走 flow）。
    if (st.slots.length && parsed.every(Boolean) && st.slots.every(s => /^([A-Za-z])(\d+)$/.test(String(s.name || '').trim()))) {
      rows = Math.max(...parsed.map(p => p.row)) + 1;
      cols = Math.max(...parsed.map(p => p.col)) + 1;
    }
    return {
      box: { node_id: box.id, name: box.name || box.code || '', title: nodePath(box.id).path },
      capacity: st.capacity, used: st.used, free: st.free, fta_used: st.fta_used, tube_used: st.tube_used,
      rows, cols, cells,
    };
  });

  // ---- F6 送测批次 + 结果文件 ----
  // 批次号计数器：复用 fta_no_counter，scope='SEQ-<年>'，格式 SEQ-2026-001（三位补零）。
  // 年取送测业务日期的年（非实时补录原则），缺省落当年。手填号被占用时自动编号跳过不撞车。
  function nextSeqBatchNo(sentDate) {
    const year = /^\d{4}-/.test(String(sentDate || '')) ? String(sentDate).slice(0, 4) : String(new Date().getFullYear());
    const scope = `SEQ-${year}`;
    return tx((h) => {
      const row = h.get('SELECT next_no FROM fta_no_counter WHERE scope=?', [scope]);
      let n = row ? row.next_no : 1;
      if (!row) h.run('INSERT INTO fta_no_counter (scope, next_no) VALUES (?,?)', [scope, n]);
      let batchNo = '';
      for (;;) {
        batchNo = `SEQ-${year}-${String(n).padStart(3, '0')}`;
        if (!h.get('SELECT 1 x FROM fta_seq_batch WHERE batch_no=?', [batchNo])) break;
        n++; // 手填批次占了这个号：跳到下一个
      }
      h.run('UPDATE fta_no_counter SET next_no=? WHERE scope=?', [n + 1, scope]);
      return batchNo;
    });
  }
  function validateSeqBatch(input = {}) {
    if ('batch_no' in input && input.batch_no != null && String(input.batch_no).trim() !== '') {
      const no = String(input.batch_no).trim();
      if (no.length > 50) return { error: '批次号不超过 50 个字符' };
      return { v: { batchNo: no, auto: false } };
    }
    const sent = input.sent_date == null || String(input.sent_date).trim() === '' ? null : String(input.sent_date).trim();
    if (sent && !/^\d{4}-\d{2}-\d{2}$/.test(sent)) return { error: '送测日期格式须为 YYYY-MM-DD（如 2026-11-12），或留空' };
    return { v: { batchNo: null, auto: true, sentDate: sent } };
  }

  // 建批次：batch_no 留空自动生成（SEQ-年-序号，年取送测日期）；手填须唯一
  fastify.post('/api/fta/seq-batches', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const chk = validateSeqBatch(req.body || {});
    if (chk.error) return reply.status(400).send({ error: chk.error });
    const d = req.body || {};
    const lab = d.lab == null ? null : String(d.lab).trim().slice(0, 100) || null;
    const note = d.note == null ? null : String(d.note).trim().slice(0, 1000) || null;
    let sentDate = d.sent_date == null || String(d.sent_date).trim() === '' ? null : String(d.sent_date).trim();
    if (sentDate && !/^\d{4}-\d{2}-\d{2}$/.test(sentDate)) return reply.status(400).send({ error: '送测日期格式须为 YYYY-MM-DD（如 2026-11-12），或留空' });
    let batchNo;
    if (chk.v.auto) {
      batchNo = nextSeqBatchNo(sentDate);
    } else {
      batchNo = chk.v.batchNo;
      if (get('SELECT id FROM fta_seq_batch WHERE batch_no=?', [batchNo])) return reply.status(400).send({ error: `批次号 ${batchNo} 已存在，请换一个（或留空自动生成）` });
    }
    const id = uuid();
    run(`INSERT INTO fta_seq_batch (id, batch_no, sent_date, lab, note, created_by) VALUES (?,?,?,?,?,?)`,
      [id, batchNo, sentDate, lab, note, req.user.id]);
    writeAudit({ table: 'fta_seq_batch', recordId: id, action: 'CREATE', req, after: { batch_no: batchNo, sent_date: sentDate, lab, auto: chk.v.auto } });
    return { id, batch_no: batchNo };
  });

  // 编辑批次：批次号（改后仍须唯一）/送测日期/实验室/备注可改；样品挂载关系不动（seq_batch_id 不在可改字段里）
  fastify.patch('/api/fta/seq-batches/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const batch = get('SELECT * FROM fta_seq_batch WHERE id=?', [req.params.id]);
    if (!batch) return reply.status(404).send({ error: '未找到该送测批次' });
    const d = req.body || {};
    const partial = {};
    if ('batch_no' in d) {
      const no = String(d.batch_no ?? '').trim();
      if (!no) return reply.status(400).send({ error: '批次号不能为空' });
      if (no.length > 50) return reply.status(400).send({ error: '批次号不超过 50 个字符' });
      if (no !== batch.batch_no && get('SELECT 1 x FROM fta_seq_batch WHERE batch_no=? AND id<>?', [no, batch.id])) {
        return reply.status(400).send({ error: `批次号 ${no} 已存在，请换一个` });
      }
      partial.batch_no = no;
    }
    if ('sent_date' in d) {
      const sent = d.sent_date == null || String(d.sent_date).trim() === '' ? null : String(d.sent_date).trim();
      if (sent && !/^\d{4}-\d{2}-\d{2}$/.test(sent)) return reply.status(400).send({ error: '送测日期格式须为 YYYY-MM-DD（如 2026-11-12），或留空' });
      partial.sent_date = sent;
    }
    if ('lab' in d) partial.lab = d.lab == null ? null : String(d.lab).trim().slice(0, 100) || null;
    if ('note' in d) partial.note = d.note == null ? null : String(d.note).trim().slice(0, 1000) || null;
    const cols = Object.keys(partial);
    if (!cols.length) return reply.status(400).send({ error: '没有要更新的字段（可改：批次号 / 送测日期 / 实验室 / 备注）' });
    run(`UPDATE fta_seq_batch SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => partial[c]), batch.id]);
    writeAudit({
      table: 'fta_seq_batch', recordId: batch.id, action: 'UPDATE', req,
      before: { batch_no: batch.batch_no, sent_date: batch.sent_date, lab: batch.lab, note: batch.note }, after: partial,
    });
    return { id: batch.id, batch_no: partial.batch_no ?? batch.batch_no };
  });

  // 批次列表（带每批样品数），q 搜批次号/实验室
  fastify.get('/api/fta/seq-batches', { preHandler: [authMiddleware] }, async (req) => {
    const { q, limit = 100, offset = 0 } = req.query;
    const lim = clampLimit(limit, 100, 500), off = clampOffset(offset);
    const where = q ? 'WHERE b.batch_no LIKE ? OR b.lab LIKE ?' : '';
    const params = q ? [like(q), like(q)] : [];
    const rows = all(`SELECT b.*, (SELECT COUNT(*) FROM fta_sample f WHERE f.seq_batch_id=b.id) AS sample_count
      FROM fta_seq_batch b ${where} ORDER BY b.created_at DESC, b.rowid DESC LIMIT ? OFFSET ?`, [...params, lim, off]);
    const total = get(`SELECT COUNT(*) c FROM fta_seq_batch b ${where}`, params).c;
    return { rows, total };
  });

  // 批次详情：含样品清单（送测阶段状态/结果状态/已绑结果文件路径）
  fastify.get('/api/fta/seq-batches/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const batch = get('SELECT * FROM fta_seq_batch WHERE id=?', [req.params.id]);
    if (!batch) return reply.status(404).send({ error: '未找到该送测批次' });
    const samples = all(`SELECT id, sample_no, country, host, variety, seq_status, seq_date, result_status, result_file_path
      FROM fta_sample WHERE seq_batch_id=? ORDER BY sample_no`, [req.params.id]);
    return { batch, samples };
  });

  // 样品入批：覆盖语义——已属其他批的样品直接改挂到本批（原批次号记入审计留痕），一次送测以最后入批为准
  fastify.post('/api/fta/seq-batches/:id/samples', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const batch = get('SELECT * FROM fta_seq_batch WHERE id=?', [req.params.id]);
    if (!batch) return reply.status(404).send({ error: '未找到该送测批次' });
    const b = req.body || {};
    if (!Array.isArray(b.ids) || b.ids.length === 0) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    const ids = [...new Set(b.ids.map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!ids.length) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    if (ids.length > 500) return reply.status(400).send({ error: '一次最多入批 500 个样品' });
    const phIds = ids.map(() => '?').join(',');
    const sampleRows = all(`SELECT id, sample_no, seq_batch_id FROM fta_sample WHERE id IN (${phIds})`, ids);
    const found = new Map(sampleRows.map(r => [r.id, r]));
    const missing = ids.filter(id => !found.has(id));
    if (missing.length) return reply.status(400).send({ error: `有 ${missing.length} 个样品 id 不存在（如 ${missing[0]}），请刷新列表后重试` });
    // 覆盖：先记原批次号（审计留痕），再统一改挂本批
    const fromIds = [...new Set(sampleRows.map(r => r.seq_batch_id).filter(v => v && v !== batch.id))];
    const fromNoOf = new Map(fromIds.map(fid => [fid, (get('SELECT batch_no FROM fta_seq_batch WHERE id=?', [fid]) || {}).batch_no || fid]));
    const added = tx((h) => {
      for (const id of ids) h.run(`UPDATE fta_sample SET seq_batch_id=?, updated_at=datetime('now') WHERE id=?`, [batch.id, id]);
      return ids.length;
    });
    const moved = sampleRows.filter(r => r.seq_batch_id && r.seq_batch_id !== batch.id)
      .map(r => ({ sample_no: r.sample_no, from_batch_id: r.seq_batch_id, from_batch_no: fromNoOf.get(r.seq_batch_id) || null }));
    writeAudit({
      table: 'fta_sample', recordId: `seq-batch-add:${batch.id}`, action: 'SEQ_BATCH_ADD', req,
      after: { batch_no: batch.batch_no, ids, count: added, moved_from: fromIds.map(f => fromNoOf.get(f)) },
    });
    return { added, ids, batch_no: batch.batch_no, moved };
  });

  // 样品移出批次：仅对属于本批的样品生效；不存在 id 拒绝，属其他批的忽略并回报
  fastify.delete('/api/fta/seq-batches/:id/samples', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const batch = get('SELECT * FROM fta_seq_batch WHERE id=?', [req.params.id]);
    if (!batch) return reply.status(404).send({ error: '未找到该送测批次' });
    const b = req.body || {};
    if (!Array.isArray(b.ids) || b.ids.length === 0) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    const ids = [...new Set(b.ids.map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!ids.length) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
    const phIds = ids.map(() => '?').join(',');
    const sampleRows = all(`SELECT id, sample_no, seq_batch_id FROM fta_sample WHERE id IN (${phIds})`, ids);
    const found = new Map(sampleRows.map(r => [r.id, r]));
    const missing = ids.filter(id => !found.has(id));
    if (missing.length) return reply.status(400).send({ error: `有 ${missing.length} 个样品 id 不存在（如 ${missing[0]}），请刷新列表后重试` });
    const ignored = sampleRows.filter(r => r.seq_batch_id !== batch.id).map(r => ({
      sample_no: r.sample_no,
      reason: r.seq_batch_id ? '属于其他送测批次' : '不属于任何送测批次',
    }));
    const removedIds = sampleRows.filter(r => r.seq_batch_id === batch.id).map(r => r.id);
    let removed = 0;
    if (removedIds.length) {
      tx((h) => {
        for (const id of removedIds) h.run(`UPDATE fta_sample SET seq_batch_id=NULL, updated_at=datetime('now') WHERE id=?`, [id]);
        removed = removedIds.length;
      });
    }
    writeAudit({
      table: 'fta_sample', recordId: `seq-batch-remove:${batch.id}`, action: 'SEQ_BATCH_REMOVE', req,
      after: { batch_no: batch.batch_no, ids: removedIds, count: removed, ignored: ignored.map(i => i.sample_no) },
    });
    return { removed, ignored };
  });

  // 结果文件路径整批绑定：同一本地文件路径绑到批次样品。ids 省略 = 全批；指定 ids 时必须都属于本批
  fastify.post('/api/fta/seq-batches/:id/results', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const batch = get('SELECT * FROM fta_seq_batch WHERE id=?', [req.params.id]);
    if (!batch) return reply.status(404).send({ error: '未找到该送测批次' });
    const b = req.body || {};
    const p = String(b.result_file_path ?? '').trim();
    if (!p) return reply.status(400).send({ error: 'result_file_path 必填（测序实验室返回的结果文件在本机的保存路径）' });
    if (p.length > 500) return reply.status(400).send({ error: '结果文件路径过长（最多 500 个字符）' });
    let targets;
    if (b.ids == null) {
      targets = all('SELECT id, sample_no FROM fta_sample WHERE seq_batch_id=? ORDER BY sample_no', [batch.id]);
      if (!targets.length) return reply.status(400).send({ error: '该批次还没有样品，先把样品加入批次再绑定结果文件' });
    } else {
      if (!Array.isArray(b.ids) || b.ids.length === 0) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
      const ids = [...new Set(b.ids.map((x) => String(x ?? '').trim()).filter(Boolean))];
      if (!ids.length) return reply.status(400).send({ error: 'ids 必须是非空的样品 id 数组' });
      const phIds = ids.map(() => '?').join(',');
      const rows = all(`SELECT id, sample_no, seq_batch_id FROM fta_sample WHERE id IN (${phIds})`, ids);
      const found = new Map(rows.map(r => [r.id, r]));
      const missing = ids.filter(id => !found.has(id));
      if (missing.length) return reply.status(400).send({ error: `有 ${missing.length} 个样品 id 不存在（如 ${missing[0]}），请刷新列表后重试` });
      const notInBatch = rows.filter(r => r.seq_batch_id !== batch.id).map(r => r.sample_no);
      if (notInBatch.length) return reply.status(400).send({ error: `样品 ${notInBatch.join('、')} 不属于该送测批次，不能按本批次绑定结果文件` });
      targets = rows;
    }
    tx((h) => {
      for (const t of targets) h.run(`UPDATE fta_sample SET result_file_path=?, updated_at=datetime('now') WHERE id=?`, [p, t.id]);
    });
    writeAudit({
      table: 'fta_sample', recordId: `seq-results:${batch.id}`, action: 'SEQ_RESULTS_BIND', req,
      after: { batch_no: batch.batch_no, result_file_path: p, count: targets.length, sample_nos: targets.map(t => t.sample_no) },
    });
    return { bound: targets.length, result_file_path: p, sample_nos: targets.map(t => t.sample_no) };
  });

  // ---- F8 库存采购统计 ----
  // 口径（库存 = 采购 − 发放 − 损耗）：
  //   采购 = Σ fta_purchase.quantity（显式登记的入库记录）；
  //   发放 = Σ fta_batch.quantity（按发卡批次记录统计——唯一可靠口径）。
  //     存量 506 张散卡 fta_card.batch_id 全部为 NULL（历史导入未挂批次），它们是「已发出的历史卡」，
  //     但没有批次关联可归；若按卡计数会把它们加进发放、与批次 quantity 双算，故不计入发放。
  //     编号段核对（2026-11-13 实测真实库）：36 批次 Σquantity=1255；33 批次无编号段（card_no_start/end 空），
  //     3 批次编号段总长 180 且与 quantity 不一致（如 quantity=20、段长 40）→ 编号段不可作为发放依据。
  //   损耗 = Σ fta_loss.quantity（破损/过期/写废等独立流水）。
  // stock 可能为负（历史发放 > 已记录采购 = 早期采购未登记）：如实返回不 clamp，前端给负数说明。
  // byYear 年份口径：采购取 purchase_date 年、发放取 send_year（批次列已有）、损耗取 loss_date 年；
  // 都没有年份的进「未知年份」桶。card_type 空值进「未记类型」桶（title_zh=未记类型）。

  // 采购/损耗共用校验：quantity 必填>0；card_type 可空（空=未记类型），填了须在字典 card_type；
  // 业务日期可空（非实时补录），填了须 YYYY-MM-DD。dateField=请求体里的日期字段名（采购 purchase_date / 损耗 loss_date）。
  // 返回 { v } 或 { error }（中文）。
  const stockTypeSet = () => new Set(all("SELECT code FROM code_value WHERE group_code='card_type'").map(r => String(r.code)));
  function validateStockEntry(input = {}, { qtyLabel, dateLabel, dateField }) {
    const quantity = Number(input.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) return { error: `${qtyLabel}必填且须为大于 0 的整数` };
    const cardType = input.card_type == null || String(input.card_type).trim() === '' ? null : String(input.card_type).trim();
    if (cardType && !stockTypeSet().has(cardType)) return { error: `卡类型「${cardType}」不在字典中，请从下拉选择（或留空=未记类型）` };
    const raw = input[dateField];
    const date = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: `${dateLabel}格式须为 YYYY-MM-DD（如 2026-11-13），或留空` };
    return { v: { quantity, cardType, date } };
  }
  // 文本字段归一：trim + 限长，空串归 null
  const textOrNull = (v, max) => {
    if (v == null) return null;
    const s = String(v).trim();
    return s ? s.slice(0, max) : null;
  };

  // 采购批次：建 / 列表 / 改 / 删（内部采购记录可纠错删除）
  fastify.post('/api/fta/purchases', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const chk = validateStockEntry(req.body || {}, { qtyLabel: '采购数量', dateLabel: '采购日期', dateField: 'purchase_date' });
    if (chk.error) return reply.status(400).send({ error: chk.error });
    const { quantity, cardType, date } = chk.v;
    const supplier = textOrNull((req.body || {}).supplier, 100);
    const note = textOrNull((req.body || {}).note, 1000);
    const id = uuid();
    run(`INSERT INTO fta_purchase (id, card_type, quantity, purchase_date, supplier, note, created_by) VALUES (?,?,?,?,?,?,?)`,
      [id, cardType, quantity, date, supplier, note, req.user.id]);
    writeAudit({ table: 'fta_purchase', recordId: id, action: 'CREATE', req, after: { card_type: cardType, quantity, purchase_date: date, supplier, note } });
    return { id };
  });

  fastify.get('/api/fta/purchases', { preHandler: [authMiddleware] }, async (req) => {
    const { q, limit = 200, offset = 0 } = req.query;
    const lim = clampLimit(limit, 200, 500), off = clampOffset(offset);
    const where = q ? 'WHERE supplier LIKE ? OR note LIKE ?' : '';
    const params = q ? [like(q), like(q)] : [];
    const rows = all(`SELECT * FROM fta_purchase ${where} ORDER BY purchase_date DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      [...params, lim, off]);
    const total = get(`SELECT COUNT(*) c FROM fta_purchase ${where}`, params).c;
    return { rows, total };
  });

  fastify.put('/api/fta/purchases/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const row = get('SELECT * FROM fta_purchase WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到该采购记录' });
    const b = req.body || {};
    const body = {};
    if ('quantity' in b) {
      const q = Number(b.quantity);
      if (!Number.isInteger(q) || q <= 0) return reply.status(400).send({ error: '采购数量须为大于 0 的整数' });
      body.quantity = q;
    }
    if ('card_type' in b) {
      const t = b.card_type == null || String(b.card_type).trim() === '' ? null : String(b.card_type).trim();
      if (t && !stockTypeSet().has(t)) return reply.status(400).send({ error: `卡类型「${t}」不在字典中，请从下拉选择（或留空=未记类型）` });
      body.card_type = t;
    }
    if ('purchase_date' in b) {
      const d = b.purchase_date == null || String(b.purchase_date).trim() === '' ? null : String(b.purchase_date).trim();
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return reply.status(400).send({ error: '采购日期格式须为 YYYY-MM-DD（如 2026-11-13），或留空' });
      body.purchase_date = d;
    }
    if ('supplier' in b) body.supplier = textOrNull(b.supplier, 100);
    if ('note' in b) body.note = textOrNull(b.note, 1000);
    const cols = Object.keys(body);
    if (cols.length) run(`UPDATE fta_purchase SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    writeAudit({ table: 'fta_purchase', recordId: req.params.id, action: 'UPDATE', req, before: row, after: body });
    return { purchase: get('SELECT * FROM fta_purchase WHERE id=?', [req.params.id]) };
  });

  fastify.delete('/api/fta/purchases/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const row = get('SELECT * FROM fta_purchase WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到该采购记录' });
    run('DELETE FROM fta_purchase WHERE id=?', [req.params.id]);
    writeAudit({ table: 'fta_purchase', recordId: req.params.id, action: 'DELETE', req, before: row });
    return { success: true };
  });

  // 损耗流水：同款 CRUD。reason 自由文本（前端给常用建议），≤100 字符
  fastify.post('/api/fta/losses', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const chk = validateStockEntry(req.body || {}, { qtyLabel: '损耗数量', dateLabel: '损耗日期', dateField: 'loss_date' });
    if (chk.error) return reply.status(400).send({ error: chk.error });
    const { quantity, cardType, date } = chk.v;
    const reason = textOrNull((req.body || {}).reason, 100);
    const note = textOrNull((req.body || {}).note, 1000);
    const id = uuid();
    run(`INSERT INTO fta_loss (id, card_type, quantity, loss_date, reason, note, created_by) VALUES (?,?,?,?,?,?,?)`,
      [id, cardType, quantity, date, reason, note, req.user.id]);
    writeAudit({ table: 'fta_loss', recordId: id, action: 'CREATE', req, after: { card_type: cardType, quantity, loss_date: date, reason, note } });
    return { id };
  });

  fastify.get('/api/fta/losses', { preHandler: [authMiddleware] }, async (req) => {
    const { q, limit = 200, offset = 0 } = req.query;
    const lim = clampLimit(limit, 200, 500), off = clampOffset(offset);
    const where = q ? 'WHERE reason LIKE ? OR note LIKE ?' : '';
    const params = q ? [like(q), like(q)] : [];
    const rows = all(`SELECT * FROM fta_loss ${where} ORDER BY loss_date DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      [...params, lim, off]);
    const total = get(`SELECT COUNT(*) c FROM fta_loss ${where}`, params).c;
    return { rows, total };
  });

  fastify.put('/api/fta/losses/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const row = get('SELECT * FROM fta_loss WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到该损耗记录' });
    const b = req.body || {};
    const body = {};
    if ('quantity' in b) {
      const q = Number(b.quantity);
      if (!Number.isInteger(q) || q <= 0) return reply.status(400).send({ error: '损耗数量须为大于 0 的整数' });
      body.quantity = q;
    }
    if ('card_type' in b) {
      const t = b.card_type == null || String(b.card_type).trim() === '' ? null : String(b.card_type).trim();
      if (t && !stockTypeSet().has(t)) return reply.status(400).send({ error: `卡类型「${t}」不在字典中，请从下拉选择（或留空=未记类型）` });
      body.card_type = t;
    }
    if ('loss_date' in b) {
      const d = b.loss_date == null || String(b.loss_date).trim() === '' ? null : String(b.loss_date).trim();
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return reply.status(400).send({ error: '损耗日期格式须为 YYYY-MM-DD（如 2026-11-13），或留空' });
      body.loss_date = d;
    }
    if ('reason' in b) body.reason = textOrNull(b.reason, 100);
    if ('note' in b) body.note = textOrNull(b.note, 1000);
    const cols = Object.keys(body);
    if (cols.length) run(`UPDATE fta_loss SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    writeAudit({ table: 'fta_loss', recordId: req.params.id, action: 'UPDATE', req, before: row, after: body });
    return { loss: get('SELECT * FROM fta_loss WHERE id=?', [req.params.id]) };
  });

  fastify.delete('/api/fta/losses/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const row = get('SELECT * FROM fta_loss WHERE id=?', [req.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到该损耗记录' });
    run('DELETE FROM fta_loss WHERE id=?', [req.params.id]);
    writeAudit({ table: 'fta_loss', recordId: req.params.id, action: 'DELETE', req, before: row });
    return { success: true };
  });

  // 聚合统计：拉三张表的轻量行在内存聚合（采购/损耗是流水小表，发卡批次当前 <百行）。
  // 未记类型桶 card_type=null；未知年份桶 year='未知年份'；stock 不 clamp（负数如实显示）。
  fastify.get('/api/fta/inventory-stats', { preHandler: [authMiddleware] }, async () => {
    // 字典 card_type：code → { title_zh, sort_order }（title_zh 缺失回退 code 本身）
    const typeInfo = new Map(all("SELECT code, title_zh, sort_order FROM code_value WHERE group_code='card_type'")
      .map(r => [String(r.code), { title_zh: r.title_zh || String(r.code), order: r.sort_order ?? 0 }]));
    const UNSET_YEAR = '未知年份';
    const emptyCell = () => ({ purchased: 0, issued: 0, lost: 0, stock: 0 });
    const add = (m, key, field, qty) => {
      let c = m.get(key);
      if (!c) { c = emptyCell(); m.set(key, c); }
      c[field] += qty;
      c.stock = c.purchased - c.issued - c.lost;
    };
    // 年份提取：date 形如 YYYY-MM-DD（前 4 位）；send_year 直接用；取不到 → 未知年份
    const yearOf = (dateStr) => (/^\d{4}/.test(String(dateStr || '')) ? String(dateStr).slice(0, 4) : null);
    const typeKey = (t) => (t == null || String(t).trim() === '' ? null : String(t).trim());

    const byType = new Map(), byYear = new Map();
    const totals = emptyCell();
    // dateField：采购/损耗取业务日期列，发放取 send_year 列（同为 4 位年开头，yearOf 统一处理）
    const feed = (rows, { typeField, dateField, field }) => {
      for (const r of rows) {
        const qty = Number(r.quantity) || 0;
        const t = typeKey(r[typeField]);
        const y = yearOf(r[dateField]) || UNSET_YEAR;
        add(byType, t, field, qty); add(byYear, y, field, qty);
        totals[field] += qty;
      }
    };
    feed(all('SELECT card_type, quantity, purchase_date d FROM fta_purchase'), { typeField: 'card_type', dateField: 'd', field: 'purchased' });
    // 发放：只按 fta_batch.quantity（见上方口径注释；散卡 fta_card.batch_id 全 NULL 不计入，避免与批次双算）
    feed(all('SELECT card_type, quantity, send_year d FROM fta_batch'), { typeField: 'card_type', dateField: 'd', field: 'issued' });
    feed(all('SELECT card_type, quantity, loss_date d FROM fta_loss'), { typeField: 'card_type', dateField: 'd', field: 'lost' });
    totals.stock = totals.purchased - totals.issued - totals.lost;
    for (const c of [...byType.values(), ...byYear.values()]) c.stock = c.purchased - c.issued - c.lost;
    return {
      byType: [...byType.entries()]
        .sort(([a], [b]) => {
          const oa = a == null ? Number.MAX_SAFE_INTEGER : (typeInfo.get(a)?.order ?? Number.MAX_SAFE_INTEGER - 1);
          const ob = b == null ? Number.MAX_SAFE_INTEGER : (typeInfo.get(b)?.order ?? Number.MAX_SAFE_INTEGER - 1);
          return oa - ob;
        })
        .map(([t, c]) => ({ card_type: t, title_zh: t == null ? '未记类型' : (typeInfo.get(t)?.title_zh || t), ...c })),
      byYear: [...byYear.entries()]
        .sort(([a], [b]) => (a === UNSET_YEAR ? 1 : b === UNSET_YEAR ? -1 : a.localeCompare(b)))
        .map(([y, c]) => ({ year: y, ...c })),
      totals,
    };
  });

  // ---- F7 归档盒可视化（纯只读，全部登录即可）----
  // 卡的归档位置 = fta_card.storage_node_id（盒内孔位或直接挂盒）；盒清单只列有卡归档的盒，空态由前端引导去建盒。
  fastify.get('/api/fta/archive-boxes', { preHandler: [authMiddleware] }, async () => ({ rows: archiveBoxes() }));

  // 盒详情 = 孔位网格：cells 按 A1.. 行列序，card=该孔上的卡（挂卡总数/盒级挂卡见 cards/unpositioned）
  fastify.get('/api/fta/archive-boxes/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const detail = archiveBoxDetail(req.params.id);
    if (!detail) return reply.status(404).send({ error: '未找到该存储盒（或该节点不是盒）' });
    return detail;
  });

  // 点卡看卡上样品：卡须确实在此盒（挂盒本身或盒内孔位），防跨盒取数
  fastify.get('/api/fta/archive-boxes/:id/cards/:cardId', { preHandler: [authMiddleware] }, async (req, reply) => {
    const card = get('SELECT * FROM fta_card WHERE id=?', [req.params.cardId]);
    if (!card) return reply.status(404).send({ error: '未找到该卡片' });
    const loc = resolveCardLocation(card.storage_node_id);
    if (!loc || loc.box.id !== req.params.id) return reply.status(404).send({ error: '该卡不在该盒内' });
    return {
      card: { id: card.id, card_no: card.card_no, sample_count: card.sample_count, country: card.country, sample_year: card.sample_year, province: card.province, return_date: card.return_date, note: card.note },
      well: loc.slot ? (loc.slot.name || loc.slot.code || null) : null,
      samples: cardSamples(card),
    };
  });

  // 卡号定位：容忍有无连字符等写法差异（normalizeNo 双向归一），顺序 = 卡号 → 样品号 → 老卡号
  fastify.get('/api/fta/archive-locate', { preHandler: [authMiddleware] }, async (req, reply) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) return reply.status(400).send({ error: '请输入卡号或样品号（如 BD-2024-01 或 BD202401）' });
    const r = locateCard(q);
    if (r.notFound) {
      return reply.status(404).send({ error: '没有找到该卡号/样品号的归档位置。可试试不带连字符的写法（如 BD202401），或到「样品」页确认编号。' });
    }
    return r.hit;
  });
}
