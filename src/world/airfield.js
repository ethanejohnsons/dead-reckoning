// Airfield scenery, built from the real layout of each field (airports.js):
// runways, taxiways and aprons painted on the ground as one layer of decals,
// extruded buildings, steady lights, and a windsock that answers to the wind.
//
// Pavement is drawn by one shader. The surface is tiling detail at several
// scales in field coordinates (aggregate, mottling, crack webs kept as distance
// fields so they stay hair-fine up close) plus seams, patches, stains and rubber
// worked out per pixel; paint is not a texture at all but geometry evaluated per
// pixel and box-filtered over the pixel's footprint, so it is as sharp as the
// screen allows at any range and fades instead of shimmering when it gets thin.
// Everything is lit as the terrain is (sun, sky, mountain and cloud shadow, haze)
// and takes the aircraft's shadow from the scene's shadow map; the buildings
// throw their own shadows on the ground as flat shapes swept along the sun.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { AIRPORTS } from './airports.js';
import { ENV } from '../core/env.js';
import { skyRadianceTSL, skyIrradianceTSL, applyAtmosphereTSL, atmosphereTransmittanceTSL } from './atmosphere.js';
import { regionHeightTSL, terrainLightTSL, cloudShadowTSL, localShadowTSL, sunMapCoverTSL, treeShadeTSL, localLightTSL } from './groundlight.js';
import { uVal, uSharedVal, uSharedArr as uArr, uTex, tslMaterial, makePointQuadGeo, billboardClip, screenToNdc, finiteVec3, finiteVec4 } from '../render/tsl.js';
import { mulberry32 } from '../core/noise.js';

// A field's scenery exists only this close to the camera: far enough that a field is in sight before the haze
// lets go of it on a clear day. Out there it is three draw calls (pavement, buildings, lamps); the building
// shadows and the windsocks are drawn only from close by.
const BUILD_DIST = 60000, DROP_DIST = 70000, SHADE_DIST = 7000, SOCK_DIST = 6000;
const LAMP_MIRROR = 45;              // the lamps' reflections in wet pavement, against what their drawn size and brightness would give
const KIND = { asphalt: 0, concrete: 1, gravel: 2, grass: 3 };
const T_AREA = 0, T_RIBBON = 1, T_RUNWAY = 2, T_LINE = 3, T_HOLD = 4, T_STRIP = 5;

// ------------------------------------------------------------------ shaders (TSL)

// The cold at a place. x: snow lying there (0..1): what has fallen around the aircraft (uSnow), wherever today's air
// lets it lie. y: how hard the ground is frozen (0 above freezing .. 1 from two degrees under: water does not lie as
// water there). The regional map carries the level snow lies above on an ordinary day, where the air is about 2 C;
// the weather's temperature shift moves it 150 m a degree (the rule of snowLine() in world/terrain.js), which gives
// the temperature here. The pack was measured where the air at the ground is uGroundT: snow lies on ground as cold as
// that and not on ground more than a few degrees warmer (the valley under a snowy pass), and it stays until the weather
// model melts it. So the pack decides when the ground turns white and when it clears, not the thermometer.
const groundColdTSL = TSL.Fn(([p]) => {
  const regA = ENV.tRegion.sample(p.xz.div(ENV.uWxHalf.mul(2.0)).add(0.5)).level(0).a;
  const hs = p.y.sub(regA).sub(ENV.uTAnom.mul(150.0));
  const t = TSL.float(2.2).sub(hs.div(150.0));
  return TSL.vec2(
    ENV.uSnow.mul(TSL.float(1.0).sub(TSL.smoothstep(2.0, 7.0, t.sub(TSL.max(ENV.uGroundT, 1.8))))),
    TSL.smoothstep(350.0, 650.0, hs)
  );
});

// Share of the interval [a, b] seen by a pixel centered on x whose footprint is w wide.
const cov1TSL = TSL.Fn(([a, b, x, w]) => {
  const hw = w.mul(0.5);
  return TSL.clamp(TSL.min(b, x.add(hw)).sub(TSL.max(a, x.sub(hw))).div(w), 0.0, 1.0);
}).setLayout({
  name: 'af_cov1',
  type: 'float',
  inputs: [
    { name: 'a', type: 'float' },
    { name: 'b', type: 'float' },
    { name: 'x', type: 'float' },
    { name: 'w', type: 'float' },
  ],
});
const rectCovTSL = TSL.Fn(([p, lo, hi, fw]) =>
  cov1TSL(lo.x, hi.x, p.x, fw.x).mul(cov1TSL(lo.y, hi.y, p.y, fw.y))
).setLayout({
  name: 'af_rectCov',
  type: 'float',
  inputs: [
    { name: 'p', type: 'vec2' },
    { name: 'lo', type: 'vec2' },
    { name: 'hi', type: 'vec2' },
    { name: 'fw', type: 'vec2' },
  ],
});
// The same for a train of bars (each `duty` wide, every `period`): exact at any range, so it cannot moire.
const pulseITSL = TSL.Fn(([x, period, duty]) => {
  const k = TSL.floor(x.div(period));
  return k.mul(duty).add(TSL.min(x.sub(k.mul(period)), duty));
}).setLayout({
  name: 'af_pulseI',
  type: 'float',
  inputs: [
    { name: 'x', type: 'float' },
    { name: 'period', type: 'float' },
    { name: 'duty', type: 'float' },
  ],
});
const pulsesTSL = TSL.Fn(([x, period, duty, w]) => {
  const hw = w.mul(0.5);
  return TSL.clamp(pulseITSL(x.add(hw), period, duty).sub(pulseITSL(x.sub(hw), period, duty)).div(w), 0.0, 1.0);
}).setLayout({
  name: 'af_pulses',
  type: 'float',
  inputs: [
    { name: 'x', type: 'float' },
    { name: 'period', type: 'float' },
    { name: 'duty', type: 'float' },
    { name: 'w', type: 'float' },
  ],
});
// A straight stroke from a to b, hw either side, cut square at both ends.
const strokeTSL = TSL.Fn(([p, a, b, hw, fw]) => {
  const d0 = b.sub(a);
  const l = TSL.max(TSL.length(d0), 1e-5);
  const d = d0.div(l);
  const n = TSL.vec2(d.y.negate(), d.x);
  const pa = p.sub(a);
  const q = TSL.vec2(TSL.dot(pa, d), TSL.dot(pa, n));
  const f = TSL.vec2(
    TSL.abs(d.x).mul(fw.x).add(TSL.abs(d.y).mul(fw.y)),
    TSL.abs(n.x).mul(fw.x).add(TSL.abs(n.y).mul(fw.y))
  );
  return cov1TSL(TSL.float(0.0), l, q.x, f.x).mul(cov1TSL(hw.negate(), hw, q.y, f.y));
}).setLayout({
  name: 'af_stroke',
  type: 'float',
  inputs: [
    { name: 'p', type: 'vec2' },
    { name: 'a', type: 'vec2' },
    { name: 'b', type: 'vec2' },
    { name: 'hw', type: 'float' },
    { name: 'fw', type: 'vec2' },
  ],
});
const hash1TSL = TSL.Fn(([n]) => TSL.fract(TSL.sin(n.mul(12.9898)).mul(43758.5453))).setLayout({
  name: 'af_hash1',
  type: 'float',
  inputs: [{ name: 'n', type: 'float' }],
});
const hash2TSL = TSL.Fn(([p]) => TSL.fract(TSL.sin(TSL.dot(p, TSL.vec2(127.1, 311.7))).mul(43758.5453))).setLayout({
  name: 'af_hash2',
  type: 'float',
  inputs: [{ name: 'p', type: 'vec2' }],
});

// The slope that rings spreading from raindrops give standing water: one drop to a cell, each on its own clock.
const ringsTSL = TSL.Fn(([p, cell, t]) => {
  const g = p.div(cell), c = TSL.floor(g);
  const h = hash2TSL(c);
  const ph = TSL.fract(t.mul(h.mul(0.5).add(0.9)).add(h.mul(7.3)));            // 0 as the drop lands .. 1 gone
  const d = g.sub(c).sub(TSL.vec2(hash2TSL(c.add(3.7)), hash2TSL(c.add(9.2))).mul(0.4).add(0.3));
  const r = TSL.length(d), w = r.sub(ph.mul(0.42)).mul(34.0);
  const env = TSL.float(1.0).sub(ph);
  return d.div(TSL.max(r, 1e-3)).mul(TSL.sin(w).mul(TSL.exp(w.mul(w).mul(-0.06))).mul(env).mul(env));
}).setLayout({
  name: 'af_rings',
  type: 'vec2',
  inputs: [
    { name: 'p', type: 'vec2' },
    { name: 'cell', type: 'float' },
    { name: 't', type: 'float' },
  ],
});
// Microfacet lobe (GGX) of a surface of roughness a, at the angle between its normal and the half-vector.
const lobeTSL = TSL.Fn(([ndh, a]) => {
  const a2 = a.mul(a), d = ndh.mul(ndh).mul(a2.sub(1.0)).add(1.0);
  return a2.div(d.mul(d).mul(3.14159));
}).setLayout({
  name: 'af_lobe',
  type: 'float',
  inputs: [
    { name: 'ndh', type: 'float' },
    { name: 'a', type: 'float' },
  ],
});
// A lamp seen in a wet surface: what a point light at l (from the surface point, any frame) sends back to the eye
// along V, for a lamp of unit strength. The streak drawn out toward the viewer is the lobe's own doing at a low angle.
const glintTSL = TSL.Fn(([l, N, V, a]) => {
  const d2 = TSL.max(TSL.dot(l, l), 0.01);
  const lDir = l.mul(TSL.inverseSqrt(d2));
  const H = TSL.normalize(lDir.add(V).add(TSL.vec3(0.0, 1.0e-5, 0.0)));
  const F = TSL.float(0.02).add(TSL.pow(TSL.clamp(TSL.float(1.0).sub(TSL.dot(V, H)), 0.0, 1.0), 5.0).mul(0.98));
  return lobeTSL(TSL.max(TSL.dot(N, H), 0.0), a)
    .mul(F)
    .mul(TSL.step(0.0, TSL.dot(N, lDir)))
    .div(d2.mul(TSL.max(TSL.dot(N, V), 0.0).mul(4.0).add(0.06)));
}).setLayout({
  name: 'af_glint',
  type: 'float',
  inputs: [
    { name: 'l', type: 'vec3' },
    { name: 'N', type: 'vec3' },
    { name: 'V', type: 'vec3' },
    { name: 'a', type: 'float' },
  ],
});

// Column-major 2D rotations matching GLSL mat2(0.84, 0.54, -0.54, 0.84) and mat2(0.60, -0.80, 0.80, 0.60).
const rot1 = (v) => TSL.vec2(v.x.mul(0.84).sub(v.y.mul(0.54)), v.x.mul(0.54).add(v.y.mul(0.84)));
const rot2 = (v) => TSL.vec2(v.x.mul(0.60).add(v.y.mul(0.80)), v.x.mul(-0.80).add(v.y.mul(0.60)));

function makePaveMaterial(tPave, uGlyph, uLampGlow) {
  // One numeral or letter (10 L, 11 C, 12 R): q in meters from the lower left corner of its box, h its height.
  const digitTSL = TSL.Fn(([q, n, h, fw]) => {
    const c = TSL.float(0.0).toVar();
    const base = TSL.int(n.add(0.5)).mul(10);
    const g = q.div(h), fg = fw.div(h);
    TSL.Loop({ start: TSL.int(0), end: TSL.int(10), type: 'int' }, ({ i }) => {
      const s = uGlyph.element(base.add(i)).toVar();
      TSL.If(s.x.lessThan(-0.5), () => { TSL.Break(); });
      c.assign(TSL.max(c, strokeTSL(g, s.xy, s.zw, TSL.float(0.043), fg)));
    });
    return c;
  });
  // A runway's designator as it is painted in the United States, read by a pilot looking along +y: one numeral or two
  // (no leading zero: "4", not "04"), and under them, nearer the threshold, the letter of a parallel runway.
  // code: the number + 100 x the letter (0 none, 1 L, 2 C, 3 R). q.y is measured from the foot of the lowest character;
  // up: how far above that the numerals stand (designatorRise).
  const designatorRiseTSL = TSL.Fn(([code, h]) => TSL.select(code.greaterThan(99.5), h.mul(1.33), TSL.float(0.0)));
  const designatorTSL = TSL.Fn(([q, code, h, fw]) => {
    const m = TSL.float(0.0).toVar();
    const letter = TSL.floor(code.div(100.0).add(0.01));
    const num = code.sub(letter.mul(100.0));
    const up = designatorRiseTSL(code, h);
    const inBox = TSL.abs(q.x).lessThanEqual(h.mul(0.42).add(fw.x))
      .and(q.y.greaterThanEqual(fw.y.negate()))
      .and(q.y.lessThanEqual(up.add(h).add(fw.y)));
    TSL.If(inBox, () => {
      TSL.If(q.y.greaterThan(up.sub(fw.y)), () => {
        const tens = TSL.floor(num.div(10.0).add(0.01));
        const ones = num.sub(tens.mul(10.0));
        const qn = TSL.vec2(q.x, q.y.sub(up));
        TSL.If(tens.greaterThan(0.5), () => {
          m.assign(TSL.max(
            digitTSL(qn.sub(TSL.vec2(h.mul(-0.40), 0.0)), tens, h, fw),
            digitTSL(qn.sub(TSL.vec2(h.mul(0.07), 0.0)), ones, h, fw)
          ));
        }).Else(() => {
          m.assign(digitTSL(qn.sub(TSL.vec2(h.mul(-0.165), 0.0)), ones, h, fw));
        });
      });
      TSL.If(letter.greaterThan(0.5).and(q.y.lessThan(h.add(fw.y))), () => {
        m.assign(TSL.max(m, digitTSL(q.sub(TSL.vec2(h.mul(-0.165), 0.0)), letter.add(9.0), h, fw)));
      });
    });
    return m;
  });

  // Paint at one end of a runway. q.x: meters right of the centerline for a pilot landing over this end;
  // q.y: meters in from the end of the pavement. dt: how far the threshold is displaced in.
  // Sizes follow ICAO Annex 14 for the runway's width and landing distance. Returns vec2(paint, yCl).
  const endMarksTSL = TSL.Fn(([q, dt, num, halfW, lda, cls, fw]) => {
    const W = halfW.mul(2.0), s = TSL.abs(q.x), y = q.y.sub(dt);
    const m = TSL.float(0.0).toVar();
    const sc = TSL.clamp(W.div(30.0), 0.45, 1.0);                       // narrow strips carry smaller paint
    // threshold: a comb of stripes, more of them on a wider runway, a double gap in the middle
    const n = TSL.select(W.greaterThanEqual(59.0), TSL.float(8.0),
      TSL.select(W.greaterThanEqual(44.0), TSL.float(6.0),
        TSL.select(W.greaterThanEqual(29.0), TSL.float(4.0),
          TSL.select(W.greaterThanEqual(22.0), TSL.float(3.0), TSL.float(2.0)))));
    const a = halfW.sub(TSL.select(W.greaterThanEqual(29.0), TSL.float(3.0), TSL.float(1.2))).div(n.mul(2.0));
    const y0 = sc.mul(6.0), y1 = y0.add(TSL.max(sc, 0.6).mul(30.0));
    m.assign(TSL.max(m, pulsesTSL(s.sub(a), a.mul(2.0), a, fw.x).mul(cov1TSL(a, n.mul(2.0).mul(a), s, fw.x)).mul(cov1TSL(y0, y1, y, fw.y))));
    // designator: 60 ft numerals, as the FAA paints them (smaller on a narrow runway)
    const h = sc.mul(18.3), y2 = y1.add(sc.mul(12.0));
    m.assign(TSL.max(m, designatorTSL(TSL.vec2(q.x, y.sub(y2)), num, h, fw)));
    const yCl = dt.add(y2).add(designatorRiseTSL(num, h)).add(h).add(sc.mul(12.0));
    TSL.If(dt.greaterThan(4.0), () => {
      // displaced threshold: a bar across the runway, and arrows up the centerline leading to it
      m.assign(TSL.max(m, rectCovTSL(TSL.vec2(s, y), TSL.vec2(0.0, -1.8), TSL.vec2(halfW.sub(1.5), 0.0), fw)));
      TSL.Loop({ start: TSL.int(0), end: TSL.int(2), type: 'int' }, ({ i: k }) => {
        const tip = dt.sub(5.0).sub(TSL.float(k).mul(34.0));
        TSL.If(tip.lessThan(24.0), () => { TSL.Break(); });
        m.assign(TSL.max(m, rectCovTSL(TSL.vec2(s, q.y), TSL.vec2(0.0, tip.sub(26.0)), TSL.vec2(0.45, tip.sub(2.0)), fw)));
        m.assign(TSL.max(m, strokeTSL(TSL.vec2(s, q.y), TSL.vec2(0.0, tip.sub(0.6)), TSL.vec2(4.2, tip.sub(7.6)), TSL.float(0.42), fw)));
      });
    });
    TSL.If(cls.greaterThan(1.5).and(y.greaterThan(100.0)), () => {
      // aiming point: two blocks either side of the centerline
      const dAim = TSL.select(lda.lessThan(800.0), TSL.float(150.0),
        TSL.select(lda.lessThan(1200.0), TSL.float(250.0),
          TSL.select(lda.lessThan(2400.0), TSL.float(300.0), TSL.float(400.0))));
      const wAim = TSL.select(W.greaterThanEqual(44.0), TSL.float(9.0), TSL.select(W.greaterThanEqual(29.0), TSL.float(6.0), TSL.float(4.0)));
      const inner = TSL.select(W.greaterThanEqual(44.0), TSL.float(9.0), TSL.select(W.greaterThanEqual(29.0), TSL.float(4.5), TSL.float(3.0)));
      const aimLen = TSL.select(lda.lessThan(1200.0), TSL.float(30.0), TSL.float(45.0));
      m.assign(TSL.max(m, rectCovTSL(TSL.vec2(s, y), TSL.vec2(inner, dAim), TSL.vec2(inner.add(wAim), dAim.add(aimLen)), fw)));
      TSL.If(cls.greaterThan(2.5), () => {
        // touchdown zone: pairs of bars every 150 m, three, then two, then one a side
        const kmax = TSL.select(lda.greaterThanEqual(2400.0), TSL.float(6.0), TSL.select(lda.greaterThanEqual(1500.0), TSL.float(5.0), TSL.float(4.0)));
        const k = TSL.floor(y.div(150.0).add(0.5 - 11.25 / 150.0));
        const yk = k.mul(150.0);
        const valid = k.greaterThanEqual(1.0).and(k.lessThanEqual(kmax))
          .and(TSL.abs(yk.sub(dAim)).greaterThan(60.0))
          .and(yk.add(22.5).lessThan(lda.mul(0.5)));
        TSL.If(valid, () => {
          const nb = TSL.select(k.lessThanEqual(2.0), TSL.float(3.0), TSL.select(k.lessThanEqual(4.0), TSL.float(2.0), TSL.float(1.0)));
          m.assign(TSL.max(m, pulsesTSL(s.sub(inner), TSL.float(3.3), TSL.float(1.8), fw.x)
            .mul(cov1TSL(inner, inner.add(nb.mul(3.3)).sub(1.5), s, fw.x))
            .mul(cov1TSL(yk, yk.add(22.5), y, fw.y))));
        });
      });
    });
    return TSL.vec2(m, yCl);
  });

  // The scene is multisampled. A plain varying is evaluated at the pixel center even when only a corner of
  // the pixel is covered, and on ground seen edge-on that center can lie past the plane's horizon, where
  // the value is garbage. So everything that is used as a value is centroid-sampled (always inside the
  // triangle); vGrad carries the same coordinates plainly, for screen-space derivatives only.
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vPaveWorld').setInterpolation('perspective', 'centroid');
  const vN = TSL.varying(TSL.vec3(0.0, 1.0, 0.0), 'vPaveN').setInterpolation('perspective', 'centroid');
  const vLocal = TSL.varying(TSL.vec2(0.0), 'vPaveLocal').setInterpolation('perspective', 'centroid');
  const vRC = TSL.varying(TSL.vec4(0.0), 'vPaveRC').setInterpolation('perspective', 'centroid');
  const vP0 = TSL.varying(TSL.vec4(0.0), 'vPaveP0').setInterpolation('perspective', 'centroid');
  const vP1 = TSL.varying(TSL.vec4(0.0), 'vPaveP1').setInterpolation('perspective', 'centroid');
  const vCold = TSL.varying(TSL.vec2(0.0), 'vPaveCold').setInterpolation('perspective', 'centroid');
  const vGrad = TSL.varying(TSL.vec4(0.0), 'vPaveGrad');

  const mat = tslMaterial({
    side: THREE.DoubleSide,
    // A decal on the graded ground: blended over it (land stays alpha 1 for the post-processing), never written to depth.
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -6,
  });

  mat.vertexNode = TSL.Fn(() => {
    const aRC = TSL.attribute('aRC', 'vec4');
    const aP0 = TSL.attribute('aP0', 'vec4');
    const aP1 = TSL.attribute('aP1', 'vec4');
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0));
    vWorld.assign(wp.xyz);
    vLocal.assign(TSL.positionLocal.xz);
    vN.assign(TSL.normalLocal);
    vCold.assign(groundColdTSL(wp.xyz));
    vRC.assign(aRC);
    vP0.assign(aP0);
    vP1.assign(aP1);
    vGrad.assign(TSL.vec4(aRC.xy, TSL.positionLocal.xz));
    // Far away the terrain under the pavement is a coarser mesh that no longer follows the graded plane
    // to the centimeter: ride a little above it, by less than a pixel's worth.
    const lift = TSL.max(TSL.distance(wp.xyz, TSL.cameraPosition).sub(600.0), 0.0).mul(0.0004);
    const transformed = TSL.vec3(TSL.positionLocal.x, TSL.positionLocal.y.add(lift), TSL.positionLocal.z);
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(TSL.modelWorldMatrix.mul(TSL.vec4(transformed, 1.0)));
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const type = TSL.floor(vRC.z.add(0.5)), kind = TSL.floor(vRC.w.add(0.5));
    // A runway's fourth number carries how busy it is and, in twos, how well it is plowed: 0 not at all, 1 a lane, 2 the width.
    const plowRaw = TSL.floor(vP1.w.mul(0.5).add(0.005));
    const traffic = vP1.w.sub(plowRaw.mul(2.0));
    const plow = plowRaw.mul(0.5);
    const p = vLocal, rc = vRC.xy;
    const Vraw = TSL.cameraPosition.sub(vWorld);
    const dist = TSL.max(TSL.length(Vraw), 0.01);
    const V = Vraw.div(dist);
    // Screen-space derivatives eagerly evaluated in uniform control flow (WGSL requirement).
    const gx = TSL.vec4(0.0).toVar(); gx.assign(TSL.clamp(TSL.dFdx(vGrad), -1e4, 1e4));
    const gy = TSL.vec4(0.0).toVar(); gy.assign(TSL.clamp(TSL.dFdy(vGrad), -1e4, 1e4));
    const wGx = TSL.vec2(0.0).toVar(); wGx.assign(TSL.dFdx(vWorld.xz));
    const wGy = TSL.vec2(0.0).toVar(); wGy.assign(TSL.dFdy(vWorld.xz));
    // Footprint of this pixel on the ground along each axis of the feature's own coordinates (m).
    const fw = TSL.max(TSL.vec2(TSL.length(TSL.vec2(gx.x, gy.x)), TSL.length(TSL.vec2(gx.y, gy.y))), TSL.vec2(1e-4));
    const fpx = TSL.max(TSL.max(TSL.length(gx.zw), TSL.length(gy.zw)), 1e-4);   // and its longest reach in any direction
    const halfW = vP0.x, L = vP0.y;

    // ---- detail, each scale on its own rotated grid (explicit gradients: see the note on vGrad)
    const lx = gx.zw, ly = gy.zw;
    const r1p = rot1(p), r1lx = rot1(lx), r1ly = rot1(ly);
    const r2p = rot2(p), r2lx = rot2(lx), r2ly = rot2(ly);
    const t0 = tPave.sample(p.div(1.37)).grad(lx.div(1.37), ly.div(1.37));                        // aggregate, about 3 mm a texel
    const t1 = tPave.sample(r1p.div(7.3)).grad(r1lx.div(7.3), r1ly.div(7.3));
    const t2 = tPave.sample(r2p.div(23.0)).grad(r2lx.div(23.0), r2ly.div(23.0));
    const S3 = TSL.vec2(1.0 / 38.0, 1.0 / 170.0);                                                 // the coarse web is drawn out along the feature:
    const t3 = tPave.sample(rc.mul(S3).add(0.31)).grad(gx.xy.mul(S3), gy.xy.mul(S3));             // pavement cracks along its paving lanes first
    const d1 = ENV.tDetail.sample(r2p.div(61.0)).grad(r2lx.div(61.0), r2ly.div(61.0));
    const d2 = ENV.tDetail.sample(p.div(410.0).add(0.17)).grad(lx.div(410.0), ly.div(410.0));
    const S1 = TSL.vec2(1.0 / 2.9, 1.0 / 83.0), S2 = TSL.vec2(1.0 / 0.83, 1.0 / 37.0);
    const st = tPave.sample(rc.mul(S1)).grad(gx.xy.mul(S1), gy.xy.mul(S1));                       // streaks drawn out along the feature
    const st2 = tPave.sample(rc.mul(S2).add(TSL.vec2(0.4, 0.0))).grad(gx.xy.mul(S2), gy.xy.mul(S2));
    const agg = t0.r, mot = t1.g, blot = t3.a;
    const cd = t2.b.mul(0.27), sd = t3.b.mul(0.445);                                              // meters to the nearest crack in the fine and the coarse web
    const cdw = fpx, sdw = fpx;                                                                   // a distance field changes by a meter a meter
    const isRunway = TSL.step(1.5, type).mul(TSL.step(type, 2.5));
    const isRibbon = TSL.step(0.5, type).mul(TSL.step(type, 1.5));

    // ---- asphalt
    const age = TSL.smoothstep(0.25, 0.8, d2.g.add(mot.sub(0.5).mul(0.3)));
    const asph = TSL.mix(TSL.vec3(0.150, 0.153, 0.162), TSL.vec3(0.275, 0.270, 0.255), age)
      .mul(d1.g.mul(0.22).add(0.80).add(d2.r.sub(0.5).mul(0.18))).toVar();
    // resurfaced lengths of runway: a tone to each, with a hard joint between them
    const secX = rc.y.div(233.0).add(0.37), secK = TSL.floor(secX);
    const secTone = TSL.mix(hash1TSL(secK.sub(1.0)), hash1TSL(secK), TSL.clamp(secX.sub(secK).mul(233.0).div(fw.y), 0.0, 1.0));
    asph.mulAssign(TSL.float(1.0).add(isRunway.mul(secTone.sub(0.5)).mul(0.16)));
    // patches: now and then a rectangle of newer or older surface, with a tarred edge
    const pScale = TSL.vec2(11.0, 37.0);
    const pg = rc.div(pScale), pc = TSL.floor(pg);
    const ph = hash2TSL(pc);
    const lo = pc.add(TSL.vec2(hash2TSL(pc.add(3.1)).mul(0.3).add(0.08), hash2TSL(pc.add(5.7)).mul(0.3).add(0.08))).mul(pScale);
    const sz = TSL.vec2(hash2TSL(pc.add(7.3)).mul(5.0).add(2.2), hash2TSL(pc.add(9.1)).mul(14.0).add(3.0));
    const hasPatch = TSL.step(ph, 0.16);
    const patchIn = rectCovTSL(rc, lo, lo.add(sz), fw).mul(hasPatch);
    const patchEdge = rectCovTSL(rc, lo.sub(0.05), lo.add(sz).add(0.05), fw)
      .sub(rectCovTSL(rc, lo.add(0.05), lo.add(sz).sub(0.05), fw)).mul(hasPatch);
    asph.mulAssign(TSL.float(1.0).add(patchIn.mul(TSL.select(hash2TSL(pc.add(1.7)).greaterThan(0.5), TSL.float(-0.22), TSL.float(0.16)))));
    asph.mulAssign(mot.mul(0.24).add(0.88));
    asph.mulAssign(agg.mul(0.80).add(0.60));                                                      // stones in the binder; the mip chain smooths it with range
    // cracks: a fine web where the surface is old, sealed with tar where it was worst
    const upkeep = TSL.float(1.0).sub(isRunway.mul(traffic).mul(0.55));                           // a busy runway is kept in better repair
    const old = TSL.smoothstep(0.52, 0.78, d1.r.add(blot.sub(0.5).mul(0.3))).mul(upkeep);
    const crack = TSL.float(1.0).sub(TSL.smoothstep(0.004, cdw.mul(1.2).add(0.005), cd))
      .mul(old).mul(TSL.smoothstep(0.38, 0.62, t1.a.add(st.g.sub(0.5).mul(0.4))));                // broken runs of it, never the whole net
    const seal = TSL.float(1.0).sub(TSL.smoothstep(0.03, sdw.add(0.032), sd))
      .mul(TSL.smoothstep(0.50, 0.66, d1.g.add(t1.a.sub(0.5).mul(0.35))));
    // paving lanes: a joint every few meters across a runway or taxiway, running its whole length
    const lanes = TSL.max(TSL.floor(halfW.mul(2.0).div(3.8).add(0.5)), 1.0);
    const lw = halfW.mul(2.0).div(lanes);
    const lj = TSL.abs(TSL.fract(rc.x.div(lw).add(TSL.mod(lanes, 2.0).mul(0.5)).add(0.5)).sub(0.5)).mul(lw).add(t1.a.sub(0.5).mul(0.04));
    const joint0 = cov1TSL(TSL.float(-0.025), TSL.float(0.025), lj, fw.x)
      .mul(isRunway.add(isRibbon)).mul(TSL.step(1.5, lanes)).mul(TSL.step(0.4, st.g).mul(0.5).add(0.5));
    // and one across it at the end of each day's paving
    const tx = rc.y.div(97.0).add(0.2);
    const tj = TSL.abs(TSL.fract(tx).sub(0.5)).mul(97.0);
    const joint = TSL.max(joint0, cov1TSL(TSL.float(-0.03), TSL.float(0.03), tj, fw.y).mul(isRunway));
    asph.mulAssign(TSL.float(1.0).sub(TSL.max(TSL.max(crack, patchEdge), joint.mul(0.8)).mul(0.30)));
    asph.assign(TSL.mix(asph, TSL.vec3(0.055, 0.055, 0.06), seal.mul(0.8).mul(upkeep.mul(0.45).add(0.55))));
    // oil and fuel: drips down the middle of a taxiway, blots on an apron
    const drip = TSL.exp(rc.x.mul(rc.x).negate().div(0.9)).mul(isRibbon).mul(st.a.mul(0.65).add(0.35));
    const blots = TSL.smoothstep(0.70, 0.90, t1.a.mul(0.5).add(d1.b.mul(0.55))).mul(TSL.float(1.0).sub(isRunway));
    asph.mulAssign(TSL.float(1.0).sub(drip.mul(0.3)).sub(blots.mul(0.3)));

    // ---- concrete: pale slabs with dark joints, weather-stained
    const sl = TSL.abs(TSL.fract(rc.div(6.0)).sub(0.5)).mul(6.0);
    const slab = TSL.max(cov1TSL(TSL.float(-0.012), TSL.float(0.012), TSL.float(3.0).sub(sl.x), fw.x),
      cov1TSL(TSL.float(-0.012), TSL.float(0.012), TSL.float(3.0).sub(sl.y), fw.y));
    const sid = TSL.floor(rc.div(6.0));
    const conc0 = TSL.vec3(0.56, 0.545, 0.50)
      .mul(hash2TSL(sid).mul(0.2).add(0.86))
      .mul(d1.g.mul(0.2).add(0.84))
      .mul(mot.mul(0.2).add(0.9))
      .mul(agg.mul(0.36).add(0.82))
      .mul(TSL.float(1.0).sub(blots.mul(0.22)).sub(slab.mul(0.5)).sub(crack.mul(0.25)));
    const conc = TSL.mix(conc0, TSL.vec3(0.06), seal.mul(0.6));

    // ---- gravel and mown grass
    const rutD = TSL.abs(rc.x).sub(1.3);
    const grav = TSL.mix(TSL.vec3(0.30, 0.28, 0.24), TSL.vec3(0.50, 0.47, 0.42), d1.g)
      .mul(agg.add(0.5))
      .mul(mot.mul(0.36).add(0.82))
      .mul(TSL.float(1.0).add(TSL.exp(rutD.mul(rutD).negate().div(0.5)).mul(0.16).mul(isRunway.add(isRibbon).add(TSL.step(4.5, type)))));   // wheel tracks, packed pale
    const mow = pulsesTSL(rc.x.add(d1.r.sub(0.5).mul(0.6)), TSL.float(4.8), TSL.float(2.4), fw.x);
    const gras = TSL.mix(TSL.vec3(0.115, 0.185, 0.055), TSL.vec3(0.20, 0.245, 0.085), d1.g)
      .mul(mot.mul(0.44).add(0.78))
      .mul(mow.mul(0.14).add(0.93));

    const alb = TSL.select(kind.lessThan(0.5), asph, TSL.select(kind.lessThan(1.5), conc, TSL.select(kind.lessThan(2.5), grav, gras))).toVar();
    const soft = TSL.step(1.5, kind);                                                             // gravel and grass have ragged edges
    const alpha = TSL.float(1.0).toVar(), paint = TSL.float(0.0).toVar(), yellow = TSL.float(0.0).toVar();
    const rubber = TSL.float(0.0).toVar();
    const thin = TSL.float(1.0).toVar(), worn = TSL.float(0.0).toVar();                           // how much of the ground shows through this surface (grass is hardly a layer at all); wheel-worn hollows

    TSL.If(type.lessThan(0.5), () => {
      thin.assign(TSL.select(kind.greaterThan(2.5), TSL.float(0.34), TSL.select(kind.greaterThan(1.5), TSL.float(0.9), TSL.float(1.0))));
      alpha.assign(thin);
    }).ElseIf(type.lessThan(1.5), () => {
      const rag = mot.sub(0.5).mul(TSL.mix(0.12, 1.6, soft));
      thin.assign(TSL.select(kind.greaterThan(2.5), TSL.float(0.34), TSL.select(kind.greaterThan(1.5), TSL.float(0.9), TSL.float(1.0))));
      alpha.assign(cov1TSL(halfW.negate(), halfW, rc.x.add(rag), fw.x.add(soft.mul(1.5))).mul(thin));
    }).ElseIf(type.lessThan(2.5), () => {
      // ---- a paved runway and its paint
      const dtA = vP0.z, dtB = vP0.w, cls = vP1.z, lda = L.sub(dtA).sub(dtB), W = halfW.mul(2.0), sAbs = TSL.abs(rc.x);
      alpha.assign(cov1TSL(halfW.negate(), halfW, rc.x.add(mot.sub(0.5).mul(0.14)), fw.x).mul(cov1TSL(TSL.float(0.0), L, rc.y, fw.y)));
      // the two designators come packed in one number: this end's + 1024 x the far end's (see buildGround)
      const codeB = TSL.floor(vP1.x.div(1024.0).add(0.001));
      const codeA = vP1.x.sub(codeB.mul(1024.0));
      const emA = endMarksTSL(rc, dtA, codeA, halfW, lda, cls, fw);
      const emB = endMarksTSL(TSL.vec2(rc.x.negate(), L.sub(rc.y)), dtB, codeB, halfW, lda, cls, fw);
      const yA = emA.y, yB = emB.y;
      paint.assign(TSL.max(emA.x, emB.x));
      // centerline, 30 m on and 20 m off between the two sets of numbers
      const cw = TSL.select(W.greaterThanEqual(44.0), TSL.float(0.9), TSL.select(W.greaterThanEqual(29.0), TSL.float(0.45), TSL.float(0.3)));
      paint.assign(TSL.max(paint, pulsesTSL(rc.y.sub(yA), TSL.float(50.0), TSL.float(30.0), fw.y)
        .mul(cov1TSL(yA, L.sub(yB), rc.y, fw.y))
        .mul(cov1TSL(cw.mul(-0.5), cw.mul(0.5), rc.x, fw.x))));
      // side stripes
      const sw = TSL.select(W.greaterThanEqual(29.0), TSL.float(0.9), TSL.float(0.45));
      paint.assign(TSL.max(paint, cov1TSL(halfW.sub(0.4).sub(sw), halfW.sub(0.4), sAbs, fw.x)
        .mul(cov1TSL(TSL.float(1.0), L.sub(1.0), rc.y, fw.y))));
      // rubber where the wheels arrive, in streaks, heaviest a little past the aiming point; a duller band all the way down
      const reach = TSL.clamp(lda.div(1600.0), 0.5, 1.0);
      const za = rc.y.sub(dtA).sub(reach.mul(340.0)).div(reach.mul(250.0));
      const zb = L.sub(rc.y).sub(dtB).sub(reach.mul(340.0)).div(reach.mul(250.0));
      const lxR = rc.x.div(halfW.mul(0.42));
      const zone = TSL.exp(za.mul(za).negate()).add(TSL.exp(zb.mul(zb).negate()));
      const lat = TSL.exp(lxR.mul(lxR).negate());
      const tracks = TSL.smoothstep(0.3, 0.75, st.a.mul(0.65).add(st2.g.mul(0.55)));
      rubber.assign(TSL.clamp(zone.mul(lat).mul(tracks.mul(0.95).add(0.25)).mul(traffic).mul(1.25), 0.0, 0.92));
      rubber.assign(TSL.max(rubber, lat.mul(0.16).mul(st.g.mul(0.6).add(0.4)).mul(traffic.mul(0.6).add(0.4))));
      worn.assign(TSL.clamp(zone, 0.0, 1.0).mul(lat));
    }).ElseIf(type.lessThan(3.5), () => {
      // ---- a yellow line down a taxiway or onto a stand
      yellow.assign(cov1TSL(vP0.x.negate(), vP0.x, rc.x, fw.x));
      alpha.assign(yellow);
    }).ElseIf(type.lessThan(4.5), () => {
      // ---- holding position: two solid lines on the side you wait, two broken ones toward the runway
      const w = vP0.y;
      const bars = cov1TSL(TSL.float(0.0), w, rc.y, fw.y).add(cov1TSL(w.mul(2.0), w.mul(3.0), rc.y, fw.y));
      const dash = cov1TSL(w.mul(4.0), w.mul(5.0), rc.y, fw.y).add(cov1TSL(w.mul(6.0), w.mul(7.0), rc.y, fw.y))
        .mul(pulsesTSL(rc.x.add(halfW), w.mul(12.0), w.mul(6.0), fw.x));
      yellow.assign(TSL.clamp(bars.add(dash), 0.0, 1.0).mul(cov1TSL(halfW.negate(), halfW, rc.x, fw.x)));
      alpha.assign(yellow);
    }).Else(() => {
      // ---- a grass or gravel strip: a soft-edged band with white boards along its sides and across its ends
      const dtA = vP0.z, dtB = vP0.w, sAbs = TSL.abs(rc.x);
      const rag = mot.sub(0.5).mul(2.4).add(d1.r.sub(0.5).mul(3.0));
      thin.assign(TSL.select(kind.greaterThan(2.5), TSL.float(0.46), TSL.float(0.93)));
      alpha.assign(TSL.smoothstep(halfW.add(1.5), halfW.sub(2.5), sAbs.add(rag))
        .mul(TSL.smoothstep(-2.0, 3.0, TSL.min(rc.y, L.sub(rc.y)).add(rag))).mul(thin));
      const side = cov1TSL(halfW, halfW.add(1.2), sAbs, fw.x)
        .mul(pulsesTSL(rc.y.sub(dtA), TSL.float(60.0), TSL.float(4.0), fw.y))
        .mul(cov1TSL(dtA, L.sub(dtB).add(4.0), rc.y, fw.y));
      const ends = pulsesTSL(halfW.sub(sAbs), TSL.float(6.0), TSL.float(4.0), fw.x)
        .mul(cov1TSL(TSL.float(0.0), TSL.float(16.0), halfW.sub(sAbs), fw.x))
        .mul(cov1TSL(dtA, dtA.add(1.2), rc.y, fw.y).add(cov1TSL(L.sub(dtB).sub(1.2), L.sub(dtB), rc.y, fw.y)));
      paint.assign(TSL.max(side, ends));
      alpha.assign(TSL.max(alpha, paint));
    });

    // Paint wears: thin in places, the surface showing through its cracks, rubber laid over the top of it.
    const wear = TSL.float(1.0).sub(TSL.smoothstep(0.45, 0.8, t1.a).mul(0.3)).sub(crack.mul(0.25));
    alb.assign(TSL.mix(alb, TSL.vec3(0.88, 0.88, 0.85).mul(agg.mul(0.28).add(0.76)).mul(mot.mul(0.2).add(0.9)), paint.mul(wear)));
    alb.assign(TSL.mix(alb, TSL.vec3(0.90, 0.60, 0.05).mul(agg.mul(0.26).add(0.78)), yellow.mul(wear.mul(0.28).add(0.72))));
    alb.assign(TSL.mix(alb, TSL.vec3(0.05, 0.05, 0.054).mul(agg.mul(0.6).add(0.7)), rubber));
    const gloss = TSL.float(1.0).add(rubber.mul(2.0)).add(seal.mul(1.5)).add(paint.mul(0.5));

    // ---- the weather on it: snow lying, the surface wet, water standing in the hollows
    const paved = TSL.float(1.0).sub(soft), across = TSL.abs(rc.x).div(TSL.max(halfW, 0.5));
    const vSnow = vCold.x, wetNow = ENV.uWet.mul(TSL.float(1.0).sub(vCold.y.mul(0.85)));          // frozen ground is not wet ground
    // The lie of the surface over a few meters, and its finer unevenness: 0 the hollows .. 1 the high spots (in the field's
    // frame, so the same under every layer; the noise keeps to the middle of its range, hence the stretch). A threshold
    // drawn through one tiling texture shows its tile as a lattice, so three scales on three grids go into each.
    const relief = TSL.float(0.5).toVar(), uneven = TSL.float(0.5).toVar();
    TSL.If(vSnow.greaterThan(0.004).or(wetNow.greaterThan(0.004)), () => {
      const dw = ENV.tDetail.sample(r1p.div(17.0).add(0.43)).grad(r1lx.div(17.0), r1ly.div(17.0));
      relief.assign(TSL.clamp(t2.g.mul(0.45).add(d1.r.mul(0.3)).add(dw.g.mul(0.25)).sub(0.3).mul(2.5), 0.0, 1.0));
      uneven.assign(TSL.clamp(dw.r.mul(0.45).add(d1.g.mul(0.3)).add(mot.mul(0.25)).sub(0.3).mul(2.5), 0.0, 1.0));
    });
    const snowOp = TSL.float(0.0).toVar();
    TSL.If(vSnow.greaterThan(0.004), () => {
      // The busy fields plow: the main runway of an airline airport across most of its width, with the markings
      // showing in the cleared part and the snow left in a bank along each edge; a lane down the middle elsewhere, and
      // down the taxiways; the aprons pass by pass, a ridge left between passes. A small strip lies as the snow left it.
      const cleared = TSL.float(0.0).toVar();
      TSL.If(plow.greaterThan(0.25), () => {
        TSL.If(type.lessThan(0.5), () => {
          cleared.assign(TSL.float(1.0).sub(pulsesTSL(rc.x.add(d1.g.sub(0.5).mul(2.0)), TSL.float(13.0), TSL.float(1.4), fw.x)).mul(0.85));
        }).ElseIf(type.lessThan(1.5), () => {
          cleared.assign(TSL.float(1.0).sub(TSL.smoothstep(0.5, 0.75, across)));
        }).ElseIf(type.lessThan(2.5), () => {
          cleared.assign(TSL.select(plow.greaterThan(0.75),
            TSL.float(1.0).sub(TSL.smoothstep(0.66, 0.8, across)),
            TSL.float(1.0).sub(TSL.smoothstep(0.3, 0.45, across)).mul(0.85)));
        }).Else(() => {
          cleared.assign(1.0);
        });
      });
      const depth = vSnow.mul(TSL.float(1.0).sub(cleared.mul(0.86)));
      // Where it settles first; what the plow leaves is in streaks along the runway. The first tenth of a full
      // pack is a patchy dusting, by about half the ground is covered, and from there it only deepens.
      const lie = TSL.mix(uneven, TSL.clamp(st.g.sub(0.3).mul(2.5), 0.0, 1.0), cleared.mul(isRunway).mul(0.6));
      const cover = TSL.smoothstep(0.0, 1.0, depth.mul(3.5).sub(paved.mul(0.25)).sub(lie).mul(2.0));   // (pavement holds the day's warmth a little longer than grass)
      snowOp.assign(cover.mul(TSL.mix(0.5, 1.0, TSL.smoothstep(0.1, 0.45, depth))));                  // a dusting is thin: the paint shows through it
      const snowCol = TSL.vec3(0.86, 0.89, 0.93).mul(mot.mul(0.1).add(0.93)).toVar();
      snowCol.assign(TSL.mix(snowCol, TSL.vec3(0.56, 0.57, 0.59), cleared.mul(0.45)));                // plowed and driven on: packed and gray
      const slush = wetNow.mul(TSL.float(1.0).sub(TSL.smoothstep(0.2, 0.6, depth)));                  // melting: sodden and gray, going in patches
      snowCol.assign(TSL.mix(snowCol, TSL.vec3(0.40, 0.42, 0.45), slush.mul(0.7)));
      snowOp.mulAssign(TSL.float(1.0).sub(slush.mul(0.35)));
      alb.assign(TSL.mix(alb, snowCol, snowOp));
    });
    // Wet: damp is the surface darkened by water in it (the high spots dry first, the ground around the hollows last),
    // film the water lying over it while it is soaked, puddle the water standing where the surface is low. Puddles
    // shrink as the ground dries and are the last thing to go.
    const damp = TSL.float(0.0).toVar(), film = TSL.float(0.0).toVar(), puddle = TSL.float(0.0).toVar();
    TSL.If(wetNow.greaterThan(0.004), () => {
      const ruts = TSL.exp(rutD.mul(rutD).negate().div(0.5));
      // how far up the hollows fill: most on an apron, least on a runway's crown, more toward its edges and where the wheels have worn it
      const edgeW = TSL.smoothstep(0.45, 0.95, across);
      const fill = TSL.select(type.lessThan(0.5), TSL.float(0.25),
        TSL.select(type.lessThan(1.5), edgeW.mul(0.10).add(0.14),
          TSL.select(type.lessThan(2.5), edgeW.mul(0.13).add(0.07).add(worn.mul(0.10)),
            TSL.select(type.lessThan(4.5), TSL.float(0.14), ruts.mul(0.22).add(0.10)))));
      const low = TSL.select(type.greaterThan(4.5), TSL.mix(relief, TSL.clamp(st.a.sub(0.3).mul(2.5), 0.0, 1.0), 0.45), relief);   // on a grass strip the water lies along the wheel tracks
      // drying, the water sinks back into the lowest hollows, and the last of it goes only when the ground is all but dry
      const noSnow = TSL.float(1.0).sub(snowOp);
      puddle.assign(TSL.smoothstep(0.0, TSL.min(fpx, 2.0).mul(0.08).add(0.05), fill.sub(TSL.float(1.0).sub(TSL.sqrt(wetNow)).mul(0.22)).sub(low))
        .mul(TSL.smoothstep(0.0, 0.1, wetNow)).mul(noSnow));
      damp.assign(TSL.smoothstep(0.0, 0.2, wetNow.mul(1.9).sub(TSL.mix(uneven, relief, 0.5).mul(0.9))).mul(noSnow));
      film.assign(damp.mul(TSL.smoothstep(0.3, 0.9, wetNow)));
      const dark = TSL.select(kind.lessThan(0.5), TSL.float(0.52),
        TSL.select(kind.lessThan(1.5), TSL.float(0.60),
          TSL.select(kind.lessThan(2.5), TSL.float(0.62), TSL.float(0.84))));
      alb.mulAssign(TSL.mix(1.0, TSL.mix(dark, 0.88, TSL.max(paint, yellow)), TSL.max(damp, puddle)));
      alpha.assign(TSL.mix(alpha, alpha.div(thin), puddle.mul(0.85)));                                // standing water hides the grass it stands in
    });

    // ---- light, as the terrain is lit
    const Nb = TSL.vec3(
      t0.g.sub(0.5).mul(0.22).add(t1.r.sub(0.5).mul(0.06)),
      0.0,
      t0.a.sub(0.5).mul(0.22).add(t1.b.sub(0.5).mul(0.06))
    ).mul(TSL.exp(dist.negate().div(90.0)));
    const N = TSL.normalize(vN.add(Nb.mul(TSL.float(1.0).sub(snowOp.mul(0.8)))));
    // Mountain shadow per pixel (its edge is sharp now, and a runway's triangles are long), then the aircraft's and the buildings' shadows.
    const gLit = terrainLightTSL(vWorld, regionHeightTSL(vWorld.xz));
    const trees = treeShadeTSL(vWorld, wGx, wGy);                     // trees beside the field shade it as they shade the land
    const shadow = gLit.x.mul(localShadowTSL(vWorld)).mul(TSL.float(1.0).sub(cloudShadowTSL(vWorld).mul(0.9))).mul(TSL.float(1.0).sub(trees.mul(0.9)));
    const ndl = TSL.max(TSL.dot(N, ENV.uSunDir), 0.0);
    const amb = skyIrradianceTSL(N).mul(TSL.float(1.0).sub(gLit.y.mul(0.5))).mul(TSL.float(1.0).sub(trees.mul(ENV.uTreeShadeP.y).mul(0.21)));
    // Seen at a low angle a dry road goes pale: the stones' flat tops catch the sky. (Wet, the water does the reflecting: below.)
    const dry = TSL.float(1.0).sub(soft).mul(TSL.float(1.0).sub(TSL.max(TSL.max(damp, puddle), snowOp)));
    const graze = TSL.pow(TSL.clamp(TSL.float(1.0).sub(V.y), 0.0, 1.0), 5.0).mul(dry);
    const sunRefl = TSL.max(TSL.dot(TSL.reflect(ENV.uSunDir.negate(), N), V), 0.0);
    const col = alb.mul(ENV.uSunCol.mul(ndl).mul(shadow).add(amb).add(localLightTSL(vWorld, N)))
      .mul(graze.mul(0.5).add(1.0)).toVar();
    col.addAssign(ENV.uSunCol.mul(shadow).mul(TSL.pow(sunRefl, 14.0)).mul(0.045).mul(dry).add(ENV.uAmbSky.mul(graze).mul(0.10)).mul(gloss));
    col.addAssign(snowOp.mul(ENV.uSunCol).mul(shadow).mul(TSL.pow(sunRefl, 24.0)).mul(0.18));         // the sheen of snow, as on the terrain

    // The water's own surface: it mirrors the sky by Fresnel's rule, sharply where it stands and in a blur where it is
    // only a film over the stones; the sun (or the moon) glints in it, and so do the lamps.
    const mirror = TSL.mix(damp.mul(paved.add(soft.mul(TSL.select(kind.greaterThan(2.5), TSL.float(0.12), TSL.float(0.45))))), 1.0, puddle);
    TSL.If(mirror.greaterThan(0.004), () => {
      // Standing water is level but for what the wind and the rain do to it: ripples that grow with the wind, rings
      // from the drops. Too far off to draw, they roughen the mirror instead.
      const rip = TSL.vec2(0.0).toVar();
      const rough = TSL.float(0.025).toVar();
      TSL.If(puddle.greaterThan(0.004), () => {
        const blow = TSL.smoothstep(1.0, 9.0, ENV.uWind), nearK = TSL.exp(dist.negate().div(70.0));
        const drift = TSL.vec2(0.11, 0.07).mul(ENV.uTime);
        const rA = ENV.tDetail.sample(p.div(1.7).add(drift)).grad(lx.div(1.7), ly.div(1.7)).ba.sub(0.5);
        const rB = ENV.tDetail.sample(r1p.div(0.63).sub(drift.mul(1.6))).grad(r1lx.div(0.63), r1ly.div(0.63)).ba.sub(0.5);
        rip.assign(rA.add(rB.mul(0.6)).mul(blow.mul(0.5).add(0.03)).mul(nearK));
        const seen = TSL.float(1.0).sub(TSL.smoothstep(0.012, 0.045, fpx));
        const rainK = TSL.min(ENV.uRain.mul(2.5), 1.0);
        TSL.If(ENV.uRain.greaterThan(0.02).and(seen.greaterThan(0.0)), () => {
          rip.addAssign(ringsTSL(p, TSL.float(0.55), ENV.uTime)
            .add(ringsTSL(p.add(3.1), TSL.float(0.34), ENV.uTime.mul(1.13))).mul(0.55).mul(rainK).mul(seen));
        });
        rough.addAssign(blow.mul(0.14).add(0.03).mul(TSL.float(1.0).sub(nearK)).add(rainK.mul(0.07).mul(TSL.float(1.0).sub(seen))));
      });
      const a = TSL.mix(TSL.mix(0.5, 0.2, film), rough, puddle);
      // The film follows the surface under it, loosely. Its unevenness is taken from the two coarser scales of the
      // detail: the finest repeats every meter or so, and a mirror shows that up as a lattice of glints at night.
      const Nf = TSL.vec3(
        t1.g.sub(0.5).mul(0.10).add(t2.a.sub(0.5).mul(0.08)),
        0.0,
        t1.a.sub(0.5).mul(0.10).add(t2.g.sub(0.5).mul(0.08))
      ).mul(TSL.exp(dist.negate().div(250.0))).add(Nb.mul(TSL.exp(dist.negate().div(25.0)).mul(0.5)));
      const Nw = TSL.normalize(vN.add(TSL.mix(Nf.mul(TSL.float(1.0).sub(film.mul(0.5))), TSL.vec3(rip.x, 0.0, rip.y), puddle)));
      const ndv = TSL.max(TSL.dot(Nw, V), 1e-3);
      // A film over the stones is not a sheet of glass: their tops stand through it and hide one another, so it only
      // comes to a mirror at a much lower angle than standing water does, and never to as good a one.
      const F = TSL.float(0.02).add(
        TSL.float(1.0).sub(a).mul(TSL.mix(0.8, 1.0, puddle)).sub(0.02)
          .mul(TSL.pow(TSL.max(TSL.float(1.0).sub(ndv), 0.0), TSL.mix(8.0, 5.0, puddle)))
      ).mul(mirror);
      const R0 = TSL.reflect(V.negate(), Nw);
      // What lies just under the horizon in the mirror is the far ground, darker than the sky over it.
      const sky = TSL.mix(0.45, 1.0, TSL.smoothstep(-0.03, 0.06, R0.y));
      const R = TSL.vec3(R0.x, TSL.abs(R0.y), R0.z);
      const spec = skyRadianceTSL(TSL.normalize(R.add(TSL.vec3(0.0, a.mul(0.5), 0.0)))).mul(sky).mul(F).toVar();
      const H = TSL.normalize(ENV.uSunDir.add(V));
      const sun = lobeTSL(TSL.max(TSL.dot(Nw, H), 0.0), TSL.max(a, 0.03))
        .mul(3.14159)
        .mul(TSL.float(0.02).add(TSL.pow(TSL.clamp(TSL.float(1.0).sub(TSL.dot(V, H)), 0.0, 1.0), 5.0).mul(0.98)))
        .div(ndv.mul(4.0).add(0.15));
      spec.addAssign(ENV.uSunCol.mul(shadow.mul(TSL.min(sun, 24.0)).mul(mirror).mul(TSL.smoothstep(0.0, 0.05, TSL.dot(Nw, ENV.uSunDir)))));
      // The aircraft's landing light, for whoever looks back at it over wet ground.
      const sp0 = ENV.uSpot.element(0), sp1 = ENV.uSpot.element(1), sp2 = ENV.uSpot.element(2);
      TSL.If(sp2.w.greaterThan(0.0), () => {
        const ls = sp0.xyz.sub(vWorld);
        const r = TSL.length(ls);
        const c = TSL.dot(ls.negate().div(TSL.max(r, 0.01)), sp1.xyz);
        TSL.If(r.lessThan(sp0.w).and(c.greaterThan(sp1.w)), () => {
          const cone = TSL.smoothstep(sp1.w, TSL.mix(sp1.w, 1.0, 0.55), c);
          spec.addAssign(sp2.rgb.mul(
            sp2.w.mul(cone).mul(cone)
              .mul(TSL.float(1.0).sub(TSL.smoothstep(sp0.w.mul(0.6), sp0.w, r)))
              .mul(mirror)
              .mul(TSL.min(glintTSL(ls, Nw, V, TSL.max(a, 0.05)).mul(1100.0), 30.0))
          ));
        });
      });
      // The runway's own lamps. They stand in rows whose places are known from the runway's measurements alone, so
      // the few that can show in this pixel are found by rule: along each edge the lamp abreast of it, the next one
      // away from the eye, and the one the line of sight runs out to; and across each end the red ones nearest that line.
      TSL.If(uLampGlow.greaterThan(0.0).and(type.greaterThan(1.5)).and(type.lessThan(2.5)).and(dist.lessThan(3000.0)), () => {
        const cs = TSL.cos(vP1.y), sn = TSL.sin(vP1.y);                                           // the runway's direction on the map
        // into its own frame: x across, y up, z along
        const Vr = TSL.vec3(cs.mul(V.z).sub(sn.mul(V.x)), V.y, cs.mul(V.x).add(sn.mul(V.z)));
        const Nr = TSL.vec3(cs.mul(Nw.z).sub(sn.mul(Nw.x)), Nw.y, cs.mul(Nw.x).add(sn.mul(Nw.z)));
        const away = Vr.xz.negate().div(TSL.max(TSL.length(Vr.xz), 1e-4));
        const pxBlur = fpx.mul(0.6).div(TSL.max(dist.mul(0.02), 0.3));
        const ar = TSL.sqrt(a.mul(a).add(0.0004).add(pxBlur.mul(pxBlur)));                        // never a lobe thinner than the pixel
        const from = vP0.z, to = L.sub(vP0.w);
        const nL = TSL.max(2.0, TSL.floor(to.sub(from).div(60.0).add(0.5))), gap = to.sub(from).div(nL);
        const dz = TSL.select(away.y.greaterThanEqual(0.0), TSL.float(1.0), TSL.float(-1.0));
        const ia = TSL.floor(rc.y.sub(from).div(gap).add(0.5));
        const white = TSL.float(0.0).toVar(), red = TSL.float(0.0).toVar();
        TSL.Loop({ start: TSL.int(0), end: TSL.int(2), type: 'int' }, ({ i: sd }) => {
          const ex = TSL.select(sd.equal(0), TSL.float(-1.0), TSL.float(1.0)).mul(halfW.add(1.5));
          const tc = ex.sub(rc.x).div(TSL.select(TSL.abs(away.x).greaterThan(1e-4), away.x, TSL.float(1e-4)));
          const ic = TSL.select(tc.greaterThan(0.0), TSL.floor(rc.y.add(away.y.mul(tc)).sub(from).div(gap).add(0.5)), ia.add(dz.mul(2.0))).toVar();
          TSL.If(TSL.abs(ic.sub(ia).sub(dz.mul(0.5))).lessThan(1.0), () => { ic.assign(ia.add(dz.mul(2.0))); });
          TSL.Loop({ start: TSL.int(0), end: TSL.int(3), type: 'int' }, ({ i: k }) => {
            const idx = TSL.select(k.equal(0), ia, TSL.select(k.equal(1), ia.add(dz), ic));
            TSL.If(idx.greaterThan(-0.5).and(idx.lessThan(nL.add(0.5))), () => {
              white.addAssign(glintTSL(TSL.vec3(ex.sub(rc.x), 0.35, from.add(idx.mul(gap)).sub(rc.y)), Nr, Vr, ar));
            });
          });
        });
        // red lamps across each end, shining up the runway
        const W = halfW.mul(2.0), nE = TSL.max(6.0, TSL.floor(W.div(3.2).add(0.5))), eg = W.div(nE);
        TSL.Loop({ start: TSL.int(0), end: TSL.int(2), type: 'int' }, ({ i: e }) => {
          const ez = TSL.select(e.equal(0), TSL.float(-1.5), L.add(1.5));
          const into = TSL.select(e.equal(0), TSL.float(1.0), TSL.float(-1.0));
          const tc = ez.sub(rc.y).div(TSL.select(TSL.abs(away.y).greaterThan(1e-4), away.y, TSL.float(1e-4)));
          TSL.If(tc.greaterThan(0.0).and(TSL.abs(ez.sub(rc.y)).lessThanEqual(500.0)), () => {
            const hitX = rc.x.add(away.x.mul(tc)).add(halfW);
            const jc = TSL.clamp(TSL.floor(hitX.div(eg)), 0.0, nE.sub(1.0));
            const side = TSL.select(hitX.sub(jc.add(0.5).mul(eg)).greaterThanEqual(0.0), TSL.float(1.0), TSL.float(-1.0));
            TSL.Loop({ start: TSL.int(0), end: TSL.int(2), type: 'int' }, ({ i: k }) => {
              const j = jc.add(TSL.float(k).mul(side));
              TSL.If(j.greaterThanEqual(-0.5).and(j.lessThanEqual(nE.sub(0.5))), () => {
                const l = TSL.vec3(halfW.negate().add(j.add(0.5).mul(eg)).sub(rc.x), 0.3, ez.sub(rc.y));
                red.addAssign(glintTSL(l, Nr, Vr, ar).mul(TSL.smoothstep(0.02, 0.35, l.z.negate().mul(into).div(TSL.length(l)))));
              });
            });
          });
        });
        spec.addAssign(TSL.vec3(1.0, 0.90, 0.74).mul(white).add(TSL.vec3(1.0, 0.09, 0.05).mul(red).mul(0.5))
          .mul(uLampGlow.mul(mirror).mul(TSL.float(1.0).sub(TSL.smoothstep(2000.0, 3000.0, dist)))));
      });
      col.assign(col.mul(TSL.float(1.0).sub(F)).mul(TSL.float(1.0).sub(puddle.mul(0.25))).add(spec));
    });
    return finiteVec4(TSL.vec4(applyAtmosphereTSL(col, TSL.cameraPosition, vWorld), alpha));
  })();

  mat.uniforms = { tPave, uGlyph, uLampGlow };
  return mat;
}

function makeBuildingMaterial(uLamps) {
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vBldWorld').setInterpolation('perspective', 'centroid');
  const vN = TSL.varying(TSL.vec3(0.0, 1.0, 0.0), 'vBldN').setInterpolation('perspective', 'centroid');
  const vCol = TSL.varying(TSL.vec3(0.0), 'vBldCol').setInterpolation('perspective', 'centroid');
  const vW = TSL.varying(TSL.vec3(0.0), 'vBldW').setInterpolation('perspective', 'centroid');
  const vLight = TSL.varying(TSL.vec2(1.0, 0.0), 'vBldLight').setInterpolation('perspective', 'centroid');
  const vCold = TSL.varying(TSL.vec2(0.0), 'vBldCold').setInterpolation('perspective', 'centroid');

  const mat = tslMaterial({ side: THREE.DoubleSide });

  mat.vertexNode = TSL.Fn(() => {
    const aCol = TSL.attribute('color', 'vec3');
    // meters along the wall, meters above the ground, what it is (0 wall, 1 roof, 2 glazed wall, 3 tower cab)
    const aW = TSL.attribute('aW', 'vec3');
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0));
    vWorld.assign(wp.xyz);
    vN.assign(TSL.normalLocal);
    vCol.assign(aCol);
    vW.assign(aW);
    vCold.assign(groundColdTSL(wp.xyz));
    const hReg = regionHeightTSL(wp.xz);
    const tl = terrainLightTSL(wp.xyz, hReg);
    vLight.assign(TSL.vec2(tl.x.mul(TSL.float(1.0).sub(cloudShadowTSL(wp.xyz).mul(0.9))), tl.y));
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const N = TSL.normalize(vN);
    const what = TSL.floor(vW.z.add(0.5));
    const alb = vCol.toVar();
    // Weather streaks down the cladding, a darker foot to the wall, sheets on the roof (hoisted eagerly for WGSL uniformity).
    const streak = TSL.float(0.0).toVar(); streak.assign(ENV.tDetail.sample(TSL.vec2(vW.x.div(9.0), vW.y.div(90.0))).r);
    const grain = TSL.float(0.0).toVar(); grain.assign(ENV.tDetail.sample(vWorld.xz.div(23.0)).g);
    const fwW = TSL.vec2(0.0).toVar(); fwW.assign(TSL.vec2(TSL.fwidth(vW.x), TSL.fwidth(vW.y)));
    TSL.If(what.lessThan(0.5), () => {
      alb.mulAssign(streak.mul(0.3).add(0.84).mul(TSL.mix(0.72, 1.0, TSL.smoothstep(0.0, 1.1, vW.y))));
    }).ElseIf(what.lessThan(1.5), () => {
      alb.mulAssign(grain.mul(0.34).add(0.82));
    });
    // Glazing: a band of windows on each floor of a terminal, a ring of glass around a tower cab.
    const glass = TSL.float(0.0).toVar(), lit = TSL.float(0.0).toVar();
    TSL.If(what.greaterThan(1.5), () => {
      const floorY = TSL.select(what.greaterThan(2.5), vW.y, TSL.mod(vW.y, 4.4));
      const bandTop = TSL.select(what.greaterThan(2.5), TSL.float(2.7), TSL.float(3.4));
      const band = TSL.clamp(TSL.min(floorY.sub(1.0), bandTop.sub(floorY)).div(TSL.max(fwW.y, 0.02)).add(0.5), 0.0, 1.0);
      const bay = TSL.select(what.greaterThan(2.5), TSL.float(1.0),
        TSL.float(1.0).sub(TSL.smoothstep(0.42, fwW.x.div(3.2).add(0.43), TSL.abs(TSL.fract(vW.x.div(3.2)).sub(0.5)))));
      const aboveSill = TSL.step(1.0, vW.y);
      const fine = TSL.max(fwW.x, fwW.y);
      glass.assign(band.mul(bay).mul(aboveSill));
      glass.assign(TSL.mix(glass, aboveSill.mul(0.45), TSL.smoothstep(0.5, 1.6, fine)));               // far off, the windows merge into the wall's tone
      // Rooms lit after dark: this window or that one up close; once a window is a pixel or so they
      // merge into an even glow, and from far off the glow is let go (nothing small and bright to twinkle).
      lit.assign(TSL.mix(TSL.step(0.45, hash2TSL(TSL.vec2(TSL.floor(vW.x.div(3.2)), TSL.floor(vW.y.div(4.4))))), 0.55, TSL.smoothstep(0.35, 1.2, fine))
        .mul(glass).mul(TSL.float(1.0).sub(TSL.smoothstep(0.9, 1.8, fine))));
      alb.assign(TSL.mix(alb, TSL.vec3(0.035, 0.05, 0.065), glass));
    });
    // The weather: rain darkens the cladding and the roofing, snow lies on whatever faces up (roofs whiten before the
    // pavement does: nothing warms them from below), going gray and patchy as it melts.
    const vSnow = vCold.x, wetNow = ENV.uWet.mul(TSL.float(1.0).sub(vCold.y.mul(0.85)));
    const up = TSL.smoothstep(0.25, 0.8, N.y);
    const wetB = wetNow.mul(up.mul(0.55).add(0.45)).mul(TSL.float(1.0).sub(glass));
    const slush = wetNow.mul(TSL.float(1.0).sub(TSL.smoothstep(0.2, 0.6, vSnow)));
    const lying = TSL.smoothstep(0.0, 1.0, vSnow.mul(3.5).sub(grain).mul(2.0)).mul(up).mul(TSL.float(1.0).sub(slush.mul(0.4)));
    alb.mulAssign(TSL.float(1.0).sub(wetB.mul(0.3)));
    alb.assign(TSL.mix(alb, TSL.mix(TSL.vec3(0.86, 0.89, 0.93), TSL.vec3(0.45, 0.47, 0.50), slush.mul(0.6)), lying));
    const ndl = TSL.max(TSL.dot(N, ENV.uSunDir), 0.0);
    const amb = skyIrradianceTSL(N).mul(TSL.float(1.0).sub(vLight.y.mul(0.5)))
      .mul(TSL.mix(0.8, 1.0, TSL.smoothstep(0.0, 2.5, vW.y)))
      .add(ENV.uSunCol.mul(TSL.max(ENV.uSunDir.y, 0.0)).mul(vLight.x).mul(0.11).mul(TSL.float(1.0).sub(N.y.mul(N.y))).mul(TSL.vec3(1.0, 0.95, 0.82)));   // sunlit ground throws light back up a wall
    const sunLit = vLight.x.mul(localShadowTSL(vWorld.add(N.mul(0.35))));                             // other buildings' shadows, and the aircraft's
    const V = TSL.normalize(TSL.cameraPosition.sub(vWorld));
    const fresBase = TSL.clamp(TSL.float(1.0).sub(TSL.dot(N, V)), 0.0, 1.0);
    const col = alb.mul(ENV.uSunCol.mul(ndl).mul(sunLit).add(amb).add(localLightTSL(vWorld, N)))
      .add(glass.mul(ENV.uAmbSky.mul(0.35).add(ENV.uSunCol.mul(sunLit).mul(TSL.pow(TSL.max(TSL.dot(TSL.reflect(ENV.uSunDir.negate(), N), V), 0.0), 24.0)).mul(0.2)))
        .mul(TSL.pow(fresBase, 5.0).mul(0.96).add(0.04)))
      // a wet roof or wall shines with the sky at a low angle
      .add(wetB.mul(TSL.float(1.0).sub(lying)).mul(skyIrradianceTSL(TSL.vec3(0.0, up, TSL.sqrt(TSL.max(TSL.float(1.0).sub(up.mul(up)), 0.0)))))
        .mul(0.6).mul(TSL.pow(fresBase, 4.0)))
      .add(lit.mul(uLamps).mul(TSL.vec3(1.0, 0.72, 0.38)).mul(0.35));                                 // rooms lit after dark
    return TSL.vec4(finiteVec3(applyAtmosphereTSL(col, TSL.cameraPosition, vWorld)), 1.0);
  })();

  mat.uniforms = { uLamps };
  return mat;
}

// Buildings throw their shadows as flat shapes on the graded ground: each footprint swept along the
// sun's direction, drawn as a multiply over whatever is there. The pieces of one sweep overlap (and so do
// neighbors' shadows), so every fragment writes the same depth, worked out from its pixel's ray and
// the field's plane, and the depth test (strictly nearer) lets only the first one at each pixel through.
function makeShadeMaterial() {
  const uPlane = uVal(new THREE.Vector4(0, 1, 0, 0));         // the field's plane in view space: dot(xyz, p) = w
  const uRes = uVal(new THREE.Vector2(1920, 1080));
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vShWorld').setInterpolation('perspective', 'centroid');
  const vLight = TSL.varying(TSL.vec2(1.0, 0.0), 'vShLight').setInterpolation('perspective', 'centroid');

  const mat = tslMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: true,
    depthFunc: THREE.LessDepth,
    // Multiply what is behind by the fragment's color; leave the surface tag in alpha alone.
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.ZeroFactor,
    blendDst: THREE.SrcColorFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });

  mat.vertexNode = TSL.Fn(() => {
    const aSh = TSL.attribute('aSh', 'vec2');                  // the building's height; 1 on the vertices that are thrown along the shadow
    const S = ENV.uSunDir.xz.negate().div(TSL.max(ENV.uSunDir.y, 0.16)).mul(aSh.x).mul(aSh.y);
    const p = TSL.vec3(
      TSL.positionLocal.x.add(S.x),
      TSL.positionLocal.y.sub(TSL.normalLocal.x.mul(S.x).add(TSL.normalLocal.z.mul(S.y)).div(TSL.normalLocal.y)),   // stay on the field's plane
      TSL.positionLocal.z.add(S.y)
    );
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(p, 1.0));
    vWorld.assign(wp.xyz);
    const hReg = regionHeightTSL(wp.xz);
    const tl = terrainLightTSL(wp.xyz, hReg);
    vLight.assign(TSL.vec2(tl.x.mul(TSL.float(1.0).sub(cloudShadowTSL(wp.xyz).mul(0.9))), tl.y));
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
  })();

  mat.depthNode = TSL.Fn(() => {
    const ndc = screenToNdc(TSL.screenUV);
    const pm = TSL.cameraProjectionMatrix;
    const ray = TSL.vec3(
      ndc.x.add(pm.element(TSL.int(2)).x).div(pm.element(TSL.int(0)).x),
      ndc.y.add(pm.element(TSL.int(2)).y).div(pm.element(TSL.int(1)).y),
      TSL.float(-1.0)
    );
    const t = uPlane.w.div(TSL.dot(uPlane.xyz, ray));
    TSL.If(t.greaterThan(0.5).and(t.lessThan(2.0e5)).not(), () => { TSL.Discard(); });
    const zv = t.mul(0.999).sub(0.04).negate();                // a shade nearer than the ground itself
    return TSL.clamp(TSL.viewZToPerspectiveDepth(zv, TSL.cameraNear, TSL.cameraFar), 0.0, 1.0);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    // What is left of the light where the sun is cut off: the sky's share of it.
    const direct = ENV.uSunCol.mul(TSL.max(ENV.uSunDir.y, 0.0)).mul(vLight.x);
    const amb = TSL.mix(ENV.uAmbGround, ENV.uAmbSky, 0.97).mul(TSL.float(1.0).sub(vLight.y.mul(0.5)));
    const k = amb.div(TSL.max(direct.add(amb), TSL.vec3(1e-4)));
    // (where the sun's shadow maps reach, the buildings throw real shadows and this flat one stands down)
    const fade = TSL.float(1.0).sub(TSL.smoothstep(3000.0, 6000.0, TSL.distance(TSL.cameraPosition, vWorld)))
      .mul(TSL.float(1.0).sub(sunMapCoverTSL(vWorld)));
    const outc = TSL.mix(TSL.vec3(1.0), k, TSL.clamp(atmosphereTransmittanceTSL(TSL.cameraPosition, vWorld).mul(fade), 0.0, 1.0));
    const s = outc.x.add(outc.y).add(outc.z);
    TSL.If(s.greaterThanEqual(-1e4).and(s.lessThan(1e4)).not(), () => { TSL.Discard(); });
    return TSL.vec4(outc, 1.0);
  })();

  mat.uniforms = { uPlane, uRes };
  return mat;
}

// Lights are instanced billboard sprites. The lamp has a real size, so close by it is a small bright disk; once that
// would be under about four and a half pixels (at 1080 lines; it scales with the frame) the sprite stops
// shrinking and the brightness falls instead. A soft round spot that size lands on the same pixels
// whichever way the anti-aliasing jitter has nudged the frame, where a hard one-pixel point hops
// between them and flickers. Nothing here switches hard on or off either: the beacon swells and fades.
function makeLampMaterial(uViewH, uLevel, uMinPx) {
  const vCol = TSL.varying(TSL.vec3(0.0), 'vLampCol');
  const vShape = TSL.varying(TSL.float(1.0), 'vLampShape');
  const vQ = TSL.varying(TSL.vec2(0.0), 'vLampQ');

  const mat = tslMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    // Light adds to what is behind it and leaves the surface tag in alpha alone.
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });

  mat.vertexNode = TSL.Fn(() => {
    const aPos = TSL.attribute('aPos', 'vec3');
    const aCol = TSL.attribute('aCol', 'vec3');                // color and strength
    const aCol2 = TSL.attribute('aCol2', 'vec3');              // second color (two-sided lamps), or x = the angle a PAPI unit changes at (degrees)
    const aDir = TSL.attribute('aDir', 'vec4');                // xyz: where the beam points; w: 0 all around, 1 beam, 2 PAPI, 3 one color each side, 4 beacon
    const aSize = TSL.attribute('aSize', 'float');             // meters across
    const aCorner = TSL.attribute('aCorner', 'vec2');

    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(aPos, 1.0));
    const toCamRaw = TSL.cameraPosition.sub(wp.xyz);
    const d = TSL.max(TSL.length(toCamRaw), 0.5);
    const toCam = toCamRaw.div(d);
    const col = aCol.toVar();
    const I = TSL.float(1.0).toVar();
    const k = aDir.w;
    const along = TSL.dot(toCam, aDir.xyz);
    TSL.If(k.greaterThan(3.5), () => {
      // The beacon turns: a white beam and a green one, half a turn apart, each a slow swell as it passes.
      const a = TSL.atan(toCam.x, toCam.z.add(1.0e-6)).sub(ENV.uTime.mul(0.9));
      const b = TSL.cos(a);
      col.assign(TSL.select(b.greaterThan(0.0), aCol, aCol2));
      I.assign(TSL.pow(TSL.max(TSL.abs(b), 1e-6), 48.0));
    }).ElseIf(k.greaterThan(2.5), () => {
      col.assign(TSL.select(along.lessThan(0.0), aCol2, aCol));
    }).ElseIf(k.greaterThan(1.5), () => {
      const elev = TSL.degrees(TSL.asin(TSL.clamp(toCam.y, -1.0, 1.0)));
      col.assign(TSL.mix(TSL.vec3(1.0, 0.05, 0.03), TSL.vec3(1.0, 0.95, 0.86), TSL.smoothstep(aCol2.x.sub(0.06), aCol2.x.add(0.06), elev)).mul(aCol.r));
      I.assign(TSL.smoothstep(0.90, 0.985, along));
    }).ElseIf(k.greaterThan(0.5), () => {
      I.assign(TSL.smoothstep(0.02, 0.35, along));
    });
    const clip = TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
    const viewH = TSL.screenSize.y;
    const p11 = TSL.cameraProjectionMatrix.element(TSL.int(1)).y;
    const phys = aSize.mul(viewH).mul(0.5).mul(p11).div(d);    // the lamp's width in pixels
    const px = viewH.div(1080.0);
    const core = TSL.clamp(phys, uMinPx.mul(px), px.mul(14.0));
    // Held at its smallest size the spot dims with range, but slowly, the way a lamp stays a hard bright
    // point to the eye for miles; the air between does the rest.
    I.mulAssign(TSL.pow(TSL.min(1.0, phys.div(core)), 0.42).mul(uLevel));
    vCol.assign(col.mul(atmosphereTransmittanceTSL(TSL.cameraPosition, wp.xyz)).mul(I));
    // Close by, the sprite is drawn wider than the lamp to hold a faint glow around it.
    const size = TSL.max(core, TSL.min(phys.mul(3.5), px.mul(44.0)));
    vShape.assign(size.mul(size).div(core.mul(core)));
    vQ.assign(aCorner.mul(2.0));
    const qClip = billboardClip(clip, size, aCorner);
    return TSL.select(I.lessThan(0.002), TSL.vec4(2.0, 2.0, 2.0, 1.0), qClip);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const r2 = TSL.dot(vQ, vQ);
    const skirt = TSL.exp(r2.mul(-3.2)).sub(0.0408);           // a round spot that reaches zero at the sprite's edge
    TSL.If(skirt.lessThanEqual(0.0), () => { TSL.Discard(); });
    const a = TSL.select(
      vShape.greaterThan(1.02),
      TSL.exp(r2.mul(-3.2).mul(vShape)).add(skirt.mul(0.06).mul(TSL.smoothstep(1.0, 2.5, vShape))),
      skirt
    );
    return TSL.vec4(vCol.mul(a), 0.0);
  })();

  mat.uniforms = { uViewH, uLevel, uMinPx };
  return mat;
}

// ------------------------------------------------------------------ textures and tables

/**
 * The pavement detail texture, 512 px, tiling. r: aggregate (stones a texel or two across); g: mottling;
 * b: distance to the nearest line of a crack web (0 on the crack, 1 from six texels away); a: a second mottling.
 */
function makePaveTexture() {
  const S = 512, data = new Uint8Array(S * S * 4), rnd = mulberry32(4711);
  // Aggregate: white noise, softened once so stones are a texel or two across, with the odd pale stone and dark pit.
  const w = new Float32Array(S * S);
  for (let i = 0; i < S * S; i++) w[i] = rnd();
  const agg = new Float32Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const c = w[y * S + x], e = w[y * S + ((x + 1) % S)], s = w[((y + 1) % S) * S + x], d = w[((y + 1) % S) * S + ((x + 1) % S)];
    let v = 0.5 + ((c * 0.46 + e * 0.2 + s * 0.2 + d * 0.14) - 0.5) * 1.7;
    const k = w[((y + 7) % S) * S + ((x + 13) % S)];
    if (k > 0.94) v += 0.45 * (k - 0.94) / 0.06; else if (k < 0.05) v -= 0.4 * (0.05 - k) / 0.05;
    agg[y * S + x] = Math.max(0, Math.min(1, v));
  }
  // Two tiling fractal fields.
  const fractal = (seed) => {
    const f = new Float32Array(S * S); let amp = 0.5, norm = 0;
    for (const freq of [4, 8, 16, 32, 64]) {
      const r = mulberry32(seed + freq), g = new Float32Array(freq * freq);
      for (let i = 0; i < g.length; i++) g[i] = r();
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        const fx = (x / S) * freq, fy = (y / S) * freq, ix = Math.floor(fx), iy = Math.floor(fy);
        let u = fx - ix, v = fy - iy; u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v);
        const a = g[(iy % freq) * freq + (ix % freq)], b = g[(iy % freq) * freq + ((ix + 1) % freq)];
        const c = g[((iy + 1) % freq) * freq + (ix % freq)], d = g[((iy + 1) % freq) * freq + ((ix + 1) % freq)];
        f[y * S + x] += amp * ((a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v);
      }
      norm += amp; amp *= 0.6;
    }
    let lo = 1, hi = 0;
    for (let i = 0; i < S * S; i++) { f[i] /= norm; if (f[i] < lo) lo = f[i]; if (f[i] > hi) hi = f[i]; }
    for (let i = 0; i < S * S; i++) f[i] = (f[i] - lo) / (hi - lo);
    return f;
  };
  const f1 = fractal(31), f2 = fractal(977);
  // Crack web: the edges of a tiling Voronoi pattern, stored as the distance to the nearest edge.
  const G = 10, cell = S / G, px = new Float32Array(G * G), py = new Float32Array(G * G);
  for (let i = 0; i < G * G; i++) { px[i] = (i % G + 0.15 + 0.7 * rnd()) * cell; py[i] = (Math.floor(i / G) + 0.15 + 0.7 * rnd()) * cell; }
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
    let d1 = 1e9, d2 = 1e9, ax = 0, ay = 0, bx = 0, by = 0;
    for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
      const gx = cx + i, gy = cy + j, k = (((gy % G) + G) % G) * G + (((gx % G) + G) % G);
      const qx = px[k] + Math.floor(gx / G) * S, qy = py[k] + Math.floor(gy / G) * S;
      const d = (qx - x) * (qx - x) + (qy - y) * (qy - y);
      if (d < d1) { d2 = d1; bx = ax; by = ay; d1 = d; ax = qx; ay = qy; } else if (d < d2) { d2 = d; bx = qx; by = qy; }
    }
    // Distance to the line midway between the two nearest sites, bent a little so cracks are not ruler-straight.
    const ex = bx - ax, ey = by - ay, el = Math.hypot(ex, ey) || 1;
    const edge = Math.abs(((x - (ax + bx) / 2) * ex + (y - (ay + by) / 2) * ey) / el) + (f2[y * S + x] - 0.5) * 2.2;
    const o = (y * S + x) * 4;
    data[o] = agg[y * S + x] * 255; data[o + 1] = f1[y * S + x] * 255;
    data[o + 2] = Math.max(0, Math.min(255, (Math.abs(edge) / 6) * 255)); data[o + 3] = f2[y * S + x] * 255;
  }
  const t = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = 4; t.needsUpdate = true;      // 16 looks the same here and doubles the layer's cost
  return t;
}

/**
 * Runway numerals, and the letters L, C and R, as straight strokes on a box 0.33 wide and 1 high (stroke 0.086), ten
 * strokes at most each, four numbers a stroke: x0, y0, x1, y1. Corners are mitred here so the shader can cut every end square.
 */
function makeGlyphs() {
  const xl = 0.045, xr = 0.285, xm = 0.165, yb = 0.045, yt = 0.955, ym = 0.5, c = 0.08, hw = 0.043;
  const lines = [
    [[xl + c, yb, xr - c, yb, xr, yb + c, xr, yt - c, xr - c, yt, xl + c, yt, xl, yt - c, xl, yb + c, xl + c, yb]],
    [[xm + 0.02, yb - hw, xm + 0.02, yt, xm - 0.085, yt - 0.14]],
    [[xl, yt - c - 0.03, xl, yt - c, xl + c, yt, xr - c, yt, xr, yt - c, xr, ym + 0.07, xl, yb, xr + hw, yb]],
    [[xl - hw, yt, xr - c, yt, xr, yt - c, xr, ym + c, xr - c, ym, xr, ym - c, xr, yb + c, xr - c, yb, xl - hw, yb], [xr - c, ym, xm - 0.03, ym]],
    [[xr - 0.065, yb - hw, xr - 0.065, yt, xl, ym - 0.16, xr + hw, ym - 0.16]],
    [[xr + hw, yt, xl, yt, xl, ym + 0.05, xr - c, ym + 0.05, xr, ym + 0.05 - c, xr, yb + c, xr - c, yb, xl + c, yb, xl, yb + c]],
    [[xr, yt - c, xr - c, yt, xl + c, yt, xl, yt - c, xl, yb + c, xl + c, yb, xr - c, yb, xr, yb + c, xr, ym - c + 0.03, xr - c, ym + 0.03, xl, ym + 0.03]],
    [[xl - hw, yt, xr, yt, xm - 0.04, yb - hw]],
    [[xl + c, yb, xr - c, yb, xr, yb + c, xr, yt - c, xr - c, yt, xl + c, yt, xl, yt - c, xl, yb + c, xl + c, yb], [xl, ym, xr, ym]],
    [[xl, yb + c, xl + c, yb, xr - c, yb, xr, yb + c, xr, yt - c, xr - c, yt, xl + c, yt, xl, yt - c, xl, ym + c - 0.03, xl + c, ym - 0.03, xr, ym - 0.03]],
    // 10 L, 11 C, 12 R: the letters of parallel runways
    [[xl, yt + hw, xl, yb, xr + hw, yb]],
    [[xr, yt - c - 0.07, xr, yt - c, xr - c, yt, xl + c, yt, xl, yt - c, xl, yb + c, xl + c, yb, xr - c, yb, xr, yb + c, xr, yb + c + 0.07]],
    [[xl, yb - hw, xl, yt, xr - c, yt, xr, yt - c, xr, ym + c, xr - c, ym, xl, ym], [xm - 0.02, ym, xr, yb - hw]],
  ];
  const out = [];
  for (const glyph of lines) {
    const segs = [];
    for (const l of glyph) {
      const n = l.length / 2, closed = n > 2 && Math.hypot(l[0] - l[2 * n - 2], l[1] - l[2 * n - 1]) < 1e-6;
      const dir = (i) => { const dx = l[2 * i + 2] - l[2 * i], dy = l[2 * i + 3] - l[2 * i + 1], d = Math.hypot(dx, dy); return [dx / d, dy / d]; };
      // Lengthen each end that meets another stroke so the outside of the corner fills (a mitre).
      const mitre = (d0, d1) => Math.min(hw * Math.tan(Math.acos(Math.max(-1, Math.min(1, d0[0] * d1[0] + d0[1] * d1[1]))) / 2), hw);
      for (let i = 0; i < n - 1; i++) {
        const d = dir(i);
        const before = i > 0 ? mitre(dir(i - 1), d) : closed ? mitre(dir(n - 2), d) : 0;
        const after = i < n - 2 ? mitre(d, dir(i + 1)) : closed ? mitre(d, dir(0)) : 0;
        segs.push(new THREE.Vector4(l[2 * i] - d[0] * before, l[2 * i + 1] - d[1] * before, l[2 * i + 2] + d[0] * after, l[2 * i + 3] + d[1] * after));
      }
    }
    while (segs.length < 10) segs.push(new THREE.Vector4(-1, -1, -1, -1));
    out.push(...segs.slice(0, 10));
  }
  return out;
}

// ------------------------------------------------------------------ geometry

const WALLS = { h: [[0.50, 0.51, 0.50], [0.56, 0.54, 0.47], [0.34, 0.41, 0.37], [0.40, 0.44, 0.50], [0.52, 0.47, 0.40], [0.58, 0.58, 0.56]], t: [[0.50, 0.50, 0.48], [0.56, 0.54, 0.50]], b: [[0.52, 0.50, 0.45], [0.46, 0.47, 0.47], [0.56, 0.55, 0.52], [0.42, 0.36, 0.30]], c: [[0.47, 0.46, 0.44]] };
const ROOFS = { h: [[0.40, 0.41, 0.42], [0.30, 0.31, 0.33], [0.33, 0.17, 0.13], [0.19, 0.25, 0.21], [0.46, 0.46, 0.45]], t: [[0.32, 0.33, 0.35], [0.40, 0.40, 0.40]], b: [[0.28, 0.29, 0.31], [0.36, 0.20, 0.16], [0.38, 0.39, 0.40], [0.20, 0.24, 0.22]], c: [[0.22, 0.23, 0.25]] };

/** Collects one field's ground layer: vertices carry the feature's own coordinates and what kind of thing it is. */
class Ground {
  constructor(a) {
    this.a = a; this.pos = []; this.rc = []; this.p0 = []; this.p1 = []; this.idx = []; this.n = 0;
    const f = a.flat, nl = Math.hypot(f.gx, 1, f.gz);
    this.normal = [-f.gx / nl, 1 / nl, -f.gz / nl];
  }
  /** x, z are field-local; the height comes from the field's graded plane. */
  vert(x, z, u, v, type, kind, p0, p1) {
    this.pos.push(x, this.a.heightAt(this.a.ox + x, this.a.oz + z), z);
    this.rc.push(u, v, type, kind); this.p0.push(p0[0], p0[1], p0[2], p0[3]); this.p1.push(p1[0], p1[1], p1[2], p1[3]);
    return this.n++;
  }
  quad(a, b, c, d) { this.idx.push(a, b, c, b, d, c); }
  /** A band `half` either side of a line of points, mitred at the bends; along-track distance starts at s0. */
  ribbon(pts, half, type, kind, p0, p1, s0 = 0) {
    const n = pts.length / 2;
    if (n < 2) return;
    // Long straights are cut up so the per-vertex light terms follow the ground.
    const P = [pts[0], pts[1]];
    for (let i = 1; i < n; i++) {
      const ax = pts[2 * i - 2], az = pts[2 * i - 1], bx = pts[2 * i], bz = pts[2 * i + 1], k = Math.ceil(Math.hypot(bx - ax, bz - az) / 70);
      for (let j = 1; j <= k; j++) P.push(ax + ((bx - ax) * j) / k, az + ((bz - az) * j) / k);
    }
    const m = P.length / 2;
    let s = s0, prev = -1;
    for (let i = 0; i < m; i++) {
      const x = P[2 * i], z = P[2 * i + 1];
      let ax = 0, az = 0, bx = 0, bz = 0;
      if (i > 0) { ax = x - P[2 * i - 2]; az = z - P[2 * i - 1]; const l = Math.hypot(ax, az) || 1; ax /= l; az /= l; s += l; }
      if (i < m - 1) { bx = P[2 * i + 2] - x; bz = P[2 * i + 3] - z; const l = Math.hypot(bx, bz) || 1; bx /= l; bz /= l; }
      if (i === 0) { ax = bx; az = bz; } else if (i === m - 1) { bx = ax; bz = az; }
      // Right-hand normal of the bisector, stretched at a bend so the band keeps its width.
      let tx = ax + bx, tz = az + bz; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const k = half / Math.max(0.5, tx * ax + tz * az), nx = -tz * k, nz = tx * k;
      const l = this.vert(x - nx, z - nz, -half, s, type, kind, p0, p1), r = this.vert(x + nx, z + nz, half, s, type, kind, p0, p1);
      if (prev >= 0) this.quad(prev, prev + 1, l, r);
      prev = l;
    }
  }
  /** A filled outline (an apron). Its coordinates for the surface pattern are in the main runway's frame. */
  area(ring, kind, p1 = [0, 0, 0, 0]) {
    const a = this.a, m = a.runways[0], v2 = [];
    for (let i = 0; i < ring.length; i += 2) v2.push(new THREE.Vector2(ring[i], ring[i + 1]));
    const tris = THREE.ShapeUtils.triangulateShape(v2, []), base = this.n;
    for (let i = 0; i < ring.length; i += 2) {
      const dx = ring[i] - m.lx, dz = ring[i + 1] - m.lz;
      this.vert(ring[i], ring[i + 1], dz * m.ux - dx * m.uz, dx * m.ux + dz * m.uz, T_AREA, kind, [8, 0, 0, 0], p1);
    }
    for (const t of tris) this.idx.push(base + t[0], base + t[1], base + t[2]);
  }
  mesh(material) {
    const g = new THREE.BufferGeometry(), n = this.n, nrm = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) nrm.set(this.normal, i * 3);
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.pos), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setAttribute('aRC', new THREE.BufferAttribute(new Float32Array(this.rc), 4));
    g.setAttribute('aP0', new THREE.BufferAttribute(new Float32Array(this.p0), 4));
    g.setAttribute('aP1', new THREE.BufferAttribute(new Float32Array(this.p1), 4));
    g.setIndex(n > 65535 ? new THREE.BufferAttribute(new Uint32Array(this.idx), 1) : new THREE.BufferAttribute(new Uint16Array(this.idx), 1));
    const mesh = new THREE.Mesh(g, material);
    mesh.receiveShadow = true; mesh.renderOrder = -20;
    return mesh;
  }
}

const inRunway = (r, x, z, pad) => { const dx = x - r.lx, dz = z - r.lz; return Math.abs(dx * r.ux + dz * r.uz) <= r.len / 2 + pad && Math.abs(dz * r.ux - dx * r.uz) <= r.width / 2 + pad; };
const crossTrack = (r, x, z) => Math.abs((z - r.lz) * r.ux - (x - r.lx) * r.uz);

/** The parts of a line that lie outside every paved runway (yellow lines stop at the runway's edge). */
function outsideRunways(a, pts) {
  const runs = []; let run = [];
  const paved = a.runways.filter((r) => r.cls > 0);
  const out = (x, z) => !paved.some((r) => inRunway(r, x, z, -0.2));
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const ax = pts[i], az = pts[i + 1], bx = pts[i + 2], bz = pts[i + 3], k = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 3));
    for (let j = i === 0 ? 0 : 1; j <= k; j++) {
      const x = ax + ((bx - ax) * j) / k, z = az + ((bz - az) * j) / k;
      if (out(x, z)) run.push(x, z); else { if (run.length >= 4) runs.push(run); run = []; }
    }
  }
  if (run.length >= 4) runs.push(run);
  // Straight stretches were chopped into 3 m steps to find the cuts; drop the points that add nothing.
  return runs.map((r) => {
    const keep = [r[0], r[1]];
    for (let i = 2; i + 3 < r.length; i += 2) {
      const ax = keep[keep.length - 2], az = keep[keep.length - 1], bx = r[i + 2], bz = r[i + 3], l = Math.hypot(bx - ax, bz - az) || 1;
      if (Math.abs(((r[i] - ax) * (bz - az) - (r[i + 1] - az) * (bx - ax)) / l) > 0.02) keep.push(r[i], r[i + 1]);
    }
    keep.push(r[r.length - 2], r[r.length - 1]);
    return keep;
  });
}

/** Where aircraft hold short of a runway: the mapped points if the field has them, else worked out from the taxiways. */
function holdLines(a) {
  const out = [], paved = a.runways.filter((r) => r.cls > 0);
  if (!paved.length) return out;
  const nearestRunway = (x, z) => paved.slice().sort((p, q) => crossTrack(p, x, z) - crossTrack(q, x, z))[0];
  const ways = a.taxiways.filter((t) => !t.stop && t.surface === 'paved');
  if (a.holds.length) {
    for (let h = 0; h < a.holds.length; h += 2) {
      const x = a.holds[h], z = a.holds[h + 1];
      let best = null, bd = 6;
      for (const t of ways) for (let i = 0; i + 3 < t.p.length; i += 2) {
        const ax = t.p[i], az = t.p[i + 1], bx = t.p[i + 2], bz = t.p[i + 3], l2 = (bx - ax) ** 2 + (bz - az) ** 2;
        const k = l2 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / l2)) : 0;
        const d = Math.hypot(x - ax - k * (bx - ax), z - az - k * (bz - az));
        if (d < bd) { bd = d; const l = Math.sqrt(l2) || 1; best = { tx: (bx - ax) / l, tz: (bz - az) / l, w: t.w }; }
      }
      if (!best) continue;
      const r = nearestRunway(x, z);
      // Face the runway: the way along the taxiway that brings you closer to its centerline.
      if (crossTrack(r, x + best.tx * 5, z + best.tz * 5) > crossTrack(r, x - best.tx * 5, z - best.tz * 5)) { best.tx = -best.tx; best.tz = -best.tz; }
      out.push({ x, z, ...best });
    }
    return out;
  }
  for (const t of ways) {
    if (t.lane) continue;
    for (const end of [0, 1]) {
      // Walk the taxiway away from an end that lies on a runway until it is the holding distance off the centerline.
      const n = t.p.length / 2, at = (i) => [t.p[2 * i], t.p[2 * i + 1]], first = at(end ? n - 1 : 0);
      const r = paved.find((q) => inRunway(q, first[0], first[1], 4));
      if (!r) continue;
      const want = r.width / 2 + (r.cls >= 3 ? 52 : r.cls >= 2 ? 30 : 22);
      let prev = first, done = false;
      for (let s = 1; s < n && !done; s++) {
        const cur = at(end ? n - 1 - s : s), l = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) || 1;
        for (let d = 0; d <= l; d += 1) {
          const x = prev[0] + ((cur[0] - prev[0]) * d) / l, z = prev[1] + ((cur[1] - prev[1]) * d) / l;
          if (crossTrack(r, x, z) >= want) { out.push({ x, z, tx: -(cur[0] - prev[0]) / l, tz: -(cur[1] - prev[1]) / l, w: t.w }); done = true; break; }
        }
        prev = cur;
      }
    }
  }
  return out;
}

function buildGround(a, material) {
  const g = new Ground(a);
  // Snow is cleared at the busy fields: the whole width of an airline airport's main runway (2), a lane down the
  // other runways and the taxiways there and at the busier general-aviation fields (1); nothing at a small strip (0).
  // It rides in the fourth number of a feature, in twos, above the runway's traffic (see the pavement shader).
  const busy = a.big ? 2 : a.traffic >= 0.45 ? 1 : 0, lane = [0, 0, 0, 2 * Math.min(busy, 1)];
  // Painter's order: aprons, taxiways, unpaved strips, paved runways, then the yellow lines over everything.
  for (const p of a.aprons) g.area(p.p, KIND[p.kind], lane);
  for (const t of a.taxiways) g.ribbon(t.p, t.w / 2 + 1.5, T_RIBBON, KIND[t.kind], [t.w / 2, 0, 0, 0], lane);
  const strip = (r) => {
    const paved = r.cls > 0, pad = paved ? 2 : 6, half = r.width / 2, main = r === a.runways[0];
    const pts = [r.ax - r.ux * pad, r.az - r.uz * pad, r.bx + r.ux * pad, r.bz + r.uz * pad];
    // A designator as the shader wants it: the number, + 100 for L, 200 for C, 300 for R ("4", "28L", "10C").
    const code = (s) => { const m = /^(\d+)\s*([LCR])?/i.exec(String(s)) || []; return (parseInt(m[1], 10) || 0) + 100 * (' LCR'.indexOf((m[2] || ' ').toUpperCase())); };
    // First: both designators (this end's + 1024 x the far end's). Second: the runway's direction on the map, for the
    // lamps the wet surface mirrors. Third: its class of paint. Fourth: how busy it is (under 1), + 2 x how well it is plowed.
    g.ribbon(pts, half + pad, paved ? T_RUNWAY : T_STRIP, KIND[r.kind], [half, r.len, r.dt[0], r.dt[1]],
      [code(r.numbers[0]) + 1024 * code(r.numbers[1]), Math.atan2(r.uz, r.ux), r.cls, Math.min(a.traffic * (main ? 1 : 0.5), 0.99) + 2 * (paved ? (main ? busy : Math.min(busy, 1)) : 0)], -pad);
  };
  for (const r of a.runways) if (r.cls === 0) strip(r);
  for (const r of a.runways) if (r.cls > 0) strip(r);
  const lw = a.big ? 0.1 : 0.075;
  for (const t of a.taxiways) {
    if (t.stop || t.surface !== 'paved') continue;
    for (const run of outsideRunways(a, t.p)) g.ribbon(run, 0.7, T_LINE, 0, [lw, 0, 0, 0], lane);
  }
  for (const s of a.stands) g.ribbon(s, 0.7, T_LINE, 0, [0.075, 0, 0, 0], lane);
  const hw = a.big ? 0.3 : 0.15;
  for (const h of holdLines(a)) {
    // A short band across the taxiway: u across it, v from the waiting side toward the runway.
    const half = Math.min(h.w / 2, 14), depth = 7 * hw, nx = -h.tz, nz = h.tx, base = g.n, p0 = [half, hw, 0, 0];
    for (const [u, v] of [[-half - 0.5, -0.5], [half + 0.5, -0.5], [-half - 0.5, depth + 0.5], [half + 0.5, depth + 0.5]]) g.vert(h.x + nx * u + h.tx * v, h.z + nz * u + h.tz * v, u, v, T_HOLD, 0, p0, lane);
    g.quad(base, base + 1, base + 2, base + 3);
  }
  return g.mesh(material);
}

/** Every building of a field as one mesh: walls and a roof for each footprint (a ridge on plain sheds and hangars). */
function buildBuildings(a, material) {
  const pos = [], nrm = [], col = [], aw = [], idx = [];
  let n = 0;
  const v = (x, y, z, nx, ny, nz, c, u, h, what) => { pos.push(x, y, z); nrm.push(nx, ny, nz); col.push(c[0], c[1], c[2]); aw.push(u, h, what); return n++; };
  let seed = 5;
  for (let i = 0; i < a.id.length; i++) seed = (Math.imul(seed, 131) + a.id.charCodeAt(i)) | 0;
  const rnd = mulberry32(seed >>> 0);
  let top = null;
  for (const b of a.buildings) {
    const p = b.p, m = p.length / 2;
    let cx = 0, cz = 0, area = 0, lo = Infinity, hi = -Infinity;
    for (let i = 0, j = m - 1; i < m; j = i++) { cx += p[2 * i]; cz += p[2 * i + 1]; area += p[2 * j] * p[2 * i + 1] - p[2 * i] * p[2 * j + 1]; const y = a.heightAt(a.ox + p[2 * i], a.oz + p[2 * i + 1]); lo = Math.min(lo, y); hi = Math.max(hi, y); }
    cx /= m; cz /= m;
    const sign = area >= 0 ? 1 : -1, ground = a.heightAt(a.ox + cx, a.oz + cz), y0 = lo - 0.6, yTop = ground + b.h;
    const pick = (list) => { const c = list[Math.floor(rnd() * list.length)], k = 0.88 + rnd() * 0.24; return [c[0] * k, c[1] * k, c[2] * k]; };
    const wall = pick(WALLS[b.kind] || WALLS.b), roof = pick(ROOFS[b.kind] || ROOFS.b);
    // A ridge roof for a plain four-cornered shed or hangar; anything else gets a flat one.
    const e0 = Math.hypot(p[2] - p[0], p[3] - p[1]), e1 = Math.hypot(p[4] - p[2], p[5] - p[3]);
    const square = m === 4 && Math.abs(((p[2] - p[0]) * (p[4] - p[2]) + (p[3] - p[1]) * (p[5] - p[3])) / (e0 * e1)) < 0.2;
    const ridge = square && (b.kind === 'h' || b.kind === 'b') && Math.min(e0, e1) < 60;
    const yEave = ridge ? ground + b.h * 0.78 : yTop;
    const what = b.kind === 't' ? 2 : 0;
    let u = 0;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m, ax = p[2 * i], az = p[2 * i + 1], bx = p[2 * j], bz = p[2 * j + 1], l = Math.hypot(bx - ax, bz - az) || 1;
      const nx = ((bz - az) / l) * sign, nz = (-(bx - ax) / l) * sign;
      const cabFrom = b.kind === 'c' ? Math.max(yTop - 4.5, y0 + 3) : yTop;
      const band = (ya, yb, w, c) => {
        const q = n;
        v(ax, ya, az, nx, 0, nz, c, u, ya - ground, w); v(bx, ya, bz, nx, 0, nz, c, u + l, ya - ground, w);
        v(ax, yb, az, nx, 0, nz, c, u, yb - ground, w); v(bx, yb, bz, nx, 0, nz, c, u + l, yb - ground, w);
        idx.push(q, q + 1, q + 2, q + 1, q + 3, q + 2);
      };
      if (b.kind === 'c') {
        band(y0, cabFrom, 0, wall);
        // The cab: its own height above its sill, so the glass sits in a ring just under the roof.
        const q = n, sill = cabFrom - 0.6;
        v(ax, cabFrom, az, nx, 0, nz, wall, u, cabFrom - sill, 3); v(bx, cabFrom, bz, nx, 0, nz, wall, u + l, cabFrom - sill, 3);
        v(ax, yTop, az, nx, 0, nz, wall, u, yTop - sill, 3); v(bx, yTop, bz, nx, 0, nz, wall, u + l, yTop - sill, 3);
        idx.push(q, q + 1, q + 2, q + 1, q + 3, q + 2);
      } else band(y0, yEave, what, wall);
      u += l;
    }
    if (ridge) {
      // Ridge along the longer side: two slopes and two gable ends.
      const s = e0 >= e1 ? 0 : 1, P = (k) => [p[2 * ((k + s) % 4)], p[2 * ((k + s) % 4) + 1]];
      const [p0, p1, p2, p3] = [P(0), P(1), P(2), P(3)], m12 = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2], m30 = [(p3[0] + p0[0]) / 2, (p3[1] + p0[1]) / 2];
      const slope = (a0, a1, r1, r0) => {
        const ex = a1[0] - a0[0], ez = a1[1] - a0[1], fx = r0[0] - a0[0], fy = yTop - yEave, fz = r0[1] - a0[1];
        let nx = -ez * fy, ny = ez * fx - ex * fz, nz = ex * fy;         // e x f, with e level along the eave
        if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
        const l = Math.hypot(nx, ny, nz) || 1, q = n;
        v(a0[0], yEave, a0[1], nx / l, ny / l, nz / l, roof, 0, b.h, 1); v(a1[0], yEave, a1[1], nx / l, ny / l, nz / l, roof, 0, b.h, 1);
        v(r0[0], yTop, r0[1], nx / l, ny / l, nz / l, roof, 0, b.h, 1); v(r1[0], yTop, r1[1], nx / l, ny / l, nz / l, roof, 0, b.h, 1);
        idx.push(q, q + 1, q + 2, q + 1, q + 3, q + 2);
      };
      slope(p0, p1, m12, m30); slope(p2, p3, m30, m12);
      const gable = (a0, a1, r) => {
        const l = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]) || 1, nx = ((a1[1] - a0[1]) / l) * sign, nz = (-(a1[0] - a0[0]) / l) * sign, q = n;
        v(a0[0], yEave, a0[1], nx, 0, nz, wall, 0, yEave - ground, 0); v(a1[0], yEave, a1[1], nx, 0, nz, wall, l, yEave - ground, 0); v(r[0], yTop, r[1], nx, 0, nz, wall, l / 2, b.h, 0);
        idx.push(q, q + 1, q + 2);
      };
      gable(p1, p2, m12); gable(p3, p0, m30);
    } else {
      const v2 = [], q = n;
      for (let i = 0; i < m; i++) { v2.push(new THREE.Vector2(p[2 * i], p[2 * i + 1])); v(p[2 * i], yTop, p[2 * i + 1], 0, 1, 0, roof, 0, b.h, 1); }
      for (const t of THREE.ShapeUtils.triangulateShape(v2, [])) idx.push(q + t[0], q + t[1], q + t[2]);
    }
    const score = b.h + (b.kind === 'c' ? 100 : b.kind === 't' ? 20 : 0);
    if (!top || score > top.score) top = { score, x: cx, y: yTop, z: cz };
  }
  if (!n) return { mesh: null, top };
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrm), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
  g.setAttribute('aW', new THREE.BufferAttribute(new Float32Array(aw), 3));
  g.setIndex(n > 65535 ? new THREE.BufferAttribute(new Uint32Array(idx), 1) : new THREE.BufferAttribute(new Uint16Array(idx), 1));
  return { mesh: new THREE.Mesh(g, material), top };
}

/** The shadows of a field's buildings: each footprint's edges and its outline again, to be thrown along the sun by the shader. */
function buildShade(a, material) {
  const pos = [], nrm = [], sh = [], idx = [];
  const f = a.flat, nl = Math.hypot(f.gx, 1, f.gz), N = [-f.gx / nl, 1 / nl, -f.gz / nl];
  let n = 0;
  const v = (x, z, h, top) => { pos.push(x, a.heightAt(a.ox + x, a.oz + z), z); nrm.push(N[0], N[1], N[2]); sh.push(h, top); return n++; };
  for (const b of a.buildings) {
    const p = b.p, m = p.length / 2, h = b.h * (b.kind === 'c' ? 1 : 0.9), base = n, v2 = [];
    for (let i = 0; i < m; i++) { v(p[2 * i], p[2 * i + 1], h, 0); v(p[2 * i], p[2 * i + 1], h, 1); v2.push(new THREE.Vector2(p[2 * i], p[2 * i + 1])); }
    for (let i = 0; i < m; i++) { const j = (i + 1) % m; idx.push(base + 2 * i, base + 2 * j, base + 2 * i + 1, base + 2 * j, base + 2 * j + 1, base + 2 * i + 1); }
    for (const t of THREE.ShapeUtils.triangulateShape(v2, [])) idx.push(base + 2 * t[0] + 1, base + 2 * t[1] + 1, base + 2 * t[2] + 1);
  }
  if (!n) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrm), 3));
  g.setAttribute('aSh', new THREE.BufferAttribute(new Float32Array(sh), 2));
  g.setIndex(n > 65535 ? new THREE.BufferAttribute(new Uint32Array(idx), 1) : new THREE.BufferAttribute(new Uint16Array(idx), 1));
  const mesh = new THREE.Mesh(g, material);
  mesh.renderOrder = -10; mesh.frustumCulled = false;      // the thrown vertices are not where the geometry says
  const p0 = new THREE.Vector3(), nv = new THREE.Vector3();
  mesh.onBeforeRender = (renderer, scene, camera) => {
    // The plane in view space, worked out here in double precision.
    p0.set(a.x, a.elev, a.z).applyMatrix4(camera.matrixWorldInverse);
    nv.set(N[0], N[1], N[2]).transformDirection(camera.matrixWorldInverse);
    material.uniforms.uPlane.value.set(nv.x, nv.y, nv.z, nv.dot(p0));
    const rt = renderer.getRenderTarget();
    material.uniforms.uRes.value.set(rt ? rt.width : renderer.domElement.width, rt ? rt.height : renderer.domElement.height);
    material.uniformsNeedUpdate = true;
  };
  return mesh;
}

const WHITE = [1.0, 0.90, 0.74], GREEN = [0.12, 1.0, 0.32], RED = [1.0, 0.09, 0.05], BLUE = [0.10, 0.22, 1.0], AMBER = [1.0, 0.62, 0.10];

/** Every lamp of a field as one set of points. */
function buildLamps(a, material, beaconAt) {
  const pos = [], col = [], col2 = [], dir = [], size = [];
  const lamp = (x, z, h, c, k, s, d = [0, 0, 0], kind = 0, c2 = [0, 0, 0]) => {
    pos.push(x, a.heightAt(a.ox + x, a.oz + z) + h, z); const k2 = kind === 2 ? 1 : k;                        // a PAPI unit keeps its changeover angle there, not a color
    col.push(c[0] * k, c[1] * k, c[2] * k); col2.push(c2[0] * k2, c2[1] * k2, c2[2] * k2); dir.push(d[0], d[1], d[2], kind); size.push(s);
  };
  a.runways.forEach((r, ri) => {
    if (!(r.lit || ri === 0)) return;
    const half = r.width / 2, rx = -r.uz, rz = r.ux, big = r.cls >= 3;
    // Edge lights between the thresholds, 60 m apart; on the long instrument runways the last 600 m show amber.
    const from = r.dt[0], to = r.len - r.dt[1], n = Math.max(2, Math.round((to - from) / 60));
    for (let i = 0; i <= n; i++) {
      const s = from + ((to - from) * i) / n;
      for (const sd of [-1, 1]) {
        const x = r.ax + r.ux * s + rx * sd * (half + 1.5), z = r.az + r.uz * s + rz * sd * (half + 1.5);
        const amberA = big && s - from < 600, amberB = big && to - s < 600;
        if (amberA || amberB) lamp(x, z, 0.35, amberB ? WHITE : AMBER, 1, 0.3, [r.ux, 0, r.uz], 3, amberB ? AMBER : WHITE);
        else lamp(x, z, 0.35, WHITE, 1, 0.3);
      }
    }
    // Threshold (green, seen landing) and runway end (red, seen rolling out), a row across each end.
    const m = Math.max(6, Math.round(r.width / 3.2));
    for (let i = 0; i < m; i++) {
      const c = (-half + ((i + 0.5) * r.width) / m);
      for (const [s, out] of [[from, -1], [to, 1]]) {
        lamp(r.ax + r.ux * (s - out * 0.5) + rx * c, r.az + r.uz * (s - out * 0.5) + rz * c, 0.3, GREEN, 1.25, 0.32, [r.ux * out, 0.06, r.uz * out], 1);
      }
      for (const [s, out] of [[0, -1], [r.len, 1]]) {
        lamp(r.ax + r.ux * (s + out * 1.5) + rx * c, r.az + r.uz * (s + out * 1.5) + rz * c, 0.3, RED, 1.0, 0.32, [-r.ux * out, 0.06, -r.uz * out], 1);
      }
    }
  });
  // Blue edge lights on the taxiways of the airline airports.
  if (a.big) for (const t of a.taxiways) {
    if (t.stop || t.lane || t.surface !== 'paved') continue;
    let carry = 20;
    for (let i = 0; i + 3 < t.p.length; i += 2) {
      const ax = t.p[i], az = t.p[i + 1], bx = t.p[i + 2], bz = t.p[i + 3], l = Math.hypot(bx - ax, bz - az) || 1, ux = (bx - ax) / l, uz = (bz - az) / l;
      for (; carry <= l; carry += 45) {
        for (const sd of [-1, 1]) {
          const x = ax + ux * carry - uz * sd * (t.w / 2 + 1), z = az + uz * carry + ux * sd * (t.w / 2 + 1);
          if (!a.runways.some((r) => inRunway(r, x, z, 8)) && !a.aprons.some((p) => x > p.box[0] && x < p.box[2] && z > p.box[1] && z < p.box[3] && inside(p.p, x, z))) lamp(x, z, 0.3, BLUE, 0.8, 0.22);
        }
      }
      carry -= l;
    }
  }
  const paved = a.runways.filter((r) => r.cls > 0);
  const nearestEnd = (x, z) => {
    let best = null, bd = Infinity;
    for (const r of paved) for (const e of [0, 1]) {
      const ex = e ? r.bx : r.ax, ez = e ? r.bz : r.az, d = Math.hypot(x - ex, z - ez);
      if (d < bd) { bd = d; best = { r, out: e ? 1 : -1, ex, ez }; }
    }
    return best;
  };
  // Approach lights, where the field has them: white, shining back up the approach.
  for (let i = 0; i < a.als.length; i += 2) {
    const e = nearestEnd(a.als[i], a.als[i + 1]);
    if (e) lamp(a.als[i], a.als[i + 1], 0.8, WHITE, 1.5, 0.36, [e.r.ux * e.out, 0.07, e.r.uz * e.out], 1);
  }
  // Approach-slope indicators: four units in a row square to the runway; each turns from red to white at its own angle.
  const papi = (x, z, e) => {
    const r = e.r, rx = -r.uz, rz = r.ux, side = Math.sign((x - r.lx) * rx + (z - r.lz) * rz) || 1;
    for (let k = 0; k < 4; k++) {
      const off = (k - 1.5) * 9 * side;
      lamp(x + rx * off, z + rz * off, 0.6, [1, 1, 1], 2.2, 0.5, [r.ux * e.out, 0.052, r.uz * e.out], 2, [3.5 - k * (1 / 3), 0, 0]);
    }
  };
  if (a.papis.length) for (let i = 0; i < a.papis.length; i += 2) { const e = nearestEnd(a.papis[i], a.papis[i + 1]); if (e) papi(a.papis[i], a.papis[i + 1], e); }
  else if (a.big) {
    // Not on the map, but every airline runway here has them: left of the runway, abeam the aiming point.
    const r = a.runways[0], rx = -r.uz, rz = r.ux;
    for (const out of [-1, 1]) {
      const s = out < 0 ? r.dt[0] + 300 : r.len - r.dt[1] - 300, sd = out < 0 ? -1 : 1;
      papi(r.ax + r.ux * s + rx * sd * (r.width / 2 + 28), r.az + r.uz * s + rz * sd * (r.width / 2 + 28), { r, out });
    }
  }
  if (beaconAt) { pos.push(beaconAt.x, beaconAt.y, beaconAt.z); col.push(1.0, 0.97, 0.9); col2.push(0.12, 1.0, 0.33); dir.push(0, 1, 0, 4); size.push(0.9); }
  const count = pos.length / 3;
  const g = makePointQuadGeo();
  g.setAttribute('aPos', new THREE.InstancedBufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('aCol', new THREE.InstancedBufferAttribute(new Float32Array(col), 3));
  g.setAttribute('aCol2', new THREE.InstancedBufferAttribute(new Float32Array(col2), 3));
  g.setAttribute('aDir', new THREE.InstancedBufferAttribute(new Float32Array(dir), 4));
  g.setAttribute('aSize', new THREE.InstancedBufferAttribute(new Float32Array(size), 1));
  g.instanceCount = count;
  if (count > 0) {
    const box = new THREE.Box3(), pt = new THREE.Vector3();
    for (let i = 0; i < pos.length; i += 3) box.expandByPoint(pt.set(pos[i], pos[i + 1], pos[i + 2]));
    g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    g.boundingSphere.radius += 10;
  } else {
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1);
  }
  const pts = new THREE.Mesh(g, material);
  pts.renderOrder = 5;
  return pts;
}
function inside(r, px, pz) {
  let c = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) if ((r[i + 1] > pz) !== (r[j + 1] > pz) && px < ((r[j] - r[i]) * (pz - r[i + 1])) / (r[j + 1] - r[i + 1]) + r[i]) c = !c;
  return c;
}

// ------------------------------------------------------------------ the layer

export class Airfields {
  constructor(scene) {
    this.group = new THREE.Group(); this.group.name = 'airfields'; this.group.userData.airfields = this;
    this.group.matrixAutoUpdate = false; this.group.matrixWorldAutoUpdate = false;
    scene.add(this.group);
    this.fields = new Map();          // id -> { group, socks, tris }
    this.uLevel = uVal(0); this.uViewH = uVal(1080); this.uMinPx = uVal(4.5); this.uLamps = uSharedVal(0);
    this.uLampGlow = uSharedVal(0);         // strength of a runway lamp as the wet pavement mirrors it (0: lamps off)

    this.paveMat = makePaveMaterial(uTex(makePaveTexture()), uArr(makeGlyphs()), this.uLampGlow);
    this.bldMat = makeBuildingMaterial(this.uLamps);
    this.shadeMat = makeShadeMaterial();
    this.lampMat = makeLampMaterial(this.uViewH, this.uLevel, this.uMinPx);
    const lam = (c, o = {}) => new THREE.MeshStandardNodeMaterial({ color: c, roughness: 0.85, metalness: 0, ...o });
    this.poleMat = lam(0x8c8c8c); this.sockMat = lam(0xff6a14, { side: THREE.DoubleSide });
    this.sockGeo = new THREE.ConeGeometry(0.55, 3.6, 10, 1, true); this.sockGeo.rotateX(Math.PI / 2); this.sockGeo.translate(0, 0, 1.8);
    this.poleGeo = new THREE.CylinderGeometry(0.07, 0.09, 6.5, 6); this.poleGeo.translate(0, 3.25, 0);
  }

  build(a) {
    const group = new THREE.Group(), socks = [];
    group.position.set(a.ox, 0, a.oz); group.matrixAutoUpdate = false; group.updateMatrix();
    const ground = buildGround(a, this.paveMat);
    group.add(ground);
    const { mesh: bld, top } = buildBuildings(a, this.bldMat);
    if (bld) group.add(bld);
    const shade = buildShade(a, this.shadeMat);
    if (shade) group.add(shade);
    // Windsocks where the map has them, else one beside the main runway a third of the way along.
    const m = a.runways[0], spots = [], small = [];
    for (let i = 0; i < a.windsocks.length && spots.length < 3; i += 2) spots.push([a.windsocks[i], a.windsocks[i + 1]]);
    if (!spots.length) spots.push([m.ax + m.ux * m.len * 0.3 + m.uz * (m.width / 2 + 35), m.az + m.uz * m.len * 0.3 - m.ux * (m.width / 2 + 35)]);
    for (const [x, z] of spots) {
      const y = a.heightAt(a.ox + x, a.oz + z);
      const pole = new THREE.Mesh(this.poleGeo, this.poleMat); pole.position.set(x, y, z); group.add(pole);
      const sock = new THREE.Mesh(this.sockGeo, this.sockMat); sock.position.set(x, y + 6.4, z); sock.rotation.order = 'YXZ'; group.add(sock);
      small.push(pole, sock);
      socks.push({ sock, x: a.ox + x, z: a.oz + z, y });
    }
    // The beacon stands on the tower or the tallest building, or on a mast by the windsock.
    const beacon = top ? { x: top.x, y: top.y + 1.6, z: top.z } : { x: spots[0][0] + 8, y: a.heightAt(a.ox + spots[0][0], a.oz + spots[0][1]) + 9, z: spots[0][1] };
    const lamps = buildLamps(a, this.lampMat, beacon);
    lamps.onBeforeRender = (renderer) => { const rt = renderer.getRenderTarget(); this.uViewH.value = rt ? rt.height : renderer.domElement.height; };
    group.add(lamps);
    this.group.add(group);
    group.updateMatrixWorld(true);
    group.traverse((o) => { o.matrixAutoUpdate = false; });
    const tris = (ground.geometry.index.count + (bld ? bld.geometry.index.count : 0) + (shade ? shade.geometry.index.count : 0)) / 3;
    this.fields.set(a.id, { a, group, socks, lamps, shade, small, tris, lampCount: lamps.geometry.instanceCount });
  }

  drop(id) {
    const f = this.fields.get(id);
    if (!f) return;
    this.group.remove(f.group);
    f.group.traverse((o) => {
      o.visible = false;
      if (o.geometry && o.geometry !== this.sockGeo && o.geometry !== this.poleGeo) o.geometry.dispose();
    });
    this.fields.delete(id);
    this.onDrop?.();
  }

  /** Let go of every field: the window of the world is about to move. */
  reset() { for (const id of [...this.fields.keys()]) this.drop(id); }

  update(time, weather, dark, camPos, exposure = 1) {
    // One field is built a frame at the most, the nearest first: a hub takes a few tens of milliseconds.
    let next = null, nd = BUILD_DIST;
    for (const a of AIRPORTS) {
      const d = Math.hypot(a.x - camPos.x, a.z - camPos.z), have = this.fields.has(a.id);
      if (!have && d < nd) { next = a; nd = d; } else if (have && d > DROP_DIST) this.drop(a.id);
    }
    if (next) this.build(next);
    for (const f of this.fields.values()) {
      const d = Math.hypot(f.a.x - camPos.x, f.a.z - camPos.z) - f.a.len;
      if (f.shade) f.shade.visible = d < SHADE_DIST;
      for (const o of f.small) o.visible = d < SOCK_DIST;
    }
    const w = this._wind || (this._wind = { x: 0, z: 0 });
    for (const f of this.fields.values()) {
      for (const s of f.socks) {
        if (!s.sock.visible || Math.abs(s.x - camPos.x) > 6000 || Math.abs(s.z - camPos.z) > 6000) continue;
        weather.wind(s.x, s.z, s.y + 7, s.y, w);
        const sp = Math.hypot(w.x, w.z);
        s.sock.rotation.y = Math.atan2(w.x, w.z) + Math.sin(time * 3 + s.x) * 0.08 * Math.min(1, sp / 3);    // tail streams downwind
        s.sock.rotation.x = Math.max(0, 1.2 - sp / 7);                                                    // droops in light wind
        s.sock.updateMatrix(); s.sock.updateMatrixWorld(true);
      }
    }
    // How dark it is, from the sky itself (so the lamps come on at dusk, before night proper) or from murk.
    const sky = ENV.uAmbSky.value, lum = sky.r * 0.25 + sky.g * 0.6 + sky.b * 0.15;
    const dusk = 1 - Math.min(1, Math.max(0, (lum - 0.035) / 0.11));
    const on = Math.max(dusk, dark);
    this.uLevel.value = on < 0.04 ? 0 : (3 + 9 * on) / Math.sqrt(Math.max(exposure, 1));
    this.uLamps.value = Math.max(0, Math.min(1, (on - 0.3) / 0.5));
    for (const f of this.fields.values()) f.lamps.visible = this.uLevel.value > 0;
    // A lamp 0.3 m across at the brightness its sprite is drawn with: what the wet runway has to mirror.
    this.uLampGlow.value = this.uLevel.value * Math.PI * 0.15 * 0.15 * LAMP_MIRROR;
  }
}
