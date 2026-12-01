import { all, get } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { ftaBySlot } from '../services/fta-dna.js';

function safeMeta(s){ try { return JSON.parse(s) || {}; } catch { return {}; } }

// 盒占用/株数/异常统计（盒的直接 slot 子节点）。
// F5：occupied 同时计入 FTA DNA 占用的孔（管与 DNA 占同一孔不重复计）；isolates 仍只按在存管统计。
function boxStats(boxId) {
  const slotRows = all("SELECT id FROM storage_node WHERE parent_id=? AND kind='slot'", [boxId]);
  const totalSlots = slotRows.length;
  const tubeSlots = all("SELECT DISTINCT s.id sid FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE t.status='在存' AND s.parent_id=?", [boxId]).map(r => r.sid);
  const ftaMap = ftaBySlot(slotRows.map(r => r.id));
  const occupied = new Set([...tubeSlots, ...ftaMap.keys()]).size;
  const isolates = get("SELECT COUNT(DISTINCT t.isolate_id) c FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE s.parent_id=? AND t.status='在存'", [boxId]).c;
  // v1.20.14 需求 1a：与菌株状态口径一致，异常红点只认「冻存管检查」（category='tube'）的
  // 未解决异常；活化/转板异常不点亮存储红点，统一进 /api/todos（待办）让管理员知情。
  const abnormal = get(
    "SELECT COUNT(*) c FROM inspection i WHERE i.status='open' AND i.category='tube' AND i.isolate_id IN (" +
    "SELECT DISTINCT t.isolate_id FROM tube t JOIN storage_node s ON t.storage_node_id=s.id " +
    "WHERE s.parent_id=? AND t.status='在存')", [boxId]).c;
  return { totalSlots, occupied, isolates, abnormal };
}
function boxRow(box, level) {
  return { id: box.id, name: box.name, ...boxStats(box.id), level: level ?? null };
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
    const tree = devices.map((dev) => {
      const directBoxes = all("SELECT * FROM storage_node WHERE parent_id=? AND kind='box' ORDER BY name", [dev.id]);
      const levelNodes = all("SELECT * FROM storage_node WHERE parent_id=? AND kind='level' ORDER BY name", [dev.id]);
      const levels = levelNodes.map((lv) => {
        const m = safeMeta(lv.meta_json);
        const label = lv.name || (m.level ? `${m.level}层${m.side === 'L' ? '·左' : m.side === 'R' ? '·右' : ''}` : lv.code);
        const lvBoxes = all("SELECT * FROM storage_node WHERE parent_id=? AND kind='box' ORDER BY name", [lv.id]);
        return { id: lv.id, name: lv.name, code: lv.code, label, side: m.side ?? null, level: m.level ?? null,
          boxes: lvBoxes.map((b) => boxRow(b, label)) };
      });
      const boxes = [
        ...directBoxes.map((b) => boxRow(b, null)),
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
}
