import { useEffect, useState } from 'react';
import { Printer, RefreshCw, AlertTriangle, ShieldCheck, ChevronRight } from 'lucide-react';
import { api } from '../../api';
import { toast, EmptyState, SectionCard } from '../../components/ui';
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

export default function Devices() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(true);
  const [openKey, setOpenKey] = useState('');
  const canEdit = role === 'admin' || role === 'editor';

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

  useEffect(() => {
    api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {});
    load();
    const onOnline = () => load();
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

  const agents = Array.from(new Set(devices.map(d => d.agentId)));
  const hasBrady = devices.some(d => d.family === 'brady');

  return (
    <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
      <div className="card card-pad" style={{ display: 'grid', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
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

      {agents.map(aid => {
        const list = devices.filter(d => d.agentId === aid);
        const online = list.some(d => d.online);
        return (
          <SectionCard
            key={aid}
            eyebrow={online ? '代理在线' : '代理离线'}
            title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><ShieldCheck size={16} /> {list[0]?.agentName || aid}</span>}
          >
            <div style={{ overflowX: 'auto' }}>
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
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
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
                          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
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
                                <label style={{ display: 'grid', gap: 4, fontSize: 'var(--fs-sm)' }}>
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
                                <label style={{ display: 'grid', gap: 4, fontSize: 'var(--fs-sm)' }}>
                                  介质类型
                                  <select className="select select-sm" value={f.sensor} disabled={disabled} onChange={e => patch(k, { sensor: e.target.value })}
                                    title="标签纸背面有黑条的选「黑标」；连续纸（无间隙）选「连续纸」；普通间隙标签纸保持「间隙纸」">
                                    <option value="gap">间隙纸（标签之间有缝）</option>
                                    <option value="blackmark">黑标纸（背面有黑条）</option>
                                    <option value="continuous">连续纸（无间隙）</option>
                                  </select>
                                </label>
                                <label style={{ display: 'grid', gap: 4, fontSize: 'var(--fs-sm)' }}>
                                  分辨率 DPI
                                  <select className="select select-sm" value={f.dpi} disabled={disabled} onChange={e => patch(k, { dpi: Number(e.target.value) })}
                                    title="必须与打印机硬件一致（标签机铭牌上有：203/300/600dpi）。填错会导致标签内容按错误比例缩放">
                                    <option value={203}>203 dpi</option>
                                    <option value={300}>300 dpi</option>
                                    <option value={600}>600 dpi</option>
                                  </select>
                                </label>
                                <label style={{ display: 'grid', gap: 4, fontSize: 'var(--fs-sm)' }}>
                                  打印浓度
                                  <input className="input input-sm" type="number" min={0} max={30} value={f.darkness} disabled={disabled}
                                    onChange={e => patch(k, { darkness: Number(e.target.value) })}
                                    title="0–30。颜色太淡调大，碳带粘连/糊字调小；测试签上会印出当前值" />
                                </label>
                                <label style={{ display: 'grid', gap: 4, fontSize: 'var(--fs-sm)' }}>
                                  水平偏移 mm
                                  <input className="input input-sm" type="number" min={-10} max={10} step={0.5} value={f.offsetX} disabled={disabled}
                                    onChange={e => patch(k, { offsetX: Number(e.target.value) })}
                                    title="内容整体左右移动。打印偏左就填正数，偏右填负数；范围 -10～10mm" />
                                </label>
                                <label style={{ display: 'grid', gap: 4, fontSize: 'var(--fs-sm)' }}>
                                  垂直偏移 mm
                                  <input className="input input-sm" type="number" min={-10} max={10} step={0.5} value={f.offsetY} disabled={disabled}
                                    onChange={e => patch(k, { offsetY: Number(e.target.value) })}
                                    title="内容整体上下移动。打印偏下就填正数，偏上填负数；范围 -10～10mm" />
                                </label>
                                <label style={{ display: 'grid', gap: 4, fontSize: 'var(--fs-sm)' }}>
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
    </div>
  );
}
