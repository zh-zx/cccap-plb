import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as XLSX from 'xlsx';
import { makeTestApp, makeUserAndToken } from './helpers.js';
import { parseWorkbook, detectIdentity } from '../src/services/fta-sampling-import.js';
import { normalizeNo } from '../src/services/fta-numbering.js';
import { get } from '../src/db/connection.js';

// F2 采样信息表导入：解析（3 行表头 + 空行过滤）→ 身份检测（样品号/卡号/needs_prep）→ 映射 → 预览/确认。

// 真实结构 21 列（'Fungicide used or none ' 尾带空格）
const HEADERS = ['FTA Card No.', 'Submitter', 'email address', 'Sample type', 'Collection year', 'Collection month', 'Collection day', 'Collector', 'Institution', 'Host', 'Cultivar', 'Growth stage', 'Country', 'Region', 'Location', 'Latitude', 'Longitude', 'Altitude', 'Site', 'Comment', 'Fungicide used or none '];

function formRow(over = {}) {
  return {
    'FTA Card No.': 1, Submitter: 'Boonmee', 'email address': 'b@mail.co', 'Sample type': 'D',
    'Collection year': 2026, 'Collection month': 2, 'Collection day': 18, Collector: 'Thippawan',
    Institution: 'Futurefarm', Host: 'Potato', Cultivar: 'Spunta', 'Growth stage': 'Early', Country: 'TH',
    Region: 'Northern', Location: 'Chiang Mai', Latitude: 19.7326, Longitude: 99.1577, Altitude: '',
    Site: 'Trial', Comment: 'Dry season', 'Fungicide used or none ': 'used', ...over,
  };
}

// 现场生成 xlsx：表头 + 类型串行 + example 行 + 数据行 + 500 格式化空行（模拟泰国表拖满空行）
// withExample=false 模拟不丹式文件（无 example 行，第 3 行即数据）
function makeXlsx(rows, extraHeader = null, withExample = true) {
  const headers = extraHeader ? [...HEADERS, extraHeader] : HEADERS;
  const types = ['integer', 'text', 'text', 'acronym', 'integer', 'integer', 'integer', 'string[100]', 'string[100]', 'acronym', 'string[100]', 'acronym', 'string[2]', 'string[50]', 'string[200]', 'float', 'float', 'float', 'acronym', 'text', 'text'];
  const aoa = [headers, extraHeader ? [...types, 'text'] : types,
    ...(withExample ? [['example', 'Louise Cooke', 'x@y.z', 'D', 2018, 4, 13, 'Name', 'JHI', 'potato', 'Desiree', 'vb', 'UZ', '', 'Tashkent', 51.37, 1.3, '', 'Conv', '', '', ...(extraHeader ? [''] : [])]] : []),
    ...rows.map(r => headers.map(h => (r[h] ?? ''))),
  ];
  for (let i = 0; i < 500; i++) aoa.push(new Array(headers.length).fill(''));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// 手工拼 multipart（file + mode 字段），无 form-data 依赖
function multipartBody(fields, filename, buf, boundary = '----plbF2Boundary') {
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`, 'latin1'), buf, Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function setup() {
  // 归档目录指到临时数据目录，不污染真实 server/data/uploads
  process.env.PLB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-f2-'));
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => {
    const multipart = (await import('@fastify/multipart')).default;
    await f.register(multipart, { limits: { fileSize: 100 * 1024 * 1024 } }); // F2 上传依赖 req.parts()
    await f.register(authRoutes); await f.register(ftaRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}` };
  // 登记两卡各 2 样：TH-2026-01..04（卡号 = 首样品号）
  const r = await app.inject({ method: 'POST', url: '/api/fta/registries', headers: { ...H, 'content-type': 'application/json' }, payload: { received_date: '2026-11-11', year: '2026', country: 'TH', sample_count: 2, quantity: 2 } });
  assert.equal(r.statusCode, 200);
  return { app, H };
}

async function upload(app, H, rows, extraHeader = 'System Sample No.', mode = 'fill_blank') {
  const mp = multipartBody({ mode }, 'form.xlsx', makeXlsx(rows, extraHeader));
  return app.inject({ method: 'POST', url: '/api/fta/sampling-import', headers: { ...H, ...mp.headers }, payload: mp.payload });
}
const confirm = (app, H, id, mode = 'fill_blank') => app.inject({ method: 'POST', url: `/api/fta/sampling-import/${id}/confirm`, headers: { ...H, 'content-type': 'application/json' }, payload: { mode } });
const sampleOf = async (app, H, no) => (await app.inject({ url: `/api/fta/samples?q=${no}`, headers: H })).json().rows[0];

test('parseWorkbook：表头/类型串/example 行识别，空行过滤，列名尾空格 trim，原值类型保留', () => {
  const buf = makeXlsx([formRow({ 'FTA Card No.': 1 }), formRow({ 'FTA Card No.': 2, 'Collection year': 2025, Host: 'Tomato' })], 'System Sample No.');
  const { headers, rows } = parseWorkbook(buf);
  assert.equal(headers.length, 22); // 21 列 + 前置处理加的编号列
  assert.ok(headers.includes('Fungicide used or none')); // 尾空格被 trim
  assert.equal(rows.length, 2); // 类型串行 / example 行被跳过，500 空行被过滤
  assert.equal(rows[0].row_index, 4); // Excel 第 4 行（1 表头 2 类型 3 example）
  assert.equal(rows[0].cells['Collection year'], 2026); // 数字原值
  assert.equal(rows[0].cells['Fungicide used or none'], 'used');
  assert.equal(rows[1].cells['Host'], 'Tomato');
});

test('parseWorkbook：不丹式无 example 行（第 3 行即数据）也不丢行', () => {
  const buf = makeXlsx([formRow({ 'FTA Card No.': 1707259601 })], null, false);
  const { rows } = parseWorkbook(buf);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cells['FTA Card No.'], 1707259601);
});

test('parseWorkbook：找不到表头 → 报错提示', () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['a', 'b'], [1, 2]]), 'S');
  assert.throws(() => parseWorkbook(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })), /表头/);
});

test('detectIdentity：样品号直配 / 卡首号全两栖判按卡 / 纯序号与时间戳判 needs_prep / 比例不足不猜', () => {
  const sampleIndex = new Map(['TH-2026-01', 'TH-2026-02', 'TH-2026-03', 'TH-2026-04'].map(n => [normalizeNo(n), { sample_no: n }]));
  const cardIndex = new Map(['TH-2026-01', 'TH-2026-03'].map(n => [normalizeNo(n), { card_no: n }]));
  // 只含非卡首样品号 → 样品直配
  const r1 = detectIdentity([{ cells: { Ref: 'TH-2026-02' } }, { cells: { Ref: 'TH-2026-04' } }], sampleIndex, cardIndex);
  assert.equal(r1.kind, 'sample'); assert.equal(r1.column, 'Ref');
  // 值全是卡首号（样品号与卡号同串）→ 按卡对齐
  const r2 = detectIdentity([{ cells: { Ref: 'TH-2026-01' } }, { cells: { Ref: 'TH-2026-03' } }], sampleIndex, cardIndex);
  assert.equal(r2.kind, 'card');
  // 混合（含非卡首样品号）→ 仍判样品直配
  const r3 = detectIdentity([{ cells: { Ref: 'TH-2026-01' } }, { cells: { Ref: 'TH-2026-02' } }], sampleIndex, cardIndex);
  assert.equal(r3.kind, 'sample');
  // 泰国式纯序号 / 不丹式 10 位时间戳 → 无法判定
  assert.equal(detectIdentity([{ cells: { 'FTA Card No.': 1 } }, { cells: { 'FTA Card No.': 2 } }], sampleIndex, cardIndex).kind, 'none');
  assert.equal(detectIdentity([{ cells: { 'FTA Card No.': 1707259601 } }], sampleIndex, cardIndex).kind, 'none');
  // 命中比例 50% < 60% 门槛 → 不猜
  assert.equal(detectIdentity([{ cells: { Ref: 'TH-2026-02' } }, { cells: { Ref: 'XX-9999-99' } }], sampleIndex, cardIndex).kind, 'none');
});

test('采样导入：样品号直配 → 预览不写样 → confirm(fill_blank) 写入且 sampling_json 存全行', async () => {
  const { app, H } = await setup();
  const prep = 'System Sample No.';
  const rows = [
    formRow({ 'FTA Card No.': 101, [prep]: 'TH-2026-01', Host: 'Potato', Cultivar: 'Atlantic', Collector: 'Somchai', Location: 'Fang', Latitude: 19.93, Longitude: 99.24 }),
    formRow({ 'FTA Card No.': 102, [prep]: 'TH-2026-02', 'Collection month': 3, 'Collection day': 5, Host: 'Tomato', Country: 'THA' }),
    formRow({ 'FTA Card No.': 103, [prep]: 'TH-2026-99' }), // 系统没有 → 未匹配
  ];
  const up = await upload(app, H, rows, prep);
  assert.equal(up.statusCode, 200);
  const body = up.json();
  assert.equal(body.total_rows, 3);
  assert.equal(body.identity.kind, 'sample');
  assert.equal(body.identity.column, prep);
  assert.equal(body.matched.length, 2);
  assert.deepEqual(body.country_map, { THA: 'TH' }); // alpha-3 归一并报告
  assert.equal(body.unmatched.length, 1);
  assert.match(body.unmatched[0].reason, /TH-2026-99/);
  const m1 = body.matched[0];
  assert.equal(m1.sample_no, 'TH-2026-01');
  assert.deepEqual(m1.will_update.host, [null, 'potato']); // 寄主小写规整
  assert.deepEqual(m1.will_update.latitude, [null, 19.93]);
  assert.deepEqual(m1.will_update.old_card_no, [null, '101']); // 表内卡号原值 → 旧卡片编号
  // 未确认前绝不写样品
  const before = await sampleOf(app, H, 'TH-2026-01');
  assert.equal(before.host, null);
  assert.equal(before.sampling_json, null);
  // 确认（仅补空）
  const cf = await confirm(app, H, body.import_id, 'fill_blank');
  assert.equal(cf.statusCode, 200);
  assert.equal(cf.json().updated, 2);
  const s1 = await sampleOf(app, H, 'TH-2026-01');
  assert.equal(s1.host, 'potato');
  assert.equal(s1.variety, 'Atlantic');
  assert.equal(s1.sampler, 'Somchai');
  assert.equal(s1.nearby_town, 'Fang');
  assert.equal(s1.latitude, 19.93);
  assert.equal(s1.longitude, 99.24);
  assert.equal(s1.country, 'TH');
  assert.equal(s1.old_card_no, '101');
  const js = JSON.parse(s1.sampling_json);
  assert.equal(js['Submitter'], 'Boonmee'); // 整行 21 列原值无损存档
  assert.equal(js['Collection year'], 2026);
  assert.equal(js['Fungicide used or none'], 'used');
  const s2 = await sampleOf(app, H, 'TH-2026-02');
  assert.equal(s2.collect_month, '3');
  assert.equal(s2.host, 'tomato');
  // 归档：fta_import 记录 + uploads 文件存在 + meta 含确认信息
  const imports = (await app.inject({ url: '/api/fta/imports', headers: H })).json().rows;
  assert.equal(imports.length, 1);
  assert.equal(imports[0].kind, 'sampling');
  assert.equal(imports[0].matched_count, 2);
  assert.ok(fs.existsSync(imports[0].stored_path));
  assert.ok(imports[0].meta_json.includes('"identity"'));
  assert.ok(imports[0].meta_json.includes('"confirmed_at"'));
});

test('采样导入：只含系统卡号列 → 按卡对齐，同卡 2 样都更新（overwrite）', async () => {
  const { app, H } = await setup();
  const rows = [
    formRow({ 'FTA Card No.': 7, 'System Sample No.': 'TH-2026-01', Host: 'Potato', Cultivar: 'Kennebec' }),
    formRow({ 'FTA Card No.': 8, 'System Sample No.': 'TH-2026-03', Host: 'Potato' }),
  ];
  const up = await upload(app, H, rows);
  assert.equal(up.statusCode, 200);
  const body = up.json();
  assert.equal(body.identity.kind, 'card'); // 值全是卡首号 → 按卡
  assert.deepEqual(body.matched.map(m => m.sample_no).sort(), ['TH-2026-01', 'TH-2026-02', 'TH-2026-03', 'TH-2026-04']);
  const cf = await confirm(app, H, body.import_id, 'overwrite');
  assert.equal(cf.statusCode, 200);
  assert.equal(cf.json().updated, 4);
  const s2 = await sampleOf(app, H, 'TH-2026-02');
  assert.equal(s2.host, 'potato'); // 卡上第 2 样同样被下发
  assert.equal(s2.old_card_no, '7');
  const s4 = await sampleOf(app, H, 'TH-2026-04');
  assert.equal(s4.old_card_no, '8');
});

test('采样导入：BTN→BT 归一并写入空国家样品；经纬度/年月日入列', async () => {
  const { app, H } = await setup();
  const mk = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: { ...H, 'content-type': 'application/json' }, payload: { sample_no: 'BT-2025-01' } });
  assert.equal(mk.statusCode, 200);
  const rows = [formRow({ 'FTA Card No.': 1707259601, 'Collection year': 2025, 'Collection month': 5, 'Collection day': 13, Country: 'BTN', Host: 'Potato', Latitude: 27.892, 'System Sample No.': 'BT-2025-01' })];
  const up = await upload(app, H, rows);
  assert.equal(up.statusCode, 200);
  assert.deepEqual(up.json().country_map, { BTN: 'BT' });
  const cf = await confirm(app, H, up.json().import_id);
  assert.equal(cf.statusCode, 200);
  const s = await sampleOf(app, H, 'BT-2025-01');
  assert.equal(s.country, 'BT');
  assert.equal(s.collect_year, '2025');
  assert.equal(s.collect_day, '13');
  assert.equal(s.latitude, 27.892);
  assert.equal(s.old_card_no, '1707259601');
});

test('采样导入：英语月份（October）→ 数字月份入列', async () => {
  const { app, H } = await setup();
  const mk = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: { ...H, 'content-type': 'application/json' }, payload: { sample_no: 'PH-2025-01' } });
  assert.equal(mk.statusCode, 200);
  const rows = [formRow({ 'FTA Card No.': 9001, 'Collection year': 2025, 'Collection month': 'October', 'Collection day': 8, Country: 'PH', 'System Sample No.': 'PH-2025-01' })];
  const up = await upload(app, H, rows);
  assert.equal(up.statusCode, 200);
  const cf = await confirm(app, H, up.json().import_id);
  assert.equal(cf.statusCode, 200);
  const s = await sampleOf(app, H, 'PH-2025-01');
  assert.equal(s.collect_month, '10');
});

test('needs_prep：表内卡号是纯序号/时间戳 → 422 + 对照清单，仍归档，样品不变', async () => {
  const { app, H } = await setup();
  const up1 = await upload(app, H, [formRow({ 'FTA Card No.': 1 }), formRow({ 'FTA Card No.': 2 })], null);
  assert.equal(up1.statusCode, 422);
  const b = up1.json();
  assert.equal(b.needs_prep, true);
  assert.deepEqual(b.form_card_nos, ['1', '2']);
  assert.deepEqual(b.system_cards, ['TH-2026-01', 'TH-2026-03']); // 同国同年（行内众数 2026/TH）
  assert.match(b.error, /前置处理/);
  // 不丹式时间戳 + BTN：同国同年查不到系统卡 → 空清单
  const up2 = await upload(app, H, [formRow({ 'FTA Card No.': 1707259601, Country: 'BTN', 'Collection year': 2025 })], null);
  assert.equal(up2.statusCode, 422);
  assert.ok(up2.json().form_card_nos.includes('1707259601'));
  assert.deepEqual(up2.json().system_cards, []);
  // needs_prep 也留档
  const imports = (await app.inject({ url: '/api/fta/imports', headers: H })).json().rows;
  assert.equal(imports.length, 2);
  assert.equal(imports[0].note, 'needs_prep');
  assert.ok(fs.existsSync(imports[0].stored_path));
  // 样品始终无变化
  const s = await sampleOf(app, H, 'TH-2026-01');
  assert.equal(s.host, null);
  assert.equal(s.sampling_json, null);
});

test('fill_blank 不覆盖已有值 / overwrite 覆盖', async () => {
  const { app, H } = await setup();
  const s0 = await sampleOf(app, H, 'TH-2026-01');
  await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s0.id}`, headers: { ...H, 'content-type': 'application/json' }, payload: { host: 'tomato', variety: 'Désirée' } });
  const rows = [formRow({ 'System Sample No.': 'TH-2026-01', Host: 'Potato', Cultivar: 'Spunta' })];
  // 仅补空：host/variety 已有值 → 跳过
  const up = await upload(app, H, rows);
  const m = up.json().matched[0];
  assert.ok(!('host' in m.will_update));
  assert.ok(!('variety' in m.will_update));
  assert.ok(m.skipped_existing.includes('host'));
  assert.ok(m.skipped_existing.includes('variety'));
  await confirm(app, H, up.json().import_id, 'fill_blank');
  let s = await sampleOf(app, H, 'TH-2026-01');
  assert.equal(s.host, 'tomato');
  assert.equal(s.variety, 'Désirée');
  // 覆盖：预览即显示将覆盖已有值（用 overwrite 模式上传预览），确认后无条件替换
  const up2 = await upload(app, H, rows, 'System Sample No.', 'overwrite');
  const m2 = up2.json().matched[0];
  assert.deepEqual(m2.will_update.host, ['tomato', 'potato']);
  assert.deepEqual(m2.will_update.variety, ['Désirée', 'Spunta']);
  const cf = await confirm(app, H, up2.json().import_id, 'overwrite');
  assert.equal(cf.statusCode, 200);
  s = await sampleOf(app, H, 'TH-2026-01');
  assert.equal(s.host, 'potato');
  assert.equal(s.variety, 'Spunta');
  const d = cf.json().details.find(x => x.sample_no === 'TH-2026-01');
  assert.deepEqual(d.updated_cols.sort(), ['host', 'variety']);
});

test('采样导入路由：非 xlsx 400 / 无文件 400 / 非法 mode 400 / 未匹配不阻断匹配写入', async () => {
  const { app, H } = await setup();
  const bad = multipartBody({ mode: 'fill_blank' }, 'bad.xlsx', Buffer.from('this is not a spreadsheet'));
  const r1 = await app.inject({ method: 'POST', url: '/api/fta/sampling-import', headers: { ...H, ...bad.headers }, payload: bad.payload });
  assert.equal(r1.statusCode, 400);
  assert.match(r1.json().error, /解析失败|表头/);
  const nofile = multipartBody({ mode: 'fill_blank' }, '', Buffer.alloc(0));
  const r2 = await app.inject({ method: 'POST', url: '/api/fta/sampling-import', headers: { ...H, ...nofile.headers }, payload: nofile.payload });
  assert.equal(r2.statusCode, 400);
  const buf = makeXlsx([formRow({ 'System Sample No.': 'TH-2026-01' })]);
  const r3 = await app.inject({ method: 'POST', url: '/api/fta/sampling-import', headers: { ...H, ...multipartBody({ mode: 'weird' }, 'f.xlsx', buf).headers }, payload: multipartBody({ mode: 'weird' }, 'f.xlsx', buf).payload });
  assert.equal(r3.statusCode, 400);
  // 未匹配行存在时，匹配行照常写入（3 行中 2 行命中、比例 2/3 过门槛且含非卡首样品号）
  const rows = [formRow({ 'System Sample No.': 'TH-2026-01', Host: 'Potato' }), formRow({ 'System Sample No.': 'TH-2026-02' }), formRow({ 'System Sample No.': 'NOPE-1' })];
  const up = await upload(app, H, rows);
  assert.equal(up.json().unmatched.length, 1);
  const cf = await confirm(app, H, up.json().import_id);
  assert.equal(cf.json().updated, 2);
  assert.equal((await sampleOf(app, H, 'TH-2026-01')).host, 'potato');
  // 确认不存在的导入 → 404
  assert.equal((await confirm(app, H, 'no-such-id')).statusCode, 404);
});

test('采样导入权限：operator 上传/确认 403，登录即可看档案', async () => {
  const { app, H } = await setup();
  const opTok = await makeUserAndToken(app, { username: 'op', password: 'p', role: 'operator' });
  const mp = multipartBody({ mode: 'fill_blank' }, 'f.xlsx', makeXlsx([formRow()], 'System Sample No.'));
  const r1 = await app.inject({ method: 'POST', url: '/api/fta/sampling-import', headers: { authorization: `Bearer ${opTok}`, ...mp.headers }, payload: mp.payload });
  assert.equal(r1.statusCode, 403);
  const r2 = await app.inject({ method: 'POST', url: '/api/fta/sampling-import/x/confirm', headers: { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' }, payload: { mode: 'fill_blank' } });
  assert.equal(r2.statusCode, 403);
  // v1.20.12 需求 6：FTA 对 operator 全面关闭（只读也不给看），连档案列表都 403
  assert.equal((await app.inject({ url: '/api/fta/imports', headers: { authorization: `Bearer ${opTok}` } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/fta/imports' })).statusCode, 401);
  assert.ok(H);
  assert.equal(get('SELECT COUNT(*) c FROM fta_import').c, 0); // 403 请求未产生档案
});

test('全角横线/句点兼容：TH—2026—02 等中文输入法形态也能对上系统样品号', () => {
  assert.equal(normalizeNo('TH—2026—02'), 'TH202602');
  assert.equal(normalizeNo('TH－2026－03'), 'TH202603');
  assert.equal(normalizeNo('TH．2026．04'), 'TH202604');
  assert.equal(normalizeNo('TH＿2026＿04'), 'TH202604');
  const buf = makeXlsx([
    formRow({ 'FTA Card No.': 1, 'System Sample No.': 'TH—2026—01' }),
    formRow({ 'FTA Card No.': 2, 'System Sample No.': 'TH－2026－02' }),
  ], 'System Sample No.');
  const { rows } = parseWorkbook(buf);
  const sampleIndex = new Map([['TH202601', 1], ['TH202602', 2], ['TH202603', 3], ['TH202604', 4]]);
  const id = detectIdentity(rows, sampleIndex, new Map());
  assert.equal(id.kind, 'sample');
  assert.equal(id.column, 'System Sample No.');
});

test('needs_prep 诊断：422 带最接近候选列命中明细（columns_seen / column_candidates）', async () => {
  const { app, H } = await setup();
  // 编号列只有一行对得上（1/2 = 50% < 60% 门槛）→ 不猜，但诊断应指出这列最接近
  const up = await upload(app, H, [
    formRow({ 'FTA Card No.': 1, 'System Sample No.': 'TH-2026-01' }),
    formRow({ 'FTA Card No.': 2, 'System Sample No.': 'XX-9999-99' }),
  ]);
  assert.equal(up.statusCode, 422);
  assert.equal(up.json().needs_prep, true);
  assert.ok(up.json().columns_seen > 0);
  const cand = (up.json().column_candidates || []).find((c) => c.column === 'System Sample No.');
  assert.ok(cand);
  assert.equal(cand.s_hit, 1);
  assert.equal(cand.total, 2);
  await app.close();
});

test('采样模板下载：端点 200 + xlsx 头；内容可被解析器直接解析，example 示例行自动跳过（total_rows=0）', async () => {
  const { app, H } = await setup();
  // inject 会把二进制响应按 UTF-8 字符串处理（zip 字节损坏），故字节校验走 service 生成函数、端点只验状态头
  const tpl = await app.inject({ url: '/api/fta/sampling-template', headers: H });
  assert.equal(tpl.statusCode, 200);
  assert.match(String(tpl.headers['content-type']), /spreadsheetml/);
  assert.match(String(tpl.headers['content-disposition']), /sampling-form-template/);
  const { buildSamplingTemplate } = await import('../src/services/fta-sampling-import.js');
  const { headers, rows } = parseWorkbook(buildSamplingTemplate());
  assert.equal(headers[0], 'FTA Card No.');
  assert.equal(headers[headers.length - 1], 'System Sample No.');
  assert.equal(headers.length, 22); // 21 列 + 系统样品编号列
  assert.equal(rows.length, 0); // example 示例行自动跳过
  await app.close();
});
