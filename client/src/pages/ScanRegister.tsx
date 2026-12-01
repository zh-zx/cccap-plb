import { useEffect, useState } from 'react';
import { ScanLine, ArrowRightLeft, Snowflake, CheckCircle2 } from 'lucide-react';
import { api, qs } from '../api';
import { Modal, EmptyState, PageHeader, toast } from '../components/ui';
import { ScanDialog, useUsbScan } from '../components/Scan';
import { localToday as today } from '../time';

function DuePill({ due }: { due: any }) {
  if (!due || !due.due_date) return <span className="muted">—</span>;
  const cls = due.overdue ? 'pill danger' : due.due_soon ? 'pill warn' : 'pill ok';
  return <span className={cls}>{due.overdue ? `逾期 ${-due.days_left} 天` : `${due.days_left} 天后`}</span>;
}

// 操作员扫码登记页：扫菌株码 → 选操作（转平板/转冻存管）→ 自动归属登录用户
export default function ScanRegister({ user }: { user?: any }) {
  const me = user?.display_name || user?.username || '';
  const [scan, setScan] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [matches, setMatches] = useState<any[]>([]);
  const [sel, setSel] = useState<any>(null);   // 已选菌株详情（含 due）
  const [locs, setLocs] = useState<any[]>([]);
  const [tubeOpen, setTubeOpen] = useState(false);
  const [tube, setTube] = useState<any>({ date: today(), storage_node_id: '' });
  const [submitting, setSubmitting] = useState(false);

  async function flatLocs() { // 菌管挂载选择器：经 storage/overview 拉全量 设备→层/侧→盒（只取菌域）
    const r = await api<{ tree: any[] }>('/api/storage/overview?domain=isolate');
    const out: any[] = [];
    for (const d of r.tree || []) {
      const dName = d.device?.name || '设备';
      out.push({ id: d.device.id, label: dName });
      for (const b of d.boxes || []) {
        const free = Math.max(0, (b.totalSlots || 0) - (b.occupied || 0));
        out.push({ id: b.id, label: `${dName}${b.level ? ' / ' + b.level : ''} / ${b.name}${b.totalSlots ? `（余 ${free} 孔）` : ''}` });
      }
    }
    setLocs(out);
  }

  async function pick(iso: any) {
    const d = await api(`/api/isolates/${iso.id}`);
    setSel(d);
    setMatches([]);
  }

  async function onCode(c: string) {
    const v = (c || '').trim();
    if (!v) return;
    setScan(false); setCode(v); setBusy(true); setSel(null); setMatches([]);
    try {
      const r = await api('/api/isolates' + qs({ q: v, limit: 10 }));
      const rows = r.rows || [];
      if (rows.length === 1) await pick(rows[0]);
      else setMatches(rows);
      if (rows.length === 0) toast(`未找到匹配菌株：${v}`, 'danger');
    } catch (e: any) { toast(e.message || '查询失败', 'danger'); }
    finally { setBusy(false); }
  }
  useUsbScan(onCode, !scan && !tubeOpen);

  function reset() { setCode(''); setMatches([]); setSel(null); }

  async function doPlate() {
    if (!sel) return;
    setSubmitting(true);
    try {
      await api(`/api/isolates/${sel.isolate.id}/subcultures`, { method: 'POST', body: JSON.stringify({ kind: 'plate', activation_date: today(), result: '成功' }) });
      toast(`已登记转平板（活化）：${sel.isolate.isolate_no}`, 'ok');
      reset();
    } catch (e: any) { toast(e.message || '登记失败', 'danger'); }
    finally { setSubmitting(false); }
  }

  async function openTube() {
    setTube({ date: today(), storage_node_id: '' });
    try { await flatLocs(); } catch { /* 位置加载失败不阻断 */ }
    setTubeOpen(true);
  }
  async function doTube() {
    if (!sel) return;
    setSubmitting(true);
    try {
      await api(`/api/isolates/${sel.isolate.id}/subcultures`, { method: 'POST', body: JSON.stringify({
        kind: 'tube', return_date: tube.date, medium: 'water',
        new_tube: { storage_node_id: tube.storage_node_id || null, filled_date: tube.date, medium: 'water' },
      }) });
      toast(`已登记转冻存管保存：${sel.isolate.isolate_no}`, 'ok');
      setTubeOpen(false); reset();
    } catch (e: any) { toast(e.message || '登记失败', 'danger'); }
    finally { setSubmitting(false); }
  }

  return (
    <div className="fade-up">
      <PageHeader eyebrow="概览" title="扫码登记" subtitle={<>操作人：<b>{me || '—'}</b>，自动记录（无需手填）。</>} />

      <div className="card card-pad" style={{ marginBottom: 'var(--sp-5)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button className="btn btn-primary" style={{ padding: '12px 20px', fontSize: 'var(--fs-lg)' }} onClick={() => setScan(true)}>
            <ScanLine size={20} /> 扫码 / 输入菌株号
          </button>
          <span className="muted">扫码枪可直接扫描；也可点此手动输入</span>
        </div>
        <div className="field" style={{ marginTop: 'var(--sp-4)', maxWidth: 420 }}>
          <span className="label">菌株号 / 条码</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="input mono" value={code} placeholder="等待扫码…" onChange={e => setCode(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') onCode(code); }} />
            <button className="btn btn-ghost" onClick={() => onCode(code)} disabled={!code.trim() || busy}>查询</button>
          </div>
        </div>
        {busy && <div className="muted" style={{ marginTop: 8 }}>查询中…</div>}
        {!busy && code && !sel && matches.length === 0 && <div className="muted" style={{ marginTop: 8 }}>无匹配菌株</div>}
        {matches.length > 1 && (
          <div style={{ marginTop: 'var(--sp-4)' }}>
            <div className="label" style={{ marginBottom: 8 }}>匹配到 {matches.length} 条，请选择：</div>
            <div className="card" style={{ maxHeight: 240, overflow: 'auto' }}>
              {matches.map(m => (
                <div key={m.id} style={{ padding: '10px 12px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid var(--border)' }} onClick={() => pick(m)}>
                  <span className="mono" style={{ fontWeight: 600 }}>{m.isolate_no}</span>
                  <span className="muted">{m.country || '—'} · 最近活化 {m.last_activation_date || '—'}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {sel && (
        <div className="card card-pad">
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginBottom: 'var(--sp-4)' }}>
            <CheckCircle2 size={22} style={{ color: 'var(--ok, #2F7A3A)' }} />
            <div>
              <div className="mono" style={{ fontSize: 'var(--fs-xl)', fontWeight: 700 }}>{sel.isolate.isolate_no}</div>
              <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{sel.isolate.country || '—'} · 最近活化 {sel.isolate.last_activation_date || '—'}</div>
            </div>
            <div style={{ marginLeft: 'auto', textAlign: 'right' }}>
              <div className="label">当前到期</div>
              <div style={{ marginTop: 4 }}><DuePill due={sel.due} /></div>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-4)' }}>
            <button className="btn btn-primary" disabled={submitting}
              style={{ padding: '26px 20px', fontSize: 'var(--fs-xl)', flexDirection: 'column', gap: 8, height: 'auto' }}
              onClick={doPlate}>
              <ArrowRightLeft size={30} />
              <span>转平板（活化）</span>
            </button>
            <button className="btn" disabled={submitting}
              style={{ padding: '26px 20px', fontSize: 'var(--fs-xl)', flexDirection: 'column', gap: 8, height: 'auto', border: '1px solid var(--border-strong)' }}
              onClick={openTube}>
              <Snowflake size={30} />
              <span>转冻存管保存</span>
            </button>
          </div>
          <div style={{ marginTop: 'var(--sp-4)', textAlign: 'right' }}>
            <button className="btn btn-ghost btn-sm" onClick={reset}>清除</button>
          </div>
        </div>
      )}

      {!sel && !busy && matches.length === 0 && (
        <div className="card card-pad"><EmptyState icon={<ScanLine size={20} />} title="等待扫码" hint="扫描菌株条码，或手动输入菌株号后按回车" /></div>
      )}

      <Modal open={tubeOpen} onClose={() => setTubeOpen(false)} title={`转冻存管保存 · ${sel?.isolate?.isolate_no || ''}`}
        footer={<><button className="btn btn-ghost" onClick={() => setTubeOpen(false)} disabled={submitting}>取消</button><button className="btn btn-primary" onClick={doTube} disabled={submitting}>{submitting ? '提交中…' : '确认保存'}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">保存日期</span><input className="input" type="date" value={tube.date} onChange={e => setTube((s: any) => ({ ...s, date: e.target.value }))} /></div>
          <div className="field"><span className="label">冻存管位置</span>
            <select className="select" value={tube.storage_node_id} onChange={e => setTube((s: any) => ({ ...s, storage_node_id: e.target.value }))}>
              <option value="">选择位置…</option>
              {locs.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>介质默认「水」。操作人：<b>{me || '—'}</b>（自动记录）。</div>
        </div>
      </Modal>

      <ScanDialog open={scan} onClose={() => setScan(false)} onCode={onCode} title="扫码登记菌株" />
    </div>
  );
}
