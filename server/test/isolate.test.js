import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMonthsISO, computeDue } from '../src/services/isolate.js';

test('addMonthsISO 月末夹取 与 到期计算', () => {
  assert.equal(addMonthsISO('2024-01-15', 12), '2025-01-15');
  assert.equal(addMonthsISO('2024-01-31', 1), '2024-02-29');   // 闰年月末夹取
  assert.equal(addMonthsISO('2023-01-31', 1), '2023-02-28');
  const d = computeDue('2024-06-01', 12, '2026-05-01');
  assert.equal(d.due_date, '2025-06-01'); assert.equal(d.overdue, true);
});
