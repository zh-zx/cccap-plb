import * as XLSX from 'xlsx';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { parseExcel, importRows } from '../services/excel-import.js';
import { applyResultRow } from '../services/fta-import.js';
import { applyIsolateRow } from '../services/isolate-import.js';
import { writeAudit } from '../lib/audit.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// 导入模板表头（须与导入端默认表头一致，保证按表头名自动映射）
const TEMPLATES = {
  isolate: ['菌株号', '分离年份', '国别', '地区', '寄主', '最近活化日期', '备注'],
};

export default async function excelRoutes(fastify) {
  fastify.post('/api/excel/preview', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    const rows = parseExcel(await file.toBuffer());
    return { headers: rows.length ? Object.keys(rows[0]) : [], preview: rows.slice(0, 5), total: rows.length };
  });

  // 模板下载：仅表头的空工作簿，供用户按列名填写后回传
  fastify.get('/api/excel/template/:target', { preHandler: [authMiddleware] }, async (req, reply) => {
    const headers = TEMPLATES[req.params.target];
    if (!headers) return reply.status(404).send({ error: '未知模板' });
    const ws = XLSX.utils.aoa_to_sheet([headers]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '模板');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    reply.header('Content-Type', XLSX_MIME);
    reply.header('Content-Disposition', `attachment; filename="${req.params.target}-import-template.xlsx"`);
    return reply.send(buffer);
  });

  fastify.post('/api/excel/import', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const { target, rows, mapping, mode } = req.body || {};
    if (!Array.isArray(rows) || rows.length === 0) return reply.status(400).send({ error: '无数据' });

    let applyRow;
    if (target === 'fta_result') {
      applyRow = (row) => applyResultRow(row, mapping);
    } else if (target === 'isolate') {
      const keyCol = mapping?.key || '菌株号';
      const headers = rows.length ? Object.keys(rows[0]) : [];
      if (!headers.includes(keyCol)) return reply.status(400).send({ error: `缺少「${keyCol}」列` });
      applyRow = (row) => applyIsolateRow(row, mapping);
    } else {
      return reply.status(400).send({ error: '该 target 暂未支持' });
    }

    const out = importRows({ filename: `${target}-import`, target, rows, mapping, mode: mode || 'merge', userId: req.user.id,
      applyRow });
    writeAudit({ table: 'excel_upload', recordId: out.uploadId, action: 'IMPORT', req, after: { target, rows: rows.length, updated: out.inserted } });
    return { uploadId: out.uploadId, updated: out.inserted, skipped: out.skipped, errors: out.errors.slice(0, 50) };
  });
}
