import { useEffect, useState } from 'react';
import { PageHeader, Tabs } from '../../components/ui';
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

const TABS: [string, string][] = [['batches', '发卡批次'], ['registry', '收样登记'], ['sampling', '采样信息'], ['ssr', 'SSR 结果'], ['seq', '送测'], ['samples', '样品'], ['dna', 'DNA 盒'], ['archive', '归档'], ['inventory', '库存'], ['import', '结果导入']];

// 深链：#/fta?tab=xxx 直落指定页签（收样登记成功页跳样品列表等场景）
function tabFromHash(): string | null {
  const q = location.hash.split('?')[1];
  if (!q) return null;
  const t = new URLSearchParams(q).get('tab');
  return TABS.some(([id]) => id === t) ? t : null;
}

export default function FtaHub() {
  const [tab, setTab] = useState(() => tabFromHash() || 'batches');
  // hash 变化时同步页签（站内 <a href="#/fta?tab=samples"> 跳转不动路由组件本身）
  useEffect(() => {
    const h = () => { const t = tabFromHash(); if (t) setTab(t); };
    addEventListener('hashchange', h);
    return () => removeEventListener('hashchange', h);
  }, []);
  return (
    <div className="fade-up">
      <PageHeader eyebrow="资源" title="FTA 卡管理" subtitle="发卡、收样登记、样品台账与测序结果回填，逐枚编号留痕的采集日志。" />
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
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
