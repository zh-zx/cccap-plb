// 备份导入 / 恢复（阶段式）。参考 brc-helper-v2 的成熟方案，适配本项目的库路径与目录。
// 为何分两阶段：恢复不能在服务器持有连接时就地覆盖库文件（Windows 会 EBUSY/EPERM，
// 且旧 -wal 帧会串染新库）。故拆成：
//   1) stageRestore()：admin 在运行时上传备份 → 校验 SQLite 魔数、PRAGMA integrity_check 与核心业务表 → 落盘 staged + 待恢复标记（不改当前库）。
//   2) applyPendingRestore()：下次启动、initDb() 之前（此时无任何连接）执行真正的文件替换——
//      先对当前库执行 PRAGMA wal_checkpoint(TRUNCATE) 把未落盘的 WAL 事务刷回主库，
//      再快照留底，最后覆盖库文件、清掉 -wal/-shm、删除标记。
// 恢复是「连同 audit_log 一起回退」的动作，故留一条进程外日志 data/restore.log 作可追溯痕迹。
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REQUIRED_TABLES = ['user', 'fta_sample', 'isolate', 'storage_node', 'app_setting'];

// 延迟解析目录/路径：测试可先设 PLB_DATA_DIR / PLB_DB_PATH 再调用（与 connection.js 同款思路）
function dataDir() { return process.env.PLB_DATA_DIR || path.join(__dirname, '../../data'); }
function backupDir() { return path.join(dataDir(), 'backups'); }
function stagedFile() { return path.join(dataDir(), 'restore-staged.db'); }
function markerFile() { return path.join(dataDir(), 'restore-marker.json'); }
function restoreLog() { return path.join(dataDir(), 'restore.log'); }

// 与 connection.js 一致：honor PLB_DB_PATH，否则 server/data/resourcetrack.db
function resolveDbPath() { return process.env.PLB_DB_PATH || path.join(dataDir(), 'resourcetrack.db'); }

const SQLITE_MAGIC = 'SQLite format 3\0'; // 16 字节

function appendLog(line) {
  try { fs.appendFileSync(restoreLog(), `${new Date().toISOString()} ${line}\n`); } catch (_) { /* 日志失败不阻断恢复 */ }
}

function ensureDir(dir) { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); }

// 校验上传内容是否为 SQLite 库（头 16 字节魔数）
function isSqliteBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 16 && buf.toString('latin1', 0, 16) === SQLITE_MAGIC;
}

// 深度校验 SQLite 文件：只读打开 + PRAGMA integrity_check === 'ok' + 核心业务表齐全。
function verifySqliteFile(filePath) {
  let checkDb = null;
  try {
    checkDb = new DatabaseSync(filePath, { readOnly: true });
    const rows = checkDb.prepare('PRAGMA integrity_check').all();
    const ok = rows.length === 1 && String(rows[0]?.integrity_check || '').toLowerCase() === 'ok';
    if (!ok) {
      const e = new Error('数据库完整性校验失败（PRAGMA integrity_check 未通过），已拒绝恢复');
      e.code = 'CORRUPT_SQLITE';
      throw e;
    }
    const tables = new Set(
      checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
    );
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (missing.length) {
      const e = new Error(`不是有效的本系统数据库备份（缺少核心表：${missing.join(', ')}）`);
      e.code = 'INVALID_SCHEMA';
      throw e;
    }
  } catch (e) {
    if (e.code === 'CORRUPT_SQLITE' || e.code === 'INVALID_SCHEMA') throw e;
    const err = new Error(`数据库文件无法打开或已损坏（${e.message}）`);
    err.code = 'CORRUPT_SQLITE';
    throw err;
  } finally {
    if (checkDb) { try { checkDb.close(); } catch { /* ignore */ } }
  }
}

// 阶段一（运行时）：校验魔数 + 完整性 + 核心表结构后落盘 staged + 标记。不改动当前库。
export function stageRestore(buffer, uploadedBy) {
  if (!isSqliteBuffer(buffer)) {
    const e = new Error('不是有效的 SQLite 数据库文件（缺少 SQLite 文件头）'); e.code = 'NOT_SQLITE'; throw e;
  }
  ensureDir(dataDir());
  const tmpFile = path.join(dataDir(), `restore-verify-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
  try {
    fs.writeFileSync(tmpFile, buffer);
    verifySqliteFile(tmpFile);
    fs.renameSync(tmpFile, stagedFile());
  } catch (e) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    throw e;
  }
  const payload = { stagedAt: new Date().toISOString(), uploadedBy: uploadedBy || '', size: buffer.length };
  fs.writeFileSync(markerFile(), JSON.stringify(payload));
  appendLog(`STAGE by=${uploadedBy || '?'} size=${buffer.length}`);
  return { stagedAt: payload.stagedAt, size: payload.size };
}

// 待恢复状态（供 UI 展示「已排入恢复，重启后生效」）
export function restoreStatus() {
  if (!fs.existsSync(markerFile())) return null;
  try { return JSON.parse(fs.readFileSync(markerFile(), 'utf8')); }
  catch (_) { return { corrupt: true }; }
}

// 取消：删除 staged + 标记
export function cancelRestore() {
  for (const p of [stagedFile(), markerFile()]) {
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) { /* ignore */ }
  }
  return { cancelled: true };
}

// 阶段二（启动、initDb 之前）：应用待恢复标记。返回执行信息或 null（无标记）。
export function applyPendingRestore() {
  if (!fs.existsSync(markerFile())) return null;
  let marker;
  try { marker = JSON.parse(fs.readFileSync(markerFile(), 'utf8')); }
  catch (_) {
    try { fs.unlinkSync(markerFile()); } catch { /* ignore */ }
    appendLog('ABORT reason=marker-unreadable');
    return { aborted: true, reason: '恢复标记损坏，已忽略' };
  }

  if (!fs.existsSync(stagedFile())) {
    try { fs.unlinkSync(markerFile()); } catch (_) { /* ignore */ }
    appendLog('ABORT reason=staged-missing');
    return { aborted: true, reason: '待恢复文件缺失，已忽略' };
  }

  // 启动时再次校验 staged 文件，防止外部篡改或落盘损坏导致系统起不来
  try {
    verifySqliteFile(stagedFile());
  } catch (e) {
    appendLog(`ABORT reason=staged-invalid:${e.message}`);
    return { aborted: true, reason: `恢复取消：待恢复文件校验失败（${e.message}）` };
  }

  const dbFile = resolveDbPath();
  ensureDir(path.dirname(dbFile));
  ensureDir(backupDir());

  // (a) 若存在未刷盘的 -wal/-shm（例如上次非优雅退出），必须先执行 WAL checkpoint
  // 把最新已提交事务合并回主库文件，否则留底快照和当前数据会永久丢失 WAL 里的记录。
  let safety = null;
  if (fs.existsSync(dbFile)) {
    const walFile = dbFile + '-wal';
    if (fs.existsSync(walFile) || fs.existsSync(dbFile + '-shm')) {
      let curDb = null;
      try {
        curDb = new DatabaseSync(dbFile);
        curDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch (e) {
        appendLog(`ABORT reason=wal-checkpoint-failed:${e.message}`);
        return { aborted: true, reason: `恢复取消：当前库 WAL 刷盘失败（${e.message}），已保留原库以防数据丢失` };
      } finally {
        if (curDb) { try { curDb.close(); } catch { /* ignore */ } }
      }
    }
    safety = `pre-restore-${Date.now()}.db`;
    try { fs.copyFileSync(dbFile, path.join(backupDir(), safety)); }
    catch (e) { appendLog(`ABORT reason=safety-copy-failed:${e.message}`); return { aborted: true, reason: `恢复取消：留底快照失败（${e.message}）` }; }
  }
  // (b)(c) 覆盖前清掉旧 -wal/-shm（避免串染新库），再把 staged 复制为库文件（先写临时文件再改名）
  try {
    for (const ext of ['-wal', '-shm']) {
      const p = dbFile + ext;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    const tmp = dbFile + '.restoring';
    fs.copyFileSync(stagedFile(), tmp);
    fs.renameSync(tmp, dbFile);
  } catch (e) {
    appendLog(`FAIL reason=${e.message}`);
    return { aborted: true, reason: `恢复失败（${e.message}）；当前库未被破坏，可重试` };
  }
  // (d) 清理 staged + 标记
  try { fs.unlinkSync(stagedFile()); } catch (_) { /* ignore */ }
  try { fs.unlinkSync(markerFile()); } catch (_) { /* ignore */ }
  appendLog(`RESTORE by=${marker.uploadedBy || '?'} safety=${safety || 'none'} stagedAt=${marker.stagedAt || ''}`);
  return { restored: true, safety, stagedAt: marker.stagedAt || '', uploadedBy: marker.uploadedBy || '' };
}

export { backupDir, resolveDbPath };
