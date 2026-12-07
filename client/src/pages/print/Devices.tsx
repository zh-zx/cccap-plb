import { useEffect, useState } from 'react';
import {
  Printer, RefreshCw, AlertTriangle, ShieldCheck, ChevronRight,
  Cable, Download, RotateCcw, Save, FlaskConical, Undo2, Link2,
} from 'lucide-react';
import { api } from '../../api';
import { toast, EmptyState, SectionCard, SkeletonLines, Tabs } from '../../components/ui';
import { AGENT_ONLINE_EVENT } from '../../components/PrintAgentStatus';

type Device = {
  agentId: string; agentName: string; online: boolean;
  printerName: string; displayName: string; description?: string;
  brand: string; brandLabel: string; family: string;
  protocol: string; confirmed: boolean; confirmedAt?: string; confirmedBy?: string;
  verified: boolean; verifiedAt?: string;
  rawTarget: string; sensor: string; dpi: number; darkness: number;
  offsetX: number; offsetY: number; rotation: number;
  canRaw: boolean; rawReason: string;
};

type Draft = { protocol: string; sensor: string; dpi: number; darkness: number; offsetX: number; offsetY: number; rotation: number };

const keyOf = (d: Device) => `${d.agentId}::${d.printerName}`;
const draftOf = (d: Device): Draft => ({
  protocol: d.protocol || 'driver', sensor: d.sensor || 'gap', dpi: d.dpi || 203,
  darkness: d.darkness ?? 10, offsetX: d.offsetX || 0, offsetY: d.offsetY || 0, rotation: d.rotation || 0,
});

const FAMILY_PILL: Record<string, string> = { zpl: 'ok', tspl: 'ok', brady: 'danger', office: 'warn', unknown: 'warn' };
const isRaw = (d: Device) => d.protocol === 'zpl' || d.protocol === 'tspl';

/* =========================================================================
   v1.30.0 代理配置（网页远程配置打印代理的 BarTender / 网络直发地址）
   ========================================================================= */

type BtTemplate = { name: string; btw: string; printer: string };
type BtDraft = { enabled: boolean; exe: string; templates: BtTemplate[]; dataDir: string; argsText: string };
type CfgDraft = { zplRows: { id: string; addr: string }[]; bartender: BtDraft };

type StoredCfg = {
  source: string; version: number; appliedVersion: number;
  ackAt: string | null; ackError: string | null; updatedBy: string; updatedAt: string; config: any;
};

type AgentCfg = {
  agentId: string; name: string; online: boolean; configApi: number | null;
  remoteAllowed: boolean | null;
  transports: string[]; rawTargets: { id?: string; address?: string }[]; bartenderTemplates: string[];
  reported: { source: string; version: number; runtime: any } | null;
  stored: StoredCfg | null;
  history: { version: number; saved_by: string; saved_at: string }[];
};

type CheckResult = {
  online?: boolean; ok?: boolean; message?: string; timeout?: boolean;
  errors?: { field: string; message: string }[];
  warnings?: { field: string; message: string }[];
};

function draftFromConfig(cfg: any): CfgDraft {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const zpl = c.zplPrinters && typeof c.zplPrinters === 'object' && !Array.isArray(c.zplPrinters) ? c.zplPrinters : {};
  const bt = c.bartender && typeof c.bartender === 'object' ? c.bartender : {};
  const templates: BtTemplate[] = Array.isArray(bt.templates)
    ? bt.templates.map((t: any) => ({ name: String(t?.name ?? ''), btw: String(t?.btw ?? ''), printer: String(t?.printer ?? '') }))
    : [];
  const args: string[] = Array.isArray(bt.args) ? bt.args.map(String) : [];
  return {
    zplRows: Object.entries(zpl).map(([id, addr]) => ({ id, addr: String(addr) })),
    bartender: { enabled: bt.enabled === true, exe: String(bt.exe ?? ''), templates, dataDir: String(bt.dataDir ?? ''), argsText: args.join('\n') },
  };
}

function configFromDraft(d: CfgDraft): any {
  const zplPrinters: Record<string, string> = {};
  for (const r of d.zplRows) {
    const id = r.id.trim();
    if (id) zplPrinters[id] = r.addr.trim();
  }
  const bt = d.bartender;
  const args = bt.argsText.split('\n').map(s => s.trim()).filter(Boolean);
  return {
    zplPrinters,
    bartender: {
      enabled: bt.enabled,
      exe: bt.exe.trim(),
      templates: bt.templates
        .filter(t => t.name.trim() || t.btw.trim())
        .map(t => ({ name: t.name.trim(), btw: t.btw.trim(), printer: t.printer.trim() })),
      dataDir: bt.dataDir.trim(),
      args: args.length ? args : null,
    },
  };
}

const PUSH_REASON: Record<string, string> = {
  offline: '代理离线，上线后会自动应用',
  'agent-too-old': '代理是旧版，升级后才能远程配置',
  'remote-disabled': '代理本机禁用了远程配置',
  'local-mode': '代理正在使用本地配置',
  'no-config': '尚无配置记录',
  'send-failed': '发送失败，请重试',
};

// 服务端/代理返回的字段路径 → 白话名称，给零基础用户看
function fieldLabel(f: string): string {
  const fixed: Record<string, string> = {
    'bartender.exe': 'BarTender 程序路径',
    'bartender.templates': '模板清单',
    'bartender.dataDir': '数据目录',
    'bartender.args': '高级参数',
    'bartender.enabled': 'BarTender 启用开关',
    zplPrinters: '网络直发地址',
    config: '配置内容',
    agent: '打印代理',
  };
  if (fixed[f]) return fixed[f];
  let m = f.match(/^bartender\.templates\[(\d+)\]\.(name|btw|printer)$/);
  if (m) return `第 ${Number(m[1]) + 1} 个模板的${m[2] === 'name' ? '名称' : m[2] === 'btw' ? '文件路径' : '绑定打印机'}`;
  m = f.match(/^bartender\.args\[(\d+)\]$/);
  if (m) return `高级参数第 ${Number(m[1]) + 1} 行`;
  m = f.match(/^zplPrinters\.(.+)$/);
  if (m) return `直发地址「${m[1]}」`;
  return f;
}

export default function Devices() {
  const [tab, setTab] = useState('devices');

  const [devices, setDevices] = useState<Device[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(true);
  const [openKey, setOpenKey] = useState('');
  const canEdit = role === 'admin' || role === 'editor';
  const isAdmin = role === 'admin';

  // ---- 代理配置状态 ----
  const [agentCfgs, setAgentCfgs] = useState<AgentCfg[]>([]);
  const [cfgDrafts, setCfgDrafts] = useState<Record<string, CfgDraft>>({});
  const [checks, setChecks] = useState<Record<string, CheckResult>>({});
  const [rbSel, setRbSel] = useState<Record<string, string>>({});
  const [cfgLoaded, setCfgLoaded] = useState(false);
  const [aliasRows, setAliasRows] = useState<{ k: string; v: string }[]>([]);
  const [aliasLoaded, setAliasLoaded] = useState(false);

  async function load() {
    try {
      const r = await api('/api/print/devices');
      const list: Device[] = Array.isArray(r.devices) ? r.devices : [];
      setDevices(list);
      const next: Record<string, Draft> = {};
      for (const d of list) next[keyOf(d)] = draftOf(d);
      setDrafts(next);
    } catch (e: any) {
      toast(e?.message || '加载打印设备失败', 'danger');
    } finally { setLoading(false); }
  }

  async function loadAgentCfgs(resetDrafts = false) {
    try {
      const r = await api('/api/print/agent-configs');
      const list: AgentCfg[] = Array.isArray(r.agents) ? r.agents : [];
      setAgentCfgs(list);
      setCfgDrafts(prev => {
        const next: Record<string, CfgDraft> = resetDrafts ? {} : { ...prev };
        for (const a of list) {
          if (!next[a.agentId]) {
            const base = (a.reported && a.reported.runtime) || (a.stored && a.stored.config) || {};
            next[a.agentId] = draftFromConfig(base);
          }
        }
        return next;
      });
    } catch (e: any) {
      toast(e?.message || '加载代理配置失败', 'danger');
    } finally { setCfgLoaded(true); }
  }

  async function loadAliases() {
    try {
      const r = await api('/api/print/aliases');
      const obj = r.aliases && typeof r.aliases === 'object' ? r.aliases : {};
      setAliasRows(Object.entries(obj).map(([k, v]) => ({ k, v: String(v) })));
    } catch (e: any) {
      toast(e?.message || '加载打印机队列名映射失败', 'danger');
    } finally { setAliasLoaded(true); }
  }

  useEffect(() => {
    api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {});
    load();
    loadAgentCfgs();
    loadAliases();
    const onOnline = () => { load(); loadAgentCfgs(); };
    window.addEventListener(AGENT_ONLINE_EVENT, onOnline);
    return () => window.removeEventListener(AGENT_ONLINE_EVENT, onOnline);
  }, []);

  const patch = (k: string, p: Partial<Draft>) => setDrafts(prev => ({ ...prev, [k]: { ...prev[k], ...p } }));

  async function save(d: Device) {
    const k = keyOf(d); const f = drafts[k] || draftOf(d);
    setBusy(k + ':save');
    try {
      await api('/api/print/devices', {
        method: 'POST',
        body: JSON.stringify({
          agentId: d.agentId, printerName: d.printerName, protocol: f.protocol,
          sensor: f.sensor, dpi: f.dpi, darkness: f.darkness, offsetX: f.offsetX, offsetY: f.offsetY, rotation: f.rotation,
        }),
      });
      toast(f.protocol === 'zpl'
        ? '已确认 ZPL 直发。请点「打印校准测试签」并到打印机取纸核对，成功出纸后系统自动标记「已验证」。'
        : f.protocol === 'tspl'
          ? '已确认 TSPL 直发。请点「打印校准测试签」并到打印机取纸核对，成功出纸后系统自动标记「已验证」。'
          : '已设为系统驱动（最安全的方式，任何打印机都可用）。', 'ok');
      await load();
    } catch (e: any) { toast(e?.message || '保存失败', 'danger'); }
    finally { setBusy(''); }
  }

  async function test(d: Device) {
    const k = keyOf(d);
    setBusy(k + ':test');
    try {
      const r = await api('/api/print/devices/test', { method: 'POST', body: JSON.stringify({ agentId: d.agentId, printerName: d.printerName }) });
      toast(r.delivered ? '校准测试签已发送，请到打印机取纸核对；出纸成功后档案会自动标记「已验证」。' : '测试签已入队，等打印代理上线后自动补发。', r.delivered ? 'ok' : 'warn');
      await load();
    } catch (e: any) { toast(e?.message || '测试签发送失败', 'danger'); }
    finally { setBusy(''); }
  }

  // ---- 代理配置编辑 ----
  const patchCfg = (aid: string, fn: (d: CfgDraft) => CfgDraft) =>
    setCfgDrafts(prev => (prev[aid] ? { ...prev, [aid]: fn(prev[aid]) } : prev));
  const patchBt = (aid: string, p: Partial<BtDraft>) =>
    patchCfg(aid, d => ({ ...d, bartender: { ...d.bartender, ...p } }));
  const setTpl = (aid: string, i: number, p: Partial<BtTemplate>) =>
    patchCfg(aid, d => ({ ...d, bartender: { ...d.bartender, templates: d.bartender.templates.map((t, j) => (j === i ? { ...t, ...p } : t)) } }));
  const addTpl = (aid: string) =>
    patchCfg(aid, d => ({ ...d, bartender: { ...d.bartender, templates: [...d.bartender.templates, { name: '', btw: '', printer: '' }] } }));
  const delTpl = (aid: string, i: number) =>
    patchCfg(aid, d => ({ ...d, bartender: { ...d.bartender, templates: d.bartender.templates.filter((_, j) => j !== i) } }));
  const setZplRow = (aid: string, i: number, p: Partial<{ id: string; addr: string }>) =>
    patchCfg(aid, d => ({ ...d, zplRows: d.zplRows.map((r, j) => (j === i ? { ...r, ...p } : r)) }));
  const addZplRow = (aid: string) =>
    patchCfg(aid, d => ({ ...d, zplRows: [...d.zplRows, { id: '', addr: '' }] }));
  const delZplRow = (aid: string, i: number) =>
    patchCfg(aid, d => ({ ...d, zplRows: d.zplRows.filter((_, j) => j !== i) }));

  const printersOf = (aid: string) => devices.filter(d => d.agentId === aid).map(d => d.printerName);
  const dlId = (aid: string) => 'dl-' + aid.replace(/[^\w-]/g, '_');

  const agentBase = (aid: string) => `/api/print/agent-configs/${encodeURIComponent(aid)}`;

  async function validateCfg(a: AgentCfg) {
    const key = `cfg:${a.agentId}:validate`;
    setBusy(key);
    try {
      const cfg = configFromDraft(cfgDrafts[a.agentId]);
      const r = await api(agentBase(a.agentId) + '/validate', { method: 'POST', body: JSON.stringify({ config: cfg }) });
      setChecks(prev => ({ ...prev, [a.agentId]: r }));
      if (r.online === false) toast(r.message || '代理离线，无法在线检测', 'warn');
      else if (r.ok) toast('检测通过：代理本机能找到这些文件，可以保存。', 'ok');
      else toast(`检测未通过：${(r.errors || []).length} 项需要修正`, 'danger');
    } catch (e: any) {
      toast(e?.message || '检测失败', 'danger');
    } finally { setBusy(''); }
  }

  async function saveCfg(a: AgentCfg) {
    const key = `cfg:${a.agentId}:save`;
    setBusy(key);
    try {
      const cfg = configFromDraft(cfgDrafts[a.agentId]);
      const r = await api(agentBase(a.agentId) + '/save', { method: 'POST', body: JSON.stringify({ config: cfg }) });
      toast(r.delivered
        ? `已保存 v${r.version} 并下发给代理，状态栏会显示它的确认结果。`
        : `已保存 v${r.version}（${PUSH_REASON[r.reason] || r.reason || '未下发'}）。`,
        r.delivered ? 'ok' : 'warn');
      setChecks(prev => { const n = { ...prev }; delete n[a.agentId]; return n; });
      await loadAgentCfgs(true);
    } catch (e: any) { toast(e?.message || '保存失败', 'danger'); }
    finally { setBusy(''); }
  }

  async function importFromAgent(a: AgentCfg) {
    if (!window.confirm('把该代理「当前正在使用」的配置（含本机 agent.json 里的内容）保存为网页配置？保存后网页即可修改并下发。')) return;
    const key = `cfg:${a.agentId}:import`;
    setBusy(key);
    try {
      const r = await api(agentBase(a.agentId) + '/import', { method: 'POST', body: JSON.stringify({}) });
      toast(`已从代理导入为 v${r.version}${r.delivered ? ' 并下发确认' : ''}。`, 'ok');
      await loadAgentCfgs(true);
    } catch (e: any) { toast(e?.message || '导入失败', 'danger'); }
    finally { setBusy(''); }
  }

  async function useLocal(a: AgentCfg) {
    if (!window.confirm('恢复后该代理改用本机 agent.json 的配置，网页配置停止下发（历史版本仍保留，可随时再启用）。确定？')) return;
    const key = `cfg:${a.agentId}:local`;
    setBusy(key);
    try {
      await api(agentBase(a.agentId) + '/use-local', { method: 'POST', body: JSON.stringify({}) });
      toast('已切回本地配置。', 'ok');
      await loadAgentCfgs(true);
    } catch (e: any) { toast(e?.message || '操作失败', 'danger'); }
    finally { setBusy(''); }
  }

  async function rollback(a: AgentCfg) {
    const v = Number(rbSel[a.agentId] || 0);
    if (!v) return;
    const key = `cfg:${a.agentId}:rollback`;
    setBusy(key);
    try {
      const r = await api(agentBase(a.agentId) + '/rollback', { method: 'POST', body: JSON.stringify({ version: v }) });
      toast(`已回滚：用 v${v} 的内容生成新版本 v${r.version}${r.delivered ? ' 并下发' : ''}。`, 'ok');
      setRbSel(prev => ({ ...prev, [a.agentId]: '' }));
      await loadAgentCfgs(true);
    } catch (e: any) { toast(e?.message || '回滚失败', 'danger'); }
    finally { setBusy(''); }
  }

  async function saveAliases() {
    const aliases: Record<string, string> = {};
    for (const r of aliasRows) {
      const k = r.k.trim();
      if (!k) continue;
      if (!r.v.trim()) { toast(`映射「${k}」缺少本地队列名`, 'danger'); return; }
      aliases[k] = r.v.trim();
    }
    setBusy('aliases');
    try {
      await api('/api/print/aliases', { method: 'PUT', body: JSON.stringify({ aliases }) });
      toast('打印机队列名映射已保存，下一张打印任务即按新映射派发。', 'ok');
      await loadAliases();
    } catch (e: any) { toast(e?.message || '保存映射失败', 'danger'); }
    finally { setBusy(''); }
  }

  const deviceAgents = Array.from(new Set(devices.map(d => d.agentId)));
  const hasBrady = devices.some(d => d.family === 'brady');

  /* ---------------- 页签一：打印机校准（原内容不变） ---------------- */
  const calibration = (
    <>
      <div className="card card-pad stack-sm">
        <div className="toolbar-row">
          <ShieldCheck size={16} style={{ color: 'var(--ok)' }} />
          <span style={{ fontSize: 'var(--fs-sm)' }}>
            默认全部走「系统驱动」，任何品牌都安全；直发只允许<b>斑马系（ZPL）</b>与 <b>TSC 系（TSPL）</b>，且必须确认协议并打出校准测试签后才启用。
          </span>
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={load} disabled={loading}>
            <RefreshCw size={14} /> 刷新
          </button>
        </div>
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-sm)', color: 'var(--text-dim)' }}>为什么这样限制？了解详情</summary>
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7, marginTop: 6 }}>
            把不匹配的指令发给碳带打印机会让它一直等待后续字节，表现为<b>卡死</b>。因此贝迪（Brady）、办公打印机和未识别品牌的机器禁止直发，只能走系统驱动或 BarTender。
            ZPL/TSPL 直发前请先在本页为对应打印机确认协议，再点「打印校准测试签」，看到实物正常出纸才算完成验证。
          </div>
        </details>
        {!canEdit && <div className="pill warn" style={{ justifySelf: 'start' }}>当前账号只读：确认协议与打印测试签需要管理员或编辑权限</div>}
        {hasBrady && (
          <div className="pill danger" style={{ justifySelf: 'start', display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'normal' }}>
            <AlertTriangle size={14} /> 检测到贝迪（Brady）打印机：它使用自有指令集，本系统禁止对它直发 ZPL/TSPL，请使用系统驱动或 BarTender
          </div>
        )}
      </div>

      {devices.length === 0 && !loading && (
        <EmptyState
          icon={<Printer size={20} />}
          title="还没有发现打印机"
          hint="打印代理上线后会自动上报这台电脑上安装的打印机，这里就能逐台确认协议。代理和本系统不在同一台电脑时，请到接打印机的那台电脑上运行 print-agent\\start-agent.bat。"
        />
      )}

      {deviceAgents.map(aid => {
        const list = devices.filter(d => d.agentId === aid);
        const online = list.some(d => d.online);
        return (
          <SectionCard
            key={aid}
            eyebrow={online ? '代理在线' : '代理离线'}
            title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><ShieldCheck size={16} /> {list[0]?.agentName || aid}</span>}
          >
            <div className="table-scroll" style={{ overflowX: 'auto' }}>
              <table className="table dev-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }} />
                    <th>打印机</th>
                    <th>品牌</th>
                    <th>当前协议</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map(d => {
                    const k = keyOf(d); const f = drafts[k] || draftOf(d);
                    const open = openKey === k;
                    const disabled = !canEdit || busy.startsWith(k + ':');
                    return [
                      <tr
                        key={k}
                        className="dev-row"
                        aria-expanded={open}
                        onClick={() => setOpenKey(open ? '' : k)}
                        title={open ? '收起校准参数' : '展开校准参数与测试签'}
                      >
                        <td><span className="dev-chevron"><ChevronRight size={15} /></span></td>
                        <td>
                          <div className="toolbar-row">
                            <Printer size={15} style={{ color: 'var(--text-mute)' }} />
                            <span className="mono" style={{ fontWeight: 600 }}>{d.printerName}</span>
                            {d.displayName && d.displayName !== d.printerName && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>{d.displayName}</span>}
                            {d.rawTarget && <span className="pill" title="代理端配置的网络直发地址">网络 {d.rawTarget}</span>}
                          </div>
                          {d.description && <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>驱动描述：{d.description}</div>}
                        </td>
                        <td><span className={`pill ${FAMILY_PILL[d.family] || 'warn'}`} title="系统按打印机名称/驱动描述识别的品牌与指令家族">{d.brandLabel}</span></td>
                        <td className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                          {d.protocol === 'zpl' ? 'ZPL 直发' : d.protocol === 'tspl' ? 'TSPL 直发' : '系统驱动'}
                        </td>
                        <td>
                          <div className="badge-group" style={{ gap: 4 }}>
                            <span className={`pill ${online ? 'ok' : 'warn'}`}>{online ? '在线' : '离线'}</span>
                            {isRaw(d) && (d.confirmed
                              ? <span className="pill ok" title={`确认人：${d.confirmedBy || '—'} ${d.confirmedAt || ''}`}>协议已确认</span>
                              : <span className="pill warn">协议未确认</span>)}
                            {d.verified
                              ? <span className="pill ok" title={`测试签出纸时间：${d.verifiedAt || ''}`}>测试签已验证</span>
                              : isRaw(d) && <span className="pill warn">待打测试签</span>}
                          </div>
                        </td>
                      </tr>,
                      open && (
                        <tr key={k + ':cfg'} className="dev-cfg-row">
                          <td colSpan={5}>
                            <div className="dev-cfg" onClick={e => e.stopPropagation()}>
                              <div className="dev-fields">
                                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                                  出纸协议
                                  <select className="select select-sm" value={f.protocol} disabled={disabled}
                                    onChange={e => patch(k, { protocol: e.target.value })}
                                    title="系统驱动：任何品牌都能用，最安全；ZPL 直发：只允许斑马系网络标签机；TSPL 直发：只允许 TSC 系网络标签机。直发都需先确认并打测试签">
                                    <option value="driver">系统驱动（推荐）</option>
                                    <option value="zpl" disabled={d.family !== 'zpl' || !d.rawTarget}>
                                      ZPL 直发{d.family === 'zpl' && d.rawTarget ? '' : '（此机不可用）'}
                                    </option>
                                    <option value="tspl" disabled={d.family !== 'tspl' || !d.rawTarget}>
                                      TSPL 直发{d.family === 'tspl' && d.rawTarget ? '' : '（此机不可用）'}
                                    </option>
                                  </select>
                                </label>
                                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                                  介质类型
                                  <select className="select select-sm" value={f.sensor} disabled={disabled} onChange={e => patch(k, { sensor: e.target.value })}
                                    title="标签纸背面有黑条的选「黑标」；连续纸（无间隙）选「连续纸」；普通间隙标签纸保持「间隙纸」">
                                    <option value="gap">间隙纸（标签之间有缝）</option>
                                    <option value="blackmark">黑标纸（背面有黑条）</option>
                                    <option value="continuous">连续纸（无间隙）</option>
                                  </select>
                                </label>
                                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                                  分辨率 DPI
                                  <select className="select select-sm" value={f.dpi} disabled={disabled} onChange={e => patch(k, { dpi: Number(e.target.value) })}
                                    title="必须与打印机硬件一致（标签机铭牌上有：203/300/600dpi）。填错会导致标签内容按错误比例缩放">
                                    <option value={203}>203 dpi</option>
                                    <option value={300}>300 dpi</option>
                                    <option value={600}>600 dpi</option>
                                  </select>
                                </label>
                                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                                  打印浓度
                                  <input className="input input-sm" type="number" min={0} max={30} value={f.darkness} disabled={disabled}
                                    onChange={e => patch(k, { darkness: Number(e.target.value) })}
                                    title="0–30。颜色太淡调大，碳带粘连/糊字调小；测试签上会印出当前值" />
                                </label>
                                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                                  水平偏移 mm
                                  <input className="input input-sm" type="number" min={-10} max={10} step={0.5} value={f.offsetX} disabled={disabled}
                                    onChange={e => patch(k, { offsetX: Number(e.target.value) })}
                                    title="内容整体左右移动。打印偏左就填正数，偏右填负数；范围 -10～10mm" />
                                </label>
                                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                                  垂直偏移 mm
                                  <input className="input input-sm" type="number" min={-10} max={10} step={0.5} value={f.offsetY} disabled={disabled}
                                    onChange={e => patch(k, { offsetY: Number(e.target.value) })}
                                    title="内容整体上下移动。打印偏下就填正数，偏上填负数；范围 -10～10mm" />
                                </label>
                                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                                  旋转
                                  <select className="select select-sm" value={f.rotation} disabled={disabled} onChange={e => patch(k, { rotation: Number(e.target.value) })}
                                    title="标签内容整体顺时针旋转。只有方向和你的标签纸不一致时才需要改；转 90°/270° 时整张标签的宽高会互换（以校准测试签的实际效果为准）">
                                    <option value={0}>0°</option>
                                    <option value={90}>90°</option>
                                    <option value={180}>180°</option>
                                    <option value={270}>270°</option>
                                  </select>
                                </label>
                              </div>

                              {!d.canRaw && d.rawReason && (
                                <div className="pill warn" style={{ justifySelf: 'start', display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'normal' }}>
                                  <AlertTriangle size={13} /> {d.rawReason}
                                </div>
                              )}

                              <div className="dev-actions">
                                <button className="btn btn-primary btn-sm" disabled={disabled} onClick={() => save(d)}>
                                  {busy === k + ':save' ? '保存中…' : '保存设置'}
                                </button>
                                {isRaw(d) && d.confirmed && (
                                  <button className="btn btn-ghost btn-sm" disabled={disabled || !d.online} onClick={() => test(d)}
                                    title={d.online ? '打印一张安全校准签；看到实物正常出纸后才算验证通过' : '代理离线，无法出测试签'}>
                                    {busy === k + ':test' ? '发送中…' : '打印校准测试签'}
                                  </button>
                                )}
                                {isRaw(d) && !d.verified && (
                                  <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
                                    提示：测试签只需打一次；换了标签纸或调整浓度/偏移后建议再打一次
                                  </span>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      ),
                    ];
                  })}
                </tbody>
              </table>
            </div>
          </SectionCard>
        );
      })}
    </>
  );

  /* ---------------- 页签二：代理配置（v1.30.0） ---------------- */
  const agentConfig = (
    <>
      <div className="card card-pad stack-sm">
        <div className="toolbar-row">
          <Cable size={16} style={{ color: 'var(--accent)' }} />
          <span style={{ fontSize: 'var(--fs-sm)' }}>
            在这里直接改每台打印电脑的 <b>BarTender 模板</b> 与 <b>ZPL/TSPL 网络地址</b>，保存后立即生效，<b>不用再去改 agent.json、也不用重启代理</b>。
          </span>
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => loadAgentCfgs()} disabled={!cfgLoaded}>
            <RefreshCw size={14} /> 刷新
          </button>
        </div>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
          安全说明：网页保存的配置会先在该代理电脑上逐项核对（程序路径、模板文件是否真的存在），
          任何一项不对就整份拒绝，代理保持原来的配置继续打印——不会出现半套配置把打印机卡住的情况。
          旧的打印代理版本不支持远程配置，升级程序后即可使用。
        </div>
        {!isAdmin && <div className="pill warn" style={{ justifySelf: 'start' }}>当前账号只读：远程配置涉及程序路径，仅管理员可修改</div>}
      </div>

      {!cfgLoaded && <SkeletonLines rows={3} />}
      {cfgLoaded && agentCfgs.length === 0 && (
        <EmptyState
          icon={<Cable size={20} />}
          title="还没有打印代理上报配置"
          hint="到接打印机的那台电脑上启动 print-agent（双击 start-agent.bat），它会自动连上这里并出现在列表中；之后就能在网页里配置 BarTender 和网络直发地址。"
        />
      )}

      {agentCfgs.map(a => {
        const tooOld = (a.configApi ?? 1) < 2;
        const remoteOff = a.remoteAllowed === false;
        const editable = isAdmin && !tooOld && !remoteOff;
        const busyAgent = busy.startsWith(`cfg:${a.agentId}:`);
        const d = cfgDrafts[a.agentId] || draftFromConfig({});
        const bt = d.bartender;
        const chk = checks[a.agentId];
        const st = a.stored;
        const pendingApply = !!st && st.source === 'server' && st.version > st.appliedVersion;
        const printers = printersOf(a.agentId);
        return (
          <SectionCard
            key={a.agentId}
            eyebrow={a.online ? '代理在线' : '代理离线'}
            title={
              <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Cable size={16} /> {a.name || a.agentId}
                <span className="muted mono" style={{ fontSize: 'var(--fs-xs)', fontWeight: 400 }}>{a.agentId}</span>
              </span>
            }
            actions={
              <div className="toolbar-row" style={{ gap: 6 }}>
                <span className={`pill ${a.online ? 'ok' : 'warn'}`}>{a.online ? '在线' : '离线'}</span>
                {tooOld && <span className="pill danger" title="该代理程序是旧版本，只能读本地 agent.json">旧版代理</span>}
                {remoteOff && <span className="pill danger" title="这台电脑的 agent.json 里 allowRemoteConfig=false">本机禁用远程</span>}
                {st && <span className={`pill ${st.source === 'server' ? 'ok' : ''}`} title={st.source === 'server' ? '配置以网页保存的为准' : '配置以该电脑的 agent.json 为准'}>{st.source === 'server' ? '网页配置' : '本地文件'}</span>}
              </div>
            }
          >
            <div className="stack-sm">
              {/* 状态条 */}
              <div className="toolbar-row" style={{ fontSize: 'var(--fs-sm)', rowGap: 6 }}>
                {st ? (
                  <>
                    <span className="muted">配置版本 <b className="mono">v{st.version}</b></span>
                    <span className={`pill ${pendingApply ? 'warn' : 'ok'}`} title={pendingApply ? '代理还没确认应用；在线时会自动应用，离线则等它上线' : '代理已确认按这个版本工作'}>
                      {pendingApply ? `待代理确认 v${st.version}` : `已生效 v${st.appliedVersion}`}
                    </span>
                    {st.ackAt && <span className="muted">最后确认 {st.ackAt}</span>}
                    {st.updatedBy && <span className="muted">修改人 {st.updatedBy}</span>}
                  </>
                ) : <span className="muted">尚无配置记录（保存一次后这里会显示版本与生效状态）</span>}
              </div>
              {st?.ackError && (
                <div className="pill danger" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'normal', maxWidth: '100%' }}>
                  <AlertTriangle size={13} /> 代理拒绝应用 v{st.version}，仍按旧配置打印。原因：{st.ackError}
                </div>
              )}
              {tooOld && (
                <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                  这台电脑上的打印代理还是旧版本（只支持本地 agent.json）。请到那台电脑替换为新版 print-agent 后重启，本页即可远程配置。
                </div>
              )}
              {remoteOff && (
                <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                  这台电脑在 agent.json 里设置了 <span className="mono">allowRemoteConfig: false</span>，按它的要求拒绝一切远程配置，本页只读。
                </div>
              )}

              {/* BarTender 通道 */}
              <div className="label" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 'var(--sp-2)' }}>
                <Printer size={14} /> BarTender 通道（用来打需要 .btw 模板的精美标签）
              </div>
              <div className="dev-fields">
                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                  是否启用
                  <select className="select select-sm" value={bt.enabled ? 'on' : 'off'} disabled={!editable}
                    onChange={e => patchBt(a.agentId, { enabled: e.target.value === 'on' })}
                    title="启用后，打印中心的任务可以选择 BarTender 模板出纸。没装 BarTender 的电脑保持「关闭」。">
                    <option value="off">关闭（不用 BarTender）</option>
                    <option value="on">启用</option>
                  </select>
                </label>
                <label className="field" style={{ fontSize: 'var(--fs-sm)', gridColumn: 'span 2' }}>
                  BarTender 程序路径
                  <input className="input input-sm mono" value={bt.exe} disabled={!editable}
                    onChange={e => patchBt(a.agentId, { exe: e.target.value })}
                    placeholder="C:\\Program Files\\Seagull\\BarTender Suite\\BarTender.exe"
                    title="BarTender.exe 的完整路径。只允许 Program Files 下的程序（防止被利用执行其它程序）；装在别处需在该电脑 agent.json 的 allowedExeDirs 里加目录。" />
                </label>
                <label className="field" style={{ fontSize: 'var(--fs-sm)' }}>
                  数据目录（可留空）
                  <input className="input input-sm mono" value={bt.dataDir} disabled={!editable}
                    onChange={e => patchBt(a.agentId, { dataDir: e.target.value })}
                    placeholder="留空 = 系统临时目录"
                    title="BarTender 读取 CSV 数据文件的中间目录。留空即可；目录必须在这台电脑上可写。" />
                </label>
              </div>

              {/* 模板表格 */}
              <div className="toolbar-row" style={{ marginTop: 'var(--sp-2)' }}>
                <span className="label">模板清单（打印时按「名称」选择模板）</span>
                <button className="btn btn-ghost btn-sm" disabled={!editable} onClick={() => addTpl(a.agentId)} style={{ marginLeft: 'auto' }}>+ 添加模板</button>
              </div>
              {bt.templates.length === 0 && (
                <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>还没有模板。点「添加模板」，填上模板名称和该电脑上的 .btw 文件完整路径。</div>
              )}
              {bt.templates.length > 0 && (
                <div className="table-scroll" style={{ overflowX: 'auto' }}>
                  <table className="table">
                    <thead>
                      <tr>
                        <th style={{ minWidth: 140 }}>模板名称</th>
                        <th style={{ minWidth: 220 }}>.btw 模板文件（完整路径）</th>
                        <th style={{ minWidth: 160 }}>绑定打印机（可留空）</th>
                        <th style={{ width: 40 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {bt.templates.map((t, i) => (
                        <tr key={i}>
                          <td><input className="input input-sm" value={t.name} disabled={!editable} onChange={e => setTpl(a.agentId, i, { name: e.target.value })} title="打印任务里看到的名字，必须唯一。如「冻存管标签 3.6×0.95」" /></td>
                          <td><input className="input input-sm mono" value={t.btw} disabled={!editable} onChange={e => setTpl(a.agentId, i, { btw: e.target.value })} placeholder="D:\\labels\\tube.btw" title="该电脑上 BarTender 模板文件的完整路径，必须以 .btw 结尾；保存时会在那台电脑上核对它真的存在。" /></td>
                          <td><input className="input input-sm" value={t.printer} disabled={!editable} list={dlId(a.agentId)} onChange={e => setTpl(a.agentId, i, { printer: e.target.value })} placeholder="留空 = 用模板里设置的打印机" title="指定这张模板固定用哪台打印机；留空则用 .btw 模板里自带的打印机设置。" /></td>
                          <td className="ta-r"><button className="btn btn-ghost btn-sm" disabled={!editable} onClick={() => delTpl(a.agentId, i)} title="删除这个模板">✕</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <datalist id={dlId(a.agentId)}>
                {printers.map(p => <option key={p} value={p} />)}
              </datalist>

              <details>
                <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-sm)', color: 'var(--text-dim)' }}>高级：BarTender 命令行参数（一般不用改）</summary>
                <div className="stack-sm" style={{ marginTop: 6 }}>
                  <textarea className="input mono" rows={3} value={bt.argsText} disabled={!editable}
                    onChange={e => patchBt(a.agentId, { argsText: e.target.value })}
                    placeholder={'/F={template}\n/D={csv}\n/P'} />
                  <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.6 }}>
                    每行一个参数。占位符 <span className="mono">{'{template}'}</span> 会替换成模板路径、<span className="mono">{'{csv}'}</span> 替换成数据文件、<span className="mono">{'{printer}'}</span> 替换成打印机名。
                    留空则用默认参数。注意：BarTender Starter 版不支持命令行打印，Automation 版才支持。
                  </div>
                </div>
              </details>

              {/* 网络直发地址 */}
              <div className="label" style={{ marginTop: 'var(--sp-2)' }}>网络直发地址（ZPL/TSPL 打印机的 IP:端口）</div>
              {d.zplRows.length === 0 && (
                <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>还没有直发地址。只有「打印机校准」页里确认过 ZPL/TSPL 协议的打印机才需要在这里填 IP:端口（一般端口 9100）。</div>
              )}
              {d.zplRows.map((r, i) => (
                <div className="toolbar-row" key={i} style={{ gap: 8 }}>
                  <input className="input input-sm" value={r.id} disabled={!editable} list={dlId(a.agentId)}
                    onChange={e => setZplRow(a.agentId, i, { id: e.target.value })}
                    placeholder="打印机ID" style={{ maxWidth: 260 }} title="必须与「打印机校准」页显示的打印机名称完全一致，系统靠它把任务路由到这台网络打印机。" />
                  <span className="muted">→</span>
                  <input className="input input-sm mono" value={r.addr} disabled={!editable}
                    onChange={e => setZplRow(a.agentId, i, { addr: e.target.value })}
                    placeholder="192.168.1.50:9100" style={{ maxWidth: 200 }} title="该打印机在网络上的地址，格式 IP:端口，例如 192.168.1.50:9100。" />
                  <button className="btn btn-ghost btn-sm" disabled={!editable} onClick={() => delZplRow(a.agentId, i)} title="删除这条地址">✕</button>
                </div>
              ))}
              <div>
                <button className="btn btn-ghost btn-sm" disabled={!editable} onClick={() => addZplRow(a.agentId)}>+ 添加地址</button>
              </div>

              {/* 操作按钮 */}
              <div className="dev-actions" style={{ marginTop: 'var(--sp-2)' }}>
                <button className="btn btn-ghost btn-sm" disabled={!editable || !a.online || busyAgent}
                  onClick={() => validateCfg(a)}
                  title={!a.online ? '代理离线，无法在线检测；可以先保存，代理上线后自动校验' : '把这套草稿发给代理电脑，它只检查不应用：路径/文件都存在才算通过'}>
                  <FlaskConical size={14} /> {busy === `cfg:${a.agentId}:validate` ? '检测中…' : '检测配置'}
                </button>
                <button className="btn btn-primary btn-sm" disabled={!editable || busyAgent} onClick={() => saveCfg(a)}
                  title={a.online ? '保存为服务端权威配置并立即下发；代理逐项核对通过才替换，失败保持旧配置继续打印' : '代理离线：先保存，上线后自动应用'}>
                  <Save size={14} /> {busy === `cfg:${a.agentId}:save` ? '保存中…' : '保存并下发'}
                </button>
                <button className="btn btn-ghost btn-sm" disabled={!editable || !a.online || busyAgent}
                  onClick={() => importFromAgent(a)}
                  title={a.online ? '把该代理当前正在使用的配置复制过来作为网页配置的起点' : '代理离线，无法读取它当前的配置'}>
                  <Download size={14} /> 从代理导入
                </button>
                <button className="btn btn-ghost btn-sm" disabled={!editable || busyAgent || !st || st.source === 'local'}
                  onClick={() => useLocal(a)}
                  title="不再用网页配置，让该代理改回读取本机 agent.json（历史版本仍保留）">
                  <Undo2 size={14} /> 恢复本地配置
                </button>
                <span className="toolbar-row" style={{ marginLeft: 'auto', gap: 6 }}>
                  <select className="select select-sm" value={rbSel[a.agentId] || ''} disabled={!editable || busyAgent}
                    onChange={e => setRbSel(prev => ({ ...prev, [a.agentId]: e.target.value }))}
                    title="选一个历史版本，把它复制成新版本重新下发">
                    <option value="">回滚到历史版本…</option>
                    {a.history.map(h => (
                      <option key={h.version} value={h.version}>v{h.version} · {h.saved_by || '—'} · {h.saved_at}</option>
                    ))}
                  </select>
                  <button className="btn btn-ghost btn-sm" disabled={!editable || busyAgent || !rbSel[a.agentId]}
                    onClick={() => rollback(a)}>
                    <RotateCcw size={14} /> 回滚
                  </button>
                </span>
              </div>

              {/* 检测结果 */}
              {chk && (
                <div className="stack-sm">
                  <div className={`pill ${chk.ok ? 'ok' : chk.online === false ? 'warn' : 'danger'}`}
                    style={{ justifySelf: 'start', display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'normal' }}>
                    {chk.ok ? '✔ 检测通过：该电脑上的程序与模板文件都能找到，可以保存。'
                      : chk.online === false ? (chk.message || '代理离线，无法在线检测。')
                        : `✘ 检测未通过：${(chk.errors || []).length} 项需要修正（见下）`}
                  </div>
                  {!!(chk.errors && chk.errors.length) && (
                    <ul className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7, margin: 0, paddingLeft: 18 }}>
                      {chk.errors.map((e, i) => (
                        <li key={i}><b>{fieldLabel(e.field)}</b>：{e.message}</li>
                      ))}
                    </ul>
                  )}
                  {!!(chk.warnings && chk.warnings.length) && (
                    <ul className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7, margin: 0, paddingLeft: 18 }}>
                      {chk.warnings.map((e, i) => (
                        <li key={i}><b>{fieldLabel(e.field)}</b>：{e.message}（提醒，不影响保存）</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </SectionCard>
        );
      })}

      {/* 打印机队列名映射（全局） */}
      <SectionCard
        eyebrow="可选"
        title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><Link2 size={16} /> 打印机队列名映射</span>}
        actions={isAdmin && (
          <button className="btn btn-primary btn-sm" disabled={busy === 'aliases' || !aliasLoaded} onClick={saveAliases}>
            {busy === 'aliases' ? '保存中…' : '保存映射'}
          </button>
        )}
      >
        <div className="stack-sm">
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
            当某台打印电脑上装的打印机名称和系统里的不一样时，在这里建一条映射：任务仍按系统里的名字派发，代理在它那台电脑上改用你填的队列名打印。
            键可以写成 <span className="mono">代理ID::打印机名</span>（只对那台电脑生效，优先），也可以只写 <span className="mono">打印机名</span>（所有电脑兜底）。
            例如 <span className="mono">agent-A::Zebra1 → HP-Office</span> 表示：派给 agent-A 的 Zebra1，实际用本机名为 HP-Office 的队列打印。
          </div>
          {!aliasLoaded && <SkeletonLines rows={2} />}
          {aliasLoaded && aliasRows.length === 0 && (
            <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>还没有映射（大多数情况不需要）。名称一致时留空即可。</div>
          )}
          {aliasRows.map((r, i) => (
            <div className="toolbar-row" key={i} style={{ gap: 8 }}>
              <input className="input input-sm mono" value={r.k} disabled={!isAdmin}
                onChange={e => setAliasRows(prev => prev.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))}
                placeholder="agent-A::Zebra1 或 Zebra1" style={{ maxWidth: 320 }}
                title="左边是系统里的打印机名（可加「代理ID::」前缀只对单台电脑生效）" />
              <span className="muted">→</span>
              <input className="input input-sm mono" value={r.v} disabled={!isAdmin}
                onChange={e => setAliasRows(prev => prev.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))}
                placeholder="代理电脑上的打印队列名，如 HP-Office" style={{ maxWidth: 320 }}
                title="右边是那台打印电脑「设备和打印机」里显示的队列名称" />
              <button className="btn btn-ghost btn-sm" disabled={!isAdmin}
                onClick={() => setAliasRows(prev => prev.filter((_, j) => j !== i))} title="删除这条映射">✕</button>
            </div>
          ))}
          {isAdmin && (
            <div>
              <button className="btn btn-ghost btn-sm" disabled={!aliasLoaded}
                onClick={() => setAliasRows(prev => [...prev, { k: '', v: '' }])}>+ 添加映射</button>
            </div>
          )}
        </div>
      </SectionCard>
    </>
  );

  return (
    <div className="stack-lg">
      <Tabs tabs={[['devices', '打印机校准'], ['agents', '代理配置']]} value={tab} onChange={setTab} />
      <div key={tab} className="anim-fade">
        {tab === 'devices' ? calibration : agentConfig}
      </div>
    </div>
  );
}
