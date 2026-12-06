// The map's tiles of real map data (ui/maptiles.worker.js paints them): which are wanted for the view, fetched
// a few at a time nearest the middle first, kept for a while, and drawn under the map's own symbols. While a
// tile is on its way, the nearest coarser tile already here stands in for it. The map goes round the earth:
// a view across the 180th meridian asks for columns past the end of the tile grid, which are the first again.

import { worldX, worldZ, metersPerPixel, wrapTile } from '../world/geo.js';

export const MAP_ATTRIBUTION = '© OpenMapTiles © OpenStreetMap contributors';
export const SAT_ATTRIBUTION = '© Esri, Maxar, Earthstar Geographics';
// KEEP: tiles held, at 1 MB each (512 x 512 RGBA): a full-screen 1440p/4K map shows 40-70 at a time
const MAXZ = 14, SIZE = 512, KEEP = 160, PARALLEL = 10, RETRY = 15000;
const SAT_MAXZ = 17, SAT_SIZE = 256, SAT_KEEP = 256, SAT_PARALLEL = 12;
const SAT_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}?blankTile=false`;

export class MapTiles {
  constructor() {
    this.tiles = new Map();                    // 'style:z/x/y' -> { bmp, labels, state: 'wait' | 'ok' | 'fail', at }
    this.want = [];                            // this frame's wanted tiles: [key, z, x, y, distance, overlay]
    this.busy = 0;
    this.ok = false;                           // a tile has come: the map has real data (else ui/chart.js draws its own cities)
    this.onLoad = null;
    this.worker = null;
  }

  /** The tile zoom for a view of `scale` CSS pixels per meter: one whose tiles show about 256 pixels across. */
  zoomFor(scale) { return Math.max(0, Math.min(MAXZ, Math.round(Math.log2(scale * metersPerPixel(0))))); }

  /** The world rectangle of a tile: [x0, z0, x1, z1]. */
  rect(z, x, y) { return [worldX(x * 256, z), worldZ(y * 256, z), worldX((x + 1) * 256, z), worldZ((y + 1) * 256, z)]; }

  /**
   * The tiles covering a world rectangle at zoom z: [{ z, x, y, t (the tile, or the coarser one standing in), sub
   * ([sx, sy, sw] of the stand-in's bitmap, in its pixels) }]. Asks for those that are missing.
   * `overlay`: true draws a transparent border/highway overlay for satellite mode; false draws the full dark vector map.
   */
  cover(z, x0, z0, x1, z1, cx, cz, overlay = false) {
    const n = 2 ** z, tw = worldX(256, z) - worldX(0, z), pref = overlay ? 'o:' : 'd:';
    const ix0 = Math.floor((x0 - worldX(0, z)) / tw), ix1 = Math.floor((x1 - worldX(0, z)) / tw);
    const iy0 = Math.max(0, Math.floor((z0 - worldZ(0, z)) / tw)), iy1 = Math.min(n - 1, Math.floor((z1 - worldZ(0, z)) / tw));
    const out = [];
    // (columns beyond either end of the grid are the earth come round again: key by wrapped column so seams share cache)
    const now = performance.now();
    for (let y = iy0; y <= iy1; y++) for (let x = ix0; x <= ix1; x++) {
      const wx = wrapTile(x, z), key = `${pref}${z}/${wx}/${y}`, t = this.tiles.get(key);
      if (t) { t.at = now; }
      if (t?.state === 'ok') { out.push({ z, x, y, t, sub: null }); continue; }
      if (!t || (t.state === 'fail' && now - t.failed > RETRY)) {
        const r = this.rect(z, x, y);
        this.want.push([key, z, wx, y, Math.hypot((r[0] + r[2]) / 2 - cx, (r[1] + r[3]) / 2 - cz), overlay]);
      }
      // a coarser tile of the same style that is here already, the part of it over this one
      for (let up = 1; up <= Math.min(z, 6); up++) {
        const pz = z - up, px = wx >> up, py = y >> up, p = this.tiles.get(`${pref}${pz}/${px}/${py}`);
        if (p?.state !== 'ok') continue;
        p.at = now;
        const f = SIZE / 2 ** up;
        out.push({ z, x, y, t: p, sub: [(wx - (px << up)) * f, (y - (py << up)) * f, f] });
        break;
      }
    }
    return out;
  }

  /** Send for what the frame wanted (nearest the middle first), and forget what has not been seen for a while. */
  pump() {
    this.want.sort((a, b) => a[4] - b[4]);
    for (const [key, z, x, y, , overlay] of this.want) {
      if (this.busy >= PARALLEL) break;
      const t = this.tiles.get(key);
      if (t && t.state !== 'fail') continue;
      this.start(key, z, x, y, overlay);
    }
    this.want.length = 0;
    if (this.tiles.size > KEEP) {
      const old = [...this.tiles].filter(([, t]) => t.state !== 'wait').sort((a, b) => a[1].at - b[1].at);
      for (let i = 0; i < old.length && this.tiles.size > KEEP; i++) { old[i][1].bmp?.close?.(); this.tiles.delete(old[i][0]); }
    }
  }

  start(key, z, x, y, overlay = false) {
    if (this.worker === null) {
      try {
        this.worker = new Worker(new URL('./maptiles.worker.js', import.meta.url), { type: 'module', name: 'map tiles' });
        const fail = (e) => {
          console.warn('Map tile worker failed:', e?.message || e);
          this.worker?.terminate?.(); this.worker = false; this.busy = 0;
          const now = performance.now();
          for (const t of this.tiles.values()) if (t.state === 'wait') { t.state = 'fail'; t.failed = now; }
        };
        this.worker.onmessage = (e) => this.done(e.data);
        this.worker.onerror = fail;
        this.worker.onmessageerror = fail;
      } catch (e) { console.warn('The map tiles are not available:', e.message); this.worker = false; }
    }
    if (!this.worker) return;
    this.tiles.set(key, { state: 'wait', z, at: performance.now(), bmp: null, labels: null });
    this.busy++;
    this.worker.postMessage({ type: 'tile', key, z, x, y, size: SIZE, overlay });
  }

  dispose() {
    this.worker?.terminate?.(); this.worker = false; this.busy = 0;
    for (const t of this.tiles.values()) t.bmp?.close?.();
    this.tiles.clear();
  }

  done(m) {
    this.busy = Math.max(0, this.busy - 1);
    const t = this.tiles.get(m.key) || { at: performance.now() };
    if (m.type === 'tile') {
      Object.assign(t, { state: 'ok', bmp: m.bitmap, labels: m.labels });
      this.ok = true;
    } else {
      Object.assign(t, { state: 'fail', failed: performance.now() });
      console.warn('Map tile could not be loaded:', m.key, m.error);
    }
    this.tiles.set(m.key, t);
    this.onLoad?.();
  }
}

/**
 * Streamed Esri World Imagery satellite tiles (z0..z17, 256x256 JPEG -> ImageBitmap) for the interactive map.
 * Supports world wrapping, LRU eviction, coarser-tile stand-ins while loading, and automatic coarser fallback
 * when high-zoom ocean/remote tiles return 404 (`?blankTile=false`).
 */
export class SatTiles {
  constructor() {
    this.tiles = new Map();                    // 'z/x/y' -> { bmp, z, state: 'wait' | 'ok' | 'miss' | 'fail', at, failed }
    this.want = [];
    this.busy = 0;
    this.ok = false;
    this.onLoad = null;
  }

  /** Pick a slightly sharper zoom for 256px raster tiles so full-screen satellite imagery stays crisp. */
  zoomFor(scale) { return Math.max(0, Math.min(SAT_MAXZ, Math.ceil(Math.log2(scale * metersPerPixel(0)) + 0.35))); }

  rect(z, x, y) { return [worldX(x * 256, z), worldZ(y * 256, z), worldX((x + 1) * 256, z), worldZ((y + 1) * 256, z)]; }

  cover(z, x0, z0, x1, z1, cx, cz) {
    const n = 2 ** z, tw = worldX(256, z) - worldX(0, z);
    const ix0 = Math.floor((x0 - worldX(0, z)) / tw), ix1 = Math.floor((x1 - worldX(0, z)) / tw);
    const iy0 = Math.max(0, Math.floor((z0 - worldZ(0, z)) / tw)), iy1 = Math.min(n - 1, Math.floor((z1 - worldZ(0, z)) / tw));
    const out = [], now = performance.now();
    for (let y = iy0; y <= iy1; y++) for (let x = ix0; x <= ix1; x++) {
      const wx = wrapTile(x, z), key = `${z}/${wx}/${y}`, t = this.tiles.get(key);
      if (t) t.at = now;
      if (t?.state === 'ok') { out.push({ z, x, y, t, sub: null }); continue; }
      const r = this.rect(z, x, y), dist = Math.hypot((r[0] + r[2]) / 2 - cx, (r[1] + r[3]) / 2 - cz);
      if (!t || (t.state === 'fail' && now - t.failed > RETRY)) {
        this.want.push([key, z, wx, y, dist]);
      }
      // Look for the nearest coarser tile already cached (also serves as seamless over-zoom where z16/z17 ocean tiles 404).
      let found = false;
      for (let up = 1; up <= Math.min(z, 8); up++) {
        const pz = z - up, px = wx >> up, py = y >> up, p = this.tiles.get(`${pz}/${px}/${py}`);
        if (p?.state !== 'ok') continue;
        p.at = now;
        const f = SAT_SIZE / 2 ** up;
        out.push({ z, x, y, t: p, sub: [(wx - (px << up)) * f, (y - (py << up)) * f, f] });
        found = true;
        break;
      }
      // If a high-zoom tile is uncached (e.g. open ocean at z16-17) and no coarser stand-in is cached yet, fetch a z<=12 ancestor.
      if (!found && t?.state === 'miss' && z > 10) {
        const fz = Math.min(z - 2, 12), shift = z - fz, fx = wx >> shift, fy = y >> shift, fk = `${fz}/${fx}/${fy}`;
        const ft = this.tiles.get(fk);
        if (!ft || (ft.state === 'fail' && now - ft.failed > RETRY)) this.want.push([fk, fz, fx, fy, dist]);
      }
    }
    return out;
  }

  pump() {
    this.want.sort((a, b) => a[4] - b[4]);
    for (const [key, z, x, y] of this.want) {
      if (this.busy >= SAT_PARALLEL) break;
      const t = this.tiles.get(key);
      if (t && t.state !== 'fail') continue;
      this.start(key, z, x, y);
    }
    this.want.length = 0;
    if (this.tiles.size > SAT_KEEP) {
      const old = [...this.tiles].filter(([, t]) => t.state !== 'wait').sort((a, b) => a[1].at - b[1].at);
      for (let i = 0; i < old.length && this.tiles.size > SAT_KEEP; i++) { old[i][1].bmp?.close?.(); this.tiles.delete(old[i][0]); }
    }
  }

  start(key, z, x, y) {
    this.tiles.set(key, { state: 'wait', z, at: performance.now(), bmp: null });
    this.busy++;
    fetch(SAT_URL(z, x, y), { credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', signal: AbortSignal.timeout(15000) })
      .then(async (r) => {
        if (r.status === 404 || r.headers.get('blank-tile') === 'true') return 'miss';
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const blob = await r.blob();
        if (!blob.type.startsWith('image/')) throw new Error('not an image');
        return createImageBitmap(blob);
      })
      .then((res) => {
        this.busy = Math.max(0, this.busy - 1);
        const t = this.tiles.get(key) || { z, at: performance.now() };
        if (res === 'miss') {
          Object.assign(t, { state: 'miss', bmp: null });
        } else {
          Object.assign(t, { state: 'ok', bmp: res });
          this.ok = true;
        }
        this.tiles.set(key, t);
        this.onLoad?.();
      })
      .catch(() => {
        this.busy = Math.max(0, this.busy - 1);
        const t = this.tiles.get(key) || { z, at: performance.now() };
        Object.assign(t, { state: 'fail', failed: performance.now() });
        this.tiles.set(key, t);
      });
  }

  dispose() {
    for (const t of this.tiles.values()) t.bmp?.close?.();
    this.tiles.clear();
    this.busy = 0;
  }
}
