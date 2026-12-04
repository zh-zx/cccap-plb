// DOM raster tile layer, rendered *under* the ECharts canvas.
// It reuses the same mercator->pixel affine as the chart (two-point calibration
// in MapView) so vector layers and tiles stay pixel-aligned during roam/zoom.
import { levelForScale, tileIndexAt, tileOriginAt, tileSpan, tileUrls } from './basemaps';
import type { BasemapDef, MapCfg } from './basemaps';

export type TileStatus = 'idle' | 'ok' | 'fail';
export type TileView = { ox: number; oy: number; sx: number; sy: number; w: number; h: number };

type TileNode = { el: HTMLImageElement[] };

export class TileLayer {
  private host: HTMLElement;
  private def: BasemapDef;
  private cfg: MapCfg;
  private nodes = new Map<string, TileNode>();
  private subIdx = 0;
  private ok = 0;
  private fail = 0;
  private pending = 0;
  private status: TileStatus = 'idle';
  private statusCb: (s: TileStatus) => void = () => {};
  private lastView: TileView | null = null;
  private visible = true;

  constructor(host: HTMLElement, def: BasemapDef, cfg: MapCfg) {
    this.host = host;
    this.def = def;
    this.cfg = cfg;
  }

  onStatus(cb: (s: TileStatus) => void) { this.statusCb = cb; }

  setConfig(def: BasemapDef, cfg: MapCfg) {
    this.def = def;
    this.cfg = cfg;
    this.reset();
    if (this.lastView) this.update(this.lastView);
  }

  setVisible(v: boolean) {
    this.visible = v;
    this.host.style.display = v ? '' : 'none';
  }

  retry() {
    this.reset();
    if (this.lastView) this.update(this.lastView);
  }

  dispose() {
    this.reset();
    this.host.replaceChildren();
  }

  private reset() {
    this.nodes.forEach(n => n.el.forEach(e => e.remove()));
    this.nodes.clear();
    this.ok = 0;
    this.fail = 0;
    this.pending = 0;
    this.status = 'idle';
  }

  update(view: TileView) {
    this.lastView = view;
    if (!this.visible) return;
    const { ox, oy, sx, sy, w, h } = view;
    if (!(Math.abs(sx) > 1e-12) || !(Math.abs(sy) > 1e-12) || !(w > 0) || !(h > 0)) return;

    const z = levelForScale(this.def, Math.abs(sx), this.cfg);
    const span = tileSpan(this.def, z);

    // Viewport bounds on the mercator plane (sx/sy can be negative for y).
    const mx0 = Math.min((0 - ox) / sx, (w - ox) / sx);
    const mx1 = Math.max((0 - ox) / sx, (w - ox) / sx);
    const my0 = Math.min((0 - oy) / sy, (h - oy) / sy);
    const my1 = Math.max((0 - oy) / sy, (h - oy) / sy);

    const lo = tileIndexAt(this.def, z, mx0, my1);   // left-bottom corner
    const hi = tileIndexAt(this.def, z, mx1, my0);   // right-top corner
    // Both Web Mercator and Baidu grids have 2^z tiles per axis; clamp so the
    // viewport never asks for tiles outside the pyramid (common at world view).
    const maxIdx = 2 ** z - 1;
    const tx0 = Math.max(0, Math.min(maxIdx, Math.min(lo.tx, hi.tx) - 1));
    const tx1 = Math.max(0, Math.min(maxIdx, Math.max(lo.tx, hi.tx) + 1));
    const ty0 = Math.max(0, Math.min(maxIdx, Math.min(lo.ty, hi.ty) - 1));
    const ty1 = Math.max(0, Math.min(maxIdx, Math.max(lo.ty, hi.ty) + 1));
    if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 900) return;   // safety valve, should never trigger

    const widthPx = span * Math.abs(sx);
    const heightPx = span * Math.abs(sy);
    const scaleX = widthPx / 256;
    const scaleY = heightPx / 256;

    const keep = new Set<string>();
    for (let ty = ty0; ty <= ty1; ty += 1) {
      for (let tx = tx0; tx <= tx1; tx += 1) {
        const k = `${z}/${tx}/${ty}`;
        keep.add(k);
        let node = this.nodes.get(k);
        if (!node) node = this.createTile(k, z, tx, ty);
        const o = tileOriginAt(this.def, z, tx, ty);
        const px = ox + o.mx * sx;
        const py = oy + o.my * sy;
        const t = `translate3d(${px.toFixed(1)}px,${py.toFixed(1)}px,0) scale(${scaleX.toFixed(4)},${scaleY.toFixed(4)})`;
        for (const img of node.el) img.style.transform = t;
      }
    }
    for (const [k, node] of this.nodes) {
      if (!keep.has(k)) {
        node.el.forEach(e => e.remove());
        this.nodes.delete(k);
      }
    }
  }

  private createTile(key: string, z: number, tx: number, ty: number): TileNode {
    const urls = tileUrls(this.def, this.cfg, z, tx, ty, this.subIdx++);
    const node: TileNode = { el: [] };
    this.nodes.set(key, node);
    urls.forEach((u, i) => {
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      img.style.zIndex = String(i);
      this.pending += 1;
      img.onload = () => {
        this.pending -= 1;
        this.ok += 1;
        this.evaluate();
      };
      img.onerror = () => {
        this.pending -= 1;
        this.fail += 1;
        img.style.visibility = 'hidden';
        this.evaluate();
      };
      img.src = u;
      this.host.appendChild(img);
      node.el.push(img);
    });
    return node;
  }

  private evaluate() {
    let s: TileStatus;
    if (this.ok > 0) s = 'ok';
    else if (this.pending === 0 && this.fail > 0) s = 'fail';
    else return;
    if (s !== this.status) {
      this.status = s;
      this.statusCb(s);
    }
  }
}
