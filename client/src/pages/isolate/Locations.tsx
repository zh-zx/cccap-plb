import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Drawer, Modal, EmptyState, toast, SubHeader } from '../../components/ui';
import { ArrowLeft, Boxes, Plus } from 'lucide-react';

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

export default function Locations() {
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([]); // last = current, empty = root
  const [data, setData] = useState<any>(null);
  const [openIso, setOpenIso] = useState<any>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [nf, setNf] = useState<any>({ kind: 'box', name: '', rows: '', cols: '' });
  const current = trail.length ? trail[trail.length - 1].id : null;

  async function load() { const d = current ? await api(`/api/locations/${current}/grid`) : await api('/api/locations/grid'); setData(d); }
  useEffect(() => { load(); }, [current]);
  const enter = (t: any) => setTrail(s => [...s, { id: t.id, name: t.name || t.code }]);
  const up = () => setTrail(s => s.slice(0, -1));

  async function viewIso(id: string) { const d = await api(`/api/isolates/${id}`); setOpenIso(d); }
  async function add() {
    const meta: any = {}; if (nf.kind === 'box' && nf.rows && nf.cols) { meta.rows = +nf.rows; meta.cols = +nf.cols; }
    await api('/api/locations', { method: 'POST', body: JSON.stringify({ kind: nf.kind, name: nf.name, parent_id: current, meta }) });
    setAddOpen(false); setNf({ kind: data?.node?.kind === 'device' || !data?.node ? 'box' : 'slot', name: '', rows: '', cols: '' }); load(); toast('已创建', 'ok');
  }
  const childKind = data?.childKind;

  return (
    <div>
      <SubHeader title="冻存管与位置" hint="设备 → 冻存盒 → 孔位；颜色即到期状态，点有菌的孔位查看菌株。" actions={
        <div style={{ display: 'flex', gap: 8 }}>
          <a className="btn btn-ghost btn-sm" href="#/operator/storage"><Boxes size={16} />3D 存储视图</a>
          {trail.length > 0 && <button className="btn btn-ghost btn-sm" onClick={up}><ArrowLeft size={16} />上级</button>}
          <button className="btn btn-primary btn-sm" onClick={() => { setNf({ kind: childKind || (data?.view === 'cells' ? 'slot' : 'box'), name: '', rows: '', cols: '' }); setAddOpen(true); }}><Plus size={16} />新建{childKind ? (childKind === 'box' ? '盒' : childKind === 'slot' ? '孔位' : '设备') : '设备'}</button>
        </div>} />

      <div className="muted" style={{ marginBottom: 'var(--sp-4)' }}>{trail.length ? trail.map(t => t.name).join(' / ') : '根目录 · 设备'}</div>

      {!data ? <div className="skeleton skeleton-card" style={{ height: 200 }} /> : data.view === 'tiles' ? (
        data.tiles && data.tiles.length > 0 ? (
          <div className="loc-tiles">
            {data.tiles.map((t: any) => {
              const pct = t.total ? Math.min(100, Math.round((t.occupied / t.total) * 100)) : 0;
              return (
                <div key={t.id} className="card card-pad loc-tile" onClick={() => enter(t)}>
                  <div className="label">{t.kind === 'device' ? '设备' : t.kind === 'box' ? '冻存盒' : '子节点'}</div>
                  <div style={{ fontWeight: 600, fontSize: 'var(--fs-lg)', marginTop: 4 }}>{t.name || t.code}</div>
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
          <div className="field"><span className="label">类型</span><select className="select" value={nf.kind} onChange={e => setNf((s: any) => ({ ...s, kind: e.target.value }))}><option value="device">设备</option><option value="box">冻存盒</option><option value="slot">孔位</option></select></div>
          <div className="field"><span className="label">名称</span><input className="input" value={nf.name} onChange={e => setNf((s: any) => ({ ...s, name: e.target.value }))} placeholder={nf.kind === 'box' ? '如 st001' : nf.kind === 'slot' ? '如 A1' : '如 培养箱1'} /></div>
          {nf.kind === 'box' && <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field"><span className="label">行数(rows)</span><input className="input" type="number" value={nf.rows} onChange={e => setNf((s: any) => ({ ...s, rows: e.target.value }))} placeholder="如 8" /></div>
            <div className="field"><span className="label">列数(cols)</span><input className="input" type="number" value={nf.cols} onChange={e => setNf((s: any) => ({ ...s, cols: e.target.value }))} placeholder="如 12" /></div>
          </div>}
        </div>
      </Modal>
    </div>
  );
}
