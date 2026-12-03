import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import * as _bwip from 'bwip-js';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'url';
import { initDb, closeDb, get, run } from './db/connection.js';
import { authMiddleware } from './middleware/auth.js';
import { ensureCerts, lanIp } from './services/tls.js';
import { ensureDailyBackup, runDailyMaintenance } from './services/backup.js';
import { runMigrations } from './db/schema.js';
import { getSetting, getSettingBool, getSettingInt } from './db/settings.js';
import { postDueReminders } from './services/reminders.js';
import { applyPendingRestore } from './services/restore.js';
import { launchLocalAgent, ensureAgentToken } from './services/print-agent-launcher.js';
import authRoutes from './routes/auth.js';
import healthRoutes from './routes/health.js';
import dictRoutes from './routes/dict.js';
import messagesRoutes from './routes/messages.js';
import dbadminRoutes from './routes/dbadmin.js';
import uploadRoutes from './routes/uploads.js';
import excelRoutes from './routes/excel.js';
import printRoutes, { registerPrintAgentWs } from './routes/print.js';
import printDeviceRoutes from './routes/print-devices.js';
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
import generalSettingsRoutes from './routes/general-settings.js';
import workRecordsRoutes from './routes/work-records.js';
import inspectionsRoutes from './routes/inspections.js';
import inspectionBatchRoutes from './routes/inspection-batches.js';
import thresholdsRoutes from './routes/thresholds.js';
import storageRoutes from './routes/storage.js';
import primersRoutes from './routes/primers.js';
import filesRoutes from './routes/files.js';
import prefRoutes from './routes/prefs.js';
import todosRoutes from './routes/todos.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USE_HTTPS = !!process.env.PLB_HTTPS;
const PORT = parseInt(process.env.PLB_PORT || (USE_HTTPS ? '8443' : '7801'));
const bwip = _bwip.default || _bwip;

function seedAdmin() {
  const c = get('SELECT COUNT(*) c FROM user');
  if (c && c.c > 0) return;
  run('INSERT INTO user (id, username, password_hash, role, display_name) VALUES (?,?,?,?,?)',
    [crypto.randomUUID(), 'admin', bcrypt.hashSync('admin123', 10), 'admin', '管理员']);
  console.warn('[seed] 已创建初始管理员 admin / admin123，请登录后立即修改密码');
}

function startAutoBackup() {
  const dir = path.join(__dirname, '../data/backups');
  const tick = () => {
    try {
      // 每日维护与备份是否启用无关：按本地自然日只跑一次（v1.25.5 资源占用加固）——
      // 无损瘦身旧打印任务正文、清理过期登录日志、PRAGMA optimize。
      const m = runDailyMaintenance();
      if (m) console.log(`[daily-maintenance] 打印任务瘦身 ${m.printJobsSlimmed} 条，清理登录日志 ${m.loginLogsPurged} 条，${m.optimized ? '已执行 PRAGMA optimize' : '未优化'}`);
    } catch (e) { console.error('[daily-maintenance]', e.message); }
    try {
      if (!getSettingBool('backup.enabled', true)) return;
      const r = ensureDailyBackup(dir, {
        retentionDays: getSettingInt('backup.retention_days', 30),
        secondaryDir: getSetting('backup.secondary_dir', ''),
      });
      if (r) console.log(`[auto-backup] 每日备份完成：${r.file}（完整性校验通过${r.mirrored ? '，已同步至异地目录' : ''}）`);
    } catch (e) { console.error('[auto-backup]', e.message); }
  };
  tick(); // 启动即检查：若今天还没备份过，立即补上
  const t = setInterval(tick, 60000);
  t.unref?.();
  return t;
}

// 到期提醒自动投递：启动时投递一次，之后每 10 分钟检查（内部按天去重；v1.25.5 由 60s 放宽，降低空轮询开销）
function startDueReminders() {
  try { postDueReminders(); } catch (e) { console.error('[reminders]', e.message); }
  const t = setInterval(() => {
    try { postDueReminders(); } catch (e) { console.error('[reminders]', e.message); }
  }, 10 * 60_000);
  t.unref?.();
  return t;
}

// 打印代理随系统启动（同一台电脑部署时）：启动系统.bat 会设置 PLB_AUTOSTART_AGENT=1。
// 代理以托盘常驻方式运行；若已有一个实例在跑，Electron 单实例锁会静默复用它，不会开两个。
function maybeAutoStartPrintAgent() {
  if (process.env.PLB_AUTOSTART_AGENT !== '1') return;
  try {
    const generated = !getSetting('print.agent_token', '');
    const token = ensureAgentToken();
    const proto = USE_HTTPS ? 'https' : 'http';
    const r = launchLocalAgent({ serverUrl: `${proto}://localhost:${PORT}`, token });
    if (generated) console.log('[print-agent] 首次运行：已自动生成打印代理令牌（print.agent_token）');
    if (r.launched) console.log(`[print-agent] 已随系统启动本机打印代理（pid ${r.pid ?? '?'}，托盘常驻）`);
    else console.warn(`[print-agent] 未自动启动：${r.reason}`);
  } catch (e) {
    console.error('[print-agent] 自动启动失败：', e.message);
  }
}

function redactUrl(url) {
  return String(url || '').replace(/([?&]token)=[^&]*/gi, '$1=***');
}

export async function buildApp() {
  const httpsOpts = USE_HTTPS ? await ensureCerts() : undefined;
  const fastify = Fastify({
    logger: {
      level: process.env.PLB_LOG_LEVEL || 'info',
      serializers: {
        req(request) {
          return {
            method: request.method,
            url: redactUrl(request.url),
            hostname: request.hostname,
            remoteAddress: request.ip,
          };
        },
      },
    },
    ...(httpsOpts ? { https: httpsOpts } : {}),
  });
  fastify.setErrorHandler((err, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) request.log.error({ err, url: redactUrl(request.url) }, 'unhandled error');
    return reply.status(status).send({ error: status >= 500 ? '服务器内部错误，请稍后重试' : (err.message || '请求错误') });
  });
  await fastify.register(cors, { origin: true, credentials: true });
  // 上传上限：取上传设置，但不低于 500MB（数据库恢复需上传整库快照）
  await fastify.register(multipart, { limits: { fileSize: Math.max(getSettingInt('upload.max_mb', 30) * 1024 * 1024, 500 * 1024 * 1024) } });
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
  await fastify.register(printDeviceRoutes);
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
  await fastify.register(generalSettingsRoutes);
  await fastify.register(workRecordsRoutes);
  await fastify.register(inspectionsRoutes);
  await fastify.register(inspectionBatchRoutes);
  await fastify.register(thresholdsRoutes);
  await fastify.register(storageRoutes);
  await fastify.register(primersRoutes);
  await fastify.register(filesRoutes);
  await fastify.register(prefRoutes);
  await fastify.register(todosRoutes);

  // 访问地址信息（登录后）：局域网地址 / 本机地址 / 端口 / 是否 HTTPS + 局域网地址二维码（base64 PNG）。
  // 二维码内联在 JSON 里，前端 <img src> 无需额外带鉴权头，避免图片请求无法附 Bearer 的问题。
  fastify.get('/api/access-info', { preHandler: [authMiddleware] }, async () => {
    const proto = USE_HTTPS ? 'https' : 'http';
    const lanUrl = `${proto}://${lanIp()}:${PORT}`;
    const localUrl = `${proto}://localhost:${PORT}`;
    let qrDataUrl = '';
    try {
      const png = await bwip.toBuffer({ bcid: 'qrcode', text: lanUrl, scale: 3, padding: 2 });
      qrDataUrl = 'data:image/png;base64,' + Buffer.from(png).toString('base64');
    } catch (e) { fastify.log.warn({ err: e }, '[access-info] 二维码生成失败'); }
    return { lanUrl, localUrl, port: PORT, https: USE_HTTPS, qrDataUrl };
  });

  // 托管前端构建产物（单端口方案）：存在 client/dist 时，把 SPA 与 API/WS 合并到同一端口。
  const distDir = path.join(__dirname, '../../client/dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    // HTML 入口不缓存：重新构建后浏览器刷新即拿到新 hash 的资源，避免仍跑旧界面。
    await fastify.register(fastifyStatic, {
      root: distDir,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      },
    });
    // SPA 回退：非 /api、/ws 的未命中路径一律返回 index.html，交给前端路由。
    fastify.setNotFoundHandler((request, reply) => {
      const url = request.raw.url || request.url || '';
      if (url.startsWith('/api') || url.startsWith('/ws')) {
        return reply.status(404).send({ error: '未找到' });
      }
      return reply.sendFile('index.html');
    });
  }
  return fastify;
}

async function main() {
  // 待恢复的备份必须在打开连接（initDb）之前应用：此时无连接持有库文件，可安全替换。
  try {
    const restore = applyPendingRestore();
    if (restore?.restored) console.log(`[restore] 已应用待恢复备份（留底：${restore.safety || '无'}），当前库已回退`);
    else if (restore?.aborted) console.warn(`[restore] ${restore.reason}`);
  } catch (e) { console.error('[restore] 应用待恢复备份失败：', e.message); }
  initDb();
  runMigrations();
  seedAdmin();
  const backupTimer = startAutoBackup();
  const reminderTimer = startDueReminders();
  const app = await buildApp();
  await app.listen({ port: PORT, host: '0.0.0.0' });
  const proto = USE_HTTPS ? 'https' : 'http';
  console.log(`CCCAP-PLB server: ${proto}://localhost:${PORT}  (LAN: ${proto}://${lanIp()}:${PORT})`);
  maybeAutoStartPrintAgent();

  // 优雅退出：先停 HTTP/WS 与定时任务，再执行 WAL checkpoint 并关闭 SQLite，避免数据滞留 -wal；
  // 附 5 秒超时兜底，防止异常长连接阻断 Windows 重启或看门狗拉起。
  let shuttingDown = false;
  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] 收到 ${signal}，正在安全关闭服务与数据库...`);
    const forceTimer = setTimeout(() => {
      console.warn('[shutdown] 优雅关闭超时（5s），强制落盘并退出');
      try { closeDb(); } catch {}
      process.exit(exitCode || 1);
    }, 5000);
    forceTimer.unref?.();
    clearInterval(backupTimer);
    clearInterval(reminderTimer);
    try { await app.close(); } catch (e) { console.error('[shutdown] app.close 失败：', e.message); }
    try { closeDb(); } catch (e) { console.error('[shutdown] closeDb 失败：', e.message); }
    clearTimeout(forceTimer);
    process.exit(exitCode);
  };
  process.once('SIGINT', () => { void shutdown('SIGINT', 0); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM', 0); });
  process.once('SIGBREAK', () => { void shutdown('SIGBREAK', 0); });
  process.on('unhandledRejection', (reason) => {
    console.error('[fatal] 未捕获的 Promise 拒绝：', reason);
  });
  process.once('uncaughtException', (err) => {
    console.error('[fatal] 未捕获异常，正在安全落盘退出：', err);
    void shutdown('uncaughtException', 1);
  });
}
if (process.argv[1] && process.argv[1].endsWith('index.js')) main();
