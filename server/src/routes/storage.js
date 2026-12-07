import { all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

function safeMeta(s){ try { return JSON.parse(s) || {}; } catch { return {}; } }

// 盒占用/株数/异常统计（盒的直接 slot 子节点）。
// F5：occupied 同时计入 FTA DNA 占用的孔（管与 DNA 占同一孔不重复计）；isolates 仍只按在存管统计。
//
// v1.25.5 资源占用加固：原先每盒 4~5 条查询（N+1），总览一页几十个盒就是几百次往返。
// 现改为固定 4 条分组查询一次性聚合，全部盒共用；每个统计口径与原 boxStats 逐项一致：
// - totalSlots = 盒的直接 kind='slot' 子节点数；
// - 管占用 join 不筛 s.kind（与原型一致），按 (盒, 孔) 去重；
// - DNA 占用只认 kind='slot' 节点上挂的 fta_sample（与 ftaBySlot 口径一致）；
// - isolates = COUNT(DISTINCT 在存管的 isolate_id)（NULL 不计）；
// - abnormal = 「冻存管检查」未解决异常的行数（不是去重菌株数），且菌株属于该盒的在存管菌株。
function overviewBoxStats() {
  const slotCount = new Map(); // box_id -> slot 数
  for (const r of all("SELECT parent_id b, COUNT(*) c FROM storage_node WHERE kind='slot' GROUP BY parent_id")) {
    slotCount.set(r.b, r.c);
  }
  const tubeSlots = new Map(); // box_id -> Set(slot_id)
  const boxIsolates = new Map(); // box_id -> Set(isolate_id)
  for (const r of all("SELECT DISTINCT s.parent_id b, t.storage_node_id sid, t.isolate_id iso FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE t.status='在存'")) {
    let so = tubeSlots.get(r.b);
    if (!so) { so = new Set(); tubeSlots.set(r.b, so); }
    so.add(r.sid);
    if (r.iso !== null && r.iso !== undefined) {
      let si = boxIsolates.get(r.b);
      if (!si) { si = new Set(); boxIsolates.set(r.b, si); }
      si.add(r.iso);
    }
  }
  const dnaSlots = new Map(); // box_id -> Set(slot_id)
  for (const r of all("SELECT DISTINCT s.parent_id b, f.dna_location_node_id sid FROM fta_sample f JOIN storage_node s ON f.dna_location_node_id=s.id WHERE s.kind='slot'")) {
    let so = dnaSlots.get(r.b);
    if (!so) { so = new Set(); dnaSlots.set(r.b, so); }
    so.add(r.sid);
  }
  const openTubeInspByIso = new Map(); // isolate_id -> 未解决「冻存管检查」异常行数
  for (const r of all("SELECT isolate_id FROM inspection WHERE status='open' AND category='tube'")) {
    openTubeInspByIso.set(r.isolate_id, (openTubeInspByIso.get(r.isolate_id) || 0) + 1);
  }
  return (boxId) => {
    const occ = new Set();
    const ts = tubeSlots.get(boxId);
    if (ts) for (const s of ts) occ.add(s);
    const ds = dnaSlots.get(boxId);
    if (ds) for (const s of ds) occ.add(s);
    const isos = boxIsolates.get(boxId);
    let abnormal = 0;
    if (isos) for (const iso of isos) abnormal += openTubeInspByIso.get(iso) || 0;
    return { totalSlots: slotCount.get(boxId) || 0, occupied: occ.size, isolates: isos ? isos.size : 0, abnormal };
  };
}
function boxRow(box, level, statsFor) {
  return { id: box.id, name: box.name, code: box.code || '', ...statsFor(box.id), level: level ?? null };
}

// 阶段N（操作员工作流）B2：存储总览（设备 → 盒）。
// 1.3.3：设备下可挂「层/侧」节点（kind='level'），盒挂在层下；此处多遍历一层，
// 把层下盒并入设备 boxes（带 level 标签），并给出 levels 分组。盒直接挂设备的旧结构保持不变。
// ?domain= 过滤顶层设备（'isolate' 菌域 / 'fta_dna' FTA DNA 域，子树随父自然跟随）；不传 = 全部。
export default async function storageRoutes(fastify) {
  fastify.get('/api/storage/overview', { preHandler: [authMiddleware] }, async (req, reply) => {
    const isOp = req.user.role === 'operator';
    if (isOp && req.query.domain === 'fta_dna') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const dom = isOp ? 'isolate' : (['isolate', 'fta_dna'].includes(req.query.domain) ? req.query.domain : null);
    const params = [];
    let sql = 'SELECT * FROM storage_node WHERE parent_id IS NULL';
    if (dom) { sql += ' AND domain=?'; params.push(dom); }
    const devices = all(sql + ' ORDER BY kind, name', params);
    // 全量聚合一次，树里所有盒共用（v1.25.5，消除逐盒 N+1）
    const statsFor = overviewBoxStats();
    const tree = devices.map((dev) => {
      const directBoxes = all("SELECT * FROM storage_node WHERE parent_id=? AND kind='box' ORDER BY name", [dev.id]);
      const levelNodes = all("SELECT * FROM storage_node WHERE parent_id=? AND kind='level' ORDER BY name", [dev.id]);
      const levels = levelNodes.map((lv) => {
        const m = safeMeta(lv.meta_json);
        const label = lv.name || (m.level ? `${m.level}层${m.side === 'L' ? '·左' : m.side === 'R' ? '·右' : ''}` : lv.code);
        const lvBoxes = all("SELECT * FROM storage_node WHERE parent_id=? AND kind='box' ORDER BY name", [lv.id]);
        return { id: lv.id, name: lv.name, code: lv.code, label, side: m.side ?? null, level: m.level ?? null,
          boxes: lvBoxes.map((b) => boxRow(b, label, statsFor)) };
      });
      const boxes = [
        ...directBoxes.map((b) => boxRow(b, null, statsFor)),
        ...levels.flatMap((lv) => lv.boxes),
      ];
      return {
        device: { id: dev.id, name: dev.name, kind: dev.kind },
        levels,
        boxes,
      };
    });
    return { tree };
  });

  // v1.26.0：冻存盒清单（打印中心「冻存盒」类别 / 巡检批量放回的数据源）。
  // ?q= 按盒名、编码、设备/层路径模糊过滤（不区分大小写）；?limit= 默认 100、最多 500；
  // ?domain= 可选 isolate / fta_dna（operator 固定菌域，且显式请求 fta_dna 一律 403）。
  // ?ids= 逗号分隔的盒 id 精确查询（v1.29.2）：供盒页「打印盒标签」预填使用，
  //   不受 q 搜索的前 N 条截断——请求了几个盒就至少返回几个（上限 500），不存在的 id 自然缺席。
  // 一次性把整棵树读进内存再组路径，避免逐盒回溯造成 N+1（与 v1.25.5 加固同思路）。
  fastify.get('/api/storage/boxes', { preHandler: [authMiddleware] }, async (req, reply) => {
    const isOp = req.user.role === 'operator';
    if (isOp && req.query.domain === 'fta_dna') {
      return reply.status(403).send({ error: 'FTA 卡管理不向操作员开放，请联系管理员' });
    }
    const dom = isOp ? 'isolate' : (['isolate', 'fta_dna'].includes(req.query.domain) ? req.query.domain : null);
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 100));
    const idSet = new Set(String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 500));
    // 精确查 id 时按请求数放宽截断，保证预填清单不因默认 limit 被削掉尾部
    const effLimit = idSet.size ? Math.max(limit, idSet.size) : limit;
    const nodes = all('SELECT id, parent_id, kind, code, name, meta_json, domain FROM storage_node');
    const byId = new Map(nodes.map(n => [n.id, n]));
    const pathOf = (box) => {
      const segs = [];
      let cur = box.parent_id ? byId.get(box.parent_id) : null;
      let depth = 0;
      while (cur && ++depth <= 16) {
        segs.unshift(cur.name || cur.code || '');
        cur = cur.parent_id ? byId.get(cur.parent_id) : null;
      }
      return segs.filter(Boolean);
    };
    const statsFor = overviewBoxStats();
    const rows = [];
    for (const b of nodes) {
      if (b.kind !== 'box') continue;
      if (idSet.size && !idSet.has(b.id)) continue;
      const bDomain = b.domain || 'isolate';
      if (dom && bDomain !== dom) continue;
      const segs = pathOf(b);
      const path = segs.join(' / ');
      if (q && !`${b.name || ''} ${b.code || ''} ${path}`.toLowerCase().includes(q)) continue;
      const meta = safeMeta(b.meta_json);
      rows.push({
        id: b.id, name: b.name || '', code: b.code || '', domain: bDomain,
        device: segs[0] || '', level: segs.slice(1).join(' / '), path,
        rows: meta.rows || null, cols: meta.cols || null,
        ...statsFor(b.id),
      });
    }
    rows.sort((a, b) => (a.path || '').localeCompare(b.path || '', 'zh') || (a.name || '').localeCompare(b.name || '', 'zh'));
    return { rows: rows.slice(0, effLimit), total: rows.length, domain: dom };
  });
}
