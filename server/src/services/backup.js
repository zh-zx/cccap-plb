import fs from 'fs';
import path from 'path';
import { backupDb } from '../db/connection.js';

// 每日自动备份：以 backups 目录里最新 plb-backup-*.db 的 mtime 判断——
// 今天（本地 0 点起）还没备份过就备份一次，否则不动；过期清理每次检查都执行。
// 必须看文件而非内存计时：笔记本每天关机，进程往往活不满 24 小时，
// 内存计时 + 「至少间隔 N 小时」门槛会导致一次都触发不了（曾断档 24 天）。
export function ensureDailyBackup(dir, { retentionDays = 30 } = {}) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const names = () => fs.readdirSync(dir).filter(f => /^plb-backup-.+\.db$/.test(f));
  const cutoff = Date.now() - Math.max(1, retentionDays) * 86400000;
  for (const f of names()) {
    const p = path.join(dir, f);
    if (fs.statSync(p).mtimeMs < cutoff) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
  }
  const todayStart = new Date().setHours(0, 0, 0, 0);
  let newest = 0;
  for (const f of names()) {
    const m = fs.statSync(path.join(dir, f)).mtimeMs;
    if (m > newest) newest = m;
  }
  if (newest >= todayStart) return null; // 今天已备份过
  const file = `plb-backup-${Date.now()}.db`;
  backupDb(path.join(dir, file));
  return { file };
}
