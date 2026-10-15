// 备份导入 / 恢复（阶段式）。参考 brc-helper-v2 的成熟方案，适配本项目的库路径与目录。
// 为何分两阶段：恢复不能在服务器持有连接时就地覆盖库文件（Windows 会 EBUSY/EPERM，
// 且旧 -wal 帧会串染新库）。故拆成：
//   1) stageRestore()：admin 在运行时上传备份 → 校验 SQLite 魔数 → 落盘 staged + 待恢复标记（不改当前库）。
//   2) applyPendingRestore()：下次启动、initDb() 之前（此时无任何连接）执行真正的文件替换——
//      先给当前库快照留底，再覆盖库文件、清掉 -wal/-shm、删除标记。
// 恢复是「连同 audit_log 一起回退」的动作，故留一条进程外日志 data/restore.log 作可追溯痕迹。
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

// 阶段一（运行时）：校验并落盘 staged + 标记。不改动当前库。
export function stageRestore(buffer, uploadedBy) {
  if (!isSqliteBuffer(buffer)) {
    const e = new Error('不是有效的 SQLite 数据库文件（缺少 SQLite 文件头）'); e.code = 'NOT_SQLITE'; throw e;
  }
  ensureDir(dataDir());
  fs.writeFileSync(stagedFile(), buffer);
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

  const dbFile = resolveDbPath();
  ensureDir(path.dirname(dbFile));
  ensureDir(backupDir());

  // (a) 先把「当前库」快照留底，使恢复本身可回退（库已关闭，普通文件复制即可）
  let safety = null;
  if (fs.existsSync(dbFile)) {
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
