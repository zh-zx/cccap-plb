import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// 关键回归：真实 buildApp() 必须能启动（此前 makeTestApp 绕过 index.js，掩盖过启动崩溃）
test('后端 buildApp 能启动并响应 /api/health', async () => {
  process.env.PLB_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plb-boot-')), 't.db');
  process.env.JWT_SECRET = 't';
  const { initDb } = await import('../src/db/connection.js');
  const { runMigrations } = await import('../src/db/schema.js');
  initDb();
  runMigrations();
  const { buildApp } = await import('../src/index.js');
  const app = await buildApp();
  const r = await app.inject({ url: '/api/health' });
  assert.equal(r.statusCode, 200);
  const h = await app.inject({ url: '/api/labels/templates' }); // 未登录 401 且路由存在
  assert.equal(h.statusCode, 401);
  await app.close();
});
