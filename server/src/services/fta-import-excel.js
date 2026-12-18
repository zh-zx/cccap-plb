import crypto from 'crypto';
import { get, run } from '../db/connection.js';
import { normalizeSample, normalizeMonth } from './fta.js';
import { normalizeDateValue } from '../lib/date-normalize.js';

// FTA 发卡批次 / 样品信息 Excel 批量导入：按「批次号」/「样品编号」upsert。
// 仅覆盖本次提供且非空的字段，未提供的列保持原值，避免误清空。返回 'inserted' | 'updated'。

// 国别：形如「中国CN」取尾部字母（CN）；否则原样（best-effort）
function mapCountry(v) {
  const s = String(v ?? '').trim();
  const m = /([A-Za-z]{2,})$/.exec(s);
  return m ? m[1].toUpperCase() : s;
}
// 卡片类型文本 → code（中文名匹配则归一，否则原样，含已是 code 的情形）
const CARD_TYPE_MAP = { '4样品标准卡': 'std4', '2样品迷你卡或裁切卡': 'mini2' };
function mapCardType(v) {
  const s = String(v ?? '').trim();
  return CARD_TYPE_MAP[s] || s;
}

// 批次字段 → 表头默认名（可被 mapping 覆盖）
const BATCH_FIELDS = {
  send_date: '发卡日期',
  send_year: '发卡年份',
  card_type: '卡片类型',
  quantity: '发卡数量',
  card_no_start: '编号起',
  card_no_end: '编号止',
  recipient: '领用人',
  country: '地区',
  contact: '联系方式',
  address: '收件地址',
  courier: '快递公司',
  tracking_no: '快递单号',
  note: '备注',
};

export function applyBatchRow(row, mapping) {
  const key = String(row[mapping?.key || '批次号'] ?? '').trim();
  if (!key) throw new Error('缺少批次号');

  // 列头「地区」兼容旧表头「国别」（老文件仍可导入）
  const countryHeader = row['地区'] !== undefined ? '地区' : '国别';
  const partial = {};
  for (const [col, def] of Object.entries(BATCH_FIELDS)) {
    const raw = row[mapping?.[col] || (col === 'country' ? countryHeader : def)];
    const val = String(raw ?? '').trim();
    if (!val) continue;                                  // 只收非空值
    if (col === 'card_type') partial[col] = mapCardType(val);
    else if (col === 'country') partial[col] = mapCountry(val);
    else if (col === 'quantity') partial[col] = +val || 0;
    else if (col === 'send_date') partial[col] = normalizeDateValue(raw) || val;
    else partial[col] = val;
  }

  const ex = get('SELECT id FROM fta_batch WHERE batch_no=?', [key]);
  if (ex) {
    const cols = Object.keys(partial);
    if (cols.length) run(`UPDATE fta_batch SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`,
      [...cols.map(c => partial[c]), ex.id]);
    return 'updated';
  }
  const id = crypto.randomUUID();
  const cols = ['batch_no', ...Object.keys(partial)];
  run(`INSERT INTO fta_batch (id, ${cols.join(',')}) VALUES (${['id', ...cols].map(() => '?').join(',')})`,
    [id, key, ...Object.values(partial)]);
  return 'inserted';
}

// 样品字段 → 表头默认名（可被 mapping 覆盖）。card_no 特殊：查 fta_card 得 card_id。
const SAMPLE_FIELDS = {
  card_no: '卡片编号',
  well_no: '孔位',
  host: '寄主',
  variety: '品种',
  sampler: '采样人',
  collect_year: '采集年',
  collect_month: '采集月',
  collect_day: '采集日',
  nearby_town: '邻近城镇',
  longitude: '经度',
  latitude: '纬度',
  country: '地区',
  province: '省份',
  old_card_no: '旧卡片编号',
  note: '备注',
};

// ctx 可选：{ rowNo, gpsIssues } —— 传入时把「经纬度非数字/超范围被拒」的明细收集到 gpsIssues，
// 供导入结果回显（以前 normalizeSample 会静默把它置 null，用户完全看不出有值被丢）。
export function applySampleRow(row, mapping, ctx) {
  const key = String(row[mapping?.key || '样品编号'] ?? '').trim();
  if (!key) throw new Error('缺少样品编号');

  // 列头「地区」兼容旧表头「国别」（老文件仍可导入）
  const countryHeader = row['地区'] !== undefined ? '地区' : '国别';
  const provided = {};
  for (const [col, def] of Object.entries(SAMPLE_FIELDS)) {
    const val = String(row[mapping?.[col] || (col === 'country' ? countryHeader : def)] ?? '').trim();
    if (!val) continue;
    if (col === 'card_no') { const card = get('SELECT id FROM fta_card WHERE card_no=?', [val]); if (card) provided.card_id = card.id; }
    else if (col === 'country') provided.country = mapCountry(val);
    else if (col === 'collect_month') provided.collect_month = normalizeMonth(val); // 英语月份→数字（October→10）
    else provided[col] = val;
  }
  const genoRaw = String(row[mapping?.genotype || '基因型'] ?? '').trim();
  const rsRaw = String(row[mapping?.result_status || '结果状态'] ?? '').trim();
  if (genoRaw) provided.genotype = genoRaw;
  if (rsRaw) provided.result_status = rsRaw;

  // 归一：数值字段(longitude/latitude/well_no) + 基因型多值/伪值 → genotype_json + result_status
  const norm = normalizeSample(provided);
  const partial = {};
  for (const k of Object.keys(provided)) {
    if (k === 'genotype' || k === 'result_status') continue;
    // 非法/超范围经纬度被 normalizeSample 归一为 null：提示语是「已忽略」，就不能写进 partial，
    // 否则已有记录上原本正确的坐标会被覆盖成 NULL（空值列本就不在 provided 里，不受影响）。
    if ((k === 'latitude' || k === 'longitude') && norm[k] === null) continue;
    partial[k] = norm[k];
  }
  if (genoRaw) { partial.genotype_json = norm.genotype_json; partial.result_status = norm.result_status; }
  else if (rsRaw) partial.result_status = norm.result_status;

  // 经纬度被拒诊断：本次有填、但归一后是 null → 非数字或超范围。纬度的合法上限是 90，
  // 纬度列里出现 >90 的数（如 105.51）几乎一定是把经度填进了纬度列（两列填反）。
  const issues = [];
  for (const [col, label, min, max] of [['latitude', '纬度', -90, 90], ['longitude', '经度', -180, 180]]) {
    const raw = provided[col];
    if (raw === undefined || norm[col] !== null) continue;
    const n = Number(String(raw).replace(/\s+/g, ''));
    const reason = Number.isNaN(n) ? 'not_number' : 'out_of_range';
    issues.push({
      rowNo: ctx?.rowNo ?? null, sampleNo: key, field: col, label, value: String(raw), reason,
      message: reason === 'not_number'
        ? `${label}「${raw}」不是数字，已忽略`
        : `${label}「${raw}」超出 ${min}~${max} 的合法范围，已忽略`,
    });
  }

  const ex = get('SELECT id FROM fta_sample WHERE sample_no=?', [key]);
  if (ex) {
    const cols = Object.keys(partial);
    if (cols.length) run(`UPDATE fta_sample SET ${cols.map(c => `${c}=?`).join(',')}, updated_at=datetime('now') WHERE id=?`,
      [...cols.map(c => partial[c]), ex.id]);
    if (ctx?.gpsIssues) ctx.gpsIssues.push(...issues);
    return 'updated';
  }
  const id = crypto.randomUUID();
  const cols = ['sample_no', ...Object.keys(partial)];
  run(`INSERT INTO fta_sample (id, ${cols.join(',')}) VALUES (${['id', ...cols].map(() => '?').join(',')})`,
    [id, key, ...Object.values(partial)]);
  if (ctx?.gpsIssues) ctx.gpsIssues.push(...issues);
  return 'inserted';
}
