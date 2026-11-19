import { useEffect, useState } from 'react';
import { FileText, Pencil, Plus, Search, Send, Trash2 } from 'lucide-react';
import { api, qs } from '../../api';
import { Drawer, EmptyState, Modal, SkeletonLines, StatusPill, toast } from '../../components/ui';

// F6 送测批次：把要一起寄去测序的一批样品编成组（批次号自动 SEQ-年-序号）；
// 结果文件下载到本机后把路径绑到批次/样品上，供「SSR 结果」页导入时溯源。
// 数据来自 /api/fta/seq-batches(:id)(/samples)(/results) 与 /api/fta/samples。

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

type Chip = { id: string; sample_no: string };

export default function SeqBatches() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [role, setRole] = useState('');
  const canWrite = role === 'admin' || role === 'editor';

  // 新建批次弹层
  const [addOpen, setAddOpen] = useState(false);
  const [add, setAdd] = useState<any>({ batch_no: '', sent_date: today(), lab: '', note: '' });
  const [addBusy, setAddBusy] = useState(false);

  // 编辑批次弹层（批次号/送测日期/实验室/备注）
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState<any>(null);
  const [editBusy, setEditBusy] = useState(false);

  // 批次详情抽屉
  const [detail, setDetail] = useState<any>(null); // { batch, samples }
  const [detailLoading, setDetailLoading] = useState(false);
  // 入批：样品搜索 + 候选 chips（防抖，与样品页搜菌株同款交互）
  const [pick, setPick] = useState('');
  const [pickMatches, setPickMatches] = useState<any[]>([]);
  const [pickBusy, setPickBusy] = useState(false);
  const [chips, setChips] = useState<Chip[]>([]);
  const [inBatchBusy, setInBatchBusy] = useState(false);
  // 整批绑定结果文件路径
  const [wholePath, setWholePath] = useState('');
  const [bindBusy, setBindBusy] = useState(false);
  // 单样品绑定弹层
  const [bindOne, setBindOne] = useState<any>(null); // 详情清单里的一条样品
  const [onePath, setOnePath] = useState('');
  const [oneBusy, setOneBusy] = useState(false);

  useEffect(() => { api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {}); }, []);

  async function load() {
    setLoading(true);
    try { const r = await api('/api/fta/seq-batches' + qs({ q, limit: 500 })); setRows(r.rows); setTotal(r.total); }
    catch (e: any) { toast(e.message || '读取送测批次失败', 'danger'); }
    finally { setLoading(false); }
  }
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [q]); // eslint-disable-line react-hooks/exhaustive-deps

  async function openDetail(b: any) {
    setDetailLoading(true);
    setPick(''); setPickMatches([]); setChips([]); setWholePath(''); setBindOne(null);
    try { setDetail(await api(`/api/fta/seq-batches/${b.id}`)); }
    catch (e: any) { toast(e.message || '读取批次详情失败', 'danger'); }
    finally { setDetailLoading(false); }
  }
  const refreshDetail = async () => {
    if (!detail) return;
    try { setDetail(await api(`/api/fta/seq-batches/${detail.batch.id}`)); } catch { /* 保持旧数据 */ }
    load();
  };

  async function create() {
    setAddBusy(true);
    try {
      const r = await api('/api/fta/seq-batches', { method: 'POST', body: JSON.stringify(add) });
      toast(`已创建送测批次 ${r.batch_no}`, 'ok');
      setAddOpen(false); setAdd({ batch_no: '', sent_date: today(), lab: '', note: '' });
      load();
    } catch (e: any) { toast(e.message || '创建失败', 'danger'); }
    finally { setAddBusy(false); }
  }

  function openEdit(b: any) {
    setEditForm({ id: b.id, batch_no: b.batch_no, sent_date: b.sent_date || '', lab: b.lab || '', note: b.note || '' });
    setEditOpen(true);
  }

  async function saveEdit() {
    if (!editForm) return;
    setEditBusy(true);
    try {
      const r = await api(`/api/fta/seq-batches/${editForm.id}`, { method: 'PATCH', body: JSON.stringify({ batch_no: editForm.batch_no, sent_date: editForm.sent_date, lab: editForm.lab, note: editForm.note }) });
      toast(`已保存批次 ${r.batch_no} 的修改`, 'ok');
      setEditOpen(false); setEditForm(null);
      load();
      if (detail && detail.batch.id === r.id) setDetail(await api(`/api/fta/seq-batches/${r.id}`));
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    finally { setEditBusy(false); }
  }

  // 入批候选搜索（防抖）：样品号/品种/采样人
  useEffect(() => {
    if (!detail) return;
    const kw = pick.trim();
    if (!kw) { setPickMatches([]); setPickBusy(false); return; }
    setPickBusy(true);
    const t = setTimeout(async () => {
      try { const r = await api('/api/fta/samples' + qs({ q: kw, limit: 12 })); setPickMatches(r.rows.filter((s: any) => !chips.some(c => c.id === s.id))); }
      catch { setPickMatches([]); }
      finally { setPickBusy(false); }
    }, 250);
    return () => clearTimeout(t);
  }, [pick, detail, chips]);

  async function submitAdd() {
    if (!detail || !chips.length) return;
    setInBatchBusy(true);
    try {
      const r = await api(`/api/fta/seq-batches/${detail.batch.id}/samples`, { method: 'POST', body: JSON.stringify({ ids: chips.map(c => c.id) }) });
      const moved = (r.moved || []).length;
      toast(`已把 ${r.added} 个样品加入批次 ${r.batch_no}${moved ? `（其中 ${moved} 个原属其他批次，已改挂本批）` : ''}`, 'ok');
      setChips([]); setPick(''); setPickMatches([]);
      refreshDetail();
    } catch (e: any) { toast(e.message || '入批失败', 'danger'); }
    finally { setInBatchBusy(false); }
  }

  async function removeSample(s: any) {
    try {
      const r = await api(`/api/fta/seq-batches/${detail.batch.id}/samples`, { method: 'DELETE', body: JSON.stringify({ ids: [s.id] }) });
      if (r.removed) toast(`已把 ${s.sample_no} 移出批次 ${detail.batch.batch_no}`, 'ok');
      else toast(`${s.sample_no} 不属于本批次，未改动`, 'warn');
      refreshDetail();
    } catch (e: any) { toast(e.message || '移出失败', 'danger'); }
  }

  // 整批绑定：同一文件路径绑到本批全部样品（响应报告实际绑了几个）
  async function bindWhole() {
    if (!detail || !wholePath.trim()) return;
    setBindBusy(true);
    try {
      const r = await api(`/api/fta/seq-batches/${detail.batch.id}/results`, { method: 'POST', body: JSON.stringify({ result_file_path: wholePath.trim() }) });
      toast(`已把结果文件路径绑到 ${r.bound} 个样品`, 'ok');
      setWholePath('');
      refreshDetail();
    } catch (e: any) { toast(e.message || '绑定失败', 'danger'); }
    finally { setBindBusy(false); }
  }

  // 单样品绑定 / 清除（PATCH 白名单字段）
  async function saveOne(p: string | null) {
    if (!bindOne) return;
    setOneBusy(true);
    try {
      await api(`/api/fta/samples/${bindOne.id}`, { method: 'PATCH', body: JSON.stringify({ result_file_path: p }) });
      toast(p ? `已更新 ${bindOne.sample_no} 的结果文件路径` : `已清除 ${bindOne.sample_no} 的结果文件路径`, 'ok');
      setBindOne(null);
      refreshDetail();
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    finally { setOneBusy(false); }
  }

  const batch = detail?.batch;
  const samples: any[] = detail?.samples || [];

  return (
    <div>
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6, marginBottom: 'var(--sp-4)' }}>
        送测批次 = 把一起寄去测序的一批样品编成组，批次号自动生成（如 SEQ-2026-001，按送测年份从 001 计数）。
        测序结果文件下载到本机后，在这里把文件路径绑到批次或单个样品上，帮助溯源；导入数据仍在「SSR 结果」页上传该文件。
      </div>

      <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 'var(--sp-4)' }}>
        <div className="field" style={{ minWidth: 260 }}>
          <span className="label">搜索批次</span>
          <input className="input" placeholder="批次号 / 实验室" value={q} onChange={e => setQ(e.target.value)} />
          <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>按批次号或实验室关键词筛选，留空显示全部。</span>
        </div>
        {canWrite && (
          <button className="btn btn-primary" style={{ marginLeft: 'auto' }} onClick={() => setAddOpen(true)}>
            <Plus size={16} style={{ verticalAlign: -3 }} /> 新建批次
          </button>
        )}
      </div>

      {loading ? (
        <div className="card card-pad"><SkeletonLines rows={6} /></div>
      ) : rows.length === 0 ? (
        <div className="card card-pad">
          <EmptyState icon={<Send size={20} />} title={q ? '没有匹配的批次' : '还没有送测批次'}
            hint={q ? '换个关键词，或清空搜索看全部批次。' : canWrite ? '点右上「新建批次」创建第一个送测批次，再到「样品」页勾选样品加入批次。' : '请让管理员/编辑先创建送测批次；创建后可在这里查看批次与结果文件路径。'} />
        </div>
      ) : (
        <div className="card" style={{ overflow: 'auto' }}>
          <table className="table">
            <thead><tr>
              <th>批次号</th><th className="num">送测日期</th><th>实验室</th><th className="num">样品数</th><th>备注</th><th className="ta-r">操作</th>
            </tr></thead>
            <tbody>
              {rows.map(b => (
                <tr key={b.id} style={{ cursor: 'pointer' }} onClick={() => openDetail(b)}>
                  <td className="mono" style={{ fontWeight: 600 }}>{b.batch_no}</td>
                  <td className="num">{b.sent_date || '—'}</td>
                  <td>{b.lab || '—'}</td>
                  <td className="num">{b.sample_count}</td>
                  <td style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={b.note || ''}>{b.note || '—'}</td>
                  <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                    {canWrite && <button className="btn btn-ghost btn-sm" title="修改批次号 / 送测日期 / 实验室 / 备注（打错字在这里改）" onClick={e => { e.stopPropagation(); openEdit(b); }}>
                      <Pencil size={14} />编辑
                    </button>}
                    <button className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); openDetail(b); }}>详情</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="muted num" style={{ fontSize: 'var(--fs-xs)', padding: 'var(--sp-2) var(--sp-4)' }}>共 {total} 个批次（新批次在前）</div>
        </div>
      )}

      {/* 新建批次：批次号留空自动生成；每个字段带白话说明 */}
      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="新建送测批次"
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen(false)}>取消</button><button className="btn btn-primary" onClick={create} disabled={addBusy}>{addBusy ? '创建中…' : '创建'}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>一个批次 = 一次寄出的样品组。建好后到「样品」页勾选样品点「送测」入批，或在本页批次详情里搜索样品加入。</div>
          <div className="field">
            <span className="label">批次号</span>
            <input className="input mono" placeholder="留空自动生成（SEQ-2026-001）" value={add.batch_no} onChange={e => setAdd((s: any) => ({ ...s, batch_no: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>留空 = 系统按送测年份自动编号（001 起）；想自己起名也可以填，不能和已有批次重名。</span>
          </div>
          <div className="field" style={{ maxWidth: 240 }}>
            <span className="label">送测日期</span>
            <input className="input" type="date" value={add.sent_date} onChange={e => setAdd((s: any) => ({ ...s, sent_date: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>寄出样品那天的日期，可以事后补录；自动批次号按这个年份计数，留空按今天算。</span>
          </div>
          <div className="field">
            <span className="label">实验室（可选）</span>
            <input className="input" placeholder="如：北京诺禾致源" value={add.lab} onChange={e => setAdd((s: any) => ({ ...s, lab: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>寄给哪家测序公司/实验室；留空也可以，后面能随时对照。</span>
          </div>
          <div className="field">
            <span className="label">备注（可选）</span>
            <input className="input" value={add.note} onChange={e => setAdd((s: any) => ({ ...s, note: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>这批的特殊说明，如「重测上次存疑的 12 个」；留空无妨。</span>
          </div>
        </div>
      </Modal>

      {/* 批次详情抽屉：批次信息 + 整批绑路径 + 入批 + 样品清单（单样品绑/移出） */}
      <Drawer open={!!detail} onClose={() => setDetail(null)} title={`送测批次 ${batch?.batch_no || ''}`}>
        {detailLoading || !batch ? (
          <SkeletonLines rows={8} />
        ) : (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div><div className="label">送测日期</div><div className="num">{batch.sent_date || '—'}</div></div>
              <div><div className="label">实验室</div><div>{batch.lab || '—'}</div></div>
              <div style={{ gridColumn: '1 / -1' }}><div className="label">备注</div><div>{batch.note || '—'}</div></div>
            </div>

            {canWrite && (
              <div className="card card-pad" style={{ background: 'var(--surface-2)' }}>
                <div className="label">整批绑定结果文件路径</div>
                <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)', lineHeight: 1.5, margin: '4px 0 8px' }}>
                  测序公司发回的结果文件（如 xlsx）先保存到本机，再把保存路径粘到这里，一次绑到本批全部样品；路径只做记录，导入数据仍在「SSR 结果」页上传该文件。
                </span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input className="input mono" style={{ flex: 1 }} placeholder="如 D:\\测序结果\\Zhenxin_2026.xlsx" value={wholePath} onChange={e => setWholePath(e.target.value)} />
                  <button className="btn btn-primary" onClick={bindWhole} disabled={bindBusy || !wholePath.trim()}>{bindBusy ? '绑定中…' : '绑到全批'}</button>
                </div>
              </div>
            )}

            {canWrite && (
              <div>
                <div className="label">加入样品到本批</div>
                <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)', lineHeight: 1.5, margin: '4px 0 8px' }}>
                  输入样品号/品种/采样人关键词搜索，点结果加入候选；确认后这些样品全部挂到本批（原来在其他批次的会改挂到本批，原批次记录在审计日志里）。
                </span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input className="input" placeholder="搜样品号 / 品种 / 采样人…" value={pick} onChange={e => setPick(e.target.value)} style={{ flex: 1 }} />
                  <Search size={16} style={{ alignSelf: 'center', color: 'var(--text-dim)' }} />
                </div>
                {!pickBusy && pick.trim() && pickMatches.length === 0 && (
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>无匹配样品，换个关键词（已加入候选的不再重复出现）。</span>
                )}
                {pickMatches.length > 0 && (
                  <div className="card" style={{ marginTop: 6, maxHeight: 180, overflow: 'auto' }}>
                    {pickMatches.map((m: any) => (
                      <div key={m.id} style={{ padding: '6px 10px', cursor: 'pointer', fontSize: 'var(--fs-sm)', display: 'flex', justifyContent: 'space-between', gap: 8 }}
                        onClick={() => { setChips(cs => [...cs, { id: m.id, sample_no: m.sample_no }]); setPickMatches(ms => ms.filter(x => x.id !== m.id)); }}>
                        <span className="mono">{m.sample_no}</span>
                        <span className="muted">{[m.country, m.host].filter(Boolean).join(' · ') || '—'}</span>
                      </div>
                    ))}
                  </div>
                )}
                {chips.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                    {chips.map(c => (
                      <span key={c.id} className="pill mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {c.sample_no}
                        <button type="button" style={{ border: 'none', background: 'none', cursor: 'pointer', font: 'inherit', color: 'inherit' }} title="移出候选"
                          onClick={() => setChips(cs => cs.filter(x => x.id !== c.id))}>✕</button>
                      </span>
                    ))}
                    <button className="btn btn-primary btn-sm" onClick={submitAdd} disabled={inBatchBusy}>{inBatchBusy ? '入批中…' : `确认入批 ${chips.length} 个`}</button>
                  </div>
                )}
              </div>
            )}

            <div>
              <div className="label">本批样品（{samples.length}）</div>
              {samples.length === 0 ? (
                <div className="card card-pad" style={{ marginTop: 6 }}>
                  <EmptyState icon={<Send size={18} />} title="本批还没有样品"
                    hint={canWrite ? '用上面的搜索把样品加入本批；或到「样品」页勾选多个样品点「送测」整批加入。' : '样品由管理员/编辑在「样品」页或本页加入。'} />
                </div>
              ) : (
                <div className="card" style={{ marginTop: 6, overflow: 'auto' }}>
                  <table className="table">
                    <thead><tr>
                      <th>样品号</th><th>地区</th><th>寄主</th><th>结果</th><th>结果文件路径</th>
                      {canWrite && <th className="ta-r">操作</th>}
                    </tr></thead>
                    <tbody>
                      {samples.map((s: any) => (
                        <tr key={s.id}>
                          <td className="mono">{s.sample_no}</td>
                          <td className="mono">{s.country || '—'}</td>
                          <td>{s.host || '—'}</td>
                          <td><StatusPill status={s.result_status} /></td>
                          <td style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={s.result_file_path || '未绑定'}>
                            {s.result_file_path ? <span className="mono" style={{ fontSize: 'var(--fs-xs)' }}>{s.result_file_path}</span> : <span className="muted">未绑定</span>}
                          </td>
                          {canWrite && (
                            <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                              <button className="btn btn-ghost btn-sm" title="给这个样品单独绑定/修改结果文件路径"
                                onClick={() => { setBindOne(s); setOnePath(s.result_file_path || ''); }}>
                                <FileText size={14} />{s.result_file_path ? '改路径' : '绑路径'}
                              </button>
                              <button className="btn btn-ghost btn-sm" title="把该样品移出本批次（不影响样品数据本身）" onClick={() => removeSample(s)}>
                                <Trash2 size={14} />移出
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </Drawer>

      {/* 单样品绑定结果文件路径 */}
      <Modal open={!!bindOne} onClose={() => setBindOne(null)} title={`绑定结果文件路径 · ${bindOne?.sample_no || ''}`}
        footer={<>
          <button className="btn btn-ghost" onClick={() => setBindOne(null)}>取消</button>
          {bindOne?.result_file_path && <button className="btn btn-ghost" disabled={oneBusy} onClick={() => saveOne(null)}>清除路径</button>}
          <button className="btn btn-primary" disabled={oneBusy || !onePath.trim()} onClick={() => saveOne(onePath.trim())}>{oneBusy ? '保存中…' : '保存'}</button>
        </>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field">
            <span className="label">结果文件路径</span>
            <input className="input mono" placeholder="如 D:\\测序结果\\Zhenxin_2026.xlsx" value={onePath} onChange={e => setOnePath(e.target.value)} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>该样品测序结果文件在本机的保存路径，粘进来即可；留空/点「清除路径」= 不记录。整批同一路径用抽屉里的「绑到全批」更快。</span>
          </div>
        </div>
      </Modal>

      {/* 编辑批次：批次号/送测日期/实验室/备注；样品挂载关系不动 */}
      <Modal open={editOpen} onClose={() => { setEditOpen(false); setEditForm(null); }} title={`编辑送测批次 · ${editForm?.batch_no || ''}`}
        footer={<><button className="btn btn-ghost" onClick={() => { setEditOpen(false); setEditForm(null); }}>取消</button><button className="btn btn-primary" onClick={saveEdit} disabled={editBusy || !editForm?.batch_no?.trim()}>{editBusy ? '保存中…' : '保存'}</button></>}>
        {editForm && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>只改批次基本信息；已加入本批的样品不受影响。</div>
            <div className="field">
              <span className="label">批次号</span>
              <input className="input mono" value={editForm.batch_no} onChange={e => setEditForm((s: any) => ({ ...s, batch_no: e.target.value }))} />
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>改后不能与其他批次重名（比如自动生成的 SEQ-2026-001 被手填占用的号）。</span>
            </div>
            <div className="field" style={{ maxWidth: 240 }}>
              <span className="label">送测日期</span>
              <input className="input" type="date" value={editForm.sent_date} onChange={e => setEditForm((s: any) => ({ ...s, sent_date: e.target.value }))} />
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>寄出样品那天的日期，可清空（清空后批次列表仍按创建时间显示）。</span>
            </div>
            <div className="field">
              <span className="label">实验室（可选）</span>
              <input className="input" value={editForm.lab} onChange={e => setEditForm((s: any) => ({ ...s, lab: e.target.value }))} />
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>寄给哪家测序公司/实验室；清空 = 不记录。</span>
            </div>
            <div className="field">
              <span className="label">备注（可选）</span>
              <input className="input" value={editForm.note} onChange={e => setEditForm((s: any) => ({ ...s, note: e.target.value }))} />
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>这批的特殊说明；清空 = 不记录。</span>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
