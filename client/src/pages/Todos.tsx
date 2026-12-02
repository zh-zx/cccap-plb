import { useEffect, useState } from 'react';
import { AlertTriangle, CalendarClock, RefreshCw, ClipboardCheck, Download, ShieldAlert } from 'lucide-react';
import { api, downloadFile } from '../api';
import { PageHeader, SectionCard, EmptyState, SkeletonLines, toast } from '../components/ui';

/*
 * 统一「待办」页——两个入口共用本组件（单一事实来源，数据来自 GET /api/todos，与首页今日待办同源）：
 *  1. 管理员/编辑：病菌库「待办」tab —— 未解决异常（全类别）+ 传代作业窗口 + 状态差/待补引汇总（按来源院所一键导出）；
 *  2. 操作员：侧边栏「待办」菜单项（#/operator/todos）—— 行动视角：异常→去巡检处理，窗口→去转管/去检查，均附库位路径。
 */

type Anomaly = {
  id: string; isolate_id: string; isolate_no: string; category: string;
  issue?: string; issue_zh?: string | null; note?: string | null; inspect_date: string;
  operator?: string; location?: string | null; isolate_status?: string;
};
type WindowRow = {
  isolate_id: string; isolate_no: string; kind: string; label: string; action: string;
  operator_target: string; event_date: string; days_since: number; threshold_days: number;
  location?: string | null;
};
type PoorRow = { id: string; isolate_no: string; status: string; source_org?: string | null; reasons: string[]; last_activation_date?: string | null };
type ResourcingRow = { id: string; isolate_no: string; status: string; source_org?: string | null; country?: string | null; isolation_year?: string | null; note?: string | null };
type OrgStat = { source_org: string; needs_resourcing: number; poor_health: number; resourcing_nos: string[]; poor_health_nos: string[] };

// 检查类别中文（与 Inspection/Isolates 保持一致）
const CAT: Record<string, string> = { activate: '活化检查', plate: '转板检查', tube: '冻存管检查' };

export default function Todos({ user }: { user?: any }) {
  const isOperator = user?.role === 'operator';
  const [data, setData] = useState<{
    anomalies: Anomaly[];
    windows: WindowRow[];
    poor_health?: PoorRow[];
    needs_resourcing?: ResourcingRow[];
    by_source_org?: OrgStat[];
  } | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    try {
      const r = await api('/api/todos');
      setData(r);
    } catch (e: any) { toast(e.message || '加载待办失败', 'danger'); } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  async function exportResourcing() {
    try { await downloadFile('/api/export/resourcing'); toast('已导出补引与状态预警清单（按来源院所排序）', 'ok'); }
    catch (e: any) { toast(e.message || '导出失败', 'danger'); }
  }

  const anomalies = data?.anomalies || [];
  const windows = data?.windows || [];
  const poorHealth = data?.poor_health || [];
  const needsResourcing = data?.needs_resourcing || [];
  const bySourceOrg = data?.by_source_org || [];

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow={isOperator ? '操作员 · 待办' : '资源 · 待办'}
        title="待办"
        subtitle={isOperator
          ? '红色 = 还没解决的异常（活化/转板/冻存管巡检报的）；黄色 = 该办的传代活儿（超期未检查、超期未转管）。处理完后自动消失。'
          : '汇总全部未解决异常、传代作业窗口，以及状态不良/失活丢失待向原保存单位重新索要的菌株统计（历史记录永不删除）。'}
        actions={
          <>
            {!isOperator && (poorHealth.length > 0 || needsResourcing.length > 0) && (
              <button className="btn btn-primary btn-sm" onClick={exportResourcing} title="按来源院所导出失活/丢失/状态差菌株清单，方便联系原保存单位补引">
                <Download size={15} /> 导出补引清单
              </button>
            )}
            <button className="btn btn-ghost btn-sm" onClick={load} disabled={loading}><RefreshCw size={15} /> 刷新</button>
          </>
        }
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
                  {a.location && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>库位：{a.location}</span>}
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
                  {w.location && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>库位：{w.location}</span>}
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

          {/* —— 管理员/编辑专属：状态差 & 失活/丢失待补引统计（按来源院所汇总，方便向原保存单位索要） —— */}
          {!isOperator && (
            <SectionCard
              eyebrow="保藏追踪 · 补引统计"
              title={
                <>
                  <span className={`pill ${needsResourcing.length > 0 ? 'danger' : 'ok'}`}>待补引 {needsResourcing.length}</span>
                  <span className={`pill ${poorHealth.length > 0 ? 'warn' : 'ok'}`} style={{ marginLeft: 6 }}>状态不良 {poorHealth.length}</span>
                  <span style={{ marginLeft: 8 }}>状态差与待补引菌株</span>
                </>
              }
              actions={
                (poorHealth.length > 0 || needsResourcing.length > 0) ? (
                  <button className="btn btn-ghost btn-sm" onClick={exportResourcing}><Download size={14} /> 导出 Excel</button>
                ) : undefined
              }
            >
              {poorHealth.length === 0 && needsResourcing.length === 0 ? (
                <EmptyState icon={<ShieldAlert size={20} />} title="暂无状态不良或待补引菌株" hint="失活/丢失/污染停保或长势不良、巡检异常、传代未成功的菌株都会在此集中统计，永不删除留痕" />
              ) : (
                <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
                  {bySourceOrg.length > 0 && (
                    <div>
                      <div className="label" style={{ marginBottom: 6 }}>按来源院所（原保存单位）汇总</div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        {bySourceOrg.map(o => (
                          <span key={o.source_org} className="pill" style={{ padding: '4px 10px' }}>
                            <b>{o.source_org}</b>：
                            {o.needs_resourcing > 0 && <span style={{ color: 'var(--danger)', marginLeft: 4 }}>待补引 {o.needs_resourcing}</span>}
                            {o.poor_health > 0 && <span style={{ color: 'var(--warn)', marginLeft: 4 }}>状态差 {o.poor_health}</span>}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {needsResourcing.length > 0 && (
                    <div>
                      <div className="label" style={{ marginBottom: 6 }}>已停保 · 建议向原保存单位重新索要（{needsResourcing.length} 株；日后重新录入活化/转管自动恢复「在保」）</div>
                      <div style={{ overflow: 'auto', maxHeight: 280 }}>
                        <table className="table">
                          <thead><tr><th>菌株号</th><th>保藏状态</th><th>来源院所（原保存单位）</th><th>地区 / 年份</th><th>备注</th></tr></thead>
                          <tbody>
                            {needsResourcing.map(r => (
                              <tr key={r.id}>
                                <td className="mono" style={{ fontWeight: 700 }}>{r.isolate_no}</td>
                                <td><span className="pill danger">{r.status}</span></td>
                                <td>{r.source_org || <span className="muted">未填</span>}</td>
                                <td className="num">{r.country || '—'}{r.isolation_year ? ` · ${r.isolation_year}` : ''}</td>
                                <td className="muted" style={{ fontSize: 'var(--fs-xs)' }}>{r.note || '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {poorHealth.length > 0 && (
                    <div>
                      <div className="label" style={{ marginBottom: 6 }}>仍在保 · 状态差 / 长势不良预警（{poorHealth.length} 株，需优先关注或提前联系备份）</div>
                      <div style={{ overflow: 'auto', maxHeight: 280 }}>
                        <table className="table">
                          <thead><tr><th>菌株号</th><th>状态</th><th>预警原因</th><th>来源院所</th><th className="num">最近活化</th></tr></thead>
                          <tbody>
                            {poorHealth.map(r => (
                              <tr key={r.id}>
                                <td className="mono" style={{ fontWeight: 700 }}>{r.isolate_no}</td>
                                <td><span className={`pill ${r.status === '长势不良' ? 'warn' : 'ok'}`}>{r.status}</span></td>
                                <td style={{ fontSize: 'var(--fs-sm)', color: 'var(--danger)' }}>{r.reasons.join('；')}</td>
                                <td>{r.source_org || <span className="muted">未填</span>}</td>
                                <td className="num">{r.last_activation_date || '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </SectionCard>
          )}
        </div>
      )}
    </div>
  );
}
