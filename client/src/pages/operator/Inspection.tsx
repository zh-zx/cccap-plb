import { useEffect, useRef, useState } from 'react';
import { ScanLine, Search, X, ClipboardCheck, ShieldCheck } from 'lucide-react';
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

export default function Inspection() {
  const issues = useDict('inspect_issue');
  const { q, setQ, results, searching, search, clearResults, scanOpen, setScanOpen } = useIsolateSearch();
  const [category, setCategory] = useState('activate');
  const [iso, setIso] = useState<IsoRow | null>(null);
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

  function pick(r: IsoRow) { setIso(r); clearResults(); }

  async function onScan(raw: string) {
    const code = (raw || '').trim();
    if (!code) return;
    const now = Date.now();
    if (lastScan.current.code === code && now - lastScan.current.at < 2500) return;
    lastScan.current = { code, at: now };
    const found = await search(code);
    if (found.length === 1) { pick(found[0]); setScanOpen(false); }
    else if (found.length === 0) toast(`未找到匹配菌株：${code}`, 'danger');
    else { setQ(code); setScanOpen(false); }
  }
  useUsbScan(onScan, !scanOpen);

  function submitSearch() {
    if (!q.trim()) return;
    void search(q).then(found => {
      if (found.length === 1) pick(found[0]);
      else if (found.length === 0) toast(`未找到匹配菌株：${q.trim()}`, 'danger');
    });
  }

  async function submit() {
    if (!iso) { toast('请先选择菌株', 'warn'); return; }
    if (!issue) { toast('请选择问题类型', 'warn'); return; }
    setSubmitting(true);
    try {
      await api('/api/inspections', {
        method: 'POST',
        body: JSON.stringify({ category, isolate_code: iso.isolate_no, issue, note: note.trim() || undefined }),
      });
      toast(`已上报异常：${iso.isolate_no}`, 'warn');
      setIso(null); setIssue(''); setNote(''); clearResults();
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
        subtitle="巡检发现污染、未生长、形态异常等时上报；未解决异常会在存储总览中高亮。"
        actions={<a className="btn btn-ghost btn-sm" href="#/operator">← 返回工作台</a>}
      />

      <SectionCard eyebrow="上报" title="登记异常">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--sp-4)' }}>
          <div className="field">
            <span className="label">检查类别</span>
            <select className="select" value={category} onChange={e => setCategory(e.target.value)}>
              {CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          <div className="field">
            <span className="label">问题类型</span>
            <select className="select" value={issue} onChange={e => setIssue(e.target.value)}>
              <option value="">请选择…</option>
              {issues.map(i => <option key={i.code} value={i.code}>{i.title_zh}</option>)}
            </select>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginTop: 'var(--sp-4)' }}>
          <button className="btn btn-primary" onClick={() => setScanOpen(true)}>
            <ScanLine size={18} /> 扫码选择菌株
          </button>
          <div className="field" style={{ flex: '1 1 260px', maxWidth: 420 }}>
            <span className="label">搜索菌株号</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input mono" value={q} placeholder="输入菌株号 / 条码"
                onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') submitSearch(); }}
              />
              <button className="btn btn-ghost" onClick={submitSearch} disabled={!q.trim() || searching}>
                <Search size={16} /> 搜索
              </button>
            </div>
          </div>
        </div>

        <IsoSearchResults rows={results} searching={searching} onPick={pick} />

        {iso ? (
          <div className="card" style={{ marginTop: 'var(--sp-4)', padding: 'var(--sp-4)', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <ClipboardCheck size={20} style={{ color: 'var(--accent)' }} />
            <div>
              <div className="mono" style={{ fontWeight: 700 }}>{iso.isolate_no}</div>
              <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                {[iso.country, iso.last_activation_date ? `最近活化 ${iso.last_activation_date}` : null].filter(Boolean).join(' · ') || '—'}
              </div>
            </div>
            <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setIso(null)}>
              <X size={14} /> 清除
            </button>
          </div>
        ) : (
          <div className="muted" style={{ marginTop: 'var(--sp-4)', fontSize: 'var(--fs-sm)' }}>尚未选择菌株 — 扫码或搜索后点选一条。</div>
        )}

        <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
          <span className="label">备注（可选）</span>
          <input className="input" value={note} onChange={e => setNote(e.target.value)} placeholder="现象描述、孔位等补充信息…" />
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 'var(--sp-5)' }}>
          <button className="btn btn-primary" disabled={!iso || !issue || submitting} onClick={submit}>
            {submitting ? '提交中…' : '提交异常'}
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

      <ScanDialog open={scanOpen} onClose={() => setScanOpen(false)} onCode={onScan} title="扫码选择菌株" />
    </div>
  );
}
