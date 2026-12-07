import { run } from '../db/connection.js';

const INSERT_SQL = 'INSERT INTO audit_log (table_name, record_id, action, before_json, after_json, user_id, username, ip_address) VALUES (?,?,?,?,?,?,?,?)';

// v2.19 P0 审计（W3-10）：统一 audit_log 写点。业务关键操作（打印/库存替换/分发/性状编辑）
// 此前不写审计。
//
// v1.29.2：传入 handle（tx 句柄）时，审计与业务写同一事务、共用同一连接；审计失败会抛出，
// 由 tx 回滚整笔业务——关键路径不再出现「业务成功但无审计留痕」。
// 不传 handle 时保持原有容错语义：审计失败只告警，绝不阻断已提交的业务（用于无法共用事务的旁路留痕）。
export function writeAudit({ table, recordId, action, before, after, req, handle = null }) {
  const params = [
    table,
    recordId != null ? String(recordId) : null,
    action,
    before !== undefined && before !== null ? JSON.stringify(before) : null,
    after !== undefined && after !== null ? JSON.stringify(after) : null,
    req?.user?.id || '',
    req?.user?.username || '',
    req?.ip || '',
  ];
  if (handle) {
    handle.run(INSERT_SQL, params);
    return;
  }
  try {
    run(INSERT_SQL, params);
  } catch (e) { console.error('[audit] writeAudit failed:', e?.message || e); }
}
