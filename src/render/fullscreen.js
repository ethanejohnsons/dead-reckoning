// Shared plumbing for full-screen TSL shader passes (clouds, sky LUTs, ground light, post-processing).
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';

const FS_VERTEX = /*@__PURE__*/ TSL.vec4(TSL.attribute('position', 'vec2'), 0.0, 1.0);

/**
 * Full-screen TSL UV in OpenGL/world convention: (0,0) bottom-left .. (1,1) top-right.
 * Use `TSL.screenUV` directly when sampling RenderTarget textures (which are top-left unified across WebGPU & WebGL2).
 */
export const fsUv = /*@__PURE__*/ TSL.varying(TSL.attribute('position', 'vec2').mul(0.5).add(0.5), 'vFsUv');

/**
 * A TSL full-screen NodeMaterial with depth and tone-mapping disabled.
 * `fragmentNode`: a TSL node (vec4 or outputStruct for MRT).
 * `uniforms`: optional dictionary stored on `mat.uniforms` for callers that mutate `mat.uniforms.foo.value`.
 */
export function fsMaterial(fragmentNode, uniforms = {}, opts = {}) {
  const mat = new THREE.NodeMaterial();
  mat.vertexNode = opts.vertexNode || FS_VERTEX;
  mat.fragmentNode = fragmentNode;
  mat.depthTest = false;
  mat.depthWrite = false;
  mat.fog = false;
  mat.toneMapped = false;
  mat.blending = opts.blending ?? THREE.NoBlending;
  if (opts.transparent !== undefined) mat.transparent = opts.transparent;
  if (opts.blendEquation !== undefined) mat.blendEquation = opts.blendEquation;
  if (opts.blendSrc !== undefined) mat.blendSrc = opts.blendSrc;
  if (opts.blendDst !== undefined) mat.blendDst = opts.blendDst;
  if (opts.blendSrcAlpha !== undefined) mat.blendSrcAlpha = opts.blendSrcAlpha;
  if (opts.blendDstAlpha !== undefined) mat.blendDstAlpha = opts.blendDstAlpha;
  mat.uniforms = uniforms;
  return mat;
}

/** One triangle that covers the screen; draw() runs a NodeMaterial into a target. */
export class FullscreenQuad {
  constructor() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 3, -1, -1, 3]), 2));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10);
    this.mesh = new THREE.Mesh(geo, null);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.matrixWorldAutoUpdate = false;
    this.scene = new THREE.Scene();
    this.scene.matrixAutoUpdate = false;
    this.scene.matrixWorldAutoUpdate = false;
    this.scene.add(this.mesh);
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.camera.updateMatrixWorld(true);
    this.mesh.updateMatrixWorld(true);
  }
  draw(renderer, material, target = null) {
    this.mesh.material = material;
    renderer.setRenderTarget(target);
    // Opaque NoBlending fullscreen passes overwrite every scissored/full pixel directly; disabling autoClear
    // is critical on WebGPU where loadOp='clear' ignores scissorRect and would wipe un-scissored slices.
    if (!material.transparent && material.blending === THREE.NoBlending) {
      const prev = renderer.autoClear;
      renderer.autoClear = false;
      try { renderer.render(this.scene, this.camera); } finally { renderer.autoClear = prev; }
      return;
    }
    renderer.render(this.scene, this.camera);
  }
  dispose() { this.mesh.geometry.dispose(); this.mesh.material = null; }
}

/** Color-only HDR render target for intermediate passes. */
export function hdrTarget(w, h, opts = {}) {
  return new THREE.RenderTarget(Math.max(1, w), Math.max(1, h), {
    type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, ...opts,
  });
}
