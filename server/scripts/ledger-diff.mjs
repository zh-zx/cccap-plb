#!/usr/bin/env node
// v1.30.8（H5 / 默认口径 B）：只读输出存量台账差异清单。
// 必须显式设置 PLB_DB_PATH（不提供默认值，避免误读生产库）；以 readOnly 打开，绝不修改数据。
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { collectLedgerDiff } from '../src/services/ledger-diff.js';

const dbPath = String(process.env.PLB_DB_PATH || '').trim();
if (!dbPath) {
  console.error('缺少 PLB_DB_PATH：请显式指定待检查的数据库文件路径（只读，不会修改数据）。');
  process.exit(2);
}
if (!fs.existsSync(dbPath)) {
  console.error(`数据库文件不存在：${dbPath}`);
  process.exit(2);
}

let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
  const diff = collectLedgerDiff(db);
  process.stdout.write(JSON.stringify(diff, null, 2) + '\n');
} catch (e) {
  console.error(`读取差异清单失败：${e.message}`);
  process.exitCode = 1;
} finally {
  if (db) db.close();
}
