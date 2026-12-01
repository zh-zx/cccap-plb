import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/permissions.js';
import { all } from '../db/connection.js';
import { summary, mapPoints, byCountry, byCountryGenotype, preservationRisk } from '../services/stats.js';
import { computeIsolateDue } from '../services/isolate.js';

const notOperator = requireRole('admin', 'editor', 'viewer');

export default async function statsRoutes(fastify) {
  fastify.get('/api/stats/summary', { preHandler: [authMiddleware, notOperator] }, async () => {
    const latestTube = new Map();
    for (const t of all("SELECT isolate_id, medium FROM tube WHERE status='在存' ORDER BY filled_date DESC, created_at DESC")) {
      if (!latestTube.has(t.isolate_id)) latestTube.set(t.isolate_id, t);
    }
    const isoDue = all("SELECT id,last_activation_date FROM isolate WHERE status IS NULL OR status='在保'").map(r => {
      const cur = latestTube.get(r.id);
      return computeIsolateDue(r.last_activation_date, cur?.medium);
    });
    return { ...summary(), due_overdue: isoDue.filter(d => d.overdue).length, due_soon: isoDue.filter(d => d.due_soon).length };
  });
  fastify.get('/api/stats/map', { preHandler: [authMiddleware, notOperator] }, async (req) => {
    // group=country → 按国家基因型构成聚合（地图「国家模式」用）
    if (req.query && req.query.group === 'country') return { view: 'country', countries: byCountryGenotype() };
    const bucket = parseFloat(req.query.bucket) || 0;
    return { ...mapPoints({ bucket }), by_country: byCountry() };
  });
  fastify.get('/api/stats/preservation-risk', { preHandler: [authMiddleware, notOperator] }, async () => preservationRisk());
}
