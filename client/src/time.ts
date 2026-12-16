// 全库时间约定：SQLite datetime('now') 与 JS toISOString 写入的都是 UTC。
// 展示层统一在此按 UTC 解析后转为浏览器本地时区渲染，避免显示成“慢 8 小时”；
// 业务“今天”（localToday）一律取本地时钟，不能用 toISOString（UTC 日期在
// 北京时间 0–8 点会落到昨天）。
function parseUtc(s: string): Date | null {
  let d: Date;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) d = new Date(s.replace(' ', 'T') + 'Z');
  else d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
const p2 = (n: number) => String(n).padStart(2, '0');

// 完整日期时间：YYYY-MM-DD HH:MM（本地时区）
export function fmtDateTime(s?: string | null): string {
  if (!s) return '—';
  const d = parseUtc(s);
  return d ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}` : s;
}

// 短格式（动态流/消息列表）：MM-DD HH:MM（本地时区）
export function fmtShort(s?: string | null): string {
  if (!s) return '—';
  const d = parseUtc(s);
  return d ? `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}` : s;
}

// 本地“今天”：YYYY-MM-DD
export function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

// 采集日期展示：只认合法的年（4 位数字）/月（1–12）/日（1–31）；
// 留空、或历史导入遗留的 "Could not find it back" 之类脏文本一律不显示（整段无效返回空串，调用方自行显示 '—'）。
export function fmtCollectDate(s?: { collect_year?: string | null; collect_month?: string | null; collect_day?: string | null } | null): string {
  const y = String(s?.collect_year ?? '').trim();
  const m = String(s?.collect_month ?? '').trim();
  const d = String(s?.collect_day ?? '').trim();
  const okY = /^\d{4}$/.test(y) ? y : '';
  const okM = /^\d{1,2}$/.test(m) && +m >= 1 && +m <= 12 ? m : '';
  const okD = /^\d{1,2}$/.test(d) && +d >= 1 && +d <= 31 ? d : '';
  return [okY, okM, okD].filter(Boolean).join('-');
}
// 只取合法采集年份（卡片视图单列年份用）
export function fmtCollectYear(s?: { collect_year?: string | null } | null): string {
  const y = String(s?.collect_year ?? '').trim();
  return /^\d{4}$/.test(y) ? y : '';
}
