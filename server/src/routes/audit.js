import { all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { clampLimit } from '../lib/pagination.js';

export default async function auditRoutes(fastify) {
  fastify.get('/api/audit', { preHandler: [authMiddleware, adminOnly] }, async (req) => {
    const { table, limit } = req.query;
    const tables = table ? String(table).split(',').map(s => s.trim()).filter(Boolean) : [];
    const where = tables.length === 1
      ? 'WHERE table_name = ?'
      : tables.length > 1
        ? `WHERE table_name IN (${tables.map(() => '?').join(',')})`
        : '';
    return {
      rows: all(
        `SELECT id, table_name, record_id, action, username, user_id, ip_address, timestamp, before_json, after_json
         FROM audit_log ${where} ORDER BY id DESC LIMIT ?`,
        [...tables, clampLimit(limit, 100, 500)]
      ),
    };
  });
}
