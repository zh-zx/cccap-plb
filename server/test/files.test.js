import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execSync } from 'child_process';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// C 阶段（文件库）测试：全部用 mkdtemp 临时目录当库根；上传副本写到系统副本目录并在用例内删除，
// launcher 打桩断言命令参数（不真的弹窗），测试结束一律还原。

const UPLOAD_DIR = path.resolve(import.meta.dirname, '../data/uploads/files');

// 手工拼 multipart（字段在前 + 文件在后，req.file() 才能拿到 part.fields），无 form-data 依赖
function multipartUpload(fields, filename, buf, boundary = '----plbFileBoundary') {
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
  parts.push(buf, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

function makeTmpTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-filelib-'));
  const w = (rel, content) => {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  w('protocol-a.md', '# 晚疫病菌分离 protocol\n\n正文内容 markdown。\n');
  w('notes.txt', 'hello world\nsecond line\n');
  w('slides.pptx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]));
  w('photo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]));
  w('中文协议.md', '中文文件名内容');
  w('sub/nested.csv', 'a,b,c\n1,2,3\n');
  w('~$lock.docx', 'lock'); // Office 锁文件
  w('downloading.tmp', 'half'); // 半写扩展名
  w('desktop.ini', '[.ShellClassInfo]');
  w('$RECYCLE.BIN/junk.pdf', 'x');
  return dir;
}

async function setup() {
  const app = await makeTestApp(async (f) => {
    const multipart = (await import('@fastify/multipart')).default;
    await f.register(multipart, { limits: { fileSize: 100 * 1024 * 1024 } });
    const authRoutes = (await import('../src/routes/auth.js')).default;
    const dictRoutes = (await import('../src/routes/dict.js')).default;
    const filesRoutes = (await import('../src/routes/files.js')).default;
    await f.register(authRoutes);
    await f.register(dictRoutes);
    await f.register(filesRoutes);
  });
  const H = { authorization: `Bearer ${await makeUserAndToken(app)}` };
  return { app, H };
}

async function makeRoot(app, H, dir, name = '测试库根') {
  const r = await app.inject({ method: 'POST', url: '/api/files/roots', headers: H, payload: { name, path: dir } });
  assert.equal(r.statusCode, 200, `建根失败: ${r.body}`);
  return r.json().id;
}

async function listRows(app, H, qs = '') {
  return (await app.inject({ url: `/api/files${qs}`, headers: H })).json();
}

async function registerLink(app, H, rootId, relPath, extra = {}) {
  return app.inject({ method: 'POST', url: '/api/files', headers: H, payload: { root_id: rootId, rel_path: relPath, ...extra } });
}

async function rmrf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('库根 CRUD 与校验：相对路径/不存在目录拒绝、重名拒绝、改名与换路径', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-roots-'));
  try {
    const { app, H } = await setup();
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: H, payload: { name: 'x', path: 'relative/dir' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: H, payload: { name: 'x', path: 'C:\\no\\such\\dir' } })).statusCode, 400);
    const id = await makeRoot(app, H, dir);
    let roots = (await app.inject({ url: '/api/files/roots', headers: H })).json();
    assert.equal(roots.length, 1);
    assert.equal(roots[0].path, path.resolve(dir));
    assert.equal(roots[0].entry_count, 0);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: H, payload: { name: '重名', path: dir } })).statusCode, 400);
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-roots2-'));
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/roots/${id}`, headers: H, payload: { name: '改名', path: dir2 } })).statusCode, 200);
    roots = (await app.inject({ url: '/api/files/roots', headers: H })).json();
    assert.equal(roots[0].name, '改名');
    assert.equal(roots[0].path, path.resolve(dir2));
    rmrf(dir2);
  } finally { rmrf(dir); }
});

test('库根权限：editor/viewer 不可建改删，可读', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-roots-'));
  try {
    const { app, H } = await setup();
    const eH = { authorization: `Bearer ${await makeUserAndToken(app, { username: 'ed1', password: 'pw', role: 'editor' })}` };
    const vH = { authorization: `Bearer ${await makeUserAndToken(app, { username: 'v1', password: 'pw', role: 'viewer' })}` };
    assert.equal((await app.inject({ url: '/api/files/roots', headers: eH })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/files/roots', headers: vH })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: eH, payload: { name: 'x', path: dir } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: vH, payload: { name: 'x', path: dir } })).statusCode, 403);
  } finally { rmrf(dir); }
});

test('file_category 字典种子 5 项（protocol/会议PPT/文献/报告/其他）', async () => {
  const { app, H } = await setup();
  const r = (await app.inject({ url: '/api/dict?group=file_category', headers: H })).json();
  const codes = (r.items || []).map((i) => i.code);
  assert.deepEqual(codes.sort(), ['literature', 'meeting_ppt', 'other', 'protocol', 'report']);
});

test('link 登记：元数据快照、重复拒绝、不存在拒绝、文件夹拒绝', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const r = await registerLink(app, H, rootId, 'protocol-a.md', { category: 'protocol' });
    assert.equal(r.statusCode, 200, r.body);
    const { total, rows } = await listRows(app, H);
    assert.equal(total, 1);
    const row = rows[0];
    assert.equal(row.name, 'protocol-a.md');
    assert.equal(row.ext, 'md');
    assert.equal(row.storage, 'link');
    assert.equal(row.category, 'protocol');
    assert.equal(typeof row.size, 'number');
    assert.ok(row.mtime);
    assert.equal(row.root_name, '测试库根');
    assert.equal((await registerLink(app, H, rootId, 'protocol-a.md')).statusCode, 400);
    assert.equal((await registerLink(app, H, rootId, 'nope.md')).statusCode, 400);
    assert.equal((await registerLink(app, H, rootId, 'sub')).statusCode, 400);
  } finally { rmrf(dir); }
});

test('路径安全：../ 穿越 / 盘符 / 绝对路径 一律 400 且不落库', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    fs.writeFileSync(path.join(path.dirname(dir), 'outside.txt'), 'outside');
    for (const rel of ['../outside.txt', 'a/../../b.txt', 'C:\\Windows\\system32', '/etc/passwd']) {
      assert.equal((await registerLink(app, H, rootId, rel)).statusCode, 400, rel);
    }
    assert.equal((await listRows(app, H)).total, 0);
    assert.equal(fs.readFileSync(path.join(path.dirname(dir), 'outside.txt'), 'utf8'), 'outside'); // 原文件没被动过
  } finally { rmrf(dir); }
});

test('PATCH：改分类/备注；修路径恢复失效；坏路径与不存在路径拒绝；upload 记录禁止换根', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const id = (await registerLink(app, H, rootId, 'notes.txt')).json().id;
    const p = await app.inject({ method: 'PATCH', url: `/api/files/${id}`, headers: H, payload: { category: 'literature', note: '备注一下' } });
    assert.equal(p.statusCode, 200, p.body);
    assert.equal((await listRows(app, H)).rows[0].category, 'literature');
    fs.renameSync(path.join(dir, 'notes.txt'), path.join(dir, 'renamed.txt'));
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: H, payload: {} })).json().missing, 1);
    assert.equal((await listRows(app, H)).rows[0].missing, 1);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${id}`, headers: H, payload: { rel_path: 'renamed.txt' } })).statusCode, 200);
    const fixed = (await listRows(app, H)).rows[0];
    assert.equal(fixed.missing, 0);
    assert.equal(fixed.name, 'renamed.txt');
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${id}`, headers: H, payload: { rel_path: '../x' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${id}`, headers: H, payload: { rel_path: 'no-such.txt' } })).statusCode, 400);
  } finally { rmrf(dir); }
});

test('PATCH 换根：root_id 换到新库根后 root_name/missing 同步', async () => {
  const dir = makeTmpTree();
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-roots2-'));
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const root2 = await makeRoot(app, H, dir2, '第二根');
    const id = (await registerLink(app, H, rootId, 'notes.txt')).json().id;
    fs.copyFileSync(path.join(dir, 'notes.txt'), path.join(dir2, 'notes.txt'));
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${id}`, headers: H, payload: { root_id: root2 } })).statusCode, 200);
    const row = (await listRows(app, H)).rows[0];
    assert.equal(row.root_name, '第二根');
    assert.equal(row.missing, 0);
    assert.equal(row.root_path, path.resolve(dir2));
  } finally { rmrf(dir); rmrf(dir2); }
});

test('DELETE link：索引删除、原文件不动、可重新登记', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const id = (await registerLink(app, H, rootId, 'protocol-a.md')).json().id;
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/files/${id}`, headers: H })).statusCode, 200);
    assert.equal((await listRows(app, H)).total, 0);
    assert.ok(fs.existsSync(path.join(dir, 'protocol-a.md'))); // 原文件绝不动
    assert.equal((await registerLink(app, H, rootId, 'protocol-a.md')).statusCode, 200); // 唯一索引已释放
  } finally { rmrf(dir); }
});

test('删除库根：索引转 missing 而不是删除', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    await registerLink(app, H, rootId, 'notes.txt');
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/files/roots/${rootId}`, headers: H })).statusCode, 200);
    const row = (await listRows(app, H)).rows[0];
    assert.equal(row.missing, 1);
    assert.equal(row.root_name, null);
  } finally { rmrf(dir); }
});

test('upload 登记：副本落在系统副本目录、索引独立于库根；DELETE 连副本删', async () => {
  const { app, H } = await setup();
  const mp = multipartUpload({ category: 'meeting_ppt', note: '组会' }, '组会汇报.pptx', Buffer.from('ppt-bytes-here'));
  const r = await app.inject({ method: 'POST', url: '/api/files', headers: { ...H, ...mp.headers }, payload: mp.payload });
  assert.equal(r.statusCode, 200, r.body);
  const id = r.json().id;
  assert.equal(r.json().name, '组会汇报.pptx');
  const row = (await listRows(app, H)).rows[0];
  assert.equal(row.storage, 'upload');
  assert.equal(row.category, 'meeting_ppt');
  assert.equal(row.root_id, null);
  assert.equal(row.rel_path, '组会汇报.pptx'); // 上传模式的 rel_path 存原始文件名仅用于展示
  const copy = path.join(UPLOAD_DIR, row.upload_path);
  assert.ok(fs.existsSync(copy), '上传副本应存在');
  assert.equal(fs.readFileSync(copy, 'utf8'), 'ppt-bytes-here');
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/files/${id}`, headers: H })).statusCode, 200);
  assert.equal(fs.existsSync(copy), false, '删除记录应连副本清理');
  assert.equal((await listRows(app, H)).total, 0);
});

test('upload 超上限 413（upload.max_mb=1 + 缓存清理），测试后还原设置', async () => {
  const { app, H } = await setup();
  const { run } = await import('../src/db/connection.js');
  const { clearSettingsCache } = await import('../src/db/settings.js');
  run("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('upload.max_mb','1')");
  clearSettingsCache();
  try {
    const big = Buffer.alloc(2 * 1024 * 1024, 7);
    const mp = multipartUpload({}, 'big.bin', big);
    const r = await app.inject({ method: 'POST', url: '/api/files', headers: { ...H, ...mp.headers }, payload: mp.payload });
    assert.equal(r.statusCode, 413);
    assert.match(r.json().error, /1 MB/);
    assert.equal((await listRows(app, H)).total, 0);
  } finally {
    run("DELETE FROM app_setting WHERE key='upload.max_mb'");
    clearSettingsCache();
  }
});

test('preview text：md/txt/csv 内联返回内容', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const id1 = (await registerLink(app, H, rootId, 'protocol-a.md')).json().id;
    const id2 = (await registerLink(app, H, rootId, 'sub/nested.csv')).json().id;
    const p1 = (await app.inject({ url: `/api/files/${id1}/preview`, headers: H })).json();
    assert.equal(p1.kind, 'text');
    assert.match(p1.content, /晚疫病菌分离 protocol/);
    const p2 = (await app.inject({ url: `/api/files/${id2}/preview`, headers: H })).json();
    assert.equal(p2.kind, 'text');
    assert.match(p2.content, /^a,b,c/);
  } finally { rmrf(dir); }
});

test('preview binary + download：mime、Content-Disposition 中文 filename*、字节一致', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const png = (await registerLink(app, H, rootId, 'photo.png')).json().id;
    const zh = (await registerLink(app, H, rootId, '中文协议.md')).json().id;
    const p = (await app.inject({ url: `/api/files/${png}/preview`, headers: H })).json();
    assert.equal(p.kind, 'binary');
    assert.equal(p.mime, 'image/png');
    const dl = await app.inject({ url: `/api/files/${png}/download`, headers: H });
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.headers['content-type'], 'image/png');
    assert.ok(dl.headers['content-disposition'].includes('filename="photo.png"'));
    assert.deepEqual(dl.rawPayload, fs.readFileSync(path.join(dir, 'photo.png')));
    const dlZh = await app.inject({ url: `/api/files/${zh}/download`, headers: H });
    assert.ok(dlZh.headers['content-disposition'].includes("filename*=UTF-8''"), '中文文件名要有 RFC5987');
  } finally { rmrf(dir); }
});

test('Office 403 预览但 download 仍通（彻底不做内容预览）', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const id = (await registerLink(app, H, rootId, 'slides.pptx')).json().id;
    const r = await app.inject({ url: `/api/files/${id}/preview`, headers: H });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().reason, 'office');
    const dl = await app.inject({ url: `/api/files/${id}/download`, headers: H });
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.headers['content-type'], 'application/octet-stream');
  } finally { rmrf(dir); }
});

test('preview/download 失效 410 并标 missing；恢复后自愈', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const id = (await registerLink(app, H, rootId, 'notes.txt')).json().id;
    fs.renameSync(path.join(dir, 'notes.txt'), path.join(dir, 'moved-away.txt'));
    const p = await app.inject({ url: `/api/files/${id}/preview`, headers: H });
    assert.equal(p.statusCode, 410);
    assert.equal(p.json().reason, 'missing');
    assert.equal((await listRows(app, H)).rows[0].missing, 1);
    const dl = await app.inject({ url: `/api/files/${id}/download`, headers: H });
    assert.equal(dl.statusCode, 410);
    fs.renameSync(path.join(dir, 'moved-away.txt'), path.join(dir, 'notes.txt'));
    const p2 = (await app.inject({ url: `/api/files/${id}/preview`, headers: H })).json();
    assert.equal(p2.kind, 'text');
    assert.equal((await listRows(app, H)).rows[0].missing, 0, '预览发现文件回来应自愈');
  } finally { rmrf(dir); }
});

test('open / open-folder：launcher 参数正确、失效不触发、upload 指向副本', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const id = (await registerLink(app, H, rootId, 'protocol-a.md')).json().id;
    const calls = [];
    const origRun = (await import('../src/services/files.js')).launcher.run;
    (await import('../src/services/files.js')).launcher.run = async (cmd, args, opts) => { calls.push({ cmd, args, opts }); };
    try {
      assert.equal((await app.inject({ method: 'POST', url: `/api/files/${id}/open`, headers: H, payload: {} })).statusCode, 200);
      assert.equal(calls[0].cmd, 'powershell.exe');
      assert.deepEqual(calls[0].args, ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:PLB_OPEN_PATH']);
      assert.equal(calls[0].opts?.env?.PLB_OPEN_PATH, path.join(dir, 'protocol-a.md'));
      assert.equal((await app.inject({ method: 'POST', url: `/api/files/${id}/open-folder`, headers: H, payload: {} })).statusCode, 200);
      assert.equal(calls[1].cmd, 'explorer');
      assert.deepEqual(calls[1].args, ['/select,', path.join(dir, 'protocol-a.md')]);
      fs.renameSync(path.join(dir, 'protocol-a.md'), path.join(dir, 'gone.md'));
      assert.equal((await app.inject({ method: 'POST', url: `/api/files/${id}/open`, headers: H, payload: {} })).statusCode, 410);
      assert.equal(calls.length, 2, '失效文件不应触发 launcher');
      const mp = multipartUpload({}, 'upload-me.md', Buffer.from('# up'));
      const up = await app.inject({ method: 'POST', url: '/api/files', headers: { ...H, ...mp.headers }, payload: mp.payload });
      const upRow = (await listRows(app, H)).rows.find((r) => r.storage === 'upload');
      assert.equal((await app.inject({ method: 'POST', url: `/api/files/${up.json().id}/open`, headers: H, payload: {} })).statusCode, 200);
      assert.ok(calls[2].opts?.env?.PLB_OPEN_PATH?.endsWith(upRow.upload_path), 'upload 打开的应是系统副本路径');
      await app.inject({ method: 'DELETE', url: `/api/files/${up.json().id}`, headers: H }); // 清理副本
    } finally {
      (await import('../src/services/files.js')).launcher.run = origRun;
    }
  } finally { rmrf(dir); }
});

test('scan：快照过滤（锁文件/tmp/回收站/递归/subdir）且不写库', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const scan = (await app.inject({ method: 'POST', url: '/api/files/scan', headers: H, payload: { root_id: rootId } })).json();
    assert.deepEqual(scan.rows.map((r) => r.rel_path).sort(), ['notes.txt', 'photo.png', 'protocol-a.md', 'slides.pptx', 'sub/nested.csv', '中文协议.md']);
    assert.equal(scan.total, scan.rows.length);
    assert.equal(scan.rows[0].exists, false, '未登记文件 exists=false');
    // 分类推断：目录名优先（中文协议.md → 无目录段），扩展名兜底（md→protocol / pptx→meeting_ppt）
    const byRel = Object.fromEntries(scan.rows.map((r) => [r.rel_path, r]));
    assert.equal(byRel['protocol-a.md'].inferred_category, 'protocol');
    assert.equal(byRel['slides.pptx'].inferred_category, 'meeting_ppt');
    assert.equal(byRel['中文协议.md'].inferred_category, 'protocol');
    assert.equal(byRel['photo.png'].inferred_category, null);
    assert.equal((await listRows(app, H)).total, 0, 'scan 不写库');
    const sub = (await app.inject({ method: 'POST', url: '/api/files/scan', headers: H, payload: { root_id: rootId, subdir: 'sub' } })).json();
    assert.equal(sub.total, 1);
    assert.equal(sub.rows[0].rel_path, 'sub/nested.csv');
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/scan', headers: H, payload: { root_id: rootId, subdir: '../x' } })).statusCode, 400);
  } finally { rmrf(dir); }
});

test('scan/confirm：登记计数、幂等重复跳过、穿越与不存在行计入 skipped', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    const confirm = (rows) => app.inject({ method: 'POST', url: '/api/files/scan/confirm', headers: H, payload: { root_id: rootId, rows } });
    let r = (await confirm(['protocol-a.md', 'notes.txt'])).json();
    assert.deepEqual(r, { added: 2, skipped: 0 });
    r = (await confirm(['protocol-a.md', 'notes.txt'])).json();
    assert.deepEqual(r, { added: 0, skipped: 2 }, '幂等：已登记不重复');
    r = (await confirm(['../evil.txt', 'sub/nested.csv', { rel_path: 'protocol-a.md' }, 'nope.txt'])).json();
    assert.deepEqual(r, { added: 1, skipped: 3 });
    assert.equal((await listRows(app, H)).total, 3);
    assert.equal((await listRows(app, H, '?q=nested')).total, 1); // rel_path 可搜
  } finally { rmrf(dir); }
});

test('check-missing：双断言 missing/restored 计数与标记', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const rootId = await makeRoot(app, H, dir);
    await registerLink(app, H, rootId, 'protocol-a.md');
    await registerLink(app, H, rootId, 'notes.txt');
    fs.rmSync(path.join(dir, 'protocol-a.md'));
    let r = (await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: H, payload: {} })).json();
    assert.deepEqual(r, { checked: 2, missing: 1, restored: 0 });
    fs.renameSync(path.join(dir, 'notes.txt'), path.join(dir, 'notes2.txt'));
    r = (await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: H, payload: {} })).json();
    assert.deepEqual(r, { checked: 2, missing: 1, restored: 0 }, '已 missing 的不再重复计数');
    fs.writeFileSync(path.join(dir, 'protocol-a.md'), '# back');
    fs.renameSync(path.join(dir, 'notes2.txt'), path.join(dir, 'notes.txt'));
    r = (await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: H, payload: {} })).json();
    assert.deepEqual(r, { checked: 2, missing: 0, restored: 2 });
    const rows = (await listRows(app, H)).rows;
    assert.ok(rows.every((x) => x.missing === 0));
  } finally { rmrf(dir); }
});

test('权限三档：viewer 可读可预览但不可写/不可 check-missing；editor 可登记/check-missing 不可 scan/建根', async () => {
  const dir = makeTmpTree();
  try {
    const { app, H } = await setup();
    const eH = { authorization: `Bearer ${await makeUserAndToken(app, { username: 'ed2', password: 'pw', role: 'editor' })}` };
    const vH = { authorization: `Bearer ${await makeUserAndToken(app, { username: 'v2', password: 'pw', role: 'viewer' })}` };
    const rootId = await makeRoot(app, H, dir);
    const id = (await registerLink(app, H, rootId, 'notes.txt')).json().id;
    assert.equal((await app.inject({ url: '/api/files', headers: vH })).statusCode, 200);
    assert.equal((await app.inject({ url: `/api/files/${id}/preview`, headers: vH })).statusCode, 200);
    assert.equal((await app.inject({ url: `/api/files/${id}/download`, headers: vH })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: `/api/files/${id}/open`, headers: vH, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${id}`, headers: vH, payload: { note: 'x' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: vH, payload: {} })).statusCode, 403);
    assert.equal((await registerLink(app, eH, rootId, 'slides.pptx')).statusCode, 200, 'editor 可登记');
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/scan', headers: eH, payload: { root_id: rootId } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/roots', headers: eH, payload: { name: 'x', path: dir } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/check-missing', headers: eH, payload: {} })).statusCode, 200);
  } finally { rmrf(dir); }
});

test('未登录 401', async () => {
  const { app } = await setup();
  assert.equal((await app.inject({ url: '/api/files' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/files/roots' })).statusCode, 401);
});

test('walkSnapshot 单元：junction 不跟随（mklink /J）', async (t) => {
  const dir = makeTmpTree();
  try {
    const target = path.join(dir, 'j-target');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'deep.txt'), 'x');
    const jn = path.join(dir, 'j-link');
    let jok = false;
    try { execSync(`cmd /c mklink /J "${jn}" "${target}"`, { stdio: 'ignore' }); jok = fs.existsSync(path.join(jn, 'deep.txt')); } catch { jok = false; }
    if (!jok) return t.skip('junction 创建失败（权限受限）');
    const { walkSnapshot } = await import('../src/services/files.js');
    const rows = walkSnapshot(dir);
    assert.equal(rows.some((r) => r.rel_path.startsWith('j-link/')), false, 'junction 内容不应被收录');
    try { execSync(`cmd /c rmdir "${jn}"`, { stdio: 'ignore' }); } catch { /* 清理失败忽略 */ }
  } finally { rmrf(dir); }
});

test('inferCategory 单元：目录名优先、扩展名兜底、字典外 code 不硬塞', async () => {
  const { inferCategory } = await import('../src/services/files.js');
  const dict = [
    { code: 'protocol', title_zh: 'protocol' },
    { code: 'meeting_ppt', title_zh: '会议PPT' },
    { code: 'literature', title_zh: '文献' },
    { code: 'report', title_zh: '报告' },
    { code: 'other', title_zh: '其他' },
  ];
  assert.equal(inferCategory('protocols/pi.md', dict), 'protocol', '目录名（复数）压过扩展名');
  assert.equal(inferCategory('报告/2025/x.pptx', dict), 'report', '中文目录名优先');
  assert.equal(inferCategory('ppt/a.pdf', dict), 'meeting_ppt', '段是 code 子串（≥3 字符）');
  assert.equal(inferCategory('deep/literature/x.bin', dict), 'literature', '深段优先');
  assert.equal(inferCategory('x.pptx', dict), 'meeting_ppt', '无目录 → 扩展名兜底');
  assert.equal(inferCategory('x.xlsx', dict), 'report');
  assert.equal(inferCategory('x.bin', dict), null, '认不出 → 未分类');
  assert.equal(inferCategory('x.md', [{ code: 'zzz', title_zh: '自定义' }]), null, '字典已改、旧 code 不硬塞');
});
