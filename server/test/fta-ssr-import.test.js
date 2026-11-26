import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as XLSX from 'xlsx';
import { makeTestApp, makeUserAndToken } from './helpers.js';
import { parseSsr } from '../src/services/fta-ssr-import.js';
import { get, all } from '../src/db/connection.js';

// F4 SSR 结果 xlsx 自动导入：自适应解析（双行表头/单行表头）→ normalizeNo 无连字符匹配
// → 预览不写样 → 确认写入（genotype 走 normalizeSample，alleles_json 整组存档，0=无峰保留）。
// SheetJS 现场造 xlsx，不依赖 OneDrive 真实样例；真实文件结构见服务文件头注释。

// 真实文件的 12 个位点 × 每位点 3 等位（Pi02/Pi4B/G11/Pi04/Pi63/Pi70/D13/SSR11/SSR2/SSR4/SSR6/SSR8）
const MARKERS = ['Pi02', 'Pi4B', 'G11', 'Pi04', 'Pi63', 'Pi70', 'D13', 'SSR11', 'SSR2', 'SSR4', 'SSR6', 'SSR8'];
// 真实文件 Zhenxin_2024 首行（BD202401）的 36 个等位值（0=无峰）
const ALLELES36 = [266, 268, 0, 205, 213, 0, 154, 158, 180, 166, 170, 0, 273, 279, 0, 192, 192, 0, 136, 138, 154, 341, 341, 0, 173, 173, 0, 284, 292, 294, 240, 244, 0, 260, 266, 0];

// 双行表头：第 1 行列名（Genotype 尾带空格，与真实文件一致），第 2 行位点行，之后数据行
function doubleRowAoa(rows) {
  const header = ['Sample File', 'Sample Name', 'Year', 'Country', 'Source', 'Ref', 'Genotype '];
  for (let i = 0; i < 12; i++) header.push('Allele 1', 'Allele 2', 'Allele 3');
  const markerRow = new Array(header.length).fill('');
  MARKERS.forEach((m, i) => { markerRow[7 + i * 3] = m; markerRow[8 + i * 3] = m; markerRow[9 + i * 3] = m; });
  return [header, markerRow, ...rows.map(r => [r.file ?? '', r.name, r.year ?? 2024, r.country ?? 'BD', r.source ?? 17, r.ref ?? 'x', r.genotype, ...(r.alleles ?? [])])];
}

// 单行表头简化表：每列自带 marker 前缀（Pi02_1..3）；r.note 追加在行尾（配对末位孤立单列）
function singleRowAoa(rows, headers = ['Sample Name', 'Genotype', 'Pi02_1', 'Pi02_2', 'Pi02_3', 'Pi4B_1', 'Pi4B_2', 'Pi4B_3']) {
  return [headers, ...rows.map(r => [r.name, r.genotype, ...(r.alleles ?? []), ...(r.note !== undefined ? [r.note] : [])])];
}

function toXlsx(aoa) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// 手工拼 multipart（file + mode + 可选 override 字段），无 form-data 依赖
function multipartBody(fields, filename, buf, boundary = '----plbF4Boundary') {
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`, 'latin1'), buf, Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function setup() {
  // 归档目录指到临时数据目录，不污染真实 server/data/uploads
  process.env.PLB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-f4-'));
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => {
    const multipart = (await import('@fastify/multipart')).default;
    await f.register(multipart, { limits: { fileSize: 100 * 1024 * 1024 } }); // F4 上传依赖 req.parts()
    await f.register(authRoutes); await f.register(ftaRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}` };
  // 登记 BD-2024-01..04 两卡各 2 样（卡号 = 首样品号）——SSR 表里用无连字符的 BD202401 也能归一化匹配
  const r = await app.inject({ method: 'POST', url: '/api/fta/registries', headers: { ...H, 'content-type': 'application/json' }, payload: { received_date: '2026-11-12', year: '2024', country: 'BD', sample_count: 2, quantity: 2 } });
  assert.equal(r.statusCode, 200);
  return { app, H };
}

async function upload(app, H, aoa, mode = 'fill_blank', override = null) {
  const fields = { mode, ...(override ? { override: JSON.stringify(override) } : {}) };
  const mp = multipartBody(fields, 'ssr.xlsx', toXlsx(aoa));
  return app.inject({ method: 'POST', url: '/api/fta/ssr-import', headers: { ...H, ...mp.headers }, payload: mp.payload });
}
const confirm = (app, H, id, mode = 'fill_blank', override = null) => app.inject({ method: 'POST', url: `/api/fta/ssr-import/${id}/confirm`, headers: { ...H, 'content-type': 'application/json' }, payload: { mode, ...(override ? { override } : {}) } });
const sampleOf = async (app, H, no) => (await app.inject({ url: `/api/fta/samples?q=${no}`, headers: H })).json().rows[0];

test('parseSsr：双行表头 12 marker × 3 等位成组（Genotype 尾空格列、无连字符样品号原样保留、0=无峰保留）', () => {
  const { headers, identity, rows } = parseSsr(toXlsx(doubleRowAoa([{ name: 'BD202401', genotype: 'EU_13_A2', alleles: ALLELES36 }])));
  assert.equal(headers[6], 'Genotype'); // 「Genotype 」尾空格被 trim
  assert.equal(identity.genotype_column, 'Genotype');
  assert.equal(identity.sample_column, 'Sample Name');
  assert.equal(identity.sample_col_fallback, false);
  assert.equal(identity.marker_row, true);
  assert.deepEqual(identity.markers, MARKERS);
  assert.equal(identity.allele_columns, 36);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].row_index, 3); // Excel 第 3 行（1 列名行 2 位点行）
  assert.equal(rows[0].sample_raw, 'BD202401');
  assert.equal(rows[0].genotype_raw, 'EU_13_A2');
  assert.deepEqual(rows[0].alleles[0], { marker: 'Pi02', alleles: [266, 268, 0] }); // 0 保留
  assert.deepEqual(rows[0].alleles[2], { marker: 'G11', alleles: [154, 158, 180] });
  assert.deepEqual(rows[0].alleles[11], { marker: 'SSR8', alleles: [260, 266, 0] });
  assert.equal(rows[0].has_alleles, true);
});

test('parseSsr：单行表头 Pi02_1..3 按前缀分组；孤立单列（Note）不算位点', () => {
  const headers = ['Sample Name', 'Genotype', 'Pi02_1', 'Pi02_2', 'Pi02_3', 'Pi4B_1', 'Pi4B_2', 'Pi4B_3', 'Note'];
  const { identity, rows } = parseSsr(toXlsx(singleRowAoa([{ name: 'BD-2024-01', genotype: 'EU_13_A2', alleles: [266, 268, 0, 205, 213, 0], note: 'ok' }], headers)));
  assert.equal(identity.marker_row, false);
  assert.deepEqual(identity.markers, ['Pi02', 'Pi4B']); // Note 被排除
  assert.equal(identity.allele_columns, 6);
  assert.deepEqual(rows[0].alleles[0], { marker: 'Pi02', alleles: [266, 268, 0] });
  assert.deepEqual(rows[0].alleles[1], { marker: 'Pi4B', alleles: [205, 213, 0] });
});

test('双行表头预览：normalizeNo 无连字符直配（BD202401→BD-2024-01）、等位结构、genotype 分布，未确认前样品不变', async () => {
  const { app, H } = await setup();
  const aoa = doubleRowAoa([
    { name: 'BD202401', genotype: 'EU_13_A2', alleles: ALLELES36 },
    { name: 'BD202402', genotype: 'EU_13_A2', alleles: ALLELES36 },
    { name: 'NOPE-1', genotype: 'US_1', alleles: ALLELES36 }, // 系统没有 → 未匹配
  ]);
  const up = await upload(app, H, aoa);
  assert.equal(up.statusCode, 200);
  const body = up.json();
  assert.equal(body.total_rows, 3);
  assert.equal(body.identity.marker_row, true);
  assert.equal(body.matched.length, 2);
  assert.equal(body.unmatched.length, 1);
  assert.match(body.unmatched[0].reason, /NOPE-1/);
  const m1 = body.matched[0];
  assert.equal(m1.sample_no, 'BD-2024-01'); // 无连字符 → 归一化直配
  assert.equal(m1.duplicates, 1);
  assert.deepEqual(m1.genotype_old, null);
  assert.deepEqual(m1.genotype_new, ['EU_13_A2']);
  assert.equal(m1.result_status_new, '成功');
  assert.deepEqual(m1.alleles_new[0], { marker: 'Pi02', alleles: [266, 268, 0] });
  assert.deepEqual(m1.alleles_new[11], { marker: 'SSR8', alleles: [260, 266, 0] });
  assert.deepEqual(m1.writes, ['genotype_json', 'result_status', 'alleles_json']);
  assert.deepEqual(body.genotype_dist, { 'EU_13_A2': 2, 'US_1': 1 });
  // 未确认前绝不写样品（新样默认：genotype_json='[]'、result_status='未结果'、alleles_json=null）
  const s = await sampleOf(app, H, 'BD-2024-01');
  assert.equal(s.genotype_json, '[]');
  assert.equal(s.alleles_json, null);
  assert.equal(s.result_status, '未结果');
});

test('两阶段确认：确认后 genotype_json/result_status/alleles_json 写入 + 审计 + 档案 meta', async () => {
  const { app, H } = await setup();
  const up = await upload(app, H, doubleRowAoa([{ name: 'BD202403', genotype: 'EU_13_A2', alleles: ALLELES36 }]));
  const body = up.json();
  const cf = await confirm(app, H, body.import_id, 'fill_blank');
  assert.equal(cf.statusCode, 200);
  const r = cf.json();
  assert.equal(r.updated, 1);
  const d = r.details[0];
  assert.equal(d.sample_no, 'BD-2024-03');
  assert.deepEqual(d.updated_cols.sort(), ['alleles_json', 'genotype_json', 'result_status']);
  const s = await sampleOf(app, H, 'BD-2024-03');
  assert.equal(s.genotype_json, '["EU_13_A2"]');
  assert.equal(s.result_status, '成功');
  const al = JSON.parse(s.alleles_json);
  assert.equal(al.length, 12); // 12 marker 组
  assert.deepEqual(al[0], { marker: 'Pi02', alleles: [266, 268, 0] }); // 数值保留、0=无峰保留
  assert.deepEqual(al[2], { marker: 'G11', alleles: [154, 158, 180] });
  // 审计 + 归档档案
  const audit = all(`SELECT * FROM audit_log WHERE table_name='fta_ssr_import' AND action='CONFIRM'`);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].record_id, body.import_id);
  const imports = (await app.inject({ url: '/api/fta/imports', headers: H })).json().rows;
  assert.equal(imports.length, 1);
  assert.equal(imports[0].kind, 'ssr');
  assert.equal(imports[0].matched_count, 1);
  assert.ok(fs.existsSync(imports[0].stored_path));
  assert.ok(imports[0].meta_json.includes('"confirmed_at"'));
  assert.ok(imports[0].meta_json.includes('"identity"'));
});

test('fill_blank 不覆盖已有基因型（只补空 alleles）/ overwrite 无条件覆盖', async () => {
  const { app, H } = await setup();
  // 预置「已有基因型」的样品：走正常建样接口（genotype 经 normalizeSample 入库；登记批次样品编号 BD-2024-01..04，取新号避免冲突）
  const cr = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: { ...H, 'content-type': 'application/json' }, payload: { sample_no: 'BD-2024-09', country: 'BD', genotype: 'EU_13_A2' } });
  assert.equal(cr.statusCode, 200);
  const aoa = singleRowAoa([{ name: 'BD202409', genotype: 'US_1', alleles: [266, 268, 0, 205, 213, 0] }]);
  // 仅补空：基因型已有非空 → 跳过；alleles 为空 → 写
  const up = await upload(app, H, aoa);
  const m = up.json().matched[0];
  assert.deepEqual(m.writes, ['alleles_json']);
  const cf = await confirm(app, H, up.json().import_id, 'fill_blank');
  const d = cf.json().details[0];
  assert.deepEqual(d.updated_cols, ['alleles_json']);
  assert.deepEqual(d.skipped_existing, ['genotype_json']);
  let s = await sampleOf(app, H, 'BD-2024-09');
  assert.equal(s.genotype_json, '["EU_13_A2"]'); // 基因型未被覆盖
  assert.equal(s.result_status, '成功');
  assert.ok(s.alleles_json.includes('Pi02'));
  // 覆盖：基因型被无条件替换；alleles 与现值完全相同 → 不列不写（no-op 字段不上清单）
  const up2 = await upload(app, H, aoa, 'overwrite');
  assert.deepEqual(up2.json().matched[0].writes, ['genotype_json', 'result_status']);
  await confirm(app, H, up2.json().import_id, 'overwrite');
  s = await sampleOf(app, H, 'BD-2024-09');
  assert.equal(s.genotype_json, '["US_1"]');
  assert.equal(s.result_status, '成功');
});

test('伪基因型映射：Failed/存疑/chk 进 result_status 不进 genotype_json，真基因型入 genotype_json', async () => {
  const { app, H } = await setup();
  const zeros = new Array(36).fill(0); // 全 0 = 无峰（真实文件 Z_Failed 行的形态）
  const aoa = doubleRowAoa([
    { name: 'BD202401', genotype: 'Failed', alleles: zeros },
    { name: 'BD202402', genotype: '存疑', alleles: ALLELES36 },
    { name: 'BD202403', genotype: 'chk', alleles: ALLELES36 },
    { name: 'BD202404', genotype: 'EU_13_A2', alleles: ALLELES36 },
  ]);
  const up = await upload(app, H, aoa);
  assert.equal(up.json().matched.length, 4);
  const cf = await confirm(app, H, up.json().import_id, 'fill_blank');
  assert.equal(cf.json().updated, 4);
  const s1 = await sampleOf(app, H, 'BD-2024-01');
  assert.equal(s1.result_status, 'Failed'); // Failed 优先
  assert.equal(s1.genotype_json, '[]'); // 伪基因型不入 genotype_json
  const s2 = await sampleOf(app, H, 'BD-2024-02');
  assert.equal(s2.result_status, '存疑');
  assert.equal(s2.genotype_json, '[]');
  const s3 = await sampleOf(app, H, 'BD-2024-03');
  assert.equal(s3.result_status, '对照'); // chk → 对照
  const s4 = await sampleOf(app, H, 'BD-2024-04');
  assert.equal(s4.result_status, '成功');
  assert.equal(s4.genotype_json, '["EU_13_A2"]');
});

test('Z_Failed 等分析师命名变体同样映射为 Failed（不占 genotype_json，等位照记）', async () => {
  const { app, H } = await setup();
  const zeros = new Array(36).fill(0);
  const aoa = doubleRowAoa([
    { name: 'BD202401', genotype: 'Z_Failed', alleles: zeros },
    { name: 'BD202402', genotype: 'z-Failed', alleles: ALLELES36 },
    { name: 'BD202403', genotype: 'EU_13_A2', alleles: ALLELES36 },
  ]);
  const up = await upload(app, H, aoa);
  assert.equal(up.statusCode, 200);
  const body = up.json();
  assert.equal(body.matched.length, 3);
  const cf = await confirm(app, H, body.import_id, 'fill_blank');
  assert.equal(cf.json().updated, 3);
  const s1 = await sampleOf(app, H, 'BD-2024-01');
  assert.equal(s1.result_status, 'Failed');
  assert.equal(s1.genotype_json, '[]');
  const al1 = JSON.parse(s1.alleles_json);
  assert.deepEqual(al1[0], { marker: 'Pi02', alleles: [0, 0, 0] }); // 全 0 无峰照记
  assert.equal((await sampleOf(app, H, 'BD-2024-02')).result_status, 'Failed');
  assert.equal((await sampleOf(app, H, 'BD-2024-03')).result_status, '成功');
  assert.equal((await sampleOf(app, H, 'BD-2024-03')).genotype_json, '["EU_13_A2"]');
});

test('重复样品行：预览标记 duplicates=2，确认后后行覆盖前行', async () => {
  const { app, H } = await setup();
  const B = [264, 266, 268, ...ALLELES36.slice(3)];
  const aoa = doubleRowAoa([
    { name: 'BD202401', genotype: 'EU_13_A2', alleles: ALLELES36 },
    { name: 'BD-2024-01', genotype: 'US_8', alleles: B }, // 同一样品（归一化相同），第二行
  ]);
  const up = await upload(app, H, aoa);
  const body = up.json();
  assert.equal(body.matched.length, 2);
  assert.equal(body.matched[0].duplicates, 2);
  assert.equal(body.matched[1].duplicates, 2);
  const cf = await confirm(app, H, body.import_id, 'overwrite');
  assert.equal(cf.json().updated, 1); // 同一样品只算一次更新
  const s = await sampleOf(app, H, 'BD-2024-01');
  assert.equal(s.genotype_json, '["US_8"]'); // 后行覆盖前行
  assert.equal(JSON.parse(s.alleles_json)[0].alleles[0], 264); // 等位也是后行的
  assert.equal(cf.json().details[0].duplicates, 2);
});

test('未匹配行报告：编号不存在/为空不阻断其他行写入', async () => {
  const { app, H } = await setup();
  const aoa = doubleRowAoa([
    { name: 'BD202401', genotype: 'EU_13_A2', alleles: ALLELES36 },
    { name: 'XX9999', genotype: 'US_1', alleles: ALLELES36 },
    { name: '', genotype: 'US_2', alleles: ALLELES36 }, // 编号为空
  ]);
  const up = await upload(app, H, aoa);
  const body = up.json();
  assert.equal(body.matched.length, 1);
  assert.equal(body.unmatched.length, 2);
  assert.ok(body.unmatched.some(u => /不存在/.test(u.reason) && u.raw === 'XX9999'));
  assert.ok(body.unmatched.some(u => /为空/.test(u.reason)));
  const cf = await confirm(app, H, body.import_id);
  assert.equal(cf.json().updated, 1);
  assert.equal((await sampleOf(app, H, 'BD-2024-01')).genotype_json, '["EU_13_A2"]');
});

test('解析失败 422 带 detected headers + 归档 parse_failed；override 手动指定列后成功（确认回落 meta 的 override）', async () => {
  const { app, H } = await setup();
  // 表头无 Genotype 列（基因型名不匹配 /genotype/i）→ 422 + headers
  const headers = ['Year', '编号', '基因型名', 'M1_1', 'M1_2', 'M1_3', 'M2_1', 'M2_2', 'M2_3'];
  const aoa = [headers, [2024, 'BD202401', 'EU_13_A2', 266, 268, 0, 205, 213, 0]];
  const up = await upload(app, H, aoa);
  assert.equal(up.statusCode, 422);
  const b = up.json();
  assert.ok(b.import_id);
  assert.ok(Array.isArray(b.headers) && b.headers.includes('基因型名'));
  assert.match(b.error, /基因型/);
  // 解析失败也归档（note='parse_failed'）
  let imports = (await app.inject({ url: '/api/fta/imports', headers: H })).json().rows;
  assert.equal(imports.length, 1);
  assert.equal(imports[0].note, 'parse_failed');
  assert.ok(fs.existsSync(imports[0].stored_path));
  // override 手动指定列（样品列=1「编号」、基因型列=2「基因型名」）→ 解析成功
  const up2 = await upload(app, H, aoa, 'fill_blank', { sample_col: 1, genotype_col: 2 });
  assert.equal(up2.statusCode, 200);
  const body = up2.json();
  assert.equal(body.identity.sample_column, '编号');
  assert.equal(body.identity.genotype_column, '基因型名');
  assert.equal(body.matched.length, 1);
  assert.deepEqual(body.matched[0].alleles_new, [{ marker: 'M1', alleles: [266, 268, 0] }, { marker: 'M2', alleles: [205, 213, 0] }]);
  // 确认不带 override → 回落档案 meta 里存的 override，写入一致
  const cf = await confirm(app, H, body.import_id);
  assert.equal(cf.statusCode, 200);
  assert.equal((await sampleOf(app, H, 'BD-2024-01')).genotype_json, '["EU_13_A2"]');
  assert.equal(JSON.parse((await sampleOf(app, H, 'BD-2024-01')).alleles_json)[0].marker, 'M1');
  imports = (await app.inject({ url: '/api/fta/imports', headers: H })).json().rows;
  assert.equal(imports.length, 2);
  assert.equal(imports[0].note, null);
});

test('路由边界与权限：坏文件 400 / 无文件 400 / 非法 mode 400 / 非法 override 400 / 确认不存在 404 / operator 403', async () => {
  const { app, H } = await setup();
  // 坏文件 → 400（无表头结构，非 422）
  const bad = multipartBody({ mode: 'fill_blank' }, 'bad.xlsx', Buffer.from('this is not a spreadsheet'));
  const r1 = await app.inject({ method: 'POST', url: '/api/fta/ssr-import', headers: { ...H, ...bad.headers }, payload: bad.payload });
  assert.equal(r1.statusCode, 400);
  assert.match(r1.json().error, /解析失败|SSR/);
  // 无文件 → 400
  const nofile = multipartBody({ mode: 'fill_blank' }, '', Buffer.alloc(0));
  const r2 = await app.inject({ method: 'POST', url: '/api/fta/ssr-import', headers: { ...H, ...nofile.headers }, payload: nofile.payload });
  assert.equal(r2.statusCode, 400);
  // 非法 mode → 400
  const mp = multipartBody({ mode: 'weird' }, 'f.xlsx', toXlsx(doubleRowAoa([{ name: 'BD202401', genotype: 'EU_13_A2', alleles: ALLELES36 }])));
  const r3 = await app.inject({ method: 'POST', url: '/api/fta/ssr-import', headers: { ...H, ...mp.headers }, payload: mp.payload });
  assert.equal(r3.statusCode, 400);
  // 非法 override（非整数列号）→ 400
  const mp4 = multipartBody({ mode: 'fill_blank', override: JSON.stringify({ sample_col: 'x' }) }, 'f.xlsx', toXlsx(doubleRowAoa([{ name: 'BD202401', genotype: 'EU_13_A2', alleles: ALLELES36 }])));
  const r4 = await app.inject({ method: 'POST', url: '/api/fta/ssr-import', headers: { ...H, ...mp4.headers }, payload: mp4.payload });
  assert.equal(r4.statusCode, 400);
  // 确认不存在的导入 → 404
  assert.equal((await confirm(app, H, 'no-such-id')).statusCode, 404);
  // operator：上传/确认/档案列表都 403（v1.20.12 需求 6：FTA 对 operator 全面关闭，只读也不给看）
  const opTok = await makeUserAndToken(app, { username: 'op', password: 'p', role: 'operator' });
  const cntBefore = get('SELECT COUNT(*) c FROM fta_import').c; // 坏文件 400 已留 1 条 parse_failed 档案
  const opMp = multipartBody({ mode: 'fill_blank' }, 'f.xlsx', toXlsx(doubleRowAoa([{ name: 'BD202401', genotype: 'EU_13_A2', alleles: ALLELES36 }])));
  const r5 = await app.inject({ method: 'POST', url: '/api/fta/ssr-import', headers: { authorization: `Bearer ${opTok}`, ...opMp.headers }, payload: opMp.payload });
  assert.equal(r5.statusCode, 403);
  const r6 = await app.inject({ method: 'POST', url: '/api/fta/ssr-import/x/confirm', headers: { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' }, payload: { mode: 'fill_blank' } });
  assert.equal(r6.statusCode, 403);
  assert.equal((await app.inject({ url: '/api/fta/imports', headers: { authorization: `Bearer ${opTok}` } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/ssr-import', headers: opMp.headers, payload: opMp.payload })).statusCode, 401);
  assert.equal(get('SELECT COUNT(*) c FROM fta_import').c, cntBefore); // 403 请求未产生新档案
});
