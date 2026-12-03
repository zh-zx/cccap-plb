import { useEffect, useState, type CSSProperties } from 'react';
import { Rocket } from 'lucide-react';
import { api } from '../api';
import { toast } from './ui';

type LaunchInfo = {
  canLaunch: boolean;
  reason?: string;
  tokenConfigured?: boolean;
  online?: boolean;
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// 打印代理未上线时的提示与「一键启动」入口。
// 代理和系统在同一台电脑：服务端直接拉起托盘小程序；在另一台电脑：说明去那边怎么启动。
export default function PrintAgentLaunch({ compact = false, onOnline }: { compact?: boolean; onOnline?: () => void }) {
  const [info, setInfo] = useState<LaunchInfo | null>(null);
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setInfo(await api<LaunchInfo>('/api/print/agent/launch-info')); } catch { /* 旧版服务端无此接口时静默降级 */ }
  }

  useEffect(() => {
    load();
    api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {});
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
            onOnline?.();
            return;
          }
        } catch { /* 继续轮询 */ }
      }
      toast('已启动，但代理还没连上：请检查托盘里是否出现代理图标（右键可查看状态），以及系统参数里的打印代理令牌。', 'warn');
    } catch (e: any) {
      toast(e?.message || '启动打印代理失败', 'danger');
    } finally {
      setBusy(false);
    }
  }

  if (!info || info.online) return null;

  const isAdmin = role === 'admin';
  const box: CSSProperties = compact
    ? { display: 'grid', gap: 6 }
    : { border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', background: 'var(--surface-2)', padding: 'var(--sp-3) var(--sp-4)', display: 'grid', gap: 6 };

  return (
    <div style={box}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <b style={{ fontSize: 'var(--fs-sm)' }}>打印代理未启动</b>
        {info.canLaunch && isAdmin && (
          <button
            className="btn btn-primary btn-sm"
            onClick={launch}
            disabled={busy}
            title="在本机后台启动打印代理（托盘常驻，不弹出窗口）；启动后几秒内自动连接系统"
          >
            <Rocket size={14} /> {busy ? '正在启动并连接…' : '一键启动打印代理（本机）'}
          </button>
        )}
        {info.canLaunch && !isAdmin && (
          <span className="pill warn">启动需要管理员权限，请联系管理员</span>
        )}
      </div>
      <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.7 }}>
        {info.canLaunch
          ? '打印代理是负责真正出纸的托盘小程序：它和本系统在同一台电脑时，点上面的按钮即可启动。启动后常驻托盘，关窗口不会退出；代理离线时打印任务只会排队，上线后自动补发。'
          : (info.reason || '本机无法启动打印代理')}
      </div>
    </div>
  );
}
