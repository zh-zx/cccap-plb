import { useState } from 'react';
import Batches from './Batches';
import { EmptyState } from '../../components/ui';

const TABS: [string, string][] = [['batches', '发卡批次'], ['samples', '样品'], ['import', '结果导入']];
export default function FtaHub() {
  const [tab, setTab] = useState('batches');
  return (
    <div className="fade-up">
      <h1 className="page-title">FTA 卡管理</h1>
      <div style={{ display: 'flex', gap: 8, margin: 'var(--sp-4) 0 var(--sp-5)' }}>
        {TABS.map(([id, label]) => (
          <button key={id} className={`btn ${tab === id ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      {tab === 'batches' && <Batches />}
      {tab === 'samples' && <EmptyState title="样品" hint="样品录入与五阶段将在 F3 接入" />}
      {tab === 'import' && <EmptyState title="结果导入" hint="Excel 结果导入向导将在 F4 接入" />}
    </div>
  );
}
