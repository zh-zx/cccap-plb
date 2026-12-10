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
