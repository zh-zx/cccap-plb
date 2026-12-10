import { all, get } from '../db/connection.js';
import { nodePath } from './fta-dna.js';
import { normalizeDateValue } from '../lib/date-normalize.js';

// 统一「待办」事实来源（/api/todos 与 /api/operator/todo 共用，消除双端口径分裂）：
// - 仅针对仍在保藏/抢救中的菌株（在保 / 长势不良 / NULL）；已失活/丢失/污染停保/移出的菌株
//   永不删除、保留在台账与「待补引清单」统计里，但不再刷日常传代待办。
// - anomalies：全类别未解决巡检异常（tube/plate/activate），附库位路径与菌株状态；
// - windows：threshold_rule 驱动的传代作业窗口（90 天缓冲防补录历史刷屏，非法日期安全跳过，
//   plate.check 认 plate 巡检或后续转管办结，activate.to_tube 认转管事件或直接新增冻存管办结）。
export const ACTIVE_ISOLATE_SQL = "(status IS NULL OR status='' OR status IN ('在保','长势不良'))";
export const RESOURCING_STATUSES = ['失活', '丢失', '污染停保', '污染淘汰'];
export const BUFFER_DAYS = 90;

export function localTodayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const RULES = [
  { key: 'plate.check', kind: 'plate', clearedBy: 'plate_insp', label: '转板后未检查', action: '检查这批培养基平板（巡检 → 转板检查）', operatorTarget: 'inspection' },
  { key: 'activate.to_tube', kind: 'activate', clearedBy: 'tube_event', label: '活化后未转管', action: '把活化后的菌转到冻存管保存（批量录入 → 转冻存管）', operatorTarget: 'record-tube' },
];

export function buildTubeLocationLookup() {
  const latestTubeByIso = new Map();
  for (const t of all("SELECT isolate_id, medium, storage_node_id, filled_date FROM tube WHERE status='在存' ORDER BY filled_date DESC, created_at DESC")) {
    if (!latestTubeByIso.has(t.isolate_id)) latestTubeByIso.set(t.isolate_id, t);
  }
  const pathCache = new Map();
  const locOf = (nid) => {
    if (!nid) return null;
    if (!pathCache.has(nid)) pathCache.set(nid, nodePath(nid).path || null);
    return pathCache.get(nid);
  };
  const isoLocation = (isoId) => locOf(latestTubeByIso.get(isoId)?.storage_node_id);
  return { latestTubeByIso, locOf, isoLocation };
}

export function collectTodos({ today = localTodayISO(), lookup = null } = {}) {
  const { isoLocation } = lookup || buildTubeLocationLookup();

  // 未解决巡检异常（全类别），仅展示仍在保/长势不良菌株；附当前冻存管库位与菌株状态
  const anomalies = all(
    `SELECT i.id, i.isolate_id, i.isolate_no, i.category, i.issue, i.note, i.status, i.inspect_date, i.operator, i.batch_id,
            COALESCE(iso.status, '在保') AS isolate_status,
            (SELECT title_zh FROM code_value WHERE group_code='inspect_issue' AND code=i.issue) AS issue_zh
       FROM inspection i
       LEFT JOIN isolate iso ON iso.id = i.isolate_id
      WHERE i.status='open'
        AND (iso.id IS NULL OR iso.status IS NULL OR iso.status='' OR iso.status IN ('在保','长势不良'))
      ORDER BY i.inspect_date DESC, i.created_at DESC
      LIMIT 200`,
  ).map((r) => ({ ...r, location: isoLocation(r.isolate_id) }));

  const windows = [];
  for (const rule of RULES) {
    const cfg = get('SELECT days FROM threshold_rule WHERE key=? AND enabled=1', [rule.key]);
    if (!cfg || !(cfg.days > 0)) continue;
    const evs = all(
      `SELECT s.isolate_id, MAX(s.activation_date) AS last_date, iso.isolate_no, COALESCE(iso.status, '在保') AS isolate_status
         FROM subculture_event s
         JOIN isolate iso ON iso.id = s.isolate_id
        WHERE s.kind=? AND s.activation_date IS NOT NULL
          AND COALESCE(s.applied,1)=1 AND (s.result IS NULL OR s.result <> '未成功')
          AND (iso.status IS NULL OR iso.status='' OR iso.status IN ('在保','长势不良'))
        GROUP BY s.isolate_id`,
      [rule.kind],
    );
    for (const ev of evs) {
      const d0 = normalizeDateValue(ev.last_date);
      if (!d0) continue;
      const daysSince = Math.floor((new Date(today) - new Date(d0)) / 86400000);
      if (!Number.isFinite(daysSince) || daysSince <= cfg.days || daysSince > BUFFER_DAYS) continue;
      if (rule.clearedBy === 'plate_insp') {
        const done = get("SELECT id FROM inspection WHERE isolate_id=? AND category='plate' AND inspect_date >= ? LIMIT 1", [ev.isolate_id, d0])
          // v1.30.2（A2）：办结判定只认已生效且成功的转管事件——历史补录（applied=0）与「未成功」
          // 事件不关待办（拍板④：只有成功的才算）。业务日期按拍板①口径 activation_date 优先、
          // return_date 兜底（COALESCE）——subcultures 表单的扫码回管事件只有 return_date。
          || get("SELECT id FROM subculture_event WHERE isolate_id=? AND kind='tube' AND COALESCE(activation_date, return_date) >= ? AND COALESCE(applied,1)=1 AND (result IS NULL OR result <> '未成功') LIMIT 1", [ev.isolate_id, d0]);
        if (done) continue;
      } else {
        const done = get("SELECT id FROM subculture_event WHERE isolate_id=? AND kind='tube' AND COALESCE(activation_date, return_date) >= ? AND COALESCE(applied,1)=1 AND (result IS NULL OR result <> '未成功') LIMIT 1", [ev.isolate_id, d0])
          || get('SELECT id FROM tube WHERE isolate_id=? AND filled_date >= ? LIMIT 1', [ev.isolate_id, d0]);
        if (done) continue;
      }
      windows.push({
        isolate_id: ev.isolate_id,
        isolate_no: ev.isolate_no,
        isolate_status: ev.isolate_status,
        kind: rule.kind,
        label: rule.label,
        action: rule.action,
        operator_target: rule.operatorTarget,
        event_date: d0,
        days_since: daysSince,
        threshold_days: cfg.days,
        location: isoLocation(ev.isolate_id),
      });
    }
  }
  windows.sort((a, b) => b.days_since - a.days_since);
  return { anomalies, windows };
}
