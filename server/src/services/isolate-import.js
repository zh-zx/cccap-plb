import crypto from 'crypto';
import { get, run } from '../db/connection.js';
import { normalizeDateValue } from '../lib/date-normalize.js';

// 菌株导入：按「菌株号」新增/更新（upsert）。仅覆盖本次提供且非空的字段，
// 未提供的列保持原值，避免误清空。返回 'inserted' | 'updated'。

// 字段 → 表头默认名（可被 mapping 覆盖）
const FIELDS = {
  isolation_year: '分离年份',
  country: '地区',
  region: '省/州',
  host: '寄主',
  source_org: '来源院所',
  last_activation_date: '最近活化日期',
  note: '备注',
};

// 寄主文本归一：中文常见值 → 字典 code；其余原样保留（含已是 code 的情形）
const HOST_MAP = { 马铃薯: 'potato', 番茄: 'tomato', 未注明: 'unknown' };
function mapHost(v) {
  const s = String(v ?? '').trim();
  return HOST_MAP[s] || s;
}
// 国别：形如「中国CN」取尾部字母（CN）；否则原样（best-effort）
function mapCountry(v) {
  const s = String(v ?? '').trim();
  const m = /([A-Za-z]{2,})$/.exec(s);
  return m ? m[1].toUpperCase() : s;
}

export function applyIsolateRow(row, mapping) {
  const key = String(row[mapping?.key || '菌株号'] ?? '').trim();
  if (!key) throw new Error('缺少菌株号');

  // 列头双兼容：旧模板「国别」=地区、「地区」=省/州；新模板「地区」=地区、「省/州」=省/州。
  // 行里出现「国别」列即按旧格式映射（新模板不产「国别」列头）。
  const legacy = row['国别'] !== undefined;
  const headers = legacy ? { country: '国别', region: '地区' } : {};
  const partial = {};
  for (const [col, def] of Object.entries(FIELDS)) {
    const raw = row[mapping?.[col] || headers[col] || def];
    let val = String(raw ?? '').trim();
    if (!val) continue;                                  // 只收非空值
    if (col === 'host') val = mapHost(val);
    else if (col === 'country') val = mapCountry(val);
    else if (col === 'last_activation_date') {
      const norm = normalizeDateValue(raw);
      if (!norm) throw new Error(`最近活化日期格式不合法：${val}`);
      val = norm;
    }
    partial[col] = val;
  }

  const ex = get('SELECT id FROM isolate WHERE isolate_no=?', [key]);
  if (ex) {
    const cols = Object.keys(partial);
    if (cols.length) run(`UPDATE isolate SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`,
      [...cols.map(c => partial[c]), ex.id]);
    return 'updated';
  }
  const id = crypto.randomUUID();
  const cols = ['isolate_no', ...Object.keys(partial)];
  run(`INSERT INTO isolate (id, ${cols.join(',')}) VALUES (${['id', ...cols].map(() => '?').join(',')})`,
    [id, key, ...Object.values(partial)]);
  return 'inserted';
}
