import { authMiddleware } from '../middleware/auth.js';
import { collectTodos } from '../services/todos.js';
import { preservationRisk } from '../services/stats.js';

// 统一「待办」接口（管理员「病菌库 → 待办」tab 与操作员「待办」页共用，与 /api/operator/todo 同源）：
// - anomalies：全类别未解决巡检异常（附库位路径与菌株状态）；
// - windows：传代作业窗口（阈值规则驱动，90 天缓冲，支持 plate 巡检与 tube/冻存管双闭环）；
// - 非操作员角色额外返回 poor_health（状态差/长势弱）、needs_resourcing（失活/丢失/污染停保待补引）
//   及 by_source_org（按来源院所汇总），方便统计并联系原保存单位重新索要。
export default async function todosRoutes(fastify) {
  fastify.get('/api/todos', { preHandler: [authMiddleware] }, async (req) => {
    const { anomalies, windows } = collectTodos();
    if (req.user?.role === 'operator') {
      return { anomalies, windows };
    }
    const risk = preservationRisk({ limit: 200 });
    return {
      anomalies,
      windows,
      poor_health: risk.poor_health,
      needs_resourcing: risk.needs_resourcing,
      by_source_org: risk.by_source_org,
    };
  });
}
