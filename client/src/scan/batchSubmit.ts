// Batch record submit state machine (v1.30.9 batch ② S4).
// Each submit keeps an immutable snapshot. A response only removes the snapshot
// items the server actually processed (processedIds); scans added while the
// request was in flight are always preserved. Transport failures keep the list
// intact and mark the request uncertain so a retry reuses the same
// client_request_id (server-side idempotency).

export type BatchItem = { id: string; isolate_no?: string };

export type SubmitInput = {
  op_type: string;
  op_date: string;
  isolate_ids: string[];
  note?: string;
  medium?: string;
  box_id?: string;
  discard_status?: string;
};

export type ActiveSubmit<T extends BatchItem> = {
  requestId: string;
  signature: string;
  paramKey: string;
  snapshotIds: string[];
  snapshotItems: T[];
  startedAt: number;
};

export type BatchState<T extends BatchItem> = {
  items: T[];
  submitting: boolean;
  active: ActiveSubmit<T> | null;
  lastUncertain: { requestId: string; paramKey: string; snapshotIds: string[] } | null;
};

export type SubmitOutcome<T extends BatchItem> = {
  kind: 'success' | 'partial' | 'error';
  removedIds: string[];
  keptUnplacedIds: string[];
  addedIdsKept: string[];
  message?: string;
  uncertain?: boolean;
  body?: unknown;
};

export type SubmitRequest<T extends BatchItem> = ActiveSubmit<T> & {
  input: SubmitInput;
  reusedKey: boolean;
};

export type BeginSubmitResult<T extends BatchItem> =
  | { ok: true; state: BatchState<T>; request: SubmitRequest<T> }
  | { ok: false; reason: 'empty' | 'busy'; state: BatchState<T> };

export function createBatchState<T extends BatchItem>(): BatchState<T> {
  return { items: [], submitting: false, active: null, lastUncertain: null };
}

export function batchAddItem<T extends BatchItem>(
  state: BatchState<T>,
  item: T,
): { state: BatchState<T>; added: boolean } {
  if (!item || item.id == null) return { state, added: false };
  if (state.items.some((x) => x.id === item.id)) return { state, added: false };
  return { state: { ...state, items: [...state.items, item] }, added: true };
}

export function batchRemoveItem<T extends BatchItem>(state: BatchState<T>, id: string): BatchState<T> {
  if (!state.items.some((x) => x.id === id)) return state;
  return { ...state, items: state.items.filter((x) => x.id !== id) };
}

export function batchPendingNew<T extends BatchItem>(state: BatchState<T>): T[] {
  if (!state.submitting || !state.active) return [];
  const seen = new Set(state.active.snapshotIds);
  return state.items.filter((x) => !seen.has(x.id));
}

function paramKeyOf(input: SubmitInput): string {
  return JSON.stringify([
    input.op_type || '',
    input.op_date || '',
    input.note || '',
    input.medium || '',
    input.box_id || '',
    input.discard_status || '',
  ]);
}

export function batchBeginSubmit<T extends BatchItem>(
  state: BatchState<T>,
  opts: { input: SubmitInput; newRequestId: () => string; now?: () => number },
): BeginSubmitResult<T> {
  if (state.submitting) return { ok: false, reason: 'busy', state };
  if (!state.items.length) return { ok: false, reason: 'empty', state };
  const snapshotItems = state.items.slice();
  const snapshotIds = snapshotItems.map((x) => x.id);
  const input: SubmitInput = { ...opts.input, isolate_ids: snapshotIds.slice() };
  const paramKey = paramKeyOf(input);
  const uncertain = state.lastUncertain;
  const canReuse =
    !!uncertain &&
    uncertain.paramKey === paramKey &&
    uncertain.snapshotIds.length > 0 &&
    uncertain.snapshotIds.every((id) => state.items.some((x) => x.id === id));
  const requestId = canReuse ? uncertain!.requestId : opts.newRequestId();
  const signature = JSON.stringify(input);
  const active: ActiveSubmit<T> = {
    requestId, signature, paramKey, snapshotIds, snapshotItems,
    startedAt: opts.now ? opts.now() : Date.now(),
  };
  return {
    ok: true,
    state: { ...state, submitting: true, active, lastUncertain: null },
    request: { ...active, input, reusedKey: canReuse },
  };
}

export function batchApplyResponse<T extends BatchItem>(
  state: BatchState<T>,
  requestId: string,
  status: number,
  body: any,
): { state: BatchState<T>; outcome: SubmitOutcome<T> } {
  const active = state.active;
  if (!active || active.requestId !== requestId) {
    return {
      state,
      outcome: { kind: 'error', removedIds: [], keptUnplacedIds: [], addedIdsKept: [], message: '没有匹配的提交' },
    };
  }
  const snapshotIds = active.snapshotIds;
  const snapshotSet = new Set(snapshotIds);
  const ok2xx = status >= 200 && status < 300;
  const unplacedIds = new Set<string>(
    Array.isArray(body?.unplaced)
      ? body.unplaced
          .map((u: any) => String(u?.id ?? ''))
          .filter((id: string) => id && snapshotSet.has(id))
      : [],
  );

  // Which snapshot items did the server actually process?
  let processedSet: Set<string>;
  if (Array.isArray(body?.processedIds)) {
    processedSet = new Set<string>(
      body.processedIds
        .map((id: any) => String(id))
        .filter((id: string) => snapshotSet.has(id)),
    );
  } else if (ok2xx) {
    processedSet = new Set<string>(snapshotIds.filter((id) => !unplacedIds.has(id)));
  } else {
    processedSet = new Set<string>();
  }

  const before = state.items;
  const nextItems = before.filter((x) => !processedSet.has(x.id));
  const nextIds = new Set(nextItems.map((x) => x.id));
  const removedIds = before.filter((x) => processedSet.has(x.id)).map((x) => x.id);
  const keptUnplacedIds = snapshotIds.filter((id) => unplacedIds.has(id) && nextIds.has(id));
  const addedIdsKept = nextItems.filter((x) => !snapshotSet.has(x.id)).map((x) => x.id);
  const remainingSnapshot = nextItems.filter((x) => snapshotSet.has(x.id)).map((x) => x.id);

  let kind: SubmitOutcome<T>['kind'];
  if (ok2xx) {
    kind = remainingSnapshot.length === 0 && processedSet.size === snapshotIds.length ? 'success' : 'partial';
  } else if (status === 409) {
    kind = 'partial';
  } else {
    kind = processedSet.size > 0 ? 'partial' : 'error';
  }

  const uncertain = status >= 500 || status === 408;
  const nextState: BatchState<T> = {
    ...state,
    items: nextItems,
    submitting: false,
    active: null,
    lastUncertain: uncertain
      ? { requestId, paramKey: active.paramKey, snapshotIds: snapshotIds.slice() }
      : null,
  };
  return {
    state: nextState,
    outcome: {
      kind,
      removedIds,
      keptUnplacedIds,
      addedIdsKept,
      message: typeof body?.error === 'string' ? body.error : undefined,
      body,
    },
  };
}

export function batchApplyFailure<T extends BatchItem>(
  state: BatchState<T>,
  requestId: string,
  err: { message?: string; uncertain?: boolean },
): { state: BatchState<T>; outcome: SubmitOutcome<T> } {
  const active = state.active;
  if (!active || active.requestId !== requestId) {
    return {
      state,
      outcome: { kind: 'error', removedIds: [], keptUnplacedIds: [], addedIdsKept: [], message: '没有匹配的提交' },
    };
  }
  const nextState: BatchState<T> = {
    ...state,
    submitting: false,
    active: null,
    lastUncertain: {
      requestId,
      paramKey: active.paramKey,
      snapshotIds: active.snapshotIds.slice(),
    },
  };
  return {
    state: nextState,
    outcome: {
      kind: 'error',
      removedIds: [],
      keptUnplacedIds: [],
      addedIdsKept: state.items.map((x) => x.id),
      message: err?.message || '提交失败',
      uncertain: true,
    },
  };
}
