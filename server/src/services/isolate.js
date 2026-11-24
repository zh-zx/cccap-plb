import { get } from '../db/connection.js';

// 加月份并夹取到该月最后一天，避免 1/31 + 1 月溢出
export function addMonthsISO(dateISO, months) {
  const d = new Date(dateISO + (dateISO.length <= 10 ? 'T00:00:00Z' : ''));
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, dim));
  return d.toISOString().slice(0, 10);
}
// 介质→保存周期月数，来自 code_value(group='medium_cycle', code=介质)，title_zh 存月数；缺省 12
export function cycleMonths(medium) {
  const row = get('SELECT title_zh FROM code_value WHERE group_code=? AND code=?', ['medium_cycle', medium || 'water']);
  const n = parseInt(row?.title_zh, 10);
  return Number.isFinite(n) ? n : 12;
}
export function computeDue(lastActivationDate, months, todayISO) {
  // “今天”缺省取本地时钟（toISOString 是 UTC，北京时间 0–8 点会差一天）
  const dNow = new Date();
  const today = todayISO || `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
  if (!lastActivationDate) return { due_date: null, overdue: false, due_soon: false, days_left: null };
  const due_date = addMonthsISO(lastActivationDate, months);
  const days = Math.round((new Date(due_date) - new Date(today)) / 86400000);
  return { due_date, overdue: days < 0, due_soon: days >= 0 && days <= 30, days_left: days };
}
