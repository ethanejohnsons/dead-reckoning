// Post-processing: everything between the HDR frame and the screen.
//
//   surfaces   ambient occlusion from depth; open water mirrors what stands over it
//   time       temporal anti-aliasing, motion blur while the shutter is open
//   lens       depth of field with autofocus, barrel distortion, chromatic aberration,
//              bloom (widening into halos in mist), dirt, streak, halation, flare, glare
//   air        crepuscular rays through cloud gaps, heat shimmer behind the exhaust
//   glass      rain beading and running on the windshield, frost feathering in from the edges
//   print      exposure, white balance, film curve, grade, vignette
//   finish     sharpening (and FXAA where there is no temporal anti-aliasing), grain, dither
//
// Each pass is timed on the graphics card while the debug panel is open (render/perf.js: window.DR.perf.passes).
//
// The input is linear HDR in rgb; alpha says how much open sky shows at each
// pixel (cloud transmittance where there is no geometry, 0 elsewhere), which
// is what lets the sun be hidden by clouds and terrain. The depth-aware passes
// (postfx-scene.js) also want the scene's depth texture; the camera side is in
// postfx-lens.js.
//
// The game drives it through one plain object, postfx.fx (see the constructor).

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import { uVal, uArr, uTex, uTexDepth, tslMaterial } from './tsl.js';
import { FullscreenQuad, fsMaterial, hdrTarget } from './fullscreen.js';
import {
  createAOFragment, createSceneFragment, createTAAFragment,
  createMBlurFragment, createFocusFragment, createTileFragment, createDOFFragment,
} from './postfx-scene.js';
import { perf } from './perf.js';
import {
  createGlassNodes, createFinalFragment, createStreakFragment, createOutFragment, makeLensDirt,
} from './postfx-lens.js';

// 'low' is the old stack and nothing else: no pass that reads depth. 'med' and 'high'
// run everything and differ in sample counts.
//   deep: depth passes at all   ao: slices x steps per side   ssr: march steps   mb, dof: taps
//   maxCoc: widest blur circle, pixels of radius at 1080 lines
const lumRGB = (c) => c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;

const TIERS = {
  low: { levels: 5, chroma: 0, raySteps: 8, deep: 0, ao: [0, 0], ssr: 0, taa: 0, mb: 0, dof: 0, maxCoc: 0, streak: 0 },
  med: { levels: 5, chroma: 1, raySteps: 10, deep: 1, ao: [2, 4], ssr: 28, taa: 1, mb: 9, dof: 18, maxCoc: 10, streak: 1 },
  high: { levels: 5, chroma: 1, raySteps: 16, deep: 1, ao: [4, 6], ssr: 56, taa: 1, mb: 15, dof: 32, maxCoc: 14, streak: 1 },
  ultra: { levels: 6, chroma: 1, raySteps: 24, deep: 1, ao: [4, 8], ssr: 72, taa: 1, mb: 15, dof: 32, maxCoc: 14, streak: 1 },
};

const EXP_MASK3 = TSL.uvec3(0x7F800000);

function createDownFragment(u, { first = false } = {}) {
  const { tSrc, uTexel } = u;
  const kw = (c) => TSL.float(1.0).div(TSL.float(1.0).add(TSL.max(c.r, TSL.max(c.g, c.b))));

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const s = (x, y) => {
      const c = tSrc.sample(uv.add(TSL.vec2(x, y).mul(uTexel))).rgb;
      if (!first) return c;
      // A NaN or infinite pixel from the scene would otherwise be clamped to a 64.0 flare and bloom across the frame.
      const bad = TSL.floatBitsToUint(c).bitAnd(EXP_MASK3).equal(EXP_MASK3);
      const sum = c.x.add(c.y).add(c.z);
      const isBad = bad.x.or(bad.y).or(bad.z).or(sum.lessThan(1.0e5).not());
      return TSL.select(isBad, TSL.vec3(0.0), TSL.clamp(c, 0.0, 6.0e4));
    };

    // 13-tap downsample: five overlapping 2x2 boxes, the center one weighted double.
    const a = s(-2.0, 2.0), b = s(0.0, 2.0), c = s(2.0, 2.0);
    const d = s(-2.0, 0.0), e = s(0.0, 0.0), f = s(2.0, 0.0);
    const g = s(-2.0, -2.0), h = s(0.0, -2.0), i = s(2.0, -2.0);
    const j = s(-1.0, 1.0), k = s(1.0, 1.0), l = s(-1.0, -1.0), m = s(1.0, -1.0);
    const g0r = j.add(k).add(l).add(m).mul(0.25);
    const g1r = a.add(b).add(d).add(e).mul(0.25);
    const g2r = b.add(c).add(e).add(f).mul(0.25);
    const g3r = d.add(e).add(g).add(h).mul(0.25);
    const g4r = e.add(f).add(h).add(i).mul(0.25);

    if (first) {
      // Weight each box by 1/(1+brightness) so one hot pixel cannot flicker the whole bloom.
      const g0 = TSL.min(g0r, TSL.vec3(64.0));
      const g1 = TSL.min(g1r, TSL.vec3(64.0));
      const g2 = TSL.min(g2r, TSL.vec3(64.0));
      const g3 = TSL.min(g3r, TSL.vec3(64.0));
      const g4 = TSL.min(g4r, TSL.vec3(64.0));
      const w0 = kw(g0).mul(0.5);
      const w1 = kw(g1).mul(0.125);
      const w2 = kw(g2).mul(0.125);
      const w3 = kw(g3).mul(0.125);
      const w4 = kw(g4).mul(0.125);
      const rgb = g0.mul(w0).add(g1.mul(w1)).add(g2.mul(w2)).add(g3.mul(w3)).add(g4.mul(w4))
        .div(w0.add(w1).add(w2).add(w3).add(w4));
      return TSL.vec4(rgb, 1.0);
    }
    return TSL.vec4(g0r.mul(0.5).add(g1r.add(g2r).add(g3r).add(g4r).mul(0.125)), 1.0);
  })();
}

function createUpFragment(u) {
  const { tLow, tHigh, uTexel, uMix } = u;

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const d = uTexel;
    const t = tLow.sample(uv).rgb.mul(4.0)
      .add(
        tLow.sample(uv.add(TSL.vec2(d.x, 0.0))).rgb
          .add(tLow.sample(uv.sub(TSL.vec2(d.x, 0.0))).rgb)
          .add(tLow.sample(uv.add(TSL.vec2(0.0, d.y))).rgb)
          .add(tLow.sample(uv.sub(TSL.vec2(0.0, d.y))).rgb)
          .mul(2.0)
      )
      .add(tLow.sample(uv.add(d)).rgb)
      .add(tLow.sample(uv.sub(d)).rgb)
      .add(tLow.sample(uv.add(TSL.vec2(d.x, d.y.negate()))).rgb)
      .add(tLow.sample(uv.add(TSL.vec2(d.x.negate(), d.y))).rgb);
    return TSL.vec4(TSL.mix(tHigh.sample(uv).rgb, t.div(16.0), uMix), 1.0);
  })();
}

// Radial blur of "how much bright sky shows" toward the sun's place on screen.
// Run twice (coarse then fine) it costs a few taps yet behaves like their product.
function createRaysFragment(u, { raySteps = 10 } = {}) {
  const RAY_STEPS = Math.max(1, raySteps | 0);
  const { tSrc, uSun, uAspect, uSpan, uFirst } = u;

  return TSL.Fn(() => {
    const baseUv = TSL.screenUV;
    const dir = uSun.sub(baseUv).mul(uSpan).div(RAY_STEPS);
    const acc = TSL.float(0.0).toVar();
    const wsum = TSL.float(0.0).toVar();

    TSL.Loop({ start: TSL.int(0), end: TSL.int(RAY_STEPS), type: 'int' }, ({ i }) => {
      const fi = TSL.float(i);
      const uv = baseUv.add(dir.mul(fi.add(0.5)));
      const w = TSL.float(1.0).sub(fi.div(RAY_STEPS).mul(0.55));
      const m = TSL.float(0.0).toVar();
      TSL.If(uFirst.greaterThan(0.5), () => {
        // Only sky close to the sun is bright enough to throw shafts.
        const q = uv.sub(uSun).mul(TSL.vec2(uAspect, 1.0));
        const q2 = TSL.dot(q, q);
        const glow = TSL.exp(q2.mul(-3.4)).mul(0.8).add(TSL.exp(q2.mul(-26.0)).mul(0.5));
        const oob = uv.x.lessThan(0.0).or(uv.x.greaterThan(1.0)).or(uv.y.lessThan(0.0)).or(uv.y.greaterThan(1.0));
        m.assign(TSL.select(oob, glow.mul(0.6), tSrc.sample(uv).level(0).a.mul(glow)));
      }).Else(() => {
        m.assign(tSrc.sample(uv).level(0).r);
      });
      acc.addAssign(m.mul(w));
      wsum.addAssign(w);
    });

    return TSL.vec4(acc.div(wsum), 0.0, 0.0, 1.0);
  })();
}

// Shows one intermediate buffer instead of the picture (postfx.debug = 'ao' | 'vel' | 'dof' | 'tile' | 'rays' | 'streak').
function createDebugFragment(u) {
  const { tSrc, uScale } = u;
  return TSL.Fn(() => {
    const c = tSrc.sample(TSL.screenUV);
    const rgb = TSL.select(uScale.w.greaterThan(1.5), TSL.vec3(c.r), c.rgb.mul(uScale.rgb).abs());
    return TSL.vec4(TSL.pow(TSL.clamp(rgb, 0.0, 1.0), TSL.vec3(1.0 / 2.2)), 1.0);
  })();
}

const vPos = new THREE.Vector3(), vA = new THREE.Vector3(), vB = new THREE.Vector3(), cTmp = new THREE.Color();
const mV = new THREE.Matrix4(), mVP = new THREE.Matrix4(), mInv = new THREE.Matrix4(), mD = new THREE.Matrix4(), qA = new THREE.Quaternion();
const { clamp, lerp, smoothstep } = THREE.MathUtils;
const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
// Where the exhaust stacks end, in the aircraft's own coordinates (nose toward -z).
const EXHAUST = [[0.79, -0.11, -3.72], [-0.79, -0.11, -3.72]];
const V2 = () => uVal(new THREE.Vector2());
const V3 = () => uVal(new THREE.Vector3());
const M3 = () => uVal(new THREE.Matrix3());
const M4 = () => uVal(new THREE.Matrix4());
const pixel = (r, g, b, a) => { const t = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1); t.needsUpdate = true; return t; };

export class PostFX {
  constructor(renderer, tier = 'med') {
    this.renderer = renderer;
    perf.init(renderer);
    /**
     * Per-frame parameters, filled by the game. Anything left alone keeps its default.
     * Strengths are 1 = as a real camera would give it, 0 = off, more = heavier.
     *   time        seconds, animates drops and grain and times the shutter
     *   rain, snow  0..1 precipitation at the camera        ice  0..1 frost on the glass
     *   cockpit     0 outside views (no water or frost at all), 1 behind the windshield. There the eye replaces the
     *               camera: no depth of field, lens distortion or color fringing, and the cabin keeps its full sharpness
     *   glass       the aircraft's glazing mesh (hull uv, alphaMap = 1 on glass): rain and frost are drawn on it
     *   airspeed    m/s; above ~20 the airflow drives water up the glass
     *   clearance   meters from the camera to the nearest scenery (height above ground will do); lets motion blur be
     *               skipped when nothing can streak. Left unset it is taken as 20 m
     *   flash       0..1 additive lightning flash
     *   exposure    linear exposure before the tone curve (0.64 keeps mid-gray where the game was tuned)
     *   subject     the aircraft's Object3D: it keeps its own motion (stable under TAA) and is never motion-blurred
     *   exhaust     exhaust outlets in the subject's coordinates, for the heat plume
     *   bloom       share of the image replaced by its blur (0.07)
     *   ssr         mirror reflections on open water          ao        ambient occlusion
     *   taa         temporal anti-aliasing (0 = FXAA only)    motionBlur shutter, 1 = 1/100 s
     *   dof         aperture, 1 = f/4 on a full-frame body    distort   barrel distortion
     *   dirt, streak, halation, glare, flare, rays, mist, heat: lens and air
     *   filmic      highlight roll-off toward white           wb        white balance following the light
     *   clarity     local contrast    grade   split-toning    sharpen, vignette, grain, chroma
     */
    this.fx = {
      time: 0, rain: 0, snow: 0, ice: 0, cockpit: 0, airspeed: 0, flash: 0, exposure: 0.64, subject: null, exhaust: EXHAUST, glass: null,
      bloom: 0.07, ssr: 1, ao: 1, taa: 1, motionBlur: 1, dof: 1, distort: 1, dirt: 1, streak: 1, halation: 1, glare: 1, flare: 1, rays: 1,
      mist: 1, heat: 1, filmic: 1, wb: 1, clarity: 1, grade: 1, sharpen: 1, vignette: 1, grain: 1, chroma: 1,
    };
    this.flashExtra = 0;
    this.tier = TIERS[tier] ? tier : 'med';
    this.wet = 0;                 // smoothed wetness so the glass dries gradually
    this.lastTime = 0; this.frame = 0; this.reset = true; this.taaValid = false; this.dofValid = false; this.jit = false;
    this.prevVP = new THREE.Matrix4(); this.prevPos = new THREE.Vector3(); this.prevSub = new THREE.Matrix4(); this.prevQuat = new THREE.Quaternion();
    this.saveP = new THREE.Matrix4(); this.savePI = new THREE.Matrix4();
    this.box = new THREE.Box3(); this.boxFor = null; this.jitterPx = new THREE.Vector2();
    this.white = pixel(255, 255, 255, 255); this.black = pixel(0, 0, 0, 0);
    this.dirt = makeLensDirt();
    this.quad = new FullscreenQuad();
    const T = TIERS[this.tier];

    const downFirstU = { tSrc: uTex(null), uTexel: V2() };
    this.downFirst = fsMaterial(createDownFragment(downFirstU, { first: true }), downFirstU);
    const downU = { tSrc: uTex(null), uTexel: V2() };
    this.down = fsMaterial(createDownFragment(downU, { first: false }), downU);
    const upU = { tLow: uTex(null), tHigh: uTex(null), uTexel: V2(), uMix: uVal(0.6) };
    this.up = fsMaterial(createUpFragment(upU), upU);

    this.uSun = V2(); this.uAspect = uVal(1); this.uRes = V2();
    const raysU = { tSrc: uTex(null), uSun: this.uSun, uAspect: this.uAspect, uSpan: uVal(1), uFirst: uVal(1) };
    this.raysMat = fsMaterial(createRaysFragment(raysU, { raySteps: T.raySteps }), raysU);
    const streakU = { tSrc: uTex(null), uStep: V2(), uThreshold: uVal(0) };
    this.streakMat = fsMaterial(createStreakFragment(streakU), streakU);

    // Depth passes share the depth texture and the projection.
    this.uDepth = uTexDepth(null); this.uProj = uVal(new THREE.Vector4()); this.uFrame = uVal(0);
    const aoU = { tDepth: this.uDepth, uProj: this.uProj, uRes: this.uRes, uFrame: this.uFrame };
    this.aoMat = fsMaterial(createAOFragment(aoU, { slices: T.ao[0], steps: T.ao[1] }), aoU);

    const sceneU = {
      tDepth: this.uDepth, uProj: this.uProj, uRes: this.uRes, uFrame: this.uFrame,
      tHdr: uTex(null), tScene: uTex(null), tAO: uTex(null), tCloud: uTex(null), tDetail: ENV.tDetail,
      uCamRot: M3(), uCamRotInv: M3(), uPrevVP: M4(), uCamDelta: V3(), uCamPos: V3(), uSunCol: ENV.uSunCol,
      uSubInvRot: M3(), uSubDRot: M3(), uSubInvOff: V3(), uSubDOff: V3(), uBoxMin: V3(), uBoxMax: V3(),
      uHeatA: uArr([new THREE.Vector4(), new THREE.Vector4()]), uHeatB: uArr([new THREE.Vector4(), new THREE.Vector4()]),
      uTime: ENV.uTime, uWind: ENV.uWind, uFog: ENV.uFogDensity, uAO: uVal(1), uSSR: uVal(1), uHeat: uVal(0), uRough: uVal(1), uRigid: uVal(0),
    };
    this.sceneMat = fsMaterial(createSceneFragment(sceneU, { ssrSteps: T.ssr, aoOn: !!T.ao[0] }), sceneU);

    const copyU = { tSrc: uTex(null) };
    this.copyMat = fsMaterial(copyU.tSrc.sample(TSL.screenUV), copyU);

    const taaU = {
      tCur: uTex(null), tVel: uTex(null), tHist: uTex(null), tCloud: uTex(null),
      uRes: this.uRes, uBlend: uVal(0.1), uReset: uVal(1), uPrecip: uVal(0), uSubject: uVal(0), uJitter: V2(),
    };
    this.taaMat = fsMaterial(createTAAFragment(taaU), taaU);

    const mbU = { tSrc: uTex(null), tVel: uTex(null), uRes: this.uRes, uScale: uVal(0), uMaxPx: uVal(32), uFrame: this.uFrame };
    this.mbMat = fsMaterial(createMBlurFragment(mbU, { taps: T.mb || 1 }), mbU);

    this.uCoc = uVal(0); this.uMaxCoc = uVal(10);
    const focusU = { tVel: uTex(null), tPrev: uTex(null), uRate: uVal(1), uAspect: this.uAspect };
    this.focusMat = fsMaterial(createFocusFragment(focusU), focusU);
    const tileU = { tVel: uTex(null), tFocus: uTex(null), uRes: this.uRes, uCoc: this.uCoc, uMaxCoc: this.uMaxCoc };
    this.tileMat = fsMaterial(createTileFragment(tileU), tileU);
    const dofU = { tSrc: uTex(null), tVel: uTex(null), tTile: uTex(null), tFocus: uTex(null), uRes: this.uRes, uCoc: this.uCoc, uMaxCoc: this.uMaxCoc };
    this.dofMat = fsMaterial(createDOFFragment(dofU, { taps: T.dof || 1 }), dofU);

    const finalU = {
      tHdr: uTex(null), tBloom: uTex(null), tWide: uTex(null), tBlur: uTex(null), tDrop: uTex(null), tAvg: uTex(null), tRays: uTex(null),
      tDof: uTex(this.black), tVel: uTex(this.black), tDirt: uTex(this.dirt), tStreak: uTex(this.black), tCloud: uTex(this.white),
      uInset: M3(), uOutset: M3(), uSunCol: ENV.uSunCol, uWB: uVal(new THREE.Vector3(1, 1, 1)), uSun: this.uSun, uRes: this.uRes, uAspect: this.uAspect, uSunOn: uVal(0),
      uTime: uVal(0), uExposure: uVal(0.64), uBloom: uVal(0.07), uGlow: uVal(0), uFlash: uVal(0), uRayGain: uVal(0), uFlare: uVal(1), uGlare: uVal(1),
      tGlass: uTex(this.black), tGlassD: uTex(this.black), tDepth: uTexDepth(null), uNF: V2(), uGlassOn: uVal(0), uAir: uVal(0),
      uWet: uVal(0), uMist: uVal(0), uIce: uVal(0), uVignette: uVal(0.32), uChroma: uVal(0.005), uDistort: uVal(0.022),
      uDofOn: uVal(0), uDeep: uVal(0), uDirt: uVal(0), uStreak: uVal(0), uHalation: uVal(0), uClarity: uVal(0), uGrade: uVal(1), uMurk: uVal(0),
    };
    this.finalMat = fsMaterial(createFinalFragment(finalU, { chroma: T.chroma }), finalU);

    // The cockpit glazing, drawn as "where on the glass is this pixel" (see postfx-lens.js).
    const glassU = { tMask: uTex(null), uBase: uVal(-0.945) };
    const glassNodes = createGlassNodes(glassU);
    this.glassMat = tslMaterial({
      vertexNode: glassNodes.vertexNode,
      fragmentNode: glassNodes.fragmentNode,
      uniforms: glassU,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this.glassScene = null; this.glassMesh = null; this.glassFor = null; this.glassRT = null;

    this.debug = null;
    const debugU = { tSrc: uTex(null), uScale: uVal(new THREE.Vector4(1, 1, 1, 1)) };
    this.debugMat = fsMaterial(createDebugFragment(debugU), debugU);
    const outU = { tSrc: uTex(null), uTexel: V2(), uTime: uVal(0), uGrain: uVal(0.018), uSharp: uVal(0.14), uFxaa: uVal(1) };
    this.outMat = fsMaterial(createOutFragment(outU), outU);
    this.mips = []; this.ups = []; this.rays = []; this.extra = []; this.ldr = null; this.sceneRT = null;
  }

  setQuality(tier, resize = true) {
    if (!TIERS[tier] || tier === this.tier) return;
    this.tier = tier;
    const t = TIERS[tier];
    const setFrag = (m, frag) => { m.fragmentNode = frag; m.needsUpdate = true; };
    setFrag(this.finalMat, createFinalFragment(this.finalMat.uniforms, { chroma: t.chroma }));
    setFrag(this.raysMat, createRaysFragment(this.raysMat.uniforms, { raySteps: t.raySteps }));
    setFrag(this.aoMat, createAOFragment(this.aoMat.uniforms, { slices: t.ao[0], steps: t.ao[1] }));
    setFrag(this.sceneMat, createSceneFragment(this.sceneMat.uniforms, { ssrSteps: t.ssr, aoOn: !!t.ao[0] }));
    setFrag(this.mbMat, createMBlurFragment(this.mbMat.uniforms, { taps: t.mb || 1 }));
    setFrag(this.dofMat, createDOFFragment(this.dofMat.uniforms, { taps: t.dof || 1 }));
    if (resize && this.w) this.setSize(this.w, this.h);
  }

  setSize(w, h) {
    // A change of size in mid-flight (dynamic resolution moves in steps of a twentieth) must not throw the temporal
    // filter's history away: without it every edge in the picture is drawn raw for a frame and takes a dozen more
    // to settle, which shows as a flicker of the whole frame, worst where the contrast is highest (shadow edges).
    // The last settled picture is kept and carried over, scaled, into the new targets (below).
    const carry = this.taaValid && !this.reset && this.w > 0 && this.taa ? this.taa[(this.frame + 1) & 1] : null;
    this.w = w; this.h = h;
    for (const t of [...this.mips, ...this.ups, ...this.rays, ...this.extra, this.ldr, this.glassRT]) if (t !== carry) t?.dispose();
    const T = TIERS[this.tier], n = T.levels, part = (k) => [Math.max(2, Math.round(w / k)), Math.max(2, Math.round(h / k))];
    this.mips = []; this.ups = []; this.extra = [];
    for (let i = 0; i < n; i++) {
      this.mips.push(hdrTarget(...part(2 ** (i + 1))));
      if (i < n - 1) this.ups.push(hdrTarget(...part(2 ** (i + 1))));
    }
    this.rays = [hdrTarget(...part(4)), hdrTarget(...part(4))];
    this.ldr = hdrTarget(w, h);                          // HalfFloat prevents 8-bit sky banding before sharpening & final TPDF dither
    this.glassRT = null;                                 // allocated lazily on first rainy/icy cockpit frame (saves 33-132 MB VRAM)
    this.sceneRT = this.aoRT = this.taa = this.mbRT = this.dofRT = this.tileRT = this.focus = this.streak = null;
    if (T.deep) {
      const near = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
      this.sceneRT = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, count: 2, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
      this.aoRT = hdrTarget(...part(2), near);
      this.taa = [hdrTarget(w, h), hdrTarget(w, h)];
      this.mbRT = hdrTarget(w, h);
      this.dofRT = hdrTarget(...part(2));
      this.tileRT = hdrTarget(...part(8));
      this.focus = [hdrTarget(1, 1, near), hdrTarget(1, 1, near)];
      this.streak = [hdrTarget(...part(8)), hdrTarget(...part(8))];
      this.extra = [this.sceneRT, this.aoRT, ...this.taa, this.mbRT, this.dofRT, this.tileRT, ...this.focus, ...this.streak];
    }
    this.outMat.uniforms.uTexel.value.set(1 / w, 1 / h);
    this.uRes.value.set(w, h);
    this.uAspect.value = w / h;
    this.dofValid = false;
    if (carry && T.deep && T.taa) {
      // the old history, read smoothly into the target the next frame takes as its past; nothing else restarts
      const r = this.renderer, prev = r.getRenderTarget();
      this.copyMat.uniforms.tSrc.value = carry.texture;
      this.quad.draw(r, this.copyMat, this.taa[(this.frame + 1) & 1]);
      this.copyMat.uniforms.tSrc.value = null;
      r.setRenderTarget(prev);
    } else { this.reset = true; this.taaValid = false; }
    carry?.dispose();
  }

  dispose() {
    for (const t of [...this.mips, ...this.ups, ...this.rays, ...this.extra, this.ldr, this.glassRT]) t?.dispose();
    this.mips = []; this.ups = []; this.rays = []; this.extra = [];
    this.ldr = this.glassRT = this.sceneRT = this.aoRT = this.taa = this.mbRT = this.dofRT = this.tileRT = this.focus = this.streak = null;
    this.glassScene = this.glassMesh = this.glassFor = this.boxFor = null;
    for (const m of [this.downFirst, this.down, this.up, this.raysMat, this.streakMat, this.aoMat, this.sceneMat, this.taaMat, this.copyMat, this.mbMat, this.focusMat, this.tileMat, this.dofMat, this.finalMat, this.glassMat, this.debugMat, this.outMat]) m?.dispose();
    this.black?.dispose(); this.white?.dispose(); this.dirt?.dispose();
    this.quad?.dispose?.();
  }

  /** Forget temporal history (after a teleport). A camera jump of more than 400 m does this by itself. */
  resetHistory() { this.reset = true; }

  /**
   * Temporal anti-aliasing needs each frame drawn a fraction of a pixel off the last.
   * Call jitter() just before the scene is rendered and unjitter() straight after, so
   * every later pass (clouds, reprojection) sees the camera as it really is.
   */
  jitter(camera) {
    const amt = Math.min(this.fx.taa ?? 1, 1);
    this.jitterPx.set(0, 0);
    if (!TIERS[this.tier].taa || !(amt > 0) || !this.w) return;
    const i = (this.frame % 8) + 1, e = camera.projectionMatrix.elements;
    this.saveP.copy(camera.projectionMatrix); this.savePI.copy(camera.projectionMatrixInverse);
    const jx = (halton(i, 2) - 0.5) * amt, jy = (halton(i, 3) - 0.5) * amt;          // pixels
    e[8] += 2 * jx / this.w; e[9] += 2 * jy / this.h; this.jitterPx.set(jx, jy);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    this.jit = true;
  }

  unjitter(camera) {
    if (!this.jit) return;
    camera.projectionMatrix.copy(this.saveP); camera.projectionMatrixInverse.copy(this.savePI);
    this.jit = false;
  }

  /** The aircraft's bounding box in its own coordinates: whatever lies inside moves with it. */
  measure(sub) {
    sub.updateWorldMatrix(true, true);
    const inv = new THREE.Matrix4().copy(sub.matrixWorld).invert(), b = new THREE.Box3(), m = new THREE.Matrix4();
    this.box.makeEmpty();
    sub.traverse((o) => {
      if (!o.isMesh || !o.geometry || o.material?.transparent) return;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      this.box.union(b.copy(o.geometry.boundingBox).applyMatrix4(m.multiplyMatrices(inv, o.matrixWorld)));
    });
    // A little slack for moving parts, and keep the ground under the wheels out of it.
    if (!this.box.isEmpty()) { this.box.expandByScalar(0.06); this.box.min.y += 0.2; }
    this.boxFor = sub; this.prevSub.copy(sub.matrixWorld);
  }

  /**
   * hdr: linear HDR color with the open-sky mask in alpha. target null = screen.
   * opts.depth  the scene's depth texture; without it only the flat passes run
   * opts.scene  the scene color before clouds; its alpha marks open water (0.25) against everything else (1)
   * opts.cloud  the cloud layer (alpha = how much of the scene shows through it), so
   *             occlusion and reflections fade behind cloud and TAA leaves cloud to its own history
   */
  render(hdr, camera, target = null, opts = {}) {
    const r = this.renderer, q = this.quad, fx = this.fx, T = TIERS[this.tier], w = this.w, h = this.h;
    const time = fx.time || 0, dt = Math.min(Math.max(time - this.lastTime, 0), 0.1);
    this.lastTime = time;
    const pos = vPos.setFromMatrixPosition(camera.matrixWorld);
    const pe = camera.projectionMatrix.elements, tanX = 1 / pe[0], tanY = 1 / pe[5];
    mV.copy(camera.matrixWorldInverse).setPosition(0, 0, 0);
    mVP.multiplyMatrices(camera.projectionMatrix, mV);
    const reset = this.reset || pos.distanceTo(this.prevPos) > 400;
    const cockpit = fx.cockpit || 0, spd = fx.airspeed || 0, precip = (fx.rain || 0) + (fx.snow || 0);      // (rain and snow mix over a couple of degrees: main.js)
    const sub = fx.subject?.isObject3D ? fx.subject : null;
    const cloud = opts.cloud || this.white;
    const deep = !!(T.deep && opts.depth && this.sceneRT);
    const fu = this.finalMat.uniforms;
    let color = hdr, dofOn = false;
    perf.frame();
    try {
    // Glass: wetness builds quickly and dries slowly, whichever view is up. Only the cockpit shows it:
    // the glazing is drawn from the pilot's eye so the final pass knows where on the glass each pixel is.
    const wetTarget = (fx.rain || 0) + (fx.snow || 0) * 0.3;
    this.wet += (wetTarget - this.wet) * Math.min(1, dt * (wetTarget > this.wet ? 1.2 : 0.25));
    const glass = fx.glass?.isMesh && fx.glass.material?.alphaMap ? fx.glass : null;
    const glassOn = !!(glass && cockpit > 0.5 && opts.depth && (this.wet > 0.004 || (fx.ice || 0) > 0.01));
    if (glassOn) {
      perf.begin('glass');
      if (!this.glassRT) this.glassRT = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, count: 2, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      if (this.glassFor !== glass) {
        if (!this.glassScene) {
          this.glassScene = new THREE.Scene();
          this.glassScene.matrixAutoUpdate = false;
          this.glassScene.matrixWorldAutoUpdate = false;
        }
        if (this.glassMesh) this.glassScene.remove(this.glassMesh);
        this.glassMesh = new THREE.Mesh(glass.geometry, this.glassMat);
        this.glassMesh.matrixAutoUpdate = false; this.glassMesh.matrixWorldAutoUpdate = false; this.glassMesh.frustumCulled = false;
        this.glassScene.add(this.glassMesh);
        this.glassFor = glass;
      }
      this.glassMesh.matrixWorld.copy(glass.matrixWorld);
      this.glassMat.uniforms.tMask.value = glass.material.alphaMap;
      const alpha = r.getClearAlpha(); r.getClearColor(cTmp); r.setClearColor(0x000000, 0);
      r.setRenderTarget(this.glassRT); r.render(this.glassScene, camera);
      r.setClearColor(cTmp, alpha);
    }
    this.uFrame.value = T.taa && (fx.taa ?? 1) > 0 ? this.frame % 64 : 0;       // sampling patterns only move when something averages them

    if (deep) {
      this.uDepth.value = opts.depth;
      this.uProj.value.set(camera.near, camera.far, tanX, tanY);
      const aoOn = T.ao[0] > 0 && (fx.ao ?? 1) > 0;
      if (aoOn) { perf.begin('ao'); q.draw(r, this.aoMat, this.aoRT); }

      // Scene pass: occlusion, water reflections, exhaust heat; also writes motion and distance.
      perf.begin('scene fx');
      const su = this.sceneMat.uniforms;
      su.tHdr.value = hdr; su.tScene.value = opts.scene || this.white; su.tAO.value = this.aoRT.texture; su.tCloud.value = cloud;
      su.uCamRot.value.setFromMatrix4(camera.matrixWorld); su.uCamRotInv.value.copy(su.uCamRot.value).transpose();
      su.uPrevVP.value.copy(reset ? mVP : this.prevVP);
      su.uCamDelta.value.copy(pos).sub(reset ? pos : this.prevPos);
      su.uCamPos.value.copy(pos);
      su.uRough.value = T.taa && (fx.taa ?? 1) > 0 ? 1 : 0;      // random facets need the temporal filter to average them
      su.uAO.value = aoOn ? fx.ao ?? 1 : 0; su.uSSR.value = opts.scene ? fx.ssr ?? 1 : 0;
      let heat = 0;
      if (sub) {
        if (this.boxFor !== sub) this.measure(sub);
        mInv.copy(sub.matrixWorld).invert();
        su.uSubInvRot.value.setFromMatrix4(mInv); su.uSubInvOff.value.copy(pos).applyMatrix4(mInv);
        mD.multiplyMatrices(reset ? sub.matrixWorld : this.prevSub, mInv);
        su.uSubDRot.value.setFromMatrix4(mD); su.uSubDOff.value.copy(pos).applyMatrix4(mD).sub(reset ? pos : this.prevPos);
        su.uBoxMin.value.copy(this.box.min); su.uBoxMax.value.copy(this.box.max);
        this.prevSub.copy(sub.matrixWorld);
        // The plume leaves each stack and trails back along the fuselage, widening as it cools.
        heat = (fx.heat ?? 1) * (1 - 0.65 * smoothstep(spd, 15, 55));
        const ex = fx.exhaust || EXHAUST;
        for (let i = 0; i < 2; i++) {
          const A = su.uHeatA.array[i], B = su.uHeatB.array[i], e = ex[i];
          A.w = 0;
          if (!e || !(heat > 0)) continue;
          vA.set(e[0], e[1], e[2]).applyMatrix4(sub.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
          // (an entry may carry its plume's length and how many times wider than a piston's stack it is: a jet's nozzle)
          const len = e[3] || 3.4, wide = e[4] || 1;
          vB.set(e[0] * (e[3] ? 1 : 1.15), e[1] + (e[3] ? 0 : 0.12), e[2] + len).applyMatrix4(sub.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
          if (-vA.z < camera.near + 0.3 || -vB.z < camera.near + 0.3) continue;
          // Top-left screenUV: ndcY (+1 up) maps to 0.5 - ndcY * 0.5.
          A.set(vA.x / (-vA.z * tanX) * 0.5 + 0.5, 0.5 - vA.y / (-vA.z * tanY) * 0.5, -vA.z, 0.2 * wide / (-vA.z * 2 * tanY));
          B.set(vB.x / (-vB.z * tanX) * 0.5 + 0.5, 0.5 - vB.y / (-vB.z * tanY) * 0.5, -vB.z, 0.55 * wide / (-vB.z * 2 * tanY));
        }
      } else { su.uBoxMin.value.set(1, 1, 1); su.uBoxMax.value.set(-1, -1, -1); }
      su.uHeat.value = heat; su.uRigid.value = sub ? 0 : cockpit > 0.5 ? 4 : 38;
      q.draw(r, this.sceneMat, this.sceneRT);
      color = this.sceneRT.textures[0];
      const vel = this.sceneRT.textures[1];

      // Temporal anti-aliasing.
      const taa = Math.min(fx.taa ?? 1, 1);
      if (T.taa && taa > 0) {
        perf.begin('taa');
        const cur = this.taa[this.frame & 1], prev = this.taa[(this.frame + 1) & 1], tu = this.taaMat.uniforms;
        tu.tCur.value = color; tu.tVel.value = vel; tu.tHist.value = prev.texture; tu.tCloud.value = cloud;
        tu.uBlend.value = clamp(lerp(1, 0.1, taa) + 0.08 * precip, 0.05, 1); tu.uPrecip.value = clamp(precip * 3, 0, 1);
        tu.uReset.value = reset || !this.taaValid ? 1 : 0; tu.uJitter.value.copy(this.jitterPx); tu.uSubject.value = cockpit > 0.5 ? 1 : 0;
        q.draw(r, this.taaMat, cur);
        color = cur.texture; this.taaValid = true;
      } else this.taaValid = false;

      // Motion blur: how far things moved while the shutter was open. Not run at all when the longest streak the
      // camera's own motion can draw is under half a pixel (parked, paused, or high above everything).
      const shutter = (fx.motionBlur ?? 1) / 100, scale = dt > 1e-4 ? Math.min(shutter / dt, 4) : 0;
      const fpx = (h * 0.5) / tanY, wide = 1 + tanX * tanX + tanY * tanY;
      qA.setFromRotationMatrix(camera.matrixWorld);
      const streak = scale * fpx * wide * (reset ? 0 : qA.angleTo(this.prevQuat) + pos.distanceTo(this.prevPos) / Math.max(fx.clearance ?? 20, 1));
      this.prevQuat.copy(qA);
      this.mbRan = false;
      if (T.mb && scale > 0 && !reset && streak >= 1.2) {
        perf.begin('motion blur');
        this.mbRan = true;
        const mu = this.mbMat.uniforms;
        mu.tSrc.value = color; mu.tVel.value = vel; mu.uScale.value = scale; mu.uMaxPx.value = 0.035 * h;
        q.draw(r, this.mbMat, this.mbRT);
        color = this.mbRT.texture;
      }

      // Depth of field from a real lens: 24 mm of sensor height behind this field of view, f/4 by
      // day opening to f/2 at night. Outside the cockpit nothing is close enough to matter, so skip it.
      const fl = 0.012 / tanY, coc = (fl * fl) / (4 - 2 * ENV.uNight.value) / 0.024 * h * 0.5 * (fx.dof ?? 1);
      const nearest = sub ? Math.max(pos.distanceTo(vA.setFromMatrixPosition(sub.matrixWorld)) - 6, 3) : 12;
      dofOn = T.dof > 0 && cockpit < 0.5 && coc / nearest > 0.9;
      if (dofOn) {
        perf.begin('dof');
        const fc = this.focus[this.frame & 1], fp = this.focus[(this.frame + 1) & 1];
        this.uCoc.value = coc; this.uMaxCoc.value = T.maxCoc * h / 1080;
        const fo = this.focusMat.uniforms;
        fo.tVel.value = vel; fo.tPrev.value = fp.texture; fo.uRate.value = this.dofValid && !reset ? Math.max(1 - Math.exp(-dt * 5), 0.03) : 1;
        q.draw(r, this.focusMat, fc);
        const tl = this.tileMat.uniforms; tl.tVel.value = vel; tl.tFocus.value = fc.texture;
        q.draw(r, this.tileMat, this.tileRT);
        const du = this.dofMat.uniforms; du.tSrc.value = color; du.tVel.value = vel; du.tTile.value = this.tileRT.texture; du.tFocus.value = fc.texture;
        q.draw(r, this.dofMat, this.dofRT);
      }
      this.dofValid = dofOn;
    }
    fu.tDof.value = dofOn ? this.dofRT.texture : this.black;
    fu.tVel.value = deep ? this.sceneRT.textures[1] : this.black;

    // Bloom: walk down the mip chain, then back up blending each level in (skip when every consumer is off).
    const exposure = Math.max(fx.exposure ?? 0.64, 1e-4), streak = (fx.streak ?? 1) * 0.3;
    const streakOn = deep && T.streak && streak > 0;
    const bloomNeed = (fx.bloom ?? 0.07) > 0 || (fx.mist ?? 1) > 0 || (fx.dirt ?? 1) > 0 || (fx.halation ?? 1) > 0 || (fx.clarity ?? 1) > 0 || (fx.glare ?? 1) > 0 || streakOn || glassOn;
    let low = null;
    if (bloomNeed) {
      perf.begin('bloom');
      let src = color, sw = w, sh = h;
      for (let i = 0; i < this.mips.length; i++) {
        const m = i === 0 ? this.downFirst : this.down;
        m.uniforms.tSrc.value = src; m.uniforms.uTexel.value.set(1 / sw, 1 / sh);
        q.draw(r, m, this.mips[i]);
        src = this.mips[i].texture; sw = this.mips[i].width; sh = this.mips[i].height;
      }
      low = this.mips[this.mips.length - 1];
      for (let i = this.ups.length - 1; i >= 0; i--) {
        const u = this.up.uniforms;
        u.tLow.value = low.texture; u.tHigh.value = this.mips[i].texture; u.uTexel.value.set(1 / low.width, 1 / low.height);
        u.uMix.value = i === 0 ? 0.72 : 0.62;
        q.draw(r, this.up, this.ups[i]);
        low = this.ups[i];
      }
    }

    // Anamorphic streak: the very brightest light, smeared sideways twice.
    if (streakOn) {
      perf.begin('streak, rays');
      const st = this.streakMat.uniforms, sx = 1 / this.streak[0].width;
      st.tSrc.value = this.mips[2].texture; st.uStep.value.set(sx * 1.5, 0); st.uThreshold.value = 2.2 / exposure; q.draw(r, this.streakMat, this.streak[0]);
      st.tSrc.value = this.streak[0].texture; st.uStep.value.set(sx * 6, 0); st.uThreshold.value = 0; q.draw(r, this.streakMat, this.streak[1]);
    }

    // Where is the sun on screen, and is it in front of us?
    vA.copy(ENV.uSunDir.value).applyMatrix4(mV);                         // view-space direction
    let sunOn = 0, rayGain = 0;
    const fogD = ENV.uFogDensity.value;
    if (vA.z < -0.02) {
      const nx = (vA.x * pe[0]) / -vA.z, ny = (vA.y * pe[5]) / -vA.z;
      // Top-left screenUV: ndcY (+1 up) maps to 0.5 - ny * 0.5.
      this.uSun.value.set(nx * 0.5 + 0.5, 0.5 - ny * 0.5);
      const off = Math.max(Math.abs(nx), Math.abs(ny));
      sunOn = 1 - smoothstep(off, 1.0, 1.5);
      // Shafts need haze to show up in: more in murk, and when the sun is low and the light path long.
      const lum = ENV.uSunCol.value.r * 0.3 + ENV.uSunCol.value.g * 0.5 + ENV.uSunCol.value.b * 0.2;
      const haze = clamp(fogD / 0.00012, 0.3, 1.8), lowSun = 1 + 0.3 * (1 - smoothstep(ENV.uSunDir.value.y, 0.05, 0.45));
      rayGain = (1 - smoothstep(off, 1.1, 2.2)) * haze * lowSun * 0.44 * Math.min(lum, 1.5) * (fx.rays ?? 1);
    }
    if (rayGain > 0.015) {
      if (!streakOn) perf.begin('streak, rays');
      const ru = this.raysMat.uniforms;
      ru.tSrc.value = color; ru.uSpan.value = 0.9; ru.uFirst.value = 1; q.draw(r, this.raysMat, this.rays[0]);
      ru.tSrc.value = this.rays[0].texture; ru.uSpan.value = 0.9 / T.raySteps; ru.uFirst.value = 0; q.draw(r, this.raysMat, this.rays[1]);
    } else rayGain = 0;

    const nm = this.mips.length;
    fu.tHdr.value = color; fu.tBloom.value = low ? low.texture : this.black; fu.tWide.value = low ? this.ups[Math.min(2, this.ups.length - 1)].texture : this.black;
    fu.tBlur.value = low ? this.mips[1].texture : color; fu.tDrop.value = low ? this.mips[Math.min(3, nm - 1)].texture : color; fu.tAvg.value = low ? this.mips[nm - 1].texture : this.black;
    fu.tRays.value = this.rays[1].texture; fu.tStreak.value = streakOn ? this.streak[1].texture : this.black;
    fu.uSunOn.value = sunOn; fu.uRayGain.value = rayGain; fu.uFlare.value = fx.flare ?? 1; fu.uGlare.value = fx.glare ?? 1;
    fu.uTime.value = time; fu.uExposure.value = exposure; fu.uBloom.value = fx.bloom ?? 0.07;
    // Mist halos: murk and falling water widen every light.
    fu.uGlow.value = clamp((0.12 * smoothstep(fogD, 1e-4, 2.5e-3) + 0.1 * this.wet + 0.05 * (fx.snow || 0)) * (fx.mist ?? 1), 0, 0.6);
    fu.tCloud.value = cloud; fu.uMurk.value = 0.45 * (fx.mist ?? 1);
    fu.uFlash.value = Math.max(fx.flash || 0, this.flashExtra);
    fu.uGlassOn.value = glassOn ? 1 : 0; fu.uAir.value = spd; fu.uNF.value.set(camera.near, camera.far);
    fu.tGlass.value = glassOn ? this.glassRT.textures[0] : this.black; fu.tGlassD.value = glassOn ? this.glassRT.textures[1] : this.black;
    fu.tDepth.value = glassOn ? opts.depth : null;
    fu.uWet.value = this.wet; fu.uMist.value = this.wet * 0.22; fu.uIce.value = fx.ice || 0;
    // Barrel distortion and color fringes belong to a camera lens. From the pilot's seat they would only soften
    // and fringe the panel (every pixel resampled off-center), so the cockpit view has neither.
    const lens = cockpit > 0.5 ? 0 : 1;
    fu.uVignette.value = 0.32 * (fx.vignette ?? 1); fu.uChroma.value = 0.005 * (fx.chroma ?? 1) * lens; fu.uDistort.value = 0.022 * (fx.distort ?? 1) * lens;
    fu.uDofOn.value = dofOn ? 1 : 0; fu.uDeep.value = deep ? 1 : 0;
    fu.uDirt.value = 0.6 * (fx.dirt ?? 1); fu.uStreak.value = streak; fu.uHalation.value = 0.1 * (fx.halation ?? 1);
    fu.uClarity.value = 0.14 * (fx.clarity ?? 1); fu.uGrade.value = fx.grade ?? 1;
    // White balance: lean a third of the way toward neutralizing the light that is falling on the scene.
    const sc = ENV.uSunCol.value, sk = ENV.uAmbSky.value;
    const ls = Math.max(lumRGB(sc), 1e-5), lk = Math.max(lumRGB(sk), 1e-5), s = 0.3 * (fx.wb ?? 1);
    const wb = fu.uWB.value.set(1, 1, 1);
    if (s > 0) {
      wb.set(Math.pow(Math.max(0.5 * (sc.r / ls + sk.r / lk), 0.05), -s), Math.pow(Math.max(0.5 * (sc.g / ls + sk.g / lk), 0.05), -s), Math.pow(Math.max(0.5 * (sc.b / ls + sk.b / lk), 0.05), -s));
      wb.multiplyScalar(1 / (wb.x * 0.2126 + wb.y * 0.7152 + wb.z * 0.0722));
    }
    // The tone curve works in a gamut pulled a little toward gray, and is pushed back out afterward.
    const k = 0.24 * clamp(fx.filmic ?? 1, 0, 2), a = 1 - k + k / 3, b = k / 3;
    fu.uInset.value.set(a, b, b, b, a, b, b, b, a); fu.uOutset.value.copy(fu.uInset.value).invert();
    perf.begin('final');
    q.draw(r, this.finalMat, this.ldr);

    const xu = this.outMat.uniforms;
    xu.tSrc.value = this.ldr.texture; xu.uTime.value = time;
    // kept fine: heavier grain reads as a mesh on dark cloud
    xu.uGrain.value = 0.012 * (fx.grain ?? 1) * (1 + 0.8 * ENV.uNight.value);
    xu.uSharp.value = 0.14 * (fx.sharpen ?? 1);
    xu.uFxaa.value = deep && T.taa && (fx.taa ?? 1) > 0 ? 0 : 1;      // edges come out of the temporal filter already smooth
    perf.begin('out');
    q.draw(r, this.outMat, target);
    } finally { perf.end(); }
    if (this.debug && deep) {
      const view = {
        ao: [this.aoRT.texture, 1, 1, 1, 2], vel: [this.sceneRT.textures[1], 40, 40, 1],
        dof: [this.dofRT.texture, 1, 1, 1], tile: [this.tileRT.texture, 0.1, 0.1, 0.1], rays: [this.rays[1].texture, 1, 1, 1], streak: [this.streak[1].texture, 1, 1, 1],
      }[this.debug];
      if (view) { this.debugMat.uniforms.tSrc.value = view[0]; this.debugMat.uniforms.uScale.value.set(view[1], view[2], view[3], view[4] || 1); q.draw(r, this.debugMat, target); }
    }

    this.prevVP.copy(mVP); this.prevPos.copy(pos);
    this.reset = false; this.frame++;
  }
}
