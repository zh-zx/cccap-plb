import { useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { Modal } from './ui';

// 扫码回显（v1.20.13 需求 2）：弹窗内显示本次扫码结果——命中（✓ + 菌株号）/ 未找到（✗），
// 由父组件维护并传入；操作员不用猜「刚才那支扫上没有」。
export type ScanLogEntry = { code: string; ok: boolean; note?: string };

// noInput（v1.20.12 需求 3）：弹窗只保留摄像头扫码界面——
// 平板上 autofocus 输入框会立刻弹输入法盖住画面；手动输入/搜索走页面上的搜索框，
// 扫码枪走 useUsbScan 全局键盘监听（无需弹窗内有输入框）。默认 false 保持旧行为。
export function ScanDialog({ open, onClose, onCode, title = '扫码', noInput = false, log }: { open: boolean; onClose: () => void; onCode: (c: string) => void; title?: string; noInput?: boolean; log?: ScanLogEntry[] }) {
  const [manual, setManual] = useState('');
  const [err, setErr] = useState('');
  const ref = useRef<Html5Qrcode | null>(null);
  const cbRef = useRef(onCode);
  cbRef.current = onCode;
  useEffect(() => {
    if (!open) return;
    setErr('');
    let stopped = false;
    const h = new Html5Qrcode('plb-scan-region'); ref.current = h;
    h.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 240, height: 240 } },
      (text) => { cbRef.current(text); }, () => { }).catch((e: any) => {
        if (!stopped) setErr((e?.message || String(e)) + `　·　摄像头需 localhost 或 HTTPS${noInput ? '；也可用扫码枪直接打码' : '；也可用扫码枪/手动输入下方'}`);
      });
    return () => { stopped = true; const cur = ref.current; if (cur) { try { cur.stop().then(() => cur.clear()).catch(() => {}); } catch {} } };
  }, [open, noInput]);
  function submitManual() { const v = manual.trim(); if (v) { cbRef.current(v); setManual(''); } }
  return (
    <Modal open={open} onClose={onClose} title={title} footer={<button className="btn btn-ghost" onClick={onClose}>关闭</button>}>
      <div id="plb-scan-region" style={{ width: '100%', minHeight: 240, borderRadius: 12, overflow: 'hidden', background: 'var(--scan-void)' }} />
      {log && log.length > 0 && (
        <div style={{ marginTop: 'var(--sp-3)', border: '1px solid var(--border)', borderRadius: 10, padding: '8px 12px', maxHeight: 160, overflow: 'auto' }}>
          <div className="label" style={{ marginBottom: 4 }}>本次扫码记录（新的在上，共 {log.length} 条）</div>
          {log.map((e, i) => (
            <div key={`${e.code}-${i}`} style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '3px 0', fontSize: 'var(--fs-sm)', borderBottom: i === log.length - 1 ? 0 : '1px dashed var(--border)' }}>
              <span style={{ color: e.ok ? 'var(--ok)' : 'var(--danger)', fontWeight: 700, flex: '0 0 auto' }}>{e.ok ? '✓' : '✗'}</span>
              <span className="mono" style={{ fontWeight: 600 }}>{e.code}</span>
              {e.note && <span className="muted" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.note}</span>}
            </div>
          ))}
        </div>
      )}
      {err && <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 8 }}>{err}</div>}
      {noInput ? (
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 8 }}>
          对准条码即可自动录入，可连续扫；扫码枪直接打码也行（回车收尾）。
        </div>
      ) : (
        <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
          <span className="label">扫码枪 / 手动输入</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="input mono" autoFocus value={manual} onChange={e => setManual(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitManual(); } }} placeholder="条码 / 样品号 / 菌株号" />
            <button className="btn btn-primary" onClick={submitManual}>确定</button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// 全局扫码枪监听：扫码枪快速连打 + 回车 → 触发。使用 ref 持有最新回调避免过期闭包与频繁重绑。
export function useUsbScan(onCode: (c: string) => void, enabled = true) {
  const cbRef = useRef(onCode);
  cbRef.current = onCode;
  useEffect(() => {
    if (!enabled) return;
    let buf = ''; let last = 0;
    const handler = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');
      const now = Date.now(); if (now - last > 60) buf = ''; last = now;
      if (e.key === 'Enter') {
        if (buf.length >= 4 && !typing) {
          e.preventDefault();
          cbRef.current(buf);
        }
        buf = '';
        return;
      }
      if (e.key.length === 1 && !typing) buf += e.key;
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [enabled]);
}
