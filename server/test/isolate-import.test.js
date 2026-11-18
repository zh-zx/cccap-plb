import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 菌株库 Excel 批量导入（按菌株号新增/更新）+ 模板下载
test('菌株导入：按菌株号 upsert；模板下载返回 xlsx', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const excelRoutes = (await import('../src/routes/excel.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(excelRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // 首次导入：两行均为新增
  const r1 = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'isolate', mapping: {},
    rows: [
      { 菌株号: 'IMP-1', 国别: 'CN', 寄主: '马铃薯' },
      { 菌株号: 'IMP-2', 国别: '中国JP', 地区: '北海道', 分离年份: '2020' },
    ],
  } });
  assert.equal(r1.statusCode, 200);
  const j1 = r1.json();
  assert.equal(j1.updated, 2);      // updated(=inserted)
  assert.equal(j1.skipped, 0);
  assert.equal(j1.errors.length, 0);

  // 校验落库：寄主中文 → code，国别「中国JP」→ JP
  const list = (await app.inject({ url: '/api/isolates?q=IMP-', headers: H })).json();
  const imp1 = list.rows.find(r => r.isolate_no === 'IMP-1');
  const imp2 = list.rows.find(r => r.isolate_no === 'IMP-2');
  assert.equal(imp1.country, 'CN'); assert.equal(imp1.host, 'potato');
  assert.equal(imp2.country, 'JP'); assert.equal(imp2.region, '北海道'); assert.equal(imp2.isolation_year, '2020');

  // 二次导入：同菌株号改国别 → 更新，不新增
  const r2 = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'isolate', mapping: {},
    rows: [{ 菌株号: 'IMP-1', 国别: 'US' }],
  } });
  assert.equal(r2.json().updated, 1);
  const got = (await app.inject({ url: `/api/isolates/${imp1.id}`, headers: H })).json();
  assert.equal(got.isolate.country, 'US');
  assert.equal(got.isolate.host, 'potato');   // 未提供的字段保持不变
  const total = (await app.inject({ url: '/api/isolates', headers: H })).json().total;
  assert.equal(total, 2);                     // 未重复插入

  // 缺「菌株号」列 → 400
  const bad = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'isolate', mapping: {}, rows: [{ 国别: 'CN' }],
  } });
  assert.equal(bad.statusCode, 400);

  // 新表头（v1.16 起）：行内无「国别」列 → 「地区」=国别、「省/州」=region（旧格式见上：有「国别」时「地区」=region）
  const r3 = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'isolate', mapping: {}, rows: [{ 菌株号: 'IMP-3', 地区: 'TW', '省/州': '南投' }],
  } });
  assert.equal(r3.statusCode, 200);
  const imp3 = (await app.inject({ url: '/api/isolates?q=IMP-3', headers: H })).json().rows[0];
  assert.equal(imp3.country, 'TW');
  assert.equal(imp3.region, '南投');

  // 模板下载：200 + xlsx 非空
  const tpl = await app.inject({ url: '/api/excel/template/isolate', headers: H });
  assert.equal(tpl.statusCode, 200);
  assert.ok(tpl.rawPayload && tpl.rawPayload.length > 0);
  assert.match(tpl.headers['content-disposition'] || '', /isolate-import-template\.xlsx/);
  // 未知模板 → 404
  const tpl404 = await app.inject({ url: '/api/excel/template/nope', headers: H });
  assert.equal(tpl404.statusCode, 404);
});
