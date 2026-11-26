import { test } from 'node:test';
import assert from 'node:assert';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// v1.20.12 三块新能力：
// 1) 位置删除收紧为仅 admin（原先 canEdit：editor 也能删——用户要求「仅限管理员权限」）
// 2) FTA 卡管理对 operator 全面关闭（只读也不给看）
// 3) per-user 偏好（user_pref 表 + /api/prefs/:key，工作台自定义的存储层）

test('位置删除：admin 删空位置成功，editor/operator 一律 403，有管的位置拒删', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); await f.register(isoRoutes); });
  const adm = await makeUserAndToken(app);
  const ed = await makeUserAndToken(app, { username: 'ed1', password: 'ed12345', role: 'editor' });
  const A = { authorization: `Bearer ${adm}`, 'content-type': 'application/json' };
  const E = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const post = (h, payload) => app.inject({ method: 'POST', url: '/api/locations', headers: h, payload });

  const dev = (await post(A, { kind: 'device', name: '冰箱1' })).json();
  const box = (await post(A, { kind: 'box', name: '空盒', parent_id: dev.id, meta: { rows: 2, cols: 2 } })).json();

  // editor 曾能用 canEdit 删除 → 现在仅 admin
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/locations/${box.id}`, headers: E })).statusCode, 403);
  // admin 删空盒成功——孔位（slot）随盒一起删，不需要先逐个删孔位
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/locations/${box.id}`, headers: { authorization: `Bearer ${adm}` } })).statusCode, 200);
  const { get } = await import('../src/db/connection.js');
  assert.equal(get('SELECT COUNT(*) c FROM storage_node WHERE parent_id=?', [box.id]).c, 0, '孔位随盒删除');
  assert.equal(get('SELECT COUNT(*) c FROM storage_node WHERE id=?', [box.id]).c, 0, '盒已删除');
  // 再删同 id → 404
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/locations/${box.id}`, headers: { authorization: `Bearer ${adm}` } })).statusCode, 404);
  // 有子节点的设备拒删（新建一层占住，避免上面删盒后设备已空）
  await post(A, { kind: 'level', name: '一层', parent_id: dev.id });
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/locations/${dev.id}`, headers: { authorization: `Bearer ${adm}` } })).statusCode, 400);
  // 有管的盒拒删（管挂在孔位上，不是盒上——必须连子孔位一起查）
  const boxC = (await post(A, { kind: 'box', name: '满盒', parent_id: dev.id, meta: { rows: 2, cols: 2 } })).json();
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'P-DEL' } })).json();
  const grid = (await app.inject({ url: `/api/locations/${boxC.id}/grid`, headers: { authorization: `Bearer ${adm}` } })).json();
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: A,
    payload: { storage_node_id: grid.cells[0].slotId, medium: 'water', filled_date: '2026-01-01' } });
  const delFull = await app.inject({ method: 'DELETE', url: `/api/locations/${boxC.id}`, headers: { authorization: `Bearer ${adm}` } });
  assert.equal(delFull.statusCode, 400);
  assert.match(delFull.json().error, /仍有冻存管/);
  assert.equal(get('SELECT COUNT(*) c FROM storage_node WHERE id=?', [boxC.id]).c, 1, '满盒未被删');
});

test('FTA 对 operator 全面关闭：只读列表也 403（admin 正常）', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const adm = await makeUserAndToken(app);
  const op = await makeUserAndToken(app, { username: 'op1', password: 'op12345', role: 'operator' });

  // operator 只读也拦（hook 在路由级 authMiddleware 前自解 token）
  assert.equal((await app.inject({ url: '/api/fta/batches', headers: { authorization: `Bearer ${op}` } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/fta/samples?limit=5', headers: { authorization: `Bearer ${op}` } })).statusCode, 403);
  // admin 不受影响
  assert.equal((await app.inject({ url: '/api/fta/batches', headers: { authorization: `Bearer ${adm}` } })).statusCode, 200);
  // 无 token → 401 兜底不变
  assert.equal((await app.inject({ url: '/api/fta/batches' })).statusCode, 401);
});

test('per-user 偏好：空读取返回 null，写入后回读一致，用户之间不串', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const prefRoutes = (await import('../src/routes/prefs.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(prefRoutes); });
  const u1 = await makeUserAndToken(app);
  const u2 = await makeUserAndToken(app, { username: 'other', password: 'other1234', role: 'editor' });
  const H1 = { authorization: `Bearer ${u1}`, 'content-type': 'application/json' };
  const H2 = { authorization: `Bearer ${u2}`, 'content-type': 'application/json' };

  // 空 → null
  assert.equal((await app.inject({ url: '/api/prefs/dashboard', headers: { authorization: `Bearer ${u1}` } })).json().value, null);
  // 未登录 → 401
  assert.equal((await app.inject({ url: '/api/prefs/dashboard' })).statusCode, 401);
  // 写入后回读一致
  const put = await app.inject({ method: 'PUT', url: '/api/prefs/dashboard', headers: H1,
    payload: { value: { order: ['msgs', 'due', 'stats', 'quick', 'recent'], hidden: ['recent'] } } });
  assert.equal(put.statusCode, 200);
  const back = (await app.inject({ url: '/api/prefs/dashboard', headers: { authorization: `Bearer ${u1}` } })).json().value;
  assert.deepEqual(back, { order: ['msgs', 'due', 'stats', 'quick', 'recent'], hidden: ['recent'] });
  // 其它用户读不到（本人隔离）
  assert.equal((await app.inject({ url: '/api/prefs/dashboard', headers: { authorization: `Bearer ${u2}` } })).json().value, null);
});
