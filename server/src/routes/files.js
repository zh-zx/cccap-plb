import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly, canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { getSettingInt } from '../db/settings.js';
import { resolveEntryPath, walkSnapshot, readCloudFlags, launcher, inferCategory } from '../services/files.js';
import { isDangerousExt, sanitizeUploadExt, readPartWithLimit } from '../lib/upload-safety.js';

// 文件库（C 阶段，link-first）：文件留在硬盘原位置，系统只存索引。
// 读=登录；登记/编辑/打开/检查失效=canEdit；库根管理与批量扫描=adminOnly（批量导入惯例）。
// 「打开原位置」用 execFile 参数数组（绝不经 cmd.exe 解释命令行），仅限服务器本机回环请求且禁止直接执行可执行/脚本文件。

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, '../..');
const DATA_DIR = path.resolve(__dirname, '../../data');
const UPLOAD_FILES_DIR = path.join(DATA_DIR, 'uploads/files');

const TEXT_EXTS = new Set(['md', 'txt', 'json', 'csv', 'log']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);
const OFFICE_EXTS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);
const MIME_BY_EXT = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8', csv: 'text/csv; charset=utf-8', log: 'text/plain; charset=utf-8',
};

const ENTRY_JOIN = `SELECT e.*, r.name AS root_name, r.path AS root_path
  FROM file_entry e LEFT JOIN file_root r ON r.id = e.root_id`;

const loadEntry = (id) => get(`${ENTRY_JOIN} WHERE e.id = ?`, [id]);

function isLoopbackIp(ip) {
  const s = String(ip || '').trim();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function realOrResolved(p) {
  const abs = path.resolve(p);
  try { return fs.realpathSync(abs); } catch { return abs; }
}

// 禁止把服务端代码目录、数据目录或当前数据库目录（及其父级）配置为文件库根，防止通过文件库读取数据库/密钥。
function isProtectedRoot(candidateAbs) {
  const cand = realOrResolved(candidateAbs);
  const protectedDirs = [realOrResolved(SERVER_DIR), realOrResolved(DATA_DIR)];
  if (process.env.PLB_DATA_DIR) protectedDirs.push(realOrResolved(process.env.PLB_DATA_DIR));
  if (process.env.PLB_DB_PATH) protectedDirs.push(realOrResolved(path.dirname(process.env.PLB_DB_PATH)));
  for (const dir of protectedDirs) {
    if (!dir) continue;
    if (cand === dir || cand.startsWith(dir + path.sep) || dir.startsWith(cand + path.sep)) {
      return true;
    }
  }
  return false;
}

// 上传副本路径（upload_path 是系统生成的 UUID 文件名，仍做越界复核防脏数据）
function safeUploadPath(stored) {
  if (!stored) { const e = new Error('该记录没有上传副本'); e.statusCode = 410; throw e; }
  const base = path.resolve(UPLOAD_FILES_DIR);
  const full = path.resolve(base, String(stored));
  if (full !== base && !full.startsWith(base + path.sep)) {
    const e = new Error('非法副本路径'); e.statusCode = 410; throw e;
  }
  return full;
}

// 统一取文件物理路径：link → resolveEntryPath（穿越/越界 400）；upload → uploads/files 下的副本。
function entryFull(entry) {
  if (entry.storage === 'upload') return safeUploadPath(entry.upload_path);
  if (!entry.root_path) { const e = new Error('库根目录不存在或已删除'); e.statusCode = 410; throw e; }
  return resolveEntryPath(entry.root_path, entry.rel_path).full;
}

const markMissing = (id) => run("UPDATE file_entry SET missing=1, missing_at=datetime('now') WHERE id=?", [id]);
const markRestored = (id) => run('UPDATE file_entry SET missing=0, missing_at=NULL WHERE id=?', [id]);

function accessFail(reply, entry, e) {
  if (entry.storage === 'link' && entry.missing !== 1) markMissing(entry.id);
  return reply.status(410).send({ kind: 'external', reason: 'missing', error: '文件已失效：原位置找不到（可能被移动、删除或未同步）。可在编辑里修复路径，或「检查失效」批量刷新。' });
}

// Content-Disposition：ASCII 兜底 + RFC5987 filename*（中文文件名跨浏览器正确）
function contentDisposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(String(name)).replace(/'/g, '%27')}`;
}

export default async function fileRoutes(fastify) {
  // ---- 库根目录（admin 维护，全员可读） ----
  fastify.get('/api/files/roots', { preHandler: [authMiddleware] }, async () => {
    return all(`SELECT r.*, (SELECT COUNT(*) FROM file_entry e WHERE e.root_id = r.id) AS entry_count
      FROM file_root r ORDER BY r.name`);
  });

  fastify.post('/api/files/roots', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const b = req.body || {};
    if (!String(b.name || '').trim()) return reply.status(400).send({ error: '名称不能为空' });
    const rawPath = String(b.path || '').trim();
    if (!rawPath || !path.isAbsolute(rawPath)) {
      return reply.status(400).send({ error: '必须是绝对路径（如 D:\\LabFiles\\Protocols）' });
    }
    const p = path.resolve(rawPath);
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return reply.status(400).send({ error: '目录不存在，请先在服务器这台电脑上确认路径' });
    if (isProtectedRoot(p)) return reply.status(400).send({ error: '禁止将系统程序或数据库目录配置为库根' });
    if (get('SELECT id FROM file_root WHERE path = ?', [p])) return reply.status(400).send({ error: '该目录已配置为库根' });
    const id = crypto.randomUUID();
    run('INSERT INTO file_root (id, name, path, note) VALUES (?,?,?,?)',
      [id, String(b.name).trim(), p, b.note || null]);
    writeAudit({ table: 'file_root', recordId: id, action: 'CREATE', after: { name: b.name, path: p }, req });
    return { id };
  });

  fastify.patch('/api/files/roots/:id', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT * FROM file_root WHERE id = ?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '库根不存在' });
    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name || '').trim() : cur.name;
    if (!name) return reply.status(400).send({ error: '名称不能为空' });
    let p = cur.path;
    if (b.path !== undefined && String(b.path).trim()) {
      const rawPath = String(b.path).trim();
      if (!path.isAbsolute(rawPath)) return reply.status(400).send({ error: '必须是绝对路径' });
      const resolved = path.resolve(rawPath);
      if (resolved !== cur.path) {
        p = resolved;
        if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return reply.status(400).send({ error: '目录不存在，请先在服务器这台电脑上确认路径' });
        if (isProtectedRoot(p)) return reply.status(400).send({ error: '禁止将系统程序或数据库目录配置为库根' });
        const other = get('SELECT id FROM file_root WHERE path = ? AND id <> ?', [p, cur.id]);
        if (other) return reply.status(400).send({ error: '该目录已配置为库根' });
      }
    }
    const note = b.note !== undefined ? (String(b.note || '') || null) : cur.note;
    run('UPDATE file_root SET name=?, path=?, note=? WHERE id=?', [name, p, note, cur.id]);
    // 改路径即整批重映射：文件若已在新位置，missing 标记由「检查失效」批量刷新（不在此逐个 stat）
    writeAudit({ table: 'file_root', recordId: cur.id, action: 'UPDATE', before: { path: cur.path }, after: { path: p }, req });
    return { success: true };
  });

  fastify.delete('/api/files/roots/:id', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT id, name FROM file_root WHERE id = ?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '库根不存在' });
    // 删根不删文件记录：索引转 missing，之后可 PATCH 换根找回（规格 §3.3）
    run("UPDATE file_entry SET missing=1, missing_at=datetime('now') WHERE root_id = ? AND missing = 0", [cur.id]);
    run('DELETE FROM file_root WHERE id = ?', [cur.id]);
    writeAudit({ table: 'file_root', recordId: cur.id, action: 'DELETE', before: { name: cur.name }, req });
    return { success: true };
  });

  // ---- 文件索引列表 ----
  fastify.get('/api/files', { preHandler: [authMiddleware] }, async (req) => {
    const { q, category, root_id, status, storage } = req.query || {};
    const page = Math.max(1, parseInt(req.query?.page, 10) || 1);
    const size = Math.min(200, Math.max(1, parseInt(req.query?.size, 10) || 50));
    const cond = [], params = [];
    if (q) {
      cond.push('(e.name LIKE ? OR e.rel_path LIKE ? OR e.note LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }
    if (category) { cond.push('e.category = ?'); params.push(category); }
    if (root_id) { cond.push('e.root_id = ?'); params.push(root_id); }
    if (storage) { cond.push('e.storage = ?'); params.push(storage); }
    if (status === 'missing') cond.push('e.missing = 1');
    else if (status === 'cloud') cond.push('e.missing = 0 AND e.cloud = 1');
    else if (status === 'ok') cond.push('e.missing = 0 AND e.cloud = 0');
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    return {
      total: get(`SELECT COUNT(*) c FROM file_entry e ${where}`, params).c,
      rows: all(`${ENTRY_JOIN} ${where} ORDER BY e.created_at DESC LIMIT ? OFFSET ?`,
        [...params, size, (page - 1) * size]),
    };
  });

  // ---- 登记：link（JSON）或 upload（multipart）----
  fastify.post('/api/files', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('multipart/form-data')) return registerUpload(req, reply);
    return registerLink(req, reply);
  });

  async function registerLink(req, reply) {
    const b = req.body || {};
    const root = b.root_id ? get('SELECT * FROM file_root WHERE id = ?', [b.root_id]) : null;
    if (!root) return reply.status(400).send({ error: '请选择库根目录' });
    let full, rel;
    try { ({ full, rel } = resolveEntryPath(root.path, b.rel_path)); } catch (e) { return reply.status(e.statusCode || 400).send({ error: e.message }); }
    if (!fs.existsSync(full)) return reply.status(400).send({ error: '文件不存在，请核对路径（已移动的文件请填新路径）' });
    const st = fs.statSync(full);
    if (!st.isFile()) return reply.status(400).send({ error: '该路径是一个文件夹，只能登记文件' });
    if (get("SELECT id FROM file_entry WHERE root_id = ? AND rel_path = ? AND storage = 'link'", [root.id, rel])) {
      return reply.status(400).send({ error: '该文件已登记过' });
    }
    const id = crypto.randomUUID();
    const [cloud] = await readCloudFlags([full]);
    const name = path.basename(rel);
    const ext = path.extname(name).slice(1).toLowerCase();
    run(`INSERT INTO file_entry (id, root_id, rel_path, name, ext, size, mtime, category, note, storage, cloud, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, root.id, rel, name, ext || null, st.size, st.mtime.toISOString(),
        b.category || null, b.note || null, 'link', cloud ? 1 : 0, req.user.id]);
    writeAudit({ table: 'file_entry', recordId: id, action: 'CREATE', after: { name, rel_path: rel, storage: 'link' }, req });
    return { id };
  }

  async function registerUpload(req, reply) {
    const part = await req.file();
    if (!part) return reply.status(400).send({ error: '没有文件' });
    let safeExt;
    try {
      safeExt = sanitizeUploadExt(part.filename || '');
    } catch (e) {
      part.file.resume();
      return reply.status(e.statusCode || 400).send({ error: e.message });
    }
    const maxMb = Math.max(1, getSettingInt('upload.max_mb', 30));
    let buf;
    try {
      buf = await readPartWithLimit(part, maxMb * 1024 * 1024);
    } catch (e) {
      if (e.code === 'FILE_TOO_LARGE') {
        return reply.status(413).send({ error: `文件超过上限 ${maxMb} MB（可在「系统设置 → 基本」调大）` });
      }
      return reply.status(413).send({ error: '文件过大，读取失败' });
    }
    fs.mkdirSync(UPLOAD_FILES_DIR, { recursive: true });
    const stored = crypto.randomUUID() + safeExt;
    fs.writeFileSync(path.join(UPLOAD_FILES_DIR, stored), buf);
    const id = crypto.randomUUID();
    const original = path.basename(part.filename || stored);
    const ext = safeExt ? safeExt.slice(1) : '';
    // part.fields 的值是 { type:'field', value:'...' } 包装对象（@fastify/multipart），取 .value
    const field = (k) => {
      const v = part.fields?.[k];
      const s = v && typeof v === 'object' && 'value' in v ? v.value : v;
      return s === undefined || s === null || String(s) === '' ? null : String(s);
    };
    const category = field('category');
    const note = field('note');
    // 上传模式独立于库根：root_id 空、rel_path 存原始文件名仅用于展示与搜索
    run(`INSERT INTO file_entry (id, root_id, rel_path, name, ext, size, mtime, category, note, storage, upload_path, cloud, created_by)
      VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, original, original, ext || null, buf.length, new Date().toISOString(),
        category, note, 'upload', stored, 0, req.user.id]);
    writeAudit({ table: 'file_entry', recordId: id, action: 'CREATE', after: { name: original, storage: 'upload', size: buf.length }, req });
    return { id, name: original, size: buf.length };
  }

  // ---- 编辑 / 删除 ----
  fastify.patch('/api/files/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = loadEntry(req.params.id);
    if (!cur) return reply.status(404).send({ error: '文件记录不存在' });
    const b = req.body || {};
    const category = b.category !== undefined ? (String(b.category || '') || null) : cur.category;
    const note = b.note !== undefined ? (String(b.note || '') || null) : cur.note;
    if (cur.storage === 'upload' && (b.root_id !== undefined || b.rel_path !== undefined)) {
      return reply.status(400).send({ error: '上传记录不支持换根/改路径（系统副本的位置由系统管理；如需登记原位置文件请删除后重新链接登记）' });
    }
    // 换根 / 修路径：必须一起通过 存在性 + 去重 + 路径安全 三道校验，成功后刷新元数据并清 missing
    const rootRequested = b.root_id !== undefined && b.root_id !== cur.root_id;
    const newRoot = rootRequested ? get('SELECT * FROM file_root WHERE id = ?', [b.root_id]) : null;
    if (rootRequested && !newRoot) return reply.status(400).send({ error: '目标库根不存在' });
    const rootChanged = !!newRoot;
    const targetRootId = rootChanged ? newRoot.id : cur.root_id;
    const targetRootPath = rootChanged ? newRoot.path : (cur.root_path || '');
    let relChanged = false;
    if (b.rel_path !== undefined) {
      try { relChanged = resolveEntryPath(targetRootPath, b.rel_path).rel !== cur.rel_path; }
      catch { relChanged = true; } // 非法路径：进入下方校验块给出 400
    }
    let metaPatch = null;
    if (rootChanged || relChanged) {
      let full, rel;
      try { ({ full, rel } = resolveEntryPath(targetRootPath, b.rel_path !== undefined ? b.rel_path : cur.rel_path)); }
      catch (e) { return reply.status(e.statusCode || 400).send({ error: e.message }); }
      if (get("SELECT id FROM file_entry WHERE root_id = ? AND rel_path = ? AND storage = 'link' AND id <> ?", [targetRootId, rel, cur.id])) {
        return reply.status(400).send({ error: '该文件在目标位置已登记过' });
      }
      let st;
      try { st = fs.statSync(full); } catch { return reply.status(400).send({ error: '目标路径不存在，无法换根/修复（请核对后重试）' }); }
      if (!st.isFile()) return reply.status(400).send({ error: '目标路径是一个文件夹，不能指向它' });
      const [cloud] = await readCloudFlags([full]);
      metaPatch = { rel, size: st.size, mtime: st.mtime.toISOString(), cloud: cloud ? 1 : 0 };
    }
    const sets = ['category = ?', 'note = ?', 'updated_at = datetime(\'now\')'];
    const params = [category, note];
    if (rootChanged) { sets.push('root_id = ?'); params.push(newRoot.id); }
    if (metaPatch) {
      sets.push('name = ?', 'ext = ?', 'rel_path = ?', 'size = ?', 'mtime = ?', 'cloud = ?', 'missing = 0', 'missing_at = NULL');
      params.push(path.basename(metaPatch.rel), path.extname(metaPatch.rel).slice(1).toLowerCase() || null, metaPatch.rel, metaPatch.size, metaPatch.mtime, metaPatch.cloud);
    }
    params.push(cur.id);
    run(`UPDATE file_entry SET ${sets.join(', ')} WHERE id = ?`, params);
    writeAudit({ table: 'file_entry', recordId: cur.id, action: 'UPDATE',
      after: { category, note, ...(metaPatch ? { rel_path: metaPatch.rel, root_id: targetRootId } : {}) }, req });
    return { success: true };
  });

  fastify.delete('/api/files/:id', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const cur = loadEntry(req.params.id);
    if (!cur) return reply.status(404).send({ error: '文件记录不存在' });
    // 只删索引记录，绝不动原文件；upload 模式的系统副本随之清理（原文件在 OneDrive/本地的不受影响）
    if (cur.storage === 'upload') {
      try { fs.rmSync(safeUploadPath(cur.upload_path), { force: true }); } catch { /* 副本已不在也不阻断 */ }
    }
    run('DELETE FROM file_entry WHERE id = ?', [cur.id]);
    writeAudit({ table: 'file_entry', recordId: cur.id, action: 'DELETE', before: { name: cur.name, rel_path: cur.rel_path }, req });
    return { success: true };
  });

  // ---- 打开原位置 / 所在文件夹（仅限服务器本机回环请求） ----
  async function openEntry(req, reply, mode) {
    if (!isLoopbackIp(req.ip)) {
      return reply.status(403).send({ error: '「在本机打开」仅限在服务器本机访问时使用' });
    }
    const cur = loadEntry(req.params.id);
    if (!cur) return reply.status(404).send({ error: '文件记录不存在' });
    let full;
    try { full = entryFull(cur); } catch (e) {
      if (cur.storage === 'link' && e.statusCode === 410) { markMissing(cur.id); }
      return reply.status(e.statusCode || 400).send({ error: e.message });
    }
    if (/[\0\r\n]/.test(full)) return reply.status(400).send({ error: '非法文件路径' });
    if (mode === 'file' && (isDangerousExt(cur.ext) || isDangerousExt(full))) {
      return reply.status(403).send({ error: '安全限制：禁止直接执行程序或脚本文件，请用「打开所在文件夹」手动查看' });
    }
    try { fs.accessSync(full); } catch { return accessFail(reply, cur); }
    try {
      if (mode === 'folder') {
        await launcher.run('explorer', ['/select,', full]);
      } else {
        // 经环境变量把路径传给 PowerShell Invoke-Item -LiteralPath，彻底绕开 cmd.exe 元字符解析与通配符展开
        await launcher.run(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:PLB_OPEN_PATH'],
          { env: { ...process.env, PLB_OPEN_PATH: full } },
        );
      }
    } catch (e) {
      return reply.status(500).send({ error: `在本机打开失败：${e.message}` });
    }
    writeAudit({ table: 'file_entry', recordId: cur.id, action: mode === 'folder' ? 'OPEN_FOLDER' : 'OPEN', after: { path: full }, req });
    return { success: true };
  }

  fastify.post('/api/files/:id/open', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => openEntry(req, reply, 'file'));
  fastify.post('/api/files/:id/open-folder', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => openEntry(req, reply, 'folder'));

  // ---- 预览元数据（白名单分 kind：text 内联 / binary 走 download / external 说明卡）----
  fastify.get('/api/files/:id/preview', { preHandler: [authMiddleware] }, async (req, reply) => {
    const cur = loadEntry(req.params.id);
    if (!cur) return reply.status(404).send({ error: '文件记录不存在' });
    let full;
    try { full = entryFull(cur); } catch (e) {
      if (cur.storage === 'link' && e.statusCode === 410) markMissing(cur.id);
      return reply.status(e.statusCode || 400).send({ kind: 'external', reason: 'broken', error: e.message });
    }
    let exists = true;
    try { fs.accessSync(full); } catch { exists = false; }
    if (!exists) return accessFail(reply, cur);
    if (cur.storage === 'link' && cur.missing === 1) markRestored(cur.id); // 自愈：预览时发现文件已回来
    const ext = (cur.ext || '').toLowerCase();
    // 云占位优先于类型判断：读内容会整文件 hydrate，一律先拦
    if (cur.storage === 'link' && cur.cloud === 1) {
      return reply.status(403).send({ kind: 'external', reason: 'cloud',
        error: '云占位文件（OneDrive 未下载到本地）：预览会把整个文件拉回本地。已上传归档的可预览系统副本；这条走链接，请用「打开」按钮（将触发下载）。' });
    }
    if (TEXT_EXTS.has(ext)) {
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) {
        return reply.status(403).send({ kind: 'external', reason: 'large', error: '文件超过 1MB，暂不内联预览，请用「下载」查看。' });
      }
      return { kind: 'text', name: cur.name, ext, content: fs.readFileSync(full, 'utf8') };
    }
    if (IMAGE_EXTS.has(ext) || ext === 'pdf') {
      return { kind: 'binary', name: cur.name, ext, mime: MIME_BY_EXT[ext] || 'application/octet-stream' };
    }
    if (OFFICE_EXTS.has(ext)) {
      return reply.status(403).send({ kind: 'external', reason: 'office',
        error: 'Word/Excel/PPT 不做内容预览（用户裁决）：点「打开原位置」用本机 Office 程序打开。' });
    }
    return reply.status(403).send({ kind: 'external', reason: 'unsupported',
      error: '该类型暂不支持预览，可用「打开原位置」或「下载」。' });
  });

  // ---- 下载（upload 走系统副本不碰原位置；link 流式输出原文件）----
  fastify.get('/api/files/:id/download', { preHandler: [authMiddleware] }, async (req, reply) => {
    const cur = loadEntry(req.params.id);
    if (!cur) return reply.status(404).send({ error: '文件记录不存在' });
    let full;
    try { full = entryFull(cur); } catch (e) {
      if (cur.storage === 'link' && e.statusCode === 410) markMissing(cur.id);
      return reply.status(e.statusCode || 400).send({ error: e.message });
    }
    try { fs.accessSync(full); } catch { return accessFail(reply, cur); }
    if (cur.storage === 'link' && cur.missing === 1) markRestored(cur.id);
    reply.header('Content-Type', MIME_BY_EXT[(cur.ext || '').toLowerCase()] || 'application/octet-stream');
    reply.header('Content-Disposition', contentDisposition(cur.name));
    return reply.send(fs.createReadStream(full));
  });

  // ---- 扫描导入（adminOnly，两阶段：preview 不写库 → confirm 幂等登记）----
  fastify.post('/api/files/scan', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const { root_id, subdir } = req.body || {};
    const root = root_id ? get('SELECT * FROM file_root WHERE id = ?', [root_id]) : null;
    if (!root) return reply.status(404).send({ error: '库根不存在' });
    const rootAbs = path.resolve(root.path);
    let baseAbs = rootAbs;
    let startRel = '';
    const sub = String(subdir || '').trim();
    if (sub && sub !== '.') {
      let r;
      try { r = resolveEntryPath(root.path, sub); } catch (e) { return reply.status(e.statusCode || 400).send({ error: e.message }); }
      if (!fs.existsSync(r.full) || !fs.statSync(r.full).isDirectory()) return reply.status(400).send({ error: '子目录不存在' });
      baseAbs = r.full;
      startRel = r.rel === '.' ? '' : r.rel.replace(/^\.\//, '');
    }
    if (!fs.existsSync(baseAbs)) return reply.status(400).send({ error: '根目录不存在（可能已移动或删除）' });
    const rows = walkSnapshot(baseAbs, startRel);
    // 已登记标记：前端预览列表可区分新文件与已入库文件
    const existing = new Set(all("SELECT rel_path FROM file_entry WHERE root_id = ? AND storage = 'link'", [root.id]).map((r) => r.rel_path));
    for (const r of rows) r.exists = existing.has(r.rel_path);
    // r.rel_path 已经相对库根（含 startRel），需拼到 rootAbs 而非 baseAbs（避免重复拼 subdir）
    const flags = await readCloudFlags(rows.map((r) => path.join(rootAbs, r.rel_path)));
    rows.forEach((r, i) => { r.cloud = flags[i] ? 1 : 0; });
    // 分类推断（规格 §3.3）：目录名优先、扩展名兜底；前端批量设置可覆盖
    const catDict = all("SELECT code, title_zh FROM code_value WHERE group_code = 'file_category' ORDER BY sort_order");
    for (const r of rows) r.inferred_category = inferCategory(r.rel_path, catDict);
    return { total: rows.length, rows };
  });

  fastify.post('/api/files/scan/confirm', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const { root_id, rows } = req.body || {};
    const root = root_id ? get('SELECT * FROM file_root WHERE id = ?', [root_id]) : null;
    if (!root) return reply.status(404).send({ error: '库根不存在' });
    if (!Array.isArray(rows) || !rows.length) return reply.status(400).send({ error: '没有选择要登记的文件' });
    if (rows.length > 5000) return reply.status(400).send({ error: '一次登记过多（上限 5000），请分子目录分批扫描' });
    let added = 0, skipped = 0;
    const pending = [];
    const seenRel = new Set();
    for (const item of rows) {
      const relPath = typeof item === 'string' ? item : item?.rel_path;
      const category = typeof item === 'object' && item?.category ? String(item.category) : null;
      try {
        const { full, rel } = resolveEntryPath(root.path, relPath);
        if (seenRel.has(rel)) { skipped++; continue; }
        if (get("SELECT id FROM file_entry WHERE root_id = ? AND rel_path = ? AND storage = 'link'", [root.id, rel])) { skipped++; continue; }
        const st = fs.statSync(full);
        if (!st.isFile()) { skipped++; continue; }
        seenRel.add(rel);
        pending.push({ rel, full, st, category });
      } catch { skipped++; continue; } // 路径非法 / 文件消失：计入跳过
    }
    const flags = await readCloudFlags(pending.map((p) => p.full));
    tx(({ run: tRun }) => {
      pending.forEach((p, i) => {
        const name = path.basename(p.rel);
        const ext = path.extname(name).slice(1).toLowerCase();
        tRun(`INSERT INTO file_entry (id, root_id, rel_path, name, ext, size, mtime, category, note, storage, cloud, created_by)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [crypto.randomUUID(), root.id, p.rel, name, ext || null, p.st.size, p.st.mtime.toISOString(),
            p.category, null, 'link', flags[i] ? 1 : 0, req.user.id]);
        added++;
      });
    });
    writeAudit({ table: 'file_entry', recordId: root.id, action: 'SCAN_CONFIRM', after: { added, skipped }, req });
    return { added, skipped };
  });

  // ---- 检查失效（canEdit）：批量 fs.access，刷新 missing / size / mtime / cloud ----
  fastify.post('/api/files/check-missing', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const { root_id } = req.body || {};
    const cond = [], params = [];
    if (root_id) { cond.push('root_id = ?'); params.push(root_id); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const entries = all(`SELECT e.*, r.path AS root_path FROM file_entry e LEFT JOIN file_root r ON r.id = e.root_id ${where}`, params);
    let wentMissing = 0, restored = 0;
    const okLink = [];
    for (const e of entries) {
      if (e.storage === 'upload') {
        let ok = true;
        try { fs.accessSync(safeUploadPath(e.upload_path)); } catch { ok = false; }
        if (!ok && e.missing !== 1) { markMissing(e.id); wentMissing++; }
        else if (ok && e.missing === 1) { markRestored(e.id); restored++; }
        continue;
      }
      let full = null;
      try { full = e.root_path ? resolveEntryPath(e.root_path, e.rel_path).full : null; } catch { full = null; }
      if (!full) {
        if (e.missing !== 1) { markMissing(e.id); wentMissing++; }
        continue;
      }
      let ok = true;
      try { fs.accessSync(full); } catch { ok = false; }
      if (!ok) {
        if (e.missing !== 1) { markMissing(e.id); wentMissing++; }
      } else {
        okLink.push({ e, full });
        if (e.missing === 1) { markRestored(e.id); restored++; }
      }
    }
    // 在存文件顺带刷新元数据 + 云占位（一次 PowerShell 批量，不 hydrate）
    const flags = await readCloudFlags(okLink.map((x) => x.full));
    okLink.forEach((x, i) => {
      let st;
      try { st = fs.statSync(x.full); } catch { return; }
      run('UPDATE file_entry SET size=?, mtime=?, cloud=? WHERE id=?',
        [st.size, st.mtime.toISOString(), flags[i] ? 1 : 0, x.e.id]);
    });
    return { checked: entries.length, missing: wentMissing, restored };
  });
}
