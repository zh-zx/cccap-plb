import { useState } from 'react';
import { PageHeader } from '../components/ui';
import Users from './settings/Users';
import AiAccess from './settings/AiAccess';
import Basic from './settings/Basic';
import Help from './settings/Help';

const TABS: [string, string][] = [['users', '用户管理'], ['ai', 'AI 接入'], ['basic', '基本设置'], ['help', '帮助说明']];

export default function Settings() {
  const [tab, setTab] = useState('users');
  return (
    <div className="fade-up">
      <PageHeader eyebrow="系统 · 管理员" title="系统设置" />
      <div style={{ display: 'flex', gap: 8, margin: 'var(--sp-4) 0 var(--sp-5)' }}>
        {TABS.map(([id, label]) => (
          <button key={id} className={`btn ${tab === id ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      <div key={tab} className="anim-fade">
        {tab === 'users' && <Users />}
        {tab === 'ai' && <AiAccess />}
        {tab === 'basic' && <Basic />}
        {tab === 'help' && <Help />}
      </div>
    </div>
  );
}
