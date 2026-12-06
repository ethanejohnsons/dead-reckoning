// The streaks of warp: stars drawn out into lines, rushing past the ship from bow to stern.
//
// They are not the sky's stars (which do not move at all on a trip across the solar system) but a tube of
// points of light around the ship, in the ship's own axes, each drawn as a ribbon along the direction of
// travel that faces the camera. A point's place along the tube is its own offset plus the distance "flown",
// wrapped, so the whole thing is one instanced draw with nothing to update but a few numbers. The faster
// the warp factor, the longer the streaks and the faster they pass.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { uVal, tslMaterial } from '../render/tsl.js';

export class WarpStreaks {
  constructor(count = 900) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const seed = new Float32Array(count * 4);
    for (let i = 0; i < seed.length; i++) seed[i] = Math.random();
    g.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 4));
    g.instanceCount = count;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    const uTube = uVal(new THREE.Vector4(420, 9000, 70000, 0));
    const uStreak = uVal(new THREE.Vector3(2000, 6, 0));
    this.u = { uTube, uStreak };

    const aSeed = TSL.attribute('aSeed', 'vec4');
    const pos = TSL.positionLocal;
    const zVal = TSL.mod(aSeed.z.mul(uTube.z).add(uTube.w.mul(TSL.float(0.6).add(aSeed.w.mul(0.8)))), uTube.z).sub(uTube.z.mul(0.5));
    const ends = TSL.smoothstep(0.36, 0.5, TSL.abs(zVal).div(uTube.z)).oneMinus();
    const vCol = TSL.varying(
      TSL.mix(TSL.vec3(0.75, 0.86, 1.0), TSL.vec3(1.0, 0.95, 0.88), aSeed.w.mul(aSeed.w))
        .mul(uStreak.z.mul(ends).mul(TSL.float(0.35).add(aSeed.x.mul(0.65)))),
      'vWarpCol'
    );
    const vUv = TSL.varying(pos.xy, 'vWarpUv');

    const vert = TSL.Fn(() => {
      const ang = aSeed.x.mul(6.2831853);
      const rad = TSL.mix(uTube.x, uTube.y, TSL.sqrt(aSeed.y));
      const len = uStreak.x.mul(TSL.float(0.5).add(aSeed.y));
      const mv = TSL.modelViewMatrix.mul(TSL.vec4(TSL.cos(ang).mul(rad), TSL.sin(ang).mul(rad), zVal.sub(pos.y.mul(len)), 1.0)).toVar();
      const along = TSL.normalize(TSL.modelViewMatrix.mul(TSL.vec4(0.0, 0.0, 1.0, 0.0)).xyz);
      const side = TSL.cross(along, TSL.normalize(mv.xyz));
      const sl = TSL.max(TSL.length(side), 1.0e-4);
      // (never thinner than a pixel and a half, however far off)
      mv.xyz.addAssign(side.div(sl).mul(pos.x).mul(TSL.max(uStreak.y, mv.z.negate().mul(0.0016))));
      return TSL.cameraProjectionMatrix.mul(mv);
    })();

    const frag = TSL.Fn(() => {
      const across = TSL.float(1.0).sub(TSL.abs(vUv.x).mul(2.0));
      const along = TSL.smoothstep(0.0, 0.08, vUv.y).mul(TSL.float(1.0).sub(vUv.y));       // bright at the head, fading down the tail
      return TSL.vec4(vCol.mul(across).mul(across).mul(along), 0.0);
    })();

    this.mat = tslMaterial({
      vertexNode: vert,
      fragmentNode: frag,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: true,
      fog: false,
      toneMapped: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    this.mat.uniforms = this.u;
    this.object = new THREE.Mesh(g, this.mat);
    this.object.frustumCulled = false; this.object.visible = false; this.object.renderOrder = 5;
  }

  /** amount: 0 (none) .. 1 (at warp). factor: the warp factor. surge: 0..1, the moment of the jump. */
  update(dt, amount, factor = 1, surge = 0) {
    this.object.visible = amount > 0.01;
    if (!this.object.visible) return;
    const f = Math.max(1, Math.min(factor, 9.5));
    this.u.uTube.value.w = (this.u.uTube.value.w + dt * (9000 + 5200 * f) * (1 + 2 * surge)) % 7.0e6;
    this.u.uStreak.value.set((900 + 620 * f) * (0.25 + 0.75 * amount) * (1 + 1.5 * surge), 5, 5.5 * amount * amount);
  }

  dispose() { this.object.geometry.dispose(); this.mat.dispose(); }
}
