// v1.30.5：GPS 误录防复发 + 数字容错（前端采集日期脏值过滤见 client/src/time.ts）
// ① 通用样品导入：经纬度非数字/超范围被拒时逐条回显（gpsRejected），不再静默丢成 null；
// ② 批级警告：纬度列出现 >90 的数 → 疑似「经度 / 纬度」两列填反；
// ③ 数字内部误敲空格容忍（"23. 5347 " → 23.5347）：通用导入 normalizeSample + F2 采样表导入 mapRow；
//   带方向字母（"106.1659 E"）仍不猜方向，按非数字拒绝并回显。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { makeTestApp, makeUserAndToken } from './helpers.js';

async function setup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const excelRoutes = (await import('../src/routes/excel.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes); await f.register(excelRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  return { app, H };
}
const imp = (app, H, rows) => app.inject({
  method: 'POST', url: '/api/excel/import', headers: H, payload: { target: 'fta_sample', mapping: {}, rows },
});
const sampleOf = async (app, H, no) => (await app.inject({ url: `/api/fta/samples?q=${no}`, headers: H })).json().rows.find(r => r.sample_no === no);

test('v1.30.5 ①：纬度列出现 >90（经度填进纬度列）→ 被拒值逐条回显 + 两列填反强警告；改正重导后覆盖正确', async () => {
  const { app, H } = await setup();
  const r = await imp(app, H, [{ 样品编号: 'VN-2020-01', 经度: '22.08', 纬度: '105.5109' }]);
  assert.equal(r.statusCode, 200);
  const j = r.json();
  assert.equal(j.updated, 1);
  assert.equal(j.errors.length, 0);
  assert.equal(j.gpsRejected.length, 1, '被拒的纬度必须回显，不再静默丢弃');
  assert.equal(j.gpsRejected[0].rowNo, 2);                 // 第 1 行是表头
  assert.equal(j.gpsRejected[0].sampleNo, 'VN-2020-01');
  assert.equal(j.gpsRejected[0].field, 'latitude');
  assert.equal(j.gpsRejected[0].label, '纬度');
  assert.equal(j.gpsRejected[0].value, '105.5109');
  assert.equal(j.gpsRejected[0].reason, 'out_of_range');
  assert.match(j.gpsRejected[0].message, /超出 -90~90/);
  assert.equal(j.warnings.length, 1);
  assert.match(j.warnings[0], /疑似「经度 \/ 纬度」两列填反/);
  assert.match(j.warnings[0], /105\.5109/);
  // 合法范围内的经度值照常入库（纬度 null），与生产事故当时的表现一致
  let s = await sampleOf(app, H, 'VN-2020-01');
  assert.equal(s.latitude, null);
  assert.equal(s.longitude, 22.08);

  // 用户核对原表改正后重新导入：经纬度覆盖为正确值，无警告、无被拒
  const r2 = await imp(app, H, [{ 样品编号: 'VN-2020-01', 经度: '105.5109', 纬度: '22.08' }]);
  assert.equal(r2.json().updated, 1);
  assert.deepEqual(r2.json().gpsRejected, []);
  assert.deepEqual(r2.json().warnings, []);
  s = await sampleOf(app, H, 'VN-2020-01');
  assert.equal(s.latitude, 22.08);
  assert.equal(s.longitude, 105.5109);
});

test('v1.30.5 ①：非数字 GPS 被拒并逐条回显；仅经度超范围时报通用超范围警告（不报填反）', async () => {
  const { app, H } = await setup();
  const r = await imp(app, H, [
    { 样品编号: 'S-DIRTY-1', 纬度: 'Could not find it back' },
    { 样品编号: 'S-DIRTY-2', 经度: 'Unknown' },
  ]);
  const j = r.json();
  assert.equal(j.errors.length, 0);
  assert.equal(j.gpsRejected.length, 2);
  assert.equal(j.gpsRejected[0].reason, 'not_number');
  assert.equal(j.gpsRejected[0].value, 'Could not find it back');
  assert.match(j.gpsRejected[0].message, /不是数字/);
  assert.equal(j.gpsRejected[1].rowNo, 3);
  assert.equal(j.gpsRejected[1].field, 'longitude');
  assert.equal(j.gpsRejected[1].label, '经度');
  // v1.30.7 起非数字也进入 warnings（不再静默），但绝不能误报"两列填反"
  assert.equal(j.warnings.length, 1);
  assert.match(j.warnings[0], /不是数字/);
  assert.doesNotMatch(j.warnings[0], /填反/);
  const s1 = await sampleOf(app, H, 'S-DIRTY-1');
  assert.equal(s1.latitude, null);

  // 经度 200 超范围（纬度列没有 >90 的值）→ 报通用超范围警告，不误报两列填反
  const r2 = await imp(app, H, [{ 样品编号: 'S-RANGE-1', 经度: '200' }]);
  const j2 = r2.json();
  assert.equal(j2.gpsRejected.length, 1);
  assert.equal(j2.gpsRejected[0].reason, 'out_of_range');
  assert.match(j2.warnings[0], /超出合法范围/);
  assert.doesNotMatch(j2.warnings[0], /填反/);
});

test('v1.30.5 ③：通用导入容忍数字内部空格（"23. 5347 " → 23.5347）；带方向字母仍按非数字拒绝', async () => {
  const { app, H } = await setup();
  const r = await imp(app, H, [{ 样品编号: 'VN-2022-01', 经度: '106. 1659 ', 纬度: '23. 5347 ' }]);
  const j = r.json();
  assert.equal(j.updated, 1);
  assert.deepEqual(j.gpsRejected, []);
  assert.deepEqual(j.warnings, []);
  const s = await sampleOf(app, H, 'VN-2022-01');
  assert.equal(s.longitude, 106.1659);
  assert.equal(s.latitude, 23.5347);

  const r2 = await imp(app, H, [{ 样品编号: 'VN-2022-02', 经度: '106.1659 E', 纬度: '23.5347 N' }]);
  const j2 = r2.json();
  assert.equal(j2.gpsRejected.length, 2);
  assert.ok(j2.gpsRejected.every(g => g.reason === 'not_number'), '带方向字母不瞎猜，按非数字拒绝');
  assert.equal((await sampleOf(app, H, 'VN-2022-02')).latitude, null);
});

test('v1.30.5 ③：F2 采样表导入 mapRow 同样容忍数字内部空格，sampling_json 仍保留原值', async () => {
  const { app, H } = await setup();
  // 先建一个样品供 System Sample No. 对齐
  await imp(app, H, [{ 样品编号: 'VN-2022-03', 寄主: 'potato' }]);
  const { FORM_COLUMNS, analyzeSampling } = await import('../src/services/fta-sampling-import.js');
  const headers = [...FORM_COLUMNS, 'System Sample No.'];
  const types = headers.map((_, i) => (i === 0 ? 'integer' : 'text'));
  const row = new Array(headers.length).fill('');
  row[0] = '1';               // FTA Card No.（纯序号，不参与身份识别）
  row[15] = '23. 5347 ';      // Latitude：小数点后误敲空格（VN-2022 实际数据里出现过）
  row[16] = '106. 1659';      // Longitude：同上
  row[21] = 'VN-2022-03';
  const aoa = [headers, types, ['example', ...new Array(headers.length - 1).fill('x')], row];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'S');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const plan = analyzeSampling(buf, { mode: 'fill_blank' });
  assert.equal(plan.identity.kind, 'sample');
  assert.equal(plan.identity.column, 'System Sample No.');
  assert.equal(plan.matched.length, 1);
  const m = plan.matched[0];
  assert.equal(m.provided.latitude, 23.5347);
  assert.equal(m.provided.longitude, 106.1659);
  assert.equal(m.sampling_json.Latitude, '23. 5347 ', '原始采样表存档保持原样，不改写');
});
