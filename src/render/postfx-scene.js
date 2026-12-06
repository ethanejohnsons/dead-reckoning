// Depth-aware half of the post stack: the passes that need to know where things
// are, not just what color they came out.
//
//   createAOFragment     horizon-based ambient occlusion at half resolution
//   createSceneFragment  applies the occlusion, mirrors the world in open water, bends the
//                        air behind the exhaust, and writes a motion + depth buffer (MRT)
//   createTAAFragment    temporal anti-aliasing (reprojection, variance clip, sharp history)
//   createMBlurFragment  camera motion blur that leaves the aircraft alone
//   createFocusFragment  autofocus: a 1x1 target that eases toward what is in the middle
//   createTileFragment   widest circle of confusion in each neighborhood
//   createDOFFragment    depth of field as a scatter-as-gather disk blur at half resolution
//
// Depth is three.js's ordinary 0..1 depth; z everywhere below is meters in front
// of the camera. Positions are kept relative to the camera so nothing depends on
// how far from the world origin the flight has wandered.

import * as TSL from 'three/tsl';
import { screenToNdc, ndcToScreen } from './tsl.js';

const linZ = (d, uProj) => uProj.x.mul(uProj.y).div(uProj.y.sub(d.mul(uProj.y.sub(uProj.x))));
const viewPos = (uv, z, uProj) => TSL.vec3(screenToNdc(uv).mul(uProj.zw).mul(z), z.negate());
const ign = (p) => TSL.fract(TSL.float(52.9829189).mul(TSL.fract(TSL.dot(p, TSL.vec2(0.06711056, 0.00583715)))));
const luma = (c) => TSL.dot(c, TSL.vec3(0.2126, 0.7152, 0.0722));

// Not a number, infinite, or absurd: a pixel some scene shader broke. Left alone it would bloom,
// smear through the history and flash; every pass that reads the raw scene checks for it.
// (on the bits as well: some shader compilers assume there are no such numbers and drop isnan() and isinf())
const EXP_MASK3 = TSL.uvec3(0x7F800000);
const EXP_MASK1 = TSL.uint(0x7F800000);

function isBroken(c) {
  const bad = TSL.floatBitsToUint(c).bitAnd(EXP_MASK3).equal(EXP_MASK3);
  const s = c.x.add(c.y).add(c.z);
  return bad.x.or(bad.y).or(bad.z).or(s.lessThan(1.0e5).and(s.greaterThan(-1.0)).not());
}

function isBrokenScalar(x) {
  const bad = TSL.floatBitsToUint(x).bitAnd(EXP_MASK1).equal(EXP_MASK1);
  return bad.or(x.lessThan(1.0e5).and(x.greaterThan(-1.0e5)).not());
}

const SceneOut = TSL.struct({ color: 'vec4', vel: 'vec4' }, 'SceneOut');

export function createAOFragment(u, { slices = 2, steps = 4 } = {}) {
  const SLICES = Math.max(1, slices | 0);
  const STEPS = Math.max(1, steps | 0);
  const { tDepth, uProj, uRes, uFrame } = u;

  return TSL.Fn(() => {
    const out = TSL.vec4(1.0, 60000.0, 0.0, 1.0).toVar();
    const maxPx = TSL.ivec2(uRes).sub(TSL.ivec2(1, 1));
    const p0 = TSL.clamp(TSL.ivec2(TSL.screenUV.mul(uRes)), TSL.ivec2(0, 0), maxPx);
    const d = tDepth.load(p0).x;

    // Position of whatever the depth buffer holds at uv. The lookup is snapped to the center of
    // its texel: on ground seen at a shallow angle, half a texel of mismatch is meters of height.
    const posAt = (uv) => {
      const p = TSL.clamp(TSL.ivec2(uv.mul(uRes)), TSL.ivec2(0, 0), maxPx);
      return viewPos(TSL.vec2(p).add(0.5).div(uRes), linZ(tDepth.load(p).x, uProj), uProj);
    };

    TSL.If(d.lessThan(0.999999), () => {
      const z = linZ(d, uProj);
      TSL.If(z.greaterThan(600.0), () => {
        // not used beyond this (see where it is applied in SCENE_FRAG): nothing to work out
        out.assign(TSL.vec4(1.0, TSL.min(z, 60000.0), 0.0, 1.0));
      }).Else(() => {
        const uvc = TSL.vec2(p0).add(0.5).div(uRes);
        const t = TSL.vec2(1.0).div(uRes);
        const P = viewPos(uvc, z, uProj);
        // Surface normal from depth, each axis taken across whichever neighbor lies on the same surface.
        // In top-left screenUV, +t.y is downward (Pd) and -t.y is upward (Pu), so dy points +Y (up).
        const Pl = posAt(uvc.sub(TSL.vec2(t.x, 0.0)));
        const Pr = posAt(uvc.add(TSL.vec2(t.x, 0.0)));
        const Pd = posAt(uvc.add(TSL.vec2(0.0, t.y)));
        const Pu = posAt(uvc.sub(TSL.vec2(0.0, t.y)));
        const dx = TSL.select(Pl.z.sub(P.z).abs().lessThan(Pr.z.sub(P.z).abs()), P.sub(Pl), Pr.sub(P));
        const dy = TSL.select(Pd.z.sub(P.z).abs().lessThan(Pu.z.sub(P.z).abs()), P.sub(Pd), Pu.sub(P));
        const N = TSL.normalize(TSL.cross(dx, dy).add(TSL.vec3(0.0, 0.0, 1.0e-9)));
        const V = TSL.normalize(P.negate());
        // The radius grows with distance, so it covers the same patch of screen: struts
        // and wing roots up close, a hangar and its apron a few hundred meters off.
        const rW0 = TSL.max(z.mul(0.09), 0.3);
        const rS = TSL.min(rW0.div(z.mul(2.0).mul(uProj.w)), 0.16);
        const rW = rS.mul(z).mul(2.0).mul(uProj.w);
        // The dice are rolled once per pixel and then turned a quarter of the way around each frame,
        // in the order that evens out soonest (0, 2, 1, 3 quarters).
        const fk = TSL.mod(uFrame, 4.0);
        const turn = TSL.mod(fk, 2.0).mul(2.0).add(fk.mul(0.5).floor()).mul(0.25);
        const n1 = TSL.fract(ign(TSL.screenCoordinate.xy).add(turn));
        const n2 = TSL.fract(ign(TSL.screenCoordinate.yx.mul(1.31).add(17.0)).add(TSL.fract(fk.mul(0.75))));
        const asp = TSL.vec2(uRes.y.div(uRes.x), 1.0);
        const vis = TSL.float(0.0).toVar();

        TSL.Loop({ start: TSL.int(0), end: TSL.int(SLICES), type: 'int' }, ({ i }) => {
          const phi = TSL.float(i).add(n1).mul(3.14159265 / SLICES);
          const om = TSL.vec2(phi.cos(), phi.sin());
          const dirV = TSL.vec3(om, 0.0);
          const ortho = dirV.sub(V.mul(TSL.dot(dirV, V)));
          const axis = TSL.normalize(TSL.cross(dirV, V).add(TSL.vec3(1.0e-6, 0.0, 0.0)));
          const pN = N.sub(axis.mul(TSL.dot(N, axis)));
          const pl = TSL.max(TSL.length(pN), 1.0e-5);
          const n = TSL.sign(TSL.dot(ortho, pN)).mul(TSL.acos(TSL.clamp(TSL.dot(pN, V).div(pl), 0.0, 1.0)));
          // Horizons start on the tangent plane, so a flat surface never shades itself.
          const low0 = n.add(1.5707963).cos();
          const low1 = n.sub(1.5707963).cos();
          const hc0 = low0.toVar();
          const hc1 = low1.toVar();

          TSL.Loop({ start: TSL.int(0), end: TSL.int(STEPS), type: 'int' }, ({ i: j }) => {
            const s0 = TSL.float(j).add(n2).div(STEPS);
            const s = TSL.mix(s0, s0.mul(s0), 0.5);
            const o = om.mul(asp).mul(TSL.max(rS.mul(s), TSL.float(1.6).div(uRes.y))); // never the texel we started on
            // Convert view-space +Y (up) step into top-left screenUV (-Y is up).
            const oUv = TSL.vec2(o.x, o.y.negate());
            const h0 = posAt(uvc.add(oUv)).sub(P);
            const h1 = posAt(uvc.sub(oUv)).sub(P);
            const l0 = TSL.max(TSL.length(h0), z.mul(1.0e-6));
            const l1 = TSL.max(TSL.length(h1), z.mul(1.0e-6));
            // Anything further than the radius is somebody else's business: no halo around the aircraft.
            const w0 = TSL.clamp(TSL.float(2.0).sub(l0.mul(2.0).div(rW)), 0.0, 1.0).mul(TSL.step(z.mul(1.0e-5), l0));
            const w1 = TSL.clamp(TSL.float(2.0).sub(l1.mul(2.0).div(rW)), 0.0, 1.0).mul(TSL.step(z.mul(1.0e-5), l1));
            hc0.assign(TSL.max(hc0, TSL.mix(low0, TSL.dot(h0.div(l0), V), w0)));
            hc1.assign(TSL.max(hc1, TSL.mix(low1, TSL.dot(h1.div(l1), V), w1)));
          });

          const a0 = n.add(TSL.clamp(TSL.acos(TSL.clamp(hc1, -1.0, 1.0)).negate().sub(n), -1.5707963, 1.5707963));
          const a1 = n.add(TSL.clamp(TSL.acos(TSL.clamp(hc0, -1.0, 1.0)).sub(n), -1.5707963, 1.5707963));
          vis.addAssign(
            pl.mul(
              n.cos().mul(2.0)
                .add(a0.add(a1).mul(2.0).mul(n.sin()))
                .sub(a0.mul(2.0).sub(n).cos())
                .sub(a1.mul(2.0).sub(n).cos())
            ).mul(0.25)
          );
        });

        out.assign(TSL.vec4(TSL.clamp(vis.div(SLICES), 0.0, 1.0), TSL.min(z, 60000.0), 0.0, 1.0));
      });
    });

    return out;
  })();
}

export function createSceneFragment(u, { ssrSteps = 28, aoOn = true } = {}) {
  const SSR_STEPS = Math.max(0, ssrSteps | 0);
  const AO_ON = !!aoOn;
  const MIRROR_TAPS = 8;
  const {
    tDepth, uProj, uRes, uFrame,
    tHdr, tScene, tAO, tCloud, tDetail,
    uCamRot, uCamRotInv, uPrevVP, uCamDelta, uCamPos, uSunCol,
    uSubInvRot, uSubDRot, uSubInvOff, uSubDOff, uBoxMin, uBoxMax,
    uHeatA, uHeatB,
    uTime, uWind, uFog, uAO, uSSR, uHeat, uRough, uRigid,
  } = u;

  const edgeFade = (uv) => {
    const e = TSL.smoothstep(TSL.vec2(0.0), TSL.vec2(0.07), uv)
      .mul(TSL.vec2(1.0).sub(TSL.smoothstep(TSL.vec2(0.93), TSL.vec2(1.0), uv)));
    return e.x.mul(e.y);
  };

  const zAt = (uv) => linZ(tDepth.sample(uv).x, uProj);

  const compute = TSL.Fn(() => {
    const uv = TSL.screenUV;
    const d = tDepth.sample(uv).x;
    const sky = d.greaterThanEqual(0.999999);
    const z = linZ(d, uProj);
    const vp = viewPos(uv, z, uProj);
    const Prel = uCamRot.mul(vp);

    // Where was this point a frame ago? The world stands still; the aircraft carries its own motion.
    const local = uSubInvRot.mul(Prel).add(uSubInvOff);
    const inBox = local.x.greaterThan(uBoxMin.x)
      .and(local.y.greaterThan(uBoxMin.y))
      .and(local.z.greaterThan(uBoxMin.z))
      .and(local.x.lessThan(uBoxMax.x))
      .and(local.y.lessThan(uBoxMax.y))
      .and(local.z.lessThan(uBoxMax.z));
    const sub = sky.not().and(inBox).toVar();
    const prevRel = TSL.select(sub, uSubDRot.mul(Prel).add(uSubDOff), Prel.add(uCamDelta));
    const clip = uPrevVP.mul(TSL.vec4(prevRel, 1.0));
    const prevUv = ndcToScreen(clip.xy.div(clip.w));
    const vel = TSL.select(clip.w.greaterThan(0.0), uv.sub(prevUv), TSL.vec2(0.0)).toVar();
    // Not told which object is the aircraft: treat whatever is close as riding with the camera.
    TSL.If(z.lessThan(uRigid), () => {
      sub.assign(true);
      vel.assign(TSL.vec2(0.0));
    });
    const outVel = TSL.vec4(
      TSL.clamp(vel, -1.0, 1.0),
      TSL.select(sub, TSL.float(1.0), TSL.float(0.0)),
      TSL.select(sky, TSL.float(65000.0), TSL.min(z, 60000.0))
    );

    // Hot exhaust: the air behind the stacks wobbles whatever is seen through it.
    const sampleUv = uv.toVar();
    TSL.If(uHeat.greaterThan(0.0), () => {
      const off = TSL.vec2(0.0).toVar();
      const asp = TSL.vec2(uRes.x.div(uRes.y), 1.0);
      for (let i = 0; i < 2; i++) {
        const A = uHeatA.element(TSL.int(i));
        const B = uHeatB.element(TSL.int(i));
        TSL.If(A.w.greaterThan(0.0), () => {
          const pa = uv.sub(A.xy).mul(asp);
          const ba = B.xy.sub(A.xy).mul(asp);
          const t = TSL.clamp(TSL.dot(pa, ba).div(TSL.max(TSL.dot(ba, ba), 1.0e-8)), 0.0, 1.0);
          const rad = TSL.mix(A.w, B.w, t);
          const zp = TSL.mix(A.z, B.z, t);
          const m = TSL.float(1.0).sub(TSL.smoothstep(0.25, 1.0, TSL.length(pa.sub(ba.mul(t))).div(rad)))
            .mul(TSL.float(1.0).sub(t))
            .mul(TSL.smoothstep(0.0, 0.1, t))
            .mul(TSL.step(zp, z));
          TSL.If(m.greaterThan(0.0), () => {
            const q = pa.div(rad).mul(0.4);
            const n = tDetail.sample(q.add(TSL.vec2(0.9, 0.35).mul(uTime))).level(0).rg
              .add(tDetail.sample(q.mul(2.3).sub(TSL.vec2(0.6, 1.1).mul(uTime))).level(0).gr)
              .sub(1.0);
            off.addAssign(n.mul(m).mul(rad).mul(0.55).div(asp));
          });
        });
      }
      sampleUv.addAssign(off.mul(uHeat));
    });

    const c = tHdr.sample(sampleUv).level(0).toVar();
    TSL.If(isBroken(c.rgb), () => {
      // Rebuild a broken pixel from whichever of its four neighbors are sound.
      const acc = TSL.vec3(0.0).toVar();
      const cnt = TSL.float(0.0).toVar();
      const offsets = [[1.0, 0.0], [-1.0, 0.0], [0.0, 1.0], [0.0, -1.0]];
      for (const [ox, oy] of offsets) {
        const s = tHdr.sample(uv.add(TSL.vec2(ox, oy).div(uRes))).level(0).rgb;
        TSL.If(isBroken(s).not(), () => {
          acc.addAssign(s);
          cnt.addAssign(1.0);
        });
      }
      c.rgb.assign(TSL.select(cnt.greaterThan(0.0), acc.div(cnt), TSL.vec3(0.0)));
      TSL.If(isBrokenScalar(c.a), () => {
        c.a.assign(0.0);
      });
    });

    const col = c.rgb.toVar();
    TSL.If(sky.not(), () => {
      const cloudT = tCloud.sample(uv).level(0).a;
      const sceneA = tScene.sample(uv).level(0).a;

      if (AO_ON) {
        TSL.If(uAO.greaterThan(0.0).and(z.lessThan(600.0)), () => {
          // Half-resolution occlusion, taken from the texels that sit on this pixel's surface. Sixteen of them.
          const hs = TSL.textureSize(tAO, TSL.int(0));
          const hsMax = hs.sub(TSL.ivec2(1, 1));
          const f = uv.mul(TSL.vec2(hs)).sub(0.5);
          const b = TSL.floor(f);
          const fr = f.sub(b);
          const bi = TSL.ivec2(b);
          const acc = TSL.float(0.0).toVar();
          const ws = TSL.float(0.0).toVar();
          const invZ = TSL.float(1.0).div(z);

          TSL.Loop({ start: TSL.int(-1), end: TSL.int(3), type: 'int' }, ({ i: j }) => {
            TSL.Loop({ start: TSL.int(-1), end: TSL.int(3), type: 'int' }, ({ i }) => {
              const a = tAO.load(TSL.clamp(bi.add(TSL.ivec2(i, j)), TSL.ivec2(0, 0), hsMax)).rg;
              const o = TSL.vec2(TSL.float(i), TSL.float(j)).sub(fr);
              const w = TSL.exp(TSL.dot(o, o).mul(-0.4)).add(0.02)
                .div(TSL.float(0.004).add(a.g.sub(z).abs().mul(invZ)));
              acc.addAssign(a.r.mul(w));
              ws.addAssign(w);
            });
          });

          const ao = acc.div(ws);
          // Occlusion belongs to the surface, not to the air in front of it: fade it with haze
          // and cloud, where the depth buffer runs out of precision, and in direct sun.
          const fade = TSL.exp(uFog.negate().mul(z))
            .mul(cloudT)
            .mul(TSL.float(1.0).sub(TSL.smoothstep(0.02, 0.06, z.mul(0.7e-6).div(uProj.x))))
            .mul(TSL.float(1.0).sub(TSL.smoothstep(200.0, 600.0, z)));
          const lit = TSL.smoothstep(0.25, 1.0, luma(col).div(luma(uSunCol).mul(0.25).add(0.01)));
          const tree = TSL.clamp(sceneA.sub(1.0).mul(12.0), 0.0, 1.0);
          const amt = TSL.clamp(uAO.mul(fade).mul(TSL.float(1.0).sub(lit.mul(0.45))), 0.0, 1.0)
            .mul(TSL.float(1.0).sub(tree));
          col.mulAssign(TSL.mix(1.0, TSL.pow(ao, TSL.float(1.0).add(uAO.mul(0.6))), amt));
        });
      }

      if (SSR_STEPS > 0) {
        const water = TSL.clamp(TSL.float(1.0).sub(sceneA).div(0.75), 0.0, 1.0);
        TSL.If(water.greaterThan(0.02).and(uSSR.greaterThan(0.0)), () => {
          // Open water mirrors what stands over it.
          const Vw = TSL.normalize(Prel);
          const wp = uCamPos.xz.add(Prel.xz);
          const wind = TSL.clamp(uWind.div(14.0), 0.06, 1.0);
          const lakeK = TSL.smoothstep(1.0, 4.0, uCamPos.y.add(Prel.y));
          // The same three wave trains the water shader lights itself with, so the mirror ripples in step.
          // W1 = mat2(0.89, 0.45, -0.45, 0.89), W2 = mat2(0.75, -0.66, 0.66, 0.75) (column-major).
          const w1p = TSL.vec2(wp.x.mul(0.89).sub(wp.y.mul(0.45)), wp.x.mul(0.45).add(wp.y.mul(0.89)));
          const w1s = tDetail.sample(w1p.div(37.0).add(TSL.vec2(0.021, 0.013).mul(uTime))).level(0).ba.sub(0.5);
          const w1 = TSL.vec2(w1s.x.mul(0.89).add(w1s.y.mul(0.45)), w1s.x.mul(-0.45).add(w1s.y.mul(0.89)));

          const w2p = TSL.vec2(wp.x.mul(0.75).add(wp.y.mul(0.66)), wp.x.mul(-0.66).add(wp.y.mul(0.75)));
          const w2s = tDetail.sample(w2p.div(11.0).sub(TSL.vec2(0.034, 0.027).mul(uTime))).level(0).ba.sub(0.5);
          const w2 = TSL.vec2(w2s.x.mul(0.75).sub(w2s.y.mul(0.66)), w2s.x.mul(0.66).add(w2s.y.mul(0.75)));

          const jit = ign(TSL.screenCoordinate.xy.add(uFrame.mul(5.588238)));
          const jit2 = ign(TSL.screenCoordinate.yx.mul(1.7).add(uFrame.mul(7.31)).add(5.0));
          const swell = w1.add(w2.mul(0.6))
            .mul(wind.add(0.2))
            .mul(TSL.exp(z.negate().div(3500.0)))
            .mul(TSL.float(1.0).sub(lakeK.mul(0.45)))
            .mul(0.12);
          const spread = uRough.mul(TSL.float(0.03).add(wind.mul(0.16))).mul(TSL.float(1.0).sub(lakeK.mul(0.4)));
          const along = TSL.normalize(Vw.xz.add(TSL.vec2(1e-5)));
          const across = TSL.vec2(along.y.negate(), along.x);
          const wn = TSL.normalize(TSL.vec3(swell.x, 1.0, swell.y));
          const R0 = TSL.reflect(Vw, wn);
          const R = TSL.normalize(TSL.vec3(R0.x, R0.y.abs().add(0.003), R0.z));
          const fres = TSL.float(0.02).add(TSL.pow(TSL.clamp(TSL.float(1.0).sub(TSL.dot(Vw.negate(), wn)), 0.0, 1.0), 5.0).mul(0.98));

          TSL.If(fres.greaterThanEqual(0.03), () => {
            const Rv = uCamRotInv.mul(R);
            const L = TSL.float(90000.0).toVar();
            TSL.If(Rv.z.greaterThan(0.0), () => {
              L.assign(TSL.min(L, z.sub(uProj.x.mul(2.0)).div(Rv.z)));
            });
            const Pe = vp.add(Rv.mul(L));
            const z1 = TSL.max(Pe.z.negate(), uProj.x);
            const duv = ndcToScreen(Pe.xy.div(uProj.zw.mul(z1))).sub(uv);
            const tMax = TSL.float(1.0).toVar();
            TSL.If(duv.x.greaterThan(0.0), () => {
              tMax.assign(TSL.min(tMax, TSL.float(1.0).sub(uv.x).div(duv.x)));
            }).ElseIf(duv.x.lessThan(0.0), () => {
              tMax.assign(TSL.min(tMax, uv.x.negate().div(duv.x)));
            });
            TSL.If(duv.y.greaterThan(0.0), () => {
              tMax.assign(TSL.min(tMax, TSL.float(1.0).sub(uv.y).div(duv.y)));
            }).ElseIf(duv.y.lessThan(0.0), () => {
              tMax.assign(TSL.min(tMax, uv.y.negate().div(duv.y)));
            });

            const k0 = TSL.float(1.0).div(z);
            const k1 = TSL.float(1.0).div(z1);
            const tPrev = TSL.float(0.0).toVar();
            const tHit = TSL.float(-1.0).toVar();
            const zPrev = z.toVar();

            TSL.Loop({ start: TSL.int(0), end: TSL.int(SSR_STEPS), type: 'int' }, ({ i }) => {
              const t = tMax.mul(TSL.float(i).add(jit).div(SSR_STEPS));
              const zr = TSL.float(1.0).div(TSL.mix(k0, k1, t));
              const zs = zAt(uv.add(duv.mul(t)));
              const crossed = zr.sub(zs).greaterThan(zr.mul(0.0015))
                .and(zs.greaterThan(TSL.min(zPrev, zr).sub(zr.sub(zPrev).abs().mul(0.5)).sub(zr.mul(0.02))));
              TSL.If(crossed, () => {
                tHit.assign(t);
                TSL.Break();
              });
              tPrev.assign(t);
              zPrev.assign(zr);
            });

            const rough = TSL.mix(1.0, 0.4, TSL.smoothstep(5.0, 16.0, uWind).mul(TSL.float(1.0).sub(lakeK.mul(0.6))));
            const suv0 = TSL.select(
              Rv.z.lessThan(-0.01),
              ndcToScreen(Rv.xy.div(uProj.zw.mul(Rv.z.negate()))),
              TSL.vec2(-1.0)
            );
            const huv = TSL.vec2(0.0).toVar();
            const canMirror = tHit.greaterThan(0.0).or(suv0.x.greaterThanEqual(0.0));

            TSL.If(canMirror, () => {
              TSL.If(tHit.greaterThan(0.0), () => {
                TSL.Loop({ start: TSL.int(0), end: TSL.int(4), type: 'int' }, () => {
                  const m = tPrev.add(tHit).mul(0.5);
                  TSL.If(TSL.float(1.0).div(TSL.mix(k0, k1, m)).greaterThan(zAt(uv.add(duv.mul(m)))), () => {
                    tHit.assign(m);
                  }).Else(() => {
                    tPrev.assign(m);
                  });
                });
                huv.assign(uv.add(duv.mul(tHit)));
              });

              const acc = TSL.vec3(0.0).toVar();
              const got = TSL.float(0.0).toVar();
              TSL.Loop({ start: TSL.int(0), end: TSL.int(MIRROR_TAPS), type: 'int' }, ({ i }) => {
                const fi = TSL.float(i);
                const f = TSL.vec2(
                  fi.add(jit2).div(MIRROR_TAPS).sub(0.5),
                  TSL.fract(jit.add(fi.mul(0.618034))).sub(0.5)
                ).mul(spread);
                const sl = swell.add(along.mul(f.x)).add(across.mul(f.y));
                const Ri0 = TSL.reflect(Vw, TSL.normalize(TSL.vec3(sl.x, 1.0, sl.y)));
                const Rvi = uCamRotInv.mul(TSL.normalize(TSL.vec3(Ri0.x, Ri0.y.abs().add(0.003), Ri0.z)));

                TSL.If(Rvi.z.lessThanEqual(-0.01), () => {
                  const s = ndcToScreen(Rvi.xy.div(uProj.zw.mul(Rvi.z.negate())));
                  TSL.If(tHit.greaterThan(0.0), () => {
                    const shift = TSL.select(suv0.x.lessThan(0.0), TSL.vec2(0.0), s.sub(suv0).mul(0.7));
                    const q = huv.add(shift);
                    const hit = tHdr.sample(q).level(0).rgb;
                    TSL.If(isBroken(hit).not(), () => {
                      const e = edgeFade(q).mul(TSL.mix(0.25, 1.0, TSL.smoothstep(0.3, 0.7, tScene.sample(q).level(0).a)));
                      acc.addAssign(hit.mul(e));
                      got.addAssign(e);
                    });
                  }).Else(() => {
                    const inBounds = s.x.greaterThan(0.0).and(s.x.lessThan(1.0)).and(s.y.greaterThan(0.0)).and(s.y.lessThan(1.0));
                    TSL.If(inBounds.and(tDepth.sample(s).x.greaterThanEqual(0.999999)), () => {
                      const hit = tHdr.sample(s).level(0).rgb;
                      TSL.If(isBroken(hit).not(), () => {
                        const e = edgeFade(s).mul(0.85);
                        acc.addAssign(hit.mul(e));
                        got.addAssign(e);
                      });
                    });
                  });
                });
              });

              TSL.If(got.greaterThan(0.0), () => {
                const mRgb = acc.div(got);
                const mA = fres.mul(rough).mul(got).div(MIRROR_TAPS);
                const mixW = TSL.clamp(mA.mul(water).mul(uSSR).mul(cloudT).mul(TSL.exp(uFog.negate().mul(z).mul(0.5))), 0.0, 1.0);
                col.assign(TSL.mix(col, mRgb, mixW));
              });
            });
          });
        });
      }
    });

    return SceneOut(TSL.vec4(col, c.a), outVel);
  })();

  const res = compute.toVar();
  return TSL.outputStruct(res.get('color'), res.get('vel'));
}

export function createTAAFragment(u) {
  const { tCur, tVel, tHist, tCloud, uRes, uJitter, uBlend, uReset, uPrecip, uSubject } = u;

  // Work in a compressed range so one bright pixel cannot outvote its neighbors.
  const tm = (c) => c.div(TSL.float(1.0).add(TSL.max(c.r, TSL.max(c.g, c.b))));
  const itm = (c) => c.div(TSL.max(TSL.float(1.0).sub(TSL.max(c.r, TSL.max(c.g, c.b))), 1.0e-3));
  const hs = (uv) => tm(tHist.sample(uv).level(0).rgb);

  // Catmull-Rom from five bilinear taps: a sharp read of the history, so it does not blur a little more every frame.
  const history = (uv) => {
    const p = uv.mul(uRes);
    const tc = TSL.floor(p.sub(0.5)).add(0.5);
    const f = p.sub(tc);
    const w0 = f.mul(TSL.vec2(-0.5).add(f.mul(TSL.vec2(1.0).sub(f.mul(0.5)))));
    const w1 = TSL.vec2(1.0).add(f.mul(f).mul(TSL.vec2(-2.5).add(f.mul(1.5))));
    const w2 = f.mul(TSL.vec2(0.5).add(f.mul(TSL.vec2(2.0).sub(f.mul(1.5)))));
    const w3 = f.mul(f).mul(TSL.vec2(-0.5).add(f.mul(0.5)));
    const w12 = w1.add(w2);
    const t0 = tc.sub(1.0).div(uRes);
    const t3 = tc.add(2.0).div(uRes);
    const t12 = tc.add(w2.div(w12)).div(uRes);
    const wt0 = w12.x.mul(w0.y);
    const wt1 = w0.x.mul(w12.y);
    const wt2 = w12.x.mul(w12.y);
    const wt3 = w3.x.mul(w12.y);
    const wt4 = w12.x.mul(w3.y);
    const r = hs(TSL.vec2(t12.x, t0.y)).mul(wt0)
      .add(hs(TSL.vec2(t0.x, t12.y)).mul(wt1))
      .add(hs(t12).mul(wt2))
      .add(hs(TSL.vec2(t3.x, t12.y)).mul(wt3))
      .add(hs(TSL.vec2(t12.x, t3.y)).mul(wt4));
    return TSL.max(r.div(wt0.add(wt1).add(wt2).add(wt3).add(wt4)), 0.0);
  };

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const px = TSL.ivec2(TSL.screenCoordinate.xy);
    const mx = TSL.ivec2(uRes).sub(TSL.ivec2(1, 1));
    const cur4 = tCur.load(px);
    const out = cur4.toVar();

    TSL.If(uReset.lessThanEqual(0.5), () => {
      const cur = tm(cur4.rgb);
      // The nearest surface in the neighborhood decides the motion, so an edge carries its own history.
      const v = tVel.load(px).toVar();
      const m1 = cur.toVar();
      const m2 = cur.mul(cur).toVar();
      const lo = cur.toVar();
      const hi = cur.toVar();
      // Jitter in top-left pixel coordinates (+y is down, whereas camera projection jitter.y was upward).
      const jit = TSL.vec2(uJitter.x, uJitter.y.negate());
      const wf = TSL.exp(TSL.dot(jit, jit).mul(-2.29)).toVar();
      const flt = cur.mul(wf).toVar();

      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          if (i === 0 && j === 0) continue;
          const q = TSL.clamp(px.add(TSL.ivec2(i, j)), TSL.ivec2(0, 0), mx);
          const c = tm(tCur.load(q).rgb);
          const dj = TSL.vec2(i, j).add(jit);
          const w = TSL.exp(TSL.dot(dj, dj).mul(-2.29));
          flt.addAssign(c.mul(w));
          wf.addAssign(w);
          m1.addAssign(c);
          m2.addAssign(c.mul(c));
          lo.assign(TSL.min(lo, c));
          hi.assign(TSL.max(hi, c));
          if (i !== 0 && j !== 0) {
            const n = tVel.load(q);
            TSL.If(n.a.lessThan(v.a), () => {
              v.assign(n);
            });
          }
        }
      }

      const huv = uv.sub(v.xy);
      const own = v.b.mul(uSubject);
      const keep = TSL.float(1.0).sub(TSL.max(uBlend, own.mul(0.22))).toVar();
      TSL.If(huv.x.lessThan(0.0).or(huv.y.lessThan(0.0)).or(huv.x.greaterThan(1.0)).or(huv.y.greaterThan(1.0)), () => {
        keep.assign(0.0);
      });

      const hist = history(huv).toVar();
      TSL.If(isBroken(hist), () => {
        hist.assign(cur);
        keep.assign(0.0);
      });

      // Clip the history to what the neighborhood looks like now.
      const mu = m1.div(9.0);
      const sg = TSL.sqrt(TSL.max(m2.div(9.0).sub(mu.mul(mu)), 0.0));
      const iso = TSL.smoothstep(
        1.0,
        2.0,
        TSL.max(sg.r, TSL.max(sg.g, sg.b)).div(TSL.max(TSL.max(mu.r, TSL.max(mu.g, mu.b)), 1.0e-4))
      );
      const dv = hist.sub(mu).div(TSL.mix(sg.mul(TSL.mix(1.2, 0.85, own)), TSL.max(hi.sub(mu), mu.sub(lo)), iso).add(1.0e-4));
      const ma = TSL.max(dv.x.abs(), TSL.max(dv.y.abs(), dv.z.abs()));
      TSL.If(ma.greaterThan(1.0), () => {
        hist.assign(mu.add(hist.sub(mu).div(ma)));
      });

      // Lean on the present when things move fast, and inside cloud, which keeps its own history.
      keep.mulAssign(TSL.mix(1.0, 0.75, TSL.clamp(TSL.length(v.xy.mul(uRes)).div(24.0), 0.0, 1.0)));
      keep.mulAssign(TSL.smoothstep(0.05, 0.6, tCloud.sample(uv).level(0).a));
      // Rain, snow and hail are drawn fresh each frame and are brighter than what was behind them.
      keep.mulAssign(TSL.float(1.0).sub(uPrecip.mul(TSL.smoothstep(0.004, 0.03, luma(cur.sub(hist))))));

      const fltMix = TSL.clamp(keep.div(TSL.max(TSL.float(1.0).sub(uBlend), 1.0e-3)), 0.0, 1.0)
        .mul(TSL.float(1.0).sub(own.mul(0.7)));
      out.assign(TSL.vec4(itm(TSL.mix(TSL.mix(cur, flt.div(wf), fltMix), hist, keep)), cur4.a));
    });

    return out;
  })();
}

export function createMBlurFragment(u, { taps = 9 } = {}) {
  const MB_TAPS = Math.max(1, taps | 0);
  const { tSrc, tVel, uRes, uScale, uMaxPx, uFrame } = u;

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const px = TSL.ivec2(TSL.screenCoordinate.xy);
    const mx = TSL.ivec2(uRes).sub(TSL.ivec2(1, 1));
    const c0 = tSrc.load(px);
    const v0 = tVel.load(px);
    const out = c0.toVar();
    const v = v0.xy.mul(uScale).toVar();
    const len = TSL.length(v.mul(uRes)).toVar();

    // The aircraft is never blurred, by its own motion or by the camera's.
    TSL.If(len.greaterThanEqual(0.8).and(v0.b.lessThanEqual(0.5)), () => {
      v.mulAssign(TSL.min(1.0, uMaxPx.div(len)));
      len.assign(TSL.min(len, uMaxPx));
      const n = ign(TSL.screenCoordinate.xy.add(uFrame.mul(5.588238))).sub(0.5);
      const acc = c0.rgb.toVar();
      const ws = TSL.float(1.0).toVar();

      TSL.Loop({ start: TSL.int(0), end: TSL.int(MB_TAPS), type: 'int' }, ({ i }) => {
        const t = TSL.float(i).add(0.5).add(n).div(MB_TAPS).sub(0.5);
        const suv = uv.add(v.mul(t));
        const vs = tVel.load(TSL.clamp(TSL.ivec2(suv.mul(uRes)), TSL.ivec2(0, 0), mx));
        const notSub = TSL.float(1.0).sub(vs.b);
        const reach = TSL.clamp(TSL.length(vs.xy.mul(uRes)).mul(uScale).mul(0.5).sub(t.abs().mul(len)).add(1.0), 0.0, 1.0).mul(notSub);
        const behind = TSL.clamp(vs.a.sub(v0.a).div(v0.a.mul(0.04)).add(1.0), 0.0, 1.0).mul(notSub);
        const w = TSL.max(reach, behind);
        acc.addAssign(tSrc.sample(suv).level(0).rgb.mul(w));
        ws.addAssign(w);
      });

      out.assign(TSL.vec4(acc.div(ws), c0.a));
    });

    return out;
  })();
}

export function createFocusFragment(u) {
  const { tVel, tPrev, uRate, uAspect } = u;

  return TSL.Fn(() => {
    // Nine looks at the middle of the frame; the majority (near or far) decides.
    const farSum = TSL.float(0.0).toVar();
    const nearSum = TSL.float(0.0).toVar();
    const nf = TSL.float(0.0).toVar();

    TSL.Loop({ start: TSL.int(0), end: TSL.int(9), type: 'int' }, ({ i }) => {
      const fi = TSL.float(i);
      const a = fi.mul(2.399963);
      const r = TSL.sqrt(fi.div(9.0)).mul(0.05);
      const z = tVel.sample(TSL.vec2(0.5).add(TSL.vec2(a.cos().mul(r).div(uAspect), a.sin().mul(r)))).level(0).a;
      TSL.If(z.greaterThan(3.0), () => {
        farSum.addAssign(TSL.float(1.0).div(z));
        nf.addAssign(1.0);
      }).Else(() => {
        nearSum.addAssign(TSL.float(1.0).div(TSL.max(z, 0.2)));
      });
    });

    const target = TSL.select(nf.greaterThan(4.5), farSum.div(nf), nearSum.div(TSL.max(TSL.float(9.0).sub(nf), 1.0)));
    const focus = TSL.mix(tPrev.load(TSL.ivec2(0, 0)).r, target, uRate);
    return TSL.vec4(focus, focus, focus, focus);
  })();
}

export function createTileFragment(u) {
  const { tVel, tFocus, uRes, uCoc, uMaxCoc } = u;

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const f = tFocus.load(TSL.ivec2(0, 0)).r;
    const stepUv = TSL.vec2(4.0).div(uRes);
    const zMin = TSL.float(1.0e30).toVar();
    const zMax = TSL.float(0.0).toVar();

    TSL.Loop({ start: TSL.int(-3), end: TSL.int(3), type: 'int' }, ({ i: j }) => {
      TSL.Loop({ start: TSL.int(-3), end: TSL.int(3), type: 'int' }, ({ i }) => {
        const z = tVel.sample(uv.add(TSL.vec2(TSL.float(i).add(0.5), TSL.float(j).add(0.5)).mul(stepUv))).level(0).a;
        zMin.assign(TSL.min(zMin, z));
        zMax.assign(TSL.max(zMax, z));
      });
    });

    // |1/z - f| is convex in 1/z, so its maximum over the 6x6 tile occurs at zMin or zMax.
    const m = TSL.min(
      uCoc.mul(TSL.max(TSL.float(1.0).div(zMin).sub(f).abs(), TSL.float(1.0).div(zMax).sub(f).abs())),
      uMaxCoc
    );
    return TSL.vec4(m, m, m, m);
  })();
}

export function createDOFFragment(u, { taps = 18 } = {}) {
  const DOF_TAPS = Math.max(1, taps | 0);
  const { tSrc, tVel, tTile, tFocus, uRes, uCoc, uMaxCoc } = u;

  return TSL.Fn(() => {
    const uv = TSL.screenUV;
    const out = TSL.vec4(0.0).toVar();
    const R = tTile.sample(uv).level(0).r;

    TSL.If(R.greaterThanEqual(0.6), () => {
      const f = tFocus.load(TSL.ivec2(0, 0)).r;
      const z0 = tVel.sample(uv).level(0).a;
      const c0 = TSL.min(uCoc.mul(TSL.float(1.0).div(z0).sub(f).abs()), uMaxCoc);
      const rot = ign(TSL.screenCoordinate.xy).mul(6.2831853);
      const px = TSL.vec2(1.0).div(uRes);
      const wide = R.greaterThan(c0.add(1.0));
      const own = TSL.vec3(0.0).toVar();
      const spill = TSL.vec3(0.0).toVar();
      const wo = TSL.float(0.0).toVar();
      const wsp = TSL.float(0.0).toVar();

      TSL.Loop({ start: TSL.int(0), end: TSL.int(DOF_TAPS), type: 'int' }, ({ i }) => {
        const fi = TSL.float(i);
        const rr = TSL.sqrt(fi.add(0.5).div(DOF_TAPS));
        const a = fi.mul(2.399963).add(rot);
        const dir = TSL.vec2(a.cos(), a.sin()).mul(rr).mul(px);

        // This pixel's own circle. Something sharp in front of it keeps out; everything else is in.
        const u1 = uv.add(dir.mul(c0));
        const z1 = tVel.sample(u1).level(0).a;
        const c1 = TSL.min(uCoc.mul(TSL.float(1.0).div(z1).sub(f).abs()), uMaxCoc);
        const w1 = TSL.select(
          z1.lessThan(z0.mul(0.97)),
          TSL.smoothstep(rr.mul(c0).sub(1.0), rr.mul(c0).add(1.0), c1),
          TSL.float(1.0)
        );
        own.addAssign(tSrc.sample(u1).level(0).rgb.mul(w1));
        wo.addAssign(w1);

        // Out to the widest circle nearby: blurred things in front spill over a sharp background.
        TSL.If(wide, () => {
          const u2 = uv.add(dir.mul(R));
          const z2 = tVel.sample(u2).level(0).a;
          const c2 = TSL.min(uCoc.mul(TSL.float(1.0).div(z2).sub(f).abs()), uMaxCoc);
          const w2 = TSL.select(
            z2.lessThan(z0.mul(0.97)),
            TSL.smoothstep(rr.mul(R).sub(1.0), rr.mul(R).add(1.0), c2),
            TSL.float(0.0)
          );
          spill.addAssign(tSrc.sample(u2).level(0).rgb.mul(w2));
          wsp.addAssign(w2);
        });
      });

      const ao = TSL.smoothstep(0.4, 1.4, c0);
      const cov = TSL.clamp(wsp.div(DOF_TAPS).mul(1.6), 0.0, 1.0);
      const rgb = TSL.float(1.0).sub(cov).mul(ao).mul(own).div(TSL.max(wo, 1.0e-4))
        .add(cov.mul(spill).div(TSL.max(wsp, 1.0e-4)));
      out.assign(TSL.vec4(rgb, TSL.float(1.0).sub(TSL.float(1.0).sub(cov).mul(TSL.float(1.0).sub(ao)))));
    });

    return out;
  })();
}
