import { useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { Modal } from './ui';

export function ScanDialog({ open, onClose, onCode, title = '扫码' }: { open: boolean; onClose: () => void; onCode: (c: string) => void; title?: string }) {
  const [manual, setManual] = useState('');
  const [err, setErr] = useState('');
  const ref = useRef<Html5Qrcode | null>(null);
  useEffect(() => {
    if (!open) return;
    setErr('');
    let stopped = false;
    const h = new Html5Qrcode('plb-scan-region'); ref.current = h;
    h.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 240, height: 240 } },
      (text) => { onCode(text); }, () => { }).catch((e: any) => { if (!stopped) setErr((e?.message || String(e)) + '　·　摄像头需 localhost 或 HTTPS；也可用扫码枪/手动输入下方'); });
    return () => { stopped = true; const cur = ref.current; if (cur) { try { cur.stop().then(() => cur.clear()).catch(() => {}); } catch {} } };
  }, [open]);
  function submitManual() { const v = manual.trim(); if (v) { onCode(v); setManual(''); } }
  return (
    <Modal open={open} onClose={onClose} title={title} footer={<button className="btn btn-ghost" onClick={onClose}>关闭</button>}>
      <div id="plb-scan-region" style={{ width: '100%', minHeight: 240, borderRadius: 12, overflow: 'hidden', background: '#0c0f0c' }} />
      {err && <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 8 }}>{err}</div>}
      <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
        <span className="label">扫码枪 / 手动输入</span>
        <div style={{ display: 'flex', gap: 8 }}>
          <input className="input mono" autoFocus value={manual} onChange={e => setManual(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') submitManual(); }} placeholder="条码 / 样品号 / 菌株号" />
          <button className="btn btn-primary" onClick={submitManual}>确定</button>
        </div>
      </div>
    </Modal>
  );
}

// 全局扫码枪监听：扫码枪快速连打 + 回车 → 触发。输入框聚焦时不劫持（除非是回车收尾的突发）。
export function useUsbScan(onCode: (c: string) => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    let buf = ''; let last = 0;
    const handler = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');
      const now = Date.now(); if (now - last > 60) buf = ''; last = now;
      if (e.key === 'Enter') { if (buf.length >= 4 && !typing) { onCode(buf); } buf = ''; return; }
      if (e.key.length === 1 && !typing) buf += e.key;
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onCode, enabled]);
}
