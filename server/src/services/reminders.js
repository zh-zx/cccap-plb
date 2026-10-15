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
  return n;
}
