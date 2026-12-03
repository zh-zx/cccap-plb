import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// v2.7: 从 sql.js（内存库+5s整库写盘）迁移到 node:sqlite（原生 SQLite + WAL）
// 真实 SQLite 即时落盘、支持 WAL 与索引，满足大数据量（大量附件）下的稳定与检索性能。
// 现有 server/data/brc.db 是标准 SQLite 文件，node:sqlite 直接打开，无需数据迁移。

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../../data');

// 延迟解析库路径：测试先在 process.env.PLB_DB_PATH 指向临时库再调用 initDb()，
// 若在模块加载时固化路径，则先 import 路由（间接 import 本模块）的测试会误连真实库。
function resolveDbPath() {
  return process.env.PLB_DB_PATH || path.join(DATA_DIR, 'resourcetrack.db');
}

let db = null;
let txDepth = 0;
// 本连接的写入代数：每次 run()/事务内语句成功执行后 +1。
// 统计缓存（summary / year_options 等）把它并入版本签名，保证 UPDATE 类写入（不改变 COUNT/MAX(rowid)）
// 也会立刻使缓存失效，读取永远看到最新值；纯读期间代数不变，连续调用可复用缓存。
let writeSeq = 0;

export function writeEpoch() {
  return writeSeq;
}

// 当前库文件路径（延迟解析后的实际值；health 深度探针统计主库 + -wal 体积用）
export function dbFilePath() {
  return resolveDbPath();
}

// 轻量「表版本签名」：COUNT(*) + MAX(rowid) + 写入代数。
// 仅用于内部常量表名（由代码硬编码，绝不接受用户输入）做缓存键。
export function tableSignature(table) {
  const row = get(`SELECT COUNT(*) c, COALESCE(MAX(rowid), 0) m FROM ${table}`);
  return `${row.c}:${row.m}:${writeSeq}`;
}

export function initDb() {
  if (db) { try { db.close(); } catch (e) { /* ignore */ } db = null; } // 允许重复初始化切换库（测试隔离）
  txDepth = 0;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  db = new DatabaseSync(resolveDbPath());
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');   // WAL + NORMAL：性能与崩溃安全兼顾
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function getDb() {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  return db;
}

// 与 sql.js 兼容：参数中 undefined 归一为 null（node:sqlite 对 undefined 绑定会抛错）
function bindParams(params) {
  return (params || []).map(p => (p === undefined ? null : p));
}

// 与 sql.js 兼容：返回 { changes, lastInsertRowid }（node:sqlite 语句自动回收，无需 finalize）
export function run(sql, params = []) {
  const d = getDb();
  const r = d.prepare(sql).run(...bindParams(params));
  writeSeq++;
  return r;
}

export function get(sql, params = []) {
  const d = getDb();
  const row = d.prepare(sql).get(...bindParams(params));
  return row === undefined ? undefined : row;
}

export function all(sql, params = []) {
  const d = getDb();
  return d.prepare(sql).all(...bindParams(params));
}

export function exec(sql) {
  const d = getDb();
  d.exec(sql);
}

// 事务包装：顶层使用 BEGIN IMMEDIATE 提前拿到写锁（配合 busy_timeout 避免并发中途 SQLITE_BUSY 死锁）；
// 嵌套调用自动降级为 SAVEPOINT，防止 "cannot start a transaction within a transaction"。
export function tx(fn) {
  const d = getDb();
  const nested = txDepth > 0;
  const sp = nested ? `sp_${txDepth}` : null;
  if (nested) d.exec(`SAVEPOINT ${sp}`);
  else d.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const r = fn({ run: (sql, params = []) => { const out = d.prepare(sql).run(...bindParams(params)); writeSeq++; return out; }, get: (sql, params = []) => d.prepare(sql).get(...bindParams(params)), all: (sql, params = []) => d.prepare(sql).all(...bindParams(params)) });
    if (nested) d.exec(`RELEASE SAVEPOINT ${sp}`);
    else d.exec('COMMIT');
    return r;
  } catch (e) {
    try {
      if (nested) {
        d.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        d.exec(`RELEASE SAVEPOINT ${sp}`);
      } else {
        d.exec('ROLLBACK');
      }
    } catch (_) { /* ignore */ }
    throw e;
  } finally {
    txDepth = Math.max(0, txDepth - 1);
  }
}

// WAL 下数据即时落盘，无需定时整库导出；保留此函数仅供旧调用方兼容
export function saveDb() {
  if (!db) return;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
}

// WAL 下 copyFileSync 不安全，改用 VACUUM INTO 生成一致性快照
export function backupDb(targetPath) {
  const d = getDb();
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  d.exec(`VACUUM INTO '${String(targetPath).replace(/'/g, "''")}'`);
  return targetPath;
}

export function closeDb() {
  txDepth = 0;
  if (db) {
    saveDb();
    db.close();
    db = null;
  }
}

// 兼容旧调用（真实 SQLite 已即时落盘，无需定时保存）
let saveInterval = null;
export function startAutoSave(intervalMs = 5000) {
  if (saveInterval) clearInterval(saveInterval);
  // no-op：WAL 下写事务即时持久化
}

export function stopAutoSave() {
  if (saveInterval) {
    clearInterval(saveInterval);
    saveInterval = null;
  }
}
