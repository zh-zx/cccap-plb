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
