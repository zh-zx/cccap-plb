import { useEffect, useState } from 'react';
import { Rocket } from 'lucide-react';
import { api } from '../api';
import { toast } from './ui';

type LaunchInfo = {
  canLaunch: boolean;
  reason?: string;
  tokenConfigured?: boolean;
  online?: boolean;
};
type Agent = { agentId: string; name?: string; printers?: unknown[] };

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
// 代理上线后广播：打印中心 / 打印设备据此刷新各自的列表
export const AGENT_ONLINE_EVENT = 'plb:agent-online';

// 打印代理状态条：三个子页共用一处（页头右侧）。
// 在线=一行状态；离线=提示 + 管理员「一键启动」（代理与系统同机时由服务端拉起托盘程序）。
export default function PrintAgentStatus() {
  const [info, setInfo] = useState<LaunchInfo | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const [li, pr] = await Promise.all([
        api<LaunchInfo>('/api/print/agent/launch-info'),
        api<{ agents?: Agent[] }>('/api/print/printers').catch(() => ({ agents: [] as Agent[] })),
      ]);
      setInfo(li);
      setAgents(pr.agents || []);
    } catch { /* 旧版服务端无此接口时静默降级（不显示状态条） */ }
  }

  useEffect(() => {
    load();
    api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {});
    const iv = setInterval(load, 15000);
    return () => clearInterval(iv);
  }, []);

  async function launch() {
    setBusy(true);
    try {
      await api('/api/print/agent/launch', { method: 'POST' });
      // 代理启动后需要几秒完成 Electron 初始化 + WebSocket 连接；轮询直到上线。
      for (let i = 0; i < 6; i++) {
        await sleep(1500);
        try {
          const r = await api<LaunchInfo>('/api/print/agent/launch-info');
          setInfo(r);
          if (r.online) {
            toast('打印代理已连接，可以开始打印了', 'ok');
            window.dispatchEvent(new CustomEvent(AGENT_ONLINE_EVENT));
            load();
            return;
          }
        } catch { /* 继续轮询 */ }
      }
      toast('已启动，但代理还没连上：请检查托盘里是否出现代理图标（右键可查看状态），以及系统参数里的打印代理令牌。', 'warn');
    } catch (e: any) {
      toast(e?.message || '启动打印代理失败', 'danger');
    } finally { setBusy(false); }
  }

  if (!info) return null;
  const online = !!info.online;
  const printerCount = agents.reduce((n, a) => n + (a.printers?.length || 0), 0);
  const names = agents.map(a => a.name).filter(Boolean).join('、');

  if (online) {
    return (
      <div className="agent-bar" title="打印代理在线时，打印任务会立即出纸；离线的任务排队、上线后自动补发">
        <span className="agent-dot on" aria-hidden />
        <span className="agent-bar-text">
          打印代理在线{names ? <> · <b>{names}</b></> : null}{printerCount ? ` · ${printerCount} 台打印机` : ''}
        </span>
      </div>
    );
  }

  return (
    <div className="agent-bar">
      <span className="agent-dot off" aria-hidden />
      <span className="agent-bar-text">打印代理未启动</span>
      {info.canLaunch && role === 'admin' && (
        <button
          className="btn btn-primary btn-sm"
          onClick={launch}
          disabled={busy}
          title="在本机后台启动打印代理（托盘常驻，不弹窗）；启动后几秒内自动连接系统"
        >
          <Rocket size={14} /> {busy ? '正在启动…' : '一键启动打印代理'}
        </button>
      )}
      {info.canLaunch && role && role !== 'admin' && <span className="pill warn">启动需管理员</span>}
      {!info.canLaunch && (
        <span className="pill" title={info.reason || '本机无法启动打印代理'}>本机不可启动</span>
      )}
    </div>
  );
}
