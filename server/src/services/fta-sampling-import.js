// F2 采样信息表（AsiaBlight Sampling Form）导入：解析 → 身份检测 → 字段映射 → 预览/确认。
// 21 列结构实测（2026 泰国 / 2025 不丹）：3 行表头（列名 / 类型串 / example 示例行，不丹无 example 行）；
// 泰国表 !ref 拖满 104 万格式化空行 → 稀疏取格（按 worksheet 实际存在的 cell 组织行），空行天然过滤。
import * as XLSX from 'xlsx';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { all, tx } from '../db/connection.js';
import { normalizeNo } from './fta-numbering.js';
import { normalizeSample, normalizeMonth } from './fta.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 延迟解析数据目录（测试可先设 PLB_DATA_DIR，与 restore.js 同款思路）
const dataDir = () => process.env.PLB_DATA_DIR || path.join(__dirname, '../../data');
export const uploadDir = () => path.join(dataDir(), 'uploads');

// 21 列（'Fungicide used or none ' 尾带空格，解析时统一 trim）
export const FORM_COLUMNS = [
  'FTA Card No.', 'Submitter', 'email address', 'Sample type', 'Collection year', 'Collection month',
  'Collection day', 'Collector', 'Institution', 'Host', 'Cultivar', 'Growth stage', 'Country', 'Region',
  'Location', 'Latitude', 'Longitude', 'Altitude', 'Site', 'Comment', 'Fungicide used or none',
];

// 表单列 → fta_sample 主列（Host 小写规整特判；FTA Card No. 原值 → 旧卡片编号对照）
const COLUMN_FIELD = {
  'Collection year': 'collect_year', 'Collection month': 'collect_month', 'Collection day': 'collect_day',
  Collector: 'sampler', Cultivar: 'variety', Location: 'nearby_town',
  Latitude: 'latitude', Longitude: 'longitude', Country: 'country', 'FTA Card No.': 'old_card_no',
};
const WRITE_COLS = ['collect_year', 'collect_month', 'collect_day', 'host', 'variety', 'sampler', 'nearby_town', 'latitude', 'longitude', 'country', 'old_card_no'];

const TYPE_CELL = /^(integer|float|text|acronym|string\[\d+\]|date|number)$/i;
const ID_RATIO = 0.6; // 身份列命中比例门槛

// 解析工作簿：稀疏取格 → 定位列名行（含 FTA Card No.）→ 跳过类型串行（列名行后首个全类型值行）与
// example 示例行（首格 'example'）；返回 { headers, rows: [{ row_index(Excel 行号 1 起), cells }] }
export function parseWorkbook(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw new Error('工作簿中没有工作表');
  const byRow = new Map(); // rowIdx -> { colIdx: 原值 }（仅实际存在的非空格）
  for (const addr of Object.keys(ws)) {
    if (addr[0] === '!') continue;
    const cell = ws[addr];
    if (!cell || cell.v === undefined || cell.v === null || String(cell.v).trim() === '') continue;
    const { r, c } = XLSX.utils.decode_cell(addr);
    let row = byRow.get(r);
    if (!row) { row = {}; byRow.set(r, row); }
    row[c] = cell.v; // 保留原值类型（数字不转字符串，sampling_json 无损存档）
  }
  let headerRow = -1;
  for (const r of [...byRow.keys()].sort((a, b) => a - b)) {
    if (Object.values(byRow.get(r)).some(v => String(v).trim().toLowerCase() === 'fta card no.')) { headerRow = r; break; }
  }
  if (headerRow < 0) throw new Error('未找到表头行（应含「FTA Card No.」列名，请上传 AsiaBlight Sampling Form 原表）');
  const hr = byRow.get(headerRow);
  const width = Math.max(...Object.keys(hr).map(Number)) + 1;
  const headers = [];
  for (let c = 0; c < width; c++) headers[c] = hr[c] !== undefined ? String(hr[c]).trim() : '';
  const rows = [];
  let typeRowSkipped = false;
  for (const r of [...byRow.keys()].filter(r => r > headerRow).sort((a, b) => a - b)) {
    const cellsRaw = byRow.get(r);
    if (/^example$/i.test(String(cellsRaw[0] ?? '').trim())) continue; // 示例行
    const vals = Object.values(cellsRaw).map(v => String(v).trim());
    // 类型串行：列名行后首个非空行、全部值都是类型描述（integer/text/string[100]…）时跳过一次
    if (!typeRowSkipped && vals.length && vals.every(v => TYPE_CELL.test(v))) { typeRowSkipped = true; continue; }
    const cells = {};
    for (let c = 0; c < headers.length; c++) if (headers[c] && cellsRaw[c] !== undefined) cells[headers[c]] = cellsRaw[c];
    rows.push({ row_index: r + 1, cells });
  }
  return { headers: headers.filter(Boolean), rows };
}

// 身份检测：逐列把非空值 normalizeNo 后与系统样品号/卡号归一化集合比对，命中比例 ≥60% 认定为身份列。
// 卡号 = 该卡首样品号（存量惯例），字符串相同 → 样品号列里的卡首号同时命中两集合。
// 判定：列内存在「只中样品号」的值 → 样品号列（直配）；全部命中值同时是卡号 → 按卡列（整卡下发）；
// 表内原卡号是纯序号（1,2,3…）或 10 位时间戳时命中 0 → 判 needs_prep，不猜。
export function detectIdentity(rows, sampleIndex, cardIndex) {
  const cols = new Map(); // header -> { total, sHit, cHit, sOnly }
  for (const { cells } of rows) {
    for (const [k, v] of Object.entries(cells)) {
      let st = cols.get(k);
      if (!st) { st = { total: 0, sHit: 0, cHit: 0, sOnly: 0 }; cols.set(k, st); }
      st.total++;
      const n = normalizeNo(v);
      const inS = sampleIndex.has(n), inC = cardIndex.has(n);
      if (inS) st.sHit++;
      if (inC) st.cHit++;
      if (inS && !inC) st.sOnly++;
    }
  }
  const pick = (kind) => {
    let best = null;
    for (const [col, st] of cols) {
      if (!st.total) continue;
      const hit = kind === 'sample' ? st.sHit : st.cHit;
      const ratio = hit / st.total;
      if (ratio < ID_RATIO) continue;
      if (kind === 'sample' && st.sOnly === 0) continue; // 值全是卡首号 → 视为卡号列，见上
      if (!best || ratio > best.ratio || (ratio === best.ratio && hit > best.hit)) best = { column: col, ratio, hit, total: st.total };
    }
    return best;
  };
  const sample = pick('sample');
  if (sample) return { kind: 'sample', ...sample };
  const card = pick('card');
  if (card) return { kind: 'card', ...card };
  // 诊断：没认出身份列时，带回「最接近的候选列」（按最大命中率排序），让报错说清差在哪
  const candidates = [...cols.entries()]
    .map(([column, st]) => ({ column, total: st.total, s_hit: st.sHit, c_hit: st.cHit, ratio: Math.max(st.sHit, st.cHit) / st.total }))
    .filter((c) => c.total > 0 && c.ratio > 0)
    .sort((a, b) => b.ratio - a.ratio || b.total - a.total)
    .slice(0, 3);
  return { kind: 'none', columns_seen: cols.size, candidates };
}

// 标准 ISO 3166-1 alpha-3 → alpha-2 显式映射表（绝不盲切前两位，避免 IRQ 误映成 IR、CHN 误映成 CH 等事故）
const ISO3_TO_ISO2 = {
  CHN: 'CN', JPN: 'JP', KOR: 'KR', VNM: 'VN', BGD: 'BD', PAK: 'PK', KAZ: 'KZ', KGZ: 'KG',
  PHL: 'PH', NPL: 'NP', BTN: 'BT', LAO: 'LA', THA: 'TH', IDN: 'ID', GEO: 'GE', IND: 'IN',
  UZB: 'UZ', TWN: 'TW', MYS: 'MY', IRN: 'IR', IRQ: 'IQ', MMR: 'MM', KHM: 'KH', LKA: 'LK',
  MNG: 'MN', AFG: 'AF', TJK: 'TJ', TKM: 'TM', AZE: 'AZ', ARM: 'AM', TUR: 'TR', SGP: 'SG',
  PER: 'PE', ECU: 'EC', COL: 'CO', BOL: 'BO', MEX: 'MX', USA: 'US', CAN: 'CA', BRA: 'BR',
  ARG: 'AR', CHL: 'CL', GBR: 'GB', DEU: 'DE', FRA: 'FR', NLD: 'NL', RUS: 'RU', POL: 'PL',
  SWE: 'SE', NOR: 'NO', DNK: 'DK', IRL: 'IE', BEL: 'BE', CHE: 'CH', AUT: 'AT', ITA: 'IT',
  ESP: 'ES', PRT: 'PT', UKR: 'UA', BLR: 'BY', FIN: 'FI', CZE: 'CZ', HUN: 'HU', ROU: 'RO',
  ETH: 'ET', KEN: 'KE', UGA: 'UG', RWA: 'RW', TZA: 'TZ', ZAF: 'ZA', EGY: 'EG', MAR: 'MA',
  AUS: 'AU', NZL: 'NZ', ISR: 'IL', JOR: 'JO', SAU: 'SA', SYR: 'SY', YEM: 'YE',
};

// Country → 字典 country 组 code：先精确比对；再查标准 ISO3→ISO2 映射表；
// 映射发生时记入 countryMap 报告；无法归一时保留原值并在 countryUnknown 列出
function normalizeCountry(raw, dictCodes, countryMap, countryUnknown) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const up = s.toUpperCase();
  if (dictCodes.has(up)) return up;
  const mapped = up.length === 3 ? ISO3_TO_ISO2[up] : null;
  if (mapped && dictCodes.has(mapped)) {
    if (!countryMap[up]) countryMap[up] = mapped;
    return mapped;
  }
  if (!countryUnknown.includes(s) && countryUnknown.length < 20) countryUnknown.push(s);
  return s;
}

// 行 → 主列增量（partial，仅非空；经纬度非法或越界不入列）+ 整行 21 列原值存档对象（sampling，含前置处理加的列）
function mapRow(cells, dictCodes, countryMap, countryUnknown) {
  const partial = {};
  const str = (k) => (cells[k] === undefined ? '' : String(cells[k]).trim());
  for (const [k, col] of [['Collection year', 'collect_year'], ['Collection month', 'collect_month'], ['Collection day', 'collect_day']]) {
    const s = str(k); if (s !== '') partial[col] = col === 'collect_month' ? normalizeMonth(s) : s; // 英语月份→数字（October→10）
  }
  const host = str('Host'); if (host) partial.host = host.toLowerCase(); // 寄主小写规整
  const cultivar = str('Cultivar'); if (cultivar) partial.variety = cultivar;
  const collector = str('Collector'); if (collector) partial.sampler = collector;
  const loc = str('Location'); if (loc) partial.nearby_town = loc;
  for (const [k, col, min, max] of [['Latitude', 'latitude', -90, 90], ['Longitude', 'longitude', -180, 180]]) {
    const s = str(k); if (s === '') continue;
    // 容忍数字中间误敲的空格（"23. 5347 " → 23.5347）；带方向字母（"105.5 E"）仍不认，原值保留在 sampling_json
    const compact = s.replace(/\s+/g, '');
    if (/^-?\d+(\.\d+)?$/.test(compact)) {
      const n = Number(compact);
      if (Number.isFinite(n) && n >= min && n <= max) partial[col] = n; // 越界/非法留空（不写入主列，原值仍在 sampling_json）
    }
  }
  const cc = normalizeCountry(cells['Country'], dictCodes, countryMap, countryUnknown);
  if (cc) partial.country = cc;
  const cardNo = str('FTA Card No.'); if (cardNo) partial.old_card_no = cardNo;
  const sampling = {};
  for (const k of FORM_COLUMNS) if (cells[k] !== undefined) sampling[k] = cells[k];
  for (const [k, v] of Object.entries(cells)) if (!(k in sampling)) sampling[k] = v; // 前置处理加的编号列一并存档
  return { partial, sampling };
}

// 行内 Collection year / Country 众数（needs_prep 对照清单用）
function modeOf(arr) {
  const m = new Map();
  let best = null, bestC = 0;
  for (const v of arr) { if (!v) continue; const c = (m.get(v) || 0) + 1; m.set(v, c); if (c > bestC) { bestC = c; best = v; } }
  return best;
}

// needs_prep 对照清单：同国同年（行内众数）的系统卡号；查空则放宽为仅同年、再仅同国（各截 200）
function lookupSystemCards(year, cc) {
  const q = (where, params) => all(`SELECT card_no FROM fta_card ${where} ORDER BY card_no LIMIT 200`, params).map(r => r.card_no);
  let cards = [];
  if (year && cc) cards = q('WHERE sample_year=? AND country=?', [year, cc]);
  if (!cards.length && year) cards = q('WHERE sample_year=?', [year]);
  if (!cards.length && cc) cards = q('WHERE country=?', [cc]);
  return cards;
}

// 全量分析（不写样品）：解析 + 身份检测 + 逐行匹配出 will_update 预览。
// matched 条目按「行 × 目标样品」展开（按卡对齐时一行下发卡上全部样品）；provided/sampling_json 供确认写入用。
export function analyzeSampling(buffer, { mode = 'fill_blank' } = {}) {
  const { headers, rows } = parseWorkbook(buffer);
  const dictCodes = new Set(all(`SELECT code FROM code_value WHERE group_code='country'`).map(r => String(r.code)));
  const samples = all('SELECT * FROM fta_sample');
  const cards = all('SELECT * FROM fta_card');
  const sampleIndex = new Map(samples.filter(s => s.sample_no).map(s => [normalizeNo(s.sample_no), s]));
  const cardIndex = new Map(cards.filter(c => c.card_no).map(c => [normalizeNo(c.card_no), c]));
  const cardById = new Map(cards.map(c => [c.id, c]));
  const cardSamples = new Map(); // card_id -> [样品（按孔位序）]
  for (const s of samples.filter(s => s.card_id).sort((a, b) => (a.well_no || 0) - (b.well_no || 0))) {
    let arr = cardSamples.get(s.card_id);
    if (!arr) { arr = []; cardSamples.set(s.card_id, arr); }
    arr.push(s);
  }
  const identity = detectIdentity(rows, sampleIndex, cardIndex);
  const countryMap = {}, countryUnknown = [];
  const matched = [], unmatched = [];

  const planRow = (row, target) => {
    const { partial, sampling } = mapRow(row.cells, dictCodes, countryMap, countryUnknown);
    const will = {}, skipped = [];
    for (const [col, nv] of Object.entries(partial)) {
      const ov = target[col];
      if (mode === 'fill_blank' && ov !== null && String(ov).trim() !== '') { if (!skipped.includes(col)) skipped.push(col); continue; }
      if (String(ov ?? '') === String(nv ?? '')) continue; // 与现值相同，不列不写
      will[col] = [ov === null ? null : ov, nv];
    }
    matched.push({ row_index: row.row_index, sample_id: target.id, sample_no: target.sample_no, card_no: target.card_id ? (cardById.get(target.card_id)?.card_no ?? null) : null, will_update: will, skipped_existing: skipped, provided: partial, sampling_json: sampling });
  };

  if (identity.kind === 'sample' || identity.kind === 'card') {
    for (const row of rows) {
      const raw = String(row.cells[identity.column] ?? '').trim();
      if (!raw) { unmatched.push({ row_index: row.row_index, reason: `「${identity.column}」为空，无法对齐（该行其余信息已解析）` }); continue; }
      if (identity.kind === 'sample') {
        const s = sampleIndex.get(normalizeNo(raw));
        if (!s) unmatched.push({ row_index: row.row_index, reason: `样品编号「${raw}」在系统中不存在` });
        else planRow(row, s);
      } else {
        const c = cardIndex.get(normalizeNo(raw));
        if (!c) unmatched.push({ row_index: row.row_index, reason: `卡号「${raw}」在系统中不存在` });
        else for (const s of cardSamples.get(c.id) || []) planRow(row, s);
      }
    }
  }

  let needs_prep = null;
  if (identity.kind === 'none') {
    const formCardNos = [];
    for (const { cells } of rows) {
      const v = String(cells['FTA Card No.'] ?? '').trim();
      if (v && !formCardNos.includes(v)) formCardNos.push(v);
    }
    const yearMode = modeOf(rows.map(r => String(r.cells['Collection year'] ?? '').trim()));
    const ccMode = modeOf(rows.map(r => normalizeCountry(r.cells['Country'], dictCodes, countryMap, countryUnknown)));
    needs_prep = { form_card_nos: formCardNos, system_cards: lookupSystemCards(yearMode, ccMode), year_mode: yearMode || null, country_mode: ccMode || null,
      columns_seen: identity.columns_seen ?? 0, column_candidates: identity.candidates || [] };
  }

  return { headers, total_rows: rows.length, identity, mode, matched, unmatched, country_map: countryMap, country_unknown: countryUnknown, needs_prep };
}

// 确认写入（须在 tx 内调用；逐行重读现值，行序应用——同一样品被多行命中时后行接续前行结果）。
// fill_blank：目标列已有非空值则跳过；overwrite：覆盖（与现值相同仍不重复写）。sampling_json 合并存档。
export function applyPlan(h, plan, mode) {
  let updated = 0;
  const bySample = new Map();
  const itemOf = (sample_no, card_no) => {
    let it = bySample.get(sample_no);
    if (!it) { it = { sample_no, card_no, updated_cols: [], skipped_existing: [], archived_sampling: false }; bySample.set(sample_no, it); }
    return it;
  };
  for (const entry of plan.matched) {
    const cur = h.get('SELECT * FROM fta_sample WHERE id=?', [entry.sample_id]);
    if (!cur) continue; // 预览后被删除的样品：跳过（确认前重新分析，正常不会发生）
    const item = itemOf(entry.sample_no, entry.card_no);
    const norm = normalizeSample(entry.provided);
    const cols = [], vals = [], skippedNow = [];
    for (const col of WRITE_COLS) {
      if (!(col in entry.provided)) continue;
      const nv = norm[col];
      const ov = cur[col];
      if (mode === 'fill_blank' && ov !== null && String(ov).trim() !== '') { skippedNow.push(col); continue; }
      if (String(ov ?? '') === String(nv ?? '')) continue;
      cols.push(col); vals.push(nv);
    }
    // sampling_json 合并（保留既有存档键；原文件损坏则整块重写）
    let merged = entry.sampling_json, jsonChanged = true;
    try {
      const prev = cur.sampling_json ? JSON.parse(cur.sampling_json) : null;
      const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
      merged = { ...base, ...entry.sampling_json };
      jsonChanged = JSON.stringify(merged) !== JSON.stringify(base);
    } catch { /* 保留 merged = 本行存档 */ }
    if (cols.length || jsonChanged) {
      h.run(`UPDATE fta_sample SET ${[...cols, 'sampling_json'].map(c => `${c}=?`).join(',')}, updated_at=datetime('now') WHERE id=?`, [...vals, JSON.stringify(merged), cur.id]);
      updated++;
      for (const c of cols) if (!item.updated_cols.includes(c)) item.updated_cols.push(c);
      if (jsonChanged) item.archived_sampling = true;
    }
    for (const c of skippedNow) if (!item.skipped_existing.includes(c)) item.skipped_existing.push(c);
  }
  return { updated, items: [...bySample.values()] };
}

// 采样信息空白模板：AsiaBlight 21 列 + 末尾「System Sample No.」列；example 开头的示例行 parseWorkbook 自动跳过。
// 生成放 service 便于测试直测（fastify inject 会把二进制响应按 UTF-8 字符串处理，测试没法走端点拿原始 zip）。
export function buildSamplingTemplate() {
  const headers = [...FORM_COLUMNS, 'System Sample No.'];
  const example = (card, sys) => ['example', '张三', 'name@example.org', 'tuber', '2026', '3', '15', '李四', '某研究所', 'potato', 'Désirée', '开花期', 'THA', '清迈府', '清迈近郊', '18.79', '98.98', '310', '大田', `${card}（示例，请整行删除后填真实数据）`, 'none', sys];
  const ws = XLSX.utils.aoa_to_sheet([headers, example('TT-001', 'TH-2026-01'), example('TT-002', 'TH-2026-02')]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sampling Form');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// 确认路由的完整流程：按档案文件重新分析（不依赖预览时点状态）→ 事务写入。返回更新明细。
export function confirmSampling(storedPath, mode) {
  if (!storedPath || !fs.existsSync(storedPath)) throw new Error('归档文件缺失，请重新上传后再确认');
  const plan = analyzeSampling(fs.readFileSync(storedPath), { mode });
  if (plan.identity.kind === 'none') {
    const e = new Error('该文件未检测到系统样品编号/卡号列，无法写入；请先做前置处理后再上传');
    e.needs_prep = plan.needs_prep;
    throw e;
  }
  return tx(h => applyPlan(h, plan, mode));
}
