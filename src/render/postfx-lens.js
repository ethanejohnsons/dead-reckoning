// The camera half of the post stack: glass in front of the lens, the lens, the
// sensor and the print.
//
//   createGlassNodes     the cockpit glazing drawn into an MRT target as "where on the glass is this pixel"
//   createFinalFragment  rain and frost on that glass, lens distortion and fringing, depth
//                        of field composite, bloom/dirt/streak/halation, light shafts,
//                        flare and veiling glare, exposure, white balance, tone curve, grade
//   createOutFragment    FXAA, contrast-adaptive sharpening, grain, dither
//   createStreakFragment horizontal smear of the brightest light (anamorphic streak)
//   makeLensDirt         smudges and dust for bright light to catch on

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { mulberry32 } from '../core/noise.js';

const EXP_MASK3 = TSL.uvec3(0x7F800000);
const GlassOut = TSL.struct({ glass: 'vec4', grad: 'vec4' }, 'GlassOut');

const h11 = TSL.Fn(([pIn]) => {
  const p = TSL.fract(pIn.mul(0.1031)).toVar();
  p.mulAssign(p.add(33.33));
  p.mulAssign(p.add(p));
  return TSL.fract(p);
}).setLayout({ name: 'fx_h11', type: 'float', inputs: [{ name: 'pIn', type: 'float' }] });

const h21 = TSL.Fn(([p]) => {
  const q = TSL.fract(TSL.vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
  q.addAssign(TSL.dot(q, TSL.vec3(q.y, q.z, q.x).add(33.33)));
  return TSL.fract(q.x.add(q.y).mul(q.z));
}).setLayout({ name: 'fx_h21', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });

const h22 = TSL.Fn(([p]) => {
  const q = TSL.fract(TSL.vec3(p.x, p.y, p.x).mul(TSL.vec3(0.1031, 0.1030, 0.0973))).toVar();
  q.addAssign(TSL.dot(q, TSL.vec3(q.y, q.z, q.x).add(33.33)));
  return TSL.fract(TSL.vec2(q.x, q.x).add(TSL.vec2(q.y, q.z)).mul(TSL.vec2(q.z, q.y)));
}).setLayout({ name: 'fx_h22', type: 'vec2', inputs: [{ name: 'p', type: 'vec2' }] });

const vnoise = TSL.Fn(([p]) => {
  const i = TSL.floor(p);
  const f0 = TSL.fract(p);
  const f = f0.mul(f0).mul(TSL.vec2(3.0).sub(f0.mul(2.0)));
  return TSL.mix(
    TSL.mix(h21(i), h21(i.add(TSL.vec2(1.0, 0.0))), f.x),
    TSL.mix(h21(i.add(TSL.vec2(0.0, 1.0))), h21(i.add(TSL.vec2(1.0, 1.0))), f.x),
    f.y
  );
}).setLayout({ name: 'fx_vnoise', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });

const fbm = TSL.Fn(([p]) => {
  return vnoise(p).mul(0.5)
    .add(vnoise(p.mul(2.03).add(11.0)).mul(0.25))
    .add(vnoise(p.mul(4.1).add(23.0)).mul(0.15))
    .add(vnoise(p.mul(8.3).add(37.0)).mul(0.1));
}).setLayout({ name: 'fx_fbm', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });

const luma = (c) => TSL.dot(c, TSL.vec3(0.2126, 0.7152, 0.0722));
const curve = (x) => x.mul(x.mul(2.51).add(0.03)).div(x.mul(x.mul(2.43).add(0.59)).add(0.14));

// ---- Water on the glass. Coordinates are meters on the glass in a frame whose +y runs downstream.
// Each function returns xy: position inside the drop (-1..1), z: coverage, w: wet trail.

// Beads on a jittered grid. They swell, sit, and are blown along; stretch pulls them into streaks.
const beads = TSL.Fn(([p, scale, amount, t, stretch, slide]) => {
  const g = p.mul(TSL.vec2(scale, scale.div(stretch))).toVar();
  const cid = TSL.floor(g.x);
  g.y.subAssign(t.mul(slide).mul(TSL.float(0.35).add(h11(cid.mul(7.3).add(scale)).mul(1.3))).div(stretch));
  const id = TSL.floor(g);
  const f = TSL.fract(g).sub(0.5);
  const r = h22(id.add(scale));
  const on = TSL.step(TSL.float(1.0).sub(amount), h21(id.mul(1.31).add(3.7)));
  const life = TSL.fract(t.mul(TSL.float(0.03).add(r.x.mul(0.05))).add(r.y.mul(7.0)));
  const rad0 = TSL.float(0.1).add(h21(id.add(9.1)).mul(0.2))
    .mul(TSL.smoothstep(0.0, 0.05, life))
    .mul(TSL.float(1.0).sub(TSL.smoothstep(0.85, 1.0, life)));
  const d = f.sub(r.sub(0.5).mul(0.28));
  const a = TSL.atan(d.y, d.x.add(1.0e-6));
  const rad = rad0.mul(
    TSL.float(1.0)
      .add(a.mul(3.0).add(r.x.mul(20.0)).sin().mul(0.13))
      .add(a.mul(5.0).add(r.y.mul(13.0)).sin().mul(0.07))
  );
  const n = d.div(TSL.max(rad, 1.0e-4));
  return TSL.vec4(n, TSL.float(1.0).sub(TSL.smoothstep(0.7, 1.0, TSL.length(n))).mul(on), 0.0);
}).setLayout({
  name: 'fx_beads',
  type: 'vec4',
  inputs: [
    { name: 'p', type: 'vec2' },
    { name: 'scale', type: 'float' },
    { name: 'amount', type: 'float' },
    { name: 't', type: 'float' },
    { name: 'stretch', type: 'float' },
    { name: 'slide', type: 'float' },
  ],
});

// Rivulets: a fat drop runs along the flow with a stick-slip gait and leaves a wet, beaded track.
const runners = TSL.Fn(([p, t, amount, cells, speed]) => {
  const g = p.mul(cells).toVar();
  const cid = TSL.floor(g.x);
  const rc = h11(cid.mul(17.3).add(cells.x));
  g.y.subAssign(t.mul(speed).mul(TSL.float(0.5).add(rc.mul(0.9))).add(rc.mul(31.0)));
  const id = TSL.floor(g);
  const f = TSL.fract(g).sub(0.5);
  const r = h21(id.add(cells));
  const on = TSL.step(TSL.float(1.0).sub(amount), h21(id.mul(1.7).add(5.0)));
  const tt = t.mul(TSL.float(0.8).add(speed.mul(1.3))).add(r.mul(6.2832));
  const dp = TSL.vec2(
    r.sub(0.5).mul(0.5).add(g.y.mul(3.1).add(r.mul(6.2832)).sin().mul(0.09)),
    tt.add(tt.add(tt.sin().mul(0.5)).sin()).sin().mul(0.36)
  );
  const cs = TSL.vec2(1.0).div(cells);
  const ds = f.sub(dp).mul(cs).div(TSL.min(cs.x, cs.y));
  const n = ds.mul(TSL.vec2(1.0, 0.62)).div(0.24);
  const head = TSL.float(1.0).sub(TSL.smoothstep(0.7, 1.0, TSL.length(n)));
  // The track lies behind the head (lower y), narrows and dries with distance.
  const behind = TSL.float(1.0).sub(TSL.smoothstep(-0.02, 0.06, f.y.sub(dp.y)));
  const age = TSL.clamp(dp.y.sub(f.y).div(0.9), 0.0, 1.0);
  const track = TSL.float(1.0).sub(TSL.smoothstep(0.03, TSL.float(0.16).mul(TSL.float(1.0).sub(age.mul(0.6))), ds.x.abs()))
    .mul(behind)
    .mul(TSL.float(1.0).sub(age));
  // Beads the head sheds along the track.
  const gy6 = g.y.mul(6.0);
  const gy6f = TSL.floor(gy6);
  const tq = TSL.vec2(
    ds.x.add(h11(gy6f.add(cid)).sub(0.5).mul(0.1)),
    TSL.fract(gy6).sub(0.5).mul(1.4)
  ).div(0.11);
  const shed = TSL.float(1.0).sub(TSL.smoothstep(0.7, 1.0, TSL.length(tq)))
    .mul(behind)
    .mul(TSL.float(1.0).sub(age))
    .mul(TSL.step(0.4, h21(TSL.vec2(gy6f, cid))));
  return TSL.vec4(TSL.select(head.greaterThan(shed), n, tq), TSL.max(head, shed).mul(on), track.mul(on));
}).setLayout({
  name: 'fx_runners',
  type: 'vec4',
  inputs: [
    { name: 'p', type: 'vec2' },
    { name: 't', type: 'float' },
    { name: 'amount', type: 'float' },
    { name: 'cells', type: 'vec2' },
    { name: 'speed', type: 'float' },
  ],
});

// ---- Frost. Each cell of a jittered grid grows one feather: a spine with barbs
// leaving it at sixty degrees, and finer barbs off those. Returns x: ice, y: facet shade.
const feathers = TSL.Fn(([q, scale]) => {
  const g = q.mul(scale);
  const id = TSL.floor(g);
  const f = TSL.fract(g);
  const best = TSL.float(9.0).toVar();
  const bc = TSL.vec2(0.0).toVar();
  const bid = TSL.vec2(0.0).toVar();

  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const o = TSL.vec2(i, j);
      const c = o.add(h22(id.add(o).add(scale))).sub(f);
      const d = TSL.dot(c, c);
      TSL.If(d.lessThan(best), () => {
        best.assign(d);
        bc.assign(c.negate());
        bid.assign(id.add(o));
      });
    }
  }

  const a = h21(bid.add(scale)).mul(6.2832);
  const sd = TSL.float(1.0).toVar();
  const dir = TSL.vec2(a.cos(), a.sin());
  const along = TSL.dot(bc, dir);
  const across = TSL.dot(bc, TSL.vec2(dir.y.negate(), dir.x)).toVar();
  TSL.If(across.lessThan(0.0), () => {
    sd.assign(-1.0);
    across.assign(across.negate());
  });
  const spine = TSL.exp(across.mul(-60.0));
  // Barbs: lines at 60 degrees to the spine, evenly spaced along it, fading outward.
  const u = along.mul(0.866).sub(across.mul(0.5));
  const v = along.mul(0.5).add(across.mul(0.866));
  const k = TSL.fract(u.mul(9.0).add(h21(bid).mul(3.0))).sub(0.5);
  const barb = TSL.exp(k.abs().mul(-22.0)).mul(TSL.exp(across.mul(-3.5)));
  // Second order: barbs on the barbs.
  const k2 = TSL.fract(v.mul(26.0).add(sd.mul(0.25))).sub(0.5);
  const fine = TSL.exp(k2.abs().mul(-16.0)).mul(TSL.exp(k.abs().mul(-5.0))).mul(TSL.exp(across.mul(-4.5))).mul(0.7);
  return TSL.vec2(TSL.max(spine, TSL.max(barb, fine)), h21(bid.add(5.0).add(sd)));
}).setLayout({
  name: 'fx_feathers',
  type: 'vec2',
  inputs: [
    { name: 'q', type: 'vec2' },
    { name: 'scale', type: 'float' },
  ],
});

// Water and frost live on the windshield, not on the screen. In cockpit view the aircraft's
// glazing (the hull shell, cut to the window openings by its mask) is drawn from the pilot's eye
// into a small MRT target that records, per pixel, the position on the glass in meters along and
// around the hull.
export function createGlassNodes(u) {
  const { tMask, uBase } = u;
  const mv = TSL.modelViewMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0));
  const vertexNode = TSL.cameraProjectionMatrix.mul(mv);
  const vHull = TSL.varying(TSL.uv(), 'vHull');
  const vObj = TSL.varying(TSL.positionLocal, 'vObj');
  const vZ = TSL.varying(mv.z.negate(), 'vZ');
  const vNz = TSL.varying(TSL.normalLocal.z, 'vNz');

  const compute = TSL.Fn(() => {
    // Compute derivatives & LOD sample in uniform control flow before discarding non-glass pixels.
    // The windshield leans back, so a meter of hull station is more than a meter of glass.
    const k = TSL.float(1.0).div(TSL.sqrt(TSL.max(TSL.float(1.0).sub(vNz.mul(vNz)), 0.25)));
    const p = TSL.vec2(vObj.z.sub(uBase).mul(k), vHull.y.sub(0.5).mul(4.0));
    const grad = TSL.vec4(TSL.dFdx(p), TSL.dFdy(p));
    const mask = tMask.sample(vHull).g;
    const maskLo = tMask.sample(vHull).level(6.5).g;
    TSL.If(mask.lessThan(0.5), () => {
      TSL.Discard();
    });
    const outGlass = TSL.vec4(p, vZ.mul(TSL.select(vNz.lessThan(-0.25), 1.0, -1.0)), maskLo);
    return GlassOut(outGlass, grad);
  })();

  const res = compute.toVar();
  return {
    vertexNode,
    fragmentNode: TSL.outputStruct(res.get('glass'), res.get('grad')),
  };
}

export function createFinalFragment(u, { chroma = true } = {}) {
  const CHROMA = !!chroma;
  const {
    tHdr, tBloom, tWide, tBlur, tDrop, tAvg, tRays, tDof, tVel, tDirt, tStreak, tCloud, tGlass, tGlassD, tDepth,
    uInset, uOutset, uSunCol, uWB, uSun, uAspect, uSunOn,
    uTime, uExposure, uBloom, uGlow, uFlash, uRayGain, uFlare, uGlare,
    uNF, uWet, uGlassOn, uAir, uMist, uIce, uVignette, uChroma, uDistort,
    uDofOn, uDeep, uDirt, uStreak, uHalation, uClarity, uGrade, uMurk,
  } = u;

  // How much of the sun's disk is in view: a few taps of the sky mask around it, computed per vertex.
  const vSunVis = TSL.varying(TSL.Fn(() => {
    const v = TSL.float(0.0).toVar();
    TSL.If(uSunOn.greaterThan(0.0), () => {
      TSL.Loop({ start: TSL.int(0), end: TSL.int(9), type: 'int' }, ({ i }) => {
        const fi = TSL.float(i);
        const a = fi.mul(2.399963);
        const r = TSL.sqrt(fi.div(9.0)).mul(0.012);
        const suv = uSun.add(TSL.vec2(a.cos().div(uAspect), a.sin()).mul(r));
        const oob = suv.x.lessThan(0.0).or(suv.x.greaterThan(1.0)).or(suv.y.lessThan(0.0)).or(suv.y.greaterThan(1.0));
        v.addAssign(TSL.select(oob, TSL.float(0.0), tHdr.sample(suv).level(0.0).a));
      });
      v.divAssign(9.0);
    });
    return v.mul(uSunOn);
  })(), 'vSunVis');

  return TSL.Fn(() => {
    const baseUv = TSL.screenUV;
    const ac = TSL.vec2(uAspect, 1.0);

    // ---- The lens: a little barrel distortion, color fringes toward the corners.
    const lq = baseUv.sub(0.5).mul(ac);
    const r2 = TSL.dot(lq, lq);
    const r2c = uAspect.mul(uAspect).add(1.0).mul(0.25);
    const uv = TSL.vec2(0.5).add(
      baseUv.sub(0.5).mul(TSL.float(1.0).add(uDistort.mul(r2))).div(TSL.float(1.0).add(uDistort.mul(r2c)))
    ).toVar();

    // ---- Rain and frost on the cockpit glass.
    const drop = TSL.vec4(0.0).toVar(); // xy: position inside the drop as seen on screen (+y up), z: coverage
    const mist = TSL.float(0.0).toVar();
    const trail = TSL.float(0.0).toVar();
    const frost = TSL.float(0.0).toVar();
    const ice = TSL.float(0.0).toVar();
    const facet = TSL.float(0.0).toVar();

    const G = TSL.select(uGlassOn.greaterThan(0.5), tGlass.sample(uv).level(0), TSL.vec4(0.0));
    TSL.If(G.a.greaterThan(0.0), () => {
      const D = tGlassD.sample(uv).level(0);
      const zg = G.z.abs();
      const det = D.x.mul(D.w).sub(D.y.mul(D.z));
      const depthZ = uNF.x.mul(uNF.y).div(uNF.y.sub(tDepth.sample(uv).x.mul(uNF.y.sub(uNF.x))));
      // Glass shows only where it is the nearest thing; water keeps clear of the seal around each pane.
      const open = TSL.smoothstep(zg.sub(0.05), zg.add(0.03), depthZ).mul(TSL.smoothstep(0.5, 0.66, G.a));

      TSL.If(open.greaterThan(0.0).and(det.abs().greaterThan(1.0e-14)), () => {
        const ws = G.z.greaterThan(0.0);
        const p = G.xy;
        // Explicit inverse of mat2(D.xy, D.zw): meters on the glass -> screen pixels (+x right, +y up).
        const toPx = (v) => TSL.vec2(D.w.mul(v.x).sub(D.z.mul(v.y)), D.x.mul(v.y).sub(D.y.mul(v.x))).div(det);
        const fine = TSL.float(1.0).sub(TSL.smoothstep(0.0012, 0.003, TSL.sqrt(det.abs())));
        const sd = TSL.select(p.y.lessThan(0.0), TSL.float(-1.0), TSL.float(1.0));
        const dir = TSL.vec2(0.0).toVar();
        const flow = TSL.vec2(0.0, -1.0).toVar();
        const q = p.toVar();

        const applyDrop = (b, ex, ey, yMul) => {
          TSL.If(b.z.greaterThan(drop.z), () => {
            drop.assign(b);
            dir.assign(ex.mul(b.x).add(ey.mul(b.y.mul(yMul))));
          });
        };

        TSL.If(uWet.greaterThan(0.004), () => {
          const amt = TSL.clamp(uWet, 0.0, 1.0).mul(TSL.select(ws, TSL.float(1.0), TSL.float(0.55)));
          const heavy = TSL.smoothstep(0.55, 1.0, uWet);
          const wind = TSL.smoothstep(9.0, 26.0, uAir);

          TSL.If(wind.lessThan(0.97), () => {
            const ex = TSL.select(ws, TSL.vec2(0.0, 1.0), TSL.vec2(1.0, 0.0));
            const ey = TSL.select(ws, TSL.vec2(-1.0, 0.0), TSL.vec2(0.0, sd));
            const qg = TSL.vec2(TSL.dot(p, ex), TSL.dot(p, ey));
            const a = amt.mul(TSL.float(1.0).sub(wind));
            applyDrop(beads(qg, TSL.float(34.0), a.mul(0.42), uTime, TSL.float(1.15), TSL.float(0.03)), ex, ey, 1.15);
            applyDrop(beads(qg.add(3.3), TSL.float(70.0), a.mul(0.5), uTime.mul(1.2), TSL.float(1.0), TSL.float(0.02)), ex, ey, 1.0);
            applyDrop(beads(qg.add(7.31), TSL.float(150.0), a.mul(0.55).mul(fine), uTime.mul(1.5), TSL.float(1.0), TSL.float(0.0)), ex, ey, 1.0);
            const r1 = runners(qg, uTime, a.mul(0.6), TSL.vec2(60.0, 7.5), TSL.float(0.22));
            trail.assign(TSL.max(trail, r1.w));
            applyDrop(r1, ex, ey, 1.6);
            const r2r = runners(qg.add(3.17), uTime.mul(1.2), a.mul(0.5), TSL.vec2(105.0, 12.0), TSL.float(0.3));
            trail.assign(TSL.max(trail, r2r.w));
            applyDrop(r2r, ex, ey, 1.6);
            flow.assign(ey);
            q.assign(qg);
          });

          TSL.If(wind.greaterThan(0.03), () => {
            const ex = TSL.vec2(0.0).toVar();
            const ey = TSL.vec2(0.0).toVar();
            const qw = TSL.vec2(0.0).toVar();
            const a = amt.mul(wind).toVar();
            TSL.If(ws, () => {
              const rel = p.sub(TSL.vec2(-0.3, 0.0));
              const rr = TSL.max(TSL.length(rel), 1.0e-3);
              ey.assign(rel.div(rr));
              ex.assign(TSL.vec2(ey.y.negate(), ey.x));
              qw.assign(TSL.vec2(TSL.atan(rel.y, rel.x.add(1.0e-6)).mul(0.6), rr));
              // The propwash scours a patch low in the middle of the screen nearly dry.
              const pd = p.sub(TSL.vec2(0.1, 0.0));
              a.mulAssign(TSL.float(1.0).sub(TSL.exp(TSL.dot(pd, pd).negate().div(0.045)).mul(0.75)));
            }).Else(() => {
              ey.assign(TSL.normalize(TSL.vec2(1.0, sd.mul(0.16))));
              ex.assign(TSL.vec2(ey.y.negate(), ey.x));
              qw.assign(TSL.vec2(TSL.dot(p, ex), TSL.dot(p, ey)));
            });
            const st = TSL.float(1.0).add(wind.mul(2.0));
            const sp = TSL.float(0.5).add(wind.mul(2.2));
            applyDrop(beads(qw, TSL.float(34.0), a.mul(0.4), uTime, st, sp.mul(0.5)), ex, ey, st);
            applyDrop(beads(qw.add(3.3), TSL.float(70.0), a.mul(0.45), uTime.mul(1.2), st, sp.mul(0.35)), ex, ey, st);
            applyDrop(beads(qw.add(7.31), TSL.float(150.0), a.mul(0.5).mul(fine), uTime.mul(1.5), TSL.float(1.0).add(st.sub(1.0).mul(0.5)), sp.mul(0.2)), ex, ey, 1.0);
            const r1 = runners(qw, uTime, a.mul(0.7), TSL.vec2(60.0, 7.5), sp.add(0.25));
            trail.assign(TSL.max(trail, r1.w));
            applyDrop(r1, ex, ey, 1.6);
            const r2r = runners(qw.add(3.17), uTime.mul(1.2), a.mul(0.55), TSL.vec2(105.0, 12.0), sp.mul(1.3).add(0.35));
            trail.assign(TSL.max(trail, r2r.w));
            applyDrop(r2r, ex, ey, 1.6);
            TSL.If(wind.greaterThan(0.5), () => {
              flow.assign(ey);
              q.assign(qw);
            });
          });

          // Heavy rain sheets: the whole pane swims before any single drop is seen.
          const sheetShift = uTime.negate().mul(TSL.float(0.5).add(wind.mul(2.0)));
          const qSheet = q.mul(TSL.vec2(11.0, 3.2));
          const sw = TSL.vec2(
            fbm(qSheet.add(TSL.vec2(0.0, sheetShift))),
            fbm(qSheet.add(TSL.vec2(31.0, sheetShift)))
          ).sub(0.5);
          uv.addAssign(sw.mul(0.02).mul(heavy).mul(open).div(ac));

          // What the drop looks like from here: its outline on the glass, turned into screen directions (+y up).
          const s = toPx(dir);
          drop.xy.assign(s.mul(TSL.length(drop.xy).div(TSL.max(TSL.length(s), 1.0e-6))));
          drop.z.mulAssign(open);
          trail.mulAssign(open);
          mist.assign(
            uMist.mul(TSL.float(1.0).sub(TSL.clamp(TSL.max(drop.z, trail).mul(1.5), 0.0, 1.0)))
              .add(heavy.mul(0.35))
              .mul(open)
          );
          // A wet track bends the view a touch; convert +y-up screen flow into top-left screenUV.
          const sFlow = TSL.normalize(toPx(flow).add(TSL.vec2(1.0e-6, 0.0)));
          uv.addAssign(TSL.vec2(sFlow.x.negate(), sFlow.y).mul(trail).mul(0.004).mul(TSL.float(1.0).sub(drop.z)).div(ac));
        });

        // Frost feathers in from the edge of each pane; the middle is the last to go.
        TSL.If(uIce.greaterThan(0.01), () => {
          const edge = TSL.float(1.0).sub(TSL.smoothstep(0.5, 0.97, G.a));
          const th = TSL.float(1.0).sub(uIce.mul(1.05));
          frost.assign(TSL.smoothstep(th.sub(0.1), th.add(0.25), edge.add(fbm(p.mul(9.0)).sub(0.5).mul(0.7))).mul(open));
          TSL.If(frost.greaterThan(0.002), () => {
            const p30 = p.mul(30.0);
            const pw = p.add(TSL.vec2(vnoise(p30), vnoise(p30.add(41.0))).sub(0.5).mul(0.006));
            const f1 = feathers(pw, TSL.float(16.0));
            const f2 = feathers(pw.add(3.7), TSL.float(38.0));
            ice.assign(TSL.clamp(
              TSL.max(f1.x, f2.x.mul(0.8).mul(fine)).mul(TSL.smoothstep(0.0, 0.5, frost))
                .add(TSL.smoothstep(0.55, 1.0, frost).mul(0.5)),
              0.0,
              1.0
            ));
            facet.assign(TSL.mix(f1.y, f2.y, TSL.step(f1.x, f2.x.mul(0.8))));
            uv.addAssign(TSL.vec2(facet, TSL.fract(facet.mul(7.3))).sub(0.5).mul(0.012).mul(frost).mul(ice.add(0.4)));
          });
        });
      });
    });

    // ---- Color fringes toward the corners.
    const col = (CHROMA
      ? (() => {
        const cd = uv.sub(0.5).mul(r2).mul(uChroma);
        return TSL.vec3(tHdr.sample(uv.add(cd)).level(0).r, tHdr.sample(uv).level(0).g, tHdr.sample(uv.sub(cd)).level(0).b);
      })()
      : tHdr.sample(uv).level(0).rgb
    ).toVar();

    // Depth of field: the blurred layer is premultiplied by how much of the sharp image it replaces.
    TSL.If(uDofOn.greaterThan(0.5), () => {
      const hp = TSL.vec2(0.5).div(TSL.vec2(TSL.textureSize(tDof, TSL.int(0))));
      const dof = tDof.sample(uv.add(hp)).level(0)
        .add(tDof.sample(uv.sub(hp)).level(0))
        .add(tDof.sample(uv.add(TSL.vec2(hp.x, hp.y.negate()))).level(0))
        .add(tDof.sample(uv.add(TSL.vec2(hp.x.negate(), hp.y))).level(0))
        .mul(0.25);
      col.assign(col.mul(TSL.float(1.0).sub(dof.a)).add(dof.rgb));
    });

    const blur = tBlur.sample(uv).level(0).rgb;
    const avg = tAvg.sample(baseUv).level(0).rgb;
    // A pixel the scene broke (NaN, infinite) is replaced by its surroundings instead of flashing.
    const bad = TSL.floatBitsToUint(col).bitAnd(EXP_MASK3).equal(EXP_MASK3);
    const csum = col.x.add(col.y).add(col.z);
    TSL.If(bad.x.or(bad.y).or(bad.z).or(csum.lessThan(1.0e5).not()), () => {
      col.assign(blur);
    });
    TSL.If(mist.add(frost).greaterThan(0.003), () => {
      col.assign(TSL.mix(col, blur, TSL.clamp(mist.add(frost.mul(0.85)), 0.0, 1.0)));
    });

    // A drop is a tiny wide-angle lens: inside it the whole view hangs upside down,
    // bright sky at the bottom, ringed by a dark rim where the light is thrown clear.
    TSL.If(drop.z.greaterThan(0.001), () => {
      const l = TSL.length(drop.xy);
      // drop.xy has +y up; convert to top-left screenUV so top of drop samples bottom of scene and vice versa.
      const duv = TSL.mix(baseUv, TSL.vec2(0.5), 0.6)
        .add(TSL.vec2(drop.x.negate(), drop.y).mul(TSL.float(0.34).add(l.mul(l).mul(0.2))).mul(TSL.vec2(0.75, 1.0)));
      const inside = tDrop.sample(TSL.clamp(duv, 0.02, 0.98)).level(0).rgb;
      // The rim is darkest along the top, where the upside-down ground meets the edge.
      const rim = TSL.smoothstep(0.45, 1.0, l).mul(TSL.float(0.6).add(drop.y.mul(0.4).div(TSL.max(l, 0.01))));
      const glint = TSL.pow(TSL.max(TSL.float(1.0).sub(TSL.length(drop.xy.sub(TSL.vec2(-0.3, 0.4))).mul(4.5)), 0.0), 2.0);
      // Top of screen (sky) is y = 0.08 in top-left screenUV.
      const skyAvg = tAvg.sample(TSL.vec2(0.5, 0.08)).level(0).rgb;
      const dc = inside.mul(TSL.float(1.0).sub(rim.mul(rim).mul(0.65)))
        .add(avg.mul(0.05))
        .add(skyAvg.mul(glint).mul(1.2));
      col.assign(TSL.mix(col, dc, drop.z));
    });

    // ---- Bloom: a share of the picture is replaced by its own blur.
    const bloom = tBloom.sample(uv).level(0).rgb;
    const wide = tWide.sample(uv).level(0).rgb;
    col.assign(TSL.mix(col, bloom, uBloom));
    // Fog and cloud between the lens and the ground do the same to whatever shines through them.
    const murk = TSL.select(
      uDeep.greaterThan(0.5),
      TSL.float(1.0).sub(tCloud.sample(uv).level(0).a).mul(TSL.step(tVel.sample(uv).level(0).a, 62000.0)),
      TSL.float(0.0)
    );
    col.assign(TSL.mix(col, wide, TSL.clamp(uGlow.add(uMurk.mul(murk).mul(TSL.float(1.0).sub(murk.mul(0.6)))), 0.0, 0.7)));
    // Halation: light that crosses the film and bounces back comes out red, hugging the highlights.
    col.addAssign(TSL.max(blur.sub(col), 0.0).mul(TSL.vec3(1.0, 0.3, 0.08)).mul(uHalation));
    // Dust and smears on the front element catch whatever is bright.
    const dirt = tDirt.sample(baseUv).level(0).rgb;
    col.addAssign(TSL.max(wide.sub(avg.mul(1.2)), 0.0).mul(dirt).mul(uDirt));
    col.addAssign(tStreak.sample(baseUv).level(0).rgb.mul(TSL.vec3(0.55, 0.75, 1.0)).mul(uStreak));

    // ---- Shafts of light and lens flare, both gated by how much sun is actually visible.
    const rays = tRays.sample(baseUv).level(0).r;
    const airDepth = TSL.select(
      uDeep.greaterThan(0.5),
      TSL.float(1.0).sub(TSL.exp(tVel.sample(uv).level(0).a.negate().div(900.0))),
      TSL.float(1.0)
    );
    col.addAssign(uSunCol.mul(rays).mul(rays).mul(uRayGain).mul(airDepth));

    TSL.If(vSunVis.greaterThan(0.002), () => {
      const sd = baseUv.sub(uSun).mul(ac);
      const cdir = TSL.vec2(0.5).sub(uSun).mul(ac);
      const r = TSL.length(sd);
      const ang = TSL.atan(sd.y.negate(), sd.x.add(1.0e-6));
      // Starburst: diffraction off a seven-bladed iris gives fourteen spikes, no two quite alike.
      const sp = ang.mul(7.0).add(0.4).cos().abs();
      const star = TSL.pow(sp, 90.0).mul(TSL.float(0.6).add(ang.mul(3.0).add(1.0).cos().mul(0.4))).mul(TSL.exp(r.mul(-6.0))).mul(0.5)
        .add(TSL.pow(ang.mul(3.5).add(1.3).cos().abs(), 240.0).mul(TSL.exp(r.mul(-4.2))).mul(0.25));
      const fl = uSunCol.mul(star.add(TSL.exp(r.mul(r).mul(-60.0)).mul(0.5))).toVar();
      // Ghosts strung along the line from the sun through the center of the lens.
      const g1 = TSL.length(sd.sub(cdir.mul(1.45)));
      const g2 = TSL.length(sd.sub(cdir.mul(1.9)));
      const g3 = TSL.length(sd.sub(cdir.mul(0.55)));
      const g4 = TSL.length(sd.sub(cdir.mul(2.6)));
      fl.addAssign(TSL.vec3(0.5, 0.75, 1.0).mul(TSL.float(1.0).sub(TSL.smoothstep(0.03, 0.05, g1))).mul(0.05));
      fl.addAssign(TSL.vec3(1.0, 0.7, 0.4).mul(TSL.float(1.0).sub(TSL.smoothstep(0.075, 0.085, g2))).mul(TSL.smoothstep(0.02, 0.085, g2)).mul(0.045));
      fl.addAssign(TSL.vec3(0.6, 1.0, 0.7).mul(TSL.float(1.0).sub(TSL.smoothstep(0.0, 0.022, g3))).mul(0.07));
      fl.addAssign(TSL.vec3(0.8, 0.6, 1.0).mul(TSL.float(1.0).sub(TSL.smoothstep(0.1, 0.16, g4))).mul(0.02));
      const hr = r.sub(0.42).mul(16.0);
      const halo = TSL.exp(hr.mul(hr).negate());
      const s2 = ang.mul(2.0).sin();
      fl.addAssign(TSL.vec3(TSL.float(1.0).add(s2.mul(0.4)), 0.9, TSL.float(0.8).sub(s2.mul(0.3))).mul(halo).mul(0.02));
      const sunL = TSL.dot(uSunCol, TSL.vec3(0.3, 0.5, 0.2));
      col.addAssign(fl.mul(vSunVis).mul(uFlare).mul(sunL));
      // Veiling glare: with the sun in frame, stray light lifts the whole picture and washes the blacks.
      const rr = r.mul(r);
      col.addAssign(uSunCol.mul(vSunVis).mul(uGlare).mul(
        TSL.vec3(TSL.float(0.01).div(rr.mul(9.0).add(1.0))).add(dirt.mul(0.2).div(rr.mul(30.0).add(1.0)))
      ));
    });

    TSL.If(frost.greaterThan(0.0), () => {
      // Ice scatters: a milky veil, with the crystals themselves catching the light.
      col.assign(TSL.mix(col, avg.mul(1.25).add(0.012), frost.mul(TSL.float(0.35).add(ice.mul(0.4)))));
      col.addAssign(avg.mul(1.3).add(blur.mul(0.5)).add(0.025).mul(ice).mul(frost).mul(TSL.float(0.3).add(facet.mul(facet).mul(0.8))));
    });
    col.addAssign(TSL.vec3(0.7, 0.78, 1.0).mul(uFlash));

    // ---- Print. Local contrast first, while the light is still linear.
    col.mulAssign(TSL.pow(TSL.clamp(luma(col).add(0.002).div(luma(wide).add(0.002)), 0.5, 2.0), uClarity));
    // Natural fall-off toward the corners of the frame.
    const vq = baseUv.sub(0.5).mul(TSL.vec2(1.3, 1.0));
    const vg = TSL.float(1.0).add(TSL.dot(vq, vq).mul(uVignette));
    col.divAssign(vg.mul(vg));
    // Exposure, white balance, then the film curve.
    col.assign(TSL.max(col.mul(uExposure).mul(uWB), 0.0));
    col.assign(uOutset.mul(curve(uInset.mul(col))));
    col.assign(TSL.pow(TSL.clamp(col, 0.0, 1.0), TSL.vec3(1.0 / 2.2)));
    // Grade: a touch more contrast and color, cooler shadows, warmer highlights.
    const l = luma(col);
    col.assign(TSL.mix(TSL.vec3(l), col, TSL.float(1.0).add(uGrade.mul(0.06))));
    col.assign(TSL.mix(col, col.mul(col).mul(TSL.vec3(3.0).sub(col.mul(2.0))), 0.12));
    const invL = TSL.float(1.0).sub(l);
    col.addAssign(
      TSL.vec3(-0.010, 0.001, 0.014).mul(invL).mul(invL)
        .add(TSL.vec3(0.012, 0.004, -0.010).mul(l).mul(l))
        .mul(uGrade)
    );
    col.assign(TSL.clamp(col, 0.0, 1.0));
    return TSL.vec4(col, TSL.dot(col, TSL.vec3(0.299, 0.587, 0.114)));
  })();
}

export function createStreakFragment(u) {
  const { tSrc, uStep, uThreshold } = u;

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const acc = TSL.vec3(0.0).toVar();
    const ws = TSL.float(0.0).toVar();

    TSL.Loop({ start: TSL.int(-6), end: TSL.int(7), type: 'int' }, ({ i }) => {
      const fi = TSL.float(i);
      const w = TSL.exp(fi.mul(fi).negate().div(14.0));
      const c = tSrc.sample(uv.add(uStep.mul(fi))).level(0).rgb;
      acc.addAssign(TSL.max(c.sub(uThreshold), 0.0).mul(w));
      ws.addAssign(w);
    });

    return TSL.vec4(acc.div(ws), 1.0);
  })();
}

export function createOutFragment(u) {
  const { tSrc, uTexel, uTime, uGrain, uSharp, uFxaa } = u;

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const m = tSrc.sample(uv).level(0);
    const col = m.rgb.toVar();

    // Edges are smoothed here only when the temporal filter is off (uFxaa 1).
    const lNW = TSL.float(0.0).toVar();
    const lNE = TSL.float(0.0).toVar();
    const lSW = TSL.float(0.0).toVar();
    const lSE = TSL.float(0.0).toVar();
    const lMin = TSL.float(0.0).toVar();
    const lMax = TSL.float(0.0).toVar();

    TSL.If(uFxaa.greaterThan(0.5), () => {
      lNW.assign(tSrc.sample(uv.add(TSL.vec2(-1.0, -1.0).mul(uTexel))).level(0).a);
      lNE.assign(tSrc.sample(uv.add(TSL.vec2(1.0, -1.0).mul(uTexel))).level(0).a);
      lSW.assign(tSrc.sample(uv.add(TSL.vec2(-1.0, 1.0).mul(uTexel))).level(0).a);
      lSE.assign(tSrc.sample(uv.add(TSL.vec2(1.0, 1.0).mul(uTexel))).level(0).a);
      lMin.assign(TSL.min(m.a, TSL.min(TSL.min(lNW, lNE), TSL.min(lSW, lSE))));
      lMax.assign(TSL.max(m.a, TSL.max(TSL.max(lNW, lNE), TSL.max(lSW, lSE))));
    });

    TSL.If(uFxaa.greaterThan(0.5).and(lMax.sub(lMin).greaterThan(TSL.max(0.035, lMax.mul(0.11)))), () => {
      const dir0 = TSL.vec2(lNW.add(lNE).sub(lSW.add(lSE)).negate(), lNW.add(lSW).sub(lNE.add(lSE)));
      const reduce = TSL.max(lNW.add(lNE).add(lSW).add(lSE).mul(0.03125), 0.0078125);
      const dir = TSL.clamp(dir0.div(TSL.min(dir0.x.abs(), dir0.y.abs()).add(reduce)), -8.0, 8.0).mul(uTexel);
      const a = tSrc.sample(uv.add(dir.mul(1.0 / 3.0 - 0.5))).level(0).rgb
        .add(tSrc.sample(uv.add(dir.mul(2.0 / 3.0 - 0.5))).level(0).rgb)
        .mul(0.5);
      const b4 = tSrc.sample(uv.sub(dir.mul(0.5))).level(0)
        .add(tSrc.sample(uv.add(dir.mul(0.5))).level(0))
        .mul(0.5);
      const b = a.mul(0.5).add(b4.rgb.mul(0.5));
      const lB = TSL.dot(b, TSL.vec3(0.299, 0.587, 0.114));
      col.assign(TSL.select(lB.lessThan(lMin).or(lB.greaterThan(lMax)), a, b));
    }).ElseIf(uSharp.greaterThan(0.0), () => {
      // Contrast-adaptive sharpening on everything the edge filter left alone.
      const n = tSrc.sample(uv.add(TSL.vec2(0.0, uTexel.y))).level(0).rgb;
      const s = tSrc.sample(uv.sub(TSL.vec2(0.0, uTexel.y))).level(0).rgb;
      const e = tSrc.sample(uv.add(TSL.vec2(uTexel.x, 0.0))).level(0).rgb;
      const w = tSrc.sample(uv.sub(TSL.vec2(uTexel.x, 0.0))).level(0).rgb;
      const mn = TSL.min(col, TSL.min(TSL.min(n, s), TSL.min(e, w)));
      const mx = TSL.max(col, TSL.max(TSL.max(n, s), TSL.max(e, w)));
      const amp0 = TSL.clamp(TSL.min(mn, TSL.vec3(1.0).sub(mx)).div(TSL.max(mx, 1.0e-3)), 0.0, 1.0);
      const amp = TSL.mix(amp0, TSL.sqrt(amp0), 0.5);
      const k = amp.negate().mul(uSharp);
      col.assign(TSL.clamp(col.add(n.add(s).add(e).add(w).mul(k)).div(TSL.max(TSL.vec3(1.0).add(k.mul(4.0)), TSL.vec3(0.05))), mn, mx));
    });

    // Grain: silver, not pixels. A little coarser than the pixel grid, strongest in the
    // lower mid-tones, nearly gone in clean highlights; then a dither to hide banding in skies.
    const gp = TSL.screenCoordinate.xy.add(TSL.fract(TSL.vec2(7.13, 3.71).mul(uTime)).mul(311.0));
    const n = h21(gp).mul(0.4).add(
      h21(gp.add(TSL.vec2(1.0, 0.0)))
        .add(h21(gp.add(TSL.vec2(0.0, 1.0))))
        .add(h21(gp.add(TSL.vec2(1.0, 1.0))))
        .mul(0.2)
    );
    // Triangular-PDF (TPDF) animated dither eliminates 8-bit sky/cloud/haze banding on final canvas output.
    const d1 = h21(TSL.screenCoordinate.xy.add(TSL.fract(uTime.mul(13.7)).mul(197.0)));
    const d2 = h21(TSL.screenCoordinate.xy.mul(1.37).add(91.0).add(TSL.fract(uTime.mul(7.9)).mul(263.0)));
    const dither = d1.add(d2).sub(1.0).div(255.0);
    const l = TSL.dot(col, TSL.vec3(0.299, 0.587, 0.114));
    const resp = TSL.float(0.35).add(TSL.sqrt(TSL.max(l, 0.0)).mul(TSL.float(1.0).sub(l)).mul(1.5))
      .mul(TSL.float(1.0).sub(l.mul(l).mul(0.55)));
    const tint = TSL.vec3(1.0).add(TSL.vec3(h21(gp.add(13.0)), h21(gp.add(29.0)), h21(gp.add(43.0))).sub(0.5).mul(0.5));
    col.addAssign(n.sub(0.5).mul(1.5).mul(uGrain).mul(resp).mul(tint).add(dither));
    return TSL.vec4(col, 1.0);
  })();
}

/** Smudges, dust and a few wiped streaks on the front of the lens. Light only; bright sources pick it out. */
export function makeLensDirt(w = 512, h = 288) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d'), rnd = mulberry32(90210);
  g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
  g.globalCompositeOperation = 'lighter';
  const blob = (x, y, r, a, tint) => {
    const gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, `rgba(${tint},${a})`); gr.addColorStop(0.6, `rgba(${tint},${a * 0.45})`); gr.addColorStop(1, `rgba(${tint},0)`);
    g.fillStyle = gr; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
  };
  const tint = () => `${200 + Math.round(rnd() * 55)},${200 + Math.round(rnd() * 55)},${200 + Math.round(rnd() * 55)}`;
  for (let i = 0; i < 70; i++) blob(rnd() * w, rnd() * h, 14 + rnd() * 60, 0.02 + rnd() * 0.05, tint());       // greasy smudges
  for (let i = 0; i < 260; i++) blob(rnd() * w, rnd() * h, 2 + rnd() * 7, 0.05 + rnd() * 0.16, tint());        // out-of-focus dust
  for (let i = 0; i < 500; i++) blob(rnd() * w, rnd() * h, 0.6 + rnd() * 1.6, 0.1 + rnd() * 0.3, tint());      // specks
  g.lineCap = 'round';
  for (let i = 0; i < 9; i++) {                                                                               // wipe marks
    const x = rnd() * w, y = rnd() * h, a = rnd() * 6.283, len = 40 + rnd() * 120;
    g.strokeStyle = `rgba(255,255,255,${0.012 + rnd() * 0.02})`; g.lineWidth = 3 + rnd() * 9;
    g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + Math.cos(a) * len * 0.5 + (rnd() - 0.5) * 30, y + Math.sin(a) * len * 0.5 + (rnd() - 0.5) * 30, x + Math.cos(a) * len, y + Math.sin(a) * len); g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace; t.minFilter = THREE.LinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = false;
  return t;
}
