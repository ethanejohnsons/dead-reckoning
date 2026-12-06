// The night sky's fixed lights: the stars of the Yale Bright Star Catalogue as instanced billboard quads,
// and the Milky Way as a texture for the sky dome.
//
// public/data/stars.bin   The Bright Star Catalogue, 5th revised edition (Hoffleit & Warren 1991, Yale
//   University Observatory; public domain, from the Astronomical Data Center via
//   http://tdc-www.harvard.edu/catalogs/bsc5.html): 9096 stars to about magnitude 7, packed by
//   tools/bake-stars.py as 'DRS1', a uint32 count, then per star uint16 RA, int16 Dec (J2000),
//   uint8 (V + 2) * 25, uint8 (B-V + 0.5) * 100, brightest first.
// public/data/milkyway.jpg   NASA/Goddard Space Flight Center Scientific Visualization Studio, Deep Star
//   Maps 2020 (svs.gsfc.nasa.gov/4851), the Milky Way background made from Gaia DR2 (ESA/Gaia/DPAC),
//   celestial coordinates, reduced to 2048 x 1024 and stored as sqrt(linear / 0.6) by tools/bake-milkyway.py.
//
// Brightness is photometric: a star of magnitude 0 gives 2.08e-6 lux, a pixel spans uPixAngle squared
// steradians, so the radiance a star puts into its few pixels follows, and the sky's adaptation gain
// (sky.js) decides what of that the eye, or the display, sees. Nothing here knows whether it is night.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import { uVal, tslMaterial, makePointQuadGeo, billboardClip } from '../render/tsl.js';

export const STARS_CREDIT = 'Stars: Yale Bright Star Catalogue, 5th ed. (Hoffleit &amp; Warren 1991). Milky Way: NASA/Goddard Space Flight Center Scientific Visualization Studio; Gaia DR2: ESA/Gaia/DPAC';
const STAR_URL = `${import.meta.env?.BASE_URL ?? '/'}data/stars.bin`, MILKY_URL = `${import.meta.env?.BASE_URL ?? '/'}data/milkyway.jpg`;
export const STAR_LUX = 2.08e-6;            // illuminance from a star of visual magnitude 0, outside the air
const STAR_GAIN = 3;                        // stars against the rest of the night: the eye gathers a point's light better than a pixel shows it
export const MILKY_CDM2 = 0.6 * 3.2e-3;     // luminance (cd/m2) of a texel that decodes to 1: the Scutum cloud comes out near 7e-4, 20.5 mag per square arcsecond

function makeStarMaterial(uCel, uStar, uTau) {
  const aPos = TSL.attribute('aPos', 'vec3');
  const aCol = TSL.attribute('aCol', 'vec3');
  const aMag = TSL.attribute('aMag', 'float');
  const aCorner = TSL.attribute('aCorner', 'vec2');

  const d = uCel.mul(aPos);
  const y = d.y.add(uStar.z);
  const yc = TSL.max(y, 0.0);
  // Air masses on the line of sight (Rozenberg): 1 overhead, 40 at the horizon.
  const air = TSL.float(1.0).div(yc.add(TSL.exp(yc.mul(-11.0)).mul(0.025)));
  const ext = TSL.exp(uTau.negate().mul(air)).mul(TSL.smoothstep(-0.003, 0.006, y));
  const flux = uStar.x.mul(TSL.exp(aMag.mul(-0.921034)));
  // Scintillation: the low stars flicker and flash color, the high ones barely stir.
  const ph = TSL.dot(aPos, TSL.vec3(127.1, 311.7, 74.7));
  const t = uStar.y;
  const amp = TSL.min(TSL.pow(air, 1.1).mul(0.045), 0.6);
  const tw = TSL.float(1.0).add(amp.mul(
    TSL.sin(t.mul(23.0).add(ph.mul(7.0))).mul(0.6).add(TSL.sin(t.mul(37.1).add(ph.mul(11.0))).mul(0.4)),
  ));
  const chroma = TSL.vec3(1.0).add(
    amp.mul(0.5).mul(TSL.smoothstep(3.0, 12.0, air)).mul(TSL.vec3(
      TSL.sin(t.mul(29.0).add(ph.mul(3.0))),
      TSL.sin(t.mul(31.0).add(ph.mul(5.0))),
      TSL.sin(t.mul(27.0).add(ph.mul(9.0))),
    )),
  );
  // A star is a point: it lands as a small Gaussian. Bright ones spread a little wider, total light unchanged.
  const sig = uStar.w.mul(TSL.float(0.72).add(TSL.smoothstep(0.05, 12.0, flux).mul(0.45)));
  const col = aCol.mul(ext).mul(chroma).mul(flux.mul(tw).div(sig.mul(sig).mul(6.2832)));
  const sizePx = TSL.max(2.0, TSL.ceil(sig.mul(6.0)));
  // Collapse faint stars to a 0-area quad so they are culled without discarding in fragment.
  const bright = TSL.dot(col, TSL.vec3(1.0)).greaterThanEqual(2e-4);
  const drawSize = TSL.select(bright, sizePx, TSL.float(0.0));

  const vCol = TSL.varying(col, 'vStarCol');
  const vSig = TSL.varying(sig, 'vStarSig');
  const vSize = TSL.varying(sizePx, 'vStarSize');
  const vCorner = TSL.varying(aCorner, 'vStarCorner');

  const p = TSL.cameraProjectionMatrix.mul(TSL.vec4(TSL.mat3(TSL.cameraViewMatrix).mul(d).mul(1000.0), 1.0));
  const farClip = TSL.vec4(p.x, p.y, p.w, p.w);              // on the far plane: behind everything, Early-Z skips occluded stars
  const vertexNode = billboardClip(farClip, drawSize, aCorner);

  const q = vCorner.mul(vSize);
  const fragmentNode = TSL.vec4(vCol.mul(TSL.exp(TSL.dot(q, q).negate().div(vSig.mul(vSig).mul(2.0)))), 0.0);

  const mat = tslMaterial({
    vertexNode, fragmentNode,
    // Added to the sky behind, leaving the target's alpha alone.
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
    depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth, side: THREE.DoubleSide, transparent: false, fog: false,
  });
  mat.uniforms = { uCel, uStar, uTau };
  return mat;
}

/** Color of a star from its B-V index: blackbody temperature (Ballesteros 2012), then a fit to the blackbody's color, at unit luminance. */
function starColor(bv, out, o) {
  const T = 4600 * (1 / (0.92 * bv + 1.7) + 1 / (0.92 * bv + 0.62)), t = T / 100;
  let r = t <= 66 ? 1 : 1.292936 * Math.pow(t - 60, -0.1332047592);
  let g = t <= 66 ? 0.390082 * Math.log(t) - 0.631841 : 1.129891 * Math.pow(t - 60, -0.0755148492);
  let b = t >= 66 ? 1 : t <= 19 ? 0 : 0.543207 * Math.log(t - 10) - 1.196254;
  r = Math.min(Math.max(r, 0), 1) ** 2.2; g = Math.min(Math.max(g, 0), 1) ** 2.2; b = Math.min(Math.max(b, 0), 1) ** 2.2;   // the fit is for display values
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b, k = 0.75;         // the eye sees star colors weakly: keep three quarters of the saturation
  out[o] = (1 + (r / l - 1) * k); out[o + 1] = (1 + (g / l - 1) * k); out[o + 2] = (1 + (b / l - 1) * k);
}

export class Stars {
  constructor(scene) {
    this.scene = scene;
    this.uCel = uVal(new THREE.Matrix3());
    this.uStar = uVal(new THREE.Vector4(0, 0, 0, 1));
    this.uTau = uVal(new THREE.Vector3(0.05, 0.1, 0.25));
    this.material = makeStarMaterial(this.uCel, this.uStar, this.uTau);
    this.points = null;
    this.count = 0;
    this.milky = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);   // black until the image arrives
    this.milky.minFilter = this.milky.magFilter = THREE.LinearFilter;
    this.milky.needsUpdate = true;
    this.milkyReady = false;
    if (typeof fetch !== 'undefined' && typeof Image !== 'undefined') this.load();
  }

  async load() {
    new THREE.TextureLoader().load(MILKY_URL, (t) => {
      t.colorSpace = THREE.NoColorSpace; t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
      t.minFilter = t.magFilter = THREE.LinearFilter; t.generateMipmaps = false;
      this.milky.dispose(); this.milky = t; this.milkyReady = true;
      this.onMilky?.(t);
    }, undefined, () => console.warn('Milky Way map did not load'));
    try {
      const res = await fetch(STAR_URL);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = await res.arrayBuffer(), dv = new DataView(buf);
      if (buf.byteLength < 8 || dv.getUint32(0, false) !== 0x44525331) throw new Error('not a star file');
      const n = dv.getUint32(4, true);
      if (n === 0 || 8 + n * 6 > buf.byteLength) throw new Error('truncated star file');
      const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), mag = new Float32Array(n);
      for (let i = 0, o = 8; i < n; i++, o += 6) {
        const ra = (dv.getUint16(o, true) / 65536) * 2 * Math.PI, dec = (dv.getInt16(o + 2, true) / 32767) * (Math.PI / 2);
        pos[i * 3] = Math.cos(dec) * Math.cos(ra); pos[i * 3 + 1] = Math.cos(dec) * Math.sin(ra); pos[i * 3 + 2] = Math.sin(dec);
        mag[i] = dv.getUint8(o + 4) / 25 - 2;
        starColor(dv.getUint8(o + 5) / 100 - 0.5, col, i * 3);
      }
      const geo = makePointQuadGeo();
      geo.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
      geo.setAttribute('aCol', new THREE.InstancedBufferAttribute(col, 3));
      geo.setAttribute('aMag', new THREE.InstancedBufferAttribute(mag, 1));
      geo.instanceCount = n;
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
      this.points = new THREE.Mesh(geo, this.material);
      this.points.frustumCulled = false; this.points.renderOrder = 1001;       // straight after the sky dome (opaque pass, before transparents)
      this.points.visible = false;
      this.count = n; this.mag = mag;
      this.scene.add(this.points);
    } catch (e) { console.warn('Star catalog did not load:', e.message); }
  }

  /**
   * m: equatorial-to-world rotation (9 numbers, row-major). perLuxSr: engine radiance per lux per
   * steradian (that is, per cd/m2), adaptation gain and cloud dimming included. tau: the air's optical
   * depth straight up, per channel. sinDip: sine of the horizon's dip. pixelRatio: device pixels per CSS pixel.
   */
  update(m, perLuxSr, tau, sinDip, time, pixelRatio) {
    if (!this.points) return;
    const pix = ENV.uPixAngle.value;
    const flux0 = (STAR_GAIN * perLuxSr * STAR_LUX) / (pix * pix);
    // Sirius (magnitude -1.46) is 3.8 times a magnitude-0 star: if even it would not show, skip the draw.
    this.points.visible = flux0 * 3.8 > 2e-3;
    if (!this.points.visible) return;
    this.uCel.value.set(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]);
    this.uStar.value.set(flux0, time % 1000, sinDip, pixelRatio);
    this.uTau.value.set(tau[0], tau[1], tau[2]);
  }
}
