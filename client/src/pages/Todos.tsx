import { useEffect, useState } from 'react';
import { AlertTriangle, CalendarClock, RefreshCw, ClipboardCheck } from 'lucide-react';
import { api } from '../api';
import { PageHeader, SectionCard, EmptyState, SkeletonLines, toast } from '../components/ui';

/*
 * v1.20.14 统一「待办」页——两个入口共用本组件（单一事实来源，数据都来自 GET /api/todos）：
 *  1. 管理员/编辑：病菌库「待办」tab —— 知情视角：未解决异常全类别标红 + 传代作业窗口；
 *  2. 操作员：侧边栏「待办」菜单项（#/operator/todos）—— 行动视角：异常→去巡检处理，
 *     窗口→去批量录入转管/去巡检检查。
 * 两块内容：
 *  - 异常未解决（红）：活化/转板/冻存管巡检报的 open 异常（菌株状态只认冻存管，其余类别在这里亮红）；
 *  - 传代作业窗口（黄）：转板后超 N 天未检查 / 活化后超 N 天未转管（阈值规则驱动，只看最近 90 天）。
 */

type Anomaly = { id: string; isolate_id: string; isolate_no: string; category: string; issue?: string; issue_zh?: string | null; note?: string | null; inspect_date: string; operator?: string };
type WindowRow = { isolate_id: string; isolate_no: string; kind: string; label: string; action: string; operator_target: string; event_date: string; days_since: number; threshold_days: number };

// 检查类别中文（与 Inspection/Isolates 保持一致）
const CAT: Record<string, string> = { activate: '活化检查', plate: '转板检查', tube: '冻存管检查' };

export default function Todos({ user }: { user?: any }) {
  const isOperator = user?.role === 'operator';
  const [data, setData] = useState<{ anomalies: Anomaly[]; windows: WindowRow[] } | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    try {
      const r = await api('/api/todos');
      setData(r);
    } catch (e: any) { toast(e.message || '加载待办失败', 'danger'); } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  const anomalies = data?.anomalies || [];
  const windows = data?.windows || [];

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow={isOperator ? '操作员 · 待办' : '资源 · 待办'}
        title="待办"
        subtitle="红色 = 还没解决的异常（活化/转板/冻存管巡检报的）；黄色 = 该办的传代活儿（超期未检查、超期未转管）。处理完的异常在巡检里解决后自动消失。"
        actions={<button className="btn btn-ghost btn-sm" onClick={load} disabled={loading}><RefreshCw size={15} /> 刷新</button>}
      />

      {loading ? (
        <div className="card card-pad"><SkeletonLines rows={5} /></div>
      ) : (
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          {/* —— 异常未解决（全类别，红）—— */}
          <SectionCard
            eyebrow="异常"
            title={<>{anomalies.length > 0 && <span className="pill danger">未解决 {anomalies.length}</span>}<span style={{ marginLeft: anomalies.length ? 8 : 0 }}>异常未解决（{anomalies.length}）</span></>}
            bleed
          >
            {anomalies.length === 0 ? (
              <div style={{ padding: 'var(--sp-5)' }}>
                <EmptyState icon={<ClipboardCheck size={20} />} title="没有待处理的异常" hint="巡检报的异常解决后会从这里消失" />
              </div>
            ) : (
              anomalies.map(a => (
                <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-3)', padding: '10px var(--sp-5)', borderBottom: '1px solid var(--border)', fontSize: 'var(--fs-sm)', flexWrap: 'wrap' }}>
                  <AlertTriangle size={15} style={{ color: 'var(--danger)', flex: '0 0 auto' }} />
                  <span className="mono" style={{ fontWeight: 700 }}>{a.isolate_no}</span>
                  <span className="pill">{CAT[a.category] || a.category}</span>
                  <span style={{ color: 'var(--danger)', fontWeight: 600 }}>{a.issue_zh || a.issue || '异常'}</span>
                  {a.note && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>{a.note}</span>}
                  <span className="muted num" style={{ marginLeft: 'auto', fontSize: 'var(--fs-xs)' }}>{a.inspect_date} · {a.operator || '—'}</span>
                  {isOperator && (
                    <a className="btn btn-ghost btn-sm" href="#/operator/inspection">去巡检处理 →</a>
                  )}
                </div>
              ))
            )}
          </SectionCard>

          {/* —— 传代作业窗口（黄）—— */}
          <SectionCard
            eyebrow="传代"
            title={<><span className="pill warn">窗口期 {windows.length}</span><span style={{ marginLeft: 8 }}>传代作业窗口（{windows.length}）</span></>}
            bleed
          >
            {windows.length === 0 ? (
              <div style={{ padding: 'var(--sp-5)' }}>
                <EmptyState icon={<CalendarClock size={20} />} title="没有超期的传代作业" hint="转板后 30 天内要检查、活化后 14 天内要转管（天数由管理员在阈值规则里配置）" />
              </div>
            ) : (
              windows.map((w, i) => (
                <div key={`${w.isolate_id}-${w.kind}-${i}`} style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-3)', padding: '10px var(--sp-5)', borderBottom: '1px solid var(--border)', fontSize: 'var(--fs-sm)', flexWrap: 'wrap' }}>
                  <CalendarClock size={15} style={{ color: 'var(--warn)', flex: '0 0 auto' }} />
                  <span className="mono" style={{ fontWeight: 700 }}>{w.isolate_no}</span>
                  <span className="pill warn">{w.label}（阈值 {w.threshold_days} 天）</span>
                  <span className="muted">事件日期 {w.event_date}，已 <b className="num">{w.days_since}</b> 天</span>
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>{w.action}</span>
                  {isOperator && (
                    w.operator_target === 'record-tube'
                      ? <a className="btn btn-ghost btn-sm" href="#/operator/record?type=tube">去转管 →</a>
                      : <a className="btn btn-ghost btn-sm" href="#/operator/inspection">去检查 →</a>
                  )}
                </div>
              ))
            )}
          </SectionCard>
        </div>
      )}
    </div>
  );
}
