import fs from 'fs';
import path from 'path';
import { run, dbFilePath } from '../db/connection.js';

const INSERT_SQL = 'INSERT INTO audit_log (table_name, record_id, action, before_json, after_json, user_id, username, ip_address) VALUES (?,?,?,?,?,?,?,?)';

// v2.19 P0 审计（W3-10）：统一 audit_log 写点。业务关键操作（打印/库存替换/分发/性状编辑）
// 此前不写审计。
//
// v1.29.2：传入 handle（tx 句柄）时，审计与业务写同一事务、共用同一连接；审计失败会抛出，
// 由 tx 回滚整笔业务——关键路径不再出现「业务成功但无审计留痕」。
// v1.30.4（C1）：不传 handle 时不再吞错——旁路写点的业务写都已提交（打印已派发/取消已生效），
// 向调用方抛出会把「业务成功」翻成 500，客户端重试就是重复业务（重复打印、重复建菌），
// 所以这里仍然不抛；但失败不再只有一声 console：整条审计记录连同错误一起以 JSONL 落盘到
// 库目录的 audit-failures.log，可事后人工恢复留痕，审计丢失从「悄悄丢」变成「有据可查」。
function deadLetterAudit(params, err) {
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      error: err?.message || String(err),
      table_name: params[0], record_id: params[1], action: params[2],
      before_json: params[3], after_json: params[4],
      user_id: params[5], username: params[6], ip_address: params[7],
    });
    fs.appendFileSync(path.join(path.dirname(dbFilePath()), 'audit-failures.log'), line + '\n');
  } catch (_) { /* 兜底自身绝不抛 */ }
}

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
  } catch (e) {
    console.error('[audit] writeAudit failed:', e?.message || e, `table=${params[0]} action=${params[2]} record=${params[1]}`);
    deadLetterAudit(params, e);
  }
}
