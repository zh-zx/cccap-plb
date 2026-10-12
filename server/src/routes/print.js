import { run, get, all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { getSetting } from '../db/settings.js';
import { writeAudit } from '../lib/audit.js';
import crypto from 'crypto';

// 打印代理通道鉴权：共享密钥 print.agent_token（admin 配置）。未配置则放行但告警（内网可临时运行）。
let warnedUnsecured = false;
export function checkPrintAgentToken(token) {
  const expected = getSetting('print.agent_token', '');
  if (!expected) {
    if (!warnedUnsecured) {
      warnedUnsecured = true;
      console.warn('[print] 未配置 print.agent_token，打印代理通道无鉴权（内网可临时运行，投产前请在设置中配置令牌）。');
    }
    return { ok: true, unsecured: true };
  }
  const a = Buffer.from(String(token || ''));
  const b = Buffer.from(expected);
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b) };
}

// WebSocket 端点注册（由 index.js 调用）：代理带 ?token= 连入，校验后持有连接。
export function registerPrintAgentWs(fastify) {
  fastify.get('/ws/print-agent', { websocket: true }, (socket, req) => {
    let token = '';
    try { token = new URL(req.url, 'http://localhost').searchParams.get('token') || ''; } catch { token = ''; }
    if (!checkPrintAgentToken(token).ok) {
      fastify.log.warn('拒绝未授权打印代理连接');
      try { socket.close(4001, 'unauthorized'); } catch { /* ignore */ }
      return;
    }
    fastify.printAgent = socket;
    socket.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'register') {
          fastify.log.info(`Print agent registered: ${msg.printers?.join(', ') || 'unknown'}`);
          socket.printers = msg.printers || [];
        }
      } catch (e) {
        fastify.log.error('Invalid message from print agent');
      }
    });
    socket.on('close', () => {
      fastify.log.info('Print agent disconnected');
      fastify.printAgent = null;
    });
  });
}

export default async function printRoutes(fastify) {
  fastify.post('/api/print', { preHandler: [authMiddleware, canEdit] }, async (request, reply) => {
    const { items, templateId, printerName, operator, medium, copies, labelsHtml } = request.body;
    if (!items || items.length === 0) return reply.status(400).send({ error: '没有要打印的项目' });

    const { v4: uuidv4 } = await import('uuid');
    const jobId = uuidv4();
    run(`INSERT INTO print_job (id, status, template_id, items_json, printer_name, html, created_at) VALUES (?, 'pending', ?, ?, ?, ?, datetime('now'))`,
      [jobId, templateId || '', JSON.stringify(items), printerName || '', labelsHtml || '']);

    writeAudit({
      table: 'print_job',
      recordId: jobId,
      action: 'PRINT',
      req: request,
      after: {
        printerName: printerName || '', templateId: templateId || '', medium: medium || '',
        copies: copies || 1, operator: operator || '', count: items.length,
        ids: items.map(i => i.id || i.code || '').slice(0, 200),
      },
    });

    if (fastify.printAgent) {
      fastify.printAgent.send(JSON.stringify({
        type: 'print', jobId, items, templateId, printerName, operator, medium, copies: copies || 1, labelsHtml: labelsHtml || ''
      }));
    }

    return { success: true, jobId, message: '打印任务已提交' };
  });

  fastify.get('/api/print/status/:jobId', { preHandler: [authMiddleware] }, async (request, reply) => {
    const job = get('SELECT * FROM print_job WHERE id = ?', [request.params.jobId]);
    if (!job) return reply.status(404).send({ error: '打印任务未找到' });
    return job;
  });

  fastify.get('/api/print/queue', { preHandler: [authMiddleware] }, async () => {
    const jobs = all("SELECT * FROM print_job WHERE status = 'pending' ORDER BY created_at ASC");
    return { jobs };
  });

  fastify.post('/api/print/update', async (request, reply) => {
    const header = String(request.headers.authorization || '');
    const tok = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!checkPrintAgentToken(tok).ok) return reply.status(401).send({ error: '打印代理未授权' });
    const { jobId, status, error } = request.body;
    if (!jobId) return reply.status(400).send({ error: '缺少 jobId' });
    if (status === 'completed') run("UPDATE print_job SET status = 'completed', completed_at = datetime('now') WHERE id = ?", [jobId]);
    else if (status === 'error') run("UPDATE print_job SET status = 'error', error = ?, completed_at = datetime('now') WHERE id = ?", [error || 'Unknown error', jobId]);
    return { success: true };
  });
}
