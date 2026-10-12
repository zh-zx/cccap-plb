# CCCAP-PLB 阶段 2（晚疫病菌）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。步骤用 `- [ ]` 跟踪。

**Goal:** 落地晚疫病菌资源管理：菌株台账、冻存管与多级保存位置、活化/传代留痕、到期/传代提醒，并可从任意终端发起打印菌株标签（简单模板）。

**Architecture:** 复用阶段0/1后端（Fastify+node:sqlite+JWT+tx+audit+设计系统）。新增 `isolate`/`tube`/`subculture_event` 表（`storage_node` 已在阶段0建，本阶段提供位置树 CRUD）。到期时钟**按菌株**算（最近活化日 + 介质周期月数，水=12月）。前端在 IsolateHub 下做 台账/传代/到期/位置 四页，沿用设计系统。

**Tech Stack:** 同阶段1。

**约定（承阶段0/1）：** 端口7801/前端5173；测试 `npm test`（勿 `node --test test/`）；测试先设 `PLB_DB_PATH` 再 import 路由；提交 `-c user.name="cccap" -c user.email="cccap@local"`；**非实时补录**；含中文的 HTTP 验证用 Python urllib（curl 传中文体在本机坏）。

**关联：** `isolate.source_sample_id`/`fta_sample.isolate_id` 为可空 TEXT（松耦合，无强制 FK）。

---

## 文件结构
```
server/src/db/schema.js            # 改：追加 isolate/tube/subculture_event + 索引
server/src/services/isolate.js     # 新：到期计算/介质周期读取
server/src/routes/locations.js     # 新：storage_node 位置树 CRUD
server/src/routes/isolates.js      # 新：菌株/管/传代/到期
server/src/index.js                # 改：注册 locations + isolates
server/test/isolate.test.js        # 新
client/src/pages/isolate/IsolateHub.tsx     # 新（标签壳）
client/src/pages/isolate/Isolates.tsx        # 新（台账+详情抽屉+打印）
client/src/pages/isolate/Due.tsx             # 新（到期/传代）
client/src/pages/isolate/Locations.tsx       # 新（位置树浏览）
client/src/App.tsx / api.ts / components/ui.tsx  # 小改
```

---

## 后端

### Task C1：数据模型（schema 追加 isolate/tube/subculture_event）

**Files:** Modify `server/src/db/schema.js`

- [ ] **Step 1：** 在 FTA 建表块之后追加：

```js
  db.exec(`
    CREATE TABLE IF NOT EXISTS isolate (
      id TEXT PRIMARY KEY, isolate_no TEXT UNIQUE, isolation_year TEXT, country TEXT, region TEXT,
      host TEXT, source_sample_id TEXT, note TEXT, last_activation_date TEXT,
      created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tube (
      id TEXT PRIMARY KEY, isolate_id TEXT, storage_node_id TEXT, medium TEXT DEFAULT 'water',
      filled_date TEXT, status TEXT DEFAULT '在存', note TEXT, created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (isolate_id) REFERENCES isolate(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS subculture_event (
      id TEXT PRIMARY KEY, isolate_id TEXT, operator TEXT, activation_date TEXT, result TEXT,
      return_date TEXT, new_tube_id TEXT, medium TEXT, note TEXT, created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (isolate_id) REFERENCES isolate(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_isolate_no ON isolate(isolate_no);
    CREATE INDEX IF NOT EXISTS idx_isolate_country ON isolate(country);
    CREATE INDEX IF NOT EXISTS idx_tube_isolate ON tube(isolate_id);
    CREATE INDEX IF NOT EXISTS idx_sc_isolate ON subculture_event(isolate_id);
  `);
```
在 `seedStatus()` 内追加状态字典（幂等）：
```js
  ['成功','未成功'].forEach((s,i)=>ins('subculture_result', s, s, i));
  ['在存','耗完','移出'].forEach((s,i)=>ins('tube_status', s, s, i));
```
- [ ] **Step 2：** 冒烟（临时库 initDb+runMigrations）：`sqlite_master` 含 isolate/tube/subculture_event；`code_value` group subculture_result=2、tube_status=3。用 Python/临时.mjs，跑完删。
- [ ] **Step 3：** `npm test` 仍绿。Commit `feat(phase2): isolate/tube/subculture表+索引+状态字典`

### Task C2：到期计算服务（按菌株 + 介质周期）

**Files:** Create `server/src/services/isolate.js`；Test `server/test/isolate.test.js`

- [ ] **Step 1：** 失败测试：
```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';
import { addMonthsISO, computeDue } from '../src/services/isolate.js';

test('addMonthsISO 与到期计算', () => {
  assert.equal(addMonthsISO('2024-01-15', 12), '2025-01-15');
  assert.equal(addMonthsISO('2024-01-31', 1), '2024-02-29');   // 月末夹取
  const due = computeDue('2024-06-01', 12, '2026-05-01');       // 今天(注入)
  assert.ok(due.due_date.startsWith('2025-06-01'));
  assert.equal(due.overdue, true);
});
```
- [ ] **Step 2：** FAIL。
- [ ] **Step 3：** Create `server/src/services/isolate.js`：
```js
import { get } from '../db/connection.js';

export function addMonthsISO(dateISO, months) {
  const d = new Date(dateISO + (dateISO.length <= 10 ? 'T00:00:00Z' : ''));
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  if (day > dim) d.setUTCDate(dim);
  return d.toISOString().slice(0, 10);
}
// 介质周期(月)，来自 code_value group medium_cycle
export function cycleMonths(medium) {
  const row = get('SELECT title_zh FROM code_value WHERE group_code=? AND code=?', ['medium_cycle', medium || 'water']);
  const n = parseInt(row?.title_zh, 10);
  return Number.isFinite(n) ? n : 12;
}
export function computeDue(lastActivationDate, months, todayISO) {
  const today = todayISO || new Date().toISOString().slice(0, 10);
  if (!lastActivationDate) return { due_date: null, overdue: false, days_left: null };
  const due_date = addMonthsISO(lastActivationDate, months);
  const days = Math.round((new Date(due_date) - new Date(today)) / 86400000);
  return { due_date, overdue: days < 0, due_soon: days >= 0 && days <= 30, days_left: days };
}
```
- [ ] **Step 4：** PASS。Commit `feat(phase2): 到期计算/介质周期服务+测试`

### Task C3：保存位置树（storage_node CRUD）

**Files:** Create `server/src/routes/locations.js`；Test 追加 isolate.test.js；注册到 index.js

- [ ] **Step 1：** 追加测试：建 device→box→slot 三层树，`GET /api/locations/tree` 返回层级，`GET /api/locations?parent=ID` 返回子节点。
```js
test('位置树 device→box→slot', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '培养箱1', meta: { temp: '16-18℃' } } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', name: 'st001', parent_id: dev.id } })).json();
  const slot = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'slot', name: 'A1', parent_id: box.id } })).json();
  const children = (await app.inject({ url: `/api/locations?parent=${box.id}`, headers: H })).json();
  assert.equal(children.rows.length, 1); assert.equal(children.rows[0].id, slot.id);
  const roots = (await app.inject({ url: '/api/locations?root=1', headers: H })).json();
  assert.ok(roots.rows.some(r => r.id === dev.id));
});
```
- [ ] **Step 2：** FAIL。
- [ ] **Step 3：** Create `server/src/routes/locations.js`：
```js
import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
const uuid = () => crypto.randomUUID();

export default async function locationsRoutes(fastify) {
  fastify.get('/api/locations', { preHandler: [authMiddleware] }, async (req) => {
    const { parent, root } = req.query;
    if (root) return { rows: all("SELECT * FROM storage_node WHERE parent_id IS NULL ORDER BY kind, name") };
    if (parent) return { rows: all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY name', [parent]) };
    return { rows: all('SELECT * FROM storage_node ORDER BY name LIMIT 500') };
  });
  fastify.get('/api/locations/:id/path', { preHandler: [authMiddleware] }, async (req) => {
    const parts = []; let cur = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    while (cur) { parts.unshift(cur.name || cur.code); cur = cur.parent_id ? get('SELECT * FROM storage_node WHERE id=?', [cur.parent_id]) : null; }
    return { path: parts.join(' / ') };
  });
  fastify.post('/api/locations', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run('INSERT INTO storage_node (id,parent_id,kind,code,name,meta_json) VALUES (?,?,?,?,?,?)',
      [id, d.parent_id || null, d.kind || 'device', d.code || null, d.name || d.code || '', d.meta ? JSON.stringify(d.meta) : null]);
    return { id };
  });
  fastify.delete('/api/locations/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const kids = get('SELECT COUNT(*) c FROM storage_node WHERE parent_id=?', [req.params.id]).c;
    if (kids) return reply.status(400).send({ error: '请先删除子节点' });
    const used = get('SELECT COUNT(*) c FROM tube WHERE storage_node_id=?', [req.params.id]).c;
    if (used) return reply.status(400).send({ error: '该位置仍有冻存管' });
    run('DELETE FROM storage_node WHERE id=?', [req.params.id]);
    return { success: true };
  });
}
```
- [ ] **Step 4：** 在 index.js 加 `import locationsRoutes` + register。
- [ ] **Step 5：** `node --test test/isolate.test.js` PASS；`npm test` 全绿。Commit `feat(phase2): 保存位置树CRUD+路径+测试`

### Task C4：菌株/管/传代/到期 路由

**Files:** Create `server/src/routes/isolates.js`；Test 追加 isolate.test.js；注册 index.js

- [ ] **Step 1：** 追加集成测试：建菌株→建管→登记传代(产新管、更新last_activation、算到期)→due 列表。
```js
test('菌株台账+传代+到期', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); await f.register(isoRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'PI-001', isolation_year: '2019', country: 'CN', host: 'potato' } })).json();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '培养箱1' } })).json();
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/tubes`, headers: H, payload: { storage_node_id: dev.id, medium: 'water', filled_date: '2024-01-01' } });
  const sc = await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: H, payload: { operator: '郭梅', activation_date: '2025-01-01', result: '成功', medium: 'water', return_date: '2025-02-01', new_tube: { storage_node_id: dev.id, medium: 'water', filled_date: '2025-02-01' } } });
  assert.equal(sc.statusCode, 200);
  const got = (await app.inject({ url: `/api/isolates/${iso.id}`, headers: H })).json();
  assert.equal(got.isolate.last_activation_date, '2025-02-01');
  assert.equal(got.due.due_date, '2026-02-01');            // +12月(水)
  assert.equal(got.due.overdue, false);
  const dueList = (await app.inject({ url: '/api/isolates/due?within=60', headers: H })).json();
  assert.ok(Array.isArray(dueList.rows));
});
```
- [ ] **Step 2：** FAIL。
- [ ] **Step 3：** Create `server/src/routes/isolates.js`：
```js
import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { cycleMonths, computeDue } from '../services/isolate.js';
const uuid = () => crypto.randomUUID();
function like(v){ return `%${String(v??'')}%`; }

export default async function isolatesRoutes(fastify) {
  fastify.get('/api/isolates', { preHandler: [authMiddleware] }, async (req) => {
    const { q, country, limit = 50, offset = 0 } = req.query;
    const conds = [], params = [];
    if (q) { conds.push('(isolate_no LIKE ? OR region LIKE ?)'); params.push(like(q), like(q)); }
    if (country) { conds.push('country=?'); params.push(country); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM isolate ${where} ORDER BY isolate_no LIMIT ? OFFSET ?`, [...params, +limit, +offset]),
      total: get(`SELECT COUNT(*) c FROM isolate ${where}`, params).c };
  });
  fastify.get('/api/isolates/due', { preHandler: [authMiddleware] }, async () => {
    const rows = all('SELECT * FROM isolate').map(r => {
      const cur = get("SELECT medium FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id]);
      const d = computeDue(r.last_activation_date, cycleMonths(cur?.medium));
      return { ...r, due_date: d.due_date, overdue: d.overdue, due_soon: d.due_soon, days_left: d.days_left };
    }).filter(r => r.due_date && (r.overdue || r.due_soon)).sort((a, b) => (a.days_left ?? 0) - (b.days_left ?? 0));
    return { rows };
  });
  fastify.get('/api/isolates/:id', { preHandler: [authMiddleware] }, async (req, reply) => {
    const iso = get('SELECT * FROM isolate WHERE id=?', [req.params.id]);
    if (!iso) return reply.status(404).send({ error: '未找到' });
    const tubes = all('SELECT * FROM tube WHERE isolate_id=? ORDER BY filled_date DESC', [req.params.id]);
    const events = all('SELECT * FROM subculture_event WHERE isolate_id=? ORDER BY activation_date DESC', [req.params.id]);
    const cur = tubes.find(t => t.status === '在存');
    const due = computeDue(iso.last_activation_date, cycleMonths(cur?.medium));
    return { isolate: iso, tubes, events, due };
  });
  fastify.post('/api/isolates', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run('INSERT INTO isolate (id,isolate_no,isolation_year,country,region,host,source_sample_id,note,last_activation_date,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, d.isolate_no, d.isolation_year || null, d.country || null, d.region || null, d.host || null, d.source_sample_id || null, d.note || null, d.last_activation_date || null, req.user.id]);
    return { id };
  });
  fastify.patch('/api/isolates/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const allowed = ['isolation_year','country','region','host','source_sample_id','note','last_activation_date'];
    const body = req.body; const cols = Object.keys(body).filter(k => allowed.includes(k));
    if (cols.length) run(`UPDATE isolate SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    return { isolate: get('SELECT * FROM isolate WHERE id=?', [req.params.id]) };
  });
  fastify.post('/api/isolates/:id/tubes', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = uuid();
    run('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status,note) VALUES (?,?,?,?,?,?,?)',
      [id, req.params.id, d.storage_node_id || null, d.medium || 'water', d.filled_date || null, d.status || '在存', d.note || null]);
    return { id };
  });
  fastify.patch('/api/tubes/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const body = req.body; const cols = Object.keys(body).filter(k => ['storage_node_id','medium','filled_date','status','note'].includes(k));
    if (cols.length) run(`UPDATE tube SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => body[c]), req.params.id]);
    return { success: true };
  });
  fastify.post('/api/isolates/:id/subcultures', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const iid = req.params.id;
    const eid = uuid(); let tubeId = null;
    const clock = d.return_date || d.activation_date;
    tx(() => {
      if (d.new_tube) { tubeId = uuid(); run('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES (?,?,?,?,?,?)',
        [tubeId, iid, d.new_tube.storage_node_id || null, d.new_tube.medium || d.medium || 'water', d.new_tube.filled_date || clock || null, '在存']); }
      run('INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,return_date,new_tube_id,medium,note,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [eid, iid, d.operator || null, d.activation_date || null, d.result || null, d.return_date || null, tubeId, d.medium || null, d.note || null, req.user.id]);
      run('UPDATE isolate SET last_activation_date=? WHERE id=?', [clock, iid]);
    });
    writeAudit({ table: 'subculture_event', recordId: eid, action: 'CREATE', req, after: { isolate_id: iid, activation_date: d.activation_date, result: d.result } });
    return { id: eid, tubeId };
  });
  fastify.get('/api/isolates/:id/events', { preHandler: [authMiddleware] }, async (req) =>
    ({ rows: all('SELECT * FROM subculture_event WHERE isolate_id=? ORDER BY activation_date DESC', [req.params.id]) }));
}
```
- [ ] **Step 4：** index.js 注册 `isolatesRoutes`。`node --test test/isolate.test.js` PASS；`npm test` 全绿。Commit `feat(phase2): 菌株/管/传代/到期 CRUD+测试`

---

## 前端（设计系统）

### Task G1：IsolateHub + 台账页 + 导航
- [ ] `client/src/pages/isolate/IsolateHub.tsx`：标签 菌株台账 | 冻存管与位置 | 活化传代 | 到期提醒（tab 控制子页；先放 菌株台账 + 到期，其余占位）。
- [ ] `client/src/pages/isolate/Isolates.tsx`：搜索 + 分页表（菌株号/分离年份/国别/寄主/来源样品/最近活化/到期pill），行点击→Drawer 展示管列表 + 事件 + 「登记传代」+「打印标签」。新建菌株 Modal（isolate_no/年份/国别/寄主/来源样品号/备注）。
- [ ] `App.tsx`：NAV `#/isolate` 设 `live:true`，路由分派加 `route.startsWith('#/isolate') ? <IsolateHub/> : ...`。
- [ ] `npm run build` + tsc 干净。Commit `feat(phase2): IsolateHub+菌株台账(列表/抽屉/新建)`

### Task G2：传代登记 + 到期页
- [ ] 传代 Modal（操作人/活化日期/结果/介质/转回日期/新管位置[选 location]/备注）→ `POST /api/isolates/:id/subcultures`。
- [ ] `client/src/pages/isolate/Due.tsx`：`GET /api/isolates/due` 列表，逾期 danger pill、临期 warn pill；每行「去传代」。
- [ ] IsolateHub 接 到期 标签。build+tsc。Commit `feat(phase2): 传代登记+到期提醒页`

### Task G3：位置浏览 + 打印标签
- [ ] `client/src/pages/isolate/Locations.tsx`：位置树（device→box→slot 逐级下钻，`GET /api/locations?parent=|root=1`），可新建节点；显示每 slot 的在存管数（可选）。
- [ ] 打印：菌株详情「打印标签」用现有 `POST /api/print`（items=[{id, code}], labelsHtml=按 isolate 生成的简单标签 HTML：菌株号/分离年份/最近活化/条码占位）。无代理时任务仍入库（pending）。
- [ ] IsolateHub 接 位置 标签。build+tsc。Commit `feat(phase2): 位置树浏览+菌株标签打印`

---

## 阶段 2 验收
- [ ] `npm test` 全绿（含位置树、菌株/传代/到期集成测试）
- [ ] Python urllib 端到端：建菌株→建管→传代→`due` 列表按介质周期算到期正确（水=12月）
- [ ] 前端 localhost:5173：菌株台账/传代/到期/位置 四页可用、设计系统一致、到期逾期标红
- [ ] 关联：菌株详情可选填来源 FTA 样品号（松耦合）

## 说明
- 接种标签本阶段给「简单标签」经现有打印通道出；**可视化标签设计器 + ZPL + 多尺寸**留到后续打印专项（设计文档 §19）。
- 到期提醒本阶段提供 `due` 接口 + 列表高亮；**站内消息自动投递**留到阶段4（消息中心增强）。
