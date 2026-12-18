import { useEffect, useRef, useState } from 'react';
import * as ZXing from 'html5-qrcode/third_party/zxing-js.umd.js';
import { Camera, Flashlight, FlashlightOff, Minus, Plus } from 'lucide-react';
import { Modal } from './ui';

// 扫码回显（v1.20.13 需求 2）：弹窗内显示本次扫码结果——命中（✓ + 菌株号）/ 未找到（✗），
// 由父组件维护并传入；操作员不用猜「刚才那支扫上没有」。
export type ScanLogEntry = { code: string; ok: boolean; note?: string };

/* ---------------- 全分辨率解码管线（v1.30.6 #2） ----------------
 * 旧实现用 html5-qrcode 把取景框区域缩到 240×240 的 canvas 再解码，0.5cm×0.5cm 的小二维码
 * 像素严重不足，手机几乎扫不上。这里改为：
 *   1) getUserMedia 直接要 1920×1080 高分辨率视频流（并尝试连续对焦 / 变焦 / 手电）；
 *   2) 每帧从原始 <video> 画到「视频原始分辨率」离屏 canvas（不缩水）再解码；
 *   3) 优先用浏览器原生 BarcodeDetector（Chrome/Android 快），没有则用 html5-qrcode 自带的
 *      ZXing MultiFormatReader（TRY_HARDER = true，QP/一维码都认）；
 *   4) 「拍照识别」兜底：调用手机原生相机拍全分辨率照片，整图 + 中心裁切 + 四象限多次解码。
 */

type NativeHit = { rawValue: string };
type NativeDetector = { detect: (src: CanvasImageSource) => Promise<NativeHit[]> };

let nativeDetectorPromise: Promise<NativeDetector | null> | null = null;
function getNativeDetector(): Promise<NativeDetector | null> {
  if (!nativeDetectorPromise) {
    nativeDetectorPromise = (async () => {
      try {
        const BD = (window as any).BarcodeDetector;
        if (!BD) return null;
        let formats: string[] = [];
        try { formats = (await BD.getSupportedFormats()) || []; } catch { formats = []; }
        const want = ['qr_code', 'code_128', 'code_39', 'code_93', 'itf', 'data_matrix', 'ean_13']
          .filter(f => !formats.length || formats.includes(f));
        try {
          return formats.length ? new BD({ formats: want }) : new BD();
        } catch {
          return new BD();
        }
      } catch {
        return null;
      }
    })();
  }
  return nativeDetectorPromise;
}

const ZXING_FORMATS = [
  ZXing.BarcodeFormat.QR_CODE,
  ZXing.BarcodeFormat.CODE_128,
  ZXing.BarcodeFormat.CODE_39,
  ZXing.BarcodeFormat.CODE_93,
  ZXing.BarcodeFormat.DATA_MATRIX,
  ZXing.BarcodeFormat.ITF,
  ZXing.BarcodeFormat.EAN_13,
];

function decodeWithZXing(canvas: HTMLCanvasElement): string {
  try {
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, ZXING_FORMATS);
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    const reader = new ZXing.MultiFormatReader(false, hints);
    const lum = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
    const bitmap = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(lum));
    const r = reader.decode(bitmap);
    return r?.text || '';
  } catch {
    return '';
  }
}

async function decodeCanvas(canvas: HTMLCanvasElement, detector: NativeDetector | null): Promise<string> {
  if (detector) {
    try {
      const hits = await detector.detect(canvas);
      const hit = (hits || []).find(h => h && h.rawValue);
      if (hit) return hit.rawValue;
    } catch { /* native failed -> ZXing fallback */ }
  }
  return decodeWithZXing(canvas);
}

// Draw a centered crop of the current video frame at native (source) resolution.
function drawVideoRegion(video: HTMLVideoElement, canvas: HTMLCanvasElement, cropFrac: number): boolean {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return false;
  const cw = Math.max(1, Math.round(vw * cropFrac));
  const ch = Math.max(1, Math.round(vh * cropFrac));
  const sx = Math.round((vw - cw) / 2), sy = Math.round((vh - ch) / 2);
  if (canvas.width !== cw) canvas.width = cw;
  if (canvas.height !== ch) canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.drawImage(video, sx, sy, cw, ch, 0, 0, cw, ch);
  return true;
}

function drawScaledRegion(
  canvas: HTMLCanvasElement,
  src: CanvasImageSource,
  sx: number, sy: number, sw: number, sh: number,
  maxSide: number,
): void {
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const cw = Math.max(1, Math.round(sw * scale));
  const ch = Math.max(1, Math.round(sh * scale));
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, cw, ch);
}

const nextPaint = () => new Promise<void>(res => setTimeout(res, 0));

async function decodePhoto(src: CanvasImageSource, w: number, h: number, detector: NativeDetector | null): Promise<string> {
  const canvas = document.createElement('canvas');
  // Pass 1: whole photo (capped to 2048px for ZXing latency; native detector keeps more).
  drawScaledRegion(canvas, src, 0, 0, w, h, detector ? 3000 : 2048);
  let text = await decodeCanvas(canvas, detector);
  if (text) return text;
  await nextPaint();
  // Pass 2: center 60% at native-ish resolution (tiny QR usually shot near center).
  if (Math.max(w, h) > 1200) {
    drawScaledRegion(canvas, src, w * 0.2, h * 0.2, w * 0.6, h * 0.6, 2600);
    text = await decodeCanvas(canvas, detector);
    if (text) return text;
    await nextPaint();
  }
  // Pass 3: four quadrants (ZXing only; native passes above already cover full detail).
  if (!detector && Math.max(w, h) > 1600) {
    for (const [fx, fy] of [[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]] as const) {
      await nextPaint();
      drawScaledRegion(canvas, src, w * fx, h * fy, w * 0.5, h * 0.5, 2400);
      text = decodeWithZXing(canvas);
      if (text) return text;
    }
  }
  return '';
}

async function loadPhoto(file: File): Promise<{ src: CanvasImageSource; w: number; h: number; cleanup: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      return { src: bmp, w: bmp.width, h: bmp.height, cleanup: () => { try { bmp.close(); } catch { /* noop */ } } };
    } catch { /* fall back to <img> */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error('image load failed'));
      i.src = url;
    });
    return { src: img, w: img.naturalWidth, h: img.naturalHeight, cleanup: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

function camErrText(e: any): string {
  if (!navigator.mediaDevices?.getUserMedia) {
    return '当前页面无法调用摄像头：需要 HTTPS 或 localhost 访问（局域网 http 地址浏览器会禁用摄像头）';
  }
  const name = e?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return '摄像头权限被拒绝：请在浏览器地址栏允许使用摄像头后重试';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有找到可用的摄像头';
  if (name === 'NotReadableError' || name === 'TrackStartError') return '摄像头被其他程序占用，请关闭占用它的程序后重试';
  return (e?.message || String(e)) + '　·　摄像头需 localhost 或 HTTPS';
}

// noInput（v1.20.12 需求 3）：弹窗只保留摄像头扫码界面——
// 平板上 autofocus 输入框会立刻弹输入法盖住画面；手动输入/搜索走页面上的搜索框，
// 扫码枪走 useUsbScan 全局键盘监听（无需弹窗内有输入框）。默认 false 保持旧行为。
export function ScanDialog({ open, onClose, onCode, title = '扫码', noInput = false, log, pending = 0, active = null }: { open: boolean; onClose: () => void; onCode: (c: string) => void; title?: string; noInput?: boolean; log?: ScanLogEntry[]; pending?: number; active?: string | null }) {
  const [manual, setManual] = useState('');
  const [err, setErr] = useState('');
  const [ready, setReady] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoMsg, setPhotoMsg] = useState('');
  const [lastHit, setLastHit] = useState('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const zoomTimer = useRef<number | undefined>(undefined);
  const hitRef = useRef({ text: '', at: 0 });
  const cbRef = useRef(onCode);
  cbRef.current = onCode;

  function emit(text: string) {
    const t = (text || '').trim();
    if (!t) return;
    const now = Date.now();
    if (hitRef.current.text === t && now - hitRef.current.at < 1800) return;
    hitRef.current = { text: t, at: now };
    try { navigator.vibrate?.(60); } catch { /* ignore */ }
    setLastHit(t.length > 40 ? t.slice(0, 40) + '…' : t);
    cbRef.current(t);
  }

  useEffect(() => {
    if (!open) return;
    setErr(''); setReady(false); setLastHit(''); setPhotoMsg(''); setPhotoBusy(false);
    setTorchOn(false); setTorchSupported(false); setZoomRange(null); setZoom(1);
    setManual('');
    let cancelled = false;
    let timer: number | undefined;
    let stream: MediaStream | null = null;
    hitRef.current = { text: '', at: 0 };

    const start = async () => {
      const md = navigator.mediaDevices;
      if (!md?.getUserMedia) { setErr(camErrText(null)); return; }
      const video = videoRef.current;
      if (!video) { setErr('扫码画面初始化失败，请关闭弹窗重开'); return; }
      try {
        try {
          stream = await md.getUserMedia({
            audio: false,
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          });
        } catch (e: any) {
          // Some devices reject the combined ideal constraints; retry with a plain rear camera request.
          if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError' || e?.name === 'NotFoundError') throw e;
          stream = await md.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
        }
        if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
        video.srcObject = stream;
        video.muted = true;
        video.setAttribute('playsinline', '');
        try { await video.play(); } catch { /* autoplay may need the muted/playsinline attrs above */ }
        if (cancelled) return;
        const track = stream.getVideoTracks()[0];
        trackRef.current = track || null;
        if (track) {
          // Bump capture resolution if the browser picked something smaller (small-QR accuracy).
          try {
            const st = track.getSettings?.() || {};
            if ((st.width || 0) > 0 && st.width! < 1280) {
              await track.applyConstraints({ width: { ideal: 1920 }, height: { ideal: 1080 } } as any);
            }
          } catch { /* keep whatever the camera gave us */ }
          const caps: any = (track.getCapabilities ? track.getCapabilities() : {}) || {};
          if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
            try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as any] }); } catch { /* optional */ }
          }
          if (caps.torch) setTorchSupported(true);
          if (caps.zoom && typeof caps.zoom.max === 'number' && caps.zoom.max > caps.zoom.min) {
            setZoomRange({ min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step && caps.zoom.step > 0 ? caps.zoom.step : 0.1 });
            const cur = (track.getSettings?.() as any)?.zoom;
            setZoom(typeof cur === 'number' && cur >= caps.zoom.min && cur <= caps.zoom.max ? cur : caps.zoom.min);
          }
        }
        setReady(true);
        const detector = await getNativeDetector();
        if (cancelled) return;
        let frame = 0;
        // Alternate: full frame (finds labels anywhere) and center 65% crop (less noise, sharper focus area).
        const fracs = detector ? [1, 0.65] : [0.65, 1];
        const tick = async () => {
          if (cancelled) return;
          const v = videoRef.current, c = canvasRef.current;
          if (v && c && v.readyState >= 2 && v.videoWidth > 0) {
            const frac = fracs[frame++ % fracs.length];
            if (drawVideoRegion(v, c, frac)) {
              const text = await decodeCanvas(c, detector);
              if (!cancelled && text) emit(text);
            }
          }
          if (!cancelled) timer = window.setTimeout(tick, detector ? 50 : 15);
        };
        void tick();
      } catch (e: any) {
        if (!cancelled) setErr(camErrText(e));
      }
    };
    void start();

    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      if (zoomTimer.current) window.clearTimeout(zoomTimer.current);
      try { if (videoRef.current) videoRef.current.srcObject = null; } catch { /* noop */ }
      if (stream) stream.getTracks().forEach(t => { try { t.stop(); } catch { /* noop */ } });
      trackRef.current = null;
    };
  }, [open]);

  async function toggleTorch() {
    const t = trackRef.current;
    if (!t) return;
    const next = !torchOn;
    try {
      await t.applyConstraints({ advanced: [{ torch: next } as any] } as any);
      setTorchOn(next);
    } catch {
      setErr('这台设备的浏览器不支持手电开关，可改用「变焦」或「拍照识别」');
    }
  }

  function applyZoom(v: number) {
    const zr = zoomRange;
    if (!zr) return;
    const clamped = Math.min(zr.max, Math.max(zr.min, v));
    setZoom(clamped);
    if (zoomTimer.current) window.clearTimeout(zoomTimer.current);
    zoomTimer.current = window.setTimeout(async () => {
      const t = trackRef.current;
      if (!t) return;
      try { await t.applyConstraints({ advanced: [{ zoom: clamped } as any] } as any); } catch { /* optional */ }
    }, 80);
  }

  function stepZoom(dir: -1 | 1) {
    const zr = zoomRange;
    if (!zr) return;
    const step = Math.max(zr.step, (zr.max - zr.min) / 10 * 2);
    applyZoom(zoom + dir * step);
  }

  async function onPickPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPhotoBusy(true); setPhotoMsg('');
    try {
      const img = await loadPhoto(file);
      try {
        const detector = await getNativeDetector();
        const text = await decodePhoto(img.src, img.w, img.h, detector);
        if (text) {
          emit(text);
          setPhotoMsg(`已识别：${text}`);
        } else {
          setPhotoMsg('这张照片里没识别到条码/二维码——让二维码占画面更大一些、对焦清晰后再拍一张试试');
        }
      } finally { img.cleanup(); }
    } catch {
      setPhotoMsg('读取照片失败，请重试');
    } finally {
      setPhotoBusy(false);
    }
  }

  function submitManual() { const v = manual.trim(); if (v) { cbRef.current(v); setManual(''); } }

  const zoomRatio = zoomRange && zoomRange.min > 0 ? zoom / zoomRange.min : zoom;

  return (
    <Modal open={open} onClose={onClose} title={title} footer={<button className="btn btn-ghost" onClick={onClose}>关闭</button>}>
      {(pending > 0 || active) && (
        <div style={{ marginBottom: 'var(--sp-3)' }} role="status" aria-live="polite">
          <span className="pill warn">
            扫码处理中：{active ? active : '…'}{pending > 0 ? `；还有 ${pending} 条排队中，不会丢码` : ''}
          </span>
        </div>
      )}
      <div style={{ position: 'relative', width: '100%', borderRadius: 12, overflow: 'hidden', background: 'var(--scan-void)' }}>
        <video
          ref={videoRef}
          playsInline
          muted
          style={{ width: '100%', height: 'min(48vh, 420px)', objectFit: 'cover', display: 'block' }}
        />
        {/* 取景引导框：把二维码放在方框中间 */}
        <div aria-hidden style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
          <div style={{ width: '48%', aspectRatio: '1 / 1', minWidth: 110, maxWidth: 240, border: '2px dashed var(--accent-contrast)', borderRadius: 12, opacity: 0.85 }} />
        </div>
        {!ready && !err && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-contrast)', fontSize: 'var(--fs-sm)' }}>
            正在打开摄像头…
          </div>
        )}
        {lastHit && (
          <div style={{ position: 'absolute', left: 8, right: 8, bottom: 8, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
            <span className="pill ok mono" style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>已读到：{lastHit}</span>
          </div>
        )}
      </div>
      <canvas ref={canvasRef} style={{ display: 'none' }} />

      <div className="toolbar-row" style={{ marginTop: 'var(--sp-3)', gap: 8 }}>
        {torchSupported && (
          <button className={`btn btn-sm ${torchOn ? 'btn-primary' : 'btn-ghost'}`} onClick={toggleTorch}>
            {torchOn ? <FlashlightOff size={16} /> : <Flashlight size={16} />} {torchOn ? '关闭手电' : '打开手电'}
          </button>
        )}
        <button className="btn btn-ghost btn-sm" disabled={photoBusy} onClick={() => fileRef.current?.click()}>
          <Camera size={16} /> {photoBusy ? '识别中…' : '拍照识别（高清兜底）'}
        </button>
        <input ref={fileRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={onPickPhoto} />
      </div>

      {zoomRange && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
          <span className="label" style={{ margin: 0, flex: '0 0 auto' }}>变焦</span>
          <button className="btn btn-ghost btn-sm" onClick={() => stepZoom(-1)} aria-label="减小变焦"><Minus size={14} /></button>
          <input
            type="range"
            min={zoomRange.min}
            max={zoomRange.max}
            step={zoomRange.step}
            value={zoom}
            onChange={e => applyZoom(Number(e.target.value))}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button className="btn btn-ghost btn-sm" onClick={() => stepZoom(1)} aria-label="放大变焦"><Plus size={14} /></button>
          <span className="muted num" style={{ fontSize: 'var(--fs-sm)', width: 44, textAlign: 'right' }}>{zoomRatio.toFixed(1)}×</span>
        </div>
      )}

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
      {err && (
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 8 }}>
          {err}；也可用扫码枪直接打码{noInput ? '' : '或手动输入下方'}
        </div>
      )}
      {photoMsg && <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 8 }}>{photoMsg}</div>}
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 8, lineHeight: 1.6 }}>
        小二维码（0.5cm 也能扫）：把二维码放在方框中间、稍微靠近并停稳 1 秒；扫不上就点「变焦」放大或「打开手电」；还是不行就点「拍照识别」用相机高清拍一张。
        {noInput ? '扫码枪直接打码也行（回车收尾）。' : ''}
      </div>
      {noInput ? null : (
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
