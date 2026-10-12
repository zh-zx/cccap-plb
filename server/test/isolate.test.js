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
