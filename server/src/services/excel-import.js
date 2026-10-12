import * as XLSX from 'xlsx';
import crypto from 'crypto';
import { run, tx } from '../db/connection.js';

export function parseExcel(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet, { defval: '' });
}

// 通用导入骨架：留存原始行审计 + 事务内逐行处理。具体域表在阶段1/2提供 applyRow。
export function importRows({ filename, target, rows, mapping, mode, userId, applyRow }) {
  const uploadId = crypto.randomUUID();
  const headers = rows.length ? Object.keys(rows[0]) : [];
  run('INSERT INTO excel_upload (id, filename, row_count, import_mode, target, raw_columns_json, raw_rows_json, mapping_json, uploaded_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [uploadId, filename, rows.length, mode, target, JSON.stringify(headers), JSON.stringify(rows), JSON.stringify(mapping || {}), userId || '']);
  const results = { inserted: 0, skipped: 0, errors: [] };
  tx(() => {
    for (const row of rows) {
      try {
        const r = applyRow(row);
        if (r === 'skipped') results.skipped++; else results.inserted++;
      } catch (e) { results.errors.push({ row, error: e.message }); }
    }
  });
  return { uploadId, ...results };
}
