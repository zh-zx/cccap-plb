import { useState } from 'react';
import { PageHeader, Tabs } from '../../components/ui';
import Batches from './Batches';
import Samples from './Samples';
import Import from './Import';

const TABS: [string, string][] = [['batches', '发卡批次'], ['samples', '样品'], ['import', '结果导入']];
export default function FtaHub() {
  const [tab, setTab] = useState('batches');
  return (
    <div className="fade-up">
      <PageHeader eyebrow="资源" title="FTA 卡管理" subtitle="发卡、回收、样品登记与测序结果回填，逐枚编号留痕的采集日志。" />
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      <div key={tab} className="anim-fade">
        {tab === 'batches' && <Batches />}
        {tab === 'samples' && <Samples />}
        {tab === 'import' && <Import />}
      </div>
    </div>
  );
}
