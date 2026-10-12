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

test('位置网格：box→cells 带占用与逾期；device→tiles', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); await f.register(isoRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '培养箱1' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', name: 'st001', parent_id: dev.id, meta: { rows: 2, cols: 3 } } })).json();
  for (const nm of ['A1','A2','A3','B1','B2','B3']) await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'slot', name: nm, parent_id: box.id } });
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
