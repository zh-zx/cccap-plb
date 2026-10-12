import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Modal, EmptyState } from '../../components/ui';
export default function Locations() {
  const [stack, setStack] = useState<any[]>([]);
  const [nodes, setNodes] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [nf, setNf] = useState<any>({ kind: 'device', name: '' });
  const parent = stack.length ? stack[stack.length - 1].id : null;
  async function load() { const r = await api(parent ? '/api/locations?parent=' + parent : '/api/locations?root=1'); setNodes(r.rows); }
  useEffect(() => { load(); }, [parent]);
  const tempOf = (meta: string) => { try { return JSON.parse(meta).temp || ''; } catch { return ''; } };
  const suggestKind = () => (parent ? (stack.length >= 2 ? 'slot' : 'box') : 'device');
  async function add() { await api('/api/locations', { method: 'POST', body: JSON.stringify({ ...nf, parent_id: parent }) }); setOpen(false); setNf({ kind: suggestKind(), name: '' }); load(); }
  return (
    <div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 'var(--sp-4)', flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-sm" disabled={!stack.length} onClick={() => setStack(s => s.slice(0, -1))}>← 上级</button>
        <span className="muted">{stack.length ? stack.map(s => s.name).join(' / ') : '根目录（设备）'}</span>
        <button className="btn btn-primary" style={{ marginLeft: 'auto' }} onClick={() => { setNf({ kind: suggestKind(), name: '' }); setOpen(true); }}>+ 新建</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 'var(--sp-3)' }}>
        {nodes.map(n => (
          <div key={n.id} className="card card-pad card-hover" style={{ cursor: 'pointer' }} onClick={() => setStack(s => [...s, n])}>
            <div className="label">{n.kind}</div>
            <div style={{ fontWeight: 600, marginTop: 4 }}>{n.name || n.code}</div>
            {n.meta_json && <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>{tempOf(n.meta_json)}</div>}
          </div>
        ))}
        {nodes.length === 0 && <div className="card" style={{ gridColumn: '1 / -1' }}><EmptyState title="此层级为空" hint="点右上“新建”添加节点" /></div>}
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="新建位置节点"
        footer={<><button className="btn btn-ghost" onClick={() => setOpen(false)}>取消</button><button className="btn btn-primary" onClick={add}>创建</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">类型</span><select className="select" value={nf.kind} onChange={e => setNf((s: any) => ({ ...s, kind: e.target.value }))}><option value="device">设备</option><option value="box">盒</option><option value="slot">孔位</option></select></div>
          <div className="field"><span className="label">名称</span><input className="input" value={nf.name} onChange={e => setNf((s: any) => ({ ...s, name: e.target.value }))} placeholder="如 培养箱1 / st001 / A1" /></div>
        </div>
      </Modal>
    </div>
  );
}
