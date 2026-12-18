'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PrintDeduper } = require('../dedup');
const { createPrintQueue } = require('../print-queue');

const tick = () => new Promise((r) => setImmediate(r));
const norm = (result) => ({ status: result.status || (result.success ? 'completed' : 'error'), error: result.error || null });

// 与 main.js 行为一致的替身：handlePrintJob 执行一次「打印」，回报结果并登记去重结果。
function makeHarness({ printImpl } = {}) {
  const deduper = new PrintDeduper();
  const handled = [];
  const receipts = [];
  const logs = [];
  const notifyUpdate = async (jobId, result, attempt) => { receipts.push({ jobId, attempt, ...norm(result) }); };
  const queue = createPrintQueue({
    deduper,
    handlePrintJob: async (msg) => {
      handled.push({ jobId: msg.jobId, attempt: msg.attempt });
      const result = printImpl ? await printImpl(msg) : { success: true };
      await notifyUpdate(msg.jobId, result, msg.attempt);
      deduper.done(msg.jobId, msg.attempt, result.success
        ? { status: 'completed' }
        : { status: 'error', error: result.error || null });
    },
    notifyUpdate,
    log: (line) => logs.push(line),
  });
  return { deduper, handled, receipts, logs, queue };
}

test('queue: duplicate arriving while queued is ignored — prints once, one completed receipt, no premature receipt', async () => {
  const h = makeHarness();
  const msg = { jobId: 'j1', attempt: 1 };
  h.queue.onMessage(msg);
  h.queue.onMessage({ ...msg });
  assert.equal(h.receipts.length, 0, '等待中重复消息不得提前回执');
  await h.queue.chain;
  await tick();
  assert.equal(h.handled.length, 1);
  assert.equal(h.receipts.length, 1);
  assert.deepEqual(h.receipts[0], { jobId: 'j1', attempt: 1, status: 'completed', error: null });
  assert.deepEqual(h.deduper.resultOf('j1', 1), { status: 'completed', error: null });
});

test('queue: duplicate arriving while in-flight is ignored — still prints once', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = makeHarness({ printImpl: async () => { await gate; return { success: true }; } });
  const msg = { jobId: 'j2', attempt: 1 };
  h.queue.onMessage(msg);
  await tick(); // 让第一条真正开始执行（in-flight）
  assert.equal(h.handled.length, 1);
  assert.equal(h.deduper.isPending('j2', 1), true);
  h.queue.onMessage({ ...msg }); // 执行中重复消息
  assert.equal(h.receipts.length, 0, '执行中重复消息不得提前回执');
  release();
  await h.queue.chain;
  await tick();
  assert.equal(h.handled.length, 1, '执行中重复消息不得再次打印');
  assert.equal(h.receipts.filter((r) => r.status === 'completed').length, 1);
  assert.equal(h.receipts.filter((r) => r.status === 'error').length, 0);
});

test('queue: duplicate after completed replays completed receipt without printing again', async () => {
  const h = makeHarness();
  h.queue.onMessage({ jobId: 'j3', attempt: 1 });
  await h.queue.chain;
  h.queue.onMessage({ jobId: 'j3', attempt: 1 });
  await tick();
  assert.equal(h.handled.length, 1);
  assert.equal(h.receipts.length, 2);
  assert.deepEqual(h.receipts[1], { jobId: 'j3', attempt: 1, status: 'completed', error: null });
});

test('queue: duplicate after failure replays error (never completed), no second print', async () => {
  const h = makeHarness({ printImpl: async () => ({ success: false, error: '缺纸' }) });
  h.queue.onMessage({ jobId: 'j4', attempt: 1 });
  await h.queue.chain;
  h.queue.onMessage({ jobId: 'j4', attempt: 1 });
  await tick();
  assert.equal(h.handled.length, 1);
  assert.equal(h.receipts.length, 2);
  assert.equal(h.receipts[0].status, 'error');
  assert.equal(h.receipts[0].error, '缺纸');
  assert.deepEqual(h.receipts[1], { jobId: 'j4', attempt: 1, status: 'error', error: '缺纸' });
  assert.ok(!h.receipts.some((r) => r.status === 'completed'), '失败任务绝不能被回放成 completed');
});

test('queue: cancelled job reports cancelled once and replays cancelled on duplicate', async () => {
  const deduper = new PrintDeduper();
  const handled = [];
  const receipts = [];
  const notifyUpdate = async (jobId, result, attempt) => { receipts.push({ jobId, attempt, ...norm(result) }); };
  const queue = createPrintQueue({
    deduper,
    handlePrintJob: async (msg) => {
      handled.push(msg);
      await notifyUpdate(msg.jobId, { status: 'cancelled' }, msg.attempt);
      deduper.done(msg.jobId, msg.attempt, { status: 'cancelled' });
    },
    notifyUpdate,
  });
  await queue.onMessage({ jobId: 'j5', attempt: 1 });
  await tick();
  await queue.onMessage({ jobId: 'j5', attempt: 1 });
  await tick();
  assert.equal(handled.length, 1);
  assert.equal(receipts.length, 2);
  assert.equal(receipts[0].status, 'cancelled');
  assert.deepEqual(receipts[1], { jobId: 'j5', attempt: 1, status: 'cancelled', error: null });
  assert.ok(!receipts.some((r) => r.status === 'completed'));
});

test('queue: older attempt superseded by newer one is dropped — no print, no receipt; duplicate of dropped also silent', async () => {
  const h = makeHarness();
  // 两条同时到达（attempt=1 在前、attempt=2 在后）：出队时旧 attempt 发现有更新的在队 → 丢弃
  h.queue.onMessage({ jobId: 'j6', attempt: 1 });
  h.queue.onMessage({ jobId: 'j6', attempt: 2 });
  await h.queue.chain;
  await tick();
  assert.deepEqual(h.handled, [{ jobId: 'j6', attempt: 2 }]);
  assert.deepEqual(h.receipts, [{ jobId: 'j6', attempt: 2, status: 'completed', error: null }]);
  assert.equal(h.deduper.resultOf('j6', 1), null);
  // 被丢弃的旧 attempt 重复消息：静默忽略，不打印、不回执
  h.queue.onMessage({ jobId: 'j6', attempt: 1 });
  await tick();
  assert.deepEqual(h.handled, [{ jobId: 'j6', attempt: 2 }]);
  assert.equal(h.receipts.length, 1);
});

test('queue: handler throwing unexpectedly reports error exactly once and never completed', async () => {
  const deduper = new PrintDeduper();
  const receipts = [];
  const logs = [];
  const queue = createPrintQueue({
    deduper,
    handlePrintJob: async () => { throw new Error('boom'); },
    notifyUpdate: async (jobId, result, attempt) => { receipts.push({ jobId, attempt, ...norm(result) }); },
    log: (line) => logs.push(line),
  });
  queue.onMessage({ jobId: 'j8', attempt: 1 });
  await queue.chain;
  await tick();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'error');
  assert.match(receipts[0].error, /boom/);
  // 重复消息回放 error，不重跑 handler、不报 completed
  queue.onMessage({ jobId: 'j8', attempt: 1 });
  await tick();
  assert.equal(receipts.length, 2);
  assert.equal(receipts[1].status, 'error');
  assert.ok(!receipts.some((r) => r.status === 'completed'));
  assert.ok(logs.some((l) => /执行异常/.test(l)));
});

test('queue: reconnect replay of a failed job replays the stored error; independent jobs still print normally', async () => {
  const h = makeHarness({ printImpl: async (msg) => (msg.jobId === 'fail' ? { success: false, error: '离线' } : { success: true }) });
  h.queue.onMessage({ jobId: 'fail', attempt: 3 });
  h.queue.onMessage({ jobId: 'ok', attempt: 1 });
  await h.queue.chain;
  await tick();
  assert.deepEqual(h.handled, [{ jobId: 'fail', attempt: 3 }, { jobId: 'ok', attempt: 1 }]);
  // 代理重连后服务端重放同 attempt 的失败消息：只回放 error，不重打
  h.queue.onMessage({ jobId: 'fail', attempt: 3 });
  h.queue.onMessage({ jobId: 'ok', attempt: 1 });
  await tick();
  assert.deepEqual(h.handled, [{ jobId: 'fail', attempt: 3 }, { jobId: 'ok', attempt: 1 }]);
  assert.deepEqual(h.receipts.slice(2), [
    { jobId: 'fail', attempt: 3, status: 'error', error: '离线' },
    { jobId: 'ok', attempt: 1, status: 'completed', error: null },
  ]);
});
