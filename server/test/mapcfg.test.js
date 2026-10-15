import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('地图底图预留配置：admin PUT→GET 回读且不回传原始key；key空串保持/clear清空；非法provider 403/400', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const mapCfgRoutes = (await import('../src/routes/mapcfg.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(mapCfgRoutes); });
  const admin = await makeUserAndToken(app, { role: 'admin' });
  const H = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };

  // 初始：默认 offline，key 未配置
  const g0 = (await app.inject({ url: '/api/settings/map', headers: H })).json();
  assert.equal(g0.provider, 'offline');
  assert.equal(g0.api_url, '');
  assert.equal(g0.api_key_set, false);
  assert.equal(g0.extra, '');

  // admin 设置 provider + api_url + key
  const put = await app.inject({ method: 'PUT', url: '/api/settings/map', headers: H,
    payload: { provider: 'tianditu', api_url: 'https://t{s}.tianditu.gov.cn/img_w/wmts?tk=xxx', api_key: 'SECRET-123', extra: '预留：待联网接入' } });
  assert.equal(put.statusCode, 200);
  assert.equal(put.json().success, true);

  // GET 回读：provider/api_url/extra 可见；key 只回传存在性，正文绝不包含原始 key
  const g1 = await app.inject({ url: '/api/settings/map', headers: H });
  const gj = g1.json();
  assert.equal(gj.provider, 'tianditu');
  assert.equal(gj.api_url, 'https://t{s}.tianditu.gov.cn/img_w/wmts?tk=xxx');
  assert.equal(gj.api_key_set, true);
  assert.equal(gj.extra, '预留：待联网接入');
  assert.ok(!g1.body.includes('SECRET-123'), 'GET 响应不得包含原始 api_key');

  // api_key 传空串 → 保持不变（仍已配置）
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/map', headers: H,
    payload: { provider: 'carto', api_url: 'https://carto.example/{z}/{x}/{y}.png', api_key: '' } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/map', headers: H })).json().api_key_set, true);

  // clear_api_key:true → 清空
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/map', headers: H,
    payload: { provider: 'carto', clear_api_key: true } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/map', headers: H })).json().api_key_set, false);

  // 非法 provider → 400（未写库）
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/map', headers: H,
    payload: { provider: 'nosuchmap' } })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/settings/map', headers: H })).json().provider, 'carto');

  // viewer 可读不可写 → PUT 403
  const vw = await makeUserAndToken(app, { username: 'vv', password: 'p', role: 'viewer' });
  assert.equal((await app.inject({ url: '/api/settings/map', headers: { authorization: `Bearer ${vw}` } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/map', headers: { authorization: `Bearer ${vw}`, 'content-type': 'application/json' },
    payload: { provider: 'osm' } })).statusCode, 403);
});
