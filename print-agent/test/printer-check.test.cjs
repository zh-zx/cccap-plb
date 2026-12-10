'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setEnumeratedPrinters, checkLocalPrinter } = require('../printer-check');

// v1.30.3（B4/P1-09A，拍板⑥）代理端半边：消息里明确指定打印机时，必须在最近一次
// 上报的系统队列里找得到；找不到（含空清单）一律拒绝，避免驱动/BarTender 回落到默认打印机。

test('空清单 fail-closed：明确拒绝，提示不会落到默认打印机', () => {
  setEnumeratedPrinters([]);
  const r = checkLocalPrinter('Zebra ZT230');
  assert.equal(r.ok, false);
  assert.match(r.error, /尚未枚举到任何系统打印机/);
  assert.match(r.error, /不会落到默认打印机/);
  // 修复前此处 return { ok: true }，BarTender 会把任务落到默认打印机打错纸
});

test('命中 id 或 name（大小写不敏感）放行；未命中拒绝并给出可用系统队列', () => {
  setEnumeratedPrinters([
    { id: 'Zebra ZT230', name: 'Zebra ZT230' },
    { id: 'Microsoft Print to PDF', name: 'Microsoft Print to PDF' },
  ]);
  assert.deepEqual(checkLocalPrinter('Zebra ZT230'), { ok: true, id: 'Zebra ZT230' });
  // 大小写不敏感：命中后带回归一化前的真实 id
  assert.deepEqual(checkLocalPrinter('zebra zt230'), { ok: true, id: 'Zebra ZT230' });
  const miss = checkLocalPrinter('HP LaserJet');
  assert.equal(miss.ok, false);
  assert.match(miss.error, /本机没有打印机/);
  assert.match(miss.error, /已拒绝打印/);
  assert.match(miss.error, /Zebra ZT230/); // 报错里列出可用队列，方便现场核对
});

test('未指定打印机（走系统默认）不受限', () => {
  setEnumeratedPrinters([]);
  assert.deepEqual(checkLocalPrinter(''), { ok: true });
  assert.deepEqual(checkLocalPrinter(null), { ok: true });
  assert.deepEqual(checkLocalPrinter('   '), { ok: true });
});

test('上报里 id/name 任一存在即可命中（空值不计入匹配池）', () => {
  setEnumeratedPrinters([{ id: '', name: 'BarTender Printer 1' }]);
  assert.equal(checkLocalPrinter('BarTender Printer 1').ok, true);
  setEnumeratedPrinters([{ id: 'Queue#1', name: '' }]);
  assert.equal(checkLocalPrinter('Queue#1').ok, true);
});
