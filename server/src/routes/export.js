import * as XLSX from 'xlsx';
import { all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

// 导出上限：防呆护栏（正常业务量远低于此），不参与分页
const MAX_EXPORT = 100000;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function like(v) { return `%${String(v ?? '')}%`; }

// 筛选逻辑与列表接口（fta.js / isolates.js）保持镜像：导出结果 = 列表所见
function sampleWhere(query) {
  const { q, country, host, collect_year, result_status } = query;
  const conds = [], params = [];
  if (q) { conds.push('(sample_no LIKE ? OR variety LIKE ? OR sampler LIKE ?)'); params.push(like(q), like(q), like(q)); }
  const filters = { country, host, collect_year, result_status };
  for (const [col, val] of Object.entries(filters)) if (val) { conds.push(`${col}=?`); params.push(val); }
  return { where: conds.length ? 'WHERE ' + conds.join(' AND ') : '', params };
}

function isolateWhere(query) {
  const { q, country } = query;
  const conds = [], params = [];
  if (q) { conds.push('(isolate_no LIKE ? OR region LIKE ? OR source_org LIKE ?)'); params.push(like(q), like(q), like(q)); }
  if (country) { conds.push('country=?'); params.push(country); }
  return { where: conds.length ? 'WHERE ' + conds.join(' AND ') : '', params };
}

function genes(genotype_json) {
  try { const arr = JSON.parse(genotype_json || '[]'); return Array.isArray(arr) ? arr.join(', ') : ''; } catch { return ''; }
}

function sendXlsx(reply, data, header, sheetName, filePrefix) {
  const ws = data.length ? XLSX.utils.json_to_sheet(data, { header }) : XLSX.utils.aoa_to_sheet([header]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  reply.header('Content-Type', XLSX_MIME);
  reply.header('Content-Disposition', `attachment; filename="${filePrefix}-${Date.now()}.xlsx"`);
  return reply.send(buffer);
}

const SAMPLE_COLS = ['样品编号', '地区', '省份', '寄主', '品种', '采样人', '采集年', '采集月', '采集日', '邻近城镇', '经度', '纬度', '基因型', '结果状态', '提取状态', 'DNA保存', 'PCR状态', '测序状态', '测序日期'];
const ISOLATE_COLS = ['菌株号', '分离年份', '地区', '省/州', '寄主', '来源院所', '最近活化日期', '备注'];

export default async function exportRoutes(fastify) {
  fastify.get('/api/export/samples', { preHandler: [authMiddleware] }, async (req, reply) => {
    if (req.user.role === 'operator') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const { where, params } = sampleWhere(req.query);
    const rows = all(`SELECT * FROM fta_sample ${where} ORDER BY sample_no LIMIT ?`, [...params, MAX_EXPORT]);
    const data = rows.map(r => ({
      '样品编号': r.sample_no, '地区': r.country, '省份': r.province, '寄主': r.host, '品种': r.variety, '采样人': r.sampler,
      '采集年': r.collect_year, '采集月': r.collect_month, '采集日': r.collect_day, '邻近城镇': r.nearby_town,
      '经度': r.longitude, '纬度': r.latitude, '基因型': genes(r.genotype_json), '结果状态': r.result_status,
      '提取状态': r.extract_status, 'DNA保存': r.dna_location_node_id, 'PCR状态': r.pcr_status, '测序状态': r.seq_status, '测序日期': r.seq_date,
    }));
    return sendXlsx(reply, data, SAMPLE_COLS, '样品', 'samples');
  });

  fastify.get('/api/export/isolates', { preHandler: [authMiddleware] }, async (req, reply) => {
    const { where, params } = isolateWhere(req.query);
    const rows = all(`SELECT * FROM isolate ${where} ORDER BY isolate_no LIMIT ?`, [...params, MAX_EXPORT]);
    const data = rows.map(r => ({
      '菌株号': r.isolate_no, '分离年份': r.isolation_year, '地区': r.country, '省/州': r.region, '寄主': r.host,
      '来源院所': r.source_org, '最近活化日期': r.last_activation_date, '备注': r.note,
    }));
    return sendXlsx(reply, data, ISOLATE_COLS, '菌株', 'isolates');
  });
}
