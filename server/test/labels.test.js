import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';
import { renderHtml, renderZpl } from '../src/services/label-render.js';

test('标签模板：预设2个；editor可建；viewer可读不可写；预设不可删', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); });
  const ed = await makeUserAndToken(app, { username: 'editor', password: 'p', role: 'editor' });
  const E = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const list0 = (await app.inject({ url: '/api/labels/templates', headers: E })).json().templates;
  assert.equal(list0.filter(t => t.is_preset).length, 2);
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
