#!/usr/bin/env node
/**
 * 清理历史迁移残留的「传代历史」。
 *
 * 背景：scripts/migrate-base.mjs 迁移「晚疫病菌保存」时，往 subculture_event 写入约 1800 条
 * 活化记录，note 带迁移标记 `[mig:e]`/`[mig:e0]`，操作人来自飞书显示名（如「用户865536」「飞书用户2984RA」）。
 * 用户希望删除这些噪声记录——菌株自身信息与到期时钟保存在 isolate.last_activation_date，
 * 删除事件不会影响「到期」计算。
 *
 * 用法：
 *   PLB_DB_PATH=/tmp/plb-live.db node scripts/cleanup-migrated.mjs
 *   （缺省库路径 server/data/resourcetrack.db，与 connection.js 一致）
 *
 * 安全：先 PRINT 命中数量，再删除；仅删迁移/垃圾标记行，不触碰真实（非迁移）事件。
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB = process.env.PLB_DB_PATH || path.join(__dirname, '../server/data/resourcetrack.db');

// 迁移/垃圾标记：note 含 'mig'（迁移标记）或 operator 为飞书「用户xxxxx」。
const JUNK_WHERE = "(note LIKE '%mig%' OR operator LIKE '用户%')";
// 残留的明显垃圾操作人（删除后仍存在时置空）
const JUNK_OPERATOR_WHERE = "(operator LIKE '用户%' OR operator LIKE '飞书用户%')";

function main() {
  if (!fs.existsSync(DB)) {
    console.error(`[cleanup] 库文件不存在: ${DB}`);
    process.exit(1);
  }
  const db = new DatabaseSync(DB);
  db.exec('PRAGMA busy_timeout=5000');

  const count = (where) =>
    db.prepare(`SELECT COUNT(*) c FROM subculture_event ${where ? 'WHERE ' + where : ''}`).get().c;

  console.log(`[cleanup] 库: ${DB}`);
  const before = count('');
  const junk = count(JUNK_WHERE);
  console.log(`[cleanup] subculture_event 总数: ${before}`);
  console.log(`[cleanup] 命中迁移/垃圾 ( ${JUNK_WHERE} ): ${junk}`);

  if (junk === 0) {
    console.log('[cleanup] 无匹配，跳过删除。');
    return;
  }

  db.exec('BEGIN');
  let deleted = 0;
  try {
    deleted = db.prepare(`DELETE FROM subculture_event WHERE ${JUNK_WHERE}`).run().changes;
    // 兜底：删除后若仍有残留的明显垃圾操作人，置空（保留记录本身）。
    const nulled = db.prepare(`UPDATE subculture_event SET operator=NULL WHERE ${JUNK_OPERATOR_WHERE}`).run().changes;
    db.exec('COMMIT');
    console.log(`[cleanup] 已删除: ${deleted} 条`);
    console.log(`[cleanup] 剩余垃圾操作人置空: ${nulled} 条`);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  const after = count('');
  console.log(`[cleanup] 剩余 subculture_event: ${after}`);
  console.log(`[cleanup] 完成：${before} → ${after}（删除 ${deleted}）。`);
  db.close();
}

try { main(); } catch (e) { console.error('[cleanup] 异常:', e); process.exit(1); }
