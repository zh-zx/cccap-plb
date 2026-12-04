import { test } from 'node:test';
import assert from 'node:assert';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// v1.20.11 窄特例：operator 可「把冻存盒放回设备/层」（仅 PATCH 且 body 恰好只有非空
// parent_id、目标节点是菌域冻存盒）。规则 10 的其余一切写操作仍拒绝；
// admin/editor 行为不变（换守卫不改变其放行结果）。
test('operator 窄特例：可放回冻存盒（落审计），其余写操作一律 403', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); });
  const adm = await makeUserAndToken(app);
  const op = await makeUserAndToken(app, { username: 'op1', password: 'op12345', role: 'operator' });
  const viewer = await makeUserAndToken(app, { username: 'view1', password: 'view1234', role: 'viewer' });
  const A = { authorization: `Bearer ${adm}`, 'content-type': 'application/json' };
  const O = { authorization: `Bearer ${op}`, 'content-type': 'application/json' };
  const V = { authorization: `Bearer ${viewer}`, 'content-type': 'application/json' };
  const post = (h, payload) => app.inject({ method: 'POST', url: '/api/locations', headers: h, payload });
  const patch = (h, id, payload) => app.inject({ method: 'PATCH', url: `/api/locations/${id}`, headers: h, payload });

  // admin 搭树：菌域 设备×2 + 层 + 盒；FTA DNA 域 设备 + 盒
  const dev = (await post(A, { kind: 'device', name: '冰箱1' })).json();
  const dev2 = (await post(A, { kind: 'device', name: '摇床1' })).json();
  const lv = (await post(A, { kind: 'level', name: '一层', parent_id: dev.id })).json();
  const box = (await post(A, { kind: 'box', name: '盒A', parent_id: dev2.id, meta: { rows: 2, cols: 2 } })).json();
  const ftaDev = (await post(A, { kind: 'device', name: 'DNA柜', domain: 'fta_dna' })).json();
  const ftaBox = (await post(A, { kind: 'box', name: 'DNA盒', parent_id: ftaDev.id, domain: 'fta_dna' })).json();

  // 1) operator 放回成功：摇床1 → 冰箱1/一层，位置复核
  assert.equal((await patch(O, box.id, { parent_id: lv.id })).statusCode, 200);
  let rows = (await app.inject({ url: `/api/locations?parent=${lv.id}`, headers: O })).json().rows;
  assert.ok(rows.some(r => r.id === box.id), '盒A 应已挂在「一层」下');

  // 2) operator 放回设备（不经层）也允许；原位放回（同 parent）同样成功
  assert.equal((await patch(O, box.id, { parent_id: dev.id })).statusCode, 200);
  assert.equal((await patch(O, box.id, { parent_id: dev.id })).statusCode, 200);
  rows = (await app.inject({ url: `/api/locations?parent=${dev.id}`, headers: O })).json().rows;
  assert.ok(rows.some(r => r.id === box.id), '盒A 应已挂回「冰箱1」下');

  // 审计：operator 每次真实移动各落一条 audit_log（原位放回不写）
  const { get } = await import('../src/db/connection.js');
  const audits = get("SELECT COUNT(*) c FROM audit_log WHERE action='put_back_box'").c;
  assert.equal(audits, 2, '两次真实移动各落 1 条审计；原位放回不写');
  const audit = get("SELECT * FROM audit_log WHERE action='put_back_box' ORDER BY id DESC");
  assert.equal(audit.record_id, box.id);
  assert.equal(audit.username, 'op1');
  // 最新一条是「移回冰箱1」：before=一层，after=冰箱1
  assert.equal(JSON.parse(audit.before_json).parent_id, lv.id);
  assert.equal(JSON.parse(audit.after_json).parent_id, dev.id);

  // 3) 403 组：operator 的一切非「放回」写操作
  assert.equal((await patch(O, box.id, { name: '改名' })).statusCode, 403);                       // 改名
  assert.equal((await patch(O, box.id, { parent_id: dev.id, name: '顺带改名' })).statusCode, 403); // 夹带字段
  assert.equal((await patch(O, box.id, { meta: { rows: 3, cols: 3 } })).statusCode, 403);          // 改容量
  assert.equal((await patch(O, box.id, { parent_id: '' })).statusCode, 403);                      // 空 parent
  assert.equal((await patch(O, box.id, { parent_id: null })).statusCode, 403);                    // 移成根级
  assert.equal((await post(O, { kind: 'device', name: 'x' })).statusCode, 403);                   // 新建
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/locations/${box.id}`, headers: O })).statusCode, 403); // 删除
  assert.equal((await app.inject({ method: 'POST', url: `/api/locations/${dev.id}/levels`, headers: O, payload: { count: 1 } })).statusCode, 403); // 层级生成
  assert.equal((await patch(O, lv.id, { parent_id: dev2.id })).statusCode, 403);                  // 移动「层」
  assert.equal((await patch(O, dev.id, { parent_id: dev2.id })).statusCode, 403);                 // 移动「设备」
  assert.equal((await patch(O, ftaBox.id, { parent_id: dev.id })).statusCode, 403);               // FTA DNA 域盒
  assert.equal((await patch(V, box.id, { parent_id: dev.id })).statusCode, 403);                  // viewer

  // 4) 合法性校验仍由处理器统一把关（operator 走同一条链）：跨域目标 400、孔位不可单独移
  assert.equal((await patch(O, box.id, { parent_id: ftaDev.id })).statusCode, 400);
  const slots = (await app.inject({ url: `/api/locations?parent=${box.id}`, headers: A })).json().rows;
  assert.equal((await patch(O, slots[0].id, { parent_id: dev.id })).statusCode, 403);

  // 5) admin 行为不变：可夹带改名 + 移动；editor 同
  assert.equal((await patch(A, box.id, { parent_id: lv.id, name: '盒A-改名' })).statusCode, 200);
  rows = (await app.inject({ url: `/api/locations?parent=${lv.id}`, headers: A })).json().rows;
  assert.equal(rows.find(r => r.id === box.id)?.name, '盒A-改名');
  assert.equal(get("SELECT COUNT(*) c FROM audit_log WHERE action='put_back_box'").c, 2, 'admin/editor 移动不写放回审计（沿用既有行为），计数不变');
});

// v1.26.0 批量放回：POST /api/locations/put-back。
// 语义与单盒 PATCH 一致（只改 parent_id、盒只进设备/层、跨域拒绝、原位不动），
// 差别是一次多个 + 全有或全无；operator 逐盒落审计，admin/editor 不落。
test('批量放回：一次移多个、幂等、全有或全无；operator 逐盒审计，admin 不审计', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); });
  const adm = await makeUserAndToken(app);
  const op = await makeUserAndToken(app, { username: 'op2', password: 'op12345', role: 'operator' });
  const viewer = await makeUserAndToken(app, { username: 'view2', password: 'view1234', role: 'viewer' });
  const A = { authorization: `Bearer ${adm}`, 'content-type': 'application/json' };
  const O = { authorization: `Bearer ${op}`, 'content-type': 'application/json' };
  const V = { authorization: `Bearer ${viewer}`, 'content-type': 'application/json' };
  const post = (h, payload) => app.inject({ method: 'POST', url: '/api/locations', headers: h, payload });
  const batch = (h, payload) => app.inject({ method: 'POST', url: '/api/locations/put-back', headers: h, payload });
  const { get } = await import('../src/db/connection.js');
  const audits = () => get("SELECT COUNT(*) c FROM audit_log WHERE action='put_back_box'").c;
  const kids = async (parent, h = A) => (await app.inject({ url: `/api/locations?parent=${parent}`, headers: h })).json().rows;

  // admin 搭树：冰箱1（层）+ 摇床1（两盒）+ DNA 柜（FTA 盒）
  const dev = (await post(A, { kind: 'device', name: '冰箱1' })).json();
  const dev2 = (await post(A, { kind: 'device', name: '摇床1' })).json();
  const lv = (await post(A, { kind: 'level', name: '一层', parent_id: dev.id })).json();
  const b1 = (await post(A, { kind: 'box', name: '盒B1', parent_id: dev2.id, meta: { rows: 1, cols: 1 } })).json();
  const b2 = (await post(A, { kind: 'box', name: '盒B2', parent_id: dev2.id, meta: { rows: 1, cols: 1 } })).json();
  const ftaDev = (await post(A, { kind: 'device', name: 'DNA柜', domain: 'fta_dna' })).json();
  const ftaBox = (await post(A, { kind: 'box', name: 'DNA盒', parent_id: ftaDev.id, domain: 'fta_dna' })).json();

  // 1) operator 一次放回两个盒到「一层」
  let r = await batch(O, { box_ids: [b1.id, b2.id], parent_id: lv.id });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { success: true, moved: 2, unchanged: 0, total: 2 });
  let under = await kids(lv.id, O);
  assert.ok(under.some(x => x.id === b1.id) && under.some(x => x.id === b2.id), '两个盒都应挂在「一层」下');
  assert.equal(audits(), 2, 'operator 每个真实移动各落 1 条审计');

  // 2) 幂等：同一批再放一次 → moved 0、unchanged 2、审计不增
  r = await batch(O, { box_ids: [b1.id, b2.id], parent_id: lv.id });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { success: true, moved: 0, unchanged: 2, total: 2 });
  assert.equal(audits(), 2, '原位不动不写审计');

  // 3) 混合：admin 把 B1 挪回摇床1（不审计），operator 批量放回 → moved 1 + unchanged 1
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/locations/${b1.id}`, headers: A, payload: { parent_id: dev2.id } })).statusCode, 200);
  r = await batch(O, { box_ids: [b1.id, b2.id], parent_id: lv.id });
  assert.deepEqual(r.json(), { success: true, moved: 1, unchanged: 1, total: 2 });
  assert.equal(audits(), 3);

  // 4) 权限与形状：operator 只放行「恰好 box_ids + parent_id」
  assert.equal((await batch(O, { box_ids: [b1.id], parent_id: lv.id, name: '夹带改名' })).statusCode, 403);
  assert.equal((await batch(O, { box_ids: [], parent_id: lv.id })).statusCode, 403);
  assert.equal((await batch(O, { box_ids: [b1.id] })).statusCode, 403);
  assert.equal((await batch(O, { box_ids: [123], parent_id: lv.id })).statusCode, 403);
  assert.equal((await batch(O, { box_ids: Array.from({ length: 201 }, (_, i) => `b${i}`), parent_id: lv.id })).statusCode, 403);
  assert.equal((await batch(V, { box_ids: [b1.id], parent_id: lv.id })).statusCode, 403);
  assert.equal((await batch(O, { box_ids: [ftaBox.id], parent_id: lv.id })).statusCode, 403, 'operator 不可放回 FTA DNA 域盒');
  assert.equal((await batch(O, { box_ids: [b1.id], parent_id: ftaDev.id })).statusCode, 403, 'operator 不可放回 FTA DNA 域位置');
  assert.equal((await batch(O, { box_ids: [b1.id], parent_id: b2.id })).statusCode, 400, '目标必须是设备/层，不能是盒');

  // 5) 全有或全无：一个合法 + 一个不存在 → 400，合法的那个也不能被移动
  assert.equal((await batch(A, { box_ids: [b1.id, 'no-such-box'], parent_id: dev.id })).statusCode, 400);
  under = await kids(lv.id, A);
  assert.ok(under.some(x => x.id === b1.id), '整批失败时 B1 仍留在原位');

  // 6) admin：可批量移动，跨域仍拒绝，且不写放回审计
  const before = audits();
  r = await batch(A, { box_ids: [b1.id, b2.id], parent_id: dev.id });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { success: true, moved: 2, unchanged: 0, total: 2 });
  assert.equal(audits(), before, 'admin 批量移动不写放回审计');
  assert.equal((await batch(A, { box_ids: [ftaBox.id], parent_id: dev.id })).statusCode, 400, '跨域批量移动拒绝');
  assert.equal((await batch(A, { box_ids: [b1.id], parent_id: ftaDev.id })).statusCode, 400);
  assert.equal((await batch(A, { box_ids: [b1.id], parent_id: 'no-such-target' })).statusCode, 400);
  assert.equal((await batch(A, { box_ids: Array.from({ length: 201 }, (_, i) => `b${i}`), parent_id: dev.id })).statusCode, 400);
});
