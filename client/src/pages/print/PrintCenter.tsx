import { useEffect, useMemo, useRef, useState } from 'react';
import { Printer } from 'lucide-react';
import { api, qs } from '../../api';
import { toast, EmptyState, Modal } from '../../components/ui';
import { AGENT_ONLINE_EVENT } from '../../components/PrintAgentStatus';
import { fmtDateTime } from '../../time';
import { reassignUnconfirmedFromResponse, buildReassignCheckView } from './reprint-view';
import type { ReassignUnconfirmed } from './reprint-view';

type Printer = { id: string; name: string };
type Agent = { agentId: string; name: string; printers?: Printer[]; transports?: string[]; bartenderTemplates?: string[] };
type Template = { id: string; name: string; type?: string; width?: number; height?: number; output_kind?: string };
type Iso = { id: string; isolate_no: string; country?: string; host?: string; isolation_year?: string };
type Kind = 'culture' | 'host' | 'fta_sample' | 'storage_box';
type BoxRow = { id: string; name: string; code: string; domain: string; device: string; level: string; path: string; rows?: number | null; cols?: number | null; totalSlots?: number; occupied?: number };
// 数据源 → 预设模板类型：切数据源时自动挑同类模板，避免拿培养物模板去印冻存盒
const KIND_TPL: Record<string, string> = { culture: 'culture', host: 'host', storage_box: 'box' };
function pickTemplateFor(k: string, list: Template[]): string {
  const want = KIND_TPL[k];
  const hit = want ? list.find(t => t.type === want) : undefined;
  return (hit || list[0])?.id || '';
}
// v1.26.0：「储存位置」盒页右上「打印盒标签」= #/print?kind=storage_box&box_ids=<盒id,...>，
// 进打印中心后自动切到冻存盒数据源并勾好这盒；一次性预填，之后用户手动改选不受影响。
function readPrintPrefill(): { kind: Kind; boxIds: string[] } {
  const h = window.location.hash || '';
  const qi = h.indexOf('?');
  if (qi < 0) return { kind: 'culture', boxIds: [] };
  const sp = new URLSearchParams(h.slice(qi + 1));
  const k = sp.get('kind') || '';
  const kind = (['culture', 'host', 'fta_sample', 'storage_box'].includes(k) ? k : 'culture') as Kind;
  const boxIds = (sp.get('box_ids') || '').split(',').map(s => s.trim()).filter(Boolean);
  return { kind, boxIds };
}
type Job = {
  id: string; status: string; template_id?: string; printer_name?: string; agent_id?: string;
  transport?: string; dispatched?: number; dispatched_at?: string | null; stale_queued?: boolean;
  unconfirmed_dispatch?: number | boolean; last_dispatched_at?: string | null;
  last_dispatched_agent_id?: string | null; last_dispatched_attempt?: number | null;
  unconfirmed_agent_id?: string | null; unconfirmed_attempt?: number | null;
  items_json?: string; created_at?: string; completed_at?: string; error?: string | null;
};

const jobCount = (j: Job): number => {
  try { const a = JSON.parse(j.items_json || '[]'); return Array.isArray(a) ? a.length : 0; } catch { return 0; }
};

const STATUS_META: Record<string, { label: string; tone?: string }> = {
  pending: { label: '待派发' },
  queued: { label: '已排队', tone: 'info' },
  completed: { label: '完成', tone: 'ok' },
  error: { label: '错误', tone: 'danger' },
  cancelled: { label: '已取消' },
};
const CANCELABLE = new Set(['pending', 'queued', 'error']);
const QUEUE_PREVIEW = 8; // 队列默认只展示最近 N 条，避免历史任务把页面撑得很长
const NO_AGENT_HINT = '未检测到在线打印代理：任务会排队，代理上线后自动补发。代理和本系统在同一台电脑时，点页头右上角「一键启动打印代理」；打印机接在另一台电脑时，请到那台电脑上运行 print-agent\\start-agent.bat。';
const AGENT_HINT = '运行在“接着打印机的电脑”上的小工具；决定能不能真的出纸。';
type Transport = 'driver' | 'zpl' | 'tspl' | 'bartender';
const TRANSPORT_LABEL: Record<string, string> = { driver: '系统驱动', zpl: 'ZPL', tspl: 'TSPL', bartender: 'BarTender' };

function StatusPill({ status, error, stale }: { status: string; error?: string | null; stale?: boolean }) {
  if (stale && status === 'queued') {
    return <span className="pill warn" title="已派发超过 2 分钟未收到代理回执（可能代理掉线）：请核对打印机实物后点「已出纸」或「补打」">待核对</span>;
  }
  const m = STATUS_META[status] || { label: status };
  return <span className={`pill ${m.tone || ''}`} title={error || undefined}>{m.label}</span>;
}

export default function PrintCenter() {
  const prefill = useMemo(readPrintPrefill, []);
  const [kind, setKind] = useState<Kind>(prefill.kind);
  const [isolates, setIsolates] = useState<Iso[]>([]);
  const [samples, setSamples] = useState<any[]>([]);
  const [boxes, setBoxes] = useState<BoxRow[]>([]);
  const [prefillPending, setPrefillPending] = useState(prefill.boxIds.length > 0); // 盒标签入口带来的待勾选清单
  const prefillBoxRef = useRef<BoxRow[]>([]); // 按 id 精确拉到的预填盒，空搜索时保留在清单里
  const [totalCount, setTotalCount] = useState(0);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [templates, setTemplates] = useState<Template[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentId, setAgentId] = useState('');
  const [printerId, setPrinterId] = useState('');
  const [transport, setTransport] = useState<Transport>('driver');
  const [btTemplate, setBtTemplate] = useState(''); // BarTender：选用的代理端 .btw 模板显示名
  const [copies, setCopies] = useState(1);
  const [preview, setPreview] = useState('');
  const [queue, setQueue] = useState<Job[]>([]);
  const [queueAll, setQueueAll] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState('');
  // P1-08：补打默认锁定原打印代理；原代理离线时由操作员明确选择是否改派。
  const [reassignFor, setReassignFor] = useState<Job | null>(null);
  const [reassignTo, setReassignTo] = useState('');
  const [reassignHint, setReassignHint] = useState('');
  // v1.30.3（B2，拍板⑧）：改派前强制确认「上次派发没出纸」。unconfirmedDispatch 为 true 表示
  // 上次派发未收到代理回执（出纸状态未知），弹窗里要如实展示派发时间；无论哪种情况，
  // 勾选确认前「改派并补打」按钮不可用（多一步，防止重复出纸打两遍）。
  const [reassignUnconfirmed, setReassignUnconfirmed] = useState<ReassignUnconfirmed | null>(null);
  const [reassignChecked, setReassignChecked] = useState(false);

  async function loadPrinters() { try { const r = await api('/api/print/printers'); setAgents(r.agents || []); } catch { /* 忽略轮询错误 */ } }
  async function loadJobs() {
    try {
      const r = await api('/api/print/jobs');
      const jobs: Job[] = Array.isArray(r.jobs) ? r.jobs : [];
      jobs.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      setQueue(jobs);
    } catch { /* 忽略轮询错误 */ }
  }

  useEffect(() => {
    (async () => {
      try {
        const t = await api('/api/labels/templates');
        const tpl: Template[] = t.templates || [];
        setTemplates(tpl);
        // 预填入口（如盒页「打印盒标签」）进来时直接选中同类模板（冻存盒 → type=box 预设）
        if (tpl.length) setTemplateId(pickTemplateFor(prefill.kind, tpl));
      } catch (e: any) { toast(e?.message || '加载失败', 'danger'); }
      await Promise.all([loadPrinters(), loadJobs()]);
    })();
    // v1.25.5 资源占用加固：后台标签页（document.hidden）暂停轮询，回到前台立即刷新一次，
    // 避免打印中心长期挂在后台时每 5s/15s 空转请求。
    const iv = setInterval(() => { if (!document.hidden) loadPrinters(); }, 15000);
    const ivJobs = setInterval(() => { if (!document.hidden) loadJobs(); }, 5000);
    const onVisible = () => { if (!document.hidden) { loadPrinters(); loadJobs(); } };
    // 页头状态条一键启动成功后，立即刷新代理与打印机清单
    const onOnline = () => { loadPrinters(); loadJobs(); };
    window.addEventListener(AGENT_ONLINE_EVENT, onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(iv); clearInterval(ivJobs);
      window.removeEventListener(AGENT_ONLINE_EVENT, onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // 服务端防抖检索：全库（466+ 菌株 / 1545+ 样品）均可搜到并勾选打印，不再截断在前 200 条
  useEffect(() => {
    let alive = true;
    const kw = q.trim();
    const t = setTimeout(async () => {
      try {
        if (kind === 'storage_box') {
          // 冻存盒清单（v1.26.0）：路径已由服务端拼好，搜索按盒名/编码/设备路径模糊匹配
          const r = await api('/api/storage/boxes' + qs({ q: kw, limit: 200 }));
          if (!alive) return;
          const base: BoxRow[] = r.rows || [];
          // v1.29.2：盒页预填按 id 拉到、但排在首屏 200 条之外的盒不能被这次刷新挤掉
          if (!kw && prefillBoxRef.current.length) {
            const seen = new Set(base.map(b => b.id));
            base.push(...prefillBoxRef.current.filter(b => !seen.has(b.id)));
          }
          setBoxes(base);
          setTotalCount(r.total ?? base.length);
        } else if (kind === 'fta_sample') {
          const r = await api('/api/fta/samples' + qs({ q: kw, limit: 100 }));
          if (!alive) return;
          setSamples(r.rows || []);
          setTotalCount(r.total ?? (r.rows || []).length);
        } else {
          const r = await api('/api/isolates' + qs({ q: kw, limit: 100 }));
          if (!alive) return;
          setIsolates(r.rows || []);
          setTotalCount(r.total ?? (r.rows || []).length);
        }
      } catch { /* 忽略加载错误 */ }
    }, kw ? 220 : 0);
    return () => { alive = false; clearTimeout(t); };
  }, [kind, q]);
  // 切换数据源时清空已选（菌株 id 与样品/盒 id 不混用）
  useEffect(() => { setSel(new Set()); }, [kind]);
  // 盒页「打印盒标签」预填（v1.29.2）：入口带来的盒可能排在首屏 200 条之外，
  // 直接按 id 精确拉取再合并勾选；确实已不存在的盒给出提示，不再静默放弃。
  // 只做一次，之后用户手动改选不受影响。
  useEffect(() => {
    if (!prefillPending) return;
    if (kind !== 'storage_box' || prefill.boxIds.length === 0) { setPrefillPending(false); return; }
    const want = Array.from(new Set(prefill.boxIds));
    let alive = true;
    (async () => {
      try {
        const r = await api('/api/storage/boxes' + qs({ ids: want.join(','), limit: 500 }));
        if (!alive) return;
        const got: BoxRow[] = r.rows || [];
        prefillBoxRef.current = got;
        if (got.length) {
          setBoxes(prev => {
            const seen = new Set(prev.map(b => b.id));
            return [...prev, ...got.filter(b => !seen.has(b.id))];
          });
        }
        const known = new Set(got.map(b => b.id));
        const hit = want.filter(id => known.has(id));
        if (hit.length) setSel(new Set(hit));
        const lost = want.length - hit.length;
        if (lost > 0) toast(`有 ${lost} 个冻存盒已不存在，未预选`, 'warn');
      } catch (e: any) {
        if (alive) toast(e?.message || '预选冻存盒失败，请手动搜索勾选', 'danger');
      } finally {
        if (alive) setPrefillPending(false);
      }
    })();
    return () => { alive = false; };
  }, [prefillPending, kind, prefill.boxIds]);

  const genoText = (j?: string) => { try { const a = JSON.parse(j || '[]'); return Array.isArray(a) && a.length ? a.join(', ') : '—'; } catch { return '—'; } };

  const filtered = useMemo<any[]>(() => (kind === 'storage_box' ? boxes : kind === 'fta_sample' ? samples : isolates), [kind, isolates, samples, boxes]);

  // 切数据源时自动换到同类模板（冻存盒 → 「冻存盒标签·预设」）；用户之后仍可手动改
  function changeKind(k: Kind) {
    setKind(k);
    const t = pickTemplateFor(k, templates);
    if (t) setTemplateId(t);
  }

  const selectedAgent = agents.find(a => a.agentId === agentId);
  const printers: Printer[] = selectedAgent ? (selectedAgent.printers || []) : agents.flatMap(a => a.printers || []);
  const transports: string[] = selectedAgent
    ? (selectedAgent.transports || ['driver'])
    : Array.from(new Set(agents.flatMap(a => a.transports || ['driver'])));
  const hasAgent = agents.length > 0;

  // BarTender 模板清单：来自所选代理上报的 .btw 名（非本系统 label_template）；无代理选择时取并集。
  const btTemplates: string[] = selectedAgent
    ? (selectedAgent.bartenderTemplates || [])
    : Array.from(new Set(agents.flatMap(a => a.bartenderTemplates || [])));

  // 代理切换/上下线后，若当前打印方式不被所选代理支持则回落 driver（无代理时保持选择：任务排队等补发）
  useEffect(() => {
    if (!hasAgent) return;
    if (!transports.includes(transport)) setTransport(transports.includes('driver') ? 'driver' : ((transports[0] as Transport) ?? 'driver'));
  }, [transports, transport, hasAgent]);

  // 已选 BarTender 模板若不再属于当前代理清单则清空（须重新必选）
  useEffect(() => { if (btTemplate && !btTemplates.includes(btTemplate)) setBtTemplate(''); }, [btTemplates, btTemplate]);

  // 四个渠道：可用性与灰色原因来自所选代理上报的 transports；note 为格内一行短说明，完整说明在 title
  const methodCards: { id: Transport; name: string; note: string; desc: string; enabled: boolean; reason: string; short: string }[] = [
    {
      id: 'driver',
      name: '系统驱动',
      note: '最通用，任何品牌都安全',
      desc: '用打印机驱动静默打印渲染好的标签，激光/喷墨/热敏带驱动的都行，最通用。',
      enabled: !hasAgent || transports.includes('driver'),
      reason: '所选代理不支持驱动打印',
      short: '代理不支持',
    },
    {
      id: 'bartender',
      name: 'BarTender',
      note: '用代理电脑上的 .btw 模板',
      desc: '调用该电脑安装的 BarTender，按你选的 .btw 模板打印（数据以 CSV 全量传入，模板各取所需字段）。',
      enabled: transports.includes('bartender'),
      reason: hasAgent ? '该代理未启用 BarTender（到「打印设备 → 代理配置」页启用，保存即生效）' : '无在线代理，无法调用其 BarTender；可先提交，任务排队等代理上线补发',
      short: hasAgent ? '代理未启用' : '无在线代理',
    },
    {
      id: 'zpl',
      name: 'ZPL 直发',
      note: '斑马系网络标签机',
      desc: '把标签指令直接发到网络标签机（仅限斑马系 ZPL）。需先在代理里配置打印机 IP:端口，并在「打印设备」确认该机协议、打出校准测试签；未确认会被服务端拒绝，避免指令不匹配卡死打印机。',
      enabled: transports.includes('zpl'),
      reason: hasAgent ? '代理未配置网络 ZPL 打印机，或尚未在「打印设备」确认协议' : '无在线代理，无法直连网络打印机；可先提交，任务排队等代理上线补发',
      short: hasAgent ? '代理未配置' : '无在线代理',
    },
    {
      id: 'tspl',
      name: 'TSPL 直发',
      note: 'TSC 系网络标签机',
      desc: '把 TSPL2 指令直接发到网络标签机（仅限 TSC 系：TSC / 佳博 / 芯烨 / 博思得等）。同样需先在代理里配置打印机 IP:端口，并在「打印设备」确认该机为 TSPL 协议、打出校准测试签；未确认会被服务端拒绝，避免指令不匹配卡死打印机。',
      enabled: transports.includes('tspl'),
      reason: hasAgent ? '代理未配置网络直发打印机，或尚未在「打印设备」确认 TSPL 协议' : '无在线代理，无法直连网络打印机；可先提交，任务排队等代理上线补发',
      short: hasAgent ? '代理未配置' : '无在线代理',
    },
  ];

  // 代理切换后，若已选打印机不属于该代理则清空
  useEffect(() => { if (printerId && !printers.some(p => p.id === printerId)) setPrinterId(''); }, [printers, printerId]);

  function toggle(id: string) {
    setSel(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }
  const allVisibleSelected = filtered.length > 0 && filtered.every(x => sel.has(x.id));
  function toggleAll() {
    setSel(prev => {
      const n = new Set(prev);
      if (allVisibleSelected) filtered.forEach(x => n.delete(x.id));
      else filtered.forEach(x => n.add(x.id));
      return n;
    });
  }

  const ids = Array.from(sel);
  const needBt = transport === 'bartender';
  const ready = ids.length >= 1 && !!templateId && (!needBt || !!btTemplate);

  async function doPreview() {
    if (!ready) { toast('请至少选择 1 条记录并选择模板', 'warn'); return; }
    setBusy(true);
    try {
      const path = `/api/labels/preview?template=${encodeURIComponent(templateId)}&kind=${encodeURIComponent(kind)}&ids=${encodeURIComponent(ids.join(','))}`;
      const r = await api(path);
      setPreview(r.labelsHtml || '');
      toast(`已生成预览（${r.count ?? ids.length} 张）`, 'info');
    } catch (e: any) { toast(e?.message || '预览失败', 'danger'); }
    finally { setBusy(false); }
  }

  async function doPrint() {
    if (!ready) { toast('请至少选择 1 条记录并选择模板', 'warn'); return; }
    setBusy(true);
    try {
      const r = await api('/api/print', {
        method: 'POST',
        body: JSON.stringify({ templateId, kind, ids, agentId, printerId, transport, copies, bartenderTemplate: needBt ? btTemplate : undefined }),
      });
      const count = r.count ?? ids.length;
      toast(r.delivered ? `已发送至打印代理（${count} 张）` : `已入队（${count} 张，等待代理领取）`, r.delivered ? 'ok' : 'warn');
      await loadJobs();
    } catch (e: any) { toast(e?.message || '打印失败', 'danger'); }
    finally { setBusy(false); }
  }

  async function cancelJob(id: string) {
    setCancelling(id);
    try {
      await api(`/api/print/${id}/cancel`, { method: 'POST' });
      toast('已取消该打印任务', 'ok');
    } catch (e: any) { toast(e?.message || '取消失败', 'danger'); }
    finally { setCancelling(''); }
    await loadJobs();
  }

  // P1-08：补打默认只回原打印代理。原代理离线时服务端返回 needs_reassign（任务仍锁定原代理、留在队列），
  // 这里弹窗让操作员明确决定是否改派到另一台在线代理；改派动作会记入服务端审计。
  async function reprintJob(id: string, targetAgentId?: string) {
    setCancelling(id);
    try {
      const r = await api(`/api/print/${id}/reprint`, {
        method: 'POST',
        ...(targetAgentId ? { body: JSON.stringify({ agentId: targetAgentId }) } : {}),
      });
      if (r.delivered) {
        toast(r.message || '已重新派发至打印代理', 'ok');
      } else if (r.needs_reassign) {
        setReassignFor(queue.find(j => j.id === id) || null);
        setReassignTo('');
        setReassignHint(r.message || '原打印代理不在线，任务仍在原代理队列中等待补发。');
        // v1.30.3（B2，拍板⑧）：带出「上次派发未回执」信息并重置强制确认勾选。
        // v1.30.10（D3）：独立带出上次未确认派发工位/时间/编号，绝不拿当前排队归属冒充。
        setReassignUnconfirmed(reassignUnconfirmedFromResponse(r));
        setReassignChecked(false);
        toast(r.message || '原打印代理不在线，请确认是否改派', 'warn');
      } else {
        toast(r.message || '已重新入队，等待打印代理上线', 'warn');
      }
    } catch (e: any) { toast(e?.message || '补打失败', 'danger'); }
    finally { setCancelling(''); }
    await loadJobs();
  }

  async function confirmReassign() {
    if (!reassignFor || !reassignTo || !reassignChecked) return; // v1.30.3（B2）：未勾选确认不放行
    const id = reassignFor.id;
    setReassignFor(null);
    setReassignChecked(false);
    setReassignUnconfirmed(null);
    await reprintJob(id, reassignTo);
  }

  async function confirmJob(id: string) {
    setCancelling(id);
    try {
      await api(`/api/print/${id}/confirm-completed`, { method: 'POST' });
      toast('已人工确认出纸完成', 'ok');
    } catch (e: any) { toast(e?.message || '操作失败', 'danger'); }
    finally { setCancelling(''); }
    await loadJobs();
  }

  const tplName = (id?: string) => templates.find(t => t.id === id)?.name || id || '—';
  const agentName = (id?: string) => (id ? agents.find(a => a.agentId === id)?.name || '' : '');
  const reassignCheck = buildReassignCheckView({
    queueAgentId: reassignFor?.agent_id || null,
    printerName: reassignFor?.printer_name || null,
    unconfirmed: reassignUnconfirmed,
  }, agentName, fmtDateTime);

  return (
    <div className="print-layout">
      {/* 主区：选择记录 + 打印队列 */}
      <div className="stack-md" style={{ minWidth: 0 }}>
        <div className="card" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div className="toolbar-row" style={{ padding: 'var(--sp-3) var(--sp-4)', borderBottom: '1px solid var(--border)' }}>
            <div className="seg" role="tablist" aria-label="数据源">
              <button className={kind === 'culture' ? 'on' : ''} onClick={() => changeKind('culture')}>菌株·培养物</button>
              <button className={kind === 'host' ? 'on' : ''} onClick={() => changeKind('host')}>菌株·寄主接种</button>
              <button className={kind === 'fta_sample' ? 'on' : ''} onClick={() => changeKind('fta_sample')}>FTA 样品</button>
              <button className={kind === 'storage_box' ? 'on' : ''} onClick={() => changeKind('storage_box')} title="给冻存盒打印盒标签：盒名 + 储存路径 + 条码">冻存盒</button>
            </div>
            <input className="input input-sm" style={{ flex: '1 1 160px', width: 'auto' }}
              placeholder={kind === 'storage_box' ? '搜索 盒名/编码/设备' : '搜索 编号/地区/寄主'}
              value={q} onChange={e => setQ(e.target.value)} />
            <button className="btn btn-ghost btn-sm" onClick={toggleAll}>{allVisibleSelected ? '取消全选' : '全选'}</button>
          </div>
          <div className="pick-list">
            {filtered.map((rec: any) => (
              <label key={rec.id} className="pick-row" data-sel={sel.has(rec.id) ? '1' : '0'}>
                <input type="checkbox" checked={sel.has(rec.id)} onChange={() => toggle(rec.id)} />
                <span className="mono" style={{ fontWeight: 600 }}>{kind === 'fta_sample' ? rec.sample_no : kind === 'storage_box' ? (rec.name || rec.code || rec.id) : rec.isolate_no}</span>
                {kind === 'storage_box' && rec.code && rec.code !== rec.name && (
                  <span className="muted mono" style={{ fontSize: 'var(--fs-xs)', whiteSpace: 'nowrap' }}>{rec.code}</span>
                )}
                <span className="pick-meta">
                  {kind === 'storage_box'
                    ? `${rec.path || '未定位'}${typeof rec.totalSlots === 'number' && rec.totalSlots ? ` · ${rec.occupied ?? 0}/${rec.totalSlots} 孔` : ''}`
                    : kind === 'fta_sample'
                      ? `${rec.country || '—'} · ${genoText(rec.genotype_json)} · ${rec.result_status || '—'}`
                      : `${rec.country || '—'}${rec.isolation_year ? ` · ${rec.isolation_year}` : ''}`}
                </span>
              </label>
            ))}
            {filtered.length === 0 && <EmptyState icon={<Printer size={20} />} title="没有匹配记录" hint={kind === 'storage_box' ? '调整搜索词，或先到「储存位置」建设备和冻存盒' : kind === 'fta_sample' ? '调整搜索词或先在样品库录入/回收样品' : '调整搜索词或先录入菌株'} />}
          </div>
          <div className="muted" style={{ padding: '10px var(--sp-4)', fontSize: 'var(--fs-sm)', borderTop: '1px solid var(--border)' }}>
            已选 {ids.length} / 当前显示 {filtered.length} 条{totalCount > filtered.length ? `（共匹配 ${totalCount} 条，请细化搜索词）` : ''}
          </div>
        </div>

        <div className="card" style={{ overflow: 'hidden' }}>
          <div className="toolbar-row" style={{ padding: 'var(--sp-4) var(--sp-5) var(--sp-2)' }}>
            <span className="label">打印队列 / 状态（{queue.length}）</span>
            {queue.length > QUEUE_PREVIEW && (
              <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setQueueAll(v => !v)}>
                {queueAll ? `只看最近 ${QUEUE_PREVIEW} 条` : `查看全部 ${queue.length} 条`}
              </button>
            )}
          </div>
          {queue.length === 0 ? (
            <div className="muted" style={{ padding: '0 var(--sp-5) var(--sp-5)', fontSize: 'var(--fs-sm)' }}>
              {hasAgent ? '暂无打印任务 — 提交打印后会在此显示状态。' : NO_AGENT_HINT}
            </div>
          ) : (
            <div className="table-scroll" style={{ overflowX: 'auto', ...(queueAll ? { maxHeight: '48vh', overflowY: 'auto' as const } : {}) }}>
              <table className="table">
                <thead><tr><th className="num">时间</th><th>模板</th><th className="num">数量</th><th>目标</th><th>方式</th><th>状态</th><th className="ta-r">操作</th></tr></thead>
                <tbody>
                  {(queueAll ? queue : queue.slice(0, QUEUE_PREVIEW)).map(j => (
                    <tr key={j.id}>
                      <td className="num" style={{ fontSize: 'var(--fs-sm)' }}>{fmtDateTime(j.created_at)}</td>
                      <td className="muted">{tplName(j.template_id)}</td>
                      <td className="num">{jobCount(j)}</td>
                      <td className="muted" title={j.agent_id ? `打印代理 ID：${j.agent_id}` : undefined}>{j.printer_name || '默认'}{j.agent_id ? ` · ${agentName(j.agent_id) || '原代理离线'}` : ''}</td>
                      <td className="muted">{TRANSPORT_LABEL[j.transport || 'driver'] || j.transport}</td>
                      <td><StatusPill status={j.status} error={j.error} stale={j.stale_queued} /></td>
                      <td>
                        {CANCELABLE.has(j.status) ? (
                          <div className="badge-group" style={{ justifyContent: 'flex-end', gap: 4 }}>
                            {(j.stale_queued || j.status === 'error' || j.status === 'pending') && (
                              <button className="btn btn-ghost btn-sm" disabled={cancelling === j.id} onClick={() => reprintJob(j.id)} title="确认打印机未出纸后重新派发：默认只回原打印代理，原代理不在线时由你决定是否改派">补打</button>
                            )}
                            {j.stale_queued && (
                              <button className="btn btn-ghost btn-sm" disabled={cancelling === j.id} onClick={() => confirmJob(j.id)} title="确认标签已出纸，手动标记为完成">已出纸</button>
                            )}
                            <button className="btn btn-ghost btn-sm" disabled={cancelling === j.id} onClick={() => cancelJob(j.id)}>{cancelling === j.id ? '处理中…' : '取消'}</button>
                          </div>
                        ) : <span className="muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* 侧栏：打印设置 + 预览 + 提交 */}
      <div className="print-side">
        {!hasAgent && (
          <div className="card card-pad stack-sm">
            <span style={{ fontSize: 'var(--fs-sm)', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="agent-dot off" aria-hidden /> 打印代理离线：任务会先排队，代理上线后自动补发。
            </span>
            <details>
              <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-xs)', color: 'var(--text-dim)' }}>怎么让代理上线？</summary>
              <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.7, marginTop: 4 }}>{NO_AGENT_HINT}</div>
            </details>
          </div>
        )}

        <div className="card card-pad stack-md">
          <div className="field">
            <span className="label">模板</span>
            <select className="select" value={templateId} onChange={e => setTemplateId(e.target.value)}>
              <option value="">选择模板…</option>
              {templates.map(t => <option key={t.id} value={t.id}>{t.name}（{t.width || 50}×{t.height || 30}mm）</option>)}
            </select>
          </div>

          <div className="grid-2" style={{ gap: 'var(--sp-3)' }}>
            <div className="field">
              <span className="label">打印代理</span>
              <select className="select" value={agentId} onChange={e => setAgentId(e.target.value)} title={AGENT_HINT}>
                <option value="">自动（首个在线代理）</option>
                {agents.map(a => <option key={a.agentId} value={a.agentId}>{a.name || a.agentId}</option>)}
              </select>
            </div>
            <div className="field">
              <span className="label">打印机</span>
              <select className="select" value={printerId} onChange={e => setPrinterId(e.target.value)}>
                <option value="">默认打印机</option>
                {printers.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
              </select>
            </div>
          </div>
          {transport === 'bartender' && (
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: -8 }}>BarTender 渠道：打印机一般由 .btw 模板决定，此项可留空。</span>
          )}
          {(transport === 'zpl' || transport === 'tspl') && (
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: -8 }}>{TRANSPORT_LABEL[transport]} 直发必须明确选择打印机（不能留空），且该机需已在「打印设备」按同一协议确认并通过校准测试签。</span>
          )}

          <div className="field" style={{ maxWidth: 96 }}>
            <span className="label">份数</span>
            <input className="input num" type="number" min={1} max={999} value={copies} onChange={e => setCopies(Math.max(1, Number(e.target.value) || 1))} />
          </div>

          <div className="field">
            <span className="label">打印方式（渠道）</span>
            <div className="tile-grid">
              {methodCards.map(m => (
                <button
                  key={m.id} type="button" className="tile" aria-pressed={transport === m.id} disabled={!m.enabled}
                  title={m.enabled ? m.desc : m.reason}
                  onClick={() => setTransport(m.id)}
                >
                  <span className="tile-name">{m.name}</span>
                  <span className={`tile-note${!m.enabled ? ' warn' : ''}`}>{m.enabled ? m.note : m.short}</span>
                </button>
              ))}
            </div>
          </div>

          {transport === 'bartender' && (
            <div className="field" style={{ border: '1px solid var(--accent)', borderRadius: 'var(--radius-sm)', padding: 'var(--sp-3)', background: 'var(--accent-soft)' }}>
              <span className="label">BarTender 模板（必选）</span>
              <select className="select" value={btTemplate} onChange={e => setBtTemplate(e.target.value)}>
                <option value="">选择该代理电脑上的 .btw 模板…</option>
                {btTemplates.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
              {!btTemplates.length && (
                <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--warn)' }}>
                  该代理未上报任何 BarTender 模板：请到「打印设备 → 代理配置」页为它添加模板（可任意多个），保存后立即生效。
                </span>
              )}
              <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
                列表来自代理机 BarTender 的 .btw 模板（尺寸/形状/内容各自定义）；系统会把记录全部字段以 CSV 下发，模板各取所需。
              </span>
            </div>
          )}

          <details>
            <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 'var(--fs-sm)' }}>打印是怎么工作的？</summary>
            <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7, marginTop: 'var(--sp-2)' }}>
              「打印代理」是运行在连接打印机那台电脑上的小工具：网页把任务发给它，由它负责真正出纸；没有代理在线时任务只会排队，不会出纸。
              <br />「打印方式（渠道）」是代理出纸的手段：系统驱动＝用电脑上的打印机驱动打印渲染好的标签；BarTender＝调用那台电脑安装的 BarTender、按它的 .btw 模板打印；ZPL/TSPL＝把标签指令直接发给斑马/TSC 系网络打印机。
              <br />哪些方式可以选，取决于上面这台代理电脑配置了什么；灰色不可选＝该代理没配这种渠道，原因就写在卡片上。
            </div>
          </details>

          <div className="label" style={{ marginBottom: -6 }}>预览</div>
          <iframe title="预览" sandbox="" srcDoc={preview} style={{ width: '100%', height: 240, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--label-paper)' }} />

          <div className="badge-group">
            <button className="btn btn-ghost" onClick={doPreview} disabled={!ready || busy}>预览</button>
            <button className="btn btn-primary" style={{ flex: 1 }} onClick={doPrint} disabled={!ready || busy}>
              {busy ? '处理中…' : `打印${ids.length ? `（${ids.length} 条）` : ''}`}
            </button>
          </div>
        </div>
      </div>

      <Modal
        open={!!reassignFor}
        onClose={() => { setReassignFor(null); setReassignChecked(false); setReassignUnconfirmed(null); }}
        title="补打：原打印代理不在线"
        footer={<>
          <button className="btn btn-ghost" onClick={() => { setReassignFor(null); setReassignChecked(false); setReassignUnconfirmed(null); }}>保持原代理队列</button>
          <button className="btn btn-primary" disabled={!reassignTo || !reassignChecked} onClick={confirmReassign}>改派并补打</button>
        </>}
      >
        <div className="stack-sm">
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>{reassignHint}</div>
          <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{reassignCheck.queueLine}</div>
          {reassignCheck.lastDispatchLine && (
            <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{reassignCheck.lastDispatchLine}</div>
          )}
          {reassignCheck.alertText && (
            <div className="row-alert-warn" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7 }}>
              {reassignCheck.alertText}
            </div>
          )}
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sp-2)', fontSize: 'var(--fs-sm)', cursor: 'pointer' }}>
            <input type="checkbox" checked={reassignChecked} onChange={e => setReassignChecked(e.target.checked)} style={{ marginTop: 2 }} />
            <span>{reassignCheck.checkboxLabel}</span>
          </label>
          <div className="field">
            <span className="label">改派到哪台在线代理？</span>
            {agents.length === 0 ? (
              <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--warn)' }}>当前没有在线打印代理。可以保持原代理队列，等它上线后自动补发；或先启动另一台代理再回来改派。</span>
            ) : (
              <select className="select" value={reassignTo} onChange={e => setReassignTo(e.target.value)}>
                <option value="">选择在线打印代理…</option>
                {agents.map(a => (
                  <option key={a.agentId} value={a.agentId}>
                    {a.name || a.agentId}{a.printers?.length ? `（${a.printers.map(p => p.name).join('、')}）` : ''}
                  </option>
                ))}
              </select>
            )}
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.6 }}>
              改派只影响这一次补打，并会记入审计。请先确认目标电脑连着合适的打印机、标签纸和碳带已就绪，避免重复出纸或打错标签。
            </span>
          </div>
        </div>
      </Modal>
    </div>
  );
}
