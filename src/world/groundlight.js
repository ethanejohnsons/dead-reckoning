// The light that reaches the ground, baked into top-down maps so that every ground shader
// (terrain, trees, airfields) gets it with one texture read instead of working it out per pixel.
//
// Two maps, each RGBA float:
//   r  the height of the mountain-shadow ceiling: a point lower than this has a ridge between it and the sun
//   g  how far away (m) the ridge that sets that ceiling is, which gives the width of the shadow's soft edge
//   b  the mean height of the ground in a ring around the point (valley floors see less sky than ridges)
//   a  the optical depth of the cloud on the sun's ray through the point at the map's reference height
//
//   far   the whole region at the regional grid's spacing (about 512 m), fixed in the world
//   near  1024 x 1024 texels of 40 m around the camera, marched through a height map of its own made from
//         elevation tiles of about 55 m (zoom 11) as they arrive; it scrolls with the camera in whole
//         blocks of 32 texels and is addressed toroidally, so nothing in it ever moves
//
// Both are refreshed a band of rows at a time: the sun moves slowly and the clouds drift less than a
// texel between two refreshes of the same row. The result is a function of the place alone: it does not
// change with the level of detail of the mesh that reads it, nor from one frame to the next.
//
// GROUND_LIGHT_GLSL gives a shader terrainShadow(), skyOcclusion(), cloudShadow() and, from the sun's
// shadow maps (world/sunshadow.js), localShadow(); and treeShade(), the shade of the trees on the ground,
// from the maps world/trees.js draws. A material that includes it needs the uniforms named in
// GROUND_LIGHT_UNIFORMS, all of which live in ENV.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import * as dem from './dem.js';
import { WORLD_HALF } from './geo.js';
import { createCloudShadowDepthTSL } from '../weather/clouds.js';
import { FullscreenQuad, fsMaterial } from '../render/fullscreen.js';
import { uSharedVal, uVal, uSharedArr, uTex, uSharedTex, uSharedTexArray, uSharedTexShadow, isWebGPU } from '../render/tsl.js';
import { perf } from '../render/perf.js';

const N = 1024;                      // texels across each map
const TS = 40;                       // near map: meters a texel
const BLOCK = 32, NB = N / BLOCK;    // the near height map is filled in blocks of this many texels
const HEIGHT_Z = 11;                 // elevation zoom wanted for it (about 55 m a pixel here)
const VALID = (NB / 2 - 1.5) * BLOCK * TS;   // the near map is trusted this far from its center (the outermost blocks may be mid-scroll)
const BLEND = 1400;                  // and gives way to the far map over this distance inside that
const SLICES = 8;                    // a full refresh takes this many frames
const SOFT = 0.011, SOFT_MIN = 5;    // half-width of a shadow edge in height: meters per meter of distance to the ridge, and at least
const CLOUD_L_MIN = 0.12;            // the cloud code's own floor on the sun's height (see cloudShadowDepth)

// ---- uniforms shared with every ground shader. Made here, at import, so a material built before the
// maps exist still gets the live TSL uniform nodes.
const holdVal = (k, v) => ENV[k] || (ENV[k] = uSharedVal(v));
const holdArr = (k, v) => ENV[k] || (ENV[k] = uSharedArr(v));
const holdTex = (k, mk) => ENV[k] || (ENV[k] = mk());
holdTex('tLmNear', () => uSharedTex(null)); holdTex('tLmFar', () => uSharedTex(null));
holdVal('uLmNear', new THREE.Vector4(1 / (N * TS), VALID - BLEND, 1 / BLEND, 0));   // 1 / window (1/m), radius the near map has to itself (m), 1 / blend width, cloud reference height (m)
holdVal('uLmCenter', new THREE.Vector2(1e9, 1e9));                                 // center of the near window (m)
holdVal('uLmView', 0.001);                                                          // radians a screen pixel spans
holdVal('uLmSun', new THREE.Vector4(0, 0, SOFT, SOFT_MIN));                          // xz the sun's ray covers per meter of height (as the cloud code clamps it); shadow edge softness
holdTex('tAcShadow', () => uSharedTex(null)); holdVal('uAcShadowM', new THREE.Matrix4()); holdVal('uAcShadowP', new THREE.Vector4(0, 1, 0, 0));
holdTex('tSunShadow', () => uSharedTexShadow(null)); holdArr('uSunShadowM', [new THREE.Matrix4(), new THREE.Matrix4()]); holdVal('uSunShadowP', new THREE.Vector4(0, 1, 0.2, 1));
// The trees' shade (world/trees.js draws it): top-down maps around the camera, one inside the other, as the layers of one texture.
export const TREE_SHADE_LEVELS = 6;
holdTex('tTreeShade', () => uSharedTexArray(null));
holdArr('uTreeShadeA', Array.from({ length: TREE_SHADE_LEVELS }, () => new THREE.Vector4(0, 0, 0, 0)));   // each level: its center x, z (m), 1 / its width (1/m; 0: not drawn yet)
holdVal('uTreeShadeP', new THREE.Vector4(0, 0, 0, 1));                              // x: 1 once there is a map; y: how far the shade lies under the crowns (no sun) instead of along the sun's ray; z: 1 / texels across a map; w: how many times wider each map is than the one inside it
holdArr('uSpot', [new THREE.Vector4(0, 0, 0, 0), new THREE.Vector4(0, -1, 0, 2), new THREE.Vector4(0, 0, 0, 0)]);   // the landing light: position + range, direction + cos of the cone, color (see localLight)

export const GROUND_LIGHT_UNIFORMS = ['tLmNear', 'tLmFar', 'uLmNear', 'uLmCenter', 'uLmSun', 'uLmView', 'tAcShadow', 'uAcShadowM', 'uAcShadowP', 'tSunShadow', 'uSunShadowM', 'uSunShadowP', 'uSpot', 'tTreeShade', 'uTreeShadeA', 'uTreeShadeP'];

/** TSL: Regional terrain height at world XZ (m, clamped >= 0). */
export const regionHeightTSL = TSL.Fn(([xz]) => TSL.max(ENV.tRegion.sample(xz.div(ENV.uWxHalf.mul(2.0)).add(0.5)).level(0).r, 0.0));

/** TSL: Aircraft traveling shadow (1 lit .. 0 shadowed). */
export const aircraftShadowTSL = TSL.Fn(([p]) => {
  const res = TSL.float(1.0).toVar();
  const P = ENV.uAcShadowP;
  TSL.If(P.x.greaterThan(0.0), () => {
    const q = ENV.uAcShadowM.mul(TSL.vec4(p, 1.0)).xyz;
    const inBox = q.z.greaterThanEqual(P.w.negate()).and(q.z.lessThanEqual(1500.0))
      .and(q.x.greaterThanEqual(0.0)).and(q.y.greaterThanEqual(0.0))
      .and(q.x.lessThanEqual(1.0)).and(q.y.lessThanEqual(1.0));
    TSL.If(inBox, () => {
      const blur = TSL.max(q.z, 0.0).mul(0.0093);
      const lod = TSL.max(TSL.log2(blur.div(P.y).add(1.0)).sub(1.0), 0.0);
      const o = blur.mul(P.z).mul(0.25);
      // Orthographic RenderTarget: top (+Y in sun ortho) is v=0 in TSL unified RenderTarget UV.
      const qUv = TSL.vec2(q.x, q.y.oneMinus());
      const s = ENV.tAcShadow.sample(qUv.add(TSL.vec2(o, o))).level(lod).rg
        .add(ENV.tAcShadow.sample(qUv.add(TSL.vec2(o.negate(), o.negate()))).level(lod).rg)
        .add(ENV.tAcShadow.sample(qUv.add(TSL.vec2(o, o.negate()))).level(lod).rg)
        .add(ENV.tAcShadow.sample(qUv.add(TSL.vec2(o.negate(), o))).level(lod).rg)
        .mul(0.25);
      TSL.If(s.r.greaterThanEqual(0.002), () => {
        const past = TSL.smoothstep(0.03, 0.22, q.z.sub(s.g.div(s.r).sub(P.w)));
        const e = TSL.smoothstep(TSL.vec2(0.0), TSL.vec2(0.04), TSL.min(q.xy, TSL.vec2(1.0).sub(q.xy)));
        const distFade = TSL.float(1.0).sub(TSL.smoothstep(700.0, 1400.0, q.z));
        res.assign(TSL.float(1.0).sub(s.r.mul(past).mul(e.x).mul(e.y).mul(P.x).mul(distFade)));
      });
    });
  });
  return res;
});

/** TSL: 4-tap PCF shadow tap on cascade `idx` (0 or 1), WGSL non-uniform-safe via texture_depth_2d textureLoad. */
export const sunMapTapTSL = TSL.Fn(([q, idx]) => {
  const P = ENV.uSunShadowP;
  const bias = TSL.select(idx.equal(0), P.z, P.w);
  const z = q.z.sub(bias);
  const uv = TSL.vec2(q.x.add(TSL.float(idx)).mul(0.5), q.y.oneMinus());
  const tx = P.y.mul(0.375), ty = P.y.mul(0.75);
  return TSL.step(z, ENV.tSunShadow.sample(uv.add(TSL.vec2(tx, ty))).x)
    .add(TSL.step(z, ENV.tSunShadow.sample(uv.add(TSL.vec2(tx.negate(), ty.negate()))).x))
    .add(TSL.step(z, ENV.tSunShadow.sample(uv.add(TSL.vec2(tx, ty.negate()))).x))
    .add(TSL.step(z, ENV.tSunShadow.sample(uv.add(TSL.vec2(tx.negate(), ty))).x))
    .mul(0.25);
});

/** TSL: Returns vec2(lit 0..1, coverage 0..1) from the two structure shadow cascades. */
export const sunMapTSL = TSL.Fn(([p]) => {
  const out = TSL.vec2(1.0, 0.0).toVar();
  const P = ENV.uSunShadowP;
  TSL.If(P.x.greaterThan(0.0), () => {
    const q0 = ENV.uSunShadowM.element(0).mul(TSL.vec4(p, 1.0)).xyz;
    const c0 = TSL.abs(q0.xy.sub(0.5));
    const m0 = TSL.max(c0.x, c0.y);
    const in0 = m0.lessThan(0.49).and(q0.z.greaterThan(0.0)).and(q0.z.lessThan(1.0));
    const k0 = TSL.select(in0, TSL.float(1.0).sub(TSL.smoothstep(0.40, 0.49, m0)), TSL.float(0.0));
    TSL.If(k0.greaterThanEqual(1.0), () => {
      out.assign(TSL.vec2(TSL.mix(1.0, sunMapTapTSL(q0, TSL.int(0)), P.x), P.x));
    }).Else(() => {
      const q1 = ENV.uSunShadowM.element(1).mul(TSL.vec4(p, 1.0)).xyz;
      const c1 = TSL.abs(q1.xy.sub(0.5));
      const m1 = TSL.max(c1.x, c1.y);
      const in1 = m1.lessThan(0.49).and(q1.z.greaterThan(0.0)).and(q1.z.lessThan(1.0));
      TSL.If(k0.greaterThan(0.0).or(in1), () => {
        const sh = TSL.select(k0.greaterThan(0.0), sunMapTapTSL(q0, TSL.int(0)), TSL.float(1.0)).toVar();
        const cover = k0.toVar();
        TSL.If(in1, () => {
          const k1 = TSL.float(1.0).sub(TSL.smoothstep(0.42, 0.49, m1));
          sh.assign(TSL.mix(TSL.mix(1.0, sunMapTapTSL(q1, TSL.int(1)), k1), sh, k0));
          cover.assign(TSL.mix(k1, 1.0, k0));
        }).Else(() => {
          sh.assign(TSL.mix(1.0, sh, k0));
        });
        out.assign(TSL.vec2(TSL.mix(1.0, sh, P.x), cover.mul(P.x)));
      });
    });
  });
  return out;
});

export const sunMapShadowTSL = TSL.Fn(([p]) => sunMapTSL(p).x);
export const sunMapCoverTSL = TSL.Fn(([p]) => sunMapTSL(p).y);
export const localShadowTSL = TSL.Fn(([p]) => aircraftShadowTSL(p).mul(sunMapShadowTSL(p)));

const lmShadeTSL = TSL.Fn(([m, y]) => {
  const w = TSL.max(m.g.mul(ENV.uLmSun.z), ENV.uLmSun.w);
  return TSL.smoothstep(w.negate(), w, y.sub(m.r));
});

/** TSL: vec2(terrainShadow, skyOcclusion) from near & far baked lightmaps. */
export const terrainLightTSL = TSL.Fn(([p, hReg]) => {
  const d = TSL.abs(p.xz.sub(ENV.uLmCenter));
  const k = TSL.clamp(TSL.max(d.x, d.y).sub(ENV.uLmNear.y).mul(ENV.uLmNear.z), 0.0, 1.0);
  const r = TSL.vec2(1.0, 0.0).toVar();
  const yr = TSL.max(p.y, hReg);
  TSL.If(k.lessThan(1.0), () => {
    const m = ENV.tLmNear.sample(p.xz.mul(ENV.uLmNear.x)).level(0);
    r.assign(TSL.vec2(lmShadeTSL(m, p.y.add(3.0)), TSL.clamp(m.b.sub(yr).div(800.0), 0.0, 1.0)));
  });
  TSL.If(k.greaterThan(0.0), () => {
    const m = ENV.tLmFar.sample(p.xz.div(ENV.uWxHalf.mul(2.0)).add(0.5)).level(0);
    r.assign(TSL.mix(r, TSL.vec2(lmShadeTSL(m, yr.add(45.0)), TSL.clamp(m.b.sub(yr).div(800.0), 0.0, 1.0)), k));
  });
  return r;
});

/** TSL: terrainLightTSL with localShadowTSL multiplied into terrainShadow (for trees). */
export const terrainLightWithLocalTSL = TSL.Fn(([p, hReg]) => {
  const r = terrainLightTSL(p, hReg).toVar();
  return TSL.vec2(r.x.mul(localShadowTSL(p)), r.y);
});

export const terrainShadowTSL = TSL.Fn(([p, hReg]) => terrainLightTSL(p, hReg).x);
export const skyOcclusionTSL = TSL.Fn(([p, hReg]) => terrainLightTSL(p, hReg).y);

/** TSL: Cloud shadow factor (0 clear .. 1 overcast/rain). */
export const cloudShadowTSL = TSL.Fn(([p]) => {
  const q = p.xz.sub(ENV.uLmSun.xy.mul(p.y.sub(ENV.uLmNear.w)));
  const d = TSL.abs(q.sub(ENV.uLmCenter));
  const k = TSL.clamp(TSL.max(d.x, d.y).sub(ENV.uLmNear.y).mul(ENV.uLmNear.z), 0.0, 1.0);
  const dist = TSL.distance(p, TSL.cameraPosition);
  const foot = dist.mul(ENV.uLmView).div(TSL.max(TSL.abs(TSL.cameraPosition.y.sub(p.y)).div(TSL.max(dist, 1.0)), 0.04));
  const od = TSL.float(0.0).toVar();
  TSL.If(k.lessThan(1.0), () => {
    const lod = TSL.clamp(TSL.log2(foot.mul(ENV.uLmNear.x).mul(N)), 0.0, 5.0);
    od.assign(ENV.tLmNear.sample(q.mul(ENV.uLmNear.x)).level(lod).a);
  });
  TSL.If(k.greaterThan(0.0), () => {
    const lod = TSL.clamp(TSL.log2(foot.mul(N).div(ENV.uWxHalf.mul(2.0))), 0.0, 4.0);
    const fuv = p.xz.sub(ENV.uLmSun.xy.mul(p.y)).div(ENV.uWxHalf.mul(2.0)).add(0.5);
    od.assign(TSL.mix(od, ENV.tLmFar.sample(fuv).level(lod).a, k));
  });
  const res = TSL.float(0.0).toVar();
  TSL.If(od.greaterThanEqual(0.004), () => {
    const bUv = p.xz.add(ENV.uLmSun.xy.mul(TSL.max(TSL.float(1200.0).sub(p.y), 100.0))).div(ENV.uWxHalf.mul(2.0)).add(0.5);
    const b = ENV.tWxB.sample(bUv).level(0).rg.mul(12800.0);
    TSL.If(b.g.greaterThan(b.r.add(50.0)).and(p.y.greaterThan(b.r)), () => {
      od.mulAssign(TSL.clamp(b.g.sub(p.y).div(b.g.sub(b.r)), 0.0, 1.0));
    });
    res.assign(od.div(od.add(1.5)));
  });
  return res;
});

/** TSL: Tree shade on the ground from top-down cascaded array maps. */
export const treeShadeTSL = TSL.Fn(([p, gx, gy]) => {
  const sh = TSL.float(0.0).toVar();
  const P = ENV.uTreeShadeP;
  TSL.If(P.x.greaterThan(0.0), () => {
    const rem = TSL.float(1.0).toVar();
    TSL.Loop({ start: TSL.int(0), end: TSL.int(TREE_SHADE_LEVELS), type: 'int' }, ({ i: l }) => {
      TSL.If(rem.lessThan(0.01), () => { TSL.Break(); });
      const A = ENV.uTreeShadeA.element(l);
      const q = p.xz.sub(A.xy).mul(A.z);
      const m = TSL.max(TSL.abs(q.x), TSL.abs(q.y));
      TSL.If(m.lessThan(0.5).and(A.z.greaterThan(0.0)), () => {
        const w = TSL.float(1.0).sub(TSL.smoothstep(0.40, 0.49, m));
        const t = P.z.mul(TSL.max(1.0, P.w.mul(m).mul(2.0)));
        const ax0 = gx.mul(A.z), ay0 = gy.mul(A.z);
        const ax = ax0.mul(TSL.max(1.0, t.mul(TSL.inverseSqrt(TSL.max(TSL.dot(ax0, ax0), 1.0e-16)))));
        const ay = ay0.mul(TSL.max(1.0, t.mul(TSL.inverseSqrt(TSL.max(TSL.dot(ay0, ay0), 1.0e-16)))));
        // Orthographic top-down RenderTarget: top (-Z or +Z per trees.js cam.up) mapped with v = 0.5 + q.y.
        const s = ENV.tTreeShade.sample(TSL.vec2(q.x.add(0.5), q.y.add(0.5))).depth(l).grad(ax, ay).r;
        sh.addAssign(rem.mul(w).mul(s));
        rem.mulAssign(TSL.float(1.0).sub(w));
      });
    });
    sh.mulAssign(P.x);
  });
  return sh;
});

/** TSL: Aircraft landing spotlight cone on world surface (p, n). */
export const localLightTSL = TSL.Fn(([p, n]) => {
  const out = TSL.vec3(0.0).toVar();
  const sp0 = ENV.uSpot.element(0), sp1 = ENV.uSpot.element(1), sp2 = ENV.uSpot.element(2);
  TSL.If(sp2.w.greaterThan(0.0), () => {
    const d = p.sub(sp0.xyz);
    const r2 = TSL.dot(d, d);
    const r = TSL.sqrt(r2);
    TSL.If(r.lessThanEqual(sp0.w), () => {
      const l = d.div(TSL.max(r, 0.01));
      const c = TSL.dot(l, sp1.xyz);
      TSL.If(c.greaterThanEqual(sp1.w), () => {
        const cone = TSL.smoothstep(sp1.w, TSL.mix(sp1.w, 1.0, 0.55), c);
        const fall = TSL.float(1.0).div(r2.mul(0.0009).add(1.0)).mul(TSL.float(1.0).sub(TSL.smoothstep(sp0.w.mul(0.6), sp0.w, r)));
        out.assign(sp2.rgb.mul(sp2.w.mul(cone).mul(cone).mul(fall).mul(TSL.max(TSL.dot(n, l.negate()), 0.0))));
      });
    });
  });
  return out;
});

// ---- the bake (TSL)

function makeCloudAtTSL(prefix) {
  const csDepth = createCloudShadowDepthTSL(prefix);
  return TSL.Fn(([p]) => {
    const od = csDepth(p);
    const sun = ENV.uSunDir;
    const rUv = p.xz.add(sun.xz.div(TSL.max(sun.y, CLOUD_L_MIN)).mul(TSL.max(TSL.float(1200.0).sub(p.y), 100.0))).div(ENV.uWxHalf.mul(2.0)).add(0.5);
    const rain = ENV.tWxA.sample(rUv).level(0).b.mul(0.6);
    return TSL.min(TSL.max(od, rain.mul(1.5).div(TSL.max(TSL.float(1.0).sub(rain), 0.05))), 60.0);
  });
}

const farCloudAtTSL = makeCloudAtTSL('csf_');
const farBakeNode = TSL.Fn(() => {
  const xz = TSL.screenCoordinate.xy.div(N).mul(2.0).sub(1.0).mul(ENV.uWxHalf);
  const sun = ENV.uSunDir;
  const tanE = sun.y.div(TSL.max(TSL.length(sun.xz), 1.0e-4));
  const dir = TSL.normalize(sun.xz.add(TSL.vec2(1.0e-6, 0.0)));
  const S = TSL.float(-1.0e4).toVar(), D = TSL.float(0.0).toVar(), t = TSL.float(600.0).toVar();
  TSL.Loop({ start: TSL.int(0), end: TSL.int(72), type: 'int' }, () => {
    TSL.If(tanE.mul(t).greaterThan(4000.0).or(t.greaterThan(110000.0)), () => { TSL.Break(); });
    const c = regionHeightTSL(xz.add(dir.mul(t))).sub(tanE.mul(t));
    TSL.If(c.greaterThan(S), () => { S.assign(c); D.assign(t); });
    t.addAssign(TSL.max(256.0, t.mul(0.06)));
  });
  const M = TSL.float(0.0).toVar();
  TSL.Loop({ start: TSL.int(0), end: TSL.int(8), type: 'int' }, ({ i }) => {
    const a = TSL.float(i).mul(0.7853982);
    M.addAssign(regionHeightTSL(xz.add(TSL.vec2(TSL.cos(a), TSL.sin(a)).mul(1400.0))));
  });
  return TSL.vec4(S, TSL.min(D, 60000.0), M.mul(0.125), farCloudAtTSL(TSL.vec3(xz.x, 0.0, xz.y)));
})();

function makeNearBakeNode(tHeight, uWin) {
  const nearCloudAtTSL = makeCloudAtTSL('csn_');
  const nearHeight = (xz) => tHeight.sample(xz.mul(1 / (N * TS))).level(0).r;
  return TSL.Fn(() => {
    const ti = TSL.floor(TSL.screenCoordinate.xy);
    const ci = TSL.floor(uWin.xy.mul(1 / TS).add(0.5));
    const xz = ci.add(TSL.mod(ti.sub(ci).add(N / 2), N)).sub(N / 2).add(0.5).mul(TS);
    const sun = ENV.uSunDir;
    const tanE = sun.y.div(TSL.max(TSL.length(sun.xz), 1.0e-4));
    const dir = TSL.normalize(sun.xz.add(TSL.vec2(1.0e-6, 0.0)));
    const S = TSL.float(-1.0e4).toVar(), D = TSL.float(0.0).toVar(), t = TSL.float(80.0).toVar();
    TSL.Loop({ start: TSL.int(0), end: TSL.int(56), type: 'int' }, () => {
      const q = xz.add(dir.mul(t));
      const e = TSL.abs(q.sub(uWin.xy));
      TSL.If(TSL.max(e.x, e.y).greaterThan(uWin.z).or(t.greaterThan(9000.0)).or(tanE.mul(t).greaterThan(4000.0)), () => { TSL.Break(); });
      const c = nearHeight(q).sub(tanE.mul(t));
      TSL.If(c.greaterThan(S), () => { S.assign(c); D.assign(t); });
      t.addAssign(TSL.max(40.0, t.mul(0.07)));
    });
    TSL.If(tanE.mul(t).lessThan(4000.0), () => {
      const q = xz.add(dir.mul(t));
      const f = ENV.tLmFar.sample(q.div(ENV.uWxHalf.mul(2.0)).add(0.5)).level(0);
      const rh = regionHeightTSL(q);
      const c = TSL.max(f.r, rh).sub(tanE.mul(t));
      TSL.If(c.greaterThan(S), () => {
        S.assign(c);
        D.assign(TSL.select(f.r.greaterThan(rh), f.g, TSL.float(0.0)).add(t));
      });
    });
    const M = TSL.float(0.0).toVar();
    TSL.Loop({ start: TSL.int(0), end: TSL.int(8), type: 'int' }, ({ i }) => {
      const a = TSL.float(i).mul(0.7853982);
      const q = xz.add(TSL.vec2(TSL.cos(a), TSL.sin(a)).mul(1400.0));
      const e = TSL.abs(q.sub(uWin.xy));
      M.addAssign(TSL.select(TSL.max(e.x, e.y).greaterThan(uWin.z), regionHeightTSL(q), TSL.max(nearHeight(q), 0.0)));
    });
    return TSL.vec4(S, D, M.mul(0.125), nearCloudAtTSL(TSL.vec3(xz.x, uWin.w, xz.y)));
  })();
}

const tmpV = new THREE.Vector3(), tmpP = new THREE.Vector2();

export class GroundLight {
  constructor(renderer) {
    this.renderer = renderer;
    // Use HalfFloatType on WebGPU to halve GroundLight VRAM (~23 MB vs ~47 MB); distances are clamped <= 60 km.
    const full = !isWebGPU(renderer)
      && !!(renderer.extensions?.has?.('EXT_color_buffer_float') && renderer.extensions?.has?.('OES_texture_float_linear'));
    this.type = full ? THREE.FloatType : THREE.HalfFloatType;
    const target = (wrap) => {
      const rt = new THREE.RenderTarget(N, N, { type: this.type, depthBuffer: false, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, wrapS: wrap, wrapT: wrap, generateMipmaps: true });
      rt.scissorTest = true; renderer.initRenderTarget(rt);
      rt.texture.generateMipmaps = false;          // (made on the final band of a round, not after every band: see update)
      return rt;
    };
    this.far = target(THREE.ClampToEdgeWrapping); this.near = target(THREE.RepeatWrapping);
    ENV.tLmFar.value = this.far.texture; ENV.tLmNear.value = this.near.texture;

    // heights for the near march, filled from the elevation tiles a block at a time
    this.H = full ? new Float32Array(N * N) : new Uint16Array(N * N);
    this.heightTex = new THREE.DataTexture(this.H, N, N, THREE.RedFormat, this.type);
    this.heightTex.wrapS = this.heightTex.wrapT = THREE.RepeatWrapping;
    this.heightTex.minFilter = this.heightTex.magFilter = THREE.LinearFilter; this.heightTex.needsUpdate = true;
    this.blockData = full ? new Float32Array(BLOCK * BLOCK) : new Uint16Array(BLOCK * BLOCK);
    this.blockTex = new THREE.DataTexture(this.blockData, BLOCK, BLOCK, THREE.RedFormat, this.type);
    this.blockTex.minFilter = this.blockTex.magFilter = THREE.NearestFilter;
    this.scratch = new Float32Array(BLOCK * BLOCK);
    this.blockAt = new Int32Array(NB * NB * 2).fill(0x7fffffff);    // which block of the world each block of the texture holds
    this.blockZoom = new Int8Array(NB * NB).fill(-1);               // and the elevation zoom it was filled from
    this.cb = [0x7fffffff, 0]; this.upgrade = 0; this.whole = true;

    this.uWin = uVal(new THREE.Vector4());
    this.tHeight = uTex(this.heightTex);
    this.farMat = fsMaterial(farBakeNode);
    this.nearMat = fsMaterial(makeNearBakeNode(this.tHeight, this.uWin), { uWin: this.uWin });
    this.quad = new FullscreenQuad();
    this.slice = 0; this.farSlice = 0; this.nearSlice = 0; this.bakePhase = 0; this.fresh = true;
    this.sun = new THREE.Vector3(); this.yRef = 0; this.last = new THREE.Vector3(1e9, 0, 0);
    this.enabled = true;
  }

  /** Fill one block of the height map from the finest elevation loaded over it. Returns the zoom used. */
  fillBlock(bi, bj, wx, wz, upload) {
    const x0 = wx * BLOCK * TS, z0 = wz * BLOCK * TS, x1 = x0 + BLOCK * TS, z1 = z0 + BLOCK * TS;
    let z = dem.BASE_Z;
    if (Math.max(Math.abs(x0), Math.abs(x1), Math.abs(z0), Math.abs(z1)) < WORLD_HALF) {
      for (let k = HEIGHT_Z; k > dem.BASE_Z; k--) if (dem.ensure(k, x0, z0, x1, z1, 40 + (HEIGHT_Z - k))) { z = k; break; }
    }
    if (this.blockAt[(bj * NB + bi) * 2] === wx && this.blockAt[(bj * NB + bi) * 2 + 1] === wz && this.blockZoom[bj * NB + bi] === z) return z;
    dem.sampleGrid(z, x0 + TS / 2, z0 + TS / 2, TS, BLOCK, this.scratch, null);
    this.raise?.(x0 + TS / 2, z0 + TS / 2, TS, BLOCK, this.scratch);          // tall buildings stand in the height map too (set by main.js)
    const half = this.type !== THREE.FloatType, s = this.scratch, H = this.H, B = this.blockData;
    for (let j = 0; j < BLOCK; j++) {
      const row = (bj * BLOCK + j) * N + bi * BLOCK;
      for (let i = 0; i < BLOCK; i++) {
        let v = s[j * BLOCK + i]; if (!(v > 0)) v = 0;
        if (half) v = THREE.DataUtils.toHalfFloat(v);
        H[row + i] = v; B[j * BLOCK + i] = v;
      }
    }
    if (upload) {
      const b = isWebGPU(this.renderer) ? this.renderer.backend : null;
      const dstGPU = b?.get?.(this.heightTex)?.texture;
      if (b?.device && dstGPU) {
        const bpp = half ? 2 : 4;
        b.device.queue.writeTexture(
          { texture: dstGPU, mipLevel: 0, origin: { x: bi * BLOCK, y: bj * BLOCK, z: 0 } },
          B,
          { offset: 0, bytesPerRow: BLOCK * bpp, rowsPerImage: BLOCK },
          { width: BLOCK, height: BLOCK, depthOrArrayLayers: 1 },
        );
      } else {
        this.blockTex.needsUpdate = true;
        this.renderer.copyTextureToTexture(this.blockTex, this.heightTex, null, tmpP.set(bi * BLOCK, bj * BLOCK));
      }
    }
    this.blockAt[(bj * NB + bi) * 2] = wx; this.blockAt[(bj * NB + bi) * 2 + 1] = wz; this.blockZoom[bj * NB + bi] = z;
    return z;
  }

  /** The world has moved under the maps (the window went to another part of the country), or something else
   *  they show has been replaced: forget every block of the near height map, so the next update refills it and
   *  bakes both maps afresh. */
  reset() { this.blockAt.fill(1e9); this.blockZoom.fill(-1); this.cb[0] = this.cb[1] = 1e9; this.fresh = true; }

  /** Something that raise() reads has changed (city tiles arrived): have every block refilled, a few a frame. */
  stale() { for (let b = 0; b < this.blockZoom.length; b++) if (this.blockZoom[b] > 0) this.blockZoom[b] = 0; }

  /** Bring the height map up to date with the window round world block (cx, cz). Returns true if every block had to be redone. */
  scroll(cx, cz) {
    const mod = (a) => ((a % NB) + NB) % NB;
    const moved = cx !== this.cb[0] || cz !== this.cb[1];
    this.cb[0] = cx; this.cb[1] = cz;
    let stale = 0;
    if (moved) {
      // blocks that now stand for another part of the world
      const todo = [];
      for (let j = -NB / 2; j < NB / 2; j++) for (let i = -NB / 2; i < NB / 2; i++) {
        const wx = cx + i, wz = cz + j, bi = mod(wx), bj = mod(wz), k = (bj * NB + bi) * 2;
        if (this.blockAt[k] !== wx || this.blockAt[k + 1] !== wz) todo.push(bi, bj, wx, wz);
      }
      stale = todo.length / 4;
      const all = stale > 200;                       // a new place: redo the lot and send the texture whole
      for (let k = 0; k < todo.length; k += 4) this.fillBlock(todo[k], todo[k + 1], todo[k + 2], todo[k + 3], !all);
      if (all) { this.heightTex.needsUpdate = true; return true; }
    }
    // a few blocks a frame are looked at again in case finer elevation has arrived since they were filled
    for (let n = 0; n < 12; n++) {
      const b = this.upgrade = (this.upgrade + 1) % (NB * NB);
      if (this.blockZoom[b] >= HEIGHT_Z || this.blockZoom[b] < 0) continue;
      const bi = b % NB, bj = (b / NB) | 0, k = b * 2;
      this.fillBlock(bi, bj, this.blockAt[k], this.blockAt[k + 1], true);
    }
    return false;
  }

  bake(mat, target, y0, rows) {
    target.scissor.set(0, y0, N, rows); target.viewport.set(0, 0, N, N);
    this.quad.draw(this.renderer, mat, target);
  }

  /** Once a frame, before the scene is drawn. cam: the camera's position; ground: the height of the land under it. */
  update(cam, ground = 0) {
    if (!this.enabled) return;
    const r = this.renderer, sun = ENV.uSunDir.value, prev = r.getRenderTarget();
    const span = BLOCK * TS, cx = Math.round(cam.x / span), cz = Math.round(cam.z / span);
    const scrolled = this.scroll(cx, cz);
    let full = this.fresh || scrolled;
    // The cloud term is baked for a level near the ground here, so the sideways step to a point's own height is short.
    if (Math.abs(ground - this.yRef) > 150) { this.yRef = Math.round(ground / 100) * 100; full = true; }
    if (this.sun.angleTo(sun) > 0.02 || this.last.distanceTo(cam) > 4000) full = true;
    this.sun.copy(sun); this.last.copy(cam);
    this.uWin.value.set(cx * span, cz * span, VALID, this.yRef);
    ENV.uLmCenter.value.set(cx * span, cz * span);
    ENV.uLmNear.value.w = this.yRef;
    const L = tmpV.copy(sun).multiplyScalar(1 / Math.max(sun.y, CLOUD_L_MIN));
    ENV.uLmSun.value.x = L.x; ENV.uLmSun.value.y = L.z;
    ENV.uLmView.value = ENV.uPixAngle.value;

    const rows = N / SLICES;
    perf.begin('ground light bake');
    if (full) {
      this.far.texture.generateMipmaps = true;
      this.near.texture.generateMipmaps = true;
      this.bake(this.farMat, this.far, 0, N);
      this.bake(this.nearMat, this.near, 0, N);
      this.farSlice = 0; this.nearSlice = 0; this.slice = 0; this.fresh = false;
    } else if ((this.bakePhase++ & 1) === 0) {
      // Alternate far and near incremental slices across frames: halves GPU submits & bake cost while keeping ~0.5 s full refresh.
      this.far.texture.generateMipmaps = this.farSlice === SLICES - 1;
      this.bake(this.farMat, this.far, this.farSlice * rows, rows);
      this.farSlice = (this.farSlice + 1) % SLICES;
      this.slice = this.farSlice;
    } else {
      this.near.texture.generateMipmaps = this.nearSlice === SLICES - 1;
      this.bake(this.nearMat, this.near, this.nearSlice * rows, rows);
      this.nearSlice = (this.nearSlice + 1) % SLICES;
    }
    r.setRenderTarget(prev);
    this.far.texture.generateMipmaps = false;
    this.near.texture.generateMipmaps = false;
    perf.end();
  }

}
