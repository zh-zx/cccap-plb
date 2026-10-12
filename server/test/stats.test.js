import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('统计：分桶 + 地图点 + 网格聚合', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const statsRoutes = (await import('../src/routes/stats.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); await f.register(statsRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  await app.inject({ method: 'POST', url: '/api/fta/cards', headers: H, payload: { card_no: 'S1', sample_count: 2 } });
  const cid = (await app.inject({ url: '/api/fta/cards?q=S1', headers: H })).json().rows[0].id;
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'S1-1', card_id: cid, country: 'CN', host: 'potato', collect_year: '2023', genotype: 'EU_13_A2, US_1', latitude: 39.9, longitude: 116.4 } });
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'S1-2', card_id: cid, country: 'CN', host: 'tomato', collect_year: '2023', genotype: 'EU_13_A2', result_status: 'Failed', latitude: 39.95, longitude: 116.35 } });

  const s = (await app.inject({ url: '/api/stats/summary', headers: H })).json();
  assert.equal(s.samples_total, 2);
  assert.ok(s.by_country.find(x => x.k === 'CN').c === 2);
  assert.ok(s.by_genotype.find(x => x.k === 'EU_13_A2').c === 2);
  assert.ok(s.by_result.find(x => x.k === 'Failed').c === 1);

  const m = (await app.inject({ url: '/api/stats/map', headers: H })).json();
  assert.equal(m.points.length, 2);
  assert.equal(m.by_country[0].k, 'CN');

  const g = (await app.inject({ url: '/api/stats/map?bucket=0.5', headers: H })).json();
  assert.ok(g.points.every(p => p.count >= 1));
});
