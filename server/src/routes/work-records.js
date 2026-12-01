import crypto from 'crypto';
import { all, get, run, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canOperate } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { clampLimit } from '../lib/pagination.js';

// 阶段N（操作员工作流）B2：批量补录工作记录。
// 一次提交把同一操作（转板/活化/转管…）落到多株菌株上：写 work_record + 每株一条 subculture_event，
// 回写 isolate.last_activation_date；op_type='tube' 且给了 box_id 时顺带占用盒内空闲孔位放管。
const uuid = () => crypto.randomUUID();
// 业务“今天”取本地时钟（toISOString 是 UTC，北京时间 0–8 点会默认到昨天）
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
function like(v) { return `%${String(v ?? '')}%`; }

export default async function workRecordsRoutes(fastify) {
  fastify.post('/api/work-records', { preHandler: [authMiddleware, canOperate] }, async (req, reply) => {
    const d = req.body || {};
    const opType = String(d.op_type || '').trim();
    if (!opType) return reply.status(400).send({ error: '缺少 op_type' });
    if (!get('SELECT code FROM code_value WHERE group_code=? AND code=?', ['op_type', opType]))
      return reply.status(400).send({ error: '无效的 op_type' });

    const ids = Array.isArray(d.isolate_ids) ? d.isolate_ids.filter((x) => typeof x === 'string' && x) : [];
    if (!ids.length) return reply.status(400).send({ error: 'isolate_ids 不能为空' });
    for (const id of ids) {
      if (!get('SELECT id FROM isolate WHERE id=?', [id])) return reply.status(400).send({ error: `菌株不存在：${id}` });
    }

    // 存储分域守卫：转管入盒的盒必须在菌域（isolate）——FTA DNA 域的盒不收菌株冻存管。
    if (opType === 'tube' && d.box_id) {
      const boxDomain = (get('SELECT domain FROM storage_node WHERE id=?', [d.box_id]) || {}).domain || 'isolate';
      if (boxDomain !== 'isolate') return reply.status(400).send({ error: '该盒在 FTA DNA 域。菌株与 FTA DNA 分开存放，请选择菌域的冻存盒' });
    }

    const opDate = d.op_date || todayISO();
    const operator = req.user.display_name || req.user.username;
    const wrId = uuid();
    let tubesPlaced = 0;

    tx(({ run: tRun, all: tAll }) => {
      tRun('INSERT INTO work_record (id,user_id,operator,op_date,op_type,count,isolate_ids_json,note) VALUES (?,?,?,?,?,?,?,?)',
        [wrId, req.user.id, operator, opDate, opType, ids.length, JSON.stringify(ids), d.note || null]);
      for (const id of ids) {
        tRun('INSERT INTO subculture_event (id,isolate_id,operator,activation_date,return_date,result,medium,kind,work_record_id,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [uuid(), id, operator, opDate, opType === 'tube' ? opDate : null, null, d.medium || null, opType, wrId, req.user.id]);
        tRun('UPDATE isolate SET last_activation_date=? WHERE id=?', [opDate, id]);
      }
      if (opType === 'tube' && d.box_id) {
        // 盒下 kind='slot' 且无在存管的孔位，按名称顺序占位；槽位不足即止
        const freeSlots = tAll(
          "SELECT s.id FROM storage_node s WHERE s.parent_id=? AND s.kind='slot' " +
          "AND NOT EXISTS (SELECT 1 FROM tube t WHERE t.storage_node_id=s.id AND t.status='在存') ORDER BY s.name",
          [d.box_id]);
        for (let i = 0; i < ids.length && i < freeSlots.length; i++) {
          tRun('INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES (?,?,?,?,?,?)',
            [uuid(), ids[i], freeSlots[i].id, d.medium || 'water', opDate, '在存']);
          tubesPlaced++;
        }
      }
    });

    writeAudit({ table: 'work_record', recordId: wrId, action: 'CREATE', req,
      after: { op_type: opType, op_date: opDate, count: ids.length, tubesPlaced } });
    return { id: wrId, count: ids.length, tubesPlaced };
  });

  fastify.get('/api/work-records', { preHandler: [authMiddleware] }, async (req) => {
    const { limit = 50, operator } = req.query || {};
    const lim = clampLimit(limit, 50, 500);
    const conds = [], params = [];
    // operator 角色仅见本人记录；admin/editor 可见全部，可选按操作人模糊过滤
    if (req.user.role === 'operator') { conds.push('user_id=?'); params.push(req.user.id); }
    else if (operator) { conds.push('operator LIKE ?'); params.push(like(operator)); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    return { rows: all(`SELECT * FROM work_record ${where} ORDER BY op_date DESC, created_at DESC LIMIT ?`, [...params, lim]) };
  });
}
