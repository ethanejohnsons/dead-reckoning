// Traffic: cars and trucks driving the roads near the aircraft.
//
// The city tiles carry the center line of every road they draw, with its class and which way it runs
// (world/citybuild.js, buildRoads). Each piece of road is given vehicles in proportion to its length and to
// how major it is (a freeway carries one every sixty meters or so of roadway at midday, a residential
// street one every kilometer), keeping to the right, at a speed that suits the road. A vehicle is nothing but
// a place on its piece that moves with the clock: where it is this frame is worked out here and written to one
// instanced mesh, a few numbers a vehicle. At the end of its piece (the edge of a quarter of a tile, a junction,
// a bridge, which is built apart) a vehicle starts again at the other end, which from the air reads as the flow
// of the road. There are fewer on the roads at night, and they show their lights.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import { applyAtmosphereTSL } from './atmosphere.js';
import { regionHeightTSL, terrainLightTSL, localShadowTSL, cloudShadowTSL, localLightTSL } from './groundlight.js';
import { uVal, tslMaterial, finiteVec3, billboardClip } from '../render/tsl.js';

// By class of road (0 freeway, trunk, primary, secondary, tertiary, 5 minor): meters of lane to a vehicle at
// the busiest hour, speed (m/s), and what share of the vehicles are trucks.
const SPACING = [58, 80, 105, 170, 300, 1000], SPEED = [30, 25, 17, 14.5, 12.5, 8.5], TRUCK = [0.16, 0.12, 0.07, 0.05, 0.03, 0.01];
const MAX = 6000;                          // vehicles drawn at once
// Paint, as sold: mostly white, black, gray and silver.
const PAINT = [[0.74, 0.74, 0.72], [0.74, 0.74, 0.72], [0.035, 0.035, 0.04], [0.035, 0.035, 0.04], [0.2, 0.21, 0.22], [0.2, 0.21, 0.22], [0.46, 0.47, 0.48], [0.46, 0.47, 0.48],
  [0.3, 0.03, 0.03], [0.04, 0.08, 0.24], [0.1, 0.16, 0.3], [0.3, 0.27, 0.2], [0.08, 0.16, 0.1], [0.42, 0.2, 0.06]];
const hash = (a, b) => { let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };

/** How busy the roads are by the hour, 0..1: quiet before dawn, peaks at eight and at five thirty. */
export function trafficLevel(hour) {
  const bump = (h, w) => Math.exp(-(((hour - h + 36) % 24 - 12) ** 2) / (2 * w * w));
  return Math.min(1, 0.07 + 0.62 * bump(13, 4.2) + 0.42 * bump(8, 1.1) + 0.5 * bump(17.4, 1.4) + 0.14 * bump(21, 1.6));
}

// One vehicle to scale, nose toward +z, standing on y = 0: a body and a cabin. aPart: 0 body, 1 cabin.
function vehicleGeometry() {
  const pos = [], nrm = [], part = [], idx = [];
  const box = (x0, y0, z0, x1, y1, z1, p) => {
    const f = [[[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]], [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]],
      [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]], [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]],
      [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]]];
    for (const q of f) { const b = pos.length / 3; for (let i = 0; i < 4; i++) { pos.push(...q[i]); nrm.push(...q[4]); part.push(p); } idx.push(b, b + 1, b + 2, b, b + 2, b + 3); }
  };
  box(-0.5, 0.18, -0.5, 0.5, 0.56, 0.5, 0);            // unit box: the shader gives it the vehicle's length, width and height
  box(-0.5, 0.56, -0.5, 0.5, 1, 0.5, 1);
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1)); g.setIndex(idx);
  return g;
}

// The size of a vehicle by its kind (length, width, height, m): every pass below starts from it.
const vehicleSizeTSL = TSL.Fn(([kind]) => {
  return TSL.select(
    kind.lessThan(0.5), TSL.vec3(4.5, 1.8, 1.42),
    TSL.select(
      kind.lessThan(1.5), TSL.vec3(4.9, 1.95, 1.75),
      TSL.select(kind.lessThan(2.5), TSL.vec3(6.2, 2.1, 2.5), TSL.vec3(15.5, 2.5, 3.9))
    )
  );
});

function makeCarMaterial(uLamps) {
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vCarWorld').setInterpolation('perspective', 'centroid');
  const vN = TSL.varying(TSL.vec3(0.0, 1.0, 0.0), 'vCarN').setInterpolation('perspective', 'centroid');
  const vPaint = TSL.varying(TSL.vec3(0.0), 'vCarPaint').setInterpolation('perspective', 'centroid');
  const vL = TSL.varying(TSL.vec3(0.0), 'vCarL').setInterpolation('perspective', 'centroid');
  const vKind = TSL.varying(TSL.vec2(0.0), 'vCarKind').setInterpolation('flat');

  const mat = tslMaterial();
  mat.vertexNode = TSL.Fn(() => {
    const aPart = TSL.attribute('aPart', 'float');
    const aP = TSL.attribute('aP', 'vec4');
    const aD = TSL.attribute('aD', 'vec4');
    const pos = TSL.positionLocal;
    const nrm = TSL.normalLocal;

    const kind = TSL.floor(aP.w);
    const show = TSL.fract(aP.w).mul(2.0);
    const size = vehicleSizeTSL(kind);
    const p = pos.toVar();
    TSL.If(aPart.greaterThan(0.5), () => {
      const cab = TSL.select(
        kind.lessThan(0.5), TSL.vec2(-0.3, 0.14),
        TSL.select(
          kind.lessThan(1.5), TSL.vec2(-0.42, 0.16),
          TSL.select(kind.lessThan(2.5), TSL.vec2(-0.5, 0.36), TSL.vec2(-0.5, 0.33))
        )
      );
      p.z.assign(TSL.mix(cab.x, cab.y, p.z.add(0.5)));
      p.x.mulAssign(TSL.select(kind.lessThan(1.5), TSL.float(0.88), TSL.float(1.0)));
      TSL.If(kind.greaterThan(2.5).and(pos.y.greaterThan(0.9)), () => {
        p.y.assign(1.0);
      });
    }).ElseIf(kind.greaterThan(2.5).and(p.z.greaterThan(0.33)), () => {
      // a truck's tractor stands lower than its trailer
      p.y.assign(TSL.min(p.y, 0.5).add(TSL.select(p.y.greaterThan(0.5), TSL.float(0.22), TSL.float(0.0))));
    });

    vL.assign(TSL.vec3(pos.x, p.y, p.z));
    const f = TSL.normalize(aD.xyz);
    const r = TSL.normalize(TSL.vec3(f.z, 0.0, f.x.negate()));
    const u = TSL.cross(f, r);
    const local = TSL.vec3(p.x.mul(size.y), p.y.mul(size.z), p.z.mul(size.x)).mul(show);
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(aP.xyz, 1.0)).xyz
      .add(r.mul(local.x)).add(u.mul(local.y)).add(f.mul(local.z));
    vWorld.assign(wp);
    vN.assign(r.mul(nrm.x).add(u.mul(nrm.y)).add(f.mul(nrm.z)));
    const c = aD.w;
    vPaint.assign(TSL.vec3(TSL.mod(c, 256.0), TSL.mod(TSL.floor(c.div(256.0)), 256.0), TSL.floor(c.div(65536.0))).div(255.0));
    vKind.assign(TSL.vec2(kind, aPart));
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(TSL.vec4(wp, 1.0));
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const N = TSL.normalize(vN);
    const kind = vKind.x;
    const cabin = vKind.y;
    const alb = vPaint.toVar();
    const gloss = TSL.float(0.35).toVar();
    // glass around the cabin of anything that is not a van or a truck's box; a windshield on those
    const side = TSL.abs(vN.y).lessThan(0.5);
    TSL.If(cabin.greaterThan(0.5).and(side).and(kind.lessThan(1.5).or(vL.z.greaterThan(0.3))), () => {
      alb.assign(TSL.vec3(0.03, 0.04, 0.05));
      gloss.assign(1.0);
    });
    TSL.If(kind.greaterThan(2.5).and(cabin.greaterThan(0.5)).and(vL.z.lessThan(0.3)), () => {
      alb.assign(TSL.vec3(0.62, 0.62, 0.6));                    // a truck's trailer is white, whatever its tractor
    });
    TSL.If(cabin.lessThan(0.5).and(vL.y.lessThan(0.26)), () => {
      alb.assign(TSL.vec3(0.02));                               // the shadow under the sills, the tires
    });
    const gLit = terrainLightTSL(vWorld, regionHeightTSL(vWorld.xz));
    const shadow = gLit.x.mul(localShadowTSL(vWorld)).mul(TSL.float(1.0).sub(cloudShadowTSL(vWorld).mul(0.9)));
    const ndl = TSL.max(TSL.dot(N, ENV.uSunDir), 0.0);
    const V = TSL.normalize(TSL.cameraPosition.sub(vWorld));
    const H = TSL.normalize(V.add(ENV.uSunDir));
    const spec = TSL.pow(TSL.max(TSL.dot(N, H), 0.0), 60.0).mul(gloss).mul(1.6);
    const col = alb.mul(
      ENV.uSunCol.mul(ndl).mul(shadow)
        .add(ENV.uAmbSky.mul(N.y.mul(0.45).add(0.55)))
        .add(ENV.uAmbGround.mul(TSL.float(0.5).sub(N.y.mul(0.5))))
    ).add(ENV.uSunCol.mul(spec).mul(shadow).mul(TSL.step(0.0, ENV.uSunDir.y))).toVar();
    col.addAssign(alb.mul(localLightTSL(vWorld, N)));
    // lamps: the whole end of the body glows a little, so that a road at night is a string of white and red points
    TSL.If(uLamps.greaterThan(0.0).and(cabin.lessThan(0.5)).and(side).and(TSL.abs(vL.z).greaterThan(0.49)).and(vL.y.greaterThan(0.3)), () => {
      const lampCol = TSL.select(vL.z.greaterThan(0.0), TSL.vec3(1.0, 0.92, 0.75).mul(3.2), TSL.vec3(1.0, 0.05, 0.02).mul(0.9));
      col.addAssign(lampCol.mul(uLamps));
    });
    const outc = applyAtmosphereTSL(col, TSL.cameraPosition, vWorld);
    return TSL.vec4(finiteVec3(outc), 1.0);
  })();
  mat.uniforms = { uLamps };
  return mat;
}

// The shadow a vehicle throws: a soft-edged dark patch on the road under it, pushed away from the sun by its
// height (the sun's shadow maps do not take in the traffic). Under cloud and at night what is left is the
// darkness under the sills. Blended over the road like the road itself, never written to depth.
function makeShadowMaterial(uLamps) {
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vShWorld').setInterpolation('perspective', 'centroid');
  const vQ = TSL.varying(TSL.vec2(0.0), 'vShQ').setInterpolation('perspective', 'centroid');
  const vHalf = TSL.varying(TSL.vec3(0.0), 'vShHalf').setInterpolation('flat');

  const mat = tslMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -12,
  });

  mat.vertexNode = TSL.Fn(() => {
    const aP = TSL.attribute('aP', 'vec4');
    const aD = TSL.attribute('aD', 'vec4');
    const pos = TSL.positionLocal;

    const kind = TSL.floor(aP.w);
    const show = TSL.fract(aP.w).mul(2.0);
    const size = vehicleSizeTSL(kind);
    const fl = aD.xz.div(TSL.max(TSL.length(aD.xz), 1e-4));
    const f = TSL.vec3(fl.x, 0.0, fl.y);
    const r = TSL.vec3(f.z, 0.0, f.x.negate());
    const up = TSL.step(0.03, ENV.uSunDir.y);
    const away = ENV.uSunDir.xz.negate().div(TSL.max(ENV.uSunDir.y, 0.35)).mul(size.z.mul(0.4).mul(up));
    const half2 = TSL.vec2(size.y, size.x).mul(0.5).add(0.35).add(size.z.mul(0.25).mul(up));
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(aP.xyz, 1.0)).xyz
      .add(TSL.vec3(away.x, 0.05, away.y))
      .add(r.mul(pos.x.mul(2.0).mul(half2.x)))
      .add(f.mul(pos.z.mul(2.0).mul(half2.y)));
    vWorld.assign(wp);
    vQ.assign(pos.xz.mul(2.0));
    vHalf.assign(TSL.vec3(half2, show));
    const clip = TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(TSL.vec4(wp, 1.0));
    return TSL.select(show.lessThan(0.02), TSL.vec4(2.0, 2.0, 2.0, 1.0), clip);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const d = TSL.vec2(1.0).sub(TSL.abs(vQ)).mul(vHalf.xy);       // meters in from the patch's edge
    const a = TSL.smoothstep(0.0, 0.8, TSL.min(d.x, d.y));
    const sun = TSL.step(0.03, ENV.uSunDir.y)
      .mul(terrainLightTSL(vWorld, regionHeightTSL(vWorld.xz)).x)
      .mul(TSL.float(1.0).sub(cloudShadowTSL(vWorld).mul(0.9)));
    const alpha = a.mul(TSL.mix(0.2, 0.58, sun)).mul(vHalf.z).mul(TSL.float(1.0).sub(uLamps.mul(0.6)));
    return TSL.vec4(0.0, 0.0, 0.0, alpha);
  })();
  mat.uniforms = { uLamps };
  return mat;
}

// Headlamps and tail lamps after dark, as the lamps on the towers are drawn: a soft round spot at each end of a
// vehicle that never shrinks below a pixel or two (it dims instead), so a road reads as a string of white and red
// points from as far off as its vehicles are drawn. Each is seen only from the end it is on. Added to the picture.
function makeGlowMaterial(uLamps) {
  const vCol = TSL.varying(TSL.vec3(0.0), 'vGlowCol');
  const vQ = TSL.varying(TSL.vec2(0.0), 'vGlowQ');

  const mat = tslMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });

  mat.vertexNode = TSL.Fn(() => {
    const aP = TSL.attribute('aP', 'vec4');
    const aD = TSL.attribute('aD', 'vec4');
    const aEnd = TSL.attribute('aEnd', 'float');
    const pos = TSL.positionLocal;

    const kind = TSL.floor(aP.w);
    const show = TSL.fract(aP.w).mul(2.0);
    const size = vehicleSizeTSL(kind);
    const f = TSL.normalize(aD.xyz.add(TSL.vec3(0.0, 0.0, 1e-5)));
    const c = TSL.modelWorldMatrix.mul(TSL.vec4(aP.xyz, 1.0)).xyz
      .add(f.mul(aEnd.mul(size.x).mul(0.5)))
      .add(TSL.vec3(0.0, 0.65, 0.0));
    const toCam = TSL.cameraPosition.sub(c);
    const dist = TSL.max(TSL.length(toCam), 0.5);
    const facing = TSL.dot(toCam.div(dist), f).mul(aEnd);
    const vis = TSL.smoothstep(-0.05, 0.3, facing).mul(uLamps).mul(show);
    const clip = TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(TSL.vec4(c, 1.0));
    const p11 = TSL.cameraProjectionMatrix.element(1).element(1);
    const viewH = TSL.screenSize.y;
    const pxm = TSL.max(clip.w, 0.1).mul(2.0).div(viewH.mul(p11));      // meters to a pixel at the lamp
    const lamp = TSL.select(aEnd.greaterThan(0.0), TSL.float(0.5), TSL.float(0.38));
    const rad = TSL.max(lamp, pxm.mul(1.6));
    const baseCol = TSL.select(aEnd.greaterThan(0.0), TSL.vec3(1.0, 0.93, 0.78).mul(5.0), TSL.vec3(1.0, 0.07, 0.03).mul(1.4));
    vCol.assign(baseCol.mul(vis).mul(TSL.pow(TSL.min(1.0, lamp.div(rad)), 1.2)));
    vQ.assign(pos.xy);
    // Quad corner in [-0.5, 0.5]^2 expanded to diameter `sizePx` physical pixels
    const sizePx = rad.mul(2.0).div(pxm);
    const quadClip = billboardClip(clip, sizePx, pos.xy.mul(0.5));
    return TSL.select(vis.lessThan(0.003), TSL.vec4(2.0, 2.0, 2.0, 1.0), quadClip);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const r2 = TSL.dot(vQ, vQ);
    TSL.If(r2.greaterThan(1.0), () => { TSL.Discard(); });
    const a = TSL.exp(r2.mul(-3.5)).sub(0.03);
    return TSL.vec4(vCol.mul(TSL.max(a, 0.0)), 0.0);
  })();
  mat.uniforms = { uLamps };
  return mat;
}

export class Traffic {
  /** group: where the mesh goes; legacy glsl / uniforms args are accepted and ignored (TSL reads ENV directly). */
  constructor(group, _glsl, _uniforms) {
    this.uLamps = uVal(0);
    this.uViewH = uVal(1080);
    this.data = new Float32Array(MAX * 8);
    const g = vehicleGeometry(), ib = this.buffer = new THREE.InstancedInterleavedBuffer(this.data, 8);
    ib.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aP', new THREE.InterleavedBufferAttribute(ib, 4, 0)); g.setAttribute('aD', new THREE.InterleavedBufferAttribute(ib, 4, 4));
    g.instanceCount = 0;
    this.carMat = makeCarMaterial(this.uLamps);
    this.mesh = new THREE.Mesh(g, this.carMat);
    this.mesh.frustumCulled = false; this.mesh.visible = false; this.mesh.userData.traffic = true;
    group.add(this.mesh);
    // The same vehicles twice more, from the same numbers: their shadows on the road, and their lamps at night.
    const inst = (geo) => { geo.setAttribute('aP', new THREE.InterleavedBufferAttribute(ib, 4, 0)); geo.setAttribute('aD', new THREE.InterleavedBufferAttribute(ib, 4, 4)); geo.instanceCount = 0; return geo; };
    const sg = new THREE.InstancedBufferGeometry();
    sg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5], 3)); sg.setIndex([0, 2, 1, 0, 3, 2]);
    this.shadowMat = makeShadowMaterial(this.uLamps);
    this.shadow = new THREE.Mesh(inst(sg), this.shadowMat);
    this.shadow.frustumCulled = false; this.shadow.visible = false; this.shadow.renderOrder = -7;            // (over the roads, which are -8)
    group.add(this.shadow);
    const gg = new THREE.InstancedBufferGeometry();
    gg.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0, -1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    gg.setAttribute('aEnd', new THREE.Float32BufferAttribute([1, 1, 1, 1, -1, -1, -1, -1], 1)); gg.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    this.glowMat = makeGlowMaterial(this.uLamps);
    this.glow = new THREE.Mesh(inst(gg), this.glowMat);
    this.glow.frustumCulled = false; this.glow.visible = false; this.glow.renderOrder = 5;
    group.add(this.glow);
    this.sets = new Set();                // the pieces of road that have vehicles, a set to a quarter of a tile
    this.enabled = true; this.count = 0;
  }

  /**
   * Put vehicles on the roads of a quarter of a tile. paths: from buildRoads ({ p, m }); x0, z0: the tile's corner in
   * the world; seed: a number of the quarter's own. Returns the set (hand it to remove() when the quarter goes).
   */
  add(paths, x0, z0, seed) {
    const P = paths.p, M = paths.m, cars = [];
    for (let k = 0; k < M.length; k += 5) {
      const start = M[k], n = M[k + 1], cls = M[k + 2] & 7, ramp = M[k + 2] >= 8, one = M[k + 3], hw = M[k + 4];
      const pts = new Float32Array(n * 3), cum = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const o = (start + i) * 3; pts[i * 3] = P[o] + x0; pts[i * 3 + 1] = P[o + 1]; pts[i * 3 + 2] = P[o + 2] + z0;
        if (i) cum[i] = cum[i - 1] + Math.hypot(P[o] - P[o - 3], P[o + 1] - P[o - 2], P[o + 2] - P[o - 1]);
      }
      const len = cum[n - 1];
      if (len < 12) continue;
      // Lanes: a roadway of a freeway has three, a one-way street two if it is wide; a two-way road one each way, two on the widest.
      const lanes = one ? (cls === 0 && !ramp ? 3 : hw > 4.5 ? 2 : 1) : hw > 5 ? 4 : 2;
      const path = { pts, cum, len, n };
      for (let lane = 0; lane < lanes; lane++) {
        const dir = one || (lane < lanes / 2 ? 1 : -1), h0 = seed * 131 + k * 17 + lane;
        // Across the road, in meters to the right of the line as it is mapped: on a two-way road each keeps to the right
        // of the middle for the way it is going; a roadway's lanes are spread over its width.
        const off = one ? ((lane + 0.5) / lanes - 0.5) * 2 * (hw - 0.9) : (hw * ((lane % (lanes / 2)) + 0.5)) / (lanes / 2) * dir;
        const want = len / (SPACING[cls] * (ramp ? 2 : 1)), count = Math.floor(want) + (hash(h0, 1) < want % 1 ? 1 : 0);
        for (let c = 0; c < count; c++) {
          const h = (i) => hash(h0 * 31 + c, i), truck = h(2) < TRUCK[cls];
          const kind = truck ? 3 : h(3) < 0.5 ? 0 : h(3) < 0.86 ? 1 : 2;
          const paint = truck ? PAINT[(h(4) * 8) | 0] : PAINT[(h(4) * PAINT.length) | 0], shade = 0.85 + 0.3 * h(5);
          cars.push({ path, dir, off, s0: h(6) * len, v: SPEED[cls] * (ramp ? 0.6 : 1) * (0.86 + 0.28 * h(7)) * (truck ? 0.9 : 1) * (1 - 0.06 * lane),
            kind, rank: h(8), col: Math.round(Math.min(255, paint[0] * shade * 255)) + 256 * Math.round(Math.min(255, paint[1] * shade * 255)) + 65536 * Math.round(Math.min(255, paint[2] * shade * 255)) });
        }
      }
    }
    if (!cars.length) return null;
    const set = { cars, on: false };
    this.sets.add(set);
    return set;
  }
  remove(set) { if (set) this.sets.delete(set); }
  clear() { this.sets.clear(); for (const m of [this.mesh, this.shadow, this.glow]) { m.geometry.instanceCount = 0; m.visible = false; } }

  /**
   * Move every vehicle of the sets marked `on` to where it is at `time` (s), and draw those within `far` of the camera
   * (they shrink away over the last third of it). hour: the time of day; night: 0 by day .. 1 in the dark.
   */
  update(time, cam, far, hour, night) {
    const d = this.data, level = trafficLevel(hour), ox = Math.round(cam.x / 512) * 512, oz = Math.round(cam.z / 512) * 512, near = far * 0.66;
    let n = 0;
    if (this.enabled) outer: for (const set of this.sets) {
      if (!set.on) continue;
      for (const c of set.cars) {
        if (n >= MAX) break outer;
        if (c.rank > level) continue;
        const p = c.path, len = p.len;
        let s = (c.s0 + c.v * time) % len;
        if (c.dir < 0) s = len - s;
        // the segment it is on: a first guess from how far along it is, then a step or two either way
        let i = Math.min(p.n - 2, Math.max(0, ((s / len) * (p.n - 1)) | 0));
        while (i > 0 && p.cum[i] > s) i--;
        while (i < p.n - 2 && p.cum[i + 1] < s) i++;
        const a = i * 3, seg = p.cum[i + 1] - p.cum[i] || 1, t = (s - p.cum[i]) / seg, P = p.pts;
        let dx = P[a + 3] - P[a], dy = P[a + 4] - P[a + 1], dz = P[a + 5] - P[a + 2];
        const x = P[a] + dx * t, y = P[a + 1] + dy * t, z = P[a + 2] + dz * t;
        const dist = Math.hypot(x - cam.x, y - cam.y, z - cam.z);
        if (dist > far) continue;
        dx /= seg; dy /= seg; dz /= seg;
        const hl = Math.hypot(dx, dz) || 1, o = n * 8, show = dist < near ? 1 : 1 - (dist - near) / (far - near);
        // (to the right of the way the line runs is +dz, -dx turned a quarter: x across = -dz, z across = dx, for a line running north)
        d[o] = x - (dz / hl) * c.off - ox; d[o + 1] = y; d[o + 2] = z + (dx / hl) * c.off - oz; d[o + 3] = c.kind + Math.min(0.499, show * 0.4995);
        d[o + 4] = dx * c.dir; d[o + 5] = dy * c.dir; d[o + 6] = dz * c.dir; d[o + 7] = c.col;
        n++;
      }
    }
    this.count = n;
    this.uLamps.value = Math.min(1, Math.max(0, (night - 0.15) / 0.35));
    const moved = ox !== this._ox || oz !== this._oz;
    if (n && moved) { this._ox = ox; this._oz = oz; }
    const meshes = this._meshes || (this._meshes = [this.mesh, this.shadow, this.glow]);
    for (let k = 0; k < 3; k++) {
      const m = meshes[k];
      m.visible = n > 0 && (k !== 2 || this.uLamps.value > 0);
      m.geometry.instanceCount = n;
      if (n && moved) { m.position.set(ox, 0, oz); m.updateMatrixWorld(true); }
    }
    if (!n) return;
    this.buffer.clearUpdateRanges?.(); this.buffer.addUpdateRange?.(0, n * 8); this.buffer.needsUpdate = true;
  }
}
