import { useEffect, useState } from 'react';
import { api } from '../api';

const GROUP_ZH: Record<string, string> = {
  country: '国别', province: '国内省份', card_type: '卡片类型', courier: '快递公司',
  host: '寄主', medium: '介质', genotype: '基因型', medium_cycle: '介质保存周期(月)',
};

export default function Dict() {
  const [groups, setGroups] = useState<string[]>([]);
  const [group, setGroup] = useState('country');
  const [items, setItems] = useState<any[]>([]);
  const [code, setCode] = useState(''); const [zh, setZh] = useState('');
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    try {
      const g = await api('/api/dict/groups'); setGroups(g.groups);
      const r = await api(`/api/dict?group=${group}`); setItems(r.items);
    } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, [group]);
  async function add() { if (!code) return; await api('/api/dict', { method: 'POST', body: JSON.stringify({ group_code: group, code, title_zh: zh || code }) }); setCode(''); setZh(''); load(); }
  async function del(id: string) { await api(`/api/dict/${id}`, { method: 'DELETE' }); load(); }

  return (
    <div className="fade-up">
      <h1 className="page-title">字典管理</h1>
      <p className="muted" style={{ margin: '6px 0 var(--sp-5)' }}>维护下拉取值（国别/省份/基因型/介质…）。增删需 editor 及以上权限。</p>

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
      </div>

      <div className="card" style={{ overflow: 'hidden' }}>
        {loading ? (
          <div style={{ padding: 'var(--sp-5)', display: 'grid', gap: 10 }}>
            {Array.from({ length: 6 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 22 }} />)}
          </div>
        ) : (
          <table className="table">
            <thead><tr><th style={{ width: 160 }}>代码</th><th>中文名</th><th style={{ width: 90, textAlign: 'right' }}>操作</th></tr></thead>
            <tbody>
              {items.map(i => (
                <tr key={i.id}>
                  <td className="mono">{i.code}</td>
                  <td>{i.title_zh}</td>
                  <td style={{ textAlign: 'right' }}><button className="btn btn-ghost btn-sm" onClick={() => del(i.id)}>删除</button></td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={3} className="muted" style={{ padding: 'var(--sp-5)' }}>该分组暂无数据</td></tr>}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
