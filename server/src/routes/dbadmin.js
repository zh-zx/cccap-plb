import path from 'path';
import fs from 'fs';
import multipart from '@fastify/multipart';
import { backupDb } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { stageRestore, restoreStatus, cancelRestore, backupDir } from '../services/restore.js';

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
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = `plb-backup-${Date.now()}.db`;
    backupDb(path.join(dir, file));
    writeAudit({ table: 'db', recordId: file, action: 'BACKUP', req });
    return { success: true, file };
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
}
