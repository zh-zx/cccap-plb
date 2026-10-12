import { useEffect, useState } from 'react';
import { api } from '../api';

export default function Dict() {
  const [groups, setGroups] = useState<string[]>([]); const [group, setGroup] = useState('country');
  const [items, setItems] = useState<any[]>([]); const [code, setCode] = useState(''); const [zh, setZh] = useState('');
  async function load() {
    const g = await api('/api/dict/groups'); setGroups(g.groups);
    const r = await api(`/api/dict?group=${group}`); setItems(r.items);
  }
  useEffect(() => { load(); }, [group]);
  async function add() { if (!code) return; await api('/api/dict', { method: 'POST', body: JSON.stringify({ group_code: group, code, title_zh: zh || code }) }); setCode(''); setZh(''); load(); }
  async function del(id: string) { await api(`/api/dict/${id}`, { method: 'DELETE' }); load(); }
  return (
    <div>
      <h3>字典管理</h3>
      <select value={group} onChange={e => setGroup(e.target.value)}>{groups.map(g => <option key={g} value={g}>{g}</option>)}</select>
      <div style={{ margin: '10px 0' }}>
        <input placeholder="代码" value={code} onChange={e => setCode(e.target.value)} />
        <input placeholder="中文名" value={zh} onChange={e => setZh(e.target.value)} />
        <button onClick={add}>新增</button>
      </div>
      <table border={1} cellPadding={6}>
        <thead><tr><th>代码</th><th>中文名</th><th></th></tr></thead>
        <tbody>{items.map(i => <tr key={i.id}><td>{i.code}</td><td>{i.title_zh}</td><td><button onClick={() => del(i.id)}>删</button></td></tr>)}</tbody>
      </table>
    </div>
  );
}
