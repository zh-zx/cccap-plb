// v1.30.8（H5 / 默认口径 B）：存量台账差异只读清单。
// 只读取，不自动纠正任何存量数据；由管理员核对后再决定是否人工处理。
import { normalizeDateValue } from '../lib/date-normalize.js';

function allRows(db, sql) {
  if (typeof db.all === 'function') return db.all(sql, []);
  return db.prepare(sql).all();
}

export function collectLedgerDiff(db) {
  const eventsMissingSnapshot = allRows(db, `
    SELECT e.id, e.isolate_id, e.kind, e.operator, e.activation_date, e.return_date,
           e.result, e.applied, e.new_tube_id, t.filled_date AS linked_tube_filled_date
      FROM subculture_event e
      LEFT JOIN tube t ON t.id = e.new_tube_id
     WHERE COALESCE(e.applied,1)=1
       AND (e.result IS NULL OR e.result <> '未成功')
       AND (e.business_date IS NULL OR TRIM(e.business_date)='')
     ORDER BY e.created_at, e.id
  `).map((r) => {
    const fallbackDate = normalizeDateValue(r.activation_date) || normalizeDateValue(r.return_date) || null;
    return {
      ...r,
      legacy_fallback_date: fallbackDate,
      needs_manual_review: !fallbackDate,
      reason: fallbackDate
        ? '存量事件缺少不可变业务日期快照，读取端回退事件自身日期；无需自动改写'
        : '存量事件无快照且自身无日期（仅能关联到可变冻存管），按未知/待人工核对处理',
    };
  });
  const eventsUnknownBusinessDate = eventsMissingSnapshot.filter((e) => e.needs_manual_review);

  const failedEventsMarkedApplied = allRows(db, `
    SELECT e.id, e.isolate_id, e.kind, e.operator, e.activation_date, e.return_date,
           e.result, e.applied, e.new_tube_id, e.created_at
      FROM subculture_event e
     WHERE e.result='未成功' AND COALESCE(e.applied,1)=1
     ORDER BY e.created_at, e.id
  `);

  const failedEventActiveTubes = allRows(db, `
    SELECT t.id, t.isolate_id, t.storage_node_id, t.status, t.filled_date,
           e.id AS event_id, e.applied AS event_applied, e.result AS event_result
      FROM tube t
      JOIN subculture_event e ON e.new_tube_id = t.id
     WHERE e.result='未成功'
       AND (COALESCE(t.status,'') <> '移出' OR t.storage_node_id IS NOT NULL)
     ORDER BY t.id, e.id
  `);

  const historyTubesWithSlot = allRows(db, `
    SELECT t.id, t.isolate_id, t.storage_node_id, t.status, t.filled_date,
           e.id AS event_id, e.applied AS event_applied, e.kind AS event_kind
      FROM tube t
      JOIN subculture_event e ON e.new_tube_id = t.id
     WHERE COALESCE(e.applied,1)=0
       AND (COALESCE(t.status,'') <> '移出' OR t.storage_node_id IS NOT NULL)
     ORDER BY t.id, e.id
  `);

  const statusDatesWithoutCorrection = allRows(db, `
    SELECT i.id, i.isolate_no, i.status, i.status_date
      FROM isolate i
     WHERE i.status_date IS NOT NULL AND TRIM(i.status_date) <> ''
       AND NOT EXISTS (
         SELECT 1 FROM isolate_status_correction c
          WHERE c.isolate_id = i.id AND c.effective_date IS NOT NULL AND TRIM(c.effective_date) <> ''
       )
     ORDER BY i.isolate_no, i.id
  `);

  return {
    readOnly: true,
    eventsMissingSnapshot,
    eventsUnknownBusinessDate,
    failedEventsMarkedApplied,
    failedEventActiveTubes,
    historyTubesWithSlot,
    statusDatesWithoutCorrection,
    totals: {
      eventsMissingSnapshot: eventsMissingSnapshot.length,
      eventsUnknownBusinessDate: eventsUnknownBusinessDate.length,
      failedEventsMarkedApplied: failedEventsMarkedApplied.length,
      failedEventActiveTubes: failedEventActiveTubes.length,
      historyTubesWithSlot: historyTubesWithSlot.length,
      statusDatesWithoutCorrection: statusDatesWithoutCorrection.length,
    },
  };
}
