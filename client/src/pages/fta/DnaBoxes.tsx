import { useEffect, useState } from 'react';
import { Grid3x3, Boxes } from 'lucide-react';
import { api } from '../../api';
import { Drawer, EmptyState, SkeletonLines, StatusPill, toast } from '../../components/ui';

// F5 DNA 96 孔盒：选盒 → 96 孔网格热力图（绿=已放 FTA DNA、琥珀=被冻存管占用、格纹=空孔）。
// 点有 DNA 的孔看样品：样品号、寄主、结果状态，可跳样品列表。数据来自 /api/fta/dna-boxes(:nodeId)。

type BoxRow = { node_id: string; name: string; title: string; capacity: number; used: number; free: number; fta_used: number; tube_used: number };
type CellT = { slot_id: string; well: string; sample: { sample_id: string; sample_no: string; result_status: string | null } | null; tube: boolean };
type GridT = {
  box: { node_id: string; name: string; title: string };
  capacity: number; used: number; free: number; fta_used: number; tube_used: number;
  rows: number | null; cols: number | null; cells: CellT[];
};

// 网格排布：盒内孔名 A1..H12 → 行列矩阵（与存储模块 Locations 页同规则）；非规则命名的盒按流式排
function layoutCells(cells: CellT[], rows: number | null, cols: number | null) {
  if (!rows || !cols) return { mode: 'flow' as const, matrix: [cells] as (CellT | null)[][], cols: Math.max(1, cells.length) };
  const map = new Map<string, CellT>();
  for (const c of cells) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(c.well || '');
    if (m) {
      const r = m[1].toUpperCase().charCodeAt(0) - 65;
      const col = parseInt(m[2], 10) - 1;
      if (r >= 0 && r < rows && col >= 0 && col < cols) map.set(`${r}-${col}`, c);
    }
  }
  const matrix: (CellT | null)[][] = [];
  for (let r = 0; r < rows; r++) { const row: (CellT | null)[] = []; for (let col = 0; col < cols; col++) row.push(map.get(`${r}-${col}`) || null); matrix.push(row); }
  return { mode: 'matrix' as const, matrix, cols };
}

const coord = (r: number, c: number) => `${String.fromCharCode(65 + r)}${c + 1}`;
const cellClass = (c: CellT | null) =>
  !c ? 'well empty' : c.sample ? 'well occupied ok' : c.tube ? 'well occupied soon' : 'well empty';
const cellTip = (c: CellT | null) =>
  !c ? '' : c.sample ? `${c.well} · ${c.sample.sample_no}${c.sample.result_status ? ` · ${c.sample.result_status}` : ''}`
    : c.tube ? `${c.well} · 被冻存管占用，放不了 DNA`
    : `${c.well} · 空孔`;

export default function DnaBoxes() {
  const [boxes, setBoxes] = useState<BoxRow[]>([]);
  const [boxId, setBoxId] = useState('');
  const [grid, setGrid] = useState<GridT | null>(null);
  const [loading, setLoading] = useState(true);
  const [gridLoading, setGridLoading] = useState(false);
  const [openSample, setOpenSample] = useState<{ well: string; sample: NonNullable<CellT['sample']> } | null>(null);
  const [detail, setDetail] = useState<any>(null);

  useEffect(() => {
    (async () => {
      try {
        const r = await api<{ rows: BoxRow[] }>('/api/fta/dna-boxes');
        setBoxes(r.rows || []);
        if (r.rows?.length) setBoxId(r.rows[0].node_id);
      } catch (e: any) { toast(e.message || '加载失败', 'danger'); }
      finally { setLoading(false); }
    })();
  }, []);

  useEffect(() => {
    if (!boxId) { setGrid(null); return; }
    let alive = true;
    setGridLoading(true);
    (async () => {
      try { const g = await api<GridT>(`/api/fta/dna-boxes/${boxId}`); if (alive) setGrid(g); }
      catch (e: any) { if (alive) { setGrid(null); toast(e.message || '加载失败', 'danger'); } }
      finally { if (alive) setGridLoading(false); }
    })();
    return () => { alive = false; };
  }, [boxId]);

  async function viewSample(well: string, sample: NonNullable<CellT['sample']>) {
    setOpenSample({ well, sample });
    setDetail(null);
    try { setDetail(await api(`/api/fta/samples/${sample.sample_id}`)); }
    catch { /* 保留概要 */ }
  }

  const cur = boxes.find(b => b.node_id === boxId) || null;
  const { mode, matrix, cols: dispCols } = layoutCells(grid?.cells || [], grid?.rows ?? null, grid?.cols ?? null);

  return (
    <div>
      <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--sp-4)' }}>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6, maxWidth: 640 }}>
          提取好的 DNA 会放进 96 孔盒的一个孔里（在「样品」页勾选后点「入 DNA 盒」，系统自动找空孔）。
          这里选一个盒就能看到它每个孔的占用情况：绿色是已经放了 DNA 的孔，点它可以看是哪个样品。
          这里只显示 FTA DNA 域的盒——DNA 与菌株分开存放，建新盒/新设备请到「位置树管理」。
        </div>
        <a className="btn btn-ghost btn-sm" href="#/fta/locations"><Boxes size={16} />位置树管理</a>
      </div>

      {loading ? (
        <div className="card card-pad"><SkeletonLines rows={6} /></div>
      ) : boxes.length === 0 ? (
        <div className="card card-pad">
          <EmptyState icon={<Boxes size={20} />} title="还没有 FTA DNA 保存盒"
            hint="DNA 与菌株分开存放：点上方「位置树管理」，建一台设备（可选设层），在设备/层下新建保存盒并填行列数（如 8×12 自动生成 96 个孔位）；建好后这里就能选盒入样。" />
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 'var(--sp-4)' }}>
            <div className="field" style={{ minWidth: 320 }}>
              <span className="label">选择 DNA 盒</span>
              <select className="select" value={boxId} onChange={e => setBoxId(e.target.value)}>
                {boxes.map(b => <option key={b.node_id} value={b.node_id}>{b.name}（{b.title}）· 剩 {b.free} 孔</option>)}
              </select>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>括号里是盒所在的设备/层位置，「剩 N 孔」是还能放 DNA 的空孔数。</span>
            </div>
            {cur && (
              <div className="muted num" style={{ fontSize: 'var(--fs-sm)', paddingBottom: 22 }}>
                容量 {cur.capacity} · 已用 {cur.used}（DNA {cur.fta_used} + 冻存管 {cur.tube_used}）· 空孔 {cur.free}
              </div>
            )}
          </div>

          <div className="card card-pad">
            {gridLoading || !grid ? (
              <SkeletonLines rows={6} />
            ) : grid.cells.length === 0 ? (
              <EmptyState icon={<Grid3x3 size={20} />} title="这个盒还没有孔位"
                hint="在存储模块打开该盒，用「容量/孔位」填行列数（如 8×12）自动生成 A1.. 孔位。" />
            ) : (
              <>
                <div className="legend">
                  <span className="label">图例</span>
                  <span><i style={{ background: 'var(--accent)' }} />已放 DNA（点击看样品）</span>
                  <span><i style={{ background: 'var(--warn)' }} />冻存管占用（不可放）</span>
                  <span><i style={{ background: 'var(--surface-2)' }} />空孔</span>
                </div>
                <div style={{ overflow: 'auto' }}>
                  <div style={{ display: 'grid', gap: 8, gridTemplateColumns: `repeat(${mode === 'matrix' ? dispCols : Math.min(Math.max(1, grid.cells.length), 12)}, minmax(44px, 1fr))`, minWidth: 560 }}>
                    {matrix.flatMap((row, ri) => row.map((c, ci) => (
                      <div key={c?.slot_id || `${ri}-${ci}`} className={cellClass(c)} title={cellTip(c)}
                        style={{ height: 40, fontSize: 'var(--fs-xs)' }}
                        onClick={() => c?.sample && viewSample(c.well, c.sample)}>
                        {mode === 'matrix' ? coord(ri, ci) : (c?.well || '')}
                      </div>
                    )))}
                  </div>
                </div>
              </>
            )}
          </div>
        </>
      )}

      <Drawer open={!!openSample} onClose={() => setOpenSample(null)} title={`孔位 ${openSample?.well || ''}`}
        footer={
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-ghost" onClick={() => setOpenSample(null)}>关闭</button>
            <button className="btn btn-primary" onClick={() => { location.hash = '#/fta?tab=samples'; }}>在样品列表打开 →</button>
          </div>
        }>
        {openSample && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div><div className="label">样品号</div><div className="mono" style={{ fontWeight: 600 }}>{openSample.sample.sample_no}</div></div>
              <div><div className="label">结果状态</div><div><StatusPill status={openSample.sample.result_status || undefined} />{!openSample.sample.result_status && <span className="muted">—</span>}</div></div>
              <div><div className="label">所在盒</div><div>{grid?.box.title || '—'} / {openSample.well}</div></div>
              <div><div className="label">寄主 / 品种</div><div>{detail ? `${detail.host || '—'} / ${detail.variety || '—'}` : '…'}</div></div>
              <div><div className="label">采样人</div><div>{detail?.sampler || '—'}</div></div>
              <div><div className="label">采集日期</div><div className="num">{detail ? [detail.collect_year, detail.collect_month, detail.collect_day].filter(Boolean).join('-') || '—' : '…'}</div></div>
            </div>
            <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
              要把这个样品从孔里挪走：到「样品」页打开该样品详情，把「DNA 保存位置」改成其他孔位或清除。
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
