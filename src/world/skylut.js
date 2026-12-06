// The atmosphere's lookup tables, after Sébastien Hillaire, "A Scalable and Production Ready Sky and
// Atmosphere Rendering Technique" (Computer Graphics Forum 39(4), 2020), fitted to this engine:
//
//   transmittance   256 x 64    light surviving from a height, along a direction, to the top of the air
//   multiple        64 x 32     light scattered more than once, as an even glow, by sun height and height
//   sky view        256 x 128   the sky as seen from the camera's height, all around the compass
//   aerial          64 x 32 x 32  the color haze adds in front of things, by direction and distance
//   probe           32 x 16     the sky view again, small, read back for the CPU (ambient light, exposure)
//
// Differences from the paper are listed in atmosphere.js. Lengths in these shaders are kilometers.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { FullscreenQuad, fsMaterial } from '../render/fullscreen.js';
import { uVal, uTex, isWebGPU } from '../render/tsl.js';

export const LUT_SIZES = {
  low: { sky: [128, 64], ap: [32, 16, 16], steps: 24 },
  med: { sky: [192, 96], ap: [48, 24, 24], steps: 32 },
  high: { sky: [256, 128], ap: [64, 32, 32], steps: 40 },
};
export const PROBE_W = 32, PROBE_H = 16;
export const AP_NEAR = 50, AP_FAR = 400000;        // meters: the first and last slice of the aerial table
export const SKY_HORIZON_V = 0.3;                  // where the horizon sits in the sky view table

const PI = 3.14159265359;
const RG = 6360.0, RT = 6460.0;                    // ground and top of the atmosphere, km
const H_TOP = Math.sqrt(RT * RT - RG * RG);
const GROUND_ALBEDO = 0.2;
const BETA_R = TSL.vec3(5.802e-3, 13.558e-3, 33.1e-3);     // Rayleigh scattering at sea level, 1/km
const BETA_O = TSL.vec3(1.70e-3, 1.85e-3, 0.085e-3);       // ozone absorption at the middle of its layer, 1/km

const rayTop = (r, mu) => r.negate().mul(mu).add(TSL.sqrt(TSL.max(r.mul(r).mul(mu.mul(mu).sub(1.0)).add(RT * RT), 0.0)));

const rayGround = (r, mu) => {
  const disk = r.mul(r).mul(mu.mul(mu).sub(1.0)).add(RG * RG);
  return TSL.select(
    mu.lessThan(0.0).and(disk.greaterThanEqual(0.0)),
    r.negate().mul(mu).sub(TSL.sqrt(TSL.max(disk, 0.0))),
    TSL.float(-1.0),
  );
};

const mediumAt = (h, uAer) => {
  const extM = uAer.x.mul(TSL.exp(h.negate().div(uAer.y)));
  const scatR = BETA_R.mul(TSL.exp(h.negate().div(8.0)));
  const scatM = extM.mul(uAer.z);
  const ext = scatR.add(extM).add(BETA_O.mul(TSL.max(0.0, TSL.float(1.0).sub(TSL.abs(h.sub(25.0)).div(15.0)))));
  return { scatR, scatM, ext };
};

const phaseR = (c) => TSL.float(0.0596831).mul(c.mul(c).add(1.0));

const phaseM = (c, g) => {
  const g2 = g.mul(g);
  return TSL.float(0.1193662).mul(TSL.float(1.0).sub(g2)).mul(c.mul(c).add(1.0))
    .div(g2.add(2.0).mul(TSL.pow(TSL.max(g2.add(1.0).sub(g.mul(2.0).mul(c)), 1e-4), 1.5)));
};

// (1 - exp(-x)) / x without losing the small end.
const segment = (x) => TSL.mix(
  TSL.vec3(1.0).sub(x.mul(0.5)),
  TSL.vec3(1.0).sub(TSL.exp(x.negate())).div(TSL.max(x, TSL.vec3(1e-6))),
  TSL.step(TSL.vec3(1e-3), x),
);

// Bruneton's mapping for the transmittance table: u is distance to the top between min and max
// for the height, v is height as distance to the horizon. Texel centers carry the end values.
const transToTop = (tTrans, r, mu) => {
  const rho = TSL.sqrt(TSL.max(r.mul(r).sub(RG * RG), 0.0));
  const d = rayTop(r, mu);
  const dmin = TSL.float(RT).sub(r);
  const dmax = rho.add(H_TOP);
  const uv = TSL.vec2(d.sub(dmin).div(TSL.max(dmax.sub(dmin), 1e-6)), rho.div(H_TOP));
  const tuv = TSL.clamp(uv, 0.0, 1.0).mul(TSL.vec2(255.0, 63.0)).add(0.5).div(TSL.vec2(256.0, 64.0));
  return tTrans.sample(tuv).level(0).rgb;
};

// Sunlight reaching a point: nothing once the ground is in the way (softened over the sun's own width).
const sunLight = (tTrans, r, mu) => {
  const muH = TSL.sqrt(TSL.max(TSL.float(1.0).sub(TSL.float(RG * RG).div(r.mul(r))), 0.0)).negate();
  return transToTop(tTrans, r, TSL.max(mu, muH)).mul(TSL.smoothstep(-0.006, 0.004, mu.sub(muH)));
};

const multiScat = (tMulti, r, mu) => {
  const uv = TSL.vec2(TSL.float(0.5).add(TSL.sign(mu).mul(TSL.sqrt(TSL.abs(mu))).mul(0.5)), r.sub(RG).div(RT - RG));
  const muv = TSL.clamp(uv, 0.0, 1.0).mul(TSL.vec2(63.0, 31.0)).add(0.5).div(TSL.vec2(64.0, 32.0));
  return tMulti.sample(muv).level(0).rgb;
};

function makeTransNode(uAer) {
  return TSL.Fn(() => {
    const uv = TSL.clamp(TSL.screenUV.mul(TSL.vec2(256.0, 64.0)).sub(0.5).div(TSL.vec2(255.0, 63.0)), 0.0, 1.0);
    const rho = uv.y.mul(H_TOP);
    const r = TSL.sqrt(rho.mul(rho).add(RG * RG));
    const dmin = TSL.float(RT).sub(r);
    const dmax = rho.add(H_TOP);
    const d = dmin.add(uv.x.mul(dmax.sub(dmin)));
    const muCalc = TSL.clamp(TSL.float(H_TOP * H_TOP).sub(rho.mul(rho)).sub(d.mul(d)).div(TSL.max(r.mul(d).mul(2.0), 1e-6)), -1.0, 1.0);
    const mu = TSL.select(d.lessThan(1e-5), TSL.float(1.0), muCalc);
    const tMax = rayTop(r, mu);
    const tau = TSL.vec3(0.0).toVar();
    TSL.Loop({ start: TSL.int(0), end: TSL.int(40), type: 'int' }, ({ i }) => {
      const t = tMax.mul(TSL.float(i).add(0.5)).div(40.0);
      const h = TSL.max(TSL.sqrt(r.mul(r).add(t.mul(t)).add(r.mul(t).mul(mu).mul(2.0))).sub(RG), 0.0);
      const { ext } = mediumAt(h, uAer);
      tau.addAssign(ext);
    });
    return TSL.vec4(TSL.exp(tau.negate().mul(tMax).div(40.0)), 1.0);
  })();
}

function makeMultiNode(uAer, tTrans) {
  return TSL.Fn(() => {
    const uv = TSL.clamp(TSL.screenUV.mul(TSL.vec2(64.0, 32.0)).sub(0.5).div(TSL.vec2(63.0, 31.0)), 0.0, 1.0);
    const eS = uv.x.mul(2.0).sub(1.0);
    const muS = TSL.sign(eS).mul(eS).mul(eS);
    const r = TSL.float(RG + 0.01).add(uv.y.mul(RT - RG - 0.02));
    const sun = TSL.vec3(TSL.sqrt(TSL.max(TSL.float(1.0).sub(muS.mul(muS)), 0.0)), muS, 0.0);
    const Lsum = TSL.vec3(0.0).toVar();
    const Fsum = TSL.vec3(0.0).toVar();
    TSL.Loop({ start: TSL.int(0), end: TSL.int(8), type: 'int' }, ({ i: ia }) => {
      const a = TSL.float(ia).add(0.5).mul(6.2831853 / 8.0);
      const ca = TSL.cos(a), sa = TSL.sin(a);
      TSL.Loop({ start: TSL.int(0), end: TSL.int(8), type: 'int' }, ({ i: ib }) => {
        const cy = TSL.float(1.0).sub(TSL.float(ib).add(0.5).mul(2.0 / 8.0));
        const sy = TSL.sqrt(TSL.max(TSL.float(1.0).sub(cy.mul(cy)), 0.0));
        const dir = TSL.vec3(sy.mul(ca), cy, sy.mul(sa));
        const tG = rayGround(r, dir.y);
        const tMax = TSL.select(tG.greaterThan(0.0), tG, rayTop(r, dir.y));
        const T = TSL.vec3(1.0).toVar();
        const L = TSL.vec3(0.0).toVar();
        const F = TSL.vec3(0.0).toVar();
        const dt = tMax.div(20.0);
        const cs = TSL.dot(dir, sun);
        TSL.Loop({ start: TSL.int(0), end: TSL.int(20), type: 'int' }, ({ i: k }) => {
          const t = TSL.float(k).add(0.3).mul(dt);
          const ri = TSL.sqrt(r.mul(r).add(t.mul(t)).add(r.mul(t).mul(dir.y).mul(2.0)));
          const { scatR, scatM, ext } = mediumAt(TSL.max(ri.sub(RG), 0.0), uAer);
          const sc = scatR.add(scatM);
          const w = T.mul(segment(ext.mul(dt))).mul(dt);
          L.addAssign(w.mul(sc).mul(sunLight(tTrans, ri, r.mul(muS).add(t.mul(cs)).div(ri))).mul(0.0795775));
          F.addAssign(w.mul(sc));
          T.mulAssign(TSL.exp(ext.negate().mul(dt)));
        });
        TSL.If(tG.greaterThan(0.0), () => {
          const nl = TSL.max(r.mul(muS).add(tG.mul(cs)).div(RG), 0.0);
          L.addAssign(T.mul(transToTop(tTrans, TSL.float(RG), nl)).mul(nl).mul(GROUND_ALBEDO / PI));
        });
        Lsum.addAssign(L);
        Fsum.addAssign(F);
      });
    });
    // Second-order light, and every order after it as a geometric series.
    return TSL.vec4(Lsum.div(64.0).div(TSL.vec3(1.0).sub(Fsum.div(64.0))), 1.0);
  })();
}

function makeSkyNode(u, tTrans, tMulti) {
  return TSL.Fn(() => {
    const vUv = TSL.screenUV;
    const r0 = u.uCam.x, sd = u.uCam.y;
    const az = vUv.x.sub(0.5).mul(6.2831853);
    const q = vUv.y.sub(SKY_HORIZON_V);
    const sUp = q.mul(q).div((1 - SKY_HORIZON_V) ** 2).mul(sd.add(1.0));
    const sDn = q.mul(q).negate().div(SKY_HORIZON_V ** 2).mul(TSL.float(1.0).sub(sd));
    const s = TSL.select(q.greaterThanEqual(0.0), sUp, sDn);
    const y = TSL.clamp(s.sub(sd), -1.0, 1.0);
    const hz = TSL.sqrt(TSL.max(TSL.float(1.0).sub(y.mul(y)), 0.0));
    const dir = TSL.vec3(TSL.sin(az).mul(hz), y, TSL.cos(az).mul(hz));
    const tG = rayGround(r0, y);
    const tMax = TSL.select(tG.greaterThan(0.0), tG, rayTop(r0, y));
    const cS = TSL.dot(dir, u.uSun), cM = TSL.dot(dir, u.uMoon), g = u.uAer.w;
    const pRs = phaseR(cS), pMs = phaseM(cS, g), pRm = phaseR(cM), pMm = phaseM(cM, g);
    const hasSun = u.uSunE.y.greaterThan(0.0);
    const hasMoon = u.uMoonE.y.greaterThan(0.0);
    const L = TSL.vec3(0.0).toVar();
    const T = TSL.vec3(1.0).toVar();
    const N = TSL.int(u.uCam.z);
    const Nf = TSL.max(TSL.float(N), 1.0);
    TSL.Loop({ start: TSL.int(0), end: TSL.int(64), type: 'int' }, ({ i }) => {
      TSL.If(i.greaterThanEqual(N), () => { TSL.Break(); });
      // Steps lengthen with distance: the near air matters by day, the far high air at twilight.
      const a = TSL.float(i).div(Nf), b = TSL.float(i.add(1)).div(Nf);
      const t0 = tMax.mul(a).mul(a), t1 = tMax.mul(b).mul(b);
      const dt = t1.sub(t0), t = t0.add(dt.mul(0.4));
      const ri = TSL.sqrt(r0.mul(r0).add(t.mul(t)).add(r0.mul(t).mul(y).mul(2.0)));
      const { scatR, scatM, ext } = mediumAt(TSL.max(ri.sub(RG), 0.0), u.uAer);
      const S = TSL.vec3(0.0).toVar();
      TSL.If(hasSun, () => {
        const mu = r0.mul(u.uSun.y).add(t.mul(cS)).div(ri);
        S.addAssign(u.uSunE.mul(
          sunLight(tTrans, ri, mu).mul(scatR.mul(pRs).add(scatM.mul(pMs)))
            .add(multiScat(tMulti, ri, mu).mul(scatR.add(scatM))),
        ));
      });
      TSL.If(hasMoon, () => {
        const mu = r0.mul(u.uMoon.y).add(t.mul(cM)).div(ri);
        S.addAssign(u.uMoonE.mul(
          sunLight(tTrans, ri, mu).mul(scatR.mul(pRm).add(scatM.mul(pMm)))
            .add(multiScat(tMulti, ri, mu).mul(scatR.add(scatM))),
        ));
      });
      L.addAssign(T.mul(S).mul(segment(ext.mul(dt))).mul(dt));
      T.mulAssign(TSL.exp(ext.negate().mul(dt)));
    });
    TSL.If(tG.greaterThan(0.0), () => {
      const nS = r0.mul(u.uSun.y).add(tG.mul(cS)).div(RG);
      const nM = r0.mul(u.uMoon.y).add(tG.mul(cM)).div(RG);
      const nSc = TSL.max(nS, 0.0), nMc = TSL.max(nM, 0.0);
      const E = u.uSunE.mul(transToTop(tTrans, TSL.float(RG), nSc).mul(nSc).add(multiScat(tMulti, TSL.float(RG), nS).mul(PI)))
        .add(u.uMoonE.mul(transToTop(tTrans, TSL.float(RG), nMc).mul(nMc).add(multiScat(tMulti, TSL.float(RG), nM).mul(PI))));
      L.addAssign(T.mul(E).mul(GROUND_ALBEDO / PI));
    }).Else(() => {
      // Airglow and the unresolved stars: a thin layer at 90 km, brighter toward the horizon.
      const k = r0.div(RG + 90.0);
      L.addAssign(T.mul(u.uGlow).div(TSL.sqrt(TSL.max(TSL.float(1.0).sub(k.mul(k).mul(TSL.float(1.0).sub(y.mul(y)))), 0.02))));
    });
    return TSL.vec4(L, 1.0);
  })();
}

// What the sky view holds for a direction (the same mapping as skyRadiance in atmosphere.js).
function makeProbeNode(tSky, uDip) {
  return TSL.Fn(() => {
    const vUv = TSL.screenUV;
    const y = vUv.y.mul(vUv.y);
    const s = y.add(uDip);
    const v = TSL.float(SKY_HORIZON_V).add(TSL.float(1 - SKY_HORIZON_V).mul(TSL.sqrt(TSL.max(s, 0.0).div(uDip.add(1.0)))));
    return TSL.vec4(tSky.sample(TSL.vec2(vUv.x, v)).level(0).rgb, 1.0);
  })();
}

// The aerial table: for each direction and distance, the mean color of the light the air between adds,
// weighted as it reaches the eye: (light scattered in) / (1 - transmittance).
function makeAPNode(u, tTrans, tMulti) {
  return TSL.Fn(() => {
    const rows = u.uApP.x;
    const fy = TSL.screenCoordinate.y.sub(0.5);
    const sliceF = TSL.floor(fy.div(rows));
    const slice = TSL.int(sliceF);
    const v = fy.sub(sliceF.mul(rows)).add(0.5).div(rows);
    const e = v.mul(2.0).sub(1.0);
    const y = TSL.sign(e).mul(e).mul(e);
    const hz = TSL.sqrt(TSL.max(TSL.float(1.0).sub(y.mul(y)), 0.0));
    const az = TSL.screenUV.x.sub(0.5).mul(6.2831853);
    const dir = TSL.vec3(TSL.sin(az).mul(hz), y, TSL.cos(az).mul(hz));
    const r0 = u.uCam.x, cS = TSL.dot(dir, u.uSun), cM = TSL.dot(dir, u.uMoon), g = u.uAer.w;
    const pRs = phaseR(cS), pMs = phaseM(cS, g), pRm = phaseR(cM), pMm = phaseM(cM, g);
    const hasSun = u.uSunE.y.greaterThan(0.0);
    const hasMoon = u.uMoonE.y.greaterThan(0.0);
    const L = TSL.vec3(0.0).toVar();
    const tau = TSL.vec3(0.0).toVar();
    const S0 = TSL.vec3(0.0).toVar();
    const fog = u.uOvc.mul(0.78);
    const t0 = TSL.float(0.0).toVar();
    const t1 = u.uApP.y.toVar();
    TSL.Loop({ start: TSL.int(0), end: TSL.int(32), type: 'int' }, ({ i: j }) => {
      TSL.If(j.greaterThan(slice), () => { TSL.Break(); });
      const t = TSL.select(j.equal(0), t1.mul(0.5), TSL.sqrt(t0.mul(t1)));
      const dt = t1.sub(t0);
      const ri = TSL.max(TSL.sqrt(r0.mul(r0).add(t.mul(t)).add(r0.mul(t).mul(y).mul(2.0))), RG + 0.001);
      const h = ri.sub(RG);
      const sR = BETA_R.mul(TSL.exp(h.negate().div(8.0)));
      const eL = u.uLoc.x.mul(TSL.exp(h.negate().div(u.uLoc.y)));
      const sL = eL.mul(TSL.float(1.0).sub(u.uLoc.z)).mul(u.uAer.z);
      const ext = sR.add(eL);
      const direct = TSL.vec3(0.0).toVar();
      const amb = u.uGlow.toVar();
      TSL.If(hasSun, () => {
        const mu = r0.mul(u.uSun.y).add(t.mul(cS)).div(ri);
        direct.addAssign(u.uSunE.mul(sunLight(tTrans, ri, mu)).mul(sR.mul(pRs).add(sL.mul(pMs))));
        amb.addAssign(u.uSunE.mul(multiScat(tMulti, ri, mu)));
      });
      TSL.If(hasMoon, () => {
        const mu = r0.mul(u.uMoon.y).add(t.mul(cM)).div(ri);
        direct.addAssign(u.uMoonE.mul(sunLight(tTrans, ri, mu)).mul(sR.mul(pRm).add(sL.mul(pMm))));
        amb.addAssign(u.uMoonE.mul(multiScat(tMulti, ri, mu)));
      });
      // Under cloud the haze is lit by the cloud's gray light, not by the sun and the blue sky; fog and rain glow with it too.
      const S = direct.mul(u.uApP.w).add(TSL.mix(amb, fog, u.uLoc.w).mul(sR.add(sL))).add(fog.mul(eL).mul(u.uLoc.z));
      TSL.If(j.equal(0), () => { S0.assign(S.div(TSL.max(ext, TSL.vec3(1e-7)))); });
      L.addAssign(TSL.exp(tau.negate()).mul(S).mul(segment(ext.mul(dt))).mul(dt));
      tau.addAssign(ext.mul(dt));
      t0.assign(t1);
      t1.mulAssign(u.uApP.z);
    });
    const A = TSL.vec3(1.0).sub(TSL.exp(tau.negate()));
    return TSL.vec4(TSL.mix(S0, L.div(TSL.max(A, TSL.vec3(1e-7))), TSL.step(TSL.vec3(2e-5), A)), 1.0);
  })();
}

const rt = (w, h, type = THREE.HalfFloatType, filter = THREE.LinearFilter) => new THREE.RenderTarget(w, h, {
  type, format: THREE.RGBAFormat, depthBuffer: false, minFilter: filter, magFilter: filter, generateMipmaps: false,
  wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping, colorSpace: THREE.NoColorSpace,
});

/** Sensible daytime clear-sky defaults so the first frame before async probe readback is never black or NaN. */
function initDefaultProbe(out) {
  for (let j = 0; j < PROBE_H; j++) {
    const t = ((j + 0.5) / PROBE_H) ** 2;
    const r = 0.52 + (0.14 - 0.52) * t;
    const g = 0.66 + (0.34 - 0.66) * t;
    const b = 0.85 + (0.76 - 0.85) * t;
    for (let i = 0; i < PROBE_W; i++) {
      const o = (j * PROBE_W + i) * 4;
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 1;
    }
  }
}

export class SkyLUT {
  constructor(renderer) {
    this.renderer = renderer;
    this.quad = new FullscreenQuad();
    const V3 = () => uVal(new THREE.Vector3()), V4 = () => uVal(new THREE.Vector4());
    // Shared by every pass: the air mass, the lights (irradiance / pi, in the engine's units, adaptation gain included).
    this.u = { uAer: V4(), uSun: V3(), uSunE: V3(), uMoon: V3(), uMoonE: V3(), uGlow: V3(), uOvc: V3(), uCam: V4(), uLoc: V4(), uApP: V4() };
    this.hasFloat = isWebGPU(renderer)
      || !!(renderer?.backend?.extensions?.has?.('EXT_color_buffer_float') ?? renderer?.extensions?.has?.('EXT_color_buffer_float') ?? true);
    this.trans = rt(256, 64); this.multi = rt(64, 32);
    this.probe = rt(PROBE_W, PROBE_H, this.hasFloat ? THREE.FloatType : THREE.UnsignedByteType, THREE.NearestFilter);
    const tTrans = uTex(this.trans.texture), tMulti = uTex(this.multi.texture);
    this.tSky = uTex(null);
    this.uDip = uVal(0);
    this.mTrans = fsMaterial(makeTransNode(this.u.uAer), { uAer: this.u.uAer });
    this.mMulti = fsMaterial(makeMultiNode(this.u.uAer, tTrans), { uAer: this.u.uAer, tTrans });
    this.mSky = fsMaterial(makeSkyNode(this.u, tTrans, tMulti), { ...this.u, tTrans, tMulti });
    this.mAP = fsMaterial(makeAPNode(this.u, tTrans, tMulti), { ...this.u, tTrans, tMulti });
    this.mProbe = fsMaterial(makeProbeNode(this.tSky, this.uDip), { tSky: this.tSky, uDip: this.uDip });
    this.quality = ''; this.sky = null; this.ap = null;
    this.setQuality('high');
    // Asynchronous probe readback via renderer.readRenderTargetPixelsAsync (cross-backend WebGPU + WebGL2).
    this.data = new Float32Array(PROBE_W * PROBE_H * 4);
    initDefaultProbe(this.data);
    this.meta = { gain: 1 };
    this._inFlight = 0; this._reqId = 0; this._appliedId = 0; this._ready = false; this._disposed = false;
    this.stats = { trans: 0, sky: 0, ap: 0, probe: 0, syncReads: 0 };
  }

  setQuality(q) {
    if (!LUT_SIZES[q] || q === this.quality) return false;
    this.quality = q;
    const s = this.size = LUT_SIZES[q];
    this.sky?.dispose(); this.ap?.dispose();
    this.sky = rt(s.sky[0], s.sky[1]); this.sky.texture.wrapS = THREE.RepeatWrapping;
    this.ap = rt(s.ap[0], s.ap[1] * s.ap[2]); this.ap.texture.wrapS = THREE.RepeatWrapping;
    this.tSky.value = this.sky.texture;
    this.apRatio = Math.pow(AP_FAR / AP_NEAR, 1 / (s.ap[2] - 1));
    return true;
  }

  draw(mat, target) {
    const r = this.renderer, prev = r.getRenderTarget();
    this.quad.draw(r, mat, target);
    r.setRenderTarget(prev);
  }
  /** Transmittance and multiple scattering: only the air mass's aerosol changes them. */
  renderAir() { this.draw(this.mTrans, this.trans); this.draw(this.mMulti, this.multi); this.stats.trans++; }
  renderSky() { this.u.uCam.value.z = this.size.steps; this.draw(this.mSky, this.sky); this.stats.sky++; }
  renderAP() {
    const s = this.size.ap;
    const p = this.u.uApP.value; p.x = s[1]; p.y = AP_NEAR / 1000; p.z = this.apRatio;
    this.draw(this.mAP, this.ap); this.stats.ap++;
  }

  /**
   * Render the probe and schedule an async readback. meta travels with the pixels (what gain they were made at).
   * When the GPU copy resolves, this.data and this.meta are updated and poll() returns true on the next frame.
   */
  renderProbe(meta, wait) {
    const r = this.renderer, prev = r.getRenderTarget();
    if (!this.hasFloat) return false;
    if (!wait && this._inFlight > 0) return false;              // one in flight is enough
    this.uDip.value = this.u.uCam.value.y;
    this.quad.draw(r, this.mProbe, this.probe);
    this.stats.probe++;
    r.setRenderTarget(prev);
    const id = ++this._reqId;
    this._inFlight++;
    const flipY = !isWebGPU(r);
    r.readRenderTargetPixelsAsync(this.probe, 0, 0, PROBE_W, PROBE_H).then((buf) => {
      this._inFlight--;
      if (this._disposed || id < this._appliedId || !buf) return;
      this._appliedId = id;
      const rowLen = PROBE_W * 4;
      const isFloat = buf instanceof Float32Array;
      if (flipY) {
        for (let j = 0; j < PROBE_H; j++) {
          const srcOff = (PROBE_H - 1 - j) * rowLen, dstOff = j * rowLen;
          if (isFloat) this.data.set(buf.subarray(srcOff, srcOff + rowLen), dstOff);
          else for (let k = 0; k < rowLen; k++) this.data[dstOff + k] = buf[srcOff + k] / 255;
        }
      } else if (isFloat) {
        this.data.set(buf);
      } else {
        for (let k = 0; k < this.data.length; k++) this.data[k] = buf[k] / 255;
      }
      this.meta = meta;
      this._ready = true;
    }, () => {
      this._inFlight--;
    });
    return true;
  }

  drop() { this._appliedId = ++this._reqId; this._ready = false; }

  poll() {
    if (!this._ready) return false;
    this._ready = false;
    return true;
  }

  dispose() {
    this._disposed = true;
    this.drop();
    this.trans?.dispose(); this.multi?.dispose(); this.probe?.dispose(); this.sky?.dispose(); this.ap?.dispose();
    for (const m of [this.mTrans, this.mMulti, this.mSky, this.mAP, this.mProbe]) m?.dispose();
    this.quad?.dispose?.();
  }
}
