// Shared TSL (Three Shading Language) helpers for WebGPURenderer + WebGL2 fallback.
// Every uniform/texture helper preserves the `.value` API so existing JS code works unchanged
// while TSL shaders reference the nodes directly and compile to both WGSL and GLSL.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';

const mk2D = (rgba) => {
  const t = new THREE.DataTexture(new Uint8Array(rgba), 1, 1, THREE.RGBAFormat);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
};

export const DUMMY_2D = mk2D([0, 0, 0, 0]);
export const DUMMY_2D_WHITE = mk2D([255, 255, 255, 255]);

export const DUMMY_ARRAY = (() => {
  const t = new THREE.DataArrayTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, 1);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
})();

export const DUMMY_3D = (() => {
  const t = new THREE.Data3DTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, 1);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
})();

export const DUMMY_DEPTH = (() => {
  const t = new THREE.DepthTexture(1, 1);
  t.minFilter = t.magFilter = THREE.NearestFilter;
  return t;
})();

export const DUMMY_SHADOW = (() => {
  const t = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType);
  t.format = THREE.DepthFormat;
  t.minFilter = t.magFilter = THREE.NearestFilter;
  return t;
})();

/** Scalar / vector / color / matrix uniform node (already exposes `.value`). */
export const uVal = (v) => TSL.uniform(v);

/** Shared per-render-pass uniform node (`@group(0)`), uploaded once per pass instead of once per mesh. */
export const uSharedVal = (v) => TSL.uniform(v).setGroup(TSL.renderGroup);

/** Array uniform node (access JS element array via `.array`; `.value` is reserved internally by BufferNode for GPU upload). */
export const uArr = (arr, elementType = null) => TSL.uniformArray(arr, elementType);

/** Shared per-render-pass array uniform node (`@group(0)`), avoiding per-mesh GPUBuffer cloning & writeBuffer storms. */
export const uSharedArr = (arr, elementType = null) => TSL.uniformArray(arr, elementType).setGroup(TSL.renderGroup);

/** 2D (or array/depth/shadow) TextureNode that safely substitutes a 1x1 fallback whenever `.value` is null. */
export function uTex(tex = null, fallback = DUMMY_2D) {
  let cur = tex || fallback;
  const node = TSL.uniformTexture(cur);
  Object.defineProperty(node, 'value', {
    get() { return cur; },
    set(v) { cur = v || fallback; },
    enumerable: true, configurable: true,
  });
  return node;
}

export const uTexArray = (tex = null) => uTex(tex, DUMMY_ARRAY);
export const uTexDepth = (tex = null) => uTex(tex, DUMMY_DEPTH);
export const uTexShadow = (tex = null) => uTex(tex, DUMMY_SHADOW);
export const uSharedTex = uTex;
export const uSharedTexArray = uTexArray;
export const uSharedTexShadow = uTexShadow;

/** 3D TextureNode with `.value` null-guard fallback to DUMMY_3D. */
export function uTex3D(tex = null) {
  let cur = tex || DUMMY_3D;
  const node = TSL.texture3D(cur);
  node.mergeable = false;
  Object.defineProperty(node, 'value', {
    get() { return cur; },
    set(v) { cur = v || DUMMY_3D; },
    enumerable: true, configurable: true,
  });
  return node;
}

/**
 * Create a NodeMaterial with standard Three.js material options + TSL nodes.
 * Defaults `toneMapped: false` and `fog: false` to match custom ShaderMaterial behavior.
 */
export function tslMaterial(opts = {}) {
  const mat = new THREE.NodeMaterial();
  mat.fog = false;
  mat.toneMapped = false;
  Object.assign(mat, opts);
  return mat;
}

/**
 * Convert top-left screenUV (0..1, y=0 top, y=1 bottom — TSL WebGPU/WebGL2 unified)
 * to clip/NDC coordinates (-1..1, y=+1 top, y=-1 bottom).
 */
export const screenToNdc = (uv) => TSL.vec2(uv.x.mul(2.0).sub(1.0), uv.y.oneMinus().mul(2.0).sub(1.0));

/** Convert clip/NDC (-1..1, y=+1 top) back to top-left screenUV (0..1, y=0 top). */
export const ndcToScreen = (ndc) => TSL.vec2(ndc.x.mul(0.5).add(0.5), ndc.y.mul(-0.5).add(0.5));

/**
 * Unit instanced billboard quad geometry for variable-size point sprites on WebGPU
 * (where point-list primitives are fixed to 1px). Provides `aCorner` in [-0.5, 0.5]^2.
 */
export function makePointQuadGeo() {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -0.5, -0.5, 0,
     0.5, -0.5, 0,
     0.5,  0.5, 0,
    -0.5,  0.5, 0,
  ]), 3));
  g.setAttribute('aCorner', new THREE.BufferAttribute(new Float32Array([
    -0.5, -0.5,
     0.5, -0.5,
     0.5,  0.5,
    -0.5,  0.5,
  ]), 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}

/**
 * Expand a clip-space point `clip` into a screen-space quad of `sizePx` physical pixels.
 * `corner` is in [-0.5, 0.5]^2 (so `pointCoord = corner + 0.5`). If `sizePx <= 0`, collapses to a degenerate point.
 */
export const billboardClip = (clip, sizePx, corner) => {
  const off = corner.mul(sizePx).div(TSL.screenSize).mul(clip.w).mul(2.0);
  return TSL.vec4(clip.xy.add(off), clip.z, clip.w);
};

/** True when running on the native WebGPU backend (vs WebGL2 fallback). */
export const isWebGPU = (renderer) => !!renderer?.backend?.isWebGPUBackend;

/** Guard against NaN/Inf/huge HDR values without `Discard()` so hardware Early-Z stays enabled. */
export const finiteVec3 = (c, limit = 1e4) => {
  const s = c.x.add(c.y).add(c.z);
  const ok = s.greaterThanEqual(-limit).and(s.lessThan(limit));
  return TSL.select(ok, c, TSL.vec3(0.0));
};

export const finiteVec4 = (c, limit = 1e4) => {
  const s = c.x.add(c.y).add(c.z).add(c.w);
  const ok = s.greaterThanEqual(-limit).and(s.lessThan(limit));
  return TSL.select(ok, c, TSL.vec4(0.0));
};

/** Offline dual-backend (WGSL + GLSL) compile check for unit tests & verification. */
export function compileMaterialCheck(material, objectOrGeo, { count = 1, camera = null } = {}) {
  const obj = objectOrGeo?.isObject3D ? objectOrGeo : new THREE.Mesh(objectOrGeo || new THREE.PlaneGeometry(1, 1), material);
  if (obj.material !== material) obj.material = material;
  const cam = camera || new THREE.PerspectiveCamera();
  const mkMock = (webgpu) => ({
    getRenderTarget: () => (count > 1 ? { count, depthBuffer: false, textures: Array.from({ length: count }, () => new THREE.Texture()) } : null),
    getMRT: () => null,
    toneMapping: THREE.NoToneMapping,
    outputColorSpace: THREE.SRGBColorSpace,
    depth: true,
    debug: { diagnostics: {} },
    contextNode: TSL.context({}),
    hasCompatibility: () => false,
    hasFeature: () => true,
    shadowMap: { enabled: false, type: THREE.PCFShadowMap },
    coordinateSystem: webgpu ? THREE.WebGPUCoordinateSystem : THREE.WebGLCoordinateSystem,
    backend: {
      isWebGPUBackend: webgpu,
      isWebGLBackend: !webgpu,
      compatibilityMode: false,
      hasFeature: () => true,
      getMaxAnisotropy: () => 16,
      utils: { getTextureFormatGPU: () => 'rgba8unorm', getTextureSampleData: () => 'float' },
    },
    library: new THREE.StandardNodeLibrary(),
    getCacheKey: () => 0,
    isWebGPURenderer: true,
    _nodes: { modelViewMatrix: null },
    getDrawingBufferSize: (v) => v.set(1920, 1080),
  });
  const wgsl = new THREE.WGSLNodeBuilder(obj, mkMock(true));
  wgsl.camera = cam;
  wgsl.build();
  const glsl = new THREE.GLSLNodeBuilder(obj, mkMock(false));
  glsl.camera = cam;
  glsl.build();
  return { wgslVert: wgsl.vertexShader, wgslFrag: wgsl.fragmentShader, glslVert: glsl.vertexShader, glslFrag: glsl.fragmentShader };
}
