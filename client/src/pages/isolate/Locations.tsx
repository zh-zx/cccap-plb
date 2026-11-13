import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Drawer, Modal, EmptyState, toast, SubHeader } from '../../components/ui';
import { ArrowLeft, Boxes, Plus, Layers, Move, Grid3x3 } from 'lucide-react';

type Cell = { slotId: string; name: string; code?: string; occupancy: any };
function layoutCells(cells: Cell[], rows?: number | null, cols?: number | null) {
  if (!rows || !cols) return { mode: 'flow' as const, matrix: [cells] as (Cell | null)[][] };
  const map = new Map<string, Cell>();
  for (const c of cells) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(c.name || c.code || '');
    if (m) { const r = m[1].toUpperCase().charCodeAt(0) - 65; const col = parseInt(m[2], 10) - 1; if (r >= 0 && r < rows && col >= 0 && col < cols) map.set(`${r}-${col}`, c); }
  }
  const matrix: (Cell | null)[][] = [];
  for (let r = 0; r < rows; r++) { const row: (Cell | null)[] = []; for (let col = 0; col < cols; col++) row.push(map.get(`${r}-${col}`) || null); matrix.push(row); }
  return { mode: 'matrix' as const, matrix };
}
const cellClass = (c: Cell | null) => (!c || !c.occupancy ? 'well empty' : c.occupancy.overdue ? 'well occupied overdue' : c.occupancy.due_soon ? 'well occupied soon' : 'well occupied ok');
const coord = (r: number, c: number) => `${String.fromCharCode(65 + r)}${c + 1}`;
const kindZh = (k?: string) => k === 'device' ? '设备' : k === 'box' ? '冻存盒' : k === 'level' ? '层/侧' : '子节点';
const capText = (meta: any) => (meta?.rows && meta?.cols) ? `${meta.rows}×${meta.cols}` : null;

// 存储分域：菌域=晚疫病菌冻存管；FTA DNA 域=FTA 卡提取的 DNA；「全部」跨域总览
type DomainKey = 'isolate' | 'fta_dna' | 'all';
const DOMAIN_OPTS: [DomainKey, string][] = [['isolate', '菌域（晚疫病菌）'], ['fta_dna', 'FTA DNA 域'], ['all', '全部']];
const domainZh = (d?: string | null) => (d === 'fta_dna' ? 'FTA DNA' : d === 'isolate' ? '菌域' : d === 'all' ? '全部' : '');
const domainQ = (d: DomainKey) => (d === 'all' ? '' : `?domain=${d}`);

export default function Locations() {
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([]); // last = current, empty = root
  const [data, setData] = useState<any>(null);
  // 当前浏览的存储域（默认菌域）：只影响树/根列表类请求与顶层新建；节点内子接口不受影响
  const [domain, setDomain] = useState<DomainKey>('isolate');
  const [openIso, setOpenIso] = useState<any>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [nf, setNf] = useState<any>({ kind: 'box', name: '', rows: '', cols: '', domain: 'isolate' });
  // 层数/双开门（设备）
  const [lvOpen, setLvOpen] = useState(false);
  const [lvForm, setLvForm] = useState<any>({ count: 1, doubleDoor: false });
  // 容量（冻存盒）
  const [capOpen, setCapOpen] = useState(false);
  const [capForm, setCapForm] = useState<any>({ rows: '', cols: '' });
  // 移动（盒 → 设备/层）
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveOpts, setMoveOpts] = useState<{ id: string; label: string }[]>([]);
  const [moveTarget, setMoveTarget] = useState('');
  const current = trail.length ? trail[trail.length - 1].id : null;

  async function load() {
    // 树/根列表类请求带域过滤；进入具体节点后的 grid 是节点内子接口，不需要 domain 参数
    const d = current ? await api(`/api/locations/${current}/grid`) : await api('/api/locations/grid' + domainQ(domain));
    setData(d);
  }
  useEffect(() => { load(); }, [current, domain]);
  const enter = (t: any) => setTrail(s => [...s, { id: t.id, name: t.name || t.code }]);
  const up = () => setTrail(s => s.slice(0, -1));

  async function viewIso(id: string) { const d = await api(`/api/isolates/${id}`); setOpenIso(d); }
  async function add() {
    const meta: any = {}; if (nf.kind === 'box' && nf.rows && nf.cols) { meta.rows = +nf.rows; meta.cols = +nf.cols; }
    // 顶层节点（新建设备）带当前域（「全部」视图下用弹层里选的域，缺省菌域）；子节点不传——后端强制继承父域
    const topDomain = current ? null : (domain === 'all' ? (nf.domain || 'isolate') : domain);
    await api('/api/locations', { method: 'POST', body: JSON.stringify({ kind: nf.kind, name: nf.name, parent_id: current, meta, ...(topDomain ? { domain: topDomain } : {}) }) });
    setAddOpen(false); setNf({ kind: data?.node?.kind === 'device' || !data?.node ? 'box' : 'slot', name: '', rows: '', cols: '' }); load(); toast('已创建', 'ok');
  }
  async function saveLevels() {
    try {
      const r = await api<{ created: number }>(`/api/locations/${current}/levels`, { method: 'POST', body: JSON.stringify({ count: +lvForm.count || 0, doubleDoor: !!lvForm.doubleDoor }) });
      setLvOpen(false); load(); toast(r.created ? `已生成 ${r.created} 个层/侧` : '层已存在，未新增', 'ok');
    } catch (e: any) { toast(e.message || '生成失败', 'danger'); }
  }
  async function saveCapacity(genOnly = false) {
    const meta = (capForm.rows && capForm.cols) ? { rows: +capForm.rows, cols: +capForm.cols } : undefined;
    try {
      const r = await api<{ generatedSlots: number }>(`/api/locations/${current}`, { method: 'PATCH', body: JSON.stringify(genOnly ? { generate_slots: true } : { meta, generate_slots: true }) });
      setCapOpen(false); load(); toast(r.generatedSlots ? `已生成/补齐 ${r.generatedSlots} 个孔位` : '容量已保存', 'ok');
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
  }
  async function openMove() {
    try {
      // 移动目标设备/层列表属树列表类请求：按当前域过滤，避免把盒移进别的域（后端会拒绝跨域）
      const r = await api<{ rows: any[] }>('/api/locations' + domainQ(domain));
      const rows = r.rows || [];
      const opts: { id: string; label: string }[] = [];
      for (const d of rows.filter(x => x.kind === 'device')) {
        opts.push({ id: d.id, label: d.name || d.code || '设备' });
        for (const l of rows.filter(x => x.kind === 'level' && x.parent_id === d.id)) opts.push({ id: l.id, label: `　└ ${l.name || l.code}` });
      }
      setMoveOpts(opts); setMoveTarget(current || ''); setMoveOpen(true);
    } catch (e: any) { toast(e.message || '加载失败', 'danger'); }
  }
  async function doMove() {
    if (!moveTarget) return;
    try {
      await api(`/api/locations/${current}`, { method: 'PATCH', body: JSON.stringify({ parent_id: moveTarget }) });
      setMoveOpen(false); toast('已移动', 'ok'); setTrail(s => s.slice(0, -1)); // 返回上级刷新
    } catch (e: any) { toast(e.message || '移动失败', 'danger'); }
  }
  const childKind = data?.childKind;
  const nodeKind = data?.node?.kind;
  const isBox = data?.view === 'cells';
  const newLabel = childKind ? (childKind === 'box' ? '盒' : childKind === 'slot' ? '孔位' : childKind === 'level' ? '层/侧' : '设备') : '设备';

  return (
    <div>
      <SubHeader title="冻存管与位置" hint={domain === 'fta_dna' ? 'FTA DNA 域：存放 FTA 卡提取的 DNA（样品列表「DNA 保存位置」用的就是这里）。设备 → 层/侧 → 冻存盒 → 孔位。' : domain === 'all' ? '跨域总览：菌域（晚疫病菌冻存管）与 FTA DNA 域（样品 DNA）一起浏览。' : '设备 → 层/侧 → 冻存盒 → 孔位；颜色即到期状态，点有菌的孔位查看菌株。'} actions={
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <a className="btn btn-ghost btn-sm" href="#/operator/storage"><Boxes size={16} />3D 存储视图</a>
          {trail.length > 0 && <button className="btn btn-ghost btn-sm" onClick={up}><ArrowLeft size={16} />上级</button>}
          {nodeKind === 'device' && <button className="btn btn-ghost btn-sm" onClick={() => { setLvForm({ count: 1, doubleDoor: false }); setLvOpen(true); }}><Layers size={16} />设置层数/双开门</button>}
          {isBox && <button className="btn btn-ghost btn-sm" onClick={() => { setCapForm({ rows: data?.rows || '', cols: data?.cols || '' }); setCapOpen(true); }}><Grid3x3 size={16} />容量/孔位</button>}
          {isBox && <button className="btn btn-ghost btn-sm" onClick={openMove}><Move size={16} />移动到…</button>}
          <button className="btn btn-primary btn-sm" onClick={() => { setNf({ kind: childKind || (isBox ? 'slot' : 'box'), name: '', rows: '', cols: '', domain: domain === 'fta_dna' ? 'fta_dna' : 'isolate' }); setAddOpen(true); }}><Plus size={16} />新建{newLabel}</button>
        </div>} />

      {/* 存储域切换 + 白话说明（零基础红线） */}
      <div style={{ display: 'flex', gap: 'var(--sp-3)', alignItems: 'center', flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
        <div className="tabs" role="tablist" aria-label="存储域切换" style={{ margin: 0 }}>
          {DOMAIN_OPTS.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={domain === k}
              className={`tab${domain === k ? ' active' : ''}`}
              title={k === 'isolate' ? '只看存放晚疫病菌冻存管的设备'
                : k === 'fta_dna' ? '只看存放 FTA 卡提取 DNA 的设备与盒（样品列表里选「DNA 保存位置」用的就是这里）'
                : '跨域总览：菌域与 FTA DNA 域一起看'}
              onClick={() => setDomain(k)}>{label}</button>
          ))}
        </div>
        <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
          菌域存放晚疫病菌冻存管；FTA DNA 域存放 FTA 卡提取的 DNA，两者分开管理，不要混放。
        </span>
      </div>

      <div className="muted" style={{ marginBottom: 'var(--sp-4)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span>{trail.length ? trail.map(t => t.name).join(' / ') : '根目录 · 设备'}</span>
        {data?.node?.domain && (
          <span className="pill" title="当前节点所属存储域：菌域=晚疫病菌冻存管；FTA DNA=FTA 卡提取的 DNA">{domainZh(data.node.domain)}</span>
        )}
      </div>

      {!data ? <div className="skeleton skeleton-card" style={{ height: 200 }} /> : data.view === 'tiles' ? (
        data.tiles && data.tiles.length > 0 ? (
          <div className="loc-tiles">
            {data.tiles.map((t: any) => {
              const pct = t.total ? Math.min(100, Math.round((t.occupied / t.total) * 100)) : 0;
              const cap = capText(t.meta);
              return (
                <div key={t.id} className="card card-pad loc-tile" onClick={() => enter(t)}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span className="label">{kindZh(t.kind)}</span>
                    {t.domain && <span className="pill" title="该位置所属存储域：菌域=晚疫病菌冻存管；FTA DNA=FTA 卡提取的 DNA">{domainZh(t.domain)}</span>}
                  </div>
                  <div style={{ fontWeight: 600, fontSize: 'var(--fs-lg)', marginTop: 4 }}>{t.name || t.code}</div>
                  {cap && <div className="muted num" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>容量 {cap}</div>}
                  {typeof t.occupied === 'number' && <>
                    <div className="muted num" style={{ fontSize: 'var(--fs-sm)', marginTop: 6 }}>{t.occupied}/{t.total || 0} 占用</div>
                    <div className="bar"><i style={{ width: `${pct}%` }} /></div>
                  </>}
                  {t.meta?.temp && <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6 }}>{t.meta.temp}</div>}
                </div>
              );
            })}
          </div>
        ) : <div className="card"><EmptyState icon={<Boxes size={20} />} title="这里还没有下级" hint="点右上“新建”添加" /></div>
      ) : (
        <>
          <div className="legend">
            <span className="label">图例</span>
            <span><i style={{ background: 'var(--accent)' }} />在存</span>
            <span><i style={{ background: 'var(--warn)' }} />临期(30天)</span>
            <span><i style={{ background: 'var(--danger)' }} />逾期</span>
            <span><i style={{ background: 'var(--surface-2)' }} />空孔</span>
          </div>
          {(() => { const { mode, matrix } = layoutCells(data.cells || [], data.rows, data.cols); return (
            <div style={{ display: 'grid', gap: 8, gridTemplateColumns: `repeat(${mode === 'matrix' ? (data.cols || 1) : 'auto-fill'}, minmax(46px, 1fr))` }}>
              {matrix.flatMap((row, ri) => row.map((c, ci) => (
                <div key={c?.slotId || `${ri}-${ci}`} className={cellClass(c)} title={c?.occupancy ? `${c.occupancy.isolate_no} · ${c.occupancy.overdue ? '逾期' : c.occupancy.due_soon ? '临期' : '在存'}` : (mode === 'matrix' ? coord(ri, ci) : (c?.name || ''))}
                  onClick={() => c?.occupancy?.isolateId && viewIso(c.occupancy.isolateId)}>
                  {mode === 'matrix' ? coord(ri, ci) : (c?.name || '')}
                </div>
              )))}
            </div>
          ); })()}
        </>
      )}

      <Drawer open={!!openIso} onClose={() => setOpenIso(null)} title={`菌株 ${openIso?.isolate?.isolate_no || ''}`}
        footer={<button className="btn btn-ghost" onClick={() => setOpenIso(null)}>关闭</button>}>
        {openIso && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div><div className="label">国别</div><div>{openIso.isolate.country || '—'}</div></div>
              <div><div className="label">最近活化</div><div className="num">{openIso.isolate.last_activation_date || '—'}</div></div>
              <div><div className="label">到期</div><div className="num">{openIso.due?.due_date || '—'}</div></div>
              <div><div className="label">状态</div><div><span className={`pill ${openIso.due?.overdue ? 'danger' : openIso.due?.due_soon ? 'warn' : 'ok'}`}>{openIso.due?.overdue ? '逾期' : openIso.due?.due_soon ? '临期' : '正常'}</span></div></div>
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => { location.hash = '#/isolate'; }}>到菌株台账打开 →</button>
          </div>
        )}
      </Drawer>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="新建位置节点"
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen(false)}>取消</button><button className="btn btn-primary" onClick={add}>创建</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">类型</span><select className="select" value={nf.kind} onChange={e => setNf((s: any) => ({ ...s, kind: e.target.value }))}><option value="device">设备</option><option value="level">层/侧</option><option value="box">冻存盒</option><option value="slot">孔位</option></select></div>
          {!current && (
            <div className="field">
              <span className="label">存储域</span>
              <select className="select" value={nf.domain || 'isolate'} onChange={e => setNf((s: any) => ({ ...s, domain: e.target.value }))}>
                <option value="isolate">菌域（晚疫病菌）</option>
                <option value="fta_dna">FTA DNA 域</option>
              </select>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>菌域存放晚疫病菌冻存管；FTA DNA 域存放 FTA 卡提取的 DNA。新建设备下的层/盒/孔位会自动跟随本域，不用再选。</span>
            </div>
          )}
          {current && <div className="muted" style={{ fontSize: 'var(--fs-xs)', gridColumn: '1 / -1' }}>子节点自动跟随所属域（在哪个设备/盒下建就归哪个域），不用选。</div>}
          <div className="field"><span className="label">名称</span><input className="input" value={nf.name} onChange={e => setNf((s: any) => ({ ...s, name: e.target.value }))} placeholder={nf.kind === 'box' ? '如 st001' : nf.kind === 'slot' ? '如 A1' : nf.kind === 'level' ? '如 1层·左' : '如 培养箱1'} /></div>
          {nf.kind === 'box' && <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field"><span className="label">行数(rows)</span><input className="input" type="number" value={nf.rows} onChange={e => setNf((s: any) => ({ ...s, rows: e.target.value }))} placeholder="如 8" /></div>
            <div className="field"><span className="label">列数(cols)</span><input className="input" type="number" value={nf.cols} onChange={e => setNf((s: any) => ({ ...s, cols: e.target.value }))} placeholder="如 12" /></div>
            <div className="muted" style={{ gridColumn: '1 / -1', fontSize: 'var(--fs-xs)' }}>填写行列将自动生成 A1.. 孔位。</div>
          </div>}
        </div>
      </Modal>

      <Modal open={lvOpen} onClose={() => setLvOpen(false)} title="设置层数 / 双开门"
        footer={<><button className="btn btn-ghost" onClick={() => setLvOpen(false)}>取消</button><button className="btn btn-primary" onClick={saveLevels}>生成</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">层数</span><input className="input" type="number" min={1} value={lvForm.count} onChange={e => setLvForm((s: any) => ({ ...s, count: e.target.value }))} placeholder="如 4" /></div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={!!lvForm.doubleDoor} onChange={e => setLvForm((s: any) => ({ ...s, doubleDoor: e.target.checked }))} />
            <span>双开门（每层分左/右两侧）</span>
          </label>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>已存在的层/侧会被跳过（幂等），可在层/侧下新建冻存盒。</div>
        </div>
      </Modal>

      <Modal open={capOpen} onClose={() => setCapOpen(false)} title="冻存盒容量 / 孔位"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setCapOpen(false)}>取消</button>
          <button className="btn btn-ghost" onClick={() => saveCapacity(true)}>仅补齐孔位</button>
          <button className="btn btn-primary" onClick={() => saveCapacity(false)}>保存并生成孔位</button>
        </>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field"><span className="label">行数(rows)</span><input className="input" type="number" value={capForm.rows} onChange={e => setCapForm((s: any) => ({ ...s, rows: e.target.value }))} placeholder="如 8" /></div>
            <div className="field"><span className="label">列数(cols)</span><input className="input" type="number" value={capForm.cols} onChange={e => setCapForm((s: any) => ({ ...s, cols: e.target.value }))} placeholder="如 12" /></div>
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>保存会按行列幂等生成 A1.. 孔位；「仅补齐孔位」按现有容量补齐，不删除任何孔位。</div>
        </div>
      </Modal>

      <Modal open={moveOpen} onClose={() => setMoveOpen(false)} title="移动到…"
        footer={<><button className="btn btn-ghost" onClick={() => setMoveOpen(false)}>取消</button><button className="btn btn-primary" onClick={doMove} disabled={!moveTarget}>移动</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">目标位置（设备 / 层·侧）</span>
            <select className="select" value={moveTarget} onChange={e => setMoveTarget(e.target.value)}>
              <option value="">请选择…</option>
              {moveOpts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>把当前冻存盒移动到所选设备或层/侧之下。</div>
        </div>
      </Modal>
    </div>
  );
}
