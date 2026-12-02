import { useEffect, useRef, useState } from 'react';
import { api, qs } from '../../api';
import { toast } from '../../components/ui';

// 操作员页面共用：字典下拉 + 菌株防抖搜索（扫码/输入），供批量补录与巡检复用。

export type IsoRow = {
  id: string;
  isolate_no: string;
  country?: string | null;
  region?: string | null;
  last_activation_date?: string | null;
};

export type DictItem = { code: string; title_zh: string; title_en?: string; sort_order?: number };

export function useDict(group: string) {
  const [items, setItems] = useState<DictItem[]>([]);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await api<{ items: DictItem[] }>('/api/dict' + qs({ group }));
        if (alive) setItems(r.items || []);
      } catch { /* 下拉加载失败不阻断页面 */ }
    })();
    return () => { alive = false; };
  }, [group]);
  return items;
}

export function dictLabel(items: DictItem[], code?: string | null) {
  if (!code) return '—';
  const raw = items.find(i => i.code === code)?.title_zh || code;
  return code === 'discard' && raw === '淘汰/丢弃' ? '状态标记 / 停保' : raw;
}

// 时间显示统一走 src/time.ts（UTC 存储 → 本地时区渲染）
export { fmtDateTime, localToday } from '../../time';

// 输入防抖检索 /api/isolates?q=；search() 返回本次结果，便于扫码时“唯一命中即选中”
export function useIsolateSearch() {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<IsoRow[]>([]);
  const [searching, setSearching] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const seq = useRef(0);

  async function search(term: string): Promise<IsoRow[]> {
    const v = (term || '').trim();
    if (!v) { setResults([]); return []; }
    const my = ++seq.current;
    setSearching(true);
    try {
      const r = await api<{ rows: IsoRow[] }>('/api/isolates' + qs({ q: v, limit: 10 }));
      const rows = r.rows || [];
      if (my === seq.current) setResults(rows);
      return rows;
    } catch (e: any) {
      toast(e.message || '查询失败', 'danger');
      return [];
    } finally {
      if (my === seq.current) setSearching(false);
    }
  }

  useEffect(() => {
    const v = q.trim();
    if (!v) { setResults([]); return; }
    const t = window.setTimeout(() => { void search(v); }, 250);
    return () => window.clearTimeout(t);
    // search 仅依赖入参；此处按输入节流即可
  }, [q]);

  function clearResults() { setQ(''); setResults([]); }
  return { q, setQ, results, searching, search, clearResults, scanOpen, setScanOpen };
}

export function IsoSearchResults({ rows, searching, onPick }: {
  rows: IsoRow[]; searching: boolean; onPick: (r: IsoRow) => void;
}) {
  if (!searching && rows.length === 0) return null;
  return (
    <div className="card" style={{ marginTop: 'var(--sp-2)', maxHeight: 260, overflow: 'auto' }}>
      {searching && <div className="muted" style={{ padding: '10px 12px', fontSize: 'var(--fs-sm)' }}>查询中…</div>}
      {rows.map(r => (
        <button key={r.id} type="button" onClick={() => onPick(r)}
          style={{ display: 'flex', width: '100%', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '10px 12px', background: 'transparent', border: 0, borderBottom: '1px solid var(--border)', color: 'inherit', font: 'inherit', cursor: 'pointer', textAlign: 'left' }}>
          <span className="mono" style={{ fontWeight: 600 }}>{r.isolate_no}</span>
          <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
            {[r.country, r.last_activation_date ? `最近活化 ${r.last_activation_date}` : null].filter(Boolean).join(' · ') || '—'}
          </span>
        </button>
      ))}
    </div>
  );
}
