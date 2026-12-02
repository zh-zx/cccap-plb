import { run, get, all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit, requireRole } from '../middleware/permissions.js';
import { getSetting } from '../db/settings.js';
import { writeAudit } from '../lib/audit.js';
import { renderHtml, renderZpl, previewItems } from '../services/label-render.js';
import crypto from 'crypto';

const notOperator = requireRole('admin', 'editor', 'viewer');

let warned = false;
export function checkPrintAgentToken(token) {
  const expected = getSetting('print.agent_token', '');
  if (!expected) {
    if (!warned) { warned = true; console.warn('[print] 未配置 print.agent_token，已拒绝代理连接与状态回调（请先在系统设置中配置打印代理令牌）'); }
    return { ok: false, unconfigured: true };
  }
  const a = Buffer.from(String(token || '')), b = Buffer.from(expected);
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b) };
}

const STALE_QUEUED_MS = 120 * 1000;
const WS_HEARTBEAT_MS = 30 * 1000;

function parseUtcMs(ts) {
  if (!ts) return NaN;
  const s = String(ts).trim();
  if (!s) return NaN;
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
}

export function registerPrintAgentWs(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();

  // 服务端 WebSocket 心跳：定期清理电脑休眠/断网残留的半开僵尸连接，防止打印任务发进黑洞
  const hbTimer = setInterval(() => {
    for (const [id, meta] of [...fastify.printAgents.entries()]) {
      if (!isOpen(meta.socket) || !meta.alive) {
        fastify.printAgents.delete(id);
        try { meta.socket?.terminate?.(); } catch {}
        continue;
      }
      meta.alive = false;
      try { meta.socket?.ping?.(); } catch {}
    }
  }, WS_HEARTBEAT_MS);
  hbTimer.unref?.();

  fastify.addHook('onClose', async () => {
    clearInterval(hbTimer);
    for (const meta of fastify.printAgents.values()) {
      try { meta.socket?.terminate?.(); } catch {}
    }
    fastify.printAgents.clear();
  });

  fastify.get('/ws/print-agent', { websocket: true }, (socket, req) => {
    const authHdr = String(req.headers?.authorization || '');
    let token = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
    let agentId = String(req.headers?.['x-agent-id'] || '').trim();
    try {
      const u = new URL(req.url, 'http://localhost');
      if (!token) token = u.searchParams.get('token') || '';
      if (!agentId) agentId = u.searchParams.get('agentId') || '';
    } catch {}
    if (!checkPrintAgentToken(token).ok) { try { socket.close(4001, 'unauthorized'); } catch {} return; }
    const meta = { agentId: agentId || crypto.randomUUID(), name: '', printers: [], transports: ['driver'], bartenderTemplates: [], socket, alive: true };
    fastify.printAgents.set(meta.agentId, meta);
    socket.on('pong', () => { meta.alive = true; });
    socket.on('message', (data) => {
      meta.alive = true;
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'ping') return;
        if (m.type === 'register') {
          const prevId = meta.agentId;
          Object.assign(meta, {
            agentId: m.agentId || meta.agentId,
            name: m.name || meta.name,
            printers: m.printers || meta.printers,
            transports: m.transports || meta.transports,
            bartenderTemplates: Array.isArray(m.bartenderTemplates) ? m.bartenderTemplates : [],
          });
          if (prevId !== meta.agentId) fastify.printAgents.delete(prevId);
          fastify.printAgents.set(meta.agentId, meta);
          redispatch(fastify, meta);
        }
      } catch {}
    });
    socket.on('close', () => {
      if (fastify.printAgents.get(meta.agentId) === meta) fastify.printAgents.delete(meta.agentId);
    });
  });
}

const isOpen = (s) => s && s.readyState === 1;

function clampCopies(raw) {
  const n = parseInt(String(raw ?? 1), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(500, n);
}

// 下发给代理的记录数据（BarTender 渠道写 CSV 用）：发送记录的「全部字段」，
// 每个 .btw 模板各取所需列（字段名=列名）。driver/zpl 不消费 data，带上无害。
export function trimData(items) {
  return (items || []).map(it => {
    const o = {};
    for (const [k, v] of Object.entries(it)) if (v !== null && v !== undefined) o[k] = v;
    return o;
  });
}

function buildDispatchMsg(job) {
  let data = [];
  try { data = JSON.parse(job.data_json || '[]'); } catch { /* 旧任务无快照 */ }
  const copies = clampCopies(job.copies);
  if (job.transport === 'bartender') {
    return { type: 'print', jobId: job.id, transport: 'bartender', btName: job.bt_name || '', kind: job.kind || 'culture', data, printerId: job.printer_name, copies };
  }
  const t = get('SELECT * FROM label_template WHERE id=?', [job.template_id]) || {};
  const renderKey = job.render_kind === 'zpl' ? 'zpl' : 'html';
  return { type: 'print', jobId: job.id, transport: job.transport || 'driver', [renderKey]: job.html, kind: job.kind || 'culture', data, printerId: job.printer_name, width: t.width, height: t.height, shape: t.shape, copies };
}

function dispatchJobToAgent(job, meta) {
  if (!meta || !isOpen(meta.socket)) return false;
  try {
    meta.socket.send(JSON.stringify(buildDispatchMsg(job)));
  } catch {
    return false;
  }
  run("UPDATE print_job SET dispatched=1, status='queued', agent_id=?, dispatched_at=datetime('now'), error=NULL, completed_at=NULL WHERE id=?", [meta.agentId, job.id]);
  return true;
}

// 代理(重)连接后补发积压任务：把该代理名下（或其未指定代理时）未派发的 pending 任务重新下发。
// 解决“提交打印时代理离线→任务滞留 pending”的问题。返回补发条数。
export function redispatch(fastify, meta) {
  if (!meta || !isOpen(meta.socket)) return 0;
  const jobs = all("SELECT * FROM print_job WHERE status='pending' AND dispatched=0 AND (agent_id = ? OR agent_id IS NULL) ORDER BY created_at ASC", [meta.agentId]);
  let n = 0;
  for (const job of jobs) {
    if (!isOpen(meta.socket)) break; // 循环中 socket 可能关闭
    if (!dispatchJobToAgent(job, meta)) break;
    n++;
  }
  return n;
}

export default async function printRoutes(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();

  fastify.get('/api/print/printers', { preHandler: [authMiddleware] }, async () => ({
    agents: [...fastify.printAgents.values()].map(a => ({ agentId: a.agentId, name: a.name, printers: a.printers, transports: a.transports, bartenderTemplates: a.bartenderTemplates || [] })),
  }));

  fastify.post('/api/print', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const { templateId, kind = 'culture', ids = [], agentId = '', printerId = '', transport = '', copies = 1, bartenderTemplate = '' } = req.body || {};
    if (!templateId) return reply.status(400).send({ error: '需模板' });
    if (!Array.isArray(ids) || ids.length > 500) return reply.status(400).send({ error: 'ids 须为不超过 500 项的数组' });
    const safeCopies = clampCopies(copies);
    const wantBt = transport === 'bartender';
    if (wantBt && !String(bartenderTemplate || '').trim()) return reply.status(400).send({ error: '请选择 BarTender 模板' });
    const t = get('SELECT * FROM label_template WHERE id=?', [templateId]);
    if (!t) return reply.status(404).send({ error: '模板不存在' });
    const items = await previewItems(kind, ids.join(','));
    if (!items.length) return reply.status(400).send({ error: '无匹配记录' });
    // BarTender：不渲染 html/zpl（由代理端 .btw 自行排版），只留 data 快照供出纸/补发。
    let out = {};
    let transportReal;
    if (wantBt) {
      transportReal = 'bartender';
    } else {
      const wantZpl = transport === 'zpl' || t.output_kind === 'zpl';
      // renderHtml 为异步：需 (await renderHtml(...)).labelsHtml，不能 await renderHtml(...).labelsHtml（会 await 到 undefined）。
      out = wantZpl ? { zpl: renderZpl(t, items).zpl } : { html: (await renderHtml(t, items)).labelsHtml };
      transportReal = out.zpl ? 'zpl' : 'driver';
    }
    const jobId = crypto.randomUUID();
    const agent = agentId ? fastify.printAgents.get(agentId) : [...fastify.printAgents.values()][0];
    const canDeliver = !!(agent && isOpen(agent.socket));
    const renderKind = out.zpl ? 'zpl' : 'html';
    const data = trimData(items); // 记录数据快照（全部字段）：BarTender CSV 渠道 + 补发时复用
    const btName = wantBt ? String(bartenderTemplate || '').trim() : null;
    run("INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,bt_name,copies,created_at,dispatched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),?)",
      [jobId, 'pending', templateId, JSON.stringify(ids), printerId, out.html || out.zpl || '', agent?.agentId || agentId || null, transportReal, renderKind, 0, kind, JSON.stringify(data), btName, safeCopies, null]);
    let delivered = false;
    if (canDeliver) {
      const saved = get('SELECT * FROM print_job WHERE id=?', [jobId]);
      delivered = dispatchJobToAgent(saved, agent);
    }
    writeAudit({ table: 'print_job', recordId: jobId, action: 'PRINT', req, after: { templateId, kind, count: items.length, copies: safeCopies, out: renderKind, transport: transportReal, bartenderTemplate: btName, agentId: agent?.agentId || null, delivered } });
    return { success: true, jobId, delivered, count: items.length };
  });

  fastify.get('/api/print/status/:jobId', { preHandler: [authMiddleware, notOperator] }, async (req, reply) => {
    const j = get('SELECT * FROM print_job WHERE id=?', [req.params.jobId]); if (!j) return reply.status(404).send({ error: '未找到' }); return j;
  });
  fastify.get('/api/print/queue', { preHandler: [authMiddleware, notOperator] }, async () => ({ jobs: all("SELECT * FROM print_job WHERE status='pending' ORDER BY created_at ASC") }));

  // 队列管理：最近任务（含状态/派发时间与是否超期未回执 stale_queued），可选 status 过滤
  fastify.get('/api/print/jobs', { preHandler: [authMiddleware, notOperator] }, async (req) => {
    const base = 'SELECT id,status,template_id,printer_name,agent_id,transport,dispatched,items_json,copies,created_at,dispatched_at,completed_at,error FROM print_job';
    const status = req.query?.status;
    const raw = status
      ? all(`${base} WHERE status=? ORDER BY created_at DESC LIMIT 200`, [status])
      : all(`${base} ORDER BY created_at DESC LIMIT 200`);
    const now = Date.now();
    const jobs = raw.map(j => {
      const refMs = parseUtcMs(j.dispatched_at || j.created_at);
      const stale_queued = j.status === 'queued' && Number.isFinite(refMs) && (now - refMs > STALE_QUEUED_MS);
      return { ...j, stale_queued };
    });
    return { jobs };
  });

  // 取消任务：pending/queued/error 可取消；已派发的尽力通知代理（已在打印中的无法回撤）
  fastify.post('/api/print/:id/cancel', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '该任务已结束，无法取消' });
    run("UPDATE print_job SET status='cancelled', completed_at=datetime('now') WHERE id=?", [job.id]);
    if (job.dispatched && job.agent_id) {
      const meta = fastify.printAgents.get(job.agent_id);
      if (meta && isOpen(meta.socket)) { try { meta.socket.send(JSON.stringify({ type: 'cancel', jobId: job.id })); } catch (e) { /* 尽力通知 */ } }
    }
    writeAudit({ table: 'print_job', recordId: job.id, action: 'CANCEL', req, before: { status: job.status }, after: { status: 'cancelled' } });
    return { success: true };
  });

  // 核对补打：代理掉线导致 queued 超期或 error 失败后，操作员核对实物确认未出纸，可手动重发
  fastify.post('/api/print/:id/reprint', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '已结束的任务请重新发起打印' });
    if (job.transport !== 'bartender' && !String(job.html || '').trim()) {
      return reply.status(400).send({ error: '该任务缺少已渲染内容，无法直接补发' });
    }
    run("UPDATE print_job SET status='pending', dispatched=0, dispatched_at=NULL, completed_at=NULL, error=NULL WHERE id=?", [job.id]);
    const agent = (job.agent_id && fastify.printAgents.get(job.agent_id)) || [...fastify.printAgents.values()][0];
    const fresh = get('SELECT * FROM print_job WHERE id=?', [job.id]);
    const delivered = agent ? dispatchJobToAgent(fresh, agent) : false;
    writeAudit({ table: 'print_job', recordId: job.id, action: 'REPRINT', req, before: { status: job.status }, after: { delivered, agentId: agent?.agentId || null } });
    return { success: true, delivered, status: delivered ? 'queued' : 'pending' };
  });

  // 人工确认已出纸：代理断线未回执但现场确认纸件已出，人工收口为 completed
  fastify.post('/api/print/:id/confirm-completed', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '该任务已处于终态' });
    run("UPDATE print_job SET status='completed', error=NULL, completed_at=datetime('now') WHERE id=?", [job.id]);
    writeAudit({ table: 'print_job', recordId: job.id, action: 'CONFIRM_COMPLETED', req, before: { status: job.status }, after: { status: 'completed' } });
    return { success: true };
  });

  fastify.post('/api/print/update', async (req, reply) => {
    const h = String(req.headers.authorization || ''); const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!checkPrintAgentToken(tok).ok) return reply.status(401).send({ error: '打印代理未授权' });
    const { jobId, status, error, agentId } = req.body || {};
    if (!jobId) return reply.status(400).send({ error: '缺少 jobId' });
    const job = get('SELECT id, status, agent_id FROM print_job WHERE id=?', [jobId]);
    if (!job) return reply.status(404).send({ error: '打印任务不存在' });
    if (agentId && job.agent_id && String(agentId) !== String(job.agent_id)) {
      return reply.status(403).send({ error: '任务归属不匹配，拒绝更新' });
    }
    if (job.status === 'completed' || job.status === 'cancelled') {
      return reply.status(409).send({ error: '该任务已处于终态，忽略重复或过期回执' });
    }
    if (status === 'completed') run("UPDATE print_job SET status='completed',error=NULL,completed_at=datetime('now') WHERE id=?", [jobId]);
    else if (status === 'cancelled') run("UPDATE print_job SET status='cancelled',completed_at=datetime('now') WHERE id=?", [jobId]);
    else if (status === 'error') run("UPDATE print_job SET status='error',error=?,completed_at=datetime('now') WHERE id=?", [String(error || '未知').slice(0, 500), jobId]);
    else return reply.status(400).send({ error: '无效状态' });
    return { success: true };
  });
}
