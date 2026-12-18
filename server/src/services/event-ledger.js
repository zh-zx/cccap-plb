// Shared ledger predicates (v1.30.8, H1–H5).
// - EFFECTIVE_EVENT_SQL: an event that affects current stock / clock / to-do / reminder state.
//   "applied=0" marks backdated history-only events; result='未成功' never becomes effective.
// - EVENT_BUSINESS_DATE_SQL: immutable event business date. New writes snapshot business_date at
//   insert time; legacy rows fall back to their own activation/return date only. A mutable
//   linked tube.filled_date is never used as an event date (missing evidence stays unknown).
// - REAL_TUBE_SQL: a tube that represents real current stock. History-only / failed event tubes
//   are never revived by merely filling storage_node_id, while genuine manual tubes (no linked
//   event) and operator put-back moves remain valid.
export function effectiveEventSql(alias = 'e') {
  return `COALESCE(${alias}.applied,1)=1 AND (${alias}.result IS NULL OR ${alias}.result <> '未成功')`;
}

export function eventBusinessDateSql(alias = 'e') {
  return `COALESCE(NULLIF(${alias}.business_date,''), NULLIF(${alias}.activation_date,''), NULLIF(${alias}.return_date,''))`;
}

export function realTubeSql(alias = 't') {
  return `((${alias}.status IS NULL OR ${alias}.status <> '移出') AND NOT EXISTS (` +
    `SELECT 1 FROM subculture_event te WHERE te.new_tube_id=${alias}.id ` +
    `AND (COALESCE(te.applied,1)=0 OR te.result='未成功')))`;
}
