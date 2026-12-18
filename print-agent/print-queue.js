'use strict';

// ---------------------------------------------------------------------------
// v1.30.7（P1-16/P1-17）代理端打印调度包装 createPrintQueue
// ---------------------------------------------------------------------------
// 把「去重判定 + 串行队列 + 回执回放」从 Electron 主进程（main.js）抽离成纯 CommonJS 模块，
// 便于单测覆盖：等待中、执行中、已完成、失败、取消、被更新 attempt 取代、重复收到、回执回放。
// 主进程只负责注入真实依赖：
//   deduper         PrintDeduper 实例（dedup.js）
//   handlePrintJob  实际执行打印并回报的异步函数（必须自行调用 deduper.done 记录真实结果）
//   notifyUpdate    向服务端回报状态（jobId, { status, error }, attempt）→ Promise
//   log             日志函数
// 行为约定：
//   1) admit 返回 'skip-duplicate'：
//      - 该 attempt 已完成/失败/取消（短窗内）→ 按 resultOf 回放真实结果回执（绝不把失败报成 completed）；
//      - 该 attempt 正在排队/执行中，或已被更新的 attempt 取代（未执行）→ 只记日志，不打印、不回执。
//   2) admit 返回 'ok'：进入串行队列（全局一条 Promise 链，保证同一时刻只驱动一个隐藏打印窗口）；
//      出队时 shouldRun 为 false（有更新的 attempt 在队/已处理）→ 登记 dropped，不打印、不回执；
//      执行中抛错 → 若该 attempt 仍未收尾，如实回报 error 并登记，防止服务端长期停在 queued。
// ---------------------------------------------------------------------------

function createPrintQueue({ deduper, handlePrintJob, notifyUpdate, log = () => {} }) {
  let chain = Promise.resolve();

  function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return chain;
    const jobId = msg.jobId;
    const attempt = msg.attempt;
    const verdict = deduper.admit(msg);
    if (verdict === 'skip-duplicate') {
      const prior = deduper.resultOf(jobId, attempt);
      if (prior) {
        log(`Print job ${jobId} attempt=${attempt ?? 'N/A'} 去重：该 attempt 已处理过，回放真实结果 ${prior.status}（不打印）。`);
        try {
          return Promise.resolve(notifyUpdate(jobId, { status: prior.status, error: prior.error || null }, attempt)).catch(() => {});
        } catch (e) {
          log(`Print job ${jobId} 回执回放异常: ${e && e.message ? e.message : e}`);
          return chain;
        }
      }
      log(`Print job ${jobId} attempt=${attempt ?? 'N/A'} 去重：该 attempt 正在排队/执行或已被更新的 attempt 取代，忽略重复消息（不打印、不回执）。`);
      return chain;
    }
    chain = chain
      .then(async () => {
        if (!deduper.shouldRun(msg)) {
          log(`Print job ${jobId} attempt=${attempt ?? 'N/A'} 去重：同任务已有更新的 attempt 在队，丢弃本条（不打印、不回执）。`);
          deduper.done(jobId, attempt, { dropped: true });
          return;
        }
        try {
          await handlePrintJob(msg);
        } catch (e) {
          const errMsg = e && e.message ? e.message : String(e);
          log(`Print job ${jobId} 执行异常: ${errMsg}`);
          // 防御性兜底：任务若仍未收尾，如实回报 error（绝不报成功）并登记，避免服务端长期 queued。
          if (deduper.isPending(jobId, attempt)) {
            try { await notifyUpdate(jobId, { status: 'error', error: errMsg }, attempt); } catch (_) { /* 已尽力 */ }
            deduper.done(jobId, attempt, { status: 'error', error: errMsg });
          }
        }
      })
      .catch((e) => log(`Print queue error: ${e && e.message ? e.message : e}`));
    return chain;
  }

  return {
    onMessage,
    get chain() { return chain; },
  };
}

module.exports = { createPrintQueue };
