import Fastify from 'fastify';
import cors from '@fastify/cors';
import fs from 'fs';
import os from 'os';
import path from 'path';

// 每个测试用独立临时库。routePlugin 可选：传入则只挂该路由，做到与 index.js 解耦。
export async function makeTestApp(routePlugin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-test-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb } = await import('../src/db/connection.js');
  const { runMigrations } = await import('../src/db/schema.js');
  initDb();
  runMigrations();
  const app = Fastify();
  await app.register(cors, { origin: true });
  if (routePlugin) await app.register(routePlugin);
  return app;
}

// 造一个用户并登录，返回 token
export async function makeUserAndToken(app, { username = 'admin', password = 'admin123', role = 'admin' } = {}) {
  const bcrypt = (await import('bcryptjs')).default;
  const crypto = await import('crypto');
  const { run } = await import('../src/db/connection.js');
  run('INSERT INTO user (id, username, password_hash, role, display_name) VALUES (?,?,?,?,?)',
    [crypto.randomUUID(), username, bcrypt.hashSync(password, 10), role, username]);
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  return res.json().token;
}
