import { lazy, Suspense, useEffect, useState } from 'react';
import { Download, FlaskConical, ScanLine, Upload } from 'lucide-react';
import { api, qs, downloadFile } from '../../api';
import { StatusPill, Drawer, Modal, EmptyState, Pagination, toast } from '../../components/ui';
import { ScanDialog, useUsbScan } from '../../components/Scan';
import ImportModal from '../../components/ImportModal';

// 懒加载：echarts 只在地图视图按需加载（与 App 路由懒加载拆分策略一致）
const MapView = lazy(() => import('../analytics/MapView'));

const emptyAdd: any = { sample_no: '', country: '', host: '', variety: '', sampler: '', collect_year: '', genotype: '', result_status: '未结果' };
const VIEWS = [['list', '列表'], ['card', '卡片'], ['map', '地图']] as const;

export default function Samples() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1); const size = 25;
  const [filters, setFilters] = useState<any>({ q: '', country: '', host: '', collect_year: '', result_status: '' });
  const [dict, setDict] = useState<any>({});
  const [sel, setSel] = useState<any>(null);
  const [draft, setDraft] = useState<any>({});
  const [addOpen, setAddOpen] = useState(false);
  const [impOpen, setImpOpen] = useState(false);
  const [add, setAdd] = useState<any>({ ...emptyAdd });
  const [scan, setScan] = useState(false);
  const [view, setView] = useState<'list' | 'card' | 'map'>('list');
  const [cardRows, setCardRows] = useState<any[]>([]);
  const [locOpts, setLocOpts] = useState<any[]>([]);
  const [dnaPath, setDnaPath] = useState('');
  const [isoQuery, setIsoQuery] = useState('');
  const [isoMatches, setIsoMatches] = useState<any[]>([]);
  const [isoBusy, setIsoBusy] = useState(false);
  const [isoLabel, setIsoLabel] = useState('');

  async function load() { const r = await api('/api/fta/samples' + qs({ ...filters, limit: size, offset: (page - 1) * size })); setRows(r.rows); setTotal(r.total); }
  async function loadCards() { const r = await api('/api/fta/samples' + qs({ ...filters, limit: 200, offset: 0 })); setCardRows(r.rows); }
  useEffect(() => { load(); }, [page, filters]);
  useEffect(() => { if (view === 'card') loadCards(); }, [view, filters]);
  useEffect(() => { (async () => { const [country, host, result_status] = await Promise.all([api('/api/dict?group=country'), api('/api/dict?group=host'), api('/api/dict?group=result_status')]); setDict({ country: country.items, host: host.items, result_status: result_status.items }); })(); }, []);
  const upd = (k: string, v: string) => { setPage(1); setFilters((s: any) => ({ ...s, [k]: v })); };
  async function exportXlsx() {
    try { await downloadFile('/api/export/samples' + qs(filters)); toast('已按当前筛选导出样品 Excel', 'ok'); }
    catch (e: any) { toast(e.message || '导出失败', 'danger'); }
  }
  function applyScan(code: string) { setFilters((s: any) => ({ ...s, q: code })); setPage(1); setScan(false); }
  useUsbScan(applyScan, !scan && view !== 'map');

  // 位置树扁平化（设备 / 盒 / 孔位，最多 3 层）
  async function flatLocsDeep() {
    const roots = (await api('/api/locations?root=1')).rows; const out: any[] = [];
    for (const r of roots) {
      out.push({ id: r.id, label: r.name });
      const kids = (await api('/api/locations?parent=' + r.id)).rows;
      for (const k of kids) {
        out.push({ id: k.id, label: `${r.name} / ${k.name}` });
        const slots = (await api('/api/locations?parent=' + k.id)).rows;
        for (const s of slots) out.push({ id: s.id, label: `${r.name} / ${k.name} / ${s.name}` });
      }
    }
    return out;
  }
  async function open(s: any) {
    const full = await api(`/api/fta/samples/${s.id}`);
    setSel(full);
    setDraft({ ...full, genotype: (JSON.parse(full.genotype_json || '[]')).join(', ') });
    setIsoQuery(''); setIsoMatches([]); setIsoLabel('');
    if (full.isolate_id) { try { const r = await api(`/api/isolates/${full.isolate_id}`); setIsoLabel(r.isolate?.isolate_no || ''); } catch { setIsoLabel(''); } }
    setDnaPath('');
    if (full.dna_location_node_id) { try { const p = await api(`/api/locations/${full.dna_location_node_id}/path`); setDnaPath(p.path || ''); } catch { setDnaPath(''); } }
    setLocOpts(await flatLocsDeep());
  }
  // 关联菌株搜索（防抖）
  useEffect(() => {
    if (!sel) return;
    const q = isoQuery.trim();
    if (!q) { setIsoMatches([]); setIsoBusy(false); return; }
    setIsoBusy(true);
    const t = setTimeout(async () => {
      try { const r = await api('/api/isolates' + qs({ q, limit: 50 })); setIsoMatches(r.rows); } catch { setIsoMatches([]); }
      finally { setIsoBusy(false); }
    }, 250);
    return () => clearTimeout(t);
  }, [isoQuery, sel]);
  const d = (k: string, v: any) => setDraft((s: any) => ({ ...s, [k]: v }));
  async function save() {
    await api(`/api/fta/samples/${sel.id}`, { method: 'PATCH', body: JSON.stringify({ genotype: draft.genotype, result_status: draft.result_status, extract_status: draft.extract_status, extract_date: draft.extract_date, extract_operator: draft.extract_operator, pcr_status: draft.pcr_status, pcr_date: draft.pcr_date, seq_status: draft.seq_status, seq_date: draft.seq_date, dna_location_node_id: draft.dna_location_node_id || null, isolate_id: draft.isolate_id || null }) });
    setSel(null); load(); if (view === 'card') loadCards();
  }
  async function create() { await api('/api/fta/samples', { method: 'POST', body: JSON.stringify(add) }); setAddOpen(false); setAdd({ ...emptyAdd }); setPage(1); load(); if (view === 'card') loadCards(); }

  const Genes = ({ j }: { j: string }) => { const arr = JSON.parse(j || '[]'); return arr.length ? <span className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{arr.join(', ')}</span> : <span className="muted">—</span>; };

  const GenoChips = ({ j }: { j?: string }) => {
    let arr: any[] = [];
    try { const p = JSON.parse(j || '[]'); if (Array.isArray(p)) arr = p; } catch { arr = []; }
    if (!arr.length) return <span className="pill">未测</span>;
    return <>{arr.map((g: any, i: number) => <span key={i} className="pill">{String(g)}</span>)}</>;
  };

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 'var(--sp-4)' }}>
        <div style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 'var(--radius-pill)', overflow: 'hidden', background: 'var(--surface)' }}>
          {VIEWS.map(([v, label]) => {
            const on = view === v;
            return <button key={v} onClick={() => setView(v)} title={v === 'map' ? '世界地图（全部样品 GPS 点位）' : v === 'card' ? '卡片画廊（最多显示 200 条）' : '列表表格'}
              style={{ font: 'inherit', fontSize: 'var(--fs-sm)', cursor: 'pointer', padding: '5px 14px', border: 'none', background: on ? 'var(--accent)' : 'transparent', color: on ? 'var(--accent-contrast)' : 'var(--text-dim)' }}>{label}</button>;
          })}
        </div>
        {view !== 'map' && (<>
          <input className="input" style={{ width: 220 }} placeholder="搜索 样品号/品种/采样人" value={filters.q} onChange={e => upd('q', e.target.value)} />
          <select className="select" style={{ width: 130 }} value={filters.country} onChange={e => upd('country', e.target.value)}><option value="">国别 全部</option>{(dict.country || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select>
          <select className="select" style={{ width: 120 }} value={filters.host} onChange={e => upd('host', e.target.value)}><option value="">寄主 全部</option>{(dict.host || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select>
          <input className="input" style={{ width: 110 }} placeholder="采集年份" value={filters.collect_year} onChange={e => upd('collect_year', e.target.value)} />
          <select className="select" style={{ width: 130 }} value={filters.result_status} onChange={e => upd('result_status', e.target.value)}><option value="">结果 全部</option>{(dict.result_status || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select>
          <button className="btn btn-ghost" title="摄像头 / 扫码枪 / 手动输入" onClick={() => setScan(true)}><ScanLine size={16} />扫码</button>
          <button className="btn btn-ghost btn-sm" title="按当前筛选导出全部匹配样品（Excel）" onClick={exportXlsx}><Download size={16} />导出</button>
          <button className="btn btn-ghost btn-sm" title="从 Excel 批量导入样品（按样品编号新增/更新）" onClick={() => setImpOpen(true)}><Upload size={16} />导入</button>
          {view === 'card' && <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>共 {total} 条{cardRows.length < total ? ` · 显示前 ${cardRows.length} 条` : ''}</span>}
          <button className="btn btn-primary" style={{ marginLeft: 'auto' }} onClick={() => setAddOpen(true)}>+ 新增样品</button>
        </>)}
      </div>

      {view === 'list' && <>
        <div className="card" style={{ overflow: 'auto' }}>
          <table className="table">
            <thead><tr><th>样品号</th><th>国别</th><th>寄主</th><th>品种</th><th>采样人</th><th className="num">采集</th><th>基因型</th><th>结果</th></tr></thead>
            <tbody>
              {rows.map(s => (
                <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => open(s)}>
                  <td className="mono">{s.sample_no}</td>
                  <td className="mono">{s.country}</td>
                  <td>{s.host || '—'}</td>
                  <td>{s.variety || '—'}</td>
                  <td>{s.sampler || '—'}</td>
                  <td className="num">{[s.collect_year, s.collect_month, s.collect_day].filter(Boolean).join('-') || '—'}</td>
                  <td><Genes j={s.genotype_json} /></td>
                  <td><StatusPill status={s.result_status} /></td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={8}><EmptyState icon={<FlaskConical size={20} />} title="没有匹配的样品" hint="调整筛选，或点“新增样品”/等待回收录入" /></td></tr>}
            </tbody>
          </table>
        </div>
        <Pagination page={page} size={size} total={total} onPage={setPage} />
      </>}

      {view === 'card' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(240px,1fr))', gap: 'var(--sp-4)' }}>
          {cardRows.map(s => (
            <div key={s.id} className="card card-pad card-hover" style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }} onClick={() => open(s)}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="mono" style={{ fontWeight: 700 }}>{s.sample_no}</span>
                <StatusPill status={s.result_status} />
              </div>
              <div style={{ display: 'grid', gap: 3, fontSize: 'var(--fs-sm)' }}>
                <div><span className="muted">国别</span> <span className="mono">{s.country || '—'}</span></div>
                <div><span className="muted">寄主·品种</span> {s.host || '—'} · {s.variety || '—'}</div>
                <div><span className="muted">采样人</span> {s.sampler || '—'}</div>
                <div><span className="muted">采集年份</span> <span className="num">{s.collect_year || '—'}</span></div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span className="label">基因型</span>
                <GenoChips j={s.genotype_json} />
              </div>
              {(s.latitude != null || s.longitude != null) && (
                <div className="muted mono" style={{ fontSize: 'var(--fs-xs)' }}>{s.latitude ?? '—'}, {s.longitude ?? '—'}</div>
              )}
            </div>
          ))}
          {cardRows.length === 0 && <div className="card card-pad"><EmptyState icon={<FlaskConical size={20} />} title="没有匹配的样品" hint="调整筛选，或点“新增样品”/等待回收录入" /></div>}
        </div>
      )}

      {view === 'map' && (
        <Suspense fallback={<div className="card card-pad"><div className="skeleton" style={{ height: '62vh' }} /></div>}>
          <MapView />
        </Suspense>
      )}

      <Drawer open={!!sel} onClose={() => setSel(null)} title={`样品 ${sel?.sample_no || ''}`}
        footer={<><button className="btn btn-ghost" onClick={() => setSel(null)}>关闭</button><button className="btn btn-primary" onClick={save}>保存补录</button></>}>
        {sel && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="field"><span className="label">基因型（逗号分隔，可多值）</span><input className="input mono" value={draft.genotype} onChange={e => d('genotype', e.target.value)} /></div>
              <div className="field"><span className="label">结果状态</span>
                <select className="select" value={draft.result_status} onChange={e => d('result_status', e.target.value)}>{(dict.result_status || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
            </div>
            <div className="label" style={{ marginTop: 'var(--sp-3)' }}>DNA 五阶段（业务日期，可后补）</div>
            {[
              ['提取', 'extract_status', 'extract_date', 'extract_operator'],
              ['PCR', 'pcr_status', 'pcr_date', null],
              ['测序', 'seq_status', 'seq_date', null],
            ].map(([name, st, dt, op]: any) => (
              <div key={name} style={{ display: 'grid', gridTemplateColumns: '84px 1fr 1fr 1fr', gap: 8, alignItems: 'center' }}>
                <span className="muted">{name}</span>
                <select className="select" value={draft[st] || '未开始'} onChange={e => d(st, e.target.value)}>{['未开始', '进行中', '完成', '失败'].map(x => <option key={x} value={x}>{x}</option>)}</select>
                <input className="input" type="date" value={draft[dt] || ''} onChange={e => d(dt, e.target.value)} />
                {op ? <input className="input" placeholder="操作人" value={draft[op] || ''} onChange={e => d(op, e.target.value)} /> : <span />}
              </div>
            ))}
            <div className="field"><span className="label">DNA 保存位置</span>
              <select className="select" value={draft.dna_location_node_id || ''} onChange={e => d('dna_location_node_id', e.target.value)}>
                <option value="">— 未指定 / 清除 —</option>
                {draft.dna_location_node_id && !locOpts.some(o => o.id === draft.dna_location_node_id) && (
                  <option value={draft.dna_location_node_id}>{dnaPath || `${String(draft.dna_location_node_id).slice(0, 8)}…`}</option>
                )}
                {locOpts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
              {draft.dna_location_node_id && <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>当前：{dnaPath || `${String(draft.dna_location_node_id).slice(0, 8)}…（路径未知）`}</span>}
            </div>
            <div className="field"><span className="label">关联菌株（可选）</span>
              {draft.isolate_id && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <span className="pill mono">{isoLabel || `${String(draft.isolate_id).slice(0, 8)}…`}</span>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => { d('isolate_id', ''); setIsoLabel(''); }}>清除</button>
                </div>
              )}
              <input className="input" placeholder="搜索菌株号…" value={isoQuery} onChange={e => setIsoQuery(e.target.value)} />
              {isoMatches.length > 0 && (
                <div className="card" style={{ marginTop: 4, maxHeight: 180, overflow: 'auto' }}>
                  {isoMatches.map((m: any) => (
                    <div key={m.id} style={{ padding: '6px 10px', cursor: 'pointer', fontSize: 'var(--fs-sm)' }}
                      onClick={() => { d('isolate_id', m.id); setIsoLabel(m.isolate_no); setIsoQuery(''); setIsoMatches([]); }}>
                      <span className="mono">{m.isolate_no}</span>{m.country && <span className="muted"> · {m.country}</span>}
                    </div>
                  ))}
                </div>
              )}
              {!isoBusy && isoQuery.trim() && isoMatches.length === 0 && <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>无匹配菌株</span>}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }} className="muted">
              <div>经纬度：<span className="num">{sel.longitude ?? '—'}, {sel.latitude ?? '—'}</span></div>
              <div>邻近城镇：{sel.nearby_town || '—'}</div>
              <div>寄主/品种：{sel.host || '—'} / {sel.variety || '—'}</div>
              <div>采样人：{sel.sampler || '—'}</div>
            </div>
          </div>
        )}
      </Drawer>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="新增样品"
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen(false)}>取消</button><button className="btn btn-primary" onClick={create}>保存</button></>}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">样品编号</span><input className="input" value={add.sample_no} onChange={e => setAdd((s: any) => ({ ...s, sample_no: e.target.value }))} /></div>
          <div className="field"><span className="label">国别</span><select className="select" value={add.country} onChange={e => setAdd((s: any) => ({ ...s, country: e.target.value }))}><option value="">选择…</option>{(dict.country || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}</select></div>
          <div className="field"><span className="label">寄主</span><select className="select" value={add.host} onChange={e => setAdd((s: any) => ({ ...s, host: e.target.value }))}><option value="">选择…</option>{(dict.host || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
          <div className="field"><span className="label">品种</span><input className="input" value={add.variety} onChange={e => setAdd((s: any) => ({ ...s, variety: e.target.value }))} /></div>
          <div className="field"><span className="label">采样人</span><input className="input" value={add.sampler} onChange={e => setAdd((s: any) => ({ ...s, sampler: e.target.value }))} /></div>
          <div className="field"><span className="label">采集年份</span><input className="input" value={add.collect_year} onChange={e => setAdd((s: any) => ({ ...s, collect_year: e.target.value }))} /></div>
          <div className="field"><span className="label">基因型（逗号分隔）</span><input className="input mono" value={add.genotype} onChange={e => setAdd((s: any) => ({ ...s, genotype: e.target.value }))} /></div>
          <div className="field"><span className="label">结果状态</span><select className="select" value={add.result_status} onChange={e => setAdd((s: any) => ({ ...s, result_status: e.target.value }))}>{(dict.result_status || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
        </div>
      </Modal>

      <ImportModal open={impOpen} onClose={() => setImpOpen(false)} target="fta_sample" title="批量导入样品（Excel）" onDone={() => { setPage(1); load(); if (view === 'card') loadCards(); }} />

      <ScanDialog open={scan} onClose={() => setScan(false)} onCode={applyScan} />
    </div>
  );
}
