import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

test('导出样品/菌株 xlsx：按筛选、未登录 401', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const isolatesRoutes = (await import('../src/routes/isolates.js')).default;
  const exportRoutes = (await import('../src/routes/export.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes); await f.register(isolatesRoutes); await f.register(exportRoutes);
  });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // 造数据：两个不同国别的样品 + 一个菌株
  const s1 = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'PK-EX-1', country: 'PK', host: 'potato', collect_year: '2024', genotype: 'EU_13_A2, US-11' } });
  assert.equal(s1.statusCode, 200);
  const s2 = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'CN-EX-1', country: 'CN' } });
  assert.equal(s2.statusCode, 200);
  const iso = await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'PK-ISO-1', country: 'PK', region: 'Punjab', note: '测试' } });
  assert.equal(iso.statusCode, 200);

  // 样品导出（带筛选）
  const res = await app.inject({ url: '/api/export/samples?country=PK&q=EX-1', headers: H });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], XLSX_MIME);
  assert.ok(res.rawPayload.length > 0, '响应体应为非空 xlsx 二进制');
  assert.match(res.headers['content-disposition'], /^attachment; filename="samples-\d+\.xlsx"$/);

  // 菌株导出（q + country）
  const resIso = await app.inject({ url: '/api/export/isolates?q=ISO&country=PK', headers: H });
  assert.equal(resIso.statusCode, 200);
  assert.equal(resIso.headers['content-type'], XLSX_MIME);
  assert.ok(resIso.rawPayload.length > 0);
  assert.match(resIso.headers['content-disposition'], /^attachment; filename="isolates-\d+\.xlsx"$/);

  // 未登录 → 401
  const anon = await app.inject({ url: '/api/export/samples?country=PK' });
  assert.equal(anon.statusCode, 401);
  const anonIso = await app.inject({ url: '/api/export/isolates' });
  assert.equal(anonIso.statusCode, 401);
});

test('导出无匹配时仍返回带表头的 xlsx', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const exportRoutes = (await import('../src/routes/export.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(exportRoutes); });
  const token = await makeUserAndToken(app);
  const res = await app.inject({ url: '/api/export/samples?country=ZZ', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], XLSX_MIME);
  assert.ok(res.rawPayload.length > 0);
});
