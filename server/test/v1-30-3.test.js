import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeUserAndToken } from './helpers.js';

// v1.30.3 第二批（B2+B3+B4，拍板⑤⑥⑧）专项测试。
// 不用 makeTestApp：与生产 index.js 同序——先建共享 printAgents，再注册路由。
async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-v1303-test-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb, run, get } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();

  const authRoutes = (await import('../src/routes/auth.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = Fastify();
  await app.register(cors, { origin: true });
  app.printAgents = new Map(); // 等价于 index.js 的 registerPrintAgentWs(root) 先建共享表
  await app.register(async (f) => {
    await f.register(authRoutes); // makeUserAndToken 走 /api/auth/login
    await f.register(printRoutes);
  });
  await app.ready();
  const ed = await makeUserAndToken(app, { username: 'ed', password: 'p', role: 'editor' });
  const H = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };

  // 代理回执鉴权（/api/print/update 用共享密钥）
  const { clearSettingsCache } = await import('../src/db/settings.js');
  run("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('print.agent_token', ?)", ['v1303-token']);
  clearSettingsCache();
  const AGENT_H = { authorization: 'Bearer v1303-token', 'content-type': 'application/json' };

  const sent = [];
  // configApi 语义（拍板⑤）：>=2 = 当前版本代理（递增 attempt、回执必须带 attempt）；
  // <2 / 未上报 = 旧代理（派发不改编号、无 attempt 回执放行）。rawTargets 形状 {id,address}。
  const makeMeta = (agentId, name, printers, configApi, rawTargets) => ({
    agentId, name, printers, rawTargets: rawTargets || [], transports: ['driver'], bartenderTemplates: [], alive: true,
    ...(configApi === undefined ? {} : { configApi }),
    socket: { readyState: 1, send(s) { sent.push({ agentId, msg: JSON.parse(String(s)) }); } },
  });

  const insertJob = (id, extra = {}) => {
    run(`INSERT INTO print_job (id, status, template_id, printer_name, html, agent_id, transport, render_kind,
          dispatched, dispatch_attempt, kind, copies, data_json, dispatched_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
      [id, extra.status ?? 'pending', 'tpl-x', extra.printer_name ?? 'HP LaserJet', extra.html ?? '<html/>',
        extra.agent_id ?? null, extra.transport ?? 'driver', extra.render_kind ?? 'html',
        extra.dispatched ?? 0, extra.dispatch_attempt ?? 0, extra.kind ?? 'culture', extra.copies ?? 1,
        extra.data_json ?? '[]', extra.dispatched_at ?? null]);
  };
  return { app, H, AGENT_H, sent, makeMeta, insertJob, run, get };
}

// ---------------------------------------------------------------------------
// B3（拍板⑤）：新旧代理混用时的派发编号与回执对照
// ---------------------------------------------------------------------------

test('B3(a) 派发侧：新代理（configApi=2）递增 attempt，旧代理（configApi=1）保持不变', async () => {
  const { app, makeMeta, insertJob, sent, get } = await setup();
  const newMeta = makeMeta('agent-new', '新代理', [{ id: 'HP LaserJet', name: 'HP LaserJet' }], 2);
  const oldMeta = makeMeta('agent-old', '旧代理', [{ id: 'HP LaserJet', name: 'HP LaserJet' }], 1);
  app.printAgents.set('agent-new', newMeta);
  app.printAgents.set('agent-old', oldMeta);
  const { dispatchJobToAgent } = await import('../src/routes/print.js');

  // 两个任务都预置 dispatch_attempt=3（模拟此前已派发过 3 次）
  insertJob('job-new', { agent_id: 'agent-new', dispatch_attempt: 3 });
  insertJob('job-old', { agent_id: 'agent-old', dispatch_attempt: 3 });

  const rNew = dispatchJobToAgent(get('SELECT * FROM print_job WHERE id=?', ['job-new']), newMeta);
  assert.equal(rNew.ok, true);
  const afterNew = get('SELECT * FROM print_job WHERE id=?', ['job-new']);
  assert.equal(afterNew.status, 'queued');
  assert.equal(afterNew.dispatched, 1);
  assert.equal(afterNew.dispatch_attempt, 4); // 新代理：每次派发递增
  const msgNew = sent.filter(m => m.agentId === 'agent-new').pop();
  assert.equal(msgNew.msg.attempt, 4); // 消息原样带回递增后的编号

  const rOld = dispatchJobToAgent(get('SELECT * FROM print_job WHERE id=?', ['job-old']), oldMeta);
  assert.equal(rOld.ok, true);
  const afterOld = get('SELECT * FROM print_job WHERE id=?', ['job-old']);
  assert.equal(afterOld.status, 'queued');
  assert.equal(afterOld.dispatched, 1);
  assert.equal(afterOld.dispatch_attempt, 3); // 旧代理：编号不变，其无 attempt 回执才对得上
  const msgOld = sent.filter(m => m.agentId === 'agent-old').pop();
  assert.equal(msgOld.msg.attempt, 3);
});

test('B3(b) 回执侧：无 attempt 回执——新代理在线拒 409；旧代理 / 离线未知代理放行结单', async () => {
  const { app, AGENT_H, makeMeta, insertJob, get } = await setup();
  app.printAgents.set('agent-new', makeMeta('agent-new', '新代理', [], 2));
  app.printAgents.set('agent-old', makeMeta('agent-old', '旧代理', [], 1));
  // agent-gone 故意不注册进 printAgents = 离线/未知代理

  // 三个任务都处于「已派发待回执」且编号 >1（闸门只在编号>1 时介入）
  insertJob('job-new-miss', { status: 'queued', dispatched: 1, dispatch_attempt: 2, agent_id: 'agent-new' });
  insertJob('job-old-ok', { status: 'queued', dispatched: 1, dispatch_attempt: 2, agent_id: 'agent-old' });
  insertJob('job-gone-ok', { status: 'queued', dispatched: 1, dispatch_attempt: 2, agent_id: 'agent-gone' });

  // 新代理在线且回执缺 attempt → 409（无法确认对应哪次派发），任务保持 queued
  const miss = await app.inject({
    method: 'POST', url: '/api/print/update', headers: AGENT_H,
    payload: { jobId: 'job-new-miss', status: 'completed', agentId: 'agent-new' },
  });
  assert.equal(miss.statusCode, 409);
  assert.match(miss.json().error, /升级打印代理/);
  assert.equal(get("SELECT status FROM print_job WHERE id='job-new-miss'").status, 'queued');

  // 旧代理在线 → 放行结单（B3 不给旧代理递增编号，无 attempt 回执天然对应最近一次派发）
  const okOld = await app.inject({
    method: 'POST', url: '/api/print/update', headers: AGENT_H,
    payload: { jobId: 'job-old-ok', status: 'completed', agentId: 'agent-old' },
  });
  assert.equal(okOld.statusCode, 200);
  assert.equal(get("SELECT status FROM print_job WHERE id='job-old-ok'").status, 'completed');

  // 离线/未知代理的迟到回执 → 放行结单（发送代理不可考时不硬卡）
  const okGone = await app.inject({
    method: 'POST', url: '/api/print/update', headers: AGENT_H,
    payload: { jobId: 'job-gone-ok', status: 'completed', agentId: 'agent-gone' },
  });
  assert.equal(okGone.statusCode, 200);
  assert.equal(get("SELECT status FROM print_job WHERE id='job-gone-ok'").status, 'completed');

  // 对照：新代理带上正确 attempt → 正常结单（v1.29.2 既有语义保持）
  insertJob('job-new-hit', { status: 'queued', dispatched: 1, dispatch_attempt: 2, agent_id: 'agent-new' });
  const hit = await app.inject({
    method: 'POST', url: '/api/print/update', headers: AGENT_H,
    payload: { jobId: 'job-new-hit', status: 'completed', agentId: 'agent-new', attempt: 2 },
  });
  assert.equal(hit.statusCode, 200);
  assert.equal(get("SELECT status FROM print_job WHERE id='job-new-hit'").status, 'completed');
});

// ---------------------------------------------------------------------------
// B4（拍板⑥）：agentPrinterList 只认实时上报 + 档案未就绪的精确拒绝
// ---------------------------------------------------------------------------

test('B4(a/b) resolveJobPrinter：实时命中放行；档案有但实时未上报 → not_ready 拒绝；实时空 → 尚未上报；档案也没有 → 没有打印机', async () => {
  const { makeMeta } = await setup();
  const { resolveJobPrinter, syncDiscoveredPrinters } = await import('../src/routes/print.js');

  // 档案：agent-1 名下两台 Zebra（ZT230 有 raw_target，ZD421 无）
  syncDiscoveredPrinters('agent-1', [
    { id: 'Zebra ZT230', name: 'Zebra ZT230', description: 'ZDesigner ZT230-203dpi ZPL' },
    { id: 'Zebra ZD421', name: 'Zebra ZD421', description: 'ZDesigner ZD421' },
  ], [{ id: 'Zebra ZT230', address: '192.168.1.50:9100' }]);

  const job = (transport, printer) => ({ transport, printer_name: printer });

  // ① 实时清单命中 → 放行；raw 任务下发原名
  const hitRaw = resolveJobPrinter(job('zpl', 'Zebra ZT230'),
    makeMeta('agent-1', '代理A', [{ id: 'Zebra ZT230', name: 'Zebra ZT230' }], 2));
  assert.equal(hitRaw.ok, true);
  assert.equal(hitRaw.printerId, 'Zebra ZT230');

  // ② driver 任务大小写不敏感命中
  const hitDrv = resolveJobPrinter(job('driver', 'Zebra ZT230'),
    makeMeta('agent-1', '代理A', [{ id: 'zebra zt230', name: 'Zebra ZT230 (副本)' }], 2));
  assert.equal(hitDrv.ok, true);

  // ③ 档案有、实时清单非空但没有它 → not_ready（换机/驱动未就绪，正是 P1-09A 要封死的幽灵放行）
  const notReady = resolveJobPrinter(job('driver', 'Zebra ZD421'),
    makeMeta('agent-1', '代理A', [{ id: 'HP LaserJet', name: 'HP LaserJet' }], 2));
  assert.equal(notReady.ok, false);
  assert.equal(notReady.not_ready, true);
  assert.match(notReady.error, /实时清单未上报/);
  assert.match(notReady.error, /请稍后重试/);

  // ④ raw 任务同样被 not_ready 拦下（档案里 ZT230 有直发地址但代理实时没上报）
  const notReadyRaw = resolveJobPrinter(job('zpl', 'Zebra ZT230'),
    makeMeta('agent-1', '代理A', [{ id: 'HP LaserJet', name: 'HP LaserJet' }], 2));
  assert.equal(notReadyRaw.ok, false);
  assert.equal(notReadyRaw.not_ready, true);

  // ⑤ 实时空 → 「尚未上报任何打印机」（不走档案比对，not_ready 不适用）
  const empty = resolveJobPrinter(job('driver', 'Zebra ZT230'), makeMeta('agent-1', '代理A', [], 2));
  assert.equal(empty.ok, false);
  assert.match(empty.error, /尚未上报任何打印机/);
  assert.equal(empty.not_ready, undefined);

  // ⑥ 档案也没有 → 原「没有打印机」报错（提示 aliases 映射）
  const ghost = resolveJobPrinter(job('driver', 'Ghost Printer'),
    makeMeta('agent-1', '代理A', [{ id: 'HP LaserJet', name: 'HP LaserJet' }], 2));
  assert.equal(ghost.ok, false);
  assert.match(ghost.error, /没有打印机/);
  assert.match(ghost.error, /printer_aliases/);
  assert.equal(ghost.not_ready, undefined);

  // ⑦ rawTargets（{id,address} 形状）属于实时源：driver 与 raw 都可命中
  const viaRawTargets = resolveJobPrinter(job('tspl', 'TSC TE200'),
    makeMeta('agent-1', '代理A', [], 2, [{ id: 'TSC TE200', address: '192.168.1.60:9100' }]));
  assert.equal(viaRawTargets.ok, true);
  assert.equal(viaRawTargets.printerId, 'TSC TE200');
  const drvViaRawTargets = resolveJobPrinter(job('driver', 'TSC TE200'),
    makeMeta('agent-1', '代理A', [], 2, [{ id: 'TSC TE200', address: '192.168.1.60:9100' }]));
  assert.equal(drvViaRawTargets.ok, true);

  // ⑧ 空 printer_name = 走系统默认，保持旧行为不限制
  const noWant = resolveJobPrinter(job('driver', ''), makeMeta('agent-1', '代理A', [], 2));
  assert.deepEqual(noWant, { ok: true, printerId: '' });
});

// ---------------------------------------------------------------------------
// B4(c)/P2-09：syncRawTargets——ack 路径把实时直发目标同步进档案 raw_target
// ---------------------------------------------------------------------------

test('B4(c) syncRawTargets：只更新已建档行（空地址如实写空串），未建档跳过，同值不写', async () => {
  const { get } = await setup();
  const { syncDiscoveredPrinters, syncRawTargets } = await import('../src/routes/print.js');

  // 建档：P1 raw=a1、P2 raw=a2、P3 无直发目标（raw_target=NULL）
  syncDiscoveredPrinters('agent-1', [
    { id: 'P1', name: 'P1' }, { id: 'P2', name: 'P2' }, { id: 'P3', name: 'P3' },
  ], [{ id: 'P1', address: 'a1' }, { id: 'P2', address: 'a2' }]);

  // P1 改地址；P2 目标被撤销（如实写空串）；P3 地址从 NULL→'p3-new'（闸门从此放行直发）；
  // Ghost 未建档 → 跳过（不为它凭空建档）
  const n = syncRawTargets('agent-1', [
    { id: 'P1', address: 'a1-new' }, { id: 'P2', address: '' }, { id: 'P3', address: 'p3-new' }, { id: 'Ghost', address: 'x' },
  ]);
  assert.equal(n, 3);
  assert.equal(get("SELECT raw_target FROM print_printer WHERE agent_id='agent-1' AND printer_name='P1'").raw_target, 'a1-new');
  assert.equal(get("SELECT raw_target FROM print_printer WHERE agent_id='agent-1' AND printer_name='P2'").raw_target, '');
  assert.equal(get("SELECT raw_target FROM print_printer WHERE agent_id='agent-1' AND printer_name='P3'").raw_target, 'p3-new');

  // 同值重放 → 0 改动；目标清单为空 → 0；只有未建档目标 → 0
  assert.equal(syncRawTargets('agent-1', [{ id: 'P1', address: 'a1-new' }]), 0);
  assert.equal(syncRawTargets('agent-1', []), 0);
  assert.equal(syncRawTargets('agent-1', [{ id: 'Ghost2', address: 'y' }]), 0);

  // 只动本代理的档案，其他代理同名打印机不受影响
  syncDiscoveredPrinters('agent-2', [{ id: 'P1', name: 'P1' }], [{ id: 'P1', address: 'other' }]);
  assert.equal(syncRawTargets('agent-1', [{ id: 'P1', address: 'zzz' }]), 1);
  assert.equal(get("SELECT raw_target FROM print_printer WHERE agent_id='agent-2' AND printer_name='P1'").raw_target, 'other');
});

// ---------------------------------------------------------------------------
// B2（拍板⑧）：needs_reassign 响应如实带「上次派发未收到回执」信息
// ---------------------------------------------------------------------------

test('B2 原代理离线的未决任务补打 → needs_reassign=true 且 unconfirmed_dispatch/dispatched_at 如实带回，任务回 pending 保留代理锁', async () => {
  const { app, H, insertJob, get } = await setup();
  // agent-off 未注册（离线）；任务已派发未回执（outstanding）
  insertJob('job-b2', {
    status: 'queued', dispatched: 1, dispatch_attempt: 2, agent_id: 'agent-off',
    dispatched_at: '2026-12-10 08:00:00',
  });

  const r = await app.inject({ method: 'POST', url: '/api/print/job-b2/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.equal(body.needs_reassign, true);
  assert.equal(body.delivered, false);
  assert.equal(body.unconfirmed_dispatch, true);  // 拍板⑧：出纸状态未知，前端强制确认
  assert.equal(body.dispatched_at, '2026-12-10 08:00:00');
  assert.equal(body.status, 'pending');
  assert.equal(body.agentId, 'agent-off');        // 保留原代理锁（重连后自动补发）
  assert.equal(body.attempt, 2);
  const after = get('SELECT * FROM print_job WHERE id=?', ['job-b2']);
  assert.equal(after.status, 'pending');
  assert.equal(after.dispatched, 0);
  assert.equal(after.agent_id, 'agent-off');

  // 对照：非未决任务（pending / dispatched=0）补打 → unconfirmed_dispatch=false
  insertJob('job-b2-clean', { status: 'pending', dispatched: 0, dispatch_attempt: 1, agent_id: 'agent-off' });
  const r2 = await app.inject({ method: 'POST', url: '/api/print/job-b2-clean/reprint', headers: H, payload: {} });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().unconfirmed_dispatch, false);
  assert.equal(r2.json().needs_reassign, true);
});
