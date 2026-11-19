import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGenotypes, serializeGenotypes, normalizeSample, normalizeMonth, mapPseudoGenotype } from '../src/services/fta.js';

test('基因型多值：解析/序列化/伪基因型映射', () => {
  assert.deepEqual(parseGenotypes('EU_13_A2, US-11'), ['EU_13_A2', 'US-11']);
  assert.deepEqual(parseGenotypes('["A"]'), ['A']);
  assert.deepEqual(parseGenotypes(''), []);
  assert.equal(serializeGenotypes(['A', 'B']), '["A","B"]');
  assert.equal(mapPseudoGenotype('Failed').result_status, 'Failed');
  assert.equal(mapPseudoGenotype('存疑').result_status, '存疑');
  assert.equal(mapPseudoGenotype('chk').result_status, '对照');
  assert.equal(mapPseudoGenotype('EU_8_A1').result_status, '成功');
  assert.equal(mapPseudoGenotype('failed').result_status, 'Failed');
  // 分析师命名变体（不同人手打习惯）同为 Failed
  assert.equal(mapPseudoGenotype('Z_Failed').result_status, 'Failed');
  assert.equal(mapPseudoGenotype('Z-Failed').result_status, 'Failed');
  assert.equal(mapPseudoGenotype('zfailed').result_status, 'Failed');
  assert.equal(mapPseudoGenotype('Z_Failed').genotype, null);
  assert.equal(mapPseudoGenotype('EU_13_A2').genotype, 'EU_13_A2');
});

test('规整样本：数值清洗/多值基因型/伪值优先状态', () => {
  const r = normalizeSample({
    genotype: 'EU_13_A2, EU_33_A2',
    longitude: '116.41',
    latitude: '',
    well_no: 'A12',
  });
  assert.equal(r.genotype_json, '["EU_13_A2","EU_33_A2"]');
  assert.equal(r.result_status, '成功');
  assert.equal(r.longitude, 116.41);
  assert.equal(r.latitude, null);
  assert.equal(r.well_no, null);
});

test('月份规整：英语全名/缩写/尾点/前导零 → 数字，越界与未知原样', () => {
  assert.equal(normalizeMonth('October'), '10');
  assert.equal(normalizeMonth('september'), '9');
  assert.equal(normalizeMonth('Sept.'), '9');
  assert.equal(normalizeMonth('MAY'), '5');
  assert.equal(normalizeMonth('05'), '5');
  assert.equal(normalizeMonth('13'), '13');
  assert.equal(normalizeMonth('十月'), '十月');
  assert.equal(normalizeMonth(''), '');
});

import { makeTestApp, makeUserAndToken } from './helpers.js';
test('FTA CRUD + 分页检索 + 五阶段补录', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const b = await app.inject({ method: 'POST', url: '/api/fta/batches', headers: H, payload: { send_date: '2024-03-01', send_year: '2024', card_type: 'std4', quantity: 50, card_no_start: '0001', card_no_end: '0050', recipient: 'Waqas Raza', country: 'PK' } });
  assert.equal(b.statusCode, 200); const batchId = b.json().id;

  const r = await app.inject({ method: 'POST', url: `/api/fta/batches/${batchId}/returns`, headers: H, payload: { return_date: '2025-01-10', sender: 'Waqas Raza', quantity: 30, country: 'PK' } });
  assert.equal(r.statusCode, 200);

  const c = await app.inject({ method: 'POST', url: '/api/fta/cards', headers: H, payload: { card_no: '0001', batch_id: batchId, sample_count: 2, country: 'PK', sample_year: '2024' } });
  assert.equal(c.statusCode, 200); const cardId = c.json().id;

  const s = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'PK-0001-1', card_id: cardId, well_no: 1, country: 'PK', host: 'potato', genotype: 'EU_13_A2, Failed', latitude: 31.5, longitude: 74.3 } });
  assert.equal(s.statusCode, 200); const sid = s.json().id;
  const got = (await app.inject({ url: `/api/fta/samples/${sid}`, headers: H })).json();
  assert.equal(got.result_status, 'Failed');
  assert.deepEqual(JSON.parse(got.genotype_json), ['EU_13_A2']);

  const upd = await app.inject({ method: 'PATCH', url: `/api/fta/samples/${sid}`, headers: H, payload: { extract_status: '完成', extract_date: '2025-02-01', extract_operator: '郭梅', result_status: '成功' } });
  assert.equal(upd.json().sample.extract_operator, '郭梅');
  // 手动编辑基因型必须落库（1.8.1 白名单修复）；伪值变体映射进状态
  const upd2 = await app.inject({ method: 'PATCH', url: `/api/fta/samples/${sid}`, headers: H, payload: { genotype: 'US_11, Z_Failed' } });
  assert.equal(upd2.statusCode, 200);
  assert.deepEqual(JSON.parse(upd2.json().sample.genotype_json), ['US_11']);
  assert.equal(upd2.json().sample.result_status, 'Failed');

  const page = await app.inject({ url: '/api/fta/samples?country=PK&limit=10&offset=0', headers: H });
  assert.ok(page.json().total >= 1);
  // 无编辑权限的 viewer 不能建批次
  const app2 = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const vtok = await makeUserAndToken(app2, { username: 'vv', password: 'p', role: 'viewer' });
  const denied = await app2.inject({ method: 'POST', url: '/api/fta/batches', headers: { authorization: `Bearer ${vtok}`, 'content-type': 'application/json' }, payload: { recipient: 'x' } });
  assert.equal(denied.statusCode, 403);
});

test('样品年份筛选：挂卡样品按卡 sample_year、散样按自身 collect_year，下拉选项两源并集', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const c = await app.inject({ method: 'POST', url: '/api/fta/cards', headers: H, payload: { card_no: 'T-0001', sample_count: 2, country: 'PH', sample_year: '2024' } });
  assert.equal(c.statusCode, 200); const cardId = c.json().id;
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'PH-2024-01', card_id: cardId, well_no: 1 } });
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'PH-2025-01', collect_year: '2025' } });
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'PH-2024-02', collect_year: '2024' } });

  const y24 = (await app.inject({ url: '/api/fta/samples?year=2024', headers: H })).json();
  assert.equal(y24.total, 2); // 挂卡（卡年份 2024）+ 散样（采集年 2024）
  const y25 = (await app.inject({ url: '/api/fta/samples?year=2025', headers: H })).json();
  assert.equal(y25.total, 1); // 仅散样（修复前为 0）
  assert.ok(y25.year_options.includes('2024') && y25.year_options.includes('2025'));
  assert.deepEqual(y25.collect_year_options, ['2025', '2024']); // 采集年份下拉：全样品 collect_year 去重降序
});

test('样品号自然排序：BD-2024-10 排在 BD-2024-100 前面（字典序修复）', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // 乱序插入，证明排序与录入先后（rowid）无关
  for (const no of ['BD-2024-100', 'BD-2024-1', 'BD-2024-11', 'BD-2024-10', 'CN-2024-1']) {
    const r = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: no } });
    assert.equal(r.statusCode, 200);
  }
  const nos = (j) => j.rows.map((r) => r.sample_no);

  // 缺省（不带 sort 参数）即自然序：同前缀先比序号位数再比数值
  const dflt = (await app.inject({ url: '/api/fta/samples', headers: H })).json();
  assert.deepEqual(nos(dflt), ['BD-2024-1', 'BD-2024-10', 'BD-2024-11', 'BD-2024-100', 'CN-2024-1']);

  const asc = (await app.inject({ url: '/api/fta/samples?sort=sample_no&dir=asc', headers: H })).json();
  assert.deepEqual(nos(asc), ['BD-2024-1', 'BD-2024-10', 'BD-2024-11', 'BD-2024-100', 'CN-2024-1']);

  const desc = (await app.inject({ url: '/api/fta/samples?sort=sample_no&dir=desc', headers: H })).json();
  assert.deepEqual(nos(desc), ['CN-2024-1', 'BD-2024-100', 'BD-2024-11', 'BD-2024-10', 'BD-2024-1']);

  // 非法 sort 值回退默认自然序（不 500、无注入）
  const bad = (await app.inject({ url: '/api/fta/samples?sort=1%3BDROP%20TABLE&dir=asc', headers: H })).json();
  assert.deepEqual(nos(bad), ['BD-2024-1', 'BD-2024-10', 'BD-2024-11', 'BD-2024-100', 'CN-2024-1']);
});

test('结果导入：按样品号回填基因型+状态(合并/伪值)', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const excelRoutes = (await import('../src/routes/excel.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); await f.register(excelRoutes); });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const c = await app.inject({ method: 'POST', url: '/api/fta/cards', headers: H, payload: { card_no: 'X1', sample_count: 1 } });
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'X1-1', card_id: c.json().id, country: 'CN' } });
  const M = { key: '样品编号', genotype: '基因型', date: '测序日期' };
  const r1 = await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: { target: 'fta_result', mapping: M, rows: [{ 样品编号: 'X1-1', 基因型: 'US_1', 测序日期: '2025-03-01' }] } });
  assert.equal(r1.statusCode, 200); assert.equal(r1.json().updated, 1);
  const s1 = (await app.inject({ url: '/api/fta/samples?q=X1-1', headers: H })).json().rows[0];
  assert.equal(s1.result_status, '成功'); assert.deepEqual(JSON.parse(s1.genotype_json), ['US_1']);
  await app.inject({ method: 'POST', url: '/api/excel/import', headers: H, payload: { target: 'fta_result', mapping: M, rows: [{ 样品编号: 'X1-1', 基因型: 'Failed', 测序日期: '' }] } });
  const s2 = (await app.inject({ url: '/api/fta/samples?q=X1-1', headers: H })).json().rows[0];
  assert.equal(s2.result_status, 'Failed'); assert.ok(JSON.parse(s2.genotype_json).includes('US_1'));
});
