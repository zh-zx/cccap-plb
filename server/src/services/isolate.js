import { all, get } from '../db/connection.js';
import { normalizeDateValue } from '../lib/date-normalize.js';
import { effectiveEventSql } from './event-ledger.js';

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

// v1.29.2 补录口径（用户 2026-12-07 定稿）：
// 「补录只是历史，当前状态是什么就是什么，不能以补录为准；除非补录的业务日期比当前状态的
// 生效日期更靠后」。当前状态生效日期存在 isolate.status_date；存量行没有该列值时，
// 回退到历史事件中归一化后的最晚业务日期（兼容旧库，仍按业务日期而非文本 MAX 比较）。
//
// v1.30.8（H5）：事件业务日期以写入时固化的不可变快照 business_date 优先；存量行回退到
// 事件自身 activation_date / return_date。不再回退关联冻存管可变的 filled_date——无快照且
// 自身无日期时表示「未知/待人工核对」，不得用当前可编辑的管日期假装已知。
export function eventBusinessDate(row) {
  if (!row) return null;
  return normalizeDateValue(row.business_date)
    || normalizeDateValue(row.activation_date)
    || normalizeDateValue(row.return_date)
    || null;
}

function maxDateISO(...values) {
  let latest = null;
  for (const v of values) {
    const d = normalizeDateValue(v);
    if (d && (!latest || d > latest)) latest = d;
  }
  return latest;
}

// 归一化后的最晚「已生效」历史事件日期。applied=0 的记录只是历史留痕，result='未成功'
// 的事件从未生效（v1.30.8 H2），均不参与现态判断。
// kind='discard' 时只看停保事件（恢复守卫沿用的旧口径）；否则看全部事件（停保守卫口径）。
function latestAppliedEventDate(isolateId, kind) {
  const rows = kind
    ? all(`SELECT e.business_date, e.activation_date, e.return_date FROM subculture_event e WHERE e.isolate_id=? AND e.kind=? AND ${effectiveEventSql('e')}`, [isolateId, kind])
    : all(`SELECT e.business_date, e.activation_date, e.return_date FROM subculture_event e WHERE e.isolate_id=? AND ${effectiveEventSql('e')}`, [isolateId]);
  let latest = null;
  for (const r of rows) {
    const d = eventBusinessDate(r);
    if (d && (!latest || d > latest)) latest = d;
  }
  return latest;
}

// v1.30.8（H1）：人工状态更正的独立生效日期。存量补录/人工改状态留痕在独立表，
// 不再把「新建当天录入的 status_date」误当成人工更正证据（新建例外仍由 last_activation_date 判定）。
function latestManualCorrectionDate(isolateId) {
  const rows = all('SELECT effective_date FROM isolate_status_correction WHERE isolate_id=?', [isolateId]);
  let latest = null;
  for (const r of rows) {
    const d = normalizeDateValue(r.effective_date);
    if (d && (!latest || d > latest)) latest = d;
  }
  return latest;
}

// 当前状态生效日期 = max(status_date, 最晚人工更正日期, 该口径下最晚的已生效历史事件日期)。
// 取较大值：手工改状态（无对应事件）由 status_date / 更正记录主导；若之后又有更晚的有效作业，
// 则以该作业日期为准——两者都不能被更早的补录覆盖。
function effectiveStatusDate(isolateId, kind) {
  const iso = get('SELECT status_date FROM isolate WHERE id=?', [isolateId]);
  return maxDateISO(
    iso?.status_date,
    latestManualCorrectionDate(isolateId),
    latestAppliedEventDate(isolateId, kind),
  );
}

function operationBaseDate(isolateId) {
  const iso = get('SELECT last_activation_date FROM isolate WHERE id=?', [isolateId]);
  if (normalizeDateValue(iso?.last_activation_date)) return effectiveStatusDate(isolateId, null);
  // 新建例外（P2-15）：无活化日期且无人工更正、无已生效事件时允许更早历史补录生效；
  // 一旦有人工状态更正（H1）或已生效事件，仍以这些真实业务证据为守卫基准。
  return maxDateISO(latestManualCorrectionDate(isolateId), latestAppliedEventDate(isolateId, null));
}

// P1-04：历史补录不得覆盖之后已经确定的当前状态。
// 只有当补录的业务日期严格晚于「当前停保状态生效日期」时，才允许自动恢复「在保」。
// 业务日期更早或相同（同日先后无法判定，保守不恢复）的补录只留历史事件，不改当前状态。
// 非法业务日期一律 fail-closed（不改状态）。
export function mayRestoreIsolateStatus(isolateId, eventDateISO) {
  const date = normalizeDateValue(eventDateISO);
  if (!date) return false;
  const base = effectiveStatusDate(isolateId, 'discard');
  return !base || date > base;
}

// P1-04 镜像守卫（2026-12-03 业务拍板 2A）：补录的「停保」同样不得覆盖之后已经发生的作业。
// 补录的停保业务日期严格早于当前状态生效日期（或之后已有的最晚作业日期）时，只留历史事件，
// 不更新当前状态、也不移出在存冻存管。同日按「停保生效」处理（业务拍板：同日偏向停保）。
// 非法业务日期一律 fail-closed（不改状态）。
// 调用时机改到事件插入之前（v1.29.2），不再包含本次事件本身。
export function mayApplyDiscardStatus(isolateId, eventDateISO) {
  const date = normalizeDateValue(eventDateISO);
  if (!date) return false;
  // v1.30.7（P2-15）新建例外保持：无活化日期、无人工更正、无已生效事件的菌株允许更早停保生效；
  // v1.30.8（H1）：人工状态更正（独立表）与已生效事件共同构成守卫基准。
  const base = operationBaseDate(isolateId);
  return !base || date >= base;
}

// v1.30.2 补录守卫（P1-04B）：当前「在保」的菌株补录更早的普通作业（转板/活化/转管）时，
// 若业务日期早于该菌株当前状态生效口径（status_date 与最晚已生效事件取较大值）的基准日期，
// 这笔作业只是历史留痕——不得落「在存」冻存管占用孔位、不得推时钟、不得关闭待办/提醒。
// 同日多笔作业是正常业务，用 >= 判定（非严格晚于）；非法业务日期一律 fail-closed（视为历史）。
// 拍板口径（2026-12-09）：activation_date 优先于 return_date（eventBusinessDate）；
// 完全无日期的历史事件不参与基准（latestAppliedEventDate 跳过空日期）——均保持现状。
// 例外（v1.30.2 回归 v1-20-14）：新建菌株没填活化日期时 status_date 是「建卡当天」的录入
// 痕迹而非生物事件日期，不得用它否决更早的历史补录（否则活化后未转管窗口永远不可见）。
// 此时基准只看已生效事件；菌株完全无已生效事件时允许补录生效。
export function mayApplyNormalOperation(isolateId, eventDateISO) {
  const date = normalizeDateValue(eventDateISO);
  if (!date) return false;
  const base = operationBaseDate(isolateId);
  return !base || date >= base;
}

// 写「当前状态」时同步记录生效业务日期（v1.29.2）。columns 用 tx 句柄的 run。
export function setIsolateStatus(dbRun, isolateId, status, effectiveDateISO) {
  dbRun('UPDATE isolate SET status=?, status_date=? WHERE id=?',
    [status, normalizeDateValue(effectiveDateISO), isolateId]);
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
