import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { parseExcel, importRows } from '../services/excel-import.js';
import { applyResultRow } from '../services/fta-import.js';
import { writeAudit } from '../lib/audit.js';

export default async function excelRoutes(fastify) {
  fastify.post('/api/excel/preview', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    const rows = parseExcel(await file.toBuffer());
    return { headers: rows.length ? Object.keys(rows[0]) : [], preview: rows.slice(0, 5), total: rows.length };
  });

  fastify.post('/api/excel/import', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const { target, rows, mapping, mode } = req.body || {};
    if (!Array.isArray(rows) || rows.length === 0) return reply.status(400).send({ error: '无数据' });
    if (target !== 'fta_result') return reply.status(400).send({ error: '该 target 暂未支持' });
    const out = importRows({ filename: 'result-import', target, rows, mapping, mode: mode || 'merge', userId: req.user.id,
      applyRow: (row) => applyResultRow(row, mapping) });
    writeAudit({ table: 'excel_upload', recordId: out.uploadId, action: 'IMPORT', req, after: { target, rows: rows.length, updated: out.inserted } });
    return { uploadId: out.uploadId, updated: out.inserted, skipped: out.skipped, errors: out.errors.slice(0, 50) };
  });
}
