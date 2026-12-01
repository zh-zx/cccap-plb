import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/permissions.js';
import { all } from '../db/connection.js';
import { summary, mapPoints, byCountry, byCountryGenotype } from '../services/stats.js';
import { cycleMonths, computeDue } from '../services/isolate.js';

const notOperator = requireRole('admin', 'editor', 'viewer');

export default async function statsRoutes(fastify) {
  fastify.get('/api/stats/summary', { preHandler: [authMiddleware, notOperator] }, async () => {
    const isoDue = all('SELECT id,last_activation_date FROM isolate').map(r => {
      const cur = all("SELECT medium FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id])[0];
      return computeDue(r.last_activation_date, cycleMonths(cur?.medium));
    });
    return { ...summary(), due_overdue: isoDue.filter(d => d.overdue).length, due_soon: isoDue.filter(d => d.due_soon).length };
  });
  fastify.get('/api/stats/map', { preHandler: [authMiddleware, notOperator] }, async (req) => {
    // group=country → 按国家基因型构成聚合（地图「国家模式」用）
    if (req.query && req.query.group === 'country') return { view: 'country', countries: byCountryGenotype() };
    const bucket = parseFloat(req.query.bucket) || 0;
    return { ...mapPoints({ bucket }), by_country: byCountry() };
  });
}
