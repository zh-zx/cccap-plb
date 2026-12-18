'use strict';

// ---------------------------------------------------------------------------
// v1.30.2（B1）代理端打印去重 PrintDeduper；v1.30.7（P1-16/P1-17）补齐「等待中/执行中」去重与真实结果记录
// ---------------------------------------------------------------------------
// 背景：服务端派发已改为「条件抢占 + attempt 自增」（v1.29.2），回执按 attempt 对照。
// 但代理队列内部对外不可见，两类重复消息仍可能在本机串行队列里各打一次纸：
//   1) 同 jobId + 同 attempt 的重复派发消息（服务端重发/重放/重连补发）；
//   2) 旧 attempt 补跑：attempt=1 还在本机队列未跑，服务端已抢占改派 attempt=2，
//      两条都到队 —— 若都执行则同一任务出两张纸，且 attempt=1 的迟到回执必被服务端拒绝。
// v1.30.7 审计（P1-16/P1-17）补两处漏洞：
//   - P1-16：同一 jobId+attempt 尚在排队（queuedAttempts）或正在执行（inFlight）时，重复消息也必须
//     返回 'skip-duplicate'，不得再次入队/执行（旧实现只看「已完成」短窗，重复消息会双打）。
//   - P1-17：短窗里必须记住该 attempt 的真实执行结果（completed/error/cancelled）与「被丢弃未执行」。
//     重复消息只能按真实结果回放回执；失败/取消/未执行绝不能被短路成 completed。
// 因此（服务端无法看到代理队列，最终裁决在代理端）：
//   admit(msg)           入队时判定：同 jobId+attempt 已完成（短窗内）或在排队/执行中 → 'skip-duplicate'
//                        （调用方按 resultOf 决定回放真实结果或忽略，不打印）；否则入队并登记排队。
//   shouldRun(msg)       出队时判定：同 jobId 还有更新的 attempt 在队/已处理 → 丢弃本条（不打印、不回执）；
//                        正常执行时登记 inFlight（执行中）。
//   done(jobId, attempt, result) 任务收尾（成功/失败/取消/丢弃）登记真实结果与 5 分钟短窗并清登记。
//   resultOf(jobId, attempt) 取短窗内的真实结果：{status, error} | null（未处理完或被丢弃）。
//   isPending(jobId, attempt) 是否仍在排队或执行中（队列异常兜底用）。
// 与打印安全门禁无关：不影响任何出纸字节、协议校验或取消语义；只决定「这一条消息要不要打印 / 回放什么回执」。
// ---------------------------------------------------------------------------

const WINDOW_MS = 5 * 60 * 1000;
const MAX_RECENT = 200;
const RESULT_STATUSES = new Set(['completed', 'error', 'cancelled']);

function normalizeOutcome(result) {
  if (!result || typeof result !== 'object') return { status: 'completed', error: null };
  if (result.dropped) return { dropped: true };
  const rawStatus = result.status || (result.success === false ? 'error' : 'completed');
  if (!RESULT_STATUSES.has(rawStatus)) return { dropped: true };
  const error = rawStatus === 'error' ? (result.error ? String(result.error) : null) : null;
  return { status: rawStatus, error };
}

class PrintDeduper {
  constructor({ windowMs = WINDOW_MS, maxRecent = MAX_RECENT } = {}) {
    this.windowMs = windowMs;
    this.maxRecent = maxRecent;
    this.recentPrinted = new Map(); // `${jobId}::${attemptKey}` -> 过期时间戳（FIFO 上限 maxRecent）
    this.outcomes = new Map(); // 同上键 -> {status, error} | {dropped:true}（与 recentPrinted 同步裁剪）
    this.queuedAttempts = new Map(); // jobId -> Set(attemptKey)（当前仍在队列等待的 attempt）
    this.inFlight = new Set(); // 正在执行（shouldRun 通过后、done 之前）的键
  }

  _attemptKey(attempt) {
    return attempt === undefined || attempt === null ? '' : String(attempt);
  }

  _key(jobId, attempt) {
    return `${String(jobId || '')}::${this._attemptKey(attempt)}`;
  }

  _expire(key, now = Date.now()) {
    const until = this.recentPrinted.get(key);
    if (until === undefined) return false;
    if (until > now) return true;
    this.recentPrinted.delete(key);
    this.outcomes.delete(key);
    return false;
  }

  // 消息入队前调用。返回 'ok'（正常入队）或 'skip-duplicate'（已完成/排队中/执行中，不再入队不打印）。
  admit(msg) {
    const jobId = String((msg && msg.jobId) || '');
    if (!jobId) return 'ok';
    const attemptKey = this._attemptKey(msg.attempt);
    const key = this._key(jobId, msg.attempt);
    if (this._expire(key)) return 'skip-duplicate';
    // P1-16：同 jobId+attempt 已排队或正在执行 → 重复消息，绝不二次入队/执行。
    const queued = this.queuedAttempts.get(jobId);
    if ((queued && queued.has(attemptKey)) || this.inFlight.has(key)) return 'skip-duplicate';
    let set = queued;
    if (!set) { set = new Set(); this.queuedAttempts.set(jobId, set); }
    set.add(attemptKey);
    return 'ok';
  }

  // 出队执行前调用。返回 true = 正常打印（并登记执行中）；false = 同 jobId 有更新的 attempt
  // （仍在队列，或短窗内已处理）→ 丢弃本条（不打印、不回执）。
  // 无论结果如何，本 attempt 都视为「已离开队列」。
  shouldRun(msg) {
    const jobId = String((msg && msg.jobId) || '');
    if (!jobId) return true;
    const attemptKey = this._attemptKey(msg && msg.attempt);
    const key = this._key(jobId, msg && msg.attempt);
    const mine = attemptKey === '' ? NaN : Number(attemptKey); // 无 attempt（旧协议）不参与大小比较
    const set = this.queuedAttempts.get(jobId);
    if (set) {
      set.delete(attemptKey);
      if (!set.size) this.queuedAttempts.delete(jobId);
    }
    const now = Date.now();
    // a) 同 jobId 有更新的 attempt 近期已处理（短窗内，含「新 attempt 先跑完」的乱序兜底）→ 丢弃。
    const prefix = `${jobId}::`;
    for (const [k, until] of this.recentPrinted) {
      if (until <= now) continue;
      if (!k.startsWith(prefix)) continue;
      const raw = k.slice(prefix.length);
      const n = raw === '' ? NaN : Number(raw);
      if (Number.isFinite(n) && Number.isFinite(mine) && n > mine) return false;
    }
    // b) 同 jobId 还有更新的 attempt 在队 → 丢弃（让新 attempt 单次出纸单次回执）。
    if (set && Number.isFinite(mine)) {
      for (const other of set) {
        const n = Number(other);
        if (Number.isFinite(n) && n > mine) return false;
      }
    }
    this.inFlight.add(key);
    return true;
  }

  // 任务收尾调用（含取消、「shouldRun 丢弃」与队列异常兜底）：
  // 清排队/执行中登记，把真实结果记入短窗。result 省略时按 completed 兼容旧调用；
  // 传 {dropped:true} 表示未执行（被更新的 attempt 取代），重复消息不回放任何回执。
  done(jobId, attempt, result) {
    const jobIdStr = String(jobId || '');
    if (!jobIdStr) return;
    const attemptKey = this._attemptKey(attempt);
    const key = this._key(jobIdStr, attempt);
    const set = this.queuedAttempts.get(jobIdStr);
    if (set) {
      set.delete(attemptKey);
      if (!set.size) this.queuedAttempts.delete(jobIdStr);
    }
    this.inFlight.delete(key);
    this.recentPrinted.set(key, Date.now() + this.windowMs);
    this.outcomes.set(key, normalizeOutcome(result));
    while (this.recentPrinted.size > this.maxRecent) {
      const first = this.recentPrinted.keys().next().value;
      if (first === undefined) break;
      this.recentPrinted.delete(first);
      this.outcomes.delete(first);
    }
  }

  // 短窗内该 attempt 的真实执行结果（供 skip-duplicate 短路回执使用）。
  // 未处理完、已过期、或被丢弃未执行 → null（调用方只记日志，不得伪造 completed）。
  resultOf(jobId, attempt) {
    const jobIdStr = String(jobId || '');
    if (!jobIdStr) return null;
    const key = this._key(jobIdStr, attempt);
    if (!this._expire(key)) return null;
    const outcome = this.outcomes.get(key);
    if (!outcome || outcome.dropped) return null;
    return { status: outcome.status, error: outcome.error || null };
  }

  // 是否仍在排队或执行中（队列异常兜底：决定要不要补报 error）。
  isPending(jobId, attempt) {
    const jobIdStr = String(jobId || '');
    if (!jobIdStr) return false;
    const attemptKey = this._attemptKey(attempt);
    const set = this.queuedAttempts.get(jobIdStr);
    if (set && set.has(attemptKey)) return true;
    return this.inFlight.has(this._key(jobIdStr, attempt));
  }
}

module.exports = { PrintDeduper, WINDOW_MS, MAX_RECENT };
