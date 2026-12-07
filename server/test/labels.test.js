import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';
import { renderHtml, renderZpl } from '../src/services/label-render.js';

test('标签模板：预设3个（培养物/寄主/冻存盒）；editor可建；viewer可读不可写；预设不可删', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); });
  const ed = await makeUserAndToken(app, { username: 'editor', password: 'p', role: 'editor' });
  const E = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const list0 = (await app.inject({ url: '/api/labels/templates', headers: E })).json().templates;
  assert.equal(list0.filter(t => t.is_preset).length, 3);
  const created = await app.inject({ method: 'POST', url: '/api/labels/templates', headers: E, payload: { name: '我的标签', width: 40, height: 15, shape: 'rect', elements: [{ type: 'text', bind: 'isolate_no', x: 1, y: 1 }] } });
  assert.equal(created.statusCode, 200); const tid = created.json().id;
  assert.ok((await app.inject({ url: '/api/labels/templates', headers: E })).json().templates.some(t => t.id === tid));
  // 预设不可删（在第二个 makeTestApp 切换全局测试库之前验证——connection.js 为单例库）
  const preset = list0.find(t => t.is_preset);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/labels/templates/${preset.id}`, headers: E })).statusCode, 400);
  // viewer 读得到、写 403
  const app2 = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); });
  const vw = await makeUserAndToken(app2, { username: 'vv', password: 'p', role: 'viewer' });
  assert.equal((await app2.inject({ url: '/api/labels/templates', headers: { authorization: `Bearer ${vw}` } })).statusCode, 200);
  assert.equal((await app2.inject({ method: 'POST', url: '/api/labels/templates', headers: { authorization: `Bearer ${vw}`, 'content-type': 'application/json' }, payload: { name: 'x' } })).statusCode, 403);
});

test('渲染：HTML含条码dataURL与菌株号；ZPL含^XA/^FS', async () => {
  const tpl = { width: 50, height: 30, shape: 'rounded', dpi: 203, elements_json: JSON.stringify([
    { type: 'text', bind: 'isolate_no', x: 2, y: 2, fontSize: 10 },
    { type: 'barcode', symbology: 'code128', bind: 'code', x: 2, y: 18, w: 34, h: 8 },
  ]) };
  // bwip-js v4 的 toBuffer 为异步，renderHtml 返回 Promise，需 await
  const { labelsHtml } = await renderHtml(tpl, [{ isolate_no: 'PI-TEST' }]);
  assert.ok(labelsHtml.includes('PI-TEST'));
  assert.ok(labelsHtml.includes('data:image/png;base64,'));
  const { zpl } = renderZpl(tpl, [{ isolate_no: 'PI-TEST' }]);
  assert.ok(zpl.startsWith('^XA')); assert.ok(zpl.includes('^FDPI-TEST^FS') || zpl.includes('^FDLA,PI-TEST')); assert.ok(zpl.includes('^XZ'));
});

test('渲染：静态文字元素(无bind的value)直接输出', async () => {
  const tpl = { width: 30, height: 10, elements_json: JSON.stringify([{ type: 'text', value: '实验室专用', x: 1, y: 1, fontSize: 8 }]) };
  const { labelsHtml } = await renderHtml(tpl, [{}]);
  assert.ok(labelsHtml.includes('实验室专用'));
  const { zpl } = renderZpl(tpl, [{}]);
  assert.ok(zpl.includes('实验室专用'));
});

test('预览接口：/api/labels/preview 用预设模板返回HTML', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); });
  const ed = await makeUserAndToken(app, { username: 'e', password: 'p', role: 'editor' });
  const list = (await app.inject({ url: '/api/labels/templates', headers: { authorization: `Bearer ${ed}` } })).json().templates;
  const preset = list.find(t => t.type === 'culture');
  const r = await app.inject({ url: `/api/labels/preview?template=${preset.id}&kind=culture`, headers: { authorization: `Bearer ${ed}` } });
  assert.equal(r.statusCode, 200); assert.ok(r.json().labelsHtml.includes('<html'));
});

test('打印 BarTender 渠道：缺模板名400；带模板名则入队并持久化 bt_name + data 全字段快照', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); await f.register(isoRoutes); await f.register(printRoutes); });
  const ed = await makeUserAndToken(app, { username: 'e', password: 'p', role: 'editor' });
  const H = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'BT-1', country: 'CN', host: 'potato', last_activation_date: '2024-01-01' } })).json();
  const preset = (await app.inject({ url: '/api/labels/templates', headers: H })).json().templates.find(t => t.type === 'culture');
  // 未选 BarTender 模板 → 400
  const bad = await app.inject({ method: 'POST', url: '/api/print', headers: H, payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], transport: 'bartender' } });
  assert.equal(bad.statusCode, 400);
  // 选定模板名 → 无代理入队 pending；bt_name 持久化，data 含全字段（isolate_no/country/host…），html 不渲染（空）
  const ok = await app.inject({ method: 'POST', url: '/api/print', headers: H, payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], transport: 'bartender', bartenderTemplate: '冻存管标·3.6×0.95异形' } });
  assert.equal(ok.statusCode, 200); assert.equal(ok.json().delivered, false);
  const job = (await app.inject({ url: `/api/print/status/${ok.json().jobId}`, headers: H })).json();
  assert.equal(job.status, 'pending'); assert.equal(job.transport, 'bartender'); assert.equal(job.bt_name, '冻存管标·3.6×0.95异形');
  assert.ok(!job.html, 'BarTender 任务不应渲染 HTML');
  const data = JSON.parse(job.data_json); assert.equal(data[0].isolate_no, 'BT-1'); assert.equal(data[0].host, 'potato');
});

test('打印路由：无代理时入队pending、delivered=false；/printers空', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); await f.register(isoRoutes); await f.register(printRoutes); });
  const ed = await makeUserAndToken(app, { username: 'e', password: 'p', role: 'editor' });
  const H = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'PR-1', country: 'CN', last_activation_date: '2024-01-01' } })).json();
  const preset = (await app.inject({ url: '/api/labels/templates', headers: H })).json().templates.find(t => t.type === 'culture');
  const p = await app.inject({ method: 'POST', url: '/api/print', headers: H, payload: { templateId: preset.id, kind: 'culture', ids: [iso.id] } });
  assert.equal(p.statusCode, 200); assert.equal(p.json().delivered, false); assert.equal(p.json().count, 1);
  const job = (await app.inject({ url: `/api/print/status/${p.json().jobId}`, headers: H })).json();
  assert.equal(job.status, 'pending'); assert.ok((job.html || '').includes('PR-1'));
  assert.deepEqual((await app.inject({ url: '/api/print/printers', headers: H })).json().agents, []);
});

test('打印队列：jobs查询状态字段(dispatched=0)；取消pending；重复取消400；已完成不可取消；viewer 403', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); await f.register(isoRoutes); await f.register(printRoutes); });
  const ed = await makeUserAndToken(app, { username: 'e', password: 'p', role: 'editor' });
  const H = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'PQ-1', country: 'CN', last_activation_date: '2024-01-01' } })).json();
  const preset = (await app.inject({ url: '/api/labels/templates', headers: H })).json().templates.find(t => t.type === 'culture');
  const p = await app.inject({ method: 'POST', url: '/api/print', headers: H, payload: { templateId: preset.id, kind: 'culture', ids: [iso.id] } });
  assert.equal(p.statusCode, 200); assert.equal(p.json().delivered, false);
  const jobId = p.json().jobId;

  // GET /api/print/jobs?status=pending 含该任务；字段齐全且 dispatched=0
  const pend = (await app.inject({ url: '/api/print/jobs?status=pending', headers: H })).json().jobs;
  const job = pend.find(j => j.id === jobId);
  assert.ok(job, 'pending 列表应含新任务');
  assert.equal(job.dispatched, 0); assert.equal(job.transport, 'driver'); assert.equal(job.status, 'pending');
  // 完整字段（render_kind/agent_id/dispatched）经 status 接口校验
  const full = (await app.inject({ url: `/api/print/status/${jobId}`, headers: H })).json();
  assert.equal(full.render_kind, 'html'); assert.equal(full.agent_id, null); assert.equal(full.dispatched, 0);

  // 取消 → success；jobs 中状态为 cancelled
  const c1 = await app.inject({ method: 'POST', url: `/api/print/${jobId}/cancel`, headers: H, payload: {} });
  assert.equal(c1.statusCode, 200); assert.equal(c1.json().success, true);
  const after = (await app.inject({ url: '/api/print/jobs', headers: H })).json().jobs.find(j => j.id === jobId);
  assert.equal(after.status, 'cancelled');

  // 重复取消 → 400
  const c2 = await app.inject({ method: 'POST', url: `/api/print/${jobId}/cancel`, headers: H, payload: {} });
  assert.equal(c2.statusCode, 400);

  // 已完成任务不可取消（未配 print.agent_token 时 fail-closed 401；配置并携带 Bearer 后回执生效）
  const p2 = await app.inject({ method: 'POST', url: '/api/print', headers: H, payload: { templateId: preset.id, kind: 'culture', ids: [iso.id] } });
  const unauthUpd = await app.inject({ method: 'POST', url: '/api/print/update', payload: { jobId: p2.json().jobId, status: 'completed' } });
  assert.equal(unauthUpd.statusCode, 401);
  const { run } = await import('../src/db/connection.js');
  const { clearSettingsCache } = await import('../src/db/settings.js');
  run("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('print.agent_token', ?)", ['test-print-agent-secret']);
  clearSettingsCache();
  // v1.29.2：只有「已派发、等回执」的任务接受回执。模拟代理已接管该任务（真实环境由 dispatch 完成）。
  run("UPDATE print_job SET status='queued', dispatched=1, agent_id='ag-test', dispatch_attempt=1, dispatched_at=datetime('now') WHERE id=?", [p2.json().jobId]);
  const okUpd = await app.inject({
    method: 'POST', url: '/api/print/update',
    headers: { authorization: 'Bearer test-print-agent-secret', 'content-type': 'application/json' },
    payload: { jobId: p2.json().jobId, agentId: 'ag-test', attempt: 1, status: 'completed' },
  });
  assert.equal(okUpd.statusCode, 200);
  const c3 = await app.inject({ method: 'POST', url: `/api/print/${p2.json().jobId}/cancel`, headers: H, payload: {} });
  assert.equal(c3.statusCode, 400);

  // viewer 无取消权限 → 403
  const p3 = await app.inject({ method: 'POST', url: '/api/print', headers: H, payload: { templateId: preset.id, kind: 'culture', ids: [iso.id] } });
  const vw = await makeUserAndToken(app, { username: 'vw', password: 'p', role: 'viewer' });
  const c4 = await app.inject({ method: 'POST', url: `/api/print/${p3.json().jobId}/cancel`, headers: { authorization: `Bearer ${vw}` } });
  assert.equal(c4.statusCode, 403);
  // viewer 仍可读 jobs 列表
  assert.equal((await app.inject({ url: '/api/print/jobs', headers: { authorization: `Bearer ${vw}` } })).statusCode, 200);
});
