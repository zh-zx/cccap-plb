import { useEffect, useRef, useState } from 'react';
import { ScanLine, Search, X, ShieldCheck } from 'lucide-react';
import { api } from '../../api';
import { PageHeader, SectionCard, EmptyState, SkeletonLines, toast } from '../../components/ui';
import { ScanDialog, useUsbScan } from '../../components/Scan';
import {
  useDict, useIsolateSearch, IsoSearchResults, dictLabel, fmtDateTime,
  type IsoRow,
} from './shared';

const CATEGORIES: [string, string][] = [['activate', '活化检查'], ['plate', '转板检查'], ['tube', '冻存管检查']];
const catLabel = (code: string) => CATEGORIES.find(c => c[0] === code)?.[1] || code;

type Inspection = {
  id: string; category: string; isolate_no: string; issue: string;
  note?: string | null; operator: string; created_at: string;
};
type BatchResult = { code: string; ok: boolean; id?: string; isolate_no?: string; error?: string };

export default function Inspection() {
  const issues = useDict('inspect_issue');
  const { q, setQ, results, searching, search, clearResults, scanOpen, setScanOpen } = useIsolateSearch();
  const [category, setCategory] = useState('activate');
  const [items, setItems] = useState<IsoRow[]>([]);
  const [issue, setIssue] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [rows, setRows] = useState<Inspection[]>([]);
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState('');
  const lastScan = useRef({ code: '', at: 0 });

  async function load() {
    try {
      const r = await api<{ rows: Inspection[] }>('/api/inspections?status=open&limit=100');
      setRows(r.rows || []);
    } catch { /* 空态 */ } finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);

  function addRow(r: IsoRow) {
    setItems(list => (list.some(i => i.isolate_no === r.isolate_no) ? list : [...list, r]));
  }
  function removeRow(id: string) { setItems(list => list.filter(i => i.id !== id)); }

  // 扫码 / 扫码枪：唯一精确命中即加入本批；弹窗保持打开，可连续扫多个。
  async function onScan(raw: string) {
    const code = (raw || '').trim();
    if (!code) return;
    const now = Date.now();
    if (lastScan.current.code === code && now - lastScan.current.at < 2500) return;
    lastScan.current = { code, at: now };
    const found = await search(code);
    const exact = found.find(r => r.isolate_no.toLowerCase() === code.toLowerCase());
    if (exact) { addRow(exact); toast(`已加入：${exact.isolate_no}`, 'ok'); }
    else if (found.length === 0) toast(`未找到匹配菌株：${code}`, 'danger');
    else { setQ(code); setScanOpen(false); toast(`「${code}」模糊匹配 ${found.length} 条，从下方点选加入`, 'warn'); }
  }
  useUsbScan(onScan, !scanOpen);

  function submitSearch() {
    const term = q.trim();
    if (!term) return;
    void search(term).then(found => {
      const exact = found.find(r => r.isolate_no.toLowerCase() === term.toLowerCase());
      if (exact) { addRow(exact); clearResults(); }
      else if (found.length === 0) toast(`未找到匹配菌株：${term}`, 'danger');
      // 模糊多条：结果列表保留在下方，点选即加入本批
    });
  }

  function pick(r: IsoRow) { addRow(r); clearResults(); }

  async function submit() {
    if (!items.length) { toast('请先扫码或搜索加入编号', 'warn'); return; }
    if (!issue) { toast('请选择问题类型', 'warn'); return; }
    setSubmitting(true);
    try {
      const r = await api<{ results: BatchResult[]; inserted: number }>('/api/inspections/batch', {
        method: 'POST',
        body: JSON.stringify({ category, issue, note: note.trim() || undefined, items: items.map(i => i.isolate_no) }),
      });
      const bad = r.results.filter(x => !x.ok);
      if (!bad.length) toast(`已统一上报 ${r.inserted} 条异常`, 'warn');
      else toast(`成功 ${r.inserted} 条、失败 ${bad.length} 条：${bad.slice(0, 2).map(b => `${b.code}（${b.error}）`).join('；')}${bad.length > 2 ? '…' : ''}`, 'danger');
      setItems([]); setIssue(''); setNote(''); clearResults();
      void load();
    } catch (e: any) {
      toast(e.message || '上报失败', 'danger');
    } finally {
      setSubmitting(false);
    }
  }

  async function resolve(r: Inspection) {
    setResolving(r.id);
    try {
      await api(`/api/inspections/${r.id}/resolve`, { method: 'PATCH' }); // 无 body / 无 content-type
      toast(`已标记解决：${r.isolate_no}`, 'ok');
      void load();
    } catch (e: any) {
      toast(e.message || '操作失败', 'danger');
    } finally {
      setResolving('');
    }
  }

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="操作员 · 晚疫病菌"
        title="巡检异常"
        subtitle="先连续扫 / 输入多个编号，再选问题类型统一提交；未解决异常会在存储总览中高亮。"
        actions={<a className="btn btn-ghost btn-sm" href="#/operator">← 返回工作台</a>}
      />

      <SectionCard eyebrow="上报" title="登记异常（支持批量）">
        {/* ① 收集编号：扫码（弹窗不关，连续扫）/ 手动输入回车 / 模糊结果点选 */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <button className="btn btn-primary" onClick={() => setScanOpen(true)}>
            <ScanLine size={18} /> 扫码添加
          </button>
          <div className="field" style={{ flex: '1 1 260px', maxWidth: 460 }}>
            <span className="label">输入菌株号 / 条码，回车加入本批</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input mono" value={q} placeholder="如 PI-2024-001"
                onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') submitSearch(); }}
              />
              <button className="btn btn-ghost" onClick={submitSearch} disabled={!q.trim() || searching}>
                <Search size={16} /> 加入
              </button>
            </div>
          </div>
        </div>

        <IsoSearchResults rows={results} searching={searching} onPick={pick} />

        {/* ② 已收集编号（chips，可单个移除 / 一键清空） */}
        {items.length > 0 ? (
          <div className="card" style={{ marginTop: 'var(--sp-3)', padding: 'var(--sp-3) var(--sp-4)' }}>
            <div className="label" style={{ marginBottom: 8 }}>已收集 {items.length} 个编号（重复自动去重）</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {items.map(i => (
                <span key={i.id} className="pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 8px 6px 12px' }}>
                  <span className="mono" style={{ fontWeight: 600 }}>{i.isolate_no}</span>
                  <button type="button" title="从本批移除" aria-label={`移除 ${i.isolate_no}`}
                    onClick={() => removeRow(i.id)}
                    style={{ display: 'inline-flex', alignItems: 'center', background: 'transparent', border: 0, color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }}>
                    <X size={13} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        ) : (
          <div className="muted" style={{ marginTop: 'var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
            尚未收集编号 — 连续扫码或逐个输入后回车，都会加入同一个列表，最后统一提交。
          </div>
        )}

        {/* ③ 类别 + 问题 + 共用备注 */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--sp-4)', marginTop: 'var(--sp-4)' }}>
          <div className="field">
            <span className="label">检查类别（本批统一）</span>
            <select className="select" value={category} onChange={e => setCategory(e.target.value)}>
              {CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          <div className="field">
            <span className="label">问题类型（本批统一）</span>
            <select className="select" value={issue} onChange={e => setIssue(e.target.value)}>
              <option value="">请选择…</option>
              {issues.map(i => <option key={i.code} value={i.code}>{i.title_zh}</option>)}
            </select>
          </div>
        </div>

        <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
          <span className="label">备注（可选，对本批每一条生效）</span>
          <input className="input" value={note} onChange={e => setNote(e.target.value)} placeholder="现象描述、孔位等补充信息…" />
        </div>

        {/* ④ 统一提交 */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 'var(--sp-5)' }}>
          {items.length > 0 && (
            <button className="btn btn-ghost" disabled={submitting} onClick={() => setItems([])}>清空列表</button>
          )}
          <button className="btn btn-primary" disabled={!items.length || !issue || submitting} onClick={submit}>
            {submitting ? '提交中…' : items.length ? `统一提交 ${items.length} 条异常` : '统一提交'}
          </button>
        </div>
      </SectionCard>

      <div style={{ marginTop: 'var(--sp-5)' }}>
        <SectionCard eyebrow="待办" title={<>未解决异常 {rows.length > 0 && <span className="pill danger">{rows.length}</span>}</>} bleed
          actions={<button className="btn btn-ghost btn-sm" onClick={() => { setLoading(true); void load(); }}>刷新</button>}>
          {loading ? (
            <div style={{ padding: 'var(--sp-5)' }}><SkeletonLines rows={4} /></div>
          ) : rows.length === 0 ? (
            <EmptyState icon={<ShieldCheck size={20} />} title="暂无未解决异常" hint="上报的异常解决后会从此列表移除" />
          ) : (
            <div style={{ overflow: 'auto' }}>
              <table className="table">
                <thead><tr><th>菌株号</th><th>类别</th><th>问题</th><th>操作人</th><th className="num">时间</th><th className="ta-r" style={{ width: 100 }}>操作</th></tr></thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.id}>
                      <td className="mono" style={{ fontWeight: 600 }}>{r.isolate_no}</td>
                      <td>{catLabel(r.category)}</td>
                      <td>
                        <span className="pill danger">{dictLabel(issues, r.issue)}</span>
                        {r.note && <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>{r.note}</div>}
                      </td>
                      <td>{r.operator || '—'}</td>
                      <td className="num">{fmtDateTime(r.created_at)}</td>
                      <td className="ta-r">
                        <button className="btn btn-ghost btn-sm" disabled={resolving === r.id} onClick={() => resolve(r)}>
                          {resolving === r.id ? '处理中…' : '标记解决'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>

      <ScanDialog open={scanOpen} onClose={() => setScanOpen(false)} onCode={onScan} title="连续扫码加入本批" />
    </div>
  );
}
