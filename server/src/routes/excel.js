import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { parseExcel } from '../services/excel-import.js';

export default async function excelRoutes(fastify) {
  fastify.post('/api/excel/preview', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    const rows = parseExcel(await file.toBuffer());
    return { headers: rows.length ? Object.keys(rows[0]) : [], preview: rows.slice(0, 5), total: rows.length };
  });
}
