import { useState } from 'react';
import { PageHeader, Tabs } from '../components/ui';
import Users from './settings/Users';
import AiAccess from './settings/AiAccess';
import Basic from './settings/Basic';
import Thresholds from './settings/Thresholds';
import Help from './settings/Help';

const TABS: [string, string][] = [['users', '用户管理'], ['ai', 'AI 接入'], ['thresholds', '阈值规则'], ['basic', '基本设置'], ['help', '帮助说明']];

export default function Settings() {
  const [tab, setTab] = useState('users');
  return (
    <div className="fade-up">
      <PageHeader eyebrow="系统 · 管理员" title="系统设置" subtitle="用户与权限、AI 接入、系统参数与数据库备份——仅管理员可进入。" />
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      <div key={tab} className="anim-fade">
        {tab === 'users' && <Users />}
        {tab === 'ai' && <AiAccess />}
        {tab === 'thresholds' && <Thresholds />}
        {tab === 'basic' && <Basic />}
        {tab === 'help' && <Help />}
      </div>
    </div>
  );
}
