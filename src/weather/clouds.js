// Volumetric cloud renderer.
//   1. the scene renders to an HDR target with a depth texture
//   2. the player's aircraft is drawn again on its own (see renderSubject), so
//      the cloud buffer need not have an edge along it; then a ray-march pass
//      (reduced resolution, jittered every frame) integrates cloud, fog and
//      rain shafts along each view ray up to the scene depth.
//      At silhouettes its texels alternate, checkerboard fashion, between the
//      surface in front and the one behind, so both get marched
//   3. a temporal pass reprojects last frame's result (following the wind) and
//      blends the new samples in, which removes the grain of sparse sampling;
//      it only mixes texels that were marched to the same surface
//   4. a resolve pass takes a 3x3 mean where the history has not yet smoothed
//      the sampling pattern away (fresh or flickering texels, and near cloud)
//   5. a composite pass lays the clouds over the scene in HDR at full
//      resolution, taking for each pixel the texels marched to its surface and,
//      on antialiased silhouette pixels, splitting the pixel between the two
//   6. PostFX (bloom, rays, glass, tone mapping) takes it to the screen

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import { WX_N, TEX_ALT, CLOUD_SIGMA, NOISE_SCALE, LOBE_SCALE, FINE_SCALE, LOBE_ROT, FINE_ROT, LOBE_AMP, FINE_AMP, LOBE_WARP, TURRET, CLEFT, FOG_TOP_MARGIN, WARP_SCALE, WARP_AMP, VARY_SCALE, VARY_AMP, MESO_AMP, NOISE_SQUASH, SCUD_CONV, SCUD_LAYER, CELL_R0, CELL_R1 } from './weather.js';
import { NOISE_SIZE, DETAIL_SIZE, CURL_SIZE, makeDetailNoise, makeCurlNoise } from './cloudnoise.js';
import { FullscreenQuad, fsMaterial } from '../render/fullscreen.js';
import { PostFX } from '../render/postfx.js';
import { skyIrradianceTSL, atmosphereTransmittanceTSL, atmosphereInscatterTSL } from '../world/atmosphere.js';
import { uVal, uSharedVal, uSharedArr as uArr, uTex, uTex3D, uTexDepth, screenToNdc, ndcToScreen, isWebGPU } from '../render/tsl.js';
import { perf } from '../render/perf.js';

// scale: size of the cloud buffer against the screen   steps: most samples along a ray   kc: how fast strides grow with distance
// light: samples toward the sun (lightTier: which stages of the density they read, lightNear: the same for the
// first two; lightSite: follow the weather map along the way instead of taking it as it is at the sample)
// sky: 0 no samples for sky light (the maps alone), 1 one straight up, 2 two up and one toward the sky opposite the sun
const TIERS = {
  low: { scale: 0.34, steps: 44, kc: 0.1, light: 2, lightTier: 0, lightNear: 0, lightSite: 0, sky: 0, far: 0, bow: 0, alpha: 0.1 },
  med: { scale: 0.5, steps: 80, kc: 0.085, light: 4, lightTier: 1, lightNear: 0, lightSite: 1, sky: 1, far: 1, bow: 1, alpha: 0.075 },
  high: { scale: 0.8, steps: 120, kc: 0.07, light: 6, lightTier: 1, lightNear: 2, lightSite: 1, sky: 2, far: 1, bow: 1, alpha: 0.065 },
  ultra: { scale: 1, steps: 144, kc: 0.06, light: 6, lightTier: 1, lightNear: 2, lightSite: 1, sky: 2, far: 1, bow: 1, alpha: 0.065 },
};

const TKEEP = 1 - 0.5 * (TURRET[0] + TURRET[1]);      // the least a storm tower's radius is multiplied by where a turret bulges out
const TEXB = NOISE_SCALE / NOISE_SIZE;
const TEXL = LOBE_SCALE / DETAIL_SIZE;
const TEXF = FINE_SCALE / DETAIL_SIZE;
const FOG_NS = NOISE_SCALE / 2;
const FOG_TEXB = NOISE_SCALE / 2 / NOISE_SIZE;
const SUN_GAIN = 0.4;
const GAMMA = 0.1125;

// Ground shadows that follow the clouds drawn here: uniform holders live in ENV from module load
// so groundlight.js / terrain shaders built before CloudRenderer still bind to the live TSL uniform nodes.
export const CLOUD_SHADOW_UNIFORMS = ['tWxC', 'tCloudNoise', 'tCloudDetail', 'tCloudCurl', 'uCloudDriftN', 'uCloudDriftM', 'uCloudDriftD', 'uCloudDriftW', 'uCloudDriftV', 'uCloudDriftS', 'uCloudShear', 'uCloudAniso', 'uCloudCells', 'uCloudFogBank', 'uCloudFogAmt'];
for (const k of CLOUD_SHADOW_UNIFORMS) {
  if (ENV[k]) continue;
  if (k === 'uCloudFogBank') ENV[k] = uArr([0, 1, 2, 3].map(() => new THREE.Vector4(0, 0, 1, -1e5)));
  else if (k === 'uCloudFogAmt') ENV[k] = uSharedVal(new THREE.Vector4());
  else if (k === 'tCloudNoise' || k === 'tCloudDetail') ENV[k] = uTex3D(null);
  else if (k[0] === 't') ENV[k] = uTex(null);
  else if (k === 'uCloudCells') ENV[k] = uSharedVal(0);
  else if (k === 'uCloudDriftM' || k === 'uCloudDriftD') ENV[k] = uSharedVal(new THREE.Vector3());
  else ENV[k] = uSharedVal(new THREE.Vector2(k === 'uCloudAniso' || k === 'uCloudShear' ? 1 : 0, 0));
}

// ---- Shared TSL structs & cloud density model (used by cloudShadowDepthTSL, cloudMat, and probeDensity)

const SITE_KEYS = [
  'cov', 'conv', 'precip', 'base', 'wb', 'top',
  'rho', 'rhoA', 'ph', 'cwb', 'ctop', 'cw',
  'warp', 'aged', 'meso', 'rough', 'vary',
  'lo', 'hi', 'alo', 'ahi',
  'fog', 'ftop', 'fresh',
];
const SiteStruct = TSL.struct({
  cov: 'float', conv: 'float', precip: 'float', base: 'float', wb: 'float', top: 'float',
  rho: 'float', rhoA: 'float', ph: 'float', cwb: 'float', ctop: 'float', cw: 'float',
  warp: 'vec2', aged: 'float', meso: 'float', rough: 'float', vary: 'float',
  lo: 'float', hi: 'float', alo: 'float', ahi: 'float',
  fog: 'float', ftop: 'float', fresh: 'float',
}, 'Site');
const mkSite = (o) => SiteStruct(...SITE_KEYS.map((k) => o[k]));

const DensOut = TSL.struct({
  d: 'float', crease: 'float', anv: 'float', h: 'float', fog: 'float',
}, 'DensOut');

const MRT2 = TSL.struct({ a: 'vec4', b: 'vec4' }, 'MRT2');

const LROT = TSL.mat3(...LOBE_ROT);
const FROT = TSL.mat3(...FINE_ROT);
const FOG_COMPS = ['x', 'y', 'z', 'w'];

/**
 * Build the shared TSL cloud density functions (getSite, siteNoise, mixSite, cellCover, layerDensity,
 * fogDensity, cloudDensity) bound to uniform map `u` and compile-time flags `{ cells, fog }`.
 * Mirrors Weather.density() up to the lobe stage (tier 1).
 */
function makeDensityTSL({ cells, fog, u, prefix = '' }) {
  const rA = 0.84 / TKEEP + 0.02, rB = 2.1 / TKEEP, rC = 0.84 / TKEEP, rD = 1.26 / TKEEP;
  const rAnv = 1.1 / TKEEP + 0.03;

  const getSite = TSL.Fn(([p]) => {
    const uv = p.xz.div(u.uWxHalf.mul(2.0)).add(0.5);
    const a = u.tWxA.sample(uv).level(0);
    const b = u.tWxB.sample(uv).level(0);
    const c = cells ? u.tWxC.sample(uv).level(0) : TSL.vec4(CELL_R1 + 0.1, CELL_R1 + 0.1, 0.0, 0.064);
    const cov = a.r.toVar(), conv = a.g, precip = a.b;
    const base = b.r.mul(TEX_ALT), top = b.g.mul(TEX_ALT), fresh = b.a;
    const fogAmt = TSL.float(0.0).toVar(), ftop = TSL.float(-1.0e9).toVar();
    if (fog) {
      const fw = TSL.float(0.0).toVar(), ft = TSL.float(0.0).toVar(), sup = TSL.float(0.0).toVar();
      for (let i = 0; i < 4; i++) {
        const fb = u.uFogBank.element(i);
        const amt = u.uFogAmt[FOG_COMPS[i]];
        const fd = TSL.distance(p.xz, fb.xy);
        const fa = amt.mul(TSL.float(1.0).sub(TSL.smoothstep(fb.z.mul(0.65), fb.z.mul(1.12), fd)));
        fogAmt.assign(TSL.max(fogAmt, fa));
        fw.addAssign(fa);
        ft.addAssign(fa.mul(fb.w));
        sup.assign(TSL.max(sup, TSL.min(amt.mul(4.0), 1.0).mul(TSL.float(1.0).sub(TSL.smoothstep(fb.z.mul(1.3).add(3000.0), fb.z.mul(1.3).add(6000.0), fd)))));
      }
      TSL.If(fw.greaterThan(0.0), () => { ftop.assign(ft.div(fw)); });
      cov.mulAssign(TSL.float(1.0).sub(sup));
    }
    const drop = precip.mul(TSL.mix(SCUD_LAYER, SCUD_CONV, conv));
    const wb = base.sub(drop);
    const rho = c.r, rhoA = c.g, ph = c.b;
    const cw = TSL.float(1.0).sub(TSL.smoothstep(CELL_R0, CELL_R1, TSL.min(c.r, c.g)));
    const cwb = c.a.mul(TEX_ALT).sub(drop);
    const ctop = c.a.mul(TEX_ALT).add(2980.0).add(TSL.smoothstep(0.0, 0.42, c.b).mul(7600.0));
    const g = cov.greaterThan(0.01).and(cw.lessThan(0.999));
    const k = cw.greaterThan(0.001);
    const cth = ctop.sub(cwb);
    const hTInner = TSL.max(TSL.float(1.0).sub(TSL.sqrt(TSL.max(rho.sub(rC).div(rD), 0.0))), 0.0);
    const hT = TSL.select(rho.lessThan(rA), TSL.float(1.0), TSL.select(rho.lessThan(rB), TSL.sqrt(hTInner).mul(0.53).add(0.02), TSL.float(0.0)));
    const tow = k.and(hT.greaterThan(0.0));
    const anv = k.and(hT.lessThan(0.7)).and(rhoA.lessThan(2.5)).and(ph.greaterThan(0.3));
    const tTop = cwb.add(hT.mul(cth));
    const lo = TSL.select(g, TSL.select(tow, TSL.min(wb, cwb), wb), TSL.select(tow, cwb, TSL.float(1.0e9))).toVar();
    const hi = TSL.select(g, TSL.select(tow, TSL.max(top, tTop), top), TSL.select(tow, tTop, TSL.float(-1.0e9))).toVar();
    const alo = TSL.select(anv, cwb.add(TSL.select(rho.lessThan(rAnv), TSL.float(0.6), TSL.float(0.72)).mul(cth)), TSL.float(1.0e9)).toVar();
    const ahi = TSL.select(anv, ctop, TSL.float(-1.0e9)).toVar();
    TSL.If(anv.and(hi.greaterThanEqual(alo)), () => {
      hi.assign(ahi); alo.assign(1.0e9); ahi.assign(-1.0e9);
    }).ElseIf(anv.and(hi.lessThan(lo)), () => {
      lo.assign(alo); hi.assign(ahi); alo.assign(1.0e9); ahi.assign(-1.0e9);
    });
    return mkSite({
      cov, conv, precip, base, wb, top,
      rho, rhoA, ph, cwb, ctop, cw,
      warp: TSL.vec2(0.0), aged: TSL.float(0.5), meso: TSL.float(0.5), rough: TSL.float(0.5), vary: TSL.float(0.0),
      lo, hi, alo, ahi,
      fog: fogAmt, ftop, fresh,
    });
  }).setLayout({ name: `${prefix}getSite`, type: 'Site', inputs: [{ name: 'p', type: 'vec3' }] });

  const siteNoise = TSL.Fn(([s, p]) => {
    const out = s.toVar();
    const wv = u.tNoise.sample(p.add(TSL.vec3(u.uDriftW.x, 0.0, u.uDriftW.y)).div(WARP_SCALE)).level(0.0);
    out.get('warp').assign(wv.ba.sub(0.5).mul(TSL.vec2(WARP_AMP[0], WARP_AMP[1])));
    out.get('aged').assign(wv.g);
    out.get('meso').assign(wv.r);
    const vv = u.tNoise.sample(p.add(TSL.vec3(u.uDriftV.x, 0.0, u.uDriftV.y)).xzy.div(VARY_SCALE)).level(0.0);
    out.get('vary').assign(vv.a.sub(0.5).mul(0.6).add(vv.r.sub(0.5).mul(0.4)));
    out.get('rough').assign(vv.g);
    return out;
  }).setLayout({ name: `${prefix}siteNoise`, type: 'Site', inputs: [{ name: 's', type: 'Site' }, { name: 'p', type: 'vec3' }] });

  const mixSite = TSL.Fn(([a, b, k]) => {
    const s = a.toVar();
    s.get('cov').assign(TSL.mix(a.get('cov'), b.get('cov'), k));
    s.get('conv').assign(TSL.mix(a.get('conv'), b.get('conv'), k));
    s.get('precip').assign(TSL.mix(a.get('precip'), b.get('precip'), k));
    s.get('base').assign(TSL.mix(a.get('base'), b.get('base'), k));
    s.get('wb').assign(TSL.mix(a.get('wb'), b.get('wb'), k));
    s.get('top').assign(TSL.mix(a.get('top'), b.get('top'), k));
    s.get('rho').assign(TSL.mix(a.get('rho'), b.get('rho'), k));
    s.get('rhoA').assign(TSL.mix(a.get('rhoA'), b.get('rhoA'), k));
    s.get('ph').assign(TSL.mix(a.get('ph'), b.get('ph'), k));
    s.get('cwb').assign(TSL.mix(a.get('cwb'), b.get('cwb'), k));
    s.get('ctop').assign(TSL.mix(a.get('ctop'), b.get('ctop'), k));
    s.get('cw').assign(TSL.mix(a.get('cw'), b.get('cw'), k));
    s.get('fog').assign(TSL.mix(a.get('fog'), b.get('fog'), k));
    const af = a.get('fog').greaterThan(0.0), bf = b.get('fog').greaterThan(0.0);
    s.get('ftop').assign(TSL.select(af, TSL.select(bf, TSL.mix(a.get('ftop'), b.get('ftop'), k), a.get('ftop')), b.get('ftop')));
    s.get('fresh').assign(TSL.mix(a.get('fresh'), b.get('fresh'), k));
    return s;
  }).setLayout({ name: `${prefix}mixSite`, type: 'Site', inputs: [{ name: 'a', type: 'Site' }, { name: 'b', type: 'Site' }, { name: 'k', type: 'float' }] });

  // Returns vec3(cover, anv, und)
  const cellCover = TSL.Fn(([rho, rhoA, hc, ph, skirt, tall]) => {
    const grow = TSL.smoothstep(0.0, 0.25, ph);
    const fade = TSL.float(1.0).sub(TSL.smoothstep(0.8, 1.0, ph));
    const an = TSL.smoothstep(0.3, 0.5, ph).mul(TSL.float(1.0).sub(TSL.smoothstep(0.93, 1.0, ph)));
    const lw = TSL.float(1.0).sub(TSL.smoothstep(0.0, tall.mul(0.32), hc));
    const low = lw.mul(lw);
    const cap = TSL.smoothstep(TSL.mix(0.72, 0.9, an), 1.0, hc);
    const taper = TSL.smoothstep(0.25, 0.85, hc).mul(TSL.float(1.0).sub(an));
    const flare = an.mul(TSL.smoothstep(0.6, 0.86, hc));
    const rin = TSL.mix(TSL.float(0.56).sub(taper.mul(0.12)).add(flare.mul(0.12)), skirt.mul(0.7), low).mul(TSL.float(1.0).sub(cap));
    const rout = TSL.mix(TSL.float(0.84).sub(taper.mul(0.22)).add(flare.mul(0.26)), skirt.mul(1.45), low).mul(TSL.float(1.0).sub(cap.mul(0.8)));
    const k = TSL.float(1.0).sub(TSL.smoothstep(rin, rout, rho)).mul(grow).mul(fade);
    const e = TSL.smoothstep(0.3, 2.4, rhoA);
    const lo = e.mul(0.11).add(0.79), up = TSL.float(0.95).sub(e.mul(0.03));
    const ka = an.mul(TSL.smoothstep(lo.sub(0.03), lo.add(0.03), hc))
      .mul(TSL.float(1.0).sub(TSL.smoothstep(up.sub(0.035), up.add(0.015), hc)))
      .mul(TSL.float(1.0).sub(TSL.smoothstep(1.1, 2.5, rhoA)));
    const anv = TSL.clamp(ka.sub(k).mul(4.0), 0.0, 1.0);
    const und = TSL.float(1.0).sub(TSL.smoothstep(lo.add(0.01), lo.add(0.07), hc));
    return TSL.vec3(TSL.max(k, ka), anv, und);
  }).setLayout({
    name: `${prefix}cellCover`, type: 'vec3',
    inputs: [
      { name: 'rho', type: 'float' }, { name: 'rhoA', type: 'float' }, { name: 'hc', type: 'float' },
      { name: 'ph', type: 'float' }, { name: 'skirt', type: 'float' }, { name: 'tall', type: 'float' },
    ],
  });

  const layerDensity = TSL.Fn(([p, s, fp, tier, detail, pix]) => {
    const res = DensOut(TSL.select(tier.lessThan(0), TSL.float(-1.0), TSL.float(0.0)), TSL.float(0.0), TSL.float(0.0), TSL.float(0.0), TSL.float(0.0)).toVar();
    const sCov = s.get('cov'), sConv = s.get('conv'), sBase = s.get('base'), sWb = s.get('wb'), sTop = s.get('top');
    const sCw = s.get('cw'), sCwb = s.get('cwb'), sCtop = s.get('ctop'), sRho = s.get('rho'), sRhoA = s.get('rhoA'), sPh = s.get('ph');
    const sWarp = s.get('warp'), sAged = s.get('aged'), sMeso = s.get('meso'), sRough = s.get('rough'), sVary = s.get('vary'), sFresh = s.get('fresh');
    const thick = TSL.max(sTop.sub(sWb), 1.0), h = p.y.sub(sWb).div(thick);
    const cthick = TSL.max(sCtop.sub(sCwb), 1.0), hc = p.y.sub(sCwb).div(cthick);
    const inG = sCov.greaterThan(0.01).and(h.greaterThan(0.0)).and(h.lessThan(1.0));
    const inC = sCw.greaterThan(0.001).and(hc.greaterThan(0.0)).and(hc.lessThan(1.0));
    TSL.If(inG.or(inC), () => {
      const lod = TSL.clamp(TSL.log2(TSL.max(fp.div(TEXB), 1.0e-6)), 0.0, 6.0);
      const cv = TSL.smoothstep(0.1, 0.5, sConv);
      const hCl = TSL.clamp(h, 0.0, 1.0), hcCl = TSL.clamp(hc, 0.0, 1.0);
      const hh = TSL.mix(hCl, hcCl, sCw), cve = TSL.max(cv, sCw);
      const hm = TSL.mix(hCl.mul(thick), hcCl.mul(cthick), sCw);
      const lean = u.uShear.mul(hh.mul(hh).mul(TSL.mix(thick, cthick, sCw)).mul(0.2).mul(TSL.mix(sConv, 1.0, sCw))).add(sWarp);
      const q = TSL.vec3(p.x.add(lean.x), p.y, p.z.add(lean.y));
      const nz = u.tNoise.sample(TSL.vec3(q.x, q.y.mul(NOISE_SQUASH), q.z).add(TSL.vec3(u.uDriftN.x, 0.0, u.uDriftN.y)).div(NOISE_SCALE)).level(lod);
      const n = nz.r.toVar();
      const thG = TSL.float(2.0).toVar(), deep = TSL.float(0.0).toVar(), topz = TSL.float(0.0).toVar(), scud = TSL.float(0.0).toVar();
      TSL.If(inG, () => {
        const ce = TSL.clamp(
          sCov.mul(cv.mul(0.3).add(1.0))
            .mul(TSL.float(1.0).add(sVary.mul(VARY_AMP).mul(TSL.mix(0.3, 1.0, cv))))
            .mul(TSL.float(1.0).add(sMeso.sub(0.5).mul(MESO_AMP).mul(cv))),
          0.0, 1.0,
        );
        const rag = sBase.sub(sWb).div(thick);
        scud.assign(TSL.float(1.0).sub(TSL.smoothstep(rag.mul(0.6), rag.add(0.004), h)).mul(TSL.step(0.0005, rag)));
        deep.assign(TSL.smoothstep(5000.0, 8000.0, thick));
        const tC = ce.add(0.12).mul(h).mul(h)
          .add(TSL.float(1.0).sub(TSL.smoothstep(0.0, 200.0, h.mul(thick))).mul(0.05))
          .sub(deep.mul(0.45).mul(TSL.smoothstep(0.76, 0.9, h)).mul(TSL.float(1.0).sub(TSL.smoothstep(0.95, 1.0, h))))
          .add(TSL.float(1.0).sub(TSL.smoothstep(0.0, rag.mul(1.6).add(0.035), h)));
        const zt = TSL.clamp(TSL.float(450.0).div(thick), 0.06, 0.5);
        const zb = TSL.clamp(TSL.float(110.0).div(thick), 0.02, 0.2).add(rag.mul(1.3));
        const tS = TSL.smoothstep(TSL.float(1.0).sub(zt), 1.0, h)
          .add(TSL.float(1.0).sub(TSL.smoothstep(0.0, zb, h)))
          .add(TSL.smoothstep(2000.0, 4000.0, thick).mul(0.3).mul(TSL.float(0.5).sub(TSL.cos(h.mul(thick).mul(0.0037)).mul(0.5))))
          .toVar();
        topz.assign(TSL.float(1.0).sub(cv).mul(TSL.smoothstep(TSL.float(1.0).sub(zt.mul(2.2)), TSL.float(1.0).sub(zt), h)).mul(TSL.float(1.0).sub(sCw)));
        TSL.If(topz.greaterThan(0.02), () => {
          const f = TSL.vec2(TSL.dot(p.xz, u.uAniso), TSL.dot(p.xz, TSL.vec2(u.uAniso.y.negate(), u.uAniso.x))).add(u.uDriftS);
          const n2 = u.tNoise.sample(TSL.vec3(f.x.div(29200.0), p.y.div(7300.0), f.y.div(7300.0))).level(TSL.max(lod.sub(0.8), 0.0)).g;
          const cleft = TSL.float(1.0).sub(TSL.mix(nz.g, n2, 0.5));
          tS.addAssign(topz.mul(CLEFT).mul(cleft.mul(cleft).sub(0.3)));
        });
        thG.assign(TSL.float(1.0).sub(ce).add(TSL.mix(tS, tC, cv)));
      });
      const thC = TSL.float(2.0).toVar(), anv = TSL.float(0.0).toVar(), und = TSL.float(0.0).toVar();
      TSL.If(inC, () => {
        const rho = sRho.mul(TSL.float(1.0).sub(nz.a.sub(0.5).mul(TURRET[0])).sub(nz.g.sub(0.5).mul(TURRET[1])));
        const cc = cellCover(rho, sRhoA, hc, sPh, sVary.mul(0.9).add(1.0), nz.a.sub(0.5).mul(1.3).add(1.0)).toVar();
        anv.assign(cc.y); und.assign(cc.z);
        thC.assign(TSL.float(1.0).sub(cc.x).mul(1.35).add(TSL.float(1.0).sub(TSL.smoothstep(0.0, sBase.sub(sWb).div(cthick).mul(1.6).add(0.03), hc))));
      });
      const th = TSL.mix(thG, thC, sCw);
      const fd = TSL.max(fp, detail);
      const undA = und.mul(anv);
      if (cells) {
        TSL.If(anv.greaterThan(0.0), () => {
          const f = TSL.vec2(TSL.dot(p.xz, u.uAniso), TSL.dot(p.xz, TSL.vec2(u.uAniso.y.negate(), u.uAniso.x))).add(u.uDriftS);
          const streak = u.tNoise.sample(TSL.vec3(f.x.div(14600.0), p.y.div(7300.0), f.y.div(1825.0))).level(TSL.clamp(TSL.log2(TSL.max(fd.div(14.0), 1.0e-6)), 0.0, 6.0)).b;
          const fib = u.tDetail.sample(TSL.vec3(f.x.div(3650.0), p.y.div(1825.0), f.y.div(608.3333))).level(TSL.clamp(TSL.log2(TSL.max(fd.div(4.8), 1.0e-6)), 0.0, 7.0)).b;
          const na = TSL.float(0.5).add(n.sub(0.5).mul(0.3))
            .add(streak.sub(0.5).mul(0.5).add(fib.sub(0.5).mul(0.2)).mul(TSL.float(1.0).sub(undA.mul(0.9))))
            .toVar();
          TSL.If(undA.greaterThan(0.01), () => {
            const mam = u.tDetail.sample(TSL.vec3(q.x.add(u.uDriftN.x), 950.0, q.z.add(u.uDriftN.y)).div(3175.0)).level(TSL.clamp(TSL.log2(TSL.max(fd.div(25.0), 1.0e-6)), 0.0, 7.0)).r;
            na.addAssign(mam.sub(0.5).mul(0.34).mul(undA).mul(TSL.smoothstep(0.45, 0.7, sAged)).mul(TSL.float(1.0).sub(TSL.smoothstep(1.3, 2.1, sRhoA))));
          });
          n.assign(TSL.mix(n, na, anv));
        });
      }
      const soft = TSL.smoothstep(0.55, 0.9, sAged);
      const twBase = TSL.mix(
        TSL.float(0.7).sub(topz.mul(0.45)),
        TSL.float(0.06).add(soft.mul(0.8).mul(TSL.float(1.0).sub(sCw.mul(0.8)))).add(TSL.float(1.0).sub(TSL.smoothstep(0.0, 160.0, hm)).mul(0.45)),
        cve,
      );
      const tw0 = TSL.clamp(TSL.mix(TSL.mix(twBase, 1.0, TSL.max(anv.mul(TSL.float(1.0).sub(undA)), scud)), 0.0, undA), 0.0, 1.0);
      const form = sFresh.mul(TSL.float(1.0).sub(sCw));
      const tw = TSL.mix(tw0, 1.0, form.mul(0.75));
      const topw = TSL.mix(0.35, 1.0, TSL.max(TSL.smoothstep(0.0, 250.0, hm), cve))
        .mul(TSL.float(1.0).sub(deep.mul(0.55).mul(TSL.float(1.0).sub(sCw)).mul(TSL.smoothstep(0.7, 0.9, hh))))
        .mul(TSL.float(1.0).sub(anv.mul(0.5)));
      const eL = TSL.mix(LOBE_AMP[0], LOBE_AMP[1], cve).mul(topw).mul(TSL.mix(0.6, 1.35, sRough))
        .mul(tw.mul(0.35).add(1.0)).mul(TSL.float(1.0).sub(sCw.mul(0.1))).mul(TSL.float(1.0).sub(undA.mul(0.7)));
      const eF = eL.mul(FINE_AMP);
      const cutAvg = TSL.mix(0.61, 0.70, tw);
      const y = n.sub(th).add(cutAvg.mul(eL.add(eF))).toVar();
      TSL.If(tier.lessThan(0), () => {
        res.get('d').assign(y.add(0.04).add(lod.mul(0.05)));
      }).ElseIf(y.greaterThan(0.0), () => {
        const crisp = cve.mul(TSL.smoothstep(0.0, 160.0, hm)).mul(TSL.float(1.0).sub(anv)).mul(TSL.float(1.0).sub(tw.mul(0.6)));
        const young = TSL.float(1.0).sub(soft).mul(TSL.mix(TSL.smoothstep(0.15, 0.7, hh).mul(0.25).add(0.75), 1.0, sCw));
        const edge0 = TSL.mix(TSL.mix(0.14, 0.03, TSL.smoothstep(0.45, 0.85, hh).mul(TSL.float(1.0).sub(anv))), TSL.mix(0.08, 0.009, young), crisp);
        const edge = TSL.max(edge0.mul(lod.mul(0.6).add(1.0)).mul(form.mul(6.0).add(1.0)), pix.mul(0.0028));
        const skin = y.lessThan(eL.add(eF).add(edge));
        const cutL = cutAvg.toVar(), cutF = cutAvg.toVar();
        TSL.If(tier.greaterThan(0).and(skin), () => {
          const lodL = TSL.log2(TSL.max(fd.div(TEXL), 1.0e-6));
          TSL.If(lodL.lessThan(5.5), () => {
            const warpQ = q.add(nz.bga.sub(0.5).mul(TSL.vec3(LOBE_WARP, 0.4 * LOBE_WARP, -LOBE_WARP)));
            const d = u.tDetail.sample(LROT.mul(warpQ).add(u.uDriftM).div(LOBE_SCALE)).level(TSL.max(lodL, 0.0));
            const b = TSL.float(1.0).sub(TSL.mix(d.r, d.g, TSL.float(1.0).sub(undA).mul(0.36)));
            const w = TSL.mix(d.b, d.a, 0.42);
            cutL.assign(TSL.mix(TSL.pow(TSL.max(b, 0.0), 0.6667), TSL.float(1.0).sub(w.mul(w)), tw));
          });
        });
        y.subAssign(eL.mul(cutL));
        TSL.If(y.greaterThan(0.0), () => {
          TSL.If(tier.greaterThan(1).and(skin), () => {
            const lodF = TSL.log2(TSL.max(fd.div(TEXF), 1.0e-6));
            TSL.If(lodF.lessThan(4.6), () => {
              const d = u.tDetail.sample(FROT.mul(q).add(u.uDriftD).div(FINE_SCALE)).level(TSL.max(lodF, 0.0));
              const b = TSL.float(1.0).sub(TSL.mix(d.r, d.g, 0.36));
              const w = TSL.mix(d.b, d.a, 0.42);
              cutF.assign(TSL.mix(TSL.pow(TSL.max(b, 0.0), 0.6667), TSL.float(1.0).sub(w.mul(w)), tw));
            });
          });
          y.subAssign(eF.mul(cutF));
          TSL.If(y.greaterThan(0.0), () => {
            const x0 = TSL.min(y.div(TSL.max(edge, 1.0e-6)), 1.0);
            const x = x0.mul(x0.mul(0.7).add(0.3));
            const dens = x.mul(CLOUD_SIGMA)
              .mul(TSL.mix(0.75, 1.35, cve))
              .mul(TSL.mix(1.0, hh.mul(0.45).add(0.8), cve))
              .mul(TSL.float(1.0).sub(anv.mul(0.7)))
              .mul(TSL.float(1.0).sub(form.mul(0.7)));
            res.get('d').assign(dens);
            res.get('crease').assign(TSL.clamp(eL.mul(cutL).add(eF.mul(cutF)).div(TSL.max(eL.add(eF), 0.001)), 0.0, 1.0));
            res.get('anv').assign(anv);
            res.get('h').assign(hh);
          });
        });
      });
    });
    return res;
  }).setLayout({
    name: `${prefix}layerDensity`, type: 'DensOut',
    inputs: [
      { name: 'p', type: 'vec3' }, { name: 's', type: 'Site' }, { name: 'fp', type: 'float' },
      { name: 'tier', type: 'int' }, { name: 'detail', type: 'float' }, { name: 'pix', type: 'float' },
    ],
  });

  // Returns vec2(fogDensity, isFog)
  const fogDensity = fog ? TSL.Fn(([p, s, fp, tier, detail]) => {
    const out = TSL.vec2(TSL.select(tier.lessThan(0), TSL.float(-1.0), TSL.float(0.0)), 0.0).toVar();
    const sFog = s.get('fog'), dy = s.get('ftop').sub(p.y);
    TSL.If(sFog.greaterThanEqual(0.02).and(dy.greaterThanEqual(-FOG_TOP_MARGIN)), () => {
      TSL.If(tier.lessThan(0), () => {
        out.x.assign(1.0);
      }).Else(() => {
        const sWarp = s.get('warp');
        const q = TSL.vec3(p.x.add(sWarp.x), p.y.mul(4.0), p.z.add(sWarp.y));
        const nz = u.tNoise.sample(q.add(TSL.vec3(u.uDriftN.x, 0.0, u.uDriftN.y)).div(FOG_NS))
          .level(TSL.clamp(TSL.log2(TSL.max(fp.div(FOG_TEXB), 1.0e-6)), 0.0, 6.0));
        const y = TSL.min(
          dy.add(nz.r.sub(0.5).mul(90.0)).add(s.get('vary').mul(50.0)).div(45.0),
          nz.a.mul(0.6).add(nz.r.mul(0.4)).sub(1.0).add(sFog.mul(1.35)).div(0.12),
        ).toVar();
        TSL.If(y.greaterThan(0.0), () => {
          TSL.If(tier.greaterThan(0).and(y.lessThan(1.6)), () => {
            const lodL = TSL.log2(TSL.max(TSL.max(fp, detail).div(TEXL), 1.0e-6));
            TSL.If(lodL.lessThan(5.5), () => {
              const d = u.tDetail.sample(LROT.mul(TSL.vec3(q.x, p.y.mul(1.5), q.z)).add(u.uDriftM).div(LOBE_SCALE)).level(TSL.max(lodL, 0.0));
              const w = TSL.mix(d.b, d.a, 0.4);
              y.addAssign(w.mul(w).sub(0.3333).mul(0.9));
            });
          });
          out.y.assign(1.0);
          out.x.assign(TSL.clamp(y, 0.0, 1.0).mul(TSL.smoothstep(0.15, 0.8, nz.g).mul(0.63).add(0.37)).mul(CLOUD_SIGMA * 0.87));
        });
      });
    });
    return out;
  }).setLayout({
    name: `${prefix}fogDensity`, type: 'vec2',
    inputs: [
      { name: 'p', type: 'vec3' }, { name: 's', type: 'Site' }, { name: 'fp', type: 'float' },
      { name: 'tier', type: 'int' }, { name: 'detail', type: 'float' },
    ],
  }) : null;

  const cloudDensity = TSL.Fn(([p, s, fp, tier, detail, pix]) => {
    const res = layerDensity(p, s, fp, tier, detail, pix).toVar();
    if (fog) {
      const f = fogDensity(p, s, fp, tier, detail).toVar();
      res.get('d').assign(TSL.select(tier.lessThan(0), TSL.max(res.get('d'), f.x), res.get('d').add(f.x)));
      res.get('fog').assign(f.y);
    }
    return res;
  }).setLayout({
    name: `${prefix}cloudDensity`, type: 'DensOut',
    inputs: [
      { name: 'p', type: 'vec3' }, { name: 's', type: 'Site' }, { name: 'fp', type: 'float' },
      { name: 'tier', type: 'int' }, { name: 'detail', type: 'float' }, { name: 'pix', type: 'float' },
    ],
  });

  return { getSite, siteNoise, mixSite, cellCover, layerDensity, fogDensity, cloudDensity };
}

// ---- Exported TSL cloud shadow optical depth factory (imported by src/world/groundlight.js)
// Each material must build its own instance so Three.js TSL `.setLayout()` never caches one
// material's `nodeUniform*` indices and reuses them inside another material with different uniforms.

export function createCloudShadowDepthTSL(prefix = 'cs_') {
  const shadowDensity = makeDensityTSL({
    cells: true, fog: true, prefix,
    u: {
      tWxA: ENV.tWxA, tWxB: ENV.tWxB, tWxC: ENV.tWxC, tCurl: ENV.tCloudCurl,
      tNoise: ENV.tCloudNoise, tDetail: ENV.tCloudDetail,
      uDriftN: ENV.uCloudDriftN, uDriftM: ENV.uCloudDriftM, uDriftD: ENV.uCloudDriftD,
      uDriftW: ENV.uCloudDriftW, uDriftV: ENV.uCloudDriftV, uDriftS: ENV.uCloudDriftS,
      uShear: ENV.uCloudShear, uAniso: ENV.uCloudAniso,
      uFogBank: ENV.uCloudFogBank, uFogAmt: ENV.uCloudFogAmt, uWxHalf: ENV.uWxHalf,
    },
  });
  return TSL.Fn(([p]) => {
    const { getSite, siteNoise, layerDensity } = shadowDensity;
    const L = ENV.uSunDir.div(TSL.max(ENV.uSunDir.y, 0.12));
    const od = TSL.float(0.0).toVar();
    const a = getSite(p.add(L.mul(TSL.max(TSL.float(1200.0).sub(p.y), 100.0)))).toVar();
    TSL.If(a.get('hi').greaterThan(a.get('lo')), () => {
      a.assign(siteNoise(a, p.add(L.mul(TSL.max(a.get('lo').add(300.0).sub(p.y), 100.0)))));
      const y0 = TSL.max(a.get('lo'), p.y);
      const D = TSL.max(a.get('hi').sub(y0), 0.0);
      const taps = [[0.05, 0.1], [0.2, 0.2], [0.6, 0.7]];
      for (let k = 0; k < 3; k++) {
        const [f, w] = taps[k];
        const q = p.add(L.mul(y0.add(D.mul(f)).sub(p.y)));
        const s = getSite(q).toVar();
        s.get('warp').assign(a.get('warp'));
        s.get('aged').assign(a.get('aged'));
        s.get('meso').assign(a.get('meso'));
        s.get('rough').assign(a.get('rough'));
        s.get('vary').assign(a.get('vary'));
        od.addAssign(layerDensity(q, s, TSL.max(D.mul(w * 0.5), 150.0), TSL.int(0), TSL.float(0.0), TSL.float(0.0)).get('d').mul(D.mul(w)));
      }
    });
    TSL.If(ENV.uCloudCells.greaterThan(0.5), () => {
      const c = getSite(p.add(L.mul(TSL.float(9600.0).sub(p.y)))).toVar();
      TSL.If(c.get('cw').greaterThan(0.001), () => {
        const q = p.add(L.mul(TSL.mix(c.get('cwb'), c.get('ctop'), 0.87).sub(p.y)));
        const c2 = siteNoise(getSite(q), q).toVar();
        od.addAssign(layerDensity(q, c2, TSL.float(600.0), TSL.int(0), TSL.float(0.0), TSL.float(0.0)).get('d').mul(0.16).mul(c2.get('ctop').sub(c2.get('cwb'))));
      });
    });
    const g = getSite(p).toVar();
    TSL.If(g.get('fog').greaterThan(0.02), () => {
      od.addAssign(TSL.float(CLOUD_SIGMA * 0.55).mul(TSL.min(g.get('fog').mul(1.35), 1.0)).mul(TSL.max(g.get('ftop').sub(p.y), 0.0)));
    });
    return od.mul(TSL.length(L));
  }).setLayout({ name: `${prefix}cloudShadowDepth`, type: 'float', inputs: [{ name: 'p', type: 'vec3' }] });
}

/** TSL: Optical depth of cloud along the sun's ray through world point `p`. */
export const cloudShadowDepthTSL = createCloudShadowDepthTSL('cs_');

// ---- Shared shader math helpers

const desat = (c, k) => TSL.mix(c, TSL.vec3(TSL.dot(c, TSL.vec3(0.25, 0.6, 0.15))), k);
const hg = (mu, g) => {
  const g2 = g * g;
  return TSL.float(1.0 - g2).div(TSL.pow(TSL.max(TSL.float(1.0 + g2).sub(mu.mul(2.0 * g)), 1.0e-5), 1.5));
};
const phase = (mu, k) => TSL.mix(hg(mu, -0.1 * k), hg(mu, 0.8 * k), 0.5);
const ign = (p) => TSL.fract(TSL.fract(TSL.dot(p, TSL.vec2(0.06711056, 0.00583715))).mul(52.9829189));

const rainbowTSL = TSL.Fn(([deg]) => {
  const a = deg.sub(40.4).div(2.2), b = TSL.float(53.2).sub(deg).div(3.2);
  const c1 = TSL.clamp(TSL.vec3(TSL.float(1.5).sub(TSL.abs(a.mul(4.0).sub(3.3))), TSL.float(1.5).sub(TSL.abs(a.mul(4.0).sub(2.1))), TSL.float(1.5).sub(TSL.abs(a.mul(4.0).sub(0.8)))), 0.0, 1.0)
    .mul(TSL.smoothstep(0.0, 0.12, a)).mul(TSL.float(1.0).sub(TSL.smoothstep(0.85, 1.0, a)));
  const c2 = TSL.clamp(TSL.vec3(TSL.float(1.5).sub(TSL.abs(b.mul(4.0).sub(3.3))), TSL.float(1.5).sub(TSL.abs(b.mul(4.0).sub(2.1))), TSL.float(1.5).sub(TSL.abs(b.mul(4.0).sub(0.8)))), 0.0, 1.0)
    .mul(TSL.smoothstep(0.0, 0.12, b)).mul(TSL.float(1.0).sub(TSL.smoothstep(0.85, 1.0, b)));
  return c1.add(c2.mul(0.22)).add(TSL.vec3(0.05).mul(TSL.float(1.0).sub(TSL.smoothstep(38.0, 40.4, deg))));
});

// 1 where two texels were marched to the same surface.
const sameDepth = TSL.Fn(([da, db, ta, tb]) => {
  const m = TSL.float(1.0).sub(TSL.smoothstep(0.08, 0.3, TSL.abs(da.sub(db)).div(TSL.max(TSL.min(da, db), 1.0))));
  return TSL.max(m, TSL.float(1.0).sub(TSL.smoothstep(0.02, 0.1, ta)).mul(TSL.float(1.0).sub(TSL.smoothstep(0.02, 0.1, tb))));
}).setLayout({
  name: 'sameDepth', type: 'float',
  inputs: [{ name: 'da', type: 'float' }, { name: 'db', type: 'float' }, { name: 'ta', type: 'float' }, { name: 'tb', type: 'float' }],
});

// ---- 1. Volumetric cloud ray-march pass (MRT count: 2)

function makeCloudMaterial(u, cfg) {
  const { getSite, siteNoise, mixSite, cloudDensity } = makeDensityTSL({ cells: !!cfg.CELLS, fog: !!cfg.FOG, u });

  const overhead = TSL.Fn(([s, y]) => {
    const cv = TSL.smoothstep(0.1, 0.5, s.get('conv'));
    const layer = s.get('cov').mul(s.get('cov')).mul(TSL.max(s.get('top').sub(TSL.max(y, s.get('wb'))), 0.0)).mul(TSL.mix(1.0, 0.3, cv));
    const an = TSL.smoothstep(0.3, 0.5, s.get('ph')).mul(TSL.float(1.0).sub(TSL.smoothstep(1.1, 2.5, s.get('rhoA'))));
    const cthick = TSL.max(s.get('ctop').sub(s.get('cwb')), 1.0);
    const cell = TSL.float(1.0).sub(TSL.smoothstep(0.3, 0.9, s.get('rho'))).mul(TSL.max(s.get('ctop').sub(TSL.max(y, s.get('cwb'))), 0.0))
      .add(an.mul(0.12).mul(cthick).mul(TSL.step(y, s.get('cwb').add(cthick.mul(0.85)))).mul(0.4));
    return TSL.float(CLOUD_SIGMA * 0.4).mul(TSL.mix(layer, cell, s.get('cw')));
  }).setLayout({ name: 'overhead', type: 'float', inputs: [{ name: 's', type: 'Site' }, { name: 'y', type: 'float' }] });

  const lightDepth = TSL.Fn(([p, s, fp, detail, pix]) => {
    const od = TSL.float(0.0).toVar(), st = TSL.float(22.0).toVar(), t = TSL.float(0.0).toVar();
    const s2 = cfg.LIGHT_SITE ? getSite(p.add(u.uSunDir.mul(1500.0))).toVar() : null;
    TSL.Loop({ start: TSL.int(0), end: TSL.int(cfg.LIGHT_STEPS), type: 'int' }, ({ i }) => {
      const tm = t.add(st.mul(0.5));
      const site = cfg.LIGHT_SITE ? mixSite(s, s2, TSL.min(tm.div(1500.0), 1.3)) : s;
      const tier = TSL.select(i.lessThan(2), TSL.int(cfg.LIGHT_NEAR), TSL.int(cfg.LIGHT_TIER));
      od.addAssign(cloudDensity(p.add(u.uSunDir.mul(tm)), site, TSL.max(fp, st.mul(0.7)), tier, detail, pix).get('d').mul(st));
      t.addAssign(st); st.mulAssign(2.2);
    });
    if (cfg.FAR_SHADOW) {
      const pf = p.add(u.uSunDir.mul(t.add(1000.0)));
      const sf = getSite(pf).toVar();
      sf.get('warp').assign(s.get('warp'));
      sf.get('aged').assign(s.get('aged'));
      sf.get('meso').assign(s.get('meso'));
      sf.get('rough').assign(s.get('rough'));
      sf.get('vary').assign(s.get('vary'));
      od.addAssign(cloudDensity(pf, sf, TSL.float(900.0), TSL.int(0), detail, pix).get('d').mul(2200.0));
    }
    return od;
  }).setLayout({
    name: 'lightDepth', type: 'float',
    inputs: [
      { name: 'p', type: 'vec3' }, { name: 's', type: 'Site' }, { name: 'fp', type: 'float' },
      { name: 'detail', type: 'float' }, { name: 'pix', type: 'float' },
    ],
  });

  // Returns vec3(upOd, sideOd, farOd)
  const skyDepth = TSL.Fn(([p, s, fp, detail, pix]) => {
    const od = TSL.float(0.0).toVar(), y = p.y.toVar(), side = TSL.float(0.0).toVar();
    if (cfg.SKY_STEPS === 1) {
      od.addAssign(cloudDensity(p.add(TSL.vec3(0.0, 100.0, 0.0)), s, TSL.max(fp, 140.0), TSL.int(0), detail, pix).get('d').mul(200.0));
      y.addAssign(200.0);
    } else if (cfg.SKY_STEPS > 1) {
      const sh = u.uSunDir.xz.negate().div(TSL.max(TSL.length(u.uSunDir.xz), 0.05));
      const back = TSL.normalize(TSL.vec3(sh.x, 0.35, sh.y));
      od.addAssign(cloudDensity(p.add(TSL.vec3(0.0, 45.0, 0.0)), s, TSL.max(fp, 60.0), TSL.int(cfg.LIGHT_TIER), detail, pix).get('d').mul(90.0));
      od.addAssign(cloudDensity(p.add(TSL.vec3(0.0, 290.0, 0.0)), s, TSL.max(fp, 280.0), TSL.int(0), detail, pix).get('d').mul(400.0));
      y.addAssign(490.0);
      side.assign(cloudDensity(p.add(back.mul(130.0)), s, TSL.max(fp, 180.0), TSL.int(0), detail, pix).get('d').mul(300.0));
    }
    const far = overhead(s, y);
    return TSL.vec3(od, side, far);
  }).setLayout({
    name: 'skyDepth', type: 'vec3',
    inputs: [
      { name: 'p', type: 'vec3' }, { name: 's', type: 'Site' }, { name: 'fp', type: 'float' },
      { name: 'detail', type: 'float' }, { name: 'pix', type: 'float' },
    ],
  });

  const backDepth = TSL.Fn(([q]) => {
    const d = u.tDepth.load(q).r;
    const a = u.tSubjDepth.load(q).r;
    return TSL.select(a.lessThan(0.9999999).and(a.lessThanEqual(d.add(2.0e-6))), TSL.float(-1.0), d);
  }).setLayout({ name: 'backDepth', type: 'float', inputs: [{ name: 'q', type: 'ivec2' }] });

  // Unified hardware depth [0, 1] -> positive view-space Z (identical on WebGPU & WebGL2).
  const linearZ = (depth) => u.uNear.mul(u.uFar).div(TSL.max(u.uFar.sub(depth.mul(u.uFar.sub(u.uNear))), 1.0e-6));

  const marchFn = TSL.Fn(() => {
    const ndc = screenToNdc(TSL.screenUV);
    const v = u.uProjInv.mul(TSL.vec4(ndc, 1.0, 1.0));
    const rd = TSL.normalize(u.uCamWorld.mul(TSL.vec4(v.xyz.div(v.w), 0.0)).xyz);
    const fwd = TSL.normalize(u.uCamWorld.element(2).xyz).negate();

    const dsz = TSL.ivec2(TSL.textureSize(u.tDepth, TSL.int(0)));
    const dmx = dsz.sub(1);
    const dc = TSL.ivec2(TSL.screenUV.mul(TSL.vec2(dsz)));

    const depth = backDepth(TSL.clamp(dc, TSL.ivec2(0), dmx)).toVar();
    const own = depth.lessThan(0.0);
    const dMin = TSL.select(own, TSL.float(2.0), depth).toVar();
    const dMax = depth.toVar();
    const bend = TSL.float(0.0).toVar();

    const offs4 = [[1, 0], [0, 1], [1, 1], [1, -1]];
    for (let k = 0; k < 4; k++) {
      const o = TSL.ivec2(offs4[k][0], offs4[k][1]);
      const da = backDepth(TSL.clamp(dc.add(o), TSL.ivec2(0), dmx)).toVar();
      const db = backDepth(TSL.clamp(dc.sub(o), TSL.ivec2(0), dmx)).toVar();
      TSL.If(da.greaterThanEqual(0.0), () => { dMin.assign(TSL.min(dMin, da)); dMax.assign(TSL.max(dMax, da)); });
      TSL.If(db.greaterThanEqual(0.0), () => { dMin.assign(TSL.min(dMin, db)); dMax.assign(TSL.max(dMax, db)); });
      TSL.If(own.not().and(da.greaterThanEqual(0.0)).and(db.greaterThanEqual(0.0)), () => {
        bend.assign(TSL.max(bend, TSL.abs(da.add(db).sub(depth.mul(2.0)))));
      });
    }
    TSL.If(own, () => {
      TSL.Loop({ start: TSL.int(0), end: TSL.int(16), type: 'int' }, ({ i: k }) => {
        TSL.If(dMax.greaterThanEqual(0.0), () => { TSL.Break(); });
        const an = TSL.float(k).mul(0.7853982).add(TSL.select(k.lessThan(8), TSL.float(0.0), TSL.float(0.39)));
        const rr = TSL.select(k.lessThan(8), TSL.float(5.0), TSL.float(13.0));
        const q = TSL.clamp(dc.add(TSL.ivec2(TSL.round(TSL.vec2(TSL.cos(an), TSL.sin(an)).mul(rr)))), TSL.ivec2(0), dmx);
        dMax.assign(TSL.max(dMax, backDepth(q)));
      });
      depth.assign(TSL.select(dMax.lessThan(0.0), TSL.float(1.0), dMax));
      dMin.assign(depth); dMax.assign(depth);
    });
    const isSil = dMax.sub(dMin).greaterThan(6.0e-7)
      .and(bend.mul(linearZ(depth)).mul(u.uFar.sub(u.uNear)).div(u.uFar.mul(u.uNear)).greaterThan(0.08))
      .and(linearZ(dMax).greaterThan(linearZ(dMin).mul(1.15)));
    TSL.If(isSil, () => {
      const pc = TSL.ivec2(TSL.screenCoordinate.xy);
      depth.assign(TSL.select(TSL.bitAnd(pc.x.add(pc.y), TSL.int(1)).equal(TSL.int(0)), dMin, dMax));
    });
    const viewZ = linearZ(depth);
    const sky = depth.greaterThanEqual(0.9999999);
    const sceneDist = TSL.select(sky, TSL.float(1.0e9), viewZ.div(TSL.max(TSL.dot(rd, fwd), 0.05)));
    const limit = TSL.select(sky, TSL.float(60000.0), TSL.min(viewZ, 60000.0));

    const yTop = 12600.0;
    const t0 = TSL.float(0.0).toVar(), t1 = TSL.min(sceneDist, 170000.0).toVar();
    TSL.If(TSL.abs(rd.y).greaterThan(1.0e-5), () => {
      const ta = u.uCamPos.y.negate().div(rd.y), tb = TSL.float(yTop).sub(u.uCamPos.y).div(rd.y);
      t0.assign(TSL.max(0.0, TSL.min(ta, tb)));
      t1.assign(TSL.min(t1, TSL.max(ta, tb)));
    }).ElseIf(u.uCamPos.y.greaterThan(yTop), () => {
      t1.assign(-1.0);
    });

    const col = TSL.vec3(0.0).toVar();
    const T = TSL.float(1.0).toVar(), tSum = TSL.float(0.0).toVar(), wSum = TSL.float(0.0).toVar(), bow = TSL.float(0.0).toVar();
    const mu = TSL.dot(rd, u.uSunDir);
    const ph0 = phase(mu, 1.0), ph1 = phase(mu, 0.5), ph2 = phase(mu, 0.25);
    const hz = TSL.vec3(0.0).toVar();
    const airK = TSL.vec3(TSL.mix(1.0, 0.4, ENV.uSkyP.z));
    const awayH = u.uSunDir.xz.negate().div(TSL.max(TSL.length(u.uSunDir.xz), 0.05));
    const ambUp = u.uAmbSky;
    const ambSide = desat(skyIrradianceTSL(TSL.vec3(awayH.x, 0.0, awayH.y)), 0.2);
    const ambDn = desat(u.uAmbGround, 0.1);

    const MINC = 64.0, MINF = 16.0, KC = Number(cfg.KC);
    TSL.If(t1.greaterThan(t0), () => {
      const jit = TSL.fract(ign(TSL.screenCoordinate.xy).add(u.uFrame.mul(0.61803399))).toVar();
      const t = t0.toVar();
      const tRain = t0.toVar();
      const tBack = t0.toVar();
      const cap = TSL.float(1.0e9).toVar();
      const tClear = TSL.float(-1.0).toVar();
      const ramp = TSL.float(1.0).toVar();
      const fine = TSL.bool(false).toVar(), wasClear = TSL.bool(true).toVar(), held = TSL.bool(false).toVar();
      const miss = TSL.int(0).toVar(), anchors = TSL.int(0).toVar();
      const Slit = TSL.vec3(0.0).toVar();
      const Tlit = TSL.float(-1.0).toVar(), tLit = TSL.float(0.0).toVar();
      const gDetail = TSL.float(0.0).toVar(), gPix = TSL.float(0.0).toVar();

      TSL.Loop({ start: TSL.int(0), end: TSL.int(cfg.STEPS), type: 'int' }, ({ i }) => {
        TSL.If(t.greaterThanEqual(t1.sub(0.25)), () => { TSL.Break(); });
        const tired = TSL.smoothstep(0.6, 1.0, TSL.float(i).div(cfg.STEPS));
        const stpC = TSL.max(MINC, t.mul(KC).mul(TSL.smoothstep(12000.0, 40000.0, t).add(1.0))).mul(tired.mul(2.0).add(1.0));
        const stpFine = TSL.max(stpC.mul(TSL.mix(0.2, 0.6, tired)), TSL.clamp(t.mul(0.1), 6.0, MINF)).mul(ramp);
        const stp0 = TSL.select(fine, stpFine.mul(TSL.float(1.0).add(TSL.float(1.0).sub(T).mul(TSL.float(1.0).sub(T)).mul(1.5))), TSL.min(stpC, cap));
        const stp = TSL.min(stp0, t1.sub(t));
        const ts = t.add(stp.mul(jit));
        const p = u.uCamPos.add(rd.mul(ts));
        const w = getSite(p).toVar();
        const wLo = w.get('lo'), wHi = w.get('hi'), wAlo = w.get('alo'), wAhi = w.get('ahi');
        const any = wHi.greaterThan(wLo), two = wAhi.greaterThan(wAlo);
        const in2 = two.and(p.y.greaterThan(wAlo)).and(p.y.lessThan(wAhi));
        const fg = w.get('fog').greaterThan(0.02);
        const inF = fg.and(p.y.lessThan(w.get('ftop').add(FOG_TOP_MARGIN)));
        const inLayer = in2.or(any.and(p.y.greaterThan(wLo)).and(p.y.lessThan(wHi))).or(inF);
        const rainK = w.get('precip').mul(TSL.smoothstep(0.0, 0.1, w.get('precip'))).mul(TSL.float(1.0).sub(TSL.smoothstep(w.get('base').sub(150.0), w.get('base').add(450.0), p.y)));
        const rain = rainK.greaterThan(0.002);
        cap.assign(TSL.select(any, TSL.max(MINC, TSL.min(wHi.sub(wLo), TSL.select(two, wAhi.sub(wAlo), TSL.float(1.0e9))).div(TSL.max(TSL.abs(rd.y), 0.02)).mul(0.4)), TSL.float(1.0e9)));

        TSL.If(inLayer.not().and(rain.not()), () => {
          const skip = stpC.mul(3.0).toVar();
          TSL.If(any, () => {
            const te = TSL.float(1.0e9).toVar();
            TSL.If(rd.y.lessThan(0.0), () => {
              TSL.If(two.and(p.y.greaterThanEqual(wAhi)), () => { te.assign(p.y.sub(wAhi).div(rd.y.negate())); })
                .ElseIf(p.y.greaterThanEqual(wHi), () => { te.assign(p.y.sub(wHi).div(rd.y.negate())); });
            }).ElseIf(rd.y.greaterThan(0.0), () => {
              TSL.If(p.y.lessThanEqual(wLo), () => { te.assign(wLo.sub(p.y).div(rd.y)); })
                .ElseIf(two.and(p.y.lessThanEqual(wAlo)), () => { te.assign(wAlo.sub(p.y).div(rd.y)); });
            });
            skip.assign(TSL.min(skip, te));
          });
          TSL.If(fg.and(rd.y.lessThan(0.0)), () => {
            skip.assign(TSL.min(skip, p.y.sub(w.get('ftop')).sub(FOG_TOP_MARGIN).div(rd.y.negate())));
          });
          t.assign(ts.add(TSL.max(skip, TSL.max(12.0, stpC.mul(0.12)))));
          fine.assign(false); wasClear.assign(true); tBack.assign(t); tRain.assign(t);
          TSL.Continue();
        });

        TSL.If(inLayer, () => { w.assign(siteNoise(w, p)); });
        const pix = TSL.max(ts.mul(u.uPixAngle), 1.5);
        gPix.assign(pix);
        const dr = TSL.float(0.0).toVar();
        TSL.If(rain, () => {
          const streak = u.tNoise.sample(TSL.vec3(p.x.add(u.uDriftR.x), 900.0, p.z.add(u.uDriftR.y)).div(2900.0)).level(1.0).a;
          dr.assign(rainK.mul(0.0008).mul(streak.mul(streak).mul(1.4).add(0.3)));
        });
        const d = TSL.float(0.0).toVar(), hL = TSL.float(0.0).toVar(), fogS = TSL.float(0.0).toVar();
        TSL.If(fine.not(), () => {
          TSL.If(inLayer.and(cloudDensity(p, w, TSL.max(pix, stp.mul(0.6)), TSL.int(-1), gDetail, gPix).get('d').greaterThan(-0.03)), () => {
            fine.assign(true); miss.assign(0); wasClear.assign(true); ramp.assign(1.0);
            tClear.assign(TSL.select(tBack.greaterThan(t0), tBack, TSL.float(-1.0)));
            t.assign(tBack);
            TSL.Continue();
          });
          tBack.assign(ts);
        }).Else(() => {
          const fpF = pix.mul(TSL.max(TSL.log2(TSL.max(stp.div(110.0), 1.0e-6)), 0.0).mul(0.45).add(1.0));
          gDetail.assign(stp.mul(0.5));
          TSL.If(inLayer, () => {
            const cd = cloudDensity(p, w, fpF, TSL.int(2), gDetail, gPix).toVar();
            d.assign(cd.get('d')); hL.assign(cd.get('h')); fogS.assign(cd.get('fog'));
          });
          TSL.If(d.greaterThan(0.0).and(wasClear).and(held.not()).and(anchors.lessThan(3)), () => {
            const lo = TSL.select(tClear.greaterThanEqual(0.0), tClear, t).toVar();
            const hi = ts.toVar();
            const found = tClear.greaterThanEqual(0.0).toVar();
            gDetail.assign(stp.mul(0.125).div(ramp));
            TSL.Loop({ start: TSL.int(0), end: TSL.int(3), type: 'int' }, () => {
              const tm = lo.add(hi).mul(0.5);
              TSL.If(cloudDensity(u.uCamPos.add(rd.mul(tm)), w, fpF, TSL.int(2), gDetail, gPix).get('d').greaterThan(0.0), () => {
                hi.assign(tm);
              }).Else(() => {
                lo.assign(tm); found.assign(true);
              });
            });
            TSL.If(found, () => {
              t.assign(hi); jit.assign(0.5); ramp.assign(0.25); held.assign(true); anchors.addAssign(1);
              TSL.Continue();
            });
          });
          held.assign(false);
          ramp.assign(TSL.min(1.0, ramp.mul(2.0)));
          TSL.If(d.greaterThan(0.0), () => { miss.assign(0); }).Else(() => {
            tClear.assign(ts);
            miss.addAssign(1);
            TSL.If(miss.greaterThan(6), () => { fine.assign(false); tBack.assign(ts); });
          });
        });

        dr.mulAssign(TSL.clamp(t.add(stp).sub(TSL.max(t, tRain)).div(TSL.max(stp, 1.0e-5)), 0.0, 1.0));
        tRain.assign(TSL.max(tRain, t.add(stp)));
        const ext = d.add(dr);
        TSL.If(ext.greaterThan(1.0e-6), () => {
          const hN = TSL.select(any, TSL.clamp(p.y.sub(wLo).div(TSL.max(TSL.max(wHi, wAhi).sub(wLo), 1.0)), 0.0, 1.0), TSL.float(0.0));
          const S = Slit.toVar();
          const needLit = d.greaterThan(0.0).and(
            Tlit.lessThan(0.0)
              .or(wasClear)
              .or(T.lessThan(Tlit.mul(0.8)).and(T.greaterThan(0.12)))
              .or(ts.sub(tLit).greaterThan(TSL.max(stp.mul(4.0), 250.0))),
          );
          TSL.If(needLit, () => {
            const pl = TSL.select(wasClear, p.sub(rd.mul(stp.mul(0.5))), p);
            const od = lightDepth(pl, w, pix, gDetail, gPix);
            const skyD = skyDepth(pl, w, pix, gDetail, gPix).toVar();
            const up = skyD.x, far = skyD.z;
            const sd = cfg.SKY_STEPS < 2 ? d.mul(110.0).mul(TSL.exp(od.mul(-0.12))) : skyD.y;
            const tauD = od.add(far.mul(0.5)), tb = sd.mul(TSL.float(1.0).sub(fogS));
            const sun = TSL.exp(od.negate()).mul(ph0)
              .add(TSL.exp(od.mul(-0.5)).mul(ph1).mul(0.5))
              .add(TSL.exp(od.mul(-0.25)).mul(ph2).mul(0.25))
              .add(TSL.float(0.5).mul(TSL.float(1.0).add(tb.mul(2.0 * GAMMA))).div(TSL.float(1.0).add(tauD.add(tb).mul(GAMMA))));
            const vB = TSL.exp(sd.mul(-0.5)).mul(0.6).add(TSL.exp(sd.mul(-0.1)).mul(0.4));
            const vU = TSL.exp(up.mul(-0.6)).mul(0.5).add(TSL.exp(up.mul(-0.15)).mul(0.32)).add(TSL.exp(up.mul(-0.04)).mul(0.18))
              .mul(TSL.exp(far.mul(-0.25)).mul(0.65).add(0.35));
            const wide = TSL.mix(TSL.smoothstep(0.3, 0.9, w.get('cov')), TSL.float(1.0).sub(TSL.smoothstep(0.6, 1.3, w.get('rho'))), w.get('cw'));
            const vS = TSL.float(1.0).sub(wide.mul(0.85).mul(TSL.float(1.0).sub(TSL.smoothstep(0.0, 0.12, hL)))).mul(TSL.mix(1.0, vB, 0.55));
            const dn = TSL.select(in2, p.y.sub(wAlo), TSL.select(any, TSL.max(p.y.sub(wLo), 0.0), TSL.float(0.0))).mul(CLOUD_SIGMA * 0.6);
            const vD = TSL.exp(dn.mul(-0.3)).mul(0.55).add(TSL.exp(dn.mul(-0.02)).mul(0.45));
            const amb = ambUp.mul(vU).add(ambSide.mul(vS).mul(0.6)).add(ambDn.mul(vD).mul(0.7))
              .mul(fogS.mul(0.25).add(1.0))
              .mul(TSL.float(1.0).sub(w.get('precip').mul(0.5).mul(TSL.float(1.0).sub(hN))));
            const fd = TSL.distance(p, u.uFlashPos);
            const flashTerm = TSL.vec3(0.72, 0.8, 1.0).mul(u.uFlash.mul(16.0)).mul(TSL.exp(fd.div(-2400.0))).div(fd.mul(fd).mul(1.5e-7).add(1.0));
            S.assign(u.uSunCol.mul(sun.mul(SUN_GAIN)).add(amb).add(flashTerm));
            Slit.assign(S); Tlit.assign(T); tLit.assign(ts);
          });
          TSL.If(dr.greaterThan(0.0), () => {
            const Lr0 = ambUp.mul(0.62).add(ambDn.mul(0.3)).mul(TSL.float(1.0).sub(w.get('precip').mul(0.45))).add(u.uSunCol.mul(hg(mu, 0.6).mul(0.035)));
            const Lr = Lr0.add(TSL.vec3(0.72, 0.8, 1.0).mul(u.uFlash.mul(2.0)).mul(TSL.exp(TSL.distance(p, u.uFlashPos).div(-3500.0))));
            S.assign(S.mul(d).add(Lr.mul(dr)).div(ext));
            if (cfg.RAINBOW) {
              TSL.If(mu.lessThan(-0.55).and(u.uSunDir.y.greaterThan(0.02)).and(T.greaterThan(0.05)), () => {
                const ps = p.add(u.uSunDir.mul(w.get('base').sub(p.y).div(TSL.max(u.uSunDir.y, 0.12))));
                const cs = u.tWxA.sample(ps.xz.div(u.uWxHalf.mul(2.0)).add(0.5)).level(0).r;
                bow.addAssign(T.mul(TSL.float(1.0).sub(TSL.exp(dr.mul(stp).negate()))).mul(TSL.float(1.0).sub(TSL.smoothstep(0.25, 0.8, cs))));
              });
            }
          });
          const a = TSL.float(1.0).sub(TSL.exp(ext.mul(stp).negate()));
          const Ta = TSL.pow(TSL.max(atmosphereTransmittanceTSL(u.uCamPos, p), TSL.vec3(1.0e-6)), airK);
          const TaW = T.mul(a);
          col.addAssign(TaW.mul(S).mul(Ta));
          hz.addAssign(TaW.mul(TSL.vec3(1.0).sub(Ta)));
          tSum.addAssign(TaW.mul(ts));
          wSum.addAssign(TaW);
          T.mulAssign(TSL.float(1.0).sub(a));
          TSL.If(T.lessThan(0.012), () => { T.assign(0.0); TSL.Break(); });
        });
        wasClear.assign(d.lessThanEqual(0.0));
        t.addAssign(stp);
      });
    });

    TSL.If(wSum.greaterThan(1.0e-4), () => {
      col.addAssign(hz.mul(atmosphereInscatterTSL(rd, tSum.div(TSL.max(wSum, 1.0e-5)))));
    });
    if (cfg.RAINBOW) {
      TSL.If(bow.greaterThan(0.001), () => {
        col.addAssign(rainbowTSL(TSL.degrees(TSL.acos(TSL.clamp(mu.negate(), -1.0, 1.0)))).mul(u.uSunCol).mul(TSL.min(bow, 0.6).mul(0.55)));
      });
    }

    // High cloud sheets: cirrus (10.4 km) and altocumulus (6.6 km)
    const yCi = 10400.0, yAc = 6600.0;
    const gx = u.uAniso, gz = TSL.vec2(u.uAniso.y.negate(), u.uAniso.x);
    TSL.If(T.greaterThan(0.01).and(u.uCamPos.y.lessThan(yCi)).and(rd.y.greaterThan(0.012)), () => {
      const tc = TSL.float(yCi).sub(u.uCamPos.y).div(rd.y);
      TSL.If(tc.lessThan(sceneDist).and(tc.lessThan(260000.0)), () => {
        const pc = u.uCamPos.add(rd.mul(tc));
        const ci = u.tWxA.sample(pc.xz.div(u.uWxHalf.mul(2.0)).add(0.5)).level(0).a;
        TSL.If(ci.greaterThan(0.005), () => {
          const q = pc.xz.add(u.uDriftCi);
          const f0 = TSL.vec2(TSL.dot(q, gx), TSL.dot(q, gz));
          const cw = u.tCurl.sample(f0.div(TSL.vec2(61000.0, 30500.0))).level(0).sub(0.5);
          const f = f0.add(TSL.vec2(cw.r.mul(700.0), cw.g.mul(450.0)));
          const band = u.tNoise.sample(TSL.vec3(f.x.div(27000.0), 0.31, f.y.div(9000.0))).level(0).b.mul(0.6)
            .add(u.tNoise.sample(TSL.vec3(f.x.div(9000.0), 0.71, f.y.div(2700.0))).level(0).b.mul(0.4));
          const thr = u.tNoise.sample(TSL.vec3(f.x.div(23000.0), 0.63, f.y.div(1500.0))).level(0).b.mul(0.6)
            .add(u.tDetail.sample(TSL.vec3(f.x.div(9000.0), 0.17, f.y.div(600.0))).level(0).r.mul(0.4));
          const a0 = TSL.smoothstep(TSL.float(0.38).sub(ci.mul(0.4)), TSL.float(1.08).sub(ci.mul(0.4)), band.add(thr.sub(0.5).mul(0.3)))
            .mul(thr.sub(0.5).mul(0.9).add(0.55));
          const a = a0.mul(TSL.min(1.0, ci.mul(3.0))).mul(0.55).mul(TSL.exp(tc.div(-110000.0)));
          const cc = u.uSunCol.mul(hg(mu, 0.7).mul(0.14).add(0.2)).add(u.uAmbSky.mul(1.2));
          const Ta = atmosphereTransmittanceTSL(u.uCamPos, pc);
          col.addAssign(T.mul(a).mul(cc.mul(Ta).add(atmosphereInscatterTSL(rd, tc).mul(TSL.vec3(1.0).sub(Ta)))));
          T.mulAssign(TSL.float(1.0).sub(a));
        });
      });
    });
    TSL.If(T.greaterThan(0.01).and(u.uCamPos.y.lessThan(yAc - 300.0)).and(rd.y.greaterThan(0.02)), () => {
      const tc = TSL.float(yAc).sub(u.uCamPos.y).div(rd.y);
      TSL.If(tc.lessThan(sceneDist).and(tc.lessThan(120000.0)), () => {
        const pc = u.uCamPos.add(rd.mul(tc));
        const ci = u.tWxA.sample(pc.xz.div(u.uWxHalf.mul(2.0)).add(0.5)).level(0).a;
        TSL.If(ci.greaterThan(0.05).and(ci.lessThan(0.9)), () => {
          const q = pc.xz.add(u.uDriftCi.mul(0.5));
          const f0 = TSL.vec2(TSL.dot(q, gx), TSL.dot(q, gz));
          const cw = u.tCurl.sample(f0.div(19000.0)).level(0).sub(0.5);
          const f = f0.add(cw.rg.mul(280.0));
          const inPatch = u.tNoise.sample(TSL.vec3(f.x.div(39000.0), 0.57, f.y.div(29000.0))).level(0).r.mul(0.65)
            .add(u.tNoise.sample(TSL.vec3(f.x.div(12700.0), 0.21, f.y.div(12700.0))).level(0).g.mul(0.35));
          const wave = u.tNoise.sample(TSL.vec3(f.x.div(9100.0), 0.44, f.y.div(31000.0))).level(0).g;
          const e = u.tDetail.sample(TSL.vec3(f.x.div(3300.0), 0.29, f.y.div(3300.0))).level(0);
          const el = e.r.mul(0.7).add(e.g.mul(0.3)).add(wave.sub(0.5).mul(0.5));
          const amt = TSL.smoothstep(0.05, 0.3, ci).mul(TSL.float(1.0).sub(TSL.smoothstep(0.55, 0.9, ci)));
          const inP = TSL.smoothstep(0.62, 0.8, inPatch).mul(amt);
          const a = TSL.smoothstep(0.42, 0.7, el).mul(inP).mul(0.8).mul(TSL.exp(tc.div(-60000.0)))
            .mul(TSL.smoothstep(yAc - 1500.0, yAc - 300.0, u.uCamPos.y).oneMinus());
          const thickE = TSL.smoothstep(0.6, 0.95, el);
          const cc = u.uSunCol.mul(hg(mu, 0.6).mul(0.2).add(0.22)).mul(TSL.mix(1.0, 0.5, thickE))
            .add(u.uAmbSky.mul(TSL.mix(1.15, 0.8, thickE))).add(u.uAmbGround.mul(0.3));
          const Ta = atmosphereTransmittanceTSL(u.uCamPos, pc);
          col.addAssign(T.mul(a).mul(cc.mul(Ta).add(atmosphereInscatterTSL(rd, tc).mul(TSL.vec3(1.0).sub(Ta)))));
          T.mulAssign(TSL.float(1.0).sub(a));
        });
      });
    });

    const outColor = TSL.vec4(col, T);
    const outAux = TSL.vec4(
      TSL.select(wSum.greaterThan(1.0e-4), TSL.min(tSum.div(TSL.max(wSum, 1.0e-5)), 60000.0), TSL.min(sceneDist, 30000.0)),
      limit, 0.0, 1.0,
    );
    return MRT2(outColor, outAux);
  })();

  return fsMaterial(TSL.outputStruct(marchFn.get('a'), marchFn.get('b')), u);
}

// ---- 2. Temporal accumulation pass (MRT count: 2)

function makeTemporalMaterial(u) {
  const sharpSample = TSL.Fn(([uv]) => {
    const resI = TSL.ivec2(TSL.textureSize(u.tHist, TSL.int(0)));
    const res = TSL.vec2(resI);
    const pos = uv.mul(res), tc = TSL.floor(pos.sub(0.5)).add(0.5), f = pos.sub(tc);
    const w0 = f.mul(TSL.float(-0.5).add(f.mul(TSL.float(1.0).sub(f.mul(0.5)))));
    const w1 = TSL.float(1.0).add(f.mul(f).mul(TSL.float(-2.5).add(f.mul(1.5))));
    const w2 = f.mul(TSL.float(0.5).add(f.mul(TSL.float(2.0).sub(f.mul(1.5)))));
    const w3 = f.mul(f).mul(TSL.float(-0.5).add(f.mul(0.5)));
    const w12 = w1.add(w2);
    const t0 = tc.sub(1.0).div(res), t3 = tc.add(2.0).div(res), t12 = tc.add(w2.div(w12)).div(res);
    const r0 = u.tHist.sample(TSL.vec2(t12.x, t0.y)).level(0.0).mul(w12.x.mul(w0.y))
      .add(u.tHist.sample(TSL.vec2(t0.x, t12.y)).level(0.0).mul(w0.x.mul(w12.y)))
      .add(u.tHist.sample(t12).level(0.0).mul(w12.x.mul(w12.y)))
      .add(u.tHist.sample(TSL.vec2(t3.x, t12.y)).level(0.0).mul(w3.x.mul(w12.y)))
      .add(u.tHist.sample(TSL.vec2(t12.x, t3.y)).level(0.0).mul(w12.x.mul(w3.y)));
    const wSum = w12.x.mul(w0.y).add(w0.x.mul(w12.y)).add(w12.x.mul(w12.y)).add(w3.x.mul(w12.y)).add(w12.x.mul(w3.y));
    const r = r0.div(wSum);
    const b = TSL.ivec2(tc.sub(0.5)), m = resI.sub(1);
    const a0 = u.tHist.load(TSL.clamp(b, TSL.ivec2(0), m));
    const a1 = u.tHist.load(TSL.clamp(b.add(TSL.ivec2(1, 0)), TSL.ivec2(0), m));
    const a2 = u.tHist.load(TSL.clamp(b.add(TSL.ivec2(0, 1)), TSL.ivec2(0), m));
    const a3 = u.tHist.load(TSL.clamp(b.add(TSL.ivec2(1, 1)), TSL.ivec2(0), m));
    return TSL.clamp(r, TSL.min(TSL.min(a0, a1), TSL.min(a2, a3)), TSL.max(TSL.max(a0, a1), TSL.max(a2, a3)));
  });

  const tempFn = TSL.Fn(() => {
    const px = TSL.ivec2(TSL.screenCoordinate.xy);
    const resI = TSL.ivec2(TSL.textureSize(u.tCur, TSL.int(0)));
    const mx = resI.sub(1);
    const cur = u.tCur.load(px).toVar();
    const aux = u.tCurAux.load(px);

    const m1 = cur.toVar(), m2 = cur.mul(cur).toVar(), nLo = cur.toVar(), nHi = cur.toVar();
    const wn = TSL.float(1.0).toVar(), fw = TSL.float(1.02).sub(cur.a).toVar();
    const fi = fw.div(TSL.max(aux.r, 1.0)).toVar();
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      if (i === 0 && j === 0) continue;
      const q = TSL.clamp(px.add(TSL.ivec2(i, j)), TSL.ivec2(0), mx);
      const c = u.tCur.load(q), ca = u.tCurAux.load(q);
      const w = sameDepth(ca.g, aux.g, c.a, cur.a);
      m1.addAssign(c.mul(w)); m2.addAssign(c.mul(c).mul(w)); wn.addAssign(w);
      TSL.If(w.greaterThan(0.5), () => { nLo.assign(TSL.min(nLo, c)); nHi.assign(TSL.max(nHi, c)); });
      const o = w.mul(TSL.float(1.02).sub(c.a));
      fw.addAssign(o); fi.addAssign(o.div(TSL.max(ca.r, 1.0)));
    }
    m1.divAssign(wn);
    const sd = TSL.sqrt(TSL.max(m2.div(wn).sub(m1.mul(m1)), 0.0));
    const front = fw.div(fi);

    const ndc = screenToNdc(TSL.screenUV);
    const v = u.uProjInv.mul(TSL.vec4(ndc, 1.0, 1.0));
    const rd = TSL.normalize(u.uCamWorld.mul(TSL.vec4(v.xyz.div(v.w), 0.0)).xyz);
    const clip = u.uPrevVP.mul(TSL.vec4(rd.mul(front).add(u.uCamDelta), 1.0));
    const huv = ndcToScreen(clip.xy.div(TSL.max(clip.w, 1.0e-4)));
    const off = u.uReset.greaterThan(0.5).or(clip.w.lessThanEqual(0.0))
      .or(huv.x.lessThan(0.0)).or(huv.y.lessThan(0.0)).or(huv.x.greaterThan(1.0)).or(huv.y.greaterThan(1.0));

    const hp = huv.mul(TSL.vec2(resI)).sub(0.5), hf = TSL.fract(hp);
    const hb = TSL.ivec2(TSL.floor(hp));
    const hist = TSL.vec4(0.0).toVar();
    const hFront = TSL.float(0.0).toVar(), hCount = TSL.float(0.0).toVar(), hVar = TSL.float(0.0).toVar();
    const hw = TSL.float(0.0).toVar(), agree = TSL.float(1.0).toVar();
    for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      const q = TSL.clamp(hb.add(TSL.ivec2(i, j)), TSL.ivec2(0), mx);
      const h = u.tHist.load(q), ha = u.tHistAux.load(q);
      const m = sameDepth(ha.g, aux.g, h.a, m1.a);
      const wx = i === 0 ? TSL.float(1.0).sub(hf.x) : hf.x;
      const wy = j === 0 ? TSL.float(1.0).sub(hf.y) : hf.y;
      const w = wx.mul(wy).mul(m);
      hist.addAssign(h.mul(w)); hFront.addAssign(ha.r.mul(w)); hCount.addAssign(ha.b.mul(w)); hVar.addAssign(ha.a.mul(w));
      hw.addAssign(w); agree.assign(TSL.min(agree, m));
    }
    const valid = TSL.select(off, TSL.float(0.0), TSL.smoothstep(0.0, 0.08, hw));
    const safeHw = TSL.max(hw, 1.0e-5);
    hist.divAssign(safeHw); hFront.divAssign(safeHw); hVar.divAssign(safeHw);
    hCount.assign(hCount.div(safeHw).mul(valid));
    TSL.If(agree.greaterThan(0.99), () => { hist.assign(sharpSample(huv)); });
    TSL.If(valid.lessThanEqual(0.0), () => { hist.assign(cur); hFront.assign(aux.r); hCount.assign(0.0); hVar.assign(0.0); });

    const tsd = TSL.sqrt(TSL.max(hVar, 0.0)).mul(valid);
    const per = TSL.min(hist.rgb.div(TSL.max(TSL.float(1.0).sub(hist.a), 0.05)), 40.0);
    const lref = TSL.max(TSL.dot(per, TSL.vec3(0.3, 0.5, 0.2)), 0.02);
    const box = sd.mul(TSL.float(1.5).add(TSL.float(3.0).div(wn))).add(0.004).add(TSL.vec4(per, 1.0).mul(tsd.mul(2.0)));
    const hRaw = hist.toVar();

    // Skip the 16-tap outer 5x5 neighborhood scan (32 texel loads) on completely cloud-free pixels.
    TSL.If(cur.a.lessThan(0.999).or(m1.a.lessThan(0.999)).or(hist.a.lessThan(0.999)), () => {
      TSL.Loop({ start: TSL.int(0), end: TSL.int(16), type: 'int' }, ({ i: k }) => {
        const ox = TSL.select(k.lessThan(5), k.sub(2), TSL.select(k.lessThan(10), k.sub(7), TSL.select(k.lessThan(13), TSL.int(-2), TSL.int(2))));
        const oy = TSL.select(k.lessThan(5), TSL.int(-2), TSL.select(k.lessThan(10), TSL.int(2), TSL.select(k.lessThan(13), k.sub(11), k.sub(14))));
        const q = TSL.clamp(px.add(TSL.ivec2(ox, oy)), TSL.ivec2(0), mx);
        const c = u.tCur.load(q), ca = u.tCurAux.load(q);
        TSL.If(sameDepth(ca.g, aux.g, c.a, cur.a).greaterThan(0.5), () => {
          nLo.assign(TSL.min(nLo, c)); nHi.assign(TSL.max(nHi, c));
        });
      });
    });
    hist.assign(TSL.clamp(hist, TSL.max(m1.sub(box), nLo.sub(0.004)), TSL.min(m1.add(box), nHi.add(0.004))));
    const out4 = TSL.abs(hRaw.sub(hist)).div(box.add(1.0e-4));
    const bite = TSL.clamp(TSL.max(TSL.max(out4.r, out4.g), TSL.max(out4.b, out4.a)), 0.0, 1.0);

    const slide = TSL.length(huv.sub(TSL.screenUV).mul(TSL.vec2(resI)));
    const longest = TSL.float(1.0).div(u.uAlpha).sub(1.0).mul(TSL.mix(u.uStill, TSL.min(u.uStill, 2.5), TSL.smoothstep(0.05, 2.0, slide)));
    hCount.assign(TSL.min(hCount, longest).mul(TSL.float(1.0).sub(TSL.smoothstep(0.3, 1.0, bite).mul(0.5))));
    const alpha = TSL.float(1.0).div(hCount.add(1.0));
    const fresh = TSL.clamp(alpha.mul(1.25).sub(0.2), 0.0, 1.0);
    const dT = cur.a.sub(hist.a);
    const dL = TSL.dot(cur.rgb.sub(hist.rgb), TSL.vec3(0.3, 0.5, 0.2)).div(lref);
    const sL = TSL.dot(sd.rgb, TSL.vec3(0.3, 0.5, 0.2)).div(lref);
    const vNew = TSL.mix(TSL.float(1.0).sub(alpha).mul(hVar.add(alpha.mul(dT.mul(dT).add(dL.mul(dL))))), sd.a.mul(sd.a).add(sL.mul(sL)), fresh);
    cur.assign(TSL.mix(cur, m1, TSL.max(fresh, TSL.smoothstep(0.04, 0.2, tsd).mul(0.7))));
    return MRT2(TSL.mix(hist, cur, alpha), TSL.vec4(TSL.mix(hFront, aux.r, TSL.max(alpha, 0.5)), aux.g, hCount.add(1.0), vNew));
  })();

  return fsMaterial(TSL.outputStruct(tempFn.get('a'), tempFn.get('b')), u);
}

// ---- 3. Spatial resolve / cleanup pass (MRT count: 2)

function makeFilterMaterial(u) {
  const resolveFn = TSL.Fn(() => {
    const px = TSL.ivec2(TSL.screenCoordinate.xy);
    const mx = TSL.ivec2(TSL.textureSize(u.tCloud, TSL.int(0))).sub(1);
    const c0 = u.tCloud.load(px), a0 = u.tCloudAux.load(px);
    const acc = c0.toVar(), ws = TSL.float(1.0).toVar();
    // Skip the 8-tap spatial cleanup (16 texel loads) on completely cloud-free, low-variance pixels.
    TSL.If(c0.a.lessThan(0.999).or(a0.a.greaterThan(1.0e-5)), () => {
      const left = TSL.sqrt(TSL.max(a0.a, 0.0).div(TSL.max(a0.b, 1.0).mul(2.0).add(1.0)));
      const k = TSL.max(TSL.smoothstep(0.004, 0.02, left), TSL.float(1.0).sub(TSL.smoothstep(600.0, 2500.0, a0.r)).mul(0.7));
      const l0 = TSL.dot(c0.rgb, TSL.vec3(0.3, 0.5, 0.2));
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        if (i === 0 && j === 0) continue;
        const q = TSL.clamp(px.add(TSL.ivec2(i, j)), TSL.ivec2(0), mx);
        const c = u.tCloud.load(q);
        const g = u.tCloudAux.load(q).g;
        const l = TSL.dot(c.rgb, TSL.vec3(0.3, 0.5, 0.2));
        const alike = TSL.float(1.0).sub(TSL.smoothstep(0.03, 0.09, TSL.abs(l.sub(l0)).div(TSL.max(l, l0).add(0.005)).add(TSL.abs(c.a.sub(c0.a)))));
        const w = sameDepth(g, a0.g, c.a, c0.a).mul(TSL.max(k, alike));
        acc.addAssign(c.mul(w)); ws.addAssign(w);
      }
    });
    return MRT2(acc.div(ws), a0);
  })();

  return fsMaterial(TSL.outputStruct(resolveFn.get('a'), resolveFn.get('b')), u);
}

// ---- 4. Full-resolution composite pass (MRT count: 2)

function makeCompositeMaterial(u) {
  const matchDepth = (cd, d) => TSL.float(1.0).sub(TSL.smoothstep(0.1, 0.3, TSL.abs(cd.sub(d)).div(TSL.max(TSL.min(cd, d), 1.0))));
  const viewDepth = (depth) => TSL.select(
    depth.greaterThanEqual(0.9999999),
    TSL.float(60000.0),
    TSL.min(u.uNear.mul(u.uFar).div(TSL.max(u.uFar.sub(depth.mul(u.uFar.sub(u.uNear))), 1.0e-6)), 60000.0),
  );

  const cloudAt = TSL.Fn(([uv, d]) => {
    const resI = TSL.ivec2(TSL.textureSize(u.tCloud, TSL.int(0)));
    const mx = resI.sub(1);
    const f = uv.mul(TSL.vec2(resI)).sub(0.5);
    const b = TSL.ivec2(TSL.floor(f));
    const fr = f.sub(TSL.vec2(b));
    const acc = TSL.vec4(0.0).toVar(), wsum = TSL.float(0.0).toVar();
    for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      const c = TSL.clamp(b.add(TSL.ivec2(i, j)), TSL.ivec2(0), mx);
      const wx = i === 0 ? TSL.float(1.0).sub(fr.x) : fr.x;
      const wy = j === 0 ? TSL.float(1.0).sub(fr.y) : fr.y;
      const w = wx.mul(wy).mul(matchDepth(u.tCloudAux.load(c).g, d));
      acc.addAssign(u.tCloud.load(c).mul(w)); wsum.addAssign(w);
    }
    const out = TSL.vec4(0.0, 0.0, 0.0, 1.0).toVar();
    TSL.If(wsum.greaterThan(0.04), () => {
      out.assign(acc.div(wsum));
    }).Else(() => {
      acc.assign(TSL.vec4(0.0)); wsum.assign(0.0);
      const nearest = TSL.vec4(0.0, 0.0, 0.0, 1.0).toVar(), miss = TSL.float(1.0e9).toVar();
      TSL.Loop({ start: TSL.int(-1), end: TSL.int(3), type: 'int' }, ({ i: j }) => {
        TSL.Loop({ start: TSL.int(-1), end: TSL.int(3), type: 'int' }, ({ i }) => {
          const c = TSL.clamp(b.add(TSL.ivec2(i, j)), TSL.ivec2(0), mx);
          const cd = u.tCloudAux.load(c).g;
          const cc = u.tCloud.load(c);
          const dv = TSL.vec2(TSL.float(i), TSL.float(j)).sub(fr);
          const dv2 = TSL.dot(dv, dv);
          const w = TSL.exp(dv2.negate()).mul(matchDepth(cd, d));
          acc.addAssign(cc.mul(w)); wsum.addAssign(w);
          const e = TSL.abs(cd.sub(d)).div(TSL.max(TSL.min(cd, d), 1.0)).add(dv2.mul(0.01));
          TSL.If(e.lessThan(miss), () => { miss.assign(e); nearest.assign(cc); });
        });
      });
      out.assign(TSL.select(wsum.greaterThan(1.0e-3), acc.div(TSL.max(wsum, 1.0e-5)), nearest));
    });
    return out;
  }).setLayout({ name: 'cloudAt', type: 'vec4', inputs: [{ name: 'uv', type: 'vec2' }, { name: 'd', type: 'float' }] });

  const compFn = TSL.Fn(() => {
    const uv = TSL.screenUV;
    const px = TSL.ivec2(TSL.screenCoordinate.xy);
    const mx = TSL.ivec2(TSL.textureSize(u.tDepth, TSL.int(0))).sub(1);
    const s = u.tScene.load(px).rgb;
    const depth = u.tDepth.load(px).r;
    const d0 = viewDepth(depth).toVar();
    const A = u.tSubject.load(px).toVar();
    const rawS = u.tSubjDepth.load(px).r;
    const hitS = rawS.lessThan(0.9999999);
    const own = hitS.and(rawS.lessThanEqual(depth.add(2.0e-6)));
    TSL.If(hitS.and(own.not()), () => { A.assign(TSL.vec4(0.0)); });
    A.a.assign(TSL.clamp(A.a, 0.0, 1.0));

    const dn = TSL.select(own, TSL.float(1.0e9), d0).toVar();
    const df = TSL.select(own, TSL.float(-1.0), d0).toVar();
    const rawF = TSL.select(own, TSL.float(1.0), depth).toVar();
    const on = TSL.ivec2(0).toVar(), of = TSL.ivec2(0).toVar();
    const dirs4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (let k = 0; k < 4; k++) {
      const o = TSL.ivec2(dirs4[k][0], dirs4[k][1]);
      const q = TSL.clamp(px.add(o), TSL.ivec2(0), mx);
      const raw = u.tDepth.load(q).r, dk = viewDepth(raw), rs = u.tSubjDepth.load(q).r;
      TSL.If(rs.lessThan(0.9999999).and(rs.lessThanEqual(raw.add(2.0e-6))).not(), () => {
        TSL.If(dk.lessThan(dn), () => { dn.assign(dk); on.assign(o); });
        TSL.If(dk.greaterThan(df), () => { df.assign(dk); of.assign(o); rawF.assign(raw); });
      });
    }
    TSL.If(own, () => {
      d0.assign(TSL.select(df.lessThan(0.0), TSL.float(60000.0), df));
      dn.assign(d0); df.assign(d0);
    });
    const c = cloudAt(uv, d0).toVar();
    const col = s.mul(c.a).add(c.rgb).toVar();
    const ahead = c.toVar();
    const open = TSL.select(TSL.select(own, rawF, depth).greaterThanEqual(0.9999999), c.a, TSL.float(0.0)).toVar();

    TSL.If(A.a.lessThan(0.002).and(matchDepth(dn, df).lessThan(0.5)), () => {
      const front = matchDepth(d0, dn).greaterThan(0.5);
      const o = TSL.select(front, of, on);
      const sOther = u.tScene.load(TSL.clamp(px.add(o), TSL.ivec2(0), mx)).rgb;
      const pb = TSL.clamp(px.sub(o), TSL.ivec2(0), mx);
      const sOwn = TSL.select(matchDepth(viewDepth(u.tDepth.load(pb).r), d0).greaterThan(0.5), u.tScene.load(pb).rgb, s);
      const sN = TSL.select(front, sOwn, sOther), sF = TSL.select(front, sOther, sOwn);
      const e = sN.sub(sF);
      const e2 = TSL.dot(e, e);
      const f = TSL.select(front, TSL.float(1.0), TSL.float(0.0)).toVar();
      TSL.If(e2.greaterThan(TSL.dot(sN, sN).add(TSL.dot(sF, sF)).mul(2.0e-3).add(1.0e-7)), () => {
        const g = TSL.clamp(TSL.dot(s.sub(sF), e).div(e2), 0.0, 1.0);
        const off = s.sub(sF).sub(e.mul(g));
        f.assign(TSL.mix(g, f, TSL.smoothstep(0.02, 0.1, TSL.dot(off, off).div(e2))));
      });
      const cN = TSL.select(front, c, cloudAt(uv, dn));
      const cF = TSL.select(front, cloudAt(uv, df), c);
      col.assign(s.mul(cN.a).add(cN.rgb).add(TSL.float(1.0).sub(f).mul(sF.mul(cF.a.sub(cN.a)).add(cF.rgb).sub(cN.rgb))));
      open.assign(TSL.select(rawF.greaterThanEqual(0.9999999), TSL.float(1.0).sub(f).mul(cF.a), TSL.float(0.0)));
      ahead.assign(TSL.mix(cF, cN, f));
    });

    TSL.If(A.a.greaterThanEqual(0.002), () => {
      const subjZ = TSL.min(u.uNear.mul(u.uFar).div(TSL.max(u.uFar.sub(rawS.mul(u.uFar.sub(u.uNear))), 1.0e-6)), 300.0);
      const Tn = TSL.exp(u.uNearSigma.negate().mul(TSL.select(hitS, subjZ, u.uSubjDist)));
      const Sn = c.rgb.div(TSL.max(TSL.float(1.0).sub(c.a), 0.03));
      const rest = s.sub(A.rgb);
      col.assign(A.rgb.mul(Tn).add(A.a.mul(Sn).mul(TSL.float(1.0).sub(Tn))).add(rest.mul(TSL.select(A.a.greaterThan(0.995), Tn, c.a))).add(TSL.float(1.0).sub(A.a).mul(c.rgb)));
      open.mulAssign(TSL.float(1.0).sub(A.a));
      ahead.assign(TSL.mix(c, TSL.vec4(Sn.mul(TSL.float(1.0).sub(Tn)), Tn), A.a));
    });

    const cover = A.a.toVar();
    const ring12 = [
      [-1, -1, 1.0], [0, -1, 1.0], [1, -1, 1.0],
      [-1, 0, 1.0], [1, 0, 1.0],
      [-1, 1, 1.0], [0, 1, 1.0], [1, 1, 1.0],
      [-2, 0, 0.7], [2, 0, 0.7], [0, -2, 0.7], [0, 2, 0.7],
    ];
    for (let k = 0; k < 12; k++) {
      const [ox, oy, wt] = ring12[k];
      cover.assign(TSL.max(cover, u.tSubject.load(TSL.clamp(px.add(TSL.ivec2(ox, oy)), TSL.ivec2(0), mx)).a.mul(wt)));
    }
    TSL.If(cover.greaterThan(A.a), () => {
      ahead.a.assign(TSL.mix(ahead.a, TSL.max(ahead.a, TSL.exp(u.uNearSigma.negate().mul(u.uSubjDist))), TSL.clamp(cover, 0.0, 1.0)));
    });
    return MRT2(TSL.vec4(col, open), ahead);
  })();

  return fsMaterial(TSL.outputStruct(compFn.get('a'), compFn.get('b')), u);
}

// ---- Async pixel readback helper (WebGPU + WebGL2 fallback)

async function readTargetPixels(renderer, rt, w, h) {
  if (typeof renderer.readRenderTargetPixelsAsync === 'function') {
    return await renderer.readRenderTargetPixelsAsync(rt, 0, 0, w, h);
  }
  const out = new Float32Array(w * h * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, w, h, out);
  return out;
}

const tmpM = new THREE.Matrix4(), tmpV = new THREE.Vector3(), tmpV2 = new THREE.Vector3(), tmpC = new THREE.Color(), tmpBox = new THREE.Box3(), tmpM2 = new THREE.Matrix4();
const wrapDrift = (u, dx, dz, s, k = 1) => u.value.set((dx * k) % s, (dz * k) % s);
const turnedDrift = (u, dx, dz, R, scale, k) => u.value.set(((R[0] * dx + R[6] * dz) * k) % scale, ((R[1] * dx + R[7] * dz) * k) % scale, ((R[2] * dx + R[8] * dz) * k) % scale);
const clampPx = (n, s) => Math.min(Math.max((n * 0.5 + 0.5) * s, 0), s);

export class CloudRenderer {
  constructor(renderer, weather, quality = 'med') {
    this.renderer = renderer; this.weather = weather;
    this.tier = TIERS[quality] ? quality : 'med';
    const N = WX_N;
    const mk = (data) => {
      const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
      t.magFilter = t.minFilter = THREE.LinearFilter; t.needsUpdate = true; return t;
    };
    this.wxA = mk(weather.A); this.wxB = mk(weather.B);
    ENV.tWxA.value = this.wxA; ENV.tWxB.value = this.wxB;
    // Storm cells, baked over the same grid (Weather.bakeCells): r: radii from the nearest cell's axis,
    // g: from its anvil's, b: its phase, a: its base / TEX_ALT. Floats, so a growing cell rises smoothly.
    this.cellData = new Float32Array(N * N * 4);
    this.floatLinear = renderer.backend?.isWebGPUBackend
      ? !!renderer.hasFeature?.('float32-filterable')
      : !!renderer.extensions?.has?.('OES_texture_float_linear');
    this.cellHalf = this.floatLinear ? null : new Uint16Array(N * N * 4);
    this.wxC = new THREE.DataTexture(this.cellHalf || this.cellData, N, N, THREE.RGBAFormat, this.floatLinear ? THREE.FloatType : THREE.HalfFloatType);
    this.wxC.magFilter = this.wxC.minFilter = THREE.LinearFilter;
    this.cellsBaked = -1;
    this.bakeCells();
    ENV.tWxC.value = this.wxC;
    // What the shaders read is not these maps themselves but a blend, made on the GPU each frame, from the maps as they
    // were shown when the weather last finished a refresh toward the newest, as far as the weather has got with the next
    // one (blendMaps). The clouds then change shape smoothly instead of in a step at every refresh, which shows most
    // with the clock sped up. A change made at once (a new situation, the window moving) is shown at once.
    const rt = (type) => new THREE.RenderTarget(N, N, { type, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false });
    this.blend = [[this.wxA, 'tWxA', THREE.UnsignedByteType], [this.wxB, 'tWxB', THREE.UnsignedByteType], [this.wxC, 'tWxC', THREE.HalfFloatType]]
      .map(([next, env, type]) => ({ next, env: ENV[env], rt: [rt(type), rt(type)], out: 0 }));
    const blendU = { tPrev: uTex(null), tNext: uTex(null), uT: uVal(0) };
    const blendPx = TSL.ivec2(TSL.screenCoordinate.xy);
    this.blendMat = fsMaterial(TSL.mix(blendU.tPrev.load(blendPx), blendU.tNext.load(blendPx), blendU.uT), blendU);
    this.blendT = -1;
    const gpu = isWebGPU(renderer);
    // Box-filter 3D mip pyramid (128^3 -> 1^3) so WebGPU gets hardware trilinear 3D mipmapping
    // despite Three.js's GPU mipmap generator only supporting 2D/2DArray views.
    const build3DMips = (data, size) => {
      const levels = [{ data, width: size, height: size, depth: size }];
      let prev = data, p = size;
      while (p > 1) {
        const s = p >> 1, out = new Uint8Array(s * s * s * 4), sy = p * 4, sz = p * sy;
        let dst = 0;
        for (let z = 0; z < s; z++) {
          const z0 = (z << 1) * sz;
          for (let y = 0; y < s; y++) {
            const y0 = z0 + (y << 1) * sy;
            for (let x = 0; x < s; x++, dst += 4) {
              const o0 = y0 + (x << 3), o1 = o0 + 4, o2 = o0 + sy, o3 = o2 + 4;
              const o4 = o0 + sz, o5 = o4 + 4, o6 = o4 + sy, o7 = o6 + 4;
              out[dst]     = (prev[o0]     + prev[o1]     + prev[o2]     + prev[o3]     + prev[o4]     + prev[o5]     + prev[o6]     + prev[o7]     + 4) >> 3;
              out[dst + 1] = (prev[o0 + 1] + prev[o1 + 1] + prev[o2 + 1] + prev[o3 + 1] + prev[o4 + 1] + prev[o5 + 1] + prev[o6 + 1] + prev[o7 + 1] + 4) >> 3;
              out[dst + 2] = (prev[o0 + 2] + prev[o1 + 2] + prev[o2 + 2] + prev[o3 + 2] + prev[o4 + 2] + prev[o5 + 2] + prev[o6 + 2] + prev[o7 + 2] + 4) >> 3;
              out[dst + 3] = (prev[o0 + 3] + prev[o1 + 3] + prev[o2 + 3] + prev[o3 + 3] + prev[o4 + 3] + prev[o5 + 3] + prev[o6 + 3] + prev[o7 + 3] + 4) >> 3;
            }
          }
        }
        levels.push({ data: out, width: s, height: s, depth: s });
        prev = out; p = s;
      }
      return levels;
    };
    const vol = (data, size) => {
      const t = new THREE.Data3DTexture(data, size, size, size);
      t.format = THREE.RGBAFormat; t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.unpackAlignment = 1;
      if (gpu) {
        const levels = build3DMips(data, size);
        t.mipmaps = levels;
        t.generateMipmaps = false;
        t.needsUpdate = true;
        renderer.initTexture(t);
        const b = renderer.backend, gpuTex = b?.get?.(t)?.texture;
        if (b?.device && gpuTex) {
          for (let lv = 1; lv < levels.length; lv++) {
            const m = levels[lv], s = m.width;
            b.device.queue.writeTexture(
              { texture: gpuTex, mipLevel: lv },
              m.data,
              { bytesPerRow: s * 4, rowsPerImage: s },
              { width: s, height: s, depthOrArrayLayers: s },
            );
            m.data = null;
          }
        }
      } else {
        t.generateMipmaps = true;
        t.needsUpdate = true;
      }
      return t;
    };
    this.noiseTex = vol(weather.noise, NOISE_SIZE);
    this.detailTex = vol(weather.noise.detail || makeDetailNoise(), DETAIL_SIZE);
    this.curlTex = new THREE.DataTexture(makeCurlNoise(), CURL_SIZE, CURL_SIZE, THREE.RGBAFormat);
    this.curlTex.wrapS = this.curlTex.wrapT = THREE.RepeatWrapping;
    this.curlTex.magFilter = this.curlTex.minFilter = THREE.LinearFilter; this.curlTex.needsUpdate = true;

    this.post = new PostFX(renderer, this.tier);
    this.fx = this.post.fx;                    // per-frame effect parameters, filled by the game
    this.uFlashScreen = { value: 0 };          // legacy hook: full-screen flash, read as fx.flash when that is unset

    const V2 = () => uVal(new THREE.Vector2()), M4 = () => uVal(new THREE.Matrix4());
    ENV.tCloudNoise.value = this.noiseTex;
    ENV.tCloudDetail.value = this.detailTex;
    ENV.tCloudCurl.value = this.curlTex;
    ENV.uCloudCells.value = this.cellsBaked > 0 ? 1 : 0;

    this.cloudU = {
      tDepth: uTexDepth(null), tSubjDepth: uTexDepth(null),
      tWxA: ENV.tWxA, tWxB: ENV.tWxB, tWxC: ENV.tWxC,
      tNoise: ENV.tCloudNoise, tDetail: ENV.tCloudDetail, tCurl: ENV.tCloudCurl,
      uProjInv: M4(), uCamWorld: M4(), uCamPos: uVal(new THREE.Vector3()),
      uSunDir: ENV.uSunDir, uSunCol: ENV.uSunCol, uAmbSky: ENV.uAmbSky, uAmbGround: ENV.uAmbGround,
      uFogCol: ENV.uFogCol, uZenith: ENV.uZenith,
      uFlashPos: ENV.uFlashPos, uFlash: ENV.uFlash, uWxHalf: ENV.uWxHalf, uFogDensity: ENV.uFogDensity,
      uDriftN: ENV.uCloudDriftN, uDriftW: ENV.uCloudDriftW, uDriftV: ENV.uCloudDriftV, uDriftS: ENV.uCloudDriftS,
      uDriftM: ENV.uCloudDriftM, uDriftD: ENV.uCloudDriftD, uShear: ENV.uCloudShear, uAniso: ENV.uCloudAniso,
      uFogBank: ENV.uCloudFogBank, uFogAmt: ENV.uCloudFogAmt, uDriftR: V2(), uDriftCi: V2(),
      uNear: uVal(1), uFar: uVal(1), uFrame: uVal(0), uPixAngle: uVal(0.001),
    };
    this._cloudMats = {};
    this.cloudMat = this._getCloudMat();

    this.temporalMat = makeTemporalMaterial({
      tCur: uTex(null), tCurAux: uTex(null), tHist: uTex(null), tHistAux: uTex(null),
      uProjInv: M4(), uCamWorld: M4(), uPrevVP: M4(), uCamDelta: uVal(new THREE.Vector3()),
      uAlpha: uVal(0.11), uStill: uVal(1), uReset: uVal(1),
    });
    this.filterMat = makeFilterMaterial({ tCloud: uTex(null), tCloudAux: uTex(null) });
    this.compMat = makeCompositeMaterial({
      tScene: uTex(null), tCloud: uTex(null), tCloudAux: uTex(null), tDepth: uTexDepth(null),
      tSubject: uTex(null), tSubjDepth: uTexDepth(null), uNearSigma: uVal(0), uSubjDist: uVal(15),
      uNear: uVal(1), uFar: uVal(1),
    });
    this.quad = new FullscreenQuad();
    this.sceneRT = null; this.cloudRT = null; this.hist = [null, null]; this.hdrRT = null;
    this.frame = 0; this.reset = true;
    this.prevVP = new THREE.Matrix4(); this.prevPos = new THREE.Vector3(); this.prevFlash = 0;
    this.prevDrift = { x: 0, z: 0 };
    this.cellsFading = false;
    this._subjRect = [0, 0, 0, 0]; this._prevSubjRect = [0, 0, 0, 0]; this._hasSubjRect = false;
    this._ownChildren = []; this._postOpts = { depth: null, scene: null, cloud: null };
  }

  defines() {
    const t = TIERS[this.tier];
    return { STEPS: t.steps, KC: t.kc.toFixed(3), LIGHT_STEPS: t.light, LIGHT_TIER: t.lightTier, LIGHT_NEAR: t.lightNear, LIGHT_SITE: t.lightSite, CELLS: this.cellsBaked > 0 ? 1 : 0, SKY_STEPS: t.sky, FAR_SHADOW: t.far, RAINBOW: t.bow, FOG: this.fogOn ? 1 : 0 };
  }

  /** Retrieve or build the cached TSL cloud ray-march material for the current (tier, cells, fog) combination. */
  _getCloudMat() {
    const cfg = this.defines();
    const key = `${this.tier}|${cfg.CELLS}|${cfg.FOG}`;
    return this._cloudMats[key] || (this._cloudMats[key] = makeCloudMaterial(this.cloudU, cfg));
  }

  /**
   * Move the maps the shaders read (ENV.tWxA, tWxB, tWxC) on toward the newest: the share of the way is how far the
   * weather has got with baking the next refresh, so the blend arrives just as that refresh does. When one arrives,
   * what was being shown becomes the start of the next blend; when the weather was rebaked at once (Weather.snap), the
   * newest maps are shown as they are.
   */
  blendMaps() {
    const wx = this.weather, r = this.renderer, u = this.blendMat.uniforms;
    if (wx.dirty) {
      const hadCells = this.cellsBaked > 0;
      this.wxA.needsUpdate = true; this.wxB.needsUpdate = true; this.bakeCells();
      this.cellsFading = hadCells && this.cellsBaked === 0;
      for (let i = 0; i < this.blend.length; i++) {
        if (i === 2 && this.cellsBaked === 0 && !this.cellsFading && !wx.snap) continue;
        this.blend[i].out ^= 1;
      }
      wx.dirty = false;
    } else if (!wx.snap && (wx.row / WX_N === this.blendT || (this.blendT >= 0 && Math.abs(wx.row / WX_N - this.blendT) < 0.04))) return;   // throttle gradual blend to avoid 2-3 GPU submits every frame
    const snap = wx.snap || this.blendT < 0, t = snap ? 1 : wx.row / WX_N;
    wx.snap = false; this.blendT = wx.row / WX_N;
    if (snap) this.cellsFading = false;
    const was = r.getRenderTarget();
    for (let i = 0; i < this.blend.length; i++) {
      if (i === 2 && this.cellsBaked === 0 && !this.cellsFading && !snap) continue;
      const b = this.blend[i], out = b.rt[b.out];
      u.tPrev.value = snap ? b.next : b.rt[b.out ^ 1].texture; u.tNext.value = b.next; u.uT.value = t;
      this.quad.draw(r, this.blendMat, out);
      b.env.value = out.texture;
    }
    r.setRenderTarget(was);
  }

  /** Refresh the storm-cell map from the weather (cells drift, grow and die). */
  bakeCells() {
    const wx = this.weather, n = wx.cells?.length || 0;
    if (!n && !this.cellsBaked) return;                 // none now and none before: the map is already empty
    wx.bakeCells(this.cellData);
    if (this.cellHalf) for (let i = 0; i < this.cellData.length; i++) this.cellHalf[i] = THREE.DataUtils.toHalfFloat(this.cellData[i]);
    this.wxC.needsUpdate = true;
    // With no storm cells anywhere the shader is compiled without them (it is a good deal quicker).
    const changed = this.cloudMat && (n > 0) !== (this.cellsBaked > 0);
    this.cellsBaked = n;
    if (changed) this.cloudMat = this._getCloudMat();
    if (ENV.uCloudCells) ENV.uCloudCells.value = n > 0 ? 1 : 0;
  }

  /** Test hook: cloudShadowDepthTSL() at ground points [x, y, z, ...], as a terrain/groundlight shader would see it. */
  async probeShadow(points) {
    const n = points.length / 3, r = this.renderer, data = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) { data[i * 4] = points[i * 3]; data[i * 4 + 1] = points[i * 3 + 1]; data[i * 4 + 2] = points[i * 3 + 2]; }
    const pts = new THREE.DataTexture(data, n, 1, THREE.RGBAFormat, THREE.FloatType); pts.needsUpdate = true;
    const rt = new THREE.RenderTarget(n, 1, { type: THREE.FloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const tPts = uTex(pts);
    const csProbe = createCloudShadowDepthTSL('csp_');
    const mat = fsMaterial(TSL.vec4(csProbe(tPts.load(TSL.ivec2(TSL.screenCoordinate.xy)).xyz)), { tPts });
    const prev = r.getRenderTarget();
    this.quad.draw(r, mat, rt);
    const out = await readTargetPixels(r, rt, n, 1);
    r.setRenderTarget(prev);
    pts.dispose(); rt.dispose(); mat.dispose();
    return Array.from({ length: n }, (_, i) => out[i * 4]);
  }

  /**
   * Test hook: the shader's cloud extinction (1/m) at world points [x, y, z, x, y, z, ...], at a stage of the
   * density (1: what Weather.density() mirrors, 2: with the fine detail). Returns four floats a point:
   * extinction, crease value, height fraction, the storm cell's say.
   */
  async probeDensity(points, tier = 1) {
    const n = points.length / 3, r = this.renderer;
    const w = Math.min(n, 4096), hgt = Math.ceil(n / w);
    const data = new Float32Array(w * hgt * 4);
    for (let i = 0; i < n; i++) { data[i * 4] = points[i * 3]; data[i * 4 + 1] = points[i * 3 + 1]; data[i * 4 + 2] = points[i * 3 + 2]; }
    const pts = new THREE.DataTexture(data, w, hgt, THREE.RGBAFormat, THREE.FloatType); pts.needsUpdate = true;
    const rt = new THREE.RenderTarget(w, hgt, { type: THREE.FloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const cellsOn = this.cellsBaked > 0;
    const key = `${tier}|${cellsOn ? 1 : 0}`, cache = this.probeMats || (this.probeMats = {});
    let mat = cache[key];
    if (!mat) {
      const tPts = uTex(null);
      const { getSite, siteNoise, cloudDensity } = makeDensityTSL({ cells: cellsOn, fog: true, u: this.cloudU, prefix: 'pr_' });
      const frag = TSL.Fn(() => {
        const p = tPts.load(TSL.ivec2(TSL.screenCoordinate.xy)).xyz;
        const s = siteNoise(getSite(p), p).toVar();
        const cd = cloudDensity(p, s, TSL.float(1.0), TSL.int(tier), TSL.float(0.0), TSL.float(0.0)).toVar();
        return TSL.vec4(cd.get('d'), cd.get('crease'), cd.get('h'), s.get('cw'));
      })();
      mat = cache[key] = fsMaterial(frag, { tPts });
    }
    mat.uniforms.tPts.value = pts;
    const prev = r.getRenderTarget();
    this.quad.draw(r, mat, rt);
    const out = await readTargetPixels(r, rt, w, hgt);
    r.setRenderTarget(prev);
    pts.dispose(); rt.dispose();
    return out;
  }

  /** 'low' | 'med' | 'high' | 'ultra'. (A numeric scale from the old API maps to the nearest tier.) */
  setQuality(tier) {
    if (typeof tier === 'number') tier = tier < 0.45 ? 'low' : tier > 0.65 ? 'high' : 'med';
    if (!TIERS[tier] || tier === this.tier) return;
    this.tier = tier;
    this.cloudMat = this._getCloudMat();
    this.post.setQuality(tier, !this.w);
    if (this.w) this.setSize(this.w, this.h);
  }

  setSize(w, h) {
    // A change of size in flight (dynamic resolution) keeps the cloud's accumulated history: it is carried over,
    // scaled, into the new buffers (below), as the post stack does with its own (PostFX.setSize). Starting again
    // from nothing showed as a flicker of the whole picture at every step.
    const carry = !this.reset && this.w > 0 && this.hist[0] ? this.hist[(this.frame + 1) & 1] : null;
    this.w = w; this.h = h;
    this.sceneRT?.dispose(); this.cloudRT?.dispose(); this.hdrRT?.dispose(); this.mixRT?.dispose(); this.mixRT = null;
    for (const t of this.hist) if (t !== carry) t?.dispose();
    // WebGPU cannot resolve an MSAA DepthTexture into a single-sample texture_depth_2d binding;
    // TAA/FXAA in PostFX provides anti-aliasing, so keep sceneRT/subjectRT single-sample on WebGPU.
    const sceneSamples = isWebGPU(this.renderer) ? 0 : 4;
    this.sceneRT = new THREE.RenderTarget(w, h, {
      type: THREE.HalfFloatType, samples: sceneSamples, depthBuffer: true,
      depthTexture: new THREE.DepthTexture(w, h, THREE.FloatType),
    });
    const s = TIERS[this.tier].scale;
    const cw = Math.max(2, Math.round(w * s)), ch = Math.max(2, Math.round(h * s));
    const mrt = (filter) => {
      const rt = new THREE.RenderTarget(cw, ch, { type: THREE.HalfFloatType, count: 2, depthBuffer: false, minFilter: filter, magFilter: filter });
      rt.textures[1].minFilter = rt.textures[1].magFilter = THREE.NearestFilter;
      return rt;
    };
    this.cloudRT = mrt(THREE.LinearFilter);    // read here texel by texel; the post stack may sample it smoothly
    this.hist = [mrt(THREE.LinearFilter), mrt(THREE.LinearFilter)];
    // The composite's two outputs: the picture, and the cloud in front of what it shows.
    this.hdrRT = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, count: 2, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    // The player's own aircraft on its own, antialiased the same way as the scene (see renderSubject).
    this.subjectRT?.dispose();
    this.subjectRT = new THREE.RenderTarget(w, h, {
      type: THREE.HalfFloatType, samples: this.sceneRT.samples, depthBuffer: true,
      depthTexture: new THREE.DepthTexture(w, h, THREE.FloatType),
    });
    this._hasSubjRect = false;                 // nothing in it yet: the first draw clears all of it
    this.post.setSize(w, h);
    if (carry) {
      const r = this.renderer, prev = r.getRenderTarget();
      if (!this.carryMat) {
        const tA = uTex(null), tB = uTex(null);
        this.carryMat = fsMaterial(TSL.outputStruct(tA.sample(TSL.screenUV).level(0), tB.sample(TSL.screenUV).level(0)), { tA, tB });
      }
      this.carryMat.uniforms.tA.value = carry.textures[0]; this.carryMat.uniforms.tB.value = carry.textures[1];
      this.quad.draw(r, this.carryMat, this.hist[(this.frame + 1) & 1]);
      this.carryMat.uniforms.tA.value = this.carryMat.uniforms.tB.value = null;
      r.setRenderTarget(prev);
      carry.dispose();
    } else this.reset = true;
  }

  /** Forget accumulated history (call after teleporting the camera). */
  resetHistory() { this.reset = true; this.post.resetHistory(); }

  /**
   * Draw the player's own aircraft (fx.subject) alone into subjectRT, lit and shadowed exactly as
   * in the scene: color times coverage in rgb, coverage in alpha, and its depth. The cloud march
   * uses the depth to look through the aircraft; the composite uses the rest to lay it back on top.
   */
  renderSubject(scene, camera) {
    const r = this.renderer, rt = this.subjectRT, subj = this.fx.subject?.isObject3D && !this.ignoreSubject ? this.fx.subject : null;
    const w = rt.width, h = rt.height, prev = this._hasSubjRect ? this._prevSubjRect : null;
    const rect = this._subjRect;
    if (subj) this.subjectRect(subj, camera, w, h, rect); else { rect[0] = rect[1] = rect[2] = rect[3] = 0; }
    if (!subj && prev && prev[2] === 0) return;
    const full = !prev || (prev[2] - prev[0]) * (prev[3] - prev[1]) + (rect[2] - rect[0]) * (rect[3] - rect[1]) > 0.6 * w * h;
    if (full) rt.scissorTest = false;
    else {
      const x0 = Math.min(prev[2] > prev[0] ? prev[0] : w, rect[2] > rect[0] ? rect[0] : w), y0 = Math.min(prev[3] > prev[1] ? prev[1] : h, rect[3] > rect[1] ? rect[1] : h);
      const x1 = Math.max(prev[2], rect[2]), y1 = Math.max(prev[3], rect[3]);
      rt.scissorTest = true; rt.scissor.set(x0, y0, Math.max(x1 - x0, 1), Math.max(y1 - y0, 1));
    }
    const pr = this._prevSubjRect;
    pr[0] = rect[0]; pr[1] = rect[1]; pr[2] = rect[2]; pr[3] = rect[3];
    this._hasSubjRect = true;
    const clear = r.getClearColor(tmpC), alpha = r.getClearAlpha();
    r.setRenderTarget(rt);
    r.setClearColor(0x000000, 0);
    const gpu = isWebGPU(r);
    // On WebGPU loadOp='clear' ignores scissorRect, so avoid a separate clear() pass + queue.submit() when drawing the subject.
    if (!gpu || !subj) r.clear();
    if (!subj) { r.setClearColor(clear, alpha); return; }
    const own = this.subjScene || (this.subjScene = new THREE.Scene());
    if (!this.subjLights || !(this.frame % 120)) {
      const inSubj = (o) => { for (; o; o = o.parent) if (o === subj) return true; return false; };
      this.subjLights = [];
      scene.traverse((o) => { if (o.isLight && !inSubj(o)) this.subjLights.push(o); });
    }
    const ch = this._ownChildren;
    ch.length = 0;
    ch.push(subj); for (let i = 0; i < this.subjLights.length; i++) ch.push(this.subjLights[i]);
    own.children = ch;
    own.fog = scene.fog; own.environment = scene.environment; own.matrixWorldAutoUpdate = false;
    const auto = r.shadowMap.autoUpdate, autoClear = r.autoClear;
    r.shadowMap.autoUpdate = false; r.autoClear = gpu;
    r.render(own, camera);
    r.shadowMap.autoUpdate = auto; r.autoClear = autoClear;
    r.setClearColor(clear, alpha);
  }

  /** Pixel rectangle [x0, y0, x1, y1] of the target that holds the subject: its bounding box as the camera sees it, padded. */
  subjectRect(subj, camera, w, h, out = this._subjRect) {
    if (!this.subjBox || !(this.frame % 600)) {
      const box = this.subjBox || (this.subjBox = new THREE.Box3()), inv = tmpM.copy(subj.matrixWorld).invert();
      box.makeEmpty();
      subj.traverse((o) => {
        const g = o.geometry;
        if (!g || o.visible === false) return;
        if (!g.boundingBox) g.computeBoundingBox();
        tmpBox.copy(g.boundingBox).applyMatrix4(tmpM2.multiplyMatrices(inv, o.matrixWorld));
        box.union(tmpBox);
      });
      box.expandByVector(box.getSize(tmpV2).multiplyScalar(0.08).addScalar(0.15));
    }
    const b = this.subjBox, e = camera.projectionMatrix.elements, mv = tmpM2.multiplyMatrices(camera.matrixWorldInverse, subj.matrixWorld);
    let x0 = 1, x1 = -1, y0 = 1, y1 = -1;
    for (let k = 0; k < 8; k++) {
      const v = tmpV2.set(k & 1 ? b.max.x : b.min.x, k & 2 ? b.max.y : b.min.y, k & 4 ? b.max.z : b.min.z).applyMatrix4(mv);
      if (-v.z <= camera.near * 1.01) { out[0] = 0; out[1] = 0; out[2] = w; out[3] = h; return out; }
      const nx = (v.x * e[0]) / -v.z, ny = (v.y * e[5]) / -v.z;
      x0 = Math.min(x0, nx); x1 = Math.max(x1, nx); y0 = Math.min(y0, ny); y1 = Math.max(y1, ny);
    }
    const rx0 = Math.max(Math.floor(clampPx(x0, w)) - 4, 0), ry0 = Math.max(Math.floor(clampPx(y0, h)) - 4, 0);
    const rx1 = Math.min(Math.ceil(clampPx(x1, w)) + 4, w), ry1 = Math.min(Math.ceil(clampPx(y1, h)) + 4, h);
    if (rx1 > rx0 && ry1 > ry0) { out[0] = rx0; out[1] = ry0; out[2] = rx1; out[3] = ry1; }
    else { out[0] = out[1] = out[2] = out[3] = 0; }
    return out;
  }

  render(scene, camera) {
    const r = this.renderer, wx = this.weather, tier = TIERS[this.tier];
    this.blendMaps();
    // Terrain cloud shadows read this; 138700 m is a common period of the scales they use.
    const wxDx = wx.drift.x, wxDz = wx.drift.z;
    ENV.uCloudDrift.value.set(wxDx % 138700, 0, wxDz % 138700);
    const cu = this.cloudU;
    wrapDrift(cu.uDriftN, wxDx, wxDz, NOISE_SCALE); wrapDrift(cu.uDriftW, wxDx, wxDz, WARP_SCALE); wrapDrift(cu.uDriftV, wxDx, wxDz, VARY_SCALE);
    // The lobe volume is read through a rotation: its drift is turned the same way, then wrapped to its tile.
    // (The finest detail drifts a little faster than the cloud, so edges keep changing.)
    turnedDrift(cu.uDriftM, wxDx, wxDz, LOBE_ROT, LOBE_SCALE, 1); turnedDrift(cu.uDriftD, wxDx, wxDz, FINE_ROT, FINE_SCALE, 1.1);
    wrapDrift(cu.uDriftR, wxDx, wxDz, 2900); wrapDrift(cu.uDriftCi, wxDx, wxDz, 4.0e6, 2);
    const fl = Math.hypot(wx.flowX, wx.flowZ);
    cu.uShear.value.set(fl > 0.2 ? wx.flowX / fl : 1, fl > 0.2 ? wx.flowZ / fl : 0);
    // What the wind combs out (anvil fibers, rolls on a layer's top) is laid along the grain the weather holds; the drift along and across it.
    const gr = wx.grain ? wx.grain() : null;
    const grx = gr ? gr.x : cu.uShear.value.x, grz = gr ? gr.z : cu.uShear.value.y;
    cu.uAniso.value.set(grx, grz);
    cu.uDriftS.value.set((wxDx * grx + wxDz * grz) % 29200, (wxDz * grx - wxDx * grz) % 7300);

    // Fog banks: the four nearest the camera, each with how much of it there is now (zero-allocation selection).
    const fogs = wx.fogs || [], fb = cu.uFogBank.array, fa = cu.uFogAmt.value, cam = camera.position;
    let near4 = fogs;
    if (fogs.length > 4) {
      const pick = this._nearFogs || (this._nearFogs = [null, null, null, null]);
      const dist = this._nearFogD || (this._nearFogD = [0, 0, 0, 0]);
      pick[0] = pick[1] = pick[2] = pick[3] = null;
      dist[0] = dist[1] = dist[2] = dist[3] = Infinity;
      for (let j = 0; j < fogs.length; j++) {
        const f = fogs[j], d = Math.hypot(f.x - cam.x, f.z - cam.z) - f.r;
        if (d >= dist[3]) continue;
        let k = 3;
        while (k > 0 && d < dist[k - 1]) { dist[k] = dist[k - 1]; pick[k] = pick[k - 1]; k--; }
        dist[k] = d; pick[k] = f;
      }
      near4 = pick;
    }
    let fogOn = false;
    for (let i = 0; i < 4; i++) {
      const f = near4[i], amt = f ? (wx.fogAmount ? wx.fogAmount(f) : 1) : 0;
      if (f) fb[i].set(f.x, f.z, f.r, f.top); else fb[i].set(0, 0, 1, -1e5);
      fa.setComponent(i, amt); fogOn = fogOn || amt > 0.001;
    }
    if (fogOn !== !!this.fogOn) { this.fogOn = fogOn; this.cloudMat = this._getCloudMat(); }

    // Clear sceneRT with alpha = 1 so trees drawn at renderOrder = -1 add their coverage to 1 (sceneA > 1),
    // tagging tree pixels to skip HBAO and never fall into PostFX's water-reflection band (sceneA < 1).
    const prevClear = r.getClearColor(tmpC), prevAlpha = r.getClearAlpha();
    r.setClearColor(0x000000, 1);
    r.setRenderTarget(this.sceneRT);
    this.post.jitter(camera);                 // TAA: a sub-pixel offset for the scene pass only
    perf.begin('scene');
    r.render(scene, camera);
    r.setClearColor(prevClear, prevAlpha);
    this.renderSubject(scene, camera);        // same sub-pixel offset as the scene
    this.post.unjitter(camera);

    // 1. Ray march, jittered differently every frame.
    const pos = tmpV.setFromMatrixPosition(camera.matrixWorld);
    cu.tDepth.value = this.sceneRT.depthTexture; cu.tSubjDepth.value = this.subjectRT.depthTexture;
    cu.uProjInv.value.copy(camera.projectionMatrixInverse);
    cu.uCamWorld.value.copy(camera.matrixWorld);
    cu.uCamPos.value.copy(pos);
    cu.uNear.value = camera.near; cu.uFar.value = camera.far;
    cu.uFrame.value = this.frame % 1024;
    cu.uPixAngle.value = ((camera.fov * Math.PI) / 180) / this.cloudRT.height;
    perf.begin('cloud march');
    this.quad.draw(r, this.cloudMat, this.cloudRT);

    // 2. Temporal accumulation into the history buffer.
    const cur = this.hist[this.frame & 1], prev = this.hist[(this.frame + 1) & 1];
    const tu = this.temporalMat.uniforms;
    const dx = wx.drift.x - this.prevDrift.x, dz = wx.drift.z - this.prevDrift.z;
    if (pos.distanceTo(this.prevPos) > 400 || Math.hypot(dx, dz) > 60) this.reset = true;
    const flash = ENV.uFlash.value;
    tu.tCur.value = this.cloudRT.textures[0]; tu.tCurAux.value = this.cloudRT.textures[1];
    tu.tHist.value = prev.textures[0]; tu.tHistAux.value = prev.textures[1];
    tu.uProjInv.value.copy(camera.projectionMatrixInverse);
    tu.uCamWorld.value.copy(camera.matrixWorld);
    tu.uPrevVP.value.copy(this.prevVP);
    tu.uCamDelta.value.copy(pos).sub(this.prevPos); tu.uCamDelta.value.x += dx; tu.uCamDelta.value.z += dz;
    const strobe = Math.abs(flash - this.prevFlash) * 2.5 + flash * 0.4;
    tu.uAlpha.value = Math.min(1, tier.alpha + strobe);
    tu.uStill.value = strobe > 0.002 ? 1 : 5;
    tu.uReset.value = this.reset ? 1 : 0;
    perf.begin('cloud temporal');
    this.quad.draw(r, this.temporalMat, cur);

    // 3. Spatial clean-up of what the history has not smoothed yet (into the march target, which is free again).
    this.filterMat.uniforms.tCloud.value = cur.textures[0]; this.filterMat.uniforms.tCloudAux.value = cur.textures[1];
    perf.begin('cloud resolve');
    this.quad.draw(r, this.filterMat, this.cloudRT);

    // 4. Composite over the scene, then post-process to the screen.
    const co = this.compMat.uniforms;
    co.tScene.value = this.sceneRT.texture;
    co.tCloud.value = this.cloudRT.textures[0]; co.tCloudAux.value = this.cloudRT.textures[1];
    co.tDepth.value = this.sceneRT.depthTexture;
    co.tSubject.value = this.subjectRT.texture; co.tSubjDepth.value = this.subjectRT.depthTexture;
    let sig = 0, dist = 15;
    const sj = this.fx.subject?.isObject3D ? this.fx.subject : null;
    if (sj && wx.density) {
      const sp = tmpV2.setFromMatrixPosition(sj.matrixWorld);
      dist = Math.max(pos.distanceTo(sp), 0.5);
      sig = 0.5 * ((wx.density(pos.x, pos.y, pos.z) || 0) + (wx.density((pos.x + sp.x) * 0.5, (pos.y + sp.y) * 0.5, (pos.z + sp.z) * 0.5) || 0));
    }
    co.uNearSigma.value = sig; co.uSubjDist.value = dist;
    co.uNear.value = camera.near; co.uFar.value = camera.far;
    perf.begin('cloud composite');
    this.quad.draw(r, this.compMat, this.hdrRT);
    if (this.precip?.renderOverlay) {
      perf.begin('precip');
      this.precip.renderOverlay(r, camera, this.hdrRT, this.sceneRT.depthTexture);
    }
    perf.end();

    // Leaving the atmosphere, the view from space (space/mission.js sets mixIn: { texture, f }) is faded in over this picture.
    let hdr = this.hdrRT.textures[0];
    if (this.mixIn && this.mixIn.f > 0) {
      const w = this.hdrRT.width, h = this.hdrRT.height;
      if (!this.mixRT || this.mixRT.width !== w || this.mixRT.height !== h) { this.mixRT?.dispose(); this.mixRT = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }); }
      if (!this.mixMat) {
        const tA = uTex(null), tB = uTex(null), uMix = uVal(0);
        this.mixMat = fsMaterial(TSL.mix(tA.sample(TSL.screenUV).level(0), tB.sample(TSL.screenUV).level(0), uMix), { tA, tB, uMix });
      }
      const mm = this.mixMat;
      mm.uniforms.tA.value = hdr; mm.uniforms.tB.value = this.mixIn.texture; mm.uniforms.uMix.value = Math.min(this.mixIn.f, 1);
      this.quad.draw(r, mm, this.mixRT);
      hdr = this.mixRT.texture;
    }
    this.post.flashExtra = this.uFlashScreen.value;
    const po = this._postOpts;
    po.depth = this.sceneRT.depthTexture; po.scene = this.sceneRT.texture; po.cloud = this.hdrRT.textures[1];
    this.post.render(hdr, camera, null, po);

    // Remember this camera for next frame's reprojection (rotation only; translation goes in uCamDelta).
    tmpM.copy(camera.matrixWorldInverse).setPosition(0, 0, 0);
    this.prevVP.multiplyMatrices(camera.projectionMatrix, tmpM);
    this.prevPos.copy(pos); this.prevFlash = flash; this.prevDrift.x = wx.drift.x; this.prevDrift.z = wx.drift.z;
    this.reset = false; this.frame++;
  }

  dispose() {
    this.sceneRT?.dispose(); this.cloudRT?.dispose(); this.hdrRT?.dispose(); this.subjectRT?.dispose(); this.mixRT?.dispose();
    for (const t of this.hist) t?.dispose();
    for (const b of this.blend) { b.rt[0]?.dispose(); b.rt[1]?.dispose(); }
    this.wxA?.dispose(); this.wxB?.dispose(); this.wxC?.dispose();
    this.noiseTex?.dispose(); this.detailTex?.dispose(); this.curlTex?.dispose();
    for (const m of Object.values(this._cloudMats)) m.dispose();
    this.temporalMat?.dispose(); this.filterMat?.dispose(); this.compMat?.dispose();
    this.blendMat?.dispose(); this.carryMat?.dispose(); this.mixMat?.dispose();
    if (this.probeMats) for (const m of Object.values(this.probeMats)) m.dispose();
    this.quad?.dispose();
    this.post?.dispose();
  }
}
