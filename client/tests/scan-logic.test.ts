// Client-side pure logic tests for v1.30.9 batch ② (S1 scan queue, S2 exact resolver, S4 submit snapshots).
// Run with: node --test tests/scan-logic.test.ts   (from client/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createScanQueue } from '../src/scan/queue.ts';
import { resolveScanCode } from '../src/scan/resolve.ts';
import {
  createBatchState, batchAddItem, batchRemoveItem, batchPendingNew,
  batchBeginSubmit, batchApplyResponse, batchApplyFailure,
} from '../src/scan/batchSubmit.ts';
import type { ScanLookup, IsoRow, BoxRow } from '../src/scan/resolve.ts';
import type { BatchItem } from '../src/scan/batchSubmit.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- S1: queue

test('S1：连续 20 个不同码（到达间隔 50–1500ms 抖动）全部按序处理，不静默丢码', async () => {
  const codes = Array.from({ length: 20 }, (_, i) => `Q-${String(i + 1).padStart(2, '0')}`);
  const processed: string[] = [];
  const q = createScanQueue<string>({
    dedupeMs: 2500,
    handle: async (code) => {
      // Simulate a network lookup whose latency varies (busy window > smallest arrival gap).
      await sleep(180 + (Number(code.slice(2)) % 3) * 40);
      processed.push(code);
      return code;
    },
  });
  // 19 gaps: mixes 50ms arrival bursts with 1500ms long jitter, all within 50–1500ms.
  const gaps = [50, 1500, 60, 1200, 80, 1500, 50, 900, 70, 1500, 55, 1100, 65, 400, 90, 1500, 50, 300, 1500];
  assert.equal(gaps.length, 19);
  for (let i = 0; i < codes.length; i++) {
    if (i > 0) await sleep(gaps[i - 1]);
    q.enqueue(codes[i]);
  }
  await q.whenIdle();
  assert.deepEqual(processed, codes, `应处理全部 20 个码且保持顺序；实际处理 ${processed.length} 个：${processed.join(',')}`);
});

test('S1：忙时不同码进入队列，待处理数/当前处理码可见；同码防抖；空码忽略', async () => {
  let now = 1000;
  const gates: Array<() => void> = [];
  const started: string[] = [];
  const q = createScanQueue<string>({
    dedupeMs: 2500,
    now: () => now,
    handle: (code) => new Promise<string>((resolve) => {
      started.push(code);
      gates.push(() => resolve(code));
    }),
  });
  const snapshots: Array<{ pending: number; active: string | null }> = [];
  q.subscribe((s) => snapshots.push({ ...s }));

  assert.equal(q.enqueue('   '), 'empty');
  assert.equal(q.enqueue('A'), 'queued');
  assert.equal(q.enqueue('B'), 'queued');
  assert.equal(q.enqueue(' a '), 'debounced', '同码（忽略大小写/首尾空格）在防抖窗内被忽略');
  assert.equal(q.enqueue('C'), 'queued');
  await sleep(0);
  assert.deepEqual(started, ['A'], '同一时刻只处理一个码');
  assert.equal(q.state().active, 'A');
  assert.equal(q.state().pending, 2, 'B、C 应在队列中等待');
  assert.ok(snapshots.some((s) => s.pending === 2 && s.active === 'A'), '状态订阅应能看到待处理数');

  gates.shift()!();
  await sleep(0);
  assert.deepEqual(started, ['A', 'B']);
  assert.equal(q.state().pending, 1);
  gates.shift()!();
  await sleep(0);
  assert.deepEqual(started, ['A', 'B', 'C']);
  assert.equal(q.state().pending, 0);
  gates.shift()!();
  await q.whenIdle();
  assert.equal(q.state().active, null);
  assert.equal(q.size(), 0);

  // Same code after debounce window is processed again
  now = 5000;
  assert.equal(q.enqueue('A'), 'queued');
  await sleep(0);
  assert.deepEqual(started, ['A', 'B', 'C', 'A']);
  gates.shift()!();
  await q.whenIdle();
});

test('S1：候选弹窗期间暂停队列，关闭后继续处理，不丢已收到的码', async () => {
  const calls: string[] = [];
  let q: ReturnType<typeof createScanQueue<string>>;
  q = createScanQueue<string>({
    dedupeMs: 2500,
    handle: async (code) => {
      calls.push(code);
      if (code === 'A') q.pause(); // candidate modal opens while processing A
    },
  });
  q.enqueue('A');
  q.enqueue('B');
  q.enqueue('C');
  await sleep(10);
  assert.deepEqual(calls, ['A'], '暂停期间不得处理排队中的 B/C');
  assert.equal(q.isPaused(), true);
  assert.equal(q.state().pending, 2, '待处理数保持 2');
  assert.equal(q.state().active, null);
  q.resume();
  await q.whenIdle();
  assert.deepEqual(calls, ['A', 'B', 'C'], 'resume 后按序处理剩余码');
  assert.equal(q.state().pending, 0);
});

test('S1：处理失败通过 onError 反馈且队列继续处理后续码', async () => {
  const errors: Array<{ code: string; msg: string }> = [];
  const calls: string[] = [];
  const q = createScanQueue<string>({
    dedupeMs: 2500,
    handle: async (code) => {
      calls.push(code);
      if (code === 'BAD') throw new Error('network down');
    },
    onError: (code, err) => errors.push({ code, msg: (err as Error).message }),
  });
  q.enqueue('BAD');
  q.enqueue('OK');
  await q.whenIdle();
  assert.deepEqual(calls, ['BAD', 'OK']);
  assert.deepEqual(errors, [{ code: 'BAD', msg: 'network down' }]);
});

// --------------------------------------------------------------- S2: resolver

function makeIso(id: string, no = id): IsoRow {
  return { id, isolate_no: no };
}
function makeBox(id: string, code: string | null, name = id): BoxRow {
  return { id, code, name };
}
function makeLookup(data: {
  exactIsolates?: IsoRow[] | (() => Promise<IsoRow[]>);
  exactBoxes?: BoxRow[] | (() => Promise<BoxRow[]>);
  fuzzyIsolates?: IsoRow[] | (() => Promise<IsoRow[]>);
  fuzzyBoxes?: BoxRow[] | (() => Promise<BoxRow[]>);
}): ScanLookup {
  const pick = (v: any) => (typeof v === 'function' ? v() : Promise.resolve(v || []));
  return {
    exactIsolates: () => pick(data.exactIsolates),
    exactBoxes: () => pick(data.exactBoxes),
    fuzzyIsolates: () => pick(data.fuzzyIsolates),
    fuzzyBoxes: () => pick(data.fuzzyBoxes),
  };
}

test('S2：精确命中 1 株且无盒冲突才自动添加；同时命中盒（SAME）必须走冲突核对', async () => {
  const iso = makeIso('iso-same', 'SAME');
  const box = makeBox('box-same', 'SAME');
  // unique exact isolate, no box -> add
  let r = await resolveScanCode('same', makeLookup({ exactIsolates: [iso], exactBoxes: [], fuzzyIsolates: [iso] }), { canPickBox: true });
  assert.equal(r.kind, 'add-isolate');
  // SAME is both an isolate_no and a box code -> ambiguous (the legacy search-Enter path auto-added)
  r = await resolveScanCode('SAME', makeLookup({
    exactIsolates: [iso], exactBoxes: [box], fuzzyIsolates: [iso], fuzzyBoxes: [box],
  }), { canPickBox: true });
  assert.equal(r.kind, 'ambiguous');
  assert.equal(r.kind === 'ambiguous' && r.reason, 'both');
  assert.deepEqual(r.kind === 'ambiguous' && r.isolates.map((x) => x.id), ['iso-same']);
  assert.deepEqual(r.kind === 'ambiguous' && r.boxes.map((x) => x.id), ['box-same']);
  // Conflict still applies when box selection is disabled for the current op type
  r = await resolveScanCode('SAME', makeLookup({ exactIsolates: [iso], exactBoxes: [box] }), { canPickBox: false });
  assert.equal(r.kind, 'ambiguous');
  // Exact box match by box name also conflicts with an isolate number
  const namedBox = makeBox('box-n', 'OTHER', 'SAME');
  r = await resolveScanCode('SAME', makeLookup({ exactIsolates: [iso], exactBoxes: [namedBox] }), { canPickBox: true });
  assert.equal(r.kind, 'ambiguous');
});

test('S2：唯一精确盒（仅转管可选）、多对象冲突、模糊候选与未找到', async () => {
  const box = makeBox('box-1', 'BOX-1', '盒一');
  let r = await resolveScanCode('box-1', makeLookup({ exactIsolates: [], exactBoxes: [box] }), { canPickBox: true });
  assert.equal(r.kind, 'pick-box');
  r = await resolveScanCode('box-1', makeLookup({ exactIsolates: [], exactBoxes: [box] }), { canPickBox: false });
  assert.equal(r.kind, 'box-not-selectable');

  const a = makeIso('a', 'DUP');
  const b = makeIso('b', 'dup');
  r = await resolveScanCode('DUP', makeLookup({ exactIsolates: [a, b], exactBoxes: [] }));
  assert.equal(r.kind, 'ambiguous');
  assert.equal(r.kind === 'ambiguous' && r.reason, 'multi-isolate');

  const bx1 = makeBox('bx1', 'MULTI');
  const bx2 = makeBox('bx2', null, 'MULTI');
  r = await resolveScanCode('multi', makeLookup({ exactIsolates: [], exactBoxes: [bx1, bx2] }), { canPickBox: true });
  assert.equal(r.kind, 'ambiguous');
  assert.equal(r.kind === 'ambiguous' && r.reason, 'multi-box');
  assert.equal(r.kind === 'ambiguous' && r.boxes.length, 2);

  const fz = makeIso('fz', 'XYZ-99');
  r = await resolveScanCode('XYZ', makeLookup({ exactIsolates: [], exactBoxes: [], fuzzyIsolates: [fz], fuzzyBoxes: [box] }), { canPickBox: true });
  assert.equal(r.kind, 'fuzzy');
  assert.deepEqual(r.kind === 'fuzzy' && r.isolates.map((x) => x.id), ['fz']);
  assert.deepEqual(r.kind === 'fuzzy' && r.boxes.map((x) => x.id), ['box-1']);

  r = await resolveScanCode('NONE', makeLookup({ exactIsolates: [], exactBoxes: [], fuzzyIsolates: [], fuzzyBoxes: [] }), { canPickBox: true });
  assert.equal(r.kind, 'not-found');

  // Non-exact rows returned by an exact endpoint must never be auto-added
  r = await resolveScanCode('ABC', makeLookup({ exactIsolates: [makeIso('wrong', 'ABC-1')], exactBoxes: [], fuzzyIsolates: [] }));
  assert.equal(r.kind, 'not-found');
});

test('S2：查询失败返回 error，绝不当作未找到或自动添加', async () => {
  let r = await resolveScanCode('ERR-1', makeLookup({
    exactIsolates: () => Promise.reject(new Error('网络异常')),
    exactBoxes: [],
  }));
  assert.equal(r.kind, 'error');
  assert.match(r.kind === 'error' ? r.message : '', /网络异常/);

  r = await resolveScanCode('ERR-2', makeLookup({
    exactIsolates: [], exactBoxes: [],
    fuzzyIsolates: () => Promise.reject(new Error('500')),
    fuzzyBoxes: [],
  }));
  assert.equal(r.kind, 'error');

  r = await resolveScanCode('ERR-3', makeLookup({
    exactIsolates: [], exactBoxes: () => Promise.reject(new Error('盒子查询失败')),
  }), { canPickBox: false });
  assert.equal(r.kind, 'error');
  assert.match(r.kind === 'error' ? r.message : '', /盒子查询失败/);
});

// ----------------------------------------------------------- S4: submit state

type TestItem = BatchItem & { isolate_no: string };
const item = (id: string): TestItem => ({ id, isolate_no: id.toUpperCase() });
const baseInput = { op_type: 'plate', op_date: '2026-06-10' };

function withItems(ids: string[]) {
  let s = createBatchState<TestItem>();
  for (const id of ids) s = batchAddItem(s, item(id)).state;
  return s;
}

test('S4：提交期间新增的 B 在 A 全部成功后必须保留；只移除本次实际处理的 A', () => {
  let s = withItems(['A']);
  const seq = ['req-1'];
  const begin = batchBeginSubmit(s, { input: baseInput, newRequestId: () => seq.shift()! });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  s = begin.state;
  assert.deepEqual(begin.request.input.isolate_ids, ['A']);
  s = batchAddItem(s, item('B')).state;
  assert.deepEqual(batchPendingNew(s).map((x) => x.id), ['B']);
  const res = batchApplyResponse(s, begin.request.requestId, 200, { count: 1, processedIds: ['A'], unplaced: [] });
  assert.deepEqual(res.state.items.map((x) => x.id), ['B'], 'A 提交成功响应不得清空期间新增的 B');
  assert.equal(res.state.submitting, false);
  assert.equal(res.outcome.kind, 'success');
  assert.deepEqual(res.outcome.addedIdsKept, ['B']);
  assert.deepEqual(batchPendingNew(res.state), []);
});

test('S4：部分成功（A 成功 C 未放管）期间新增 B → 列表应为 C、B，仅移除 A', () => {
  let s = withItems(['A', 'C']);
  const begin = batchBeginSubmit(s, { input: baseInput, newRequestId: () => 'req-p' });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  s = batchAddItem(begin.state, item('B')).state;
  const res = batchApplyResponse(s, begin.request.requestId, 200, {
    count: 1, processedIds: ['A'], unplaced: [{ id: 'C', isolate_no: 'C' }],
  });
  assert.deepEqual(res.state.items.map((x) => x.id), ['C', 'B']);
  assert.equal(res.outcome.kind, 'partial');
  assert.deepEqual(res.outcome.removedIds, ['A']);
  assert.deepEqual(res.outcome.keptUnplacedIds, ['C']);
  assert.deepEqual(res.outcome.addedIdsKept, ['B']);
});

test('S4：409 部分处理只移除 processedIds，保留未放管与期间新增；400 失败不移除任何项', () => {
  let s = withItems(['A', 'B']);
  let begin = batchBeginSubmit(s, { input: baseInput, newRequestId: () => 'req-409' });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  s = batchAddItem(begin.state, item('C')).state;
  let res = batchApplyResponse(s, begin.request.requestId, 409, {
    error: '盒已满', processedIds: ['A'], unplaced: [{ id: 'B' }],
  });
  assert.deepEqual(res.state.items.map((x) => x.id), ['B', 'C']);
  assert.equal(res.outcome.kind, 'partial');
  assert.match(res.outcome.message || '', /盒已满/);

  s = withItems(['A']);
  begin = batchBeginSubmit(s, { input: baseInput, newRequestId: () => 'req-400' });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  s = batchAddItem(begin.state, item('B')).state;
  res = batchApplyResponse(s, begin.request.requestId, 400, { error: '菌株不存在：A' });
  assert.deepEqual(res.state.items.map((x) => x.id), ['A', 'B']);
  assert.equal(res.outcome.kind, 'error');
  assert.match(res.outcome.message || '', /菌株不存在/);
  assert.deepEqual(res.outcome.removedIds, []);
});

test('S4：超时/网络失败保留全部列表并标记结果未知；同参数重试复用同一幂等键且只移除实际完成项', () => {
  let s = withItems(['A']);
  const seq = ['req-1', 'req-2', 'req-3'];
  const newId = () => seq.shift()!;
  let begin = batchBeginSubmit(s, { input: baseInput, newRequestId: newId });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  assert.equal(begin.request.requestId, 'req-1');
  s = batchAddItem(begin.state, item('B')).state;
  // Simulate transport timeout / network error (no HTTP response)
  let res = batchApplyFailure(s, begin.request.requestId, { message: 'timeout' });
  assert.deepEqual(res.state.items.map((x) => x.id), ['A', 'B']);
  assert.equal(res.outcome.kind, 'error');
  assert.equal(res.outcome.uncertain, true);
  assert.equal(res.state.submitting, false);
  assert.equal(res.state.lastUncertain?.requestId, 'req-1');

  // Retry with same params: old attempt's id A is still in the list -> reuse req-1
  s = res.state;
  begin = batchBeginSubmit(s, { input: baseInput, newRequestId: newId });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  assert.equal(begin.request.requestId, 'req-1', '风险未知的提交重试必须复用同一 client_request_id');
  assert.equal(begin.request.reusedKey, true);
  // Server returns cached response for the earlier snapshot [A] only: A removed, B stays.
  res = batchApplyResponse(begin.state, begin.request.requestId, 200, { count: 1, processedIds: ['A'], unplaced: [] });
  assert.deepEqual(res.state.items.map((x) => x.id), ['B'], 'B 未被本次实际处理，必须留在列表');
  assert.equal(res.outcome.kind, 'partial', '本次快照中有未处理的 B，应提示部分完成');
  assert.equal(res.state.lastUncertain, null);

  // Next submit is a fresh attempt with a new key
  begin = batchBeginSubmit(res.state, { input: baseInput, newRequestId: newId });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  assert.equal(begin.request.requestId, 'req-2');
  assert.equal(begin.request.reusedKey, false);
});

test('S4：重试时旧快照中的项已被移除/参数变化 → 使用新幂等键；500 视为不确定保留键', () => {
  let s = withItems(['A', 'C']);
  const seq = ['req-a', 'req-b', 'req-c', 'req-d'];
  const newId = () => seq.shift()!;
  let begin = batchBeginSubmit(s, { input: baseInput, newRequestId: newId });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  // Server error 500: keep all, retain uncertain key for retry
  let res = batchApplyResponse(begin.state, begin.request.requestId, 500, { error: '内部错误' });
  assert.deepEqual(res.state.items.map((x) => x.id), ['A', 'C']);
  assert.equal(res.state.lastUncertain?.requestId, 'req-a');
  assert.equal(res.outcome.kind, 'error');

  // Removing C (one of the uncertain snapshot ids) => cannot safely replay req-a
  s = batchRemoveItem(res.state, 'C');
  begin = batchBeginSubmit(s, { input: baseInput, newRequestId: newId });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  assert.equal(begin.request.requestId, 'req-b');
  // Parameter change (different op_type) after timeout => new key
  res = batchApplyFailure(begin.state, begin.request.requestId, { message: 'aborted' });
  begin = batchBeginSubmit(res.state, { input: { op_type: 'activate', op_date: '2026-06-10' }, newRequestId: newId });
  assert.equal(begin.ok, true);
  if (!begin.ok) return;
  assert.equal(begin.request.requestId, 'req-c');
  assert.equal(begin.request.reusedKey, false);

  // Empty / busy guards; duplicate add returns added=false
  let empty = createBatchState<TestItem>();
  assert.deepEqual(batchBeginSubmit(empty, { input: baseInput, newRequestId: newId }).ok, false);
  const dup = batchAddItem(withItems(['X']), item('X'));
  assert.equal(dup.added, false);
  assert.equal(dup.state.items.length, 1);
});
