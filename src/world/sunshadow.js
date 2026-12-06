// Shadows the sun throws from things, as opposed to from the land (world/groundlight.js bakes those).
//
//   the aircraft   Its silhouette as the sun sees it, drawn every frame into a small map that travels with
//                  it, with mipmaps. Whatever lies down-sun of it reads that map blurred by the width the
//                  sun's half degree gives at that distance: crisp under the wheels, a soft smudge from
//                  300 m up, gone by a kilometer or so. The map is centered on the aircraft itself, so the
//                  silhouette does not move in it and the shadow cannot swim.
//   structures     Two depth maps around the camera, one inside the other (420 m and 2.1 km across), for
//                  airfield buildings and whatever else is handed in as a caster. Each is laid out on a
//                  grid fixed to the sun's direction and moves in whole texels, so a shadow's edge is
//                  rasterized the same way every frame however the camera moves.
//
// Ground shaders read both through localShadowTSL() (world/groundlight.js); the uniforms live in ENV.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import './groundlight.js';              // declares the uniform holders in ENV
import { uVal, tslMaterial, isWebGPU } from '../render/tsl.js';
import { perf } from '../render/perf.js';

const AC_PAD = 8;                       // room around the aircraft for the widest blur (m)
// Texels across the aircraft's map and across each structure map, by quality tier.
const TIERS = { low: [512, 1024], med: [1024, 2048], high: [1024, 2048], ultra: [1024, 3072] };
const SPANS = [420, 2100];              // their widths (m)
const BIAS = [0.3, 1.3];                // how far behind a surface its own shadow starts (m)
const DEPTH = 1500;                     // the maps reach this far up-sun and down-sun of the camera (m)
const AC_REACH = 1400;                  // the aircraft's shadow has faded out this far down-sun of it (m): see aircraftShadowTSL() in groundlight.js

function makeAcMaterial() {
  const uCenter = uVal(new THREE.Vector3());
  const uDown = uVal(new THREE.Vector3());
  const uR = uVal(8);
  const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0));
  const vZ = TSL.varying(TSL.dot(wp.xyz.sub(uCenter), uDown), 'vAcZ');
  const mat = tslMaterial({
    vertexNode: TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp),
    fragmentNode: TSL.vec4(1.0, vZ.add(uR), 0.0, 1.0),
    side: THREE.DoubleSide,
    blending: THREE.NoBlending,
  });
  mat.uniforms = { uCenter, uDown, uR };
  return mat;
}

const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3(), C = new THREE.Vector3(), V = new THREE.Vector3();
const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), box = new THREE.Box3(), tb = new THREE.Box3(), sph = new THREE.Sphere(), black = new THREE.Color(0, 0, 0), keep = new THREE.Color();

export class SunShadows {
  constructor(renderer, quality = 'high') {
    this.renderer = renderer;
    this.enabled = true;

    // ---- the aircraft
    this.acCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.05, 10);
    this.acMat = makeAcMaterial();
    this.acScene = new THREE.Scene(); this.acScene.matrixWorldAutoUpdate = false; this.acScene.overrideMaterial = this.acMat;
    this.aircraft = null; this.show = []; this.hide = []; this.skip = []; this.acCenter = new THREE.Vector3(); this.acR = 8; this.measured = -1e9;
    this._acDrawn = false; this._acFrame = -1e9; this._acQuat = new THREE.Quaternion(); this._acSun = new THREE.Vector3();
    /** Height of the ground at (x, z), if the game provides it: lets the aircraft's map be skipped when it flies too high to throw a shadow on anything. */
    this.ground = null;

    // ---- structures
    this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2 * DEPTH);
    this.depthMat = new THREE.MeshBasicNodeMaterial({ colorWrite: false, side: THREE.DoubleSide, blending: THREE.NoBlending, polygonOffset: true, polygonOffsetFactor: 1.5, polygonOffsetUnits: 4 });
    this.scene = new THREE.Scene(); this.scene.matrixWorldAutoUpdate = false; this.scene.overrideMaterial = this.depthMat;
    /** Where to look for things that throw shadows, and how to tell them: set by the game. */
    this.casterRoots = []; this.isCaster = (o) => o.isMesh && o.castShadow;
    this.casters = []; this._prevCasters = []; this.castersVer = 0; this.frame = 0;
    this.casc = [
      { cx: NaN, cy: NaN, pz: NaN, sx: 0, sy: 0, sz: 0, ver: -1, sig: 0, frame: -1e9 },
      { cx: NaN, cy: NaN, pz: NaN, sx: 0, sy: 0, sz: 0, ver: -1, sig: 0, frame: -1e9 },
    ];
    this.snap = true;                   // (false lets the maps slide with the camera: only for measuring what the snapping buys)
    this.acRT = null; this.rt = null;
    this.setQuality(quality);
  }

  resetCascades() { for (const c of this.casc) c.ver = -1; }

  /** 'low' | 'med' | 'high' | 'ultra': the size of the maps. */
  setQuality(level) {
    const [rawAc, rawMap] = TIERS[level] || TIERS.med, r = this.renderer, gpu = isWebGPU(r);
    // On WebGPU, keep acRT single-sample and compact (aircraft shadow is soft-mip sampled) to cut 9-mip fill 4x.
    const acSize = gpu ? Math.min(rawAc, level === 'ultra' ? 512 : 256) : rawAc;
    const map = gpu ? Math.min(rawMap, level === 'ultra' ? 2048 : 1024) : rawMap;
    if (this.acSize === acSize && this.map === map) return;
    this.acSize = acSize; this.map = map;
    this.acRT?.dispose(); this.rt?.depthTexture?.dispose(); this.rt?.dispose();
    this.acRT = new THREE.RenderTarget(acSize, acSize, {
      type: THREE.HalfFloatType, format: THREE.RGFormat, samples: gpu ? 0 : 4, depthBuffer: true,
      generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
    });
    // both structure maps side by side in one depth texture (NearestFilter so WebGPU lowers to textureLoad in non-uniform branches)
    this.rt = new THREE.RenderTarget(map * 2, map, { format: THREE.RedFormat, depthBuffer: true, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const d = this.rt.depthTexture = new THREE.DepthTexture(map * 2, map, THREE.UnsignedIntType);
    d.format = THREE.DepthFormat; d.minFilter = d.magFilter = THREE.NearestFilter;
    this.rt.scissorTest = true;
    // Both must exist as textures before any shader that names them is used, drawn into or not.
    r.initRenderTarget(this.acRT); r.initRenderTarget(this.rt);
    ENV.tAcShadow.value = this.acRT.texture; ENV.tSunShadow.value = d;
    ENV.uSunShadowP.value.set(0, 1 / map, BIAS[0] / (2 * DEPTH), BIAS[1] / (2 * DEPTH));
    ENV.uAcShadowP.value.x = 0;
    this._acDrawn = false;
    this.resetCascades();
  }

  /**
   * The aircraft that throws the traveling shadow. show: parts drawn for it whatever the view (the outside of
   * the aircraft); hide: parts left out (the cockpit interior, which exists only for the pilot's eye).
   */
  setAircraft(root, show = [], hide = []) { this.aircraft = root; this.show = show; this.hide = hide; this.measured = -1e9; this._acDrawn = false; }

  /** The aircraft's size, from the meshes that will be drawn: the map is fitted to it. */
  measure() {
    const root = this.aircraft, inv = M.copy(root.matrixWorld).invert(), m2 = new THREE.Matrix4();
    const hidden = new Set(); for (const h of this.hide) h.traverse((o) => hidden.add(o));
    box.makeEmpty(); this.skip.length = 0;
    root.traverse((o) => {
      if (o === root || o.isGroup || o.type === 'Object3D') return;
      const solid = o.isMesh && o.geometry && o.castShadow && !o.material?.transparent && !hidden.has(o);
      if (!solid) { this.skip.push(o); return; }
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      box.union(tb.copy(o.geometry.boundingBox).applyMatrix4(m2.multiplyMatrices(inv, o.matrixWorld)));
    });
    if (box.isEmpty()) { this.acR = 0; return; }
    box.getBoundingSphere(sph);
    this.acCenter.copy(sph.center); this.acR = sph.radius * 1.03 + 0.1;
  }

  drawAircraft(sun, strength) {
    const r = this.renderer, root = this.aircraft, P = ENV.uAcShadowP.value;
    if (!root || !this.enabled || !(strength > 0.004)) { P.x = 0; return; }
    root.updateWorldMatrix(true, true);
    let agl = 0;
    if (this.ground) {
      // Is there any ground within reach, down-sun? Follow the ray and see how close it comes.
      let near = false; V.setFromMatrixPosition(root.matrixWorld);
      agl = Math.max(V.y - this.ground(V.x, V.z), 0);
      for (let t = 0; t <= AC_REACH + 100 && !near; t += 125) near = V.y - sun.y * t - this.ground(V.x - sun.x * t, V.z - sun.z * t) < 60 + 0.12 * t;
      if (!near) { P.x = 0; return; }
    }
    const vis = [];
    const set = (o, v) => { if (o.visible !== v) { vis.push(o, o.visible); o.visible = v; } };
    if (this.frame - this.measured > 600) {
      for (const o of this.show) set(o, true);
      this.measure(); this.measured = this.frame; this._acDrawn = false;
    }
    if (!(this.acR > 0)) { P.x = 0; for (let i = 0; i < vis.length; i += 2) vis[i].visible = vis[i + 1]; return; }

    const R = this.acR, E = R + AC_PAD;
    C.copy(this.acCenter).applyMatrix4(root.matrixWorld);
    root.getWorldQuaternion(Q);
    // acRT is centered on the aircraft in sun space, so translation is handled analytically by uAcShadowM every frame.
    // Re-render acRT (and its 8 mipmap passes) only when close to the ground, when attitude/sun rotates, or periodically (~10 Hz).
    const needDraw = !this._acDrawn || agl < 60 || Math.abs(this._acQuat.dot(Q)) < 0.9999
      || this._acSun.dot(Z) < 0.99999 || this.frame - this._acFrame >= 6;
    if (needDraw) {
      for (const o of this.show) set(o, true);
      for (const o of this.hide) set(o, false);
      for (const o of this.skip) set(o, false);
      const cam = this.acCam;
      cam.left = -E; cam.right = E; cam.top = E; cam.bottom = -E; cam.near = 0.05; cam.far = 2 * R + 0.1; cam.updateProjectionMatrix();
      cam.position.copy(C).addScaledVector(Z, R + 0.05);
      cam.quaternion.setFromRotationMatrix(M.makeBasis(X, Y, Z));
      cam.updateMatrixWorld();
      const u = this.acMat.uniforms; u.uCenter.value.copy(C); u.uDown.value.copy(Z).negate(); u.uR.value = R;
      this.acList = this.acList || [null];
      this.acList[0] = root;
      this.acScene.children = this.acList;
      const alpha = r.getClearAlpha(); r.getClearColor(keep); r.setClearColor(black, 0);
      const auto = r.shadowMap.autoUpdate; r.shadowMap.autoUpdate = false;
      r.setRenderTarget(this.acRT); r.render(this.acScene, cam);
      r.shadowMap.autoUpdate = auto; r.setClearColor(keep, alpha);
      this.acList[0] = null; this.acScene.children = [];
      this._acDrawn = true; this._acFrame = this.frame; this._acQuat.copy(Q); this._acSun.copy(Z);
    }
    for (let i = 0; i < vis.length; i += 2) vis[i].visible = vis[i + 1];

    // world -> (place in the map, meters down-sun of the aircraft's middle)
    const k = 1 / (2 * E);
    ENV.uAcShadowM.value.set(
      X.x * k, X.y * k, X.z * k, 0.5 - C.dot(X) * k,
      Y.x * k, Y.y * k, Y.z * k, 0.5 - C.dot(Y) * k,
      -Z.x, -Z.y, -Z.z, C.dot(Z),
      0, 0, 0, 1);
    P.set(strength, (2 * E) / this.acSize, k, R);
  }

  /** Drop cached shadow casters immediately (call when airfields or regions are disposed). */
  invalidate() { this.casters.length = 0; this.castersChecked = -1; this.castersVer++; this.resetCascades(); }

  drawStructures(camera, strength) {
    const r = this.renderer, P = ENV.uSunShadowP.value;
    if (this.castersChecked !== 0 && (!(this.frame % 30) || this.castersChecked == null || this.castersChecked < 0)) {
      this.castersChecked = this.frame;
      const prev = this._prevCasters;
      prev.length = this.casters.length;
      for (let k = 0; k < this.casters.length; k++) prev[k] = this.casters[k];
      this.casters.length = 0;
      for (const root of this.casterRoots) root.traverse((o) => { if (this.isCaster(o)) { o.updateWorldMatrix(true, false); if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere(); this.casters.push(o); } });
      let changed = this.casters.length !== prev.length;
      if (!changed) for (let k = 0; k < this.casters.length; k++) if (this.casters[k] !== prev[k]) { changed = true; break; }
      if (changed) this.castersVer++;
    }
    const pos = V.setFromMatrixPosition(camera.matrixWorld);
    const px = pos.dot(X), py = pos.dot(Y), pz = pos.dot(Z);
    // is anything that throws a shadow inside the outer map's column of space at all?
    let any = false, visSig = this.casters.length | 0; const E1 = SPANS[1] / 2 + 80;
    for (const o of this.casters) {
      visSig = ((visSig << 5) - visSig + (o.id * 3 + (o.visible ? 1 : 0))) | 0;
      if (!o.visible || any) continue;
      sph.copy(o.geometry.boundingSphere).applyMatrix4(o.matrixWorld);
      if (Math.abs(sph.center.dot(X) - px) < E1 + sph.radius && Math.abs(sph.center.dot(Y) - py) < E1 + sph.radius) any = true;
    }
    if (!any || !this.enabled || !(strength > 0.004)) {
      P.x = 0; return;                       // nothing near enough to throw a shadow here: the shaders skip the maps
    }
    const cam = this.cam, gpu = isWebGPU(r);
    let rendered = false, auto = false;
    const dirty = [false, false];
    for (let i = 0; i < 2; i++) {
      const texel = SPANS[i] / this.map, c = this.casc[i];
      const cx = this.snap ? Math.round(px / texel) * texel : px, cy = this.snap ? Math.round(py / texel) * texel : py;
      const sunDot = Z.x * c.sx + Z.y * c.sy + Z.z * c.sz;
      const sameSet = c.ver === this.castersVer && c.sig === visSig;
      const maxAge = i === 0 ? 45 : 90;
      const driftMax = i === 0 ? 12 : 60;                                      // half-spans are 210 m & 1050 m: wait until camera shifts meaningfully
      if (sameSet && Math.abs(pz - c.pz) < 25 && sunDot > 0.99999 && Math.hypot(cx - c.cx, cy - c.cy) < driftMax && this.frame - c.frame < maxAge) continue;
      if (i === 1 && sameSet && (this.frame & 1) === 1 && Math.abs(pz - c.pz) < 40 && sunDot > 0.9999 && Math.hypot(cx - c.cx, cy - c.cy) < 90) continue;
      dirty[i] = true;
    }
    // On WebGPU depthLoadOp='clear' clears the whole texture regardless of scissorRect, so redraw both cascades
    // together (clearing on cascade 0, preserving with autoClear=false on cascade 1) whenever either is dirty.
    if (gpu && (dirty[0] || dirty[1])) dirty[0] = dirty[1] = true;
    const prevAutoClear = r.autoClear;
    for (let i = 0; i < 2; i++) {
      if (!dirty[i]) continue;
      const E = SPANS[i] / 2, texel = SPANS[i] / this.map, c = this.casc[i];
      const cx = this.snap ? Math.round(px / texel) * texel : px, cy = this.snap ? Math.round(py / texel) * texel : py;
      if (!rendered) { auto = r.shadowMap.autoUpdate; r.shadowMap.autoUpdate = false; this.scene.children = this.casters; rendered = true; }
      C.set(0, 0, 0).addScaledVector(X, cx).addScaledVector(Y, cy).addScaledVector(Z, pz);
      cam.left = -E; cam.right = E; cam.top = E; cam.bottom = -E; cam.near = 0; cam.far = 2 * DEPTH; cam.updateProjectionMatrix();
      cam.position.copy(C).addScaledVector(Z, DEPTH);
      cam.quaternion.setFromRotationMatrix(M.makeBasis(X, Y, Z));
      cam.updateMatrixWorld();
      this.rt.viewport.set(i * this.map, 0, this.map, this.map); this.rt.scissor.set(i * this.map, 0, this.map, this.map);
      r.autoClear = gpu ? i === 0 : prevAutoClear;
      r.setRenderTarget(this.rt); r.render(this.scene, cam);
      const k = 1 / (2 * E), kz = 1 / (2 * DEPTH);
      ENV.uSunShadowM.array[i].set(
        X.x * k, X.y * k, X.z * k, 0.5 - cx * k,
        Y.x * k, Y.y * k, Y.z * k, 0.5 - cy * k,
        -Z.x * kz, -Z.y * kz, -Z.z * kz, 0.5 + pz * kz,
        0, 0, 0, 1);
      c.cx = cx; c.cy = cy; c.pz = pz; c.sx = Z.x; c.sy = Z.y; c.sz = Z.z; c.ver = this.castersVer; c.sig = visSig; c.frame = this.frame;
    }
    r.autoClear = prevAutoClear;
    if (rendered) { this.scene.children = []; r.shadowMap.autoUpdate = auto; }
    P.x = strength;
  }

  /**
   * Once a frame, after the aircraft has been placed and before the scene is drawn.
   * strength: 1 in clear sun, 0 when the sun is hidden (under overcast the light that is left comes from the whole
   * sky and throws no shadow, though the ground shaders still count a little of it as sunlight).
   */
  update(camera, strength = 1) {
    const r = this.renderer, prev = r.getRenderTarget(), sun = ENV.uSunDir.value;
    // axes across the sun's direction, the same whatever the camera does
    Z.copy(sun).normalize();
    X.set(Z.z, 0, -Z.x); if (X.lengthSq() < 1e-8) X.set(1, 0, 0); X.normalize();
    Y.crossVectors(Z, X);
    perf.begin('shadow maps');
    this.drawAircraft(sun, strength);
    this.drawStructures(camera, strength);
    perf.end();
    r.setRenderTarget(prev);
    this.frame++;
  }
}
