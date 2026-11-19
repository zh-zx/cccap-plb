import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { all, get, run } from '../src/db/connection.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// F6 送测批次 + 结果文件：批次 CRUD/自动编号/唯一性、入批校验与覆盖语义、移出、
// 结果文件路径绑定（单样品 PATCH / 整批）、批次信息编辑（PATCH 四字段）、权限 403/401、审计写入
const uuid = () => crypto.randomUUID();

async function boot() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes);
  });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return { app, H, token };
}

// 直接造样品（不经 API，避免与用例断言互相牵连）
function mkSample(no) {
  const id = uuid();
  run(`INSERT INTO fta_sample (id, sample_no, result_status) VALUES (?, ?, '未结果')`, [id, no]);
  return id;
}
const mkBatch = (app, H, payload) => app.inject({ method: 'POST', url: '/api/fta/seq-batches', headers: H, payload });
const addSamples = (app, H, batchId, ids) => app.inject({ method: 'POST', url: `/api/fta/seq-batches/${batchId}/samples`, headers: H, payload: { ids } });
const batchOf = (sampleId) => (get('SELECT seq_batch_id b, result_file_path p FROM fta_sample WHERE id=?', [sampleId]) || {});

test('建批次：batch_no 留空自动生成 SEQ-年-001 递增，年取送测业务日期，跨年独立计数', async () => {
  const { app, H } = await boot();
  const b1 = await mkBatch(app, H, { sent_date: '2026-11-10', lab: '北京诺禾致源' });
  assert.equal(b1.statusCode, 200);
  assert.equal(b1.json().batch_no, 'SEQ-2026-001');
  const b2 = await mkBatch(app, H, { sent_date: '2026-12-01', lab: 'Thailand' });
  assert.equal(b2.json().batch_no, 'SEQ-2026-002');
  // 非实时补录：补录 2025 年的送测 → 用 2025 的计数器，不受 2026 影响
  const b3 = await mkBatch(app, H, { sent_date: '2025-06-15' });
  assert.equal(b3.json().batch_no, 'SEQ-2025-001');
  // sent_date 留空 → 落当年（2026）计数器继续
  const b4 = await mkBatch(app, H, {});
  assert.equal(b4.json().batch_no, `SEQ-${new Date().getFullYear()}-003`);
  // 计数器推进：2026 scope 已分配 001/002/003，next_no=4
  assert.equal(get(`SELECT next_no n FROM fta_no_counter WHERE scope='SEQ-2026'`).n, 4);
});

test('手填批次号：可用但须唯一；自动编号跳过被手填占用的号不撞车', async () => {
  const { app, H } = await boot();
  const ok = await mkBatch(app, H, { batch_no: ' 诺禾-11月 ', sent_date: '2026-11-10' });
  assert.equal(ok.json().batch_no, '诺禾-11月'); // 手填去首尾空格
  const dup = await mkBatch(app, H, { batch_no: '诺禾-11月' });
  assert.equal(dup.statusCode, 400);
  assert.match(dup.json().error, /已存在/);
  // 手填占用了 SEQ-2026-001 → 自动编号从 002 继续
  const taken = await mkBatch(app, H, { batch_no: 'SEQ-2026-001', sent_date: '2026-11-10' });
  assert.equal(taken.statusCode, 200);
  const auto = await mkBatch(app, H, { sent_date: '2026-11-11' });
  assert.equal(auto.json().batch_no, 'SEQ-2026-002');
  // 校验：批次号过长 / 送测日期格式错
  assert.equal((await mkBatch(app, H, { batch_no: 'x'.repeat(51) })).statusCode, 400);
  const badDate = await mkBatch(app, H, { sent_date: '2026/11/10' });
  assert.equal(badDate.statusCode, 400);
  assert.match(badDate.json().error, /YYYY-MM-DD/);
});

test('批次列表带样品数 + 详情含样品清单；q 搜索；不存在的批次详情 404', async () => {
  const { app, H } = await boot();
  const b = await mkBatch(app, H, { batch_no: 'LAB-A', sent_date: '2026-11-10', lab: '诺禾', note: '测试批' });
  const bid = b.json().id;
  const s1 = mkSample('TH-2026-01'), s2 = mkSample('TH-2026-02');
  assert.equal((await addSamples(app, H, bid, [s1, s2])).json().added, 2);

  const list = (await app.inject({ url: '/api/fta/seq-batches', headers: H })).json();
  assert.equal(list.total, 1);
  assert.equal(list.rows[0].sample_count, 2);
  assert.equal(list.rows[0].lab, '诺禾');
  const q = (await app.inject({ url: '/api/fta/seq-batches?q=LAB', headers: H })).json();
  assert.equal(q.total, 1);
  const q0 = (await app.inject({ url: '/api/fta/seq-batches?q=不存在', headers: H })).json();
  assert.equal(q0.total, 0);

  const detail = (await app.inject({ url: `/api/fta/seq-batches/${bid}`, headers: H })).json();
  assert.equal(detail.batch.batch_no, 'LAB-A');
  assert.deepEqual(detail.samples.map(s => s.sample_no), ['TH-2026-01', 'TH-2026-02']);
  assert.equal(detail.samples[0].seq_status, '未开始'); // 新样品的送测阶段默认值
  assert.equal(detail.samples[0].result_file_path, null); // 未绑结果文件
  assert.equal((await app.inject({ url: `/api/fta/seq-batches/${uuid()}`, headers: H })).statusCode, 404);
});

test('入批：ids 校验（空/不存在/去重）；样品与批次关联写入', async () => {
  const { app, H } = await boot();
  const bid = (await mkBatch(app, H, { batch_no: 'LAB-B' })).json().id;
  const s1 = mkSample('BD-2024-01'), s2 = mkSample('BD-2024-02');
  assert.equal((await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${bid}/samples`, headers: H, payload: {} })).statusCode, 400);
  assert.equal((await addSamples(app, H, bid, [])).statusCode, 400);
  const ghost = uuid();
  const g = await addSamples(app, H, bid, [s1, ghost]);
  assert.equal(g.statusCode, 400);
  assert.match(g.json().error, /1 个样品 id 不存在/);
  // 重复 id 去重后正常入批
  const r = await addSamples(app, H, bid, [s1, s2, s1, ' ']);
  assert.equal(r.json().added, 2);
  assert.equal(batchOf(s1).b, bid);
  assert.equal(batchOf(s2).b, bid);
  // 不存在的批次 404
  assert.equal((await addSamples(app, H, uuid(), [s1])).statusCode, 404);
});

test('覆盖语义：样品已在别的批次，再入新批直接改挂，审计记录原批次号', async () => {
  const { app, H } = await boot();
  const bidA = (await mkBatch(app, H, { batch_no: 'COVER-A', sent_date: '2026-10-01' })).json().id;
  const bidB = (await mkBatch(app, H, { batch_no: 'COVER-B', sent_date: '2026-11-01' })).json().id;
  const s = mkSample('TH-2026-77');
  await addSamples(app, H, bidA, [s]);
  assert.equal(batchOf(s).b, bidA);
  const r = await addSamples(app, H, bidB, [s]);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().added, 1);
  assert.equal(r.json().moved.length, 1);
  assert.equal(r.json().moved[0].sample_no, 'TH-2026-77');
  assert.equal(r.json().moved[0].from_batch_no, 'COVER-A');
  assert.equal(batchOf(s).b, bidB); // 已改挂新批
  // 批次样品数跟着变：A=0，B=1
  const list = (await app.inject({ url: '/api/fta/seq-batches', headers: H })).json();
  const countOf = (no) => list.rows.find(x => x.batch_no === no).sample_count;
  assert.equal(countOf('COVER-A'), 0);
  assert.equal(countOf('COVER-B'), 1);
  // 审计：moved_from 记录原批次号
  const audit = all(`SELECT * FROM audit_log WHERE action='SEQ_BATCH_ADD' ORDER BY rowid DESC LIMIT 1`);
  assert.equal(audit.length, 1);
  const after = JSON.parse(audit[0].after_json);
  assert.deepEqual(after.moved_from, ['COVER-A']);
  assert.equal(after.batch_no, 'COVER-B');
});

test('移出批次：属于本批的清空关联，属其他批/无批的进 ignored，不存在 id 400', async () => {
  const { app, H } = await boot();
  const bidA = (await mkBatch(app, H, { batch_no: 'RM-A' })).json().id;
  const bidB = (await mkBatch(app, H, { batch_no: 'RM-B' })).json().id;
  const s1 = mkSample('CN-2026-0101'), s2 = mkSample('CN-2026-0102'), s3 = mkSample('CN-2026-0103');
  await addSamples(app, H, bidA, [s1, s2]); // s1 在 A；s3 无批次
  await addSamples(app, H, bidB, [s2]); // s2 在 B
  const rm = (ids) => app.inject({ method: 'DELETE', url: `/api/fta/seq-batches/${bidA}/samples`, headers: H, payload: { ids } });
  const r = await rm([s1, s2, s3]);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().removed, 1); // 只有 s1 属于 A
  assert.deepEqual(r.json().ignored.map(i => i.sample_no).sort(), ['CN-2026-0102', 'CN-2026-0103']);
  assert.equal(batchOf(s1).b, null); // 已移出
  assert.equal(batchOf(s2).b, bidB); // 别的批不动
  // 不存在的 id 明确拒绝
  const g = await rm([uuid()]);
  assert.equal(g.statusCode, 400);
  assert.match(g.json().error, /不存在/);
  // 审计
  const audit = all(`SELECT after_json FROM audit_log WHERE action='SEQ_BATCH_REMOVE' ORDER BY rowid DESC LIMIT 1`);
  const after = JSON.parse(audit[0].after_json);
  assert.deepEqual(after.ids, [s1]);
  assert.equal(after.batch_no, 'RM-A');
});

test('结果文件绑定：PATCH 单样品绑/清空路径；seq_batch_id 白名单+存在校验', async () => {
  const { app, H } = await boot();
  const bid = (await mkBatch(app, H, { batch_no: 'RF-1', sent_date: '2026-11-05' })).json().id;
  const s = mkSample('TH-2026-88');
  // 单样品：先入批再绑路径（PATCH 走白名单）
  await addSamples(app, H, bid, [s]);
  const p1 = await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s}`, headers: H,
    payload: { result_file_path: 'D:\\测序结果\\2026\\Zhenxin_2026.xlsx' } });
  assert.equal(p1.statusCode, 200);
  assert.equal(batchOf(s).p, 'D:\\测序结果\\2026\\Zhenxin_2026.xlsx');
  // 改绑 + 同请求改批次
  const p2 = await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s}`, headers: H,
    payload: { result_file_path: 'D:\\测序结果\\2026\\v2.xlsx', seq_batch_id: bid } });
  assert.equal(p2.statusCode, 200);
  assert.equal(batchOf(s).p, 'D:\\测序结果\\2026\\v2.xlsx');
  assert.equal(batchOf(s).b, bid);
  // seq_batch_id 指向不存在的批次 → 400；置空 = 移出批次
  const bad = await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s}`, headers: H, payload: { seq_batch_id: uuid() } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /送测批次不存在/);
  const clear = await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s}`, headers: H, payload: { seq_batch_id: null } });
  assert.equal(clear.statusCode, 200);
  assert.equal(batchOf(s).b, null);
  // 路径过长 400
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s}`, headers: H, payload: { result_file_path: 'x'.repeat(501) } })).statusCode, 400);
  // 审计写入（UPDATE）
  const audit = all(`SELECT * FROM audit_log WHERE table_name='fta_sample' AND action='UPDATE' AND record_id=?`, [s]);
  assert.ok(audit.length >= 3);
});

test('整批绑定结果文件：全批生效；指定 ids 时限本批样品；空批 400', async () => {
  const { app, H } = await boot();
  const bid = (await mkBatch(app, H, { batch_no: 'RF-2' })).json().id;
  const empty = await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${bid}/results`, headers: H, payload: { result_file_path: 'D:\\a.xlsx' } });
  assert.equal(empty.statusCode, 400);
  assert.match(empty.json().error, /还没有样品/);

  const s1 = mkSample('PK-2026-01'), s2 = mkSample('PK-2026-02'), sOut = mkSample('PK-2026-03');
  await addSamples(app, H, bid, [s1, s2]);
  const allIn = await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${bid}/results`, headers: H, payload: { result_file_path: 'D:\\结果\\Zhenxin_2026_SSR_results.xlsx' } });
  assert.equal(allIn.statusCode, 200);
  assert.equal(allIn.json().bound, 2);
  assert.equal(batchOf(s1).p, 'D:\\结果\\Zhenxin_2026_SSR_results.xlsx');
  assert.equal(batchOf(s2).p, 'D:\\结果\\Zhenxin_2026_SSR_results.xlsx');

  // 子集 ids 生效；非本批样品 400；路径必填 400；批次 404
  const one = await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${bid}/results`, headers: H, payload: { result_file_path: 'D:\\结果\\only1.xlsx', ids: [s1] } });
  assert.equal(one.json().bound, 1);
  assert.equal(batchOf(s1).p, 'D:\\结果\\only1.xlsx');
  assert.equal(batchOf(s2).p, 'D:\\结果\\Zhenxin_2026_SSR_results.xlsx'); // s2 不受影响
  const outsider = await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${bid}/results`, headers: H, payload: { result_file_path: 'D:\\x.xlsx', ids: [sOut] } });
  assert.equal(outsider.statusCode, 400);
  assert.match(outsider.json().error, /不属于该送测批次/);
  assert.equal((await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${bid}/results`, headers: H, payload: {} })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${uuid()}/results`, headers: H, payload: { result_file_path: 'D:\\x.xlsx' } })).statusCode, 404);
  // 审计
  const audit = all(`SELECT * FROM audit_log WHERE action='SEQ_RESULTS_BIND'`);
  assert.ok(audit.length >= 2);
  const after = JSON.parse(audit[audit.length - 1].after_json);
  assert.equal(after.batch_no, 'RF-2');
  assert.deepEqual(after.sample_nos, ['PK-2026-01']);
});

test('权限：写操作 operator/viewer 403、未登录 401；读操作登录即可', async () => {
  const { app, H } = await boot();
  const opTok = await makeUserAndToken(app, { username: 'op6', password: 'p', role: 'operator' });
  const vTok = await makeUserAndToken(app, { username: 'v6', password: 'p', role: 'viewer' });
  const opH = { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' };
  const vH = { authorization: `Bearer ${vTok}`, 'content-type': 'application/json' };
  const sid = mkSample('TH-2026-99');
  const bid = (await mkBatch(app, H, { batch_no: 'PERM-1' })).json().id;
  // 建批次
  assert.equal((await mkBatch(app, opH, {})).statusCode, 403);
  assert.equal((await mkBatch(app, vH, {})).statusCode, 403);
  // 入批 / 移出 / 整批绑定
  assert.equal((await addSamples(app, opH, bid, [sid])).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/fta/seq-batches/${bid}/samples`, headers: opH, payload: { ids: [sid] } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/fta/seq-batches/${bid}/results`, headers: vH, payload: { result_file_path: 'D:\\x.xlsx' } })).statusCode, 403);
  // 单样品 PATCH
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/samples/${sid}`, headers: opH, payload: { result_file_path: 'D:\\x.xlsx' } })).statusCode, 403);
  // 未登录 401
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/seq-batches', headers: { 'content-type': 'application/json' }, payload: {} })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/fta/seq-batches' })).statusCode, 401);
  // 读操作：viewer 登录可看列表/详情
  assert.equal((await app.inject({ url: '/api/fta/seq-batches', headers: vH })).statusCode, 200);
  assert.equal((await app.inject({ url: `/api/fta/seq-batches/${bid}`, headers: vH })).statusCode, 200);
});

test('编辑批次：PATCH 改批次号/送测日期/实验室/备注；重名/空号/坏日期/空 body 校验；样品挂载不动', async () => {
  const { app, H } = await boot();
  const id = (await mkBatch(app, H, { batch_no: 'EDIT-A', sent_date: '2026-11-01', lab: '诺禾', note: '初版备注' })).json().id;
  await mkBatch(app, H, { batch_no: 'EDIT-B' }); // 占位，供重名校验
  const s = mkSample('TH-2026-50');
  await addSamples(app, H, id, [s]);

  // 全字段修改；lab 首尾空格 trim；样品挂载关系不动
  const p = await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H,
    payload: { batch_no: 'EDIT-A2', sent_date: '2026-11-08', lab: ' 生工生物 ', note: '改过的备注' } });
  assert.equal(p.statusCode, 200);
  assert.equal(p.json().batch_no, 'EDIT-A2');
  const row = get('SELECT * FROM fta_seq_batch WHERE id=?', [id]);
  assert.equal(row.batch_no, 'EDIT-A2');
  assert.equal(row.sent_date, '2026-11-08');
  assert.equal(row.lab, '生工生物');
  assert.equal(row.note, '改过的备注');
  assert.equal(batchOf(s).b, id);

  // 只清空：sent_date 空串 / lab note null → 全部落 null
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H,
    payload: { sent_date: '', lab: null, note: '' } })).statusCode, 200);
  const row2 = get('SELECT sent_date sd, lab l, note n FROM fta_seq_batch WHERE id=?', [id]);
  assert.equal(row2.sd, null); assert.equal(row2.l, null); assert.equal(row2.n, null);

  // 改成他人已占用的批次号 400；保持自己原号不算重名
  const dup = await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H, payload: { batch_no: 'EDIT-B' } });
  assert.equal(dup.statusCode, 400);
  assert.match(dup.json().error, /已存在/);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H, payload: { batch_no: 'EDIT-A2', note: 'x' } })).statusCode, 200);

  // 空号 / 超长 / 坏日期格式 / 空 body / 批次不存在
  assert.match((await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H, payload: { batch_no: '  ' } })).json().error, /不能为空/);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H, payload: { batch_no: 'x'.repeat(51) } })).statusCode, 400);
  const badDate = await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H, payload: { sent_date: '2026/11/08' } });
  assert.equal(badDate.statusCode, 400);
  assert.match(badDate.json().error, /YYYY-MM-DD/);
  const empty = await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`, headers: H, payload: {} });
  assert.equal(empty.statusCode, 400);
  assert.match(empty.json().error, /没有要更新的字段/);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${uuid()}`, headers: H, payload: { note: 'x' } })).statusCode, 404);

  // 权限：viewer 403
  const vTok = await makeUserAndToken(app, { username: 'vb1', password: 'p', role: 'viewer' });
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/seq-batches/${id}`,
    headers: { authorization: `Bearer ${vTok}`, 'content-type': 'application/json' }, payload: { note: 'x' } })).statusCode, 403);

  // 审计 before/after（首条 = 全字段修改那条）
  const audit = all(`SELECT * FROM audit_log WHERE table_name='fta_seq_batch' AND action='UPDATE' AND record_id=?`, [id]);
  assert.ok(audit.length >= 1);
  const first = audit[0];
  assert.equal(JSON.parse(first.before_json).batch_no, 'EDIT-A');
  assert.equal(JSON.parse(first.before_json).lab, '诺禾');
  assert.deepEqual(JSON.parse(first.after_json), { batch_no: 'EDIT-A2', sent_date: '2026-11-08', lab: '生工生物', note: '改过的备注' });
});
