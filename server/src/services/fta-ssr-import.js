// F4 SSR 结果 xlsx 自动导入：自适应解析 → normalizeNo 匹配 → 预览/确认两阶段（与 F2 同款）。
// 真实结构实测（Zhenxin_2024_SSR_results.xlsx / 24bd.xlsx / 24VN.xlsx）：
//   双行表头——第 1 行列名（Sample Name / Genotype 尾带空格 / Allele 1..3 ×12），第 2 行位点行（Pi02×3…）；
//   样品号常无连字符（BD202401 ≡ BD-2024-01，匹配统一走 normalizeNo）；等位值 0=无峰，数字原样保留。
// 分析师每次导出的表结构都可能不同 → 列探测失败时抛出带 detected headers 的错误，前端可手动指定列重传。
import * as XLSX from 'xlsx';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { all, tx } from '../db/connection.js';
import { normalizeNo } from './fta-numbering.js';
import { normalizeSample, parseGenotypes, mapPseudoGenotype } from './fta.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 延迟解析数据目录（测试可先设 PLB_DATA_DIR，与 fta-sampling-import 同款思路）
const dataDir = () => process.env.PLB_DATA_DIR || path.join(__dirname, '../../data');
export const uploadDir = () => path.join(dataDir(), 'uploads');

const isBlank = (v) => v === undefined || String(v).trim() === '';

// 读取首个工作表为稀疏行 Map（rowIdx -> {colIdx: 原值}），只留非空格——格式化空行天然过滤
function sheetRows(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw new Error('工作簿中没有工作表');
  const byRow = new Map();
  for (const addr of Object.keys(ws)) {
    if (addr[0] === '!') continue;
    const cell = ws[addr];
    if (!cell || cell.v === undefined || cell.v === null || String(cell.v).trim() === '') continue;
    const { r, c } = XLSX.utils.decode_cell(addr);
    let row = byRow.get(r);
    if (!row) { row = {}; byRow.set(r, row); }
    row[c] = cell.v; // 原值类型保留（数字不转字符串，等位无损）
  }
  return byRow;
}

// 定位表头行：优先 /sample\s*name/i 锚行 → /genotype/i 锚行 → 前 5 行里非空格最多的一行；找不到返回 -1
function guessHeaderRow(byRow) {
  const rows = [...byRow.keys()].sort((a, b) => a - b);
  for (const anchor of [/sample\s*name/i, /genotype/i]) {
    for (const r of rows) {
      if (Object.values(byRow.get(r)).some(v => anchor.test(String(v).trim()))) return r;
    }
  }
  let best = -1, bestCount = 0;
  for (const r of rows.slice(0, 5)) {
    const n = Object.keys(byRow.get(r)).length;
    if (n > bestCount) { bestCount = n; best = r; }
  }
  return best;
}

// 等位值数值化：数字原样；数字串转数字；非数字原样字符串；空格 → null。0 保留（=无峰）
function normAllele(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isNaN(n) ? s : n;
}

// 解析工作簿（纯结构，不碰库）。override = { sample_col, genotype_col }：0 起列序号手动指定（前端下拉传来）。
// 返回 { headers, identity, rows: [{ row_index(Excel 行号 1 起), sample_raw, genotype_raw, alleles, has_alleles }] }
// 列探测失败时抛错并挂 e.headers（detected headers），供 422 让前端展示手动指定列面板。
export function parseSsr(buffer, override = null) {
  const byRow = sheetRows(buffer);
  // 空表/读不出内容 → 普通错误（路由按 400 处理）；列探测失败才挂 e.headers（422，供前端手动指定列）
  if (!byRow.size) throw new Error('工作簿中没有可读的数据（请确认上传 SSR 结果 xlsx）');
  const headerRowIdx = guessHeaderRow(byRow);
  const hr = byRow.get(headerRowIdx);
  const width = Math.max(...Object.keys(hr).map(Number)) + 1;
  const headers = [];
  for (let c = 0; c < width; c++) headers[c] = hr[c] !== undefined ? String(hr[c]).trim() : '';
  if (headers.filter(h => h !== '').length < 2) throw new Error('无法识别表头行——请确认上传的是 SSR 结果 xlsx（应含样品号/基因型/等位列）');

  // 列探测：override 手动指定优先；样品列 /sample\s*name/i 模糊匹配、找不到则用首列；基因型列 /genotype/i 模糊匹配
  const intCol = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  const fail = (msg) => { const e = new Error(msg); e.headers = headers; throw e; };
  let sampleCol = intCol(override?.sample_col);
  let sampleFallback = false;
  if (sampleCol === null) {
    const i = headers.findIndex(h => /sample\s*name/i.test(h));
    if (i >= 0) sampleCol = i;
    else { sampleCol = 0; sampleFallback = true; } // 找不到则用首列
  }
  let genotypeCol = intCol(override?.genotype_col);
  if (genotypeCol === null) {
    const i = headers.findIndex(h => /genotype/i.test(h));
    if (i >= 0) genotypeCol = i;
  }
  if (sampleCol >= width) fail(`手动指定的样品列（第 ${sampleCol + 1} 列）超出表头范围（共 ${width} 列）`);
  if (genotypeCol === null) fail('未在表头中找到「Genotype」（基因型）列——请手动指定基因型列后重新上传');
  if (genotypeCol >= width) fail(`手动指定的基因型列（第 ${genotypeCol + 1} 列）超出表头范围（共 ${width} 列）`);
  if (sampleCol === genotypeCol) fail('样品列与基因型列不能是同一列');

  // 位点行探测（双行表头）：表头行的下一行——identity 两列为空、genotype 之后列值重复成组（同值连续 ≥2 列）。
  // 组内列序即等位 1..n；成组覆盖列数需过半非空值，避免把数据行误判成位点行。
  let markerRowIdx = -1, groups = null;
  const cand = byRow.get(headerRowIdx + 1);
  if (cand && isBlank(cand[sampleCol]) && isBlank(cand[genotypeCol])) {
    const vals = [];
    for (let c = genotypeCol + 1; c < width; c++) {
      const v = cand[c];
      vals.push(v === undefined ? null : String(v).trim() || null);
    }
    const nonNull = vals.filter(v => v !== null).length;
    let covered = 0, runVal = null, runLen = 0;
    for (const v of vals) {
      if (v !== null && v === runVal) runLen++;
      else { if (runLen >= 2) covered += runLen; runVal = v; runLen = v !== null ? 1 : 0; }
    }
    if (runLen >= 2) covered += runLen;
    if (nonNull > 0 && covered >= 2 && covered * 2 >= nonNull) {
      markerRowIdx = headerRowIdx + 1;
      groups = []; // 连续相同位点名的列合为一组（marker 顺序按表内顺序）
      for (let i = 0; i < vals.length; i++) {
        if (vals[i] === null) continue;
        const col = genotypeCol + 1 + i;
        const last = groups[groups.length - 1];
        if (last && last.marker === vals[i]) last.cols.push(col);
        else groups.push({ marker: vals[i], cols: [col] });
      }
    }
  }
  // 单行表头（无位点行）：genotype 列之后按列名去尾部序号（Pi02_1 / Pi02 1 / Pi02-1）取 base 分组；
  // 同 base 连续列成组，成组（≥2 列）才认位点——孤立单列（Comment/备注等）不算，位置不要求连续。
  if (!groups) {
    const byBase = new Map();
    for (let c = genotypeCol + 1; c < width; c++) {
      const h = headers[c] || '';
      if (!h) continue;
      const m = /^(.+?)\s*[_\-\s]\s*\d+$/.exec(h);
      const base = (m ? m[1] : h).trim();
      if (!base) continue;
      if (!byBase.has(base)) byBase.set(base, []);
      byBase.get(base).push(c);
    }
    groups = [...byBase.entries()].filter(([, cols]) => cols.length >= 2).map(([marker, cols]) => ({ marker, cols }));
  }

  const rows = [];
  const dataStart = markerRowIdx >= 0 ? markerRowIdx + 1 : headerRowIdx + 1;
  for (const r of [...byRow.keys()].filter(r => r >= dataStart).sort((a, b) => a - b)) {
    const cells = byRow.get(r);
    const sample_raw = isBlank(cells[sampleCol]) ? '' : String(cells[sampleCol]).trim();
    const genotype_raw = isBlank(cells[genotypeCol]) ? '' : String(cells[genotypeCol]).trim();
    const alleles = groups.map(g => ({ marker: g.marker, alleles: g.cols.map(c => normAllele(cells[c])) }));
    const has_alleles = alleles.some(a => a.alleles.some(v => v !== null));
    if (!sample_raw && !genotype_raw && !has_alleles) continue; // 整行空白
    rows.push({ row_index: r + 1, sample_raw, genotype_raw, alleles, has_alleles });
  }

  const identity = {
    sample_col: sampleCol, sample_column: headers[sampleCol] || `(第${sampleCol + 1}列)`,
    genotype_col: genotypeCol, genotype_column: headers[genotypeCol] || `(第${genotypeCol + 1}列)`,
    sample_col_fallback: sampleFallback,
    marker_row: markerRowIdx >= 0,
    markers: groups.map(g => g.marker),
    allele_columns: groups.reduce((n, g) => n + g.cols.length, 0),
  };
  return { headers, identity, rows };
}

// fill_blank / overwrite 的写与不写判定（预览与确认共用同一逻辑，保证所见即所写）：
// genotype 块（genotype_json + result_status 一起写）：仅补空时，只有「尚无最终结论（未结果/空）且现 genotype_json 为空」才写；
// 已确认的 Failed / 存疑 / 对照 虽然 genotype_json=[]，但属于有效结论，fill_blank 绝不覆盖！
// alleles：仅补空时现 alleles_json 为空才写；overwrite 无条件；与现值完全相同的字段不列不写。
function decideWrites(cur, entry, mode) {
  const writes = [], skipped = [];
  if (entry._genotype) {
    const changed = String(cur.genotype_json ?? '') !== String(entry._genotype.genotype_json)
      || String(cur.result_status ?? '') !== String(entry._genotype.result_status);
    if (changed) {
      const isUnresolved = !cur.result_status || cur.result_status === '未结果';
      const noGenes = !cur.genotype_json || String(cur.genotype_json).trim() === '' || cur.genotype_json === '[]';
      if (mode === 'overwrite' || (isUnresolved && noGenes)) writes.push('genotype_json', 'result_status');
      else skipped.push('genotype_json');
    }
  }
  if (entry._alleles_json) {
    const changed = String(cur.alleles_json ?? '') !== entry._alleles_json;
    if (changed) {
      const blank = !cur.alleles_json || String(cur.alleles_json).trim() === '' || cur.alleles_json === '[]';
      if (mode === 'overwrite' || blank) writes.push('alleles_json');
      else skipped.push('alleles_json');
    }
  }
  return { writes, skipped };
}

function safeParseAlleles(s) {
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) && v.length ? v : null;
  } catch { return null; }
}

// 全量分析（不写样品）：解析 + normalizeNo 匹配 + 逐行写入计划。
// matched 条目带内部字段 _genotype/_alleles_json 供确认写入用（回传前端时剥掉）。
export function analyzeSsr(buffer, { mode = 'fill_blank', override = null } = {}) {
  const { headers, identity, rows } = parseSsr(buffer, override);
  const samples = all('SELECT * FROM fta_sample');
  const cardById = new Map(all('SELECT id, card_no FROM fta_card').map(c => [c.id, c.card_no]));
  const sampleIndex = new Map(samples.filter(s => s.sample_no).map(s => [normalizeNo(s.sample_no), s]));
  // 同一样品号多行：预览标记重复，确认时后行覆盖前行
  const normCount = new Map();
  for (const row of rows) {
    const n = normalizeNo(row.sample_raw);
    if (n) normCount.set(n, (normCount.get(n) || 0) + 1);
  }
  const matched = [], unmatched = [];
  const dist = new Map(); // genotype 分布（按表内原值，含未匹配行）
  for (const row of rows) {
    if (row.genotype_raw) dist.set(row.genotype_raw, (dist.get(row.genotype_raw) || 0) + 1);
    const n = normalizeNo(row.sample_raw);
    if (!n) { unmatched.push({ row_index: row.row_index, raw: '', reason: '样品编号为空，无法对齐（该行等位信息已解析）' }); continue; }
    const s = sampleIndex.get(n);
    if (!s) { unmatched.push({ row_index: row.row_index, raw: row.sample_raw, reason: `样品编号「${row.sample_raw}」在系统中不存在` }); continue; }
    const entry = {
      row_index: row.row_index, sample_id: s.id, sample_no: s.sample_no,
      card_no: s.card_id ? (cardById.get(s.card_id) ?? null) : null,
      genotype_old: cur0(s.genotype_json), genotype_new: null, result_status_new: null,
      alleles_old: safeParseAlleles(s.alleles_json), alleles_new: null,
      duplicates: normCount.get(n), writes: [],
    };
    // 基因型一律走 normalizeSample（Failed/存疑/chk 映射进 result_status，绝不直接拼 genotype_json）；
    // 表内基因型为空的行不计划基因型写入（overwrite 也不拿空值抹掉系统已有基因型）。
    if (row.genotype_raw) {
      const norm = normalizeSample({ genotype: row.genotype_raw });
      entry._genotype = { genotype_json: norm.genotype_json, result_status: norm.result_status };
      entry.genotype_new = JSON.parse(norm.genotype_json);
      entry.result_status_new = norm.result_status;
    }
    if (row.has_alleles) {
      entry._alleles_json = JSON.stringify(row.alleles); // marker 顺序按表内顺序
      entry.alleles_new = row.alleles;
    }
    entry.writes = decideWrites(s, entry, mode).writes;
    matched.push(entry);
  }
  return {
    headers, total_rows: rows.length, identity, matched, unmatched,
    genotype_dist: Object.fromEntries(dist), mode,
  };
}

// 现基因型展示：空/'[]' → null，否则解析数组
function cur0(json) {
  if (!json || String(json).trim() === '' || json === '[]') return null;
  const arr = parseGenotypes(json);
  return arr.length ? arr : null;
}

// 确认写入（须在 tx 内调用）：同一样品被本次导入多行命中时，先按「后行覆盖前行」合并成一条有效变更，
// 再对照导入前的库内现值执行 decideWrites（保证 fill_blank 与 overwrite 均遵循“后行生效”）。
function applyPlan(h, plan, mode) {
  const mergedBySample = new Map();
  for (const entry of plan.matched) {
    let agg = mergedBySample.get(entry.sample_id);
    if (!agg) {
      agg = {
        sample_id: entry.sample_id,
        sample_no: entry.sample_no,
        card_no: entry.card_no,
        duplicates: entry.duplicates,
        _genotype: entry._genotype || null,
        _alleles_json: entry._alleles_json || null,
      };
      mergedBySample.set(entry.sample_id, agg);
    } else {
      if (entry._genotype) agg._genotype = entry._genotype;
      if (entry._alleles_json) agg._alleles_json = entry._alleles_json;
    }
  }
  const items = [];
  for (const agg of mergedBySample.values()) {
    const cur = h.get('SELECT * FROM fta_sample WHERE id=?', [agg.sample_id]);
    if (!cur) continue;
    const item = { sample_no: cur.sample_no, card_no: agg.card_no, duplicates: agg.duplicates, updated_cols: [], skipped_existing: [] };
    const { writes, skipped } = decideWrites(cur, agg, mode);
    const cols = [], vals = [];
    for (const col of writes) {
      cols.push(col);
      vals.push(col === 'genotype_json' ? agg._genotype.genotype_json
        : col === 'result_status' ? agg._genotype.result_status
        : agg._alleles_json);
      item.updated_cols.push(col);
    }
    for (const col of skipped) if (!item.skipped_existing.includes(col)) item.skipped_existing.push(col);
    if (cols.length) {
      h.run(`UPDATE fta_sample SET ${cols.map(c => `${c}=?`).join(',')}, updated_at=datetime('now') WHERE id=?`, [...vals, cur.id]);
    }
    items.push(item);
  }
  // updated 按「确实写入了字段的样品」计（同一样品多行命中只算一次）
  return { updated: items.filter(i => i.updated_cols.length > 0).length, items };
}

// 确认路由的完整流程：按归档文件重新分析（不依赖预览时点状态，override 与预览一致）→ 事务写入。
export function confirmSsr(storedPath, mode, override = null) {
  if (!storedPath || !fs.existsSync(storedPath)) throw new Error('归档文件缺失，请重新上传后再确认');
  const plan = analyzeSsr(fs.readFileSync(storedPath), { mode, override });
  return tx(h => applyPlan(h, plan, mode));
}
