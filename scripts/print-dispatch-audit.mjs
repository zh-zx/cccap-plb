#!/usr/bin/env node
// v1.30.10（D4，第三批打印可靠性整改）：打印「未确认派发」只读差异清单。
// 用法：
//   node scripts/print-dispatch-audit.mjs --db <数据库文件路径>
//   PLB_DB_PATH=<数据库文件路径> node scripts/print-dispatch-audit.mjs
// 口径（拍板⑤）：只读打开（readOnly），绝不写库、绝不改业务数据、绝不发送任何消息；
// 按 audit_log 时间线把 print_job 分为 reliable / settled / closed / never_dispatched /
// unknown / live_queued 六组，未知项单列待人工核对。
// 安全：不提供生产库默认值；若解析后的路径就是仓库生产库 server/data/resourcetrack.db，
// 必须显式追加 --allow-production 才继续（默认拒绝退出码 3）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { analyzePrintDispatchGaps } from '../server/src/services/print-dispatch-audit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROD_DB = path.resolve(__dirname, '../server/data/resourcetrack.db');

function parseArgs(argv) {
  const out = { db: '', allowProduction: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') {
      out.db = String(argv[++i] || '').trim();
    } else if (a.startsWith('--db=')) {
      out.db = a.slice(5).trim();
    } else if (a === '--allow-production') {
      out.allowProduction = true;
    } else if (a === '-h' || a === '--help') {
      out.help = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(
    '用法：node scripts/print-dispatch-audit.mjs --db <数据库文件路径> [--allow-production]\n'
    + '也可通过环境变量 PLB_DB_PATH 指定数据库文件。只读，不会修改任何数据。\n',
  );
  process.exit(0);
}

const rawDb = args.db || String(process.env.PLB_DB_PATH || '').trim();
if (!rawDb) {
  console.error('缺少数据库路径：请用 --db <路径> 或环境变量 PLB_DB_PATH 显式指定待检查的数据库文件（只读，不会修改数据）。');
  process.exit(2);
}
const dbPath = path.resolve(rawDb);
const sameAsProd = process.platform === 'win32'
  ? dbPath.toLowerCase() === PROD_DB.toLowerCase()
  : dbPath === PROD_DB;
if (sameAsProd && !args.allowProduction) {
  console.error(`拒绝直接检查生产数据库：${PROD_DB}。请先复制一份副本再检查，或确认后显式追加 --allow-production。`);
  process.exit(3);
}
if (!fs.existsSync(dbPath)) {
  console.error(`数据库文件不存在：${dbPath}`);
  process.exit(2);
}

let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
  const q = {
    all: (sql, params = []) => db.prepare(sql).all(...params),
    get: (sql, params = []) => db.prepare(sql).get(...params),
  };
  const report = analyzePrintDispatchGaps(q);
  const out = {
    database: dbPath,
    readOnly: true,
    generatedAt: report.generatedAt,
    counts: report.counts,
    groups: {
      reliable: report.reliable,
      settled: report.settled,
      closed: report.closed,
      never_dispatched: report.neverDispatched,
      unknown: report.unknown,
      live_queued: report.liveQueued,
    },
  };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
} catch (e) {
  console.error(`读取打印派发差异清单失败：${e && e.message ? e.message : e}`);
  process.exitCode = 1;
} finally {
  if (db) db.close();
}
