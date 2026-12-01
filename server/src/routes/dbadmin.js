import path from 'path';
import fs from 'fs';
import multipart from '@fastify/multipart';
import { all, backupDb } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { stageRestore, restoreStatus, cancelRestore, backupDir } from '../services/restore.js';
import { createVerifiedBackup } from '../services/backup.js';
import { getSetting, getSettingInt } from '../db/settings.js';
import { isValidISODate } from '../lib/date-normalize.js';

// 恢复上传上限 500MB（单库快照通常远小于此）
const RESTORE_MAX_BYTES = 500 * 1024 * 1024;

export default async function dbadminRoutes(fastify) {
  // 仅当实例尚无 multipart 时注册（buildApp 已在根注册；仅挂本路由的测试则在此注册），
  // 避免 "Content type parser 'multipart/form-data' already present"。
  if (!fastify.hasContentTypeParser('multipart/form-data')) {
    await fastify.register(multipart, { limits: { fileSize: RESTORE_MAX_BYTES } });
  }

  const admin = { preHandler: [authMiddleware, adminOnly] };

  fastify.post('/api/dbadmin/backup', admin, async (req) => {
    const dir = backupDir();
    const r = createVerifiedBackup(dir, {
      retentionDays: getSettingInt('backup.retention_days', 30),
      secondaryDir: getSetting('backup.secondary_dir', ''),
    });
    writeAudit({ table: 'db', recordId: r.file, action: 'BACKUP', req, after: { verified: r.verified, mirrored: r.mirrored } });
    return { success: true, file: r.file, verified: r.verified, mirrored: r.mirrored, mirror_error: r.mirrorError };
  });

  fastify.get('/api/dbadmin/backups', admin, async () => {
    const dir = backupDir();
    if (!fs.existsSync(dir)) return { items: [] };
    const items = fs.readdirSync(dir).filter(f => f.endsWith('.db'))
      .map(f => ({ file: f, size: fs.statSync(path.join(dir, f)).size, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return { items };
  });

  // 一键导出当前库（VACUUM INTO 一致性快照 → 流式下载并自动清理临时文件）
  fastify.get('/api/dbadmin/export', admin, async (req, reply) => {
    const dir = path.dirname(backupDir());
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
    backupDb(tmp);
    writeAudit({ table: 'db', recordId: path.basename(tmp), action: 'EXPORT', req });
    const stream = fs.createReadStream(tmp);
    const cleanup = () => { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } };
    stream.once('close', cleanup);
    stream.once('error', cleanup);
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="plb-export-${Date.now()}.db"`);
    return reply.send(stream);
  });

  // 下载指定备份文件（仅允许 backups 目录内符合白名单格式的 .db 裸文件名）
  const SAFE_BACKUP_NAME = /^[a-zA-Z0-9._-]+\.db$/;
  fastify.get('/api/dbadmin/backups/:file/download', admin, async (req, reply) => {
    const name = String(req.params.file || '');
    if (!SAFE_BACKUP_NAME.test(name) || name.includes('..')) {
      return reply.status(400).send({ error: '非法文件名' });
    }
    const dir = path.resolve(backupDir());
    const full = path.resolve(dir, name);
    if (!full.startsWith(dir + path.sep) || !fs.existsSync(full)) {
      return reply.status(404).send({ error: '备份文件不存在' });
    }
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${name}"`);
    return reply.send(fs.createReadStream(full));
  });

  // 上传备份并排入恢复（multipart）。不就地改库，重启后由 applyPendingRestore() 生效。
  fastify.post('/api/dbadmin/restore', admin, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    let buf;
    try { buf = await file.toBuffer(); } catch { return reply.status(413).send({ error: '备份文件过大或读取失败' }); }
    if (file.file.truncated) return reply.status(413).send({ error: '备份文件超过大小上限（500MB）' });
    try {
      const r = stageRestore(buf, req.user?.username);
      writeAudit({ table: 'db', recordId: 'restore-staged', action: 'RESTORE_STAGE', req });
      return { success: true, note: '已上传，将在服务器下次重启时生效；当前库会先自动留底', stagedAt: r.stagedAt, size: r.size };
    } catch (e) {
      return reply.status(400).send({ error: e.message });
    }
  });

  fastify.get('/api/dbadmin/restore/pending', admin, async () => ({ pending: restoreStatus() }));

  fastify.post('/api/dbadmin/restore/cancel', admin, async (req) => {
    cancelRestore();
    writeAudit({ table: 'db', recordId: 'restore-cancel', action: 'RESTORE_CANCEL', req });
    return { success: true };
  });

  // 只读数据质量巡检：不修改任何业务数据，快速扫描历史脏日期、越界坐标、空孔/一孔多管、
  // 非两位国别码、孤立节点、在保菌株无管、样品↔菌株单向断链等问题，供管理员定期核查清理。
  fastify.get('/api/dbadmin/data-audit', admin, async () => {
    const badIsolateDates = all("SELECT id, isolate_no, last_activation_date FROM isolate WHERE last_activation_date IS NOT NULL AND last_activation_date != ''")
      .filter(r => !isValidISODate(r.last_activation_date))
      .slice(0, 50);

    const invalidGps = all(
      `SELECT id, sample_no, latitude, longitude FROM fta_sample
       WHERE (latitude IS NOT NULL AND (latitude < -90 OR latitude > 90))
          OR (longitude IS NOT NULL AND (longitude < -180 OR longitude > 180))
          OR (latitude = 0 AND longitude = 0)
       LIMIT 50`,
    );

    const nonIso2Country = all(
      `SELECT id, sample_no, country FROM fta_sample
       WHERE country IS NOT NULL AND country != '' AND (length(country) != 2 OR country != upper(country))
       LIMIT 50`,
    );

    const invalidGenotypeJson = all(
      `SELECT id, sample_no, genotype_json FROM fta_sample
       WHERE genotype_json IS NOT NULL AND genotype_json != '' AND NOT json_valid(genotype_json)
       LIMIT 50`,
    );

    const slotCollisions = all(
      `SELECT s.id AS slot_id, s.name AS slot_name, COUNT(*) AS tube_count
       FROM tube t JOIN storage_node s ON s.id = t.storage_node_id
       WHERE t.status='在存' AND s.kind='slot'
       GROUP BY s.id HAVING COUNT(*) > 1
       LIMIT 50`,
    );

    const orphanNodes = all(
      `SELECT id, kind, name, parent_id FROM storage_node
       WHERE (kind != 'device' AND parent_id IS NULL)
          OR (parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM storage_node))
       LIMIT 50`,
    );

    const activeWithoutTubes = all(
      `SELECT i.id, i.isolate_no FROM isolate i
       WHERE (i.status IS NULL OR i.status='在保')
         AND NOT EXISTS (SELECT 1 FROM tube t WHERE t.isolate_id=i.id AND t.status='在存')
       ORDER BY i.isolate_no LIMIT 50`,
    );

    const brokenLinks = all(
      `SELECT s.id AS sample_id, s.sample_no, s.isolate_id, i.source_sample_id
       FROM fta_sample s LEFT JOIN isolate i ON i.id = s.isolate_id
       WHERE s.isolate_id IS NOT NULL AND s.isolate_id != '' AND (i.id IS NULL OR COALESCE(i.source_sample_id,'') != s.id)
       LIMIT 50`,
    );

    const checks = [
      { key: 'bad_isolate_dates', label: '菌株非法活化日期', count: badIsolateDates.length, items: badIsolateDates },
      { key: 'invalid_gps', label: '样品异常/越界经纬度', count: invalidGps.length, items: invalidGps },
      { key: 'non_iso2_country', label: '样品非标准2位国家码', count: nonIso2Country.length, items: nonIso2Country },
      { key: 'invalid_genotype_json', label: '样品损坏的基因型JSON', count: invalidGenotypeJson.length, items: invalidGenotypeJson },
      { key: 'slot_collisions', label: '同一孔位多支在存冻存管', count: slotCollisions.length, items: slotCollisions },
      { key: 'orphan_nodes', label: '孤立存储节点', count: orphanNodes.length, items: orphanNodes },
      { key: 'active_without_tubes', label: '在保菌株无在存冻存管', count: activeWithoutTubes.length, items: activeWithoutTubes },
      { key: 'broken_sample_isolate_links', label: '样品↔菌株关联不一致', count: brokenLinks.length, items: brokenLinks },
    ];
    return {
      scanned_at: new Date().toISOString(),
      total_issues: checks.reduce((s, c) => s + c.count, 0),
      checks,
    };
  });
}
