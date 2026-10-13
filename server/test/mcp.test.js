import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp } from './helpers.js';

test('MCP HTTP：viewer tools/list 作用域 / tools/call stats_summary 成功 / 无令牌 401', async () => {
  const mcpRoutes = (await import('../src/routes/mcp.js')).default;
  const { issue } = await import('../src/services/ai-token.js');
  const app = await makeTestApp(async (f) => { await f.register(mcpRoutes); });

  const viewer = issue({ role: 'viewer' });
  const H = { authorization: `Bearer ${viewer.plain}`, 'content-type': 'application/json' };

  // tools/list：含只读工具，排除写/迁移工具
  const list = await app.inject({ method: 'POST', url: '/mcp', headers: H,
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(list.statusCode, 200);
  const names = list.json().result.tools.map(t => t.name);
  assert.ok(names.includes('search_samples') && names.includes('stats_summary'));
  assert.ok(!names.includes('create_sample') && !names.includes('import_results'));

  // tools/call stats_summary（无参）→ 成功，文本可解析为含 samples_total 的 JSON
  const call = await app.inject({ method: 'POST', url: '/mcp', headers: H,
    payload: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'stats_summary', arguments: {} } } });
  assert.equal(call.statusCode, 200);
  const r = call.json().result;
  assert.notEqual(r.isError, true);
  const data = JSON.parse(r.content[0].text);
  assert.ok('samples_total' in data);

  // 无令牌 → 401 + JSON-RPC 错误 -32000
  const noTok = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 3, method: 'tools/list' } });
  assert.equal(noTok.statusCode, 401);
  assert.equal(noTok.json().error.code, -32000);
});

test('MCP HTTP：initialize 协议协商 / ping / 未知方法 -32601', async () => {
  const mcpRoutes = (await import('../src/routes/mcp.js')).default;
  const { issue } = await import('../src/services/ai-token.js');
  const app = await makeTestApp(async (f) => { await f.register(mcpRoutes); });
  const H = { authorization: `Bearer ${issue({ role: 'viewer' }).plain}`, 'content-type': 'application/json' };

  const init = await app.inject({ method: 'POST', url: '/mcp', headers: H,
    payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } } });
  assert.equal(init.json().result.protocolVersion, '2024-11-05');
  assert.equal(init.json().result.serverInfo.name, 'cccap-plb');

  const ping = await app.inject({ method: 'POST', url: '/mcp', headers: H,
    payload: { jsonrpc: '2.0', id: 2, method: 'ping' } });
  assert.deepEqual(ping.json().result, {});

  const bad = await app.inject({ method: 'POST', url: '/mcp', headers: H,
    payload: { jsonrpc: '2.0', id: 3, method: 'bogus/method' } });
  assert.equal(bad.json().error.code, -32601);
});
