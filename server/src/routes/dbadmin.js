import path from 'path';
import fs from 'fs';
import multipart from '@fastify/multipart';
import { all, get, backupDb } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { stageRestore, restoreStatus, cancelRestore, backupDir } from '../services/restore.js';
import { createVerifiedBackup, readBackupStatus } from '../services/backup.js';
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
    writeAudit({ table: 'db', recordId: r.file, action: 'BACKUP', req, after: { verified: r.verified, mirrored: r.mirrored, uploadsSynced: r.uploadsSynced } });
    return { success: true, file: r.file, verified: r.verified, mirrored: r.mirrored, mirror_error: r.mirrorError, uploads_synced: r.uploadsSynced };
  });

  fastify.get('/api/dbadmin/backups', admin, async () => {
    const dir = backupDir();
    const mirror_status = readBackupStatus(dir);
    if (!fs.existsSync(dir)) return { items: [], mirror_status };
    const items = fs.readdirSync(dir).filter(f => f.endsWith('.db'))
      .map(f => ({ file: f, size: fs.statSync(path.join(dir, f)).size, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return { items, mirror_status };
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

  // 只读数据质量巡检：count 始终返回真实总数，items 最多返回 50 条样例（避免超过 50 条时总数低报）。
  fastify.get('/api/dbadmin/data-audit', admin, async () => {
    const badIsolateDatesAll = all("SELECT id, isolate_no, last_activation_date FROM isolate WHERE last_activation_date IS NOT NULL AND last_activation_date != ''")
      .filter(r => !isValidISODate(r.last_activation_date));

    const gpsWhere = `(latitude IS NOT NULL AND (latitude < -90 OR latitude > 90))
       OR (longitude IS NOT NULL AND (longitude < -180 OR longitude > 180))
       OR (latitude = 0 AND longitude = 0)`;
    const invalidGpsCount = get(`SELECT COUNT(*) c FROM fta_sample WHERE ${gpsWhere}`).c;
    const invalidGps = all(`SELECT id, sample_no, latitude, longitude FROM fta_sample WHERE ${gpsWhere} LIMIT 50`);

    const iso2Where = `country IS NOT NULL AND country != '' AND (length(country) != 2 OR country != upper(country))`;
    const nonIso2Count = get(`SELECT COUNT(*) c FROM fta_sample WHERE ${iso2Where}`).c;
    const nonIso2Country = all(`SELECT id, sample_no, country FROM fta_sample WHERE ${iso2Where} LIMIT 50`);

    const genoWhere = `genotype_json IS NOT NULL AND genotype_json != '' AND NOT json_valid(genotype_json)`;
    const invalidGenotypeCount = get(`SELECT COUNT(*) c FROM fta_sample WHERE ${genoWhere}`).c;
    const invalidGenotypeJson = all(`SELECT id, sample_no, genotype_json FROM fta_sample WHERE ${genoWhere} LIMIT 50`);

    const dupWellSql = `FROM fta_sample s LEFT JOIN fta_card c ON c.id = s.card_id
      WHERE s.card_id IS NOT NULL AND s.well_no IS NOT NULL
      GROUP BY s.card_id, s.well_no HAVING COUNT(*) > 1`;
    const dupWellCount = get(`SELECT COUNT(*) c FROM (SELECT 1 ${dupWellSql})`).c;
    const duplicateCardWells = all(`SELECT s.card_id, c.card_no, s.well_no, COUNT(*) AS sample_count, GROUP_CONCAT(s.sample_no, ', ') AS sample_nos ${dupWellSql} LIMIT 50`);

    const slotSql = `FROM tube t JOIN storage_node s ON s.id = t.storage_node_id
      WHERE t.status='在存' AND s.kind='slot'
      GROUP BY s.id HAVING COUNT(*) > 1`;
    const slotCollCount = get(`SELECT COUNT(*) c FROM (SELECT 1 ${slotSql})`).c;
    const slotCollisions = all(`SELECT s.id AS slot_id, s.name AS slot_name, COUNT(*) AS tube_count ${slotSql} LIMIT 50`);

    const orphanWhere = `(kind != 'device' AND parent_id IS NULL)
      OR (parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM storage_node))`;
    const orphanCount = get(`SELECT COUNT(*) c FROM storage_node WHERE ${orphanWhere}`).c;
    const orphanNodes = all(`SELECT id, kind, name, parent_id FROM storage_node WHERE ${orphanWhere} LIMIT 50`);

    const noTubeWhere = `(i.status IS NULL OR i.status='' OR i.status IN ('在保','长势不良'))
      AND NOT EXISTS (SELECT 1 FROM tube t WHERE t.isolate_id=i.id AND t.status='在存')`;
    const activeWithoutTubesCount = get(`SELECT COUNT(*) c FROM isolate i WHERE ${noTubeWhere}`).c;
    const activeWithoutTubes = all(`SELECT i.id, i.isolate_no, COALESCE(i.status,'在保') AS status FROM isolate i WHERE ${noTubeWhere} ORDER BY i.isolate_no LIMIT 50`);

    const brokenWhere = `s.isolate_id IS NOT NULL AND s.isolate_id != '' AND (i.id IS NULL OR COALESCE(i.source_sample_id,'') != s.id)`;
    const brokenRevWhere = `i.source_sample_id IS NOT NULL AND i.source_sample_id != '' AND (s.id IS NULL OR COALESCE(s.isolate_id,'') != i.id)`;
    const brokenFwdCount = get(`SELECT COUNT(*) c FROM fta_sample s LEFT JOIN isolate i ON i.id = s.isolate_id WHERE ${brokenWhere}`).c;
    const brokenRevCount = get(`SELECT COUNT(*) c FROM isolate i LEFT JOIN fta_sample s ON s.id = i.source_sample_id WHERE ${brokenRevWhere}`).c;
    const brokenLinks = [
      ...all(`SELECT 'sample->isolate' AS direction, s.id AS sample_id, s.sample_no, s.isolate_id, i.source_sample_id FROM fta_sample s LEFT JOIN isolate i ON i.id = s.isolate_id WHERE ${brokenWhere} LIMIT 25`),
      ...all(`SELECT 'isolate->sample' AS direction, i.source_sample_id AS sample_id, s.sample_no, i.id AS isolate_id, i.isolate_no FROM isolate i LEFT JOIN fta_sample s ON s.id = i.source_sample_id WHERE ${brokenRevWhere} LIMIT 25`),
    ];

    const checks = [
      { key: 'bad_isolate_dates', label: '菌株非法活化日期', count: badIsolateDatesAll.length, items: badIsolateDatesAll.slice(0, 50) },
      { key: 'invalid_gps', label: '样品异常/越界经纬度', count: invalidGpsCount, items: invalidGps },
      { key: 'non_iso2_country', label: '样品非标准2位国家码', count: nonIso2Count, items: nonIso2Country },
      { key: 'invalid_genotype_json', label: '样品损坏的基因型JSON', count: invalidGenotypeCount, items: invalidGenotypeJson },
      { key: 'duplicate_card_wells', label: 'FTA 同卡同孔重复样品', count: dupWellCount, items: duplicateCardWells },
      { key: 'slot_collisions', label: '同一孔位多支在存冻存管', count: slotCollCount, items: slotCollisions },
      { key: 'orphan_nodes', label: '孤立存储节点', count: orphanCount, items: orphanNodes },
      { key: 'active_without_tubes', label: '在保/长势不良菌株无在存管', count: activeWithoutTubesCount, items: activeWithoutTubes },
      { key: 'broken_sample_isolate_links', label: '样品↔菌株关联不一致', count: brokenFwdCount + brokenRevCount, items: brokenLinks },
    ];
    return {
      scanned_at: new Date().toISOString(),
      total_issues: checks.reduce((s, c) => s + c.count, 0),
      checks,
    };
  });
}
