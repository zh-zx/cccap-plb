// Client-side pure logic tests for v1.30.10 batch ③ (D3 reassign check view).
// Run with: node --test tests/print-reassign.test.ts   (from client/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { reassignUnconfirmedFromResponse, buildReassignCheckView } from '../src/pages/print/reprint-view.ts';
import type { ReassignUnconfirmed } from '../src/pages/print/reprint-view.ts';

const fmt = (s: string) => `FMT(${s})`;

test('D3：reassignUnconfirmedFromResponse 从补打响应映射未确认工位/时间/编号；缺失字段为 null 不猜', () => {
  // 新服务端响应：独立未确认工位 A + 编号
  const r1 = reassignUnconfirmedFromResponse({
    unconfirmed_dispatch: true,
    dispatched_at: '2026-12-16 10:00:00',
    unconfirmed_agent_id: 'agent-a',
    unconfirmed_attempt: 2,
  });
  assert.deepEqual(r1, { at: '2026-12-16 10:00:00', agentId: 'agent-a', attempt: 2 });

  // 旧服务端/旧行：只有 dispatched_at，没有独立工位/编号 → agentId/attempt 为 null（未知）
  const r2 = reassignUnconfirmedFromResponse({ unconfirmed_dispatch: true, dispatched_at: '2026-12-16 02:00:00' });
  assert.deepEqual(r2, { at: '2026-12-16 02:00:00', agentId: null, attempt: null });

  // 时间也缺失
  const r3 = reassignUnconfirmedFromResponse({ unconfirmed_dispatch: true, dispatched_at: null, unconfirmed_agent_id: '   ', unconfirmed_attempt: null });
  assert.deepEqual(r3, { at: null, agentId: null, attempt: null });

  // 编号 0 是有效值，不能当缺失
  const r4 = reassignUnconfirmedFromResponse({ unconfirmed_dispatch: 1, dispatched_at: '2026-12-16 03:00:00', unconfirmed_agent_id: 'agent-z', unconfirmed_attempt: 0 });
  assert.deepEqual(r4, { at: '2026-12-16 03:00:00', agentId: 'agent-z', attempt: 0 });

  // 无未确认：无论其他字段如何都返回 null
  assert.equal(reassignUnconfirmedFromResponse({ unconfirmed_dispatch: false, dispatched_at: '2026-12-16 10:00:00', unconfirmed_agent_id: 'agent-a', unconfirmed_attempt: 1 }), null);
  assert.equal(reassignUnconfirmedFromResponse({ unconfirmed_dispatch: 0, dispatched_at: '2026-12-16 10:00:00' }), null);
  assert.equal(reassignUnconfirmedFromResponse({}), null);
});

test('D3：A 未确认改派 B 失败后：排队归属显示 B，核查提示/勾选文案只指向 A（不混入 B）', () => {
  const unconfirmed: ReassignUnconfirmed = { at: '2026-12-16 10:00:00', agentId: 'agent-a', attempt: 1 };
  const agentLabel = (id?: string) => (id === 'agent-a' ? '工位A代理' : id === 'agent-b' ? '工位B代理' : '');
  const view = buildReassignCheckView(
    { queueAgentId: 'agent-b', printerName: 'HP LaserJet', unconfirmed },
    agentLabel,
    fmt,
  );
  assert.equal(view.hasUnconfirmed, true);
  // 当前排队归属明确是 B
  assert.match(view.queueLine, /当前排队归属/);
  assert.match(view.queueLine, /工位B代理/);
  assert.match(view.queueLine, /HP LaserJet/);
  // 上次未确认派发工位指向 A，含时间与编号
  assert.ok(view.lastDispatchLine);
  assert.match(view.lastDispatchLine!, /上次未确认派发工位/);
  assert.match(view.lastDispatchLine!, /工位A代理/);
  assert.match(view.lastDispatchLine!, /FMT\(2026-12-16 10:00:00\)/);
  assert.match(view.lastDispatchLine!, /#1/);
  assert.equal(view.lastDispatchLine!.includes('工位B代理'), false, '上次未确认派发工位行绝不能指向 B');
  assert.equal(view.lastDispatchLine!.includes('agent-b'), false);
  // 警示文案让操作员到 A 核对，且不把 B 当核查对象
  assert.ok(view.alertText);
  assert.match(view.alertText!, /工位A代理/);
  assert.match(view.alertText!, /核对/);
  assert.equal(view.alertText!.includes('工位B代理'), false, '警示文案不得把排队归属 B 当核查对象');
  assert.equal(view.alertText!.includes('agent-b'), false);
  // 勾选确认文案指向 A
  assert.match(view.checkboxLabel, /工位A代理/);
  assert.match(view.checkboxLabel, /没有出来这张标签的纸件|没有出纸/);
  assert.equal(view.checkboxLabel.includes('工位B代理'), false);
});

test('D3：未知工位/时间/编号明确显示未知与待人工核对，不冒充当前排队代理', () => {
  const agentLabel = (id?: string) => (id === 'agent-b' ? '工位B代理' : '');
  const view = buildReassignCheckView(
    { queueAgentId: 'agent-b', printerName: '默认', unconfirmed: { at: null, agentId: null, attempt: null } },
    agentLabel,
    fmt,
  );
  assert.equal(view.hasUnconfirmed, true);
  assert.match(view.queueLine, /当前排队归属/);
  assert.match(view.queueLine, /工位B代理/);
  assert.ok(view.lastDispatchLine);
  assert.match(view.lastDispatchLine!, /未知/);
  assert.match(view.lastDispatchLine!, /待人工核对/);
  assert.equal(view.lastDispatchLine!.includes('工位B代理'), false, '未知工位不得用排队归属 B 冒充');
  assert.match(view.alertText!, /未知/);
  assert.match(view.alertText!, /核对/);
  assert.equal(view.alertText!.includes('工位B代理'), false);
  assert.match(view.checkboxLabel, /未知/);
  assert.match(view.checkboxLabel, /待人工核对/);
  assert.equal(view.checkboxLabel.includes('工位B代理'), false);

  // 只有工位未知、时间与编号已知：各自独立展示，不相互冒充
  const view2 = buildReassignCheckView(
    { queueAgentId: 'agent-b', printerName: 'HP LaserJet', unconfirmed: { at: '2026-12-16 02:00:00', agentId: null, attempt: 2 } },
    agentLabel,
    fmt,
  );
  assert.match(view2.lastDispatchLine!, /未知工位（待人工核对）/);
  assert.match(view2.lastDispatchLine!, /FMT\(2026-12-16 02:00:00\)/);
  assert.match(view2.lastDispatchLine!, /#2/);
  assert.equal(view2.lastDispatchLine!.includes('工位B代理'), false);
});

test('D3：无未确认时保持原确认文案，且排队归属照常显示', () => {
  const agentLabel = (id?: string) => (id === 'agent-b' ? '工位B代理' : '');
  const view = buildReassignCheckView({ queueAgentId: 'agent-b', printerName: '', unconfirmed: null }, agentLabel, fmt);
  assert.equal(view.hasUnconfirmed, false);
  assert.equal(view.lastDispatchLine, null);
  assert.equal(view.alertText, null);
  assert.match(view.queueLine, /当前排队归属/);
  assert.match(view.queueLine, /默认打印机/);
  assert.match(view.queueLine, /工位B代理/);
  assert.equal(view.checkboxLabel, '我已确认：原工位没有出过这张标签的纸件（防止重复出纸）');

  // 未记录排队代理
  const view2 = buildReassignCheckView({ queueAgentId: null, printerName: 'Zebra1', unconfirmed: null }, agentLabel, fmt);
  assert.match(view2.queueLine, /当前排队归属：Zebra1 · 未记录代理/);
});
