// 统一分页参数钳制：防止 LIMIT -1（SQLite 视作无上限）或 NaN 引发全表扫描 / OOM。
export function clampLimit(raw, def = 50, max = 500) {
  const n = parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(n, max);
}

export function clampOffset(raw) {
  const n = parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}
