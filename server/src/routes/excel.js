import * as XLSX from 'xlsx';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { parseExcel, importRows } from '../services/excel-import.js';
import { applyResultRow } from '../services/fta-import.js';
import { applyIsolateRow } from '../services/isolate-import.js';
import { applyBatchRow, applySampleRow } from '../services/fta-import-excel.js';
import { writeAudit } from '../lib/audit.js';
import { getSettingInt } from '../db/settings.js';
import { readPartWithLimit } from '../lib/upload-safety.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// 导入模板表头（须与导入端默认表头一致，保证按表头名自动映射）
const TEMPLATES = {
  isolate: ['菌株号', '分离年份', '地区', '省/州', '寄主', '来源院所', '最近活化日期', '备注'],
  fta_batch: ['批次号', '发卡日期', '发卡年份', '卡片类型', '发卡数量', '编号起', '编号止', '领用人', '地区', '联系方式', '收件地址', '快递公司', '快递单号', '备注'],
  fta_sample: ['样品编号', '卡片编号', '孔位', '寄主', '品种', '采样人', '采集年', '采集月', '采集日', '邻近城镇', '经度', '纬度', '地区', '省份', '旧卡片编号', '备注', '基因型', '结果状态'],
};

export default async function excelRoutes(fastify) {
  fastify.post('/api/excel/preview', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.status(400).send({ error: '没有文件' });
    const maxMb = getSettingInt('upload.max_mb', 30);
    let buf;
    try { buf = await readPartWithLimit(file, maxMb * 1024 * 1024); }
    catch { return reply.status(413).send({ error: `文件超过上传上限（${maxMb}MB）` }); }
    const rows = parseExcel(buf);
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
    const gpsIssues = [];   // fta_sample：被拒的经纬度明细（非数字 / 超范围），导入结果回显用
    let sampleRowSeq = 0;
    if (target === 'fta_result') {
      applyRow = (row) => applyResultRow(row, mapping);
    } else if (target === 'isolate') {
      const keyCol = mapping?.key || '菌株号';
      const headers = rows.length ? Object.keys(rows[0]) : [];
      if (!headers.includes(keyCol)) return reply.status(400).send({ error: `缺少「${keyCol}」列` });
      applyRow = (row) => applyIsolateRow(row, mapping);
    } else if (target === 'fta_batch' || target === 'fta_sample') {
      const keyCol = mapping?.key || (target === 'fta_batch' ? '批次号' : '样品编号');
      const headers = rows.length ? Object.keys(rows[0]) : [];
      if (!headers.includes(keyCol)) return reply.status(400).send({ error: `缺少「${keyCol}」列` });
      applyRow = (row) => (target === 'fta_batch'
        ? applyBatchRow(row, mapping)
        : applySampleRow(row, mapping, { rowNo: (++sampleRowSeq) + 1, gpsIssues })); // +1：第 1 行是表头
    } else {
      return reply.status(400).send({ error: '该 target 暂未支持' });
    }

    const out = importRows({ filename: `${target}-import`, target, rows, mapping, mode: mode || 'merge', userId: req.user.id,
      applyRow });
    writeAudit({ table: 'excel_upload', recordId: out.uploadId, action: 'IMPORT', req, after: { target, rows: rows.length, updated: out.inserted } });

    // 经纬度诊断（v1.30.5）：被拒的值不再静默丢弃 —— 全量回显，并对「纬度列出现 >90」给出两列填反的强警告
    const gpsRejected = gpsIssues;
    const warnings = [];
    const outOfRange = gpsIssues.filter(g => g.reason === 'out_of_range');
    const notNumber = gpsIssues.filter(g => g.reason === 'not_number');
    const latOut = outOfRange.filter(g => g.field === 'latitude');
    if (latOut.length) {
      const vals = [...new Set(latOut.map(g => g.value))].slice(0, 3).join('、');
      warnings.push(`疑似「经度 / 纬度」两列填反：本批有 ${latOut.length} 行的「纬度」超过 ±90（如 ${vals}）。纬度最大只能是 90，这些数更像是经度——被拒的值没有写入，原有坐标保持不变。请核对原表列顺序，改正后重新导入即可覆盖（未提供的列不受影响）。`);
    } else if (outOfRange.length) {
      warnings.push(`本批有 ${outOfRange.length} 个经纬度超出合法范围被忽略（经度 ±180、纬度 ±90），原有坐标保持不变，请核对原表。`);
    }
    if (notNumber.length) {
      const vals = [...new Set(notNumber.map(g => g.value))].slice(0, 3).join('、');
      warnings.push(`本批有 ${notNumber.length} 个经纬度不是数字被忽略（如 ${vals}），原有坐标保持不变，请核对原表。`);
    }
    return {
      uploadId: out.uploadId, updated: out.inserted, skipped: out.skipped,
      errors: out.errors.slice(0, 50), errorsTotal: out.errors.length, errorsTruncated: out.errors.length > 50,
      gpsRejected, gpsRejectedTotal: gpsIssues.length, warnings,
    };
  });
}
