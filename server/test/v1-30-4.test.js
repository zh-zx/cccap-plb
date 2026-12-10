// v1.30.4（第三批 C1+C2）：
// C1 reprint 审计事务化 + audit.js 不吞错：
//   ① 旁路审计（无 handle）失败落盘 audit-failures.log，业务不阻断、留痕可恢复；
//   ② reprint 状态改写与 REPRINT 审计同事务——审计失败整笔回滚，任务保持原状（不再「改成功但无留痕」）；
//   ③ 改派/补打的派发结果单独补 REPRINT_DISPATCH 审计（事务已提交后写，失败走①的旁路文件）。
// C2 PATCH/批量改状态审计 before/after 补 status_date——停保守卫要核对状态时钟与停保事件的先后。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// ---------- 共用骨架（与 v1-29-2 / v1-30-3 同构）：printAgents 必须先于路由注册 ----------
async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-v1304-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  const { clearSettingsCache } = await import('../src/db/settings.js');
  const Fastify = (await import('fastify')).default;
  const cors = (await import('@fastify/cors')).default;
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = Fastify();
  await app.register(cors, { origin: true });
  app.printAgents = new Map();
  await app.register(async (f) => {
    await f.register(authRoutes); await f.register(labelRoutes); await f.register(isoRoutes); await f.register(printRoutes);
  });
  await app.ready();
  const { makeUserAndToken } = await import('./helpers.js');
  const tok = await makeUserAndToken(app, { username: 'adm_v1304', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const conn = await import('../src/db/connection.js');
  conn.run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?,?)', ['print.agent_token', 'v1304-agent-token']);
  clearSettingsCache();
  const { localTodayISO } = await import('../src/services/todos.js');
  return { dir, app, H, run: conn.run, get: conn.get, exec: conn.exec, runMigrations, today: localTodayISO() };
}

// 直插 print_job（绕开派发流程，精确控制状态机各段）
const insertJob = (run, id, extra = {}) => {
  const { status = 'pending', agent_id = null, dispatched = 0, dispatched_at = null, printer_name = 'HP LaserJet', attempt = 0 } = extra;
  run("INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,copies,dispatch_attempt,created_at,dispatched_at) VALUES (?,?,'tpl','[]',?,'<html/>',?,'driver','html',?,'culture','[]',1,?,datetime('now'),?)",
    [id, status, printer_name, agent_id, dispatched, attempt, dispatched_at]);
};

test('v1.30.4 C1①：旁路审计失败落盘 audit-failures.log，业务不阻断、表恢复后照常写入', async () => {
  const { dir, app, H, run, get, exec, runMigrations } = await setup();
  const HA = { authorization: H.authorization }; // 无 body 的 POST 不能带 content-type: application/json
  insertJob(run, 'c1-dl-1', { status: 'pending' });
  exec('DROP TABLE audit_log');
  const r = await app.inject({ method: 'POST', url: '/api/print/c1-dl-1/cancel', headers: HA });
  assert.equal(r.statusCode, 200, `旁路审计失败不阻断已提交的业务（取消已生效）: ${JSON.stringify(r.body)}`);
  assert.equal(get("SELECT status FROM print_job WHERE id='c1-dl-1'").status, 'cancelled');
  const logPath = path.join(dir, 'audit-failures.log');
  assert.ok(fs.existsSync(logPath), '审计失败必须落盘 audit-failures.log（不再悄悄丢）');
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const last = lines.at(-1);
  assert.equal(last.table_name, 'print_job');
  assert.equal(last.record_id, 'c1-dl-1');
  assert.equal(last.action, 'CANCEL');
  assert.match(last.error, /audit_log/);
  // 重建表后（runMigrations 幂等建表）审计恢复直接写入
  runMigrations();
  insertJob(run, 'c1-dl-2', { status: 'pending' });
  const r2 = await app.inject({ method: 'POST', url: '/api/print/c1-dl-2/cancel', headers: HA });
  assert.equal(r2.statusCode, 200);
  assert.ok(get("SELECT after_json FROM audit_log WHERE record_id='c1-dl-2' AND action='CANCEL'"), '表恢复后审计照常写入');
  await app.close();
});

test('v1.30.4 C1②：reprint 状态改写与 REPRINT 审计同事务——审计失败整笔回滚', async () => {
  const { dir, app, H, run, get, exec, runMigrations } = await setup();
  // 未决派发（queued+dispatched=1）+ 原代理离线 → needsReassign 路径；unconfirmed_dispatch 如实带回
  insertJob(run, 'c1-tx-1', { status: 'queued', agent_id: 'agent-X', dispatched: 1, dispatched_at: '2026-12-10T00:00:00.000Z' });
  exec('DROP TABLE audit_log');
  const r = await app.inject({ method: 'POST', url: '/api/print/c1-tx-1/reprint', headers: H, payload: {} });
  assert.equal(r.statusCode, 500, '事务内审计写失败必须让请求失败（整笔回滚）');
  const row = get('SELECT status, dispatched, agent_id, dispatched_at, dispatch_attempt FROM print_job WHERE id=?', ['c1-tx-1']);
  assert.equal(row.status, 'queued', '任务必须保持原状，不得出现「改回 pending 却无留痕」');
  assert.equal(row.dispatched, 1);
  assert.equal(row.agent_id, 'agent-X');
  assert.equal(row.dispatched_at, '2026-12-10T00:00:00.000Z');
  assert.equal(row.dispatch_attempt, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'audit-failures.log')), '事务内审计走 handle 分支，失败应抛出回滚而不是旁路落盘');
  runMigrations();
  const r2 = await app.inject({ method: 'POST', url: '/api/print/c1-tx-1/reprint', headers: H, payload: {} });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().needs_reassign, true);
  const aud = get("SELECT before_json, after_json FROM audit_log WHERE table_name='print_job' AND record_id='c1-tx-1' AND action='REPRINT'");
  const before = JSON.parse(aud.before_json);
  const after = JSON.parse(aud.after_json);
  assert.equal(before.status, 'queued');
  assert.equal(before.dispatched, 1);
  assert.equal(before.dispatched_at, '2026-12-10T00:00:00.000Z');
  assert.equal(after.status, 'pending');
  assert.equal(after.needsReassign, true);
  assert.equal(after.unconfirmed_dispatch, true, '未决派发下补打，审计必须带出「上次派发未回执」');
  assert.equal(after.previous_dispatched_at, '2026-12-10T00:00:00.000Z');
  assert.equal(get("SELECT status, dispatched FROM print_job WHERE id='c1-tx-1'").status, 'pending');
  assert.equal(get("SELECT dispatched FROM print_job WHERE id='c1-tx-1'").dispatched, 0);
  await app.close();
});

test('v1.30.4 C1③：改派派发结果补 REPRINT_DISPATCH 审计（delivered/reassigned/attempt）', async () => {
  const { app, H, run, get } = await setup();
  const sent = [];
  const meta = (agentId, printers) => ({
    agentId, name: agentId, printers, transports: ['driver'], bartenderTemplates: [], alive: true, configApi: 2,
    socket: { readyState: 1, send: (m) => sent.push({ agentId, msg: JSON.parse(m) }) },
  });
  app.printAgents.set('agent-B', meta('agent-B', [{ id: 'HP LaserJet', name: 'HP LaserJet' }]));
  // 原代理 agent-A 未注册（离线），显式改派到在线 agent-B（拍板⑧路径）
  insertJob(run, 'c1-rd-1', { status: 'pending', agent_id: 'agent-A', printer_name: 'HP LaserJet' });
  const r = await app.inject({ method: 'POST', url: '/api/print/c1-rd-1/reprint', headers: H, payload: { agentId: 'agent-B' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().delivered, true);
  assert.equal(r.json().reassigned, true);
  assert.equal(r.json().agentId, 'agent-B');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msg.jobId, 'c1-rd-1');
  assert.equal(sent[0].msg.attempt, 1);
  const row = get('SELECT status, agent_id, dispatched, dispatch_attempt FROM print_job WHERE id=?', ['c1-rd-1']);
  assert.equal(row.status, 'queued');
  assert.equal(row.dispatched, 1);
  assert.equal(row.agent_id, 'agent-B');
  assert.equal(row.dispatch_attempt, 1);
  // REPRINT 在状态重置时落库（还没派发，delivered/reassigned 为否），派发结果在 REPRINT_DISPATCH
  const rp = JSON.parse(get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='c1-rd-1' AND action='REPRINT'").after_json);
  assert.equal(rp.delivered, false);
  assert.equal(rp.agentId, 'agent-B');
  assert.equal(rp.reassigned, false);
  assert.equal(rp.requested_agent_id, 'agent-B');
  assert.equal(rp.unconfirmed_dispatch, false);
  const rd = JSON.parse(get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='c1-rd-1' AND action='REPRINT_DISPATCH'").after_json);
  assert.equal(rd.delivered, true);
  assert.equal(rd.reassigned, true);
  assert.equal(rd.agentId, 'agent-B');
  assert.equal(rd.attempt, 1);
  assert.equal(rd.status, 'queued');
  await app.close();
});

test('v1.30.4 C2①：PATCH 改状态审计带 status_date 前后值；同状态不重置时钟', async () => {
  const { app, H, get, today } = await setup();
  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'C2-P1', last_activation_date: '2026-12-01' } })).json();
  // 新建默认在保，status_date = 最近活化日期 2026-12-01
  const r = await app.inject({ method: 'PATCH', url: `/api/isolates/${a.id}`, headers: H, payload: { status: '失活' } });
  assert.equal(r.statusCode, 200);
  const upd = get("SELECT before_json, after_json FROM audit_log WHERE table_name='isolate' AND record_id=? AND action='UPDATE' ORDER BY rowid DESC LIMIT 1", [a.id]);
  const b = JSON.parse(upd.before_json);
  const aft = JSON.parse(upd.after_json);
  assert.equal(b.status, '在保');
  assert.equal(b.status_date, '2026-12-01', '审计 before 必须还原「改状态前状态时钟是什么」');
  assert.equal(aft.status, '失活');
  assert.equal(aft.status_date, today);
  assert.equal(get('SELECT status_date FROM isolate WHERE id=?', [a.id]).status_date, today);
  // 同状态再提交：时钟不重置，审计前后 status_date 一致
  const r2 = await app.inject({ method: 'PATCH', url: `/api/isolates/${a.id}`, headers: H, payload: { status: '失活' } });
  assert.equal(r2.statusCode, 200);
  const upd2 = get("SELECT before_json, after_json FROM audit_log WHERE table_name='isolate' AND record_id=? AND action='UPDATE' ORDER BY rowid DESC LIMIT 1", [a.id]);
  assert.equal(JSON.parse(upd2.before_json).status_date, today);
  assert.equal(JSON.parse(upd2.after_json).status_date, today);
  assert.equal(get('SELECT status_date FROM isolate WHERE id=?', [a.id]).status_date, today);
  await app.close();
});

test('v1.30.4 C2②：批量改状态逐行带 status_date（混合批：改到的行记今天，没改到的行如实记录原值）', async () => {
  const { app, H, run, get, today } = await setup();
  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'C2-B1', last_activation_date: '2026-12-01' } })).json();
  const c = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'C2-B3', last_activation_date: '2026-12-03' } })).json();
  run("UPDATE isolate SET status='丢失', status_date='2026-11-20', note='old-note' WHERE id=?", [c.id]);
  // a：在保→丢失（时钟重置为今天）；c：已是丢失不动时钟，但 note 变化仍记入审计
  const r = await app.inject({ method: 'POST', url: '/api/isolates/batch', headers: H, payload: { ids: [a.id, c.id], patch: { status: '丢失', note: 'batch-c2' } } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().updated, 2);
  const bat = get("SELECT before_json, after_json FROM audit_log WHERE table_name='isolate' AND action='BATCH_UPDATE' ORDER BY rowid DESC LIMIT 1");
  const rows = JSON.parse(bat.after_json).rows;
  const ra = rows.find(x => x.id === a.id);
  const rc = rows.find(x => x.id === c.id);
  assert.equal(ra.before.status, '在保');
  assert.equal(ra.before.status_date, '2026-12-01');
  assert.equal(ra.after.status_date, today);
  assert.equal(rc.before.status_date, '2026-11-20');
  assert.equal(rc.after.status_date, '2026-11-20', '未改状态的行，审计如实记录原时钟值');
  assert.equal(rc.before.note, 'old-note');
  assert.equal(rc.after.note, 'batch-c2');
  assert.equal(get('SELECT status_date FROM isolate WHERE id=?', [a.id]).status_date, today);
  assert.equal(get('SELECT status_date FROM isolate WHERE id=?', [c.id]).status_date, '2026-11-20', '同状态行时钟不得被重置');
  await app.close();
});
