// v1.30.10（D4，第三批打印可靠性整改）：升级前的「未确认派发」只读差异分析与一次性回填。
//
// 背景：v1.30.7 之前 persistent 的 unconfirmed_dispatch/last_dispatched_at 只写不读（旧表还没有后两列），
// 升级到 v1.30.10 后历史遗留的「已发出但未收到回执（出纸状态未知）」提示在补打弹窗里会丢失。
//
// 口径（拍板⑤：存量异常先输出只读差异清单，不自动纠正；未知一律人工核对）：
// - analyzePrintDispatchGaps(q)：纯只读。按 audit_log 中 PRINT / REPRINT / REPRINT_DISPATCH / CANCEL /
//   CONFIRM_COMPLETED 的时间线 + 任务行当前字段，把任务分成：
//     reliable       有可靠证据表明「已发出但未确认」且之后没有确认/取消/明确结清 → 可回填未确认三元组
//     settled        审计明确结清（REPRINT after.unconfirmed_dispatch=false）或行已持久化未确认后又被清掉
//     closed         已终结（completed / cancelled / error）
//     never_dispatched 仍 pending 且从未派发（attempt=0、无任何派发/未决证据）
//     unknown        仍 pending 但 attempt>0 或存在无法判定的历史痕迹 → 单列，不当作「发过」，不修改
//     live_queued    仍在派发等待回执（queued/dispatched=1）→ 运行中任务，不参与回填
// - runPrintUnconfirmedBackfill(q, { force })：只在 reliable 且仍 pending/dispatched=0 的行上写入
//   unconfirmed_dispatch=1 + last_dispatched_at/last_dispatched_agent_id/last_dispatched_attempt
//   （COALESCE 保留已有非空值；绝不改 status/agent_id/dispatch_attempt/dispatched/dispatched_at；
//   绝不发任何 WS 消息）。marker 写在 app_setting，重复执行幂等。
//
// 本模块是纯函数集合，不 import connection.js / schema.js，便于被 schema.js 与只读脚本复用；
// 旧库表缺列（unconfirmed 四列尚未迁移）时也能通过 PRAGMA table_info 回退常量分析。

export const BACKFILL_MARKER_KEY = 'migration.print_unconfirmed_backfill_v1_30_10';

const DISPATCH_AUDIT_ACTIONS = ['PRINT', 'REPRINT', 'REPRINT_DISPATCH', 'CANCEL', 'CONFIRM_COMPLETED'];

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseJsonObj(raw) {
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function normalizeDerived(d) {
  const at = d.at || null;
  const agentId = d.agentId || null;
  const attempt = (d.attempt === null || d.attempt === undefined) ? null : numOrNull(d.attempt);
  return {
    at,
    agentId,
    attempt,
    stationKnown: !!agentId,
    timeKnown: !!at,
    attemptKnown: attempt !== null,
  };
}

// 按事件时间线推演「最后一次已发出（delivered=true）但未确认的派发」，以及此后是否已被结清/终结。
function simulate(events) {
  let tracked = null; // { agentId: string|null, at: string|null, attempt: number|null }
  let settled = false;
  let sawDispatchEvidence = false;
  for (const ev of events) {
    const before = parseJsonObj(ev.before_json);
    const after = parseJsonObj(ev.after_json);
    const action = String(ev.action || '');
    if (action === 'CANCEL' || action === 'CONFIRM_COMPLETED') {
      tracked = null;
      settled = true;
      continue;
    }
    if (action === 'PRINT') {
      if (after.delivered === true) {
        sawDispatchEvidence = true;
        tracked = { agentId: after.agentId || null, at: ev.timestamp || null, attempt: null };
        settled = false;
      }
      continue;
    }
    if (action === 'REPRINT_DISPATCH') {
      if (after.delivered === true) {
        sawDispatchEvidence = true;
        tracked = {
          agentId: after.agentId || null,
          at: after.dispatched_at || ev.timestamp || null,
          attempt: numOrNull(after.attempt),
        };
        settled = false;
      }
      continue;
    }
    if (action === 'REPRINT') {
      const beforeQueued = before.status === 'queued' && Number(before.dispatched) === 1;
      const prevAt = after.previous_dispatched_at || (beforeQueued ? before.dispatched_at : null) || null;
      if (after.unconfirmed_dispatch === true) {
        if (beforeQueued) {
          // v1.30.3/v1.30.7 的 REPRINT 审计：before 是「刚被改回 pending 之前的 queued 行」，
          // 承载了上一次实际派发的归属/时间/编号；after.previous_dispatched_at 为兼容字段。
          sawDispatchEvidence = true;
          tracked = {
            agentId: before.agent_id || tracked?.agentId || null,
            at: before.dispatched_at || after.previous_dispatched_at || tracked?.at || null,
            attempt: numOrNull(before.dispatch_attempt) ?? numOrNull(after.attempt) ?? tracked?.attempt ?? null,
          };
          settled = false;
        } else {
          // 已回到 pending 的任务再次打开补打弹窗：审计保留上一未确认三元组。
          tracked = {
            agentId: before.last_dispatched_agent_id || tracked?.agentId || null,
            at: prevAt || before.last_dispatched_at || tracked?.at || null,
            attempt: numOrNull(before.last_dispatched_attempt) ?? tracked?.attempt ?? null,
          };
          settled = false;
        }
      } else if (after.unconfirmed_dispatch === false) {
        // 审计明确结清：本次补打前不存在未确认派发。
        tracked = null;
        settled = true;
        sawDispatchEvidence = true;
      } else if (beforeQueued) {
        // 更早（v1.30.3 之前）的 REPRINT 审计没有 unconfirmed_dispatch 字段：只能按 before 行判断
        // 被改回 pending 之前处于「已派发未回执（或超期）」状态，属于弱证据但仍是可靠派发痕迹。
        sawDispatchEvidence = true;
        tracked = {
          agentId: before.agent_id || tracked?.agentId || null,
          at: before.dispatched_at || tracked?.at || null,
          attempt: numOrNull(before.dispatch_attempt) ?? tracked?.attempt ?? null,
        };
        settled = false;
      } else if (before.status === 'completed' || before.status === 'cancelled' || before.status === 'error') {
        tracked = null;
        settled = true;
      }
    }
  }
  return { tracked, settled, sawDispatchEvidence };
}

function readJobs(q) {
  const cols = new Set(q.all('PRAGMA table_info(print_job)').map(c => String(c.name)));
  const pick = (name, fallback) => (cols.has(name) ? name : `${fallback} AS ${name}`);
  const sql = `SELECT id, status, agent_id,
      ${pick('dispatched', '0')}, ${pick('dispatch_attempt', '0')}, ${pick('dispatched_at', 'NULL')},
      ${pick('unconfirmed_dispatch', '0')}, ${pick('last_dispatched_at', 'NULL')},
      ${pick('last_dispatched_agent_id', 'NULL')}, ${pick('last_dispatched_attempt', 'NULL')}
    FROM print_job ORDER BY created_at ASC, id ASC`;
  return q.all(sql);
}

function readAuditEvents(q) {
  const placeholders = DISPATCH_AUDIT_ACTIONS.map(() => '?').join(',');
  const rows = q.all(
    `SELECT id, record_id, action, before_json, after_json, timestamp
       FROM audit_log
      WHERE table_name='print_job' AND action IN (${placeholders})
      ORDER BY id ASC`,
    DISPATCH_AUDIT_ACTIONS,
  );
  const byJob = new Map();
  for (const r of rows) {
    const key = String(r.record_id ?? '');
    if (!key) continue;
    if (!byJob.has(key)) byJob.set(key, []);
    byJob.get(key).push(r);
  }
  return byJob;
}

function classifyOne(job, events) {
  const status = String(job.status || '');
  const agentId = job.agent_id ?? null;
  const attempt = numOrNull(job.dispatch_attempt);
  const current = {
    agent_id: agentId,
    dispatched: numOrNull(job.dispatched) ?? 0,
    dispatch_attempt: attempt ?? 0,
    dispatched_at: job.dispatched_at ?? null,
    unconfirmed_dispatch: Number(job.unconfirmed_dispatch) === 1 ? 1 : 0,
    last_dispatched_at: job.last_dispatched_at ?? null,
    last_dispatched_agent_id: job.last_dispatched_agent_id ?? null,
    last_dispatched_attempt: numOrNull(job.last_dispatched_attempt),
  };
  const base = {
    jobId: job.id,
    status,
    evidenceActions: events.map(e => e.action),
    current,
  };

  if (status === 'completed' || status === 'cancelled' || status === 'error') {
    return { ...base, classification: 'closed', reason: `任务已是终态（${status}），历史派发已结束，不标记未确认`, derived: null };
  }
  if (status === 'queued') {
    const d = normalizeDerived({
      at: current.last_dispatched_at || current.dispatched_at || null,
      agentId: current.last_dispatched_agent_id || current.agent_id || null,
      attempt: current.last_dispatched_attempt ?? current.dispatch_attempt,
    });
    return { ...base, classification: 'live_queued', reason: '任务仍在等待回执（queued / dispatched=1），属于运行中派发，不参与回填', derived: d };
  }
  if (status !== 'pending') {
    return { ...base, classification: 'unknown', reason: `任务状态「${status}」不在已知状态机内，人工核对`, derived: null };
  }

  const { tracked, settled, sawDispatchEvidence } = simulate(events);
  const rowFlag = current.unconfirmed_dispatch === 1;
  const rowAt = current.last_dispatched_at;
  const rowAgent = current.last_dispatched_agent_id;
  const rowAttempt = current.last_dispatched_attempt;

  if (tracked) {
    const d = normalizeDerived({
      at: tracked.at || rowAt || null,
      agentId: tracked.agentId || rowAgent || null,
      attempt: tracked.attempt ?? rowAttempt ?? null,
    });
    return {
      ...base,
      classification: 'reliable',
      reason: '审计时间线显示存在已发出但未收到回执的派发，且之后没有确认、取消或明确结清的记录',
      derived: d,
    };
  }
  if (rowFlag) {
    const d = normalizeDerived({ at: rowAt, agentId: rowAgent, attempt: rowAttempt });
    return {
      ...base,
      classification: 'reliable',
      reason: '任务行已持久化未确认派发标记（unconfirmed_dispatch=1），且无后续结清记录',
      derived: d,
    };
  }
  if (settled) {
    return { ...base, classification: 'settled', reason: '审计显示历史派发已明确结清（确认/取消/结清），无需标记未确认', derived: null };
  }
  if (current.dispatch_attempt > 0 || sawDispatchEvidence || events.length > 0) {
    return {
      ...base,
      classification: 'unknown',
      reason: '任务仍 pending 但存在派发编号或审计痕迹，却缺少可靠证据判断是否已发出未确认（可能已出纸）；请人工核对实物，不自动标记、不自动重发',
      derived: null,
    };
  }
  return { ...base, classification: 'never_dispatched', reason: '任务仍 pending 且从未派发（无编号、无审计记录），无需处理', derived: null };
}

export function analyzePrintDispatchGaps(q) {
  const jobs = readJobs(q);
  const eventsByJob = readAuditEvents(q);
  const items = jobs.map(job => classifyOne(job, eventsByJob.get(String(job.id)) || []));
  const reliable = items.filter(it => it.classification === 'reliable');
  const settled = items.filter(it => it.classification === 'settled');
  const closed = items.filter(it => it.classification === 'closed');
  const neverDispatched = items.filter(it => it.classification === 'never_dispatched');
  const unknown = items.filter(it => it.classification === 'unknown');
  const liveQueued = items.filter(it => it.classification === 'live_queued');
  const counts = {
    total: items.length,
    reliable_unconfirmed: reliable.length,
    settled: settled.length,
    closed: closed.length,
    never_dispatched: neverDispatched.length,
    unknown: unknown.length,
    live_queued: liveQueued.length,
  };
  return {
    generatedAt: new Date().toISOString(),
    counts,
    items,
    reliable,
    settled,
    closed,
    neverDispatched,
    unknown,
    liveQueued,
  };
}

// 一次性回填：只处理 classification='reliable' 且仍 pending/dispatched=0 的任务行；
// 仅补写未确认三字段（COALESCE 保留已有非空值）；绝不改业务字段、绝不发送任何消息。
export function runPrintUnconfirmedBackfill(q, { force = false } = {}) {
  if (!force) {
    let markerRow = null;
    try { markerRow = q.get('SELECT value FROM app_setting WHERE key=?', [BACKFILL_MARKER_KEY]); } catch { markerRow = null; }
    if (markerRow) return { skipped: true, marker: true };
  }
  const report = analyzePrintDispatchGaps(q);
  const backfilled = [];
  for (const it of report.reliable) {
    const d = it.derived || {};
    const at = d.at || null;
    const agentId = d.agentId || null;
    const attempt = (d.attempt === null || d.attempt === undefined) ? null : numOrNull(d.attempt);
    const r = q.run(
      `UPDATE print_job SET
          unconfirmed_dispatch = 1,
          last_dispatched_at = COALESCE(NULLIF(last_dispatched_at, ''), ?),
          last_dispatched_agent_id = COALESCE(last_dispatched_agent_id, ?),
          last_dispatched_attempt = COALESCE(last_dispatched_attempt, ?)
        WHERE id=? AND status='pending' AND COALESCE(dispatched, 0)=0`,
      [at, agentId, attempt, it.jobId],
    );
    if (r && Number(r.changes) > 0) {
      backfilled.push({
        jobId: it.jobId,
        unconfirmed_dispatch: 1,
        last_dispatched_at: at,
        last_dispatched_agent_id: agentId,
        last_dispatched_attempt: attempt,
      });
    }
  }
  const summary = {
    version: 1,
    at: new Date().toISOString(),
    backfilled: backfilled.length,
    settled: report.settled.length,
    closed: report.closed.length,
    never_dispatched: report.neverDispatched.length,
    unknown: report.unknown.length,
    live_queued: report.liveQueued.length,
  };
  q.run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?,?)', [BACKFILL_MARKER_KEY, JSON.stringify(summary)]);
  return {
    skipped: false,
    marker: false,
    backfilled,
    settled: report.settled,
    closed: report.closed,
    neverDispatched: report.neverDispatched,
    unknown: report.unknown,
    liveQueued: report.liveQueued,
    counts: report.counts,
  };
}
