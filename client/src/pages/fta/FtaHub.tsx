import { useEffect, useState } from 'react';
import { PageHeader } from '../../components/ui';
import Batches from './Batches';
import RegistryNew from './RegistryNew';
import SamplingImport from './SamplingImport';
import SsrImport from './SsrImport';
import SeqBatches from './SeqBatches';
import Samples from './Samples';
import DnaBoxes from './DnaBoxes';
import ArchiveBoxes from './ArchiveBoxes';
import Inventory from './Inventory';
import Import from './Import';

// 二级导航：10 个页签归纳为 3 组（组签在上用 .tabs 样式，组内页签条在下用 .subtab 下划线式弱化）。
// tab id 全部保持不变——其他页面深链 #/fta?tab=xxx（如收样登记成功页跳样品列表）依赖这些 id。
type Group = { id: string; label: string; tabs: [string, string][] };
const GROUPS: Group[] = [
  { id: 'intake', label: '收样', tabs: [['registry', '收样登记'], ['sampling', '采样信息']] },
  { id: 'results', label: '样品与结果', tabs: [['samples', '样品'], ['seq', '送测'], ['ssr', 'SSR 结果'], ['import', '结果导入']] },
  { id: 'stock', label: '卡与库存', tabs: [['batches', '发卡批次'], ['dna', 'DNA 盒'], ['archive', '归档'], ['inventory', '库存']] },
];
const ALL_TABS: [string, string][] = GROUPS.flatMap(g => g.tabs);

// 深链：#/fta?tab=xxx 直落指定页签（收样登记成功页跳样品列表等场景），tab→组自动定位
function tabFromHash(): string | null {
  const q = location.hash.split('?')[1];
  if (!q) return null;
  const t = new URLSearchParams(q).get('tab');
  return ALL_TABS.some(([id]) => id === t) ? t : null;
}

const groupOf = (t: string): Group => GROUPS.find(g => g.tabs.some(([id]) => id === t)) ?? GROUPS[0];

export default function FtaHub() {
  const [tab, setTabState] = useState(() => tabFromHash() || 'batches');
  // 每组记住上次停留的页签：切组时该组有选中页签则回原页签，没有才落组内第一个
  const [mem, setMem] = useState<Record<string, string>>(() => {
    const t0 = tabFromHash() || 'batches';
    return { [groupOf(t0).id]: t0 };
  });
  // hash 变化时同步页签（站内 <a href="#/fta?tab=samples"> 跳转不动路由组件本身）
  useEffect(() => {
    const h = () => { const t = tabFromHash(); if (t) go(t); };
    addEventListener('hashchange', h);
    return () => removeEventListener('hashchange', h);
  }, []);
  function go(next: string) {
    setMem(m => ({ ...m, [groupOf(next).id]: next }));
    setTabState(next);
  }
  function switchGroup(g: Group) {
    if (groupOf(tab).id === g.id) return; // 已在该组，不重置
    const last = mem[g.id];
    go(last && g.tabs.some(([id]) => id === last) ? last : g.tabs[0][0]);
  }
  const group = groupOf(tab);
  return (
    <div className="fade-up">
      <PageHeader eyebrow="资源" title="FTA 卡管理" subtitle="发卡、收样登记、样品台账与测序结果回填，逐枚编号留痕的采集日志。" />
      {/* 组签：3 个功能组 */}
      <div className="tabs" role="tablist" aria-label="FTA 功能分组">
        {GROUPS.map(g => (
          <button key={g.id} type="button" role="tab" aria-selected={group.id === g.id}
            className={`tab${group.id === g.id ? ' active' : ''}`}
            title={`${g.label}（${g.tabs.map(x => x[1]).join('、')}）`}
            onClick={() => switchGroup(g)}>{g.label}</button>
        ))}
      </div>
      {/* 组内页签条：小一号、缩进、下划线式 */}
      <div role="tablist" aria-label={`「${group.label}」组页签`}
        style={{ display: 'inline-flex', gap: 'var(--sp-1)', margin: 'calc(-1 * var(--sp-3)) 0 var(--sp-5) var(--sp-6)', borderBottom: '1px solid var(--border)' }}>
        {group.tabs.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id}
            className={`subtab${tab === id ? ' active' : ''}`} onClick={() => go(id)}>{label}</button>
        ))}
      </div>
      <div key={tab} className="anim-fade">
        {tab === 'batches' && <Batches />}
        {tab === 'registry' && <RegistryNew />}
        {tab === 'sampling' && <SamplingImport />}
        {tab === 'ssr' && <SsrImport />}
        {tab === 'seq' && <SeqBatches />}
        {tab === 'samples' && <Samples />}
        {tab === 'dna' && <DnaBoxes />}
        {tab === 'archive' && <ArchiveBoxes />}
        {tab === 'inventory' && <Inventory />}
        {tab === 'import' && <Import />}
      </div>
    </div>
  );
}
