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
