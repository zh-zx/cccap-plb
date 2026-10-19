import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 阶段N（操作员工作流）B2：工作记录 / 巡检 / 阈值规则 / 存储总览 / 提醒扩展
async function setup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isolatesRoutes = (await import('../src/routes/isolates.js')).default;
  const locationsRoutes = (await import('../src/routes/locations.js')).default;
  const workRoutes = (await import('../src/routes/work-records.js')).default;
  const inspectionRoutes = (await import('../src/routes/inspections.js')).default;
  const thresholdRoutes = (await import('../src/routes/thresholds.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(isolatesRoutes);
    await f.register(locationsRoutes);
    await f.register(workRoutes);
    await f.register(inspectionRoutes);
    await f.register(thresholdRoutes);
    await f.register(storageRoutes);
  });
  const admin = await makeUserAndToken(app, { username: 'admin', password: 'admin123', role: 'admin' });
  const op = await makeUserAndToken(app, { username: 'op', password: 'p', role: 'operator' });
  const A = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };
  const O = { authorization: `Bearer ${op}`, 'content-type': 'application/json' };
  return { app, A, O };
}

test('工作记录：批量补录 plate → 生成 work_record + 传代事件 + 回写活化日期', async () => {
  const { app, A, O } = await setup();
  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-A01' } })).json();
  const b = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-A02' } })).json();
  const res = await app.inject({ method: 'POST', url: '/api/work-records', headers: O,
    payload: { op_type: 'plate', op_date: '2025-01-01', isolate_ids: [a.id, b.id], note: '补录' } });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.count, 2);
  assert.equal(body.tubesPlaced, 0);

  const detail = (await app.inject({ url: `/api/isolates/${a.id}`, headers: O })).json();
  assert.equal(detail.isolate.last_activation_date, '2025-01-01');
  const ev = detail.events.find((e) => e.kind === 'plate');
  assert.ok(ev, '应有 kind=plate 的传代事件');
  assert.equal(ev.operator, 'op', 'operator 取 JWT display_name');

  // operator 角色 GET 仅见本人记录
  const list = (await app.inject({ url: '/api/work-records', headers: O })).json();
  assert.ok(list.rows.some((r) => r.id === body.id));

  // 非法 op_type → 400
  assert.equal((await app.inject({ method: 'POST', url: '/api/work-records', headers: O,
    payload: { op_type: 'nope', isolate_ids: [a.id] } })).statusCode, 400);
  await app.close();
});

test('工作记录：tube 类型按盒分配空闲孔位并放置冻存管', async () => {
  const { app, A, O } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '冰箱A' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: dev.id, name: '盒1', meta: { rows: 1, cols: 1 } } })).json();
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-T01' } })).json();
  const res = await app.inject({ method: 'POST', url: '/api/work-records', headers: O,
    payload: { op_type: 'tube', op_date: '2025-02-02', isolate_ids: [iso.id], box_id: box.id, medium: 'water' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().tubesPlaced, 1);
  // 只有一个孔位：第二株无处可放，tubesPlaced 保持 1
  const iso2 = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-T02' } })).json();
  const res2 = await app.inject({ method: 'POST', url: '/api/work-records', headers: O,
    payload: { op_type: 'tube', op_date: '2025-02-03', isolate_ids: [iso2.id], box_id: box.id } });
  assert.equal(res2.json().tubesPlaced, 0);
  await app.close();
});

test('巡检：登记开放异常 → 查询 → 解决', async () => {
  const { app, A, O } = await setup();
  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-B01' } })).json();
  const r = await app.inject({ method: 'POST', url: '/api/inspections', headers: O,
    payload: { category: 'plate', isolate_code: 'PI-B01', issue: 'contaminated' } });
  assert.equal(r.statusCode, 200);
  const id = r.json().id;

  const open = (await app.inject({ url: '/api/inspections?status=open', headers: O })).json();
  assert.ok(open.rows.some((x) => x.isolate_no === 'PI-B01'));

  assert.equal((await app.inject({ method: 'PATCH', url: `/api/inspections/${id}/resolve`, headers: { authorization: O.authorization } })).statusCode, 200);
  const resolved = (await app.inject({ url: '/api/inspections?status=resolved', headers: O })).json();
  assert.ok(resolved.rows.some((x) => x.isolate_no === 'PI-B01'));

  // 非法 issue → 400；未知菌株 → 404
  assert.equal((await app.inject({ method: 'POST', url: '/api/inspections', headers: O,
    payload: { category: 'plate', isolate_code: 'PI-B01', issue: 'zzz' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/inspections', headers: O,
    payload: { category: 'plate', isolate_code: 'PI-NONE', issue: 'contaminated' } })).statusCode, 404);
  await app.close();
});

test('阈值规则：管理员 CRUD，operator 只读', async () => {
  const { app, A, O } = await setup();
  const g = (await app.inject({ url: '/api/thresholds', headers: O })).json();
  assert.ok(g.rows.length >= 4, 'operator 可读全部规则');

  assert.equal((await app.inject({ method: 'POST', url: '/api/thresholds', headers: O,
    payload: { key: 'x.test', label_zh: 'x', days: 5 } })).statusCode, 403);

  const c = await app.inject({ method: 'POST', url: '/api/thresholds', headers: A,
    payload: { key: 'x.test', label_zh: '测试', days: 10, ref: '', enabled: 1 } });
  assert.equal(c.statusCode, 200);
  const id = c.json().id;

  // 重复 key → 409；非法 days → 400
  assert.equal((await app.inject({ method: 'POST', url: '/api/thresholds', headers: A,
    payload: { key: 'x.test', label_zh: 'x', days: 5 } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: '/api/thresholds', headers: A,
    payload: { key: 'x.bad', label_zh: 'x', days: 0 } })).statusCode, 400);

  assert.equal((await app.inject({ method: 'PUT', url: `/api/thresholds/${id}`, headers: A, payload: { days: 20 } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/thresholds/${id}`, headers: A })).statusCode, 200);
  await app.close();
});

test('存储总览：设备 → 盒 占用统计', async () => {
  const { app, A } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '冰箱A' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: dev.id, name: '盒1', meta: { rows: 2, cols: 2 } } })).json();
  const slots = (await app.inject({ url: `/api/locations?parent=${box.id}`, headers: A })).json().rows;
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-C01' } })).json();
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: A,
    payload: { storage_node_id: slots[0].id, medium: 'water', status: '在存' } });

  const ov = (await app.inject({ url: '/api/storage/overview', headers: A })).json();
  const d = ov.tree.find((x) => x.device.id === dev.id);
  assert.ok(d, '应含设备节点');
  const bx = d.boxes.find((x) => x.id === box.id);
  assert.ok(bx, '应含盒节点');
  assert.equal(bx.totalSlots, 4);
  assert.ok(bx.occupied >= 1);
  assert.ok(bx.isolates >= 1);
  await app.close();
});

test('盒内网格：占用孔位标记 abnormal（未解决巡检），解决后转 false', async () => {
  const { app, A, O } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '培养箱A' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: dev.id, name: '盒1', meta: { rows: 1, cols: 2 } } })).json();
  const slots = (await app.inject({ url: `/api/locations?parent=${box.id}`, headers: A })).json().rows;
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-D01', country: 'CN' } })).json();
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: A,
    payload: { storage_node_id: slots[0].id, medium: 'water', status: '在存' } });

  // 无巡检时 abnormal=false，且保留 isolate_no/country
  let g = (await app.inject({ url: `/api/locations/${box.id}/grid`, headers: A })).json();
  assert.equal(g.view, 'cells');
  const cell0 = g.cells.find((c) => c.slotId === slots[0].id);
  assert.ok(cell0.occupancy, '占用孔位应有 occupancy');
  assert.equal(cell0.occupancy.abnormal, false);
  assert.equal(cell0.occupancy.isolate_no, 'PI-D01');
  assert.equal(cell0.occupancy.country, 'CN');
  // 空孔位 occupancy 为 null
  assert.equal(g.cells.find((c) => c.slotId === slots[1].id).occupancy, null);

  // 登记开放异常 → abnormal=true
  const insp = await app.inject({ method: 'POST', url: '/api/inspections', headers: O,
    payload: { category: 'tube', isolate_code: 'PI-D01', issue: 'contaminated' } });
  assert.equal(insp.statusCode, 200);
  g = (await app.inject({ url: `/api/locations/${box.id}/grid`, headers: A })).json();
  assert.equal(g.cells.find((c) => c.slotId === slots[0].id).occupancy.abnormal, true);

  // 解决后 → false
  await app.inject({ method: 'PATCH', url: `/api/inspections/${insp.json().id}/resolve`, headers: { authorization: O.authorization } });
  g = (await app.inject({ url: `/api/locations/${box.id}/grid`, headers: A })).json();
  assert.equal(g.cells.find((c) => c.slotId === slots[0].id).occupancy.abnormal, false);
  await app.close();
});

test('提醒扩展：转板超期投递 due 消息（去重）', async () => {
  await makeTestApp();
  const { run, get } = await import('../src/db/connection.js');
  const { postDueReminders } = await import('../src/services/reminders.js');
  run('INSERT INTO isolate (id,isolate_no) VALUES (?,?)', ['iso-plate-1', 'PI-PL01']);
  run('INSERT INTO subculture_event (id,isolate_id,operator,activation_date,kind) VALUES (?,?,?,?,?)',
    ['ev-plate-1', 'iso-plate-1', 'op', '2020-01-01', 'plate']);
  const n = postDueReminders();
  assert.ok(n >= 1, '应至少投递一条提醒');
  const msg = get("SELECT * FROM sys_message WHERE type='due' AND ref_table='isolate' AND ref_id=?", ['iso-plate-1']);
  assert.ok(msg, '应有 due 消息');
  assert.ok(msg.title.includes('转板后超'), `标题应含“转板后超”：${msg.title}`);
  assert.equal(msg.user_id, null);
  assert.equal(msg.role, null);
  const n2 = postDueReminders();
  assert.equal(n2, 0, '同日去重');
});
