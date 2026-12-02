import { all, get, run } from '../db/connection.js';
import crypto from 'crypto';
import { computeIsolateDue } from './isolate.js';
import { normalizeDateValue } from '../lib/date-normalize.js';

function localTodayISO() {
  const dNow = new Date();
  return `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
}

// 每天每菌株按「消息标题」最多投递一条提醒（跨天去重）：
// - 只检查在保菌株（status IS NULL 或 status='在保'），已淘汰/失活/移出菌株不再骚扰；
// - 冻存管到期与操作提醒（转板未检/活化未转管）分标题去重，互不吞没；
// - 转板后已有更新巡检或已转管 → 闭环不告警；活化后已有更新转管或新建冻存管 → 闭环不告警；
// - 单条坏数据用 try/catch 隔离，绝不中断整轮投递。
export function postDueReminders() {
  let n = 0;
  const activeIsolates = all("SELECT id, isolate_no, last_activation_date FROM isolate WHERE status IS NULL OR status='' OR status IN ('在保','长势不良')");

  for (const r of activeIsolates) {
    try {
      const tube = get("SELECT medium FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id]);
      const d = computeIsolateDue(r.last_activation_date, tube?.medium);
      if (!d.due_date || !(d.overdue || d.due_soon)) continue;
      const title = d.overdue ? `菌株逾期：${r.isolate_no}` : `菌株将到期：${r.isolate_no}`;
      const dup = get(
        "SELECT id FROM sys_message WHERE type='due' AND ref_table='isolate' AND ref_id=? AND (title LIKE '菌株逾期：%' OR title LIKE '菌株将到期：%') AND created_at > datetime('now','-1 day')",
        [r.id],
      );
      if (dup) continue;
      run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
        [crypto.randomUUID(), null, null, 'due', title,
          `最近活化 ${r.last_activation_date}，到期 ${d.due_date}（${d.overdue ? '逾期' + Math.abs(d.days_left) + '天' : d.days_left + '天后'}）`, 'isolate', r.id]);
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
        const ev = get(
          'SELECT activation_date, created_at FROM subculture_event WHERE isolate_id=? AND kind=? AND activation_date IS NOT NULL ' +
          'ORDER BY activation_date DESC, created_at DESC LIMIT 1', [iso.id, rule.kind]);
        const evDate = normalizeDateValue(ev?.activation_date);
        if (!evDate) continue;
        // 闭环判定：
        // - plate.check：转板后（>= evDate）若有巡检记录或已转冻存管，即已处理；
        // - activate.to_tube：活化后（>= evDate）若有转管事件或新建在存冻存管，即已处理。
        if (rule.key === 'plate.check') {
          const inspected = get('SELECT 1 FROM inspection WHERE isolate_id=? AND inspect_date >= ? LIMIT 1', [iso.id, evDate]);
          const tubed = get("SELECT 1 FROM subculture_event WHERE isolate_id=? AND kind='tube' AND activation_date >= ? LIMIT 1", [iso.id, evDate]);
          if (inspected || tubed) continue;
        } else if (rule.key === 'activate.to_tube') {
          const tubedEv = get("SELECT 1 FROM subculture_event WHERE isolate_id=? AND kind='tube' AND activation_date >= ? LIMIT 1", [iso.id, evDate]);
          const tubedRow = get("SELECT 1 FROM tube WHERE isolate_id=? AND filled_date >= ? LIMIT 1", [iso.id, evDate]);
          if (tubedEv || tubedRow) continue;
        }
        const daysSince = Math.floor((new Date(today) - new Date(evDate)) / 86400000);
        if (!(daysSince > cfg.days)) continue;
        const title = `${rule.label}超 ${cfg.days} 天${rule.suffix}：${iso.isolate_no}`;
        const dup = get("SELECT id FROM sys_message WHERE type='due' AND ref_table='isolate' AND ref_id=? AND title=? AND created_at > datetime('now','-1 day')", [iso.id, title]);
        if (dup) continue;
        run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
          [crypto.randomUUID(), null, null, 'due', title,
            `${rule.label} ${evDate}，已 ${daysSince} 天（阈值 ${cfg.days} 天）`, 'isolate', iso.id]);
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
        const dup = get("SELECT id FROM sys_message WHERE type='due' AND ref_table='primer' AND ref_id=? AND title=? AND created_at > datetime('now','-1 day')", [p.id, title]);
        if (dup) continue;
        run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
          [crypto.randomUUID(), null, null, 'due', title,
            `剩余 ${p.remaining}${unit}，低于阈值 ${p.low_threshold}${unit}，建议补订`, 'primer', p.id]);
        n++;
      } catch (e) {
        console.error(`[reminders] primer=${p.name}:`, e.message);
      }
    }
  }
  return n;
}
