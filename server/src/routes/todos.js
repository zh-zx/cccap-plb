import { all, get } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

// v1.20.14：统一「待办」接口（管理员「病菌库 → 待办」tab 与操作员「待办」页共用，单一事实来源）。
//
// anomalies —— 未解决巡检异常，全类别（tube/plate/activate）：
//   菌株状态口径（台账 pill / 3D 红点）只认冻存管检查，活化/转板的异常从这里让管理员与
//   操作员知情（2026-11-26 用户确认：操作员的待办要覆盖全部类别）。
//
// windows —— 传代作业窗口（阈值规则 threshold_rule 驱动，与消息提醒同一套规则）：
//   plate.check     转板后超 N 天未检查 —— 「已办结」= 之后有 plate 类巡检记录；
//   activate.to_tube 活化后超 N 天未转管 —— 「已办结」= 之后有转冻存管（kind='tube'）事件。
//   90 天缓冲（2026-11-26 用户确认）：事件早于 90 天的不再进待办，避免补录历史数据刷屏。
const BUFFER_DAYS = 90;
// 业务“今天”取本地时钟（toISOString 是 UTC，北京时间 0–8 点会差一天）
function todayISO() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

const RULES = [
  { key: 'plate.check', kind: 'plate', clearedBy: 'plate_insp', label: '转板后未检查', action: '检查这批培养基平板（巡检 → 转板检查）', operatorTarget: 'inspection' },
  { key: 'activate.to_tube', kind: 'activate', clearedBy: 'tube_event', label: '活化后未转管', action: '把活化后的菌转到冻存管保存（批量录入 → 转冻存管）', operatorTarget: 'record-tube' },
];

export default async function todosRoutes(fastify) {
  fastify.get('/api/todos', { preHandler: [authMiddleware] }, async () => {
    const anomalies = all(
      `SELECT i.id, i.isolate_id, i.isolate_no, i.category, i.issue, i.note, i.status, i.inspect_date, i.operator, i.batch_id,
        (SELECT title_zh FROM code_value WHERE group_code='inspect_issue' AND code=i.issue) AS issue_zh
       FROM inspection i WHERE i.status='open'
       ORDER BY i.inspect_date DESC, i.created_at DESC LIMIT 200`);

    const today = todayISO();
    const windows = [];
    for (const rule of RULES) {
      const cfg = get('SELECT days FROM threshold_rule WHERE key=? AND enabled=1', [rule.key]);
      if (!cfg || !(cfg.days > 0)) continue;
      // 每株最近一次对应 kind 的传代事件（业务日期）
      const evs = all(
        `SELECT s.isolate_id, MAX(s.activation_date) AS last_date FROM subculture_event s
         WHERE s.kind=? AND s.activation_date IS NOT NULL GROUP BY s.isolate_id`, [rule.kind]);
      for (const ev of evs) {
        const daysSince = Math.floor((new Date(today) - new Date(ev.last_date)) / 86400000);
        if (daysSince <= cfg.days) continue;   // 窗口未到
        if (daysSince > BUFFER_DAYS) continue; // 90 天缓冲
        if (rule.clearedBy === 'plate_insp') {
          const done = get(`SELECT id FROM inspection WHERE isolate_id=? AND category='plate' AND inspect_date > ? LIMIT 1`, [ev.isolate_id, ev.last_date]);
          if (done) continue;
        } else {
          const done = get(`SELECT id FROM subculture_event WHERE isolate_id=? AND kind='tube' AND activation_date > ? LIMIT 1`, [ev.isolate_id, ev.last_date]);
          if (done) continue;
        }
        const iso = get('SELECT isolate_no FROM isolate WHERE id=?', [ev.isolate_id]);
        if (!iso) continue;
        windows.push({ isolate_id: ev.isolate_id, isolate_no: iso.isolate_no, kind: rule.kind,
          label: rule.label, action: rule.action, operator_target: rule.operatorTarget,
          event_date: ev.last_date, days_since: daysSince, threshold_days: cfg.days });
      }
    }
    windows.sort((a, b) => b.days_since - a.days_since);
    return { anomalies, windows };
  });
}
