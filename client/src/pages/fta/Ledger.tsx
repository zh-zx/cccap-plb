import { useEffect, useState } from 'react';
import { ClipboardList, FlaskConical, History } from 'lucide-react';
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
  const [adding, setAdding] = useState(false); // 补录历史收样弹层
  const [addForm, setAddForm] = useState<any>({});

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
  const af = (k: string) => (e: any) => setAddForm((s: any) => ({ ...s, [k]: e.target.value }));

  function openAdd() {
    setAddForm({
      return_date: '', return_year: '', country: '', province: '', sender: '', quantity: '',
      courier: '', tracking_no: '', note: '', card_no_first: '', card_no_last: '',
    });
    setAdding(true);
  }

  // 补录历史收样：只记一条流水、不分配编号；可选填首末卡号把段内未挂流水的卡挂过来
  async function submitAdd() {
    if (!addForm) return;
    if (!/^\d{4}$/.test(String(addForm.return_year || ''))) { toast('样品年份要填 4 位数字（如 2019）', 'warn'); return; }
    if (!addForm.country) { toast('请选择来源地区', 'warn'); return; }
    if (!!String(addForm.card_no_first || '').trim() !== !!String(addForm.card_no_last || '').trim()) { toast('首卡号与末卡号要同时填写（或都留空）', 'warn'); return; }
    setSaving(true);
    try {
      const r = await api<{ linked_cards: number; skipped_cards: number }>('/api/fta/returns', { method: 'POST', body: JSON.stringify({
        return_date: addForm.return_date || null,
        return_year: String(addForm.return_year),
        country: addForm.country,
        province: addForm.province || null,
        sender: addForm.sender || null,
        quantity: Number(addForm.quantity) || 0,
        courier: addForm.courier || null,
        tracking_no: addForm.tracking_no || null,
        note: addForm.note || null,
        card_no_first: String(addForm.card_no_first || '').trim() || null,
        card_no_last: String(addForm.card_no_last || '').trim() || null,
      }) });
      setAdding(false);
      const linked = r.linked_cards || 0, skipped = r.skipped_cards || 0;
      toast(linked > 0 || skipped > 0
        ? `补录完成：挂接 ${linked} 张卡${skipped ? `，${skipped} 张已挂在其它记录上被跳过` : ''}`
        : '补录完成', 'ok');
      load();
    } catch (e: any) { toast(e.message || '补录失败', 'danger'); }
    finally { setSaving(false); }
  }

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
        <input className="input" style={{ width: 230 }} placeholder="搜索：寄件人 / 快递单号 / 地区"
          value={q} onChange={e => setQ(e.target.value)} />
        <select className="select" style={{ width: 140 }} title="按样品来源地区筛选（登记时填的地区）"
          value={country} onChange={e => setCountry(e.target.value)}>
          <option value="">地区 全部</option>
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
          <button className="btn btn-primary btn-sm" title="补录历史收样：把系统上线之前收到的样品批次记进台账（不分配新编号）"
            onClick={openAdd}>
            <History size={16} />补录历史收样
          </button>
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
                <th>地区</th>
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
                    <td className="num" title={r.card_count > 0 ? '实际挂到这条记录的卡片数' : '未挂接卡片，按补录时填的卡片数量显示'}>
                      {(r.card_count ?? 0) > 0 ? r.card_count : (r.quantity || 0)}</td>
                    <td className="num" title="按每卡样品数折算出的样品总数（未挂卡时不显示）">
                      {(r.card_count ?? 0) > 0 ? (r.sample_count ?? 0) : '—'}</td>
                    <td className="mono" title={r.card_no_first ? `首卡 ${r.card_no_first} · 末卡 ${r.card_no_last}` : '这条回收没有关联到卡片（散卡回收）'}>
                      {r.card_no_first
                        ? (r.card_no_first === r.card_no_last ? r.card_no_first : `${r.card_no_first} – ${r.card_no_last}`)
                        : '未关联卡片'}
                    </td>
                    <td className="num">{(r.sample_count ?? 0) > 0 ? `${r.sampled_count ?? 0}/${r.sample_count}` : '—'}</td>
                    <td>{r.sender || '—'}</td>
                    <td>{[r.courier, r.tracking_no].filter(Boolean).join(' · ') || '—'}</td>
                    <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                      <button className="btn btn-ghost btn-sm" title="修改这条收样记录：日期 / 寄件人 / 数量 / 地区 / 省份 / 快递 / 单号 / 备注"
                        onClick={() => openEdit(r)}>编辑</button>
                      <button className="btn btn-ghost btn-sm" title="打开样品列表，并按该批的地区 / 年份预填筛选"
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
            <Field label="来源地区" hint="样品来源地区，决定样品编号前缀（TH=泰国、CN=中国）。">
              <select className="select" value={editForm.country} onChange={ef('country')}>
                <option value="">选择…</option>
                {countries.map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}
              </select>
            </Field>
            <Field label="省份" hint="中国样品填省份名（如 云南）；其他地区可留空。">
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

      {/* 补录历史收样弹层：只记流水不分配编号；可选编号段挂卡 */}
      <Modal open={adding} onClose={() => setAdding(false)} title="补录历史收样" wide
        footer={<>
          <button className="btn btn-ghost" onClick={() => setAdding(false)}>取消</button>
          <button className="btn btn-primary" onClick={submitAdd} disabled={saving}>{saving ? '保存中…' : '补录'}</button>
        </>}>
        <p className="muted" style={{ margin: '0 0 var(--sp-4)', fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>
          用来把<b>系统上线之前</b>收到的样品批次记进台账：只新增一条收样记录，<b>不会生成新编号</b>。
          样品本身的信息（寄主、GPS 等）请用「样品管理 → 批量导入样品」按样品编号补录。
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-4)' }}>
          <Field label="收样日期" hint="当时卡片寄到的日期，可后补；留空不影响记录。">
            <input className="input" type="date" value={addForm.return_date} onChange={af('return_date')} />
          </Field>
          <Field label="样品年份" hint="编号里的年份（如 2019 年采的填 2019）。台账按它筛选，必填。">
            <input className="input" type="number" min={1990} max={2100} value={addForm.return_year} onChange={af('return_year')} />
          </Field>
          <Field label="来源地区" hint="样品来自哪个地区（TH=泰国、CN=中国），台账按它筛选。必填。">
            <select className="select" value={addForm.country} onChange={af('country')}>
              <option value="">选择…</option>
              {countries.map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}
            </select>
          </Field>
          <Field label="省份" hint="中国样品填省份名（如 云南）；其他地区可留空。">
            <input className="input" value={addForm.province} onChange={af('province')} />
          </Field>
          <Field label="寄件人" hint="当时是谁寄来的，可留空。">
            <input className="input" value={addForm.sender} onChange={af('sender')} />
          </Field>
          <Field label="卡片数量" hint="这批一共几张卡，只是记录；挂上编号段后台账按实际挂接数显示。">
            <input className="input" type="number" min={0} value={addForm.quantity} onChange={af('quantity')} />
          </Field>
          <Field label="快递公司" hint="选填，可后补。">
            <select className="select" value={addForm.courier} onChange={af('courier')}>
              <option value="">选择…</option>
              {couriers.map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}
            </select>
          </Field>
          <Field label="快递单号" hint="选填，可后补。">
            <input className="input" value={addForm.tracking_no} onChange={af('tracking_no')} />
          </Field>
          <Field label="首卡号" hint="可选。填这批编号段的第一张卡号（如 TH-2019-01）。要与末卡号同时填。">
            <input className="input" value={addForm.card_no_first} onChange={af('card_no_first')} />
          </Field>
          <Field label="末卡号" hint="可选。编号段的最后一张卡号（如 TH-2019-40）。系统把段内还没挂在别的收样记录上的卡挂到这条记录，台账的卡数/样品数/编号段/查看样品随之生效。">
            <input className="input" value={addForm.card_no_last} onChange={af('card_no_last')} />
          </Field>
          <Field label="备注" hint="其他要记住的事（如当年分两次寄到）。">
            <input className="input" value={addForm.note} onChange={af('note')} />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
