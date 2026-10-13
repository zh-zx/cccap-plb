import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { toast, EmptyState } from '../../components/ui';

type Printer = { id: string; name: string };
type Agent = { agentId: string; name: string; printers?: Printer[]; transports?: string[] };
type Template = { id: string; name: string; type?: string; width?: number; height?: number; output_kind?: string };
type Iso = { id: string; isolate_no: string; country?: string; host?: string; isolation_year?: string };
type Job = { id: string; status: string; created_at?: string; printer_name?: string; items_json?: string; template_id?: string };

const jobCount = (j: Job): number => {
  try { const a = JSON.parse(j.items_json || '[]'); return Array.isArray(a) ? a.length : 0; } catch { return 0; }
};

export default function PrintCenter() {
  const [kind, setKind] = useState<'culture' | 'host'>('culture');
  const [isolates, setIsolates] = useState<Iso[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [templates, setTemplates] = useState<Template[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentId, setAgentId] = useState('');
  const [printerId, setPrinterId] = useState('');
  const [transport, setTransport] = useState<'driver' | 'zpl'>('driver');
  const [copies, setCopies] = useState(1);
  const [preview, setPreview] = useState('');
  const [queue, setQueue] = useState<Job[]>([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);

  async function loadPrinters() { try { const r = await api('/api/print/printers'); setAgents(r.agents || []); } catch { /* 忽略轮询错误 */ } }
  async function loadQueue() { try { const r = await api('/api/print/queue'); setQueue(r.jobs || []); } catch { /* 忽略 */ } }

  useEffect(() => {
    (async () => {
      try {
        const [t, i] = await Promise.all([api('/api/labels/templates'), api('/api/isolates?limit=200')]);
        const tpl: Template[] = t.templates || [];
        setTemplates(tpl);
        if (tpl.length) setTemplateId(tpl[0].id);
        setIsolates(i.rows || []);
      } catch (e: any) { toast(e?.message || '加载失败', 'danger'); }
      await Promise.all([loadPrinters(), loadQueue()]);
    })();
    const iv = setInterval(loadPrinters, 15000);
    return () => clearInterval(iv);
  }, []);

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    if (!kw) return isolates;
    return isolates.filter(x => [x.isolate_no, x.country, x.host].some(v => String(v || '').toLowerCase().includes(kw)));
  }, [isolates, q]);

  const selectedAgent = agents.find(a => a.agentId === agentId);
  const printers: Printer[] = selectedAgent ? (selectedAgent.printers || []) : agents.flatMap(a => a.printers || []);
  const transports: string[] = selectedAgent
    ? (selectedAgent.transports || ['driver'])
    : Array.from(new Set(agents.flatMap(a => a.transports || ['driver'])));
  const hasAgent = agents.length > 0;

  // 代理切换后，若当前传输方式不被支持则回落 driver
  useEffect(() => {
    if (transport === 'zpl' && !transports.includes('zpl')) setTransport('driver');
    if (transports.length && !transports.includes(transport)) setTransport(transports.includes('driver') ? 'driver' : transports[0] as 'zpl');
  }, [transports, transport]);

  // 代理切换后，若已选打印机不属于该代理则清空
  useEffect(() => { if (printerId && !printers.some(p => p.id === printerId)) setPrinterId(''); }, [printers, printerId]);

  function toggle(id: string) {
    setSel(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }
  const allVisibleSelected = filtered.length > 0 && filtered.every(x => sel.has(x.id));
  function toggleAll() {
    setSel(prev => {
      const n = new Set(prev);
      if (allVisibleSelected) filtered.forEach(x => n.delete(x.id));
      else filtered.forEach(x => n.add(x.id));
      return n;
    });
  }

  const ids = Array.from(sel);
  const ready = ids.length >= 1 && !!templateId;

  async function doPreview() {
    if (!ready) { toast('请至少选择 1 条记录并选择模板', 'warn'); return; }
    setBusy(true);
    try {
      const path = `/api/labels/preview?template=${encodeURIComponent(templateId)}&kind=${encodeURIComponent(kind)}&ids=${encodeURIComponent(ids.join(','))}`;
      const r = await api(path);
      setPreview(r.labelsHtml || '');
      toast(`已生成预览（${r.count ?? ids.length} 张）`, 'info');
    } catch (e: any) { toast(e?.message || '预览失败', 'danger'); }
    finally { setBusy(false); }
  }

  async function doPrint() {
    if (!ready) { toast('请至少选择 1 条记录并选择模板', 'warn'); return; }
    setBusy(true);
    try {
      const r = await api('/api/print', {
        method: 'POST',
        body: JSON.stringify({ templateId, kind, ids, agentId, printerId, transport, copies }),
      });
      const count = r.count ?? ids.length;
      toast(r.delivered ? `已发送至打印代理（${count} 张）` : `已入队（${count} 张，等待代理领取）`, r.delivered ? 'ok' : 'warn');
      await loadQueue();
    } catch (e: any) { toast(e?.message || '打印失败', 'danger'); }
    finally { setBusy(false); }
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px,1fr) minmax(360px,1.15fr)', gap: 'var(--sp-5)', alignItems: 'start' }}>
      {/* 左：记录选择 */}
      <div className="card" style={{ display: 'flex', flexDirection: 'column', maxHeight: '72vh' }}>
        <div style={{ padding: 'var(--sp-4) var(--sp-4) var(--sp-2)', display: 'flex', gap: 8, alignItems: 'center', borderBottom: '1px solid var(--border)' }}>
          <input className="input" placeholder="搜索 菌株号/国别/寄主" value={q} onChange={e => setQ(e.target.value)} />
          <button className="btn btn-ghost btn-sm" onClick={toggleAll}>{allVisibleSelected ? '取消全选' : '全选'}</button>
        </div>
        <div style={{ overflow: 'auto', flex: 1 }}>
          {filtered.map(iso => (
            <label key={iso.id} className="row" style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '9px 16px', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
              <input type="checkbox" checked={sel.has(iso.id)} onChange={() => toggle(iso.id)} />
              <span className="mono" style={{ fontWeight: 600 }}>{iso.isolate_no}</span>
              <span className="muted" style={{ fontSize: 'var(--fs-sm)', marginLeft: 'auto' }}>{iso.country || '—'}{iso.isolation_year ? ` · ${iso.isolation_year}` : ''}</span>
            </label>
          ))}
          {filtered.length === 0 && <EmptyState title="没有匹配记录" hint="调整搜索词或先录入菌株" />}
        </div>
        <div className="muted" style={{ padding: '10px 16px', fontSize: 'var(--fs-sm)', borderTop: '1px solid var(--border)' }}>
          已选 {ids.length} / 共 {filtered.length} 条
        </div>
      </div>

      {/* 右：配置 + 预览 + 队列 */}
      <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
        <div className="card card-pad" style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap' }}>
            <div className="field" style={{ flex: '1 1 180px' }}>
              <span className="label">标签类型</span>
              <select className="select" value={kind} onChange={e => setKind(e.target.value as 'culture' | 'host')}>
                <option value="culture">培养物 (culture)</option>
                <option value="host">寄主接种 (host)</option>
              </select>
            </div>
            <div className="field" style={{ flex: '2 1 240px' }}>
              <span className="label">模板</span>
              <select className="select" value={templateId} onChange={e => setTemplateId(e.target.value)}>
                <option value="">选择模板…</option>
                {templates.map(t => <option key={t.id} value={t.id}>{t.name}（{t.width || 50}×{t.height || 30}mm）</option>)}
              </select>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap' }}>
            <div className="field" style={{ flex: '1 1 180px' }}>
              <span className="label">打印代理</span>
              <select className="select" value={agentId} onChange={e => setAgentId(e.target.value)}>
                <option value="">自动（首个在线代理）</option>
                {agents.map(a => <option key={a.agentId} value={a.agentId}>{a.name || a.agentId}</option>)}
              </select>
            </div>
            <div className="field" style={{ flex: '1 1 180px' }}>
              <span className="label">打印机</span>
              <select className="select" value={printerId} onChange={e => setPrinterId(e.target.value)}>
                <option value="">默认打印机</option>
                {printers.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
              </select>
            </div>
            <div className="field" style={{ flex: '1 1 140px' }}>
              <span className="label">传输方式</span>
              <select className="select" value={transport} onChange={e => setTransport(e.target.value as 'driver' | 'zpl')}>
                <option value="driver" disabled={!transports.includes('driver') && transports.length > 0}>driver</option>
                <option value="zpl" disabled={!transports.includes('zpl')}>zpl</option>
              </select>
            </div>
            <div className="field" style={{ flex: '0 1 96px' }}>
              <span className="label">份数</span>
              <input className="input num" type="number" min={1} max={999} value={copies} onChange={e => setCopies(Math.max(1, Number(e.target.value) || 1))} />
            </div>
          </div>

          {!hasAgent && <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>当前无在线打印代理，任务将进入待打队列。</div>}

          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost" onClick={doPreview} disabled={!ready || busy}>预览</button>
            <button className="btn btn-primary" onClick={doPrint} disabled={!ready || busy}>{busy ? '处理中…' : '打印'}</button>
          </div>
        </div>

        <div className="card card-pad">
          <div className="label" style={{ marginBottom: 8 }}>预览</div>
          <iframe title="预览" srcDoc={preview} style={{ width: '100%', height: 320, border: '1px solid var(--border)', borderRadius: 8, background: '#fff' }} />
        </div>

        <div className="card" style={{ overflow: 'hidden' }}>
          <div style={{ padding: 'var(--sp-4) var(--sp-5) var(--sp-2)' }} className="label">待打印队列（{queue.length}）</div>
          {queue.length === 0 ? (
            <div className="muted" style={{ padding: '0 var(--sp-5) var(--sp-5)', fontSize: 'var(--fs-sm)' }}>队列为空 — 无代理在线时任务会留在此处。</div>
          ) : (
            <table className="table">
              <thead><tr><th>创建时间</th><th>张数</th><th>打印机</th><th>状态</th></tr></thead>
              <tbody>
                {queue.map(j => (
                  <tr key={j.id}>
                    <td className="num" style={{ fontSize: 'var(--fs-sm)' }}>{j.created_at || '—'}</td>
                    <td className="num">{jobCount(j)}</td>
                    <td className="muted">{j.printer_name || '默认'}</td>
                    <td><span className={`pill ${j.status === 'pending' ? 'warn' : ''}`}>{j.status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
