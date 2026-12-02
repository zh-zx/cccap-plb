import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { makeUserAndToken } from './helpers.js';

function multipartUpload(filename, buf, fields = {}, boundary = '----plbSecBoundary') {
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    'utf8',
  ));
  parts.push(buf);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function makeFullApp() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-sec-'));
  process.env.PLB_DB_PATH = path.join(tmpDir, 'test.db');
  process.env.PLB_DATA_DIR = path.join(tmpDir, 'data');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef-hardening';
  process.env.PLB_LOG_LEVEL = 'silent';
  const { initDb } = await import('../src/db/connection.js');
  const { runMigrations } = await import('../src/db/schema.js');
  const { clearSettingsCache } = await import('../src/db/settings.js');
  initDb();
  runMigrations();
  clearSettingsCache();
  const { buildApp } = await import('../src/index.js');
  const app = await buildApp();
  return { app, tmpDir };
}

test('全量 buildApp() 5 身份 RBAC 矩阵：彻底封死 operator 全部 FTA 旁路与越权接口', async () => {
  const { app, tmpDir } = await makeFullApp();
  try {
    const adminTok = await makeUserAndToken(app, { username: 'adm1', password: 'Password123', role: 'admin' });
    const edTok = await makeUserAndToken(app, { username: 'ed1', password: 'Password123', role: 'editor' });
    const opTok = await makeUserAndToken(app, { username: 'op1', password: 'Password123', role: 'operator' });
    const vwTok = await makeUserAndToken(app, { username: 'vw1', password: 'Password123', role: 'viewer' });
    const A = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
    const E = { authorization: `Bearer ${edTok}`, 'content-type': 'application/json' };
    const O = { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' };
    const V = { authorization: `Bearer ${vwTok}`, 'content-type': 'application/json' };

    // 准备 FTA 样品、菌株、两域存储树与打印任务
    await app.inject({ method: 'POST', url: '/api/fta/samples', headers: A, payload: { sample_no: 'CN-2026-1', country: 'CN', genotype: 'EU_13_A2' } });
    const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-SEC-01' } })).json();
    await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: E, payload: { kind: 'plate', activation_date: '2026-01-01' } });
    await app.inject({ method: 'POST', url: `/api/work-records`, headers: O, payload: { op_type: 'plate', isolate_ids: [iso.id], op_date: '2026-01-02' } });

    const isoDev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '菌冰箱', domain: 'isolate' } })).json();
    const ftaDev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: 'DNA冰箱', domain: 'fta_dna' } })).json();
    const ftaBox = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: ftaDev.id, name: 'DNA盒1', meta: { rows: 1, cols: 1 } } })).json();

    const tpl = (await app.inject({ url: '/api/labels/templates', headers: A })).json().templates[0];
    const pr = (await app.inject({ method: 'POST', url: '/api/print', headers: A, payload: { templateId: tpl.id, kind: 'culture', ids: [iso.id] } })).json();

    // 1) 未登录一律 401
    for (const url of [
      '/api/auth/me', '/api/fta/samples', '/api/export/samples', '/api/stats/summary',
      '/api/stats/map', '/api/locations', '/api/storage/overview', '/api/print/jobs', '/api/files',
    ]) {
      assert.equal((await app.inject({ url })).statusCode, 401, `匿名访问 ${url} 必须 401`);
    }

    // 2) operator 全部 FTA 旁路必须 403
    for (const url of [
      '/api/fta/batches',
      '/api/fta/samples',
      '/api/export/samples',
      `/api/labels/preview?template=${tpl.id}&kind=fta_sample`,
      '/api/stats/summary',
      '/api/stats/map',
      '/api/locations?domain=fta_dna',
      `/api/locations?parent=${ftaDev.id}`,
      `/api/locations/${ftaBox.id}/grid`,
      `/api/locations/${ftaBox.id}/path`,
      '/api/locations/grid?domain=fta_dna',
      '/api/storage/overview?domain=fta_dna',
      '/api/print/jobs',
      '/api/print/queue',
      `/api/print/status/${pr.jobId}`,
    ]) {
      assert.equal((await app.inject({ url, headers: O })).statusCode, 403, `operator 访问 ${url} 必须 403`);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: O, payload: {} })).statusCode, 403);

    // 3) operator 不传 domain 时只返回 isolate 域，绝不泄露 fta_dna 节点
    const opLocs = (await app.inject({ url: '/api/locations', headers: O })).json().rows;
    assert.ok(opLocs.some((n) => n.id === isoDev.id));
    assert.ok(!opLocs.some((n) => n.domain === 'fta_dna'), 'operator 不得看到任何 fta_dna 节点');
    const opOv = (await app.inject({ url: '/api/storage/overview', headers: O })).json().tree;
    assert.ok(opOv.some((t) => t.device.id === isoDev.id));
    assert.ok(!opOv.some((t) => t.device.id === ftaDev.id), 'operator 存储总览不得包含 fta_dna 设备');

    // 4) operator /api/isolate-events 仅见本人记录，不见 editor 记录
    const opEv = (await app.inject({ url: '/api/isolate-events', headers: O })).json().rows;
    assert.equal(opEv.length, 1);
    assert.equal(opEv[0].operator, 'op1');

    // 5) viewer 正常可读分析/导出/打印列表，但不能 check-missing 或写操作
    assert.equal((await app.inject({ url: '/api/stats/summary', headers: V })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/export/samples', headers: V })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/print/jobs', headers: V })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: V, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ url: '/api/users', headers: V })).statusCode, 403);
  } finally {
    await app.close();
    (await import('../src/db/connection.js')).closeDb(); // Windows: close the db handle before deleting the temp dir
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('JWT 吊销与实时降权：改密/降权旧令牌立即 401，自助改密签发新令牌，非字符串登录 400', async () => {
  const { app, tmpDir } = await makeFullApp();
  try {
    const adminTok = await makeUserAndToken(app, { username: 'adm2', password: 'Password123', role: 'admin' });
    const edTok = await makeUserAndToken(app, { username: 'ed2', password: 'Password123', role: 'editor' });
    const A = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
    const E = { authorization: `Bearer ${edTok}`, 'content-type': 'application/json' };

    // 非字符串登录参数不触发 500
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: ['adm2'], password: 123 } })).statusCode, 400);

    // 自助改密：错原密码 401、短密码 400、合法成功且旧 token 立即失效
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: E, payload: { old_password: 'wrong', new_password: 'NewPassword99' } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: E, payload: { old_password: 'Password123', new_password: 'short' } })).statusCode, 400);
    const chg = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: E, payload: { old_password: 'Password123', new_password: 'NewPassword99' } });
    assert.equal(chg.statusCode, 200);
    const newEdTok = chg.json().token;
    assert.equal((await app.inject({ url: '/api/auth/me', headers: { authorization: `Bearer ${edTok}` } })).statusCode, 401, '改密后旧 JWT 必须立即失效');
    assert.equal((await app.inject({ url: '/api/auth/me', headers: { authorization: `Bearer ${newEdTok}` } })).statusCode, 200);

    // 管理员降权 ed2 -> viewer：旧 token 立即 401；重新登录后立即降为 viewer（写操作 403）
    const edUser = (await app.inject({ url: '/api/users', headers: A })).json().users.find((u) => u.username === 'ed2');
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/users/${edUser.id}`, headers: A, payload: { role: 'viewer' } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/auth/me', headers: { authorization: `Bearer ${newEdTok}` } })).statusCode, 401, '降权后旧 JWT 必须立即失效');

    const reLogin = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ed2', password: 'NewPassword99' } })).json();
    assert.equal(reLogin.user.role, 'viewer');
    assert.equal((await app.inject({ method: 'POST', url: '/api/isolates', headers: { authorization: `Bearer ${reLogin.token}`, 'content-type': 'application/json' }, payload: { isolate_no: 'DENIED' } })).statusCode, 403);

    // 管理员重置密码：用户现有 token 立即 401
    assert.equal((await app.inject({ method: 'POST', url: `/api/users/${edUser.id}/password`, headers: A, payload: { password: 'ResetPass888' } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/auth/me', headers: { authorization: `Bearer ${reLogin.token}` } })).statusCode, 401);
  } finally {
    await app.close();
    (await import('../src/db/connection.js')).closeDb(); // Windows: close the db handle before deleting the temp dir
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('文件库与上传安全：相对路径根/敏感目录根/符号链接逃逸/危险后缀/非本机 open/超限上传全部拦死', async (t) => {
  const { app, tmpDir } = await makeFullApp();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-sec-root-'));
  const outsideFile = path.join(tmpDir, 'secret-outside.txt');
  fs.writeFileSync(outsideFile, 'TOP-SECRET');
  fs.writeFileSync(path.join(rootDir, 'safe.txt'), 'ok');
  fs.writeFileSync(path.join(rootDir, 'payload.bat'), '@echo pwned');
  const symlinkPath = path.join(rootDir, 'escape.txt');
  // Windows 未开开发者模式时普通用户建不了符号链接（EPERM）——跳过该子项，
  // 其余断言照常执行；Linux/macOS 或开启开发者模式的 Windows 上仍完整覆盖。
  let symlinkOk = true;
  try { fs.symlinkSync(outsideFile, symlinkPath); }
  catch (e) { if (e.code === 'EPERM') symlinkOk = false; else throw e; }

  try {
    const adminTok = await makeUserAndToken(app, { username: 'adm3', password: 'Password123', role: 'admin' });
    const A = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };

    // 相对路径库根 400
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: A, payload: { name: 'rel', path: 'relative/path' } })).statusCode, 400);
    // 禁止把数据库/服务端目录配置为库根
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: A, payload: { name: 'dbdir', path: tmpDir } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: A, payload: { name: 'srv', path: path.resolve(process.cwd(), 'src') } })).statusCode, 400);

    const rootId = (await app.inject({ method: 'POST', url: '/api/files/roots', headers: A, payload: { name: 'ok', path: rootDir } })).json().id;
    assert.ok(rootId);

    // 符号链接逃逸必须 400
    if (symlinkOk) {
      assert.equal((await app.inject({ method: 'POST', url: '/api/files', headers: A, payload: { root_id: rootId, rel_path: 'escape.txt' } })).statusCode, 400);
    } else {
      t.diagnostic('跳过符号链接逃逸子项：当前 Windows 环境无 symlink 权限（EPERM）');
    }

    // 上传危险脚本后缀：/api/files 与 /api/uploads 均 400
    for (const badName of ['evil.bat', 'run.exe', 'script.ps1', 'macro.cmd', 'pwn.js']) {
      const mp1 = multipartUpload(badName, Buffer.from('bad'));
      assert.equal((await app.inject({ method: 'POST', url: '/api/files', headers: { authorization: `Bearer ${adminTok}`, ...mp1.headers }, payload: mp1.payload })).statusCode, 400, `/api/files 应拒绝 ${badName}`);
      const mp2 = multipartUpload(badName, Buffer.from('bad'));
      assert.equal((await app.inject({ method: 'POST', url: '/api/uploads', headers: { authorization: `Bearer ${adminTok}`, ...mp2.headers }, payload: mp2.payload })).statusCode, 400, `/api/uploads 应拒绝 ${badName}`);
    }

    // 超出 upload.max_mb 上限（设为 1MB，传 1.2MB）→ 413
    const { run } = await import('../src/db/connection.js');
    const { clearSettingsCache } = await import('../src/db/settings.js');
    run("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('upload.max_mb', '1')");
    clearSettingsCache();
    const bigBuf = Buffer.alloc(1200 * 1024, 65);
    const mpBig1 = multipartUpload('big.txt', bigBuf);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files', headers: { authorization: `Bearer ${adminTok}`, ...mpBig1.headers }, payload: mpBig1.payload })).statusCode, 413);
    const mpBig2 = multipartUpload('big.txt', bigBuf);
    assert.equal((await app.inject({ method: 'POST', url: '/api/uploads', headers: { authorization: `Bearer ${adminTok}`, ...mpBig2.headers }, payload: mpBig2.payload })).statusCode, 413);

    // 非回环远程 IP 禁止调用 /open 和 /open-folder
    const safeId = (await app.inject({ method: 'POST', url: '/api/files', headers: A, payload: { root_id: rootId, rel_path: 'safe.txt' } })).json().id;
    assert.equal((await app.inject({ method: 'POST', url: `/api/files/${safeId}/open`, headers: A, remoteAddress: '10.10.40.99', payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: `/api/files/${safeId}/open-folder`, headers: A, remoteAddress: '10.10.40.99', payload: {} })).statusCode, 403);

    // 链接登记的 .bat 文件禁止直接 /open 执行（403）
    const batId = (await app.inject({ method: 'POST', url: '/api/files', headers: A, payload: { root_id: rootId, rel_path: 'payload.bat' } })).json().id;
    assert.equal((await app.inject({ method: 'POST', url: `/api/files/${batId}/open`, headers: A, payload: {} })).statusCode, 403);

    // scan/confirm 同批含重复项不触发 UNIQUE 500
    fs.writeFileSync(path.join(rootDir, 'dup.txt'), 'dup');
    const sc = await app.inject({ method: 'POST', url: '/api/files/scan/confirm', headers: A, payload: { root_id: rootId, rows: ['dup.txt', 'dup.txt'] } });
    assert.equal(sc.statusCode, 200);
    assert.deepEqual(sc.json(), { added: 1, skipped: 1 });
  } finally {
    await app.close();
    (await import('../src/db/connection.js')).closeDb(); // Windows: close the db handle before deleting the temp dir
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('标签 XSS/ZPL 注入防护、预设模板保护与打印代理 fail-closed / copies 补发', async () => {
  const { app, tmpDir } = await makeFullApp();
  try {
    const { renderHtml, renderZpl } = await import('../src/services/label-render.js');
    const { checkPrintAgentToken, redispatch } = await import('../src/routes/print.js');

    // 1) XSS/CSS 注入与原型键读取防护
    const maliciousTpl = {
      width: '50;}</style><script>alert(1)</script>',
      height: '30;background:url(javascript:alert(1))',
      shape: 'rect" onload="alert(1)',
      dpi: '203\n^XA',
      elements_json: JSON.stringify([
        { type: 'text', bind: 'constructor', x: '2mm"><script>alert(2)</script>', y: '2', fontSize: '9pt"><img src=x onerror=alert(3)>' },
        { type: 'text', value: '<script>alert(4)</script>', x: 1, y: 1, fontSize: 10 },
      ]),
    };
    const { labelsHtml } = await renderHtml(maliciousTpl, [{ isolate_no: 'PI-1' }]);
    assert.ok(!labelsHtml.includes('<script>'), 'HTML 绝不能含未转义 <script>');
    assert.ok(!labelsHtml.includes('onerror='), 'HTML 绝不能含属性逃逸 onerror=');
    assert.ok(!labelsHtml.includes('native code'), 'fieldOf 不得读取原型链 constructor');
    assert.ok(labelsHtml.includes('&lt;script&gt;alert(4)&lt;/script&gt;'));

    // 2) ZPL 指令注入净化
    const zplTpl = {
      width: 50, height: 30, dpi: 203,
      elements_json: JSON.stringify([
        { type: 'text', bind: 'isolate_no', x: 2, y: 2, fontSize: 9 },
        { type: 'barcode', symbology: 'code128', bind: 'code', x: 2, y: 12, h: 8 },
      ]),
    };
    const { zpl } = renderZpl(zplTpl, [{ isolate_no: 'PI-1^FS^XA^FDINJECT~HS\r\n' }]);
    assert.ok(!zpl.includes('^FDINJECT'), 'ZPL 不得允许 ^ 指令注入');
    assert.ok(!zpl.includes('~HS'), 'ZPL 不得允许 ~ 控制指令注入');

    // 3) 预设模板 PUT 拒绝修改
    const adminTok = await makeUserAndToken(app, { username: 'adm4', password: 'Password123', role: 'admin' });
    const A = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
    const preset = (await app.inject({ url: '/api/labels/templates', headers: A })).json().templates.find((t) => t.is_preset);
    assert.equal((await app.inject({ method: 'PUT', url: `/api/labels/templates/${preset.id}`, headers: A, payload: { name: '篡改预设', elements: [] } })).statusCode, 400);

    // 4) print.agent_token 默认 fail-closed；copies 持久化并在 redispatch 保留
    assert.equal(checkPrintAgentToken('').ok, false);
    assert.equal(checkPrintAgentToken('anything').ok, false);
    const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: 'PI-COPY-1' } })).json();
    // ids 超 500 拒绝
    assert.equal((await app.inject({ method: 'POST', url: '/api/print', headers: A, payload: { templateId: preset.id, kind: 'culture', ids: Array(501).fill(iso.id) } })).statusCode, 400);
    const pr = await app.inject({ method: 'POST', url: '/api/print', headers: A, payload: { templateId: preset.id, kind: 'culture', ids: [iso.id], copies: 7 } });
    assert.equal(pr.statusCode, 200);
    const sent = [];
    const fakeMeta = { agentId: 'ag-test', socket: { readyState: 1, send: (s) => sent.push(JSON.parse(s)) } };
    assert.equal(redispatch(app, fakeMeta), 1);
    assert.equal(sent[0].copies, 7, '离线补发必须保留原始 copies');
  } finally {
    await app.close();
    (await import('../src/db/connection.js')).closeDb(); // Windows: close the db handle before deleting the temp dir
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('巡检批次 IDOR、resolve 状态保护、AI 令牌状态机、偏好校验与 LIMIT -1 钳制', async () => {
  const { app, tmpDir } = await makeFullApp();
  try {
    const adminTok = await makeUserAndToken(app, { username: 'adm5', password: 'Password123', role: 'admin' });
    const op1Tok = await makeUserAndToken(app, { username: 'opA', password: 'Password123', role: 'operator' });
    const op2Tok = await makeUserAndToken(app, { username: 'opB', password: 'Password123', role: 'operator' });
    const A = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
    const O1 = { authorization: `Bearer ${op1Tok}`, 'content-type': 'application/json' };
    const O2 = { authorization: `Bearer ${op2Tok}`, 'content-type': 'application/json' };

    for (let i = 1; i <= 3; i++) {
      const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: A, payload: { isolate_no: `PI-IDOR-${i}` } })).json();
      await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: A, payload: { medium: 'water', status: '在存' } });
    }

    // op1 建批次，op2 不得上报/提交/放弃（IDOR 403）
    const bt = (await app.inject({ method: 'POST', url: '/api/inspection-batches', headers: O1, payload: { scope_type: 'all' } })).json();
    assert.equal((await app.inject({ method: 'POST', url: '/api/inspections', headers: O2, payload: { category: 'tube', isolate_code: 'PI-IDOR-1', issue: 'contaminated', batch_id: bt.id } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/inspections/batch', headers: O2, payload: { category: 'tube', issue: 'contaminated', items: ['PI-IDOR-1'], batch_id: bt.id } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/submit`, headers: { authorization: `Bearer ${op2Tok}` } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/cancel`, headers: { authorization: `Bearer ${op2Tok}` } })).statusCode, 403);

    // op1 正常提交，生成 normal 巡检记录；resolve 不得覆盖 normal 记录（400）
    assert.equal((await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/submit`, headers: { authorization: `Bearer ${op1Tok}` } })).statusCode, 200);
    const normals = (await app.inject({ url: '/api/inspections?status=normal', headers: A })).json().rows;
    assert.ok(normals.length >= 1);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/inspections/${normals[0].id}/resolve`, headers: { authorization: `Bearer ${op1Tok}` } })).statusCode, 400);

    // AI 令牌：非法角色 400；吊销后禁止 enable/disable（400）
    assert.equal((await app.inject({ method: 'POST', url: '/api/ai/tokens', headers: A, payload: { name: 'bad', role: 'superadmin' } })).statusCode, 400);
    const tk = (await app.inject({ method: 'POST', url: '/api/ai/tokens', headers: A, payload: { name: 't1', role: 'viewer' } })).json();
    assert.equal((await app.inject({ method: 'POST', url: `/api/ai/tokens/${tk.id}/revoke`, headers: A })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: `/api/ai/tokens/${tk.id}/enable`, headers: A })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: `/api/ai/tokens/${tk.id}/disable`, headers: A })).statusCode, 400);

    // 偏好校验：非法键名与超大值（>32KB）400
    assert.equal((await app.inject({ method: 'PUT', url: '/api/prefs/bad%20key!', headers: A, payload: { value: {} } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PUT', url: '/api/prefs/dashboard', headers: A, payload: { value: 'x'.repeat(40000) } })).statusCode, 400);

    // LIMIT -1 / NaN 钳制
    const { clampLimit, clampOffset } = await import('../src/lib/pagination.js');
    assert.equal(clampLimit(-1, 50, 500), 50);
    assert.equal(clampLimit('NaN', 50, 500), 50);
    assert.equal(clampLimit(99999, 50, 500), 500);
    assert.equal(clampOffset(-10), 0);
    const limTest = await app.inject({ url: '/api/isolates?limit=-1&offset=-5', headers: A });
    assert.equal(limTest.statusCode, 200);
    assert.equal(limTest.json().rows.length, 3);
  } finally {
    await app.close();
    (await import('../src/db/connection.js')).closeDb(); // Windows: close the db handle before deleting the temp dir
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('数据库恢复 WAL 安全：applyPendingRestore 必须先 checkpoint WAL，确保留底快照不丢最新事务，并拒绝缺表库', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-wal-restore-'));
  const dbPath = path.join(tmpDir, 'live.db');
  const dataDir = path.join(tmpDir, 'data');
  const oldSnap = path.join(tmpDir, 'old-valid.db');
  const invalidSchemaDb = path.join(tmpDir, 'foreign.db');
  process.env.PLB_DB_PATH = dbPath;
  process.env.PLB_DATA_DIR = dataDir;

  try {
    const { initDb, run, backupDb, closeDb } = await import('../src/db/connection.js');
    const { runMigrations } = await import('../src/db/schema.js');
    const { stageRestore, applyPendingRestore, backupDir } = await import('../src/services/restore.js');

    // 1) 初始化正式库并导出一份“旧”合法快照（此时尚无 WAL-ONLY-01）
    initDb();
    runMigrations();
    backupDb(oldSnap);
    // 先把建表结构刷进主库文件，确保后续新增记录仅落盘在 -wal
    const { getDb } = await import('../src/db/connection.js');
    getDb().exec('PRAGMA wal_checkpoint(TRUNCATE)');

    // 2) 关闭自动 checkpoint 并写入一条仅存在于 -wal 中的记录，然后模拟非优雅中断（保留未刷盘主库与 -wal）
    getDb().exec('PRAGMA wal_autocheckpoint = 0');
    run('INSERT INTO isolate (id, isolate_no) VALUES (?, ?)', ['wal-id-1', 'WAL-ONLY-01']);

    // 另存“带未刷盘 -wal”的主库 + wal 文件快照，再正常关库以释放句柄，然后把未刷盘状态放回原位
    const frozenMain = fs.readFileSync(dbPath);
    const frozenWal = fs.existsSync(dbPath + '-wal') ? fs.readFileSync(dbPath + '-wal') : null;
    assert.ok(frozenWal && frozenWal.length > 0, '预期存在未刷盘的 -wal 文件');
    closeDb();

    // 还原到“模拟进程崩溃、-wal 尚未合并进主库”的磁盘状态
    fs.writeFileSync(dbPath, frozenMain);
    fs.writeFileSync(dbPath + '-wal', frozenWal);

    // 验证裸读 frozenMain（不带 WAL）确实不含 WAL-ONLY-01（证明旧版直接 copyFileSync 会丢数据）
    const rawOnlyPath = path.join(tmpDir, 'raw-copy-check.db');
    fs.writeFileSync(rawOnlyPath, frozenMain);
    const rawCheck = new DatabaseSync(rawOnlyPath, { readOnly: true });
    assert.equal(rawCheck.prepare("SELECT COUNT(*) c FROM isolate WHERE isolate_no='WAL-ONLY-01'").get().c, 0, '未 checkpoint 前主库文件本身不含 WAL 里的最新记录');
    rawCheck.close();

    // 3) 缺核心表的合法 SQLite 库必须被 stageRestore 拒绝
    const foreignDb = new DatabaseSync(invalidSchemaDb);
    foreignDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    foreignDb.close();
    assert.throws(() => stageRestore(fs.readFileSync(invalidSchemaDb), 'admin'), /缺少核心表/);

    // 4) 排入合法旧快照并执行 applyPendingRestore()
    stageRestore(fs.readFileSync(oldSnap), 'admin');
    const res = applyPendingRestore();
    assert.equal(res.restored, true);
    assert.ok(res.safety);

    // 5) 关键断言：自动留底快照 pre-restore-*.db 必须完整保留了 WAL-ONLY-01（零数据丢失！）
    const safetyDb = new DatabaseSync(path.join(backupDir(), res.safety), { readOnly: true });
    const preserved = safetyDb.prepare("SELECT COUNT(*) c FROM isolate WHERE isolate_no='WAL-ONLY-01'").get().c;
    safetyDb.close();
    assert.equal(preserved, 1, '留底快照必须在覆盖前完成 WAL checkpoint，绝不丢失 WAL 中的记录');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
