import { get } from '../db/connection.js';

export function requireRole(...roles) {
  return async function (request, reply) {
    if (!request.user) return reply.status(401).send({ error: '未登录' });
    if (!roles.includes(request.user.role)) return reply.status(403).send({ error: '权限不足' });
  };
}
export const adminOnly = requireRole('admin');
export const canEdit = requireRole('admin', 'editor');
export const canOperate = requireRole('admin', 'editor', 'operator');

// v1.20.11 窄特例（唯一例外，经用户确认 2026-11-25）：operator 巡检后可「把冻存盒放回设备/层」。
// 仅当同时满足：PATCH /api/locations/:id、body 恰好只有非空 parent_id 一个字段、
// 目标节点存在且 kind='box'、盒属菌域(isolate)。其余一切写操作（改名/编码/容量/新建/删除/
// 层级生成/移动设备或层或孔位/FTA DNA 域盒子）仍必须 canEdit——规则 10 不变，此为唯一例外。
// 层级合法性（盒只进设备/层、跨域拒绝、不能移到自身或下级、不能移成根级）仍由 locations 路由
// 处理器统一把关：这里只决定「谁可以发哪种请求」，不重复业务校验。
// 注意：必须 async——Fastify 的 hookIterator 只以 thenable 返回推进钩子链，
// 同步函数返回 undefined 会让请求永远挂起（与 requireRole 同款 async 写法即安全）。
export async function canPutBackBox(request, reply) {
  const role = request.user?.role;
  if (role === 'admin' || role === 'editor') return; // canEdit 全量，行为与既有完全一致
  if (role !== 'operator') return reply.status(403).send({ error: '权限不足' });
  if (request.method !== 'PATCH') {
    return reply.status(403).send({ error: '操作员仅可把冻存盒放回设备/层，其余修改请联系管理员' });
  }
  const body = request.body || {};
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'parent_id' || typeof body.parent_id !== 'string' || !body.parent_id) {
    return reply.status(403).send({ error: '操作员仅可移动冻存盒位置（放回设备/层），不能修改名称、容量等其他信息' });
  }
  const node = get('SELECT kind, domain FROM storage_node WHERE id=?', [request.params.id]);
  if (!node) return; // 让路由处理器按「未找到」返回 404
  if (node.kind !== 'box' || (node.domain || 'isolate') !== 'isolate') {
    return reply.status(403).send({ error: '操作员仅可移动冻存盒（菌域）' });
  }
}

// v1.30.6：操作员在「转冻存管 / 储存位置」里新建冻存盒的窄特例（POST /api/locations）。
// 冻存盒数量增长时操作员要能当场加新盒；仍不准操作员新建设备/层/孔位、改其他字段或碰 FTA DNA 域。
// operator 只放行：body 键 ⊆ kind/name/code/parent_id/meta/domain、kind='box'、
// domain 缺省或 isolate、parent_id 非空且父节点为菌域设备/层。盒名/行列/编码唯一等业务校验由路由处理器把关。
export async function canCreateBox(request, reply) {
  const role = request.user?.role;
  if (role === 'admin' || role === 'editor') return; // canEdit 全量，行为不变
  if (role !== 'operator') return reply.status(403).send({ error: '权限不足' });
  const body = request.body || {};
  const allowed = ['kind', 'name', 'code', 'parent_id', 'meta', 'domain'];
  const keys = Object.keys(body);
  if (!keys.every(k => allowed.includes(k)) || body.kind !== 'box') {
    return reply.status(403).send({ error: '操作员仅可新建冻存盒，不能新建设备、层/侧或孔位' });
  }
  const dom = body.domain == null || String(body.domain).trim() === '' ? 'isolate' : String(body.domain).trim();
  if (dom !== 'isolate') return reply.status(403).send({ error: '操作员仅可在菌域新建冻存盒' });
  if (typeof body.parent_id !== 'string' || !body.parent_id) {
    return reply.status(403).send({ error: '操作员新建冻存盒时必须选择所属设备或层/侧' });
  }
  const parent = get('SELECT kind, domain FROM storage_node WHERE id=?', [body.parent_id]);
  if (!parent) return; // 不存在交给路由处理器返回 400「上级位置不存在」
  if ((parent.domain || 'isolate') !== 'isolate') {
    return reply.status(403).send({ error: '操作员仅可在菌域新建冻存盒' });
  }
  if (parent.kind !== 'device' && parent.kind !== 'level') {
    return reply.status(403).send({ error: '操作员新建冻存盒只能挂在设备或层/侧下' });
  }
}

// v1.26.0：巡检收尾「批量放回」窄特例（POST /api/locations/put-back）。
// operator 只放行这一种请求形状：body 恰好只有 box_ids（1–200 个非空字符串）与
// parent_id（非空字符串）；每个盒是否属于菌域、目标是否设备/层由路由处理器逐条校验。
// 其余角色交给处理器做业务校验；viewer 等只读角色一律 403。
export async function canBatchPutBackBox(request, reply) {
  const role = request.user?.role;
  if (role === 'admin' || role === 'editor') return;
  if (role !== 'operator') return reply.status(403).send({ error: '权限不足' });
  const body = request.body || {};
  const keys = Object.keys(body);
  const ids = body.box_ids;
  const shapeOk = keys.length === 2 && keys.includes('box_ids') && keys.includes('parent_id')
    && Array.isArray(ids) && ids.length >= 1 && ids.length <= 200
    && ids.every(x => typeof x === 'string' && x)
    && typeof body.parent_id === 'string' && !!body.parent_id;
  if (!shapeOk) {
    return reply.status(403).send({ error: '操作员仅可批量放回冻存盒（不能修改名称、容量等其他信息）' });
  }
}
