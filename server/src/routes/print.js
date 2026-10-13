import { run, get, all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { getSetting } from '../db/settings.js';
import { writeAudit } from '../lib/audit.js';
import { renderHtml, renderZpl, previewItems } from '../services/label-render.js';
import crypto from 'crypto';

let warned = false;
export function checkPrintAgentToken(token) {
  const expected = getSetting('print.agent_token', '');
  if (!expected) { if (!warned) { warned = true; console.warn('[print] 未配置 print.agent_token，代理通道无鉴权'); } return { ok: true, unsecured: true }; }
  const a = Buffer.from(String(token || '')), b = Buffer.from(expected);
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b) };
}

export function registerPrintAgentWs(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();
  fastify.get('/ws/print-agent', { websocket: true }, (socket, req) => {
    let token = '', agentId = '';
    try { const u = new URL(req.url, 'http://localhost'); token = u.searchParams.get('token') || ''; agentId = u.searchParams.get('agentId') || ''; } catch {}
    if (!checkPrintAgentToken(token).ok) { try { socket.close(4001, 'unauthorized'); } catch {} return; }
    const meta = { agentId: agentId || crypto.randomUUID(), name: '', printers: [], transports: ['driver'], socket };
    fastify.printAgents.set(meta.agentId, meta);
    socket.on('message', (data) => { try { const m = JSON.parse(data.toString()); if (m.type === 'register') { Object.assign(meta, { agentId: m.agentId || meta.agentId, name: m.name || meta.name, printers: m.printers || meta.printers, transports: m.transports || meta.transports }); fastify.printAgents.set(meta.agentId, meta); } } catch {} });
    socket.on('close', () => { fastify.printAgents.delete(meta.agentId); });
  });
}

const isOpen = (s) => s && s.readyState === 1;

export default async function printRoutes(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();

  fastify.get('/api/print/printers', { preHandler: [authMiddleware] }, async () => ({
    agents: [...fastify.printAgents.values()].map(a => ({ agentId: a.agentId, name: a.name, printers: a.printers, transports: a.transports })),
  }));

  fastify.post('/api/print', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const { templateId, kind = 'culture', ids = [], agentId = '', printerId = '', transport = '', copies = 1 } = req.body || {};
    if (!templateId) return reply.status(400).send({ error: '需模板' });
    const t = get('SELECT * FROM label_template WHERE id=?', [templateId]);
    if (!t) return reply.status(404).send({ error: '模板不存在' });
    const items = await previewItems(kind, (ids || []).join(','));
    if (!items.length) return reply.status(400).send({ error: '无匹配记录' });
    const wantZpl = transport === 'zpl' || t.output_kind === 'zpl';
    // renderHtml 为异步：需 (await renderHtml(...)).labelsHtml，不能 await renderHtml(...).labelsHtml（会 await 到 undefined）。
    const out = wantZpl ? { zpl: renderZpl(t, items).zpl } : { html: (await renderHtml(t, items)).labelsHtml };
    const jobId = crypto.randomUUID();
    run("INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,created_at) VALUES (?,'pending',?,?,?,?,datetime('now'))",
      [jobId, templateId, JSON.stringify(ids), printerId, out.html || out.zpl || '']);
    const agent = agentId ? fastify.printAgents.get(agentId) : [...fastify.printAgents.values()][0];
    let delivered = false;
    if (agent && isOpen(agent.socket)) {
      agent.socket.send(JSON.stringify({ type: 'print', jobId, transport: out.zpl ? 'zpl' : 'driver', zpl: out.zpl, html: out.html, printerId, width: t.width, height: t.height, shape: t.shape, copies: +copies || 1 }));
      delivered = true;
    }
    writeAudit({ table: 'print_job', recordId: jobId, action: 'PRINT', req, after: { templateId, kind, count: items.length, out: out.zpl ? 'zpl' : 'html', agentId: agent?.agentId || null, delivered } });
    return { success: true, jobId, delivered, count: items.length };
  });

  fastify.get('/api/print/status/:jobId', { preHandler: [authMiddleware] }, async (req, reply) => {
    const j = get('SELECT * FROM print_job WHERE id=?', [req.params.jobId]); if (!j) return reply.status(404).send({ error: '未找到' }); return j;
  });
  fastify.get('/api/print/queue', { preHandler: [authMiddleware] }, async () => ({ jobs: all("SELECT * FROM print_job WHERE status='pending' ORDER BY created_at ASC") }));
  fastify.post('/api/print/update', async (req, reply) => {
    const h = String(req.headers.authorization || ''); const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!checkPrintAgentToken(tok).ok) return reply.status(401).send({ error: '打印代理未授权' });
    const { jobId, status, error } = req.body; if (!jobId) return reply.status(400).send({ error: '缺少 jobId' });
    if (status === 'completed') run("UPDATE print_job SET status='completed',completed_at=datetime('now') WHERE id=?", [jobId]);
    else if (status === 'error') run("UPDATE print_job SET status='error',error=?,completed_at=datetime('now') WHERE id=?", [error || '未知', jobId]);
    return { success: true };
  });
}
