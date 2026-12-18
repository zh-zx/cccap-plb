'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PrintDeduper, WINDOW_MS, MAX_RECENT } = require('../dedup');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 场景 B1-1：同 jobId + 同 attempt 的重复消息（服务端重发/重放）
test('same attempt duplicate: short-circuit within window, allowed again after expiry', async () => {
  const d = new PrintDeduper({ windowMs: 60 });
  assert.equal(d.admit({ jobId: 'j1', attempt: 1 }), 'ok');
  assert.equal(d.shouldRun({ jobId: 'j1', attempt: 1 }), true);
  d.done('j1', 1);
  // 5 分钟短窗内（此处 60ms 模拟）再来的同键消息：短路回执 completed，不打印
  assert.equal(d.admit({ jobId: 'j1', attempt: 1 }), 'skip-duplicate');
  await sleep(80);
  // 窗口过期后放行（真实重派发）
  assert.equal(d.admit({ jobId: 'j1', attempt: 1 }), 'ok');
});

// 场景 B1-2：attempt=1 仍在队、服务端已改派 attempt=2 —— 只跑新的，总出纸一次
test('old attempt queued + newer attempt arrives: only newer prints', () => {
  const d = new PrintDeduper();
  assert.equal(d.admit({ jobId: 'j', attempt: 1 }), 'ok');
  assert.equal(d.admit({ jobId: 'j', attempt: 2 }), 'ok');
  // 旧 attempt 到队头：有更新的在队 → 丢弃（不打印、不回执）
  assert.equal(d.shouldRun({ jobId: 'j', attempt: 1 }), false);
  d.done('j', 1); // main.js 丢弃路径按已完成登记短窗
  // 新 attempt 正常执行
  assert.equal(d.shouldRun({ jobId: 'j', attempt: 2 }), true);
  d.done('j', 2);
  // 迟到的两条重复消息都只短路回执，绝不二次出纸
  assert.equal(d.admit({ jobId: 'j', attempt: 1 }), 'skip-duplicate');
  assert.equal(d.admit({ jobId: 'j', attempt: 2 }), 'skip-duplicate');
});

// 场景 B1-3：attempt=1 已完成（回执丢失但本机已打），服务端重派 attempt=2 —— 正常补打
test('attempt 1 completed then attempt 2 redispatched: newer prints normally', () => {
  const d = new PrintDeduper();
  assert.equal(d.admit({ jobId: 'j', attempt: 1 }), 'ok');
  assert.equal(d.shouldRun({ jobId: 'j', attempt: 1 }), true);
  d.done('j', 1);
  assert.equal(d.admit({ jobId: 'j', attempt: 2 }), 'ok');
  assert.equal(d.shouldRun({ jobId: 'j', attempt: 2 }), true);
  d.done('j', 2);
});

// 场景 B1-4：新 attempt 先到队并先执行完，旧 attempt 才到队头（乱序兜底）——旧的不再二次出纸
test('newer attempt finished first, stale attempt reaches head later: dropped', () => {
  const d = new PrintDeduper();
  d.admit({ jobId: 'j', attempt: 2 });
  d.admit({ jobId: 'j', attempt: 1 });
  assert.equal(d.shouldRun({ jobId: 'j', attempt: 2 }), true);
  d.done('j', 2);
  assert.equal(d.shouldRun({ jobId: 'j', attempt: 1 }), false);
  d.done('j', 1);
  assert.equal(d.admit({ jobId: 'j', attempt: 1 }), 'skip-duplicate');
});

// 场景 B1-5：不同 jobId 互不影响；无 attempt（旧协议消息）不参与新旧比较
test('independent jobs and attempt-less messages stay unaffected', () => {
  const d = new PrintDeduper();
  d.admit({ jobId: 'a', attempt: 1 });
  d.admit({ jobId: 'b', attempt: 1 });
  assert.equal(d.shouldRun({ jobId: 'a', attempt: 1 }), true);
  assert.equal(d.shouldRun({ jobId: 'b', attempt: 1 }), true);
  d.done('a', 1);
  // 无 attempt 的重复消息靠短窗键（attempt=''）短路
  assert.equal(d.admit({ jobId: 'c' }), 'ok');
  d.done('c');
  assert.equal(d.admit({ jobId: 'c' }), 'skip-duplicate');
  assert.equal(d.admit({ jobId: 'c', attempt: 1 }), 'ok'); // 不同键互不影响
});

// 场景 B1-6：短窗 FIFO 上限，防内存膨胀
test('recent window capped at maxRecent (FIFO eviction)', () => {
  const d = new PrintDeduper({ maxRecent: 3 });
  for (let i = 1; i <= 4; i++) {
    d.admit({ jobId: `k${i}`, attempt: 1 });
    d.shouldRun({ jobId: `k${i}`, attempt: 1 });
    d.done(`k${i}`, 1);
  }
  assert.equal(d.recentPrinted.size, 3);
  assert.equal(d.admit({ jobId: 'k1', attempt: 1 }), 'ok'); // 最先写入的已被挤出
  assert.equal(d.admit({ jobId: 'k4', attempt: 1 }), 'skip-duplicate');
});

test('constants sanity', () => {
  assert.equal(WINDOW_MS, 5 * 60 * 1000);
  assert.equal(MAX_RECENT, 200);
});

// ---------------------------------------------------------------------------
// v1.30.7（P1-16/P1-17）：等待中/执行中重复、真实结果记录、结果回放
// ---------------------------------------------------------------------------

test('P1-16: duplicate while queued or in-flight is rejected (no second admission)', () => {
  const d = new PrintDeduper();
  // 等待中（已 admit、未 shouldRun）重复消息
  assert.equal(d.admit({ jobId: 'jq', attempt: 1 }), 'ok');
  assert.equal(d.admit({ jobId: 'jq', attempt: 1 }), 'skip-duplicate');
  // 尚无真实结果可回放（不得伪造 completed）
  assert.equal(d.resultOf('jq', 1), null);
  assert.equal(d.isPending('jq', 1), true);
  // 执行中（shouldRun 已通过、未 done）重复消息
  assert.equal(d.shouldRun({ jobId: 'jq', attempt: 1 }), true);
  assert.equal(d.isPending('jq', 1), true);
  assert.equal(d.admit({ jobId: 'jq', attempt: 1 }), 'skip-duplicate');
  assert.equal(d.resultOf('jq', 1), null);
  d.done('jq', 1, { status: 'completed' });
  assert.equal(d.isPending('jq', 1), false);
  assert.deepEqual(d.resultOf('jq', 1), { status: 'completed', error: null });
});

test('P1-17: done records the real outcome and resultOf replays it verbatim', () => {
  const d = new PrintDeduper();
  d.admit({ jobId: 'ok', attempt: 1 }); d.shouldRun({ jobId: 'ok', attempt: 1 });
  d.done('ok', 1, { success: true });
  assert.deepEqual(d.resultOf('ok', 1), { status: 'completed', error: null });

  d.admit({ jobId: 'bad', attempt: 1 }); d.shouldRun({ jobId: 'bad', attempt: 1 });
  d.done('bad', 1, { success: false, error: '缺纸' });
  assert.deepEqual(d.resultOf('bad', 1), { status: 'error', error: '缺纸' });

  d.admit({ jobId: 'err', attempt: 1 }); d.shouldRun({ jobId: 'err', attempt: 1 });
  d.done('err', 1, { status: 'error', error: '驱动失败' });
  assert.deepEqual(d.resultOf('err', 1), { status: 'error', error: '驱动失败' });

  d.admit({ jobId: 'can', attempt: 1 }); d.shouldRun({ jobId: 'can', attempt: 1 });
  d.done('can', 1, { status: 'cancelled' });
  assert.deepEqual(d.resultOf('can', 1), { status: 'cancelled', error: null });

  // 兼容旧调用：done 省略结果按 completed 登记
  d.admit({ jobId: 'legacy', attempt: 1 }); d.shouldRun({ jobId: 'legacy', attempt: 1 });
  d.done('legacy', 1);
  assert.deepEqual(d.resultOf('legacy', 1), { status: 'completed', error: null });
});

test('P1-17: dropped attempt records no replayable result (never reported as completed)', () => {
  const d = new PrintDeduper();
  d.admit({ jobId: 'jd', attempt: 1 });
  d.admit({ jobId: 'jd', attempt: 2 });
  assert.equal(d.shouldRun({ jobId: 'jd', attempt: 1 }), false);
  d.done('jd', 1, { dropped: true });
  assert.equal(d.resultOf('jd', 1), null);
  assert.equal(d.admit({ jobId: 'jd', attempt: 1 }), 'skip-duplicate');
  // 新 attempt 照常执行并记录真实结果
  assert.equal(d.shouldRun({ jobId: 'jd', attempt: 2 }), true);
  d.done('jd', 2, { status: 'completed' });
  assert.deepEqual(d.resultOf('jd', 2), { status: 'completed', error: null });
});

test('P1-17: outcomes expire with the window and are evicted together with recentPrinted FIFO', async () => {
  const d = new PrintDeduper({ windowMs: 50 });
  d.admit({ jobId: 'exp', attempt: 1 }); d.shouldRun({ jobId: 'exp', attempt: 1 });
  d.done('exp', 1, { status: 'error', error: 'x' });
  assert.deepEqual(d.resultOf('exp', 1), { status: 'error', error: 'x' });
  await sleep(70);
  assert.equal(d.resultOf('exp', 1), null);
  assert.equal(d.recentPrinted.size, 0);
  assert.equal(d.outcomes.size, 0);

  const f = new PrintDeduper({ maxRecent: 3 });
  for (let i = 1; i <= 4; i++) {
    f.admit({ jobId: `k${i}`, attempt: 1 });
    f.shouldRun({ jobId: `k${i}`, attempt: 1 });
    f.done(`k${i}`, 1, { status: i === 1 ? 'error' : 'completed' });
  }
  assert.equal(f.recentPrinted.size, 3);
  assert.equal(f.outcomes.size, 3);
  assert.equal(f.resultOf('k1', 1), null); // 被挤出后不再回放旧结果
  assert.deepEqual(f.resultOf('k4', 1), { status: 'completed', error: null });
});

test('P1-16: attempt ordering still drops older attempts and tolerates attempt-less messages', () => {
  const d = new PrintDeduper();
  d.admit({ jobId: 'ord', attempt: 2 });
  d.admit({ jobId: 'ord', attempt: 1 });
  assert.equal(d.admit({ jobId: 'ord', attempt: 2 }), 'skip-duplicate'); // 等待中重复新 attempt 也被拦
  assert.equal(d.shouldRun({ jobId: 'ord', attempt: 1 }), false);
  assert.equal(d.shouldRun({ jobId: 'ord', attempt: 2 }), true);
  // attempt 0（迁移前任务首次新版派发）可正常执行
  d.admit({ jobId: 'zero', attempt: 0 });
  assert.equal(d.shouldRun({ jobId: 'zero', attempt: 0 }), true);
  d.done('zero', 0, { status: 'completed' });
  assert.deepEqual(d.resultOf('zero', 0), { status: 'completed', error: null });
});
