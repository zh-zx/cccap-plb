export type Mode = 'light' | 'dark';
export type Accent = 'moss' | 'ocean' | 'amber' | 'plum' | 'graphite';
const K = { mode: 'plb.theme.mode', accent: 'plb.theme.accent' };

export const ACCENTS: { id: Accent; zh: string }[] = [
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
export function apply() {
  const r = document.documentElement;
  r.setAttribute('data-theme', getMode());
  r.setAttribute('data-accent', getAccent());
}
export function setMode(m: Mode) { localStorage.setItem(K.mode, m); apply(); }
export function setAccent(a: Accent) { localStorage.setItem(K.accent, a); apply(); }
