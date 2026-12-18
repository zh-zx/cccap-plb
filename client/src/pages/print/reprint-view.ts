// v1.30.10（D3，第三批打印可靠性整改）：补打改派弹窗的纯视图逻辑。
// 背景：任务上次派发未收到回执（出纸状态未知）后，操作员显式改派到另一台代理 B 但发送失败：
// 排队归属（agent_id）已指向 B，而「上次未确认派发工位」仍是 A。若界面用当前归属冒充上次工位，
// 会引导操作员去错误工位核查。这里把「排队归属」与「上次未确认派发工位」彻底分开：
//   - 上次未确认派发工位只取服务端独立保存/派生的 unconfirmed_agent_id；
//   - 缺失时显示「未知工位（待人工核对）」，绝不用当前排队归属兜底；
//   - 时间、编号各自独立判断未知。
export type ReassignUnconfirmed = {
  at: string | null;
  agentId: string | null;
  attempt: number | null;
};

export type ReassignCheckInput = {
  queueAgentId?: string | null;
  printerName?: string | null;
  unconfirmed: ReassignUnconfirmed | null;
};

export type ReassignCheckView = {
  hasUnconfirmed: boolean;
  queueLine: string;
  lastDispatchLine: string | null;
  alertText: string | null;
  checkboxLabel: string;
};

function parseAttempt(raw: unknown): number | null {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// 从 /api/print/:id/reprint 响应映射未确认派发信息；缺失字段一律 null（未知），不猜。
export function reassignUnconfirmedFromResponse(r: any): ReassignUnconfirmed | null {
  if (!r || !r.unconfirmed_dispatch) return null;
  const rawAgent = r.unconfirmed_agent_id;
  const agentId = rawAgent === null || rawAgent === undefined ? null : (String(rawAgent).trim() || null);
  return {
    at: r.dispatched_at || null,
    agentId,
    attempt: parseAttempt(r.unconfirmed_attempt),
  };
}

export function buildReassignCheckView(
  input: ReassignCheckInput,
  agentLabel: (id?: string) => string,
  fmt: (ts: string) => string,
): ReassignCheckView {
  const qAgent = input.queueAgentId ? String(input.queueAgentId).trim() : '';
  const queueLine = `当前排队归属：${input.printerName || '默认打印机'}${qAgent ? ` · 代理 ${agentLabel(qAgent) || qAgent}` : ' · 未记录代理'}`;
  const u = input.unconfirmed;
  if (!u) {
    return {
      hasUnconfirmed: false,
      queueLine,
      lastDispatchLine: null,
      alertText: null,
      checkboxLabel: '我已确认：原工位没有出过这张标签的纸件（防止重复出纸）',
    };
  }
  const stationKnown = !!(u.agentId && String(u.agentId).trim());
  const stationId = stationKnown ? String(u.agentId).trim() : '';
  const stationLabel = stationKnown
    ? (agentLabel(stationId) || stationId)
    : '未知工位（待人工核对）';
  const timeLabel = u.at ? fmt(u.at) : '未知';
  const attemptNum = parseAttempt(u.attempt);
  const attemptLabel = attemptNum !== null ? `#${attemptNum}` : '未知';
  const lastDispatchLine = `上次未确认派发工位：${stationLabel} · 时间 ${timeLabel} · 编号 ${attemptLabel}`;
  const alertText = `上次派发未收到打印代理回执（出纸状态未知）：可能已出纸，也可能没出纸。请先到「${stationLabel}」核对（时间 ${timeLabel} · 编号 ${attemptLabel}）是否已出纸；当前排队归属不代表上次出纸工位，确认原工位没有出纸后再补打，以免重复出纸。`;
  const checkboxLabel = `我已确认：上次派发没有出纸（上次实际派发工位：${stationLabel} 没有出来这张标签的纸件）`;
  return { hasUnconfirmed: true, queueLine, lastDispatchLine, alertText, checkboxLabel };
}
