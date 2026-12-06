// The glow of reentry: the air a returning craft rams into, heated until it shines.
//
// One additive shell around what is left of the vehicle, turned to face the way it is moving through the
// air: a bright cap of shocked gas standing off its leading side, and a long tail of streamers behind,
// drawn from a sphere whose back half the vertex shader pulls out along the flow. How bright it is follows
// the heating the flight model reports (the root of the air's density times the speed cubed): nothing on
// the way up, a faint orange film at the first touch of air, white-pink at the worst of it, and gone again
// as the craft slows. The fragment shader fakes a thin glowing layer from the angle between the shell and
// the eye, and runs streaks of noise down the tail.
//
// attach `glow.mesh` to the vehicle's root; update(dt, s) every frame.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { uVal, tslMaterial } from '../render/tsl.js';

const reHash = TSL.Fn(([pIn]) => {
  const p = TSL.fract(pIn.mul(TSL.vec2(0.1031, 0.1030))).toVar();
  p.addAssign(TSL.dot(p, p.yx.add(33.33)));
  return TSL.fract(p.x.add(p.y).mul(p.x));
});

const reNoise = TSL.Fn(([p]) => {
  const i = TSL.floor(p);
  const f0 = p.sub(i);
  const f = f0.mul(f0).mul(TSL.float(3.0).sub(f0.mul(2.0)));
  return TSL.mix(
    TSL.mix(reHash(i), reHash(i.add(TSL.vec2(1.0, 0.0))), f.x),
    TSL.mix(reHash(i.add(TSL.vec2(0.0, 1.0))), reHash(i.add(TSL.vec2(1.0, 1.0))), f.x),
    f.y
  );
});

export class ReentryGlow {
  constructor() {
    const uHeat = uVal(0), uTime = uVal(0), uTail = uVal(7);
    this.u = { uHeat, uTime, uTail };

    const p = TSL.positionLocal;                         // on a unit sphere: +Z is upstream, the way the craft is going
    const back = TSL.max(p.z.negate(), 0.0);
    const isFront = p.z.greaterThan(0.0);
    const qz = TSL.select(isFront, p.z.mul(0.62), back.pow(1.6).mul(uTail).negate());
    const qxy = p.xy.mul(TSL.select(isFront, TSL.float(1.0).add(TSL.float(1.0).sub(p.z).mul(0.1)), TSL.float(1.1).sub(back.mul(back).mul(0.72))));
    const q = TSL.vec3(qxy, qz);
    const mv = TSL.modelViewMatrix.mul(TSL.vec4(q, 1.0));
    const nz = TSL.select(isFront, p.z.mul(1.6), p.z.div(TSL.max(uTail.mul(0.6), 1.0)));
    const nLocal = TSL.normalize(TSL.vec3(p.xy, nz));

    const vN = TSL.varying(TSL.transformNormalToView(nLocal).normalize(), 'vReN');
    const vView = TSL.varying(mv.xyz.negate().normalize(), 'vReView');
    const vZ = TSL.varying(p.z, 'vReZ');
    const vAround = TSL.varying(TSL.vec2(TSL.atan(p.y, p.x), qz), 'vReAround');

    const frag = TSL.Fn(() => {
      const facing = TSL.abs(TSL.dot(TSL.normalize(vN), TSL.normalize(vView)));
      // A thin layer of glowing gas is brightest where it is seen edge on.
      const edge = TSL.float(1.0).sub(facing);
      const layer = TSL.float(0.05).add(edge.mul(edge).mul(edge).mul(0.95));
      const front = TSL.smoothstep(-0.25, 0.85, vZ);
      // Streamers down the tail, sliding back.
      const a = vAround.x.mul(2.5), s = vAround.y.mul(0.9).add(uTime.mul(9.0));
      const streak = reNoise(TSL.vec2(a.mul(3.0), s.mul(0.35))).mul(0.55)
        .add(reNoise(TSL.vec2(a.mul(9.0).add(4.0), s.mul(1.1))).mul(0.45));
      const tail = TSL.clamp(TSL.float(1.0).add(vZ), 0.0, 1.0).pow(3.0).mul(TSL.float(0.2).add(streak.mul(streak).mul(1.3)));
      const flick = TSL.float(0.88).add(reNoise(TSL.vec2(uTime.mul(23.0), a)).mul(0.12));
      const inten = front.mul(TSL.float(0.9).add(streak.mul(0.5))).add(TSL.float(1.0).sub(front).mul(tail)).mul(layer).mul(flick);
      // Orange at the edge of the air, white-pink at the worst of the heating.
      const cool = TSL.vec3(1.0, 0.30, 0.06), hot = TSL.vec3(1.0, 0.56, 0.50);
      const col = TSL.mix(cool, hot, TSL.clamp(uHeat.mul(1.15).sub(0.15).add(front.mul(0.35)), 0.0, 1.0));
      return TSL.vec4(
        col.mul(inten).mul(TSL.float(0.35).add(uHeat.mul(uHeat).mul(3.2))).mul(TSL.smoothstep(0.0, 0.12, uHeat)),
        1.0
      );
    })();

    const mat = tslMaterial({
      vertexNode: TSL.cameraProjectionMatrix.mul(mv),
      fragmentNode: frag,
      transparent: true,
      depthWrite: false,
      fog: false,
      toneMapped: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    mat.uniforms = this.u;
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 32), mat);
    // The sphere's poles are on Y: turn it so they lie on the flow's axis.
    this.mesh.geometry.rotateX(Math.PI / 2);
    this.mesh.frustumCulled = false; this.mesh.visible = false; this.mesh.renderOrder = 5; this.mesh.castShadow = false;
    this.level = 0;
  }

  /**
   * s: { heat (the flight model's figure), flow (unit Vector3 in the vehicle root's own axes: the way the craft moves
   * through the air), length, radius (what is left of the vehicle, m), centerY (its middle, along the root's Y), time }
   */
  update(dt, s) {
    // Nothing below 6e8; all of it by 1.6e10 (log scale: the heating runs over orders of magnitude).
    const want = s.heat > 1 ? THREE.MathUtils.clamp((Math.log10(s.heat) - 8.78) / 1.42, 0, 1) : 0;
    this.level += (want - this.level) * Math.min(1, dt > 0 ? dt * 4 : 1);
    const k = this.level, m = this.mesh;
    m.visible = k > 0.01;
    if (!m.visible) return;
    // Wide enough to wrap the craft however it is turned to the flow.
    const cosA = Math.abs(s.flow.y), sinA = Math.sqrt(Math.max(1 - cosA * cosA, 0));
    const R = Math.hypot(0.5 * s.length * sinA, s.radius * 1.7) * (1.05 + 0.2 * k);
    m.position.set(0, s.centerY, 0);
    m.quaternion.setFromUnitVectors(Z, s.flow);
    m.scale.set(R, R, Math.max(R, 0.5 * s.length * cosA + s.radius) * 1.15);
    this.u.uHeat.value = k; this.u.uTime.value = s.time % 1000; this.u.uTail.value = 5 + 6 * k;
  }
  dispose() { this.mesh.geometry.dispose(); this.mesh.material.dispose(); }
}
const Z = new THREE.Vector3(0, 0, 1);
