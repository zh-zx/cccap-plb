// v1.30.9 第二批 S4 服务端配套：POST /api/work-records 可选幂等键 client_request_id。
// 客户端提交超时/网络中断后无法得知服务端是否已落库；重试时携带同一 client_request_id，
// 服务端直接返回第一次的结果且不重复写 work_record / subculture_event / tube / audit。
// 未传 client_request_id 的既有调用行为完全不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

async function setup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isolateRoutes = (await import('../src/routes/isolates.js')).default;
  const workRecordRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(isolateRoutes);
    await f.register(workRecordRoutes);
  });
  const adminTok = await makeUserAndToken(app, { username: 'admin' });
  const opTok = await makeUserAndToken(app, { username: 'op1', role: 'operator' });
  const H = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
  const OH = { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' };
  const { run, get, all } = await import('../src/db/connection.js');
  const createIsolate = async (isolate_no) => {
    const r = await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().id;
  };
  const postWork = (payload, headers = OH) =>
    app.inject({ method: 'POST', url: '/api/work-records', headers, payload });
  const count = (table) => get(`SELECT COUNT(*) c FROM ${table}`).c;
  return { app, H, OH, run, get, all, createIsolate, postWork, count };
}

test('v1.30.9 S4：同一 client_request_id 重复提交只落一次；不同键/不传键保持原行为', async () => {
  const { createIsolate, postWork, get, count } = await setup();
  const i1 = await createIsolate('IDEM-1');
  const payload = { op_type: 'plate', op_date: '2026-06-01', isolate_ids: [i1], client_request_id: 'req-1001' };

  const r1 = await postWork(payload);
  assert.equal(r1.statusCode, 200, r1.body);
  const b1 = r1.json();
  assert.equal(b1.count, 1);
  assert.deepEqual(b1.processedIds, [i1]);
  assert.equal(count('work_record'), 1);
  assert.equal(count('subculture_event'), 1);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i1]).last_activation_date, '2026-06-01');

  // 重放（模拟响应丢失后重试）：返回完全相同的结果，不新增任何记录
  const r2 = await postWork(payload);
  assert.equal(r2.statusCode, 200, r2.body);
  assert.deepEqual(r2.json(), b1);
  assert.equal(count('work_record'), 1, '重放不得重复写 work_record');
  assert.equal(count('subculture_event'), 1, '重放不得重复写 subculture_event');
  assert.equal(get('SELECT COUNT(*) c FROM audit_log WHERE table_name=? AND action=?', ['work_record', 'CREATE']).c, 1);

  // 不同 client_request_id → 正常创建第二条（同一菌株同日允许再次作业）
  const r3 = await postWork({ ...payload, client_request_id: 'req-1002' });
  assert.equal(r3.statusCode, 200, r3.body);
  assert.notEqual(r3.json().id, b1.id);
  assert.equal(count('work_record'), 2);
  assert.equal(count('subculture_event'), 2);

  // 未传 client_request_id → 兼容既有行为：每次都是新记录
  const r4 = await postWork({ op_type: 'plate', op_date: '2026-06-02', isolate_ids: [i1] });
  const r5 = await postWork({ op_type: 'plate', op_date: '2026-06-02', isolate_ids: [i1] });
  assert.equal(r4.statusCode, 200, r4.body);
  assert.equal(r5.statusCode, 200, r5.body);
  assert.notEqual(r4.json().id, r5.json().id);
  assert.equal(count('work_record'), 4);
  assert.equal(count('subculture_event'), 4);
});

test('v1.30.9 S4：部分放入（200 带 unplaced）与满盒（409）的幂等重放不重复占孔/写记录', async () => {
  const { run, get, all, createIsolate, postWork, count } = await setup();
  const i1 = await createIsolate('IDEM-P1');
  const i2 = await createIsolate('IDEM-P2');
  // 1 个孔位的盒：两株转管 → i1 落槽、i2 未放管（200 partial）
  run("INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES ('box-one',NULL,'box','单孔盒','ONE-1','isolate')");
  run("INSERT INTO storage_node (id,parent_id,kind,name,domain) VALUES ('slot-1','box-one','slot','A1','isolate')");
  // 无孔位的满盒
  run("INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES ('box-empty',NULL,'box','空盒','EMPTY-1','isolate')");

  const partialPayload = {
    op_type: 'tube', op_date: '2026-06-03', isolate_ids: [i1, i2],
    box_id: 'box-one', medium: 'water', client_request_id: 'req-partial-1',
  };
  const r1 = await postWork(partialPayload);
  assert.equal(r1.statusCode, 200, r1.body);
  const b1 = r1.json();
  assert.deepEqual(b1.processedIds, [i1]);
  assert.equal(b1.unplaced.length, 1);
  assert.equal(b1.unplaced[0].id, i2);
  assert.equal(b1.tubesPlaced, 1);
  assert.equal(count('tube'), 1);
  assert.equal(count('subculture_event'), 1);
  const tubesBefore = all('SELECT id, isolate_id, storage_node_id, status FROM tube');
  const eventsBefore = all('SELECT id, isolate_id FROM subculture_event');

  const r2 = await postWork(partialPayload);
  assert.equal(r2.statusCode, 200, r2.body);
  assert.deepEqual(r2.json(), b1, '重放返回首次结果');
  assert.equal(count('tube'), 1, '重放不得重复占孔');
  assert.equal(count('subculture_event'), 1);
  assert.deepEqual(all('SELECT id, isolate_id, storage_node_id, status FROM tube'), tubesBefore);
  assert.deepEqual(all('SELECT id, isolate_id FROM subculture_event'), eventsBefore);
  assert.equal(get("SELECT COUNT(*) c FROM tube WHERE storage_node_id='slot-1' AND status='在存'").c, 1);

  // 满盒（无空孔）：两株都要落槽 → 409，整批拒收；重放仍 409 且审计只记一次
  const fullPayload = {
    op_type: 'tube', op_date: '2099-01-01', isolate_ids: [i1, i2],
    box_id: 'box-empty', client_request_id: 'req-full-1',
  };
  const f1 = await postWork(fullPayload);
  assert.equal(f1.statusCode, 409, f1.body);
  const fb = f1.json();
  assert.deepEqual(fb.processedIds, []);
  assert.equal(fb.unplaced.length, 2);
  const auditC = () => get("SELECT COUNT(*) c FROM audit_log WHERE table_name='work_record' AND action='CREATE'").c;
  const auditsAfterFirst = auditC();
  const f2 = await postWork(fullPayload);
  assert.equal(f2.statusCode, 409, f2.body);
  assert.deepEqual(f2.json(), fb);
  assert.equal(auditC(), auditsAfterFirst, '重放不得重复写审计');
  assert.equal(count('work_record'), 1, '满盒 409 不写 work_record');
});

test('v1.30.9 S4：client_request_id 校验与 400 校验失败不占键', async () => {
  const { createIsolate, postWork, count } = await setup();
  const i1 = await createIsolate('IDEM-V1');
  for (const bad of [123, '', '   ', 'x'.repeat(129), { a: 1 }]) {
    const r = await postWork({ op_type: 'plate', op_date: '2026-06-05', isolate_ids: [i1], client_request_id: bad });
    assert.equal(r.statusCode, 400, `client_request_id=${JSON.stringify(bad)} 应 400`);
    assert.match(r.json().error, /client_request_id/);
  }
  assert.equal(count('work_record'), 0);
  // 校验失败（无效 op_type）不应占键：随后用同一键的合法请求应正常执行
  let r = await postWork({ op_type: 'nope', op_date: '2026-06-05', isolate_ids: [i1], client_request_id: 'req-reuse-1' });
  assert.equal(r.statusCode, 400);
  r = await postWork({ op_type: 'plate', op_date: '2026-06-05', isolate_ids: [i1], client_request_id: 'req-reuse-1' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().count, 1);
  assert.equal(count('work_record'), 1);
});
