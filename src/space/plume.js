// Rocket exhaust: the flame (Plume) and what it leaves in the air (ExhaustTrail).
//
// Plume is one instanced draw call. Every instance is the same open tube, shaped in the vertex shader:
// one narrow jet per nozzle (where shock diamonds and the dark fuel-rich film at an F-1's lip live), plus
// two tubes round the whole cluster, a core and a wider, fainter shell. Their radius, length and
// brightness follow the ambient pressure: at sea level the cluster is a long flame that closes to a
// ragged point; as the pressure falls the tubes open into the wide, thin bell of an underexpanded plume
// and the single jets fade into it. The fragment shader fakes volume from the angle between the tube's
// wall and the eye (thick through the middle, soft at the limb), scrolls two octaves of tiling noise down
// the flow, and writes premultiplied color, so the flame adds light and the film band can also hide what
// is behind it. Attach plume.group to the vehicle's root.
//
// ExhaustTrail is the smoke, steam, dust, vapor and ice of a launch: the clouds blasted out of the flame trench
// (or from under Starship's mount) at ignition, the column left up the sky, frost falling off the tanks, the
// vents' wisps before launch and the vapor collar at Mach 1. It is a thin shell here: the puffs are simulated,
// lit and drawn (one instanced draw call, and a depth-only second) by fx-smoke.js, and fx-launch.js decides what to put into the air
// from what mission.js says about the vehicle each frame. Add trail.object to the scene.
//
// Brightness is in the game's HDR units (the frame is half-float, bloomed and tone mapped): PLUME_TUNING
// holds the peak radiance of each propellant's flame and one master gain; they can be changed at run time.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { uVal, uArr, uTex, tslMaterial } from '../render/tsl.js';
import { SmokeField, SMOKE_QUALITY, SMOKE_TUNING } from './fx-smoke.js';
import { LaunchSmoke, TRAIL_TUNING } from './fx-launch.js';

export { TRAIL_TUNING, SMOKE_TUNING, SMOKE_QUALITY };

/** Peak radiance of the flame by propellant (scene-linear HDR units) and a master gain over all of them. */
export const PLUME_TUNING = { intensity: 1, kerolox: 42, methalox: 26, hydrolox: 4.5, hypergolic: 2.2, lamp: 5 };      // (lamp: the flame's light on the vehicle and the pad, against its radiance)

const LOOK = {
  //           core (hot middle)         mid (limb by the nozzle) tail (far down)                   jet length (nozzle radii), cluster length (cluster radii), diamonds, film, opacity
  kerolox: { core: [1.0, 0.9, 0.62], mid: [1.0, 0.42, 0.09], tail: [1.0, 0.22, 0.03], jet: 24, len: 27, diamond: 0.0, film: 1, opacity: 0.85, white: 0.7 },
  // (methane in the open air, by day: a short violet-pink root with its diamonds, then a long ragged yellow-white flame that goes orange and frays
  //  rather than closing to a point: the fuel-rich film the engines cool their walls with burns all the way down it)
  methalox: { core: [1.0, 0.84, 0.56], mid: [0.95, 0.46, 0.62], tail: [1.0, 0.4, 0.1], jet: 18, len: 46, diamond: 0.8, film: 0, opacity: 0.3, white: 0.35, taper: 0.35, spread: 2.3, rag: 2.0 },
  hydrolox: { core: [0.8, 0.9, 1.0], mid: [0.32, 0.52, 1.0], tail: [0.5, 0.45, 0.9], jet: 14, len: 30, diamond: 0.7, film: 0, opacity: 0.0, white: 0.3 },
  hypergolic: { core: [1.0, 0.85, 0.75], mid: [1.0, 0.62, 0.5], tail: [0.8, 0.45, 0.5], jet: 8, len: 16, diamond: 0.0, film: 0, opacity: 0.0, white: 0.2 },
};
const MAX_NOZZLES = 40;

/** Tiling value noise, two independent fields in R and G. */
let NOISE = null;
function noiseTexture() {
  if (NOISE) return NOISE;
  const N = 128, d = new Uint8Array(N * N * 4);
  let s = 12345;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) | 0; return (s >>> 0) / 4294967296; };
  for (let ch = 0; ch < 2; ch++) {
    const acc = new Float32Array(N * N);
    let amp = 1, norm = 0;
    for (const P of [4, 8, 16, 32]) {
      const g = new Float32Array(P * P).map(() => rnd());
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const fx = (x / N) * P, fy = (y / N) * P, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
        const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty), x1 = (x0 + 1) % P, y1 = (y0 + 1) % P;
        const a = g[y0 * P + x0], b = g[y0 * P + x1], c = g[y1 * P + x0], e = g[y1 * P + x1];
        acc[y * N + x] += amp * (a + (b - a) * sx + (c - a) * sy + (a - b - c + e) * sx * sy);
      }
      norm += amp; amp *= 0.5;
    }
    for (let i = 0; i < N * N; i++) d[i * 4 + ch] = Math.max(0, Math.min(255, ((acc[i] / norm - 0.5) * 1.7 + 0.5) * 255));
  }
  for (let i = 0; i < N * N; i++) { d[i * 4 + 2] = 0; d[i * 4 + 3] = 255; }
  NOISE = new THREE.DataTexture(d, N, N, THREE.RGBAFormat);
  NOISE.wrapS = NOISE.wrapT = THREE.RepeatWrapping; NOISE.minFilter = THREE.LinearMipmapLinearFilter; NOISE.magFilter = THREE.LinearFilter;
  NOISE.generateMipmaps = true; NOISE.needsUpdate = true;
  return NOISE;
}

// ---------------------------------------------------------------- the flame

function createPlumeMaterial(U) {
  const iPos = TSL.attribute('iPos', 'vec3');
  const iParam = TSL.attribute('iParam', 'vec4');
  const pos = TSL.positionLocal;
  const uvAttr = TSL.uv();

  const t = pos.y;
  const kind = iParam.y;
  const r0 = iParam.x;
  const kV = TSL.int(kind.add(0.5));
  const isJetV = kV.equal(0);
  const len = U.uLen.element(kV).mul(TSL.select(isJetV, r0, TSL.float(1.0)));
  const open = TSL.float(1.0).sub(TSL.exp(t.mul(-3.2))).div(0.9592);
  const close = TSL.float(1.0).sub(U.uTaper.element(kV).mul(TSL.smoothstep(0.5, 1.0, t)));
  const spreadK = U.uSpread.element(kV);
  const a = uvAttr.x.mul(6.2831853);
  const wob = TSL.sin(a.mul(3.0).add(t.mul(37.0)).sub(U.uTime.mul(9.0)).add(iParam.z.mul(6.0)))
    .add(TSL.sin(a.mul(5.0).sub(t.mul(61.0)).add(U.uTime.mul(14.0)).add(iParam.z.mul(11.0))).mul(0.6));
  const wobScale = TSL.select(isJetV, TSL.float(0.035), U.uRag.mul(0.06));
  const r = r0.mul(TSL.float(1.0).add(spreadK.mul(open))).mul(close)
    .mul(TSL.float(1.0).add(wob.mul(t).mul(wobScale).mul(TSL.float(1.0).sub(U.uW.mul(0.75)))));
  const dr = r0.mul(spreadK).mul(3.2).mul(TSL.exp(t.mul(-3.2))).div(0.9592);
  const radial = TSL.vec3(pos.x, 0.0, pos.z);
  const sway = TSL.select(
    kV.greaterThan(0),
    TSL.vec2(TSL.sin(t.mul(5.0).sub(U.uTime.mul(2.9))), TSL.cos(t.mul(4.3).sub(U.uTime.mul(2.3)))).mul(t).mul(t).mul(r0).mul(0.3).mul(U.uRag),
    TSL.vec2(0.0)
  );
  const p = iPos.add(radial.mul(r)).sub(TSL.vec3(0.0, t.mul(len), 0.0)).add(TSL.vec3(sway.x, 0.0, sway.y));
  const nLocal = TSL.normalize(radial.mul(len).add(TSL.vec3(0.0, dr, 0.0)));
  const mv = TSL.modelViewMatrix.mul(TSL.vec4(p, 1.0));

  const vN = TSL.varying(TSL.transformNormalToView(nLocal), 'vPlumeN');
  const vView = TSL.varying(mv.xyz.negate(), 'vPlumeView');
  const vAxis = TSL.varying(TSL.transformNormalToView(TSL.vec3(0.0, -1.0, 0.0)), 'vPlumeAxis');
  const vT = TSL.varying(t, 'vPlumeT');
  const vAng = TSL.varying(uvAttr.x, 'vPlumeAng');
  const vKind = TSL.varying(kind, 'vPlumeKind');
  const vSeed = TSL.varying(iParam.z, 'vPlumeSeed');
  const vLenR = TSL.varying(len.div(TSL.max(r0, 0.01)), 'vPlumeLenR');

  const frag = TSL.Fn(() => {
    const k = TSL.int(vKind.add(0.5));
    const isJet = k.equal(0);
    const isShell = k.equal(2);
    const N = TSL.normalize(vN), V = TSL.normalize(vView);
    const ndv = TSL.abs(TSL.dot(N, V));
    const axial = TSL.abs(TSL.dot(V, TSL.normalize(vAxis)));
    const ax2 = axial.mul(axial);
    const ax4 = ax2.mul(ax2);
    const body = TSL.mix(TSL.max(ndv, 1e-4).pow(U.uEdge.element(k)), 0.5, ax4);
    const tf = vT;
    const fast = TSL.select(isJet, TSL.float(2.6), TSL.float(0.9));
    const q = TSL.vec2(
      vAng.mul(TSL.select(isJet, TSL.float(2.0), TSL.float(3.0))).add(vSeed),
      tf.mul(TSL.select(isJet, TSL.float(1.2), TSL.float(2.6))).sub(U.uTime.mul(fast))
    );
    const n1 = U.uNoise.sample(q).r;
    const n2 = U.uNoise.sample(q.mul(TSL.vec2(2.0, 2.7)).add(TSL.vec2(0.37, U.uTime.mul(-0.7)))).g;
    const n = n1.mul(0.62).add(n2.mul(0.38));
    const streak = U.uNoise.sample(TSL.vec2(vAng.mul(5.0).add(vSeed), tf.mul(0.35).sub(U.uTime.mul(0.12)))).g;

    const fadeInK = U.uFadeIn.element(k);
    const fadeIn = TSL.smoothstep(fadeInK.mul(0.45), fadeInK.mul(1.6).add(0.004), tf);
    const wisp = TSL.smoothstep(0.0, 0.45, n.add(TSL.float(0.82).sub(tf).mul(1.7)));
    const along = TSL.select(
      isJet,
      TSL.max(TSL.float(1.0).sub(tf), 0.0).pow(1.3),
      TSL.mix(TSL.exp(tf.mul(-2.4)), TSL.exp(tf.mul(-4.5)).add(0.12), U.uW)
    ).mul(TSL.float(1.0).sub(TSL.smoothstep(0.86, 1.0, tf)));
    const rough = TSL.exp2(
      n.sub(0.5).mul(TSL.float(1.2).add(tf.mul(3.2)).add(TSL.select(isShell, TSL.float(1.5), TSL.float(0.0)))).mul(TSL.float(1.0).sub(U.uW.mul(0.55)))
    );
    const I = U.uGain.element(k).mul(along).mul(fadeIn).mul(wisp).mul(rough).mul(body)
      .mul(TSL.mix(1.0, TSL.float(0.55).add(streak.mul(0.9)), U.uW));
    const heat = TSL.clamp(body.mul(along).mul(1.3), 0.0, 1.0).mul(TSL.select(isShell, TSL.float(0.4), TSL.float(1.0)));
    const c = TSL.mix(TSL.mix(U.uMid, U.uTail, TSL.smoothstep(0.12, 0.7, tf)), U.uCore, TSL.smoothstep(0.2, 0.85, heat)).toVar();
    c.assign(TSL.mix(c, TSL.vec3(1.0), U.uWhite.mul(TSL.smoothstep(0.6, 1.0, heat))));
    c.assign(TSL.mix(c, TSL.vec3(TSL.dot(c, TSL.vec3(0.4)).add(0.25)), U.uW.mul(0.5)));

    const rgb = c.mul(I).toVar();
    const alpha = U.uOpacity.mul(body).mul(fadeIn).mul(wisp)
      .mul(TSL.float(1.0).sub(TSL.smoothstep(0.5, 0.95, tf)))
      .mul(TSL.float(1.0).sub(U.uW))
      .mul(TSL.select(isShell, TSL.float(0.3), TSL.float(1.0))).toVar();

    TSL.If(isJet, () => {
      const d = tf.mul(vLenR).div(4.6);
      const rho = TSL.sqrt(TSL.max(0.0, TSL.float(1.0).sub(ndv.mul(ndv))));
      const wd = TSL.abs(TSL.cos(d.mul(3.14159))).mul(0.8);
      const dia = TSL.smoothstep(wd.add(0.14), wd.sub(0.1), rho).mul(TSL.exp(d.mul(-0.42))).mul(TSL.step(0.12, d));
      rgb.addAssign(
        c.mul(0.6).add(TSL.vec3(0.9, 0.75, 0.7))
          .mul(U.uGain.element(0)).mul(1.6).mul(dia).mul(U.uDiamond).mul(TSL.float(1.0).sub(ax4)).mul(TSL.float(0.85).add(n.mul(0.3)))
      );
      const film = U.uFilm.mul(TSL.float(1.0).sub(TSL.smoothstep(0.07, 0.17, tf.add(n.sub(0.5).mul(0.06)))));
      rgb.assign(TSL.mix(rgb, TSL.vec3(0.5, 0.13, 0.03).mul(TSL.float(0.25).add(n.mul(0.6))).mul(body), film.mul(0.96)));
      alpha.assign(TSL.max(alpha, film.mul(0.9).mul(TSL.max(ndv, 1e-4).pow(0.35))));
    });

    return TSL.vec4(rgb, TSL.clamp(alpha, 0.0, 1.0));
  })();

  const mat = tslMaterial({
    vertexNode: TSL.cameraProjectionMatrix.mul(mv),
    fragmentNode: frag,
    transparent: true,
    depthWrite: false,
    fog: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  mat.uniforms = U;
  return mat;
}

function tubeGeometry(around, along) {
  const pos = [], uv = [], idx = [];
  for (let j = 0; j <= along; j++) {
    const t = Math.pow(j / along, 1.6);                              // rows crowd toward the nozzle, where the shape turns fastest
    for (let i = 0; i <= around; i++) { const a = (i / around) * Math.PI * 2; pos.push(Math.cos(a), t, Math.sin(a)); uv.push(i / around, t); }
  }
  for (let j = 0; j < along; j++) for (let i = 0; i < around; i++) { const a = j * (around + 1) + i, b = a + around + 1; idx.push(a, b, a + 1, a + 1, b, b + 1); }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

export class Plume {
  constructor() {
    this.group = new THREE.Group(); this.group.name = 'plume';
    const geo = tubeGeometry(24, 36);
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array((MAX_NOZZLES + 2) * 3), 3);
    this.iParam = new THREE.InstancedBufferAttribute(new Float32Array((MAX_NOZZLES + 2) * 4), 4);
    geo.setAttribute('iPos', this.iPos); geo.setAttribute('iParam', this.iParam);
    geo.instanceCount = 0;
    this.uniforms = {
      uNoise: uTex(noiseTexture()), uTime: uVal(0), uThrottle: uVal(0), uW: uVal(0), uRag: uVal(1),
      uCore: uVal(new THREE.Vector3()), uMid: uVal(new THREE.Vector3()), uTail: uVal(new THREE.Vector3()),
      uDiamond: uVal(0), uFilm: uVal(0), uOpacity: uVal(0), uWhite: uVal(0),
      uLen: uArr([1, 1, 1]), uSpread: uArr([0, 0, 0]), uTaper: uArr([0, 0, 0]),
      uGain: uArr([0, 0, 0]), uEdge: uArr([1, 1, 1]), uFadeIn: uArr([0, 0, 0]),
    };
    this.material = createPlumeMaterial(this.uniforms);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 10; this.mesh.visible = false;
    this.group.add(this.mesh);
    // The flame as a lamp: it lights the vehicle's own skirt and whatever it comes down beside (plain by day close to, everything at night).
    this.lamp = new THREE.PointLight(0xffffff, 0, 0, 2); this.lamp.castShadow = false; this.group.add(this.lamp);
    this.cy = 0;
    this.level = 0; this._n = -1; this._r = 0; this._radii = null; this._nx = NaN; this._ny = NaN; this._nz = NaN; this.clusterR = 1; this.time = 0;
    /** Length of the visible flame in meters, for cameras and lights (updated every frame). */
    this.length = 0;
    /** Rough radiance and color of the flame as a light source: multiply for a PointLight under the vehicle. */
    this.light = { color: new THREE.Color(), power: 0 };
  }

  /** Lay out one jet per nozzle and the two cluster tubes. */
  _layout(nozzles, radius, radii) {
    const n = Math.min(nozzles.length, MAX_NOZZLES), P = this.iPos.array, Q = this.iParam.array;
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < n; i++) { cx += nozzles[i].x / n; cy += nozzles[i].y / n; cz += nozzles[i].z / n; }
    let R = 0;
    for (let i = 0; i < n; i++) {
      const r = radii ? radii[i] : radius, v = nozzles[i];
      P[i * 3] = v.x; P[i * 3 + 1] = v.y; P[i * 3 + 2] = v.z;
      Q[i * 4] = r; Q[i * 4 + 1] = 0; Q[i * 4 + 2] = (i * 0.618) % 1; Q[i * 4 + 3] = 0;
      R = Math.max(R, Math.hypot(v.x - cx, v.z - cz) + r);
    }
    for (let k = 0; k < 2; k++) {
      const i = n + k;
      P[i * 3] = cx; P[i * 3 + 1] = cy; P[i * 3 + 2] = cz;
      Q[i * 4] = R * (k ? 1.08 : 0.94); Q[i * 4 + 1] = 1 + k; Q[i * 4 + 2] = 0.31 + k * 0.4; Q[i * 4 + 3] = 0;
    }
    this.iPos.needsUpdate = true; this.iParam.needsUpdate = true;
    this.mesh.geometry.instanceCount = n + 2; this.clusterR = R; this.single = n === 1; this.cy = cy; this.lamp.position.set(cx, cy, cz);
  }

  update(dt, s) {
    const nozzles = s.nozzles || [], n = nozzles.length, radius = s.nozzleRadius || 1, radii = s.nozzleRadii || null;
    const x0 = n ? nozzles[0].x : 0, y0 = n ? nozzles[0].y : 0, z0 = n ? nozzles[0].z : 0;
    if (n !== this._n || radius !== this._r || radii !== this._radii || (n && (Math.abs(x0 - this._nx) > 1e-3 || Math.abs(y0 - this._ny) > 1e-3 || Math.abs(z0 - this._nz) > 1e-3))) {
      this._n = n; this._r = radius; this._radii = radii; this._nx = x0; this._ny = y0; this._nz = z0;
      if (n) this._layout(nozzles, radius, radii);
      this.level = 0;
    }
    const want = nozzles.length ? Math.max(0, Math.min(1, s.throttle || 0)) : 0;
    this.level += (want - this.level) * (dt > 0 ? 1 - Math.exp(-dt * 5) : 1);
    const th = this.level, U = this.uniforms;
    this.mesh.visible = th > 0.004;
    if (!this.mesh.visible) { this.length = 0; this.light.power = 0; this.lamp.intensity = 0; return; }
    this.time = s.time != null ? s.time : this.time + dt;
    const L = LOOK[s.propellant] || LOOK.kerolox, p = Math.max(1e-5, Math.min(1, s.pressure ?? 1));
    const w = Math.max(0, Math.min(1, Math.log10(1 / p) / 3));                 // 0 at sea level, 1 by a thousandth of an atmosphere
    const R = this.clusterR, push = 0.4 + 0.6 * th, gain = PLUME_TUNING.intensity * (PLUME_TUNING[s.propellant] ?? PLUME_TUNING.kerolox) * Math.pow(th, 1.2);
    U.uTime.value = this.time % 1000; U.uThrottle.value = th; U.uW.value = w;
    U.uCore.value.fromArray(L.core); U.uMid.value.fromArray(L.mid); U.uTail.value.fromArray(L.tail);
    U.uDiamond.value = L.diamond * (1 - w) * (1 - w) * Math.min(1, p * 3); U.uFilm.value = L.film * (1 - w); U.uOpacity.value = L.opacity; U.uWhite.value = L.white;
    const lenJet = L.jet * push * (1 + 1.3 * w), lenCore = L.len * R * push * (1 + 1.5 * w) * (this.single ? 1.6 : 1);
    U.uLen.array[0] = lenJet; U.uLen.array[1] = lenCore; U.uLen.array[2] = lenCore * 1.15;
    const sp = L.spread || 1, tp = L.taper ?? 1;
    U.uSpread.array[0] = 0.45 + 9 * w * w; U.uSpread.array[1] = 0.42 * sp + 9 * Math.pow(w, 1.6); U.uSpread.array[2] = 0.75 * sp + 22 * Math.pow(w, 1.4);
    U.uTaper.array[0] = 0.55 * (1 - w); U.uTaper.array[1] = 0.78 * tp * (1 - w); U.uTaper.array[2] = 0.7 * tp * (1 - w);
    U.uRag.value = 1 + ((L.rag || 1) - 1) * (1 - w);
    // many jets overlap along the eye's line: share the light out
    U.uGain.array[0] = gain * (1 - 0.82 * w) * Math.min(1, 2.6 / (this.mesh.geometry.instanceCount - 2));
    U.uGain.array[1] = gain * 0.8 * (1 - 0.9 * w) * (this.single ? 0.5 : 1); U.uGain.array[2] = gain * 0.12 * (1 - 0.8 * w);
    U.uEdge.array[0] = 1.8; U.uEdge.array[1] = 3.0 - 1.9 * w; U.uEdge.array[2] = 1.6;
    U.uFadeIn.array[0] = 0.004; U.uFadeIn.array[1] = this.single ? 0.01 : 0.07 * (1 - w) + 0.004; U.uFadeIn.array[2] = this.single ? 0.01 : 0.1 * (1 - w) + 0.004;
    this.length = lenCore * 0.9;
    this.light.color.setRGB(L.mid[0], L.mid[1], L.mid[2]); this.light.power = gain * (1 - 0.8 * w);
    this.lamp.color.setRGB((L.core[0] + L.tail[0]) / 2, (L.core[1] + L.tail[1]) / 2, (L.core[2] + L.tail[2]) / 2);
    this.lamp.intensity = PLUME_TUNING.lamp * this.light.power * R * R; this.lamp.position.y = this.cy - 0.22 * this.length;
  }

  dispose() { this.mesh.geometry.dispose(); this.material.dispose(); this.group.removeFromParent(); }
}

// ---------------------------------------------------------------- smoke, steam, dust, vapor and ice

/**
 * Everything a launch leaves in the air, behind the interface mission.js drives:
 *
 *   trail = new ExhaustTrail(); scene.add(trail.object);
 *   trail.setQuality('low' | 'med' | 'high' | 'ultra');
 *   trail.emit(dt, s);         // every frame the vehicle is in the game's world, engines on or off; s is listed below
 *   trail.update(dt, { camPos, sunDir, sunColor, ambient, time });
 *   trail.shift(dx, dy, dz);   // the world's origin moved
 *   trail.clear(); trail.dispose();
 *
 * emit's s (world axes, meters; nothing in it is kept): pos (center of the nozzle exit plane), dir (unit, the way
 * the exhaust goes), vel, throttle 0..1, pressure 0..1, propellant, radius, wind, and, when the caller has them:
 * nose, base (bottom of the stack), height, vehicle ('saturnv' | 'starship'), stage, landed, held, met (seconds
 * since liftoff, -1 before), agl, mach, padY, standY, hasPad, padPos (where the pad's model stands), padCloud and settle
 * (0..1: how much of the launch's pad cloud, and of the thin dust under a vehicle coming back, to make), flameLen (m, else estimated), and shade (0..1, how
 * much of the direct sun the weather's cloud takes at the vehicle: remembered by height, so a cloud left under an
 * overcast stays in its shade after the vehicle has climbed out of it). The older onPad and groundY stand in for
 * hasPad and padY. trail.terrainAt = (x, z) => height, if given, is the land outside the pad's concrete.
 */
export class ExhaustTrail {
  constructor(quality = 'high') {
    this.field = new SmokeField(typeof quality === 'string' ? quality : 'high');
    this.launch = new LaunchSmoke(this.field);
    this.object = this.field.object;
    this.lastTime = null;
  }

  setQuality(q) { this.field.setQuality(q); }
  /** Live particles, and the screens of overdraw last estimated for them. */
  get count() { return this.field.n; }
  get overdraw() { return this.field.overdraw; }
  set terrainAt(fn) { this.launch.terrainAt = fn; }
  get terrainAt() { return this.launch.terrainAt; }

  emit(dt, s) { if (dt > 0 && s && s.pos && s.dir) this.launch.emit(dt, s); }

  update(dt, s = {}) {
    // Left alone for minutes (the vehicle was in space): what was in the air then is long gone.
    if (s.time != null) { if (this.lastTime != null && Math.abs(s.time - this.lastTime) > 120 + 5 * dt) this.clear(); this.lastTime = s.time; }
    this.field.update(dt, { camPos: s.camPos || ZERO, sunDir: s.sunDir, sunColor: s.sunColor, ambient: s.ambient });
  }

  shift(dx, dy, dz) { this.field.shift(dx, dy, dz); this.launch.shift(dx, dy, dz); }

  clear() { this.field.clear(); this.launch.reset(); }

  dispose() { this.field.dispose(); }
}
const ZERO = new THREE.Vector3();
