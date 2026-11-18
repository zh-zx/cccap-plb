import { useEffect, useState } from 'react';
import { BookMarked } from 'lucide-react';
import { api } from '../api';
import { PageHeader, EmptyState, SkeletonLines, Modal } from '../components/ui';

const GROUP_ZH: Record<string, string> = {
  country: '地区', province: '省份', card_type: '卡片类型', courier: '快递公司',
  host: '寄主', medium: '介质', genotype: '基因型', medium_cycle: '介质保存周期(月)',
  op_type: '操作类型', inspect_issue: '巡检问题',
};

export default function Dict() {
  const [groups, setGroups] = useState<string[]>([]);
  const [group, setGroup] = useState('country');
  const [items, setItems] = useState<any[]>([]);
  const [code, setCode] = useState(''); const [zh, setZh] = useState('');
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<any>(null);
  const [editForm, setEditForm] = useState<any>({ code: '', title_zh: '', title_en: '', sort_order: '' });
  const [editErr, setEditErr] = useState(''); const [addErr, setAddErr] = useState('');

  async function load() {
    setLoading(true);
    try {
      const g = await api('/api/dict/groups'); setGroups(g.groups);
      const r = await api(`/api/dict?group=${group}`); setItems(r.items);
    } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, [group]);
  async function add() {
    if (!code) return;
    setAddErr('');
    try {
      await api('/api/dict', { method: 'POST', body: JSON.stringify({ group_code: group, code, title_zh: zh || code }) });
      setCode(''); setZh(''); load();
    } catch (e: any) { setAddErr(e.message || '新增失败'); }
  }
  async function del(id: string) { await api(`/api/dict/${id}`, { method: 'DELETE' }); load(); }
  function openEdit(i: any) { setEditing(i); setEditErr(''); setEditForm({ code: i.code, title_zh: i.title_zh || '', title_en: i.title_en || '', sort_order: String(i.sort_order ?? 0) }); }
  async function saveEdit() {
    if (!editForm.code.trim()) return;
    setEditErr('');
    try {
      await api(`/api/dict/${editing.id}`, { method: 'PUT', body: JSON.stringify({ code: editForm.code.trim(), title_zh: editForm.title_zh.trim(), title_en: editForm.title_en.trim(), sort_order: +editForm.sort_order || 0 }) });
      setEditing(null); load();
    } catch (e: any) { setEditErr(e.message || '保存失败'); }
  }
  const ef = (k: string) => (e: any) => setEditForm((s: any) => ({ ...s, [k]: e.target.value }));

  return (
    <div className="fade-up">
      <PageHeader eyebrow="资源" title="字典管理" subtitle="维护下拉取值（地区 / 省份 / 基因型 / 介质…）。其中「操作类型」「巡检问题」用于管理员增删操作员工作流的下拉选项。增删改仅管理员可用。" />

      <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)', display: 'flex', gap: 'var(--sp-3)', alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <div className="field" style={{ minWidth: 180 }}>
          <span className="label">分组</span>
          <select className="select" value={group} onChange={e => setGroup(e.target.value)}>
            {groups.map(g => <option key={g} value={g}>{GROUP_ZH[g] || g}</option>)}
          </select>
        </div>
        <div className="field"><span className="label">代码</span><input className="input" value={code} onChange={e => setCode(e.target.value)} placeholder="如 CN" /></div>
        <div className="field"><span className="label">中文名</span><input className="input" value={zh} onChange={e => setZh(e.target.value)} placeholder="如 中国" /></div>
        <button className="btn btn-primary" onClick={add}>新增</button>
        {addErr && <span style={{ color: 'var(--danger)', fontSize: 'var(--fs-xs)', alignSelf: 'center' }}>⚠️ {addErr}</span>}
      </div>

      <div className="card" style={{ overflow: 'hidden' }}>
        {loading ? (
          <div style={{ padding: 'var(--sp-5)' }}><SkeletonLines rows={6} /></div>
        ) : (
          <table className="table">
            <thead><tr><th style={{ width: 160 }}>代码</th><th>中文名</th><th style={{ width: 140 }}>英文名</th><th className="num" style={{ width: 70 }}>排序</th><th className="ta-r" style={{ width: 120 }}>操作</th></tr></thead>
            <tbody>
              {items.map(i => (
                <tr key={i.id}>
                  <td className="mono">{i.code}</td>
                  <td>{i.title_zh}</td>
                  <td className="muted">{i.title_en || '—'}</td>
                  <td className="num">{i.sort_order ?? 0}</td>
                  <td className="ta-r">
                    <button className="btn btn-ghost btn-sm" onClick={() => openEdit(i)}>编辑</button>
                    <button className="btn btn-ghost btn-sm" style={{ marginLeft: 4 }} onClick={() => del(i.id)}>删除</button>
                  </td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={5}><EmptyState icon={<BookMarked size={20} />} title="该分组暂无数据" hint="在上方填写代码与中文名后点「新增」" /></td></tr>}
            </tbody>
          </table>
        )}
      </div>

      <Modal open={!!editing} onClose={() => setEditing(null)} title="编辑字典项"
        footer={<><button className="btn btn-ghost" onClick={() => setEditing(null)}>取消</button><button className="btn btn-primary" onClick={saveEdit}>保存</button></>}>
        {editErr && <div style={{ color: 'var(--danger)', fontSize: 'var(--fs-xs)', marginBottom: 'var(--sp-2)' }}>⚠️ {editErr}</div>}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
          <div className="field"><span className="label">代码</span>
            <input className="input" value={editForm.code} onChange={ef('code')} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>下拉里存的标识（如 CN）。⚠️ 改代码会影响已引用它的记录（样品/卡上存的旧代码会跟字典对不上），改名请谨慎；只改中文名/排序是安全的。</span>
          </div>
          <div className="field"><span className="label">中文名</span><input className="input" value={editForm.title_zh} onChange={ef('title_zh')} /></div>
          <div className="field"><span className="label">英文名</span><input className="input" value={editForm.title_en} onChange={ef('title_en')} placeholder="可留空" /></div>
          <div className="field"><span className="label">排序</span>
            <input className="input" type="number" value={editForm.sort_order} onChange={ef('sort_order')} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>数字小的排前面（下拉与台账筛选的顺序）。</span>
          </div>
        </div>
      </Modal>
    </div>
  );
}
