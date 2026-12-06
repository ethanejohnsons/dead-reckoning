// Trees. A handful of tree models per species are grown at boot (trunk, limbs,
// and foliage as clusters of leaf cards cut from a drawn leaf texture) and each
// is photographed from 32 directions into an impostor atlas: brightness, bark
// mask, ambient occlusion and coverage in one texture, surface normal and depth
// in the other. In flight almost every tree is one camera-facing card that shows
// the nearest of those views and is lit per pixel from the baked normal and
// depth; the few trees close to the camera are drawn as the real meshes, lit by
// the same code. The shade the trees throw on the ground is drawn from above into
// maps fixed to the ground, which every ground shader reads (see SHADE_VERT below).
//
// Where a tree stands is decided twice. The terrain patch proposes candidates
// (position, species, size) from height, slope, moisture and noise; the vertex
// shader then keeps a candidate only where the satellite picture is dark and
// green, or, where no picture has loaded, where the vegetation rules would grow
// one; and in either case only where the land cover map (world/landcover.js)
// does not say the ground is a field, pasture or prairie.
//
// Everything about a tree changes smoothly with distance, so nothing pops in flight:
//   - fewer trees are drawn far away (treeKeep), and each one left stands for its lost neighbors: it grows a
//     little taller and its card widens to show several crowns side by side (treeSize);
//   - the real mesh and its card swap through a per-pixel dissolve across a band of distance;
//   - the baked views cross-fade in both compass direction and height;
//   - as a card shrinks toward a few pixels it is read from ever coarser mip levels of the atlas, down to one
//     texel a view, and its coverage goes from a crisp silhouette to a soft share: a far forest is a stable
//     textured canopy, not a field of sparkling points;
//   - beyond HAND meters the terrain's fine patches hand each tree over to the far tiles kept here: the same
//     candidates (first FAR_POOL of every patch's list), standing on the terrain as it is drawn out there,
//     blended instead of cut out, and fading into the picture at the tier's range.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { mulberry32, smoothstep, clamp } from '../core/noise.js';
import { ENV } from '../core/env.js';
import * as dem from './dem.js';
import { LAND_HALF, WORLD_HALF, metersPerPixel, REGION } from './geo.js';
import { flatsIn, treeline, oceanWoods, moisture, treeLineTSL, snowLineTSL, seasonAtTSL } from './terrain.js';
import { townsIn, urbanDensity } from './towns.js';
import { skyIrradianceTSL, atmosphereTransmittanceTSL, atmosphereInscatterTSL } from './atmosphere.js';
import { buildingCoverTSL, waterCoverTSL } from './cities.js';
import { landCoverTSL } from './landcover.js';
import { imageryTSL } from './imagery.js';
import { TREE_SHADE_LEVELS, regionHeightTSL, terrainLightTSL, cloudShadowTSL } from './groundlight.js';
import { uSharedVal, uSharedArr as uArr, uSharedTex, tslMaterial, finiteVec3, isWebGPU } from '../render/tsl.js';
// Where the trees stand is worked out in a worker (treeplace.js, through workers.js); here they are only
// handed to the graphics card, as the shared upload budget allows.
import { placeFar, candidates } from './treeplace.js';
import { buffersOf } from './patchbuild.js';
import { pool } from './workers.js';
import { uploads } from '../render/budget.js';
import { perf } from '../render/perf.js';

const NV = 16;                       // tree models
const COLS = 32;                     // atlas views per model (power of two for clean mipmaps)
// Five elevation bands from near-horizon to straight down: elevation (deg), azimuth count, first atlas column.
// Near the zenith cos(el) shrinks the azimuth circle so fewer views cover it tightly; 90° is one top-down view
// rotated continuously in the shader so trees never spin when looking straight down.
const BANDS = [
  { el: 6, n: 8, off: 0 },
  { el: 28, n: 8, off: 8 },
  { el: 52, n: 8, off: 16 },
  { el: 74, n: 7, off: 24 },
  { el: 90, n: 1, off: 31 },
];
const CELL = 9.5;                    // spacing of candidate positions, m
const GRID = 16;                     // each patch indexes its trees in GRID x GRID squares for the near-mesh search
const NEAR_CAP = 1024;               // most real meshes of one model at a time
const FIT = 1.06;                    // margin around a model in its atlas frame
const PATCH = 1024;                  // the terrain patches that propose trees, m
const HAND = 4000, HAND_BAND = 250, HAND_JIT = 600;   // fine patches hand over to the far tiles here (m), each tree at its own distance
const FAR_SIZE = 2048;               // far tiles, m: four patches each
const FAR_POOL = 0.09;               // share of every patch's candidates a far tile holds (those still drawn at HAND)
const FADE_IN = 0.8;                 // seconds a newly built patch or tile takes to appear
const SPLIT = 2.3;                   // the terrain draws a patch of size s out to about SPLIT * 2 s (see chunks.js)

// Quality tiers: share of candidates used, impostor frame size, how far out the real meshes and ground shadows go,
// where thinning starts and how fast it goes (m), and where the trees end (m).
const TIERS = {
  low: { density: 0.4, frame: 64, near: 0, decal: 900, thin: [500, 700], range: 5500 },
  med: { density: 0.7, frame: 96, near: 110, decal: 1700, thin: [600, 800], range: 8500 },
  high: { density: 1, frame: 128, near: 170, decal: 2600, thin: [700, 850], range: 13000 },
  ultra: { density: 1, frame: 128, near: 200, decal: 3200, thin: [850, 1000], range: 16000 },
};
// What the trees keep of their light at the foot and at the top of the crown, in place of screen-space occlusion.
const OCC = [0.52, 0.95];
// The terrain shader darkens woodland in the picture, for the shade under the trees, out to the first of these
// distances, fading by the second (chunks.js: the line that scales `photo` by woodsP). The far trees brighten to match.
const GROUND_SHADE = [3500, 9000];
const NEAR_BAND = 55;                // the mesh and its card dissolve into each other over this many meters
// The maps of the trees' shade: texels across each (by quality tier), and half the width of the innermost (m).
// The outermost reaches as far as the tier's shadows go; the ones between are spaced evenly by ratio.
const SHADE_N = { low: 512, med: 1024, high: 2048, ultra: 2048 }, SHADE_INNER = 128;
const SHADE_REACH = 160;             // a tree this far outside a map can still throw shade into it (m)

// ---------------------------------------------------------------- leaf texture

/**
 * Four foliage cards on one canvas: a spray of small leaves, a spray of larger leaves,
 * a conifer bough (base at the left edge) and hanging strands (hung from the top edge).
 * r: brightness, g: twig, a: coverage. Uploaded premultiplied so its mipmaps average correctly.
 */
function makeLeafTexture() {
  const T = 256, c = document.createElement('canvas'); c.width = c.height = 2 * T;
  const g = c.getContext('2d'), rnd = mulberry32(4242), r = (a, b) => a + (b - a) * rnd();
  const gray = (lum, twig = 0) => `rgb(${Math.round(clamp(lum, 0, 1) * 255)},${twig ? 255 : 0},0)`;
  const leaf = (x, y, ang, len, wid, lum) => {
    g.fillStyle = gray(lum); g.beginPath();
    g.ellipse(x + Math.cos(ang) * len * 0.5, y + Math.sin(ang) * len * 0.5, len * 0.5, wid * 0.5, ang, 0, 6.2832); g.fill();
  };
  const twig = (x0, y0, x1, y1, w) => { g.strokeStyle = gray(0.5, 1); g.lineWidth = w; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); };
  const tile = (i, fn) => { g.save(); g.beginPath(); g.rect((i % 2) * T + 3, (i >> 1) * T + 3, T - 6, T - 6); g.clip(); g.translate((i % 2) * T, (i >> 1) * T); fn(); g.restore(); };

  // A spray is built in three sizes so that it still has a shape when it is small on screen: a handful of
  // sub-sprays with open gaps between them, each a twig with side twigs, each of those lined with leaves.
  const spray = (subs, len) => {
    const cx = T / 2, cy = T / 2;
    for (let i = 0; i < subs; i++) {
      const a = ((i + r(-0.4, 0.4)) / subs) * 6.2832, L = T * r(0.22, 0.45), bright = r(0.45, 1);
      const sx = cx + Math.cos(a) * T * 0.03, sy = cy + Math.sin(a) * T * 0.03;
      const twigs = [[sx, sy, sx + Math.cos(a) * L, sy + Math.sin(a) * L, a]];
      for (let k = 0, n = 2 + ((rnd() * 3) | 0); k < n; k++) {
        const t = r(0.25, 0.8), b = a + (rnd() < 0.5 ? 1 : -1) * r(0.45, 0.95), l2 = L * r(0.3, 0.55), px = sx + Math.cos(a) * L * t, py = sy + Math.sin(a) * L * t;
        twigs.push([px, py, px + Math.cos(b) * l2, py + Math.sin(b) * l2, b]);
      }
      for (const [x0, y0, x1, y1, b] of twigs) {
        twig(x0, y0, x1, y1, 1.8);
        const Lt = Math.hypot(x1 - x0, y1 - y0);
        for (let t = 0.12; t < 1.05; t += (len / Lt) * r(0.3, 0.5)) {
          for (const side of [-1, 1]) leaf(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, b + side * r(0.45, 1.1), len * r(0.8, 1.3), len * r(0.4, 0.55), bright * (0.65 + 0.35 * rnd()) * (0.7 + 0.3 * t));
        }
      }
    }
  };
  const bough = () => {
    const needle = (x, y, a, len, lum) => { g.strokeStyle = gray(lum); g.lineWidth = r(1.4, 2.4); g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len); g.stroke(); };
    const shoot = (x0, y0, a, L, depth) => {
      const x1 = x0 + Math.cos(a) * L, y1 = y0 + Math.sin(a) * L;
      twig(x0, y0, x1, y1, depth ? 1.3 : 2.6);
      if (depth < 2) {
        let side = rnd() < 0.5 ? 1 : -1;
        for (let s = depth ? 0.25 : 0.1; s < 0.93; s += r(0.05, 0.09) * (depth ? 2.4 : 1)) {
          const sub = L * (depth ? 0.34 : 0.43) * Math.sin(Math.PI * Math.pow(0.08 + 0.92 * s, 0.75)) * r(0.75, 1.1);
          shoot(x0 + (x1 - x0) * s, y0 + (y1 - y0) * s, a + side * r(0.75, 1.05), sub, depth + 1);
          side = -side;
        }
      }
      for (let s = 0.03; s < 1; s += 3 / Math.max(L, 3)) {
        const px = x0 + (x1 - x0) * s, py = y0 + (y1 - y0) * s;
        needle(px, py, a + r(0.45, 1.0), T * r(0.028, 0.05), 0.4 + 0.6 * rnd());
        needle(px, py, a - r(0.45, 1.0), T * r(0.028, 0.05), 0.4 + 0.6 * rnd());
      }
      for (let k = 0; k < 7; k++) needle(x1, y1, a + r(-1.1, 1.1), T * r(0.03, 0.055), 0.55 + 0.45 * rnd());
    };
    shoot(T * 0.03, T * 0.5, r(-0.03, 0.03), T * 0.92, 0);
  };
  const strands = () => {
    for (let i = 0; i < 13; i++) {
      const x = T * (0.1 + (0.8 * (i + r(-0.3, 0.3))) / 12), y = T * r(0.05, 0.3), L = T * r(0.5, 0.9) - y * 0.4, sway = r(-0.22, 0.22);
      for (let k = 0; k < 16; k++) leaf(x + r(-11, 11), y + r(-11, 11), r(0, 6.2832), T * r(0.03, 0.05), T * 0.017, 0.45 + 0.55 * rnd());
      let px = x, py = y;
      for (let s = 0; s < L; s += 4) {
        const nx = x + Math.sin(s * 0.03 + i) * 5 + sway * s, ny = y + s;
        if (ny > T - 8) break;
        twig(px, py, nx, ny, 1.1);
        for (const side of [-1, 1]) if (rnd() < 0.9) leaf(nx, ny, Math.PI / 2 + side * r(0.25, 0.75), T * r(0.035, 0.055), T * r(0.013, 0.02), 0.45 + 0.55 * rnd());
        px = nx; py = ny;
      }
    }
  };
  tile(0, () => spray(8, T * 0.044));
  tile(1, () => spray(6, T * 0.078));
  tile(2, bough);
  tile(3, strands);

  const t = new THREE.CanvasTexture(c);
  t.premultiplyAlpha = true; t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.anisotropy = 4;
  return t;
}

// ---------------------------------------------------------------- tree models

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// Directions spread evenly over the sphere, for measuring how much of its surroundings a point inside a crown can see.
const SKY = Array.from({ length: 24 }, (_, i) => { const y = 1 - (2 * (i + 0.5)) / 24, r = Math.sqrt(1 - y * y), a = i * 2.39996; return [r * Math.cos(a), y, r * Math.sin(a)]; });

/** Collects the triangles of one tree. Vertex extras: how open the point is (see sky), brightness, bark (1) or foliage (0). */
class Builder {
  constructor(seed) {
    this.rnd = mulberry32(seed);
    this.P = []; this.N = []; this.UV = []; this.A = []; this.I = [];
    this.lobes = [];                     // foliage masses as ellipsoids [cx, cy, cz, rx, ry, rz]
    this.dense = 0.3;                    // how fast light dies inside a mass, per meter
  }
  r(a = 0, b = 1) { return a + (b - a) * this.rnd(); }
  dir() { const y = this.r(-1, 1), a = this.r(0, 6.2832), s = Math.sqrt(1 - y * y); return [s * Math.cos(a), y, s * Math.sin(a)]; }
  vert(p, n, u, v, open, lum, bark) { this.P.push(p[0], p[1], p[2]); this.N.push(n[0], n[1], n[2]); this.UV.push(u, v); this.A.push(open, lum, bark); return this.P.length / 3 - 1; }

  /**
   * What a point sees through the foliage masses around it: n, the middle of the open directions (a "bent normal"),
   * and open, the share of all directions that are clear: 0.5 on the surface of a mass, less inside or beneath one.
   */
  sky(p) {
    let sx = 0, sy = 0, sz = 0, open = 0;
    for (const d of SKY) {
      let path = 0;
      for (const l of this.lobes) {
        const qx = (p[0] - l[0]) / l[3], qy = (p[1] - l[1]) / l[4], qz = (p[2] - l[2]) / l[5], mx = d[0] / l[3], my = d[1] / l[4], mz = d[2] / l[5];
        // the solid heart of a mass lies a little inside its leafy surface (0.72 = 0.85 squared)
        const a = mx * mx + my * my + mz * mz, b = qx * mx + qy * my + qz * mz, disk = b * b - a * (qx * qx + qy * qy + qz * qz - 0.72);
        if (disk <= 0) continue;
        const root = Math.sqrt(disk);
        path += Math.max((-b + root) / a, 0) - Math.max((-b - root) / a, 0);
      }
      const T = Math.exp(-this.dense * path), w = d[1] < 0 ? T * 0.45 : T;      // the ground gives less light than the sky
      open += T; sx += d[0] * w; sy += d[1] * w; sz += d[2] * w;
    }
    return { n: norm([sx, sy, sz]), open: open / SKY.length };
  }

  /** A tapered limb from a to b. */
  limb(a, b, ra, rb, sides = 5) {
    const ax = norm(sub(b, a)), s1 = norm(cross(ax, Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0])), s2 = cross(ax, s1);
    const base = this.P.length / 3, lum = this.r(0.8, 1.1);
    for (let k = 0; k < 2; k++) {
      const open = Math.min(this.sky(k ? b : a).open * 1.25, 1);
      for (let i = 0; i < sides; i++) {
        const t = (i / sides) * 6.2832, n = add(mul(s1, Math.cos(t)), mul(s2, Math.sin(t)));
        this.vert(add(k ? b : a, mul(n, k ? rb : ra)), n, 0.01, 0.01, open, lum * (0.85 + 0.3 * ((i * 7) % 3) / 2), 1);
      }
    }
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      this.I.push(base + i, base + sides + i, base + j, base + j, base + sides + i, base + sides + j);
    }
  }

  /** One foliage card: center c, half-axes U and V, a tile of the leaf texture. shade gives each corner [normal, openness]. */
  card(c, U, V, tile, shade, lum = 1) {
    const flip = tile < 2 && this.rnd() < 0.5, u0 = (tile % 2) * 0.5, v0 = 1 - ((tile >> 1) + 1) * 0.5, m = 0.012;
    const idx = [];
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const p = [c[0] + U[0] * sx + V[0] * sy, c[1] + U[1] * sx + V[1] * sy, c[2] + U[2] * sx + V[2] * sy];
      const fu = flip ? 1 - (sx + 1) / 2 : (sx + 1) / 2, sh = shade(p);
      idx.push(this.vert(p, sh, u0 + m + fu * (0.5 - 2 * m), v0 + m + ((sy + 1) / 2) * (0.5 - 2 * m), sh[3], lum, 0));
    }
    this.I.push(idx[0], idx[1], idx[2], idx[0], idx[2], idx[3]);
  }

  /**
   * A clump of foliage: several cards through one point at different angles.
   * o.flat tips them toward horizontal layers, o.star adds conifer boughs laid out from the center,
   * o.hang drops strands below it.
   */
  cluster(c, cr, o) {
    // The clump takes its light from where it sits in the crown; each corner leans out from the clump's center,
    // so the crown has a lit side and every clump on it a highlight.
    // Each card also keeps a little of its own facing, so the cards of a clump catch the light differently.
    const s = this.sky(c);
    const shader = (cn) => {
      const k = (cn[0] * s.n[0] + cn[1] * s.n[1] + cn[2] * s.n[2] < 0 ? -1 : 1) * 0.4;
      return (p) => {
        const out = norm(sub(p, c)), n = norm([s.n[0] + out[0] * 0.6 + cn[0] * k, s.n[1] + out[1] * 0.6 + cn[1] * k, s.n[2] + out[2] * 0.6 + cn[2] * k]);
        const face = out[0] * s.n[0] + out[1] * s.n[1] + out[2] * s.n[2];
        return [n[0], n[1], n[2], clamp(s.open * 1.25 * (0.85 + 0.4 * face), 0, 1)];
      };
    };
    const lum = this.r(0.74, 1.18);
    for (let k = 0; k < (o.star || 0); k++) {
      // a conifer bough laid out from the center of the clump
      const a = ((k + this.r(-0.3, 0.3)) / o.star) * 6.2832, tilt = this.r(-0.3, 0.5);
      const d = norm([Math.cos(a), tilt, Math.sin(a)]), side = norm(cross(d, [0, 1, 0])), roll = this.r(-0.6, 0.6);
      const V = add(mul(side, Math.cos(roll)), mul(cross(side, d), Math.sin(roll)));
      const L = cr * this.r(0.95, 1.35);
      this.card(add(c, mul(d, L * 0.5)), mul(d, L * 0.56), mul(V, L * 0.44), 2, shader(cross(d, V)), lum * this.r(0.9, 1.1));
    }
    for (let k = 0; k < (o.cards ?? 4); k++) {
      const off = mul(this.dir(), cr * 0.22);
      let n = this.dir();
      if (o.flat) n = norm([n[0] * (1 - o.flat), n[1] + (n[1] < 0 ? -1 : 1) * o.flat * 1.6, n[2] * (1 - o.flat)]);
      if (o.upright) n = norm([n[0], n[1] * (1 - o.upright), n[2]]);
      let U = norm(cross(n, Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0])), V = cross(n, U);
      if (!o.upright) { const t = this.r(0, 6.2832), cs = Math.cos(t), sn = Math.sin(t); [U, V] = [add(mul(U, cs), mul(V, sn)), add(mul(V, cs), mul(U, -sn))]; }
      const hw = cr * this.r(0.9, 1.25), hh = cr * this.r(0.9, 1.25) * (o.tall || 1);
      this.card(add(c, off), mul(U, hw), mul(V, hh), o.tile || 0, shader(n), lum * this.r(0.9, 1.1));
    }
    for (let k = 0; k < (o.hang || 0); k++) {
      const a = this.r(0, 6.2832), U = [Math.cos(a), 0, Math.sin(a)], hh = o.hangLen * this.r(0.75, 1.2);
      const top = add(c, [this.r(-0.3, 0.3) * cr, cr * 0.35, this.r(-0.3, 0.3) * cr]);
      this.card(add(top, [0, -hh, 0]), mul(U, cr * this.r(0.85, 1.2)), [0, hh, 0], 3, shader([-U[2], 0, U[0]]), lum * this.r(0.9, 1.1));
    }
  }
}

/** A tree whose crown is a group of rounded masses: every broadleaf here, and the old conifers. */
function lobed(seed, o) {
  const B = new Builder(seed), H = o.H;
  const lobes = o.lobes(B, H);
  B.lobes = lobes; B.dense = o.dense || 0.3;
  // trunk: three slightly bent lengths, flared at the foot
  const topY = H * (o.trunkTop || 0.7), tr = o.trunkR;
  const k1 = [B.r(-1, 1) * tr * 0.8, topY * 0.4, B.r(-1, 1) * tr * 0.8], k2 = [B.r(-1, 1) * tr * 1.5, topY * 0.75, B.r(-1, 1) * tr * 1.5], k3 = [k2[0] * 1.2, topY, k2[2] * 1.2];
  if (!o.stems) {
    B.limb([0, -0.6, 0], k1, tr * 1.3, tr * 0.9, 7); B.limb(k1, k2, tr * 0.9, tr * 0.62, 6); B.limb(k2, k3, tr * 0.62, tr * 0.25, 5);
  }
  const trunkAt = (y) => { const t = clamp(y / topY, 0, 1); return t < 0.4 ? mul(k1, t / 0.4) : t < 0.75 ? add(k1, mul(sub(k2, k1), (t - 0.4) / 0.35)) : add(k2, mul(sub(k3, k2), (t - 0.75) / 0.25)); };
  lobes.forEach((l, li) => {
    const c = [l[0], l[1], l[2]], reach = Math.hypot(l[0], l[2]);
    // a limb carries each mass: from the trunk, or from the ground for a many-stemmed shrub
    const from = o.stems ? [l[0] * 0.15, -0.4, l[2] * 0.15] : trunkAt(Math.max(l[1] - reach * 0.75 - l[4] * 0.3, H * 0.12));
    const mid = add(mul(add(from, c), 0.5), [0, reach * 0.12, 0]), lr = tr * (o.stems ? 0.5 : 0.36);
    B.limb(from, mid, lr, lr * 0.7, 5); B.limb(mid, c, lr * 0.7, lr * 0.3, 4);
    for (let i = 0; i < o.per; i++) {
      for (let tries = 0; tries < 4; tries++) {
        const d = B.dir(); d[1] = Math.abs(d[1]) * 1.25 - 0.3; const dn = norm(d), k = B.r(0.7, 1.0);
        const p = [c[0] + dn[0] * l[3] * k, c[1] + dn[1] * l[4] * k, c[2] + dn[2] * l[5] * k];
        let buried = false;
        for (let m = 0; m < lobes.length && !buried; m++) if (m !== li) { const q = lobes[m]; buried = ((p[0] - q[0]) / q[3]) ** 2 + ((p[1] - q[1]) / q[4]) ** 2 + ((p[2] - q[2]) / q[5]) ** 2 < 0.5; }
        if (buried && tries < 3) continue;
        B.cluster(p, o.cr * H * B.r(0.8, 1.25), o.leaf);
        // a twig out to the clump, where the crown is open enough to see it
        if (o.twigs && B.rnd() < o.twigs) B.limb(c, p, lr * 0.22, lr * 0.08, 3);
        break;
      }
    }
  });
  return B;
}

/** A conifer with a single leader and whorls of boughs. */
function whorled(seed, o) {
  const B = new Builder(seed), H = o.H;
  const reach = (t) => H * o.spread * Math.pow(Math.max(1 - (t - o.base) / (1 - o.base), 0), o.pow) + 0.3;
  // for the light, the crown is a stack of disks narrowing to the tip
  B.lobes = Array.from({ length: 6 }, (_, k) => { const t = o.base + ((1 - o.base) * (k + 0.5)) / 6, r = reach(t) * 0.8; return [0, t * H, 0, r, (((1 - o.base) * H) / 6) * 0.9, r]; });
  B.dense = o.dense || 0.4;
  B.limb([0, -0.6, 0], [0, H * 0.5, 0], o.trunkR * 1.15, o.trunkR * 0.6, 7);
  B.limb([0, H * 0.5, 0], [0, H * 0.97, 0], o.trunkR * 0.6, 0.04, 5);
  const shade = (p) => {
    const s = B.sky(p), rr = Math.hypot(p[0], p[2]) || 1, n = norm([s.n[0] + (p[0] / rr) * 0.45, s.n[1] + 0.25, s.n[2] + (p[2] / rr) * 0.45]);
    return [n[0], n[1], n[2], Math.min(s.open * 1.25, 1)];
  };
  for (let t = o.base; t < 0.965; t += o.step * B.r(0.8, 1.2)) {
    const y = t * H, n = o.per + (B.rnd() < 0.4 ? 1 : 0), a0 = B.r(0, 6.2832), Lw = reach(t);
    for (let i = 0; i < n; i++) {
      if (B.rnd() < (o.gaps || 0)) continue;                      // a lost bough leaves a gap
      const a = a0 + (i / n) * 6.2832 + B.r(-0.3, 0.3), rise = o.rise + B.r(-0.2, 0.2), L = Lw * B.r(0.7, 1.15);
      const d = norm([Math.cos(a) * Math.cos(rise), Math.sin(rise), Math.sin(a) * Math.cos(rise)]), side = [-Math.sin(a), 0, Math.cos(a)], up = cross(side, d);
      const c = add([0, y + B.r(-0.4, 0.4) * o.step * H, 0], mul(d, L * 0.5)), lum = B.r(0.78, 1.15);
      B.card(c, mul(d, L * 0.52), mul(side, L * o.width), 2, shade, lum);
      B.card(add(c, mul(up, L * 0.05)), mul(d, L * 0.52), mul(up, L * o.width * 0.6), 2, shade, lum * 0.92);
    }
  }
  // the leader
  for (let i = 0; i < 3; i++) { const a = (i / 3) * Math.PI + B.r(0, 0.4); B.card([0, H * 0.93, 0], [Math.cos(a) * H * 0.05, 0, Math.sin(a) * H * 0.05], [0, H * 0.085, 0], 0, shade); }
  return B;
}

const ring = (B, H, n, y0, y1, d0, d1, rx, ry) => Array.from({ length: n }, (_, i) => {
  const a = ((i + B.r(-0.3, 0.3)) / n) * 6.2832, d = H * B.r(d0, d1), k = B.r(0.85, 1.18);
  return [Math.cos(a) * d, H * B.r(y0, y1), Math.sin(a) * d, H * rx * k, H * ry * B.r(0.9, 1.1), H * rx * k];
});

// leaf and bark colors are linear albedo; tint is how far the foliage follows the color of the picture under it;
// dense is how fast light dies inside the crown's masses (per meter); fall and fall2, on the trees that lose their
// leaves, the two colors they turn (each tree takes one, see treeLeaf).
const SPECIES = [
  // 0-2 broadleaved forest trees (oak, maple, ash): tiers of fine foliage, very dark; the third is the tall, high-crowned forest form
  { leaf: [0.068, 0.112, 0.036], bark: [0.085, 0.075, 0.06], tint: 0.6, fall: [0.34, 0.11, 0.03], fall2: [0.42, 0.19, 0.04],
    make: () => lobed(11, { dense: 0.28, H: 21, trunkR: 0.34, trunkTop: 0.72, cr: 0.095, per: 11, twigs: 0.2, leaf: { cards: 5, flat: 0.3, tile: 0 },
      lobes: (B, H) => [[B.r(-1, 1), H * 0.77, B.r(-1, 1), H * 0.2, H * 0.17, H * 0.2], ...ring(B, H, 5, 0.45, 0.66, 0.14, 0.21, 0.18, 0.15)] }) },
  { leaf: [0.063, 0.106, 0.037], bark: [0.085, 0.075, 0.06], tint: 0.6, fall: [0.42, 0.08, 0.03], fall2: [0.52, 0.23, 0.03],
    make: () => lobed(12, { dense: 0.28, H: 18, trunkR: 0.3, trunkTop: 0.7, cr: 0.1, per: 11, twigs: 0.2, leaf: { cards: 5, flat: 0.3, tile: 0 },
      lobes: (B, H) => [[H * 0.07, H * 0.79, -H * 0.03, H * 0.2, H * 0.16, H * 0.2], [-H * 0.12, H * 0.68, H * 0.08, H * 0.18, H * 0.15, H * 0.18], ...ring(B, H, 4, 0.42, 0.6, 0.18, 0.25, 0.19, 0.155)] }) },
  { leaf: [0.070, 0.110, 0.034], bark: [0.09, 0.08, 0.065], tint: 0.6, fall: [0.46, 0.31, 0.04], fall2: [0.30, 0.09, 0.06],
    make: () => lobed(13, { dense: 0.28, H: 25, trunkR: 0.36, trunkTop: 0.8, cr: 0.078, per: 11, twigs: 0.25, leaf: { cards: 5, flat: 0.3, tile: 0 },
      lobes: (B, H) => [[B.r(-1, 1), H * 0.83, B.r(-1, 1), H * 0.16, H * 0.13, H * 0.16], ...ring(B, H, 4, 0.6, 0.76, 0.1, 0.16, 0.14, 0.12)] }) },
  // 3-4 tall forest conifers: one with hanging foliage (hemlock, cedar) and a narrow one, both standing above the canopy
  { leaf: [0.090, 0.114, 0.036], bark: [0.10, 0.075, 0.055], tint: 0.45,
    make: () => lobed(21, { dense: 0.20, H: 31, trunkR: 0.42, trunkTop: 0.9, cr: 0.062, per: 8, twigs: 0.6, leaf: { cards: 3, flat: 0.4, tile: 0, hang: 2, hangLen: 1.9 },
      lobes: (B, H) => [[0, H * 0.92, 0, H * 0.1, H * 0.08, H * 0.1], ...ring(B, H, 3, 0.74, 0.86, 0.08, 0.14, 0.1, 0.08), ...ring(B, H, 3, 0.55, 0.7, 0.1, 0.17, 0.095, 0.075)] }) },
  { leaf: [0.068, 0.106, 0.041], bark: [0.11, 0.10, 0.09], tint: 0.45,
    make: () => lobed(22, { dense: 0.24, H: 28, trunkR: 0.36, trunkTop: 0.93, cr: 0.058, per: 8, twigs: 0.5, leaf: { cards: 4, flat: 0.3, tile: 0 },
      lobes: (B, H) => Array.from({ length: 8 }, (_, i) => { const t = i / 7, a = i * 2.4, d = H * (0.13 - 0.1 * t); return [Math.cos(a) * d, H * (0.46 + 0.5 * t), Math.sin(a) * d, H * (0.1 - 0.035 * t), H * 0.07, H * (0.1 - 0.035 * t)]; }) }) },
  // 5 small broadleaved understory tree, 6 brush (juniper and sagebrush country): gray-green, rounded, many stems
  { leaf: [0.076, 0.132, 0.041], bark: [0.08, 0.07, 0.055], tint: 0.6, fall: [0.40, 0.09, 0.03], fall2: [0.46, 0.17, 0.03],
    make: () => lobed(31, { dense: 0.37, H: 8.5, trunkR: 0.16, trunkTop: 0.55, cr: 0.16, per: 8, twigs: 0.1, leaf: { cards: 4, flat: 0.2, tile: 1 },
      lobes: (B, H) => [[0, H * 0.72, 0, H * 0.3, H * 0.24, H * 0.3], ...ring(B, H, 4, 0.42, 0.58, 0.22, 0.3, 0.27, 0.2)] }) },
  { leaf: [0.080, 0.108, 0.052], bark: [0.11, 0.095, 0.08], tint: 0.4,
    make: () => lobed(32, { dense: 0.42, H: 6.5, trunkR: 0.11, stems: 1, cr: 0.17, per: 8, twigs: 0.3, leaf: { cards: 4, flat: 0.25, tile: 0 },
      lobes: (B, H) => [[0, H * 0.7, 0, H * 0.3, H * 0.25, H * 0.3], ...ring(B, H, 3, 0.48, 0.62, 0.2, 0.3, 0.27, 0.21)] }) },
  // 7-8 young pine: a dense cone to the ground
  { leaf: [0.048, 0.094, 0.054], bark: [0.085, 0.06, 0.045], tint: 0.3,
    make: () => whorled(41, { dense: 0.37, H: 15, trunkR: 0.2, base: 0.07, spread: 0.3, pow: 0.85, step: 0.066, per: 6, rise: 0.32, width: 0.44, gaps: 0.1 }) },
  { leaf: [0.046, 0.090, 0.054], bark: [0.085, 0.06, 0.045], tint: 0.3,
    make: () => whorled(42, { dense: 0.37, H: 19, trunkR: 0.25, base: 0.12, spread: 0.25, pow: 0.7, step: 0.06, per: 6, rise: 0.22, width: 0.46, gaps: 0.16 }) },
  // 9 mature pine (ponderosa): a bare lower trunk under a ragged, heavy-limbed crown; 10 a dense dark windbreak conifer
  { leaf: [0.050, 0.092, 0.050], bark: [0.08, 0.058, 0.045], tint: 0.25,
    make: () => lobed(51, { dense: 0.28, H: 30, trunkR: 0.42, trunkTop: 0.9, cr: 0.07, per: 9, twigs: 0.5, leaf: { star: 3, cards: 3, tile: 2 },
      lobes: (B, H) => [[H * 0.02, H * 0.88, 0, H * 0.14, H * 0.1, H * 0.14], ...ring(B, H, 4, 0.68, 0.8, 0.1, 0.19, 0.14, 0.09), ...ring(B, H, 4, 0.48, 0.62, 0.13, 0.22, 0.13, 0.085)] }) },
  { leaf: [0.048, 0.090, 0.046], bark: [0.085, 0.065, 0.05], tint: 0.25,
    make: () => lobed(52, { dense: 0.39, H: 19, trunkR: 0.4, trunkTop: 0.6, cr: 0.11, per: 10, twigs: 0.05, leaf: { star: 2, cards: 3, tile: 2 },
      lobes: (B, H) => [[0, H * 0.8, 0, H * 0.2, H * 0.18, H * 0.2], ...ring(B, H, 4, 0.52, 0.66, 0.16, 0.24, 0.2, 0.16), ...ring(B, H, 5, 0.22, 0.36, 0.2, 0.28, 0.19, 0.15)] }) },
  // 11 Douglas fir: a tall narrow spire with drooping tiers
  { leaf: [0.038, 0.078, 0.054], bark: [0.075, 0.06, 0.05], tint: 0.25,
    make: () => whorled(61, { dense: 0.37, H: 31, trunkR: 0.34, base: 0.16, spread: 0.2, pow: 0.72, step: 0.05, per: 5, rise: -0.22, width: 0.4, gaps: 0.08 }) },
  // 12 Lombardy poplar (it also stands in for aspen and birch), 13 willow, 14-15 broad field and town trees (ash, cottonwood)
  { leaf: [0.110, 0.175, 0.052], bark: [0.16, 0.15, 0.13], tint: 0.35, fall: [0.48, 0.36, 0.05], fall2: [0.46, 0.29, 0.04],
    make: () => lobed(71, { dense: 0.28, H: 27, trunkR: 0.3, trunkTop: 0.95, cr: 0.045, per: 9, twigs: 0, leaf: { cards: 3, upright: 0.85, tall: 1.7, tile: 1 },
      lobes: (B, H) => Array.from({ length: 7 }, (_, i) => { const t = i / 6, w = 0.058 * Math.pow(Math.sin(Math.PI * (0.12 + 0.82 * Math.pow(t, 0.8))), 0.6) + 0.01; return [B.r(-0.3, 0.3), H * (0.17 + 0.76 * t), B.r(-0.3, 0.3), H * w, H * 0.085, H * w]; }) }) },
  { leaf: [0.136, 0.195, 0.080], bark: [0.12, 0.11, 0.095], tint: 0.35, fall: [0.28, 0.26, 0.05], fall2: [0.30, 0.23, 0.04],
    make: () => lobed(81, { dense: 0.26, H: 13, trunkR: 0.34, trunkTop: 0.4, cr: 0.12, per: 8, twigs: 0.3, leaf: { cards: 2, flat: 0.5, tile: 0, hang: 2, hangLen: 2.3 },
      lobes: (B, H) => [[0, H * 0.78, 0, H * 0.3, H * 0.19, H * 0.3], ...ring(B, H, 5, 0.58, 0.7, 0.26, 0.34, 0.27, 0.18)] }) },
  { leaf: [0.086, 0.150, 0.043], bark: [0.095, 0.085, 0.07], tint: 0.4, fall: [0.42, 0.32, 0.05], fall2: [0.40, 0.24, 0.04],
    make: () => lobed(91, { dense: 0.30, H: 16, trunkR: 0.4, trunkTop: 0.55, cr: 0.11, per: 12, twigs: 0.15, leaf: { cards: 4, tile: 1 },
      lobes: (B, H) => [[0, H * 0.76, 0, H * 0.27, H * 0.2, H * 0.27], ...ring(B, H, 5, 0.46, 0.64, 0.2, 0.28, 0.24, 0.19)] }) },
  { leaf: [0.078, 0.140, 0.046], bark: [0.095, 0.085, 0.07], tint: 0.4, fall: [0.44, 0.31, 0.05], fall2: [0.48, 0.22, 0.04],
    make: () => lobed(92, { dense: 0.30, H: 12.5, trunkR: 0.34, trunkTop: 0.5, cr: 0.13, per: 11, twigs: 0.15, leaf: { cards: 4, tile: 1 },
      lobes: (B, H) => [[H * 0.05, H * 0.74, 0, H * 0.3, H * 0.21, H * 0.3], ...ring(B, H, 4, 0.44, 0.6, 0.24, 0.32, 0.28, 0.21)] }) },
];

/** Grow every model. Each comes back with its geometry and the measurements the shaders need. */
function buildVariants() {
  return SPECIES.map((sp) => {
    const B = sp.make(), pos = new Float32Array(B.P), n = pos.length / 3;
    let rc = 0, top = 0;
    for (let i = 0; i < n; i++) { rc = Math.max(rc, Math.hypot(pos[i * 3], pos[i * 3 + 2])); top = Math.max(top, pos[i * 3 + 1]); }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(B.N), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(B.UV), 2));
    geo.setAttribute('aVtx', new THREE.BufferAttribute(new Float32Array(B.A), 3));
    geo.setIndex(B.I);
    const hc = top / 2;
    return {
      geo, tris: B.I.length / 3, height: top,
      rc: rc * FIT, hc, R: Math.hypot(rc, hc) * 1.02,
      leaf: sp.leaf, bark: sp.bark, tint: sp.tint, fall: sp.fall, fall2: sp.fall2 || sp.fall,
    };
  });
}

// ---------------------------------------------------------------- TSL shaders

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const ZERO_V4 = new THREE.Vector4(0, 0, 0, 0);
const NEVER = 1e9;
const NEVER_V4 = new THREE.Vector4(NEVER, NEVER, NEVER, NEVER);

// Reversed smoothstep(hi, lo, x) as 1 - smoothstep(lo, hi, x) so low < high holds strictly in WGSL.
const revSmooth = (hi, lo, x) => TSL.float(1.0).sub(TSL.smoothstep(lo, hi, x));

// Atlas textures are RenderTargets rendered with OrthographicCamera(0, W, H, 0): flip V for TSL unified top-left RenderTarget UV.
const sampleAtlas = (tex, uv, lod) => tex.sample(TSL.vec2(uv.x, uv.y.oneMinus())).level(lod);

// Per-mesh uniforms replacing WebGL-only high-divisor InstancedBufferAttribute (aP, aQ).
const makePatchP = () => TSL.uniform(new THREE.Vector4()).onObjectUpdate(({ object }) => object.userData.treeP || ZERO_V4);
const makeTileQ = () => TSL.uniform(new THREE.Vector4(NEVER, NEVER, NEVER, NEVER)).onObjectUpdate(({ object }) => object.userData.treeQ || NEVER_V4);

const BakeOut = TSL.struct({ oA: 'vec4', oB: 'vec4' });

/** MRT (count: 2) foliage impostor atlas baker: oA = (lum, bark, open, 1), oB = (normal * 0.5 + 0.5, depth * 0.5 + 0.5). */
function makeBakeMaterial(tLeaf) {
  const vN = TSL.varying(TSL.vec3(0.0, 1.0, 0.0), 'vBakeN');
  const vVtx = TSL.varying(TSL.vec3(0.0), 'vBakeVtx');
  const vUv = TSL.varying(TSL.vec2(0.0), 'vBakeUv');
  const vDepth = TSL.varying(TSL.float(0.0), 'vBakeDepth');

  const mat = tslMaterial({ side: THREE.DoubleSide, blending: THREE.NoBlending });
  mat.vertexNode = TSL.Fn(() => {
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0));
    vN.assign(TSL.normalLocal);
    vVtx.assign(TSL.attribute('aVtx', 'vec3'));
    vUv.assign(TSL.uv());
    vDepth.assign(wp.z);
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
  })();
  const compute = TSL.Fn(() => {
    const t = tLeaf.sample(vUv);
    const bark = vVtx.z;
    TSL.If(TSL.max(t.a, bark).lessThan(0.5), () => { TSL.Discard(); });
    const k = TSL.float(1.0).div(TSL.max(t.a, 0.004));
    const oA = TSL.vec4(
      TSL.clamp(TSL.mix(t.r.mul(k), 0.77, bark).mul(vVtx.y).mul(0.8), 0.0, 1.0),
      TSL.max(bark, t.g.mul(k)),
      vVtx.x,
      1.0,
    );
    const oB = TSL.vec4(
      TSL.normalize(vN).mul(0.5).add(0.5),
      TSL.clamp(vDepth.mul(0.5).add(0.5), 0.0, 1.0),
    );
    return BakeOut(oA, oB);
  })();
  const res = compute.toVar();
  mat.fragmentNode = TSL.outputStruct(res.get('oA'), res.get('oB'));
  return mat;
}

/** Shared TSL vertex & fragment helpers for impostors, near meshes and shade maps. */
function makeTreeHelpers(uni) {
  // Share of the candidates still drawn at a distance: all of them close in, falling as 1 / distance squared.
  const treeKeep = TSL.Fn(([d]) => {
    const t = TSL.max(d.sub(uni.uLod.y), 0.0).div(uni.uLod.z);
    return TSL.float(1.0).div(t.mul(t).add(1.0));
  });

  // 0 for a tree thinned out at this distance; the last few shrink away instead of popping.
  const treeGrow = TSL.Fn(([rank, keep]) => {
    const D = TSL.max(uni.uLod.x.mul(keep), 1.0e-5);
    return TSL.float(1.0).sub(TSL.smoothstep(D.mul(0.8), D, rank));
  });

  // A number 0..1 that belongs to the tree (its rank is stored in 16 bits, the same in every buffer that holds it).
  const treeHash = TSL.Fn(([rank, k]) => TSL.fract(TSL.floor(rank.mul(65535.0).add(0.5)).mul(k)));

  // What a tree left standing among thinned-out neighbors makes up for them: x height scale, y crown count.
  const treeSize = TSL.Fn(([keep, solitary]) => {
    const hs = TSL.min(TSL.pow(keep, -0.2), 1.8);
    return TSL.vec2(hs, TSL.mix(TSL.max(TSL.inverseSqrt(keep).div(hs), 1.0), 1.0, solitary));
  });

  // How wooded a color from the picture is: returns vec2(woods, shadowed).
  const woodsIn = TSL.Fn(([c, ruleDense, level]) => {
    const lum = TSL.dot(c, TSL.vec3(0.3, 0.55, 0.15));
    const rule = TSL.smoothstep(0.25, 0.6, ruleDense);
    const shadowed = TSL.max(
      revSmooth(0.04, 0.022, lum).mul(TSL.step(TSL.max(c.r, c.g).mul(1.05), c.b)).mul(rule),
      revSmooth(0.016, 0.009, lum).mul(level),
    );
    const green = TSL.step(c.r, c.g.mul(1.1)).mul(TSL.step(c.b, c.g.mul(rule.mul(0.3).add(1.15))));
    const woods = TSL.max(revSmooth(rule.mul(0.015).add(0.05), rule.mul(0.008).add(0.024), lum).mul(green), shadowed);
    return TSL.vec2(woods, shadowed);
  });

  // The same at a point on the ground (none where the map says open country); -1 where no picture has loaded.
  const woodsAt = TSL.Fn(([xz, ruleDense]) => {
    const im = imageryTSL(xz, TSL.float(0.0)).toVar();
    const lc = landCoverTSL(xz).toVar();
    const w = woodsIn(im.rgb, ruleDense, TSL.float(1.0)).x;
    return TSL.select(im.a.lessThan(0.5), TSL.float(-1.0), w.mul(TSL.float(1.0).sub(lc.y.mul(TSL.float(1.0).sub(lc.x)))));
  });

  // The picture a tree is judged by: level follows distance, blended smoothly between levels.
  const treePicture = TSL.Fn(([xz, d]) => {
    const lv = TSL.clamp(TSL.log2(TSL.max(d, 1.0).div(3000.0)), 0.0, 3.0);
    const l0 = TSL.floor(lv);
    const f = lv.sub(l0);
    const a = imageryTSL(xz, l0).toVar();
    TSL.If(f.greaterThan(0.01).and(a.a.greaterThan(0.5)), () => {
      const b = imageryTSL(xz, l0.add(1.0));
      TSL.If(b.a.greaterThan(0.5), () => {
        a.assign(TSL.mix(a, b, f));
      });
    });
    return a;
  });

  // Does a tree stand here? Populates { kept, pic, dense } as mutable vars inside the caller's Fn.
  function evalTreeKept(base, d, rank, flags, ground) {
    const kept = TSL.float(0.0).toVar();
    const pic = TSL.vec3(-1.0).toVar();
    const dense = TSL.float(0.0).toVar();
    TSL.If(buildingCoverTSL(base.xz).lessThanEqual(0.5).and(waterCoverTSL(base.xz).lessThanEqual(0.5)), () => {
      const ruleDense = ground.w;
      const solitary = TSL.mod(flags, 2.0);
      const rule = TSL.mod(TSL.floor(flags.mul(0.5)), 2.0);
      const lc = landCoverTSL(base.xz).toVar();
      const open = lc.y.mul(TSL.float(1.0).sub(lc.x));
      const im = treePicture(base.xz, d).toVar();
      TSL.If(im.a.greaterThan(0.5), () => {
        const W = TSL.vec3(0.3, 0.55, 0.15);
        const lum = TSL.dot(im.rgb, W);
        const green = TSL.step(im.r, im.g.mul(1.1)).mul(TSL.step(im.b, im.g.mul(1.15)));
        const slopeLen = TSL.length(ground.xy).mul(2.0);
        const wi = woodsIn(im.rgb, ruleDense, TSL.float(1.0).sub(TSL.smoothstep(0.12, 0.3, slopeLen)));
        const woods = wi.x.toVar();
        const shadowed = wi.y;
        const moist = ENV.tRegion.sample(base.xz.div(ENV.uWxHalf.mul(2.0)).add(0.5)).level(0).g;
        const tlHere = treeLineTSL(base.xz);
        const crop = TSL.float(1.0).sub(TSL.smoothstep(0.44, 0.62, moist))
          .mul(TSL.float(1.0).sub(TSL.smoothstep(0.05, 0.12, slopeLen)))
          .mul(TSL.float(1.0).sub(TSL.smoothstep(tlHere.sub(1560.0), tlHere.sub(1160.0), base.y)));
        woods.mulAssign(TSL.mix(1.0, revSmooth(0.026, 0.014, lum), crop.mul(TSL.float(1.0).sub(lc.x))));
        woods.assign(TSL.max(woods.mul(TSL.float(1.0).sub(open)), lc.x.mul(green).mul(revSmooth(0.085, 0.055, lum)).mul(0.9)));
        const lumW = TSL.dot(imageryTSL(base.xz, TSL.float(3.0)).rgb, W);
        const line = TSL.smoothstep(open.mul(0.12).add(0.1), open.mul(0.12).add(0.35), TSL.float(1.0).sub(lum.div(TSL.max(lumW, 0.004))))
          .mul(revSmooth(0.085, 0.045, lum)).mul(green);
        woods.assign(TSL.max(woods, line));
        dense.assign(woods.mul(revSmooth(0.075, 0.035, lumW)));
        pic.assign(TSL.select(shadowed.greaterThan(0.5), TSL.vec3(-1.0), im.rgb));
        const pasture = TSL.step(im.r, im.g.mul(1.05)).mul(TSL.step(im.b, im.g))
          .mul(TSL.smoothstep(0.03, 0.05, lum)).mul(revSmooth(0.2, 0.12, lum));
        kept.assign(TSL.max(
          TSL.smoothstep(0.0, 0.03, woods.mul(0.92).sub(treeHash(rank, TSL.float(0.4142135)))),
          TSL.smoothstep(0.3, 0.7, solitary.mul(pasture)),
        ));
      }).Else(() => {
        pic.assign(TSL.vec3(-1.0));
        dense.assign(TSL.max(ruleDense.mul(TSL.float(1.0).sub(open)), lc.x).mul(TSL.float(1.0).sub(solitary)));
        kept.assign(TSL.max(
          rule.mul(TSL.float(1.0).sub(open.mul(0.8).mul(TSL.float(1.0).sub(solitary)))),
          lc.x.mul(TSL.step(treeHash(rank, TSL.float(0.4142135)), 0.85)),
        ));
      });
    });
    return { kept, pic, dense };
  }

  // Dark blocks of woodland in the dry West are stands of pine: whatever was proposed there is drawn as one.
  const treeModel = TSL.Fn(([code, base, dense, flags]) => {
    const vi = TSL.int(TSL.mod(code, 16.0).add(0.5)).toVar();
    TSL.If(vi.greaterThanEqual(12).and(dense.greaterThan(0.55)), () => {
      const wet = TSL.smoothstep(0.3, 0.4, ENV.tRegion.sample(base.xz.div(ENV.uWxHalf.mul(2.0)).add(0.5)).level(0).g);
      TSL.If(wet.lessThan(0.5), () => {
        vi.assign(TSL.select(TSL.mod(TSL.floor(flags.mul(0.25)), 2.0).greaterThan(0.5), TSL.int(9), TSL.int(7)));
      });
    });
    return vi;
  });

  // Out where the ground under the trees is no longer darkened for their shade: 0 close, 1 far.
  const treeFar = TSL.Fn(([d]) => TSL.smoothstep(uni.uGround.x, uni.uGround.y, d));

  // Foliage color and how bare the crown is (returns vec4(leaf.rgb, bare)).
  const treeLeaf = TSL.Fn(([vi, tintRnd, pic, d, C]) => {
    const leaf = uni.uLeaf.element(vi).mul(tintRnd.mul(0.44).add(0.78)).toVar();
    TSL.If(pic.r.greaterThanEqual(0.0), () => {
      const W = TSL.vec3(0.3, 0.55, 0.15);
      const lum = TSL.max(TSL.dot(pic, W), 0.004);
      const want = TSL.dot(leaf, W);
      const far = TSL.smoothstep(500.0, 2500.0, d);
      const pg = TSL.max(pic.g, 1.0e-4);
      const leafy = revSmooth(1.3, 1.05, pic.b.div(pg)).mul(revSmooth(1.3, 1.05, pic.r.div(pg)));
      const lit = treeFar(d);
      const target = pic.div(lum).mul(
        TSL.clamp(lum.mul(3.4), want.mul(TSL.mix(0.95, 0.9, far)), want.mul(TSL.mix(TSL.mix(1.55, 1.8, far), 3.2, lit)))
      );
      leaf.assign(TSL.mix(leaf, target, TSL.mix(TSL.mix(uni.uVar.element(vi).w, 0.85, far), 0.95, lit).mul(leafy)));
    });
    const se = seasonAtTSL(C);
    const fallV = uni.uFall.element(vi);
    const dec = fallV.a;
    const own = TSL.fract(tintRnd.mul(7.13));
    leaf.assign(TSL.mix(leaf, leaf.mul(TSL.vec3(1.12, 1.3, 0.72)), se.z.mul(dec)));
    const fc = TSL.mix(fallV.rgb, uni.uFall2.element(vi), TSL.smoothstep(0.25, 0.85, tintRnd)).mul(own.mul(0.2).add(0.9));
    leaf.assign(TSL.mix(leaf, fc, TSL.clamp(se.y.mul(1.5).sub(own.mul(0.5)), 0.0, 1.0).mul(dec)));
    const bare = TSL.clamp(TSL.float(1.0).sub(se.x).mul(1.3).sub(TSL.fract(tintRnd.mul(5.31)).mul(0.3)), 0.0, 1.0).mul(dec);
    leaf.assign(TSL.mix(leaf, TSL.vec3(0.10, 0.085, 0.07), bare.mul(0.85)));
    return TSL.vec4(leaf, bare);
  });

  // Everything about one tree that the pixel shader needs, worked out once per tree in the vertex stage.
  function assignTreeLight(v, C, leaf, bare, yaw, dense, fade, lod, mixVal = null) {
    const hReg = regionHeightTSL(C.xz);
    const sunward = woodsAt(C.xz.add(TSL.normalize(ENV.uSunDir.xz.add(TSL.vec2(1.0e-4))).mul(16.0)), dense);
    const woodY = TSL.select(sunward.lessThan(0.0), dense.mul(0.7), dense.mul(sunward));
    if (mixVal !== null) v.vWood.assign(TSL.vec4(dense, woodY, bare, mixVal));
    else v.vWood.assign(TSL.vec3(dense, woodY, bare));
    const gLit = terrainLightTSL(C, hReg).toVar();
    const sh = gLit.x.mul(TSL.float(1.0).sub(cloudShadowTSL(C).mul(0.9)));
    const snowline = snowLineTSL(C.xz, TSL.float(0.0));
    const snowOn = TSL.max(
      TSL.smoothstep(-100.0, 250.0, C.y.sub(snowline).add(TSL.min(ENV.uTAnom, 0.0).mul(150.0))),
      TSL.min(ENV.uSnow.mul(2.5), 1.0).mul(0.85).mul(
        TSL.float(1.0).sub(TSL.smoothstep(2.0, 7.0, TSL.float(2.2).sub(C.y.sub(snowline).div(150.0)).sub(TSL.max(ENV.uGroundT, 1.8))))
      ),
    ).mul(TSL.float(1.0).sub(bare.mul(0.6)));
    const T = atmosphereTransmittanceTSL(TSL.cameraPosition, C);
    const distCam = TSL.distance(TSL.cameraPosition, C);
    const dir = TSL.normalize(C.sub(TSL.cameraPosition));
    const cy = TSL.cos(yaw), sy = TSL.sin(yaw);
    v.vLeaf.assign(TSL.vec4(leaf, sh));
    v.vTr.assign(TSL.vec4(T, TSL.float(1.0).sub(gLit.y.mul(0.5))));
    v.vIn.assign(TSL.vec4(atmosphereInscatterTSL(dir, distCam).mul(TSL.vec3(1.0).sub(T)), snowOn));
    v.vView.assign(TSL.vec4(
      cy.mul(dir.x).sub(sy.mul(dir.z)).negate(),
      dir.y.negate(),
      sy.mul(dir.x).add(cy.mul(dir.z)).negate(),
      treeFar(distCam),
    ));
    v.vRot.assign(TSL.vec4(cy, sy, fade, lod));
  }

  const leafHash = TSL.Fn(([p]) => TSL.fract(TSL.sin(TSL.dot(p, TSL.vec2(12.9898, 78.233))).mul(43758.5453)));
  const ign = TSL.Fn(([p]) => TSL.fract(TSL.fract(TSL.dot(p, TSL.vec2(0.06711056, 0.00583715))).mul(52.9829189)));
  const dissolve = () => ign(TSL.screenCoordinate.xy.add(uni.uHand.w.mul(5.588238)));

  // Pixel-stage lighting, the same for an impostor pixel and a mesh pixel. Works in the tree's own frame.
  function treeShade(v, lum, bark, open, N, hRel, vi, rot) {
    const sunDir = ENV.uSunDir;
    const L = TSL.vec3(rot.x.mul(sunDir.x).sub(rot.y.mul(sunDir.z)), sunDir.y, rot.y.mul(sunDir.x).add(rot.x.mul(sunDir.z)));
    const alb0 = TSL.mix(v.vLeaf.rgb, uni.uBark.element(vi), bark).mul(lum);
    const alb = TSL.mix(alb0, TSL.vec3(0.80, 0.84, 0.88), v.vIn.a.mul(TSL.smoothstep(0.05, 0.7, N.y)).mul(TSL.float(0.92).sub(bark.mul(0.55))));
    const d = TSL.dot(N, L);
    const vis = TSL.smoothstep(-0.5, 0.25, d.sub(TSL.float(1.0).sub(open.mul(1.6))));
    const line = TSL.clamp(TSL.float(1.0).sub(L.y.mul(1.45)), 0.0, 0.85);
    const sun = v.vLeaf.a.mul(TSL.mix(1.0, TSL.smoothstep(line.sub(0.3), line.add(0.05), hRel), v.vWood.y));
    const light0 = ENV.uSunCol.mul(sun.mul(vis).mul(TSL.max(d, 0.0).mul(0.38).add(0.62)));
    const back = TSL.clamp(TSL.dot(v.vView.xyz, L).negate(), 0.0, 1.0);
    const light = light0.add(ENV.uSunCol.mul(TSL.vec3(0.85, 1.0, 0.3)).mul(sun.mul(back).mul(back).mul(open).mul(0.6).mul(TSL.float(1.0).sub(bark))));
    const worldN = TSL.vec3(rot.x.mul(N.x).add(rot.y.mul(N.z)), N.y, rot.x.mul(N.z).sub(rot.y.mul(N.x)));
    const amb = skyIrradianceTSL(worldN).mul(v.vTr.a.mul(TSL.min(open.mul(1.6), 1.15)).mul(TSL.mix(1.0, hRel.mul(0.4).add(0.6), v.vWood.x)));
    const occ = TSL.mix(
      TSL.mix(OCC[0], OCC[1], hRel).mul(TSL.mix(1.0, 0.82, TSL.smoothstep(0.0, 2.5, v.vRot.w))),
      1.0,
      v.vView.w.mul(0.85),
    );
    return finiteVec3(alb.mul(light.mul(TSL.mix(1.0, occ, 0.75)).add(amb.mul(occ))).mul(v.vTr.rgb).add(v.vIn.rgb));
  }

  return { treeKeep, treeGrow, treeHash, treeSize, woodsIn, woodsAt, treePicture, evalTreeKept, treeModel, treeFar, treeLeaf, assignTreeLight, leafHash, dissolve, treeShade };
}

/** Impostor cards material (far=false: fine-patch quads with alpha-to-coverage; far=true: blended single-triangle far tiles). */
function makeImpostorMaterial(uni, h, far, opts) {
  const tag = far ? 'Far' : 'Imp';
  const vUv = TSL.varying(TSL.vec2(0.0), `vTree${tag}Uv`);
  const vDf = TSL.varying(TSL.vec4(0.0), `vTree${tag}Df`).setInterpolation('flat');      // (cos(el), sin(el), azRad, eb)
  const vFrame = TSL.varying(TSL.vec4(0.0), `vTree${tag}Frame`).setInterpolation('flat'); // (b0, 0, vi, nCards)
  const vRotP = TSL.varying(TSL.vec4(0.0), `vTree${tag}RotP`).setInterpolation('flat');   // (w0, asp0, w1, asp1)
  const vDim = TSL.varying(TSL.vec4(0.0), `vTree${tag}Dim`).setInterpolation('flat');
  const vLeaf = TSL.varying(TSL.vec4(0.0), `vTree${tag}Leaf`).setInterpolation('flat');
  const vTr = TSL.varying(TSL.vec4(0.0), `vTree${tag}Tr`).setInterpolation('flat');
  const vIn = TSL.varying(TSL.vec4(0.0), `vTree${tag}In`).setInterpolation('flat');
  const vView = TSL.varying(TSL.vec4(0.0), `vTree${tag}View`).setInterpolation('flat');
  const vRot = TSL.varying(TSL.vec4(0.0), `vTree${tag}Rot`).setInterpolation('flat');
  const vWood = TSL.varying(TSL.vec4(0.0), `vTree${tag}Wood`).setInterpolation('flat');   // xyz: dense, sunward, bare; w: treeHash(rank, 0.3247179)
  const varyings = { vLeaf, vTr, vIn, vView, vRot, vWood };

  const uPatchP = makePatchP();
  const uTileQ = far ? makeTileQ() : null;

  const mat = tslMaterial(opts);
  mat.vertexNode = TSL.Fn(() => {
    const outClip = TSL.vec4(2.0, 2.0, 2.0, 1.0).toVar();
    const aA = TSL.attribute('aA', 'vec4');
    const aB = TSL.attribute('aB', 'vec4');
    const aC = TSL.attribute('aC', 'vec4');
    const base = TSL.modelWorldMatrix.mul(TSL.vec4(aA.xyz, 1.0)).xyz;
    const d = TSL.distance(TSL.cameraPosition, base);
    const keep = h.treeKeep(d);
    const grow = h.treeGrow(aA.w, keep).toVar();
    TSL.If(grow.greaterThan(0.0), () => {
      const dj = d.add(h.treeHash(aA.w, TSL.float(0.6180339)).sub(0.5).mul(uni.uHand.z));
      const born = TSL.clamp(uni.uNow.sub(uPatchP.x).div(FADE_IN), 0.0, 1.0);
      let fade, show, girth;
      if (far) {
        const blk = TSL.floor(aC.z.mul(127.0).add(0.5));
        const qTime = TSL.select(
          blk.lessThan(0.5), uTileQ.x,
          TSL.select(blk.lessThan(1.5), uTileQ.y, TSL.select(blk.lessThan(2.5), uTileQ.z, uTileQ.w)),
        );
        const fine = TSL.clamp(uni.uNow.sub(qTime).div(FADE_IN), 0.0, 1.0);
        fade = TSL.mix(1.0, TSL.smoothstep(uni.uHand.x.sub(uni.uHand.y), uni.uHand.x, dj), fine)
          .mul(TSL.float(1.0).sub(TSL.smoothstep(uni.uLod.w.mul(0.72), uni.uLod.w, d))).mul(born);
        show = TSL.float(1.0);
        girth = TSL.float(1.0);
      } else {
        fade = TSL.float(1.0).sub(TSL.smoothstep(uni.uHand.x.sub(uni.uHand.y), uni.uHand.x, dj));
        const nearSw = TSL.select(
          uni.uNear.y.greaterThan(0.0),
          TSL.smoothstep(uni.uNear.x, uni.uNear.y, d.add(h.treeHash(aA.w, TSL.float(0.7548777)).sub(0.5).mul(24.0))),
          TSL.float(1.0),
        );
        show = born.mul(nearSw);
        girth = aC.z.mul(0.22).add(1.0);
      }
      TSL.If(fade.greaterThan(0.0).and(show.greaterThan(0.0)), () => {
        const flags = TSL.floor(aB.x.div(16.0));
        const { kept, pic, dense } = h.evalTreeKept(base, d, aA.w, flags, aC);
        grow.mulAssign(kept);
        TSL.If(grow.greaterThan(0.0), () => {
          const vi = h.treeModel(aB.x, base, dense, flags);
          const vVar = uni.uVar.element(vi);
          const sz = h.treeSize(keep, TSL.mod(flags, 2.0));
          const s = aB.z.mul(1.7 / 255.0).add(0.3).mul(TSL.sqrt(grow)).mul(sz.x);
          const yaw = aB.y.mul(6.2831853 / 256.0);
          const C = base.add(TSL.vec3(0.0, vVar.y.mul(s), 0.0));
          const toCam = TSL.cameraPosition.sub(C);
          const dist = TSL.max(TSL.length(toCam), 1.0e-4);
          const v = toCam.div(dist);
          const cy = TSL.cos(yaw), sy = TSL.sin(yaw);
          const right = TSL.select(
            TSL.dot(v.xz, v.xz).lessThan(1.0e-8),
            TSL.vec3(1.0, 0.0, 0.0),
            TSL.normalize(TSL.vec3(v.z, 0.0, v.x.negate())),
          );
          const up = TSL.cross(v, right);
          // Derive tree-space azimuth directly from `right` so the quad and UV rotation stay locked right through the zenith.
          const rtX = cy.mul(right.x).sub(sy.mul(right.z));
          const rtZ = sy.mul(right.x).add(cy.mul(right.z));
          const azRad = TSL.atan(rtZ.negate(), rtX);
          const elRaw = TSL.asin(TSL.clamp(v.y, -1.0, 1.0)).mul(RAD2DEG);
          // Fade the per-tree elevation jitter out near straight down so overhead trees always settle into the 90° view.
          const elJit = h.treeHash(aA.w, TSL.float(0.5698403)).sub(0.5).mul(8.0)
            .mul(TSL.float(1.0).sub(TSL.smoothstep(74.0, 86.0, elRaw)));
          const el = TSL.clamp(elRaw.add(elJit), BANDS[0].el, BANDS[4].el);
          const b0 = TSL.select(
            el.lessThan(BANDS[1].el), TSL.float(0.0),
            TSL.select(
              el.lessThan(BANDS[2].el), TSL.float(1.0),
              TSL.select(el.lessThan(BANDS[3].el), TSL.float(2.0), TSL.float(3.0)),
            ),
          );
          const e0 = TSL.select(
            b0.lessThan(0.5), TSL.float(BANDS[0].el),
            TSL.select(b0.lessThan(1.5), TSL.float(BANDS[1].el), TSL.select(b0.lessThan(2.5), TSL.float(BANDS[2].el), TSL.float(BANDS[3].el))),
          );
          const e1 = TSL.select(
            b0.lessThan(0.5), TSL.float(BANDS[1].el),
            TSL.select(b0.lessThan(1.5), TSL.float(BANDS[2].el), TSL.select(b0.lessThan(2.5), TSL.float(BANDS[3].el), TSL.float(BANDS[4].el))),
          );
          const ebRaw = el.sub(e0).div(e1.sub(e0));
          const eb = TSL.select(b0.greaterThan(2.5), TSL.smoothstep(0.15, 0.72, ebRaw), TSL.smoothstep(0.3, 0.7, ebRaw));
          const elR = el.mul(DEG2RAD);
          const cosEl = TSL.cos(elR), sinEl = TSL.sin(elR);
          // Looking steeply down, keep thinned multi-crown cards isotropic (same area, no spinning strips)
          // and include `girth` in the projected horizontal radius of halfH so crowns stay round rather than oval.
          const topMix = TSL.smoothstep(55.0, 82.0, el);
          const spreadH = TSL.mix(TSL.float(1.0), TSL.sqrt(sz.y), topMix);
          const nCards = sz.y.div(spreadH.mul(spreadH));
          const spreadW = sz.y.div(spreadH);
          const half0 = TSL.vec2(vVar.x, vVar.y.mul(cosEl).mul(FIT).add(vVar.x.mul(sinEl)));
          const halfW = vVar.x.mul(girth).mul(s).mul(spreadW);
          const halfH = vVar.y.mul(cosEl).mul(FIT).add(vVar.x.mul(girth).mul(sinEl).mul(spreadH)).mul(s);
          const pix = dist.mul(ENV.uPixAngle);
          const mw = TSL.max(1.0, pix.mul(1.4).div(halfW));
          const mh = TSL.max(1.0, pix.mul(1.4).div(halfH));
          const corner = TSL.positionLocal.xy;
          const gn = TSL.normalize(TSL.vec3(aC.x.mul(-2.0), 1.0, aC.y.mul(-2.0)));
          const negV = v.negate();
          const back = negV.sub(gn.mul(TSL.dot(negV, gn)));
          const lean = TSL.float(CELL).mul(
            TSL.inverseSqrt(TSL.max(keep.mul(uni.uLod.x), 1.0e-4)).sub(TSL.inverseSqrt(TSL.max(uni.uLod.x, 1.0e-4)))
          ).mul(TSL.float(1.0).sub(TSL.mod(flags, 2.0)));
          const wp = C
            .add(right.mul(corner.x.mul(halfW).mul(mw)))
            .add(up.mul(corner.y.mul(halfH).mul(mh)))
            .add(back.mul(lean.mul(corner.y.mul(0.5).add(0.5))));
          const lod = TSL.clamp(TSL.log2(uni.uAtlas.z.mul(pix).div(halfH.mul(2.0))), 0.0, uni.uAtlas.w);
          // Per-band UV counter-rotation weights (ellipsoid least-squares for (rc, hc)) and frame aspect ratios.
          const rotFade = TSL.float(1.0).sub(TSL.smoothstep(3.0, 4.5, lod));
          const rc2 = vVar.x.mul(vVar.x), hc2 = vVar.y.mul(vVar.y);
          const e0R = e0.mul(DEG2RAD), c0 = TSL.cos(e0R), s0 = TSL.sin(e0R);
          const r20 = rc2.mul(s0).mul(s0);
          const w0 = r20.div(r20.add(hc2.mul(c0).mul(c0))).mul(rotFade);
          const asp0 = vVar.y.mul(c0).mul(FIT).add(vVar.x.mul(s0)).div(vVar.x);
          const e1R = e1.mul(DEG2RAD), c1 = TSL.cos(e1R), s1 = TSL.sin(e1R);
          const r21 = rc2.mul(s1).mul(s1);
          const w1Band = r21.div(r21.add(hc2.mul(c1).mul(c1))).mul(rotFade);
          const asp1Band = vVar.y.mul(c1).mul(FIT).add(vVar.x.mul(s1)).div(vVar.x);
          const crownW = halfW.div(nCards);
          const aspTop = halfH.div(TSL.max(crownW, 1.0e-4)).div(TSL.max(sinEl, 0.1));
          const isTopBand = b0.greaterThan(2.5);
          const w1 = TSL.select(isTopBand, TSL.float(1.0), w1Band);
          const asp1 = TSL.select(isTopBand, aspTop, asp1Band);
          const leafBare = h.treeLeaf(vi, TSL.mix(aB.w.div(255.0), 0.5, TSL.smoothstep(3.5, 5.5, lod)), pic, d, C).toVar();
          h.assignTreeLight(varyings, C, leafBare.rgb, leafBare.a, yaw, dense, fade.div(mw.mul(mh)), lod, h.treeHash(aA.w, TSL.float(0.3247179)));
          vUv.assign(corner.mul(0.5).add(0.5));
          vDf.assign(TSL.vec4(cosEl, sinEl, azRad, eb));
          vFrame.assign(TSL.vec4(b0, TSL.float(0.0), TSL.float(vi), nCards));
          vRotP.assign(TSL.vec4(w0, asp0, w1, asp1));
          vDim.assign(TSL.vec4(half0.y, vVar.z, vVar.y, show));
          outClip.assign(TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(TSL.vec4(wp, 1.0)));
        });
      });
    });
    return outClip;
  })();

  mat.fragmentNode = TSL.Fn(() => {
    if (far) {
      TSL.If(vUv.x.greaterThan(1.0).or(vUv.y.greaterThan(1.0)), () => { TSL.Discard(); });
    } else {
      TSL.If(vDim.w.lessThan(1.0).and(h.dissolve().greaterThanEqual(vDim.w)), () => { TSL.Discard(); });
    }
    const lod = vRot.w, n = vFrame.w;
    const X = vUv.x.sub(0.5).mul(n);
    const k = TSL.floor(X.add(0.5));
    const fu = X.sub(k).add(0.5);
    const fv = vUv.y.toVar();
    const aTurn = TSL.float(0.0).toVar();
    const side = TSL.float(1.0).toVar();
    const rot = vRot.xy.toVar();
    TSL.If(TSL.abs(k).greaterThan(0.5), () => {
      const hk = TSL.fract(TSL.sin(k.add(vWood.w.mul(37.0)).mul(91.3458)).mul(47453.5453));
      fv.assign(vUv.y.div(hk.mul(0.3).add(0.7)));
      TSL.If(fv.greaterThan(1.0), () => { TSL.Discard(); });
      const a = TSL.floor(hk.mul(6.99).add(1.0)).mul(6.2831853 / 8.0);
      aTurn.assign(a);
      const ca = TSL.cos(a), sa = TSL.sin(a);
      rot.assign(TSL.vec2(rot.x.mul(ca).sub(rot.y.mul(sa)), rot.y.mul(ca).add(rot.x.mul(sa))));
      side.assign(TSL.smoothstep(0.0, 0.3, n.mul(0.5).sub(TSL.abs(X))));
    });
    const inset = TSL.vec2(TSL.exp2(lod).mul(0.5).div(uni.uAtlas.z));
    const pq = TSL.vec2(fu, fv).mul(2.0).sub(1.0);
    const azEff = vDf.z.add(aTurn);
    const eb = vDf.w, b0 = vFrame.x, mdl = vFrame.z;
    const isTop = b0.greaterThan(2.5);

    const f00 = TSL.vec2(0.0).toVar(), f01 = TSL.vec2(0.0).toVar();
    const m00 = TSL.float(0.0).toVar(), m01 = TSL.float(0.0).toVar(), ab0 = TSL.float(0.0).toVar();
    const f10 = TSL.vec2(0.0).toVar(), f11 = TSL.vec2(0.0).toVar();
    const m10 = TSL.float(0.0).toVar(), m11 = TSL.float(0.0).toVar(), ab1 = TSL.float(0.0).toVar();
    const hashUv = TSL.vec2(fu, fv).toVar();

    const calcRotUv = (phi, asp, top) => {
      const c = TSL.cos(phi), s = TSL.sin(phi);
      const qy = pq.y.mul(asp);
      const rx = c.mul(pq.x).sub(s.mul(qy));
      const ry = s.mul(pq.x).add(c.mul(qy));
      const rb = TSL.vec2(rx, top ? ry : ry.div(asp));
      const valid = top
        ? TSL.dot(rb, rb).lessThanEqual(1.0)
        : TSL.max(TSL.abs(rb.x), TSL.abs(rb.y)).lessThanEqual(1.0);
      const uv = TSL.clamp(rb.mul(0.5).add(0.5), inset, TSL.vec2(1.0).sub(inset));
      return { uv, m: TSL.select(valid, TSL.float(1.0), TSL.float(0.0)) };
    };

    TSL.If(eb.lessThan(0.99), () => {
      const n0 = TSL.select(isTop, TSL.float(BANDS[3].n), TSL.float(8.0));
      const off0 = b0.mul(8.0);
      const az0 = TSL.fract(azEff.div(6.2831853)).mul(n0);
      const a0 = TSL.floor(az0), frac0 = az0.sub(a0);
      const step0 = TSL.float(6.2831853).div(n0);
      ab0.assign(TSL.smoothstep(0.15, 0.85, frac0));
      TSL.If(ab0.lessThan(0.99), () => {
        const r = calcRotUv(frac0.mul(step0).mul(vRotP.x), vRotP.y, false);
        f00.assign(TSL.vec2(off0.add(a0), mdl).add(r.uv).mul(uni.uAtlas.xy));
        m00.assign(r.m);
        hashUv.assign(r.uv);
      });
      TSL.If(ab0.greaterThan(0.01), () => {
        const a1 = TSL.mod(a0.add(1.0), n0);
        const r = calcRotUv(frac0.sub(1.0).mul(step0).mul(vRotP.x), vRotP.y, false);
        f01.assign(TSL.vec2(off0.add(a1), mdl).add(r.uv).mul(uni.uAtlas.xy));
        m01.assign(r.m);
        TSL.If(ab0.greaterThan(0.5), () => { hashUv.assign(r.uv); });
      });
    });

    TSL.If(eb.greaterThan(0.01), () => {
      TSL.If(isTop, () => {
        const r = calcRotUv(azEff, vRotP.w, true);
        f10.assign(TSL.vec2(TSL.float(BANDS[4].off), mdl).add(r.uv).mul(uni.uAtlas.xy));
        m10.assign(r.m);
        ab1.assign(0.0);
        TSL.If(eb.greaterThan(0.5), () => { hashUv.assign(r.uv); });
      }).Else(() => {
        const n1 = TSL.select(b0.greaterThan(1.5), TSL.float(BANDS[3].n), TSL.float(8.0));
        const off1 = b0.add(1.0).mul(8.0);
        const az1 = TSL.fract(azEff.div(6.2831853)).mul(n1);
        const a0 = TSL.floor(az1), frac1 = az1.sub(a0);
        const step1 = TSL.float(6.2831853).div(n1);
        ab1.assign(TSL.smoothstep(0.15, 0.85, frac1));
        TSL.If(ab1.lessThan(0.99), () => {
          const r = calcRotUv(frac1.mul(step1).mul(vRotP.z), vRotP.w, false);
          f10.assign(TSL.vec2(off1.add(a0), mdl).add(r.uv).mul(uni.uAtlas.xy));
          m10.assign(r.m);
          TSL.If(eb.greaterThan(0.5), () => { hashUv.assign(r.uv); });
        });
        TSL.If(ab1.greaterThan(0.01), () => {
          const a1 = TSL.mod(a0.add(1.0), n1);
          const r = calcRotUv(frac1.sub(1.0).mul(step1).mul(vRotP.z), vRotP.w, false);
          f11.assign(TSL.vec2(off1.add(a1), mdl).add(r.uv).mul(uni.uAtlas.xy));
          m11.assign(r.m);
          TSL.If(eb.greaterThan(0.5).and(ab1.greaterThan(0.5)), () => { hashUv.assign(r.uv); });
        });
      });
    });

    const sampleBands = (tex) => {
      const lo = TSL.vec4(0.0).toVar();
      TSL.If(eb.lessThan(0.99), () => {
        TSL.If(ab0.lessThan(0.99).and(m00.greaterThan(0.5)), () => { lo.assign(sampleAtlas(tex, f00, lod)); });
        TSL.If(ab0.greaterThan(0.01), () => {
          const s1 = TSL.vec4(0.0).toVar();
          TSL.If(m01.greaterThan(0.5), () => { s1.assign(sampleAtlas(tex, f01, lod)); });
          lo.assign(TSL.select(ab0.greaterThan(0.99), s1, TSL.mix(lo, s1, ab0)));
        });
      });
      const hi = TSL.vec4(0.0).toVar();
      TSL.If(eb.greaterThan(0.01), () => {
        TSL.If(ab1.lessThan(0.99).and(m10.greaterThan(0.5)), () => { hi.assign(sampleAtlas(tex, f10, lod)); });
        TSL.If(ab1.greaterThan(0.01), () => {
          const s1 = TSL.vec4(0.0).toVar();
          TSL.If(m11.greaterThan(0.5), () => { s1.assign(sampleAtlas(tex, f11, lod)); });
          hi.assign(TSL.select(ab1.greaterThan(0.99), s1, TSL.mix(hi, s1, ab1)));
        });
      });
      return TSL.select(eb.lessThanEqual(0.01), lo, TSL.select(eb.greaterThanEqual(0.99), hi, TSL.mix(lo, hi, eb)));
    };

    const A = sampleBands(uni.tTreeA);
    const cov = A.a;
    const crisp = TSL.clamp(cov.mul(TSL.min(lod, 4.0).mul(0.3).add(1.0)).sub(0.5).div(TSL.clamp(TSL.fwidth(cov), 0.04, 0.5)).add(0.5), 0.0, 1.0);
    const alpha = TSL.mix(crisp, TSL.clamp(cov.mul(1.7), 0.0, 1.0), TSL.smoothstep(3.0, 5.0, lod)).mul(side).mul(vRot.z).toVar();
    TSL.If(alpha.lessThan(far ? 0.02 : uni.uCut), () => { TSL.Discard(); });
    const B = sampleBands(uni.tTreeB);
    const q = TSL.float(1.0).div(TSL.max(A.a, 0.004));
    const N = TSL.normalize(B.rgb.mul(q).mul(2.0).sub(1.0).add(TSL.vec3(0.0, 0.0, 1.0e-4)));
    const y = vDim.z.add(vDf.x.mul(pq.y.mul(vDim.x))).add(vDf.y.mul(B.a.mul(q).mul(2.0).sub(1.0).mul(vDim.y)));
    const hRel = TSL.mix(TSL.clamp(y.div(vDim.z.mul(2.0)), 0.0, 1.0), 0.7, TSL.smoothstep(4.5, 6.5, lod));
    const leafPart = TSL.float(1.0).sub(TSL.clamp(A.g.mul(q), 0.0, 1.0));
    TSL.If(vWood.z.greaterThan(0.01).and(leafPart.greaterThan(0.5)), () => {
      TSL.If(lod.lessThan(3.0).and(h.leafHash(TSL.floor(hashUv.mul(44.0)).add(vWood.w.mul(17.0))).lessThan(vWood.z.mul(0.82))), () => { TSL.Discard(); });
      alpha.mulAssign(TSL.float(1.0).sub(vWood.z.mul(0.6).mul(TSL.smoothstep(2.0, 4.0, lod))));
    });
    const col = h.treeShade(varyings, A.r.mul(q).mul(1.6), TSL.clamp(A.g.mul(q), 0.0, 1.0), A.b.mul(q), N, hRel, TSL.int(mdl.add(0.5)), rot);
    return TSL.vec4(col, alpha);
  })();
  return mat;
}

/** Real 3D instanced meshes for the nearest trees (trunks, limbs, foliage clusters). */
function makeNearMaterial(uni, h, opts) {
  const vP = TSL.varying(TSL.vec3(0.0), 'vTreeNearP');
  const vN = TSL.varying(TSL.vec3(0.0, 1.0, 0.0), 'vTreeNearN');
  const vVtx = TSL.varying(TSL.vec3(0.0), 'vTreeNearVtx');
  const vUv = TSL.varying(TSL.vec2(0.0), 'vTreeNearUv');
  const vMeta = TSL.varying(TSL.vec3(0.0), 'vTreeNearMeta').setInterpolation('flat');   // x: hc, y: show (card dissolve), z: float(vi)
  const vLeaf = TSL.varying(TSL.vec4(0.0), 'vTreeNearLeaf').setInterpolation('flat');
  const vTr = TSL.varying(TSL.vec4(0.0), 'vTreeNearTr').setInterpolation('flat');
  const vIn = TSL.varying(TSL.vec4(0.0), 'vTreeNearIn').setInterpolation('flat');
  const vView = TSL.varying(TSL.vec4(0.0), 'vTreeNearView').setInterpolation('flat');
  const vRot = TSL.varying(TSL.vec4(0.0), 'vTreeNearRot').setInterpolation('flat');
  const vWood = TSL.varying(TSL.vec3(0.0), 'vTreeNearWood').setInterpolation('flat');
  const varyings = { vLeaf, vTr, vIn, vView, vRot, vWood };

  const mat = tslMaterial(opts);
  mat.vertexNode = TSL.Fn(() => {
    const outClip = TSL.vec4(2.0, 2.0, 2.0, 1.0).toVar();
    const iA = TSL.attribute('iA', 'vec4');
    const iB = TSL.attribute('iB', 'vec4');
    const iC = TSL.attribute('iC', 'vec4');
    const aVtx = TSL.attribute('aVtx', 'vec3');
    const base = TSL.modelWorldMatrix.mul(TSL.vec4(iA.xyz, 1.0)).xyz;
    const d = TSL.distance(TSL.cameraPosition, base);
    const card = TSL.select(
      uni.uNear.y.greaterThan(0.0),
      TSL.smoothstep(uni.uNear.x, uni.uNear.y, d.add(h.treeHash(iA.w, TSL.float(0.7548777)).sub(0.5).mul(24.0))),
      TSL.float(1.0),
    );
    TSL.If(card.lessThan(1.0), () => {
      const keep = h.treeKeep(d);
      const grow = h.treeGrow(iA.w, keep).toVar();
      TSL.If(grow.greaterThan(0.0), () => {
        const flags = TSL.floor(iB.x.div(16.0));
        const { kept, pic, dense } = h.evalTreeKept(base, d, iA.w, flags, iC);
        grow.mulAssign(kept);
        TSL.If(grow.greaterThan(0.0), () => {
          const vi = h.treeModel(iB.x, base, dense, flags);
          const drawn = TSL.floor(iB.y.div(256.0));
          TSL.If(vi.equal(TSL.int(drawn.add(0.5))), () => {
            const vVar = uni.uVar.element(vi);
            const s = iB.z.mul(1.7 / 255.0).add(0.3).mul(TSL.sqrt(grow)).mul(h.treeSize(keep, TSL.mod(flags, 2.0)).x);
            const girth = iC.z.mul(0.22).add(1.0);
            const yaw = iB.y.sub(drawn.mul(256.0)).mul(6.2831853 / 256.0);
            const cy = TSL.cos(yaw), sy = TSL.sin(yaw);
            const pt = TSL.positionLocal.mul(TSL.vec3(girth, 1.0, girth)).mul(s);
            const wp = base.add(TSL.vec3(cy.mul(pt.x).add(sy.mul(pt.z)), pt.y, sy.negate().mul(pt.x).add(cy.mul(pt.z))));
            const C = base.add(TSL.vec3(0.0, vVar.y.mul(s), 0.0));
            const leafBare = h.treeLeaf(vi, iB.w.div(255.0), pic, d, C).toVar();
            h.assignTreeLight(varyings, C, leafBare.rgb, leafBare.a, yaw, dense, TSL.float(1.0), TSL.float(0.0));
            vP.assign(TSL.positionLocal);
            vN.assign(TSL.normalLocal);
            vVtx.assign(aVtx);
            vUv.assign(TSL.uv());
            vMeta.assign(TSL.vec3(vVar.y, card, TSL.float(vi)));
            outClip.assign(TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(TSL.vec4(wp, 1.0)));
          });
        });
      });
    });
    return outClip;
  })();

  mat.fragmentNode = TSL.Fn(() => {
    // Sample leaf texture & fwidth in uniform control flow before conditional dissolves.
    const t = uni.tLeaf.sample(vUv);
    const bark = vVtx.z;
    const cov = TSL.max(t.a, bark);
    const fwCov = TSL.clamp(TSL.fwidth(cov), 0.02, 0.5);
    TSL.If(vMeta.y.greaterThan(0.0).and(h.dissolve().lessThan(vMeta.y)), () => { TSL.Discard(); });
    const alpha = TSL.clamp(cov.sub(0.5).div(fwCov).add(0.5), 0.0, 1.0);
    TSL.If(alpha.lessThan(uni.uCut), () => { TSL.Discard(); });
    const k = TSL.float(1.0).div(TSL.max(t.a, 0.004));
    TSL.If(
      vWood.z.greaterThan(0.01).and(bark.lessThan(0.5))
        .and(h.leafHash(TSL.floor(vP.xz.mul(3.0).add(vP.y.mul(2.7))).add(TSL.vec2(vMeta.x))).lessThan(vWood.z.mul(0.85))),
      () => { TSL.Discard(); },
    );
    const col = h.treeShade(
      varyings,
      TSL.mix(t.r.mul(k), 0.77, bark).mul(vVtx.y).mul(1.28),
      TSL.max(bark, TSL.clamp(t.g.mul(k), 0.0, 1.0)),
      vVtx.x,
      TSL.normalize(vN),
      TSL.clamp(vP.y.div(vMeta.x.mul(2.0)), 0.0, 1.0),
      TSL.int(vMeta.z.add(0.5)),
      vRot.xy,
    );
    return TSL.vec4(col, alpha);
  })();
  return mat;
}

/** Top-down cascaded tree shade rasterizer. Writes clipY = -(G.z - centerZ)/half so -Z lands at top (v=0) matching treeShadeTSL (v=0.5+q.y). */
function makeShadeMaterial(uni, h) {
  const vUv = TSL.varying(TSL.vec2(0.0), 'vTreeShUv');
  const vFrame = TSL.varying(TSL.vec4(0.0), 'vTreeShFrame').setInterpolation('flat');
  const uPatchP = makePatchP();

  const mat = tslMaterial({
    depthTest: false, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.MaxEquation, blendEquationAlpha: THREE.MaxEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
  });
  mat.vertexNode = TSL.Fn(() => {
    const outClip = TSL.vec4(2.0, 2.0, 2.0, 1.0).toVar();
    const aA = TSL.attribute('aA', 'vec4');
    const aB = TSL.attribute('aB', 'vec4');
    const aC = TSL.attribute('aC', 'vec4');
    const base = TSL.modelWorldMatrix.mul(TSL.vec4(aA.xyz, 1.0)).xyz;
    const inMap = TSL.max(TSL.abs(base.x.sub(uni.uShadeM.x)), TSL.abs(base.z.sub(uni.uShadeM.y))).mul(uni.uShadeM.z)
      .lessThanEqual(uni.uShadeM.z.mul(SHADE_REACH).add(1.0));
    TSL.If(inMap, () => {
      const d = TSL.distance(uni.uShadeEye, base);
      const keep = h.treeKeep(d);
      const grow = h.treeGrow(aA.w, keep).toVar();
      TSL.If(grow.greaterThan(0.0).and(d.lessThan(uni.uNear.z)), () => {
        const flags = TSL.floor(aB.x.div(16.0));
        const { kept, dense } = h.evalTreeKept(base, d, aA.w, flags, aC);
        grow.mulAssign(kept);
        TSL.If(grow.greaterThan(0.0), () => {
          const n = TSL.normalize(TSL.vec3(aC.x.mul(-2.0), 1.0, aC.y.mul(-2.0)));
          const L = uni.uShadeL.xyz;
          const facing = TSL.dot(L, n);
          const lit = TSL.mix(1.0, TSL.smoothstep(0.06, 0.22, facing), uni.uShadeL.w);
          TSL.If(lit.greaterThan(0.0), () => {
            const vi = h.treeModel(aB.x, base, dense, flags);
            const vVar = uni.uVar.element(vi);
            const sz = h.treeSize(keep, TSL.mod(flags, 2.0));
            const s = aB.z.mul(1.7 / 255.0).add(0.3).mul(TSL.sqrt(grow)).mul(sz.x);
            const girth0 = aC.z.mul(0.22).add(1.0);
            const girth = girth0.mul(sz.y);
            const yaw = aB.y.mul(6.2831853 / 256.0);
            const cy = TSL.cos(yaw), sy = TSL.sin(yaw);
            const lt = TSL.vec3(cy.mul(L.x).sub(sy.mul(L.z)), L.y, sy.mul(L.x).add(cy.mul(L.z)));
            const el = TSL.asin(TSL.clamp(lt.y, 0.0, 1.0)).mul(RAD2DEG);
            const isTopSh = el.greaterThanEqual(82.0);
            const bandOff = TSL.select(
              el.lessThan(17.0), TSL.float(BANDS[0].off),
              TSL.select(
                el.lessThan(40.0), TSL.float(BANDS[1].off),
                TSL.select(
                  el.lessThan(63.0), TSL.float(BANDS[2].off),
                  TSL.select(isTopSh, TSL.float(BANDS[4].off), TSL.float(BANDS[3].off)),
                ),
              ),
            );
            const bandN = TSL.select(isTopSh, TSL.float(1.0), TSL.select(el.greaterThanEqual(63.0), TSL.float(BANDS[3].n), TSL.float(8.0)));
            const a0 = TSL.select(
              isTopSh,
              TSL.float(0.0),
              TSL.mod(TSL.floor(TSL.fract(TSL.atan(lt.x, lt.z.add(1.0e-6)).div(6.2831853)).mul(bandN).add(0.5)), bandN),
            );
            const elS = TSL.asin(TSL.clamp(L.y, -1.0, 1.0));
            const halfW = vVar.x.mul(girth).mul(s);
            const halfH = vVar.y.mul(TSL.cos(elS)).mul(FIT).add(vVar.x.mul(girth0).mul(TSL.sin(elS))).mul(s);
            const mw = TSL.max(1.0, uni.uShadeM.w.mul(1.25).div(halfW));
            const mh = TSL.max(1.0, uni.uShadeM.w.mul(1.25).div(halfH));
            const corner = TSL.positionLocal.xy;
            const C = base.add(TSL.vec3(0.0, vVar.y.mul(s), 0.0));
            const treeRight = TSL.vec3(cy, 0.0, sy.negate());
            const topRight = TSL.normalize(treeRight.sub(L.mul(TSL.dot(treeRight, L))));
            const right = TSL.select(
              isTopSh,
              topRight,
              TSL.normalize(TSL.vec3(L.z, 0.0, L.x.negate()).add(TSL.vec3(1.0e-7, 0.0, 0.0))),
            );
            const up = TSL.cross(L, right);
            const P = C.add(right.mul(corner.x.mul(halfW).mul(mw))).add(up.mul(corner.y.mul(halfH).mul(mh)));
            const G = P.sub(L.mul(TSL.dot(P.sub(base), n).div(TSL.max(facing, 0.1))));
            const k = grow.mul(lit)
              .mul(TSL.float(1.0).sub(TSL.smoothstep(uni.uNear.z.mul(0.7), uni.uNear.z, d)))
              .mul(TSL.clamp(uni.uNow.sub(uPatchP.x).div(FADE_IN), 0.0, 1.0))
              .div(mw.mul(mh));
            vUv.assign(corner.mul(0.5).add(0.5));
            vFrame.assign(TSL.vec4(
              bandOff.add(a0),
              TSL.float(vi),
              TSL.clamp(TSL.log2(uni.uAtlas.z.mul(uni.uShadeM.w).div(TSL.min(halfW, halfH).mul(2.0))).add(0.5), 0.0, uni.uAtlas.w),
              k,
            ));
            // -Z maps to clipY = +1 (top of RT, v = 0 in TSL unified RenderTarget UV), matching treeShadeTSL (v = 0.5 + q.y).
            outClip.assign(TSL.vec4(G.x.sub(uni.uShadeM.x).mul(uni.uShadeM.z), G.z.sub(uni.uShadeM.y).mul(uni.uShadeM.z).negate(), 0.0, 1.0));
          });
        });
      });
    });
    return outClip;
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const dx = TSL.dFdx(vUv), dy = TSL.dFdy(vUv);
    const lod = TSL.clamp(
      TSL.max(vFrame.z, TSL.log2(TSL.max(TSL.max(TSL.dot(dx, dx), TSL.dot(dy, dy)), 1.0e-12)).mul(0.5).add(TSL.log2(uni.uAtlas.z)).add(0.5)),
      0.0, uni.uAtlas.w,
    );
    const inset = TSL.vec2(TSL.exp2(lod).mul(0.5).div(uni.uAtlas.z));
    const cuv = TSL.clamp(vUv, inset, TSL.vec2(1.0).sub(inset));
    const cov = sampleAtlas(uni.tTreeA, vFrame.xy.add(cuv).mul(uni.uAtlas.xy), lod).a;
    const rim = TSL.smoothstep(TSL.vec2(0.0), TSL.vec2(0.1), TSL.min(vUv, TSL.vec2(1.0).sub(vUv)));
    const a = TSL.mix(TSL.smoothstep(0.05, 0.55, cov), TSL.min(cov.mul(1.3), 1.0), TSL.smoothstep(1.0, 3.0, lod));
    return TSL.vec4(a.mul(vFrame.w).mul(rim.x).mul(rim.y), 0.0, 0.0, 1.0);
  })();
  return mat;
}

// ---------------------------------------------------------------- placement

const QUAD = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), QUAD_INDEX = new Uint16Array([0, 1, 2, 0, 2, 3]);
const FAR_TRI = new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]);      // one triangle; the card is the square in its corner
// Elevation zoom the terrain uses for a patch of a given size (aligned with zoomFor in chunks.js).
const zoomFor = (size) => { const z = Math.max(4, Math.min(dem.MAX_Z, Math.round(Math.log2((metersPerPixel(0) * 64) / size)))); return size <= 8192 ? Math.max(z, 11) : z; };
const tmpShadeCol = new THREE.Color();
const tmpShadeBox = new THREE.Box2();
const tmpShadeDst = new THREE.Vector3();

// The layout the placement works to (treeplace.js), and the most trees a far tile can hold.
const LAYOUT = { CELL, PATCH, GRID, FAR_SIZE, FAR_POOL };
const FAR_MAX = Math.ceil(candidates(LAYOUT) * FAR_POOL) * 4;

// ---------------------------------------------------------------- the tree layer

export class Trees {
  /** group: where to add meshes. Legacy lightGlsl / uniforms / defines args are ignored in TSL. */
  constructor(group, quality = 'high') {
    this.group = group;
    this.tier = TIERS[quality] || TIERS.high;
    this.variants = buildVariants();
    this.leafTex = makeLeafTexture();
    this.atlas = null; this.baked = 0;
    const V = this.variants;
    this.uni = {
      uLandHalf: uSharedVal(LAND_HALF), uNow: uSharedVal(0),
      uVar: uArr(V.map((v) => new THREE.Vector4(v.rc, v.hc, v.R, v.tint))),
      uLeaf: uArr(V.map((v) => new THREE.Vector3(...v.leaf))),
      uFall: uArr(V.map((v) => (v.fall ? new THREE.Vector4(...v.fall, 1) : new THREE.Vector4(0, 0, 0, 0)))),
      uFall2: uArr(V.map((v) => new THREE.Vector3(...(v.fall2 || [0, 0, 0])))),
      uBark: uArr(V.map((v) => new THREE.Vector3(...v.bark))),
      uLod: uSharedVal(new THREE.Vector4(1, 700, 850, 13000)),
      uNear: uSharedVal(new THREE.Vector4(115, 170, 2600, 0)),
      uHand: uSharedVal(new THREE.Vector4(HAND, HAND_BAND, HAND_JIT, 0)),
      uGround: uSharedVal(new THREE.Vector2(GROUND_SHADE[0], GROUND_SHADE[1])),
      uAtlas: uSharedVal(new THREE.Vector4(1 / COLS, 1 / NV, 128, 7)), uCut: uSharedVal(0.06),
      tTreeA: uSharedTex(null), tTreeB: uSharedTex(null), tLeaf: uSharedTex(this.leafTex),
      uShadeEye: uSharedVal(new THREE.Vector3()), uShadeM: uSharedVal(new THREE.Vector4(0, 0, 1, 1)), uShadeL: uSharedVal(new THREE.Vector4(0, 1, 0, 0)),
    };
    const helpers = makeTreeHelpers(this.uni);
    this.bakeMat = makeBakeMaterial(this.uni.tLeaf);
    // Alpha does two jobs in the scene's target. Post-processing reads it as a tag: 1 land, 0.25 open water, and
    // above 1 a tree, which it leaves out of screen-space occlusion. So trees ADD their coverage to the 1 the sky
    // wrote under them. For the cards and meshes drawn before the terrain the same output is the multisample
    // coverage (alpha-to-coverage); the far cards are drawn after the terrain and blend by it.
    const tag = { blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendEquationAlpha: THREE.AddEquation, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor };
    const cover = { ...tag, alphaToCoverage: true, blendSrc: THREE.OneFactor, blendDst: THREE.ZeroFactor };
    this.impostorMat = makeImpostorMaterial(this.uni, helpers, false, cover);
    this.farMat = makeImpostorMaterial(this.uni, helpers, true, { ...tag, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
    this.nearMat = makeNearMaterial(this.uni, helpers, { side: THREE.DoubleSide, ...cover });
    // The shade map is drawn with the darkest of what overlaps kept (see makeShadeMaterial).
    this.shadeMat = makeShadeMaterial(this.uni, helpers);
    this.shadeScene = new THREE.Scene(); this.shadeScene.matrixWorldAutoUpdate = false;
    this.shadeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.shadeCam.up.set(0, 0, -1);
    this.shadeArrayRT = null; this.shadeRT = null; this.shadeN = 0;
    /** The shade maps as they were last drawn: each one's middle (m) and half-width (m; 0: to be drawn afresh). */
    this.shadeLevels = Array.from({ length: TREE_SHADE_LEVELS }, () => ({ x: 1e9, z: 1e9, half: 0, empty: false }));
    this.shadeNext = 0; this.shadeTurn = 0;
    this.shadeSun = new THREE.Vector3(0, 1, 0); this.shadeDrawnSun = new THREE.Vector3(0, -1, 0);       // where the light comes from now, and where it came from a frame ago
    /** false: no shade is drawn or read (for measuring what it costs and what it does). */
    this.shadeOn = true;
    this.materials = [this.impostorMat, this.farMat, this.nearMat, this.shadeMat];

    // real meshes for the nearest trees, one instanced mesh per model, refilled as the camera moves
    this.near = V.map((v) => {
      const g = new THREE.InstancedBufferGeometry();
      for (const k of ['position', 'normal', 'uv', 'aVtx']) g.setAttribute(k, v.geo.attributes[k]);
      g.setIndex(v.geo.index);
      const arr = {};
      for (const k of ['iA', 'iB', 'iC']) { arr[k] = new Float32Array(NEAR_CAP * 4); const a = new THREE.InstancedBufferAttribute(arr[k], 4); a.setUsage(THREE.DynamicDrawUsage); g.setAttribute(k, a); }
      g.instanceCount = 0;
      const m = new THREE.Mesh(g, this.nearMat);
      m.frustumCulled = false; m.matrixAutoUpdate = false; m.visible = false; m.renderOrder = -1;
      group.add(m);
      return { mesh: m, geo: g, arr, n: 0 };
    });
    this.nearAt = new THREE.Vector3(1e9, 0, 0); this.nearDirty = true;

    // Tracks drawn frames (for live fade-in) and lazily bakes the atlas if shade() has not been called yet.
    const trigger = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3)),
      new THREE.MeshBasicNodeMaterial({ colorWrite: false, depthWrite: false, depthTest: false }));
    trigger.frustumCulled = false; trigger.matrixAutoUpdate = false; trigger.updateMatrixWorld(true); trigger.renderOrder = -2;
    trigger.onBeforeRender = (renderer) => { this.drawn++; if (this.baked !== this.frameSize(renderer)) this.bake(renderer); };
    group.add(trigger);

    this.shown = []; this.patches = new Set();
    this.fine = new Map();             // patch origin -> when its fine patch was built (the far tiles hand over to it)
    this.far = new Map();              // far tile origin -> tile
    this.frame = 0; this.builtAt = -9; this.farMs = 0; this.todo = [];
    this.now = 0; this.envT = 0; this.live = false; this.drawn = 0; this.drawnSeen = 0;
    this.layout = LAYOUT;
    this.farDone = []; this.farFlying = 0;        // far tiles back from the workers, waiting for room in a frame; and still out
    for (const m of this.materials) perf.tag(m, 'trees');
    this.setQuality(quality);
  }

  /** 'low' | 'med' | 'high' | 'ultra': how many trees and how far, how far the real meshes and the shade on the ground reach, how sharp the impostors are. */
  setQuality(level) {
    const t = TIERS[level] || TIERS.med;
    this.tier = t;
    this.uni.uLod.value.set(t.density, t.thin[0], t.thin[1], t.range);
    this.uni.uNear.value.set(Math.max(t.near - NEAR_BAND, 0), t.near, t.decal, 0);
    this.nearDirty = true;
    this.shadeSize = SHADE_N[level] || SHADE_N.med;
    for (const L of this.shadeLevels) L.half = 0;       // the shadows reach a different distance now: draw every map afresh
  }

  /** Share of candidates drawn at a distance (treeKeep in the shaders). */
  keep(d) { const t = Math.max(d - this.tier.thin[0], 0) / this.tier.thin[1]; return this.tier.density / (1 + t * t); }

  /** Impostor frame size for the current tier and backend (keeps WebGPU VRAM lean without re-baking each frame). */
  frameSize(renderer) {
    const f = this.tier.frame;
    if (!isWebGPU(renderer)) return f;
    if (this.tier === TIERS.ultra) return f;
    return f >= 128 ? 96 : 64;
  }

  /** Photograph every model from every direction into the two atlas textures. One draw of a flat scene. */
  bake(renderer) {
    // On WebGPU sceneRT is single-sample (no MSAA alphaToCoverage), so raise the cutout threshold to 0.38
    // to drop semi-transparent fringe texels without clipping distant canopies.
    const gpu = isWebGPU(renderer);
    this.uni.uCut.value = gpu ? 0.38 : 0.06;
    if (this.impostorMat.alphaToCoverage !== !gpu) {
      this.impostorMat.alphaToCoverage = !gpu; this.impostorMat.needsUpdate = true;
      this.nearMat.alphaToCoverage = !gpu; this.nearMat.needsUpdate = true;
    }
    const F = this.frameSize(renderer), W = F * COLS, H = F * NV;
    const rt = new THREE.RenderTarget(W, H, { count: 2, depthBuffer: true, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
    for (const t of rt.textures) { t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; }
    const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(0, W, H, 0, -4, 4);
    const mat = this.bakeMat;
    const m = new THREE.Matrix4(), b = new THREE.Matrix4();
    this.variants.forEach((v, vi) => {
      for (const band of BANDS) {
        const el = band.el * DEG2RAD;
        for (let a = 0; a < band.n; a++) {
          const az = (a / band.n) * 2 * Math.PI;
          const d = [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)], r = [Math.cos(az), 0, -Math.sin(az)], u = cross(d, r);
          const halfW = v.rc, halfH = v.hc * Math.cos(el) * FIT + v.rc * Math.sin(el);
          const sx = F / 2 / halfW, sy = F / 2 / halfH, sz = 1 / v.R;
          // tree space -> atlas pixels: rows of the rotation are the view's right, up and toward-the-camera axes
          b.set(r[0] * sx, r[1] * sx, r[2] * sx, (band.off + a + 0.5) * F,
            u[0] * sy, u[1] * sy, u[2] * sy, (vi + 0.5) * F,
            d[0] * sz, d[1] * sz, d[2] * sz, 0,
            0, 0, 0, 1);
          const mesh = new THREE.Mesh(v.geo, mat);
          mesh.matrixAutoUpdate = false; mesh.frustumCulled = false;
          mesh.matrix.copy(b).multiply(m.makeTranslation(0, -v.hc, 0));
          mesh.updateMatrixWorld(true);
          scene.add(mesh);
        }
      }
    });
    // Save and restore what the frame in progress depends on, as three's own mirror objects do.
    const prevRT = renderer.getRenderTarget(), prevClear = renderer.getClearColor(tmpShadeCol), prevAlpha = renderer.getClearAlpha();
    const prevAuto = renderer.autoClear, prevShadow = renderer.shadowMap.autoUpdate, prevXr = renderer.xr.enabled;
    renderer.xr.enabled = false; renderer.shadowMap.autoUpdate = false; renderer.autoClear = true;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    renderer.setRenderTarget(prevRT);
    renderer.setClearColor(prevClear, prevAlpha);
    renderer.autoClear = prevAuto; renderer.shadowMap.autoUpdate = prevShadow; renderer.xr.enabled = prevXr;
    this.atlas?.dispose();
    this.atlas = rt; this.baked = F;
    this.uni.tTreeA.value = rt.textures[0]; this.uni.tTreeB.value = rt.textures[1];
    // The mip chain is usable down to where a frame is a whole number of texels: one a frame for 64 and 128, three for 96.
    this.uni.uAtlas.value.set(1 / COLS, 1 / NV, F, Math.log2(F & -F));
  }

  /** Geometry shared by the cards and shadows of one patch or tile: a card per instance. */
  pack(base, count, A, B, C) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(base, 3));
    if (base === QUAD) g.setIndex(new THREE.BufferAttribute(QUAD_INDEX, 1));
    g.setAttribute('aA', new THREE.InstancedBufferAttribute(A, 4, true));
    g.setAttribute('aB', new THREE.InstancedBufferAttribute(B, 4, false));
    g.setAttribute('aC', new THREE.InstancedBufferAttribute(C, 4, true));
    g.instanceCount = count;
    return g;
  }

  /**
   * The trees of one terrain patch, as treeplace.placeFine proposed them (the terrain has them worked out
   * along with the patch): make the meshes that draw them. Returns the patch's record, or null if nothing grows there.
   */
  apply(node, t) {
    const { x0, z0, size } = node, { lo, yr, count } = t;
    this.builtAt = this.frame;
    const now = this.live ? this.now : -NEVER;      // only a patch that arrives in flight fades in
    this.arrive(x0, z0, now);
    if (!count) return null;
    const p = { x0, z0, size, lo, yr, count, A: t.A, B: t.B, C: t.C, start: t.start, list: t.list, treeP: new THREE.Vector4(now, 0, 0, 0) };

    // One quad per tree; the impostors and the shade they throw (drawn into the shade maps, never on the screen) are two meshes over the same instances.
    const g = p.geo = this.pack(QUAD, count, p.A, p.B, p.C);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0.5, 0.5, 0.5), 0.75 + 90 / size);
    const mesh = (mat, into) => {
      const o = new THREE.Mesh(g, mat);
      o.userData.treeP = p.treeP;
      o.position.set(x0, lo, z0); o.scale.set(size, yr, size);       // the instances hold positions as fractions of the patch
      o.matrixAutoUpdate = false; o.updateMatrix(); o.updateMatrixWorld(true); o.visible = false; o.renderOrder = -1;
      if (into !== this.group) o.frustumCulled = false;             // (the shade pass places its vertices itself: see makeShadeMaterial)
      into.add(o);
      return o;
    };
    p.trees = mesh(this.impostorMat, this.group);  // drawn before the terrain: what they cover, it need not shade
    p.shade = mesh(this.shadeMat, this.shadeScene);        // drawn into the shade maps only (see shade)
    this.patches.add(p); this.nearDirty = true;
    this.upload?.(g);
    return p;
  }

  dispose(p) {
    this.group.remove(p.trees); this.shadeScene.remove(p.shade); p.geo.dispose();
    this.patches.delete(p); this.nearDirty = true;
    this.arrive(p.x0, p.z0, NEVER);
  }

  /** A fine patch came (when: the time) or went (when: NEVER): tell the far tile that covers the same ground. */
  arrive(x0, z0, when) {
    const key = x0 + ',' + z0;
    if (when === NEVER) this.fine.delete(key); else this.fine.set(key, when);
    const fx = Math.floor(x0 / FAR_SIZE) * FAR_SIZE, fz = Math.floor(z0 / FAR_SIZE) * FAR_SIZE, t = this.far.get(fx + ',' + fz);
    if (!t || !t.quarters) return;
    t.quarters.setComponent((z0 > fz ? 2 : 0) + (x0 > fx ? 1 : 0), when);
  }

  /**
   * What one far tile is placed from (treeplace.placeFar): the head of the candidate list of each of its four
   * patches, standing on the terrain as it is drawn at that distance. coarse: the terrain there is the 4 km
   * patch (128 m mesh, one zoom level down) instead of the 2 km one (64 m mesh). Returns null if the elevation
   * has not loaded yet.
   */
  prepareFar(t, coarse) {
    const { x0, z0 } = t, S = FAR_SIZE, z = zoomFor(coarse ? 2 * S : S);
    if (!dem.ensure(z, x0 - 64, z0 - 64, x0 + S + 64, z0 + S + 64, 6)) return null;
    const q = [];
    let town = false;
    for (let k = 0; k < 4; k++) {
      const bx = x0 + (k & 1) * PATCH, bz = z0 + (k >> 1) * PATCH, towny = townsIn(bx, bz, bx + PATCH, bz + PATCH);
      town = town || towny;
      q.push({ m: [moisture(bx, bz), moisture(bx + PATCH, bz), moisture(bx, bz + PATCH), moisture(bx + PATCH, bz + PATCH)], tl: treeline(bz + PATCH / 2), sea: oceanWoods(), towny, urban: null });
    }
    const urban = !town ? null : this.urbanCrop ? this.urbanCrop(x0, z0, x0 + S, z0 + S) : null;
    for (const e of q) e.urban = urban || { fn: urbanDensity };
    return {
      P: LAYOUT, x0, z0, coarse, region: [REGION.lat0, REGION.lon0], main: town && !urban,
      win: dem.cut(z, x0 - 32, z0 - 32, x0 + S + 32, z0 + S + 32),
      flats: flatsIn(x0 - 32, z0 - 32, x0 + S + 32, z0 + S + 32), q,
    };
  }

  /** Make a far tile's mesh from its placed trees (r: see treeplace.placeFar), in place of the one it had. */
  applyFar(t, coarse, r) {
    const { x0, z0 } = t, S = FAR_SIZE, n = r.n;
    if (t.mesh) { this.group.remove(t.mesh); t.geo.dispose(); t.mesh = t.geo = null; }
    t.coarse = coarse; t.count = n; t.built = true;
    if (!n) return;
    const { lo, yr } = r;
    const quarters = new THREE.Vector4(
      this.fine.get(x0 + ',' + z0) ?? NEVER,
      this.fine.get((x0 + PATCH) + ',' + z0) ?? NEVER,
      this.fine.get(x0 + ',' + (z0 + PATCH)) ?? NEVER,
      this.fine.get((x0 + PATCH) + ',' + (z0 + PATCH)) ?? NEVER,
    );
    t.quarters = quarters;
    const born = t.born ?? (t.born = this.live ? this.now : -NEVER);
    // a tile rebuilt on a different mesh is already showing: only a new one fades in
    const g = t.geo = this.pack(FAR_TRI, n, r.A, r.B, r.C);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0.5, 0.5, 0.5), 0.75 + 220 / S);
    const o = t.mesh = new THREE.Mesh(g, this.farMat);
    o.userData.treeP = new THREE.Vector4(born, 0, 0, 0);
    o.userData.treeQ = quarters;
    o.position.set(x0, lo, z0); o.scale.set(S, yr, S);
    o.matrixAutoUpdate = false; o.updateMatrix(); o.updateMatrixWorld(true); o.visible = false; o.renderOrder = 1;      // after the terrain, which they blend over
    this.group.add(o);
    t.A = r.A; t.lo = lo; t.yr = yr;
    this.upload?.(g);
  }

  /** Place a far tile here and now, on the main thread. Returns false if the elevation has not loaded yet. */
  buildFar(t, coarse) {
    const job = this.prepareFar(t, coarse);
    if (!job) return false;
    this.applyFar(t, coarse, placeFar(job));
    return true;
  }

  /** Hand a far tile to a worker. Its answer waits in `farDone` until a frame has room to show it. Returns false if the elevation has not loaded yet. */
  sendFar(t, coarse) {
    const job = this.prepareFar(t, coarse);
    if (!job) return false;
    if (job.main) { this.applyFar(t, coarse, placeFar(job)); return true; }       // (a town, and no grid of the towns to send: see chunks.js)
    for (const e of job.q) if (e.urban && e.urban.fn) e.urban = null;
    const state = t.job = { coarse, result: null }, flats = job.flats, S = FAR_SIZE, transfer = buffersOf(job);
    job.flats = null;
    this.farFlying++;
    pool.run({ t: 'far', job, flats, rect: [t.x0 - 32, t.z0 - 32, t.x0 + S + 32, t.z0 + S + 32] }, transfer).then((r) => {
      this.farFlying--;
      perf.worker('tree tile', r.ms);
      if (t.job !== state || this.far.get(t.x0 + ',' + t.z0) !== t) return;     // the tile has gone, or the world with it
      state.result = r; this.farDone.push(t);
    }, (r) => {
      this.farFlying--;
      if (!r.dead) console.warn('A tree tile could not be placed in a worker:', r.err);
      if (t.job === state) t.job = null;
    });
    return true;
  }

  /** Keep far tiles around the camera out to the tier's range, building at most one a frame, and thin each for its distance. */
  /** The window of the world has moved: drop every far tile (the terrain disposes the fine patches itself). */
  reset() {
    for (const t of this.far.values()) if (t.mesh) { this.group.remove(t.mesh); t.geo.dispose(); }
    this.far.clear(); this.farDone.length = 0;
    this.fine.clear();
    for (const s of this.shadeLevels) { s.half = 0; s.x = 1e12; s.z = 1e12; }
  }

  updateFar(cam, shared = true) {
    const S = FAR_SIZE, R = this.tier.range, far = this.far, cx = Math.floor(cam.x / S), cz = Math.floor(cam.z / S), n = Math.ceil(R / S) + 1;
    const todo = this.todo; todo.length = 0;
    const lim = WORLD_HALF - S;
    for (let j = cz - n; j <= cz + n; j++) for (let i = cx - n; i <= cx + n; i++) {
      const x0 = i * S, z0 = j * S;
      if (x0 < -lim || z0 < -lim || x0 > lim || z0 > lim) continue;
      const dx = Math.max(x0 - cam.x, 0, cam.x - (x0 + S)), dz = Math.max(z0 - cam.z, 0, cam.z - (z0 + S)), d = Math.hypot(dx, dz);
      if (d > R + 200) continue;
      const key = x0 + ',' + z0;
      let t = far.get(key);
      if (!t) { t = { x0, z0, built: false, coarse: false, count: 0, mesh: null, geo: null, wait: 0, job: null }; far.set(key, t); }
      // Which mesh does the terrain draw here? The 4 km patch around this tile splits when the camera is within
      // SPLIT times its size (and merges again somewhat later: between the two, leave the tile as it is).
      const px = Math.floor(x0 / (2 * S)) * 2 * S, pz = Math.floor(z0 / (2 * S)) * 2 * S;
      const pd = Math.hypot(Math.max(px - cam.x, 0, cam.x - (px + 2 * S)), Math.max(pz - cam.z, 0, cam.z - (pz + 2 * S)), cam.y - (t.built && t.count ? t.lo + t.yr / 2 : 0));
      const coarse = !t.built ? pd > 2 * S * SPLIT : pd > 2 * S * 2.6 ? true : pd < 2 * S * SPLIT ? false : t.coarse;
      t.prio = d + (t.built ? 4000 : 0);                       // a tile that is missing matters more than one on the wrong mesh
      if (t.job && t.job.coarse !== coarse && (!t.built || coarse !== t.coarse)) t.job = null;      // what is on its way is no longer what is wanted
      if ((!t.built || coarse !== t.coarse) && !t.job && this.frame >= t.wait) { t.want = coarse; todo.push(t); }
    }
    const free = !shared || uploads.open || !this.live;
    // Tiles the workers have placed, nearest first: an instance buffer each for the graphics card, as the frame's budget allows.
    if (this.farDone.length) {
      perf.cpuBegin('tree upload');
      const done = this.farDone.filter((t) => t.job && t.job.result && far.get(t.x0 + ',' + t.z0) === t).sort((a, b) => a.prio - b.prio);
      let i = 0;
      for (; i < done.length; i++) {
        const t = done[i], r = t.job.result;
        if (!free && !uploads.take(r.n * 16)) break;
        const t0 = performance.now();
        this.applyFar(t, t.job.coarse, r); t.job = null;
        if (!free) uploads.spend(performance.now() - t0);
      }
      this.farDone = done.slice(i);
      perf.cpuEnd();
    }
    if (todo.length && pool.ok) {
      // a job a worker, behind the terrain's own patches
      perf.cpuBegin('tree dispatch');
      todo.sort((a, b) => a.prio - b.prio);
      for (const t of todo) {
        if (this.farFlying >= pool.size || (!free && (uploads.behind || this.farSent === this.frame))) break;      // one a frame, none on a late one
        if (this.sendFar(t, t.want)) this.farSent = this.frame;
        else t.wait = this.frame + (this.live ? 20 : 2);           // its elevation is on the way; try the next ready tile
      }
      perf.cpuEnd();
    } else if (todo.length && (!this.live || this.frame - this.builtAt > 1)) {
      // No workers. One tile a frame (a couple of milliseconds), none on a frame after the terrain built a patch
      // of its own, and none on a frame that is already late. While a flight is loading (no frames drawn) there
      // is no such hurry to be done: build for 20 ms at a time.
      perf.cpuBegin('tree build');
      todo.sort((a, b) => a.prio - b.prio);
      const t0 = performance.now(), budget = this.live ? 0 : 20;
      for (const t of todo) {
        if (!free && !uploads.take(FAR_MAX * 16)) break;
        const t1 = performance.now();
        if (!this.buildFar(t, t.want)) t.wait = this.frame + (this.live ? 20 : 2);          // its elevation is on the way
        if (!free) uploads.spend(performance.now() - t1);
        if (performance.now() - t0 >= budget) break;
      }
      this.farMs = performance.now() - t0;
      perf.cpuEnd();
    }
    const inner = HAND - HAND_BAND - HAND_JIT / 2;
    for (const [key, t] of far) {
      const dx = Math.max(t.x0 - cam.x, 0, cam.x - (t.x0 + S)), dz = Math.max(t.z0 - cam.z, 0, cam.z - (t.z0 + S));
      const dh = Math.hypot(dx, dz);
      if (dh > R + 3000) { if (t.mesh) { this.group.remove(t.mesh); t.geo.dispose(); } far.delete(key); continue; }
      if (!t.mesh) continue;
      const dy = Math.max(t.lo - cam.y, 0, cam.y - (t.lo + t.yr + 60)), d = Math.hypot(dh, dy);
      // nothing to draw if the tile is past the range, or wholly inside the hand-over distance with fine patches over all of it
      const q = t.quarters, now = this.uni.uNow.value;
      const covered = now - q.x > FADE_IN && now - q.y > FADE_IN && now - q.z > FADE_IN && now - q.w > FADE_IN;
      const farthest = Math.hypot(Math.max(Math.abs(cam.x - t.x0), Math.abs(cam.x - t.x0 - S)), Math.max(Math.abs(cam.z - t.z0), Math.abs(cam.z - t.z0 - S)), Math.max(Math.abs(cam.y - t.lo), Math.abs(cam.y - t.lo - t.yr)));
      if (d > R || (covered && farthest < inner)) { t.mesh.visible = false; continue; }
      const wantRank = this.keep(covered ? Math.max(d, inner) : d) * 65535;
      let a = 0, b = t.count;
      while (a < b) { const m = (a + b) >> 1; if (t.A[m * 4 + 3] < wantRank) a = m + 1; else b = m; }
      t.geo.instanceCount = a; t.mesh.visible = a > 0;
    }
  }

  /** Start of a frame's terrain walk: nothing is shown until the walk asks for it. */
  begin() {
    for (const p of this.shown) { p.trees.visible = false; p.inReach = false; }
    this.shown.length = 0;
  }
  show(p) { this.shown.push(p); }

  /** After the walk: thin each patch for its distance, look after the far tiles, and refill the near meshes when the camera has moved.
   *  shared: false while a flight is loading and no frame is at stake (see Terrain.update). */
  update(cam, shared = true) {
    const t = this.tier;
    perf.cpuBegin('trees');
    this.frame++;
    // A clock of our own for the fades: it never runs backward (the game's restarts with each flight), and it
    // only counts as running while frames are being drawn (patches built while a flight loads are simply there).
    const et = ENV.uTime.value;
    this.now += clamp(et - this.envT, 0, 0.1); this.envT = et;
    this.live = this.drawn !== this.drawnSeen; this.drawnSeen = this.drawn;
    this.uni.uNow.value = this.now; this.uni.uHand.value.w = this.frame % 64;
    const reach = Math.min(HAND + HAND_JIT / 2, t.range);
    for (const p of this.shown) {
      const dx = Math.max(p.x0 - cam.x, 0, cam.x - (p.x0 + p.size)), dz = Math.max(p.z0 - cam.z, 0, cam.z - (p.z0 + p.size));
      const dy = Math.max(p.lo - cam.y, 0, cam.y - (p.lo + p.yr + 40)), d = Math.sqrt(dx * dx + dz * dz + dy * dy);
      if (d > reach) continue;
      // ranks rise along the list, so the trees still wanted at this distance are a leading run of it
      let a = 0, b = p.count; const want = this.keep(d) * 65535;
      while (a < b) { const m = (a + b) >> 1; if (p.A[m * 4 + 3] < want) a = m + 1; else b = m; }
      if (!a) continue;
      p.geo.instanceCount = a; p.trees.visible = true; p.inReach = d < t.decal + SHADE_REACH;
    }
    this.updateFar(cam, shared);
    if (t.near > 0 && (this.nearDirty || this.nearAt.distanceToSquared(cam) > 36)) this.gather(cam);
    else if (t.near <= 0 && this.nearDirty) { for (const n of this.near) n.mesh.visible = false; this.nearDirty = false; }
    perf.cpuEnd();
  }

  /**
   * Draw the shade of the trees into its maps: once a frame, after update() and before the scene is drawn.
   * eye: the camera's position. sunny: 1 in clear sun .. 0 with none (overcast), when the shade lies under the crowns.
   *
   * There are TREE_SHADE_LEVELS maps, one inside the other, each fixed to the ground and re-centered on the
   * camera in whole texels. What a map holds only changes slowly (a tree growing in at the edge of the thinning,
   * the sun's march), so one map is redrawn every other frame, in turn; a map the camera has left behind (a new
   * flight, a change of view) is redrawn at once, and all of them when the light jumps (the clock is set). A map
   * redrawn around a new middle lands on the same texels of the ground as before (the middle moves in whole
   * texels), so the redrawing itself cannot be seen.
   */
  shade(renderer, eye, sunny = 1) {
    // Bake the impostor atlas cleanly outside the main scene render pass (WebGPU-safe).
    if (this.baked !== this.frameSize(renderer)) this.bake(renderer);
    const gpu = isWebGPU(renderer);
    const P = ENV.uTreeShadeP.value, A = ENV.uTreeShadeA.array, R = this.tier.decal;
    const N = gpu && this.tier !== TIERS.ultra ? Math.min(this.shadeSize, 1024) : this.shadeSize;
    if (!this.shadeOn || !this.atlas || !(R > 0)) { P.x = 0; return; }
    perf.begin('tree shade');
    if (!this.shadeArrayRT || this.shadeN !== N) {
      this.shadeArrayRT?.dispose();
      this.shadeRT?.dispose();
      const arrRT = this.shadeArrayRT = new THREE.RenderTarget(N, N, {
        depth: TREE_SHADE_LEVELS, format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: false,
        generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
      });
      arrRT.texture.anisotropy = Math.min(8, renderer.getMaxAnisotropy?.() ?? renderer.capabilities?.getMaxAnisotropy?.() ?? 8);
      arrRT.texture.mipmapsAutoUpdate = false;
      renderer.initRenderTarget(arrRT);
      this.shadeRT = new THREE.RenderTarget(N, N, {
        format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: false,
        generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
      });
      this.shadeN = N; ENV.tTreeShade.value = arrRT.texture;
      for (const L of this.shadeLevels) L.half = 0;
    }
    // Where the light comes from: the sun (never lower than eight degrees: a very low sun would throw the shade to
    // the horizon), or with no sun to speak of straight overhead.
    const sun = ENV.uSunDir.value, k = clamp(sunny, 0, 1) * smoothstep(0.02, 0.07, sun.y), L = this.uni.uShadeL.value;
    const sx = sun.x * k, sy = 1 + (Math.max(sun.y, 0.14) - 1) * k, sz = sun.z * k, sl = Math.hypot(sx, sy, sz);
    L.set(sx / sl, sy / sl, sz / sl, k);
    const turned = this.shadeSun.set(L.x, L.y, L.z).angleTo(this.shadeDrawnSun) > 0.01;        // since the last frame: a jump of the clock (the sun's own march is followed map by map, in turn)
    this.shadeDrawnSun.copy(this.shadeSun);
    // which maps to draw: any that the camera has left the middle of, or that has never been drawn; else the next in turn
    const todo = [], last = TREE_SHADE_LEVELS - 1, outer = R * 1.04;
    let cold = false;
    for (let l = 0; l <= last; l++) {
      const S = this.shadeLevels[l], half = SHADE_INNER * Math.pow(outer / SHADE_INNER, l / last);
      if (S.half !== half) cold = true;
      if (turned || S.half !== half || Math.max(Math.abs(eye.x - S.x), Math.abs(eye.z - S.z)) > 0.2 * half) todo.push(l);
    }
    if (!turned && !cold && todo.length > 2) todo.length = 2;
    // Rotate background cascade refreshes every 6 frames (~10 Hz) instead of every 2 frames; camera motion & sun jumps still update immediately.
    if (!todo.length && (this.shadeTurn = (this.shadeTurn + 1) % 6) === 0) { todo.push(this.shadeNext); this.shadeNext = (this.shadeNext + 1) % TREE_SHADE_LEVELS; }
    P.set(1, 1 - k, 1 / N, Math.pow(outer / SHADE_INNER, 1 / last));
    if (!todo.length) { perf.end(); return; }
    const prevRT = renderer.getRenderTarget(), prevClear = renderer.getClearColor(tmpShadeCol), prevAlpha = renderer.getClearAlpha();
    const prevAuto = renderer.autoClear, prevShadow = renderer.shadowMap.autoUpdate;
    renderer.shadowMap.autoUpdate = false; renderer.autoClear = true; renderer.setClearColor(0x000000, 0);
    this.uni.uShadeEye.value.copy(eye);
    const maxMip = Math.floor(Math.log2(N));
    for (const l of todo) {
      const S = this.shadeLevels[l], half = SHADE_INNER * Math.pow(outer / SHADE_INNER, l / last), texel = 2 * half / N;
      const wasCold = S.half !== half;
      S.half = half; S.x = Math.round(eye.x / texel) * texel; S.z = Math.round(eye.z / texel) * texel;
      this.uni.uShadeM.value.set(S.x, S.z, 1 / half, texel);
      const reach = half + SHADE_REACH;
      let anyVis = false;
      for (const p of this.shown) {
        const v = !!p.inReach && p.x0 < S.x + reach && p.x0 + p.size > S.x - reach && p.z0 < S.z + reach && p.z0 + p.size > S.z - reach;
        p.shade.visible = v;
        if (v) anyVis = true;
      }
      A[l].set(S.x, S.z, 0.5 / half, half);
      // Skip rendering, mipmap generation, and layer copy when this cascade has no trees and is already cleared (e.g. open water/desert).
      if (!anyVis && S.empty && !wasCold) continue;
      S.empty = !anyVis;
      // Render this cascade level into the 2D target (generating its mip chain once), then copy all mips into layer l.
      renderer.setRenderTarget(this.shadeRT);
      renderer.render(this.shadeScene, this.shadeCam);
      const b = isWebGPU(renderer) ? renderer.backend : null;
      const srcGPU = b?.get?.(this.shadeRT.texture)?.texture;
      const dstGPU = b?.get?.(this.shadeArrayRT.texture)?.texture;
      if (b?.device && srcGPU && dstGPU) {
        // Batch all mip copies into one WebGPU command encoder instead of 10+ separate queue.submit() flushes.
        const enc = b.device.createCommandEncoder({ label: 'treeShadeMips' });
        for (let m = 0; m <= maxMip; m++) {
          const w = N >> m;
          enc.copyTextureToTexture(
            { texture: srcGPU, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
            { texture: dstGPU, mipLevel: m, origin: { x: 0, y: 0, z: l } },
            { width: w, height: w, depthOrArrayLayers: 1 },
          );
        }
        b.device.queue.submit([enc.finish()]);
      } else {
        for (let m = 0; m <= maxMip; m++) {
          const w = N >> m;
          tmpShadeBox.min.set(0, 0); tmpShadeBox.max.set(w, w);
          renderer.copyTextureToTexture(this.shadeRT.texture, this.shadeArrayRT.texture, tmpShadeBox, tmpShadeDst.set(0, 0, l), m, m);
        }
      }
    }
    for (const p of this.shown) p.shade.visible = false;
    renderer.setRenderTarget(prevRT); renderer.setClearColor(prevClear, prevAlpha);
    renderer.autoClear = prevAuto; renderer.shadowMap.autoUpdate = prevShadow;
    perf.end();
  }

  /** Collect the candidates within reach of the camera into the per-model instance buffers of the real meshes. */
  gather(cam) {
    const R = this.tier.near + 24, R2 = R * R;
    this.nearAt.copy(cam); this.nearDirty = false;
    const ox = Math.round(cam.x / 64) * 64, oz = Math.round(cam.z / 64) * 64;
    for (const n of this.near) n.n = 0;
    const put = (n, x, y, z, p, i, as) => {
      if (n.n >= NEAR_CAP) return;
      const o = n.n++ * 4, A = n.arr.iA, B = n.arr.iB, C = n.arr.iC, q = i * 4;
      A[o] = x - ox; A[o + 1] = y; A[o + 2] = z - oz; A[o + 3] = p.A[q + 3] / 65535;
      B[o] = p.B[q]; B[o + 1] = p.B[q + 1] + 256 * as; B[o + 2] = p.B[q + 2]; B[o + 3] = p.B[q + 3];
      C[o] = p.C[q] / 127; C[o + 1] = p.C[q + 1] / 127; C[o + 2] = p.C[q + 2] / 127; C[o + 3] = p.C[q + 3] / 127;
    };
    for (const p of this.patches) {
      if (cam.x < p.x0 - R || cam.x > p.x0 + p.size + R || cam.z < p.z0 - R || cam.z > p.z0 + p.size + R || cam.y < p.lo - R || cam.y > p.lo + p.yr + R + 60) continue;
      const cs = p.size / GRID;
      const gx0 = Math.max(0, Math.floor((cam.x - R - p.x0) / cs)), gx1 = Math.min(GRID - 1, Math.floor((cam.x + R - p.x0) / cs));
      const gz0 = Math.max(0, Math.floor((cam.z - R - p.z0) / cs)), gz1 = Math.min(GRID - 1, Math.floor((cam.z + R - p.z0) / cs));
      for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
        for (let k = p.start[gz * GRID + gx], e = p.start[gz * GRID + gx + 1]; k < e; k++) {
          const i = p.list[k], q = i * 4;
          const x = p.x0 + (p.A[q] / 65535) * p.size, y = p.lo + (p.A[q + 1] / 65535) * p.yr, z = p.z0 + (p.A[q + 2] / 65535) * p.size;
          const dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
          if (dx * dx + dy * dy + dz * dz > R2) continue;
          const code = p.B[q], vi = code & 15;
          put(this.near[vi], x, y, z, p, i, vi);
          // the shader may turn a broadleaf into a plantation pine; offer that mesh the tree as well
          if (vi >= 12) { const alt = (code >> 6) & 1 ? 9 : 7; put(this.near[alt], x, y, z, p, i, alt); }
        }
      }
    }
    for (const n of this.near) {
      n.mesh.visible = n.n > 0;
      if (!n.n) continue;
      n.geo.instanceCount = n.n;
      n.mesh.position.set(ox, 0, oz); n.mesh.updateMatrix(); n.mesh.updateMatrixWorld(true);
      for (const k of ['iA', 'iB', 'iC']) { const a = n.geo.attributes[k]; a.clearUpdateRanges(); a.addUpdateRange(0, n.n * 4); a.needsUpdate = true; }
    }
  }
}
