import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeTestApp, makeUserAndToken } from './helpers.js';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

// 手工拼 multipart body（无 form-data 依赖）：inject 直接发原始 buffer。
function multipartBody(filename, buf, boundary = '----plbTestBoundary') {
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    'latin1');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1');
  return { payload: Buffer.concat([head, buf, tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function setup() {
  // staged/marker 落在独立临时数据目录，避免污染真实 server/data
  process.env.PLB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-data-'));
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const dbadminRoutes = (await import('../src/routes/dbadmin.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(dbadminRoutes); });
  const token = await makeUserAndToken(app, { role: 'admin' });
  return { app, auth: { authorization: `Bearer ${token}` } };
}

test('restore: 非 SQLite 上传 → 400', async () => {
  const { app, auth } = await setup();
  const mp = multipartBody('bad.db', Buffer.from('this is definitely not a sqlite database'));
  const r = await app.inject({ method: 'POST', url: '/api/dbadmin/restore', headers: { ...auth, ...mp.headers }, payload: mp.payload });
  assert.equal(r.statusCode, 400);
  await app.close();
});

test('restore: 仅伪造 SQLite 魔数的损坏文件 → 400', async () => {
  const { app, auth } = await setup();
  const fake = Buffer.concat([SQLITE_MAGIC, Buffer.alloc(2048, 0)]);
  const mp = multipartBody('fake.db', fake);
  const up = await app.inject({ method: 'POST', url: '/api/dbadmin/restore', headers: { ...auth, ...mp.headers }, payload: mp.payload });
  assert.equal(up.statusCode, 400);
  await app.close();
});

test('restore: 合法 SQLite 备份快照 → 200 且 pending 可见；取消后 pending 为 null', async () => {
  const { app, auth } = await setup();
  const { backupDb } = await import('../src/db/connection.js');
  const snapPath = path.join(os.tmpdir(), `plb-snap-${Date.now()}.db`);
  backupDb(snapPath);
  const buf = fs.readFileSync(snapPath);
  fs.rmSync(snapPath, { force: true });

  const mp = multipartBody('good.db', buf);
  const up = await app.inject({ method: 'POST', url: '/api/dbadmin/restore', headers: { ...auth, ...mp.headers }, payload: mp.payload });
  assert.equal(up.statusCode, 200);
  assert.equal(up.json().success, true);

  const pend = await app.inject({ url: '/api/dbadmin/restore/pending', headers: auth });
  assert.equal(pend.statusCode, 200);
  assert.ok(pend.json().pending, 'pending 应存在');
  assert.equal(pend.json().pending.size, buf.length);

  const cancel = await app.inject({ method: 'POST', url: '/api/dbadmin/restore/cancel', headers: auth });
  assert.equal(cancel.statusCode, 200);

  const pend2 = await app.inject({ url: '/api/dbadmin/restore/pending', headers: auth });
  assert.equal(pend2.json().pending, null);
  await app.close();
});

test('restore: 备份下载拒绝含路径穿越的 :file', async () => {
  const { app, auth } = await setup();
  const r = await app.inject({ url: '/api/dbadmin/backups/..%2F..%2Fresourcetrack.db/download', headers: auth });
  assert.equal(r.statusCode, 400);
  await app.close();
});
