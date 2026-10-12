import { get, run } from '../db/connection.js';
import { normalizeSample } from './fta.js';

// 结果导入：按样品号合并基因型(去重)+状态(Failed优先)，回填测序日期。返回 'inserted'/'skipped'
export function applyResultRow(row, mapping) {
  const key = String(row[mapping.key] ?? '').trim();
  const existing = get('SELECT id,genotype_json,result_status FROM fta_sample WHERE sample_no=?', [key]);
  if (!existing) return 'skipped';
  const incoming = normalizeSample({ genotype: row[mapping.genotype], result_status: '未结果' });
  const prev = JSON.parse(existing.genotype_json || '[]');
  const merged = [...new Set([...prev, ...JSON.parse(incoming.genotype_json)])];
  let result_status = existing.result_status;
  if (incoming.result_status === 'Failed') result_status = 'Failed';
  else if (incoming.genotype_json !== '[]' && result_status === '未结果') result_status = '成功';
  if (incoming.result_status === '存疑' && result_status !== 'Failed') result_status = '存疑';
  const date = row[mapping.date];
  run(`UPDATE fta_sample SET genotype_json=?, result_status=?, seq_status=?, seq_date=COALESCE(?, seq_date), updated_at=datetime('now') WHERE id=?`,
    [JSON.stringify(merged), result_status, '完成', date || null, existing.id]);
  return 'inserted';
}
