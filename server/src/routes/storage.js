import { all, get } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';

// 阶段N（操作员工作流）B2：存储总览（设备 → 盒）。
// 实验室规模下每盒数条聚合 SQL 足够；abnormal 为盒内菌株的未解决巡检数。
export default async function storageRoutes(fastify) {
  fastify.get('/api/storage/overview', { preHandler: [authMiddleware] }, async () => {
    const devices = all('SELECT * FROM storage_node WHERE parent_id IS NULL ORDER BY kind, name');
    const tree = devices.map((dev) => {
      const boxes = all('SELECT * FROM storage_node WHERE parent_id=? ORDER BY name', [dev.id]);
      return {
        device: { id: dev.id, name: dev.name, kind: dev.kind },
        boxes: boxes.map((box) => {
          const totalSlots = get("SELECT COUNT(*) c FROM storage_node WHERE parent_id=? AND kind='slot'", [box.id]).c;
          const occupied = get("SELECT COUNT(*) c FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE s.parent_id=? AND t.status='在存'", [box.id]).c;
          const isolates = get("SELECT COUNT(DISTINCT t.isolate_id) c FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE s.parent_id=? AND t.status='在存'", [box.id]).c;
          const abnormal = get(
            "SELECT COUNT(*) c FROM inspection i WHERE i.status='open' AND i.isolate_id IN (" +
            "SELECT DISTINCT t.isolate_id FROM tube t JOIN storage_node s ON t.storage_node_id=s.id " +
            "WHERE s.parent_id=? AND t.status='在存')", [box.id]).c;
          return { id: box.id, name: box.name, totalSlots, occupied, isolates, abnormal };
        }),
      };
    });
    return { tree };
  });
}
