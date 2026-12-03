import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { backupDb, getDb, run } from '../db/connection.js';

const BACKUP_RE = /^plb-backup-.+\.db$/;

function pruneOldBackups(dir, retentionDays) {
  if (!fs.existsSync(dir)) return;
  const cutoff = Date.now() - Math.max(1, retentionDays) * 86400000;
  for (const f of fs.readdirSync(dir)) {
    if (!BACKUP_RE.test(f)) continue;
    const p = path.join(dir, f);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    } catch { /* ignore */ }
  }
}

// 校验生成的备份文件：只读打开并执行 PRAGMA integrity_check，避免静默落盘损坏快照。
export function verifyBackupFile(filePath) {
  let db = null;
  try {
    db = new DatabaseSync(filePath, { open: true, readOnly: true });
    const row = db.prepare('PRAGMA integrity_check').get();
    const val = row ? Object.values(row)[0] : '';
    if (val === 'ok') return { ok: true };
    return { ok: false, reason: String(val || 'unknown') };
  } catch (e) {
    return { ok: false, reason: e.message || String(e) };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

// 异地/网盘镜像备份（best-effort）：失败仅记警告，绝不破坏本地主备份。
export function mirrorBackupToSecondary(srcPath, secondaryDir, { retentionDays = 30 } = {}) {
  const targetDir = String(secondaryDir || '').trim();
  if (!targetDir) return { mirrored: false };
  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const dest = path.join(targetDir, path.basename(srcPath));
    const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.copyFileSync(srcPath, tmp);
      fs.renameSync(tmp, dest);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      fs.copyFileSync(srcPath, dest);
    }
    pruneOldBackups(targetDir, retentionDays);
    return { mirrored: true, dest };
  } catch (e) {
    console.warn('[backup] 异地镜像备份失败（不影响本地主备份）：', e.message);
    return { mirrored: false, error: e.message };
  }
}

const STATUS_FILE = 'last-backup-status.json';

// 增量镜像系统上传附件目录（server/data/uploads → <secondaryDir>/uploads）：
// 仅复制新增或大小/修改时间变化的文件，不跟随符号链接，确保换机灾备不丢文件中心上传副本与导入原表。
export function syncUploadsToSecondary(uploadsDir, secondaryDir) {
  const targetDir = String(secondaryDir || '').trim();
  if (!targetDir || !uploadsDir || !fs.existsSync(uploadsDir)) {
    return { synced: 0, skipped: 0, error: null };
  }
  const destRoot = path.join(targetDir, 'uploads');
  let synced = 0;
  let skipped = 0;
  try {
    const walk = (srcCur, dstCur) => {
      fs.mkdirSync(dstCur, { recursive: true });
      for (const de of fs.readdirSync(srcCur, { withFileTypes: true })) {
        if (de.isSymbolicLink()) continue;
        const s = path.join(srcCur, de.name);
        const d = path.join(dstCur, de.name);
        if (de.isDirectory()) {
          walk(s, d);
        } else if (de.isFile()) {
          const sst = fs.statSync(s);
          let same = false;
          try {
            const dst = fs.statSync(d);
            same = dst.size === sst.size && Math.abs(dst.mtimeMs - sst.mtimeMs) < 2000;
          } catch { /* 目标尚不存在 */ }
          if (same) {
            skipped++;
            continue;
          }
          const tmp = `${d}.tmp-${process.pid}-${Date.now()}`;
          try {
            fs.copyFileSync(s, tmp);
            fs.renameSync(tmp, d);
          } catch {
            try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
            fs.copyFileSync(s, d);
          }
          try { fs.utimesSync(d, sst.atime, sst.mtime); } catch { /* ignore */ }
          synced++;
        }
      }
    };
    walk(uploadsDir, destRoot);
    return { synced, skipped, error: null };
  } catch (e) {
    console.warn('[backup] 上传附件异地镜像失败（不影响本地主备份）：', e.message);
    return { synced, skipped, error: e.message };
  }
}

export function readBackupStatus(dir) {
  if (!dir) return null;
  const p = path.join(dir, STATUS_FILE);
  try {
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function writeBackupStatus(dir, status) {
  try {
    const p = path.join(dir, STATUS_FILE);
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2));
    fs.renameSync(tmp, p);
  } catch { /* 状态文件写失败不阻断备份主流程 */ }
}

// 创建经过完整性校验的备份快照，按需镜像数据库与 uploads 上传副本到 secondaryDir，并落盘状态供健康探针读取。
export function createVerifiedBackup(dir, { retentionDays = 30, secondaryDir = '', uploadsDir = path.join(path.dirname(dir), 'uploads') } = {}) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const file = `plb-backup-${Date.now()}.db`;
  const dest = path.join(dir, file);
  backupDb(dest);
  const check = verifyBackupFile(dest);
  if (!check.ok) {
    try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    throw new Error(`备份完整性校验失败：${check.reason}`);
  }
  const hasSecondary = Boolean(String(secondaryDir || '').trim());
  const m = mirrorBackupToSecondary(dest, secondaryDir, { retentionDays });
  const u = hasSecondary && m.mirrored ? syncUploadsToSecondary(uploadsDir, secondaryDir) : { synced: 0, skipped: 0, error: null };
  const mirrorError = m.error || u.error || null;
  const mirrored = hasSecondary && !!m.mirrored && !u.error;
  writeBackupStatus(dir, {
    at: new Date().toISOString(),
    file,
    verified: true,
    mirror_configured: hasSecondary,
    mirrored,
    mirror_error: mirrorError,
    uploads_synced: u.synced || 0,
    uploads_skipped: u.skipped || 0,
  });
  return { file, verified: true, mirrored, mirrorError, uploadsSynced: u.synced || 0, uploadsSkipped: u.skipped || 0 };
}

export function latestBackupInfo(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  let newest = null;
  for (const f of fs.readdirSync(dir)) {
    if (!BACKUP_RE.test(f)) continue;
    try {
      const st = fs.statSync(path.join(dir, f));
      if (!newest || st.mtimeMs > newest.mtimeMs) {
        newest = { file: f, size: st.size, mtimeMs: st.mtimeMs };
      }
    } catch { /* ignore */ }
  }
  if (!newest) return null;
  const ageHours = Math.max(0, Math.round(((Date.now() - newest.mtimeMs) / 3600000) * 100) / 100);
  return { ...newest, ageHours };
}

// 每日自动备份：以 backups 目录里最新 plb-backup-*.db 的 mtime 判断——
// 今天（本地 0 点起）还没备份过就备份一次，否则不动；过期清理每次检查都执行。
// 必须看文件而非内存计时：笔记本每天关机，进程往往活不满 24 小时，
// 内存计时 + 「至少间隔 N 小时」门槛会导致一次都触发不了（曾断档 24 天）。
export function ensureDailyBackup(dir, { retentionDays = 30, secondaryDir = '', uploadsDir = path.join(path.dirname(dir), 'uploads') } = {}) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  pruneOldBackups(dir, retentionDays);
  const todayStart = new Date().setHours(0, 0, 0, 0);
  const latest = latestBackupInfo(dir);
  if (latest && latest.mtimeMs >= todayStart) return null; // 今天已备份过
  return createVerifiedBackup(dir, { retentionDays, secondaryDir, uploadsDir });
}

// 每日无损维护（v1.25.5 资源占用加固）：每个本地自然日只跑一次（模块内日期守卫，进程重启后首轮补跑）。
// - print_job 超过 30 天且已终态（completed/cancelled）→ 只清空 html 正文，任务行与全部元数据保留（历史不删）；
// - login_log 超过 180 天的登录流水清理（非业务表；audit_log 与业务历史一律不动）；
// - PRAGMA optimize：让 SQLite 按真实查询模式刷新统计，配合新增索引长期稳定执行计划。
// force=true 供测试与手动调用显式执行。返回本次统计，失败返回 null 且不推进日期守卫（下一轮重试）。
let lastMaintenanceDay = '';
export function runDailyMaintenance({ force = false, now = new Date() } = {}) {
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (!force && lastMaintenanceDay === day) return null;
  let printJobsSlimmed = 0;
  let loginLogsPurged = 0;
  try {
    const r = run(
      "UPDATE print_job SET html='' WHERE status IN ('completed','cancelled') AND created_at < datetime('now','-30 day') AND html IS NOT NULL AND html <> ''",
    );
    printJobsSlimmed = Number(r.changes) || 0;
    const d = run("DELETE FROM login_log WHERE created_at < datetime('now','-180 day')");
    loginLogsPurged = Number(d.changes) || 0;
  } catch (e) {
    console.warn('[maintenance] 每日维护失败（不影响服务，下一轮重试）：', e.message);
    return null;
  }
  let optimized = false;
  try { getDb().exec('PRAGMA optimize'); optimized = true; } catch { /* ignore */ }
  lastMaintenanceDay = day;
  return { day, printJobsSlimmed, loginLogsPurged, optimized };
}
