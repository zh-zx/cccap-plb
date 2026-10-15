import { getToken } from './api';

export type Mode = 'light' | 'dark';
export type PresetAccent = 'moss' | 'ocean' | 'amber' | 'plum' | 'graphite';
export type Accent = PresetAccent | 'custom';
const K = { mode: 'plb.theme.mode', accent: 'plb.theme.accent' };

export const ACCENTS: { id: PresetAccent; zh: string }[] = [
  { id: 'moss', zh: '苔绿' }, { id: 'ocean', zh: '海青' }, { id: 'amber', zh: '琥珀' },
  { id: 'plum', zh: '紫红' }, { id: 'graphite', zh: '石墨' },
];

export function getMode(): Mode {
  const s = localStorage.getItem(K.mode) as Mode | null;
  if (s) return s;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
export function getAccent(): Accent {
  return (localStorage.getItem(K.accent) as Accent) || 'moss';
}

/* ---- 自定义主色（管理员在服务端配置，全员共享；颜色存模块内存，apply 时注入内联 CSS 变量）---- */
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
let customHex = '';
export function setCustomAccent(hex: string) { customHex = hex || ''; }
export function getCustomAccent() { return customHex; }

function toRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function toHex(rgb: number[]): string {
  return '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}
/* mix: w = 目标色权重（0..1），如 mix(hex,#fff,0.88) 得到很浅的同色系底色 */
function mix(hex: string, target: string, w: number): string {
  const a = toRgb(hex), b = toRgb(target);
  return toHex(a.map((v, i) => v * (1 - w) + b[i] * w));
}
function darken(hex: string, amount: number): string {
  return toHex(toRgb(hex).map(v => v * (1 - amount)));
}

export function apply() {
  const r = document.documentElement;
  const mode = getMode(), accent = getAccent();
  r.setAttribute('data-theme', mode);
  r.setAttribute('data-accent', accent);
  // accent==='custom' 且颜色合法 → 内联变量覆盖主题；否则清除内联变量让预设选择器（含 :root 默认）生效
  if (accent === 'custom' && HEX_RE.test(customHex)) {
    if (mode === 'dark') {
      r.style.setProperty('--accent', mix(customHex, '#FFFFFF', 0.3));
      r.style.setProperty('--accent-strong', mix(customHex, '#FFFFFF', 0.52));
      r.style.setProperty('--accent-soft', mix(customHex, '#0E120E', 0.86));
    } else {
      r.style.setProperty('--accent', customHex);
      r.style.setProperty('--accent-strong', darken(customHex, 0.18));
      r.style.setProperty('--accent-soft', mix(customHex, '#FFFFFF', 0.88));
    }
  } else {
    r.style.removeProperty('--accent');
    r.style.removeProperty('--accent-strong');
    r.style.removeProperty('--accent-soft');
  }
}
export function setMode(m: Mode) { localStorage.setItem(K.mode, m); apply(); }
export function setAccent(a: Accent) { localStorage.setItem(K.accent, a); apply(); }

/* 登录后拉取服务端共享的自定义主色（失败静默：离线/未登录时保持本地状态） */
export async function loadThemeAccentFromServer() {
  try {
    const t = getToken();
    const r = await fetch('/api/settings/theme', { headers: t ? { Authorization: 'Bearer ' + t } : {} });
    if (r.ok) {
      const j = await r.json();
      setCustomAccent(j.custom_accent || '');
      apply();
    }
  } catch { /* 忽略 */ }
}
