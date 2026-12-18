import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly, canEdit, canCreateBox, canPutBackBox, canBatchPutBackBox } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { computeIsolateDue } from '../services/isolate.js';
import { ftaBySlot } from '../services/fta-dna.js';
const uuid = () => crypto.randomUUID();
function safeMeta(s){ try { return JSON.parse(s) || {}; } catch { return {}; } }

// 存储树分域：'isolate'=菌域（默认），'fta_dna'=FTA DNA 域，互不混用。
// 子节点强制继承上级 domain；domain 一经建好不可直接改（PATCH 白名单不含 domain），建错删了重建。
const DOMAINS = ['isolate', 'fta_dna'];
const KINDS = ['device', 'level', 'box', 'slot'];
const MAX_TREE_DEPTH = 16;

// 幂等补齐冻存盒孔位：按 rows×cols 生成 A1.. 名称；已存在的名字跳过；不删除任何孔位（含带管的）。
// 新生成的孔位继承盒的 domain（存量盒 domain 为 NULL 时按菌域处理）。
function ensureSlots(boxId, rows, cols) {
  const existing = new Set(all('SELECT name FROM storage_node WHERE parent_id=?', [boxId]).map(r => r.name));
  const boxDomain = (get('SELECT domain FROM storage_node WHERE id=?', [boxId]) || {}).domain || 'isolate';
  let n = 0;
  const R = Math.min(26, Math.max(0, +rows || 0)), C = Math.min(60, Math.max(0, +cols || 0));
  for (let r = 0; r < R; r++) for (let c = 1; c <= C; c++) {
    const nm = `${String.fromCharCode(65 + r)}${c}`;
    if (existing.has(nm)) continue;
    run('INSERT INTO storage_node (id,parent_id,kind,name,domain) VALUES (?,?,?,?,?)', [uuid(), boxId, 'slot', nm, boxDomain]);
    n++;
  }
  return n;
}
// 判断 candidate 是否为 root 的后代（沿 parent 向上回溯，带环保护防止损坏树造成死循环）。
function isDescendant(root, candidate) {
  const visited = new Set([candidate]);
  let cur = get('SELECT parent_id FROM storage_node WHERE id=?', [candidate]);
  let depth = 0;
  while (cur && cur.parent_id && ++depth <= MAX_TREE_DEPTH) {
    if (cur.parent_id === root) return true;
    if (visited.has(cur.parent_id)) break;
    visited.add(cur.parent_id);
    cur = get('SELECT parent_id FROM storage_node WHERE id=?', [cur.parent_id]);
  }
  return false;
}
// 一个节点下的"占用/总孔位"：box → 其直接 slot 子节点的管；level → 其盒的后代 slot 的管；其它 → 直接子节点。
// F5：占用同时计入 FTA DNA（fta_sample.dna_location_node_id 指向的孔），管占用与 DNA 占用不重复计。
function tileCounts(node) {
  if (node.kind === 'level') {
    const boxIds = all("SELECT id FROM storage_node WHERE parent_id=? AND kind='box'", [node.id]).map(x => x.id);
    if (!boxIds.length) return { occupied: 0, total: 0 };
    const ph = boxIds.map(() => '?').join(',');
    const total = get(`SELECT COUNT(*) c FROM storage_node WHERE parent_id IN (${ph}) AND kind='slot'`, boxIds).c;
    const tubeSlots = all(`SELECT DISTINCT s.id sid FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE t.status='在存' AND s.parent_id IN (${ph})`, boxIds).map(r => r.sid);
    const ftaMap = ftaBySlot(all(`SELECT id FROM storage_node WHERE parent_id IN (${ph}) AND kind='slot'`, boxIds).map(x => x.id));
    const occupied = new Set([...tubeSlots, ...ftaMap.keys()]).size;
    return { occupied, total };
  }
  const total = get('SELECT COUNT(*) c FROM storage_node WHERE parent_id=?', [node.id]).c;
  const tubeSlots = all("SELECT DISTINCT s.id sid FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE t.status='在存' AND s.parent_id=?", [node.id]).map(r => r.sid);
  const ftaMap = ftaBySlot(all("SELECT id FROM storage_node WHERE parent_id=? AND kind='slot'", [node.id]).map(x => x.id));
  const occupied = new Set([...tubeSlots, ...ftaMap.keys()]).size;
  return { occupied, total };
}

export default async function locationsRoutes(fastify) {
  // 树/列表：?domain= 只认白名单值（isolate/fta_dna）；?kind= 支持逗号分隔白名单（如 device,level）避免被 500 孔位挤掉设备/层。
  // operator 角色严格隔离在 isolate（菌域），禁止访问 fta_dna 域节点。
  fastify.get('/api/locations', { preHandler: [authMiddleware] }, async (req, reply) => {
    const { parent, root, domain, kind } = req.query;
    const isOp = req.user.role === 'operator';
    if (isOp && domain === 'fta_dna') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const dom = isOp ? 'isolate' : (DOMAINS.includes(domain) ? domain : null);
    const kinds = kind ? String(kind).split(',').map(s => s.trim()).filter(s => KINDS.includes(s)) : [];
    if (root) {
      const params = [];
      let sql = 'SELECT * FROM storage_node WHERE parent_id IS NULL';
      if (dom) { sql += ' AND domain=?'; params.push(dom); }
      return { rows: all(sql + ' ORDER BY kind, name', params) };
    }
    if (parent) {
      if (isOp) {
        const pNode = get('SELECT domain FROM storage_node WHERE id=?', [parent]);
        if (pNode && (pNode.domain || 'isolate') === 'fta_dna') {
          return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
        }
      }
      return { rows: all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY name', [parent]) };
    }
    const conds = [], params = [];
    if (dom) { conds.push('domain=?'); params.push(dom); }
    if (kinds.length) { conds.push(`kind IN (${kinds.map(() => '?').join(',')})`); params.push(...kinds); }
    const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';
    // v1.30.7：flat 列表补 total/limit/offset（默认仍 500 条上限，兼容既有调用方）；root/parent 分支不变。
    const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 500));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const total = get(`SELECT COUNT(*) c FROM storage_node${where}`, params).c;
    return {
      rows: all(`SELECT * FROM storage_node${where} ORDER BY kind, name LIMIT ? OFFSET ?`, [...params, limit, offset]),
      total, limit, offset,
    };
  });
  fastify.get('/api/locations/:id/path', { preHandler: [authMiddleware] }, async (req, reply) => {
    let cur = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    if (req.user.role === 'operator' && cur && (cur.domain || 'isolate') === 'fta_dna') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const parts = [];
    const visited = new Set();
    let depth = 0;
    while (cur && !visited.has(cur.id) && ++depth <= MAX_TREE_DEPTH) {
      visited.add(cur.id);
      parts.unshift(cur.name || cur.code);
      cur = cur.parent_id ? get('SELECT * FROM storage_node WHERE id=?', [cur.parent_id]) : null;
    }
    return { path: parts.join(' / ') };
  });
  // 顶层设备（根）作为瓦片；?domain= 过滤（节点内子接口 /:id/grid、/:id/path 不需要 domain——节点本身已定位）
  fastify.get('/api/locations/grid', { preHandler: [authMiddleware] }, async (req, reply) => {
    const isOp = req.user.role === 'operator';
    if (isOp && req.query.domain === 'fta_dna') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const dom = isOp ? 'isolate' : (DOMAINS.includes(req.query.domain) ? req.query.domain : null);
    const params = [];
    let sql = 'SELECT * FROM storage_node WHERE parent_id IS NULL';
    if (dom) { sql += ' AND domain=?'; params.push(dom); }
    const devices = all(sql + ' ORDER BY kind, name', params);
    return { node: null, view: 'tiles', childKind: 'device',
      tiles: devices.map(d => ({ id: d.id, kind: d.kind, name: d.name, code: d.code, meta: safeMeta(d.meta_json), domain: d.domain })) };
  });
  // 某个节点的网格：box→孔位格(带占用/逾期)；device/其它→子节点瓦片
  fastify.get('/api/locations/:id/grid', { preHandler: [authMiddleware] }, async (req, reply) => {
    const node = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    if (!node) return reply.status(404).send({ error: '未找到' });
    const isOp = req.user.role === 'operator';
    if (isOp && (node.domain || 'isolate') === 'fta_dna') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    if (node.kind === 'box') {
      const slots = all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY name', [node.id]);
      const slotIds = slots.map(s => s.id);
      // F5：FTA DNA 占用（管占用优先保持原样，DNA 只在没有管的孔上作为占用者返回；operator 绝不暴露 FTA 样品信息）
      const ftaMap = isOp ? new Map() : ftaBySlot(slotIds);
      // 批量查询全盒在存冻存管 + 菌株 + 未解决巡检（3 次 SQL 替代 3×96 次 N+1 查询）
      const tubeBySlot = new Map();
      const isoById = new Map();
      const openInspSet = new Set();
      if (slotIds.length) {
        const ph = slotIds.map(() => '?').join(',');
        const tubes = all(`SELECT * FROM tube WHERE storage_node_id IN (${ph}) AND status='在存' ORDER BY filled_date DESC, created_at DESC`, slotIds);
        for (const t of tubes) if (!tubeBySlot.has(t.storage_node_id)) tubeBySlot.set(t.storage_node_id, t);
        const isoIds = [...new Set([...tubeBySlot.values()].map(t => t.isolate_id).filter(Boolean))];
        if (isoIds.length) {
          const iph = isoIds.map(() => '?').join(',');
          for (const iso of all(`SELECT id,isolate_no,country,last_activation_date,status FROM isolate WHERE id IN (${iph})`, isoIds)) {
            isoById.set(iso.id, iso);
          }
          for (const row of all(`SELECT DISTINCT isolate_id FROM inspection WHERE isolate_id IN (${iph}) AND status='open'`, isoIds)) {
            openInspSet.add(row.isolate_id);
          }
        }
      }
      const cells = slots.map(s => {
        const tube = tubeBySlot.get(s.id) || null;
        let occ = null;
        if (tube) {
          const iso = isoById.get(tube.isolate_id) || null;
          const due = iso ? computeIsolateDue(iso.last_activation_date, tube.medium) : null;
          const abnormal = iso ? openInspSet.has(iso.id) : false;
          occ = { tubeId: tube.id, medium: tube.medium, isolateId: iso?.id || null, isolate_no: iso?.isolate_no || null, country: iso?.country || null, overdue: due?.overdue || false, due_soon: due?.due_soon || false, abnormal };
        } else {
          const fta = ftaMap.get(s.id) || null;
          if (fta) occ = { kind: 'fta_dna', tubeId: null, isolateId: null, isolate_no: null, sampleId: fta.sample_id, sample_no: fta.sample_no, result_status: fta.result_status, country: null, overdue: false, due_soon: false, abnormal: false };
        }
        return { slotId: s.id, name: s.name, code: s.code, occupancy: occ };
      });
      const meta = safeMeta(node.meta_json);
      return { node: { id: node.id, name: node.name, code: node.code, kind: 'box', domain: node.domain }, view: 'cells', rows: meta.rows || null, cols: meta.cols || null, cells };
    }
    const kids = all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY kind, name', [node.id]);
    const tiles = kids.map(k => {
      const { occupied, total } = tileCounts(k);
      return { id: k.id, kind: k.kind, name: k.name, code: k.code, occupied, total, meta: safeMeta(k.meta_json), domain: k.domain };
    });
    const childKind = kids[0]?.kind || null;
    return { node: { id: node.id, name: node.name, kind: node.kind, domain: node.domain }, view: 'tiles', childKind, tiles };
  });
  // 守卫 canCreateBox（v1.30.6）：admin/editor 全量放行；operator 仅放行菌域新建冻存盒（窄特例），
  // 其余 403。层级/跨域/编码唯一等业务校验仍由本处理器把关。
  fastify.post('/api/locations', { preHandler: [authMiddleware, canCreateBox] }, async (req, reply) => {
    const d = req.body || {}; const id = uuid(); const kind = d.kind || 'device';
    if (!KINDS.includes(kind)) return reply.status(400).send({ error: '节点类型只能是 device / level / box / slot' });
    // 分域：白名单校验；未传默认 isolate；有 parent 时强制继承 parent 的 domain（显式传不同值 → 400）
    const requestedDomain = d.domain == null || String(d.domain).trim() === '' ? null : String(d.domain).trim();
    if (requestedDomain && !DOMAINS.includes(requestedDomain)) return reply.status(400).send({ error: '归属域只能是 isolate（菌域）或 fta_dna（FTA DNA 域）' });
    let parentNode = null;
    if (d.parent_id) {
      parentNode = get('SELECT * FROM storage_node WHERE id=?', [d.parent_id]);
      if (!parentNode) return reply.status(400).send({ error: '上级位置不存在' });
    }
    // 层级规则（由外到内：设备 → 层/侧（可选）→ 冻存盒 → 孔位）：
    // 根级只能建设备；层/侧只能挂设备；冻存盒必须挂在设备或层/侧下（不允许与设备平级躺在根级）；
    // 孔位只随盒的行列自动生成，手工建也必须挂在盒下。
    if (kind === 'device' && parentNode) return reply.status(400).send({ error: '设备是顶层位置，不能再挂在其他位置下' });
    if (kind === 'level' && (!parentNode || parentNode.kind !== 'device')) return reply.status(400).send({ error: '层/侧只能建在设备下' });
    if (kind === 'box' && (!parentNode || !['device', 'level'].includes(parentNode.kind))) return reply.status(400).send({ error: '冻存盒必须挂在设备（或设备下的层/侧）里，不能与设备平级' });
    if (kind === 'slot' && (!parentNode || parentNode.kind !== 'box')) return reply.status(400).send({ error: '孔位只能建在冻存盒下' });
    const parentDomain = parentNode ? (parentNode.domain || 'isolate') : null;
    if (parentNode && requestedDomain && requestedDomain !== parentDomain) return reply.status(400).send({ error: '子节点归属域必须与上级一致' });
    const domain = parentNode ? parentDomain : (requestedDomain || 'isolate');
    // v1.30.6：冻存盒的编码（扫盒标签用）在菌域/FTA 域盒内不允许重复，否则扫码定位会歧义；
    // 行列若给出则必须是正整数（行 1–26、列 1–60），避免静默生成 0 个孔位。
    let codeVal = d.code || null;
    let nameVal = d.name || d.code || '';
    let metaVal = d.meta || null;
    if (kind === 'box') {
      codeVal = d.code == null ? null : (String(d.code).trim() || null);
      nameVal = String(d.name == null ? '' : d.name).trim() || codeVal || '';
      if (d.meta && (d.meta.rows != null || d.meta.cols != null)) {
        const rows = Number(d.meta.rows), cols = Number(d.meta.cols);
        if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || rows > 26 || cols < 1 || cols > 60) {
          return reply.status(400).send({ error: '冻存盒行数/列数需为正整数（行 1–26，列 1–60）' });
        }
        metaVal = { ...d.meta, rows, cols };
      }
    }
    // v1.30.7（P2-11）：建盒 + 自动生成孔位 + operator 审计同事务落库；
    // 中途任何一步失败（如孔位写入失败）整笔回滚，不再残留半成品盒/孔位/审计。
    let generated = 0;
    try {
      tx((h) => {
        if (kind === 'box' && codeVal) {
          const dup = h.get("SELECT id, name FROM storage_node WHERE kind='box' AND domain=? AND code IS NOT NULL AND lower(trim(code))=lower(?)", [domain, codeVal]);
          if (dup) {
            const err = new Error(`盒编码「${codeVal}」已被冻存盒「${dup.name || dup.id}」使用，请换一个编码`);
            err.statusCode = 400;
            throw err;
          }
        }
        h.run('INSERT INTO storage_node (id,parent_id,kind,code,name,meta_json,domain) VALUES (?,?,?,?,?,?,?)',
          [id, d.parent_id || null, kind, codeVal, nameVal, metaVal ? JSON.stringify(metaVal) : null, domain]);
        if (kind === 'box' && metaVal && metaVal.rows && metaVal.cols) {   // 建盒带行列 → 自动生成 A1.. 孔位（孔位继承盒的 domain）
          const rows = Math.min(26, +metaVal.rows), cols = Math.min(60, +metaVal.cols);
          for (let r = 0; r < rows; r++) for (let c = 1; c <= cols; c++) {
            h.run('INSERT INTO storage_node (id,parent_id,kind,name,domain) VALUES (?,?,?,?,?)', [uuid(), id, 'slot', `${String.fromCharCode(65 + r)}${c}`, domain]);
            generated++;
          }
        }
        if (req.user?.role === 'operator') {
          writeAudit({
            table: 'storage_node', recordId: id, action: 'CREATE', req, handle: h,
            after: { kind, name: nameVal, code: codeVal, parent_id: d.parent_id || null, domain, rows: metaVal?.rows ?? null, cols: metaVal?.cols ?? null, generated },
          });
        }
      });
    } catch (e) {
      if (e && e.statusCode === 400) return reply.status(400).send({ error: e.message });
      throw e;
    }
    return { id, generated, domain };
  });
  // 更新节点：名称/编码/元数据/父节点（移动）；盒改行列或显式 generate_slots 时幂等补齐孔位。
  // 守卫 canPutBackBox：admin/editor 全量放行（行为不变）；operator 仅放行「放回冻存盒」窄特例
  // （body 恰好只有非空 parent_id、目标节点是菌域冻存盒），其余 403——层级/跨域校验仍由本处理器把关。
  fastify.patch('/api/locations/:id', { preHandler: [authMiddleware, canPutBackBox] }, async (req, reply) => {
    const node = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    if (!node) return reply.status(404).send({ error: '未找到' });
    const d = req.body || {};
    const prevMeta = safeMeta(node.meta_json);
    let meta = prevMeta;
    const metaGiven = d.meta && typeof d.meta === 'object';
    if (metaGiven) meta = { ...prevMeta, ...d.meta };
    // 父节点（移动）。domain 不在白名单（不允许直接改 domain，建错了删了重建）；
    // 跨域移动拒绝：新 parent 的 domain 必须与本节点一致。
    let parent = node.parent_id;
    if ('parent_id' in d) {
      const target = d.parent_id || null;
      if (target === null) {
        // 层级规则：只有设备可以是顶层位置，其余节点不许移出设备变成根级平级
        if (node.kind !== 'device') return reply.status(400).send({ error: '只有设备可以是顶层位置，其余位置必须挂在设备/层·侧/盒里' });
        parent = null;
      } else {
        if (node.kind === 'device') return reply.status(400).send({ error: '设备是顶层位置，不能移动到其他位置下' });
        if (!get('SELECT 1 FROM storage_node WHERE id=?', [target])) return reply.status(400).send({ error: '目标位置不存在' });
        if (target === node.id || isDescendant(node.id, target)) return reply.status(400).send({ error: '不能移动到自身或其下级' });
        const targetNode = get('SELECT kind, domain FROM storage_node WHERE id=?', [target]);
        const targetDomain = targetNode.domain || 'isolate';
        if ((node.domain || 'isolate') !== targetDomain) return reply.status(400).send({ error: '子节点归属域必须与上级一致' });
        // 层级规则（与 POST 一致）：层/侧只进设备；盒只进设备或层/侧；孔位随盒整体移动，不单独挪
        if (node.kind === 'level' && targetNode.kind !== 'device') return reply.status(400).send({ error: '层/侧只能移动到设备下' });
        if (node.kind === 'box' && !['device', 'level'].includes(targetNode.kind)) return reply.status(400).send({ error: '冻存盒只能移动到设备或层/侧下' });
        if (node.kind === 'slot') return reply.status(400).send({ error: '孔位随冻存盒一起移动，不能单独移动' });
        parent = target;
      }
    }
    const name = ('name' in d) ? d.name : node.name;
    const code = ('code' in d) ? d.code : node.code;
    // v1.30.7（P1-13 + N1）：改盒编码时与 POST 同口径查重（同域、不区分大小写、排除自身）；
    // 仅当本次显式给了 rows 或 cols 时校验合并后的行列范围，避免历史脏盒仅改名/移动被误拦。
    if (node.kind === 'box' && metaGiven && (d.meta.rows != null || d.meta.cols != null)) {
      const rows = Number(meta.rows), cols = Number(meta.cols);
      if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || rows > 26 || cols < 1 || cols > 60) {
        return reply.status(400).send({ error: '冻存盒行数/列数需为正整数（行 1–26，列 1–60）' });
      }
      meta = { ...meta, rows, cols };
    }
    // 孔位补齐
    let generatedSlots = 0;
    const rows = +meta.rows || 0, cols = +meta.cols || 0;
    const rowsColsChanged = metaGiven && ((+prevMeta.rows || 0) !== rows || (+prevMeta.cols || 0) !== cols);
    const isOp = req.user?.role === 'operator';
    try {
      tx((h) => {
        // v1.30.9（S3）：仅当本次真正修改了盒编码（规范化后变化且非空）才查重，与批量放回口径一致；
        // 仅改名/移动（parent_id）、或回传等价编码（大小写/首尾空格不同）时不再误拦存量重码盒。
        // 存量重码不自动改动或重写标签；真正改为与他人冲突的新码仍 400。
        if (node.kind === 'box' && 'code' in d) {
          const normCode = (v) => String(v ?? '').trim().toLowerCase();
          const newNorm = normCode(code);
          const oldNorm = normCode(node.code);
          if (newNorm && newNorm !== oldNorm) {
            const codeTrim = String(code).trim();
            const dup = h.get("SELECT id, name FROM storage_node WHERE kind='box' AND domain=? AND code IS NOT NULL AND lower(trim(code))=lower(?) AND id<>?",
              [node.domain || 'isolate', codeTrim, node.id]);
            if (dup) {
              const err = new Error(`盒编码「${codeTrim}」已被冻存盒「${dup.name || dup.id}」使用，请换一个编码`);
              err.statusCode = 400;
              throw err;
            }
          }
        }
        h.run('UPDATE storage_node SET name=?, code=?, meta_json=?, parent_id=? WHERE id=?',
          [name, code, JSON.stringify(meta), parent, node.id]);
        if (node.kind === 'box' && rows > 0 && cols > 0 && (d.generate_slots || rowsColsChanged)) {
          generatedSlots = ensureSlots(node.id, rows, cols);
        }
        // v1.20.11：operator「放回冻存盒」落审计（放回原位无变化不写，避免噪音）；与业务更新同事务。
        // admin/editor 移动沿用既有行为（不写审计），不混入本次改动。
        if (isOp && 'parent_id' in d && parent !== node.parent_id) {
          writeAudit({
            table: 'storage_node', recordId: node.id, action: 'put_back_box', handle: h,
            before: { name: node.name, parent_id: node.parent_id },
            after: { name, parent_id: parent },
            req,
          });
        }
      });
    } catch (e) {
      if (e && e.statusCode === 400) return reply.status(400).send({ error: e.message });
      throw e;
    }
    return { success: true, generatedSlots };
  });
  // v1.26.0：巡检收尾「批量放回冻存盒」——一次把多个盒移到同一设备/层·侧。
  // 与 PATCH 单盒放回同一套语义：只改 parent_id；全部先校验后一次事务落库（要么全成，要么全不动）；
  // operator 仅菌域、逐盒写 put_back_box 审计（原位不动的跳过）；admin/editor 沿用既有「移动不审计」。
  fastify.post('/api/locations/put-back', { preHandler: [authMiddleware, canBatchPutBackBox] }, async (req, reply) => {
    const d = req.body || {};
    if (!Array.isArray(d.box_ids) || d.box_ids.length < 1 || d.box_ids.length > 200
      || !d.box_ids.every(x => typeof x === 'string' && x)
      || typeof d.parent_id !== 'string' || !d.parent_id) {
      return reply.status(400).send({ error: '参数错误：需要 1–200 个冻存盒 id 和一个目标位置 id' });
    }
    const ids = [...new Set(d.box_ids)];
    const parentId = d.parent_id;
    const target = get('SELECT id, kind, name, domain FROM storage_node WHERE id=?', [parentId]);
    if (!target) return reply.status(400).send({ error: '目标位置不存在' });
    if (!['device', 'level'].includes(target.kind)) return reply.status(400).send({ error: '冻存盒只能放回到设备或层/侧下' });
    const isOp = req.user?.role === 'operator';
    const targetDomain = target.domain || 'isolate';
    if (isOp && targetDomain !== 'isolate') return reply.status(403).send({ error: '操作员仅可把冻存盒放回菌域位置' });
    const boxes = [];
    for (const id of ids) {
      const b = get('SELECT * FROM storage_node WHERE id=?', [id]);
      if (!b || b.kind !== 'box') return reply.status(400).send({ error: `冻存盒不存在或已删除：${id}` });
      const bDomain = b.domain || 'isolate';
      if (isOp && bDomain !== 'isolate') return reply.status(403).send({ error: `操作员仅可放回菌域冻存盒（「${b.name || id}」属 FTA DNA 域）` });
      if (bDomain !== targetDomain) return reply.status(400).send({ error: `「${b.name || id}」与目标位置的归属域不一致` });
      if (id === parentId || isDescendant(id, parentId)) return reply.status(400).send({ error: '不能移动到自身或其下级' });
      boxes.push(b);
    }
    let moved = 0, unchanged = 0;
    tx(() => {
      for (const b of boxes) {
        if (b.parent_id === parentId) { unchanged++; continue; }
        run('UPDATE storage_node SET parent_id=? WHERE id=?', [parentId, b.id]);
        moved++;
        if (isOp) {
          writeAudit({
            table: 'storage_node', recordId: b.id, action: 'put_back_box',
            before: { name: b.name, parent_id: b.parent_id },
            after: { name: b.name, parent_id: parentId },
            req,
          });
        }
      }
    });
    return { success: true, moved, unchanged, total: boxes.length };
  });
  // 为设备生成层节点：count 层；双开门 → 每层左右两侧（L/R）。层节点继承设备的 domain。
  fastify.post('/api/locations/:id/levels', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const node = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    if (!node) return reply.status(404).send({ error: '未找到' });
    if (node.kind !== 'device') return reply.status(400).send({ error: '只能为设备（device）生成层/侧节点' });
    const devDomain = node.domain || 'isolate';
    const count = Math.max(0, Math.min(100, parseInt(req.body?.count, 10) || 0));
    const doubleDoor = !!req.body?.doubleDoor;
    const existing = all("SELECT * FROM storage_node WHERE parent_id=? AND kind='level'", [node.id]);
    const has = (lvl, side) => existing.some(e => { const m = safeMeta(e.meta_json); return (+m.level === lvl) && ((m.side || null) === (side || null)); });
    let created = 0;
    for (let n = 1; n <= count; n++) {
      for (const side of (doubleDoor ? ['L', 'R'] : [null])) {
        if (has(n, side)) continue;
        const name = doubleDoor ? `${n}层·${side === 'L' ? '左' : '右'}` : `${n}层`;
        const code = doubleDoor ? `${side}${n}` : `${n}F`;
        run('INSERT INTO storage_node (id,parent_id,kind,code,name,meta_json,domain) VALUES (?,?,?,?,?,?,?)',
          [uuid(), node.id, 'level', code, name, JSON.stringify({ level: n, side }), devDomain]);
        created++;
      }
    }
    return { created };
  });
  // 删除仅 admin（v1.20.12 需求 3）：
  // - 删「盒」时孔位随盒一起删（孔位是盒的从属物，不单独提供删除入口）；
  // - 设备/层下还有子节点仍要求先删子节点；
  // - 有冻存管（菌域）、有样品 DNA 存放（FTA DNA 域）或有归档 FTA 卡的位置一律拒删，避免悬挂引用。
  fastify.delete('/api/locations/:id', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const node = get('SELECT * FROM storage_node WHERE id=?', [req.params.id]);
    if (!node) return reply.status(404).send({ error: '未找到' });
    const kids = get('SELECT COUNT(*) c FROM storage_node WHERE parent_id=?', [req.params.id]).c;
    if (kids) {
      if (node.kind !== 'box') return reply.status(400).send({ error: '请先删除里面的子节点' });
      const slots = get("SELECT COUNT(*) c FROM storage_node WHERE parent_id=? AND kind='slot'", [req.params.id]).c;
      if (kids !== slots) return reply.status(400).send({ error: '请先删除里面的子节点' });
    }
    // 管挂在孔位上（盒的直接子节点），必须连子孔位一起查——否则删盒会留下悬挂的管
    const used = get('SELECT COUNT(*) c FROM tube WHERE storage_node_id IN (SELECT id FROM storage_node WHERE id=? OR parent_id=?)', [req.params.id, req.params.id]).c;
    if (used) return reply.status(400).send({ error: '该位置仍有冻存管' });
    const dnaUsed = get('SELECT COUNT(*) c FROM fta_sample WHERE dna_location_node_id IN (SELECT id FROM storage_node WHERE id=? OR parent_id=?)', [req.params.id, req.params.id]).c;
    if (dnaUsed) return reply.status(400).send({ error: '该位置（或其孔位）仍有样品 DNA 存放' });
    const cardUsed = get('SELECT COUNT(*) c FROM fta_card WHERE storage_node_id IN (SELECT id FROM storage_node WHERE id=? OR parent_id=?)', [req.params.id, req.params.id]).c;
    if (cardUsed) return reply.status(400).send({ error: '该位置（或其孔位）仍有归档 FTA 卡存放' });
    tx(() => {
      run("DELETE FROM storage_node WHERE parent_id=? AND kind='slot'", [req.params.id]);
      run('DELETE FROM storage_node WHERE id=?', [req.params.id]);
    });
    writeAudit({ table: 'storage_node', recordId: node.id, action: 'DELETE', req, before: { kind: node.kind, name: node.name, domain: node.domain } });
    return { success: true };
  });
}
