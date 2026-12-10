import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// v1.29.2 审计整改进展回归：
// - 日期归一化与非法日期 400；
// - 补录守卫的三种漏网（扫码 return_date 事件、补录管不占孔/不推时钟、混合/非法历史日期）；
// - 打印派发幂等（attempt、先占归属再发送、迟到回执、改派约束、发送失败回滚、打印机能力闸门）；
// - 审计 before 值与批量实际命中行；
// - 冻存盒 ids 精确查询（打印中心预填不被前 200 条截断）。

test('v1.29.2 日期归一化：斜杠/紧凑写法统一入库；非法日期全入口 400', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_date', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get } = await import('../src/db/connection.js');

  // 斜杠写法在入口归一化：日期列与 status_date 都必须是标准 YYYY-MM-DD
  const ok = await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'DT-01', last_activation_date: '2026/1/5' } });
  assert.equal(ok.statusCode, 200);
  const row = get('SELECT last_activation_date, status_date FROM isolate WHERE id=?', [ok.json().id]);
  assert.equal(row.last_activation_date, '2026-01-05');
  assert.equal(row.status_date, '2026-01-05');

  // 非法日期（不存在的日历日 / 乱码 / 越界月）一律 400，绝不落库
  assert.equal((await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'DT-02', last_activation_date: '2026-02-31' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/isolates/${ok.json().id}`, headers: H,
    payload: { last_activation_date: '2026-02-30' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/api/isolates/${ok.json().id}/tubes`, headers: H,
    payload: { filled_date: '2026/13/01', medium: 'water' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/api/isolates/${ok.json().id}/subcultures`, headers: H,
    payload: { return_date: 'not-a-date', kind: 'tube', result: '成功' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2026-13-01', isolate_ids: [ok.json().id] } })).statusCode, 400);

  // 紧凑写法（YYYYMMDD）与点号写法正常归一
  const tube = await app.inject({ method: 'POST', url: `/api/isolates/${ok.json().id}/tubes`, headers: H,
    payload: { filled_date: '20260701', medium: 'water' } });
  assert.equal(tube.statusCode, 200);
  assert.equal(get('SELECT filled_date FROM tube WHERE id=?', [tube.json().id]).filled_date, '2026-07-01');
  const sub = await app.inject({ method: 'POST', url: `/api/isolates/${ok.json().id}/subcultures`, headers: H,
    payload: { activation_date: '2026.3.9', kind: 'plate', result: '成功' } });
  assert.equal(sub.statusCode, 200);
  assert.equal(get('SELECT activation_date FROM subculture_event WHERE id=?', [sub.json().id]).activation_date, '2026-03-09');

  // 批量补录同样归一
  const wr = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2026/12/07', isolate_ids: [ok.json().id] } });
  assert.equal(wr.statusCode, 200);
  assert.equal(get('SELECT op_date FROM work_record WHERE id=?', [wr.json().id]).op_date, '2026-12-07');
  assert.equal(get('SELECT activation_date FROM subculture_event WHERE work_record_id=?', [wr.json().id]).activation_date, '2026-12-07');
  await app.close();
});

test('v1.29.2 审计①：扫码转管事件只有 return_date，也必须对停保守卫可见', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(locRoutes); await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_scan', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get, all } = await import('../src/db/connection.js');

  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'SC-01', last_activation_date: '2026-11-01' } })).json();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '冰箱SC' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', parent_id: dev.id, name: 'SC盒', meta: { rows: 1, cols: 1 } } })).json();
  const slot = get("SELECT id FROM storage_node WHERE parent_id=? AND kind='slot'", [box.id]);
  const tube = (await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: H,
    payload: { medium: 'water', filled_date: '2026-11-01', storage_node_id: slot.id } })).json();

  // 扫码转管：只有 return_date，activation_date 为空；该事件已生效并把时钟推进到 12-05
  const scan = await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: H,
    payload: { return_date: '2026-12-05', kind: 'tube', result: '成功' } });
  assert.equal(scan.statusCode, 200);
  const ev = get('SELECT activation_date, return_date, applied FROM subculture_event WHERE id=?', [scan.json().id]);
  assert.equal(ev.activation_date, null);
  assert.equal(ev.return_date, '2026-12-05');
  assert.equal(ev.applied, 1);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso.id]).last_activation_date, '2026-12-05');

  // 补录 11-20 的停保：早于 12-05 的扫码转管，只能写历史
  const back = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', op_date: '2026-11-20', isolate_ids: [iso.id], discard_status: '丢失' } });
  assert.equal(back.statusCode, 200);
  assert.equal(back.json().discardSkipped, 1);
  assert.equal(back.json().tubesReleased, 0, '旧账停保不得移出当前在存管');
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [iso.id]).status, '在保');
  assert.equal(get('SELECT status FROM tube WHERE id=?', [tube.id]).status, '在存');
  const hist = all("SELECT applied FROM subculture_event WHERE isolate_id=? AND kind='discard'", [iso.id]);
  assert.deepEqual(hist.map(r => r.applied), [0], '被跳过的停保必须记 applied=0 历史');

  // 严格晚于 12-05 的停保正常生效
  const later = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', op_date: '2026-12-10', isolate_ids: [iso.id], discard_status: '丢失' } });
  assert.equal(later.json().discardSkipped, 0);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [iso.id]).status, '丢失');
  await app.close();
});

test('v1.29.2 审计②：补录太早的装管/传代不占孔、不推时钟、不改状态', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(locRoutes); await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_hist', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get, all } = await import('../src/db/connection.js');

  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '冰箱H' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', parent_id: dev.id, name: 'H盒', meta: { rows: 1, cols: 2 } } })).json();
  const slots = all("SELECT id, name FROM storage_node WHERE parent_id=? AND kind='slot' ORDER BY name", [box.id]);
  assert.equal(slots.length, 2);

  async function newIso(no) {
    return (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
      payload: { isolate_no: no, last_activation_date: '2026-11-01' } })).json();
  }
  async function discard(id, date) {
    const r = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
      payload: { op_type: 'discard', op_date: date, isolate_ids: [id], discard_status: '丢失' } });
    assert.equal(r.statusCode, 200);
  }

  // 1) 单株装管补录 11-20（菌株 12-01 已丢失）：只留历史管，不占孔、不推时钟
  const a = await newIso('HS-01');
  await discard(a.id, '2026-12-01');
  const backTube = await app.inject({ method: 'POST', url: `/api/isolates/${a.id}/tubes`, headers: H,
    payload: { medium: 'water', filled_date: '2026-11-20', storage_node_id: slots[0].id } });
  assert.equal(backTube.statusCode, 200);
  assert.equal(backTube.json().restoreSkipped, true);
  assert.equal(backTube.json().historyOnly, true);
  const tubeRow = get('SELECT status, storage_node_id FROM tube WHERE id=?', [backTube.json().id]);
  assert.equal(tubeRow.status, '移出');
  assert.equal(tubeRow.storage_node_id, null, '历史管不得占孔');
  const aRow = get('SELECT status, last_activation_date FROM isolate WHERE id=?', [a.id]);
  assert.equal(aRow.status, '丢失');
  assert.equal(aRow.last_activation_date, '2026-11-01', '历史补录不得推进时钟');

  // 孔位仍空：另一株在保菌可以正常占用同一孔
  const d = await newIso('HS-03');
  const realTube = await app.inject({ method: 'POST', url: `/api/isolates/${d.id}/tubes`, headers: H,
    payload: { medium: 'water', filled_date: '2026-12-02', storage_node_id: slots[0].id } });
  assert.equal(realTube.statusCode, 200, '历史管若占孔，这里会因孔位冲突 409');
  assert.equal(get('SELECT status FROM tube WHERE id=?', [realTube.json().id]).status, '在存');

  // 2) 传代带新管补录 11-21：同样只留历史（事件 applied=0、管移出无孔位）
  const b = await newIso('HS-02');
  await discard(b.id, '2026-12-01');
  const backSub = await app.inject({ method: 'POST', url: `/api/isolates/${b.id}/subcultures`, headers: H,
    payload: { activation_date: '2026-11-21', kind: 'tube', result: '成功', new_tube: { storage_node_id: slots[1].id, medium: 'water', filled_date: '2026-11-21' } } });
  assert.equal(backSub.statusCode, 200);
  assert.equal(backSub.json().restoreSkipped, true);
  assert.equal(backSub.json().historyOnly, true);
  const subTube = get('SELECT status, storage_node_id FROM tube WHERE id=?', [backSub.json().tubeId]);
  assert.equal(subTube.status, '移出');
  assert.equal(subTube.storage_node_id, null);
  assert.equal(get('SELECT applied FROM subculture_event WHERE id=?', [backSub.json().id]).applied, 0);
  const bRow = get('SELECT status, last_activation_date FROM isolate WHERE id=?', [b.id]);
  assert.equal(bRow.status, '丢失');
  assert.equal(bRow.last_activation_date, '2026-11-01');

  // 3) 严格晚于停保日的传代正常恢复并占孔
  const laterSub = await app.inject({ method: 'POST', url: `/api/isolates/${b.id}/subcultures`, headers: H,
    payload: { activation_date: '2026-12-03', kind: 'tube', result: '成功', new_tube: { storage_node_id: slots[1].id, medium: 'water', filled_date: '2026-12-03' } } });
  assert.equal(laterSub.statusCode, 200);
  assert.equal(laterSub.json().autoRestored, true);
  assert.equal(laterSub.json().historyOnly, false);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [b.id]).status, '在保');
  assert.equal(get('SELECT status FROM tube WHERE id=?', [laterSub.json().tubeId]).status, '在存');
  assert.equal(get('SELECT storage_node_id FROM tube WHERE id=?', [laterSub.json().tubeId]).storage_node_id, slots[1].id);
  await app.close();
});

test('v1.29.2 审计③：混合格式与非法历史日期按归一化后的业务日期比较，不误导状态守卫', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_mix', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { run, get } = await import('../src/db/connection.js');

  // 存量库：status_date 是标准格式，历史事件是斜杠格式（文本 MAX 会把 11-20 误当成更晚）
  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'MX-01', last_activation_date: '2026-11-01' } })).json();
  run("UPDATE isolate SET status='丢失', status_date='2026-11-30' WHERE id=?", [a.id]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,kind,applied) VALUES ('mx-ev-1',?,'tester','2026/11/20','成功','activate',1)", [a.id]);
  // 补录 11-25：文本比较会误判为「晚于 2026/11/20」而恢复；归一化后应判定早于 11-30 → 只留历史
  const back = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2026-11-25', isolate_ids: [a.id] } });
  assert.equal(back.statusCode, 200);
  assert.equal(back.json().statusRestoreSkipped, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [a.id]).status, '丢失');
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [a.id]).last_activation_date, '2026-11-01', '被跳过的补录不得改写时钟');

  // 存量 status_date 是斜杠格式：归一化后 12-01 严格晚于 11-30，应正常恢复
  const b = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'MX-02', last_activation_date: '2026-11-01' } })).json();
  run("UPDATE isolate SET status='丢失', status_date='2026/11/30' WHERE id=?", [b.id]);
  const legit = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2026-12-01', isolate_ids: [b.id] } });
  assert.equal(legit.json().statusRestored, 1, '文本比较会把 2026-12-01 判成早于 2026/11/30，归一化后必须恢复');
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [b.id]).status, '在保');

  // 非法历史日期（乱码）参与不了比较，也不会污染状态时钟
  const c = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'MX-03', last_activation_date: '2026-11-01' } })).json();
  run("UPDATE isolate SET status='丢失', status_date='2026-11-30' WHERE id=?", [c.id]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,kind,applied) VALUES ('mx-ev-2',?,'tester','乱码日期','成功','activate',1)", [c.id]);
  const back2 = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2026-11-29', isolate_ids: [c.id] } });
  assert.equal(back2.json().statusRestoreSkipped, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [c.id]).status, '丢失');
  assert.equal(get('SELECT status_date FROM isolate WHERE id=?', [c.id]).status_date, '2026-11-30');
  await app.close();
});

test('v1.29.2 审计⑧：PATCH 审计带 before/after 原值；批量审计记录实际命中行', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(isoRoutes); });
  const tok = await makeUserAndToken(app, { username: 'adm_audit', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get } = await import('../src/db/connection.js');

  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'AU-01' } })).json();
  const b = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'AU-02' } })).json();
  await app.inject({ method: 'PATCH', url: `/api/isolates/${a.id}`, headers: H, payload: { note: 'v1' } });
  await app.inject({ method: 'PATCH', url: `/api/isolates/${a.id}`, headers: H, payload: { note: 'v2' } });

  const upd = get("SELECT before_json, after_json FROM audit_log WHERE table_name='isolate' AND record_id=? AND action='UPDATE' ORDER BY rowid DESC LIMIT 1", [a.id]);
  assert.equal(JSON.parse(upd.before_json).note, 'v1', '审计必须记录修改前原值');
  assert.equal(JSON.parse(upd.after_json).note, 'v2');

  // 批量：请求里混入不存在的 id，审计只记实际命中行
  const batch = await app.inject({ method: 'POST', url: '/api/isolates/batch', headers: H,
    payload: { ids: [a.id, b.id, 'no-such-isolate'], patch: { note: 'batched' } } });
  assert.equal(batch.statusCode, 200);
  assert.equal(batch.json().updated, 2);
  const bat = get("SELECT before_json, after_json FROM audit_log WHERE table_name='isolate' AND action='BATCH_UPDATE' ORDER BY rowid DESC LIMIT 1");
  const before = JSON.parse(bat.before_json);
  const after = JSON.parse(bat.after_json);
  assert.equal(before.requestedIds.length, 3);
  assert.equal(after.updated, 2);
  assert.equal(after.rows.length, 2, '审计行数必须等于实际命中行，而不是请求 id 数');
  assert.deepEqual(after.rows.map(r => r.id).sort(), [a.id, b.id].sort());
  assert.ok(after.rows.every(r => r.after.note === 'batched'));
  assert.ok(after.rows.some(r => r.before.note === 'v2'), '批量审计同样要带每行修改前原值');
  await app.close();
});

test('v1.29.2 打印①：先占归属再发送、attempt 回执校验、改派约束、迟到回执拒绝', async () => {
  const Fastify = (await import('fastify')).default;
  const cors = (await import('@fastify/cors')).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-v1292-print-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  const { clearSettingsCache } = await import('../src/db/settings.js');
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const { redispatch } = await import('../src/routes/print.js');
  // 与生产 index.js 同序：先建共享 printAgents，再注册路由（makeTestApp 的路由子实例拿不到它）
  const app = Fastify();
  await app.register(cors, { origin: true });
  app.printAgents = new Map();
  await app.register(async (f) => {
    await f.register(authRoutes); await f.register(labelRoutes); await f.register(isoRoutes); await f.register(printRoutes);
  });
  await app.ready();
  const tok = await makeUserAndToken(app, { username: 'adm_v1292p', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { run, get } = await import('../src/db/connection.js');
  run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?,?)', ['print.agent_token', 'v1292-agent-token']);
  clearSettingsCache();
  const agentTok = { authorization: 'Bearer v1292-agent-token', 'content-type': 'application/json' };

  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'PRINT-1', country: 'CN', last_activation_date: '2026-11-01' } })).json();
  const preset = (await app.inject({ url: '/api/labels/templates', headers: H })).json().templates.find(t => t.type === 'culture');

  const sent = [];
  // v1.30.3（B3）：configApi=2 =「当前版本代理」语义——派发递增 attempt、回执必须带 attempt。
  // 旧代理（configApi 缺省/1）的兼容语义在 v1-30-3.test.js 单独覆盖。
  const meta = (agentId, printers, send) => ({
    agentId, name: agentId, printers, transports: ['driver'], bartenderTemplates: [], alive: true, configApi: 2,
    socket: { readyState: 1, send: send || ((m) => sent.push({ agentId, msg: JSON.parse(m) })) },
  });
  const printReq = (extra) => app.inject({
    method: 'POST', url: '/api/print', headers: H,
    payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], printerId: 'Zebra1', ...extra },
  });

  app.printAgents.set('agent-A', meta('agent-A', [{ id: 'Zebra1', name: 'Zebra1' }]));
  app.printAgents.set('agent-B', meta('agent-B', [{ id: 'Zebra1', name: 'Zebra1' }]));

  // 正常派发：消息带 attempt=1，DB 归属与派发编号落定
  const p1 = await printReq({ agentId: 'agent-A' });
  assert.equal(p1.statusCode, 200);
  assert.equal(p1.json().delivered, true);
  assert.equal(p1.json().dispatchError, undefined);
  const job1 = p1.json().jobId;
  let row = get('SELECT status, dispatched, agent_id, dispatch_attempt FROM print_job WHERE id=?', [job1]);
  assert.equal(row.status, 'queued');
  assert.equal(row.dispatched, 1);
  assert.equal(row.agent_id, 'agent-A');
  assert.equal(row.dispatch_attempt, 1);
  assert.equal(sent.at(-1).msg.attempt, 1);
  assert.equal(sent.at(-1).msg.printerId, 'Zebra1');

  // 回执 attempt 不匹配 → 409；匹配 → 200
  const badAttempt = await app.inject({ method: 'POST', url: '/api/print/update', headers: agentTok,
    payload: { jobId: job1, agentId: 'agent-A', attempt: 99, status: 'completed' } });
  assert.equal(badAttempt.statusCode, 409);
  assert.equal(get('SELECT status FROM print_job WHERE id=?', [job1]).status, 'queued');
  const okAttempt = await app.inject({ method: 'POST', url: '/api/print/update', headers: agentTok,
    payload: { jobId: job1, agentId: 'agent-A', attempt: 1, status: 'completed' } });
  assert.equal(okAttempt.statusCode, 200);
  assert.equal(get('SELECT status FROM print_job WHERE id=?', [job1]).status, 'completed');

  // 已派发未回执：不许补打、不许改派（原代理可能正在出纸）
  const p2 = await printReq({ agentId: 'agent-A' });
  const job2 = p2.json().jobId;
  const sentBefore = sent.length;
  const rj1 = await app.inject({ method: 'POST', url: `/api/print/${job2}/reprint`, headers: H, payload: {} });
  assert.equal(rj1.statusCode, 409, rj1.body);
  const reassignBusy = await app.inject({ method: 'POST', url: `/api/print/${job2}/reprint`, headers: H, payload: { agentId: 'agent-B' } });
  assert.equal(reassignBusy.statusCode, 409);
  assert.equal(sent.length, sentBefore, '未决派发期间绝不能再发一次');
  assert.equal(sent.filter(s => s.agentId === 'agent-B').length, 0);

  // 超期无回执（>2 分钟）：允许补打 → attempt 递增到 2；旧 attempt 回执与无 attempt 回执都被拒
  run("UPDATE print_job SET dispatched_at=datetime('now','-5 minutes') WHERE id=?", [job2]);
  const reprintStale = await app.inject({ method: 'POST', url: `/api/print/${job2}/reprint`, headers: H, payload: {} });
  assert.equal(reprintStale.statusCode, 200);
  assert.equal(reprintStale.json().delivered, true);
  assert.equal(reprintStale.json().attempt, 2);
  assert.equal(sent.at(-1).msg.attempt, 2);
  const late1 = await app.inject({ method: 'POST', url: '/api/print/update', headers: agentTok,
    payload: { jobId: job2, agentId: 'agent-A', attempt: 1, status: 'error', error: 'stale attempt' } });
  assert.equal(late1.statusCode, 409);
  const lateNoAttempt = await app.inject({ method: 'POST', url: '/api/print/update', headers: agentTok,
    payload: { jobId: job2, agentId: 'agent-A', status: 'completed' } });
  assert.equal(lateNoAttempt.statusCode, 409, '多次派发后老代理无 attempt 回执必须拒绝');
  const late2 = await app.inject({ method: 'POST', url: '/api/print/update', headers: agentTok,
    payload: { jobId: job2, agentId: 'agent-A', attempt: 2, status: 'completed' } });
  assert.equal(late2.statusCode, 200);

  // ④ 补打锁定离线原代理 → 原代理重连补发（attempt=1）后，再改派 B 必须 409，不能重复发送
  app.printAgents.delete('agent-A');
  const p3 = await printReq({ agentId: 'agent-A' });
  const job3 = p3.json().jobId;
  assert.equal(p3.json().delivered, false);
  const pend = await app.inject({ method: 'POST', url: `/api/print/${job3}/reprint`, headers: H, payload: {} });
  assert.equal(pend.statusCode, 200);
  assert.equal(pend.json().delivered, false);
  assert.equal(pend.json().needs_reassign, true);
  // pending（等待补发）阶段的迟到回执必须拒绝
  const pendingReceipt = await app.inject({ method: 'POST', url: '/api/print/update', headers: agentTok,
    payload: { jobId: job3, agentId: 'agent-A', status: 'completed' } });
  assert.equal(pendingReceipt.statusCode, 409);
  // 原代理重连，自动补发积压任务
  const metaA = meta('agent-A', [{ id: 'Zebra1', name: 'Zebra1' }]);
  app.printAgents.set('agent-A', metaA);
  const n = redispatch(app, metaA);
  assert.equal(n, 1);
  assert.equal(sent.at(-1).msg.jobId, job3);
  assert.equal(sent.at(-1).msg.attempt, 1);
  const sentToBBefore = sent.filter(s => s.agentId === 'agent-B').length;
  const lateReassign = await app.inject({ method: 'POST', url: `/api/print/${job3}/reprint`, headers: H, payload: { agentId: 'agent-B' } });
  assert.equal(lateReassign.statusCode, 409, '原代理已接管补发，改派必须拒绝，否则同一 job 会发两次');
  assert.equal(sent.filter(s => s.agentId === 'agent-B').length, sentToBBefore);

  // ⑤⑦ 发送抛错：DB 回到 pending/dispatched=0，归属仍是原代理；响应不得谎称改派成功
  run("INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,copies,created_at,dispatched_at) VALUES ('job-throw','error','tpl1','[]','Zebra1','<div>x</div>','agent-A','driver','html',1,'culture','[]',1,datetime('now'),datetime('now'))");
  app.printAgents.set('agent-A', meta('agent-A', [{ id: 'Zebra1', name: 'Zebra1' }], () => { throw new Error('boom'); }));
  const thrown = await app.inject({ method: 'POST', url: '/api/print/job-throw/reprint', headers: H, payload: {} });
  assert.equal(thrown.statusCode, 200);
  assert.equal(thrown.json().delivered, false);
  assert.equal(thrown.json().reassigned, false);
  assert.equal(thrown.json().status, 'pending');
  assert.equal(thrown.json().agentId, 'agent-A');
  row = get('SELECT status, dispatched, agent_id, dispatch_attempt FROM print_job WHERE id=?', ['job-throw']);
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0, '发送失败必须回滚为待派发，避免别的代理重复认领');
  assert.equal(row.agent_id, 'agent-A', '发送失败保留归属，重连后继续补发');
  assert.equal(row.dispatch_attempt, 1);
  const aud = get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='job-throw' AND action='REPRINT' ORDER BY rowid DESC LIMIT 1");
  const audAfter = JSON.parse(aud.after_json);
  assert.equal(audAfter.delivered, false);
  assert.equal(audAfter.reassigned, false);
  await app.close();
});

test('v1.29.2 打印②：目标代理必须真的有这台打印机（fail-closed），支持本地队列名映射', async () => {
  const Fastify = (await import('fastify')).default;
  const cors = (await import('@fastify/cors')).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-v1292-cap-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  const { clearSettingsCache } = await import('../src/db/settings.js');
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
  const tok = await makeUserAndToken(app, { username: 'adm_v1292c', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { run } = await import('../src/db/connection.js');
  run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?,?)', ['print.agent_token', 'v1292-agent-token']);
  clearSettingsCache();

  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'CAP-1', country: 'CN', last_activation_date: '2026-11-01' } })).json();
  const preset = (await app.inject({ url: '/api/labels/templates', headers: H })).json().templates.find(t => t.type === 'culture');

  const sent = [];
  const metaB = {
    agentId: 'agent-B', name: '代理B', printers: [{ id: 'HP-Office', name: 'HP-Office' }],
    transports: ['driver'], bartenderTemplates: [], alive: true,
    socket: { readyState: 1, send: (m) => sent.push(JSON.parse(m)) },
  };
  app.printAgents.set('agent-B', metaB);
  const printReq = (extra) => app.inject({
    method: 'POST', url: '/api/print', headers: H,
    payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], ...extra },
  });

  // B 上没有 Zebra1：显式指定 B → 400，不落任务、不发送
  const denied = await printReq({ agentId: 'agent-B', printerId: 'Zebra1' });
  assert.equal(denied.statusCode, 400);
  assert.match(denied.json().error, /没有打印机「Zebra1」/);
  assert.equal(sent.length, 0);

  // 配 print.printer_aliases 映射到 B 的本地队列 → 放行，下发的是本地队列名
  run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?,?)', ['print.printer_aliases', JSON.stringify({ 'agent-B::Zebra1': 'HP-Office' })]);
  clearSettingsCache();
  const aliased = await printReq({ agentId: 'agent-B', printerId: 'Zebra1' });
  assert.equal(aliased.statusCode, 200);
  assert.equal(aliased.json().delivered, true);
  assert.equal(sent.at(-1).printerId, 'HP-Office');

  // 不指定打印机 = 系统默认打印机，保持旧行为不受能力闸门限制
  const dflt = await printReq({ agentId: 'agent-B' });
  assert.equal(dflt.statusCode, 200);
  assert.equal(dflt.json().delivered, true);
  assert.equal(sent.at(-1).printerId, '');
  await app.close();
});

test('v1.29.2 补录守卫：同日停保仍生效（业务拍板），非法日期 fail-closed', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_same', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get } = await import('../src/db/connection.js');
  const { mayRestoreIsolateStatus, mayApplyDiscardStatus } = await import('../src/services/isolate.js');

  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'SD-01', last_activation_date: '2026-12-01' } })).json();
  // 同日停保：>= 生效（与既有 P1-04 镜像拍板一致）
  const sameDay = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', op_date: '2026-12-01', isolate_ids: [a.id], discard_status: '污染停保' } });
  assert.equal(sameDay.json().discardSkipped, 0);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [a.id]).status, '污染停保');
  // 同日恢复：保守不恢复（严格晚于才恢复）
  assert.equal(mayRestoreIsolateStatus(a.id, '2026-12-01'), false);
  // 非法业务日期一律 fail-closed
  assert.equal(mayRestoreIsolateStatus(a.id, '2026-13-01'), false);
  assert.equal(mayApplyDiscardStatus(a.id, 'bad-date'), false);
  await app.close();
});
