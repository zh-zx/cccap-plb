import fs from 'fs';
import path from 'path';
import { get, dbFilePath } from '../db/connection.js';
import { getSetting } from '../db/settings.js';
import { verifyToken } from '../middleware/auth.js';
import { latestBackupInfo, readBackupStatus } from '../services/backup.js';
import { backupDir, restoreStatus } from '../services/restore.js';

function isLoopbackIp(ip) {
  const s = String(ip || '');
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function isAdminRequest(req) {
  const hdr = String(req.headers?.authorization || '');
  if (!hdr.startsWith('Bearer ')) return false;
  const payload = verifyToken(hdr.slice(7).trim());
  if (!payload?.id) return false;
  try {
    const acct = get('SELECT role, status, token_version FROM user WHERE id = ?', [payload.id]);
    if (!acct || acct.status === 'disabled' || acct.status === 'pending') return false;
    if (Number(payload.tv ?? 0) !== Number(acct.token_version ?? 0)) return false;
    return acct.role === 'admin';
  } catch {
    return false;
  }
}

export default async function healthRoutes(fastify) {
  fastify.get('/api/health', async (req, reply) => {
    const deep = req.query?.deep === '1' || req.query?.deep === 'true';
    if (deep && !isLoopbackIp(req.ip) && !isAdminRequest(req)) {
      return reply.status(403).send({ ok: false, error: '深度健康检查仅限本机或管理员访问' });
    }

    let db_ok = false;
    try {
      const row = get('SELECT 1 AS ok');
      db_ok = row?.ok === 1;
    } catch {
      db_ok = false;
    }

    const bdir = backupDir();
    const lastBackup = latestBackupInfo(bdir);
    const bStatus = readBackupStatus(bdir);
    let mirrorConfigured = false;
    try { mirrorConfigured = Boolean(String(getSetting('backup.secondary_dir', '') || '').trim()); } catch { /* ignore */ }
    const mirrorOk = mirrorConfigured ? (bStatus?.mirror_configured ? Boolean(bStatus.mirrored) : null) : null;
    const print_agents_online = fastify.printAgents
      ? [...fastify.printAgents.values()].filter(a => a.socket && a.socket.readyState === 1).length
      : 0;

    const payload = {
      ok: db_ok,
      name: 'cccap-plb',
      version: '1.0.0',
      time: new Date().toISOString(),
      uptime_sec: Math.floor(process.uptime()),
      db_ok,
      last_backup_file: lastBackup?.file || null,
      last_backup_age_hours: lastBackup ? lastBackup.ageHours : null,
      mirror_configured: mirrorConfigured,
      mirror_ok: mirrorOk,
      mirror_error: mirrorConfigured && bStatus?.mirror_error ? bStatus.mirror_error : null,
      mirror_checked_at: bStatus?.at || null,
      print_agents_online,
      pending_restore: Boolean(restoreStatus()),
    };

    if (deep) {
      let integrity_ok = false;
      let integrity_detail = null;
      if (db_ok) {
        try {
          const qc = get('PRAGMA quick_check');
          const v = qc ? Object.values(qc)[0] : '';
          integrity_ok = v === 'ok';
          integrity_detail = String(v || '');
        } catch (e) {
          integrity_ok = false;
          integrity_detail = e.message;
        }
      }
      let disk_free_mb = null;
      try {
        const probeDir = fs.existsSync(bdir) ? bdir : path.dirname(bdir);
        if (typeof fs.statfsSync === 'function' && fs.existsSync(probeDir)) {
          const st = fs.statfsSync(probeDir);
          disk_free_mb = Math.floor((Number(st.bavail) * Number(st.bsize)) / (1024 * 1024));
        }
      } catch { /* 平台不支持 statfsSync 时留空 */ }
      payload.integrity_ok = integrity_ok;
      if (!integrity_ok && integrity_detail) payload.integrity_detail = integrity_detail;
      payload.disk_free_mb = disk_free_mb;
      // 资源占用观测（v1.25.5，只读）：主库 + -wal 的合计体积，以及进程 RSS 常驻内存。
      // 打不开/读不到文件时给 null，绝不影响健康判定本身。
      let db_size_mb = null;
      try {
        const dbFile = dbFilePath();
        let bytes = 0;
        for (const f of [dbFile, `${dbFile}-wal`]) {
          try { bytes += fs.statSync(f).size; } catch { /* 文件不存在（如尚无 -wal）不计入 */ }
        }
        db_size_mb = Math.round((bytes / (1024 * 1024)) * 100) / 100;
      } catch { /* 留空 */ }
      let memory_rss_mb = null;
      try { memory_rss_mb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100; } catch { /* 留空 */ }
      payload.db_size_mb = db_size_mb;
      payload.memory_rss_mb = memory_rss_mb;
      payload.ok = db_ok && integrity_ok;
    }

    if (!payload.ok) return reply.status(503).send(payload);
    return payload;
  });
}
