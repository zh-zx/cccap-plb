import { useCallback, useEffect, useState } from 'react';
import { Copy, RefreshCw, HardDriveDownload, Sun, Moon, Download, Upload, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { api, downloadFile, getToken } from '../../api';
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

const MAP_PROVIDERS: Array<[string, string]> = [
  ['offline', '离线世界图（offline，默认）'],
  ['osm', 'OSM'],
  ['carto', 'CARTO'],
  ['tianditu', '天地图'],
  ['here', 'HERE'],
  ['google', 'Google'],
  ['baidu', '百度'],
  ['gaode', '高德'],
  ['other', '其他'],
];

type MapCfg = { provider: string; api_url: string; api_key_set: boolean; extra: string };

/* 地图底图预留配置（服务端保存，仅管理员可写；当前仍使用离线世界图，待接入在线瓦片后生效） */
function MapConfigBlock() {
  const [provider, setProvider] = useState('offline');
  const [apiUrl, setApiUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [extra, setExtra] = useState('');
  const [keySet, setKeySet] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<MapCfg>('/api/settings/map');
      setProvider(r.provider || 'offline');
      setApiUrl(r.api_url || '');
      setExtra(r.extra || '');
      setKeySet(!!r.api_key_set);
    } catch { /* 读取失败保留默认值 */ }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function save() {
    setSaving(true);
    try {
      await api('/api/settings/map', {
        method: 'PUT',
        body: JSON.stringify({
          provider, api_url: apiUrl, api_key: apiKey, extra,
          ...(clearKey ? { clear_api_key: true } : {}),
        }),
      });
      toast('已保存地图底图配置', 'ok');
      setApiKey(''); setClearKey(false);
      await load();
    } catch (e) { toast((e as Error).message || '保存失败', 'danger'); }
    finally { setSaving(false); }
  }

  return (
    <div style={{ display: 'grid', gap: 'var(--sp-4)', maxWidth: 640 }}>
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
        当前系统仍使用<b>离线世界图</b>；此处仅保存在线底图的服务商 / key / API 地址，待接入后生效。
        <b>key 与 API 地址是两回事</b>：key 是身份凭据，API 地址是瓦片 / 服务端点。
      </div>
      <div className="field">
        <span className="label">底图服务商（provider）</span>
        <select className="select" value={provider} onChange={e => setProvider(e.target.value)}>
          {MAP_PROVIDERS.map(([id, zh]) => <option key={id} value={id}>{zh}</option>)}
        </select>
      </div>
      <div className="field">
        <span className="label">API 地址（瓦片 / 服务端点）</span>
        <input className="input mono" value={apiUrl} onChange={e => setApiUrl(e.target.value)}
          placeholder="如 https://tile.example/{z}/{x}/{y}.png 或服务商端点" autoComplete="off" />
      </div>
      <div className="field">
        <span className="label">API key（身份凭据）</span>
        <input className="input mono" type="password" value={apiKey} onChange={e => setApiKey(e.target.value)}
          placeholder="留空则不修改" autoComplete="new-password" />
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: 'var(--fs-sm)' }}>
          <input type="checkbox" checked={clearKey} onChange={e => setClearKey(e.target.checked)} /> 清除已保存的 key
        </label>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
          当前状态：<b>{keySet ? '已配置 key' : '未配置 key'}</b>（出于安全，系统不会回显 key 内容）
        </span>
      </div>
      <div className="field">
        <span className="label">备注</span>
        <textarea className="input" rows={3} value={extra} onChange={e => setExtra(e.target.value)}
          placeholder="如：免费额度 / 申请进度 / 子域名 {s} 取值等" />
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn-primary btn-sm" disabled={saving} onClick={save}>
          {saving ? '保存中…' : '保存底图配置'}
        </button>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>仅管理员可保存；普通用户只读。</span>
      </div>
    </div>
  );
}

type PendingRestore = { stagedAt: string; uploadedBy?: string; size?: number };

/* 从备份恢复：上传 .db → 排入恢复（重启后生效，当前库先自动留底）；可查看/取消待恢复。 */
function RestoreBlock({ onChanged }: { onChanged: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pending, setPending] = useState<PendingRestore | null>(null);

  const loadPending = useCallback(async () => {
    try { const r = await api<{ pending: PendingRestore | null }>('/api/dbadmin/restore/pending'); setPending(r.pending || null); }
    catch { /* 读取失败忽略 */ }
  }, []);

  useEffect(() => { loadPending(); }, [loadPending]);

  async function upload() {
    if (!file) { toast('请先选择备份文件（.db）', 'danger'); return; }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      // 注意：用原始 fetch + FormData（api() 会带 JSON Content-Type，不能用于 multipart）
      const res = await fetch('/api/dbadmin/restore', {
        method: 'POST',
        headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {},
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `上传失败 ${res.status}`);
      toast(data.note || '已排入恢复，重启服务器后生效', 'ok');
      setFile(null);
      await loadPending();
      onChanged();
    } catch (e) { toast((e as Error).message || '上传失败', 'danger'); }
    finally { setUploading(false); }
  }

  async function cancel() {
    try { await api('/api/dbadmin/restore/cancel', { method: 'POST' }); toast('已取消待恢复', 'ok'); await loadPending(); }
    catch (e) { toast((e as Error).message || '取消失败', 'danger'); }
  }

  return (
    <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
        上传一份 <span className="mono">.db</span> 备份并排入恢复。为避免运行中覆盖库文件损坏数据，
        <b>恢复会在服务器下次重启时生效</b>；生效前会先把当前库自动留底到 <span className="mono">backups/pre-restore-*.db</span>。
      </div>

      {pending && (
        <div className="card" style={{ padding: 'var(--sp-3) var(--sp-4)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', borderColor: 'var(--warning, var(--border-strong))' }}>
          <div style={{ display: 'grid', gap: 2 }}>
            <b style={{ fontSize: 'var(--fs-sm)' }}>已有待恢复的备份（重启后生效）</b>
            <span className="muted mono" style={{ fontSize: 'var(--fs-sm)' }}>
              {fmtTime(new Date(pending.stagedAt).getTime())}
              {pending.uploadedBy ? ` · ${pending.uploadedBy}` : ''}
              {pending.size ? ` · ${fmtSize(pending.size)}` : ''}
            </span>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={cancel}><X size={14} /> 取消</button>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input type="file" accept=".db" onChange={e => setFile(e.target.files?.[0] || null)}
          style={{ fontSize: 'var(--fs-sm)' }} />
        <button className="btn btn-primary btn-sm" disabled={uploading || !file} onClick={upload}>
          <Upload size={15} /> {uploading ? '上传中…' : '上传并排入恢复'}
        </button>
      </div>
    </div>
  );
}

export default function Basic() {
  const origin = location.origin;

  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(true);
  const [backingUp, setBackingUp] = useState(false);
  const [exporting, setExporting] = useState(false);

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

  async function doExport() {
    setExporting(true);
    try { await downloadFile('/api/dbadmin/export'); toast('已开始下载数据库快照', 'ok'); }
    catch (e) { toast((e as Error).message || '导出失败', 'danger'); }
    finally { setExporting(false); }
  }

  async function downloadBackup(file: string) {
    try { await downloadFile(`/api/dbadmin/backups/${encodeURIComponent(file)}/download`); }
    catch (e) { toast((e as Error).message || '下载失败', 'danger'); }
  }

  return (
    <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
      {/* 服务器地址 */}
      <Section eyebrow="连接" title="服务器地址"
        actions={<button className="btn btn-ghost btn-sm" onClick={() => copyText(origin, '已复制服务器地址')}><Copy size={14} /> 复制</button>}>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 6 }}>AI 接入、打印代理、备份恢复都会用到这个地址；它自动取当前访问地址。</div>
        <div className="mono" style={{ fontSize: 'var(--fs-lg)' }}>{origin}</div>
      </Section>

      {/* 数据库备份 / 导出 / 恢复 */}
      <Section eyebrow="数据" title="数据库备份与恢复"
        actions={<>
          <button className="btn btn-ghost btn-sm" onClick={loadBackups}><RefreshCw size={14} /> 刷新</button>
          <button className="btn btn-ghost btn-sm" disabled={exporting} onClick={doExport}><Download size={14} /> {exporting ? '导出中…' : '导出当前数据库'}</button>
          <button className="btn btn-primary btn-sm" disabled={backingUp} onClick={doBackup}><HardDriveDownload size={15} /> {backingUp ? '备份中…' : '立即备份'}</button>
        </>}>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 'var(--sp-4)' }}>
          点「立即备份」把当前数据库完整快照存到服务器 <span className="mono">server/data/backups/</span>；「导出当前数据库」直接下载一份最新快照。列表按时间倒序，可逐份下载。
        </div>
        {loadingBackups ? (
          <div style={{ display: 'grid', gap: 10 }}>
            {Array.from({ length: 3 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 22 }} />)}
          </div>
        ) : backups.length === 0 ? (
          <EmptyState title="还没有备份" hint="点右上「立即备份」生成第一份快照" />
        ) : (
          <table className="table">
            <thead><tr><th>文件名</th><th style={{ textAlign: 'right' }}>大小</th><th style={{ textAlign: 'right' }}>时间</th><th style={{ textAlign: 'right' }}>操作</th></tr></thead>
            <tbody>
              {backups.map(b => (
                <tr key={b.file}>
                  <td className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{b.file}</td>
                  <td className="num" style={{ textAlign: 'right' }}>{fmtSize(b.size)}</td>
                  <td className="mono" style={{ textAlign: 'right', fontSize: 'var(--fs-sm)' }}>{fmtTime(b.mtime)}</td>
                  <td style={{ textAlign: 'right' }}>
                    <button className="btn btn-ghost btn-sm" onClick={() => downloadBackup(b.file)}><Download size={13} /> 下载</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div style={{ marginTop: 'var(--sp-5)', paddingTop: 'var(--sp-5)', borderTop: '1px solid var(--border)' }}>
          <div className="label" style={{ marginBottom: 'var(--sp-3)' }}>从备份恢复</div>
          <RestoreBlock onChanged={loadBackups} />
        </div>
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

      {/* 地图底图（预留配置） */}
      <Section eyebrow="地图" title="地图底图（预留配置）">
        <MapConfigBlock />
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
