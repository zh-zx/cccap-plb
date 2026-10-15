import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'url';
import { initDb, backupDb, get, run } from './db/connection.js';
import { runMigrations } from './db/schema.js';
import { getSettingBool, getSettingInt } from './db/settings.js';
import { postDueReminders } from './services/reminders.js';
import authRoutes from './routes/auth.js';
import healthRoutes from './routes/health.js';
import dictRoutes from './routes/dict.js';
import messagesRoutes from './routes/messages.js';
import dbadminRoutes from './routes/dbadmin.js';
import uploadRoutes from './routes/uploads.js';
import excelRoutes from './routes/excel.js';
import printRoutes, { registerPrintAgentWs } from './routes/print.js';
import ftaRoutes from './routes/fta.js';
import locationsRoutes from './routes/locations.js';
import isolatesRoutes from './routes/isolates.js';
import exportRoutes from './routes/export.js';
import statsRoutes from './routes/stats.js';
import aiTokenRoutes from './routes/aitokens.js';
import aiRoutes from './routes/ai.js';
import mcpRoutes from './routes/mcp.js';
import auditRoutes from './routes/audit.js';
import labelRoutes from './routes/labels.js';
import usersRoutes from './routes/users.js';
import themeRoutes from './routes/theme.js';
import mapCfgRoutes from './routes/mapcfg.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PLB_PORT || '7801');

function seedAdmin() {
  const c = get('SELECT COUNT(*) c FROM user');
  if (c && c.c > 0) return;
  run('INSERT INTO user (id, username, password_hash, role, display_name) VALUES (?,?,?,?,?)',
    [crypto.randomUUID(), 'admin', bcrypt.hashSync('admin123', 10), 'admin', '管理员']);
  console.warn('[seed] 已创建初始管理员 admin / admin123，请登录后立即修改密码');
}

function startAutoBackup() {
  let last = Date.now();
  setInterval(() => {
    try {
      if (!getSettingBool('backup.enabled', true)) return;
      const hours = Math.max(1, getSettingInt('backup.interval_hours', 24));
      if (Date.now() - last < hours * 3600000) return;
      last = Date.now();
      const dir = path.join(__dirname, '../data/backups');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const file = `plb-backup-${Date.now()}.db`;
      backupDb(path.join(dir, file));
      const keep = Math.max(1, getSettingInt('backup.retention_days', 30));
      const cutoff = Date.now() - keep * 86400000;
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.db') && fs.statSync(path.join(dir, f)).mtimeMs < cutoff) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
      }
      console.log(`[auto-backup] ${file}`);
    } catch (e) { console.error('[auto-backup]', e.message); }
  }, 60000);
}

// 到期提醒自动投递：启动时投递一次，之后每分钟检查（内部按天去重）
function startDueReminders() {
  try { postDueReminders(); } catch (e) { console.error('[reminders]', e.message); }
  setInterval(() => { try { postDueReminders(); } catch {} }, 60000);
}

export async function buildApp() {
  const fastify = Fastify({ logger: { level: process.env.PLB_LOG_LEVEL || 'info' } });
  fastify.setErrorHandler((err, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) request.log.error({ err, url: request.url }, 'unhandled error');
    return reply.status(status).send({ error: status >= 500 ? '服务器内部错误，请稍后重试' : (err.message || '请求错误') });
  });
  await fastify.register(cors, { origin: true, credentials: true });
  await fastify.register(multipart, { limits: { fileSize: Math.max(1, getSettingInt('upload.max_mb', 30)) * 1024 * 1024 } });
  await fastify.register(websocket);
  registerPrintAgentWs(fastify);

  await fastify.register(authRoutes);
  await fastify.register(healthRoutes);
  await fastify.register(dictRoutes);
  await fastify.register(messagesRoutes);
  await fastify.register(dbadminRoutes);
  await fastify.register(uploadRoutes);
  await fastify.register(excelRoutes);
  await fastify.register(printRoutes);
  await fastify.register(ftaRoutes);
  await fastify.register(locationsRoutes);
  await fastify.register(isolatesRoutes);
  await fastify.register(exportRoutes);
  await fastify.register(statsRoutes);
  await fastify.register(aiTokenRoutes);
  await fastify.register(aiRoutes);
  await fastify.register(mcpRoutes);
  await fastify.register(auditRoutes);
  await fastify.register(labelRoutes);
  await fastify.register(usersRoutes);
  await fastify.register(themeRoutes);
  await fastify.register(mapCfgRoutes);
  return fastify;
}

async function main() {
  initDb();
  runMigrations();
  seedAdmin();
  startAutoBackup();
  startDueReminders();
  const app = await buildApp();
  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`CCCAP-PLB server: http://localhost:${PORT}  (LAN: http://<ip>:${PORT})`);
}
if (process.argv[1] && process.argv[1].endsWith('index.js')) main();
