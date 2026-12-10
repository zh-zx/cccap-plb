import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeUserAndToken } from './helpers.js';

// 不用 makeTestApp：它先注册路由再返回，路由子实例已各自建表，根上的 printAgents 就共享不到。
// 生产 index.js 的顺序是先 registerPrintAgentWs(root) 再 register 路由；这里照抄该顺序。
async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-print-test-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();

  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const printDeviceRoutes = (await import('../src/routes/print-devices.js')).default;
  const app = Fastify();
  await app.register(cors, { origin: true });
  app.printAgents = new Map(); // 等价于 index.js 的 registerPrintAgentWs(root) 先建共享表
  await app.register(async (f) => {
    await f.register(authRoutes);
    await f.register(labelRoutes);
    await f.register(isoRoutes);
    await f.register(printRoutes);
    await f.register(printDeviceRoutes);
  });
  await app.ready();
  const ed = await makeUserAndToken(app, { username: 'ed', password: 'p', role: 'editor' });
  const H = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const iso = (await app.inject({
    method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: `ZP-${Math.floor(Math.random() * 1e6)}`, country: 'CN', last_activation_date: '2024-01-01' },
  })).json();
  const preset = (await app.inject({ url: '/api/labels/templates', headers: H })).json().templates.find(t => t.type === 'culture');
  const sent = [];
  const meta = {
    agentId: 'agent-1', name: '测试代理', printers: [], transports: ['driver', 'zpl', 'tspl'], bartenderTemplates: [], alive: true,
    socket: { readyState: 1, send(s) { sent.push(JSON.parse(String(s))); } },
  };
  app.printAgents.set('agent-1', meta);
  const { syncDiscoveredPrinters } = await import('../src/routes/print.js');
  return { app, H, iso, preset, sent, meta, syncDiscoveredPrinters };
}

test('打印设备：档案落库与品牌识别；贝迪/办公/未识别/无地址均禁止 ZPL；viewer 只读', async () => {
  const { app, H, syncDiscoveredPrinters } = await setup();
  syncDiscoveredPrinters('agent-1', [
    { id: 'Zebra ZT230', name: 'Zebra ZT230', description: 'ZDesigner ZT230-203dpi ZPL' },
    { id: 'Zebra ZD421', name: 'Zebra ZD421' },
    { id: 'Brady BMP51', name: 'Brady BMP51', description: 'BradyPrinter' },
    { id: 'HP LaserJet M404', name: 'HP LaserJet M404' },
    { id: 'Mystery Label 9000', name: 'Mystery Label 9000' },
  ], [{ id: 'Zebra ZT230', address: '192.168.1.50:9100' }]);

  const list = (await app.inject({ url: '/api/print/devices', headers: H })).json().devices;
  const by = (n) => list.find(d => d.printerName === n);
  assert.equal(list.length, 5);
  assert.equal(by('Zebra ZT230').family, 'zpl');
  assert.equal(by('Zebra ZT230').canRaw, true);
  assert.equal(by('Zebra ZT230').rawTarget, '192.168.1.50:9100');
  assert.equal(by('Brady BMP51').family, 'brady');
  assert.equal(by('Brady BMP51').canRaw, false);
  assert.match(by('Brady BMP51').rawReason, /贝迪/);
  assert.equal(by('HP LaserJet M404').family, 'office');
  assert.match(by('HP LaserJet M404').rawReason, /办公/);
  assert.equal(by('Mystery Label 9000').family, 'unknown');
  assert.match(by('Mystery Label 9000').rawReason, /未识别/);
  assert.equal(by('Zebra ZD421').canRaw, false);
  assert.match(by('Zebra ZD421').rawReason, /网络直发地址/);

  const post = (payload, token = H.authorization) => app.inject({
    method: 'POST', url: '/api/print/devices',
    headers: { authorization: token, 'content-type': 'application/json' }, payload,
  });

  // 贝迪 → 明确拒绝，话术指出会卡死
  const brady = await post({ agentId: 'agent-1', printerName: 'Brady BMP51', protocol: 'zpl' });
  assert.equal(brady.statusCode, 400); assert.match(brady.json().error, /卡死/);
  // 未知品牌 → 白名单外拒绝
  const unknown = await post({ agentId: 'agent-1', printerName: 'Mystery Label 9000', protocol: 'zpl' });
  assert.equal(unknown.statusCode, 400); assert.match(unknown.json().error, /白名单/);
  // 斑马但没有直发地址 → 拒绝
  const noTarget = await post({ agentId: 'agent-1', printerName: 'Zebra ZD421', protocol: 'zpl' });
  assert.equal(noTarget.statusCode, 400); assert.match(noTarget.json().error, /网络直发地址/);
  // 协议族不匹配 / 非法协议：ZPL 机器不能确认成 TSPL，反之亦然
  const tsplOnZebra = await post({ agentId: 'agent-1', printerName: 'Zebra ZT230', protocol: 'tspl' });
  assert.equal(tsplOnZebra.statusCode, 400); assert.match(tsplOnZebra.json().error, /白名单/);
  assert.equal((await post({ agentId: 'agent-1', printerName: 'Zebra ZT230', protocol: 'gdi' })).statusCode, 400);
  // 未建档的打印机 → 404
  assert.equal((await post({ agentId: 'agent-1', printerName: 'Ghost', protocol: 'driver' })).statusCode, 404);
  // driver 任何时候都允许（业务永远有安全出路）
  assert.equal((await post({ agentId: 'agent-1', printerName: 'Brady BMP51', protocol: 'driver' })).statusCode, 200);

  // viewer 不能确认协议
  const vw = await makeUserAndToken(app, { username: 'vw', password: 'p', role: 'viewer' });
  const denied = await post({ agentId: 'agent-1', printerName: 'Zebra ZT230', protocol: 'zpl' }, `Bearer ${vw}`);
  assert.equal(denied.statusCode, 403);
  // viewer 可读设备清单
  assert.equal((await app.inject({ url: '/api/print/devices', headers: { authorization: `Bearer ${vw}` } })).statusCode, 200);
});

test('ZPL 直发闸门：未确认拒绝；确认后放行且下发真 ZPL；品牌被改成贝迪后再次拒绝', async () => {
  const { app, H, iso, preset, sent, meta, syncDiscoveredPrinters } = await setup();
  syncDiscoveredPrinters('agent-1', [
    { id: 'Zebra ZT230', name: 'Zebra ZT230', description: 'ZDesigner ZT230-203dpi ZPL' },
  ], [{ id: 'Zebra ZT230', address: '192.168.1.50:9100' }]);
  // v1.30.3（B4，拍板⑥）：agentPrinterList 只认实时上报（meta.printers ∪ meta.rawTargets），
  // 不再并 print_printer 档案——派发类测试的假代理必须如实上报实时清单。
  meta.printers = [{ id: 'Zebra ZT230', name: 'Zebra ZT230' }];

  const print = () => app.inject({
    method: 'POST', url: '/api/print', headers: H,
    payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], transport: 'zpl', printerId: 'Zebra ZT230', agentId: 'agent-1' },
  });

  const before = await print();
  assert.equal(before.statusCode, 400); assert.match(before.json().error, /尚未确认协议/);

  // 缺打印机 → 400（不允许默认选机）
  const noPrinter = await app.inject({
    method: 'POST', url: '/api/print', headers: H,
    payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], transport: 'zpl' },
  });
  assert.equal(noPrinter.statusCode, 400); assert.match(noPrinter.json().error, /明确选择打印机/);

  const confirm = await app.inject({
    method: 'POST', url: '/api/print/devices', headers: H,
    payload: { agentId: 'agent-1', printerName: 'Zebra ZT230', protocol: 'zpl', sensor: 'gap', dpi: 203, darkness: 8, offsetX: 0.5, offsetY: -0.5, rotation: 0 },
  });
  assert.equal(confirm.statusCode, 200);

  const ok = await print();
  assert.equal(ok.statusCode, 200); assert.equal(ok.json().delivered, true);
  const job = (await app.inject({ url: `/api/print/status/${ok.json().jobId}`, headers: H })).json();
  assert.equal(job.transport, 'zpl'); assert.equal(job.render_kind, 'zpl'); assert.equal(job.agent_id, 'agent-1');
  const msg = sent.filter(m => m.type === 'print').pop();
  assert.ok(msg, '应向代理下发 print 消息');
  assert.equal(msg.transport, 'zpl'); assert.equal(msg.printerId, 'Zebra ZT230');
  assert.ok(msg.zpl.startsWith('^XA')); assert.ok(msg.zpl.trimEnd().endsWith('^XZ'));

  // 模拟品牌档案被改成贝迪（换机/驱动被改/手工改库）：闸门必须再次拦下
  const { run } = await import('../src/db/connection.js');
  run("UPDATE print_printer SET family='brady', brand='brady', brand_label='贝迪 Brady' WHERE agent_id='agent-1' AND printer_name='Zebra ZT230'");
  const blocked = await print();
  assert.equal(blocked.statusCode, 400); assert.match(blocked.json().error, /卡死/);
});

test('校准测试签：未确认拒绝；确认后可打印；代理回执 completed 后自动标记「已验证」', async () => {
  const { app, H, meta, syncDiscoveredPrinters, sent } = await setup();
  syncDiscoveredPrinters('agent-1', [
    { id: 'Zebra ZT230', name: 'Zebra ZT230', description: 'ZDesigner ZT230-203dpi ZPL' },
  ], [{ id: 'Zebra ZT230', address: '192.168.1.50:9100' }]);
  // v1.30.3（B4，拍板⑥）：校准测试签也走派发，假代理必须实时上报打印机。
  meta.printers = [{ id: 'Zebra ZT230', name: 'Zebra ZT230' }];

  const testHit = () => app.inject({
    method: 'POST', url: '/api/print/devices/test', headers: H,
    payload: { agentId: 'agent-1', printerName: 'Zebra ZT230' },
  });

  const early = await testHit();
  assert.equal(early.statusCode, 400); assert.match(early.json().error, /请先/);

  await app.inject({
    method: 'POST', url: '/api/print/devices', headers: H,
    payload: { agentId: 'agent-1', printerName: 'Zebra ZT230', protocol: 'zpl' },
  });

  const r = await testHit();
  assert.equal(r.statusCode, 200); assert.equal(r.json().delivered, true);
  const msg = sent.filter(m => m.type === 'print').pop();
  assert.equal(msg.kind, 'calibration');
  assert.ok(msg.zpl.includes('CCCAP-PLB TEST'));
  assert.ok(msg.zpl.includes('ROT: 0'));

  const { run } = await import('../src/db/connection.js');
  const { clearSettingsCache } = await import('../src/db/settings.js');
  run("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('print.agent_token', ?)", ['calib-secret']);
  clearSettingsCache();
  const upd = await app.inject({
    method: 'POST', url: '/api/print/update',
    headers: { authorization: 'Bearer calib-secret', 'content-type': 'application/json' },
    payload: { jobId: r.json().jobId, status: 'completed' },
  });
  assert.equal(upd.statusCode, 200);

  const dev = (await app.inject({ url: '/api/print/devices', headers: H })).json().devices.find(d => d.printerName === 'Zebra ZT230');
  assert.equal(dev.confirmed, true);
  assert.equal(dev.verified, true);
});

test('TSPL 直发闸门：TSC 机器确认后放行，下发 msg.tspl；ZPL 机器不能确认成 TSPL', async () => {
  const { app, H, iso, preset, sent, meta, syncDiscoveredPrinters } = await setup();
  syncDiscoveredPrinters('agent-1', [
    { id: 'TSC TE200', name: 'TSC TE200', description: 'TSC TE200 printer' },
  ], [{ id: 'TSC TE200', address: '192.168.1.60:9100' }]);
  // v1.30.3（B4，拍板⑥）：TSPL 直发同样只认实时清单。
  meta.printers = [{ id: 'TSC TE200', name: 'TSC TE200' }];

  const print = () => app.inject({
    method: 'POST', url: '/api/print', headers: H,
    payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], transport: 'tspl', printerId: 'TSC TE200', agentId: 'agent-1' },
  });

  const before = await print();
  assert.equal(before.statusCode, 400); assert.match(before.json().error, /尚未确认协议/);

  const confirm = await app.inject({
    method: 'POST', url: '/api/print/devices', headers: H,
    payload: { agentId: 'agent-1', printerName: 'TSC TE200', protocol: 'tspl', sensor: 'gap', dpi: 203, darkness: 10, rotation: 90 },
  });
  assert.equal(confirm.statusCode, 200);

  const ok = await print();
  assert.equal(ok.statusCode, 200); assert.equal(ok.json().delivered, true);
  const job = (await app.inject({ url: `/api/print/status/${ok.json().jobId}`, headers: H })).json();
  assert.equal(job.transport, 'tspl'); assert.equal(job.render_kind, 'tspl');
  const msg = sent.filter(m => m.type === 'print').pop();
  assert.equal(msg.transport, 'tspl'); assert.equal(msg.zpl, undefined);
  assert.ok(msg.tspl.startsWith('SIZE ')); // 90°：物理宽高互换
  assert.ok(msg.tspl.includes('SIZE 30.0 mm, 50.0 mm'));
  assert.ok(msg.tspl.trimEnd().endsWith('PRINT 1,1'));

  // 校准测试签按 TSPL 生成
  const cal = await app.inject({ method: 'POST', url: '/api/print/devices/test', headers: H, payload: { agentId: 'agent-1', printerName: 'TSC TE200' } });
  assert.equal(cal.statusCode, 200);
  const calMsg = sent.filter(m => m.type === 'print').pop();
  assert.equal(calMsg.kind, 'calibration');
  assert.ok(calMsg.tspl.includes('CCCAP-PLB TEST'));
  assert.ok(calMsg.tspl.trimEnd().endsWith('PRINT 1,1'));

  // TSC 机器不能改确认成 ZPL（跨指令家族 = 卡死风险）
  const zplOnTsc = await app.inject({
    method: 'POST', url: '/api/print/devices', headers: H,
    payload: { agentId: 'agent-1', printerName: 'TSC TE200', protocol: 'zpl' },
  });
  assert.equal(zplOnTsc.statusCode, 400); assert.match(zplOnTsc.json().error, /白名单/);
});
