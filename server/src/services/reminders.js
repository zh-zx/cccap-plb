import { all, get, run } from '../db/connection.js';
import crypto from 'crypto';
import { cycleMonths, computeDue } from './isolate.js';

// 每天每菌株最多投递一条到期提醒（跨天去重）：
// 同一菌株 24h 内已存在 type='due' 消息则跳过，窗口随天数自然滚动。
// 全局消息（user_id/role 均为 NULL），所有登录用户可见。
export function postDueReminders() {
  let n = 0;
  for (const r of all('SELECT id, isolate_no, last_activation_date FROM isolate')) {
    const tube = all("SELECT medium FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id])[0];
    const d = computeDue(r.last_activation_date, cycleMonths(tube?.medium));
    if (!d.due_date || !(d.overdue || d.due_soon)) continue;
    const dup = get("SELECT id FROM sys_message WHERE type='due' AND ref_table='isolate' AND ref_id=? AND created_at > datetime('now','-1 day')", [r.id]);
    if (dup) continue;
    run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
      [crypto.randomUUID(), null, null, 'due', d.overdue ? `菌株逾期：${r.isolate_no}` : `菌株将到期：${r.isolate_no}`,
        `最近活化 ${r.last_activation_date}，到期 ${d.due_date}（${d.overdue ? '逾期' + Math.abs(d.days_left) + '天' : d.days_left + '天后'}）`, 'isolate', r.id]);
    n++;
  }

  // 阶段N（操作员工作流）：阈值规则驱动的操作提醒。
  // 转板后超 N 天未检查 / 活化后超 N 天未转管：以最近一条对应 kind 的传代事件为起点。
  const RULES = [
    { key: 'plate.check', kind: 'plate', label: '转板后', suffix: '未检查' },
    { key: 'activate.to_tube', kind: 'activate', label: '活化后', suffix: '未转管' },
  ];
  // “今天”取本地时钟：toISOString 是 UTC，北京时间 0–8 点会把阈值窗口算错一天
  const dNow = new Date();
  const today = `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
  for (const rule of RULES) {
    const cfg = get('SELECT days FROM threshold_rule WHERE key=? AND enabled=1', [rule.key]);
    if (!cfg || !(cfg.days > 0)) continue;
    for (const iso of all('SELECT id, isolate_no FROM isolate')) {
      const ev = get(
        'SELECT activation_date FROM subculture_event WHERE isolate_id=? AND kind=? AND activation_date IS NOT NULL ' +
        'ORDER BY activation_date DESC, created_at DESC LIMIT 1', [iso.id, rule.kind]);
      if (!ev?.activation_date) continue;
      const daysSince = Math.floor((new Date(today) - new Date(ev.activation_date)) / 86400000);
      if (!(daysSince > cfg.days)) continue;
      const title = `${rule.label}超 ${cfg.days} 天${rule.suffix}：${iso.isolate_no}`;
      // 去重：同一菌株、同一标题（含阈值 X）24h 内只投一次；标题区分不同 kind 的提醒
      const dup = get("SELECT id FROM sys_message WHERE type='due' AND ref_table='isolate' AND ref_id=? AND title=? AND created_at > datetime('now','-1 day')", [iso.id, title]);
      if (dup) continue;
      run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
        [crypto.randomUUID(), null, null, 'due', title,
          `${rule.label} ${ev.activation_date}，已 ${daysSince} 天（阈值 ${cfg.days} 天）`, 'isolate', iso.id]);
      n++;
    }
  }
  // B 阶段（引物库）：低量提醒。状态扫描型规则 primer.low（threshold_rule 可停用，days 字段不参与）：
  // remaining < low_threshold（两者都非空才判），同引物同标题 24h 只投一次。
  const lowRule = get("SELECT enabled FROM threshold_rule WHERE key='primer.low'");
  if (!lowRule || lowRule.enabled) {
    for (const p of all('SELECT id, name, remaining, remaining_unit, low_threshold FROM primer WHERE remaining IS NOT NULL AND low_threshold IS NOT NULL')) {
      if (!(p.remaining < p.low_threshold)) continue;
      const unit = p.remaining_unit || '';
      const title = `引物低量：${p.name}`;
      const dup = get("SELECT id FROM sys_message WHERE type='due' AND ref_table='primer' AND ref_id=? AND title=? AND created_at > datetime('now','-1 day')", [p.id, title]);
      if (dup) continue;
      run('INSERT INTO sys_message (id,user_id,role,type,title,body,ref_table,ref_id) VALUES (?,?,?,?,?,?,?,?)',
        [crypto.randomUUID(), null, null, 'due', title,
          `剩余 ${p.remaining}${unit}，低于阈值 ${p.low_threshold}${unit}，建议补订`, 'primer', p.id]);
      n++;
    }
  }
  return n;
}
