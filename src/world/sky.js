// Sky dome, sun, moon, stars, time of day and the scene lights.
//
// The sky's color comes from the lookup-table atmosphere (atmosphere.js, skylut.js). A small copy of
// it is read back each frame or two, and from that copy come the ambient light (spherical harmonics),
// the haze and horizon colors, the image-based lighting on the aircraft and the exposure: everything
// is lit by the sky you can see.
//
// Units. Light is kept in the engine's daylight units all the way to starlight: uSunCol is irradiance / pi
// (what a white card facing the light shows), about 1.4 for the midday sun. A full moon is 2.5 millionths
// of that and starlight a thousandth of the moon. What makes night visible is `gain`, the eye opening:
// one number, set from the brightness of the clear sky, that multiplies every natural light alike (sun,
// moon, sky, stars), so their proportions hold. sky.exposure (1 to 3.8) is the part of the adaptation
// left to the post-processing, as before.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import { REGION } from './geo.js';
import { clamp, smoothstep } from '../core/noise.js';
import { uVal, uTex, tslMaterial } from '../render/tsl.js';
import {
  skyRadianceTSL, air, horizonDip, opticalDepth, lightTransmittance, setProbe, setSkyMix, skyRadiance, skyMeans,
  fitSkyIrradiance, skyIrradiance,
} from './atmosphere.js';
import { SkyLUT, AP_NEAR } from './skylut.js';
import { skyAt, makeSky, sunTimes, MARCH_EQUINOX } from './celestial.js';
import { Stars, MILKY_CDM2 } from './stars.js';

// ---- calibration
const S0 = 1.56;                 // sunlight above the air, as irradiance / pi in engine units (sets the midday sun to its old level)
const SUN_LUX = 133000;          // the same in lux
const K_LUM = (S0 * Math.PI) / SUN_LUX;       // engine radiance per cd/m2
const SKY_GAIN = 1.5;            // sky tables against the sun: 1 is what the model gives, the old sky was nearer 2.3; at 1.5 the zenith is about 4000 cd/m2
const AMB_SCALE = 0.87, AMB_GRAY = 0.0;       // sky light on surfaces against the sky's own irradiance (set so midday ambient is the old ambient), and how far it is grayed (not at all)
const M_REF = 0.242, DOWN_REF = 1.05;         // the clear sky at 13:00 on the equinox: its mean luminance, and the light on level ground / pi (the adaptation's references)
const OVC_K = 0.455;             // overcast sky radiance against the light falling on level ground under a clear sky (/ pi)
const GLOW_CDM2 = 2.2e-4;        // airglow, zodiacal light and unresolved stars at the zenith on a moonless night (about 21.9 mag per square arcsecond)
const GLOW_TINT = [0.62, 0.85, 1.12];         // (as the dark-adapted eye has it: blue-gray, not the airglow's green)
const MOON_TINT = [1.06, 1.0, 0.9];           // moonlight is sunlight off gray-brown rock
const MOON_CDM2 = 4700;          // mean luminance of the full moon's disk
const MILKY_GAIN = 2.5;          // the Milky Way against the rest of the night: shown as a long exposure shows it
const MOON_RADIUS = 0.0090;      // radians: drawn twice life size, like the sun's disk
const DISK_CAP = 1.5;            // brightest the moon's disk is shown, as a display value before tone mapping

// Display brightness against the light there is (both log10, relative to the clear midday sky). Down to a
// tenth of midday the picture follows the light with the old exposure law; below that it is held up, more
// and more, the way the eye adapts, until under starlight alone the eye has no more to give.
const ADAPT = [[-1, -0.45], [-2, -0.57], [-3.5, -0.67], [-5.6, -0.84], [-6.1, -1.02], [-6.7, -1.3], [-7.2, -1.42], [-8.2, -2.4]];
function displayLevel(x) {
  const A = ADAPT, n = A.length;
  if (x >= 0) return x;                      // brighter than the reference: nothing to add
  if (x >= A[0][0]) return 0.45 * x;         // the exposure's own range
  if (x <= A[n - 1][0]) return A[n - 1][1] + (x - A[n - 1][0]);
  let i = 0; while (x < A[i + 1][0]) i++;
  // Monotone cubic through the knots (Fritsch-Carlson tangents, clamped), so there is no step in slope.
  const slope = (k) => (A[k + 1][1] - A[k][1]) / (A[k + 1][0] - A[k][0]);
  const tan = (k) => (k === 0 ? 0.45 : k === n - 1 ? 1 : (() => { const a = slope(k - 1), b = slope(k); return (2 * a * b) / (a + b); })());
  const h = A[i + 1][0] - A[i][0], t = (x - A[i][0]) / h, t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * A[i][1] + (t3 - 2 * t2 + t) * h * tan(i) + (-2 * t3 + 3 * t2) * A[i + 1][1] + (t3 - t2) * h * tan(i + 1);
}
const baseExposure = (m) => clamp(Math.pow(1 / Math.max(m, 1e-12), 0.55), 1, 3.8);
/** The eye's gain for a sky of mean luminance m (relative to midday): what the exposure cannot give. */
const adaptGain = (m) => Math.pow(10, displayLevel(Math.log10(Math.max(m, 1e-12)))) / (Math.max(m, 1e-12) * baseExposure(m));

const blob = (q, x, y, r) => {
  const d = q.sub(TSL.vec2(x, y)).div(r);
  return TSL.float(1.0).sub(TSL.smoothstep(0.1, 1.3, TSL.dot(d, d)));
};

// The near side's seas, north up: enough for a disk a dozen pixels across.
const moonAlbedoTSL = TSL.Fn(([qIn]) => {
  const q = qIn.add(TSL.vec2(
    TSL.sin(qIn.y.mul(9.0).add(1.3)).add(TSL.sin(qIn.y.mul(17.0))),
    TSL.sin(qIn.x.mul(8.0).add(0.7)).add(TSL.sin(qIn.x.mul(19.0).add(2.0))),
  ).mul(0.05));
  const m = blob(q, -0.25, 0.50, 0.33).add(blob(q, 0.27, 0.45, 0.20)).add(blob(q, 0.45, 0.14, 0.23))
    .add(blob(q, 0.78, 0.28, 0.12)).add(blob(q, 0.73, -0.08, 0.15)).add(blob(q, 0.52, -0.28, 0.10))
    .add(blob(q, -0.62, 0.22, 0.36)).add(blob(q, -0.58, -0.40, 0.11)).add(blob(q, -0.22, -0.38, 0.22))
    .add(blob(q, 0.04, 0.20, 0.09)).add(blob(q, 0.0, 0.84, 0.13).mul(0.6)).add(blob(q, -0.32, 0.86, 0.12).mul(0.6));
  const rays = blob(q, -0.10, -0.68, 0.07).add(blob(q, -0.33, 0.16, 0.05).mul(0.5)).add(blob(q, -0.62, 0.40, 0.04).mul(0.4));
  return TSL.float(1.14).sub(TSL.smoothstep(0.25, 0.95, m).mul(0.5)).add(rays.mul(0.3));
});

function makeSkyMaterial(u) {
  const vDir = TSL.varying(TSL.positionLocal, 'vSkyDir');
  const p = TSL.cameraProjectionMatrix.mul(TSL.vec4(TSL.mat3(TSL.cameraViewMatrix).mul(TSL.positionLocal).mul(1000.0), 1.0));
  const vertexNode = TSL.vec4(p.x, p.y, p.w, p.w);

  const fragmentNode = TSL.Fn(() => {
    const d = TSL.normalize(vDir);
    const col = skyRadianceTSL(d).toVar();
    // What lies beyond the air is dimmed and reddened by the air in front of it.
    const yh = d.y.add(ENV.uAtmSky.x);
    const yc = TSL.max(yh, 0.0);
    const ext = TSL.exp(u.uTau.negate().div(yc.add(TSL.exp(yc.mul(-11.0)).mul(0.025)))).mul(TSL.smoothstep(-0.002, 0.004, yh));
    TSL.If(u.uMilky.y.greaterThan(0.0).and(yh.greaterThan(0.0)), () => {
      const e = u.uToEq.mul(d);
      const muv = TSL.vec2(
        TSL.float(0.5).sub(TSL.atan(e.y, e.x.add(1.0e-6)).mul(0.15915494)),
        TSL.float(0.5).add(TSL.asin(TSL.clamp(e.z, -1.0, 1.0)).mul(0.31830989)),
      );
      const m = u.tMilky.sample(muv).level(0).rgb;
      col.addAssign(m.mul(m).mul(u.uMilky).mul(ext));
    });
    const s = TSL.dot(d, u.uSunPos);
    const sPos = TSL.max(s, 0.0);
    // Sun disk, kept very bright so the lens and bloom respond to it. Its aureole is in the sky table already.
    const disk = TSL.smoothstep(0.99996, 0.999985, s);
    col.addAssign(
      u.uSunDisk.mul(disk.mul(60.0).add(TSL.pow(sPos, 2500.0).mul(3.0)).add(TSL.pow(sPos, 180.0).mul(0.12)))
        .mul(TSL.float(1.0).sub(u.uEnvPass.mul(0.9))),
    );
    const mc = TSL.dot(d, u.uMoonPos);
    TSL.If(mc.greaterThan(u.uMoonR.x), () => {
      const off = d.sub(u.uMoonPos.mul(mc));
      const q = TSL.vec2(TSL.dot(off, u.uMoonRight), TSL.dot(off, u.uMoonUp)).div(u.uMoonR.y);
      const r2 = TSL.dot(q, q);
      const z = TSL.sqrt(TSL.max(TSL.float(1.0).sub(r2), 0.0));
      const n = u.uMoonRight.mul(q.x).add(u.uMoonUp.mul(q.y)).sub(u.uMoonPos.mul(z));
      const mu0 = TSL.dot(n, u.uSunPos);
      const mu0p = TSL.max(mu0, 0.0);
      // Lunar soil is no matt ball: it is as bright at the limb as at the center (Lommel-Seeliger), so the full moon is a flat disk.
      const lit = TSL.smoothstep(-0.02, 0.08, mu0).mul(2.0).mul(mu0p).div(mu0p.add(z).add(0.02));
      const edge = TSL.float(1.0).sub(TSL.smoothstep(0.80, 1.0, r2.mul(r2)));
      col.addAssign(moonAlbedoTSL(q).mul(u.uMoonLit.mul(TSL.min(lit, 1.3)).add(u.uMoonEarth)).mul(ext).mul(edge));
    });
    const mcPos = TSL.max(mc, 0.0);
    col.addAssign(
      u.uMoonLit.mul(TSL.pow(mcPos, 3000.0).mul(0.10).add(TSL.pow(mcPos, 300.0).mul(0.006)))
        .mul(ext).mul(TSL.float(1.0).sub(u.uEnvPass.mul(0.8))),
    );
    // For reflections, the lower hemisphere is ground, not sky.
    col.assign(TSL.mix(col, u.uGround, u.uEnvPass.mul(TSL.smoothstep(-0.12, 0.02, d.y).oneMinus())));
    return TSL.vec4(col, 1.0);
  })();

  const mat = tslMaterial({
    vertexNode, fragmentNode,
    side: THREE.BackSide, depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth,
  });
  mat.uniforms = u;
  return mat;
}

const tmp = new THREE.Color(), tmp2 = new THREE.Color(), acc = new THREE.Color(), v3 = new THREE.Vector3();
const lum = (c) => c.r * 0.25 + c.g * 0.6 + c.b * 0.15;
const means = { mean: [0, 0, 0], down: [0, 0, 0] }, tau = [0, 0, 0];

export class Sky {
  constructor(scene, renderer) {
    this.scene = scene; this.renderer = renderer;
    this.lut = new SkyLUT(renderer);
    this.stars = new Stars(scene);
    ENV.tAtmSky.value = this.lut.sky.texture; ENV.tAtmAP.value = this.lut.ap.texture;

    const C = () => uVal(new THREE.Color(0, 0, 0)), V = () => uVal(new THREE.Vector3(0, 1, 0));
    this.uSunDisk = C(); this.uGround = uVal(new THREE.Color(0.05, 0.06, 0.04)); this.uSunPos = V();
    this.uMoonPos = V(); this.uMoonRight = V(); this.uMoonUp = V(); this.uMoonLit = C(); this.uMoonEarth = C(); this.uMilky = C();
    this.uTau = uVal(new THREE.Vector3());
    this.uMoonR = uVal(new THREE.Vector2(Math.cos(MOON_RADIUS), Math.sin(MOON_RADIUS)));
    this.uToEq = uVal(new THREE.Matrix3());
    this.tMilky = uTex(this.stars.milky);
    this.stars.onMilky = (t) => { this.tMilky.value = t; };
    this.uEnvPass = uVal(0);
    const uniforms = {
      uSunDisk: this.uSunDisk, uGround: this.uGround, uEnvPass: this.uEnvPass, uSunPos: this.uSunPos,
      uMoonPos: this.uMoonPos, uMoonRight: this.uMoonRight, uMoonUp: this.uMoonUp, uMoonLit: this.uMoonLit, uMoonEarth: this.uMoonEarth,
      uMoonR: this.uMoonR, uMilky: this.uMilky, uTau: this.uTau, uToEq: this.uToEq, tMilky: this.tMilky,
    };
    this.mesh = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 5), makeSkyMaterial(uniforms));
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 1000;
    scene.add(this.mesh);

    this.sun = new THREE.DirectionalLight(0xffffff, 1);
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 0.3);
    scene.add(this.sun, this.sun.target, this.hemi);
    this.fog = new THREE.FogExp2(0xffffff, 0.00004);
    scene.fog = this.fog;

    // Image-based lighting: a small cube map of the sky, refreshed as the light changes.
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envScene = new THREE.Scene();
    this.envMesh = new THREE.Mesh(this.mesh.geometry, this.mesh.material);
    this.envMesh.frustumCulled = false;
    this.envScene.add(this.envMesh);
    this.envRT = null; this.envKey = ''; this.envT = 0;

    this.trueSun = new THREE.Vector3(0, 1, 0); this.skySun = new THREE.Vector3(0, 1, 0); this.moonDir = new THREE.Vector3(0, 1, 0);
    this.elev = 45;             // the sun's elevation, degrees
    this.moonElev = 0;
    this.exposure = 1;          // eye adaptation: the composite brightens the image as the light goes
    this.gain = 1;              // the rest of the adaptation, inside the light itself (see the note on units above)
    this.logM = 0;              // adapted light level, log10 against the clear midday sky
    /** Day of the year (1..365). The default is the March equinox: sunrise at 06:00, sunset at 18:00. */
    this.day = MARCH_EQUINOX;
    /** The moon's phase at noon: 0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter. The default is a waxing gibbous moon, up from mid-afternoon until the small hours. */
    this.moonPhase = 0.375;
    this.cel = makeSky();
    this.sunPhys = new THREE.Color(); this.moonPhys = new THREE.Color(); this.sunEng = new THREE.Color(); this.moonEng = new THREE.Color();
    this.bakedGain = 1; this.frame = 0; this.last = null; this.airKey = '';
    this.lightIsMoon = false;
    this._snapNext = false;
    this._lutAlt = -1; this._lutMurk = -1; this._lutShade = -1;
    this._shValid = false; this._shMurk = -1; this._shShade = -1; this._shGain = 1;
  }

  setQuality(q) {
    if (!this.lut.setQuality(q)) return;
    ENV.tAtmSky.value = this.lut.sky.texture; ENV.tAtmAP.value = this.lut.ap.texture;
    this.last = null;                         // redraw everything on the next update
  }
  /** Sunrise and sunset (local solar hours) for the date and the region's latitude. */
  sunTimes() { return sunTimes(REGION.lat0, this.day); }

  /**
   * hour: local solar time 0..24. wx: {overcast 0..1, shade 0..1 on the aircraft, visibility m, precip 0..1}.
   * haze: clear-air visibility of the air mass (m). focus: point the sun light follows (its height is the
   * height the atmosphere is seen from). opt.humidity 0..1 swells the haze particles (a whiter, more forward-scattering haze).
   */
  update(hour, wx, haze, focus, dt, opt) {
    const lut = this.lut, u = lut.u, cel = skyAt(REGION.lat0, this.day, hour, this.moonPhase, this.cel);
    this.trueSun.set(cel.sun[0], cel.sun[1], cel.sun[2]); this.moonDir.set(cel.moon[0], cel.moon[1], cel.moon[2]);
    const el = Math.asin(clamp(cel.sun[1], -1, 1)), e = (el * 180) / Math.PI, elM = Math.asin(clamp(cel.moon[1], -1, 1));
    this.elev = e; this.moonElev = (elM * 180) / Math.PI;
    const altKm = Math.max(focus.y, 0) / 1000, sdip = horizonDip(altKm);

    // ---- weather
    const night = 1 - smoothstep(-14, -5, e);
    const ov = clamp(wx.overcast, 0, 1), dim = 1 - 0.45 * wx.precip, shade = clamp(wx.shade, 0, 1);
    const visMurk = smoothstep(9000, 1500, wx.visibility);
    const murk = Math.max(ov * 0.88, wx.precip * 0.8, visMurk);
    // Under a deck the far horizon stays lighter and keeps the sky's color (the red band at dusk); rain and fog close it.
    const slot = murk > 0.01 ? 0.8 * clamp((ov * 0.88) / murk, 0, 1) * (1 - clamp(Math.max(wx.precip * 1.5, visMurk), 0, 1)) : 0;
    const sigma = 1.3 / Math.max(wx.visibility, 250), hazeH = 1900 + 2200 * smoothstep(20000, 60000, wx.visibility);
    ENV.uHaze.value.set(sigma, hazeH, 1.0, 0);
    // The air mass: murkier air scatters more, and holds its haze lower.
    const hz = clamp(haze, 3000, 400000), hum = clamp(opt?.humidity ?? 0.4, 0, 1);
    air.ext = 1300 / hz; air.H = (1900 + 2200 * smoothstep(20000, 60000, hz)) / 1000; air.g = 0.76 + 0.1 * hum; air.albedo = 0.9 + 0.06 * hum;
    const airKey = `${Math.round(Math.log(air.ext) * 60)}|${Math.round(air.H * 40)}|${Math.round(air.g * 100)}`;

    // ---- the lights as they are, before the eye adapts
    lightTransmittance(altKm, el, this.sunPhys).multiplyScalar(S0);
    lightTransmittance(altKm, elM, this.moonPhys).multiplyScalar((S0 * cel.moonLux) / SUN_LUX);
    // In the dark the eye's rods take over and the world turns blue-gray (the Purkinje shift): moonlight is drawn the way it is seen.
    const rods = smoothstep(1.5, 4, Math.log10(this.gain));
    const mt = [MOON_TINT[0] * (1 - 0.2 * rods), MOON_TINT[1] * (1 - 0.03 * rods), MOON_TINT[2] * (1 + 0.28 * rods)];
    this.moonPhys.r *= mt[0]; this.moonPhys.g *= mt[1]; this.moonPhys.b *= mt[2];
    const sunSky = e > -19, moonSky = this.moonElev > -4 && e < 2 && cel.moonLux > 1e-4;

    // ---- a cut (a new flight, a new time of day, a new place): everything is redrawn now and the probe readback
    // resolves asynchronously on the next frame, snapping adaptation cleanly without stalling the GPU.
    const L = this.last, rawDh = L ? Math.abs(hour - L.hour) : 99, dh = L ? Math.min(rawDh, 24 - rawDh) : 99;
    const jump = !L || dt === 0 || dh > 0.25 || Math.abs(altKm - L.alt) > 0.4
      || L.phase !== this.moonPhase || L.day !== this.day || L.lat !== REGION.lat0;
    const scrub = !jump && dh > 0.004;
    if (L) { L.hour = hour; L.alt = altKm; L.phase = this.moonPhase; L.day = this.day; L.lat = REGION.lat0; }
    else this.last = { hour, alt: altKm, phase: this.moonPhase, day: this.day, lat: REGION.lat0 };

    const setTables = (g) => {
      u.uAer.value.set(air.ext, air.H, air.albedo, air.g);
      u.uSun.value.copy(this.trueSun); u.uMoon.value.copy(this.moonDir);
      const eS = sunSky ? Math.PI * S0 * SKY_GAIN * g : 0, eM = moonSky ? (Math.PI * S0 * SKY_GAIN * g * cel.moonLux) / SUN_LUX : 0;
      u.uSunE.value.set(eS, eS, eS); u.uMoonE.value.set(eM * mt[0], eM * mt[1], eM * mt[2]);
      const gl = K_LUM * GLOW_CDM2 * g;
      u.uGlow.value.set(gl * GLOW_TINT[0], gl * GLOW_TINT[1], gl * GLOW_TINT[2]);
      u.uCam.value.set(6360 + Math.max(altKm, 0.002), sdip, 0, 0);
      // Haze thicker than the air mass's own is fog, rain or cloud: it glows gray instead of scattering sunlight.
      const share = clamp(1 - (2 * air.ext) / (sigma * 1000), 0, 1);
      u.uLoc.value.set(sigma * 1000, hazeH / 1000, share, murk);
      u.uApP.value.w = 1 - 0.85 * shade;
      const oc = ENV.uSkyOvc.value, ok = g / this.gain;
      u.uOvc.value.set(oc.r * ok, oc.g * ok, oc.b * ok);
    };
    // The light there is, read from the probe: sets the gain, the overcast's color and how the tables are mixed.
    const meter = (snap) => {
      skyMeans(means);
      const sinS = Math.max(cel.sun[1], 0), sinM = Math.max(cel.moon[1], 0);
      const down = (means.down[0] + this.sunPhys.r * sinS + this.moonPhys.r * sinM) * 0.25 + (means.down[1] + this.sunPhys.g * sinS + this.moonPhys.g * sinM) * 0.6
        + (means.down[2] + this.sunPhys.b * sinS + this.moonPhys.b * sinM) * 0.15;
      // The light there is to see by: the sky's brightness and the light on the ground, taken together.
      const m = Math.sqrt(((means.mean[0] * 0.25 + means.mean[1] * 0.6 + means.mean[2] * 0.15) / M_REF) * (down / DOWN_REF)) * (1 - 0.45 * murk) * (1 - 0.55 * shade);
      const target = Math.log10(Math.max(m, 1e-12));
      this.logM = snap ? target : this.logM + (target - this.logM) * Math.min(1, dt * 0.8);
      this.gain = adaptGain(Math.pow(10, this.logM));
      this.m = m;
      // Overcast: gray, as bright as the light a clear sky would put on level ground allows.
      this.down = down;
      ENV.uSkyOvc.value.setRGB(0.50, 0.53, 0.57).multiplyScalar(OVC_K * down * this.gain * dim * (0.55 + 0.45 * (1 - wx.precip)) / 0.53);
      setSkyMix(this.gain, murk, slot, ENV.uSkyOvc.value);
    };

    let gotProbe = false;
    if (airKey !== this.airKey || jump) { this.airKey = airKey; u.uAer.value.set(air.ext, air.H, air.albedo, air.g); lut.renderAir(); }
    if (jump) {
      setTables(this.gain); lut.renderSky();
      lut.renderProbe({ gain: this.gain }, true);
      setProbe(lut.data, lut.meta.gain);
      meter(true);
      setTables(this.gain); lut.renderSky(); lut.renderAP();
      this.bakedGain = this.gain;
      this._lutAlt = altKm; this._lutMurk = murk; this._lutShade = shade;
      this._snapNext = true; gotProbe = true;
    } else if (scrub) {
      if (lut.poll()) { setProbe(lut.data, lut.meta.gain); gotProbe = true; }
      meter(true);
      setTables(this.gain); lut.renderSky(); lut.renderProbe({ gain: this.gain }, false); lut.renderAP();
      this.bakedGain = this.gain;
      this._lutAlt = altKm; this._lutMurk = murk; this._lutShade = shade;
    } else {
      const got = lut.poll();
      if (got) { setProbe(lut.data, lut.meta.gain); gotProbe = true; }
      if (got && this._snapNext) {
        this._snapNext = false;
        meter(true);
        this.exposure = baseExposure(this.m);
        setTables(this.gain); lut.renderSky(); lut.renderProbe({ gain: this.gain }, false); lut.renderAP();
        this.bakedGain = this.gain;
        this._lutAlt = altKm; this._lutMurk = murk; this._lutShade = shade;
      } else {
        meter(false);
        // The sun moves a quarter of a degree a minute: refresh sky & AP LUTs at ~10 Hz (staggered), or
        // immediately on noticeable altitude/weather shifts, cutting steady-state atmospheric raymarch submits 3x.
        const f = this.frame++;
        const shifted = Math.abs(altKm - this._lutAlt) > 0.08 || Math.abs(murk - this._lutMurk) > 0.05 || Math.abs(shade - this._lutShade) > 0.06;
        if (shifted || f % 6 === 0) {
          setTables(this.gain); lut.renderSky();
          if (f % 12 === 0) lut.renderProbe({ gain: this.gain }, false);
          this.bakedGain = this.gain;
          this._lutAlt = altKm; this._lutMurk = murk; this._lutShade = shade;
        }
        if (shifted || f % 6 === 3) {
          setTables(this.bakedGain); lut.renderAP();
        }
      }
    }
    const g = this.gain;
    ENV.uSkyP.value.set(air.g, g / this.bakedGain, murk, night);
    ENV.uAtmSky.value.set(sdip, slot, 0, 0);
    const ap = lut.size.ap;
    ENV.uAtmAP.value.set(ap[2], Math.log(AP_NEAR), 1 / Math.log(lut.apRatio), 0.5 / ap[1]);

    // ---- sun or moon as the scene's light: whichever is the stronger.
    this.sunEng.copy(this.sunPhys).multiplyScalar(g); this.moonEng.copy(this.moonPhys).multiplyScalar(g);
    const moonLight = lum(this.moonEng) > lum(this.sunEng);
    this.lightIsMoon = moonLight;
    const sc = ENV.uSunCol.value.copy(moonLight ? this.moonEng : this.sunEng), dir = moonLight ? this.moonDir : this.trueSun;
    const scl = lum(sc);
    sc.lerp(tmp2.setRGB(scl, scl, scl), 0.2);        // (a fifth of the way to gray, as the old light was: the post-processing's white balance leans on this color)
    ENV.uSunDir.value.copy(dir);
    if (ENV.uSunDir.value.y < 0.035) { ENV.uSunDir.value.y = 0.035; ENV.uSunDir.value.normalize(); }
    this.skySun.copy(ENV.uSunDir.value);
    ENV.uSkySun.value.copy(dir);
    ENV.uNight.value = night;

    // ---- ambient light from the sky dome itself: recompute SH + horizon color when probe or mix changes (or every 4th frame).
    const needSH = gotProbe || jump || scrub || !this._shValid || (this.frame & 3) === 0
      || Math.abs(murk - this._shMurk) > 0.015 || Math.abs(shade - this._shShade) > 0.015 || Math.abs(g / (this._shGain || 1) - 1) > 0.015;
    if (needSH) {
      this._shValid = true; this._shMurk = murk; this._shShade = shade; this._shGain = g;
      fitSkyIrradiance(tmp.setRGB(0, 0, 0), AMB_SCALE, AMB_GRAY);
      skyIrradiance(0, 1, 0, acc);
      // Ground bounce: a little of the sunlight and skylight coming back up off the land.
      tmp.copy(acc).multiplyScalar(0.3).add(tmp2.copy(sc).multiplyScalar(0.066 * Math.max(dir.y, 0) * (1 - 0.8 * shade)));
      fitSkyIrradiance(tmp.multiplyScalar(1 / AMB_SCALE), AMB_SCALE, AMB_GRAY, true);
      skyIrradiance(0, 1, 0, ENV.uAmbSky.value);
      skyIrradiance(0, -1, 0, ENV.uAmbGround.value);
      ENV.uZenith.value.copy(skyRadiance(0, 1, 0, tmp));
      // Horizon color for haze: average around the compass, leaving out the bright patch under the sun.
      acc.setRGB(0, 0, 0);
      let brightest = -1; tmp2.setRGB(0, 0, 0);
      for (let k = 0; k < 6; k++) {
        const a = k * 1.0472 + 0.3; skyRadiance(Math.cos(a), 0.05, Math.sin(a), tmp); acc.add(tmp);
        const l = tmp.r + tmp.g + tmp.b; if (l > brightest) { brightest = l; tmp2.copy(tmp); }
      }
      ENV.uFogCol.value.copy(acc).sub(tmp2).multiplyScalar(0.2);
      ENV.uHorizon.value.copy(ENV.uFogCol.value);
    }
    this.uGround.value.setRGB(0.07, 0.08, 0.05).multiply(tmp.copy(sc).multiplyScalar(0.7 * Math.max(dir.y, 0.1) * (1 - 0.8 * shade)).add(ENV.uAmbSky.value));

    // ---- disks, stars and the Milky Way
    const clear = 1 - murk;
    this.uSunDisk.value.copy(this.sunEng).multiplyScalar(clear);
    this.uSunPos.value.copy(this.trueSun);
    if (!opticalDepth(altKm, 1, tau)) tau.fill(0);
    this.uTau.value.set(tau[0], tau[1], tau[2]);
    const m = cel.m;
    this.uToEq.value.set(m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]);       // the inverse of a rotation is its transpose
    this.uMoonPos.value.copy(this.moonDir);
    v3.set(cel.pole[0], cel.pole[1], cel.pole[2]);
    this.uMoonUp.value.copy(v3).addScaledVector(this.moonDir, -this.moonDir.dot(v3)).normalize();         // celestial north, across the line of sight
    this.uMoonRight.value.crossVectors(this.moonDir, this.uMoonUp.value).normalize();
    // The disk: its true luminance by day (a pale moon in a blue sky); by night held to what the display can show.
    const total = 0.64 * this.exposure, disk = Math.min(K_LUM * MOON_CDM2 * g, DISK_CAP / total) * clear;
    this.uMoonLit.value.setRGB(MOON_TINT[0], MOON_TINT[1], MOON_TINT[2]).multiplyScalar(disk);
    // Earthshine: the dark part lit by a nearly full Earth, a ten-thousandth of the sunlit part and plain to a dark-adapted eye.
    this.uMoonEarth.value.setRGB(0.75, 0.9, 1.1).multiplyScalar(Math.min(K_LUM * MOON_CDM2 * g * 1.4e-4 * cel.earthshine, 0.012 * DISK_CAP / total) * clear);
    const mw = MILKY_GAIN * K_LUM * MILKY_CDM2 * g * clear * clear;
    this.uMilky.value.setRGB(mw, mw, mw);
    if (mw < 1e-4 || !this.stars.milkyReady) this.uMilky.value.setRGB(0, 0, 0);
    this.stars.update(m, K_LUM * g * clear * clear, tau, sdip, ENV.uTime.value, this.renderer.getPixelRatio());

    // ---- eyes (and cameras) adapt: open up as the sky dims, and a little under heavy cloud.
    const target = baseExposure(this.m);
    this.exposure += (target - this.exposure) * Math.min(1, dt * 0.8 + (jump || scrub ? 1 : 0));

    // three.js lights and fog for the standard materials (aircraft, airfield buildings).
    ENV.uFogDensity.value = 1.98 / Math.max(wx.visibility, 300);
    this.fog.color.copy(ENV.uFogCol.value);
    this.fog.density = ENV.uFogDensity.value * 0.8;
    this.sun.color.copy(sc).multiplyScalar(Math.PI * (1 - 0.85 * shade));
    this.sun.position.copy(focus).addScaledVector(ENV.uSunDir.value, 120);
    this.sun.target.position.copy(focus);
    this.hemi.color.copy(ENV.uAmbSky.value).multiplyScalar(Math.PI);
    this.hemi.groundColor.copy(ENV.uAmbGround.value).multiplyScalar(Math.PI);

    // Refresh the reflection environment when the light has changed enough to see.
    this.envT -= dt;
    const key = `${Math.round(e * 1.5)}|${Math.round(this.moonElev)}|${Math.round(hour * 4)}|${Math.round(murk * 12)}|${Math.round(shade * 6)}|${airKey}|${Math.round(Math.log(g) * 6)}|${moonLight}`;
    if (!this.envRT || (key !== this.envKey && (this.envT <= 0 || jump))) {
      this.envKey = key; this.envT = 2.5;
      this.uEnvPass.value = 1;
      const rt = this.pmrem.fromScene(this.envScene, 0, 0.1, 5000);
      this.uEnvPass.value = 0;
      this.envRT?.dispose();
      this.envRT = rt;
      this.scene.environment = rt.texture;
    }
  }
}
