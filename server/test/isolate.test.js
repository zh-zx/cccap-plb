import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMonthsISO, computeDue } from '../src/services/isolate.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('addMonthsISO 月末夹取 与 到期计算', () => {
  assert.equal(addMonthsISO('2024-01-15', 12), '2025-01-15');
  assert.equal(addMonthsISO('2024-01-31', 1), '2024-02-29');   // 闰年月末夹取
  assert.equal(addMonthsISO('2023-01-31', 1), '2023-02-28');
  const d = computeDue('2024-06-01', 12, '2026-05-01');
  assert.equal(d.due_date, '2025-06-01'); assert.equal(d.overdue, true);
});

test('位置树 device→box→slot 与 root 查询', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '培养箱1', meta: { temp: '16-18℃' } } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', name: 'st001', parent_id: dev.id } })).json();
  const slot = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'slot', name: 'A1', parent_id: box.id } })).json();
  const children = (await app.inject({ url: `/api/locations?parent=${box.id}`, headers: H })).json();
  assert.equal(children.rows.length, 1); assert.equal(children.rows[0].id, slot.id);
  const roots = (await app.inject({ url: '/api/locations?root=1', headers: H })).json();
  assert.ok(roots.rows.some(r => r.id === dev.id));
});

test('菌株台账+建管+传代(产新管/更时钟)+到期计算', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); await f.register(isoRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'PI-001', isolation_year: '2019', country: 'CN', host: 'potato' } })).json();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '培养箱1' } })).json();
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: H, payload: { storage_node_id: dev.id, medium: 'water', filled_date: '2024-01-01' } });
  const sc = await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: H, payload: { operator: '郭梅', activation_date: '2025-01-01', result: '成功', medium: 'water', return_date: '2025-02-01', new_tube: { storage_node_id: dev.id, medium: 'water', filled_date: '2025-02-01' } } });
  assert.equal(sc.statusCode, 200);
  const got = (await app.inject({ url: `/api/isolates/${iso.id}`, headers: H })).json();
  assert.equal(got.isolate.last_activation_date, '2025-02-01');
  assert.equal(got.tubes.length, 2);
  assert.equal(got.due.due_date, '2026-02-01');       // 2025-02-01 + 12月(水)
  const dueList = (await app.inject({ url: '/api/isolates/due', headers: H })).json();
  assert.ok(Array.isArray(dueList.rows));
});

test('操作归属：operator 取自登录用户(忽略客户端)；kind 记录；操作记录列表', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(isoRoutes); });
  const tok = await makeUserAndToken(app, { username: 'op1', role: 'editor' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'OP-01', country: 'CN' } })).json();
  // 客户端伪造 operator 应被忽略；kind='tube' 应落库
  const sc = await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: H, payload: { operator: '伪造操作人', kind: 'tube', return_date: '2025-03-01', medium: 'water' } });
  assert.equal(sc.statusCode, 200);
  const ev = (await app.inject({ url: `/api/isolates/${iso.id}`, headers: H })).json().events[0];
  assert.equal(ev.operator, 'op1');   // = display_name（helper 中 = username）
  assert.equal(ev.kind, 'tube');
  // kind 缺省 → 'plate'
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: H, payload: { activation_date: '2025-04-01', result: '成功' } });
  const ev2 = (await app.inject({ url: `/api/isolates/${iso.id}`, headers: H })).json().events[0];
  assert.equal(ev2.kind, 'plate');
  // 操作记录列表：含 isolate_no
  const list = (await app.inject({ url: '/api/isolate-events', headers: H })).json();
  assert.equal(list.rows.length, 2);
  assert.equal(list.rows[0].isolate_no, 'OP-01');
  assert.equal(list.rows[0].operator, 'op1');
  assert.ok(['plate', 'tube'].includes(list.rows[0].kind));
  // operator 过滤
  const f = (await app.inject({ url: '/api/isolate-events?operator=op1', headers: H })).json();
  assert.equal(f.rows.length, 2);
  const f0 = (await app.inject({ url: '/api/isolate-events?operator=nobody', headers: H })).json();
  assert.equal(f0.rows.length, 0);
});

test('菌株批量编辑：白名单字段按 id 批量更新；viewer 403', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(isoRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'B-01', country: 'CN', source_org: '中国农科院' } })).json();
  const b = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'B-02', country: 'CN' } })).json();
  const r = (await app.inject({ method: 'POST', url: '/api/isolates/batch', headers: H, payload: { ids: [a.id, b.id], patch: { country: 'JP', note: '共同备注', source_org: '云南农业大学', isolate_no: 'HACK' } } })).json();
  assert.equal(r.updated, 2);
  const ga = (await app.inject({ url: `/api/isolates/${a.id}`, headers: H })).json();
  const gb = (await app.inject({ url: `/api/isolates/${b.id}`, headers: H })).json();
  assert.equal(ga.isolate.country, 'JP'); assert.equal(gb.isolate.country, 'JP');
  assert.equal(ga.isolate.note, '共同备注');            // note 已进白名单，可批量覆盖
  assert.equal(gb.isolate.note, '共同备注');
  assert.equal(ga.isolate.source_org, '云南农业大学');  // source_org 可批量编辑
  assert.equal(ga.isolate.isolate_no, 'B-01');          // isolate_no 不在白名单，未被修改
  // 搜索命中 source_org（来源院所筛选）。注意：「农大」不是「云南农业大学」的连续子串，须用真实子串
  const bySrc = (await app.inject({ url: '/api/isolates?q=' + encodeURIComponent('大学'), headers: H })).json();
  assert.equal(bySrc.total, 2);
  assert.ok(bySrc.rows.every(x => x.source_org === '云南农业大学'));
  const byNone = (await app.inject({ url: '/api/isolates?q=' + encodeURIComponent('农科院'), headers: H })).json();
  assert.equal(byNone.total, 0);                        // 「农科院」是 a 旧值「中国农科院」的子串 → 已被批量覆盖
  // 只读角色 → 403
  const vtok = await makeUserAndToken(app, { username: 'viewer1', role: 'viewer' });
  const rv = await app.inject({ method: 'POST', url: '/api/isolates/batch', headers: { authorization: `Bearer ${vtok}`, 'content-type': 'application/json' }, payload: { ids: [a.id], patch: { country: 'US' } } });
  assert.equal(rv.statusCode, 403);
});

test('位置网格：box→cells 带占用与逾期；device→tiles', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); await f.register(isoRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '培养箱1' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', name: 'st001', parent_id: dev.id, meta: { rows: 2, cols: 3 } } })).json();
  // 建盒带 rows/cols → 服务端自动生成 A1..B3 六个孔位（不再手动建）
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'G-01', country: 'CN', last_activation_date: '2024-01-01' } })).json();
  const slots = (await app.inject({ url: `/api/locations/${box.id}/grid`, headers: H })).json();
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: H, payload: { storage_node_id: slots.cells[0].slotId, medium: 'water', filled_date: '2024-01-01' } });
  const grid = (await app.inject({ url: `/api/locations/${box.id}/grid`, headers: H })).json();
  assert.equal(grid.view, 'cells'); assert.equal(grid.cells.length, 6);
  assert.equal(grid.rows, 2); assert.equal(grid.cols, 3);
  assert.equal(grid.cells[0].occupancy.isolate_no, 'G-01');
  assert.equal(grid.cells[0].occupancy.overdue, true);           // 2024-01 +12月，今天2026-10 已逾期
  assert.equal(grid.cells[1].occupancy, null);
  const devGrid = (await app.inject({ url: `/api/locations/${dev.id}/grid`, headers: H })).json();
  assert.equal(devGrid.view, 'tiles'); assert.equal(devGrid.tiles[0].occupied, 1);
});
