import { useCallback, useEffect, useState } from 'react';
import { Copy, RefreshCw, HardDriveDownload, Sun, Moon } from 'lucide-react';
import type { ReactNode } from 'react';
import { api } from '../../api';
import { EmptyState, toast } from '../../components/ui';
import { ACCENTS, getMode, getAccent, getCustomAccent, setMode, setAccent, setCustomAccent, apply } from '../../theme';
import type { PresetAccent } from '../../theme';
import { copyText } from './shared';

const ACCENT_HEX: Record<PresetAccent, string> = {
  moss: '#2F7A3A', ocean: '#1F6F78', amber: '#B5651D', plum: '#6B2E5E', graphite: '#3A3F44',
};

type BackupRow = { file: string; size: number; mtime: number };

function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 10 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? String(ms) : d.toLocaleString();
}

/* 区块：eyebrow 小标题 + 卡头标题（+ 右侧动作） + 卡体内容，保持三标签一致观感 */
function Section({ eyebrow, title, actions, children }: { eyebrow: string; title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="card" style={{ overflow: 'hidden' }}>
      <div style={{ padding: 'var(--sp-4) var(--sp-5)', borderBottom: '1px solid var(--border)' }}>
        <div className="label" style={{ marginBottom: 3 }}>{eyebrow}</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <b style={{ fontSize: 'var(--fs-lg)' }}>{title}</b>
          {actions && <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{actions}</div>}
        </div>
      </div>
      <div style={{ padding: 'var(--sp-5)' }}>{children}</div>
    </div>
  );
}

/* 主题/配色控件（与右上角同款交互，就近复用 theme.ts） */
function ThemeRow() {
  const [mode, setM] = useState(getMode());
  const [accent, setA] = useState(getAccent());
  const customHex = getCustomAccent();
  const dark = mode === 'dark';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-4)', flexWrap: 'wrap' }}>
      <div style={{ display: 'flex', gap: 7, alignItems: 'center' }}>
        {ACCENTS.map(a => (
          <button key={a.id} title={a.zh} aria-label={a.zh}
            onClick={() => { setAccent(a.id); setA(a.id); }}
            style={{ width: 22, height: 22, borderRadius: '50%', cursor: 'pointer', padding: 0,
              background: ACCENT_HEX[a.id],
              border: accent === a.id ? '2px solid var(--text)' : '2px solid transparent',
              boxShadow: '0 0 0 1px var(--border-strong) inset' }} />
        ))}
        {customHex && (
          <button title="自定义" aria-label="自定义"
            onClick={() => { setAccent('custom'); setA('custom'); }}
            style={{ width: 22, height: 22, borderRadius: '50%', cursor: 'pointer', padding: 0,
              background: customHex,
              border: accent === 'custom' ? '2px solid var(--text)' : '2px solid transparent',
              boxShadow: '0 0 0 1px var(--border-strong) inset' }} />
        )}
      </div>
      <button className="btn btn-ghost btn-sm" onClick={() => { const m = dark ? 'light' : 'dark'; setMode(m); setM(m); }}>
        {dark ? <Moon size={15} /> : <Sun size={15} />} {dark ? '暗色' : '亮色'}
      </button>
      <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>改了立刻生效，仅保存在这台设备。</span>
    </div>
  );
}

/* 自定义主色（服务端共享，仅管理员可改；保存后所有人色板出现第 6 档「自定义」） */
function CustomAccentBlock() {
  const [hex, setHex] = useState(getCustomAccent() || '#2F7A3A');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const r = await api('/api/settings/theme');
        setCustomAccent(r.custom_accent || '');
        apply();
        if (r.custom_accent) setHex(r.custom_accent);
      } catch { /* 读取失败保留本地值 */ }
    })();
  }, []);

  async function save(value: string) {
    setSaving(true);
    try {
      await api('/api/settings/theme', { method: 'PUT', body: JSON.stringify({ custom_accent: value }) });
      setCustomAccent(value);
      apply();
      toast(value ? '已保存自定义主色' : '已清除自定义主色', 'ok');
    } catch (e) { toast((e as Error).message || '保存失败', 'danger'); }
    finally { setSaving(false); }
  }

  const safeHex = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#2F7A3A';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-4)', flexWrap: 'wrap' }}>
      <input type="color" value={safeHex} onChange={e => setHex(e.target.value)} aria-label="自定义主色"
        style={{ width: 46, height: 30, padding: 2, border: '1px solid var(--border-strong)', borderRadius: 7, background: 'var(--surface)', cursor: 'pointer' }} />
      <span className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{safeHex}</span>
      <button className="btn btn-primary btn-sm" disabled={saving} onClick={() => save(safeHex)}>{saving ? '保存中…' : '保存'}</button>
      <button className="btn btn-ghost btn-sm" disabled={saving} onClick={() => save('')}>清除</button>
      <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>保存后，所有人可在右上角色板选用「自定义」。</span>
    </div>
  );
}

export default function Basic() {
  const origin = location.origin;

  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(true);
  const [backingUp, setBackingUp] = useState(false);

  const loadBackups = useCallback(async () => {
    setLoadingBackups(true);
    try { const r = await api('/api/dbadmin/backups'); setBackups(r.items || []); }
    catch (e) { toast((e as Error).message || '加载备份列表失败', 'danger'); }
    finally { setLoadingBackups(false); }
  }, []);

  useEffect(() => { loadBackups(); }, [loadBackups]);

  async function doBackup() {
    setBackingUp(true);
    try { const r = await api('/api/dbadmin/backup', { method: 'POST' }); await loadBackups(); toast(`已备份：${r.file || ''}`, 'ok'); }
    catch (e) { toast((e as Error).message || '备份失败', 'danger'); }
    finally { setBackingUp(false); }
  }

  return (
    <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
      {/* 服务器地址 */}
      <Section eyebrow="连接" title="服务器地址"
        actions={<button className="btn btn-ghost btn-sm" onClick={() => copyText(origin, '已复制服务器地址')}><Copy size={14} /> 复制</button>}>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 6 }}>AI 接入、打印代理、备份恢复都会用到这个地址；它自动取当前访问地址。</div>
        <div className="mono" style={{ fontSize: 'var(--fs-lg)' }}>{origin}</div>
      </Section>

      {/* 数据库备份 */}
      <Section eyebrow="数据" title="数据库备份"
        actions={<>
          <button className="btn btn-ghost btn-sm" onClick={loadBackups}><RefreshCw size={14} /> 刷新</button>
          <button className="btn btn-primary btn-sm" disabled={backingUp} onClick={doBackup}><HardDriveDownload size={15} /> {backingUp ? '备份中…' : '立即备份'}</button>
        </>}>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 'var(--sp-4)' }}>
          点「立即备份」把当前数据库完整快照存到服务器 <span className="mono">server/data/backups/</span>。列表按时间倒序。
        </div>
        {loadingBackups ? (
          <div style={{ display: 'grid', gap: 10 }}>
            {Array.from({ length: 3 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 22 }} />)}
          </div>
        ) : backups.length === 0 ? (
          <EmptyState title="还没有备份" hint="点右上「立即备份」生成第一份快照" />
        ) : (
          <table className="table">
            <thead><tr><th>文件名</th><th style={{ textAlign: 'right' }}>大小</th><th style={{ textAlign: 'right' }}>时间</th></tr></thead>
            <tbody>
              {backups.map(b => (
                <tr key={b.file}>
                  <td className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{b.file}</td>
                  <td className="num" style={{ textAlign: 'right' }}>{fmtSize(b.size)}</td>
                  <td className="mono" style={{ textAlign: 'right', fontSize: 'var(--fs-sm)' }}>{fmtTime(b.mtime)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      {/* 界面主题 */}
      <Section eyebrow="外观" title="界面主题">
        <ThemeRow />
      </Section>

      {/* 自定义主色（服务端共享） */}
      <Section eyebrow="外观" title="自定义主色">
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7, marginBottom: 'var(--sp-4)' }}>
          管理员设置一个全站共享的主色（服务端保存，全员可用）；亮/暗色会自动派生深浅变体。
        </div>
        <CustomAccentBlock />
      </Section>

      {/* 打印令牌（后端设置，此处仅说明） */}
      <Section eyebrow="打印" title="打印代理令牌">
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
          打印代理（print-agent）用令牌 <span className="mono">print.agent_token</span> 经 WebSocket 连回本系统。
          该令牌是后端设置项，<b>本页只做说明、不提供读写</b>——请在服务器端配置 / 维护；未设置时代理通道为无鉴权（仅建议内网使用）。
        </div>
      </Section>
    </div>
  );
}
