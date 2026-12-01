import { get } from '../db/connection.js';
import { normalizeDateValue } from '../lib/date-normalize.js';

const DEFAULT_RULE_DAYS = { water: 365, ln2: 1825, dmso: 1825 };

function localTodayISO() {
  const dNow = new Date();
  return `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
}

// 加月份并夹取到该月最后一天，避免 1/31 + 1 月溢出；非法日期返回 null（绝不抛 RangeError）
export function addMonthsISO(dateISO, months) {
  const clean = normalizeDateValue(dateISO);
  if (!clean) return null;
  const d = new Date(clean + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + (+months || 0));
  const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, dim));
  return d.toISOString().slice(0, 10);
}

// 加天数（用于 threshold_rule 显式按天配置的保存周期）
export function addDaysISO(dateISO, days) {
  const clean = normalizeDateValue(dateISO);
  if (!clean) return null;
  const d = new Date(clean + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + (+days || 0));
  return d.toISOString().slice(0, 10);
}

// 介质→保存周期月数，来自 code_value(group='medium_cycle', code=介质)，title_zh 存月数；缺省 12
export function cycleMonths(medium) {
  const row = get('SELECT title_zh FROM code_value WHERE group_code=? AND code=?', ['medium_cycle', medium || 'water']);
  const n = parseInt(row?.title_zh, 10);
  return Number.isFinite(n) && n > 0 ? n : 12;
}

export function computeDue(lastActivationDate, months, todayISO) {
  const today = todayISO || localTodayISO();
  if (!lastActivationDate) return { due_date: null, overdue: false, due_soon: false, days_left: null };
  const due_date = addMonthsISO(lastActivationDate, months);
  if (!due_date) return { due_date: null, overdue: false, due_soon: false, days_left: null };
  const days = Math.round((new Date(due_date) - new Date(today)) / 86400000);
  return { due_date, overdue: days < 0, due_soon: days >= 0 && days <= 30, days_left: days };
}

// 结合阈值规则（threshold_rule: tube.<medium>）计算菌株到期状态：
// - 若管理员在阈值规则中停用了 tube.<medium>（enabled=0），则不触发到期提醒；
// - 若管理员在阈值规则中自定义了非默认天数（如把水介质改为 180 天），按天数生效；
// - 其余情况沿用 medium_cycle 按自然月计算（保持月末夹取与既有测试口径一致）。
export function computeIsolateDue(lastActivationDate, medium, todayISO) {
  const med = medium || 'water';
  const today = todayISO || localTodayISO();
  if (!lastActivationDate) return { due_date: null, overdue: false, due_soon: false, days_left: null };
  const rule = get('SELECT days, enabled FROM threshold_rule WHERE key=?', [`tube.${med}`]);
  if (rule) {
    if (!rule.enabled) return { due_date: null, overdue: false, due_soon: false, days_left: null, disabled: true };
    const defDays = DEFAULT_RULE_DAYS[med];
    if (rule.days > 0 && rule.days !== defDays) {
      const due_date = addDaysISO(lastActivationDate, rule.days);
      if (!due_date) return { due_date: null, overdue: false, due_soon: false, days_left: null };
      const days = Math.round((new Date(due_date) - new Date(today)) / 86400000);
      return { due_date, overdue: days < 0, due_soon: days >= 0 && days <= 30, days_left: days };
    }
  }
  return computeDue(lastActivationDate, cycleMonths(med), today);
}
