import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { backupDb } from '../db/connection.js';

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

// 创建经过完整性校验的备份快照，并按需镜像到 secondaryDir。
export function createVerifiedBackup(dir, { retentionDays = 30, secondaryDir = '' } = {}) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const file = `plb-backup-${Date.now()}.db`;
  const dest = path.join(dir, file);
  backupDb(dest);
  const check = verifyBackupFile(dest);
  if (!check.ok) {
    try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    throw new Error(`备份完整性校验失败：${check.reason}`);
  }
  const m = mirrorBackupToSecondary(dest, secondaryDir, { retentionDays });
  return { file, verified: true, mirrored: !!m.mirrored, mirrorError: m.error || null };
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
export function ensureDailyBackup(dir, { retentionDays = 30, secondaryDir = '' } = {}) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  pruneOldBackups(dir, retentionDays);
  const todayStart = new Date().setHours(0, 0, 0, 0);
  const latest = latestBackupInfo(dir);
  if (latest && latest.mtimeMs >= todayStart) return null; // 今天已备份过
  return createVerifiedBackup(dir, { retentionDays, secondaryDir });
}
