// 日期规整工具：统一把 Excel 序列号（如 45678）、Date 对象、YYYY/M/D、YYYY.M.D、ISO 时间戳
// 规整为合法的 YYYY-MM-DD；非法日期（如 2024-02-31、乱码文本）返回 null，避免污染库或导致 Date 抛 RangeError。

const EXCEL_EPOCH_OFFSET = 25569; // 1970-01-01 对应的 Excel 序列号（含 1900 闰年偏移）

function pad2(n) {
  return String(n).padStart(2, '0');
}

function validYmd(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1900 || y > 2199 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

export function isValidISODate(s) {
  if (typeof s !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return false;
  return validYmd(+m[1], +m[2], +m[3]) !== null;
}

export function normalizeDateValue(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    return validYmd(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
  }
  // Excel 序列号（如 45678 = 2025-01-21），合理范围 1954-10-01 (20000) ~ 2119-01-01 (80000)
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v >= 20000 && v <= 80000) {
      const ms = Math.round((v - EXCEL_EPOCH_OFFSET) * 86400000);
      const dt = new Date(ms);
      if (!Number.isNaN(dt.getTime())) {
        return validYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
      }
    }
    return null;
  }
  const s = String(v).trim();
  if (!s) return null;
  // 纯 5 位数字且在 Excel 序列号区间内（sheet_to_json 有时已转成字符串）
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n >= 20000 && n <= 80000) return normalizeDateValue(n);
  }
  // YYYY-M-D / YYYY/M/D / YYYY.M.D（可带时间尾部）
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (m) return validYmd(+m[1], +m[2], +m[3]);
  // YYYYMMDD 紧凑写法
  const m2 = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m2) return validYmd(+m2[1], +m2[2], +m2[3]);
  return null;
}
