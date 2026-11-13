import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSampleNo, normalizeNo, allocateMany, previewAllocation, seedCounters } from '../src/services/fta-numbering.js';
import { get, all, run } from '../src/db/connection.js';
import { runMigrations } from '../src/db/schema.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('parseSampleNo：拆国家码/年份/序号，CN 前两位为省码，非法返回 null', () => {
  assert.deepEqual(parseSampleNo('TH-2026-01'), { cc: 'TH', year: '2026', serial: 1 });
  assert.deepEqual(parseSampleNo('CN-2019-5320'), { cc: 'CN', year: '2019', prov: '53', serial: 20 });
  assert.deepEqual(parseSampleNo('CN-2026-53100'), { cc: 'CN', year: '2026', prov: '53', serial: 100 });
  assert.deepEqual(parseSampleNo('IDN-2024-01'), { cc: 'IDN', year: '2024', serial: 1 });
  assert.deepEqual(parseSampleNo('BD-2024-0100'), { cc: 'BD', year: '2024', serial: 100 });
  assert.equal(parseSampleNo('garbage'), null);
  assert.equal(parseSampleNo('TH-26-01'), null); // 年份非 4 位
  assert.equal(parseSampleNo('TH-2026-0'), null); // 序号 <1
  assert.equal(parseSampleNo('CN-2019-53'), null); // 无序号
  assert.equal(parseSampleNo(''), null);
});

test('normalizeNo：去 - 空格 _ . 并大写（导入匹配统一入口）', () => {
  assert.equal(normalizeNo('BD-2024-01'), 'BD202401');
  assert.equal(normalizeNo('bd202401'), 'BD202401');
  assert.equal(normalizeNo('BD 2024_01'), 'BD202401');
  assert.equal(normalizeNo('CN-2019-5320'), 'CN20195320');
  assert.equal(normalizeNo('cn.2019.5320'), 'CN20195320');
});

test('allocateMany：连续编号/跨年归01/CN按省隔离/99→100进位/缺省报错', async () => {
  await makeTestApp();
  assert.deepEqual(allocateMany({ country: 'TH', year: '2026', count: 4 }),
    ['TH-2026-01', 'TH-2026-02', 'TH-2026-03', 'TH-2026-04']);
  assert.deepEqual(allocateMany({ country: 'TH', year: '2027', count: 1 }), ['TH-2027-01']); // 次年归 01
  assert.deepEqual(allocateMany({ country: 'CN', year: '2026', province: '云南省', count: 2 }),
    ['CN-2026-5301', 'CN-2026-5302']);
  assert.deepEqual(allocateMany({ country: 'CN', year: '2026', province: '黑龙江省', count: 2 }),
    ['CN-2026-2301', 'CN-2026-2302']); // 互不串号
  run('INSERT INTO fta_no_counter (scope, next_no) VALUES (?,?)', ['TH-2025', 98]);
  assert.deepEqual(allocateMany({ country: 'TH', year: '2025', count: 3 }),
    ['TH-2025-98', 'TH-2025-99', 'TH-2025-100']); // 99→100 进位
  assert.throws(() => allocateMany({ country: 'CN', year: '2026', count: 1 }), /省份/);
  assert.throws(() => allocateMany({ country: 'CN', year: '2026', province: '火星省', count: 1 }), /省份/);
  assert.deepEqual(allocateMany({ country: 'TH', year: '2026', count: 1 }), ['TH-2026-05']); // 接着分配
});

test('previewAllocation：只按当前计数器计算，不落库不推进', async () => {
  await makeTestApp();
  const a = previewAllocation({ country: 'TH', year: '2026', count: 2 });
  assert.deepEqual(a, ['TH-2026-01', 'TH-2026-02']);
  assert.deepEqual(previewAllocation({ country: 'TH', year: '2026', count: 2 }), a);
  assert.deepEqual(previewAllocation({ country: 'CN', year: '2026', province: '云南省', count: 1 }), ['CN-2026-5301']);
  assert.equal(get('SELECT COUNT(*) c FROM fta_no_counter').c, 0); // 两次调用后计数器仍为空
});

test('seedCounters：按存量 max+1 播种，重跑不回退已分配计数器', async () => {
  await makeTestApp();
  run(`INSERT INTO fta_sample (id, sample_no) VALUES ('s1', 'CN-2019-5320')`);
  run(`INSERT INTO fta_sample (id, sample_no) VALUES ('s2', 'TH-2019-100')`);
  assert.equal(seedCounters(), 2);
  // next_no 存省内序号计数：CN-2019-5320 = 序号 20 → 下一序号 21（下一编号 CN-2019-5321）
  assert.equal(get(`SELECT next_no v FROM fta_no_counter WHERE scope='CN-2019-53'`).v, 21);
  assert.equal(get(`SELECT next_no v FROM fta_no_counter WHERE scope='TH-2019'`).v, 101);
  assert.deepEqual(allocateMany({ country: 'CN', year: '2019', province: '云南省', count: 1 }), ['CN-2019-5321']);
  // 分配新样品 101 并落库后重跑播种：计数器停在 102，不回退
  assert.deepEqual(allocateMany({ country: 'TH', year: '2019', count: 1 }), ['TH-2019-101']);
  run(`INSERT INTO fta_sample (id, sample_no) VALUES ('s3', 'TH-2019-101')`);
  seedCounters();
  assert.equal(get(`SELECT next_no v FROM fta_no_counter WHERE scope='TH-2019'`).v, 102);
  // 计数器被推高（如人工占用）后重跑播种也不降
  run(`UPDATE fta_no_counter SET next_no=105 WHERE scope='TH-2019'`);
  seedCounters();
  assert.equal(get(`SELECT next_no v FROM fta_no_counter WHERE scope='TH-2019'`).v, 105);
});

test('迁移清洗：尾部换行/空格 trim 成功；trim 后冲突者保留原样', async () => {
  await makeTestApp();
  run(`INSERT INTO fta_sample (id, sample_no) VALUES ('d1', 'CN-2019-5301\n')`);
  run(`INSERT INTO fta_card (id, card_no) VALUES ('d2', ' TH-2026-09 ')`);
  // 冲突组：干净值 + 脏值 trim 后撞车 → 脏者跳过不清洗
  run(`INSERT INTO fta_sample (id, sample_no) VALUES ('d3', 'BD-2024-05')`);
  run(`INSERT INTO fta_sample (id, sample_no) VALUES ('d4', 'BD-2024-05\n')`);
  runMigrations(); // 迁移幂等可重跑：清洗 → 播种按此顺序再执行
  assert.equal(get(`SELECT sample_no v FROM fta_sample WHERE id='d1'`).v, 'CN-2019-5301');
  assert.equal(get(`SELECT card_no v FROM fta_card WHERE id='d2'`).v, 'TH-2026-09');
  assert.equal(get(`SELECT sample_no v FROM fta_sample WHERE id='d3'`).v, 'BD-2024-05');
  assert.equal(get(`SELECT sample_no v FROM fta_sample WHERE id='d4'`).v, 'BD-2024-05\n');
});

test('POST /api/fta/registries + 预览路由：建卡建样/return流水/CN省码/权限', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // 预览（任何分配之前）：结果确定且不落库
  const p1 = await app.inject({ url: '/api/fta/numbering/preview?country=TH&year=2026&sample_count=2&quantity=2', headers: H });
  assert.equal(p1.statusCode, 200);
  assert.deepEqual(p1.json().card_nos, ['TH-2026-01', 'TH-2026-03']);
  assert.deepEqual(p1.json().sample_nos, ['TH-2026-01', 'TH-2026-02', 'TH-2026-03', 'TH-2026-04']);
  assert.equal(p1.json().total_samples, 4);
  const p2 = await app.inject({ url: '/api/fta/numbering/preview?country=TH&year=2026&sample_count=2&quantity=2', headers: H });
  assert.deepEqual(p2.json(), p1.json());
  assert.equal(get('SELECT COUNT(*) c FROM fta_no_counter').c, 0);
  assert.equal((await app.inject({ url: '/api/fta/numbering/preview?country=TH&year=26&sample_count=2&quantity=2', headers: H })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/fta/numbering/preview?country=TH&year=2026&sample_count=9&quantity=2', headers: H })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/fta/numbering/preview?country=TH&year=2026&sample_count=2&quantity=300', headers: H })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/fta/numbering/preview?country=CN&year=2026&sample_count=2&quantity=1', headers: H })).statusCode, 400);
  // 国家码统一 2 位（ISO 3166-1 alpha-2）：3 位码拒绝（防 IDN/GEO/IND 类旧码再犯）
  const p3 = await app.inject({ url: '/api/fta/numbering/preview?country=IDN&year=2026&sample_count=2&quantity=2', headers: H });
  assert.equal(p3.statusCode, 400);
  assert.match(p3.json().error, /2 位字母/);

  // 登记 TH 2卡×2样 + 快递信息
  const r = await app.inject({ method: 'POST', url: '/api/fta/registries', headers: H, payload: {
    received_date: '2026-11-11', year: '2026', country: 'TH', card_type: 'mini2', sample_count: 2,
    quantity: 2, courier: 'DHL', sender: 'Boonmee', tracking_no: 'TH123', note: '第一批',
  } });
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.equal(body.card_count, 2);
  assert.equal(body.sample_count_total, 4);
  assert.deepEqual(body.card_nos, ['TH-2026-01', 'TH-2026-03']);
  assert.deepEqual(body.sample_nos, ['TH-2026-01', 'TH-2026-02', 'TH-2026-03', 'TH-2026-04']);
  assert.ok(body.return_id);
  const ret = get('SELECT * FROM fta_return WHERE id=?', [body.return_id]);
  assert.equal(ret.quantity, 2); // quantity = 卡片数
  assert.equal(ret.return_year, '2026');
  assert.equal(ret.sender, 'Boonmee');
  const cards = all('SELECT * FROM fta_card ORDER BY card_no');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].card_no, 'TH-2026-01');
  assert.equal(cards[0].sample_count, 2);
  assert.equal(cards[0].sample_year, '2026');
  assert.equal(cards[0].return_date, '2026-11-11');
  assert.ok(cards.every(c => c.return_id === body.return_id));
  const samples = all('SELECT * FROM fta_sample ORDER BY sample_no');
  assert.equal(samples.length, 4);
  assert.deepEqual(samples.map(s => s.sample_no), ['TH-2026-01', 'TH-2026-02', 'TH-2026-03', 'TH-2026-04']);
  assert.deepEqual(samples.filter(s => s.card_id === cards[0].id).map(s => s.well_no).sort(), [1, 2]);
  assert.ok(samples.every(s => s.country === 'TH'));

  // CN 登记：卡/样省份存「码 省名」，与 TH 计数器互不影响
  const r2 = await app.inject({ method: 'POST', url: '/api/fta/registries', headers: H, payload: {
    received_date: '2026-11-11', year: '2019', country: 'CN', province: '云南省', sample_count: 2, quantity: 1,
  } });
  assert.equal(r2.statusCode, 200);
  assert.deepEqual(r2.json().card_nos, ['CN-2019-5301']);
  const cnCard = get(`SELECT * FROM fta_card WHERE card_no='CN-2019-5301'`);
  assert.equal(cnCard.province, '53 云南省');
  const cnSamples = all('SELECT * FROM fta_sample WHERE card_id=? ORDER BY well_no', [cnCard.id]);
  assert.deepEqual(cnSamples.map(s => s.sample_no), ['CN-2019-5301', 'CN-2019-5302']);
  assert.equal(cnSamples[0].province, '53 云南省');

  // 校验失败：CN 缺省份 400 / 非法年份 400 / 3 位国家码 400
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/registries', headers: H, payload: { year: '2026', country: 'CN', sample_count: 2, quantity: 1 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/registries', headers: H, payload: { year: '26', country: 'TH', sample_count: 2, quantity: 1 } })).statusCode, 400);
  const r3 = await app.inject({ method: 'POST', url: '/api/fta/registries', headers: H, payload: { year: '2026', country: 'IDN', sample_count: 2, quantity: 1 } });
  assert.equal(r3.statusCode, 400);
  assert.match(r3.json().error, /2 位字母/);
  assert.equal(get('SELECT COUNT(*) c FROM fta_sample WHERE country=\'IDN\'').c, 0); // 未写入任何 3 位码数据

  // operator 403
  const opTok = await makeUserAndToken(app, { username: 'op1', password: 'p', role: 'operator' });
  const denied = await app.inject({ method: 'POST', url: '/api/fta/registries', headers: { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' }, payload: { year: '2026', country: 'TH', sample_count: 2, quantity: 1 } });
  assert.equal(denied.statusCode, 403);
});
