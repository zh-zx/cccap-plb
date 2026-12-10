'use strict';

// ---------------------------------------------------------------------------
// v1.30.2（B1）代理端打印去重 PrintDeduper
// ---------------------------------------------------------------------------
// 背景：服务端派发已改为「条件抢占 + attempt 自增」（v1.29.2），回执按 attempt 对照。
// 但代理队列内部对外不可见，两类重复消息仍可能在本机串行队列里各打一次纸：
//   1) 同 jobId + 同 attempt 的重复派发消息（服务端重发/重放）；
//   2) 旧 attempt 补跑：attempt=1 还在本机队列未跑，服务端已抢占改派 attempt=2，
//      两条都到队 —— 若都执行则同一任务出两张纸，且 attempt=1 的迟到回执必被服务端拒绝。
// 因此在代理端做最终裁决（服务端无法看到代理队列）：
//   admit(msg)      入队时判定：同 jobId+attempt 在 5 分钟短窗内已完成 → 'skip-duplicate'
//                   （调用方短路回执 completed，不打印）；否则入队并登记「该 attempt 已排队」。
//   shouldRun(msg)  出队时判定：同 jobId 还有更新的 attempt 在队 → 丢弃本条（不打印、不回执），
//                   并按已完成登记短窗（迟到的重复旧 attempt 之后只短路回执，不再打印）。
//   done(jobId, attempt) 任务收尾（成功/失败/取消）登记 5 分钟短窗并清队列登记。
// 与打印安全门禁无关：不影响任何出纸字节、协议校验或取消语义；只决定「这一条消息要不要打印」。
// ---------------------------------------------------------------------------

const WINDOW_MS = 5 * 60 * 1000;
const MAX_RECENT = 200;

class PrintDeduper {
  constructor({ windowMs = WINDOW_MS, maxRecent = MAX_RECENT } = {}) {
    this.windowMs = windowMs;
    this.maxRecent = maxRecent;
    this.recentPrinted = new Map(); // `${jobId}::${attempt ?? ''}` -> 过期时间戳（FIFO 上限 maxRecent）
    this.queuedAttempts = new Map(); // jobId -> Set(attempt ?? '')（当前仍在队列等待的 attempt）
  }

  _key(jobId, attempt) {
    return `${String(jobId || '')}::${attempt === undefined || attempt === null ? '' : attempt}`;
  }

  // 消息入队前调用。返回 'ok'（正常入队）或 'skip-duplicate'（短窗内同键已完成：调用方应短路回执 completed，不入队不打印）。
  admit(msg) {
    const jobId = String((msg && msg.jobId) || '');
    if (!jobId) return 'ok';
    const key = this._key(jobId, msg.attempt);
    const until = this.recentPrinted.get(key);
    if (until !== undefined) {
      if (until > Date.now()) return 'skip-duplicate';
      this.recentPrinted.delete(key);
    }
    let set = this.queuedAttempts.get(jobId);
    if (!set) { set = new Set(); this.queuedAttempts.set(jobId, set); }
    set.add(msg.attempt === undefined || msg.attempt === null ? '' : msg.attempt);
    return 'ok';
  }

  // 出队执行前调用。返回 true = 正常打印；false = 同 jobId 有更新的 attempt
  // （仍在队列，或短窗内已完成）→ 丢弃本条（不打印、不回执）。
  // 无论结果如何，本 attempt 都视为「已离开队列」。
  shouldRun(msg) {
    const jobId = String((msg && msg.jobId) || '');
    if (!jobId) return true;
    const attempt = msg && msg.attempt !== undefined && msg.attempt !== null ? msg.attempt : '';
    const mine = Number(attempt);
    const set = this.queuedAttempts.get(jobId);
    if (set) {
      set.delete(attempt);
      if (!set.size) this.queuedAttempts.delete(jobId);
    }
    const now = Date.now();
    // a) 同 jobId 有更新的 attempt 近期已完成（短窗内，含「新 attempt 先跑完」的乱序兜底）→ 丢弃。
    const prefix = `${jobId}::`;
    for (const [k, until] of this.recentPrinted) {
      if (until <= now) continue;
      if (!k.startsWith(prefix)) continue;
      const n = Number(k.slice(prefix.length));
      if (Number.isFinite(n) && Number.isFinite(mine) && n > mine) return false;
    }
    // b) 同 jobId 还有更新的 attempt 在队 → 丢弃（让新 attempt 单次出纸单次回执）。
    if (set && Number.isFinite(mine)) {
      for (const other of set) {
        const n = Number(other);
        if (Number.isFinite(n) && n > mine) return false;
      }
    }
    return true;
  }

  // 任务收尾调用（含取消与「shouldRun 丢弃」路径）：清队列登记并把本键记入短窗。
  done(jobId, attempt) {
    const jobIdStr = String(jobId || '');
    if (!jobIdStr) return;
    const attemptKey = attempt === undefined || attempt === null ? '' : attempt;
    const set = this.queuedAttempts.get(jobIdStr);
    if (set) {
      set.delete(attemptKey);
      if (!set.size) this.queuedAttempts.delete(jobIdStr);
    }
    this.recentPrinted.set(this._key(jobIdStr, attempt), Date.now() + this.windowMs);
    while (this.recentPrinted.size > this.maxRecent) {
      const first = this.recentPrinted.keys().next().value;
      if (first === undefined) break;
      this.recentPrinted.delete(first);
    }
  }
}

module.exports = { PrintDeduper, WINDOW_MS, MAX_RECENT };
