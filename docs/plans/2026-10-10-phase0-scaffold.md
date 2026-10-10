# CCCAP 晚疫病菌管理平台 — 阶段 0（脚手架）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 搭出可启动、可登录、数据库建好系统表、可备份、带字典/审计/打印代理/导入骨架、前端登录+导航壳的最小可用系统。

**Architecture:** Node + Fastify 4 后端（`buildApp()` 可注入测试）+ node:sqlite(WAL) 单文件库 + JWT 认证；前端 React+Vite+TS；独立 Electron `print-agent`。共享件从 `C:\Users\Lenovo\brc-helper-v2` 拷贝后适配。

**Tech Stack:** Node 24、Fastify 4、node:sqlite、jsonwebtoken、bcryptjs、@fastify/{cors,multipart,static,websocket}、xlsx、uuid；React 18 + Vite 5 + TS；Electron 29（print-agent）；测试用 `node:test` + `fastify.inject`。

**约定：**
- 项目根：`C:\Users\Lenovo\cccap-plb`（已 git init，设计文档在 `docs/specs/`）。
- 凡标注 **✅拷 brc** 的，从 `C:\Users\Lenovo\brc-helper-v2\...` 复制后按步骤改动（改动处都给出代码/差异）。
- 每个 Task 结束 `git commit`。
- 服务器端口 `PLB_PORT`，默认 **7801**（避开 brc 7800）。DB 文件 `server/data/resourcetrack.db`，env 用 `PLB_DB_PATH`。
- **测试与 index.js 解耦**：单测用 `makeTestApp(插件)` 独立建 app（只挂被测路由），不依赖 `src/index.js`；`index.js` 的全量组装在 **Task 12**（所有路由建好之后）完成。

---

## 文件结构（阶段 0 要建的）

```
cccap-plb/
  server/
    package.json                 # Task 1
    src/
      db/connection.js           # Task 2  ✅拷 brc，改库文件名/env
      db/settings.js             # Task 2  ✅拷 brc（不改）
      db/schema.js               # Task 3  NEW 系统表+字典种子
      middleware/auth.js         # Task 4  ✅拷 brc，简化 token 载荷
      middleware/permissions.js  # Task 4  NEW requireRole
      lib/audit.js               # Task 2  ✅拷 brc（不改）
      routes/auth.js             # Task 5  NEW 登录/锁定/me
      routes/dict.js             # Task 6  NEW 字典 CRUD
      routes/messages.js         # Task 7  NEW 消息中心
      routes/dbadmin.js          # Task 8  NEW 备份
      routes/uploads.js          # Task 9  NEW 附件上传
      routes/excel.js            # Task 10 NEW 导入骨架（解析预览）
      services/excel-import.js   # Task 10 NEW 用 tx() 重写事务
      routes/print.js            # Task 11 ✅拷 brc 适配（去种质逻辑+导出WS注册）
      routes/health.js           # Task 12 NEW /api/health
      index.js                   # Task 12 buildApp()+main() 全量组装
    test/
      helpers.js                 # Task 1  独立建测试 app
      connection.test.js         # Task 2
      auth.test.js               # Task 5
      dict.test.js               # Task 6
  client/                        # Task 13–15
  print-agent/                   # Task 16 ✅拷 brc 适配
```

---

## Task 1：项目与测试基座

**Files:**
- Create: `server/package.json`
- Create: `server/test/helpers.js`
- Modify: `.gitignore`（追加）

- [ ] **Step 1：写 server/package.json**

```json
{
  "name": "cccap-plb-server",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": { "dev": "node --watch src/index.js", "start": "node src/index.js", "test": "node --test test/" },
  "dependencies": {
    "@fastify/cors": "^9.0.0", "@fastify/multipart": "^8.1.0", "@fastify/static": "^7.0.0",
    "@fastify/websocket": "^10.0.0", "bcryptjs": "^2.4.3", "fastify": "^4.26.0",
    "jsonwebtoken": "^9.0.2", "uuid": "^9.0.0", "xlsx": "^0.18.5"
  }
}
```

- [ ] **Step 2：安装依赖**

Run: `cd C:/Users/Lenovo/cccap-plb/server && npm install`
Expected: 生成 `node_modules/`、`package-lock.json`，无报错。

- [ ] **Step 3：写测试基座 `server/test/helpers.js`（独立建 app，不依赖 index.js）**

```js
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
```

- [ ] **Step 4：.gitignore 追加**

```
server/node_modules/
server/data/
client/node_modules/
client/dist/
print-agent/node_modules/
print-agent/dist/
```

- [ ] **Step 5：Commit**

```bash
cd C:/Users/Lenovo/cccap-plb
git add server/package.json server/test/helpers.js .gitignore
git commit -m "chore(phase0): server 脚手架与测试基座(独立app)"
```

---

## Task 2：数据库连接层（✅拷 brc）

**Files:**
- Create: `server/src/db/connection.js`（拷 brc 改库名）
- Create: `server/src/db/settings.js`（拷 brc）
- Create: `server/src/lib/audit.js`（拷 brc）
- Test: `server/test/connection.test.js`

- [ ] **Step 1：拷 connection.js 改一行**

复制 `C:\Users\Lenovo\brc-helper-v2\server\src\db\connection.js` → `server/src/db/connection.js`，只改：

```js
const DB_PATH = process.env.PLB_DB_PATH || path.join(DATA_DIR, 'resourcetrack.db');
```

（`initDb/getDb/run/get/all/exec/tx/backupDb/closeDb` 全部保持原样。）

- [ ] **Step 2：原样拷 settings.js、audit.js**（不改）

- [ ] **Step 3：写 `server/test/connection.test.js`**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';

test('initDb 建库 WAL；tx 提交/回滚正确', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-conn-'));
  process.env.PLB_DB_PATH = path.join(dir, 't.db');
  const { initDb, get, tx, exec, closeDb } = await import('../src/db/connection.js');
  initDb();
  exec('CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER)');
  tx(({ run }) => { run('INSERT INTO t VALUES (?,?)', ['a', 1]); run('INSERT INTO t VALUES (?,?)', ['b', 2]); });
  assert.equal(get('SELECT COUNT(*) c FROM t').c, 2);
  assert.throws(() => tx(({ run }) => { run('INSERT INTO t VALUES (?,?)', ['c', 3]); throw new Error('boom'); }));
  assert.equal(get('SELECT COUNT(*) c FROM t').c, 2);
  closeDb();
});
```

- [ ] **Step 4：跑测试** — `cd C:/Users/Lenovo/cccap-plb/server && node --test test/connection.test.js`，Expected PASS。

- [ ] **Step 5：Commit**

```bash
git add server/src/db/ server/src/lib/ server/test/connection.test.js
git commit -m "feat(phase0): 数据库连接层(拷brc)+tx事务测试"
```

---

## Task 3：数据库 schema（系统表 + 字典种子）

**Files:**
- Create: `server/src/db/schema.js`

- [ ] **Step 1：写 schema.js（只建系统/共享表；域表留阶段 1/2）**

```js
import { getDb, get, run } from './connection.js';
import crypto from 'crypto';

export function runMigrations() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS user (
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer', display_name TEXT, status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now')), last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS login_log (
      id TEXT PRIMARY KEY, user_id TEXT, username TEXT, action TEXT, ip TEXT, detail TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS login_lock (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, locked_until TEXT, reason TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT, record_id TEXT, action TEXT,
      before_json TEXT, after_json TEXT, user_id TEXT, username TEXT, ip_address TEXT,
      timestamp TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS app_setting (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS sys_message (
      id TEXT PRIMARY KEY, user_id TEXT, role TEXT, type TEXT, title TEXT, body TEXT,
      ref_table TEXT, ref_id TEXT, is_read INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sys_message_read (
      user_id TEXT NOT NULL, message_id TEXT NOT NULL, read_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS ai_token (
      id TEXT PRIMARY KEY, name TEXT, role TEXT NOT NULL DEFAULT 'viewer', token_hash TEXT NOT NULL,
      scopes_json TEXT, expires_at TEXT, status TEXT DEFAULT 'active', last_used_at TEXT,
      use_count INTEGER DEFAULT 0, created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS code_value (
      id TEXT PRIMARY KEY, group_code TEXT NOT NULL, code TEXT NOT NULL,
      title_zh TEXT, title_en TEXT, sort_order INTEGER DEFAULT 0, UNIQUE(group_code, code)
    );
    CREATE TABLE IF NOT EXISTS storage_node (
      id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT, code TEXT, name TEXT, meta_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS label_template (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT, width REAL DEFAULT 50, height REAL DEFAULT 30,
      layout_json TEXT, elements_json TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS print_job (
      id TEXT PRIMARY KEY, status TEXT DEFAULT 'pending', template_id TEXT, items_json TEXT,
      printer_name TEXT, html TEXT, created_at TEXT DEFAULT (datetime('now')), completed_at TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS excel_upload (
      id TEXT PRIMARY KEY, filename TEXT NOT NULL, uploaded_at TEXT DEFAULT (datetime('now')),
      uploaded_by TEXT, row_count INTEGER DEFAULT 0, import_mode TEXT DEFAULT 'replace', target TEXT,
      raw_columns_json TEXT, raw_rows_json TEXT, mapping_json TEXT
    );
    CREATE TABLE IF NOT EXISTS upload_file (
      id TEXT PRIMARY KEY, original_name TEXT, stored_name TEXT, mime TEXT, size INTEGER,
      uploaded_by TEXT, ref_table TEXT, ref_id TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  seedSettings();
  seedDict();
}

function seedSettings() {
  const c = get('SELECT COUNT(*) c FROM app_setting');
  if (c && c.c > 0) return;
  const defaults = {
    language: 'zh', version: '0.1.0',
    'auth.session_hours': '24', 'auth.lock_threshold': '5', 'auth.lock_minutes': '10',
    'backup.enabled': 'true', 'backup.interval_hours': '24', 'backup.retention_days': '30',
    'upload.max_mb': '30', 'print.agent_token': ''
  };
  for (const [k, v] of Object.entries(defaults)) run('INSERT OR IGNORE INTO app_setting (key, value) VALUES (?,?)', [k, v]);
}

function seedDict() {
  const c = get('SELECT COUNT(*) c FROM code_value');
  if (c && c.c > 0) return;
  const ins = (g, code, zh, en = '', order = 0) =>
    run('INSERT OR IGNORE INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [crypto.randomUUID(), g, code, zh, en, order]);
  const countries = [['CN','中国'],['JP','日本'],['KR','韩国'],['VN','越南'],['BD','孟加拉国'],['PK','巴基斯坦'],['KZ','哈萨克斯坦'],['KG','吉尔吉斯斯坦'],['PH','菲律宾'],['NP','尼泊尔'],['BT','不丹'],['LA','老挝'],['TH','泰国'],['IDN','印度尼西亚'],['GEO','格鲁吉亚'],['IND','印度'],['UZ','乌兹别克斯坦'],['TW','台湾'],['MY','马来西亚'],['IR','伊朗'],['IQ','伊拉克']];
  countries.forEach(([code, zh], i) => ins('country', code, zh, code, i));
  const provinces = ['北京市','天津市','河北省','山西省','内蒙古自治区','辽宁省','吉林省','黑龙江省','上海市','江苏省','浙江省','安徽省','福建省','江西省','山东省','河南省','湖北省','湖南省','广东省','广西壮族自治区','海南省','重庆市','四川省','贵州省','云南省','西藏自治区','陕西省','甘肃省','青海省','宁夏回族自治区','新疆维吾尔自治区'];
  provinces.forEach((zh, i) => ins('province', String(i + 1), zh, '', i));
  ins('card_type', 'std4', '4样品标准卡', '', 0); ins('card_type', 'mini2', '2样品迷你卡或裁切卡', '', 1);
  ['EMS', 'FedEX', 'DHL', 'SF express', '自己带走'].forEach((s, i) => ins('courier', s, s, '', i));
  ins('host', 'potato', '马铃薯', '', 0); ins('host', 'tomato', '番茄', '', 1); ins('host', 'unknown', '未注明', '', 2);
  ins('medium', 'water', '水', '', 0); ins('medium', 'ln2', '液氮', '', 1); ins('medium', 'dmso', 'DMSO', '', 2);
  ['EU_13_A2','EU_8_A1','EU_37_A2','EU_22_A2','US_1','US-11','KR_1_A1','SIB-1_A1','Other'].forEach((g, i) => ins('genotype', g, g, '', i));
  ins('medium_cycle', 'water', '12', '', 0); ins('medium_cycle', 'ln2', '60', '', 1); ins('medium_cycle', 'dmso', '60', '', 2);
}
```

- [ ] **Step 2：跑测试** — `node --test test/`，Expected connection.test PASS 且 schema 在 helpers 中被调不报错。

- [ ] **Step 3：Commit**

```bash
git add server/src/db/schema.js
git commit -m "feat(phase0): 系统表schema+字典种子"
```

---

## Task 4：认证中间件与角色

**Files:**
- Create: `server/src/middleware/auth.js`（✅拷 brc 简化）
- Create: `server/src/middleware/permissions.js`（NEW）

- [ ] **Step 1：拷 auth.js 改两处**

复制 brc `server/src/middleware/auth.js` → 同名：

```js
// 1) 默认密钥改名
const DEFAULT_SECRET = 'cccap-plb-secret-key-change-in-production';

// 2) signToken 载荷去掉 brc 专有字段(user_type/avatar)
export function signToken(user) {
  const hours = Math.max(1, getSettingInt('auth.session_hours', 24));
  return jwt.sign(
    { id: user.id, username: user.username, role: user.role, display_name: user.display_name || user.username },
    JWT_SECRET, { expiresIn: `${hours}h` }
  );
}
```

（`resolveJwtSecret/verifyToken/authMiddleware/adminMiddleware` 保持原样。）

- [ ] **Step 2：写 permissions.js**

```js
export function requireRole(...roles) {
  return async function (request, reply) {
    if (!request.user) return reply.status(401).send({ error: '未登录' });
    if (!roles.includes(request.user.role)) return reply.status(403).send({ error: '权限不足' });
  };
}
export const adminOnly = requireRole('admin');
export const canEdit = requireRole('admin', 'editor');
```

- [ ] **Step 3：Commit**

```bash
git add server/src/middleware/
git commit -m "feat(phase0): JWT认证中间件(拷brc简化)+角色守卫"
```

---

## Task 5：登录路由（含失败锁定）

**Files:**
- Create: `server/src/routes/auth.js`
- Test: `server/test/auth.test.js`

- [ ] **Step 1：失败测试 `server/test/auth.test.js`（用独立 app）**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

async function login(app, username, password) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
}

test('登录成功返token+角色；错密401；连续失败锁定423', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const app = await makeTestApp(authRoutes);
  await makeUserAndToken(app, { username: 'admin', password: 'admin123', role: 'admin' });

  const ok = await login(app, 'admin', 'admin123');
  assert.equal(ok.statusCode, 200);
  assert.ok(ok.json().token); assert.equal(ok.json().user.role, 'admin');

  assert.equal((await login(app, 'admin', 'wrong')).statusCode, 401);
  for (let i = 0; i < 5; i++) await login(app, 'admin', 'wrong');
  assert.equal((await login(app, 'admin', 'admin123')).statusCode, 423);
});
```

- [ ] **Step 2：跑测试确认失败** — `node --test test/auth.test.js`，Expected FAIL（`/api/auth/login` 未定义）。

- [ ] **Step 3：实现 `server/src/routes/auth.js`**

```js
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { get, run } from '../db/connection.js';
import { getSettingInt } from '../db/settings.js';
import { signToken, authMiddleware } from '../middleware/auth.js';

function logLogin(username, userId, action, ip, detail = '') {
  run('INSERT INTO login_log (id, user_id, username, action, ip, detail) VALUES (?,?,?,?,?,?)',
    [crypto.randomUUID(), userId || '', username, action, ip || '', detail]);
}
function isLocked(username) {
  const row = get('SELECT locked_until FROM login_lock WHERE username = ? ORDER BY created_at DESC LIMIT 1', [username]);
  return row && row.locked_until && new Date(row.locked_until) > new Date();
}

export default async function authRoutes(fastify) {
  fastify.post('/api/auth/login', async (request, reply) => {
    const { username, password } = request.body || {};
    if (!username || !password) return reply.status(400).send({ error: '请输入用户名和密码' });
    if (isLocked(username)) { logLogin(username, '', 'locked_blocked', request.ip); return reply.status(423).send({ error: '账号已锁定，请稍后再试' }); }

    const user = get('SELECT * FROM user WHERE username = ?', [username]);
    const okPwd = user && bcrypt.compareSync(password, user.password_hash);
    if (!okPwd) {
      logLogin(username, user?.id, 'fail', request.ip);
      const threshold = getSettingInt('auth.lock_threshold', 5);
      const fails = get("SELECT COUNT(*) c FROM login_log WHERE username = ? AND action = 'fail' AND created_at > datetime('now','-10 minutes')", [username]).c;
      if (fails >= threshold) {
        const mins = getSettingInt('auth.lock_minutes', 10);
        const until = new Date(Date.now() + mins * 60000).toISOString();
        run('INSERT INTO login_lock (id, username, locked_until, reason) VALUES (?,?,?,?)',
          [crypto.randomUUID(), username, until, '连续登录失败']);
        logLogin(username, user?.id, 'lock', request.ip, `${mins}分钟`);
      }
      return reply.status(401).send({ error: '用户名或密码错误' });
    }
    if (user.status && user.status !== 'active') { logLogin(username, user.id, 'disabled', request.ip); return reply.status(403).send({ error: '账号已被禁用' }); }

    run("UPDATE user SET last_login_at = datetime('now') WHERE id = ?", [user.id]);
    logLogin(username, user.id, 'login', request.ip);
    return { token: signToken(user), user: { id: user.id, username: user.username, role: user.role, display_name: user.display_name } };
  });

  fastify.get('/api/auth/me', { preHandler: [authMiddleware] }, async (request) => ({ user: request.user }));
}
```

- [ ] **Step 4：跑测试确认通过** — Expected PASS。

- [ ] **Step 5：Commit**

```bash
git add server/src/routes/auth.js server/test/auth.test.js
git commit -m "feat(phase0): 登录路由+连续失败锁定+登录日志"
```

---

## Task 6：字典管理（code_value CRUD）

**Files:**
- Create: `server/src/routes/dict.js`
- Test: `server/test/dict.test.js`

- [ ] **Step 1：失败测试 `server/test/dict.test.js`（独立 app，同时挂 auth+dict 两个插件）**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('字典：分组查询 + 增删', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const dictRoutes = (await import('../src/routes/dict.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(dictRoutes); });
  const token = await makeUserAndToken(app);
  const auth = { authorization: `Bearer ${token}` };

  const g = await app.inject({ url: '/api/dict?group=country', headers: auth });
  assert.equal(g.statusCode, 200);
  assert.ok(g.json().items.length >= 20);

  const add = await app.inject({ method: 'POST', url: '/api/dict', headers: auth, payload: { group_code: 'genotype', code: 'EU_23_A1', title_zh: 'EU_23_A1' } });
  assert.equal(add.statusCode, 200);
  const again = await app.inject({ url: '/api/dict?group=genotype', headers: auth });
  assert.ok(again.json().items.some(i => i.code === 'EU_23_A1'));
});
```

- [ ] **Step 2：跑测试确认失败** — Expected FAIL（404）。

- [ ] **Step 3：实现 `server/src/routes/dict.js`**

```js
import crypto from 'crypto';
import { all, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';

export default async function dictRoutes(fastify) {
  fastify.get('/api/dict', { preHandler: [authMiddleware] }, async (req) => {
    const { group } = req.query || {};
    const items = group
      ? all('SELECT * FROM code_value WHERE group_code = ? ORDER BY sort_order, code', [group])
      : all('SELECT * FROM code_value ORDER BY group_code, sort_order, code');
    return { items };
  });
  fastify.get('/api/dict/groups', { preHandler: [authMiddleware] }, async () => ({
    groups: all('SELECT DISTINCT group_code FROM code_value ORDER BY group_code').map(r => r.group_code)
  }));
  fastify.post('/api/dict', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const { group_code, code, title_zh, title_en, sort_order } = req.body || {};
    if (!group_code || !code) return reply.status(400).send({ error: '缺少 group_code 或 code' });
    const id = crypto.randomUUID();
    run('INSERT INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [id, group_code, code, title_zh || code, title_en || '', sort_order || 0]);
    return { id };
  });
  fastify.delete('/api/dict/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    run('DELETE FROM code_value WHERE id = ?', [req.params.id]);
    return { success: true };
  });
}
```

- [ ] **Step 4：跑测试确认通过** — Expected PASS。

- [ ] **Step 5：Commit**

```bash
git add server/src/routes/dict.js server/test/dict.test.js
git commit -m "feat(phase0): 字典CRUD+集成测试"
```

---

## Task 7：消息中心（sys_message）

**Files:**
- Create: `server/src/routes/messages.js`

- [ ] **Step 1：实现 messages.js**

```js
import { all, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

export default async function messagesRoutes(fastify) {
  fastify.get('/api/messages', { preHandler: [authMiddleware] }, async (req) => {
    const uid = req.user.id, role = req.user.role;
    const items = all(
      `SELECT m.*, CASE WHEN r.read_at IS NULL AND m.is_read = 0 THEN 0 ELSE 1 END AS read_flag
       FROM sys_message m
       LEFT JOIN sys_message_read r ON r.message_id = m.id AND r.user_id = ?
       WHERE m.user_id = ? OR m.role = ? OR (m.user_id IS NULL AND m.role IS NULL)
       ORDER BY m.created_at DESC LIMIT 100`, [uid, uid, role]);
    return { items, unread: items.filter(i => !i.read_flag).length };
  });
  fastify.post('/api/messages/:id/read', { preHandler: [authMiddleware] }, async (req) => {
    run('INSERT OR IGNORE INTO sys_message_read (user_id, message_id) VALUES (?,?)', [req.user.id, req.params.id]);
    return { success: true };
  });
}
```

- [ ] **Step 2：Commit**

```bash
git add server/src/routes/messages.js
git commit -m "feat(phase0): 消息中心(我的消息/已读)"
```

---

## Task 8：备份（dbadmin）

**Files:**
- Create: `server/src/routes/dbadmin.js`

- [ ] **Step 1：实现 dbadmin.js（手动备份 + 列表）**

```js
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { backupDb } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = path.join(__dirname, '../../data/backups');

export default async function dbadminRoutes(fastify) {
  fastify.post('/api/dbadmin/backup', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = `plb-backup-${Date.now()}.db`;
    backupDb(path.join(BACKUP_DIR, file));
    writeAudit({ table: 'db', recordId: file, action: 'BACKUP', req });
    return { success: true, file };
  });
  fastify.get('/api/dbadmin/backups', { preHandler: [authMiddleware, adminOnly] }, async () => {
    if (!fs.existsSync(BACKUP_DIR)) return { items: [] };
    const items = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.db'))
      .map(f => ({ file: f, size: fs.statSync(path.join(BACKUP_DIR, f)).size, mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return { items };
  });
}
```

- [ ] **Step 2：Commit**

```bash
git add server/src/routes/dbadmin.js
git commit -m "feat(phase0): 手动备份+备份列表(VACUUM INTO)"
```

---

## Task 9：附件上传（uploads）

**Files:**
- Create: `server/src/routes/uploads.js`

- [ ] **Step 1：实现 uploads.js**

```js
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, '../../data/uploads');

export default async function uploadRoutes(fastify) {
  fastify.post('/api/uploads', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const id = crypto.randomUUID();
    const stored = `${id}${path.extname(file.filename || '')}`;
    const buf = await file.toBuffer();
    fs.writeFileSync(path.join(UPLOAD_DIR, stored), buf);
    run('INSERT INTO upload_file (id, original_name, stored_name, mime, size, uploaded_by, ref_table, ref_id) VALUES (?,?,?,?,?,?,?,?)',
      [id, file.filename || '', stored, file.mimetype || '', buf.length, req.user.id, req.query?.ref_table || '', req.query?.ref_id || '']);
    return { id, name: file.filename, size: buf.length };
  });
}
```

- [ ] **Step 2：Commit**

```bash
git add server/src/routes/uploads.js
git commit -m "feat(phase0): 附件上传(multipart→upload_file)"
```

---

## Task 10：Excel 导入骨架（tx() 重写事务）

**Files:**
- Create: `server/src/services/excel-import.js`
- Create: `server/src/routes/excel.js`

- [ ] **Step 1：实现 excel-import.js（用 connection 的 tx()，不用 db.transaction）**

```js
import * as XLSX from 'xlsx';
import crypto from 'crypto';
import { run, tx } from '../db/connection.js';

export function parseExcel(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet, { defval: '' });
}

// 通用导入骨架：留存原始行审计 + 事务内逐行处理。具体域表在阶段1/2提供 applyRow。
// applyRow(row) 抛错则记入 errors；返回 'inserted'/'skipped' 影响计数。
export function importRows({ filename, target, rows, mapping, mode, userId, applyRow }) {
  const uploadId = crypto.randomUUID();
  const headers = rows.length ? Object.keys(rows[0]) : [];
  run('INSERT INTO excel_upload (id, filename, row_count, import_mode, target, raw_columns_json, raw_rows_json, mapping_json, uploaded_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [uploadId, filename, rows.length, mode, target, JSON.stringify(headers), JSON.stringify(rows), JSON.stringify(mapping || {}), userId || '']);
  const results = { inserted: 0, skipped: 0, errors: [] };
  tx(() => {
    for (const row of rows) {
      try {
        const r = applyRow(row);
        if (r === 'skipped') results.skipped++; else results.inserted++;
      } catch (e) { results.errors.push({ row, error: e.message }); }
    }
  });
  return { uploadId, ...results };
}
```

- [ ] **Step 2：实现 excel.js（上传→解析→返回表头与预览，不写库）**

```js
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { parseExcel } from '../services/excel-import.js';

export default async function excelRoutes(fastify) {
  fastify.post('/api/excel/preview', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    const rows = parseExcel(await file.toBuffer());
    return { headers: rows.length ? Object.keys(rows[0]) : [], preview: rows.slice(0, 5), total: rows.length };
  });
}
```

- [ ] **Step 3：Commit**

```bash
git add server/src/services/excel-import.js server/src/routes/excel.js
git commit -m "feat(phase0): Excel解析预览+通用导入骨架(tx事务)"
```

---

## Task 11：打印代理通道（✅拷 brc 适配）

**Files:**
- Create: `server/src/routes/print.js`（✅拷 brc 改）

- [ ] **Step 1：拷 print.js 并改三处**

复制 brc `server/src/routes/print.js` → 同名：
1. 保留 `checkPrintAgentToken` 不变。
2. `printRoutes` 保留 `/api/print`、`/api/print/update`、`/api/print/queue`、`/api/print/status/:jobId`；**删除** `/api/print` 里向 `subculture_event` 写记录的循环（brc 种质专有，阶段 0 无此表）；保留 `writeAudit` 打印审计。
3. **新增导出** `registerPrintAgentWs(fastify)`（从 brc index.js 搬来的 WS 端点）：

```js
export function registerPrintAgentWs(fastify) {
  fastify.get('/ws/print-agent', { websocket: true }, (socket, req) => {
    let token = '';
    try { token = new URL(req.url, 'http://localhost').searchParams.get('token') || ''; } catch {}
    if (!checkPrintAgentToken(token).ok) { try { socket.close(4001, 'unauthorized'); } catch {} return; }
    fastify.printAgent = socket;
    socket.on('message', (data) => {
      try { const msg = JSON.parse(data.toString()); if (msg.type === 'register') socket.printers = msg.printers || []; } catch {}
    });
    socket.on('close', () => { fastify.printAgent = null; });
  });
}
```

- [ ] **Step 2：Commit**

```bash
git add server/src/routes/print.js
git commit -m "feat(phase0): 打印路由+代理WS通道(拷brc适配,去种质逻辑)"
```

---

## Task 12：Fastify 全量组装 + 健康检查 + 种子管理员

**Files:**
- Create: `server/src/routes/health.js`
- Create: `server/src/index.js`

- [ ] **Step 1：写 health.js**

```js
export default async function healthRoutes(fastify) {
  fastify.get('/api/health', async () => ({ ok: true, name: 'cccap-plb', time: new Date().toISOString() }));
}
```

- [ ] **Step 2：写 index.js（所有路由已建好，这里全量组装）**

```js
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'url';
import { initDb, backupDb, get, run } from './db/connection.js';
import { runMigrations } from './db/schema.js';
import { getSettingBool, getSettingInt } from './db/settings.js';
import authRoutes from './routes/auth.js';
import healthRoutes from './routes/health.js';
import dictRoutes from './routes/dict.js';
import messagesRoutes from './routes/messages.js';
import dbadminRoutes from './routes/dbadmin.js';
import uploadRoutes from './routes/uploads.js';
import excelRoutes from './routes/excel.js';
import printRoutes, { registerPrintAgentWs } from './routes/print.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PLB_PORT || '7801');

function seedAdmin() {
  const c = get('SELECT COUNT(*) c FROM user');
  if (c && c.c > 0) return;
  run('INSERT INTO user (id, username, password_hash, role, display_name) VALUES (?,?,?,?,?)',
    [crypto.randomUUID(), 'admin', bcrypt.hashSync('admin123', 10), 'admin', '管理员']);
  console.warn('[seed] 已创建初始管理员 admin / admin123，请登录后立即修改密码');
}

function startAutoBackup() {
  let last = Date.now();
  setInterval(() => {
    try {
      if (!getSettingBool('backup.enabled', true)) return;
      const hours = Math.max(1, getSettingInt('backup.interval_hours', 24));
      if (Date.now() - last < hours * 3600000) return;
      last = Date.now();
      const dir = path.join(__dirname, '../data/backups');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const file = `plb-backup-${Date.now()}.db`;
      backupDb(path.join(dir, file));
      const keep = Math.max(1, getSettingInt('backup.retention_days', 30));
      const cutoff = Date.now() - keep * 86400000;
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.db') && fs.statSync(path.join(dir, f)).mtimeMs < cutoff) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
      }
      console.log(`[auto-backup] ${file}`);
    } catch (e) { console.error('[auto-backup]', e.message); }
  }, 60000);
}

export async function buildApp() {
  const fastify = Fastify({ logger: { level: process.env.PLB_LOG_LEVEL || 'info' } });
  fastify.setErrorHandler((err, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) request.log.error({ err, url: request.url }, 'unhandled error');
    return reply.status(status).send({ error: status >= 500 ? '服务器内部错误，请稍后重试' : (err.message || '请求错误') });
  });
  await fastify.register(cors, { origin: true, credentials: true });
  await fastify.register(multipart, { limits: { fileSize: Math.max(1, getSettingInt('upload.max_mb', 30)) * 1024 * 1024 } });
  await fastify.register(websocket);
  registerPrintAgentWs(fastify);

  await fastify.register(authRoutes);
  await fastify.register(healthRoutes);
  await fastify.register(dictRoutes);
  await fastify.register(messagesRoutes);
  await fastify.register(dbadminRoutes);
  await fastify.register(uploadRoutes);
  await fastify.register(excelRoutes);
  await fastify.register(printRoutes);
  return fastify;
}

async function main() {
  initDb();
  runMigrations();
  seedAdmin();
  startAutoBackup();
  const app = await buildApp();
  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`CCCAP-PLB server: http://localhost:${PORT}  (LAN: http://<ip>:${PORT})`);
}
if (process.argv[1] && process.argv[1].endsWith('index.js')) main();
```

- [ ] **Step 3：全量自检（临时库注入 /api/health）**

Run: `cd C:/Users/Lenovo/cccap-plb/server && node -e "import('os').then(async os=>{const path=await import('path');process.env.PLB_DB_PATH=path.join(os.tmpdir(),'plb-smoke-'+Date.now()+'.db');process.env.JWT_SECRET='t';const c=await import('./src/db/connection.js');c.initDb();const s=await import('./src/db/schema.js');s.runMigrations();const m=await import('./src/index.js');const a=await m.buildApp();const h=await a.inject({url:'/api/health'});console.log('health',h.statusCode,h.body);})"`
Expected: `health 200 {"ok":true,"name":"cccap-plb",...}`

- [ ] **Step 4：跑全部测试** — `node --test test/`，Expected 全绿。

- [ ] **Step 5：Commit**

```bash
git add server/src/index.js server/src/routes/health.js
git commit -m "feat(phase0): Fastify全量组装+健康检查+种子管理员+自动备份"
```

---

## Task 13：前端脚手架（Vite + React + TS）

**Files:**
- Create: `client/`（Vite react-ts）
- Create: `client/vite.config.ts`、`client/src/api.ts`

- [ ] **Step 1：用 Vite 建 React-TS 项目**

Run: `cd C:/Users/Lenovo/cccap-plb && npm create vite@latest client -- --template react-ts`
Expected: 生成 client 脚手架。

- [ ] **Step 2：配 vite 代理**（`client/vite.config.ts`）

```ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': 'http://localhost:7801', '/ws': { target: 'ws://localhost:7801', ws: true } } },
});
```

- [ ] **Step 3：写 `client/src/api.ts`**

```ts
const TOKEN_KEY = 'plb_token';
export function getToken() { return localStorage.getItem(TOKEN_KEY) || ''; }
export function setToken(t: string) { localStorage.setItem(TOKEN_KEY, t); }
export function clearToken() { localStorage.removeItem(TOKEN_KEY); }

export async function api<T = any>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}), ...(opts.headers || {}) },
  });
  if (res.status === 401) { clearToken(); location.hash = '#/login'; throw new Error('未登录'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
  return data;
}
```

- [ ] **Step 4：安装依赖** — `cd C:/Users/Lenovo/cccap-plb/client && npm install`

- [ ] **Step 5：Commit**

```bash
git add client/
git commit -m "feat(phase0): 前端Vite+React+TS脚手架+api客户端"
```

---

## Task 14：登录页 + 路由壳

**Files:**
- Create: `client/src/main.tsx` `client/src/App.tsx` `client/src/pages/Login.tsx` `client/src/pages/Dashboard.tsx`

- [ ] **Step 1：Login.tsx**

```tsx
import { useState } from 'react';
import { api, setToken } from '../api';

export default function Login({ onOk }: { onOk: (u: any) => void }) {
  const [username, setUsername] = useState(''); const [password, setPassword] = useState(''); const [err, setErr] = useState('');
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setErr('');
    try { const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }); setToken(r.token); onOk(r.user); }
    catch (e: any) { setErr(e.message); }
  }
  return (
    <div style={{ maxWidth: 360, margin: '10vh auto', fontFamily: 'sans-serif' }}>
      <h2>CCCAP 晚疫病菌管理平台</h2>
      <form onSubmit={submit}>
        <input placeholder="用户名" value={username} onChange={e => setUsername(e.target.value)} style={{ width: '100%', padding: 8, margin: '6px 0' }} />
        <input placeholder="密码" type="password" value={password} onChange={e => setPassword(e.target.value)} style={{ width: '100%', padding: 8, margin: '6px 0' }} />
        {err && <div style={{ color: 'red', fontSize: 13 }}>{err}</div>}
        <button type="submit" style={{ width: '100%', padding: 10, marginTop: 8 }}>登录</button>
      </form>
    </div>
  );
}
```

- [ ] **Step 2：App.tsx（hash 路由 + 登录守卫 + 导航壳）**

```tsx
import { useEffect, useState } from 'react';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Dict from './pages/Dict';
import { api, getToken, clearToken } from './api';

export default function App() {
  const [user, setUser] = useState<any>(null); const [loading, setLoading] = useState(true);
  const [route, setRoute] = useState(location.hash || '#/dashboard');
  useEffect(() => { const h = () => setRoute(location.hash || '#/dashboard'); addEventListener('hashchange', h); return () => removeEventListener('hashchange', h); }, []);
  useEffect(() => { (async () => { if (!getToken()) { setLoading(false); return; } try { const r = await api('/api/auth/me'); setUser(r.user); } catch {} setLoading(false); })(); }, []);
  if (loading) return <div style={{ padding: 40 }}>加载中…</div>;
  if (!user) return <Login onOk={setUser} />;
  const nav = [['#/dashboard', '工作台'], ['#/dict', '字典管理']];
  return (
    <div style={{ fontFamily: 'sans-serif' }}>
      <header style={{ display: 'flex', gap: 16, padding: '10px 16px', borderBottom: '1px solid #ddd', alignItems: 'center' }}>
        <b>CCCAP 晚疫病菌管理平台</b>
        {nav.map(([h, t]) => <a key={h} href={h} style={{ color: route === h ? '#1976d2' : '#333' }}>{t}</a>)}
        <span style={{ marginLeft: 'auto' }}>{user.display_name}（{user.role}）</span>
        <button onClick={() => { clearToken(); setUser(null); }}>退出</button>
      </header>
      <main style={{ padding: 16 }}>
        {route === '#/dict' ? <Dict /> : <Dashboard />}
      </main>
    </div>
  );
}
```

- [ ] **Step 3：Dashboard.tsx（占位）**

```tsx
export default function Dashboard() {
  return <div><h3>工作台</h3><p>阶段 0 骨架：到期提醒/统计卡片将在阶段 1–3 加入。</p></div>;
}
```

- [ ] **Step 4：main.tsx**

```tsx
import { createRoot } from 'react-dom/client';
import App from './App';
createRoot(document.getElementById('root')!).render(<App />);
```

- [ ] **Step 5：Commit**

```bash
git add client/src/
git commit -m "feat(phase0): 登录页+路由壳+导航"
```

---

## Task 15：字典管理页（验证全栈 CRUD）

**Files:**
- Create: `client/src/pages/Dict.tsx`

- [ ] **Step 1：Dict.tsx**

```tsx
import { useEffect, useState } from 'react';
import { api } from '../api';

export default function Dict() {
  const [groups, setGroups] = useState<string[]>([]); const [group, setGroup] = useState('country');
  const [items, setItems] = useState<any[]>([]); const [code, setCode] = useState(''); const [zh, setZh] = useState('');
  async function load() {
    const g = await api('/api/dict/groups'); setGroups(g.groups);
    const r = await api(`/api/dict?group=${group}`); setItems(r.items);
  }
  useEffect(() => { load(); }, [group]);
  async function add() { if (!code) return; await api('/api/dict', { method: 'POST', body: JSON.stringify({ group_code: group, code, title_zh: zh || code }) }); setCode(''); setZh(''); load(); }
  async function del(id: string) { await api(`/api/dict/${id}`, { method: 'DELETE' }); load(); }
  return (
    <div>
      <h3>字典管理</h3>
      <select value={group} onChange={e => setGroup(e.target.value)}>{groups.map(g => <option key={g} value={g}>{g}</option>)}</select>
      <div style={{ margin: '10px 0' }}>
        <input placeholder="代码" value={code} onChange={e => setCode(e.target.value)} />
        <input placeholder="中文名" value={zh} onChange={e => setZh(e.target.value)} />
        <button onClick={add}>新增</button>
      </div>
      <table border={1} cellPadding={6}>
        <thead><tr><th>代码</th><th>中文名</th><th></th></tr></thead>
        <tbody>{items.map(i => <tr key={i.id}><td>{i.code}</td><td>{i.title_zh}</td><td><button onClick={() => del(i.id)}>删</button></td></tr>)}</tbody>
      </table>
    </div>
  );
}
```

- [ ] **Step 2：浏览器实测黄金路径**

Run: 终端① `cd server && npm run dev`；终端② `cd client && npm run dev`。浏览器开 `http://localhost:5173` → admin/admin123 登录 → 进「字典管理」→ 切换分组、增删一条。
Expected: 登录成功、字典列表显示、增删生效。

- [ ] **Step 3：Commit**

```bash
git add client/src/pages/Dict.tsx
git commit -m "feat(phase0): 字典管理页(全栈CRUD打通)"
```

---

## Task 16：打印代理（✅拷 brc 适配）

**Files:**
- Create: `print-agent/package.json` `print-agent/main.js`（拷 brc）

- [ ] **Step 1：拷并适配**

复制 brc `print-agent/main.js`、`print-agent/package.json` → 同名，改动：
1. `SERVER_URL` 默认 `http://localhost:7801`；WS 路径保持 `/ws/print-agent`，并带 token：`... + '/ws/print-agent?token=' + (process.env.PLB_AGENT_TOKEN || '')`。
2. 删除动态 `import('node-fetch')`；改用全局 `fetch` 调 `/api/print/update`，请求头带 `Authorization: Bearer <PLB_AGENT_TOKEN>`。
3. `package.json` 的 name/productName 改 `cccap-plb-print-agent`。

- [ ] **Step 2：联调（需真打印机时）**：在接打印机电脑上 `set PLB_AGENT_TOKEN=<print.agent_token>` 后 `npm start`，server 日志应显示 "Print agent registered"。

- [ ] **Step 3：Commit**

```bash
git add print-agent/
git commit -m "feat(phase0): 打印代理(拷brc适配,token鉴权,全局fetch)"
```

---

## 阶段 0 验收清单
- [ ] `cd server && node --test test/` 全绿（connection/auth/dict）
- [ ] 浏览器登录 → 字典 CRUD 全栈打通
- [ ] `/api/health` 200；`POST /api/dbadmin/backup` 生成 `.db` 快照
- [ ] print-agent 带 token 连上 WS，server 日志显示 registered
- [ ] `POST /api/excel/preview` 能解析 xlsx 返回表头与预览

## 阶段 0 之后（不在本计划，各自另出计划）
- 阶段 1：FTA 卡全流程（fta_batch/fta_return/fta_card/fta_sample + 五阶段 + 结果导入）
- 阶段 2：晚疫病菌（isolate/tube/storage_node/subculture_event + 到期提醒 + 接种标签）
- 阶段 3：分析统计 + 地图 +（可选）bitable 历史迁移
- 阶段 4：AI 接入（REST 网关 /api/ai/* + mcp-server + SKILL + ai_token 管理页）
