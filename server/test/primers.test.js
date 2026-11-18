import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

async function setup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const primersRoutes = (await import('../src/routes/primers.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(primersRoutes); });
  const token = await makeUserAndToken(app);
  return { app, auth: { authorization: `Bearer ${token}` } };
}

test('引物 CRUD：新增/列表/单条/改名/404', async () => {
  const { app, auth } = await setup();
  const add = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'Pi02_1_F', sequence: 'ACGTACGTACGTACGTACGT', location: '2号冰箱-上层', supplier: '生工' } });
  assert.equal(add.statusCode, 200);
  const id = add.json().id;
  const list = (await app.inject({ url: '/api/primers', headers: auth })).json();
  assert.equal(list.total, 1);
  assert.equal(list.rows[0].sequence, 'ACGTACGTACGTACGTACGT');
  assert.ok(list.rows[0].tm != null && list.rows[0].mw != null); // 自动算已入库
  const one = (await app.inject({ url: `/api/primers/${id}`, headers: auth })).json();
  assert.equal(one.name, 'Pi02_1_F');
  const patch = await app.inject({ method: 'PATCH', url: `/api/primers/${id}`, headers: auth, payload: { name: 'Pi02_1_F改名', location: '3号冰箱' } });
  assert.equal(patch.statusCode, 200);
  assert.equal((await app.inject({ url: `/api/primers/${id}`, headers: auth })).json().name, 'Pi02_1_F改名');
  assert.equal((await app.inject({ url: '/api/primers/no-such', headers: auth })).statusCode, 404);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/primers/no-such', headers: auth, payload: { name: 'x' } })).statusCode, 404);
});

test('序列归一：空格/连字符/小写 → 大写，U 允许', async () => {
  const { app, auth } = await setup();
  const add = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'norm', sequence: ' acg-tu ry ' } });
  assert.equal(add.statusCode, 200);
  assert.equal((await app.inject({ url: `/api/primers/${add.json().id}`, headers: auth })).json().sequence, 'ACGTURY');
});

test('非法序列 400：POST 与 PATCH 均拦截', async () => {
  const { app, auth } = await setup();
  const bad = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'x', sequence: 'ACGTXZ' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /非法字符/);
  const empty = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'x', sequence: '   ' } });
  assert.equal(empty.statusCode, 400);
  const add = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'ok', sequence: 'ACGTACGT' } });
  const id = add.json().id;
  const patchBad = await app.inject({ method: 'PATCH', url: `/api/primers/${id}`, headers: auth, payload: { sequence: 'NN*NN' } });
  assert.equal(patchBad.statusCode, 400);
  assert.equal((await app.inject({ url: `/api/primers/${id}`, headers: auth })).json().sequence, 'ACGTACGT'); // 原 序列未被破坏
});

test('Tm（Bolton-McCarthy 50mM）已知值断言', async () => {
  const { calcTm } = await import('../src/services/primer.js');
  assert.equal(calcTm('ACGTACGTACGTACGTACGT'), 46.7);   // 50% GC 20mer：59.903+20.5−33.75
  assert.equal(calcTm('GGCCGGCCGGCCGGCCGGCC'), 67.2);   // 100% GC 20mer：59.903+41−33.75
  assert.equal(calcTm(''), null);
});

test('Wallace/MW 已知值 + 简并码跳过', async () => {
  const { calcWallace, calcMW, gcFraction } = await import('../src/services/primer.js');
  assert.equal(calcWallace('ACGTACGTACGTACGTACGT'), 60);
  assert.equal(calcWallace('GGCCGGCCGGCCGGCCGGCC'), 80);
  assert.ok(Math.abs(calcMW('ACGTACGTACGTACGTACGT') - 6117.04) < 0.05);
  assert.ok(Math.abs(calcMW('GGCCGGCCGGCCGGCCGGCC') - 6121.94) < 0.05);
  assert.ok(Math.abs(calcMW('U') - 243.24) < 0.01);
  assert.equal(calcMW('RY'), null);          // 纯简并码无分子量
  assert.equal(gcFraction('NNNN'), 0);       // 简并码不计 GC
});

test('MW/Tm 手改覆盖：POST 显式值直接入库', async () => {
  const { app, auth } = await setup();
  const add = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'manual', sequence: 'ACGTACGTACGTACGTACGT', tm: 99.9, mw: 1234 } });
  assert.equal(add.statusCode, 200);
  const row = (await app.inject({ url: `/api/primers/${add.json().id}`, headers: auth })).json();
  assert.equal(row.tm, 99.9);
  assert.equal(row.mw, 1234);
});

test('PATCH 语义：改序列自动重算；显式带 tm/mw 不覆盖；传空回自动', async () => {
  const { calcTm, calcMW } = await import('../src/services/primer.js');
  const { app, auth } = await setup();
  const add = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'm', sequence: 'ACGTACGTACGTACGTACGT' } });
  const id = add.json().id;
  // 改序列且未带 tm/mw → 自动重算
  await app.inject({ method: 'PATCH', url: `/api/primers/${id}`, headers: auth, payload: { sequence: 'GGCCGGCCGGCCGGCCGGCC' } });
  let row = (await app.inject({ url: `/api/primers/${id}`, headers: auth })).json();
  assert.equal(row.tm, calcTm('GGCCGGCCGGCCGGCCGGCC'));
  assert.equal(row.mw, calcMW('GGCCGGCCGGCCGGCCGGCC'));
  // 显式带 tm → 手改；序列不变
  await app.inject({ method: 'PATCH', url: `/api/primers/${id}`, headers: auth, payload: { tm: 55.5 } });
  row = (await app.inject({ url: `/api/primers/${id}`, headers: auth })).json();
  assert.equal(row.tm, 55.5);
  // 显式传空 → 清手改回自动
  await app.inject({ method: 'PATCH', url: `/api/primers/${id}`, headers: auth, payload: { tm: '' } });
  row = (await app.inject({ url: `/api/primers/${id}`, headers: auth })).json();
  assert.equal(row.tm, calcTm('GGCCGGCCGGCCGGCCGGCC'));
  // 序列不变时不带 tm/mw → 保持现值（不被重算冲掉手改）
  await app.inject({ method: 'PATCH', url: `/api/primers/${id}`, headers: auth, payload: { tm: 66.6, note: 'x' } });
  await app.inject({ method: 'PATCH', url: `/api/primers/${id}`, headers: auth, payload: { location: 'L1' } });
  row = (await app.inject({ url: `/api/primers/${id}`, headers: auth })).json();
  assert.equal(row.tm, 66.6);
});

test('引物对 CRUD：join 字段与 PATCH', async () => {
  const { app, auth } = await setup();
  const f = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'Fwd1', sequence: 'ACGTACGTACGTACGTACGT', mod_5p: 'FAM' } })).json();
  const r = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'Rev1', sequence: 'TTTTTTTTTTTTTTTTTTTT' } })).json();
  const add = await app.inject({ method: 'POST', url: '/api/primer-pairs', headers: auth, payload: { name: 'Pi02_1', forward_id: f.id, reverse_id: r.id, target: 'Pi02 位点 SSR 扩增', expected_size: 180 } });
  assert.equal(add.statusCode, 200);
  const list = (await app.inject({ url: '/api/primer-pairs', headers: auth })).json();
  assert.equal(list.total, 1);
  const pair = list.rows[0];
  assert.equal(pair.forward_name, 'Fwd1');
  assert.equal(pair.reverse_name, 'Rev1');
  assert.equal(pair.forward_mod, 'FAM');
  assert.equal(pair.expected_size, '180');
  // PATCH：换反向引物 + 改名
  const f2 = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'Fwd2', sequence: 'GGGGGGGGGGGGGGGGGGGG' } })).json();
  const patch = await app.inject({ method: 'PATCH', url: `/api/primer-pairs/${pair.id}`, headers: auth, payload: { name: 'Pi02_1b', forward_id: f2.id } });
  assert.equal(patch.statusCode, 200);
  const after = (await app.inject({ url: '/api/primer-pairs', headers: auth })).json().rows[0];
  assert.equal(after.name, 'Pi02_1b');
  assert.equal(after.forward_name, 'Fwd2');
  assert.equal(after.reverse_name, 'Rev1');
});

test('预期产物大小支持范围文本；剩余几管可登记', async () => {
  const { app, auth } = await setup();
  const f = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'RF', sequence: 'ACGTACGTACGTACGTACGT' } })).json();
  const r = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'RR', sequence: 'TTTTTTTTTTTTTTTTTTTT' } })).json();
  // 范围文本原样入库（v1.19.1 修复：此前 numOrNull 把 450-500 变 NaN 丢失）
  const add = await app.inject({ method: 'POST', url: '/api/primer-pairs', headers: auth, payload: { name: 'P1', forward_id: f.id, reverse_id: r.id, expected_size: '450-500' } });
  assert.equal(add.statusCode, 200);
  const pair = (await app.inject({ url: '/api/primer-pairs', headers: auth })).json().rows[0];
  assert.equal(pair.expected_size, '450-500');
  // PATCH 改回单值 / 清空
  await app.inject({ method: 'PATCH', url: `/api/primer-pairs/${pair.id}`, headers: auth, payload: { expected_size: '180' } });
  assert.equal((await app.inject({ url: '/api/primer-pairs', headers: auth })).json().rows[0].expected_size, '180');
  await app.inject({ method: 'PATCH', url: `/api/primer-pairs/${pair.id}`, headers: auth, payload: { expected_size: '' } });
  assert.equal((await app.inject({ url: '/api/primer-pairs', headers: auth })).json().rows[0].expected_size, null);
  // 剩余几管：POST 入库、PATCH 修改与清空
  const p = await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'T1', sequence: 'ACGTACGTACGTACGTACGT', remaining: 45, tubes_remaining: 3 } });
  const row = (await app.inject({ url: `/api/primers/${p.json().id}`, headers: auth })).json();
  assert.equal(row.tubes_remaining, 3);
  await app.inject({ method: 'PATCH', url: `/api/primers/${p.json().id}`, headers: auth, payload: { tubes_remaining: 2 } });
  assert.equal((await app.inject({ url: `/api/primers/${p.json().id}`, headers: auth })).json().tubes_remaining, 2);
  await app.inject({ method: 'PATCH', url: `/api/primers/${p.json().id}`, headers: auth, payload: { tubes_remaining: '' } });
  assert.equal((await app.inject({ url: `/api/primers/${p.json().id}`, headers: auth })).json().tubes_remaining, null);
});

test('引物对外键负例：不存在 / 同 id / 缺失 → 400', async () => {
  const { app, auth } = await setup();
  const p = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'P1', sequence: 'ACGTACGTACGTACGTACGT' } })).json();
  const miss = await app.inject({ method: 'POST', url: '/api/primer-pairs', headers: auth, payload: { name: 'x', forward_id: p.id, reverse_id: 'no-such' } });
  assert.equal(miss.statusCode, 400);
  assert.match(miss.json().error, /不存在/);
  const same = await app.inject({ method: 'POST', url: '/api/primer-pairs', headers: auth, payload: { name: 'x', forward_id: p.id, reverse_id: p.id } });
  assert.equal(same.statusCode, 400);
  assert.match(same.json().error, /同一条/);
  const none = await app.inject({ method: 'POST', url: '/api/primer-pairs', headers: auth, payload: { name: 'x' } });
  assert.equal(none.statusCode, 400);
  // PATCH 换成不存在/相同同样拦截
  const pair = (await app.inject({ method: 'POST', url: '/api/primer-pairs', headers: auth, payload: { name: 'ok', forward_id: p.id, reverse_id: (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'P2', sequence: 'GGGGGGGGGGGGGGGGGGGG' } })).json().id } })).json();
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/primer-pairs/${pair.id}`, headers: auth, payload: { reverse_id: p.id, forward_id: p.id } })).statusCode, 400);
});

test('被引用引物删除 400；删对后可删', async () => {
  const { app, auth } = await setup();
  const f = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'F', sequence: 'ACGTACGTACGTACGTACGT' } })).json();
  const r = (await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'R', sequence: 'TTTTTTTTTTTTTTTTTTTT' } })).json();
  const pair = (await app.inject({ method: 'POST', url: '/api/primer-pairs', headers: auth, payload: { name: 'PiX', forward_id: f.id, reverse_id: r.id } })).json();
  const del = await app.inject({ method: 'DELETE', url: `/api/primers/${f.id}`, headers: auth });
  assert.equal(del.statusCode, 400);
  assert.match(del.json().error, /PiX/);
  await app.inject({ method: 'DELETE', url: `/api/primer-pairs/${pair.id}`, headers: auth });
  const delOk = await app.inject({ method: 'DELETE', url: `/api/primers/${f.id}`, headers: auth });
  assert.equal(delOk.statusCode, 200);
  assert.equal((await app.inject({ url: '/api/primers', headers: auth })).json().total, 1);
});

test('引物 q 搜索：名称/序列/位置命中', async () => {
  const { app, auth } = await setup();
  await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'Pi02_1_F', sequence: 'AAAAAAAAAAAAAAAAAAAA' } });
  await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'Pi03_2_R', sequence: 'GGGGGGGGGGGGGGGGGGGG', location: '冷柜B' } });
  const byName = (await app.inject({ url: '/api/primers?q=Pi02', headers: auth })).json();
  assert.equal(byName.total, 1);
  assert.equal(byName.rows[0].name, 'Pi02_1_F');
  const bySeq = (await app.inject({ url: '/api/primers?q=GGGG', headers: auth })).json();
  assert.equal(bySeq.total, 1);
  assert.equal(bySeq.rows[0].name, 'Pi03_2_R');
  const byLoc = (await app.inject({ url: '/api/primers?q=冷柜', headers: auth })).json();
  assert.equal(byLoc.total, 1);
});

test('引物 low=1 筛选：仅 remaining < low_threshold', async () => {
  const { app, auth } = await setup();
  await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'low', sequence: 'ACGTACGTACGTACGTACGT', remaining: 5, remaining_unit: 'μl', low_threshold: 10 } });
  await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'ok', sequence: 'ACGTACGTACGTACGTACGT', remaining: 50, remaining_unit: 'μl', low_threshold: 10 } });
  await app.inject({ method: 'POST', url: '/api/primers', headers: auth, payload: { name: 'noTh', sequence: 'ACGTACGTACGTACGTACGT', remaining: 1 } }); // 无阈值不判低
  const low = (await app.inject({ url: '/api/primers?low=1', headers: auth })).json();
  assert.equal(low.total, 1);
  assert.equal(low.rows[0].name, 'low');
});

test('低量提醒：投放 + 24h 去重 + 规则停用', async () => {
  const app = await makeTestApp(); // 无路由：直连库验证服务逻辑
  await makeUserAndToken(app);
  const { run, get } = await import('../src/db/connection.js');
  const { postDueReminders } = await import('../src/services/reminders.js');
  run("INSERT INTO primer (id,name,sequence,remaining,remaining_unit,low_threshold) VALUES (?,?,?,?,?,?)", ['p-low', 'PiLOW', 'ACGTACGT', 5, 'μl', 10]);
  run("INSERT INTO primer (id,name,sequence,remaining,remaining_unit,low_threshold) VALUES (?,?,?,?,?,?)", ['p-ok', 'PiOK', 'ACGTACGT', 50, 'μl', 10]);
  const n1 = postDueReminders();
  assert.equal(n1, 1); // 仅低量那条
  const m = get("SELECT * FROM sys_message WHERE ref_table='primer' AND ref_id='p-low'");
  assert.ok(m);
  assert.match(m.title, /引物低量：PiLOW/);
  assert.match(m.body, /剩余 5μl/);
  assert.equal(get("SELECT COUNT(*) c FROM sys_message WHERE ref_table='primer' AND ref_id='p-ok'").c, 0);
  // 再扫一遍：24h 去重，不新增
  assert.equal(postDueReminders(), 0);
  // 停用规则（threshold_rule.enabled=0）后不再投放
  run("UPDATE threshold_rule SET enabled=0 WHERE key='primer.low'");
  run("DELETE FROM sys_message WHERE ref_table='primer'");
  run("UPDATE primer SET remaining=1 WHERE id='p-ok'"); // 变低量也不投
  assert.equal(postDueReminders(), 0);
});

test('viewer 只读 403：写操作全部拒绝', async () => {
  const { app, auth: adminAuth } = await setup();
  const app2 = app;
  const viewerToken = await makeUserAndToken(app2, { username: 'viewer1', password: 'viewer123', role: 'viewer' });
  const vAuth = { authorization: `Bearer ${viewerToken}` };
  assert.equal((await app2.inject({ url: '/api/primers', headers: vAuth })).statusCode, 200);      // 读放行
  assert.equal((await app2.inject({ url: '/api/primer-pairs', headers: vAuth })).statusCode, 200);
  const p = (await app2.inject({ method: 'POST', url: '/api/primers', headers: adminAuth, payload: { name: 'P', sequence: 'ACGTACGTACGTACGTACGT' } })).json();
  assert.equal((await app2.inject({ method: 'POST', url: '/api/primers', headers: vAuth, payload: { name: 'x', sequence: 'ACGTACGTACGTACGTACGT' } })).statusCode, 403);
  assert.equal((await app2.inject({ method: 'PATCH', url: `/api/primers/${p.id}`, headers: vAuth, payload: { name: 'y' } })).statusCode, 403);
  assert.equal((await app2.inject({ method: 'DELETE', url: `/api/primers/${p.id}`, headers: vAuth })).statusCode, 403);
  assert.equal((await app2.inject({ method: 'POST', url: '/api/primer-pairs', headers: vAuth, payload: { name: 'x' } })).statusCode, 403);
});

test('未登录 401', async () => {
  const { app } = await setup();
  assert.equal((await app.inject({ url: '/api/primers' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/primers', payload: { name: 'x', sequence: 'ACGTACGTACGTACGTACGT' } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/primer-pairs' })).statusCode, 401);
});
