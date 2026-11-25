import { test } from 'node:test';
import assert from 'node:assert';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 最新一次巡检状态（v1.20.10）：列表接口返回 last_insp_status/last_insp_issue/last_insp_date，
// 详情接口返回 lastInspection。口径：一切以最新一次巡检结果为准——normal=正常，
// open/resolved 的异常都按异常展示（用户原话「除正常外的其他状态都显示异常」）。
async function makeIso(app, H, no) {
  const { id } = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: no } })).json();
  return { id, isolate_no: no };
}
async function makeTube(app, H, isoId) {
  const r = await app.inject({ method: 'POST', url: `/api/isolates/${isoId}/tubes`, headers: H, payload: { storage_node_id: null, medium: 'water', filled_date: '2026-01-01' } });
  assert.equal(r.statusCode, 200);
}
async function report(app, H, code, opts = {}) {
  return app.inject({ method: 'POST', url: '/api/inspections', headers: H,
    payload: { isolate_code: code, category: 'tube', issue: 'contaminated', ...opts } });
}
async function listByNo(app, H) {
  const list = (await app.inject({ url: '/api/isolates?limit=50', headers: H })).json();
  return Object.fromEntries(list.rows.map(r => [r.isolate_no, r]));
}

test('最新巡检状态：列表/详情以最新一次巡检为准，resolved 异常仍算异常', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const inspRoutes = (await import('../src/routes/inspections.js')).default;
  const batchRoutes = (await import('../src/routes/inspection-batches.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(isoRoutes); await f.register(inspRoutes); await f.register(batchRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // A/D：异常 open；B：靠批次补正常；C：从没巡检（无管，不进批次范围）
  const a = await makeIso(app, H, 'L-A'); const b = await makeIso(app, H, 'L-B');
  const c = await makeIso(app, H, 'L-C'); const d = await makeIso(app, H, 'L-D');
  await makeTube(app, H, a.id); await makeTube(app, H, b.id); await makeTube(app, H, d.id);

  assert.equal((await report(app, H, a.isolate_no)).statusCode, 200);
  assert.equal((await report(app, H, d.isolate_no)).statusCode, 200);

  // 异常是最新一次 → 红；没巡检过 → 无字段（灰「未巡检」）
  let byNo = await listByNo(app, H);
  assert.equal(byNo['L-A'].last_insp_status, 'open');
  assert.equal(byNo['L-A'].last_insp_issue, 'contaminated');
  assert.equal(byNo['L-D'].last_insp_status, 'open');
  assert.equal(byNo['L-C'].last_insp_status, undefined);

  // A 的异常 resolve 后：最新一次巡检是 resolved → 仍按「异常」展示（不是正常）
  const inspList = (await app.inject({ url: '/api/inspections?status=open', headers: H })).json();
  const aInsp = inspList.rows.find(r => r.isolate_no === 'L-A');
  // 无 body 的 PATCH 不能带 content-type: application/json（Fastify 拒空 JSON 体），只发 auth 头
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/inspections/${aInsp.id}/resolve`, headers: { authorization: `Bearer ${tok}` } })).statusCode, 200);
  byNo = await listByNo(app, H);
  assert.equal(byNo['L-A'].last_insp_status, 'resolved');
  assert.notEqual(byNo['L-A'].last_insp_status, 'normal');
  const detA = (await app.inject({ url: `/api/isolates/${a.id}`, headers: H })).json();
  assert.equal(detA.lastInspection.status, 'resolved');
  assert.equal(detA.lastInspection.issue_zh, '污染'); // issue 由字典联查带出中文

  // 批次提交补「正常」：范围内未在本批上报的自动补（游离异常不算本批上报）→
  // D 旧异常被新补的正常覆盖（最新一次为准）
  const bt = (await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: H, payload: { scope_type: 'all' } })).json();
  const sub = (await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/submit`, headers: { authorization: `Bearer ${tok}` } })).json();
  assert.equal(sub.checked, 3); assert.equal(sub.abnormal, 0); assert.equal(sub.normal, 3); // 无 body POST 不能带 content-type: json
  byNo = await listByNo(app, H);
  assert.equal(byNo['L-D'].last_insp_status, 'normal'); // 最新一次（补记正常）覆盖旧异常
  assert.equal(byNo['L-B'].last_insp_status, 'normal');

  // 详情接口：lastInspection 与列表口径一致；正常记录挂在批次下
  const detD = (await app.inject({ url: `/api/isolates/${d.id}`, headers: H })).json();
  assert.equal(detD.lastInspection.status, 'normal');
  assert.equal(detD.lastInspection.batch_id, bt.id);
  const detC = (await app.inject({ url: `/api/isolates/${c.id}`, headers: H })).json();
  assert.equal(detC.lastInspection, null);
});
