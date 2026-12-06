// Pictures of the whole Earth for the view from space: the same cloud-free Sentinel-2 mosaic the ground is
// draped with (world/imagery.js), held as a stack of "clip" levels in one array texture.
//
// Level i holds Web Mercator zoom Z0 + i as a square window of W x W tiles of 256 pixels around the point
// the camera is over (pushed a little toward where it looks), addressed toroidally: a tile's slot is its
// index modulo W, so as the craft moves only the tiles that come into the window are fetched. Zoom 2 is the
// whole world in sixteen tiles and is always there; each level above is twice as sharp and half as wide.
// A second small texture says how far each slot has faded in (0: not there yet). The planet's shader
// (cosmos.js) walks from the sharpest level it wants down to the first one that has the place.
//
// Web Mercator ends at 85.05 degrees; the shader paints the caps beyond that itself.

import * as THREE from 'three/webgpu';

export const GLOBE_Z0 = 2;
const TILE = 256, FADE_S = 0.5, MAX_FLIGHT = 6;
const _dstPos = new THREE.Vector3();
const url = (z, x, y) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/${z}/${y}/${x}.jpg`;

/** Mercator v (0 at 85.05 N, 1 at 85.05 S) of a latitude in degrees. */
export const mercV = (lat) => { const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };

export class GlobeTiles {
  /** levels: how many zooms above Z0 are kept (11 reaches zoom 12, about 30 m a pixel); W: tiles per side of each window. */
  constructor(renderer, W = 6, levels = 11) {
    this.renderer = renderer; this.W = W; this.NL = levels;
    this.texture = null;
    this.mask = new Uint8Array(W * W * levels);
    this.maskTexture = null;
    this.tileTex = new THREE.Texture();
    this.tileTex.format = THREE.RGBAFormat;
    this.tileTex.type = THREE.UnsignedByteType;
    this.tileTex.colorSpace = THREE.SRGBColorSpace;
    this.tileTex.minFilter = this.tileTex.magFilter = THREE.LinearFilter;
    this.tileTex.generateMipmaps = false;
    this.tileTex.flipY = false;
    /** Per level, for the shader: x, y: the window's first tile (unwrapped); z: tiles around the world at this zoom; w: tiles per side in use. */
    this.uniform = Array.from({ length: levels }, () => new THREE.Vector4(0, 0, 1, 0));
    this.levels = Array.from({ length: levels }, (_, i) => ({ z: GLOBE_Z0 + i, tx0: NaN, ty0: NaN, used: 0, slots: new Array(W * W).fill(null) }));      // slot: { key, t0 (arrival, s), done, fails, retryAt }
    this.flying = new Map();        // key -> AbortController while a tile is on its way
    this.ready = [];                // decoded tiles waiting for their upload
    this.maxLevel = 0; this.fading = false; this.time = 0; this.disposed = false;
    this.alloc();
  }

  alloc() {
    const r = this.renderer, S = this.W * TILE;
    this.texture?.dispose();
    this.maskTexture?.dispose();

    const zero = new Uint8Array(S * S * this.NL * 4);
    const tex = new THREE.DataArrayTexture(zero, S, S, this.NL);
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.UnsignedByteType;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.flipY = false;
    tex.needsUpdate = true;
    r.initTexture(tex);
    // Free CPU staging buffer once GPU storage is allocated; copyTextureToTexture updates individual tiles.
    tex.image.data = null;
    this.texture = tex;

    const maskTex = new THREE.DataArrayTexture(this.mask, this.W, this.W, this.NL);
    maskTex.format = THREE.RedFormat;
    maskTex.type = THREE.UnsignedByteType;
    maskTex.wrapS = maskTex.wrapT = THREE.ClampToEdgeWrapping;
    maskTex.minFilter = maskTex.magFilter = THREE.NearestFilter;
    maskTex.generateMipmaps = false;
    maskTex.unpackAlignment = 1;
    maskTex.needsUpdate = true;
    r.initTexture(maskTex);
    this.maskTexture = maskTex;
  }

  /** Send the fade values to their texture. */
  putMask() {
    if (this.maskTexture) this.maskTexture.needsUpdate = true;
  }

  /** Bytes of texture held. */
  get bytes() { return (this.W * TILE) ** 2 * 4 * this.NL; }

  /**
   * Once a frame. lat, lon (degrees): the point of the Earth the windows are centered on; aim: { e, n } how far
   * (as a fraction of a window, about -0.35..0.35) to push them east and north of it, toward where the camera looks;
   * maxLevel: the sharpest level worth having at this height (0 .. levels - 1).
   */
  update(dt, lat, lon, aim, maxLevel) {
    this.time += dt;
    const W = this.W, u = lon / 360 + 0.5, v = mercV(lat);
    this.maxLevel = Math.max(0, Math.min(this.NL - 1, Math.round(maxLevel)));
    for (let i = 0; i < this.NL; i++) {
      const L = this.levels[i], n = 2 ** L.z, used = Math.min(W, n);
      let tx0 = 0, ty0 = 0;
      if (n > W) {
        tx0 = Math.round(u * n - W / 2 + aim.e * W);
        ty0 = Math.max(0, Math.min(n - W, Math.round(v * n - W / 2 - aim.n * W)));
      }
      const active = i <= this.maxLevel ? used : 0;
      this.uniform[i].set(tx0, ty0, n, active);
      if (!active || (L.tx0 === tx0 && L.ty0 === ty0 && L.used === active)) continue;
      L.tx0 = tx0; L.ty0 = ty0; L.used = active;
      for (let dy = 0; dy < used; dy++) for (let dx = 0; dx < used; dx++) {
        const tx = tx0 + dx, ty = ty0 + dy, sx = ((tx % W) + W) % W, sy = ((ty % W) + W) % W, si = sy * W + sx;
        const key = `${L.z}/${((tx % n) + n) % n}/${ty}`, slot = L.slots[si];
        if (slot && slot.key === key) continue;
        // Abort an in-flight request for the evicted slot if nothing else needs it.
        if (slot) { const ac = this.flying.get(slot.key); if (ac) { ac.abort(); this.flying.delete(slot.key); } }
        // The slot holds another tile (the window has moved on): it is blank until this one arrives.
        L.slots[si] = { key, t0: -1, done: false, fails: 0, retryAt: 0, d: Math.hypot(dx - used / 2 + 0.5, dy - used / 2 + 0.5) };
        this.mask[i * W * W + si] = 0; this.maskDirty = true;
      }
    }
    this.request();
    this.upload();
    // Tiles fade in.
    if (this.fading || this.maskDirty) {
      let fading = false;
      for (let i = 0; i <= this.maxLevel; i++) {
        const L = this.levels[i];
        for (let si = 0; si < W * W; si++) {
          const s = L.slots[si];
          if (!s || !s.done) continue;
          const f = Math.min(1, (this.time - s.t0) / FADE_S), b = Math.round(f * 255);
          if (f < 1) fading = true;
          if (this.mask[i * W * W + si] !== b) { this.mask[i * W * W + si] = b; this.maskDirty = true; }
        }
      }
      this.fading = fading;
      if (this.maskDirty) { this.putMask(); this.maskDirty = false; }
    }
  }

  /** Ask for what is missing: coarse levels first, and within a level from the middle out. */
  request() {
    if (this.flying.size >= MAX_FLIGHT) return;
    for (let i = 0; i <= this.maxLevel && this.flying.size < MAX_FLIGHT; i++) {
      const L = this.levels[i], want = [];
      for (let si = 0; si < L.slots.length; si++) {
        const s = L.slots[si];
        if (s && !s.done && this.time >= s.retryAt && !this.flying.has(s.key)) want.push([s, si]);
      }
      want.sort((a, b) => a[0].d - b[0].d);
      for (const [s, si] of want) {
        if (this.flying.size >= MAX_FLIGHT) break;
        this.fetch(i, si, s);
      }
    }
  }
  async fetch(level, si, slot) {
    const key = slot.key, [z, x, y] = key.split('/');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20000);
    this.flying.set(key, ac);
    try {
      const res = await fetch(url(z, x, y), { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ac.signal });
      if (!res.ok) throw new Error(res.status);
      const bmp = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (this.disposed) bmp.close?.();
      else this.ready.push({ level, si, key, bmp });
    } catch {
      if (!ac.signal.aborted) {
        slot.fails = (slot.fails || 0) + 1;
        slot.retryAt = this.time + Math.min(60, 4 * 2 ** (slot.fails - 1));
      }
    } finally {
      clearTimeout(timer);
      if (this.flying.get(key) === ac) this.flying.delete(key);
    }
  }
  /** Put arrived tiles into the texture: a few a frame, via cross-backend copyTextureToTexture. */
  upload() {
    if (!this.ready.length || !this.texture) return;
    const r = this.renderer, W = this.W;
    for (let k = 0; k < 6 && this.ready.length; k++) {
      const t = this.ready.shift(), s = this.levels[t.level].slots[t.si];
      if (s && s.key === t.key && !s.done && t.bmp.width === TILE && t.bmp.height === TILE) {       // (else the window moved on while it was coming)
        this.tileTex.image = t.bmp;
        this.tileTex.needsUpdate = true;
        r.copyTextureToTexture(this.tileTex, this.texture, null, _dstPos.set((t.si % W) * TILE, Math.floor(t.si / W) * TILE, t.level));
        this.tileTex.image = null;
        s.done = true; s.t0 = this.time; this.fading = true;
      }
      t.bmp.close?.();
    }
  }

  /** Is everything asked for there? (For tests and for holding a screenshot.) */
  get pending() {
    let n = this.flying.size + this.ready.length;
    for (let i = 0; i <= this.maxLevel; i++) for (const s of this.levels[i].slots) if (s && !s.done) n++;
    return n;
  }

  dispose() {
    this.disposed = true;
    for (const ac of this.flying.values()) ac.abort();
    this.flying.clear();
    for (const t of this.ready) t.bmp?.close?.();
    this.ready.length = 0;
    this.tileTex?.dispose();
    this.texture?.dispose(); this.maskTexture?.dispose();
  }
}
