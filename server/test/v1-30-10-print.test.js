// v1.30.10（第三批 D1–D4 打印可靠性整改）专项测试：
// D1 重连未注册时补打不执行：
//   - 新建/重连的 WS meta 尚未收到 register 消息（registered=false）不得被当作已就绪代理派发、展示或改派；
//   - 注册完成后按能力区分：新版（configApi>=2）补发使用新编号，旧版（configApi<2/未上报）保持原编号；
//   - 同编号重复消息由代理端 PrintDeduper/print-queue 去重，内存打印替身只执行一次；存量不自动重发。
// D2 发出后跟踪写失败返回 500：
//   - 派发占用时原子持久化 queued/unconfirmed/last_* 三元组，发送成功后不再需要写库；
//   - 占用失败、发送抛错 → 条件回滚（保留目标归属与递增编号，恢复未确认快照），返回 200 + delivered=false；
//   - 回滚失败 → 保守保持 queued/unconfirmed=1 并返回 needs_check=true（提示核查），旁路审计留痕；
//   - 断线后重开提示、迟到回执 409、正确回执清未确认。
// D3 P2 改派失败后核查工位错位：
//   - 独立保存 last_dispatched_agent_id/last_dispatched_attempt，响应与 /jobs 暴露 unconfirmed_agent_id/unconfirmed_attempt；
//   - A 未回执 → 显式改派 B 发送失败回到 pending：排队归属 B，上次未确认派发工位仍指向 A；
//   - 旧行无独立工位 → 显示未知（NULL），不冒充当前 agent_id。
// D4 P2 升级前的未确认提示丢失：
//   - 旧库升级：按 PRINT/REPRINT/REPRINT_DISPATCH/CANCEL/CONFIRM_COMPLETED 审计时间线还原，
//     仅对有可靠证据且无后续完结的 pending 任务回填未确认三元组；未知项单列不修改；从未派发不标记；
//     不发任何 WS 消息；marker 幂等；升级后补打如实带出未确认信息；
//   - 只读分析 analyzePrintDispatchGaps 不写库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { execFileSync, spawnSync } from 'node:child_process';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { makeUserAndToken } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const require = createRequire(import.meta.url);
const { PrintDeduper } = require(path.join(REPO_ROOT, 'print-agent/dedup.js'));
const { createPrintQueue } = require(path.join(REPO_ROOT, 'print-agent/print-queue.js'));

const BACKFILL_MARKER = 'migration.print_unconfirmed_backfill_v1_30_10';

// ---------- 共用骨架（与 v1-29-2 / v1-30-3 / v1-30-4 同构） ----------
async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-v1310-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const conn = await import('../src/db/connection.js');
  conn.initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  const { clearSettingsCache } = await import('../src/db/settings.js');

  const authRoutes = (await import('../src/routes/auth.js')).default;
  const printMod = await import('../src/routes/print.js');
  const app = Fastify();
  await app.register(cors, { origin: true });
  // 与生产 index.js 同序：先注册 websocket 与打印代理 WS 通道（建共享 printAgents），再挂路由
  await app.register(websocket);
  printMod.registerPrintAgentWs(app);
  await app.register(async (f) => {
    await f.register(authRoutes); // makeUserAndToken 走 /api/auth/login
    await f.register(printMod.default);
  });
  await app.ready();

  const tok = await makeUserAndToken(app, { username: 'adm_v1310', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  conn.run("INSERT OR REPLACE INTO app_setting (key, value) VALUES (?,?)", ['print.agent_token', 'v1310-token']);
  clearSettingsCache();
  const AGENT_H = { authorization: 'Bearer v1310-token', 'content-type': 'application/json' };

  const sent = [];
  // 假 WebSocket 代理 meta：registered 默认 true（模拟旧测试里已就绪的代理）；
  // 新建 WS 尚未 register 的代理必须显式 registered:false。
  const makeMeta = (agentId, opts = {}) => {
    const meta = {
      agentId,
      name: opts.name || agentId,
      printers: opts.printers || [{ id: 'HP LaserJet', name: 'HP LaserJet' }],
      rawTargets: opts.rawTargets || [],
      transports: opts.transports || ['driver'],
      bartenderTemplates: [],
      alive: true,
      registered: opts.registered === undefined ? true : opts.registered,
      ...(opts.configApi === undefined ? {} : { configApi: opts.configApi }),
      sendThrows: !!opts.sendThrows,
      onSend: opts.onSend || null,
      socket: {
        readyState: opts.readyState === undefined ? 1 : opts.readyState,
        send(s) {
          const msg = JSON.parse(String(s));
          if (meta.sendThrows) throw new Error('simulated socket send failure');
          sent.push({ agentId: meta.agentId, msg });
          if (meta.onSend) meta.onSend(msg, meta);
        },
      },
    };
    return meta;
  };

  const insertJob = (id, extra = {}) => {
    conn.run(`INSERT INTO print_job (id, status, template_id, printer_name, html, agent_id, transport, render_kind,
          dispatched, dispatch_attempt, kind, copies, data_json, dispatched_at, created_at,
          unconfirmed_dispatch, last_dispatched_at, last_dispatched_agent_id, last_dispatched_attempt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, extra.status ?? 'pending', 'tpl-x', extra.printer_name ?? 'HP LaserJet', extra.html ?? '<html/>',
        extra.agent_id ?? null, extra.transport ?? 'driver', extra.render_kind ?? 'html',
        extra.dispatched ?? 0, extra.dispatch_attempt ?? 0, extra.kind ?? 'culture', extra.copies ?? 1,
        extra.data_json ?? '[]', extra.dispatched_at ?? null, extra.created_at ?? '2026-12-16 00:00:00',
        extra.unconfirmed_dispatch ?? 0, extra.last_dispatched_at ?? null,
        extra.last_dispatched_agent_id ?? null, extra.last_dispatched_attempt ?? null]);
  };

  // 旧版表结构（v1.30.7 之前）没有 unconfirmed 四列——模拟旧库升级前写入的行
  const insertLegacyJob = (id, extra = {}) => {
    conn.run(`INSERT INTO print_job (id, status, template_id, printer_name, html, agent_id, transport, render_kind,
          dispatched, dispatch_attempt, kind, copies, data_json, dispatched_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, extra.status ?? 'pending', 'tpl-x', extra.printer_name ?? 'HP LaserJet', extra.html ?? '<html/>',
        extra.agent_id ?? null, extra.transport ?? 'driver', extra.render_kind ?? 'html',
        extra.dispatched ?? 0, extra.dispatch_attempt ?? 0, extra.kind ?? 'culture', extra.copies ?? 1,
        extra.data_json ?? '[]', extra.dispatched_at ?? null, extra.created_at ?? '2026-12-16 00:00:00']);
  };

  const insertAudit = (recordId, action, before, after, timestamp = '2026-12-16 00:00:00') => {
    conn.run("INSERT INTO audit_log (table_name, record_id, action, before_json, after_json, username, timestamp) VALUES ('print_job', ?, ?, ?, ?, 'test', ?)",
      [recordId, action, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), timestamp]);
  };

  const printMsgs = (jobId) => sent.filter(s => s.msg.type === 'print' && (jobId === undefined || s.msg.jobId === jobId)).map(s => s.msg);

  // 内存打印替身：PrintDeduper + createPrintQueue，handlePrintJob 只计数并记录，绝不触碰真实打印机/出纸
  const makeAgentHarness = ({ notifyUpdate, deduper } = {}) => {
    const dd = deduper || new PrintDeduper();
    const runs = [];
    const queue = createPrintQueue({
      deduper: dd,
      handlePrintJob: async (msg) => {
        runs.push({ jobId: msg.jobId, attempt: msg.attempt });
        if (notifyUpdate) await notifyUpdate(msg.jobId, { status: 'completed' }, msg.attempt);
        dd.done(msg.jobId, msg.attempt, { status: 'completed' });
      },
      notifyUpdate: notifyUpdate || (async () => 200),
      log: () => {},
    });
    return { deduper: dd, queue, runs };
  };

  const notifyViaApi = (agentId) => async (jobId, body, attempt) => {
    const res = await app.inject({
      method: 'POST', url: '/api/print/update', headers: AGENT_H,
      payload: { jobId, ...body, agentId, ...(attempt === undefined ? {} : { attempt }) },
    });
    return res.statusCode;
  };

  return {
    dir, app, H, AGENT_H, sent, printMsgs, makeMeta, insertJob, insertLegacyJob, insertAudit,
    makeAgentHarness, notifyViaApi,
    run: conn.run, get: conn.get, all: conn.all, exec: conn.exec, runMigrations,
  };
}

async function waitFor(fn, timeoutMs = 2500) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise(r => setTimeout(r, 10));
  }
}

// ===========================================================================
// D1 重连未注册时补打不执行
// ===========================================================================

test('D1(a) 未注册代理不派发/不展示/显式改派 409；注册后按新编号补发且内存替身仅执行一次', async (t) => {
  const { app, H, sent, printMsgs, makeMeta, insertJob, get, makeAgentHarness, notifyViaApi } = await setup();
  t.after(() => app.close());
  const { redispatch, dispatchJobToAgent, handleAgentMessage } = await import('../src/routes/print.js');

  const unreg = makeMeta('agent-u', { registered: false, printers: [] });
  app.printAgents.set('agent-u', unreg);

  // 待注册代理不得出现在可用代理清单里（客户端只应看到已上报能力的就绪代理）
  const list1 = (await app.inject({ method: 'GET', url: '/api/print/printers', headers: H })).json();
  assert.equal(list1.agents.some(a => a.agentId === 'agent-u'), false, '尚未完成注册的代理不应出现在 /api/print/printers');

  // 旧失败任务：默认打印机（留空 printer_name），上次已派发到第 2 次编号后失败
  insertJob('d1-a', { status: 'error', agent_id: 'agent-u', printer_name: '', dispatched: 1, dispatch_attempt: 2, dispatched_at: '2026-12-16 09:00:00' });
  // 同一进程内该编号已有旧失败结果（PrintDeduper 跨重连保留）：若服务端复用旧编号，代理只会回放旧失败、不打印
  const harness = makeAgentHarness({ notifyUpdate: notifyViaApi('agent-u') });
  harness.deduper.done('d1-a', 2, { status: 'error', error: '旧编号失败（重连前）' });

  const r = await app.inject({ method: 'POST', url: '/api/print/d1-a/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b.delivered, false, '未注册代理不得被派发');
  assert.equal(b.needs_reassign, true, '未注册代理等同未就绪，按原代理离线/未就绪处理');
  assert.equal(b.status, 'pending');
  assert.equal(b.agentId, 'agent-u', '任务仍锁定原代理');
  assert.equal(b.attempt, 2, '未派发不得递增编号');
  assert.equal(printMsgs().length, 0, '未注册代理不得收到任何 print 消息');
  let row = get('SELECT * FROM print_job WHERE id=?', ['d1-a']);
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0);
  assert.equal(row.dispatch_attempt, 2);

  // 显式改派到尚未注册的代理 → 409，任务不动
  insertJob('d1-a2', { status: 'error', agent_id: 'agent-origin', printer_name: '', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-16 09:00:00' });
  const r409 = await app.inject({ method: 'POST', url: '/api/print/d1-a2/reprint', headers: H, payload: { agentId: 'agent-u' } });
  assert.equal(r409.statusCode, 409, '显式改派到未注册代理必须 409');
  assert.match(r409.json().error, /注册/);
  const row2 = get('SELECT * FROM print_job WHERE id=?', ['d1-a2']);
  assert.equal(row2.status, 'error', '409 时任务状态不得改变');
  assert.equal(row2.agent_id, 'agent-origin');
  assert.equal(row2.dispatched, 1);
  assert.equal(printMsgs().length, 0);

  // 直接 redispatch / dispatchJobToAgent 也不得向未注册代理发送
  insertJob('d1-a3', { status: 'pending', agent_id: 'agent-u', printer_name: '', dispatch_attempt: 0 });
  const d = dispatchJobToAgent(get('SELECT * FROM print_job WHERE id=?', ['d1-a3']), unreg);
  assert.equal(d.ok, false);
  assert.equal(d.not_registered, true);
  assert.equal(redispatch(app, unreg), 0, '未注册代理 redispatch 必须为 0');
  assert.equal(printMsgs().length, 0);
  assert.equal(get('SELECT status FROM print_job WHERE id=?', ['d1-a3']).status, 'pending');

  // 收到 register（新版 configApi=2）：标记已就绪，自动补发未派发任务
  handleAgentMessage(app, unreg, { type: 'register', agentId: 'agent-u', name: '新代理U', printers: [], transports: ['driver'], configApi: 2 });
  assert.equal(unreg.registered, true, '收到 register 后应标记为已就绪');
  const sentA = printMsgs('d1-a');
  assert.equal(sentA.length, 1, '注册后应补发一次（新编号）');
  assert.equal(sentA[0].attempt, 3, '新版代理补发必须使用新编号（2→3），不能复用失败的旧编号');
  row = get('SELECT * FROM print_job WHERE id=?', ['d1-a']);
  assert.equal(row.status, 'queued');
  assert.equal(row.dispatched, 1);
  assert.equal(row.dispatch_attempt, 3);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.ok(row.dispatched_at);
  assert.ok(row.last_dispatched_at);
  assert.equal(row.last_dispatched_agent_id, 'agent-u');
  assert.equal(row.last_dispatched_attempt, 3);

  // 注册后出现在 /printers
  const list2 = (await app.inject({ method: 'GET', url: '/api/print/printers', headers: H })).json();
  assert.equal(list2.agents.some(a => a.agentId === 'agent-u'), true);

  // 内存打印替身收到新编号消息 → 真实执行一次 → 带 attempt 回执 → completed
  harness.queue.onMessage(sentA[0]);
  await harness.queue.chain;
  assert.deepEqual(harness.runs, [{ jobId: 'd1-a', attempt: 3 }], '新编号消息应真正执行一次');
  row = get('SELECT * FROM print_job WHERE id=?', ['d1-a']);
  assert.equal(row.status, 'completed');
  assert.equal(row.unconfirmed_dispatch, 0);

  // 同编号重复消息：代理端去重，只回放结果，不再执行
  harness.queue.onMessage(sentA[0]);
  await harness.queue.chain;
  assert.equal(harness.runs.length, 1, '同编号重复消息绝不能再执行一次');
});

test('D1(b) 已就绪旧版代理（configApi=1）补打保持原编号；未注册旧版注册后默认旧协议并保持原编号', async (t) => {
  const { app, H, printMsgs, makeMeta, insertJob, get, makeAgentHarness, notifyViaApi } = await setup();
  t.after(() => app.close());
  const { handleAgentMessage } = await import('../src/routes/print.js');

  // b1：已就绪旧版（registered=true, configApi=1）→ 补打保持编号 1，无 attempt 回执放行结单
  app.printAgents.set('agent-old', makeMeta('agent-old', { registered: true, configApi: 1 }));
  insertJob('d1-b1', { status: 'error', agent_id: 'agent-old', printer_name: 'HP LaserJet', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-16 08:00:00' });
  const r1 = await app.inject({ method: 'POST', url: '/api/print/d1-b1/reprint', headers: H, payload: {} });
  assert.equal(r1.statusCode, 200);
  const b1 = r1.json();
  assert.equal(b1.delivered, true);
  assert.equal(b1.status, 'queued');
  assert.equal(b1.agentId, 'agent-old');
  assert.equal(b1.attempt, 1, '旧版代理编号保持不变');
  const m1 = printMsgs('d1-b1');
  assert.equal(m1.length, 1);
  assert.equal(m1[0].attempt, 1);
  // 旧版代理回执不带 attempt：sender configApi=1 → 放行
  const harness1 = makeAgentHarness({ notifyUpdate: notifyViaApi('agent-old') });
  // 模拟真实旧代理不回传 attempt（notifyUpdate 第 3 参数传 undefined）
  const q1 = createPrintQueue({
    deduper: harness1.deduper,
    handlePrintJob: async (msg) => {
      harness1.runs.push({ jobId: msg.jobId, attempt: msg.attempt });
      await notifyViaApi('agent-old')(msg.jobId, { status: 'completed' }, undefined);
      harness1.deduper.done(msg.jobId, msg.attempt, { status: 'completed' });
    },
    notifyUpdate: async () => 200,
    log: () => {},
  });
  q1.onMessage(m1[0]);
  await q1.chain;
  assert.deepEqual(harness1.runs, [{ jobId: 'd1-b1', attempt: 1 }]);
  let row = get('SELECT * FROM print_job WHERE id=?', ['d1-b1']);
  assert.equal(row.status, 'completed', '旧版无 attempt 回执应照常结单');
  assert.equal(row.unconfirmed_dispatch, 0);
  // 同编号重复消息不二次执行
  q1.onMessage(m1[0]);
  await q1.chain;
  assert.equal(harness1.runs.length, 1);

  // b2：未注册旧版（无 configApi）→ 未注册前不派发；收到不含 configApi 的 register 后默认旧协议(configApi=1)，保持原编号补发
  const unregOld = makeMeta('agent-old2', { registered: false, printers: [] });
  app.printAgents.set('agent-old2', unregOld);
  insertJob('d1-b2', { status: 'error', agent_id: 'agent-old2', printer_name: '', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-16 08:00:00' });
  const r2 = await app.inject({ method: 'POST', url: '/api/print/d1-b2/reprint', headers: H, payload: {} });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().delivered, false);
  assert.equal(r2.json().needs_reassign, true);
  assert.equal(printMsgs('d1-b2').length, 0);

  handleAgentMessage(app, unregOld, { type: 'register', agentId: 'agent-old2', name: '旧代理2', printers: [], transports: ['driver'] });
  assert.equal(unregOld.registered, true);
  assert.equal(Number(unregOld.configApi || 1), 1, '未上报 configApi 的旧版注册按旧协议处理');
  const m2 = printMsgs('d1-b2');
  assert.equal(m2.length, 1);
  assert.equal(m2[0].attempt, 1, '旧版代理补发保持原编号');
  row = get('SELECT * FROM print_job WHERE id=?', ['d1-b2']);
  assert.equal(row.status, 'queued');
  assert.equal(row.dispatch_attempt, 1);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.equal(row.last_dispatched_agent_id, 'agent-old2');
  assert.equal(row.last_dispatched_attempt, 1);
});

test('D1(c) 已就绪新版代理（configApi=2）显式补打使用新编号；同编号重复消息只执行一次', async (t) => {
  const { app, H, printMsgs, makeMeta, insertJob, get, makeAgentHarness, notifyViaApi } = await setup();
  t.after(() => app.close());

  app.printAgents.set('agent-new', makeMeta('agent-new', { registered: true, configApi: 2 }));
  insertJob('d1-c', { status: 'error', agent_id: 'agent-new', printer_name: 'HP LaserJet', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-16 08:00:00' });
  // 该 job 旧编号 1 失败过（deduper 里有真实 error 记录）
  const harness = makeAgentHarness({ notifyUpdate: notifyViaApi('agent-new') });
  harness.deduper.done('d1-c', 1, { status: 'error', error: '旧编号失败' });

  const r = await app.inject({ method: 'POST', url: '/api/print/d1-c/reprint', headers: H, payload: { agentId: 'agent-new' } });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b.delivered, true);
  assert.equal(b.status, 'queued');
  assert.equal(b.agentId, 'agent-new');
  assert.equal(b.attempt, 2, '新版代理显式补打使用新编号');
  const msgs = printMsgs('d1-c');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].attempt, 2);

  harness.queue.onMessage(msgs[0]);
  await harness.queue.chain;
  assert.deepEqual(harness.runs, [{ jobId: 'd1-c', attempt: 2 }], '新编号不能回放旧编号失败，必须真正执行');
  let row = get('SELECT * FROM print_job WHERE id=?', ['d1-c']);
  assert.equal(row.status, 'completed');
  assert.equal(row.unconfirmed_dispatch, 0);

  // 同编号消息重复投递：deduper 命中已处理真实结果（completed）→ 只回放、不再执行
  harness.queue.onMessage(msgs[0]);
  await harness.queue.chain;
  assert.equal(harness.runs.length, 1, '同编号重复消息不得二次执行');
  row = get('SELECT status FROM print_job WHERE id=?', ['d1-c']);
  assert.equal(row.status, 'completed');
});

test('D1(d) 真实 WS 握手：pending(未注册) 不派发；register 后自动补发新编号并执行一次', async (t) => {
  const { app, H, printMsgs, insertJob, get, makeAgentHarness, AGENT_H } = await setup();
  const ws = await app.injectWS('/ws/print-agent?token=v1310-token&agentId=agent-ws');
  t.after(async () => { try { ws.terminate(); } catch {} await app.close(); });

  const meta = await waitFor(() => app.printAgents.get('agent-ws'));
  assert.equal(meta.registered, false, '刚握手的 WS 代理必须处于待注册状态');

  const received = [];
  ws.on('message', (data) => {
    try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
  });
  const recvPrints = (jobId) => received.filter(m => m && m.type === 'print' && (!jobId || m.jobId === jobId));

  insertJob('d1-ws', { status: 'pending', agent_id: 'agent-ws', printer_name: '', dispatch_attempt: 0 });

  // 未注册前补打：不得派发（任务保持 pending 锁定原代理）
  const r = await app.inject({ method: 'POST', url: '/api/print/d1-ws/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().delivered, false);
  assert.equal(r.json().needs_reassign, true);
  assert.equal(recvPrints('d1-ws').length, 0, '未注册前不得向 WS 发送 print 消息');
  let row = get('SELECT * FROM print_job WHERE id=?', ['d1-ws']);
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0);
  assert.equal(row.dispatch_attempt, 0);

  // 代理上报注册（新版 configApi=2）
  ws.send(JSON.stringify({ type: 'register', agentId: 'agent-ws', name: 'WS 新代理', printers: [{ id: 'Zebra1', name: 'Zebra1' }], transports: ['driver'], configApi: 2 }));
  await waitFor(() => meta.registered === true);
  const msg = await waitFor(() => recvPrints('d1-ws')[0]);
  assert.equal(msg.attempt, 1, '注册后补发使用新编号（0→1）');
  row = get('SELECT * FROM print_job WHERE id=?', ['d1-ws']);
  assert.equal(row.status, 'queued');
  assert.equal(row.dispatched, 1);
  assert.equal(row.dispatch_attempt, 1);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.equal(row.last_dispatched_agent_id, 'agent-ws');
  assert.equal(row.last_dispatched_attempt, 1);
  assert.equal(printMsgs('d1-ws').length, 0, 'WS 通道消息不应写进假 socket 的 sent 数组');

  // 内存替身处理 WS 收到的 print 消息（回执走 HTTP /api/print/update，带 attempt）→ 只执行一次
  const harness = makeAgentHarness({
    notifyUpdate: async (jobId, body, attempt) => {
      const res = await app.inject({ method: 'POST', url: '/api/print/update', headers: AGENT_H, payload: { jobId, ...body, agentId: 'agent-ws', attempt } });
      return res.statusCode;
    },
  });
  harness.queue.onMessage(msg);
  await harness.queue.chain;
  assert.deepEqual(harness.runs, [{ jobId: 'd1-ws', attempt: 1 }]);
  row = get('SELECT * FROM print_job WHERE id=?', ['d1-ws']);
  assert.equal(row.status, 'completed');
  assert.equal(row.unconfirmed_dispatch, 0);

  // 重复同一编号消息：只回放结果不执行
  harness.queue.onMessage(msg);
  await harness.queue.chain;
  assert.equal(harness.runs.length, 1);
});

// ===========================================================================
// D2 发出后跟踪写失败返回 500
// ===========================================================================

test('D2(a) 派发占用写失败：不再 500，任务留 pending、零发送、REPRINT_DISPATCH 记录失败原因', async (t) => {
  const { app, H, printMsgs, makeMeta, insertJob, get } = await setup();
  t.after(() => app.close());
  app.printAgents.set('agent-r', makeMeta('agent-r', { registered: true, configApi: 2 }));
  insertJob('d2-a', { status: 'error', agent_id: 'agent-r', printer_name: 'HP LaserJet', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-16 08:00:00' });

  const { exec } = await import('../src/db/connection.js');
  exec(`CREATE TRIGGER fail_claim BEFORE UPDATE ON print_job
    WHEN OLD.status='pending' AND NEW.status='queued'
    BEGIN SELECT RAISE(ABORT, 'simulated claim write failure'); END`);

  const r = await app.inject({ method: 'POST', url: '/api/print/d2-a/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 200, `占用失败应是可回传的派发失败而不是 500: ${r.body}`);
  const b = r.json();
  assert.equal(b.delivered, false);
  assert.equal(b.status, 'pending');
  assert.equal(b.agentId, 'agent-r');
  assert.equal(b.attempt, 1, '占用未成功不得虚假递增编号');
  assert.match(b.message || '', /占用/);
  assert.equal(printMsgs().length, 0, '占用失败绝不得发送');
  const row = get('SELECT * FROM print_job WHERE id=?', ['d2-a']);
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0);
  assert.equal(row.agent_id, 'agent-r');
  assert.equal(row.dispatch_attempt, 1);
  assert.equal(row.unconfirmed_dispatch, 0);
  assert.equal(row.last_dispatched_at, null);
  assert.equal(row.last_dispatched_agent_id, null);
  assert.equal(row.last_dispatched_attempt, null);
  const rd = JSON.parse(get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='d2-a' AND action='REPRINT_DISPATCH'").after_json);
  assert.equal(rd.delivered, false);
  assert.match(rd.dispatchError || '', /占用/);
});

test('D2(b) 发送抛错：条件回滚为 pending/dispatched=0，保留目标归属与递增编号，恢复未确认三元组快照', async (t) => {
  const { app, H, printMsgs, makeMeta, insertJob, get } = await setup();
  t.after(() => app.close());

  // b1：干净任务，显式改派到发送抛错的目标代理
  const thrower = makeMeta('agent-b1', { registered: true, configApi: 2, sendThrows: true });
  app.printAgents.set('agent-b1', thrower);
  insertJob('d2-b1', { status: 'pending', agent_id: 'agent-origin', printer_name: 'HP LaserJet', dispatch_attempt: 0 });
  const r1 = await app.inject({ method: 'POST', url: '/api/print/d2-b1/reprint', headers: H, payload: { agentId: 'agent-b1' } });
  assert.equal(r1.statusCode, 200);
  const b1 = r1.json();
  assert.equal(b1.delivered, false);
  assert.equal(b1.status, 'pending');
  assert.equal(b1.agentId, 'agent-b1', '改派目标归属保留');
  assert.equal(b1.attempt, 1);
  assert.match(b1.message || '', /发送到打印代理失败/);
  assert.equal(printMsgs().length, 0);
  let row = get('SELECT * FROM print_job WHERE id=?', ['d2-b1']);
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0);
  assert.equal(row.dispatched_at, null);
  assert.equal(row.agent_id, 'agent-b1');
  assert.equal(row.dispatch_attempt, 1, '回滚保留递增后的编号');
  assert.equal(row.unconfirmed_dispatch, 0);
  assert.equal(row.last_dispatched_at, null);
  assert.equal(row.last_dispatched_agent_id, null);
  assert.equal(row.last_dispatched_attempt, null);
  const rd1 = JSON.parse(get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='d2-b1' AND action='REPRINT_DISPATCH'").after_json);
  assert.equal(rd1.delivered, false);
  assert.match(rd1.dispatchError || '', /发送到打印代理失败/);

  // b2：已有未确认快照（A 的 pending 未确认）→ 改派 B 发送失败：恢复 A 的三元组，保留 B 的排队归属
  const throwerB = makeMeta('agent-b2', { registered: true, configApi: 2, sendThrows: true });
  app.printAgents.set('agent-b2', throwerB);
  insertJob('d2-b2', {
    status: 'pending', agent_id: 'agent-d3a', printer_name: 'HP LaserJet', dispatch_attempt: 1,
    unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-16 10:00:00',
    last_dispatched_agent_id: 'agent-d3a', last_dispatched_attempt: 1,
  });
  const r2 = await app.inject({ method: 'POST', url: '/api/print/d2-b2/reprint', headers: H, payload: { agentId: 'agent-b2' } });
  assert.equal(r2.statusCode, 200);
  const b2 = r2.json();
  assert.equal(b2.delivered, false);
  assert.equal(b2.status, 'pending');
  assert.equal(b2.agentId, 'agent-b2');
  assert.equal(b2.attempt, 2);
  assert.equal(b2.unconfirmed_dispatch, true);
  assert.equal(b2.unconfirmed_agent_id, 'agent-d3a', '未确认工位应恢复为 A，不是发送失败的 B');
  assert.equal(b2.unconfirmed_attempt, 1);
  assert.equal(b2.dispatched_at, '2026-12-16 10:00:00');
  row = get('SELECT * FROM print_job WHERE id=?', ['d2-b2']);
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0);
  assert.equal(row.agent_id, 'agent-b2', '排队归属保留目标 B');
  assert.equal(row.dispatch_attempt, 2);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.equal(row.last_dispatched_at, '2026-12-16 10:00:00', '回滚恢复上一未确认时间');
  assert.equal(row.last_dispatched_agent_id, 'agent-d3a', '回滚恢复上一未确认工位');
  assert.equal(row.last_dispatched_attempt, 1, '回滚恢复上一未确认编号');
});

test('D2(c) 派发占用时已原子持久化未确认状态；发送后无必需写库，写失败/审计失败不 500 且旁路留痕', async (t) => {
  const { dir, app, H, printMsgs, makeMeta, insertJob, get, exec } = await setup();
  t.after(() => app.close());

  let snapshotAtSend = null;
  const meta = makeMeta('agent-c', {
    registered: true, configApi: 2,
    onSend: (msg) => {
      if (msg && msg.type === 'print') {
        snapshotAtSend = get('SELECT * FROM print_job WHERE id=?', ['d2-c']);
      }
    },
  });
  app.printAgents.set('agent-c', meta);
  insertJob('d2-c', { status: 'error', agent_id: 'agent-c', printer_name: 'HP LaserJet', dispatched: 1, dispatch_attempt: 0, dispatched_at: '2026-12-16 08:00:00' });

  // 发送后对 print_job 的 queued→queued 更新全部失败（模拟旧代码第 557 行跟踪写失败）
  exec(`CREATE TRIGGER fail_queued_update BEFORE UPDATE ON print_job
    WHEN OLD.status='queued' AND NEW.status='queued'
    BEGIN SELECT RAISE(ABORT, 'simulated post-send write failure'); END`);
  // REPRINT_DISPATCH 旁路审计写入失败（应落 audit-failures.log，不阻断业务）
  exec(`CREATE TRIGGER fail_dispatch_audit BEFORE INSERT ON audit_log
    WHEN NEW.action='REPRINT_DISPATCH'
    BEGIN SELECT RAISE(ABORT, 'simulated dispatch audit failure'); END`);

  const r = await app.inject({ method: 'POST', url: '/api/print/d2-c/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 200, `发送后写失败不得把已发出的派发变成 500: ${r.body}`);
  const b = r.json();
  assert.equal(b.delivered, true);
  assert.equal(b.status, 'queued');
  assert.equal(b.agentId, 'agent-c');
  assert.equal(b.attempt, 1);
  assert.equal(b.unconfirmed_dispatch, true);
  assert.ok(b.dispatched_at);
  assert.equal(printMsgs('d2-c').length, 1);
  assert.equal(printMsgs('d2-c')[0].attempt, 1);

  // 发送的那一刻，库里就已是完整未确认状态（不是发送后才补写）
  assert.ok(snapshotAtSend, 'send 时应已能读到派发占用行');
  assert.equal(snapshotAtSend.status, 'queued');
  assert.equal(snapshotAtSend.dispatched, 1);
  assert.equal(snapshotAtSend.agent_id, 'agent-c');
  assert.equal(snapshotAtSend.dispatch_attempt, 1);
  assert.equal(snapshotAtSend.unconfirmed_dispatch, 1);
  assert.ok(snapshotAtSend.last_dispatched_at);
  assert.equal(snapshotAtSend.last_dispatched_agent_id, 'agent-c');
  assert.equal(snapshotAtSend.last_dispatched_attempt, 1);

  const row = get('SELECT * FROM print_job WHERE id=?', ['d2-c']);
  assert.equal(row.status, 'queued');
  assert.equal(row.dispatched, 1);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.equal(row.last_dispatched_agent_id, 'agent-c');
  assert.equal(row.last_dispatched_attempt, 1);

  // 审计表被 trigger 拦截 → 旁路落盘 audit-failures.log
  const logPath = path.join(dir, 'audit-failures.log');
  assert.ok(fs.existsSync(logPath), 'REPRINT_DISPATCH 审计失败必须落盘 audit-failures.log');
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const last = lines.at(-1);
  assert.equal(last.table_name, 'print_job');
  assert.equal(last.record_id, 'd2-c');
  assert.equal(last.action, 'REPRINT_DISPATCH');
  assert.match(last.error, /audit_log|simulated/);
  assert.equal(get("SELECT after_json FROM audit_log WHERE record_id='d2-c' AND action='REPRINT_DISPATCH'"), undefined);

  // 去掉 trigger 后：错误编号回执 409 且不清未确认；正确编号回执 200 清未确认
  exec('DROP TRIGGER fail_queued_update');
  exec('DROP TRIGGER fail_dispatch_audit');
  const wrong = await app.inject({ method: 'POST', url: '/api/print/update', headers: { authorization: 'Bearer v1310-token', 'content-type': 'application/json' }, payload: { jobId: 'd2-c', status: 'completed', agentId: 'agent-c', attempt: 0 } });
  assert.equal(wrong.statusCode, 409);
  assert.equal(get("SELECT unconfirmed_dispatch FROM print_job WHERE id='d2-c'").unconfirmed_dispatch, 1);
  const ok = await app.inject({ method: 'POST', url: '/api/print/update', headers: { authorization: 'Bearer v1310-token', 'content-type': 'application/json' }, payload: { jobId: 'd2-c', status: 'completed', agentId: 'agent-c', attempt: 1 } });
  assert.equal(ok.statusCode, 200);
  const done = get('SELECT status, unconfirmed_dispatch FROM print_job WHERE id=?', ['d2-c']);
  assert.equal(done.status, 'completed');
  assert.equal(done.unconfirmed_dispatch, 0);
});

test('D2(d) 回滚失败：保持 queued/unconfirmed=1 并返回 needs_check，提示核查；迟到旧编号 409、正确编号结单', async (t) => {
  const { app, H, AGENT_H, printMsgs, makeMeta, insertJob, get, exec } = await setup();
  t.after(() => app.close());

  app.printAgents.set('agent-u2', makeMeta('agent-u2', { registered: true, configApi: 2, sendThrows: true }));
  insertJob('d2-d', { status: 'error', agent_id: 'agent-u2', printer_name: 'HP LaserJet', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-16 08:00:00' });
  exec(`CREATE TRIGGER fail_rollback BEFORE UPDATE ON print_job
    WHEN OLD.status='queued' AND NEW.status='pending' AND NEW.dispatched=0
    BEGIN SELECT RAISE(ABORT, 'simulated rollback failure'); END`);

  const r = await app.inject({ method: 'POST', url: '/api/print/d2-d/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 200, `回滚失败不得 500，必须如实返回待核查: ${r.body}`);
  const b = r.json();
  assert.equal(b.delivered, false);
  assert.equal(b.needs_check, true, '无法确认是否已送达时必须提示人工核查');
  assert.equal(b.status, 'queued', '保守保留已派发状态，避免被重复派发');
  assert.equal(b.agentId, 'agent-u2');
  assert.equal(b.attempt, 2);
  assert.equal(b.unconfirmed_dispatch, true);
  assert.equal(b.unconfirmed_agent_id, 'agent-u2');
  assert.equal(b.unconfirmed_attempt, 2);
  assert.ok(b.dispatched_at);
  assert.match(b.message || '', /无法确认/);
  assert.match(b.message || '', /核对/);
  assert.equal(printMsgs().length, 0, 'socket.send 抛错说明未送达，只是回滚写库失败');

  const row = get('SELECT * FROM print_job WHERE id=?', ['d2-d']);
  assert.equal(row.status, 'queued');
  assert.equal(row.dispatched, 1);
  assert.equal(row.agent_id, 'agent-u2');
  assert.equal(row.dispatch_attempt, 2);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.ok(row.dispatched_at);
  assert.ok(row.last_dispatched_at);
  assert.equal(row.last_dispatched_agent_id, 'agent-u2');
  assert.equal(row.last_dispatched_attempt, 2);

  const rd = JSON.parse(get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='d2-d' AND action='REPRINT_DISPATCH'").after_json);
  assert.equal(rd.delivered, false);
  assert.equal(rd.check_required, true);
  assert.equal(rd.unconfirmed_dispatch, true);
  assert.equal(rd.unconfirmed_agent_id, 'agent-u2');
  assert.equal(rd.unconfirmed_attempt, 2);
  assert.match(rd.dispatchError || '', /无法确认/);

  exec('DROP TRIGGER fail_rollback');

  // 迟到旧编号回执（attempt=1）→ 409，未确认不清
  const late = await app.inject({ method: 'POST', url: '/api/print/update', headers: AGENT_H, payload: { jobId: 'd2-d', status: 'completed', agentId: 'agent-u2', attempt: 1 } });
  assert.equal(late.statusCode, 409);
  assert.equal(get("SELECT status FROM print_job WHERE id='d2-d'").status, 'queued');
  assert.equal(get("SELECT unconfirmed_dispatch FROM print_job WHERE id='d2-d'").unconfirmed_dispatch, 1);

  // 正确编号回执（attempt=2）→ completed 并清未确认
  const ok = await app.inject({ method: 'POST', url: '/api/print/update', headers: AGENT_H, payload: { jobId: 'd2-d', status: 'completed', agentId: 'agent-u2', attempt: 2 } });
  assert.equal(ok.statusCode, 200);
  const done = get('SELECT status, unconfirmed_dispatch FROM print_job WHERE id=?', ['d2-d']);
  assert.equal(done.status, 'completed');
  assert.equal(done.unconfirmed_dispatch, 0);
});

test('D2(e) 断线后重开提示保留未确认工位/时间/编号；pending 后迟到回执 409；旧编号迟到回执 409', async (t) => {
  const { app, H, AGENT_H, printMsgs, makeMeta, insertJob, get } = await setup();
  t.after(() => app.close());

  const metaE = makeMeta('agent-e', { registered: true, configApi: 2 });
  app.printAgents.set('agent-e', metaE);
  insertJob('d2-e', { status: 'error', agent_id: 'agent-e', printer_name: 'HP LaserJet', dispatched: 1, dispatch_attempt: 0, dispatched_at: '2026-12-16 08:00:00' });
  const r1 = await app.inject({ method: 'POST', url: '/api/print/d2-e/reprint', headers: H, payload: {} });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.json().delivered, true);
  assert.equal(r1.json().unconfirmed_dispatch, true);
  const firstMsg = printMsgs('d2-e')[0];
  assert.equal(firstMsg.attempt, 1);
  const queuedRow = get('SELECT * FROM print_job WHERE id=?', ['d2-e']);
  assert.equal(queuedRow.status, 'queued');
  assert.equal(queuedRow.unconfirmed_dispatch, 1);
  const firstDispatchedAt = queuedRow.dispatched_at;
  assert.ok(firstDispatchedAt);

  // 代理断线（socket 不再 open，但仍在 map 中）
  metaE.socket.readyState = 0;
  // 重开补打弹窗触发 reprint：回 pending 保留原代理锁 + 未确认三元组
  const r2 = await app.inject({ method: 'POST', url: '/api/print/d2-e/reprint', headers: H, payload: {} });
  assert.equal(r2.statusCode, 200);
  const b2 = r2.json();
  assert.equal(b2.delivered, false);
  assert.equal(b2.needs_reassign, true);
  assert.equal(b2.status, 'pending');
  assert.equal(b2.agentId, 'agent-e');
  assert.equal(b2.attempt, 1);
  assert.equal(b2.unconfirmed_dispatch, true);
  assert.equal(b2.unconfirmed_agent_id, 'agent-e');
  assert.equal(b2.unconfirmed_attempt, 1);
  assert.equal(b2.dispatched_at, firstDispatchedAt);
  const row = get('SELECT * FROM print_job WHERE id=?', ['d2-e']);
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0);
  assert.equal(row.agent_id, 'agent-e');
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.equal(row.last_dispatched_at, firstDispatchedAt);
  assert.equal(row.last_dispatched_agent_id, 'agent-e');
  assert.equal(row.last_dispatched_attempt, 1);

  // 已回到 pending 后的迟到回执 → 409，不误结单
  const latePending = await app.inject({ method: 'POST', url: '/api/print/update', headers: AGENT_H, payload: { jobId: 'd2-e', status: 'completed', agentId: 'agent-e', attempt: 1 } });
  assert.equal(latePending.statusCode, 409);
  assert.equal(get("SELECT status FROM print_job WHERE id='d2-e'").status, 'pending');
  assert.equal(get("SELECT unconfirmed_dispatch FROM print_job WHERE id='d2-e'").unconfirmed_dispatch, 1);

  // e2：重派后旧编号迟到回执 409 不清标记，正确编号回执 200 清标记
  const metaE2 = makeMeta('agent-e2', { registered: true, configApi: 2 });
  app.printAgents.set('agent-e2', metaE2);
  insertJob('d2-e2', { status: 'error', agent_id: 'agent-e2', printer_name: 'HP LaserJet', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-16 08:00:00' });
  const r3 = await app.inject({ method: 'POST', url: '/api/print/d2-e2/reprint', headers: H, payload: {} });
  assert.equal(r3.statusCode, 200);
  assert.equal(r3.json().delivered, true);
  assert.equal(r3.json().attempt, 2);
  const lateOld = await app.inject({ method: 'POST', url: '/api/print/update', headers: AGENT_H, payload: { jobId: 'd2-e2', status: 'error', agentId: 'agent-e2', attempt: 1 } });
  assert.equal(lateOld.statusCode, 409);
  assert.equal(get("SELECT status FROM print_job WHERE id='d2-e2'").status, 'queued');
  assert.equal(get("SELECT unconfirmed_dispatch FROM print_job WHERE id='d2-e2'").unconfirmed_dispatch, 1);
  const good = await app.inject({ method: 'POST', url: '/api/print/update', headers: AGENT_H, payload: { jobId: 'd2-e2', status: 'completed', agentId: 'agent-e2', attempt: 2 } });
  assert.equal(good.statusCode, 200);
  const done = get('SELECT status, unconfirmed_dispatch FROM print_job WHERE id=?', ['d2-e2']);
  assert.equal(done.status, 'completed');
  assert.equal(done.unconfirmed_dispatch, 0);
});

// ===========================================================================
// D3 P2 改派失败后核查工位错位
// ===========================================================================

test('D3(a) A 未确认 → 显式改派 B 发送失败：排队归属 B，未确认工位仍指向 A（含时间/编号），B 离线重开同样指向 A', async (t) => {
  const { app, H, sent, makeMeta, insertJob, get } = await setup();
  t.after(() => app.close());

  const metaB = makeMeta('agent-d3b', { registered: true, configApi: 2, sendThrows: true });
  app.printAgents.set('agent-d3b', metaB);
  insertJob('d3-a', {
    status: 'pending', agent_id: 'agent-d3a', printer_name: 'HP LaserJet',
    dispatch_attempt: 1, unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-16 10:00:00',
    last_dispatched_agent_id: 'agent-d3a', last_dispatched_attempt: 1,
  });

  // 显式改派到 B：B 在线但发送抛错 → 回滚保留 B 归属，未确认三元组恢复为 A
  const r1 = await app.inject({ method: 'POST', url: '/api/print/d3-a/reprint', headers: H, payload: { agentId: 'agent-d3b' } });
  assert.equal(r1.statusCode, 200);
  const b1 = r1.json();
  assert.equal(b1.delivered, false);
  assert.equal(b1.status, 'pending');
  assert.equal(b1.agentId, 'agent-d3b', '当前排队归属应指向 B');
  assert.equal(b1.attempt, 2);
  assert.equal(b1.unconfirmed_dispatch, true);
  assert.equal(b1.unconfirmed_agent_id, 'agent-d3a', '上次未确认派发工位必须指向 A，不能跟着改成 B');
  assert.equal(b1.unconfirmed_attempt, 1);
  assert.equal(b1.dispatched_at, '2026-12-16 10:00:00');
  assert.equal(sent.filter(s => s.msg.type === 'print').length, 0, '发送抛错时无消息发出');
  let row = get('SELECT * FROM print_job WHERE id=?', ['d3-a']);
  assert.equal(row.status, 'pending');
  assert.equal(row.agent_id, 'agent-d3b');
  assert.equal(row.dispatch_attempt, 2);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.equal(row.last_dispatched_at, '2026-12-16 10:00:00');
  assert.equal(row.last_dispatched_agent_id, 'agent-d3a');
  assert.equal(row.last_dispatched_attempt, 1);

  // 审计：REPRINT before/after 记录上一未确认三元组；REPRINT_DISPATCH 如实记录失败
  const rp = JSON.parse(get("SELECT before_json, after_json FROM audit_log WHERE table_name='print_job' AND record_id='d3-a' AND action='REPRINT' ORDER BY id DESC LIMIT 1").after_json);
  assert.equal(rp.previous_dispatched_agent_id, 'agent-d3a');
  assert.equal(rp.previous_dispatched_attempt, 1);
  assert.equal(rp.previous_dispatched_at, '2026-12-16 10:00:00');
  assert.equal(rp.agentId, 'agent-d3b');
  assert.equal(rp.unconfirmed_dispatch, true);
  const rpBefore = JSON.parse(get("SELECT before_json FROM audit_log WHERE table_name='print_job' AND record_id='d3-a' AND action='REPRINT' ORDER BY id DESC LIMIT 1").before_json);
  assert.equal(rpBefore.last_dispatched_agent_id, 'agent-d3a');
  assert.equal(rpBefore.last_dispatched_attempt, 1);
  const rd = JSON.parse(get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='d3-a' AND action='REPRINT_DISPATCH' ORDER BY id DESC LIMIT 1").after_json);
  assert.equal(rd.delivered, false);
  assert.match(rd.dispatchError || '', /发送到打印代理失败/);

  // B 离线后重开补打弹窗（无 agentId reprint）：提示仍指向 A 的工位/时间/编号，B 只是排队归属
  metaB.socket.readyState = 0;
  const r2 = await app.inject({ method: 'POST', url: '/api/print/d3-a/reprint', headers: H, payload: {} });
  assert.equal(r2.statusCode, 200);
  const b2 = r2.json();
  assert.equal(b2.delivered, false);
  assert.equal(b2.needs_reassign, true);
  assert.equal(b2.status, 'pending');
  assert.equal(b2.agentId, 'agent-d3b');
  assert.equal(b2.attempt, 2);
  assert.equal(b2.unconfirmed_dispatch, true);
  assert.equal(b2.unconfirmed_agent_id, 'agent-d3a');
  assert.equal(b2.unconfirmed_attempt, 1);
  assert.equal(b2.dispatched_at, '2026-12-16 10:00:00');
  row = get('SELECT * FROM print_job WHERE id=?', ['d3-a']);
  assert.equal(row.agent_id, 'agent-d3b');
  assert.equal(row.last_dispatched_agent_id, 'agent-d3a');
  assert.equal(row.last_dispatched_attempt, 1);
  assert.equal(row.last_dispatched_at, '2026-12-16 10:00:00');

  // /api/print/jobs 暴露队列与列表所需的全部字段
  const jobs = (await app.inject({ method: 'GET', url: '/api/print/jobs', headers: H })).json().jobs;
  const j = jobs.find(x => x.id === 'd3-a');
  assert.ok(j);
  assert.equal(j.agent_id, 'agent-d3b');
  assert.equal(j.unconfirmed_dispatch, 1);
  assert.equal(j.last_dispatched_at, '2026-12-16 10:00:00');
  assert.equal(j.last_dispatched_agent_id, 'agent-d3a');
  assert.equal(j.last_dispatched_attempt, 1);
  assert.equal(j.unconfirmed_agent_id, 'agent-d3a');
  assert.equal(j.unconfirmed_attempt, 1);
});

test('D3(b) 旧行缺独立派发工位：/jobs 与补打响应的 unconfirmed_agent_id/attempt 为 null（未知，不冒充当前代理）', async (t) => {
  const { app, H, insertJob, get } = await setup();
  t.after(() => app.close());

  insertJob('d3-b', {
    status: 'pending', agent_id: 'agent-d3b', printer_name: 'HP LaserJet',
    dispatch_attempt: 2, unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-16 02:00:00',
    last_dispatched_agent_id: null, last_dispatched_attempt: null,
  });

  const jobs = (await app.inject({ method: 'GET', url: '/api/print/jobs', headers: H })).json().jobs;
  const j = jobs.find(x => x.id === 'd3-b');
  assert.equal(j.agent_id, 'agent-d3b');
  assert.equal(j.unconfirmed_dispatch, 1);
  assert.equal(j.last_dispatched_at, '2026-12-16 02:00:00');
  assert.equal(j.last_dispatched_agent_id, null);
  assert.equal(j.last_dispatched_attempt, null);
  assert.equal(j.unconfirmed_agent_id, null, '缺独立工位的旧行必须显示未知，不得用当前 agent_id 冒充');
  assert.equal(j.unconfirmed_attempt, null, '缺独立编号的旧行必须显示未知，不得用当前 attempt 冒充');

  const r = await app.inject({ method: 'POST', url: '/api/print/d3-b/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b.delivered, false);
  assert.equal(b.needs_reassign, true);
  assert.equal(b.status, 'pending');
  assert.equal(b.agentId, 'agent-d3b');
  assert.equal(b.attempt, 2);
  assert.equal(b.unconfirmed_dispatch, true);
  assert.equal(b.unconfirmed_agent_id, null);
  assert.equal(b.unconfirmed_attempt, null);
  assert.equal(b.dispatched_at, '2026-12-16 02:00:00');
  const row = get('SELECT * FROM print_job WHERE id=?', ['d3-b']);
  assert.equal(row.last_dispatched_agent_id, null);
  assert.equal(row.last_dispatched_attempt, null);
  assert.equal(row.last_dispatched_at, '2026-12-16 02:00:00');
});

// ===========================================================================
// D4 P2 升级前的未确认提示丢失
// ===========================================================================

test('D4(a) 旧库升级：审计还原只回填可靠未决 pending 行；已结/从未派发/未知/已结清不动；不重发；幂等；升级后补打带出未确认信息', async (t) => {
  const { app, H, sent, makeMeta, insertLegacyJob, insertAudit, printMsgs, get, all, run, exec, runMigrations } = await setup();
  t.after(() => app.close());

  // 模拟 v1.30.7 之前的旧库结构：没有未确认四列，也没有回填标记
  for (const col of ['unconfirmed_dispatch', 'last_dispatched_at', 'last_dispatched_agent_id', 'last_dispatched_attempt']) {
    exec(`ALTER TABLE print_job DROP COLUMN ${col}`);
  }
  run('DELETE FROM app_setting WHERE key=?', [BACKFILL_MARKER]);
  const colsBefore = all('PRAGMA table_info(print_job)').map(c => c.name);
  assert.equal(colsBefore.includes('unconfirmed_dispatch'), false);
  assert.equal(colsBefore.includes('last_dispatched_agent_id'), false);
  // 升级/启动时即使有在线代理也不得触发任何重发
  app.printAgents.set('agent-live', makeMeta('agent-live', { registered: true, configApi: 2 }));
  const sentBefore = sent.length;

  // 1) 旧审计：REPRINT 未决（before 为 queued+dispatched=1，after.unconfirmed_dispatch=true），任务已回 pending
  insertLegacyJob('d4-rel-queued', { status: 'pending', agent_id: 'agent-off', dispatch_attempt: 2, dispatched: 0, dispatched_at: null });
  insertAudit('d4-rel-queued', 'REPRINT',
    { status: 'queued', agent_id: 'agent-off', dispatched: 1, dispatch_attempt: 2, dispatched_at: '2026-12-15 09:00:00', unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-15 09:00:00' },
    { delivered: false, status: 'pending', agentId: 'agent-off', attempt: 2, reassigned: false, needsReassign: true, unconfirmed_dispatch: true, previous_dispatched_at: '2026-12-15 09:00:00' },
    '2026-12-15 09:05:00');

  // 2) 旧审计：PRINT delivered=true 后无后续回执/取消 → 可靠未决（工位来自 after.agentId，编号未知）
  insertLegacyJob('d4-rel-print', { status: 'pending', agent_id: 'agent-p', dispatch_attempt: 0 });
  insertAudit('d4-rel-print', 'PRINT', null,
    { templateId: 'tpl-x', kind: 'culture', count: 1, copies: 1, out: 'html', transport: 'driver', bartenderTemplate: null, agentId: 'agent-p', delivered: true },
    '2026-12-15 10:00:00');

  // 3) 可靠未决但工位/时间未知（before queued/dispatched=1 但 agent_id/dispatched_at 为空；编号可还原为 1）
  insertLegacyJob('d4-rel-nostation', { status: 'pending', agent_id: null, dispatch_attempt: 1, dispatched: 0, dispatched_at: null });
  insertAudit('d4-rel-nostation', 'REPRINT',
    { status: 'queued', agent_id: null, dispatched: 1, dispatch_attempt: 1, dispatched_at: null, unconfirmed_dispatch: 0, last_dispatched_at: null },
    { delivered: false, status: 'pending', agentId: null, attempt: 1, reassigned: false, needsReassign: true, unconfirmed_dispatch: true, previous_dispatched_at: null },
    '2026-12-15 11:00:00');

  // 4) 已结清：旧 REPRINT 明确 unconfirmed_dispatch=false → 不标记
  insertLegacyJob('d4-settled', { status: 'pending', agent_id: 'agent-x', dispatch_attempt: 1, dispatched: 0, dispatched_at: null });
  insertAudit('d4-settled', 'REPRINT',
    { status: 'queued', agent_id: 'agent-x', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-15 08:00:00', unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-15 08:00:00' },
    { delivered: false, status: 'pending', agentId: 'agent-x', attempt: 1, reassigned: false, needsReassign: true, unconfirmed_dispatch: false, previous_dispatched_at: '2026-12-15 08:00:00' },
    '2026-12-15 08:05:00');

  // 5) 已终结：completed / cancelled
  insertLegacyJob('d4-closed', { status: 'completed', agent_id: 'agent-c1', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-15 07:00:00' });
  insertAudit('d4-closed', 'PRINT', null,
    { templateId: 'tpl-x', kind: 'culture', count: 1, copies: 1, out: 'html', transport: 'driver', bartenderTemplate: null, agentId: 'agent-c1', delivered: true },
    '2026-12-15 07:00:00');
  insertLegacyJob('d4-cancelled', { status: 'cancelled', agent_id: 'agent-c2', dispatched: 0, dispatch_attempt: 0 });
  insertAudit('d4-cancelled', 'CANCEL', { status: 'pending' }, { status: 'cancelled' }, '2026-12-15 06:00:00');

  // 6) 从未派发：pending、attempt=0、无任何审计
  insertLegacyJob('d4-never', { status: 'pending', agent_id: null, dispatch_attempt: 0 });

  // 7) 未知：pending、attempt=1 但没有任何可靠派发/未决证据 → 只读报告单列，不得当「发过」标记
  insertLegacyJob('d4-unknown', { status: 'pending', agent_id: 'agent-unk', dispatch_attempt: 1 });

  // ---- 升级前先跑只读分析（旧表缺列也须可分析；分析前后库内容一模一样） ----
  const { analyzePrintDispatchGaps, runPrintUnconfirmedBackfill, BACKFILL_MARKER_KEY } = await import('../src/services/print-dispatch-audit.js');
  assert.equal(BACKFILL_MARKER_KEY, BACKFILL_MARKER);
  const snapSql = 'SELECT * FROM print_job ORDER BY id';
  const beforeAnalysis = JSON.stringify(all(snapSql));
  const report = analyzePrintDispatchGaps({ all, get });
  assert.equal(JSON.stringify(all(snapSql)), beforeAnalysis, '只读分析不得修改任何 print_job 行');
  const byId = new Map(report.items.map(it => [it.jobId, it]));
  assert.equal(byId.get('d4-rel-queued').classification, 'reliable');
  assert.deepEqual(byId.get('d4-rel-queued').derived, { at: '2026-12-15 09:00:00', agentId: 'agent-off', attempt: 2, stationKnown: true, timeKnown: true, attemptKnown: true });
  assert.equal(byId.get('d4-rel-print').classification, 'reliable');
  assert.deepEqual(byId.get('d4-rel-print').derived, { at: '2026-12-15 10:00:00', agentId: 'agent-p', attempt: null, stationKnown: true, timeKnown: true, attemptKnown: false });
  assert.equal(byId.get('d4-rel-nostation').classification, 'reliable');
  assert.deepEqual(byId.get('d4-rel-nostation').derived, { at: null, agentId: null, attempt: 1, stationKnown: false, timeKnown: false, attemptKnown: true });
  assert.equal(byId.get('d4-settled').classification, 'settled');
  assert.equal(byId.get('d4-closed').classification, 'closed');
  assert.equal(byId.get('d4-cancelled').classification, 'closed');
  assert.equal(byId.get('d4-never').classification, 'never_dispatched');
  assert.equal(byId.get('d4-unknown').classification, 'unknown');
  assert.equal(report.counts.reliable_unconfirmed, 3);
  assert.equal(report.counts.unknown, 1);
  assert.equal(report.counts.never_dispatched, 1);
  assert.equal(report.counts.settled, 1);
  assert.equal(report.counts.closed, 2);
  assert.deepEqual(report.unknown.map(it => it.jobId), ['d4-unknown']);
  assert.deepEqual(report.neverDispatched.map(it => it.jobId), ['d4-never']);

  // ---- 执行升级（重复建表/补列/回填） ----
  runMigrations();
  const colsAfter = all('PRAGMA table_info(print_job)').map(c => c.name);
  for (const col of ['unconfirmed_dispatch', 'last_dispatched_at', 'last_dispatched_agent_id', 'last_dispatched_attempt']) {
    assert.ok(colsAfter.includes(col), `升级后应有列 ${col}`);
  }
  assert.equal(sent.length, sentBefore, '升级回填不得发送任何 WS 消息');
  assert.equal(printMsgs().length, 0, '升级回填不得重发任何打印任务');

  const rowOf = (id) => get('SELECT * FROM print_job WHERE id=?', [id]);
  // 可靠未决：只回填未确认四字段，业务字段（status/agent_id/dispatch_attempt/dispatched/dispatched_at）原样不动
  let r = rowOf('d4-rel-queued');
  assert.equal(r.status, 'pending');
  assert.equal(r.agent_id, 'agent-off');
  assert.equal(r.dispatch_attempt, 2);
  assert.equal(r.dispatched, 0);
  assert.equal(r.dispatched_at, null);
  assert.equal(r.unconfirmed_dispatch, 1);
  assert.equal(r.last_dispatched_at, '2026-12-15 09:00:00');
  assert.equal(r.last_dispatched_agent_id, 'agent-off');
  assert.equal(r.last_dispatched_attempt, 2);

  r = rowOf('d4-rel-print');
  assert.equal(r.status, 'pending');
  assert.equal(r.agent_id, 'agent-p');
  assert.equal(r.dispatch_attempt, 0);
  assert.equal(r.unconfirmed_dispatch, 1);
  assert.equal(r.last_dispatched_at, '2026-12-15 10:00:00');
  assert.equal(r.last_dispatched_agent_id, 'agent-p');
  assert.equal(r.last_dispatched_attempt, null, 'PRINT 审计无编号证据 → 编号保持未知');

  r = rowOf('d4-rel-nostation');
  assert.equal(r.status, 'pending');
  assert.equal(r.agent_id, null);
  assert.equal(r.dispatch_attempt, 1);
  assert.equal(r.unconfirmed_dispatch, 1);
  assert.equal(r.last_dispatched_at, null, '时间未知保持 NULL');
  assert.equal(r.last_dispatched_agent_id, null, '工位未知保持 NULL');
  assert.equal(r.last_dispatched_attempt, 1);

  // 已结清 / 已终结 / 从未派发 / 未知：一律不标记
  r = rowOf('d4-settled');
  assert.equal(r.status, 'pending');
  assert.equal(r.unconfirmed_dispatch, 0);
  assert.equal(r.last_dispatched_at, null);
  assert.equal(r.last_dispatched_agent_id, null);
  assert.equal(r.last_dispatched_attempt, null);

  r = rowOf('d4-closed');
  assert.equal(r.status, 'completed');
  assert.equal(r.unconfirmed_dispatch, 0);
  assert.equal(r.last_dispatched_at, null);
  assert.equal(r.last_dispatched_agent_id, null);
  assert.equal(r.last_dispatched_attempt, null);

  r = rowOf('d4-cancelled');
  assert.equal(r.status, 'cancelled');
  assert.equal(r.unconfirmed_dispatch, 0);
  assert.equal(r.last_dispatched_at, null);
  assert.equal(r.last_dispatched_agent_id, null);
  assert.equal(r.last_dispatched_attempt, null);

  r = rowOf('d4-never');
  assert.equal(r.status, 'pending');
  assert.equal(r.unconfirmed_dispatch, 0);
  assert.equal(r.last_dispatched_at, null);
  assert.equal(r.last_dispatched_agent_id, null);
  assert.equal(r.last_dispatched_attempt, null);

  r = rowOf('d4-unknown');
  assert.equal(r.status, 'pending');
  assert.equal(r.agent_id, 'agent-unk');
  assert.equal(r.dispatch_attempt, 1);
  assert.equal(r.unconfirmed_dispatch, 0, '未知项不得被当作已派发而未确认');
  assert.equal(r.last_dispatched_at, null);
  assert.equal(r.last_dispatched_agent_id, null);
  assert.equal(r.last_dispatched_attempt, null);

  // 回填 marker
  const markerRaw = get('SELECT value FROM app_setting WHERE key=?', [BACKFILL_MARKER]);
  assert.ok(markerRaw && markerRaw.value, '回填后应写入 marker');
  const marker = JSON.parse(markerRaw.value);
  assert.equal(marker.backfilled, 3);
  assert.equal(marker.unknown, 1);

  // 幂等：重复迁移 / 删除 marker 再迁移 → 行数据与第一次回填后完全一致
  const afterFirst = JSON.stringify(all(snapSql));
  runMigrations();
  assert.equal(JSON.stringify(all(snapSql)), afterFirst, '重复 runMigrations 必须幂等');
  run('DELETE FROM app_setting WHERE key=?', [BACKFILL_MARKER]);
  runMigrations();
  assert.equal(JSON.stringify(all(snapSql)), afterFirst, '删除 marker 后重跑回填也必须幂等（值不变）');
  assert.ok(get('SELECT value FROM app_setting WHERE key=?', [BACKFILL_MARKER]), '重跑后 marker 应重新写入');

  // 升级后补打前移除临时在线代理，确保按「原代理离线」路径验证
  app.printAgents.delete('agent-live');
  // 升级后补打（原代理离线）：可靠行如实带出未确认工位/时间/编号
  const rp1 = await app.inject({ method: 'POST', url: '/api/print/d4-rel-queued/reprint', headers: H, payload: {} });
  assert.equal(rp1.statusCode, 200);
  const b1 = rp1.json();
  assert.equal(b1.needs_reassign, true);
  assert.equal(b1.delivered, false);
  assert.equal(b1.status, 'pending');
  assert.equal(b1.agentId, 'agent-off');
  assert.equal(b1.attempt, 2);
  assert.equal(b1.unconfirmed_dispatch, true);
  assert.equal(b1.unconfirmed_agent_id, 'agent-off');
  assert.equal(b1.unconfirmed_attempt, 2);
  assert.equal(b1.dispatched_at, '2026-12-15 09:00:00');

  // 升级后补打：工位/时间未知的可靠行 → unconfirmed 为 true，但工位/时间/编号如实为 null/未知，不冒充
  const rp2 = await app.inject({ method: 'POST', url: '/api/print/d4-rel-nostation/reprint', headers: H, payload: {} });
  assert.equal(rp2.statusCode, 200);
  const b2 = rp2.json();
  assert.equal(b2.needs_reassign, true);
  assert.equal(b2.unconfirmed_dispatch, true);
  assert.equal(b2.unconfirmed_agent_id, null);
  assert.equal(b2.unconfirmed_attempt, 1);
  assert.equal(b2.dispatched_at, null);
  assert.equal(b2.status, 'pending');
  assert.equal(sent.filter(s => s.msg.type === 'print').length, 0, '原代理离线补打只回队列，不发送');
});

test('D4(b) 回填 marker 已存在时 runPrintUnconfirmedBackfill 直接跳过；force 重跑幂等', async (t) => {
  const { app, insertJob, insertAudit, get, all, run, runMigrations } = await setup();
  t.after(() => app.close());
  const { runPrintUnconfirmedBackfill } = await import('../src/services/print-dispatch-audit.js');

  // setup 的首次 runMigrations 已写 marker（空库也写）
  const first = runPrintUnconfirmedBackfill({ all, get, run });
  assert.equal(first.skipped, true, 'marker 已存在时必须跳过回填');
  assert.equal(first.marker, true);

  // 造一条升级后遗留的可靠未决（无 marker 时应被识别）；用 force 重跑验证逻辑幂等
  run('DELETE FROM app_setting WHERE key=?', [BACKFILL_MARKER]);
  insertJob('d4b-1', { status: 'pending', agent_id: 'agent-z', dispatch_attempt: 1, unconfirmed_dispatch: 0 });
  insertAudit('d4b-1', 'REPRINT',
    { status: 'queued', agent_id: 'agent-z', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-15 12:00:00', unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-15 12:00:00' },
    { delivered: false, status: 'pending', agentId: 'agent-z', attempt: 1, reassigned: false, needsReassign: true, unconfirmed_dispatch: true, previous_dispatched_at: '2026-12-15 12:00:00' },
    '2026-12-15 12:05:00');

  const second = runPrintUnconfirmedBackfill({ all, get, run });
  assert.equal(second.skipped, false);
  assert.equal(second.backfilled.length, 1);
  assert.equal(second.backfilled[0].jobId, 'd4b-1');
  let row = get('SELECT * FROM print_job WHERE id=?', ['d4b-1']);
  assert.equal(row.status, 'pending');
  assert.equal(row.agent_id, 'agent-z');
  assert.equal(row.dispatch_attempt, 1);
  assert.equal(row.unconfirmed_dispatch, 1);
  assert.equal(row.last_dispatched_at, '2026-12-15 12:00:00');
  assert.equal(row.last_dispatched_agent_id, 'agent-z');
  assert.equal(row.last_dispatched_attempt, 1);

  // marker 写入了 → 再调（不 force）跳过
  const third = runPrintUnconfirmedBackfill({ all, get, run });
  assert.equal(third.skipped, true);

  // force 重跑：值不变、不报错
  const snap = JSON.stringify(all('SELECT * FROM print_job ORDER BY id'));
  const forced = runPrintUnconfirmedBackfill({ all, get, run }, { force: true });
  assert.equal(forced.skipped, false);
  assert.equal(JSON.stringify(all('SELECT * FROM print_job ORDER BY id')), snap, 'force 重跑回填必须幂等');
  // 重复 runMigrations 也不破坏
  runMigrations();
  assert.equal(JSON.stringify(all('SELECT * FROM print_job ORDER BY id')), snap);
});

test('D4(c) 只读差异脚本：按六组输出且不改库文件；无路径退出 2；默认拒绝生产库退出 3', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const crypto = await import('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-v1310-audit-'));
  const dbPath = path.join(dir, 'legacy.db');
  const db = new DatabaseSync(dbPath);
  // 旧表结构（缺未确认四列），验证脚本对升级前数据库也能只读分析
  db.exec(`CREATE TABLE print_job (id TEXT PRIMARY KEY, status TEXT, agent_id TEXT, dispatched INTEGER DEFAULT 0,
      dispatch_attempt INTEGER DEFAULT 0, dispatched_at TEXT, created_at TEXT);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT, record_id TEXT, action TEXT,
      before_json TEXT, after_json TEXT, username TEXT, timestamp TEXT);`);
  const insJob = db.prepare('INSERT INTO print_job (id, status, agent_id, dispatched, dispatch_attempt, dispatched_at, created_at) VALUES (?,?,?,?,?,?,?)');
  const insAudit = db.prepare("INSERT INTO audit_log (table_name, record_id, action, before_json, after_json, username, timestamp) VALUES ('print_job', ?, ?, ?, ?, 'test', ?)");
  insJob.run('a-rel', 'pending', 'agent-a', 0, 1, null, '2026-12-15 08:00:00');
  insAudit.run('a-rel', 'REPRINT',
    JSON.stringify({ status: 'queued', agent_id: 'agent-a', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-15 09:00:00', unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-15 09:00:00' }),
    JSON.stringify({ delivered: false, status: 'pending', agentId: 'agent-a', attempt: 1, reassigned: false, unconfirmed_dispatch: true, previous_dispatched_at: '2026-12-15 09:00:00' }),
    '2026-12-15 09:05:00');
  insJob.run('a-settled', 'pending', 'agent-x', 0, 1, null, '2026-12-15 08:00:00');
  insAudit.run('a-settled', 'REPRINT',
    JSON.stringify({ status: 'queued', agent_id: 'agent-x', dispatched: 1, dispatch_attempt: 1, dispatched_at: '2026-12-15 08:00:00', unconfirmed_dispatch: 1, last_dispatched_at: '2026-12-15 08:00:00' }),
    JSON.stringify({ delivered: false, status: 'pending', agentId: 'agent-x', attempt: 1, unconfirmed_dispatch: false, previous_dispatched_at: '2026-12-15 08:00:00' }),
    '2026-12-15 08:05:00');
  insJob.run('a-closed', 'completed', 'agent-c', 1, 1, '2026-12-15 07:00:00', '2026-12-15 07:00:00');
  insJob.run('a-live', 'queued', 'agent-l', 1, 1, '2026-12-15 06:00:00', '2026-12-15 06:00:00');
  insJob.run('a-never', 'pending', null, 0, 0, null, '2026-12-15 05:00:00');
  insJob.run('a-unk', 'pending', 'agent-u', 0, 1, null, '2026-12-15 04:00:00');
  db.close();

  const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const hashBefore = sha(dbPath);
  const scriptPath = fileURLToPath(new URL('../../scripts/print-dispatch-audit.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [scriptPath, '--db', dbPath], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.counts.total, 6);
  assert.equal(parsed.counts.reliable_unconfirmed, 1);
  assert.equal(parsed.counts.settled, 1);
  assert.equal(parsed.counts.closed, 1);
  assert.equal(parsed.counts.live_queued, 1);
  assert.equal(parsed.counts.never_dispatched, 1);
  assert.equal(parsed.counts.unknown, 1);
  assert.deepEqual(parsed.groups.reliable.map(it => it.jobId), ['a-rel']);
  assert.deepEqual(parsed.groups.reliable[0].derived, { at: '2026-12-15 09:00:00', agentId: 'agent-a', attempt: 1, stationKnown: true, timeKnown: true, attemptKnown: true });
  assert.deepEqual(parsed.groups.settled.map(it => it.jobId), ['a-settled']);
  assert.deepEqual(parsed.groups.closed.map(it => it.jobId), ['a-closed']);
  assert.deepEqual(parsed.groups.live_queued.map(it => it.jobId), ['a-live']);
  assert.deepEqual(parsed.groups.never_dispatched.map(it => it.jobId), ['a-never']);
  assert.deepEqual(parsed.groups.unknown.map(it => it.jobId), ['a-unk']);
  assert.equal(sha(dbPath), hashBefore, '只读脚本不得修改数据库文件（哈希必须不变）');

  const envNoPath = { ...process.env };
  delete envNoPath.PLB_DB_PATH;
  const noArg = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8', env: envNoPath });
  assert.equal(noArg.status, 2, '未指定数据库路径必须退出 2');
  // 默认拒绝生产库（在打开文件前拒绝，不会读写生产库）
  const prodPath = path.resolve(path.dirname(scriptPath), '../server/data/resourcetrack.db');
  const prod = spawnSync(process.execPath, [scriptPath, '--db', prodPath], { encoding: 'utf8', env: envNoPath });
  assert.equal(prod.status, 3, '默认必须拒绝直接检查生产数据库');
  assert.match(prod.stderr, /生产数据库/);
});
