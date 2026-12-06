// The view from space: the Earth, its air and clouds, the Moon, the sun and the stars.
//
// The planets are not meshes. One full-screen pass follows each pixel's ray from the camera (which sits at
// the origin; everything is placed relative to it in double precision before it reaches the GPU) and
// intersects it with spheres: the Earth's ground, a cloud shell 6.5 km up, the top of the air, the Moon.
//   - The ground takes its color from the clip levels of globetiles.js (Web Mercator, so a hit point's
//     latitude and longitude address them directly), lit by the sun through the air.
//   - Clouds come from the game's tiling noise volume laid over the sphere in bands (wet tropics, dry
//     subtropics, storm tracks), and, inside the game's window of the world, from the weather's own cloud
//     map, so the weather a rocket climbed out of is the weather seen from above. They have height: the
//     layer is a slab from one mile up to seven, the thick of a system standing tall in it and its edges
//     low, and the ray is walked down through the slab to where it first meets cloud, so from low down
//     the towers stand in front of what is behind them and slide against the ground as the camera moves.
//     They shade themselves and throw shadows on the ground. Detail finer than a pixel is left out (it
//     only shimmered), and what changes with distance is cross-faded, never stretched.
//   - The air is marched: Rayleigh and haze scattering with the sun's light followed down to each sample by a
//     closed-form optical depth (Schuler's approximation of the Chapman function), which gives the blue
//     limb, the white haze toward the sun, the red band at the terminator and the Earth's shadow in its
//     own air.
//   - The Moon is a sphere wearing NASA's maps of it: the Lunar Reconnaissance Orbiter's color mosaic, and
//     the slopes of its laser altimeter's terrain tilting the light (public/data/moon_*.jpg, baked by
//     tools/bake-moon.py); craters too small for the maps are generated in the shader down to the size of
//     a pixel. Lit without limb darkening, as lunar soil is.
// Stars are the game's catalog (world/stars.js) drawn first; the pass covers them where something is in front.
//
// After that pass, things with shape are drawn: what the caller puts in `far` (orbit lines, markers; depth
// against stand-in spheres for the Earth and the Moon) and in `near` (the vehicle, satellites close by),
// each with its own depth range, lit by the sun, by the light the Earth throws back, and by a small
// reflection map of the scene so bare metal has something to mirror.
//
// The result is an HDR picture in the engine's daylight units (see world/sky.js), ready for the same
// post-processing as the ground view.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import { uVal, uArr, uTex, uTexArray, tslMaterial, screenToNdc } from '../render/tsl.js';
import { fsMaterial, FullscreenQuad } from '../render/fullscreen.js';
import { Stars, MILKY_CDM2 } from '../world/stars.js';
import { REGION } from '../world/geo.js';
import { air } from '../world/atmosphere.js';
import { RE, RM, D2R, sunDir, moonPos, earthAngle, eciToGeo, enu, dot, len } from './frames.js';
import { GlobeTiles, GLOBE_Z0, mercV } from './globetiles.js';
import { SolarSystem, sunGlowTSL } from './solar.js';

export const MOON_CREDIT = 'The Moon: NASA\'s Scientific Visualization Studio, CGI Moon Kit (Lunar Reconnaissance Orbiter Camera color, laser altimeter elevation)';

const S0 = 1.56;                            // sunlight above the air as irradiance / pi, in engine units (world/sky.js)
const K_LUM = (S0 * Math.PI) / 133000;      // engine radiance per cd/m2
const H_AIR = 80000, H_CLOUD = 6500;        // top of the marched air, and the middle of the cloud layer (m): where its shadow is cast from
const H_CTOP = 11500, H_CBASE = 1500;       // the cloud layer's top and bottom (m)
const CSTEPS = { low: 4, med: 5, high: 7, ultra: 9 };      // steps down through it
const NL = 11;                              // clip levels
const TILES = { low: 4, med: 6, high: 6, ultra: 8 };
const STEPS = { low: 10, med: 14, high: 16, ultra: 20 };

const HR = 8000.0;
const BR = TSL.vec3(5.802e-6, 13.558e-6, 33.1e-6);
const BO = TSL.vec3(0.65e-6, 1.881e-6, 0.085e-6);

// A ray from the origin along d against a sphere centered c, where k = |c|^2 - radius^2.
// Returns vec3(hit > 0.5, t0, t1).
const sphereHit = TSL.Fn(([d, c, k]) => {
  const res = TSL.vec3(0.0, 0.0, 0.0).toVar();
  const b = TSL.dot(d, c);
  const disc = b.mul(b).sub(k);
  TSL.If(disc.greaterThanEqual(0.0), () => {
    const s = TSL.sqrt(disc);
    TSL.If(k.greaterThan(0.0), () => {
      TSL.If(b.greaterThan(0.0), () => {
        res.assign(TSL.vec3(1.0, k.div(b.add(s)), b.add(s)));
      });
    }).Else(() => {
      res.assign(TSL.vec3(1.0, 0.0, b.add(s)));
    });
  });
  return res;
});

// Optical depth to space from a height, in units of (density at the ground x scale height).
const chapman = TSL.Fn(([X, h, mu]) => {
  const res = TSL.float(0.0).toVar();
  const c = TSL.sqrt(X.add(h).mul(1.5707963));
  TSL.If(mu.greaterThanEqual(0.0), () => {
    res.assign(c.div(c.mul(mu).add(1.0)).mul(TSL.exp(h.negate())));
  }).Else(() => {
    const x0 = TSL.sqrt(TSL.max(TSL.float(1.0).sub(mu.mul(mu)), 0.0)).mul(X.add(h));
    const c0 = TSL.sqrt(x0.mul(1.5707963));
    res.assign(
      c0.mul(2.0).mul(TSL.exp(TSL.min(X.sub(x0), 0.0)))
        .sub(c.div(TSL.float(1.0).sub(c.mul(mu))).mul(TSL.exp(h.negate())))
    );
  });
  return res;
});

// The value a blend of two or three of the noise's (evenly spread) channels exceeds over a fraction c of the globe.
const quantTSL = TSL.Fn(([cIn]) => {
  const c = TSL.clamp(cIn, 0.0, 1.0);
  return TSL.select(
    c.lessThan(0.5),
    TSL.float(1.0).sub(TSL.sqrt(c.mul(0.5))),
    TSL.sqrt(TSL.float(1.0).sub(c).mul(0.5))
  );
});

const blobTSL = (q, x, y, r) => {
  const d = q.sub(TSL.vec2(x, y)).div(r);
  return TSL.float(1.0).sub(TSL.smoothstep(0.1, 1.3, TSL.dot(d, d)));
};

const mariaTSL = TSL.Fn(([qIn]) => {
  const q = qIn.add(
    TSL.vec2(
      TSL.sin(qIn.y.mul(9.0).add(1.3)).add(TSL.sin(qIn.y.mul(17.0))),
      TSL.sin(qIn.x.mul(8.0).add(0.7)).add(TSL.sin(qIn.x.mul(19.0).add(2.0)))
    ).mul(0.05)
  );
  const m = blobTSL(q, -0.25, 0.50, 0.33)
    .add(blobTSL(q, 0.27, 0.45, 0.20))
    .add(blobTSL(q, 0.45, 0.14, 0.23))
    .add(blobTSL(q, 0.78, 0.28, 0.12))
    .add(blobTSL(q, 0.73, -0.08, 0.15))
    .add(blobTSL(q, 0.52, -0.28, 0.10))
    .add(blobTSL(q, -0.62, 0.22, 0.36))
    .add(blobTSL(q, -0.58, -0.40, 0.11))
    .add(blobTSL(q, -0.22, -0.38, 0.22))
    .add(blobTSL(q, 0.04, 0.20, 0.09))
    .add(blobTSL(q, 0.0, 0.84, 0.13).mul(0.6))
    .add(blobTSL(q, -0.32, 0.86, 0.12).mul(0.6));
  return TSL.smoothstep(0.25, 0.95, m);
});

const hash3TSL = TSL.Fn(([pIn]) => {
  const p = TSL.fract(pIn.mul(TSL.vec3(0.1031, 0.1030, 0.0973))).toVar();
  p.addAssign(TSL.dot(p, p.yxz.add(33.33)));
  return TSL.fract(p.xxy.add(p.yxx).mul(p.zyx));
});

// One size of crater around p (in cells): returns vec4(gradDelta.xyz, tone).
const cratersTSL = TSL.Fn(([p, amp]) => {
  const ip = TSL.floor(p), fp = p.sub(ip);
  const grad = TSL.vec3(0.0).toVar();
  const tone = TSL.float(0.0).toVar();
  TSL.Loop({ start: TSL.int(0), end: TSL.int(2), type: 'int' }, ({ i: oz }) => {
    TSL.Loop({ start: TSL.int(0), end: TSL.int(2), type: 'int' }, ({ i: oy }) => {
      TSL.Loop({ start: TSL.int(0), end: TSL.int(2), type: 'int' }, ({ i: ox }) => {
        const o = TSL.vec3(TSL.float(ox), TSL.float(oy), TSL.float(oz));
        const hsh = hash3TSL(ip.add(o));
        const cpos = o.add(0.25).add(hsh.mul(0.5)).sub(fp);
        const rad = TSL.float(0.16).add(hsh.x.mul(hsh.y).mul(0.26));
        const lenC = TSL.length(cpos);
        const r = lenC.div(rad);
        TSL.If(r.lessThanEqual(1.6), () => {
          const dir = cpos.negate().div(TSL.max(lenC, 1e-4));
          const slope = TSL.select(
            r.lessThan(1.0),
            r.mul(1.9),
            TSL.float(1.6).sub(r).mul(-3.2).mul(TSL.smoothstep(1.0, 1.6, r).oneMinus())
          );
          grad.addAssign(dir.mul(slope).mul(amp).mul(TSL.step(0.35, hsh.z)));
          tone.addAssign(TSL.smoothstep(0.75, 1.0, r).mul(TSL.smoothstep(1.05, 1.5, r).oneMinus()).mul(0.5).mul(TSL.step(0.8, hsh.z)));
        });
      });
    });
  });
  return TSL.vec4(grad, tone);
});

function createCosmosMaterial(u) {
  const HM = u.uAer.y;
  const BME = u.uAer.x;
  const BMS = u.uAer.x.mul(u.uAer.z);

  // Sunlight left at a point p (from the Earth's center, |p| = r).
  const sunAt = TSL.Fn(([p, r]) => {
    const out = TSL.vec3(0.0).toVar();
    const mu = TSL.dot(p, u.uSun).div(r);
    const h = TSL.max(r.sub(RE), 0.0);
    const blocked = mu.lessThan(0.0).and(r.mul(r).mul(TSL.float(1.0).sub(mu.mul(mu))).lessThan(RE * RE));
    TSL.If(blocked.not(), () => {
      const tr = chapman(TSL.float(RE / HR), h.div(HR), mu).mul(HR);
      const tm = chapman(TSL.float(RE).div(HM), h.div(HM), mu).mul(HM);
      const to = TSL.float(14000.0).mul(TSL.exp(TSL.max(h.sub(30000.0), 0.0).div(-6000.0)))
        .div(TSL.max(mu, 0.0).add(0.06).add(TSL.max(mu.negate(), 0.0).mul(0.2)));
      out.assign(TSL.exp(BR.mul(tr).add(BME.mul(tm)).add(BO.mul(to)).negate()));
    });
    return out;
  });

  // Ground clip-map sampling
  const tilesSample = TSL.Fn(([uv, zw]) => {
    const lf = TSL.clamp(zw.sub(GLOBE_Z0), 0.0, NL - 1);
    const top = TSL.int(TSL.ceil(lf));
    const acc = TSL.vec3(0.0).toVar();
    const a = TSL.float(0.0).toVar();
    TSL.Loop({ start: TSL.int(0), end: top.add(1), type: 'int' }, ({ i }) => {
      const l = top.sub(i);
      const Lv = u.uLevel.element(l);
      TSL.If(Lv.w.greaterThanEqual(0.5), () => {
        const f = uv.mul(Lv.z);
        const dl = TSL.vec2(TSL.mod(f.x.sub(Lv.x), Lv.z), f.y.sub(Lv.y));
        TSL.If(dl.x.lessThan(Lv.w).and(dl.y.greaterThanEqual(0.0)).and(dl.y.lessThan(Lv.w)), () => {
          const tc = Lv.xy.add(dl);
          const mUv = TSL.floor(TSL.mod(tc, u.uTilesW)).add(0.5).div(u.uTilesW);
          const m = u.tMask.sample(mUv).depth(l).level(0.0).r;
          TSL.If(m.greaterThan(0.0), () => {
            const wFade = TSL.select(l.equal(top).and(top.greaterThan(0)), TSL.float(1.0).sub(TSL.float(top).sub(lf)), TSL.float(1.0));
            const w = m.mul(wFade);
            const colT = u.tTiles.sample(tc.div(u.uTilesW)).depth(l).level(0.0).rgb;
            acc.addAssign(TSL.float(1.0).sub(a).mul(w).mul(colT));
            a.addAssign(TSL.float(1.0).sub(a).mul(w));
            TSL.If(a.greaterThan(0.995), () => { TSL.Break(); });
          });
        });
      });
    });
    return acc.add(TSL.float(1.0).sub(a).mul(TSL.vec3(0.004, 0.012, 0.03)));
  });

  // Clouds: returns vec2(d * uClouds, gTop).
  const cloudAt = TSL.Fn(([g, uv, gFoot]) => {
    const w = u.tNoise.sample(g.zxy.mul(2.3).add(0.37)).level(0.0).rgb.sub(0.5);
    const a = u.tNoise.sample(g.mul(TSL.vec3(1.3, 1.3, 2.0)).add(TSL.vec3(0.13, 0.31, 0.57)).add(w.mul(0.3))).level(0.0);
    const fb = TSL.smoothstep(0.4, 1.3, gFoot.mul(9.0 * 128.0));
    const fc = TSL.smoothstep(0.4, 1.3, gFoot.mul(61.0 * 128.0));
    const bFar = TSL.float(0.5).toVar();
    TSL.If(u.uFar.greaterThan(0.001), () => {
      bFar.assign(u.tNoise.sample(g.yzx.mul(3.3).add(w.mul(0.3))).level(0.0).r);
    });
    const bNear = TSL.float(0.5).toVar();
    TSL.If(u.uFar.lessThan(0.999).and(fb.lessThan(0.999)), () => {
      bNear.assign(TSL.mix(u.tNoise.sample(g.yzx.mul(9.0).add(w.mul(0.3))).level(0.0).r, 0.5, fb));
    });
    const b = TSL.mix(bNear, bFar, u.uFar);
    const fcMax = TSL.max(u.uFar, fc);
    const c = TSL.float(0.5).toVar();
    TSL.If(fcMax.lessThan(0.999), () => {
      c.assign(TSL.mix(u.tNoise.sample(g.mul(61.0).add(w.mul(0.2))).level(0.0).r, 0.5, fcMax));
    });
    const lat = TSL.asin(TSL.clamp(g.z, -1.0, 1.0));
    const cover = TSL.float(0.31).sub(u.uFar.mul(0.04))
      .add(TSL.cos(lat.mul(6.0)).mul(0.15).mul(TSL.float(1.0).sub(TSL.smoothstep(1.0, 1.4, TSL.abs(lat)).mul(0.5))))
      .add(a.a.sub(0.5).mul(0.6));
    const shape = a.r.mul(0.5).add(b.mul(0.32)).add(c.mul(0.18));
    const th = quantTSL(cover.mul(0.9));
    const d = TSL.smoothstep(th.sub(0.05).sub(u.uFar.mul(0.05)), th.add(0.08).add(u.uFar.mul(0.10)), shape)
      .mul(TSL.float(0.62).add(TSL.smoothstep(th, th.add(0.22), shape).mul(0.38))).toVar();
    const top = d.mul(TSL.float(0.3).add(TSL.smoothstep(th.add(0.02), th.add(0.3), shape).mul(0.7))).toVar();
    TSL.If(u.uWx.w.greaterThan(0.5), () => {
      const q = TSL.vec2(TSL.fract(uv.x.sub(u.uWx.x).add(0.5)).sub(0.5), uv.y.sub(u.uWx.y)).mul(u.uWx.z);
      const e = TSL.max(TSL.abs(q.x), TSL.abs(q.y));
      TSL.If(e.lessThan(0.5), () => {
        const wx = u.tWxA.sample(q.add(0.5)).level(0.0);
        const cv = TSL.max(TSL.max(wx.r, wx.g.mul(0.85)), wx.a.mul(0.2));
        const fine = b.mul(0.55).add(c.mul(0.45));
        const tl = quantTSL(cv);
        const dl = TSL.smoothstep(tl.sub(0.04), tl.add(0.06), fine).mul(TSL.float(0.6).add(TSL.smoothstep(0.0, 0.6, wx.r).mul(0.4)));
        const blend = TSL.smoothstep(0.38, 0.5, e);
        top.assign(TSL.mix(dl.mul(TSL.float(0.3).add(TSL.smoothstep(tl.add(0.02), tl.add(0.3), fine).mul(0.7))), top, blend));
        d.assign(TSL.mix(dl, d, blend));
      });
    });
    return TSL.vec2(d.mul(u.uClouds), top);
  });

  // Moon shading
  const moonColor = TSL.Fn(([d, t]) => {
    const n = d.mul(t).sub(u.uMoonC).div(RM);
    const m = u.uMoonRot.mul(n);
    const foot = t.mul(u.uPix).div(RM);
    const tex = TSL.float(0.0).toVar();
    const grad = TSL.vec3(0.0).toVar();
    const nb = n.toVar();
    const albedo = TSL.vec3(0.0).toVar();

    TSL.If(u.uMoonMap.greaterThan(0.5), () => {
      const lat = TSL.asin(TSL.clamp(m.z, -1.0, 1.0));
      const uv = TSL.vec2(TSL.atan(m.y, m.x).mul(0.15915494).add(0.5), TSL.float(0.5).add(lat.mul(0.31830989)));
      const lod = TSL.log2(TSL.max(foot.mul(651.9), 1.0));
      const rel = u.tMoonRelief.sample(uv).level(lod).rgb;
      const slope = rel.rg.sub(0.5).mul(1.4 * 1.15);
      const east0 = TSL.vec3(m.y.negate(), m.x, 0.0);
      const east = east0.div(TSL.max(TSL.length(east0), 1e-4));
      const north = TSL.cross(m, east);
      const nm = TSL.normalize(m.sub(east.mul(slope.x)).sub(north.mul(slope.y)));
      const f = TSL.float(152.0).toVar(), amp = TSL.float(0.45).toVar();
      TSL.Loop({ start: TSL.int(0), end: TSL.int(4), type: 'int' }, ({ i }) => {
        TSL.If(foot.mul(f).greaterThan(0.22), () => { TSL.Break(); });
        const cr = cratersTSL(m.mul(f).add(TSL.float(i).mul(17.3)), amp);
        grad.addAssign(cr.xyz);
        tex.addAssign(cr.w.mul(amp));
        f.mulAssign(2.35);
        amp.mulAssign(0.8);
      });
      const gm = grad.sub(m.mul(TSL.dot(grad, m)));
      nb.assign(TSL.normalize(TSL.transpose(u.uMoonRot).mul(nm.sub(gm.mul(0.16)))));
      albedo.assign(u.tMoon.sample(uv).level(lod).rgb.mul(0.40).mul(TSL.float(1.0).add(tex.mul(0.4))));
    }).Else(() => {
      const sea = mariaTSL(TSL.vec2(m.y, m.z)).mul(TSL.smoothstep(-0.05, 0.25, m.x));
      const f = TSL.float(5.0).toVar(), amp = TSL.float(1.0).toVar();
      TSL.Loop({ start: TSL.int(0), end: TSL.int(7), type: 'int' }, ({ i }) => {
        TSL.If(foot.mul(f).greaterThan(0.22), () => { TSL.Break(); });
        const cr = cratersTSL(m.mul(f).add(TSL.float(i).mul(17.3)), amp.mul(TSL.float(1.0).sub(sea.mul(0.6).mul(TSL.step(TSL.float(i), 1.5)))));
        grad.addAssign(cr.xyz);
        tex.addAssign(cr.w.mul(amp));
        f.mulAssign(2.35);
        amp.mulAssign(0.8);
      });
      const gm = grad.sub(m.mul(TSL.dot(grad, m)));
      nb.assign(TSL.normalize(n.sub(TSL.transpose(u.uMoonRot).mul(gm).mul(0.16))));
      albedo.assign(TSL.vec3(1.05, 1.0, 0.92).mul(TSL.mix(0.155, 0.072, sea)).mul(TSL.float(1.0).add(tex.mul(0.5))));
    });

    const mu0 = TSL.dot(nb, u.uSun);
    const mu = TSL.max(TSL.dot(n, d.negate()), 0.0);
    const lit = TSL.smoothstep(-0.01, 0.04, TSL.dot(n, u.uSun)).mul(2.0).mul(TSL.max(mu0, 0.0))
      .div(TSL.max(mu0, 0.0).add(mu).add(0.03));
    return albedo.mul(u.uSunCol).mul(TSL.min(lit, 1.6));
  });

  const frag = TSL.Fn(() => {
    const vd = u.uProjInv.mul(TSL.vec4(screenToNdc(TSL.screenUV), -1.0, 1.0));
    const d = TSL.normalize(u.uCamRot.mul(vd.xyz.div(vd.w)));

    // ---- beyond everything: the Milky Way and the sun's disk
    const e = TSL.vec3(d.x, d.z.negate(), d.y);
    const mwUv = TSL.vec2(
      TSL.float(0.5).sub(TSL.atan(e.y, e.x.add(1.0e-6)).mul(0.15915494)),
      TSL.float(0.5).add(TSL.asin(TSL.clamp(e.z, -1.0, 1.0)).mul(0.31830989))
    );
    const mw = u.tMilky.sample(mwUv).level(0.0).rgb;
    const col = mw.mul(mw).mul(u.uMilky).add(u.uSunCol.mul(sunGlowTSL(d, u.uSunV)).mul(u.uSunDisk)).toVar();
    const cov = TSL.float(0.0).toVar();

    const moonH = sphereHit(d, u.uMoonC, u.uMoonK);
    const hitMoon = moonH.x.greaterThan(0.5).and(u.uMoonK.greaterThan(0.0));
    const tm0 = moonH.y;

    const airH = sphereHit(d, u.uEarthC, u.uEarthK.z);
    const inAir = airH.x.greaterThan(0.5).toVar();
    const a0 = airH.y, a1 = airH.z;

    const gndH = sphereHit(d, u.uEarthC, u.uEarthK.x);
    const hitGround = inAir.and(gndH.x.greaterThan(0.5)).and(u.uEarthK.x.greaterThan(0.0));
    const g0 = gndH.y;

    TSL.If(hitMoon.and(hitGround.and(g0.lessThan(tm0)).not()), () => {
      col.assign(moonColor(d, tm0));
      cov.assign(1.0);
    });

    TSL.If(inAir, () => {
      const tEnd = a1.toVar();
      TSL.If(hitMoon.and(tm0.lessThan(a0)), () => {
        inAir.assign(false);
      }).ElseIf(hitGround, () => {
        const pg = d.mul(g0).sub(u.uEarthC);
        const n = pg.div(RE);
        const g = u.uEarthRot.mul(n);
        const s = TSL.clamp(g.z, -0.99999, 0.99999);
        const cl = TSL.sqrt(TSL.float(1.0).sub(s.mul(s)));
        const uv = TSL.vec2(
          TSL.atan(g.y, g.x).mul(0.15915494).add(0.5),
          TSL.float(0.5).sub(TSL.log(TSL.float(1.0).add(s).div(TSL.float(1.0).sub(s))).mul(0.0795775))
        );
        const nl = TSL.dot(n, u.uSun);
        const zw = TSL.log2(TSL.max(cl, 0.02).mul(40030174.0).div(TSL.max(g0.mul(u.uPix), 0.5).mul(256.0))).sub(0.35);
        const albRaw = tilesSample(uv, zw);
        const cap = TSL.smoothstep(0.9950, 0.9962, TSL.abs(s));
        const lum = TSL.dot(albRaw, TSL.vec3(0.25, 0.6, 0.15));
        const water = TSL.smoothstep(0.003, 0.012, albRaw.b.sub(TSL.max(albRaw.r, albRaw.g)))
          .mul(TSL.float(1.0).sub(TSL.smoothstep(0.05, 0.12, lum)))
          .mul(TSL.float(1.0).sub(cap));
        const land0 = albRaw.mul(2.9);
        const land1 = land0.div(TSL.vec3(1.0).add(land0.mul(1.45)))
          .mul(TSL.float(1.0).add(TSL.smoothstep(1.6, 2.9, TSL.dot(land0, TSL.vec3(0.3, 0.55, 0.15))).mul(0.55)));
        const land = TSL.mix(TSL.vec3(TSL.dot(land1, TSL.vec3(0.3, 0.55, 0.15))), land1, 1.25);
        const alb1 = TSL.mix(TSL.max(land, 0.0), albRaw.mul(1.3), water);
        const alb = TSL.mix(alb1, TSL.select(s.greaterThan(0.0), TSL.vec3(0.62, 0.68, 0.74), TSL.vec3(0.80, 0.82, 0.85)), cap);

        const cd = TSL.float(0.0).toVar();
        const shade = TSL.float(1.0).toVar();
        const nc = n.toVar();
        const tc = g0.toVar();
        const sunT = u.uSun.sub(n.mul(nl));
        const gFoot = g0.mul(u.uPix).div(RE);

        TSL.If(u.uClouds.greaterThan(0.0), () => {
          const cH = sphereHit(d, u.uEarthC, u.uCloudK.x);
          const bH = sphereHit(d, u.uEarthC, u.uCloudK.y);
          TSL.If(cH.x.greaterThan(0.5).and(u.uCloudK.x.greaterThan(0.0)).and(bH.x.greaterThan(0.5)), () => {
            const c0 = cH.y, b0 = bH.y;
            const gc = TSL.vec3(0.0).toVar();
            const uvc = TSL.vec2(0.0).toVar();
            const top = TSL.float(0.0).toVar();
            const hit = TSL.float(0.5).toVar();

            const sampleOn = (tVal) => {
              nc.assign(TSL.normalize(d.mul(tVal).sub(u.uEarthC)));
              gc.assign(u.uEarthRot.mul(nc));
              const sc = TSL.clamp(gc.z, -0.99999, 0.99999);
              uvc.assign(TSL.vec2(
                TSL.atan(gc.y, gc.x).mul(0.15915494).add(0.5),
                TSL.float(0.5).sub(TSL.log(TSL.float(1.0).add(sc).div(TSL.float(1.0).sub(sc))).mul(0.0795775))
              ));
              return cloudAt(gc, uvc, gFoot);
            };

            TSL.If(u.uFar.greaterThan(0.75), () => {
              tc.assign(TSL.mix(c0, b0, 0.5));
              const clRes = sampleOn(tc);
              cd.assign(clRes.x);
              top.assign(clRes.y);
            }).Else(() => {
              const pt = c0.toVar(), pd = TSL.float(-1.0).toVar();
              tc.assign(b0);
              hit.assign(0.0);
              const fCsteps = TSL.float(u.uCsteps);
              TSL.Loop({ start: TSL.int(0), end: u.uCsteps, type: 'int' }, ({ i }) => {
                const sf = TSL.float(i).add(0.5).div(fCsteps);
                const tVal = TSL.mix(c0, b0, sf);
                const clRes = sampleOn(tVal);
                const over = clRes.y.sub(TSL.float(1.0).sub(sf));
                TSL.If(over.greaterThan(0.0), () => {
                  const f = TSL.clamp(pd.div(pd.sub(over)), 0.0, 1.0);
                  tc.assign(TSL.mix(pt, tVal, f));
                  hit.assign(TSL.float(1.0).sub(TSL.mix(sf.sub(TSL.float(1.0).div(fCsteps)), sf, f)));
                  TSL.Break();
                });
                pt.assign(tVal);
                pd.assign(over);
              });
              const clRes = sampleOn(tc);
              cd.assign(clRes.x);
              top.assign(clRes.y);
            });

            const relRes = cloudAt(TSL.normalize(gc.add(u.uEarthRot.mul(sunT).mul(0.0016))), uvc, gFoot);
            shade.assign(
              TSL.clamp(TSL.float(1.0).add(top.sub(relRes.y).mul(1.5)), 0.4, 1.4)
                .mul(TSL.mix(0.88, 1.0, TSL.smoothstep(0.0, 0.6, hit)))
            );
          });

          const reach = TSL.float(H_CLOUD / RE).div(TSL.max(nl, 0.12));
          const sh = cloudAt(TSL.normalize(g.add(u.uEarthRot.mul(sunT).mul(reach))), uv, gFoot).x;
          const Ls = sunAt(pg, TSL.float(RE)).mul(u.uSunCol);
          const skyL = u.uSunCol.mul(TSL.vec3(0.045, 0.075, 0.13)).mul(TSL.smoothstep(-0.12, 0.25, nl));
          const rVec = TSL.reflect(u.uSun.negate(), n);
          const rdv = TSL.max(TSL.dot(rVec, d.negate()), 0.0);
          const glint = rdv.pow(90.0).mul(2.2).add(rdv.pow(900.0).mul(30.0));
          const ground = alb.mul(Ls.mul(TSL.max(nl, 0.0)).mul(TSL.float(1.0).sub(sh.mul(0.72))).add(skyL))
            .add(water.mul(Ls).mul(glint).mul(TSL.float(1.0).sub(sh)).mul(0.06));
          const nlc = TSL.dot(nc, u.uSun);
          const Lc = sunAt(nc.mul(RE + H_CLOUD), TSL.float(RE + H_CLOUD)).mul(u.uSunCol);
          const cloud = Lc.mul(TSL.clamp(nlc.mul(1.25).add(0.06), 0.0, 1.0)).mul(shade).add(skyL.mul(1.6)).mul(0.82);
          col.assign(TSL.mix(ground, cloud, cd));
        }).Else(() => {
          const Ls = sunAt(pg, TSL.float(RE)).mul(u.uSunCol);
          const skyL = u.uSunCol.mul(TSL.vec3(0.045, 0.075, 0.13)).mul(TSL.smoothstep(-0.12, 0.25, nl));
          col.assign(alb.mul(Ls.mul(TSL.max(nl, 0.0)).add(skyL)));
        });
        cov.assign(1.0);
        tEnd.assign(TSL.mix(g0, tc, cd));
      }).ElseIf(hitMoon, () => {
        tEnd.assign(TSL.min(tEnd, tm0));
      });

      TSL.If(inAir.and(tEnd.greaterThan(a0)), () => {
        const p0 = d.mul(a0).sub(u.uEarthC);
        const L = tEnd.sub(a0);
        const ds = L.div(TSL.float(u.uSteps));
        const cs = TSL.dot(d, u.uSun);
        const pr = TSL.float(0.0596831).mul(TSL.float(1.0).add(cs.mul(cs)));
        const gAsym = u.uAer.w;
        const pm = TSL.float(0.0795775).mul(TSL.float(1.0).sub(gAsym.mul(gAsym)))
          .div(TSL.max(TSL.float(1.0).add(gAsym.mul(gAsym)).sub(gAsym.mul(cs).mul(2.0)), 1e-4).pow(1.5));
        const oR = TSL.float(0.0).toVar(), oM = TSL.float(0.0).toVar();
        const ins = TSL.vec3(0.0).toVar();
        TSL.Loop({ start: TSL.int(0), end: u.uSteps, type: 'int' }, ({ i }) => {
          const p = p0.add(d.mul(TSL.float(i).add(0.5).mul(ds)));
          const r = TSL.length(p);
          const h = TSL.max(r.sub(RE), 0.0);
          const dR = TSL.exp(h.div(-HR));
          const dM = TSL.exp(h.div(HM.negate()));
          const Tv = TSL.exp(
            BR.mul(oR.add(dR.mul(ds).mul(0.5))).add(BME.mul(oM.add(dM.mul(ds).mul(0.5)))).negate()
          );
          const Ls = sunAt(p, r);
          ins.addAssign(
            Tv.mul(
              Ls.mul(BR.mul(dR.mul(pr)).add(BMS.mul(dM.mul(pm))))
                .add(Ls.b.add(Ls.r.mul(0.06)).mul(BR).mul(dR).mul(0.022))
            ).mul(ds)
          );
          oR.addAssign(dR.mul(ds));
          oM.addAssign(dM.mul(ds));
        });
        const T = TSL.exp(BR.mul(oR).add(BME.mul(oM)).negate());
        col.assign(col.mul(T).add(ins.mul(3.14159265).mul(u.uSunCol)));
        TSL.If(hitGround.not().and(hitMoon.not()), () => {
          cov.assign(TSL.float(1.0).sub(TSL.dot(T, TSL.vec3(0.3333))));
        }).ElseIf(hitGround.not(), () => {
          cov.assign(1.0);
        });
      });
    });

    return TSL.vec4(col, cov);
  })();

  return fsMaterial(frag, u, {
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
}

function createEnvMaterial(envU) {
  const vDir = TSL.varying(TSL.positionLocal, 'vCosEnvDir');
  const vert = TSL.cameraProjectionMatrix.mul(TSL.vec4(TSL.mat3(TSL.cameraViewMatrix).mul(TSL.positionLocal).mul(100.0), 1.0));
  const frag = TSL.Fn(() => {
    const d = TSL.normalize(vDir);
    const e = TSL.smoothstep(envU.uEarthCos.sub(0.02), envU.uEarthCos.add(0.02), TSL.dot(d, envU.uEarthDir));
    const col = TSL.mix(TSL.vec3(0.004), envU.uEarthCol.mul(TSL.float(0.55).add(TSL.dot(d, envU.uSun).mul(0.45))), e)
      .add(envU.uSunCol.mul(TSL.max(TSL.dot(d, envU.uSun), 0.0).pow(600.0)).mul(30.0).mul(TSL.float(1.0).sub(e)));
    return TSL.vec4(col, 1.0);
  })();
  const mat = tslMaterial({
    vertexNode: vert,
    fragmentNode: frag,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
  });
  mat.uniforms = envU;
  return mat;
}

const m3 = new THREE.Matrix3(), m4 = new THREE.Matrix4(), v3 = new THREE.Vector3(), tmpCol = new THREE.Color();
const vA = [0, 0, 0], vB = [0, 0, 0], vC = [0, 0, 0], bE = [0, 0, 0], bN = [0, 0, 0], bU = [0, 0, 0], geo = {}, B = new Array(9), pushDir = { e: 0, n: 0 };

export class Cosmos {
  constructor(renderer, quality = 'high') {
    this.renderer = renderer; this.quality = quality;
    this.quad = new FullscreenQuad();
    this.tiles = new GlobeTiles(renderer, TILES[quality] || 6, NL);
    this.rt = null; this.w = 0; this.h = 0;
    this.camera = new THREE.PerspectiveCamera(58, 1, 1, 1e10);
    this.camera.matrixAutoUpdate = true;

    const V = () => uVal(new THREE.Vector3()), M = () => uVal(new THREE.Matrix3());
    this.u = {
      uProjInv: uVal(new THREE.Matrix4()), uCamRot: M(), uEarthC: V(), uEarthK: V(), uEarthRot: M(),
      uCloudK: uVal(new THREE.Vector2()), uSun: V(), uSunV: uVal(new THREE.Vector4(1, 0, 0, 1)), uSunCol: uVal(new THREE.Vector3(S0, S0, S0)), uMoonC: V(), uMoonK: uVal(1), uMoonRot: M(),
      tTiles: uTexArray(this.tiles.texture), tMask: uTexArray(this.tiles.maskTexture), uLevel: uArr(this.tiles.uniform), uTilesW: uVal(this.tiles.W),
      tNoise: ENV.tCloudNoise, uClouds: uVal(1), uFar: uVal(0), tWxA: ENV.tWxA, uWx: uVal(new THREE.Vector4(0, 0, 1, 0)),
      tMoon: uTex(null), tMoonRelief: uTex(null), uMoonMap: uVal(0),
      tMilky: uTex(null), uMilky: V(), uPix: uVal(0.001), uSunDisk: uVal(1), uAer: uVal(new THREE.Vector4(2.2e-5, 4100, 0.9, 0.8)),
      uSteps: TSL.uniform(STEPS[quality] || 16, 'int'), uCsteps: TSL.uniform(CSTEPS[quality] || 7, 'int'),
    };
    this.mat = createCosmosMaterial(this.u);

    // Stars: the catalog again, in a scene of its own (equatorial axes map straight onto the drawing axes).
    this.starScene = new THREE.Scene();
    this.stars = new Stars(this.starScene);
    this.stars.onMilky = (t) => { this.u.tMilky.value = t; };
    // The Moon's maps (NASA's CGI Moon Kit, baked by tools/bake-moon.py): until both arrive the Moon is drawn generated.
    this.moonMaps = 0; this.moonFailed = false; this.moonTextures = [];
    const blank = this.blankTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1); blank.needsUpdate = true;
    this.u.tMoon.value = blank; this.u.tMoonRelief.value = blank;
    const loader = new THREE.TextureLoader(), moonMap = (file, srgb, to) => loader.load(`${import.meta.env.BASE_URL}data/${file}`, (t) => {
      if (this.moonFailed || this.disposed) { t.dispose(); return; }
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace; t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
      t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true; t.anisotropy = 4; t.needsUpdate = true;
      this.moonTextures.push(t);
      this.u[to].value = t;
      if (++this.moonMaps === 2) this.u.uMoonMap.value = 1;
    }, undefined, () => {
      this.moonFailed = true;
      for (const t of this.moonTextures) t.dispose();
      this.moonTextures.length = 0;
      this.u.tMoon.value = blank; this.u.tMoonRelief.value = blank; this.u.uMoonMap.value = 0;
      console.warn(`${file} did not load: the Moon stays generated`);
    });
    moonMap('moon_color.jpg', true, 'tMoon'); moonMap('moon_relief.jpg', false, 'tMoonRelief');
    this.u.tMilky.value = this.stars.milky;
    this.starGain = 3000;

    // Things with shape. `far` is drawn against stand-in spheres for the Earth and the Moon; `near` on top of everything.
    this.far = new THREE.Scene(); this.near = new THREE.Scene();
    this.chart = new THREE.Scene();          // lines laid over the picture whatever their distance, with no depth: the chart of the solar system (solarchart.js)
    const hide = new THREE.MeshBasicMaterial({ colorWrite: false });
    this.earthBall = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 64), hide); this.earthBall.scale.setScalar(RE);
    this.moonBall = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 48), hide); this.moonBall.scale.setScalar(RM);
    this.earthBall.renderOrder = this.moonBall.renderOrder = -10;
    this.far.add(this.earthBall, this.moonBall);
    const lights = () => {
      const sun = new THREE.DirectionalLight(0xffffff, 1), earth = new THREE.DirectionalLight(0xffffff, 0), amb = new THREE.AmbientLight(0xffffff, 0.012);
      return { sun, earth, amb, all: [sun, sun.target, earth, earth.target, amb] };
    };
    this.nearLights = lights(); this.farLights = lights();
    this.near.add(...this.nearLights.all); this.far.add(...this.farLights.all);
    // Up close the sun throws shadows: the vehicle on itself (see shadowAround).
    { const sh = this.nearLights.sun.shadow; this.nearLights.sun.castShadow = true; sh.mapSize.set(2048, 2048); sh.bias = -0.0006; sh.normalBias = 0.06; }

    // What bare metal mirrors: a small cube map of the Earth's disk and the sun, refreshed now and then.
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envU = { uEarthDir: V(), uEarthCol: V(), uSun: V(), uSunCol: V(), uEarthCos: uVal(0) };
    this.envScene = new THREE.Scene();
    const envMesh = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 3), createEnvMaterial(this.envU));
    envMesh.frustumCulled = false; this.envScene.add(envMesh);
    this.envRT = null; this.envT = 0; this.envKey = '';

    // The sun as it stands from wherever the camera is, the planets, and the light they give (solar.js).
    this.solar = new SolarSystem(renderer, this.u);

    this.sun = [1, 0, 0]; this.moon = [0, 0, 0]; this.cam = [0, 0, 0];
    this.sunlit = 1;                     // 0 in the Earth's shadow
    this.exposure = 1;
  }

  setQuality(q) {
    if (q === this.quality) return;
    this.quality = q;
    this.u.uSteps.value = STEPS[q] || 16;
    this.u.uCsteps.value = CSTEPS[q] || 7;
    // (the windows keep the size they were made with: remaking the tile store mid-flight would blank the planet)
  }
  setSize(w, h) {
    if (w === this.w && h === this.h) return;
    this.w = w; this.h = h;
    this.rt?.dispose();
    this.rt = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  }

  /** Where a thing at an ECI position is drawn: relative to the camera, in drawing axes. Call after begin(). */
  place(obj, r) { obj.position.set(r[0] - this.cam[0], r[2] - this.cam[2], -(r[1] - this.cam[1])); return obj; }

  /**
   * Set the frame up. view: { pos: [x, y, z] ECI (m), quat: the camera's orientation in drawing axes, fov (degrees), aspect }.
   * After this, place() works and the lights point the right way; then call draw().
   */
  begin(view, clock, t, dt = 0.016) {
    const u = this.u, cam = this.camera, p = view.pos;
    this.cam[0] = p[0]; this.cam[1] = p[1]; this.cam[2] = p[2];
    cam.position.set(0, 0, 0); cam.quaternion.copy(view.quat); cam.fov = view.fov; cam.aspect = view.aspect;
    cam.near = 1; cam.far = 1e10; cam.updateProjectionMatrix(); cam.updateMatrixWorld(true);
    u.uProjInv.value.copy(cam.projectionMatrixInverse);
    u.uCamRot.value.setFromMatrix4(cam.matrixWorld);
    u.uPix.value = (view.fov * D2R) / Math.max(this.h, 1);

    // The Earth.
    const d2 = p[0] * p[0] + p[1] * p[1] + p[2] * p[2], dist = Math.sqrt(d2), h = dist - RE;
    u.uEarthC.value.set(-p[0], -p[2], p[1]);
    u.uEarthK.value.set(d2 - RE * RE, d2 - (RE + H_CLOUD) ** 2, d2 - (RE + H_AIR) ** 2);
    u.uCloudK.value.set(d2 - (RE + H_CTOP) ** 2, d2 - (RE + H_CBASE) ** 2);
    const th = earthAngle(clock, t), c = Math.cos(th), s = Math.sin(th);
    u.uEarthRot.value.set(c, 0, -s, -s, 0, -c, 0, 1, 0);
    this.earthBall.position.copy(u.uEarthC.value);

    // The sun and the Moon.
    sunDir(clock, t, this.sun); moonPos(clock, t, this.moon);
    u.uSun.value.set(this.sun[0], this.sun[2], -this.sun[1]);
    const mx = this.moon[0] - p[0], my = this.moon[1] - p[1], mz = this.moon[2] - p[2];
    u.uMoonC.value.set(mx, mz, -my);
    u.uMoonK.value = mx * mx + my * my + mz * mz - RM * RM;
    this.moonBall.position.copy(u.uMoonC.value);
    // The Moon keeps one face to the Earth: x toward the Earth, z as near the pole as that allows.
    const ml = len(this.moon), ex = [-this.moon[0] / ml, -this.moon[1] / ml, -this.moon[2] / ml];
    let ey = [-ex[1], ex[0], 0]; const el = Math.hypot(ey[0], ey[1]) || 1; ey = [ey[0] / el, ey[1] / el, 0];
    const ez = [ex[0] * ey[1] * 0 - ex[2] * ey[1], ex[2] * ey[0] - ex[0] * 0, ex[0] * ey[1] - ex[1] * ey[0]];
    // rows: moon axes written in drawing axes (x, z, -y of ECI)
    u.uMoonRot.value.set(ex[0], ex[2], -ex[1], ey[0], ey[2], -ey[1], ez[0], ez[2], -ez[1]);

    // Is the camera in the Earth's shadow?
    const along = dot(p, this.sun), perp = Math.sqrt(Math.max(d2 - along * along, 0));
    this.sunlit = along > 0 ? 1 : THREE.MathUtils.smoothstep(perp, RE - 20000, RE + 60000);

    // The game's weather map lies over its window of the world.
    const K = Math.cos(REGION.lat0 * D2R), half = ENV.uWxHalf.value;
    u.uWx.value.set(REGION.lon0 / 360 + 0.5, mercV(REGION.lat0), (2 * Math.PI * 6378137 * K) / (2 * half), this.weatherOn && ENV.tWxA.value ? 1 : 0);

    // Lights for what has shape: the sun from where it stands here, and the light the nearest world throws back (the
    // Earth, until the camera is nearer another planet: solar.js).
    const sol = this.solar.frame(this, clock, t, K_LUM * this.starGain, this.renderer.getPixelRatio()), sh = sol.shine;
    // Tiles: centered under the camera, pushed toward where it looks; skipped when far from Earth.
    if (this.solar.earthOn) {
      eciToGeo(clock, t, p, geo); enu(p, B);
      v3.set(0, 0, -1).applyQuaternion(view.quat);
      vA[0] = v3.x; vA[1] = -v3.z; vA[2] = v3.y;
      bE[0] = B[0]; bE[1] = B[1]; bE[2] = B[2]; bN[0] = B[3]; bN[1] = B[4]; bN[2] = B[5]; bU[0] = B[6]; bU[1] = B[7]; bU[2] = B[8];
      const fe = dot(vA, bE), fn = dot(vA, bN), fu = dot(vA, bU);
      const push = 0.3 * Math.max(0, 1 + Math.min(fu, 0)) * (h < 3e6 ? 1 : 0);      // looking straight down, or from far away: no push
      const foot = Math.max(h, 1000) * u.uPix.value, cl = Math.max(Math.cos(geo.lat * D2R), 0.05);
      const zMax = Math.log2((40030174 * cl) / (256 * foot)) + 0.6 - GLOBE_Z0;
      pushDir.e = fe * push; pushDir.n = fn * push;
      this.tiles.update(dt, geo.lat, geo.lon, pushDir, zMax);
    }
    this.alt = h;
    u.uFar.value = THREE.MathUtils.smoothstep(h, 4e5, 6e6);

    const earthLit = sh.lit, big = sh.big, sunP = this.sunlit * sol.sunPower, hd = sh.body.dist / sh.body.R;
    for (const L of [this.nearLights, this.farLights]) {
      L.sun.position.copy(sol.sunView).multiplyScalar(100); L.sun.target.position.set(0, 0, 0);
      L.sun.color.setRGB(1, 0.98, 0.95).multiplyScalar(S0 * Math.PI * sunP);
      L.earth.position.copy(sh.dir).multiplyScalar(100); L.earth.target.position.set(0, 0, 0);
      L.earth.color.setRGB(sh.col.x, sh.col.y, sh.col.z).multiplyScalar(S0 * Math.PI * 0.3 * earthLit * big);
      L.sun.updateMatrixWorld(); L.sun.target.updateMatrixWorld(); L.earth.updateMatrixWorld(); L.earth.target.updateMatrixWorld();
    }
    // The reflection map, when the scene has changed enough to see.
    this.envT -= dt;
    v3.copy(sh.dir);
    const key = `${sh.body.id}|${Math.round(v3.x * 12)}|${Math.round(v3.y * 12)}|${Math.round(v3.z * 12)}|${Math.round(sol.sunView.x * 12)}|${Math.round(sol.sunView.z * 12)}|${Math.round(earthLit * 8)}|${Math.round(Math.log2(hd) * 6)}|${Math.round(sunP * 4)}`;
    if (!this.envRT || (key !== this.envKey && this.envT <= 0)) {
      this.envKey = key; this.envT = 2.0;
      const eu = this.envU;
      eu.uEarthDir.value.copy(v3); eu.uEarthCos.value = sh.cos;
      eu.uEarthCol.value.copy(sh.sky).multiplyScalar(S0 * earthLit * 1.3);
      eu.uSun.value.copy(sol.sunView); eu.uSunCol.value.set(S0, S0, S0).multiplyScalar(sunP);
      const rt = this.pmrem.fromScene(this.envScene, 0, 0.1, 1000);
      this.envRT?.dispose(); this.envRT = rt;
      this.near.environment = rt.texture; this.far.environment = rt.texture;
    }

    // How dark is it? Stars come out when neither the sun nor the sunlit Earth fills the view.
    const ang = Math.acos(THREE.MathUtils.clamp(v3.set(0, 0, -1).applyQuaternion(view.quat).dot(sh.dir), -1, 1));
    const er = sh.ang, half2 = (view.fov * D2R) * 0.7;
    const earthIn = THREE.MathUtils.smoothstep(er + half2 - ang, 0, half2 * 1.6) * (0.15 + 0.85 * earthLit) * (hd < 6.28 ? 1 : (6.28 / hd) ** 2);
    const sunIn = THREE.MathUtils.smoothstep(v3.dot(sol.sunView), 0.55, 0.95) * Math.min(sunP, 1);
    const dark = 1 - THREE.MathUtils.clamp(Math.max(earthIn, sunIn * 0.8), 0, 1);
    const want = Math.exp(Math.log(1500) + (Math.log(2.5e5) - Math.log(1500)) * dark);
    this.starGain += (want - this.starGain) * Math.min(1, dt * 1.2 + (dt === 0 ? 1 : 0));
    this.exposure += ((1.25 + 1.5 * dark * dark) - this.exposure) * Math.min(1, dt * 1.2 + (dt === 0 ? 1 : 0));
    const mwk = 2.5 * K_LUM * MILKY_CDM2 * this.starGain;
    u.uMilky.value.setScalar(this.stars.milkyReady ? mwk : 0);
    const pixWas = ENV.uPixAngle.value; ENV.uPixAngle.value = u.uPix.value;
    this.stars.uCel.value.set(1, 0, 0, 0, 0, 1, 0, -1, 0);
    this.stars.update([1, 0, 0, 0, 0, 1, 0, -1, 0], K_LUM * this.starGain, [0, 0, 0], 2, 0, this.renderer.getPixelRatio());
    ENV.uPixAngle.value = pixWas;
    u.uSunCol.value.set(S0, S0, S0);
    u.uAer.value.set(air.ext / 1000, air.H * 1000, air.albedo, air.g);
    return this;
  }

  /** Fit the near sun's shadow to a thing: center (drawing axes, after begin) and half-size (m). */
  shadowAround(center, half) {
    const L = this.nearLights.sun, c = L.shadow.camera;
    L.target.position.copy(center); L.position.copy(center).addScaledVector(this.solar.sunView, half * 3);
    if (c.right !== half) { c.left = -half; c.right = half; c.top = half; c.bottom = -half; c.near = 1; c.far = half * 6; c.updateProjectionMatrix(); }
    L.updateMatrixWorld(); L.target.updateMatrixWorld();
  }

  /** Draw the frame set up by begin() into this.rt (HDR, alpha: 1 where the sky is open). Returns its texture. */
  draw() {
    const r = this.renderer, cam = this.camera, auto = r.autoClear, rtWas = r.getRenderTarget();
    const cc = r.getClearColor(tmpCol), ca = r.getClearAlpha();
    r.autoClear = false;
    r.setRenderTarget(this.rt); r.setClearColor(0x000000, 1); r.clear(true, true, false);
    cam.near = 1; cam.far = 1e10; cam.updateProjectionMatrix();
    r.render(this.starScene, cam);
    // The sun and the planets (solar.js): those beyond the Earth before it, those nearer after. Far from the Earth its
    // own pass is left out, and the Earth and the Moon are two more specks among them.
    this.solar.draw(this.rt, cam, 'beyond');
    if (this.solar.earthOn) this.quad.draw(r, this.mat, this.rt);
    this.solar.draw(this.rt, cam, 'within');
    // Far things: depth from a tenth of the way to the nearest surface out to beyond the Moon.
    const dE = Math.sqrt(this.u.uEarthK.value.x > 0 ? this.u.uEarthK.value.x : 1), dM = Math.sqrt(Math.max(this.u.uMoonK.value, 1));
    let farVis = false;
    for (let i = 7; i < this.far.children.length; i++) if (this.far.children[i].visible) { farVis = true; break; }
    if (farVis) {
      cam.near = Math.max(2000, 0.1 * Math.min(dE, dM)); cam.far = 4e9; cam.updateProjectionMatrix();
      r.setRenderTarget(this.rt); r.clearDepth();
      r.render(this.far, cam);
    }
    if (this.chart.children.some((o) => o.visible)) {
      cam.near = 1e5; cam.far = 1e15; cam.updateProjectionMatrix();
      r.setRenderTarget(this.rt);
      r.render(this.chart, cam);
    }
    if (this.near.children.length > 5) {
      cam.near = this.nearClip || 2; cam.far = 80000; cam.updateProjectionMatrix();
      r.setRenderTarget(this.rt); r.clearDepth();
      r.render(this.near, cam);
    }
    cam.near = 1; cam.far = 1e10; cam.updateProjectionMatrix();
    r.autoClear = auto; r.setClearColor(cc, ca); r.setRenderTarget(rtWas);
    return this.rt.texture;
  }

  dispose() {
    this.disposed = true;
    this.rt?.dispose(); this.envRT?.dispose(); this.pmrem?.dispose();
    this.mat?.dispose(); this.quad?.dispose();
    this.tiles?.dispose?.(); this.solar?.dispose?.();
    this.blankTex?.dispose();
    for (const t of this.moonTextures) t.dispose();
    this.earthBall.geometry.dispose(); this.earthBall.material.dispose();
    this.moonBall.geometry.dispose();
    for (const o of this.envScene.children) { o.geometry?.dispose(); o.material?.dispose(); }
  }
}
