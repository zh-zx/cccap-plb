import { useCallback, useEffect, useState } from 'react';
import { Copy, RefreshCw, HardDriveDownload, Sun, Moon, Download, Upload, X, Database, QrCode } from 'lucide-react';
import type { ReactNode } from 'react';
import { api, downloadFile, getToken } from '../../api';
import { EmptyState, SectionCard, SkeletonLines, toast } from '../../components/ui';
import { ACCENTS, getMode, getAccent, getCustomAccent, setMode, setAccent, setCustomAccent, apply } from '../../theme';
import type { PresetAccent } from '../../theme';
import { copyText } from './shared';
import { getDef, probeBasemap, PROVIDER_ORDER } from '../../map/basemaps';

// 色板色值统一来自 theme.css 的 --pal-* 令牌（禁止 JS 硬编码颜色；
// 旧版此处是过时的深绿系列 hex，与 v1.27 新色板不一致，已一并修正）
const ACCENT_HEX: Record<PresetAccent, string> = {
  moss: 'var(--pal-moss)', ocean: 'var(--pal-ocean)', amber: 'var(--pal-amber)', plum: 'var(--pal-plum)', graphite: 'var(--pal-graphite)',
};

// 默认自定义主色 = 苔绿：从令牌读取真实色值（<input type="color"> 只接受 hex）
function mossHex(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--pal-moss').trim();
}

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

/* 区块：统一走共享 SectionCard（小 eyebrow + 标题 + 右侧动作 + 发丝分隔 + 卡体） */
function Section({ eyebrow, title, actions, children }: { eyebrow: string; title: string; actions?: ReactNode; children: ReactNode }) {
  return <SectionCard eyebrow={eyebrow} title={title} actions={actions}>{children}</SectionCard>;
}

/* 主题/配色控件（与右上角同款交互，就近复用 theme.ts） */
function ThemeRow() {
  const [mode, setM] = useState(getMode());
  const [accent, setA] = useState(getAccent());
  const customHex = getCustomAccent();
  const dark = mode === 'dark';
  return (
    <div className="toolbar-row" style={{ gap: 'var(--sp-4)' }}>
      <div className="badge-group">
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
  const [hex, setHex] = useState(getCustomAccent() || mossHex());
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

  const safeHex = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : mossHex();
  return (
    <div className="toolbar-row" style={{ gap: 'var(--sp-4)' }}>
      <input type="color" value={safeHex} onChange={e => setHex(e.target.value)} aria-label="自定义主色"
        style={{ width: 46, height: 30, padding: 2, border: '1px solid var(--border-strong)', borderRadius: 7, background: 'var(--surface)', cursor: 'pointer' }} />
      <span className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{safeHex}</span>
      <button className="btn btn-primary btn-sm" disabled={saving} onClick={() => save(safeHex)}>{saving ? '保存中…' : '保存'}</button>
      <button className="btn btn-ghost btn-sm" disabled={saving} onClick={() => save('')}>清除</button>
      <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>保存后，所有人可在右上角色板选用「自定义」。</span>
    </div>
  );
}

type MapCfg = { provider: string; api_url: string; api_key: string; api_key_set: boolean; extra: string };

/* 地图底图配置（服务端保存，仅管理员可写）：保存后到地图页刷新即可生效，无需重启服务 */
function MapConfigBlock() {
  const [provider, setProvider] = useState('offline');
  const [apiUrl, setApiUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [extra, setExtra] = useState('');
  const [keySet, setKeySet] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<MapCfg>('/api/settings/map');
      setProvider(r.provider || 'offline');
      setApiUrl(r.api_url || '');
      setExtra(r.extra || '');
      setApiKey(r.api_key || '');
      setKeySet(!!r.api_key_set);
    } catch { /* 读取失败保留默认值 */ }
  }, []);

  useEffect(() => { load(); }, [load]);

  const def = getDef(provider);
  // 天地图/HERE 必须填 key；「其他/自建」模板里写了 {key} 才用，但允许先填着
  const needsKey = def.needsKey || def.id === 'other';
  const template = def.id === 'tianditu'
    ? 'https://t{s}.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&…&tk=***（自动叠加 cva_w 注记层）'
    : (def.url || '').replace('{key}', '***');
  const extraHint = def.id === 'other'
    ? '高级参数 JSON，例如 {"subdomains":"a,b,c","maxZoom":18,"coordSys":"gcj02","attribution":"© 某某地图"}；写错 JSON 会被忽略，按默认参数出图。'
    : def.id === 'google' ? '高级参数 JSON：{"lyrs":"s"} 切卫星图，{"lyrs":"m"} 路网（默认）。'
      : def.id === 'here' ? '高级参数 JSON：{"style":"explore.day"} 等样式名（默认 explore.day）。'
        : '可留空。这里的备注会保存到服务器，不影响出图。';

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
      toast('已保存地图底图配置，到「分析 → 地图」刷新即可看到', 'ok');
      setApiKey(''); setClearKey(false);
      await load();
    } catch (e) { toast((e as Error).message || '保存失败', 'danger'); }
    finally { setSaving(false); }
  }

  async function test() {
    setTesting(true);
    try {
      const r = await probeBasemap(def, { provider: def.id, api_url: apiUrl, api_key: apiKey, extra });
      toast(r.msg, r.ok ? 'ok' : 'danger');
    } finally { setTesting(false); }
  }

  return (
    <div className="stack-md" style={{ maxWidth: 640 }}>
      <div className="banner-info" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
        <span>{def.hint || '选择地图页使用哪种底图。默认离线世界图，不联网也能用。'}</span>
      </div>
      <div className="banner-info" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
        <span>
          <b>国内网络怎么选：</b>优先选 <b>高德地图</b>（免 key、国内最快）、百度地图，或天地图（需免费注册 key）；
          Esri 街道图 / 卫星影像也可直连。OpenStreetMap、CARTO、Google 的服务器在境外，中国大陆 WiFi 下经常打不开（加载失败会自动回退离线世界图）。
        </span>
      </div>
      <div className="field">
        <span className="label">底图服务商</span>
        <select className="select" value={provider} onChange={e => setProvider(e.target.value)}
          title="选择地图页使用的在线底图。离线世界图不联网；在线底图加载失败时系统会自动回退到离线图。">
          {PROVIDER_ORDER.map(id => <option key={id} value={id}>{getDef(id).label}{id === 'offline' ? '（默认，不联网）' : ''}</option>)}
        </select>
      </div>
      {def.scheme !== 'none' && (
        <div className="field">
          <span className="label">瓦片地址（系统内置）</span>
          <div className="mono muted" style={{ fontSize: 'var(--fs-sm)', wordBreak: 'break-all', lineHeight: 1.5 }}>{template}</div>
          <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
            该服务商的瓦片地址由系统内置，不需要手填；只有选「其他 / 自建」时才需要在下面填 API 地址。
          </span>
        </div>
      )}
      {def.id === 'other' && (
        <div className="field">
          <span className="label">API 地址（瓦片模板）</span>
          <input className="input mono" value={apiUrl} onChange={e => setApiUrl(e.target.value)}
            placeholder="如 https://tile.example/{z}/{x}/{y}.png" autoComplete="off" />
          <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
            必须包含 {'{z}'}/{'x'}/{'y'} 三个占位符；支持 {'{s}'}（子域名循环）与 {'{key}'}（填入下面的 key）。
          </span>
        </div>
      )}
      {needsKey && (
        <div className="field">
          <span className="label">API key{def.needsKey ? '（必填）' : '（可选）'}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="input mono" style={{ flex: 1 }} type={showKey ? 'text' : 'password'} value={apiKey}
              onChange={e => setApiKey(e.target.value)} placeholder={def.keyHint || '模板里写了 {key} 时才需要'} autoComplete="new-password" />
            <button className="btn btn-ghost btn-sm" onClick={() => setShowKey(v => !v)} title="切换显示/隐藏 key 内容">{showKey ? '隐藏' : '显示'}</button>
          </div>
          <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
            {def.keyHint ? def.keyHint + ' ' : ''}当前状态：<b>{keySet ? '已保存' : '未保存'}</b>。已保存的 key 会回显在本框，直接修改后保存即可覆盖。
          </span>
          {keySet && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: 'var(--fs-sm)' }}>
              <input type="checkbox" checked={clearKey} onChange={e => setClearKey(e.target.checked)} /> 清除已保存的 key（保存后生效）
            </label>
          )}
        </div>
      )}
      <div className="field">
        <span className="label">高级参数 / 备注（JSON，可留空）</span>
        <textarea className="input mono" rows={3} value={extra} onChange={e => setExtra(e.target.value)}
          placeholder={def.id === 'other' ? '{"subdomains":"a,b,c","maxZoom":18,"coordSys":"gcj02"}' : '可留空'} />
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{extraHint}</span>
      </div>
      <div className="toolbar-row">
        <button className="btn btn-primary btn-sm" disabled={saving || testing} onClick={save}>
          {saving ? '保存中…' : '保存底图配置'}
        </button>
        <button className="btn btn-ghost btn-sm" disabled={saving || testing} onClick={test}
          title="用当前表单里的服务商/key 实际请求一张中国境内的探测瓦片，8 秒内返回结果；不需要先保存">
          {testing ? '测试中…' : '测试连接'}
        </button>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
          仅管理员可保存。保存后到「分析 → 地图」刷新即可看到新底图；测试用的是表单当前值。
        </span>
      </div>
    </div>
  );
}

type GeneralCfg = {
  site_name: string; language: string; backup_enabled: boolean;
  backup_interval_hours: number; backup_retention_days: number;
  backup_secondary_dir?: string;
  upload_max_mb: number; print_token_set: boolean;
};

/* 系统参数（服务端共享，仅管理员可写）：系统名称 / 界面语言 / 备份开关·间隔·保留·异地目录 / 上传上限 / 打印代理令牌。
   生效时机：备份与打印令牌实时生效；上传上限需重启服务器（multipart 于启动时注册）。 */
function SystemParamsBlock() {
  const [siteName, setSiteName] = useState('');
  const [language, setLanguage] = useState('zh');
  const [backupEnabled, setBackupEnabled] = useState(true);
  const [backupInterval, setBackupInterval] = useState(24);
  const [backupRetention, setBackupRetention] = useState(30);
  const [backupSecondaryDir, setBackupSecondaryDir] = useState('');
  const [uploadMaxMb, setUploadMaxMb] = useState(30);
  const [printToken, setPrintToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [tokenSet, setTokenSet] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<GeneralCfg>('/api/settings/general');
      setSiteName(r.site_name || '');
      setLanguage(r.language || 'zh');
      setBackupEnabled(!!r.backup_enabled);
      setBackupInterval(r.backup_interval_hours || 24);
      setBackupRetention(r.backup_retention_days || 30);
      setBackupSecondaryDir(r.backup_secondary_dir || '');
      setUploadMaxMb(r.upload_max_mb || 30);
      setTokenSet(!!r.print_token_set);
    } catch { /* 读取失败保留默认值 */ }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function save() {
    setSaving(true);
    try {
      await api('/api/settings/general', {
        method: 'PUT',
        body: JSON.stringify({
          site_name: siteName,
          language,
          backup_enabled: backupEnabled,
          backup_interval_hours: backupInterval,
          backup_retention_days: backupRetention,
          backup_secondary_dir: backupSecondaryDir.trim(),
          upload_max_mb: uploadMaxMb,
          print_agent_token: printToken,
          ...(clearToken ? { clear_print_token: true } : {}),
        }),
      });
      toast('已保存系统参数', 'ok');
      setPrintToken(''); setClearToken(false);
      await load();
    } catch (e) { toast((e as Error).message || '保存失败', 'danger'); }
    finally { setSaving(false); }
  }

  return (
    <div className="stack-md" style={{ maxWidth: 640 }}>
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
        这些参数保存在服务端，对所有人生效。<b>备份与打印令牌实时生效</b>；<b>上传上限需重启服务器</b>后生效。
      </div>

      <div className="field">
        <span className="label">系统名称</span>
        <input className="input" value={siteName} onChange={e => setSiteName(e.target.value)}
          placeholder="CCCAP 晚疫病菌管理平台（留空用默认）" maxLength={100} autoComplete="off" />
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>显示在浏览器标签标题与侧边栏品牌处。</span>
      </div>

      <div className="field">
        <span className="label">界面语言</span>
        <select className="select" value={language} onChange={e => setLanguage(e.target.value)}>
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>当前仅切换文档语言偏好（lang）；完整界面翻译尚未实现，界面文案仍为中文。</span>
      </div>

      <div className="field">
        <span className="label">自动备份</span>
        <select className="select" value={backupEnabled ? 'true' : 'false'} onChange={e => setBackupEnabled(e.target.value === 'true')}>
          <option value="true">开</option>
          <option value="false">关</option>
        </select>
      </div>

      <div className="toolbar-row" style={{ gap: 'var(--sp-4)' }}>
        <div className="field" style={{ flex: '1 1 200px' }}>
          <span className="label">自动备份频率</span>
          <div className="input" style={{ display: 'flex', alignItems: 'center', background: 'var(--surface-2)', color: 'var(--text-dim)', fontSize: 'var(--fs-sm)' }}>
            每日自动备份 1 次（开机若当日未备立即补备）
          </div>
        </div>
        <div className="field" style={{ flex: '1 1 160px' }}>
          <span className="label">备份保留（天）</span>
          <input className="input" type="number" min={1} value={backupRetention}
            onChange={e => setBackupRetention(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
        </div>
        <div className="field" style={{ flex: '1 1 160px' }}>
          <span className="label">上传上限（MB）</span>
          <input className="input" type="number" min={1} value={uploadMaxMb}
            onChange={e => setUploadMaxMb(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
        </div>
      </div>

      <div className="field">
        <span className="label">异地 / 网盘同步备份目录（可选）</span>
        <input className="input mono" value={backupSecondaryDir} onChange={e => setBackupSecondaryDir(e.target.value)}
          placeholder="如 D:\OneDrive\CCCAP-Backups 或 \\NAS\lab-backup（留空则仅本地备份）" maxLength={300} autoComplete="off" />
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
          每次自动或手动备份校验完整性后，会额外同步数据库快照及 <span className="mono">uploads</span> 系统上传附件到该目录；目录离线时不影响本地主备份，并会在健康探针与备份面板中标红提醒。
        </span>
      </div>

      <div className="field">
        <span className="label">打印代理令牌</span>
        <input className="input mono" type="password" value={printToken} onChange={e => setPrintToken(e.target.value)}
          placeholder="留空则不修改" autoComplete="new-password" />
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: 'var(--fs-sm)' }}>
          <input type="checkbox" checked={clearToken} onChange={e => setClearToken(e.target.checked)} /> 清除已保存的令牌
        </label>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
          当前状态：<b>{tokenSet ? '已设置' : '未设置'}</b>（出于安全，系统不会回显令牌内容；未设置时服务端将拒绝打印代理接入，请设置强随机令牌并在打印代理 agent.json 中填入一致的值）
        </span>
      </div>

      <div className="toolbar-row">
        <button className="btn btn-primary btn-sm" disabled={saving} onClick={save}>
          {saving ? '保存中…' : '保存系统参数'}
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
    <div className="stack-md">
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
        上传一份 <span className="mono">.db</span> 备份并排入恢复。为避免运行中覆盖库文件损坏数据，
        <b>恢复会在服务器下次重启时生效</b>；生效前会先把当前库自动留底到 <span className="mono">backups/pre-restore-*.db</span>。
      </div>

      {pending && (
        <div className="card toolbar-row" style={{ padding: 'var(--sp-3) var(--sp-4)', justifyContent: 'space-between', borderColor: 'var(--warning, var(--border-strong))' }}>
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

      <div className="toolbar-row">
        <input type="file" accept=".db" onChange={e => setFile(e.target.files?.[0] || null)}
          style={{ fontSize: 'var(--fs-sm)' }} />
        <button className="btn btn-primary btn-sm" disabled={uploading || !file} onClick={upload}>
          <Upload size={15} /> {uploading ? '上传中…' : '上传并排入恢复'}
        </button>
      </div>
    </div>
  );
}

type AccessInfo = { lanUrl: string; localUrl: string; port: number; https: boolean; qrDataUrl: string };

/* 访问地址与手机：服务端实时读取本机内网 IP，给出局域网/本机地址与扫码二维码（内联 base64，无需图片鉴权）。 */
function AccessBlock() {
  const [info, setInfo] = useState<AccessInfo | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try { setInfo(await api<AccessInfo>('/api/access-info')); }
    catch (e) { toast((e as Error).message || '读取访问地址失败', 'danger'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (loading) return <SkeletonLines rows={3} />;
  if (!info) return <EmptyState icon={<QrCode size={20} />} title="暂无法获取访问地址" hint="请点上方「刷新」重试" />;

  const rows: Array<[string, string]> = [
    ['局域网地址（手机用）', info.lanUrl],
    ['本机地址（本机用）', info.localUrl],
  ];
  return (
    <div className="stack-md">
      <div className="toolbar-row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={14} /> 刷新</button>
      </div>
      <div className="toolbar-row" style={{ gap: 'var(--sp-5)', alignItems: 'flex-start' }}>
        <div className="stack-md" style={{ flex: '1 1 320px', minWidth: 240 }}>
          {rows.map(([label, val]) => (
            <div key={label} style={{ display: 'grid', gap: 6 }}>
              <span className="label">{label}</span>
              <div className="toolbar-row">
                <span className="mono" style={{ fontSize: 'var(--fs-lg)' }}>{val}</span>
                <button className="btn btn-ghost btn-sm" onClick={() => copyText(val, `已复制${label}`)}><Copy size={14} /> 复制</button>
              </div>
            </div>
          ))}
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
            手机与电脑同一 Wi‑Fi，浏览器打开上面的地址并接受证书提示；日常启动请双击桌面「CCCAP 晚疫病菌平台」快捷方式。
          </div>
        </div>
        {info.qrDataUrl && (
          <div style={{ display: 'grid', gap: 8, justifyItems: 'center' }}>
            <img src={info.qrDataUrl} alt="局域网访问二维码" width={168} height={168}
              style={{ background: 'var(--qr-surface)', padding: 8, borderRadius: 10, border: '1px solid var(--border)' }} />
            <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>手机扫码访问</span>
          </div>
        )}
      </div>
    </div>
  );
}

export default function Basic() {
  const origin = location.origin;

  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [mirrorStatus, setMirrorStatus] = useState<any>(null);
  const [loadingBackups, setLoadingBackups] = useState(true);
  const [backingUp, setBackingUp] = useState(false);
  const [exporting, setExporting] = useState(false);

  const loadBackups = useCallback(async () => {
    setLoadingBackups(true);
    try {
      const r = await api('/api/dbadmin/backups');
      setBackups(r.items || []);
      setMirrorStatus(r.mirror_status || null);
    }
    catch (e) { toast((e as Error).message || '加载备份列表失败', 'danger'); }
    finally { setLoadingBackups(false); }
  }, []);

  useEffect(() => { loadBackups(); }, [loadBackups]);

  async function doBackup() {
    setBackingUp(true);
    try {
      const r = await api('/api/dbadmin/backup', { method: 'POST' });
      await loadBackups();
      const extra = r.mirror_error ? `（异地同步失败：${r.mirror_error}）` : r.mirrored ? `（已同步异地，附件新增 ${r.uploads_synced ?? 0} 个）` : '';
      toast(`已备份：${r.file || ''}${extra}`, r.mirror_error ? 'warn' : 'ok');
    }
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
    <div className="stack-lg">
      {/* 服务器地址 */}
      <Section eyebrow="连接" title="服务器地址"
        actions={<button className="btn btn-ghost btn-sm" onClick={() => copyText(origin, '已复制服务器地址')}><Copy size={14} /> 复制</button>}>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 6 }}>AI 接入、打印代理、备份恢复都会用到这个地址；它自动取当前访问地址。</div>
        <div className="mono" style={{ fontSize: 'var(--fs-lg)' }}>{origin}</div>
      </Section>

      {/* 访问地址与手机 */}
      <Section eyebrow="连接" title="访问地址与手机">
        <AccessBlock />
      </Section>

      {/* 系统参数（服务端共享） */}
      <Section eyebrow="系统" title="系统参数">
        <SystemParamsBlock />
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
        {mirrorStatus?.mirror_configured && (
          <div className="toolbar-row" style={{ marginBottom: 'var(--sp-4)', fontSize: 'var(--fs-sm)' }}>
            <span className={`pill ${mirrorStatus.mirrored ? 'ok' : 'danger'}`}>
              {mirrorStatus.mirrored ? '异地镜像正常' : '异地镜像失败'}
            </span>
            <span className="muted">
              {mirrorStatus.mirrored
                ? `最近同步 ${fmtTime(Date.parse(mirrorStatus.at))}（附件同步 ${mirrorStatus.uploads_synced ?? 0} 个，跳过未变 ${mirrorStatus.uploads_skipped ?? 0} 个）`
                : (mirrorStatus.mirror_error || '请检查异地备份目录或 NAS 连接')}
            </span>
          </div>
        )}
        {loadingBackups ? (
          <SkeletonLines rows={3} />
        ) : backups.length === 0 ? (
          <EmptyState icon={<Database size={20} />} title="还没有备份" hint="点右上「立即备份」生成第一份快照" />
        ) : (
          <table className="table table-scroll">
            <thead><tr><th>文件名</th><th className="num">大小</th><th className="num">时间</th><th className="ta-r">操作</th></tr></thead>
            <tbody>
              {backups.map(b => (
                <tr key={b.file}>
                  <td className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{b.file}</td>
                  <td className="num">{fmtSize(b.size)}</td>
                  <td className="num" style={{ fontSize: 'var(--fs-sm)' }}>{fmtTime(b.mtime)}</td>
                  <td className="ta-r">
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

      {/* 数据质量巡检（只读扫描历史脏数据） */}
      <DataAuditSection />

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

      {/* 地图底图（在线 / 离线） */}
      <Section eyebrow="地图" title="地图底图（在线 / 离线）">
        <MapConfigBlock />
      </Section>

      {/* 打印令牌（在上方「系统参数」卡片中读写） */}
      <Section eyebrow="打印" title="打印代理令牌">
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
          打印代理（print-agent）用令牌 <span className="mono">print.agent_token</span> 经 WebSocket 连回本系统。
          令牌已并入上方「<b>系统参数</b>」卡片统一读写；未设置时服务端将拒绝打印代理接入（fail-closed），请配置强随机令牌。
          <br />代理和本系统在<b>同一台电脑</b>时，可直接在「打印 → 打印设备」页点「一键启动打印代理」，首次使用会自动生成令牌；
          打印机接在<b>另一台电脑</b>时，才需要在那台电脑的 print-agent 配置里填写与本项一致的令牌。
        </div>
      </Section>
    </div>
  );
}

type AuditCheck = { key: string; label: string; count: number; items: any[] };
type AuditReport = { scanned_at: string; total_issues: number; checks: AuditCheck[] };

function DataAuditSection() {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<AuditReport | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);

  async function runAudit() {
    setBusy(true);
    try {
      const r = await api<AuditReport>('/api/dbadmin/data-audit');
      setReport(r);
      toast(r.total_issues === 0 ? '巡检通过：未发现异常数据' : `巡检完成：发现 ${r.total_issues} 项待核查数据`, r.total_issues === 0 ? 'ok' : 'warn');
    } catch (e) {
      toast((e as Error).message || '数据巡检失败', 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      eyebrow="质控"
      title="数据质量巡检"
      actions={
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={runAudit}>
          <RefreshCw size={14} /> {busy ? '扫描中…' : '立即扫描'}
        </button>
      }
    >
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7, marginBottom: report ? 'var(--sp-4)' : 0 }}>
        只读扫描数据库中的历史遗留问题（非法日期、越界经纬度、非 ISO-2 国家码、损坏基因型 JSON、同孔位多管冲突、孤立库位、在保无冻存管、样品↔菌株关联不一致），不会修改任何业务数据。
      </div>
      {report && (
        <div className="stack-sm">
          <div className="toolbar-row" style={{ fontSize: 'var(--fs-sm)' }}>
            <span className={`pill ${report.total_issues === 0 ? 'ok' : 'warn'}`}>
              {report.total_issues === 0 ? '全部正常（0 项）' : `共发现 ${report.total_issues} 项（单项最多展示前 50 条）`}
            </span>
            <span className="muted">扫描时间：{fmtTime(Date.parse(report.scanned_at))}</span>
          </div>
          <table className="table table-scroll">
            <thead><tr><th>巡检项</th><th className="num">异常数</th><th className="ta-r">明细</th></tr></thead>
            <tbody>
              {report.checks.map(c => (
                <tr key={c.key}>
                  <td>{c.label}</td>
                  <td className="num"><span className={`pill ${c.count > 0 ? 'warn' : 'ok'}`}>{c.count}</span></td>
                  <td className="ta-r">
                    {c.count > 0 ? (
                      <button className="btn btn-ghost btn-sm" onClick={() => setOpenKey(openKey === c.key ? null : c.key)}>
                        {openKey === c.key ? '收起' : '查看'}
                      </button>
                    ) : <span className="muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {openKey && (() => {
            const cur = report.checks.find(x => x.key === openKey);
            if (!cur || !cur.items.length) return null;
            return (
              <pre className="card card-pad mono" style={{ margin: 0, maxHeight: 240, overflow: 'auto', fontSize: 'var(--fs-xs)', whiteSpace: 'pre-wrap' }}>
                {JSON.stringify(cur.items, null, 2)}
              </pre>
            );
          })()}
        </div>
      )}
    </Section>
  );
}
