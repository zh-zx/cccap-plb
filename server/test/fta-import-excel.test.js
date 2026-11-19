import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';
import { previewItems } from '../src/services/label-render.js';

// FTA 发卡批次 / 样品信息 Excel 批量导入（按批次号/样品编号 upsert）+ 模板下载 + 打印数据源
test('FTA 批次/样品 Excel 导入：upsert + 模板 + 打印数据源', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const excelRoutes = (await import('../src/routes/excel.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes); await f.register(excelRoutes);
    await f.register(labelRoutes); await f.register(printRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // ── 批次：首次导入新增；卡片类型中文名→code，国别尾部字母提取 ──
  const b1 = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_batch', mapping: {},
    rows: [{ 批次号: 'B-IMP-1', 发卡日期: '2024-05-01', 发卡年份: '2024', 卡片类型: '4样品标准卡',
      发卡数量: '50', 编号起: '0001', 编号止: '0050', 领用人: 'Waqas', 国别: '中国PK', 快递公司: 'DHL', 快递单号: 'TRK1' }],
  } });
  assert.equal(b1.statusCode, 200);
  assert.equal(b1.json().updated, 1);
  assert.equal(b1.json().skipped, 0);
  assert.equal(b1.json().errors.length, 0);
  const batch1 = (await app.inject({ url: '/api/fta/batches?q=B-IMP-1', headers: H })).json().rows.find(r => r.batch_no === 'B-IMP-1');
  assert.equal(batch1.card_type, 'std4');
  assert.equal(batch1.country, 'PK');
  assert.equal(batch1.quantity, 50);

  // 二次导入：同批次号改领用人 → 更新，未提供字段不变，不新增
  const b2 = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_batch', mapping: {}, rows: [{ 批次号: 'B-IMP-1', 领用人: 'Alice' }],
  } });
  assert.equal(b2.json().updated, 1);
  const batch2 = (await app.inject({ url: '/api/fta/batches?q=B-IMP-1', headers: H })).json().rows.find(r => r.batch_no === 'B-IMP-1');
  assert.equal(batch2.recipient, 'Alice');
  assert.equal(batch2.country, 'PK');   // 未提供的字段保持不变
  assert.equal((await app.inject({ url: '/api/fta/batches', headers: H })).json().total, 1); // 未重复插入

  // ── 样品：基因型含伪值 Failed → 结果状态 Failed + genotype_json 去伪值 ──
  const s1 = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_sample', mapping: {},
    rows: [{ 样品编号: 'S-IMP-1', 国别: '中国CN', 寄主: 'potato', 品种: 'Désirée', 采样人: '郭梅', 采集年: '2024', 经度: '116.41', 纬度: '39.9', 基因型: 'EU_13_A2, Failed' }],
  } });
  assert.equal(s1.statusCode, 200);
  assert.equal(s1.json().updated, 1);
  const sample = (await app.inject({ url: '/api/fta/samples?q=S-IMP-1', headers: H })).json().rows[0];
  assert.equal(sample.result_status, 'Failed');
  assert.deepEqual(JSON.parse(sample.genotype_json), ['EU_13_A2']);
  assert.equal(sample.country, 'CN');
  assert.equal(sample.longitude, 116.41);

  // 二次导入：同样品编号只给结果状态 → 更新，基因型保持不变
  await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_sample', mapping: {}, rows: [{ 样品编号: 'S-IMP-1', 结果状态: '成功' }],
  } });
  const sample2 = (await app.inject({ url: '/api/fta/samples?q=S-IMP-1', headers: H })).json().rows[0];
  assert.equal(sample2.result_status, '成功');
  assert.deepEqual(JSON.parse(sample2.genotype_json), ['EU_13_A2']);

  // ── 缺关键列 → 400 ──
  const badBatch = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: { target: 'fta_batch', mapping: {}, rows: [{ 领用人: 'x' }] } });
  assert.equal(badBatch.statusCode, 400);
  const badSample = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: { target: 'fta_sample', mapping: {}, rows: [{ 国别: 'CN' }] } });
  assert.equal(badSample.statusCode, 400);

  // ── 行级错误带 Excel 行号（第 1 行是表头，数据从第 2 行起）+ 保留原始行 ──
  const errRun = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_sample', mapping: {},
    rows: [{ 样品编号: 'S-ERR-A', 寄主: 'potato' }, { 样品编号: '' }, { 样品编号: 'S-ERR-B', 寄主: 'tomato' }],
  } });
  assert.equal(errRun.statusCode, 200);
  const errs = errRun.json().errors;
  assert.equal(errs.length, 1);
  assert.equal(errs[0].rowNo, 3);            // 第 3 行（表头 1 行 + 前两行数据）
  assert.equal(errs[0].error, '缺少样品编号');
  assert.equal(errs[0].row?.样品编号 ?? '', '');
  assert.equal(errRun.json().updated, 2);    // 其余两行正常写入

  // ── 模板下载：两目标均 200 + xlsx 非空 ──
  for (const t of ['fta_batch', 'fta_sample']) {
    const tpl = await app.inject({ url: `/api/excel/template/${t}`, headers: H });
    assert.equal(tpl.statusCode, 200);
    assert.ok(tpl.rawPayload && tpl.rawPayload.length > 0);
    assert.match(tpl.headers['content-disposition'] || '', new RegExp(`${t}-import-template\\.xlsx`));
  }

  // ── 打印数据源：previewItems('fta_sample', id) 返回样品字段 ──
  const items = await previewItems('fta_sample', sample.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].code, 'S-IMP-1');
  assert.equal(items[0].sample_no, 'S-IMP-1');
  assert.equal(items[0].country, 'CN');
  assert.equal(items[0].province, null);
  assert.equal(items[0].host, 'potato');
  assert.equal(items[0].variety, 'Désirée');
  assert.equal(items[0].sampler, '郭梅');
  assert.equal(items[0].collect_year, '2024');
  assert.equal(items[0].genotype, 'EU_13_A2');
  assert.equal(items[0].result_status, '成功');
  assert.equal(items[0].latitude, 39.9);

  // ── POST /api/print kind=fta_sample → 200 job（无代理，入队）──
  const tplId = (await app.inject({ method: 'POST', url: '/api/labels/templates', headers: H, payload: { name: 'FTA-T', elements: [{ type: 'text', x: 1, y: 1, bind: 'code' }] } })).json().id;
  const p = await app.inject({ method: 'POST', url: '/api/print', headers: H, payload: { templateId: tplId, kind: 'fta_sample', ids: [sample.id] } });
  assert.equal(p.statusCode, 200);
  assert.equal(p.json().count, 1);
  assert.equal(p.json().delivered, false);
});

// 新表头「地区」（v1.16 起模板/导出统一）与旧表头「国别」双兼容 + 批次服务端排序
test('FTA 批次/样品导入：新表头「地区」双兼容；批次列头排序', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const excelRoutes = (await import('../src/routes/excel.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes); await f.register(excelRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // 新表头「地区」=国别（旧表头「国别」路径见上一组用例）
  const imp = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_batch', mapping: {},
    rows: [
      { 批次号: 'B-NEW-1', 发卡日期: '2024-05-01', 领用人: 'Taiwan-Peer', 地区: '中国TW' },
      { 批次号: 'B-NEW-2', 发卡日期: '2023-01-01', 领用人: 'Alice', 地区: '中国PK' },
    ],
  } });
  assert.equal(imp.statusCode, 200);
  assert.equal(imp.json().updated, 2);
  const list = (await app.inject({ url: '/api/fta/batches', headers: H })).json().rows;
  assert.equal(list.find(r => r.batch_no === 'B-NEW-1').country, 'TW');
  assert.equal(list.find(r => r.batch_no === 'B-NEW-2').country, 'PK');

  const s = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_sample', mapping: {}, rows: [{ 样品编号: 'S-NEW-1', 地区: '中国CN', 寄主: 'potato' }],
  } });
  assert.equal(s.statusCode, 200);
  const sample = (await app.inject({ url: '/api/fta/samples?q=S-NEW-1', headers: H })).json().rows[0];
  assert.equal(sample.country, 'CN');

  // 服务端排序：send_date 升/降序翻转；聚合别名 returned_qty 可排；非法列回退默认（不报错）
  const asc = (await app.inject({ url: '/api/fta/batches?sort=send_date&dir=asc', headers: H })).json().rows;
  assert.equal(asc[0].batch_no, 'B-NEW-2');
  const desc = (await app.inject({ url: '/api/fta/batches?sort=send_date&dir=desc', headers: H })).json().rows;
  assert.equal(desc[0].batch_no, 'B-NEW-1');
  assert.equal((await app.inject({ url: '/api/fta/batches?sort=returned_qty', headers: H })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/fta/batches?sort=1;DROP', headers: H })).statusCode, 200);
});

test('样品 Excel 导入：采集月英语月份（October）→ 数字入库', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const excelRoutes = (await import('../src/routes/excel.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes); await f.register(excelRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const r = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: {
    target: 'fta_sample', mapping: {}, rows: [{ 样品编号: 'PH-2025-77', 采集月: 'October' }],
  } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().updated, 1);
  const s = (await app.inject({ url: '/api/fta/samples?q=PH-2025-77', headers: H })).json().rows[0];
  assert.equal(s.collect_month, '10');
});
