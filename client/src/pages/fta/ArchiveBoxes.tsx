import { useEffect, useRef, useState } from 'react';
import { Search, Boxes, Grid3x3 } from 'lucide-react';
import { api } from '../../api';
import { Drawer, EmptyState, SkeletonLines, StatusPill, toast } from '../../components/ui';

// F7 归档盒可视化：FTA 卡归档到存储盒（fta_card.storage_node_id → 盒或盒内孔位）后的查看视图。
// 顶部搜索定位（卡号/样品号，容忍无连字符写法）→ 自动选中盒并高亮孔位；
// 选盒 → 孔位网格（绿=已挂卡、灰=空位），点卡看卡上样品；整盒挂卡（未精确到孔位）单独列出。全页只读。

type BoxRow = { node_id: string; name: string; title: string; capacity: number; used: number; cards: number; free: number };
type CardT = { card_id: string; card_no: string; sample_count: number; country: string | null; sample_year: string | null };
type CellT = { slot_id: string; well: string; card: CardT | null };
type GridT = {
  box: { node_id: string; name: string; title: string };
  capacity: number; used: number; cards: number; free: number;
  rows: number | null; cols: number | null; cells: CellT[]; unpositioned: CardT[];
};
type LocateHit = {
  card_id: string | null; card_no: string | null; sample_no?: string;
  box: { node_id: string; name: string; title: string } | null;
  well: string | null; path: string | null; unpositioned: boolean; duplicates?: string[];
};
type SampleT = { id: string; sample_no: string; host: string | null; variety: string | null; result_status: string | null; well_no: number | null; collect_year: string | null; collect_month: string | null; collect_day: string | null };
type CardDetail = { card: { card_no: string; sample_count: number; country: string | null; sample_year: string | null; province: string | null; return_date: string | null; note: string | null }; well: string | null; samples: SampleT[] };

// 与 DnaBoxes 同款网格排布：孔名 A1.. → 行列矩阵；非规则命名的盒流式排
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
const collectDate = (s: SampleT) => [s.collect_year, s.collect_month, s.collect_day].filter(Boolean).join('-') || '—';

export default function ArchiveBoxes() {
  const [boxes, setBoxes] = useState<BoxRow[]>([]);
  const [boxId, setBoxId] = useState('');
  const [grid, setGrid] = useState<GridT | null>(null);
  const [loading, setLoading] = useState(true);
  const [gridLoading, setGridLoading] = useState(false);
  const [q, setQ] = useState('');
  const [locating, setLocating] = useState(false);
  const [highlight, setHighlight] = useState<{ card_id?: string; well: string | null } | null>(null);
  const [openCard, setOpenCard] = useState<{ card: CardT; well: string | null } | null>(null);
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const cellRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    (async () => {
      try {
        const r = await api<{ rows: BoxRow[] }>('/api/fta/archive-boxes');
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
      try { const g = await api<GridT>(`/api/fta/archive-boxes/${boxId}`); if (alive) setGrid(g); }
      catch (e: any) { if (alive) { setGrid(null); toast(e.message || '加载失败', 'danger'); } }
      finally { if (alive) setGridLoading(false); }
    })();
    return () => { alive = false; };
  }, [boxId]);

  // 定位成功后把高亮孔位滚进视野
  useEffect(() => {
    if (!highlight?.well) return;
    const el = cellRefs.current.get(highlight.well);
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [highlight, grid]);

  async function doLocate() {
    const t = q.trim();
    if (!t || locating) return;
    setLocating(true);
    try {
      const hit = await api<LocateHit>(`/api/fta/archive-locate?q=${encodeURIComponent(t)}`);
      if (!hit.box) {
        setHighlight(null);
        toast(hit.card_no
          ? `找到卡 ${hit.card_no}，但它还没有归档到存储盒。先到「晚疫病菌库 → 冻存管与位置」把它挂到盒内孔位。`
          : `样品 ${hit.sample_no || t} 还没有挂到卡上。先在「样品」页补挂卡，再回来定位盒位。`, 'warn');
        return;
      }
      setBoxId(hit.box.node_id);
      setHighlight({ card_id: hit.card_id || undefined, well: hit.well });
      const dup = hit.duplicates?.length ? `（注意：另有同号记录 ${hit.duplicates.join('、')}，请核对）` : '';
      toast(hit.well
        ? `已定位到 ${hit.box.name} ${hit.well} · ${hit.path}${dup}`
        : `已定位到 ${hit.box.name}（整盒挂卡，未精确到孔位）· ${hit.path}${dup}`, 'ok');
    } catch (e: any) { toast(e.message || '没有找到', 'warn'); }
    finally { setLocating(false); }
  }

  async function viewCard(card: CardT, well: string | null) {
    setOpenCard({ card, well });
    setDetail(null);
    try { setDetail(await api<CardDetail>(`/api/fta/archive-boxes/${boxId}/cards/${card.card_id}`)); }
    catch { /* 保留概要 */ }
  }

  const cur = boxes.find(b => b.node_id === boxId) || null;
  const { mode, matrix, cols: dispCols } = layoutCells(grid?.cells || [], grid?.rows ?? null, grid?.cols ?? null);
  const gridCols = mode === 'matrix' ? dispCols : Math.min(Math.max(1, grid?.cells.length || 1), 12);

  return (
    <div>
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6, marginBottom: 'var(--sp-4)' }}>
        回收回来的 FTA 卡会归档进存储盒的一个孔位（在「样品 / 存储」里把卡挂到盒位）。这里选一个盒就能看到哪些孔位放了卡：
        绿色是已挂卡的孔位，点它可以看卡上的样品。记不清卡放在哪时，用上面的搜索框直接搜卡号即可定位。
      </div>

      {/* 搜索定位（本页主入口）：卡号/样品号都行，有无连字符均可 */}
      <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)' }}>
        <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="field" style={{ flex: '1 1 320px', minWidth: 280 }}>
            <span className="label">搜索定位 · 卡号 / 样品号</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input className="input" value={q} onChange={e => setQ(e.target.value)}
                placeholder="输入卡号或样品号，如 BD-2024-01 / BD202401"
                onKeyDown={e => { if (e.key === 'Enter') doLocate(); }} />
              <button className="btn btn-primary" onClick={doLocate} disabled={locating || !q.trim()}
                title="按卡号或样品号查找它归档在哪个盒的哪个孔位">
                <Search size={15} />{locating ? '查找中…' : '搜索定位'}
              </button>
            </div>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
              有无连字符都可以（BD-2024-01 与 BD202401 等效），也支持样品号和卡的老编号。回车或点按钮，系统会自动选中它所在的盒并高亮孔位。
            </span>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="card card-pad"><SkeletonLines rows={6} /></div>
      ) : boxes.length === 0 ? (
        <div className="card card-pad">
          <EmptyState icon={<Boxes size={20} />} title="还没有装卡的归档盒"
            hint="先到「晚疫病菌库 → 冻存管与位置」建设备（可设层），在设备/层下新建盒子并填行列数（如 8×12 自动生成 96 个孔位）；再把回收的卡挂到盒内孔位，这里就能看到每盒的占用。" />
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 'var(--sp-4)' }}>
            <div className="field" style={{ minWidth: 320 }}>
              <span className="label">选择归档盒</span>
              <select className="select" value={boxId} onChange={e => { setBoxId(e.target.value); setHighlight(null); }}>
                {boxes.map(b => <option key={b.node_id} value={b.node_id}>{b.name}（{b.title}）· 剩 {b.free} 位</option>)}
              </select>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
                括号里是盒所在的设备/层位置，「剩 N 位」是还没挂卡的孔位数。
              </span>
            </div>
            {cur && (
              <div className="muted num" style={{ fontSize: 'var(--fs-sm)', paddingBottom: 22 }}>
                容量 {cur.capacity} · 已占 {cur.used} 孔 · 挂卡 {cur.cards} 张 · 空位 {cur.free}
              </div>
            )}
          </div>

          <div className="card card-pad">
            {gridLoading || !grid ? (
              <SkeletonLines rows={6} />
            ) : grid.cells.length === 0 ? (
              <EmptyState icon={<Grid3x3 size={20} />} title="这个盒还没有孔位"
                hint="在存储模块打开该盒，用「容量/孔位」填行列数（如 8×12）自动生成 A1.. 孔位，然后把卡挂上去。" />
            ) : (
              <>
                <div className="legend">
                  <span className="label">图例</span>
                  <span><i style={{ background: 'var(--accent)' }} />已挂卡（点击看样品）</span>
                  <span><i style={{ background: 'var(--surface-2)' }} />空位</span>
                  <span><i style={{ background: 'var(--accent-2)' }} />搜索定位到的孔位</span>
                </div>
                <div style={{ overflow: 'auto' }}>
                  <div style={{ display: 'grid', gap: 8, gridTemplateColumns: `repeat(${gridCols}, minmax(44px, 1fr))`, minWidth: 560 }}>
                    {matrix.flatMap((row, ri) => row.map((c, ci) => {
                      const isHit = !!c?.card && highlight?.well === c.well;
                      return (
                        <div key={c?.slot_id || `${ri}-${ci}`}
                          ref={el => { const k = c ? c.well : `${ri}-${ci}`; if (el) cellRefs.current.set(k, el); else cellRefs.current.delete(k); }}
                          className={c?.card ? 'well occupied ok' : 'well empty'}
                          title={c?.card ? `${c.well} · ${c.card.card_no}（${c.card.sample_count} 样品${c.card.sample_year ? ` · ${c.card.sample_year} 年` : ''}）` : (c ? `${c.well} · 空位` : '')}
                          style={{
                            height: 40, fontSize: 'var(--fs-xs)',
                            ...(isHit ? { boxShadow: '0 0 0 3px var(--paper), 0 0 0 6px var(--accent-2)', zIndex: 1 } : null),
                          }}
                          onClick={() => c?.card && viewCard(c.card, c.well)}>
                          {mode === 'matrix' ? coord(ri, ci) : (c?.well || '')}
                        </div>
                      );
                    }))}
                  </div>
                </div>
                {grid.unpositioned.length > 0 && (
                  <div style={{ marginTop: 'var(--sp-4)', paddingTop: 'var(--sp-4)', borderTop: '1px solid var(--border)' }}>
                    <div className="label" style={{ marginBottom: 6 }}>整盒挂卡（未精确到孔位）· {grid.unpositioned.length} 张</div>
                    <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5, marginBottom: 8 }}>
                      这些卡直接挂在整个盒上、没指定具体孔位（历史数据常见）。需要精确定位时，在存储模块把卡改挂到具体孔位。
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {grid.unpositioned.map(c => (
                        <button key={c.card_id} className="btn btn-ghost btn-sm"
                          title={`${c.card_no} · ${c.sample_count} 样品 · 点击看卡上样品`}
                          style={highlight?.card_id === c.card_id ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 3px var(--accent-soft)' } : undefined}
                          onClick={() => viewCard(c, null)}>
                          {c.card_no}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}

      <Drawer open={!!openCard} onClose={() => setOpenCard(null)}
        title={`卡 ${openCard?.card.card_no || ''}${openCard?.well ? ` · 孔位 ${openCard.well}` : '（整盒挂卡）'}`}
        footer={
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-ghost" onClick={() => setOpenCard(null)}>关闭</button>
            <button className="btn btn-primary" onClick={() => { location.hash = '#/fta?tab=samples'; }}>在样品列表打开 →</button>
          </div>
        }>
        {openCard && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div><div className="label">卡号</div><div className="mono" style={{ fontWeight: 600 }}>{openCard.card.card_no}</div></div>
              <div><div className="label">样品数</div><div className="num">{detail?.card.sample_count ?? openCard.card.sample_count}</div></div>
              <div><div className="label">归档位置</div><div>{grid?.box.title || '—'}{openCard.well ? ` / ${openCard.well}` : ''}</div></div>
              <div><div className="label">来源 / 年份</div><div>{detail ? `${detail.card.country || '—'} / ${detail.card.sample_year || '—'}` : '…'}</div></div>
              <div><div className="label">回收日期</div><div className="num">{detail?.card.return_date || '—'}</div></div>
              <div><div className="label">省份</div><div>{detail?.card.province || '—'}</div></div>
            </div>
            <div>
              <div className="label" style={{ marginBottom: 6 }}>卡上样品（点击样品号到样品页）</div>
              {detail ? (
                detail.samples.length === 0 ? (
                  <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>这张卡还没有登记样品。</div>
                ) : (
                  <table className="table" style={{ width: '100%' }}>
                    <thead>
                      <tr><th>孔</th><th>样品号</th><th>寄主 / 品种</th><th>结果状态</th><th>采样日期</th></tr>
                    </thead>
                    <tbody>
                      {detail.samples.map(s => (
                        <tr key={s.id}>
                          <td className="num">{s.well_no ?? '—'}</td>
                          <td><a href="#/fta?tab=samples" className="mono">{s.sample_no}</a></td>
                          <td>{[s.host, s.variety].filter(Boolean).join(' / ') || '—'}</td>
                          <td><StatusPill status={s.result_status || undefined} />{!s.result_status && <span className="muted">—</span>}</td>
                          <td className="num">{collectDate(s)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              ) : (
                <SkeletonLines rows={3} />
              )}
            </div>
            <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
              想把卡挪到其他孔位：到「晚疫病菌库 → 冻存管与位置」里选中这张卡的归档位置改挂。本页只做查看，不改动数据。
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
