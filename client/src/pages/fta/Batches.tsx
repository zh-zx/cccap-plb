import { useEffect, useState } from 'react';
import { Fingerprint, Upload } from 'lucide-react';
import { api, qs } from '../../api';
import { Modal, EmptyState, Pagination } from '../../components/ui';
import ImportModal from '../../components/ImportModal';

const emptyForm: any = { send_date: '', send_year: '', card_type: '', quantity: '', card_no_start: '', card_no_end: '', recipient: '', country: '', contact: '', address: '', courier: '', tracking_no: '', note: '' };

// 点同列在升/降间翻转（降序 ▼）；点新列先升序（▲）
type SortState = { key: string; dir: 1 | -1 } | null;
function flipSort(sort: SortState, col: string): SortState {
  if (sort?.key === col) return { key: col, dir: (sort.dir === 1 ? -1 : 1) as 1 | -1 };
  return { key: col, dir: 1 };
}
// 可排序列头：hover 高亮 + 「点击排序」提示，激活列带 ▲/▼ 指示（与服务端排序参数联动）
function SortTh({ label, num, col, sort, onSort }: { label: string; num?: boolean; col: string; sort: SortState; onSort: (col: string) => void }) {
  const active = sort?.key === col;
  return (
    <th className={`th-sort${num ? ' num' : ''}`} title="点击排序"
      aria-sort={active ? (sort!.dir === 1 ? 'ascending' : 'descending') : 'none'}
      onClick={() => onSort(col)}>
      {label}
      {active && <span aria-hidden style={{ color: 'var(--accent)', marginLeft: 2 }}>{sort!.dir === 1 ? '▲' : '▼'}</span>}
    </th>
  );
}

function FormField({ label, type = 'text', ph = '', value, onChange }: { label: string; type?: string; ph?: string; value: string; onChange: (e: any) => void }) {
  return (
    <div className="field" style={{ minWidth: 150, flex: '1 1 150px' }}>
      <span className="label">{label}</span>
      <input className="input" type={type} placeholder={ph} value={value} onChange={onChange} />
    </div>
  );
}

export default function Batches() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1); const size = 20;
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<SortState>(null); // null = 后端默认建批时间倒序
  const [dict, setDict] = useState<any>({});
  const [open, setOpen] = useState(false);
  const [impOpen, setImpOpen] = useState(false);
  const [form, setForm] = useState<any>({ ...emptyForm });
  const [retFor, setRetFor] = useState<any>(null);
  const [ret, setRet] = useState<any>({ return_date: '', sender: '', quantity: '', country: '', courier: '', tracking_no: '', note: '' });

  async function load() {
    const r = await api('/api/fta/batches' + qs({ q, limit: size, offset: (page - 1) * size, sort: sort?.key, dir: sort ? (sort.dir === 1 ? 'asc' : 'desc') : undefined }));
    setRows(r.rows); setTotal(r.total);
  }
  useEffect(() => { load(); }, [page, q, sort]);
  useEffect(() => { (async () => { const [country, card_type, courier] = await Promise.all([api('/api/dict?group=country'), api('/api/dict?group=card_type'), api('/api/dict?group=courier')]); setDict({ country: country.items, card_type: card_type.items, courier: courier.items }); })(); }, []);
  const set = (k: string) => (e: any) => setForm((f: any) => ({ ...f, [k]: e.target.value }));
  async function create() { await api('/api/fta/batches', { method: 'POST', body: JSON.stringify({ ...form, quantity: +form.quantity || 0 }) }); setOpen(false); setForm({ ...emptyForm }); setPage(1); load(); }
  async function addReturn() { await api(`/api/fta/batches/${retFor.id}/returns`, { method: 'POST', body: JSON.stringify({ ...ret, quantity: +ret.quantity || 0 }) }); const rid = retFor.id; setRetFor(null); load(); void rid; }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-4)', gap: 12, flexWrap: 'wrap' }}>
        <span className="muted">共 {total} 批 · 发卡后常跨年部分回收，未用卡可留用 · 点列头可排序</span>
        <div style={{ display: 'flex', gap: 8 }}>
          <input className="input" style={{ width: 240 }} placeholder="搜索 领用人 / 编号段 / 地区" value={q} onChange={e => { setPage(1); setQ(e.target.value); }} />
          <button className="btn btn-ghost btn-sm" title="从 Excel 批量导入发卡批次（按批次号新增/更新）" onClick={() => setImpOpen(true)}><Upload size={16} />导入</button>
          <button className="btn btn-primary" onClick={() => setOpen(true)}>+ 新建批次</button>
        </div>
      </div>

      <div className="card" style={{ overflow: 'auto' }}>
        <table className="table">
          <thead><tr>
            <SortTh label="编号段" col="card_no_start" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <SortTh label="发卡日期" num col="send_date" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <SortTh label="类型" col="card_type" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <SortTh label="数量" num col="quantity" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <SortTh label="已回收" num col="returned_qty" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <SortTh label="领用人" col="recipient" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <SortTh label="地区" col="country" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <SortTh label="快递单号" col="tracking_no" sort={sort} onSort={(c) => { setPage(1); setSort(flipSort(sort, c)); }} />
            <th className="ta-r"></th>
          </tr></thead>
          <tbody>
            {rows.map(b => (
              <tr key={b.id}>
                <td className="mono">{b.card_no_start}–{b.card_no_end}</td>
                <td className="num">{b.send_date || '—'}</td>
                <td>{b.card_type || '—'}</td>
                <td className="num">{b.quantity}</td>
                <td className="num">{b.returned_qty ?? 0}</td>
                <td>{b.recipient}</td>
                <td className="mono">{b.country}</td>
                <td className="mono">{b.tracking_no || '—'}</td>
                <td className="ta-r"><button className="btn btn-ghost btn-sm" onClick={() => { setRetFor(b); setRet({ return_date: '', sender: b.recipient || '', quantity: '', country: b.country || '', courier: '', tracking_no: '', note: '' }); }}>登记回收</button></td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={9}><EmptyState icon={<Fingerprint size={20} />} title="还没有发卡批次" hint="点“+ 新建批次”录入，或从 Excel 批量导入" /></td></tr>}
          </tbody>
        </table>
      </div>
      <Pagination page={page} size={size} total={total} onPage={setPage} />

      <Modal open={open} onClose={() => setOpen(false)} title="新建发卡批次" wide
        footer={<><button className="btn btn-ghost" onClick={() => setOpen(false)}>取消</button><button className="btn btn-primary" onClick={create}>保存</button></>}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 'var(--sp-4)' }}>
          <FormField label="发卡日期" type="date" value={form.send_date} onChange={set('send_date')} />
          <FormField label="发卡年份" ph="2024" value={form.send_year} onChange={set('send_year')} />
          <div className="field"><span className="label">卡片类型</span>
            <select className="select" value={form.card_type} onChange={set('card_type')}><option value="">选择…</option>{(dict.card_type || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
          <FormField label="发卡数量" type="number" value={form.quantity} onChange={set('quantity')} />
          <FormField label="编号起" value={form.card_no_start} onChange={set('card_no_start')} /><FormField label="编号止" value={form.card_no_end} onChange={set('card_no_end')} />
          <FormField label="领用人" value={form.recipient} onChange={set('recipient')} />
          <div className="field"><span className="label">地区</span>
            <select className="select" value={form.country} onChange={set('country')}><option value="">选择…</option>{(dict.country || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}</select></div>
          <div className="field"><span className="label">快递公司</span>
            <select className="select" value={form.courier} onChange={set('courier')}><option value="">选择…</option>{(dict.courier || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
          <FormField label="联系方式" value={form.contact} onChange={set('contact')} /><FormField label="收件地址" value={form.address} onChange={set('address')} /><FormField label="快递单号" value={form.tracking_no} onChange={set('tracking_no')} />
          <div style={{ gridColumn: '1 / -1' }}><FormField label="备注" value={form.note} onChange={set('note')} /></div>
        </div>
      </Modal>

      <Modal open={!!retFor} onClose={() => setRetFor(null)} title="登记回收"
        footer={<><button className="btn btn-ghost" onClick={() => setRetFor(null)}>取消</button><button className="btn btn-primary" onClick={addReturn}>提交</button></>}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">回收日期</span><input className="input" type="date" value={ret.return_date} onChange={e => setRet((s: any) => ({ ...s, return_date: e.target.value }))} /></div>
          <div className="field"><span className="label">寄卡人</span><input className="input" value={ret.sender} onChange={e => setRet((s: any) => ({ ...s, sender: e.target.value }))} /></div>
          <div className="field"><span className="label">回收数量</span><input className="input" type="number" value={ret.quantity} onChange={e => setRet((s: any) => ({ ...s, quantity: e.target.value }))} /></div>
          <div className="field"><span className="label">地区</span><input className="input" value={ret.country} onChange={e => setRet((s: any) => ({ ...s, country: e.target.value }))} /></div>
          <div className="field"><span className="label">快递单号</span><input className="input" value={ret.tracking_no} onChange={e => setRet((s: any) => ({ ...s, tracking_no: e.target.value }))} /></div>
          <div className="field"><span className="label">备注</span><input className="input" value={ret.note} onChange={e => setRet((s: any) => ({ ...s, note: e.target.value }))} /></div>
        </div>
      </Modal>

      <ImportModal open={impOpen} onClose={() => setImpOpen(false)} target="fta_batch" title="批量导入发卡批次（Excel）" onDone={() => { setPage(1); load(); }} />
    </div>
  );
}
