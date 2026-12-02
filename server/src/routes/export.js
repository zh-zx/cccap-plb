import * as XLSX from 'xlsx';
import { all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { nodePath } from '../services/fta-dna.js';

// 导出上限：防呆护栏（正常业务量远低于此），不参与分页
const MAX_EXPORT = 100000;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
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

function like(v) { return `%${String(v ?? '')}%`; }

// 表格公式注入中和（CSV/XLSX）：以 = + - @ \t \r 开头的文本加前导单引号（纯数字保持数值类型，如负纬度）
export function sanitizeCell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return v;
  const s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

function csvEscape(v) {
  const s = String(sanitizeCell(v));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 筛选逻辑与列表接口（fta.js / isolates.js）保持镜像：导出结果 = 列表所见
function sampleWhere(query) {
  const { q, country, host, collect_year, result_status, year, progress } = query || {};
  const conds = [], params = [];
  if (q) { conds.push('(f.sample_no LIKE ? OR f.variety LIKE ? OR f.sampler LIKE ?)'); params.push(like(q), like(q), like(q)); }
  const filters = { country: 'f.country', host: 'f.host', collect_year: 'f.collect_year', result_status: 'f.result_status' };
  for (const [key, col] of Object.entries(filters)) if (query?.[key]) { conds.push(`${col}=?`); params.push(query[key]); }
  if (year) { conds.push('(c.sample_year=? OR (f.card_id IS NULL AND f.collect_year=?))'); params.push(year, year); }
  if (PROGRESS_STAGES.includes(progress)) { conds.push(`${PROGRESS_SQL}=?`); params.push(progress); }
  return { where: conds.length ? 'WHERE ' + conds.join(' AND ') : '', params };
}

function isolateWhere(query) {
  const { q, country, status } = query || {};
  const conds = [], params = [];
  if (q) { conds.push('(isolate_no LIKE ? OR region LIKE ? OR source_org LIKE ?)'); params.push(like(q), like(q), like(q)); }
  if (country) { conds.push('country=?'); params.push(country); }
  if (status) { conds.push("COALESCE(status,'在保')=?"); params.push(status); }
  return { where: conds.length ? 'WHERE ' + conds.join(' AND ') : '', params };
}

function genes(genotype_json) {
  try { const arr = JSON.parse(genotype_json || '[]'); return Array.isArray(arr) ? arr.join(', ') : ''; } catch { return ''; }
}

function sendXlsx(reply, data, header, sheetName, filePrefix) {
  const safeRows = data.map(row => {
    const out = {};
    for (const k of header) out[k] = sanitizeCell(row[k]);
    return out;
  });
  const ws = safeRows.length ? XLSX.utils.json_to_sheet(safeRows, { header }) : XLSX.utils.aoa_to_sheet([header]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  reply.header('Content-Type', XLSX_MIME);
  reply.header('Content-Disposition', `attachment; filename="${filePrefix}-${Date.now()}.xlsx"`);
  return reply.send(buffer);
}

const SAMPLE_COLS = ['样品编号', '地区', '省份', '寄主', '品种', '采样人', '采集年', '采集月', '采集日', '邻近城镇', '经度', '纬度', '基因型', '结果状态', '提取状态', 'DNA保存', 'PCR状态', '测序状态', '测序日期'];
const ISOLATE_COLS = ['菌株号', '状态', '分离年份', '地区', '省/州', '寄主', '来源院所', '最近活化日期', '备注'];

export default async function exportRoutes(fastify) {
  fastify.get('/api/export/samples', { preHandler: [authMiddleware] }, async (req, reply) => {
    if (req.user.role === 'operator') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const { where, params } = sampleWhere(req.query);
    const rows = all(`SELECT f.* FROM fta_sample f LEFT JOIN fta_card c ON f.card_id=c.id ${where} ORDER BY f.sample_no LIMIT ?`, [...params, MAX_EXPORT]);
    const locCache = new Map();
    const resolveLoc = (nid) => {
      if (!nid) return '';
      if (!locCache.has(nid)) locCache.set(nid, nodePath(nid).path || nid);
      return locCache.get(nid);
    };
    const data = rows.map(r => ({
      '样品编号': r.sample_no, '地区': r.country, '省份': r.province, '寄主': r.host, '品种': r.variety, '采样人': r.sampler,
      '采集年': r.collect_year, '采集月': r.collect_month, '采集日': r.collect_day, '邻近城镇': r.nearby_town,
      '经度': r.longitude, '纬度': r.latitude, '基因型': genes(r.genotype_json), '结果状态': r.result_status,
      '提取状态': r.extract_status, 'DNA保存': resolveLoc(r.dna_location_node_id), 'PCR状态': r.pcr_status, '测序状态': r.seq_status, '测序日期': r.seq_date,
    }));
    return sendXlsx(reply, data, SAMPLE_COLS, '样品', 'samples');
  });

  // 科研直出：SSR 12-plex 等位基因矩阵 CSV（UTF-8 BOM，兼容 GenAlEx / R poppr / Excel 直接打开）
  // 附带每个样品的缺失位点 QC 统计（missing_loci / loci_total）。
  fastify.get('/api/export/ssr-matrix', { preHandler: [authMiddleware] }, async (req, reply) => {
    if (req.user.role === 'operator') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const { where, params } = sampleWhere(req.query);
    const extraWhere = where ? `${where} AND f.alleles_json IS NOT NULL AND f.alleles_json <> ''` : "WHERE f.alleles_json IS NOT NULL AND f.alleles_json <> ''";
    const rows = all(`SELECT f.sample_no, f.country, f.province, f.collect_year, f.host, f.result_status, f.genotype_json, f.alleles_json
      FROM fta_sample f LEFT JOIN fta_card c ON f.card_id=c.id ${extraWhere} ORDER BY f.sample_no LIMIT ?`, [...params, MAX_EXPORT]);

    // 扫描所有出现过的位点及其最大等位列数（二倍体/三倍体自动对齐）
    const markerOrder = [];
    const markerMaxCols = new Map();
    const parsed = rows.map((r) => {
      let arr = [];
      try { const j = JSON.parse(r.alleles_json || '[]'); if (Array.isArray(j)) arr = j; } catch { arr = []; }
      const byMarker = new Map();
      for (const item of arr) {
        if (!item || !item.marker) continue;
        const m = String(item.marker);
        const als = Array.isArray(item.alleles) ? item.alleles : [];
        if (!markerMaxCols.has(m)) { markerOrder.push(m); markerMaxCols.set(m, Math.max(2, als.length)); }
        else if (als.length > markerMaxCols.get(m)) markerMaxCols.set(m, als.length);
        byMarker.set(m, als);
      }
      return { r, byMarker };
    });

    const alleleHeaders = [];
    for (const m of markerOrder) {
      const k = markerMaxCols.get(m);
      for (let i = 1; i <= k; i++) alleleHeaders.push(`${m}_${i}`);
    }
    const header = ['Sample', 'Pop_Country', 'Province', 'Year', 'Host', 'Result', 'Genotype', 'Loci_Total', 'Missing_Loci', ...alleleHeaders];
    const lines = [header.map(csvEscape).join(',')];

    for (const { r, byMarker } of parsed) {
      let missingLoci = 0;
      const alleleVals = [];
      for (const m of markerOrder) {
        const k = markerMaxCols.get(m);
        const als = byMarker.get(m) || [];
        const hasAny = als.some(v => v !== null && v !== undefined && String(v).trim() !== '' && String(v) !== '0');
        if (!hasAny) missingLoci++;
        for (let i = 0; i < k; i++) {
          const v = als[i];
          alleleVals.push(v === null || v === undefined || String(v).trim() === '' ? '0' : v);
        }
      }
      const line = [
        r.sample_no, r.country || '', r.province || '', r.collect_year || '', r.host || '',
        r.result_status || '', genes(r.genotype_json), markerOrder.length, missingLoci, ...alleleVals,
      ];
      lines.push(line.map(csvEscape).join(','));
    }

    const csv = '\uFEFF' + lines.join('\r\n') + '\r\n';
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="ssr-matrix-${Date.now()}.csv"`);
    return reply.send(csv);
  });

  fastify.get('/api/export/isolates', { preHandler: [authMiddleware] }, async (req, reply) => {
    const { where, params } = isolateWhere(req.query);
    const rows = all(`SELECT * FROM isolate ${where} ORDER BY isolate_no LIMIT ?`, [...params, MAX_EXPORT]);
    const data = rows.map(r => ({
      '菌株号': r.isolate_no, '状态': r.status || '在保', '分离年份': r.isolation_year, '地区': r.country, '省/州': r.region, '寄主': r.host,
      '来源院所': r.source_org, '最近活化日期': r.last_activation_date, '备注': r.note,
    }));
    return sendXlsx(reply, data, ISOLATE_COLS, '菌株', 'isolates');
  });

  // 补引与状态预警清单导出（按原保存单位/来源院所排序）：方便直接联系原保存单位重新索要失活/丢失/状态差菌株
  const RESOURCING_COLS = ['分类', '菌株号', '保藏状态', '预警/补引原因', '来源院所', '分离年份', '地区', '省/州', '寄主', '最近活化日期', '备注'];
  fastify.get('/api/export/resourcing', { preHandler: [authMiddleware] }, async (req, reply) => {
    if (req.user.role === 'operator') {
      return reply.status(403).send({ error: '无权导出补引与状态预警清单' });
    }
    const { preservationRisk } = await import('../services/stats.js');
    const rep = preservationRisk({ limit: 0 });
    const rows = [
      ...rep.needs_resourcing.map(r => ({
        '分类': '待补引（已停保）',
        '菌株号': r.isolate_no,
        '保藏状态': r.status,
        '预警/补引原因': `保藏状态为「${r.status}」，建议向原保存单位重新索要`,
        '来源院所': r.source_org || '',
        '分离年份': r.isolation_year || '',
        '地区': r.country || '',
        '省/州': r.region || '',
        '寄主': r.host || '',
        '最近活化日期': r.last_activation_date || '',
        '备注': r.note || '',
      })),
      ...rep.poor_health.map(r => ({
        '分类': '状态不良预警（在保）',
        '菌株号': r.isolate_no,
        '保藏状态': r.status || '在保',
        '预警/补引原因': (r.reasons || []).join('；'),
        '来源院所': r.source_org || '',
        '分离年份': r.isolation_year || '',
        '地区': r.country || '',
        '省/州': r.region || '',
        '寄主': r.host || '',
        '最近活化日期': r.last_activation_date || '',
        '备注': r.note || '',
      })),
    ].sort((a, b) => String(a['来源院所']).localeCompare(String(b['来源院所'])) || String(a['分类']).localeCompare(String(b['分类'])) || String(a['菌株号']).localeCompare(String(b['菌株号'])));
    return sendXlsx(reply, rows, RESOURCING_COLS, '补引与预警清单', 'resourcing');
  });
}
