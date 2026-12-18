import { all, get, run } from '../db/connection.js';
import crypto from 'crypto';
import { computeIsolateDue, eventBusinessDate } from './isolate.js';
import { normalizeDateValue } from '../lib/date-normalize.js';
import { effectiveEventSql, realTubeSql } from './event-ledger.js';

function localTodayISO() {
  const dNow = new Date();
  return `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
}

// 每天每菌株按「消息标题」最多投递一条提醒（跨天去重）：
// - 只检查在保菌株（status IS NULL 或 status='在保'），已淘汰/失活/移出菌株不再骚扰；
// - 冻存管到期与操作提醒（转板未检/活化未转管）分标题去重，互不吞没；
// - 转板后已有更新巡检或已转管 → 闭环不告警；活化后已有更新转管或新建冻存管 → 闭环不告警；
// - 单条坏数据用 try/catch 隔离，绝不中断整轮投递。
//
// v1.25.5 资源占用加固（零功能变更）：原先循环内逐菌/逐规则的 get() 是 N+1（2000 菌株一轮上万次查询），
// 现改为固定几条批量预取（最新在存管、最新各类传代事件、最新巡检/装管日期、24h 已发提醒去重键），
// 循环内只做内存判断。提醒标题、去重窗口（24h）、闭环判定与投递顺序全部保持不变。
export function postDueReminders() {
  let n = 0;
  const activeIsolates = all("SELECT id, isolate_no, last_activation_date FROM isolate WHERE status IS NULL OR status='' OR status IN ('在保','长势不良')");

  // 批量预取 1：各活跃菌株最新在存冻存管的介质（窗口函数，一次扫描）
  // v1.30.8（H4）：只认真实存管，失败/历史留痕事件关联管不得冒充在存管。
  const latestTubeMediumByIso = new Map();
  for (const t of all(`SELECT isolate_id, medium FROM (
      SELECT t.isolate_id, t.medium, ROW_NUMBER() OVER (PARTITION BY t.isolate_id ORDER BY t.filled_date DESC) rn
      FROM tube t WHERE t.status='在存' AND ${realTubeSql('t')}) WHERE rn=1`)) {
    latestTubeMediumByIso.set(t.isolate_id, t.medium);
  }

  // 批量预取 2：各菌株各类事件（plate/activate/tube）的最新业务日期（一次扫描）
  // 闭环判定等价改写：原「EXISTS(date >= evDate)」⟺「MAX(date) >= evDate」（日期均为 ISO 文本，比较口径一致）
  // v1.30.2（A2）：历史补录（applied=0）与「未成功」事件不参与闭环基准（拍板④：只有成功的才算）。
  // v1.30.8（H3/H5）：日期取事件不可变业务日期快照（存量回退 activation_date/return_date），
  // 归一化后再比较；仅关联新管且无快照的存量事件按未知不入基准，不再读取可变 tube.filled_date。
  const latestEventDateByIsoKind = new Map(); // `${isolate_id}|${kind}` -> normalized business date
  for (const e of all(`SELECT e.isolate_id, e.kind, e.business_date, e.activation_date, e.return_date
      FROM subculture_event e
      WHERE e.kind IN ('plate','activate','tube') AND ${effectiveEventSql('e')}`)) {
    const d = eventBusinessDate(e);
    if (!d) continue;
    const key = `${e.isolate_id}|${e.kind}`;
    const prev = latestEventDateByIsoKind.get(key);
    if (!prev || d > prev) latestEventDateByIsoKind.set(key, d);
  }

  // 批量预取 3：各菌株最新巡检日期（仅转板检查 category='plate'，与待办同口径）/ 最新装管日期
  const latestInspectDateByIso = new Map(
    all("SELECT isolate_id, MAX(inspect_date) d FROM inspection WHERE category='plate' GROUP BY isolate_id")
      .map(r => [r.isolate_id, normalizeDateValue(r.d)]).filter(([, d]) => d),
  );
  const latestTubeFillDateByIso = new Map(
    // v1.30.7（P1-15）/ v1.30.8（H4）：只认真实存管，排除历史留痕/失败事件关联管；
    // 无关联事件的真实手工管（在存/耗完）仍然有效。
    all(`SELECT t.isolate_id, MAX(t.filled_date) d FROM tube t
      WHERE t.filled_date IS NOT NULL AND ${realTubeSql('t')} GROUP BY t.isolate_id`)
      .map(r => [r.isolate_id, normalizeDateValue(r.d)]).filter(([, d]) => d),
  );

  // 批量预取 4：过去 24h 已发的提醒去重键。
  // - 菌株到期提醒：原查法是「ref 相同 + 标题匹配两个前缀之一」即算重复，这里按 ref 归并成 Set；
  // - 规则提醒 / 引物提醒：按「ref + 完整标题」精确匹配。
  const recentDueByRefTitle = new Set(); // `${ref_table}|${ref_id}|${title}`
  const recentDueIsolateIds = new Set(); // 有「菌株逾期/菌株将到期」提醒的 isolate_id
  for (const m of all(
    "SELECT ref_table, ref_id, title FROM sys_message WHERE type='due' AND created_at > datetime('now','-1 day') AND ref_table IN ('isolate','primer')",
  )) {
    recentDueByRefTitle.add(`${m.ref_table}|${m.ref_id}|${m.title}`);
    if (m.ref_table === 'isolate' && (/^菌株逾期：/.test(String(m.title)) || /^菌株将到期：/.test(String(m.title)))) {
      recentDueIsolateIds.add(m.ref_id);
    }
  }

  for (const r of activeIsolates) {
    try {
      const d = computeIsolateDue(r.last_activation_date, latestTubeMediumByIso.get(r.id));
      if (!d.due_date || !(d.overdue || d.due_soon)) continue;
      if (recentDueIsolateIds.has(r.id)) continue;
      const title = d.overdue ? `菌株逾期：${r.isolate_no}` : `菌株将到期：${r.isolate_no}`;
      run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
        [crypto.randomUUID(), null, null, 'due', title,
          `最近活化 ${r.last_activation_date}，到期 ${d.due_date}（${d.overdue ? '逾期' + Math.abs(d.days_left) + '天' : d.days_left + '天后'}）`, 'isolate', r.id]);
      recentDueIsolateIds.add(r.id);
      n++;
    } catch (e) {
      console.error(`[reminders] isolate=${r.isolate_no}:`, e.message);
    }
  }

  // 阶段N（操作员工作流）：阈值规则驱动的操作提醒。
  // 转板后超 N 天未检查 / 活化后超 N 天未转管：检查后续闭环动作后再决定是否告警。
  const RULES = [
    { key: 'plate.check', kind: 'plate', label: '转板后', suffix: '未检查' },
    { key: 'activate.to_tube', kind: 'activate', label: '活化后', suffix: '未转管' },
  ];
  const today = localTodayISO();
  for (const rule of RULES) {
    const cfg = get('SELECT days FROM threshold_rule WHERE key=? AND enabled=1', [rule.key]);
    if (!cfg || !(cfg.days > 0)) continue;
    for (const iso of activeIsolates) {
      try {
        const evDate = normalizeDateValue(latestEventDateByIsoKind.get(`${iso.id}|${rule.kind}`));
        if (!evDate) continue;
        // 闭环判定：
        // - plate.check：转板后（>= evDate）若有巡检记录或已转冻存管，即已处理；
        // - activate.to_tube：活化后（>= evDate）若有转管事件或新建在存冻存管，即已处理。
        const tubedDate = latestEventDateByIsoKind.get(`${iso.id}|tube`);
        if (rule.key === 'plate.check') {
          const inspDate = normalizeDateValue(latestInspectDateByIso.get(iso.id));
          if ((inspDate && inspDate >= evDate) || (tubedDate && tubedDate >= evDate)) continue;
        } else if (rule.key === 'activate.to_tube') {
          const fillDate = normalizeDateValue(latestTubeFillDateByIso.get(iso.id));
          if ((tubedDate && tubedDate >= evDate) || (fillDate && fillDate >= evDate)) continue;
        }
        const daysSince = Math.floor((new Date(today) - new Date(evDate)) / 86400000);
        if (!(daysSince > cfg.days)) continue;
        const title = `${rule.label}超 ${cfg.days} 天${rule.suffix}：${iso.isolate_no}`;
        const dedupKey = `isolate|${iso.id}|${title}`;
        if (recentDueByRefTitle.has(dedupKey)) continue;
        run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
          [crypto.randomUUID(), null, null, 'due', title,
            `${rule.label} ${evDate}，已 ${daysSince} 天（阈值 ${cfg.days} 天）`, 'isolate', iso.id]);
        recentDueByRefTitle.add(dedupKey);
        n++;
      } catch (e) {
        console.error(`[reminders] rule=${rule.key} isolate=${iso.isolate_no}:`, e.message);
      }
    }
  }
  // B 阶段（引物库）：低量提醒。状态扫描型规则 primer.low（threshold_rule 可停用，days 字段不参与）：
  // remaining < low_threshold（两者都非空才判），同引物同标题 24h 只投一次。
  const lowRule = get("SELECT enabled FROM threshold_rule WHERE key='primer.low'");
  if (!lowRule || lowRule.enabled) {
    for (const p of all('SELECT id, name, remaining, remaining_unit, low_threshold FROM primer WHERE remaining IS NOT NULL AND low_threshold IS NOT NULL')) {
      try {
        if (!(p.remaining < p.low_threshold)) continue;
        const unit = p.remaining_unit || '';
        const title = `引物低量：${p.name}`;
        const dedupKey = `primer|${p.id}|${title}`;
        if (recentDueByRefTitle.has(dedupKey)) continue;
        run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
          [crypto.randomUUID(), null, null, 'due', title,
            `剩余 ${p.remaining}${unit}，低于阈值 ${p.low_threshold}${unit}，建议补订`, 'primer', p.id]);
        recentDueByRefTitle.add(dedupKey);
        n++;
      } catch (e) {
        console.error(`[reminders] primer=${p.name}:`, e.message);
      }
    }
  }
  return n;
}
