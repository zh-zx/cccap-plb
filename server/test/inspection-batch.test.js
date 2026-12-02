import { test } from 'node:test';
import assert from 'node:assert';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 巡检批次（v1.20.9）：圈定范围 → 批内报异常 → 提交时自动补「正常」记录
async function makeTube(app, H, isoId, nodeId) {
  const r = await app.inject({ method: 'POST', url: `/api/isolates/${isoId}/tubes`, headers: H, payload: { storage_node_id: nodeId || null, medium: 'water', filled_date: '2026-01-01' } });
  assert.equal(r.statusCode, 200);
}
async function makeIso(app, H, no) {
  const { id } = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: no } })).json();
  return { id, isolate_no: no }; // POST /api/isolates 只回 { id }，编号用入参回填
}
async function report(app, H, code, opts = {}) {
  return app.inject({ method: 'POST', url: '/api/inspections', headers: H,
    payload: { isolate_code: code, category: 'tube', issue: 'contaminated', ...opts } });
}

test('巡检批次：全库在存范围 + 提交自动补正常 + 重复提交拒绝', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const inspRoutes = (await import('../src/routes/inspections.js')).default;
  const batchRoutes = (await import('../src/routes/inspection-batches.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(isoRoutes); await f.register(inspRoutes); await f.register(batchRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // 三株菌：A/B 有在存管，C 无任何管（不在库 → 不入范围）
  const a = await makeIso(app, H, 'B-A'); const b = await makeIso(app, H, 'B-B'); const c = await makeIso(app, H, 'B-C');
  await makeTube(app, H, a.id); await makeTube(app, H, b.id);

  // 开始批次（默认全库在存）
  const bt = (await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: H, payload: { scope_type: 'all' } })).json();
  assert.equal(bt.scope_type, 'all'); assert.equal(bt.status, 'open');

  // 批内上报 A 异常（带 batch_id）；C 不在库——上报本身允许（记录事实），但提交时不算范围
  const r1 = await report(app, H, a.isolate_no, { batch_id: bt.id });
  assert.equal(r1.statusCode, 200);
  await report(app, H, c.isolate_no, { batch_id: bt.id });

  // 提交：范围 = {A,B}，范围内已报异常 = {A}，范围外异常 = {C} → checked=2, abnormal=1, normal=1, out_of_scope_abnormal=1
  const A = { authorization: `Bearer ${tok}` };
  const sub = (await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/submit`, headers: A })).json();
  assert.equal(sub.checked, 2); assert.equal(sub.abnormal, 1); assert.equal(sub.normal, 1); assert.equal(sub.out_of_scope_abnormal, 1);

  // B 拿到「正常」记录：issue 空、status='normal'、挂在批次下
  const det = (await app.inject({ url: `/api/isolates/${b.id}`, headers: H })).json();
  assert.equal(det.inspections.length, 1);
  assert.equal(det.inspections[0].status, 'normal');
  assert.equal(det.inspections[0].issue, null);
  assert.equal(det.inspections[0].batch_id, bt.id);
  // A 的异常记录仍是 open，不受影响
  const detA = (await app.inject({ url: `/api/isolates/${a.id}`, headers: H })).json();
  assert.equal(detA.inspections[0].status, 'open');
  assert.equal(detA.inspections[0].batch_id, bt.id);

  // 重复提交拒绝
  const again = await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/submit`, headers: { authorization: `Bearer ${tok}` } });
  assert.equal(again.statusCode, 400);
  // 已提交批次不能再上报
  const late = await report(app, H, b.isolate_no, { batch_id: bt.id });
  assert.equal(late.statusCode, 400);

  // 未解决列表只含异常（正常记录不进 open 列表）
  const open = (await app.inject({ url: '/api/inspections?status=open&limit=100', headers: H })).json();
  assert.equal(open.rows.length, 2); // A + C 两条异常
  // 批次历史带汇总
  const hist = (await app.inject({ url: '/api/inspection-batches?limit=10', headers: H })).json();
  assert.equal(hist.rows[0].summary.normal, 1);
});

test('巡检批次：按位置圈定（递归子树）+ 放弃不补正常 + operator 可用 viewer 403', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const inspRoutes = (await import('../src/routes/inspections.js')).default;
  const batchRoutes = (await import('../src/routes/inspection-batches.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(locRoutes); await f.register(isoRoutes); await f.register(inspRoutes); await f.register(batchRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // 存储树：冰箱1 → 层 → 盒A（挂 in1）；冰箱2 → 层2 → 盒B（挂 out1）——两台设备互不相干
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '冰箱1' } })).json();
  const lvl = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'level', name: '二层', parent_id: dev.id } })).json();
  const boxA = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', name: '盒A', parent_id: lvl.id, meta: { rows: 1, cols: 1 } } })).json();
  const dev2 = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '冰箱2' } })).json();
  const lvl2 = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'level', name: '一层', parent_id: dev2.id } })).json();
  const boxB = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', name: '盒B', parent_id: lvl2.id, meta: { rows: 1, cols: 1 } } })).json();
  const in1 = (await app.inject({ url: `/api/locations/${boxA.id}/grid`, headers: H })).json().cells[0].slotId;
  const out1 = (await app.inject({ url: `/api/locations/${boxB.id}/grid`, headers: H })).json().cells[0].slotId;

  const inside = await makeIso(app, H, 'L-IN'); const outside = await makeIso(app, H, 'L-OUT');
  await makeTube(app, H, inside.id, in1); await makeTube(app, H, outside.id, out1);

  // 范围=设备（递归含层/盒下的孔位）→ 只有 inside 在范围内
  const bt = (await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: H, payload: { scope_type: 'location', scope_node_id: dev.id } })).json();
  assert.ok(bt.scope_path.includes('冰箱1'));
  const pre = (await app.inject({ url: `/api/inspection-batches/${bt.id}`, headers: H })).json();
  // reported_count=0；范围本身看不到数量，提交时验证
  const sub2 = (await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/submit`, headers: { authorization: `Bearer ${tok}` } })).json();
  assert.equal(sub2.checked, 1); assert.equal(sub2.normal, 1);
  const detOut = (await app.inject({ url: `/api/isolates/${outside.id}`, headers: H })).json();
  assert.equal(detOut.inspections.length, 0); // 范围外不补

  // 放弃批次：不补任何正常记录
  const bt2 = (await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: H, payload: { scope_type: 'all' } })).json();
  const cx = await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt2.id}/cancel`, headers: { authorization: `Bearer ${tok}` } });
  assert.equal(cx.statusCode, 200);
  const all = (await app.inject({ url: '/api/isolates?limit=50', headers: H })).json();
  const detIn = (await app.inject({ url: `/api/isolates/${inside.id}`, headers: H })).json();
  assert.equal(detIn.inspections.filter(x => x.status === 'normal').length, 1); // 只有第一批次的 1 条
  assert.ok(all.total >= 2);

  // operator 角色可用；viewer 403
  const otok = await makeUserAndToken(app, { username: 'op1', role: 'operator' });
  const ok1 = await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: { authorization: `Bearer ${otok}`, 'content-type': 'application/json' }, payload: { scope_type: 'all' } });
  assert.equal(ok1.statusCode, 200);
  const vtok = await makeUserAndToken(app, { username: 'viewer1', role: 'viewer' });
  const v = await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: { authorization: `Bearer ${vtok}`, 'content-type': 'application/json' }, payload: { scope_type: 'all' } });
  assert.equal(v.statusCode, 403);

  // 按位置但漏传 scope_node_id → 400
  const bad = await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: { authorization: `Bearer ${otok}`, 'content-type': 'application/json' }, payload: { scope_type: 'location' } });
  assert.equal(bad.statusCode, 400);
});
