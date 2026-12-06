// Shared lighting/atmosphere state. Every custom TSL shader references these
// uniform nodes directly, while JS code updates `.value` in place.
import * as THREE from 'three/webgpu';
import { uSharedVal as uVal, uSharedArr as uArr, uSharedTex as uTex, uSharedTexArray as uTexArray, uTex3D } from '../render/tsl.js';

export const ENV = {
  uSunDir: uVal(new THREE.Vector3(0.3, 0.8, 0.5).normalize()),
  uSunCol: uVal(new THREE.Color(2.2, 2.1, 1.9)),
  uAmbSky: uVal(new THREE.Color(0.3, 0.4, 0.55)),
  uAmbGround: uVal(new THREE.Color(0.12, 0.11, 0.09)),
  uFogCol: uVal(new THREE.Color(0.62, 0.74, 0.88)),
  uZenith: uVal(new THREE.Color(0.16, 0.36, 0.78)),
  uFogDensity: uVal(0.00004),
  // Atmosphere model (see world/atmosphere.js)
  uSkySun: uVal(new THREE.Vector3(0, 1, 0)),
  uBetaR: uVal(new THREE.Vector3(1e-5, 2e-5, 4e-5)),
  uBetaM: uVal(new THREE.Vector3(2e-6, 3e-6, 5e-6)),
  uSkyOvc: uVal(new THREE.Color(0.5, 0.5, 0.5)),
  uSunE: uVal(1000),
  uSkyP: uVal(new THREE.Vector4(0.8, 1, 0, 0)),
  uHaze: uVal(new THREE.Vector4(5e-5, 1800, 1, 0)),
  uHorizon: uVal(new THREE.Color(0.6, 0.7, 0.85)),   // horizon sky color averaged around the compass
  // Lookup-table atmosphere and sky light (see world/atmosphere.js, world/skylut.js)
  tAtmSky: uTex(null),                                        // sky-view table: the sky all around, from the camera's height
  tAtmAP: uTex(null),                                         // aerial table: the haze's color by direction and distance
  uAtmSky: uVal(new THREE.Vector4(0, 0, 0, 0)),               // x: sine of the horizon's dip, y: how clear the horizon stays under overcast
  uAtmAP: uVal(new THREE.Vector4(32, Math.log(50), 1, 1 / 64)),   // x: slices, y: ln(first slice, m), z: 1 / ln(slice ratio), w: half a row
  uSkySH: uArr(Array.from({ length: 9 }, () => new THREE.Vector3())),   // sky irradiance / pi as spherical harmonics (skyIrradianceTSL)
  tRegion: uTex(null),    // r: terrain height (m), g: moisture 0..1, over the whole region
  uWind: uVal(0),        // surface wind speed, m/s (whitecaps)
  uSea: uVal(0),        // how rough open water is, 0 calm .. 1 a full storm sea (eased; set in main.js)
  // Satellite imagery clip levels (see world/imagery.js)
  tImagery: uTexArray(null),
  uImgA: uArr(Array.from({ length: 7 }, () => new THREE.Vector4(0, 0, 1, 0))),   // x0, z0, 1/extent, valid half-width
  uImgC: uArr(Array.from({ length: 7 }, () => new THREE.Vector2())),            // window center
  uImgOn: uVal(0),
  uPixAngle: uVal(0.001),   // radians per screen pixel
  uTime: uVal(0),
  uNight: uVal(0),
  uWxHalf: uVal(262144),
  tWxA: uTex(null),   // r: cloud cover, g: convective, b: precip, a: cirrus
  tWxB: uTex(null),   // r: base/12800, g: top/12800
  tDetail: uTex(null),
  uCloudDrift: uVal(new THREE.Vector3()),
  // Cloud shapes for ground shadows: filled by the cloud renderer, read by the terrain and tree shaders.
  tWxC: uTex(null), tCloudNoise: uTex3D(null), tCloudDetail: uTex3D(null), tCloudCurl: uTex(null),
  uCloudDriftN: uVal(new THREE.Vector2()), uCloudDriftM: uVal(new THREE.Vector3()), uCloudDriftD: uVal(new THREE.Vector3()),
  uCloudDriftW: uVal(new THREE.Vector2()), uCloudDriftV: uVal(new THREE.Vector2()),
  uCloudDriftS: uVal(new THREE.Vector2()), uCloudShear: uVal(new THREE.Vector2(1, 0)), uCloudCells: uVal(0),
  uFlashPos: uVal(new THREE.Vector3()),
  uFlash: uVal(0),
  uTAnom: uVal(0),      // air-mass temperature anomaly, lays fresh snow on cold days
  uWet: uVal(0),        // ground wetness around the aircraft, 0 dry .. 1 soaked
  uSnow: uVal(0),       // snow lying on the ground around the aircraft, 0 none .. 1 a full cover
  uRain: uVal(0),       // rain falling on the ground at the aircraft right now, 0..1 (rings in the puddles)
  uGroundT: uVal(15),   // air temperature at the ground under the aircraft, deg C
};
