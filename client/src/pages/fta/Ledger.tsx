import { useEffect, useState } from 'react';
import { ClipboardList, FlaskConical } from 'lucide-react';
import { api, qs } from '../../api';
import { EmptyState, Modal, SkeletonLines, toast } from '../../components/ui';

// 收样台账（F2）：每行 = 一次回收流水（fta_return）+ 聚合（卡数 / 样品数 / 编号段 / 已补采样数）。
// 接口契约：GET /api/fta/ledger?q&country&year&limit&offset；PUT /api/fta/returns/:id（白名单字段）。
// 「查看样品」跳 #/fta?tab=samples&country=..&year=..，由 Samples 挂载时读 hash 预填筛选。
const LIMIT = 500;

// 单字段：标签 + 输入 + 白话说明（与登记表单同款，零基础红线：每个字段一行「这是干什么的 / 填什么」）
function Field({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="field" style={{ minWidth: 200, flex: '1 1 200px' }}>
      <span className="label">{label}</span>
      {children}
      <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>{hint}</span>
    </div>
  );
}

const distinctYears = (rows: any[]) =>
  Array.from(new Set(rows.map((r: any) => String(r.return_year || '')).filter(Boolean))).sort().reverse();

export default function Ledger({ onGoRegister }: { onGoRegister: () => void }) {
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [country, setCountry] = useState('');
  const [year, setYear] = useState('');
  const [yearOpts, setYearOpts] = useState<string[]>([]); // 年份下拉选项：取自无筛选数据的 return_year 去重（不随筛选缩水）
  const [countries, setCountries] = useState<any[]>([]);
  const [couriers, setCouriers] = useState<any[]>([]);
  const [editing, setEditing] = useState<any>(null); // 正在编辑的台账行（一条回收流水）
  const [editForm, setEditForm] = useState<any>({});
  const [saving, setSaving] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const r = await api('/api/fta/ledger' + qs({ q, country, year, limit: LIMIT, offset: 0 }));
      setRows(r.rows || []);
      // 无任何筛选时用本次数据刷新年份选项；有筛选时保持不动，避免下拉随筛选缩水
      if (!q && !country && !year) setYearOpts(distinctYears(r.rows || []));
    } catch (e: any) { toast(e.message || '读取收样台账失败', 'danger'); setRows([]); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, [q, country, year]);
  useEffect(() => { (async () => {
    try {
      const [country, courier] = await Promise.all([api('/api/dict?group=country'), api('/api/dict?group=courier')]);
      setCountries(country.items || []); setCouriers(courier.items || []);
    } catch { /* 字典拉不到时下拉为空，不阻断列表 */ }
  })(); }, []);

  function openEdit(r: any) {
    setEditing(r);
    setEditForm({
      return_date: r.return_date || '', sender: r.sender || '',
      quantity: r.quantity == null ? '' : String(r.quantity),
      country: r.country || '', province: r.province || '',
      courier: r.courier || '', tracking_no: r.tracking_no || '', note: r.note || '',
    });
  }
  const ef = (k: string) => (e: any) => setEditForm((s: any) => ({ ...s, [k]: e.target.value }));

  async function saveEdit() {
    if (!editing) return;
    setSaving(true);
    try {
      // 白名单字段（契约）：return_date/sender/courier/tracking_no/note/country/province/quantity
      await api(`/api/fta/returns/${editing.id}`, { method: 'PUT', body: JSON.stringify({
        return_date: editForm.return_date || null,
        sender: editForm.sender || null,
        quantity: Number(editForm.quantity) || 0,
        country: editForm.country || null,
        province: editForm.province || null,
        courier: editForm.courier || null,
        tracking_no: editForm.tracking_no || null,
        note: editForm.note || null,
      }) });
      toast('收样记录已更新', 'ok');
      setEditing(null);
      load();
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    finally { setSaving(false); }
  }

  // 跳样品管理：带上该批的国家 / 样品年份，Samples 挂载时预填筛选
  function viewSamples(r: any) {
    const p = new URLSearchParams({ tab: 'samples' });
    if (r.country) p.set('country', String(r.country));
    if (r.return_year) p.set('year', String(r.return_year));
    location.hash = `#/fta?${p.toString()}`;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
      {/* 筛选行 */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <input className="input" style={{ width: 230 }} placeholder="搜索：寄件人 / 快递单号 / 国家"
          value={q} onChange={e => setQ(e.target.value)} />
        <select className="select" style={{ width: 140 }} title="按样品来源国家筛选（登记时填的国家）"
          value={country} onChange={e => setCountry(e.target.value)}>
          <option value="">国家 全部</option>
          {countries.map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}
        </select>
        <select className="select" style={{ width: 110 }} title="按该批回收登记时填的样品年份筛选（编号里的年份）"
          value={year} onChange={e => setYear(e.target.value)}>
          <option value="">年份 全部</option>
          {yearOpts.map(y => <option key={y} value={y}>{y}</option>)}
        </select>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
          {loading ? '加载中…' : rows.length >= LIMIT ? `共 ${rows.length}+ 条（仅显示前 ${LIMIT} 条，请用筛选缩小范围）` : `共 ${rows.length} 条`}
        </span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button className="btn btn-ghost btn-sm" title="采样信息导入：把 Excel 里的寄主/品种/采样人等补到样品上"
            onClick={() => { location.hash = '#/fta?tab=sampling'; }}>
            <FlaskConical size={16} />去补采样信息
          </button>
        </div>
      </div>

      {/* 列表 / 空态 / 加载态 */}
      {!loading && rows.length === 0 ? (
        <div className="card card-pad">
          <EmptyState icon={<ClipboardList size={20} />} title="还没有收样记录"
            hint="填一次收样登记后，这里会按每批回收自动生成台账。" />
          <div style={{ textAlign: 'center', marginTop: 'var(--sp-2)' }}>
            <button className="btn btn-primary" onClick={onGoRegister}>去收样登记</button>
          </div>
        </div>
      ) : (
        <div className="card" style={{ overflow: 'auto' }}>
          {loading ? <div style={{ padding: 'var(--sp-4)' }}><SkeletonLines rows={6} /></div> : (
            <table className="table">
              <thead><tr>
                <th title="卡片寄到的日期（可点「编辑」补改）">回收日期</th>
                <th title="该批回收登记时填的样品年份（编号里的年份）">年份</th>
                <th>国家</th>
                <th className="num" title="这次回收的卡片张数">卡数</th>
                <th className="num" title="按每卡样品数折算出的样品总数">样品数</th>
                <th title="本批分配的卡号范围；散卡回收（未关联卡片）显示提示">编号段</th>
                <th className="num" title="已补采样信息（寄主等非空）的样品数 / 样品总数">已补采样</th>
                <th>寄件人</th>
                <th title="快递公司与运单号，可后补（点「编辑」修改）">快递 / 单号</th>
                <th className="ta-r">操作</th>
              </tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id}>
                    <td className="num">{r.return_date || '—'}</td>
                    <td className="num">{r.return_year || '—'}</td>
                    <td className="mono">{r.country || '—'}</td>
                    <td className="num">{r.card_count ?? 0}</td>
                    <td className="num">{r.sample_count ?? 0}</td>
                    <td className="mono" title={r.card_no_first ? `首卡 ${r.card_no_first} · 末卡 ${r.card_no_last}` : '这条回收没有关联到卡片（散卡回收）'}>
                      {r.card_no_first
                        ? (r.card_no_first === r.card_no_last ? r.card_no_first : `${r.card_no_first} – ${r.card_no_last}`)
                        : '未关联卡片'}
                    </td>
                    <td className="num">{(r.sample_count ?? 0) > 0 ? `${r.sampled_count ?? 0}/${r.sample_count}` : '—'}</td>
                    <td>{r.sender || '—'}</td>
                    <td>{[r.courier, r.tracking_no].filter(Boolean).join(' · ') || '—'}</td>
                    <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                      <button className="btn btn-ghost btn-sm" title="修改这条收样记录：日期 / 寄件人 / 数量 / 国家 / 省份 / 快递 / 单号 / 备注"
                        onClick={() => openEdit(r)}>编辑</button>
                      <button className="btn btn-ghost btn-sm" title="打开样品列表，并按该批的国家 / 年份预填筛选"
                        onClick={() => viewSamples(r)}>查看样品</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* 编辑弹层：白名单字段，保存后刷新台账 */}
      <Modal open={!!editing} onClose={() => setEditing(null)} title="编辑收样记录"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setEditing(null)}>取消</button>
          <button className="btn btn-primary" onClick={saveEdit} disabled={saving}>{saving ? '保存中…' : '保存'}</button>
        </>}>
        {editing && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-4)' }}>
            <Field label="收样日期" hint="卡片寄到的日期，台账按它排序展示；可后补。">
              <input className="input" type="date" value={editForm.return_date} onChange={ef('return_date')} />
            </Field>
            <Field label="寄件人" hint="卡片是谁寄来的（同行、合作方姓名），可留空。">
              <input className="input" value={editForm.sender} onChange={ef('sender')} />
            </Field>
            <Field label="卡片数量" hint="这次收到的卡片张数，即台账里的「卡数」列。">
              <input className="input" type="number" min={0} value={editForm.quantity} onChange={ef('quantity')} />
            </Field>
            <Field label="来源国家" hint="样品来源国家，决定样品编号前缀（TH=泰国、CN=中国）。">
              <select className="select" value={editForm.country} onChange={ef('country')}>
                <option value="">选择…</option>
                {countries.map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}
              </select>
            </Field>
            <Field label="省份" hint="中国样品填省份名（如 云南）；其他国家可留空。">
              <input className="input" value={editForm.province} onChange={ef('province')} />
            </Field>
            <Field label="快递公司" hint="选走件时的快递公司，可留空。">
              <select className="select" value={editForm.courier} onChange={ef('courier')}>
                <option value="">选择…</option>
                {couriers.map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}
              </select>
            </Field>
            <Field label="快递单号" hint="快递运单号，可后补。">
              <input className="input" value={editForm.tracking_no} onChange={ef('tracking_no')} />
            </Field>
            <Field label="备注" hint="其他要记住的事（如卡片破损、少了一张）。">
              <input className="input" value={editForm.note} onChange={ef('note')} />
            </Field>
          </div>
        )}
      </Modal>
    </div>
  );
}
