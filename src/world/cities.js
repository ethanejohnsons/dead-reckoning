// Cities: the real buildings of the towns under the aircraft, as 3D massing.
//
// Footprints and heights come from Overture Maps' building tiles (world/overture.js: OpenStreetMap's buildings,
// and footprints traced from aerial imagery where it has none), or where those cannot be had from OpenStreetMap
// by way of OpenFreeMap's public vector tiles (zoom 14, the `building` layer of the OpenMapTiles schema), which
// also give the roads, bridges and water; all streamed around the aircraft and never bundled. A worker
// fetches and decodes each tile and builds its meshes (world/cities.worker.js, world/citybuild.js); this
// file decides which tiles are wanted at which level of detail, puts the meshes in the scene a slice at a
// time, lights them like the terrain, and answers "is there a building here?" for the flight model and
// the trees.
//
//   near   every building, pitched roofs on houses, plant on big roofs: a quarter-tile at a time, within R0
//   mid    buildings of 350 m2 or 12 m and over, simplified: whole tiles within R1
//   tall   buildings of 35 m and over as prisms, out to SKY: only around the centers of big towns, spreading
//          from tile to tile for as long as tall buildings keep turning up, so a skyline reads from afar
//
// Houses (anything only the near level draws) rise out of their footprints over the last few hundred
// meters of R0, taking the color of the satellite picture under them as they sink, so no line shows where
// the near level ends. The 10 m picture cannot texture a house: walls, windows and roofs are drawn in the
// shader from a few numbers per building (kind, glazing, color, a random byte), and a roof borrows its
// tone from the picture under it where that has loaded.
//
// Bridges come from the same tiles (world/bridgebuild.js): every line the map marks as a bridge, as a deck on
// piers. They are two more levels of a tile, each a whole tile at a time:
//   bn     full detail (parapets, pier caps, arch columns, truss diagonals, light poles), within R0 or so
//   bf     a deck, its piers and the outline of its arch or truss, out to RB (2 km beyond the mid buildings)
// A bridge is put together in two steps, because the worker has the map and the main thread has the ground:
// the worker joins the lines across tile edges and says where it needs heights; they are read from the
// elevation here and sent back; then it builds. Under each deck a strip on the ground carries its shade where
// the sun's shadow maps do not reach (and a little always, where the picture shows the real bridge's shadow).
//
// The scene's alpha is a tag for the post-processing: buildings and bridges write 1.0, as the land does.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { ENV } from '../core/env.js';
import * as dem from './dem.js';
import { pixelX, pixelY, metersPerPixel, LAND_HALF } from './geo.js';
import { applyFlats, flatsIn, groundHeight } from './terrain.js';
import { AIRPORTS } from './airports.js';
import { townList } from './towns.js';
import {
  regionHeightTSL, terrainLightTSL, terrainShadowTSL, skyOcclusionTSL,
  localShadowTSL, sunMapCoverTSL, cloudShadowTSL, treeShadeTSL, localLightTSL,
} from './groundlight.js';
import { skyRadianceTSL, atmosphereTransmittanceTSL, applyAtmosphereTSL } from './atmosphere.js';
import { imageryTSL, imageryLevelTSL } from './imagery.js';
import { FullscreenQuad, fsMaterial } from '../render/fullscreen.js';
import {
  uVal, uSharedVal, uSharedArr as uArr, uTex, uSharedTex, uTexArray, tslMaterial,
  makePointQuadGeo, billboardClip, finiteVec3,
} from '../render/tsl.js';
import { uploads } from '../render/budget.js';
import { Traffic } from './traffic.js';

const FACADE_URL = `${import.meta.env.BASE_URL}facades/`, FAC_N = 11;      // wall materials: public/facades, one layer each (tools/bake-facades.py)

/** The credit OpenFreeMap asks for, for the title screen. */
export const CITY_ATTRIBUTION = 'Buildings, roads and bridges: OpenFreeMap © OpenMapTiles, data from OpenStreetMap (openstreetmap.org/copyright); wall materials from ambientCG.com (CC0)';

const Z = 14;                              // the only zoom that carries every building with its height
const TIERS = {                            // how far each level reaches (m): R0 near, R1 mid, SKY tall
  low: { R0: 1200, R1: 5000, SKY: 26000 },
  med: { R0: 1600, R1: 6500, SKY: 34000 },
  high: { R0: 2000, R1: 8000, SKY: 42000 },
  ultra: { R0: 2400, R1: 10000, SKY: 50000 },
};
const FADE = 450;                          // houses rise over this much of R0
const MAX_JOBS = 4;                        // tiles being fetched or built at once
const UPLOAD = 1.4e6;                      // bytes of new geometry handed to the GPU a frame
const SEED_POP = 60000, CORE_POP = 150000; // towns whose center is looked at for towers; and with the tiles around it
const COVER_N = 2048, COVER_M = 2;         // the coverage map: texels across, meters a texel
const BRIDGE_FAR = 2000;                   // bridges are kept in view this much farther than the mid buildings (m)
const GRAVE = 90;                          // frames a dropped mesh waits before its buffers are freed (the shadow pass may still hold it)

// ---- where buildings stand, for other shaders (the trees): a top-down map around the camera
if (!ENV.tBldCover) ENV.tBldCover = uSharedTex(null);
if (!ENV.uBldCover) ENV.uBldCover = uSharedVal(new THREE.Vector4(0, 0, 1 / (COVER_N * COVER_M), 0));
export const BUILDING_COVER_UNIFORMS = ['tBldCover', 'uBldCover'];
// ---- where the map has water, for the terrain: a second top-down map, wider and coarser (lakes, sea, rivers)
const WATER_N = 2048, WATER_M = 8;         // texels across, meters a texel: 16 km, the reach of the far bridges and a little more
if (!ENV.tWaterCover) ENV.tWaterCover = uSharedTex(null);
if (!ENV.uWaterCover) ENV.uWaterCover = uSharedVal(new THREE.Vector4(0, 0, 1 / (WATER_N * WATER_M), 0));
export const WATER_COVER_UNIFORMS = ['tWaterCover', 'uWaterCover'];

/**
 * TSL: waterCoverTSL(worldXZ) -> float 0..1 on water the map draws (soft at its banks, fading at the edge).
 * RenderTarget top-left (v=0) holds -Z (cam.up = (0,0,-1)), so v = 0.5 + q.y maps -Z -> 0 and +Z -> 1 on both WebGPU & WebGL2.
 */
export const waterCoverTSL = TSL.Fn(([xz]) => {
  const wc = ENV.uWaterCover;
  const q = xz.sub(wc.xy).mul(wc.z);
  const m = TSL.max(TSL.abs(q.x), TSL.abs(q.y));
  const active = wc.w.greaterThanEqual(0.5).and(m.lessThanEqual(0.495));
  const s = ENV.tWaterCover.sample(TSL.vec2(q.x.add(0.5), q.y.add(0.5))).level(0).r;
  const val = TSL.smoothstep(0.3, 0.7, s).mul(TSL.float(1.0).sub(TSL.smoothstep(0.4, 0.49, m)));
  return TSL.select(active, val, TSL.float(0.0));
});

/**
 * TSL: buildingCoverTSL(worldXZ) -> float 0..1 on a building's footprint (and a couple of meters around it).
 * RenderTarget top-left (v=0) holds -Z (cam.up = (0,0,-1)), so v = 0.5 + q.y on both WebGPU & WebGL2.
 */
export const buildingCoverTSL = TSL.Fn(([xz]) => {
  const bc = ENV.uBldCover;
  const q = xz.sub(bc.xy).mul(bc.z);
  const m = TSL.max(TSL.abs(q.x), TSL.abs(q.y));
  const active = bc.w.greaterThanEqual(0.5).and(m.lessThanEqual(0.495));
  const s = ENV.tBldCover.sample(TSL.vec2(q.x.add(0.5), q.y.add(0.5))).level(0).r;
  return TSL.select(active, s, TSL.float(0.0));
});

/** Legacy GLSL exports retained for any unported callers during migration. */
export const WATER_COVER_GLSL = /* glsl */`
uniform sampler2D tWaterCover;
uniform vec4 uWaterCover;
float waterCover(vec2 xz) {
  vec2 q = (xz - uWaterCover.xy) * uWaterCover.z;
  float m = max(abs(q.x), abs(q.y));
  if (uWaterCover.w < 0.5 || m > 0.495) return 0.0;
  return smoothstep(0.3, 0.7, textureLod(tWaterCover, vec2(0.5 + q.x, 0.5 - q.y), 0.0).r) * (1.0 - smoothstep(0.4, 0.49, m));
}`;
export const BUILDING_COVER_GLSL = /* glsl */`
uniform sampler2D tBldCover;
uniform vec4 uBldCover;
float buildingCover(vec2 xz) {
  vec2 q = (xz - uBldCover.xy) * uBldCover.z;
  if (uBldCover.w < 0.5 || max(abs(q.x), abs(q.y)) > 0.495) return 0.0;
  return textureLod(tBldCover, vec2(0.5 + q.x, 0.5 - q.y), 0.0).r;
}`;

// ------------------------------------------------------------------ TSL shaders

const hashBTSL = TSL.Fn(([p]) => TSL.fract(TSL.sin(TSL.dot(p, TSL.vec2(127.1, 311.7))).mul(43758.5453)));

function makeBuildingMaterial(uFade, uLit, uFacTex, uFacA, uFacB, uFacOn) {
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vBldWorld').setInterpolation('perspective', 'centroid');
  const vN = TSL.varying(TSL.vec3(0.0, 1.0, 0.0), 'vBldN').setInterpolation('perspective', 'centroid');
  const vCol = TSL.varying(TSL.vec3(0.0), 'vBldCol').setInterpolation('perspective', 'centroid');
  const vW = TSL.varying(TSL.vec4(0.0), 'vBldW').setInterpolation('perspective', 'centroid');
  const vLight = TSL.varying(TSL.vec2(1.0, 0.0), 'vBldLight').setInterpolation('perspective', 'centroid');
  const vImg = TSL.varying(TSL.vec2(0.0), 'vBldImg').setInterpolation('perspective', 'centroid');
  const vK = TSL.varying(TSL.vec4(0.0), 'vBldK').setInterpolation('flat');
  const vMat = TSL.varying(TSL.float(0.0), 'vBldMat').setInterpolation('flat');
  const vTop = TSL.varying(TSL.float(0.0), 'vBldTop').setInterpolation('flat');

  const mat = tslMaterial();
  mat.vertexNode = TSL.Fn(() => {
    const aN = TSL.attribute('aN', 'vec4');
    const aUV = TSL.attribute('aUV', 'vec2');
    const aCol = TSL.attribute('aCol', 'vec4');
    const aK = TSL.attribute('aK', 'vec4');

    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0)).toVar();
    vTop.assign(TSL.select(aK.x.lessThan(0.5), aK.w, TSL.float(0.0)));
    const style0 = aK.y;
    const central = TSL.step(15.5, style0);
    const style1 = style0.sub(central.mul(16.0));
    const small = TSL.step(7.5, style1);
    const style = style1.sub(small.mul(8.0));
    const uv = aUV.mul(0.125);
    const d = TSL.distance(TSL.cameraPosition, wp.xyz);
    const grow = TSL.float(1.0).sub(small.mul(TSL.smoothstep(uFade.x, uFade.y, d)));
    wp.y.subAssign(TSL.max(uv.y, 0.0).mul(TSL.float(1.0).sub(grow)));
    vWorld.assign(wp.xyz);
    vN.assign(aN.xyz);
    vCol.assign(aCol.rgb);
    vW.assign(TSL.vec4(uv, grow, d));
    vK.assign(TSL.vec4(aK.x, style, aCol.a.mul(255.0), central));
    vImg.assign(wp.xz.add(aK.zw.sub(128.0)));
    vMat.assign(aK.z);
    const hReg = regionHeightTSL(wp.xz);
    const gLit = terrainLightTSL(wp.xyz, hReg).toVar();
    vLight.assign(TSL.vec2(
      gLit.x.mul(TSL.float(1.0).sub(cloudShadowTSL(wp.xyz).mul(0.9))),
      gLit.y,
    ));
    const clip = TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
    return TSL.select(grow.lessThan(0.015), TSL.vec4(2.0, 2.0, 2.0, 1.0), clip);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const N = TSL.normalize(vN);
    const V = TSL.normalize(TSL.cameraPosition.sub(vWorld));
    const kind = vK.x, style = vK.y, seed = vK.z, dist = vW.w;
    const alb = vCol.toVar();
    const emit = TSL.vec3(0.0).toVar();
    const glass = TSL.float(0.0).toVar();
    const F0 = TSL.float(0.06).toVar();
    const low = TSL.float(1.0).toVar();
    const reveal = TSL.float(0.0).toVar();
    const tilt = TSL.float(0.0).toVar();
    const paneTilt = TSL.vec2(0.0).toVar();

    // Precompute screen-space derivatives & implicit-LOD samples eagerly in uniform control flow (WGSL requirement).
    const grain = TSL.float(0.0).toVar(); grain.assign(ENV.tDetail.sample(vWorld.xz.div(23.0)).g);
    const streak = TSL.float(0.0).toVar(); streak.assign(ENV.tDetail.sample(TSL.vec2(vW.x.div(9.0), vW.y.div(90.0))).r);
    const dW_dx = TSL.vec2(0.0).toVar(); dW_dx.assign(TSL.dFdx(vW.xy));
    const dW_dy = TSL.vec2(0.0).toVar(); dW_dy.assign(TSL.dFdy(vW.xy));
    const fw = TSL.vec2(0.0).toVar(); fw.assign(TSL.vec2(TSL.fwidth(vW.x), TSL.fwidth(vW.y)));

    TSL.If(kind.lessThan(0.5), () => {
      // ---- a wall: its material, and the windows its kind of building has
      low.assign(TSL.smoothstep(0.0, 2.5, vW.y));
      const useMat = uFacOn.greaterThan(0.5).and(vMat.greaterThan(0.5)).and(vMat.lessThan(99.5));
      const mi = TSL.select(useMat, TSL.int(vMat.add(0.5)), TSL.int(0));
      const fA = TSL.vec4(0.0).toVar();
      const fB = TSL.vec4(1.0).toVar();
      const ftx = TSL.vec4(1.0, 1.0, 1.0, 0.0).toVar();
      const fuv = TSL.vec2(0.0).toVar();
      TSL.If(mi.greaterThan(0), () => {
        const layer = mi.sub(1);
        fA.assign(uFacA.element(layer));
        fB.assign(uFacB.element(layer));
        fuv.assign(TSL.vec2(vW.x, TSL.max(vW.y, 0.0)).div(fA.xy));
        TSL.If(fA.z.greaterThan(0.5), () => {
          fuv.x.addAssign(TSL.floor(TSL.fract(seed.mul(0.618)).mul(fA.z)).div(fA.z));
        }).Else(() => {
          fuv.addAssign(TSL.vec2(TSL.fract(seed.mul(0.618)), TSL.fract(seed.mul(0.377))));
        });
        ftx.assign(uFacTex.sample(fuv).depth(layer).grad(dW_dx.div(fA.xy), dW_dy.div(fA.xy)));
        ftx.rgb.divAssign(fB.rgb);
        TSL.If(fA.z.lessThan(0.5), () => {
          ftx.rgb.assign(TSL.mix(TSL.vec3(1.0), ftx.rgb, fB.a));
        }).ElseIf(fB.a.greaterThan(0.5), () => {
          ftx.rgb.assign(TSL.mix(TSL.vec3(1.0), ftx.rgb, 0.6));
        });
      });
      const facade = fA.z.greaterThan(0.5);
      const wear = streak.mul(0.3).add(0.84).mul(TSL.mix(0.72, 1.0, TSL.smoothstep(0.0, 1.1, vW.y)));
      const pane = TSL.vec3(0.035, 0.05, 0.065).toVar();
      const panel = alb.mul(wear).toVar();
      TSL.If(mi.greaterThan(0), () => {
        const facWear = TSL.select(facade, TSL.mix(0.8, 1.0, TSL.smoothstep(0.0, 1.1, vW.y)), TSL.mix(wear, 1.0, 0.5));
        panel.assign(alb.mul(TSL.clamp(ftx.rgb, 0.0, 3.0)).mul(facWear));
      });
      TSL.If(style.greaterThan(0.5).or(facade), () => {
        const fh = TSL.float(2.8).toVar(), bw = TSL.float(3.4).toVar(), wHalf = TSL.float(0.19).toVar();
        const wy0 = TSL.float(0.95).toVar(), wy1 = TSL.float(2.15).toVar(), some = TSL.float(0.72).toVar(), share = TSL.float(0.16).toVar();
        const lamp = TSL.vec3(1.0, 0.62, 0.28).toVar();
        TSL.If(style.greaterThan(3.5), () => {
          fh.assign(3.7); bw.assign(6.0); wHalf.assign(0.485); wy0.assign(1.05); wy1.assign(2.75); some.assign(1.0); share.assign(0.3);
          lamp.assign(TSL.vec3(1.0, 0.88, 0.68)); F0.assign(0.1);
        }).ElseIf(style.greaterThan(2.5), () => {
          fh.assign(3.9); bw.assign(1.5); wHalf.assign(0.47); wy0.assign(0.85); wy1.assign(3.8); some.assign(1.0); share.assign(0.28);
          lamp.assign(TSL.vec3(0.96, 0.92, 0.82)); F0.assign(TSL.float(0.14).add(TSL.fract(seed.mul(0.137)).mul(0.3)));
          pane.assign(alb.mul(0.55));
          TSL.If(mi.equal(0), () => { panel.assign(alb.mul(1.25)); });
        }).ElseIf(style.greaterThan(1.5), () => {
          fh.assign(3.5); bw.assign(2.7); wHalf.assign(0.27); wy0.assign(1.0); wy1.assign(2.7); some.assign(1.0); share.assign(0.26);
          lamp.assign(TSL.mix(TSL.vec3(1.0, 0.68, 0.34), TSL.vec3(1.0, 0.88, 0.66), TSL.step(128.0, seed)));
        });
        const y = TSL.max(vW.y, 0.0), up = TSL.step(0.01, vW.y);
        const fl = TSL.float(0.0).toVar(), bay = TSL.float(0.0).toVar(), h1 = TSL.float(0.0).toVar();
        const w = TSL.float(0.0).toVar(), mean = TSL.float(0.0).toVar(), far = TSL.float(0.0).toVar();
        TSL.If(facade, () => {
          fh.assign(fA.y.div(fA.w)); bw.assign(fA.x.div(fA.z));
          fl.assign(TSL.floor(fuv.y.mul(fA.w))); bay.assign(TSL.floor(fuv.x.mul(fA.z)));
          h1.assign(hashBTSL(TSL.vec2(bay, fl).add(seed.mul(0.37))));
          far.assign(TSL.max(TSL.smoothstep(0.4, 1.3, fw.x.div(bw.mul(0.6))), TSL.smoothstep(0.4, 1.3, fw.y.div(fh.mul(0.5)))));
          glass.assign(ftx.a.mul(up)); w.assign(glass); mean.assign(glass);
          pane.assign(TSL.mix(ftx.rgb.mul(fB.rgb), panel, fB.a));
          F0.assign(TSL.max(F0, 0.08));
          share.mulAssign(0.62);
        }).Else(() => {
          fl.assign(TSL.floor(y.div(fh))); bay.assign(TSL.floor(vW.x.div(bw)));
          const fy = y.sub(fl.mul(fh)), fx = TSL.fract(vW.x.div(bw)).sub(0.5);
          const band = TSL.clamp(TSL.min(fy.sub(wy0), wy1.sub(fy)).div(TSL.max(fw.y, 0.02)).add(0.5), 0.0, 1.0);
          const colm = TSL.clamp(wHalf.sub(TSL.abs(fx)).mul(bw).div(TSL.max(fw.x, 0.02)).add(0.5), 0.0, 1.0);
          h1.assign(hashBTSL(TSL.vec2(bay, fl).add(seed.mul(0.37))));
          const there = TSL.select(some.lessThan(1.0), TSL.step(TSL.float(1.0).sub(some), h1), TSL.float(1.0));
          const farX = TSL.smoothstep(0.4, 1.3, fw.x.div(wHalf.mul(2.0).mul(bw)));
          const farY = TSL.smoothstep(0.4, 1.3, fw.y.div(wy1.sub(wy0)));
          const meanX = wHalf.mul(2.0).mul(some), meanY = wy1.sub(wy0).div(fh);
          far.assign(TSL.max(farX, farY));
          w.assign(band.mul(colm).mul(there).mul(up));
          mean.assign(meanX.mul(meanY).mul(up));
          glass.assign(TSL.mix(colm.mul(there), meanX, farX).mul(TSL.mix(band, meanY, farY)).mul(up));
          const close = TSL.float(1.0).sub(TSL.smoothstep(0.1, 0.45, fw.y)).mul(there).mul(up).mul(TSL.step(style, 2.5));
          TSL.If(close.greaterThan(0.0), () => {
            const T = TSL.normalize(TSL.vec3(N.z.negate(), 0.0, N.x));
            const sun = TSL.max(TSL.dot(N, ENV.uSunDir), 0.0), deep = TSL.float(0.22);
            const headS = deep.mul(TSL.clamp(ENV.uSunDir.y.div(TSL.max(sun, 0.15)), 0.0, 3.0));
            const sideS = deep.mul(TSL.clamp(TSL.dot(T, ENV.uSunDir).div(TSL.max(sun, 0.15)), -3.0, 3.0));
            const wx = fx.add(wHalf).mul(bw), ww = wHalf.mul(2.0).mul(bw);
            const head = TSL.smoothstep(wy1.sub(headS).sub(0.03), wy1.sub(headS).add(0.03), fy);
            const jamb = TSL.select(
              sideS.greaterThan(0.0),
              TSL.float(1.0).sub(TSL.smoothstep(sideS.sub(0.03), sideS.add(0.03), wx)),
              TSL.smoothstep(ww.add(sideS).sub(0.03), ww.add(sideS).add(0.03), wx)
            );
            reveal.assign(TSL.max(TSL.max(head, jamb).mul(TSL.step(0.02, sun)), TSL.smoothstep(wy1.sub(0.12), wy1, fy).mul(0.35)).mul(w).mul(close));
            const sill = colm.mul(TSL.clamp(TSL.min(fy.sub(wy0.sub(0.14)), wy0.sub(fy)).div(TSL.max(fw.y, 0.02)).add(0.5), 0.0, 1.0)).mul(there);
            panel.assign(TSL.mix(panel, panel.mul(1.22).add(0.02), sill.mul(close).mul(0.8)));
          });
        });
        const h2 = hashBTSL(TSL.vec2(fl.mul(1.31), seed));
        const on = TSL.step(TSL.float(1.0).sub(share), hashBTSL(TSL.vec2(bay.mul(1.7).add(3.0), fl.mul(2.3).add(1.0)).add(seed.mul(0.71)))).toVar();
        TSL.If(style.greaterThan(2.5), () => {
          const late = TSL.step(0.8, h2);
          on.assign(TSL.mix(on, TSL.step(0.3, h1), late));
          share.assign(TSL.mix(share, 0.7, 0.2));
          lamp.assign(TSL.mix(lamp, TSL.vec3(0.80, 0.9, 1.0), TSL.step(0.5, TSL.fract(seed.mul(0.618)))));
        });
        const bright = TSL.float(0.55).add(hashBTSL(TSL.vec2(bay.add(9.0), fl.add(seed))).mul(0.9));
        const floorVar = TSL.mix(TSL.float(0.2).add(h2.mul(1.6)), 1.0, TSL.smoothstep(0.5, 1.5, fw.y.div(fh)));
        const blockVar = TSL.mix(
          TSL.float(0.35).add(hashBTSL(TSL.vec2(TSL.floor(vW.x.div(bw.mul(5.0))).add(7.0), fl.mul(0.5).add(seed))).mul(1.3)),
          1.0,
          TSL.smoothstep(0.5, 1.5, fw.x.div(bw.mul(5.0)))
        );
        const busy = TSL.float(0.45).add(TSL.fract(seed.mul(0.377)).mul(1.1));
        emit.assign(lamp.mul(busy).mul(TSL.mix(w.mul(on).mul(bright), mean.mul(share).mul(floorVar).mul(blockVar), far)));
        TSL.If(facade, () => {
          const cy = TSL.fract(fuv.y.mul(fA.w));
          const rScale = fA.zw.mul(0.37).div(fA.xy);
          const rTex = ENV.tDetail.sample(fuv.mul(fA.zw).mul(0.37).add(seed.mul(0.11))).grad(dW_dx.mul(rScale), dW_dy.mul(rScale)).r;
          const room = TSL.smoothstep(0.06, 0.3, cy).mul(TSL.float(0.5).add(TSL.smoothstep(0.3, 0.92, cy).mul(0.5))).mul(TSL.float(0.7).add(rTex.mul(0.5)));
          emit.mulAssign(TSL.mix(room, 0.6, far).mul(TSL.float(0.55).add(TSL.clamp(TSL.dot(ftx.rgb.mul(fB.rgb), TSL.vec3(4.0)), 0.0, 1.0).mul(0.45))));
        }).Else(() => {
          pane.assign(TSL.mix(
            pane,
            TSL.vec3(0.30, 0.29, 0.26),
            TSL.float(1.0).sub(far).mul(TSL.step(0.8, hashBTSL(TSL.vec2(bay.add(5.0), fl.add(2.0)).add(seed)))).mul(0.7).mul(TSL.step(style, 2.5))
          ));
        });
      });

      // ---- what a wall has at its foot and at its top, whatever is between
      TSL.If(vTop.greaterThan(0.5), () => {
        const y = TSL.max(vW.y, 0.0), fromTop = vTop.sub(vW.y);
        TSL.If(style.greaterThan(1.5).and(vTop.greaterThan(6.5)), () => {
          const gh = TSL.select(vTop.greaterThan(30.0), TSL.float(5.4), TSL.float(4.1));
          const bw = TSL.select(style.greaterThan(2.5), TSL.float(4.5), TSL.float(5.2));
          const in0 = TSL.float(1.0).sub(TSL.smoothstep(gh.sub(0.02), gh.add(0.02), y));
          TSL.If(in0.greaterThan(0.0), () => {
            const farG = TSL.smoothstep(0.5, 1.6, TSL.max(fw.x.div(bw.mul(0.5)), fw.y.div(gh.mul(0.4))));
            const bx = TSL.abs(TSL.fract(vW.x.div(bw).add(TSL.fract(seed.mul(0.23)))).sub(0.5)).mul(bw);
            const pier = TSL.clamp(bx.sub(bw.mul(0.5).sub(0.32)).div(TSL.max(fw.x, 0.02)).add(0.5), 0.0, 1.0);
            const open0 = TSL.clamp(TSL.min(y.sub(0.45), gh.sub(0.95).sub(y)).div(TSL.max(fw.y, 0.02)).add(0.5), 0.0, 1.0).mul(TSL.float(1.0).sub(pier));
            const bayN = TSL.floor(vW.x.div(bw).add(TSL.fract(seed.mul(0.23))));
            const shut = TSL.step(0.86, hashBTSL(TSL.vec2(bayN, seed)));
            const open = open0.mul(TSL.float(1.0).sub(shut));
            const g0 = TSL.mix(open, 0.52, farG).mul(TSL.step(0.01, vW.y));
            const fascia = TSL.mix(
              panel.mul(0.72),
              TSL.mix(TSL.vec3(0.05, 0.05, 0.055), TSL.vec3(0.3, 0.07, 0.05), TSL.step(0.72, hashBTSL(TSL.vec2(bayN, seed.add(3.0))))),
              TSL.step(0.6, hashBTSL(TSL.vec2(bayN.add(2.0), seed))).mul(TSL.float(1.0).sub(farG))
            );
            const base = TSL.mix(panel.mul(0.86), fascia, TSL.smoothstep(gh.sub(0.95), gh.sub(0.9), y));
            panel.assign(TSL.mix(panel, base, in0));
            pane.assign(TSL.mix(pane, TSL.vec3(0.03, 0.04, 0.05), in0));
            glass.assign(TSL.mix(glass, g0, in0));
            reveal.mulAssign(TSL.float(1.0).sub(in0));
            const shopOn = TSL.step(0.35, hashBTSL(TSL.vec2(bayN.add(11.0), seed)));
            emit.assign(TSL.mix(
              emit,
              TSL.vec3(1.0, 0.8, 0.55).mul(TSL.mix(open.mul(shopOn).mul(TSL.float(0.6).add(hashBTSL(TSL.vec2(bayN, seed.add(5.0))).mul(0.6))), 0.3, farG)).mul(1.25),
              in0
            ));
            F0.assign(TSL.mix(F0, 0.08, in0));
          });
        });
        const farT = TSL.smoothstep(0.35, 1.2, fw.y);
        TSL.If(vTop.lessThan(253.5), () => {
          const crown = TSL.select(vTop.greaterThan(38.0).and(style.greaterThan(1.5)), TSL.clamp(vTop.mul(0.06), 3.0, 6.5), TSL.float(0.0));
          TSL.If(crown.greaterThan(0.0), () => {
            const inC = TSL.smoothstep(crown.sub(0.03), crown.add(0.03), fromTop).oneMinus();
            const slat = TSL.float(0.5).add(TSL.sin(vW.y.mul(20.9)).mul(0.5).mul(TSL.float(1.0).sub(TSL.smoothstep(0.08, 0.25, fw.y))));
            const plant = TSL.select(style.greaterThan(2.5), vCol.mul(0.5).add(0.03), panel.mul(0.7)).mul(TSL.float(0.72).add(slat.mul(0.28)));
            panel.assign(TSL.mix(panel, plant, inC));
            glass.mulAssign(TSL.float(1.0).sub(inC));
            emit.mulAssign(TSL.float(1.0).sub(inC));
            reveal.mulAssign(TSL.float(1.0).sub(inC));
          });
          const cope = TSL.smoothstep(0.45, 0.55, fromTop).oneMinus().mul(TSL.float(1.0).sub(farT));
          const under = TSL.smoothstep(0.6, 0.9, fromTop).oneMinus().mul(TSL.smoothstep(0.48, 0.52, fromTop)).mul(TSL.float(1.0).sub(farT));
          panel.assign(TSL.mix(panel, panel.mul(0.62), under.mul(0.7)));
          panel.assign(TSL.mix(panel, panel.mul(1.18).add(0.025), cope.mul(TSL.step(style, 2.5))));
          glass.mulAssign(TSL.float(1.0).sub(TSL.max(cope, under).mul(TSL.step(style, 2.5))));
        });
        TSL.If(style.greaterThan(2.5).and(glass.greaterThan(0.01)), () => {
          const ph = 3.9, pw = 1.5;
          const cell = TSL.vec2(TSL.floor(vW.x.div(pw)), TSL.floor(y.div(ph)));
          tilt.assign(TSL.float(1.0).sub(TSL.smoothstep(0.25, 1.2, TSL.max(fw.x.div(pw), fw.y.div(ph)))));
          paneTilt.assign(TSL.vec2(hashBTSL(cell.add(seed)), hashBTSL(cell.mul(1.7).add(seed.add(4.0)))).sub(0.5).mul(tilt));
        });
      });
      alb.assign(TSL.mix(panel, pane.mul(TSL.float(1.0).sub(reveal.mul(0.62))), glass));
    }).ElseIf(kind.lessThan(2.5), () => {
      // ---- a roof: its own color, pulled toward what the satellite picture shows there
      const lv = TSL.select(vK.w.greaterThan(0.5), TSL.float(0.0), TSL.max(imageryLevelTSL(dist), 0.0));
      const im = imageryTSL(vImg, lv);
      alb.mulAssign(TSL.float(0.86).add(grain.mul(0.28)));
      TSL.If(im.a.greaterThan(0.5), () => {
        const p0 = im.rgb.mul(2.6);
        const p = p0.div(p0.mul(0.65).add(1.0));
        const W = TSL.vec3(0.3, 0.55, 0.15);
        const L = TSL.dot(p, W), L0 = TSL.max(TSL.dot(vCol, W), 0.02);
        const mine = TSL.select(
          vK.w.lessThan(0.5),
          TSL.mix(alb, p.mul(TSL.float(0.9).add(grain.mul(0.2))), 0.72),
          TSL.mix(alb.mul(TSL.clamp(L.div(L0), 0.6, 1.6)), p, 0.25)
        );
        alb.assign(TSL.mix(p, mine, vW.z));
      });
    }).ElseIf(kind.lessThan(3.5), () => {
      alb.mulAssign(TSL.float(0.82).add(grain.mul(0.3)));
    }).Else(() => {
      alb.mulAssign(0.5);
    });

    const ndl = TSL.max(TSL.dot(N, ENV.uSunDir), 0.0);
    const amb = TSL.mix(ENV.uAmbGround, ENV.uAmbSky, N.y.mul(0.5).add(0.5))
      .mul(TSL.float(1.0).sub(vLight.y.mul(0.5)))
      .mul(TSL.mix(0.78, 1.0, low))
      .add(ENV.uSunCol.mul(TSL.max(ENV.uSunDir.y, 0.0)).mul(vLight.x).mul(0.11).mul(TSL.float(1.0).sub(N.y.mul(N.y))).mul(TSL.vec3(1.0, 0.95, 0.82)));
    const sunLit = vLight.x.mul(localShadowTSL(vWorld.add(N.mul(0.35))));
    const col = alb.mul(ENV.uSunCol.mul(ndl).mul(sunLit).add(amb).add(localLightTSL(vWorld, N))).toVar();
    TSL.If(glass.greaterThan(0.01), () => {
      const Ng = TSL.select(
        tilt.greaterThan(0.0),
        TSL.normalize(N.add(TSL.normalize(TSL.vec3(N.z.negate(), 0.0, N.x)).mul(paneTilt.x).add(TSL.vec3(0.0, paneTilt.y, 0.0)).mul(0.05))),
        N
      );
      const R = TSL.reflect(V.negate(), Ng);
      const env0 = skyRadianceTSL(TSL.normalize(TSL.vec3(R.x, TSL.max(R.y, 0.03), R.z))).mul(TSL.float(1.0).sub(reveal.mul(0.5)));
      const env = TSL.mix(
        env0,
        ENV.uSunCol.mul(TSL.max(ENV.uSunDir.y, 0.0)).mul(vLight.x).mul(0.15).add(ENV.uAmbSky.mul(0.4)),
        TSL.smoothstep(-0.25, 0.0, R.y).oneMinus()
      );
      const fres = F0.add(TSL.float(1.0).sub(F0).mul(TSL.pow(TSL.clamp(TSL.float(1.0).sub(TSL.dot(N, V)), 0.0, 1.0), 5.0)));
      col.assign(TSL.mix(col, env, glass.mul(fres)));
      col.addAssign(glass.mul(ENV.uSunCol).mul(sunLit).mul(TSL.pow(TSL.max(TSL.dot(R, ENV.uSunDir), 0.0), 220.0)).mul(F0.mul(1.5).add(0.1)));
    });
    const wallGlow = TSL.select(kind.lessThan(0.5), TSL.float(1.0).sub(TSL.smoothstep(0.0, 12.0, vW.y)), TSL.float(0.0));
    col.addAssign(emit.mul(uLit).add(alb.mul(TSL.vec3(1.0, 0.62, 0.32)).mul(uLit.mul(0.03).mul(wallGlow))));
    const outc = applyAtmosphereTSL(col, TSL.cameraPosition, vWorld);
    return TSL.vec4(finiteVec3(outc), 1.0);
  })();
  mat.uniforms = { uCityFade: uFade, uCityLit: uLit, tFacade: uFacTex, uFacA, uFacB, uFacOn };
  return mat;
}

// Shared fragment shader for obstruction lights and bridge lamps (instanced billboard quads).
function makeLampFragment(vCol, vShape, vQ) {
  return TSL.Fn(() => {
    const r2 = TSL.dot(vQ, vQ);
    const skirt = TSL.exp(r2.mul(-3.2)).sub(0.0408);
    TSL.If(skirt.lessThanEqual(0.0), () => { TSL.Discard(); });
    const a = TSL.select(
      vShape.greaterThan(1.02),
      TSL.exp(r2.mul(-3.2).mul(vShape)).add(skirt.mul(0.06).mul(TSL.smoothstep(1.0, 2.5, vShape))),
      skirt
    );
    return TSL.vec4(vCol.mul(a), 0.0);
  })();
}

// Obstruction lights on tall buildings: instanced billboard quads (works on WebGPU where point-list is 1px).
function makeObstructionLampMaterial(uLevel) {
  const vCol = TSL.varying(TSL.vec3(0.0), 'vObsCol');
  const vShape = TSL.varying(TSL.float(1.0), 'vObsShape');
  const vQ = TSL.varying(TSL.vec2(0.0), 'vObsQ');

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
    const aPos = TSL.attribute('aPos', 'vec3');
    const aFlash = TSL.attribute('aFlash', 'float');
    const aCorner = TSL.attribute('aCorner', 'vec2');

    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(aPos, 1.0));
    const d = TSL.max(TSL.distance(TSL.cameraPosition, wp.xyz), 0.5);
    const pulse = TSL.pow(TSL.sin(ENV.uTime.mul(3.14159).add(TSL.floor(wp.x.mul(0.02)).mul(1.7))).mul(0.5).add(0.5), 4.0);
    const I0 = TSL.select(aFlash.greaterThan(0.5), pulse.mul(0.88).add(0.12), TSL.float(0.7));
    const clip = TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
    const viewH = TSL.screenSize.y;
    const p11 = TSL.cameraProjectionMatrix.element(1).element(1);
    const phys = viewH.mul(0.45).mul(p11).div(d);
    const px = viewH.div(1080.0);
    const core = TSL.clamp(phys, px.mul(3.6), px.mul(12.0));
    const I = I0.mul(TSL.pow(TSL.min(1.0, phys.div(core)), 0.42)).mul(uLevel);
    vCol.assign(TSL.vec3(1.0, 0.06, 0.035).mul(atmosphereTransmittanceTSL(TSL.cameraPosition, wp.xyz)).mul(I));
    const size = TSL.max(core, TSL.min(phys.mul(3.5), px.mul(40.0)));
    vShape.assign(size.mul(size).div(core.mul(core)));
    vQ.assign(aCorner.mul(2.0));
    const qClip = billboardClip(clip, size, aCorner);
    return TSL.select(I.lessThan(0.002), TSL.vec4(2.0, 2.0, 2.0, 1.0), qClip);
  })();
  mat.fragmentNode = makeLampFragment(vCol, vShape, vQ);
  mat.uniforms = { uLevel };
  return mat;
}

// Bridge lamps: instanced billboard quads, steady and warm.
function makeBridgeLampMaterial(uLevel) {
  const vCol = TSL.varying(TSL.vec3(0.0), 'vBrLCol');
  const vShape = TSL.varying(TSL.float(1.0), 'vBrLShape');
  const vQ = TSL.varying(TSL.vec2(0.0), 'vBrLQ');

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
    const aPos = TSL.attribute('aPos', 'vec3');
    const aCorner = TSL.attribute('aCorner', 'vec2');

    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(aPos, 1.0));
    const d = TSL.max(TSL.distance(TSL.cameraPosition, wp.xyz), 0.5);
    const clip = TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
    const viewH = TSL.screenSize.y;
    const p11 = TSL.cameraProjectionMatrix.element(1).element(1);
    const phys = viewH.mul(0.35).mul(p11).div(d);
    const px = viewH.div(1080.0);
    const core = TSL.clamp(phys, px.mul(2.2), px.mul(9.0));
    const I = TSL.pow(TSL.min(1.0, phys.div(core)), 0.5).mul(uLevel).mul(TSL.float(0.8).add(TSL.fract(wp.x.mul(0.37).add(wp.z.mul(0.11))).mul(0.4)));
    vCol.assign(TSL.vec3(1.0, 0.76, 0.46).mul(atmosphereTransmittanceTSL(TSL.cameraPosition, wp.xyz)).mul(I));
    const size = TSL.max(core, TSL.min(phys.mul(3.0), px.mul(30.0)));
    vShape.assign(size.mul(size).div(core.mul(core)));
    vQ.assign(aCorner.mul(2.0));
    const qClip = billboardClip(clip, size, aCorner);
    return TSL.select(I.lessThan(0.002), TSL.vec4(2.0, 2.0, 2.0, 1.0), qClip);
  })();
  mat.fragmentNode = makeLampFragment(vCol, vShape, vQ);
  mat.uniforms = { uLevel };
  return mat;
}

// Roads near the aircraft: ribbons on the ground blended over the satellite imagery.
function makeRoadMaterial(uRoadFade) {
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vRdWorld').setInterpolation('perspective', 'centroid');
  const vR = TSL.varying(TSL.vec2(0.0), 'vRdR').setInterpolation('perspective', 'centroid');
  const vRoad = TSL.varying(TSL.vec2(0.0), 'vRdMeta').setInterpolation('flat');

  const mat = tslMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -8,
  });

  mat.vertexNode = TSL.Fn(() => {
    const aR = TSL.attribute('aR', 'vec3');
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0));
    vWorld.assign(wp.xyz);
    vR.assign(aR.xy);
    const rank = TSL.floor(aR.z.div(10.0)).mul(0.1);
    vRoad.assign(TSL.vec2(aR.z.sub(rank.mul(100.0)), rank));
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const hw = vRoad.x, rank = vRoad.y;
    // Uniform control flow derivatives & texture samples eagerly before any Discard or Loop.
    const px = TSL.float(0.0).toVar(); px.assign(TSL.max(TSL.fwidth(vR.x).mul(hw), 0.05));
    const grain = TSL.float(0.0).toVar(); grain.assign(ENV.tDetail.sample(vWorld.xz.div(7.0)).r);
    const mott = TSL.float(0.0).toVar(); mott.assign(ENV.tDetail.sample(vWorld.xz.div(61.0)).g);
    const gx = TSL.vec2(0.0).toVar(); gx.assign(TSL.dFdx(vWorld.xz));
    const gy = TSL.vec2(0.0).toVar(); gy.assign(TSL.dFdy(vWorld.xz));

    const dist = TSL.distance(TSL.cameraPosition, vWorld);
    const fade = TSL.float(1.0).sub(TSL.smoothstep(uRoadFade.x, uRoadFade.y, dist));
    TSL.If(fade.lessThanEqual(0.0), () => { TSL.Discard(); });

    const across = TSL.abs(vR.x).mul(hw);
    const edge = TSL.clamp(hw.sub(across).div(TSL.max(px, 0.6)), 0.0, 1.0);
    const alb = TSL.vec3(0.105, 0.105, 0.11).mul(TSL.float(0.8).add(grain.mul(0.25)).add(mott.mul(0.25))).toVar();
    const fine = TSL.float(1.0).sub(TSL.smoothstep(0.35, 0.9, px));
    TSL.If(rank.greaterThan(0.65).and(fine.greaterThan(0.0)), () => {
      const mway = rank.greaterThan(0.95);
      const dash = TSL.select(mway, TSL.step(0.75, TSL.fract(vR.y.div(12.0))), TSL.float(1.0));
      const line = TSL.float(1.0).sub(TSL.smoothstep(0.10, px.add(0.10), across)).mul(dash);
      const lineCol = TSL.select(mway, TSL.vec3(0.62), TSL.vec3(0.60, 0.44, 0.06));
      alb.assign(TSL.mix(alb, lineCol, line.mul(fine).mul(0.85)));
      const side = TSL.float(1.0).sub(TSL.smoothstep(0.08, px.add(0.08), TSL.abs(across.sub(hw.sub(0.45)))));
      alb.assign(TSL.mix(alb, TSL.vec3(0.6), side.mul(fine).mul(0.6).mul(TSL.step(0.85, rank))));
    });
    const gLit = terrainLightTSL(vWorld, regionHeightTSL(vWorld.xz));
    const trees = treeShadeTSL(vWorld, gx, gy);
    const shadow = gLit.x.mul(localShadowTSL(vWorld)).mul(TSL.float(1.0).sub(cloudShadowTSL(vWorld).mul(0.9))).mul(TSL.float(1.0).sub(trees.mul(0.9)));
    const amb = ENV.uAmbSky.mul(TSL.float(1.0).sub(gLit.y.mul(0.5))).mul(TSL.float(1.0).sub(trees.mul(0.21).mul(ENV.uTreeShadeP.y)));
    const col = alb.mul(ENV.uSunCol.mul(TSL.max(ENV.uSunDir.y, 0.0)).mul(shadow).add(amb).add(localLightTSL(vWorld, TSL.vec3(0.0, 1.0, 0.0))));
    const outRgb = applyAtmosphereTSL(col, TSL.cameraPosition, vWorld);
    const outA = edge.mul(fade).mul(TSL.mix(0.5, 0.8, rank));
    const s = outRgb.x.add(outRgb.y).add(outRgb.z);
    TSL.If(s.greaterThanEqual(-1e4).and(s.lessThan(1e4)).not(), () => { TSL.Discard(); });
    return TSL.vec4(outRgb, outA);
  })();
  mat.uniforms = { uRoadFade };
  return mat;
}

// Bridges: decks, piers and steelwork, lit as the buildings are.
function makeBridgeMaterial(uLit) {
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vBrWorld').setInterpolation('perspective', 'centroid');
  const vN = TSL.varying(TSL.vec3(0.0, 1.0, 0.0), 'vBrN').setInterpolation('perspective', 'centroid');
  const vCol = TSL.varying(TSL.vec3(0.0), 'vBrCol').setInterpolation('perspective', 'centroid');
  const vW = TSL.varying(TSL.vec3(0.0), 'vBrW').setInterpolation('perspective', 'centroid');
  const vLight = TSL.varying(TSL.vec2(1.0, 0.0), 'vBrLight').setInterpolation('perspective', 'centroid');
  const vK = TSL.varying(TSL.vec4(0.0), 'vBrK').setInterpolation('flat');

  const mat = tslMaterial();
  mat.vertexNode = TSL.Fn(() => {
    const aN = TSL.attribute('aN', 'vec4');
    const aUV = TSL.attribute('aUV', 'vec2');
    const aCol = TSL.attribute('aCol', 'vec4');
    const aK = TSL.attribute('aK', 'vec4');
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0));
    vWorld.assign(wp.xyz);
    vN.assign(aN.xyz);
    vCol.assign(aCol.rgb);
    vW.assign(TSL.vec3(aUV.mul(0.125), TSL.distance(TSL.cameraPosition, wp.xyz)));
    vK.assign(aK);
    const hReg = regionHeightTSL(wp.xz);
    const gLit = terrainLightTSL(wp.xyz, hReg).toVar();
    vLight.assign(TSL.vec2(
      gLit.x.mul(TSL.float(1.0).sub(cloudShadowTSL(wp.xyz).mul(0.9))),
      gLit.y,
    ));
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const N = TSL.normalize(vN);
    const kind = vK.x;
    const uv = vW.xy;
    const alb = vCol.toVar();
    const emit = TSL.vec3(0.0).toVar();
    const open = TSL.float(1.0).toVar();
    const occl = TSL.float(1.0).toVar();

    // Uniform control flow derivatives & texture samples eagerly before any branch.
    const grain = TSL.float(0.0).toVar(); grain.assign(ENV.tDetail.sample(vWorld.xz.div(9.0)).r);
    const mott = TSL.float(0.0).toVar(); mott.assign(ENV.tDetail.sample(vWorld.xz.div(67.0)).g);
    const streak = TSL.float(0.0).toVar(); streak.assign(ENV.tDetail.sample(TSL.vec2(uv.x.div(7.0), uv.y.div(55.0))).r);
    const px = TSL.float(0.0).toVar(); px.assign(TSL.max(TSL.fwidth(uv.x), 0.03));

    TSL.If(kind.lessThan(0.5), () => {
      // ---- a road: asphalt, and paint while a line is wider than a third of a pixel
      const hw = vK.z.mul(0.125), mark = TSL.mod(vK.y, 8.0), across = TSL.abs(uv.x);
      alb.mulAssign(TSL.float(0.8).add(grain.mul(0.24)).add(mott.mul(0.22)));
      const fine = TSL.float(1.0).sub(TSL.smoothstep(0.35, 1.1, px));
      TSL.If(mark.greaterThan(0.5).and(fine.greaterThan(0.0)), () => {
        const lc = TSL.vec3(0.62).toVar();
        const line = TSL.float(0.0).toVar();
        TSL.If(mark.greaterThan(2.5), () => {
          const lanes = TSL.max(2.0, TSL.floor(hw.mul(2.0).sub(2.6).div(3.6).add(0.5)));
          const t = uv.x.div(3.6).add(lanes.mul(0.5));
          const k = TSL.floor(t.add(0.5));
          line.assign(
            TSL.float(1.0).sub(TSL.smoothstep(0.07, px.add(0.07), TSL.abs(t.sub(k)).mul(3.6)))
              .mul(TSL.step(0.5, k)).mul(TSL.step(k, lanes.sub(0.5))).mul(TSL.step(0.7, TSL.fract(uv.y.div(12.0))))
          );
          line.assign(TSL.max(line, TSL.float(1.0).sub(TSL.smoothstep(0.07, px.add(0.07), TSL.abs(across.sub(lanes.mul(1.8)))))));
        }).Else(() => {
          line.assign(TSL.float(1.0).sub(TSL.smoothstep(0.10, px.add(0.10), across)));
          lc.assign(TSL.vec3(0.60, 0.44, 0.06));
          const e = TSL.select(mark.greaterThan(1.5), TSL.float(1.0).sub(TSL.smoothstep(0.07, px.add(0.07), TSL.abs(across.sub(hw.sub(0.75))))), TSL.float(0.0));
          TSL.If(e.greaterThan(line), () => { line.assign(e); lc.assign(TSL.vec3(0.62)); });
        });
        alb.assign(TSL.mix(alb, lc, line.mul(fine).mul(0.85)));
      });
      alb.assign(TSL.mix(alb, TSL.vec3(0.47, 0.46, 0.43).mul(TSL.float(0.85).add(grain.mul(0.25))), TSL.smoothstep(hw.sub(0.42), hw.sub(0.42).add(px), across)));
      emit.assign(alb.mul(TSL.vec3(1.0, 0.74, 0.44)).mul(uLit.mul(1.5).mul(TSL.step(0.5, vK.w))));
    }).ElseIf(kind.lessThan(1.5).or(kind.greaterThan(5.5)), () => {
      // ---- concrete, streaked by the weather; the deck's outer face is a slab over girders set back in its shade
      alb.mulAssign(TSL.select(vK.z.lessThan(0.5), TSL.float(0.8).add(streak.mul(0.3)).add(mott.sub(0.5).mul(0.14)), TSL.float(0.85).add(grain.mul(0.3))));
      TSL.If(kind.greaterThan(5.5), () => {
        const under = TSL.smoothstep(-0.62, -0.5, uv.y).oneMinus();
        alb.mulAssign(TSL.mix(1.0, 0.72, under));
        open.assign(TSL.mix(1.0, 0.3, under));
        occl.assign(TSL.mix(1.0, 0.75, under));
      }).Else(() => {
        open.assign(vK.y.div(255.0));
        occl.assign(TSL.float(0.55).add(open.mul(0.45)));
      });
    }).ElseIf(kind.lessThan(2.5), () => {
      alb.mulAssign(TSL.float(0.6).add(grain.mul(0.2)));
      open.assign(0.0);
      occl.assign(0.5);
    }).ElseIf(kind.lessThan(3.5), () => {
      alb.mulAssign(TSL.float(0.85).add(grain.mul(0.3)));
    }).ElseIf(kind.lessThan(4.5), () => {
      // ---- a railroad: ballast, sleepers, two rails
      const across = TSL.abs(uv.x);
      alb.mulAssign(TSL.float(0.75).add(grain.mul(0.5)));
      alb.assign(TSL.mix(alb, TSL.vec3(0.15, 0.125, 0.11), TSL.step(across, 1.3).mul(TSL.step(0.55, TSL.fract(uv.y.div(0.6)))).mul(TSL.float(1.0).sub(TSL.smoothstep(0.08, 0.3, px))).mul(0.8)));
      alb.assign(TSL.mix(alb, TSL.vec3(0.10, 0.09, 0.085), TSL.step(across, 1.3).mul(TSL.smoothstep(0.08, 0.3, px)).mul(0.35)));
      alb.assign(TSL.mix(alb, TSL.vec3(0.33, 0.30, 0.28), TSL.float(1.0).sub(TSL.smoothstep(0.05, px.add(0.05), TSL.abs(across.sub(0.72)))).mul(TSL.float(1.0).sub(TSL.smoothstep(0.3, 1.2, px)))));
    }).Else(() => {
      alb.mulAssign(TSL.float(0.85).add(grain.mul(0.25)).mul(TSL.mix(0.8, 1.0, TSL.smoothstep(0.02, 0.05, TSL.abs(TSL.fract(uv.y.div(3.0)).sub(0.5))))));
    });

    const ndl = TSL.max(TSL.dot(N, ENV.uSunDir), 0.0);
    const amb = TSL.mix(ENV.uAmbGround, ENV.uAmbSky, N.y.mul(0.5).add(0.5))
      .mul(TSL.float(1.0).sub(vLight.y.mul(0.5))).mul(occl)
      .add(ENV.uSunCol.mul(TSL.max(ENV.uSunDir.y, 0.0)).mul(vLight.x).mul(0.10).mul(TSL.float(1.0).sub(N.y.mul(0.5)).sub(N.y.mul(N.y).mul(0.5))).mul(TSL.vec3(1.0, 0.95, 0.82)));
    const sunLit = vLight.x.mul(localShadowTSL(vWorld.add(N.mul(0.35)))).mul(TSL.mix(open, TSL.select(kind.greaterThan(5.5), open, TSL.float(1.0)), sunMapCoverTSL(vWorld)));
    const col = alb.mul(ENV.uSunCol.mul(ndl).mul(sunLit).add(amb).add(localLightTSL(vWorld, N))).add(emit).toVar();
    const paraGlow = TSL.select(
      kind.greaterThan(5.5),
      TSL.smoothstep(-1.2, 0.3, uv.y).mul(0.09),
      TSL.select(kind.lessThan(1.5).and(vK.y.greaterThan(200.0)), TSL.float(0.16), TSL.float(0.012))
    );
    col.addAssign(alb.mul(TSL.vec3(1.0, 0.7, 0.4)).mul(uLit.mul(TSL.step(0.5, kind)).mul(TSL.step(0.5, vK.w)).mul(paraGlow)));
    const outc = applyAtmosphereTSL(col, TSL.cameraPosition, vWorld);
    return TSL.vec4(finiteVec3(outc), 1.0);
  })();
  mat.uniforms = { uCityLit: uLit };
  return mat;
}

// The shade under a deck, as strips on the ground.
function makeBridgeShadeMaterial(uShade) {
  const vWorld = TSL.varying(TSL.vec3(0.0), 'vBshWorld').setInterpolation('perspective', 'centroid');
  const vS = TSL.varying(TSL.vec2(0.0), 'vBshS').setInterpolation('perspective', 'centroid');
  const vLit = TSL.varying(TSL.float(1.0), 'vBshLit');
  const vH = TSL.varying(TSL.vec2(0.0), 'vBshH').setInterpolation('flat');

  const mat = tslMaterial({
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -8,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.SrcAlphaFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });

  mat.vertexNode = TSL.Fn(() => {
    const aS = TSL.attribute('aS', 'vec4');
    const wp = TSL.modelWorldMatrix.mul(TSL.vec4(TSL.positionLocal, 1.0)).toVar();
    wp.xz.subAssign(ENV.uSunDir.xz.mul(aS.w.mul(aS.y.div(TSL.max(ENV.uSunDir.y, 0.1)))));
    vWorld.assign(wp.xyz);
    vS.assign(TSL.vec2(aS.x, aS.z));
    vH.assign(aS.yw);
    vLit.assign(terrainShadowTSL(wp.xyz, regionHeightTSL(wp.xz)).mul(TSL.float(1.0).sub(cloudShadowTSL(wp.xyz).mul(0.9))));
    return TSL.cameraProjectionMatrix.mul(TSL.cameraViewMatrix).mul(wp);
  })();

  mat.fragmentNode = TSL.Fn(() => {
    const w = vS.y;
    const px = TSL.max(TSL.fwidth(vS.x).mul(w), 0.05);
    const down = vH.y.greaterThan(0.5);
    const soft = TSL.max(px, TSL.select(down, TSL.float(0.6).add(vH.x.mul(0.03)), TSL.float(1.6)));
    const edge = TSL.clamp(TSL.float(1.0).sub(TSL.abs(vS.x)).mul(w).div(soft), 0.0, 1.0);
    const W = TSL.vec3(0.25, 0.6, 0.15);
    const sun = TSL.dot(ENV.uSunCol, W).mul(TSL.max(ENV.uSunDir.y, 0.0)).mul(vLit);
    const sky = TSL.dot(ENV.uAmbSky, W);
    const aCast = uShade.x.mul(sun.div(sun.add(sky).add(1.0e-4))).mul(TSL.smoothstep(0.07, 0.2, ENV.uSunDir.y)).mul(TSL.float(1.0).sub(sunMapCoverTSL(vWorld)));
    const aUnder = uShade.y.mul(TSL.exp(vH.x.negate().div(16.0))).mul(edge);
    const a = TSL.select(down, aCast, aUnder).mul(edge).mul(TSL.dot(atmosphereTransmittanceTSL(TSL.cameraPosition, vWorld), TSL.vec3(0.3333)));
    TSL.If(a.greaterThan(0.003).not(), () => { TSL.Discard(); });
    return TSL.vec4(0.0, 0.0, 0.0, TSL.min(a, 1.0));
  })();
  mat.uniforms = { uShade };
  return mat;
}

// ------------------------------------------------------------------ the layer

const tmpC = new THREE.Color();

export class Cities {
  constructor(scene, renderer, quality = 'high') {
    this.renderer = renderer;
    this.group = new THREE.Group(); this.group.name = 'cities';
    this.group.matrixAutoUpdate = false; this.group.matrixWorldAutoUpdate = false;
    this.displayDirty = true; this._dispSig = -1;
    scene.add(this.group);
    this.uFade = uSharedVal(new THREE.Vector2(1550, 2000)); this.uLit = uSharedVal(0);
    this.uLevel = uVal(0); this.uViewH = uVal(1080);
    // wall materials: an empty array texture until the pictures arrive (loadFacades)
    const blank = new THREE.DataArrayTexture(new Uint8Array(4 * FAC_N).fill(128), 1, 1, FAC_N); blank.needsUpdate = true;
    this.uFacTex = uTexArray(blank); this.uFacOn = uSharedVal(0);
    this.uFacA = uArr(Array.from({ length: FAC_N }, () => new THREE.Vector4(1, 1, 0, 0)));
    this.uFacB = uArr(Array.from({ length: FAC_N }, () => new THREE.Vector4(1, 1, 1, 0)));
    this.loadFacades();
    this.material = makeBuildingMaterial(this.uFade, this.uLit, this.uFacTex, this.uFacA, this.uFacB, this.uFacOn);
    this.mats = [this.material];
    this.uRoadFade = uSharedVal(new THREE.Vector2(1200, 1900));
    this.roadMat = makeRoadMaterial(this.uRoadFade);
    /** Draw the roads near the aircraft? */
    this.roads = true;
    // The vehicles on them (world/traffic.js): lit like the roads they drive on.
    this.traffic = new Traffic(this.group);
    this.bridgeMat = makeBridgeMaterial(this.uLit);
    this.bridgeMats = [this.bridgeMat];
    this.uShade = uVal(new THREE.Vector2(0.9, 0.34)); this.uBridgeLamp = uVal(0);
    this.shadeMat = makeBridgeShadeMaterial(this.uShade);
    this.bridgeLampMat = makeBridgeLampMaterial(this.uBridgeLamp);
    /** Draw the bridges? (Off: no more are asked for, and those in the scene are hidden.) */
    this.bridges = true;
    this.waiting = [];                 // bridge jobs whose plan has come back, waiting for the ground under it to load
    this.lampMat = makeObstructionLampMaterial(this.uLevel);

    // the coverage map: footprints drawn from above, then spread a couple of meters so a tree's crown keeps clear of the eaves
    const target = () => new THREE.RenderTarget(COVER_N, COVER_N, { format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    this.coverRaw = target(); this.coverRT = target();
    this.coverCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 20000);
    this.coverScene = new THREE.Scene(); this.coverScene.matrixWorldAutoUpdate = false;
    this.coverMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff, side: THREE.DoubleSide, depthTest: false, depthWrite: false, blending: THREE.NoBlending });
    this.coverScene.overrideMaterial = this.coverMat;
    const tRaw = uTex(this.coverRaw.texture);
    const step = 1.25 / COVER_N;
    this.spreadMat = fsMaterial(TSL.Fn(() => {
      const uv = TSL.screenUV;
      const m = TSL.float(0.0).toVar();
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          m.assign(TSL.max(m, tRaw.sample(uv.add(TSL.vec2(i * step, j * step))).level(0).r));
        }
      }
      return TSL.vec4(m, 0.0, 0.0, 1.0);
    })(), { tRaw });
    this.quad = new FullscreenQuad();
    this.coverAt = [1e12, 1e12]; this.coverDirty = false; this.coverT = 0; this.coverHas = false;
    // the water map (see waterCoverTSL): the tiles' water meshes drawn white from above, when the camera has moved on or a tile has come or gone
    this.waterRT = new THREE.RenderTarget(WATER_N, WATER_N, { format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    this.waterMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff, side: THREE.DoubleSide, depthTest: false, depthWrite: false, blending: THREE.NoBlending });
    this.waterMid = [1e12, 1e12]; this.waterDirty = false; this.waterT = 0;
    ENV.tWaterCover.value = this.waterRT.texture;
    ENV.tBldCover.value = this.coverRT.texture;

    this.tiles = new Map();            // key -> tile
    this.info = new Map();             // key -> { tall, total }: what each tile turned out to hold (kept while the world stands)
    this.sky = new Map();              // key -> { tx, ty, depth }: tiles looked at for the skyline
    this.jobs = new Map();             // id -> { tile, level, quad, gen, t0 }
    this.queue = [];                   // wanted and not yet asked for
    this.staging = [];                 // built, on their way to the GPU
    this.grave = [];                   // [frame, geometry]
    this.gen = 0; this.nextId = 1; this.frame = 0; this.planT = 0; this.last = new THREE.Vector3(1e12, 0, 0);
    this.fails = 0; this.pauseUntil = 0; this.enabled = true; this.warned = false;
    this.stats = { bytes: 0, fetched: 0, built: 0, failed: 0, fetchMs: 0, parseMs: 0, buildMs: 0, maxBuildMs: 0, tris: 0, verts: 0, gpuBytes: 0, meshes: 0,
      bridge: { tris: 0, verts: 0, gpuBytes: 0, meshes: 0, count: 0, built: 0, planMs: 0, buildMs: 0, maxMs: 0, extraTiles: 0, extraBytes: 0, late: 0 } };
    this.setQuality(quality);
    this.layout();
    this.worker = null;
    try {
      this.worker = new Worker(new URL('./cities.worker.js', import.meta.url), { type: 'module' });
      const fail = (e) => {
        console.warn('City worker failed:', e?.message || e);
        this.enabled = false;
        this.jobs.clear(); this.queue.length = 0; this.waiting.length = 0; this.staging.length = 0;
      };
      this.worker.onmessage = (e) => this.onMessage(e.data);
      this.worker.onerror = fail;
      this.worker.onmessageerror = fail;
    } catch (e) { console.warn('Cities are off (no worker):', e.message); this.enabled = false; }
  }

  /** Take the tiles from another server of the same schema (the address of its TileJSON), a mirror of one's own say. */
  setSource(url) { this.worker?.postMessage({ type: 'source', url }); this.pauseUntil = 0; this.fails = 0; }

  /**
   * Fetch the wall materials (public/facades: photographed surfaces and facades from ambientCG, CC0) into one array
   * texture, a layer each with its mipmaps. Until they are in, and if they never arrive, walls are drawn as before.
   */
  async loadFacades() {
    let L = [];
    try {
      const mr = await fetch(`${FACADE_URL}manifest.json`);
      if (!mr.ok) throw new Error('HTTP ' + mr.status);
      const man = await mr.json(), S = man.size; L = man.layers.slice(0, FAC_N);
      const data = new Uint8Array(S * S * 4 * FAC_N).fill(128);
      const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(2 * S, S) : Object.assign(document.createElement('canvas'), { width: 2 * S, height: S });
      const cx = cv.getContext('2d', { willReadFrequently: true });
      await Promise.all(L.map(async (l, i) => {
        const r = await fetch(FACADE_URL + l.file);
        if (!r.ok) throw new Error(`${l.file}: HTTP ${r.status}`);
        l.bmp = await createImageBitmap(await r.blob()); l.i = i;
      }));
      for (const l of L) {
        cx.clearRect(0, 0, 2 * S, S); cx.drawImage(l.bmp, 0, 0); l.bmp.close(); l.bmp = null;
        const px = cx.getImageData(0, 0, 2 * S, S).data, out = data.subarray(l.i * S * S * 4, (l.i + 1) * S * S * 4), fac = l.kind === 'facade';
        for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
          const a = (y * 2 * S + x) * 4, o = (y * S + x) * 4;
          out[o] = px[a]; out[o + 1] = px[a + 1]; out[o + 2] = px[a + 2]; out[o + 3] = fac ? px[a + S * 4] : 0;     // (the mask is the right-hand half)
        }
        this.uFacA.array[l.i].set(l.w, l.h, l.cols, l.rows);
        this.uFacB.array[l.i].set(Math.max(l.mean[0], 0.01), Math.max(l.mean[1], 0.01), Math.max(l.mean[2], 0.01), l.kind === 'facade' ? (l.glassTint ? 1 : 0) : l.strength ?? 0.6);
      }
      const t = new THREE.DataArrayTexture(data, S, S, FAC_N);
      t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType; t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.RepeatWrapping; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = true;
      t.anisotropy = this.renderer?.getMaxAnisotropy?.() ?? this.renderer?.capabilities?.getMaxAnisotropy?.() ?? 16;
      t.needsUpdate = true;
      this.uFacTex.value.dispose(); this.uFacTex.value = t; this.uFacOn.value = 1;
    } catch (e) { console.warn('wall materials not loaded', e); }
    finally { for (const l of L) if (l.bmp) { l.bmp.close(); l.bmp = null; } }
  }

  /** 'low' | 'med' | 'high' | 'ultra': how far each level of detail reaches. */
  setQuality(level) {
    const t = TIERS[level] || TIERS.med;
    this.R0 = t.R0; this.R1 = t.R1; this.SKY = t.SKY;
    this.RB = t.R1 + BRIDGE_FAR; this.RBN = t.R0 + 300;
    this.uFade.value.set(t.R0 - FADE, t.R0);
    this.uRoadFade.value.set(t.R0 * 0.6, t.R0 * 0.95);
  }

  /** The tile grid in the world as it is now. */
  layout() {
    this.mpp = metersPerPixel(Z); this.size = 256 * this.mpp;
    this.px0 = pixelX(0, Z); this.py0 = pixelY(0, Z);
  }
  tileX(x) { return Math.floor((this.px0 + x / this.mpp) / 256); }
  tileY(z) { return Math.floor((this.py0 + z / this.mpp) / 256); }
  key(tx, ty) { return tx * 32768 + ty; }

  /** Let go of everything: the window of the world is about to move (or has), and tile-local meters with it. */
  reset() {
    this.gen++;
    for (const t of this.tiles.values()) this.dropTile(t);
    this.traffic.clear();
    this.tiles.clear(); this.info.clear(); this.sky.clear(); this.jobs.clear(); this.queue.length = 0; this.staging.length = 0; this.waiting.length = 0;
    this.worker?.postMessage({ type: 'forget' });
    this.layout();
    this.planT = 0; this.last.set(1e12, 0, 0);
    this.coverAt = [1e12, 1e12]; this.coverDirty = true; this.coverT = 0;
    this.waterMid = [1e12, 1e12]; this.waterDirty = true; this.waterT = 0;
    ENV.uBldCover.value.w = 0; ENV.uWaterCover.value.w = 0;
  }

  // ---------------------------------------------------------------- tiles and levels

  tile(tx, ty) {
    const k = this.key(tx, ty);
    let t = this.tiles.get(k);
    if (!t) {
      const x0 = (tx * 256 - this.px0) * this.mpp, z0 = (ty * 256 - this.py0) * this.mpp;
      t = { key: k, tx, ty, x0, z0, mid: null, tall: null, bn: null, bf: null, near: [null, null, null, null], want: 0, dist: 0, mask: [-1, -1] };
      this.tiles.set(k, t);
    }
    return t;
  }

  level(t, name, q) { return name === 'near' ? t.near[q] : t[name]; }
  setLevel(t, name, q, L) { if (name === 'near') t.near[q] = L; else t[name] = L; }

  dropLevel(t, name, q) {
    const L = this.level(t, name, q);
    if (!L) return;
    const bridge = name === 'bn' || name === 'bf';
    for (const m of L.meshes) { const s = bridge ? this.stats.bridge : this.stats; this.group.remove(m); m.visible = false; this.grave.push([this.frame, m.geometry]); s.tris -= m.userData.tris; s.verts -= m.userData.verts; s.gpuBytes -= m.userData.bytes; s.meshes--; }
    if (L.lamps) { this.group.remove(L.lamps); L.lamps.geometry.dispose(); }
    if (L.road) { this.group.remove(L.road); L.road.geometry.dispose(); }
    if (L.cars) { this.traffic.remove(L.cars); L.cars = null; }
    if (L.water) { L.water.geometry.dispose(); L.water = null; this.waterDirty = true; }
    if (L.shade) { this.group.remove(L.shade); L.shade.geometry.dispose(); }
    if (bridge && L.state === 'ready') this.stats.bridge.count -= L.count || 0;
    if (name === 'near' || bridge) this.coverDirty = true;
    if (!bridge) this.builtCount = (this.builtCount || 0) + 1;       // lets others notice that buildings have arrived (main.js refreshes the baked shadows)
    L.dead = true;
    this.setLevel(t, name, q, null);
  }
  dropTile(t) { this.dropLevel(t, 'mid'); this.dropLevel(t, 'tall'); this.dropLevel(t, 'bn'); this.dropLevel(t, 'bf'); for (let q = 0; q < 4; q++) this.dropLevel(t, 'near', q); }

  /** Heights of the ground on a grid over a square of a tile, from elevation of zoom `zoom` (or the best there is, when that never came). */
  groundGrid(t, lx, lz, span, n, zoom, late) {
    const x0 = t.x0 + lx, z0 = t.z0 + lz, step = span / (n - 1);
    const ready = dem.ensure(zoom, x0 + 12, z0 + 12, x0 + span - 12, z0 + span - 12, 6);
    if (!ready && !late) return null;
    const h = new Float32Array(n * n);
    if (ready) dem.sampleGrid(zoom, x0, z0, step, n, h, null);
    else for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h[j * n + i] = dem.heightAt(x0 + i * step, z0 + j * step);
    const flats = flatsIn(x0, z0, x0 + span, z0 + span);
    for (let j = 0, k = 0; j < n; j++) for (let i = 0; i < n; i++, k++) { const v = h[k] > 0 ? h[k] : 0; h[k] = flats.length ? applyFlats(flats, x0 + i * step, z0 + j * step, v) : v; }
    return { n, x0: lx, z0: lz, step, h };
  }

  /** Squares of ground to keep free of buildings and roads besides the airports: [x0, z0, x1, z1] in world meters each
   *  (a launch pad, which brings its own structures: space/mission.js). Tiles already built are built again. */
  setKeepClear(list) {
    const key = JSON.stringify(list.map((b) => b.map(Math.round)));
    if (key === this.keepKey) return;
    this.keepKey = key; this.keepClear = list;
    this.reset();
  }

  /** Where buildings must not stand in a tile: inside an airport's boundary (the airfield draws its own), or on ground asked to be kept clear. */
  skipFor(t) {
    const rings = [], boxes = [], s = this.size;
    for (const b of this.keepClear || []) if (!(b[0] > t.x0 + s || b[2] < t.x0 || b[1] > t.z0 + s || b[3] < t.z0)) boxes.push(b[0] - t.x0, b[1] - t.z0, b[2] - t.x0, b[3] - t.z0);
    for (const a of AIRPORTS) {
      const b = a.box;
      if (!b || b[0] > t.x0 + s || b[2] < t.x0 || b[1] > t.z0 + s || b[3] < t.z0) continue;
      if (a.fence && a.fence.length >= 6) { const r = new Float32Array(a.fence.length); for (let i = 0; i < r.length; i += 2) { r[i] = a.ox + a.fence[i] - t.x0; r[i + 1] = a.oz + a.fence[i + 1] - t.z0; } rings.push(r); }
      else for (const bd of a.buildings) { let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity; for (let i = 0; i < bd.p.length; i += 2) { x0 = Math.min(x0, bd.p[i]); x1 = Math.max(x1, bd.p[i]); z0 = Math.min(z0, bd.p[i + 1]); z1 = Math.max(z1, bd.p[i + 1]); } boxes.push(a.ox + x0 - t.x0 - 6, a.oz + z0 - t.z0 - 6, a.ox + x1 - t.x0 + 6, a.oz + z1 - t.z0 + 6); }
    }
    return { rings, boxes: Float32Array.from(boxes) };
  }

  /** Ask the worker for a level of a tile. False if the ground under it is not loaded yet (it has been asked for). */
  request(t, name, q, now) {
    const half = this.size / 2;
    const L = this.level(t, name, q);
    if (name === 'bn' || name === 'bf') {
      // bridges, first step: the worker puts them together and says where it needs the ground (see ground())
      const id = this.nextId++;
      this.jobs.set(id, { tile: t, level: name, quad: 0, gen: this.gen, L });
      L.state = 'building';
      this.worker.postMessage({ type: 'bplan', id, key: t.key, z: Z, x: t.tx, y: t.ty, level: name, size: this.size });
      return true;
    }
    const late = now - L.since > 3500;
    const ground = name === 'near' ? this.groundGrid(t, (q & 1) * half, (q >> 1) * half, half, 65, dem.MAX_Z, late)
      : this.groundGrid(t, 0, 0, this.size, name === 'mid' ? 65 : 33, name === 'mid' ? (t.dist < 4500 ? 13 : 12) : 11, late);
    if (!ground) return false;
    const id = this.nextId++;
    this.jobs.set(id, { tile: t, level: name, quad: q, gen: this.gen, L });
    L.state = 'building';
    this.worker.postMessage({ type: 'build', id, key: t.key, z: Z, x: t.tx, y: t.ty, level: name, quad: q, size: this.size, ground, skip: this.skipFor(t) }, [ground.h.buffer]);
    return true;
  }

  onMessage(m) {
    const job = this.jobs.get(m.id);
    if (!job) return;
    this.jobs.delete(m.id);
    const { tile: t, level: name, quad: q, L } = job;
    if (job.gen !== this.gen || L.dead) return;
    const now = performance.now();
    if (m.type === 'failed') {
      this.stats.failed++; this.fails++;
      L.state = 'failed'; L.tries = (L.tries || 0) + 1; L.retry = now + Math.min(60000, 4000 * 2 ** L.tries);
      if (this.fails >= 5) {            // the server is not answering: leave it alone for a while, and say so once
        this.pauseUntil = now + 30000; this.fails = 0;
        if (!this.warned) { this.warned = true; console.warn('Buildings could not be fetched (' + m.error + '): carrying on without them, and trying again every half minute.'); }
      }
      return;
    }
    this.fails = 0; this.warned = false;
    const s = this.stats;
    if (m.bytes) { s.bytes += m.bytes; s.fetched += m.fetched || 1; s.fetchMs += m.ms.fetch; s.parseMs += m.ms.parse; }
    if (m.total !== undefined || m.bridges !== undefined) this.learn(t, m.tall, m.total, m.bridges, m.water);
    if (m.type === 'bplan' || m.bridge) {
      if (m.waterMesh) L.waterData = m.waterMesh;
      const b = s.bridge;
      if (m.extra) { b.extraTiles += m.extra; b.extraBytes += m.extraBytes; }
      if (m.type === 'bplan') {
        // the plan is back: the job waits (holding no place in the queue) until the ground under it has loaded
        b.planMs += m.ms.build; L.planMs = m.ms.build;
        this.waiting.push({ id: m.id, tile: t, level: name, gen: job.gen, L, pts: m.pts, since: now, cells: null });
        return;
      }
      if (m.coll) { b.built++; b.buildMs += m.ms.build; const all = m.ms.build + (L.planMs || 0); if (all > b.maxMs) b.maxMs = all; }
      L.data = m.chunks; L.coll = m.coll; L.shadeData = m.shade; L.lampData = m.lamps; L.count = m.count; L.staged = 0; L.state = 'staging';
      this.staging.push({ t, name, q, L });
      return;
    }
    s.built++; s.buildMs += m.ms.build; if (m.ms.build + m.ms.parse > s.maxBuildMs) s.maxBuildMs = m.ms.build + m.ms.parse;
    L.data = m.chunks; L.foot = m.foot; L.lights = m.lights; L.roadData = m.roads; L.count = m.count; L.staged = 0; L.state = 'staging';
    this.staging.push({ t, name, q, L });
  }

  /**
   * A tile has shown what it holds: where there are towers, look at its neighbors too. (A bridge job says nothing of
   * the buildings when they come from another source than its tile: what is known of them is kept.)
   */
  learn(t, tall, total, bridges = 0, water = 0) {
    const had = this.info.get(t.key);
    if (total === undefined && had) { tall = had.tall; total = had.total; }
    this.info.set(t.key, { tall, total, bridges, water });
    const e = this.sky.get(t.key);
    if (tall >= 1 && !e) this.sky.set(t.key, { tx: t.tx, ty: t.ty, depth: 4 });
    const depth = e ? e.depth : 4;
    if (tall >= 2 && depth < 7) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const k = this.key(t.tx + dx, t.ty + dy); if (!this.sky.has(k)) this.sky.set(k, { tx: t.tx + dx, ty: t.ty + dy, depth: depth + 1 }); }
  }

  /**
   * Bridges, second step: once the elevation under a plan's points has loaded (or has been waited for long enough),
   * read the ground there and send it to the worker, which then builds. The near level reads the finest
   * elevation; the far level what the mid buildings of the tile stand on.
   */
  ground(now) {
    const s = this.size;
    for (let i = 0; i < this.waiting.length; i++) {
      const w = this.waiting[i], t = w.tile, p = w.pts, n = p.length / 2;
      if (w.gen !== this.gen || w.L.dead) { this.waiting.splice(i--, 1); continue; }
      const zoom = w.level === 'bn' ? dem.MAX_Z : t.dist < 4500 ? 13 : 12, late = now - w.since > 3500;
      if (!w.cells) {
        // where the points lie: this tile, and here and there beyond it (a bridge that runs on into the next)
        const seen = new Set(); w.cells = []; w.box = [Infinity, Infinity, -Infinity, -Infinity];
        for (let k = 0; k < n; k++) {
          const x = p[2 * k], z = p[2 * k + 1], b = w.box;
          if (x < b[0]) b[0] = x; if (x > b[2]) b[2] = x; if (z < b[1]) b[1] = z; if (z > b[3]) b[3] = z;
          if (x >= 0 && x <= s && z >= 0 && z <= s) continue;
          const key = Math.floor(x / 300) * 4096 + Math.floor(z / 300);
          if (!seen.has(key)) { seen.add(key); w.cells.push(x, z); }
        }
      }
      let ready = dem.ensure(zoom, t.x0 + Math.max(w.box[0], 0) - 30, t.z0 + Math.max(w.box[1], 0) - 30, t.x0 + Math.min(w.box[2], s) + 30, t.z0 + Math.min(w.box[3], s) + 30, 6);
      for (let k = 0; k < w.cells.length; k += 2) if (!dem.ensure(zoom, t.x0 + w.cells[k] - 160, t.z0 + w.cells[k + 1] - 160, t.x0 + w.cells[k] + 160, t.z0 + w.cells[k + 1] + 160, 7)) ready = false;
      if (!ready && !late) continue;
      if (!ready) this.stats.bridge.late++;
      const h = new Float32Array(n), flats = flatsIn(t.x0 + w.box[0], t.z0 + w.box[1], t.x0 + w.box[2], t.z0 + w.box[3]);
      for (let k = 0; k < n; k++) { const x = t.x0 + p[2 * k], z = t.z0 + p[2 * k + 1], v = Math.max(dem.heightAt(x, z, zoom), 0); h[k] = flats.length ? applyFlats(flats, x, z, v) : v; }
      this.jobs.set(w.id, { tile: t, level: w.level, quad: 0, gen: w.gen, L: w.L });
      this.worker.postMessage({ type: 'bbuild', id: w.id, h, detail: w.level === 'bn' ? 0 : 1 }, [h.buffer]);
      this.waiting.splice(i--, 1);
    }
  }

  /** Hand the next chunks of built levels to the GPU, a bounded number of bytes a frame; show a level once all of it is there. */
  stage() {
    let budget = UPLOAD;
    for (let i = 0; i < this.staging.length; i++) {
      const S = this.staging[i], L = S.L, t = S.t;
      if (L.dead) { this.staging.splice(i--, 1); continue; }
      while (L.staged < L.data.length && budget > 0) {
        const c = L.data[L.staged];
        const bytes = c.verts * 28 + c.idx.length * 2;
        if (!uploads.take(bytes)) break;
        const t0 = performance.now();
        L.staged++;
        const g = new THREE.BufferGeometry();
        const attr = (name, arr, size, norm) => { const a = new THREE.BufferAttribute(arr, size, norm); a.onUpload(function () { this.array = null; }); g.setAttribute(name, a); };      // the GPU's copy is the only one kept
        attr('position', c.pos, 3, false); attr('aN', c.nrm, 4, true); attr('aUV', c.uv, 2, false); attr('aCol', c.col, 4, true); attr('aK', c.k, 4, false);
        const ix = new THREE.BufferAttribute(c.idx, 1); ix.onUpload(function () { this.array = null; }); g.setIndex(ix);
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(c.bounds[0], c.bounds[1], c.bounds[2]), c.bounds[3] + 2);
        const bridge = S.name === 'bn' || S.name === 'bf';
        const mesh = new THREE.Mesh(g, bridge ? this.bridgeMats : this.mats);
        mesh.position.set(t.x0, 0, t.z0); mesh.matrixAutoUpdate = false; mesh.updateMatrix(); mesh.updateMatrixWorld(true);
        mesh.frustumCulled = false;              // for its first frame: in the scene with nothing to draw, so its buffers go up now
        mesh.userData = { ranges: c.ranges, mask: 0, tris: c.tris, verts: c.verts, bytes, cityCaster: false };
        this.group.add(mesh); L.meshes.push(mesh);
        const s = bridge ? this.stats.bridge : this.stats; s.tris += c.tris; s.verts += c.verts; s.gpuBytes += bytes; s.meshes++;
        budget -= bytes; uploads.spend(performance.now() - t0); L.stagedAt = this.frame;
      }
      if (L.staged < L.data.length) break;                    // out of budget: the rest next frame
      if (this.frame <= L.stagedAt) continue;                 // its last chunk went in this frame: shown from the next
      for (const m of L.meshes) m.frustumCulled = true;
      if (L.lights && L.lights.length && S.name !== 'near') {
        const n = L.lights.length / 4, pos = new Float32Array(n * 3), fl = new Float32Array(n);
        for (let k = 0; k < n; k++) { pos[k * 3] = L.lights[k * 4]; pos[k * 3 + 1] = L.lights[k * 4 + 1]; pos[k * 3 + 2] = L.lights[k * 4 + 2]; fl[k] = L.lights[k * 4 + 3]; }
        const g = makePointQuadGeo();
        g.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
        g.setAttribute('aFlash', new THREE.InstancedBufferAttribute(fl, 1));
        g.instanceCount = n;
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(this.size / 2, 500, this.size / 2), this.size + 800);
        L.lamps = new THREE.Mesh(g, this.lampMat); L.lamps.position.set(t.x0, 0, t.z0); L.lamps.matrixAutoUpdate = false; L.lamps.updateMatrix(); L.lamps.updateMatrixWorld(true);
        L.lamps.visible = false; L.lamps.renderOrder = 5;
        this.group.add(L.lamps);
      }
      if (L.roadData) {
        const d = L.roadData, g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(d.pos, 3)); g.setAttribute('aR', new THREE.BufferAttribute(d.ar, 3)); g.setIndex(new THREE.BufferAttribute(d.idx, 1));
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(d.bounds[0], d.bounds[1], d.bounds[2]), d.bounds[3]);
        L.road = new THREE.Mesh(g, this.roadMat); L.road.position.set(t.x0, 0, t.z0); L.road.matrixAutoUpdate = false; L.road.updateMatrix(); L.road.updateMatrixWorld(true);
        L.road.renderOrder = -8; L.road.visible = false;
        this.group.add(L.road);
        if (d.paths) L.cars = this.traffic.add(d.paths, t.x0, t.z0, Math.round(t.x0 * 0.37 + t.z0 * 0.91 + d.bounds[0] * 3 + d.bounds[2] * 7));
      }
      if (L.waterData) {
        // the tile's water, for the water map (never in the scene itself)
        const d = L.waterData, p3 = new Float32Array((d.pos.length / 2) * 3), g = new THREE.BufferGeometry();
        for (let i = 0, o = 0; i < d.pos.length; i += 2, o += 3) { p3[o] = d.pos[i]; p3[o + 2] = d.pos[i + 1]; }
        g.setAttribute('position', new THREE.BufferAttribute(p3, 3)); g.setIndex(new THREE.BufferAttribute(d.idx, 1));
        const m = L.water = new THREE.Mesh(g, this.waterMat);
        m.position.set(t.x0, 0, t.z0); m.matrixAutoUpdate = false; m.updateMatrix(); m.updateMatrixWorld(true); m.frustumCulled = false;
        L.waterData = null; this.waterDirty = true;
      }
      if (L.shadeData) {
        // the strips of shade on the ground under the decks
        const d = L.shadeData, g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(d.pos, 3)); g.setAttribute('aS', new THREE.BufferAttribute(d.a, 4)); g.setIndex(new THREE.BufferAttribute(d.idx, 1));
        g.computeBoundingSphere(); g.boundingSphere.radius += 400;          // (the cast shadow lies down-sun of where the strip is)
        const m = L.shade = new THREE.Mesh(g, this.shadeMat);
        m.position.set(t.x0, 0, t.z0); m.matrixAutoUpdate = false; m.updateMatrix(); m.updateMatrixWorld(true); m.renderOrder = -7; m.visible = false; this.group.add(m);
      }
      if (L.lampData && L.lampData.length) {
        const g = makePointQuadGeo();
        g.setAttribute('aPos', new THREE.InstancedBufferAttribute(L.lampData, 3));
        g.instanceCount = L.lampData.length / 3;
        const box = new THREE.Box3();
        const pt = new THREE.Vector3();
        for (let k = 0; k < L.lampData.length; k += 3) box.expandByPoint(pt.set(L.lampData[k], L.lampData[k + 1], L.lampData[k + 2]));
        g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
        L.lamps = new THREE.Mesh(g, this.bridgeLampMat); L.lamps.position.set(t.x0, 0, t.z0); L.lamps.matrixAutoUpdate = false; L.lamps.updateMatrix(); L.lamps.updateMatrixWorld(true);
        L.lamps.visible = false; L.lamps.renderOrder = 5;
        this.group.add(L.lamps);
      }
      if (L.coll) this.stats.bridge.count += L.count || 0;
      L.data = null; L.lights = null; L.roadData = null; L.shadeData = null; L.lampData = null; L.state = 'ready';
      if (S.name !== 'tall') this.coverDirty = true;
      this.displayDirty = true;
      this.staging.splice(i--, 1);
    }
  }

  /** Show quarters `mask` (bits 0..3) of a level's meshes. */
  show(L, mask, caster) {
    for (const m of L.meshes) {
      const u = m.userData;
      u.cityCaster = caster && mask !== 0;
      if (u.mask === mask) continue;
      u.mask = mask;
      const g = m.geometry; g.clearGroups();
      let start = -1, count = 0;
      for (let q = 0; q < 4; q++) {
        const s = u.ranges[q * 2], c = u.ranges[q * 2 + 1];
        if (!(mask & (1 << q)) || !c) continue;
        if (start >= 0 && start + count === s) count += c;
        else { if (count) g.addGroup(start, count, 0); start = s; count = c; }
      }
      if (count) g.addGroup(start, count, 0);
      m.visible = g.groups.length > 0;
    }
  }

  // ---------------------------------------------------------------- what is wanted

  /** Work out which tiles are wanted at which level, drop what has been left behind, and line up the requests. */
  plan(cam, agl) {
    const s = this.size, R0 = this.R0, R1 = this.R1, SKY = this.SKY, half = s / 2, RB = this.RB, RBN = this.RBN;
    const cx = this.tileX(cam.x), cy = this.tileY(cam.z), n = Math.ceil((RB + 1500) / s) + 1;
    const rect = (x0, z0, w) => Math.hypot(Math.max(x0 - cam.x, 0, cam.x - x0 - w), Math.max(z0 - cam.z, 0, cam.z - z0 - w));
    for (const t of this.tiles.values()) t.want = 0;
    const inWorld = (t) => Math.abs(t.x0 + half) < LAND_HALF + 12000 && Math.abs(t.z0 + half) < LAND_HALF + 12000;
    // bits of want: 1 mid, 2 tall, 16 << q near; 4 keep mid, 8 keep tall, 256 << q keep near; bridges: 4096 far, 8192 keep it, 16384 near, 32768 keep it
    for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) {
      const tx = cx + i, ty = cy + j, x0 = (tx * 256 - this.px0) * this.mpp, z0 = (ty * 256 - this.py0) * this.mpp;
      const d = rect(x0, z0, s);
      if (d > RB + 1500) continue;
      const known = this.info.get(this.key(tx, ty));
      const noBld = d > R1 + 1500 || (known && known.total === 0), noBr = known && !known.bridges && !known.water;      // (a tile's water rides with its far bridges)
      if (noBld && noBr) continue;                              // open country: nothing to draw, nothing to ask again
      const t = this.tile(tx, ty);
      if (!inWorld(t)) continue;
      t.dist = d;
      if (!noBld) {
        t.want |= d < R1 ? 1 | 4 : 4;
        for (let q = 0; q < 4; q++) {
          const dq = Math.hypot(rect(x0 + (q & 1) * half, z0 + (q >> 1) * half, half), agl);
          if (dq < R0) t.want |= (16 | 256) << q; else if (dq < R0 + 500) t.want |= 256 << q;
        }
      }
      if (!noBr) {
        t.want |= d < RB ? 4096 | 8192 : 8192;
        const dn = Math.hypot(d, agl);
        if (dn < RBN) t.want |= 16384 | 32768; else if (dn < RBN + 600) t.want |= 32768;
      }
    }
    // the skyline: the middle of every big town within reach, and wherever towers have turned up
    for (const town of townList()) {
      if (town.pop < SEED_POP || Math.hypot(town.x - cam.x, town.z - cam.z) > SKY) continue;
      const tx = this.tileX(town.x), ty = this.tileY(town.z), r = town.pop >= CORE_POP ? 1 : 0;
      for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) { const k = this.key(tx + i, ty + j); if (!this.sky.has(k)) this.sky.set(k, { tx: tx + i, ty: ty + j, depth: i || j ? 1 : 0 }); }
    }
    for (const [k, e] of this.sky) {
      const known = this.info.get(k);
      if (known && known.tall === 0) continue;
      const x0 = (e.tx * 256 - this.px0) * this.mpp, z0 = (e.ty * 256 - this.py0) * this.mpp, d = rect(x0, z0, s);
      if (d > SKY + 5000) continue;
      const t = this.tile(e.tx, e.ty);
      if (!inWorld(t)) continue;
      t.dist = d;
      // inside the mid range the mid level shows the towers; the tall level is made as the tile leaves it
      if (!(t.want & 1) || (t.mid && t.mid.state !== 'ready')) t.want |= d < SKY ? 2 | 8 : 8;
      else if (t.tall) t.want |= 8;
    }
    // drop, and queue
    this.queue.length = 0;
    const now = performance.now();
    const ask = (t, name, q, prio) => {
      let L = this.level(t, name, q);
      if (!L) { L = { state: 'queued', meshes: [], lamps: null, road: null, foot: null, since: now, dead: false }; this.setLevel(t, name, q, L); }
      if (L.state === 'queued' || (L.state === 'failed' && now > L.retry)) this.queue.push({ t, name, q, prio, L });
    };
    for (const t of this.tiles.values()) {
      if (!(t.want & 4) && t.mid) this.dropLevel(t, 'mid');
      if (!(t.want & 8) && t.tall) this.dropLevel(t, 'tall');
      for (let q = 0; q < 4; q++) if (!(t.want & (256 << q)) && t.near[q]) this.dropLevel(t, 'near', q);
      if (!(t.want & 8192) && t.bf) this.dropLevel(t, 'bf');
      if (!(t.want & 32768) && t.bn) this.dropLevel(t, 'bn');
      if (!t.want) { this.tiles.delete(t.key); continue; }
      if ((t.want & 4096) && this.bridges) ask(t, 'bf', 0, t.dist + 800);
      if ((t.want & 16384) && this.bridges) ask(t, 'bn', 0, t.dist + 150);
      if (t.want & 1) ask(t, 'mid', 0, t.dist + 500);
      if (t.want & 2) ask(t, 'tall', 0, 2500 + t.dist * 0.25);
      for (let q = 0; q < 4; q++) if (t.want & (16 << q)) ask(t, 'near', q, t.dist);
    }
    this.queue.sort((a, b) => a.prio - b.prio);
    this.displayDirty = true;
  }

  /** Send queued requests while the worker has room. */
  dispatch() {
    const now = performance.now();
    if (!this.worker || now < this.pauseUntil) return;
    this.ground(now);
    let i = 0;
    while (this.jobs.size < MAX_JOBS && i < this.queue.length) {
      const j = this.queue[i];
      if (j.L.dead || (j.L.state !== 'queued' && j.L.state !== 'failed')) { this.queue.splice(i, 1); continue; }
      if (this.request(j.t, j.name, j.q, now)) this.queue.splice(i, 1); else i++;
    }
  }

  /** Which level shows in each quarter of each tile; which meshes throw shadows. */
  display() {
    for (const t of this.tiles.values()) {
      let nearMask = 0, midMask = 0, tallMask = 0;
      const mid = t.mid && t.mid.state === 'ready', tall = t.tall && t.tall.state === 'ready';
      for (let q = 0; q < 4; q++) {
        const N = t.near[q];
        if (N && N.state === 'ready' && (t.want & (256 << q))) nearMask |= 1 << q;
        else if (mid) midMask |= 1 << q;
        else if (tall) tallMask |= 1 << q;
      }
      const close = t.dist < 2600;
      for (let q = 0; q < 4; q++) { const N = t.near[q]; if (N && N.state === 'ready') { this.show(N, nearMask & (1 << q) ? 15 : 0, close); if (N.road) N.road.visible = this.roads && !!(nearMask & (1 << q)); if (N.cars) N.cars.on = !!N.road?.visible; } }
      if (mid) this.show(t.mid, midMask, close);
      if (tall) this.show(t.tall, tallMask, false);
      const lampsOn = this.uLevel.value > 0;
      if (t.mid?.lamps) t.mid.lamps.visible = lampsOn && mid;
      if (t.tall?.lamps) t.tall.lamps.visible = lampsOn && tall && !mid;
      // bridges: the near level where it is wanted and ready, else the far one
      const bn = t.bn && t.bn.state === 'ready', bf = t.bf && t.bf.state === 'ready', useN = bn && !!(t.want & 32768);
      const showBridge = (L, on) => {
        if (!L || L.state !== 'ready') return;
        this.show(L, on ? 3 : 0, close);
        if (L.shade) L.shade.visible = on && (this.uShade.value.x > 0 || this.uShade.value.y > 0);
        if (L.lamps) L.lamps.visible = on && this.uBridgeLamp.value > 0;
      };
      showBridge(t.bn, bn && useN && this.bridges);
      showBridge(t.bf, bf && !useN && this.bridges);
    }
  }

  // ---------------------------------------------------------------- the coverage map

  /** Redraw the top-down map of where buildings stand, when the camera has moved a block or the near level has changed. */
  cover(cam) {
    const snap = 256, cx = Math.round(cam.x / snap) * snap, cz = Math.round(cam.z / snap) * snap;
    if (cx !== this.coverAt[0] || cz !== this.coverAt[1]) this.coverDirty = true;
    const now = performance.now();
    if (!this.coverDirty || now < this.coverT) return false;       // at most a couple of times a second
    this.coverT = now + 400; this.coverDirty = false; this.coverAt[0] = cx; this.coverAt[1] = cz;
    const W = COVER_N * COVER_M, r = this.renderer, list = [];
    const pushLevel = (L) => { if (L && L.state === 'ready') for (const m of L.meshes) if (m.visible) list.push(m); };
    for (const t of this.tiles.values()) {
      if (t.x0 > cx + W / 2 || t.x0 + this.size < cx - W / 2 || t.z0 > cz + W / 2 || t.z0 + this.size < cz - W / 2) continue;
      for (let q = 0; q < 4; q++) pushLevel(t.near[q]);
      pushLevel(t.mid); pushLevel(t.bn); pushLevel(t.bf);
    }
    this.coverHas = list.length > 0;
    ENV.uBldCover.value.set(cx, cz, 1 / W, this.coverHas ? 1 : 0);
    if (!this.coverHas) return false;                               // shaders ignore tBldCover when w === 0: skip 2 GPU passes
    const c = this.coverCam;
    c.left = -W / 2; c.right = W / 2; c.top = W / 2; c.bottom = -W / 2; c.near = 1; c.far = 20000; c.updateProjectionMatrix();
    c.position.set(cx, 12000, cz); c.up.set(0, 0, -1); c.lookAt(cx, 0, cz); c.updateMatrixWorld();
    const prev = r.getRenderTarget(), alpha = r.getClearAlpha(), auto = r.autoClear, sAuto = r.shadowMap.autoUpdate;
    r.getClearColor(tmpC); r.setClearColor(0x000000, 0); r.shadowMap.autoUpdate = false;
    r.autoClear = true;
    this.coverScene.children = list;
    r.setRenderTarget(this.coverRaw); r.render(this.coverScene, c);
    this.coverScene.children = [];
    this.quad.draw(r, this.spreadMat, this.coverRT);
    r.autoClear = auto; r.shadowMap.autoUpdate = sAuto; r.setClearColor(tmpC, alpha); r.setRenderTarget(prev);
    return true;
  }

  /** Draw the water map round the camera again, if the camera has moved a way or a tile's water has come or gone. */
  waterCover(cam) {
    const snap = 512, cx = Math.round(cam.x / snap) * snap, cz = Math.round(cam.z / snap) * snap;
    if (cx !== this.waterMid[0] || cz !== this.waterMid[1]) this.waterDirty = true;
    const now = performance.now();
    if (!this.waterDirty || now < this.waterT) return;
    this.waterT = now + 500; this.waterDirty = false; this.waterMid = [cx, cz];
    const W = WATER_N * WATER_M, r = this.renderer, list = [];
    for (const t of this.tiles.values()) {
      if (!t.bf?.water || t.x0 > cx + W / 2 || t.x0 + this.size < cx - W / 2 || t.z0 > cz + W / 2 || t.z0 + this.size < cz - W / 2) continue;
      list.push(t.bf.water);
    }
    ENV.uWaterCover.value.set(cx, cz, 1 / W, list.length ? 1 : 0);
    if (!list.length) return;                                       // shaders ignore tWaterCover when w === 0: skip GPU pass
    const c = this.coverCam;
    c.left = -W / 2; c.right = W / 2; c.top = W / 2; c.bottom = -W / 2; c.near = 1; c.far = 20000; c.updateProjectionMatrix();
    c.position.set(cx, 12000, cz); c.up.set(0, 0, -1); c.lookAt(cx, 0, cz); c.updateMatrixWorld();
    const prev = r.getRenderTarget(), alpha = r.getClearAlpha(), auto = r.autoClear, sAuto = r.shadowMap.autoUpdate;
    r.getClearColor(tmpC); r.setClearColor(0x000000, 0); r.shadowMap.autoUpdate = false;
    r.autoClear = true;
    this.coverScene.children = list;
    const over = this.coverScene.overrideMaterial; this.coverScene.overrideMaterial = this.waterMat;
    r.setRenderTarget(this.waterRT); r.render(this.coverScene, c);
    this.coverScene.children = []; this.coverScene.overrideMaterial = over;
    r.autoClear = auto; r.shadowMap.autoUpdate = sAuto; r.setClearColor(tmpC, alpha); r.setRenderTarget(prev);
  }

  // ---------------------------------------------------------------- questions

  /** Is this point on water the map draws (a river, a lake, the sea)? False where the tile's water has not loaded. */
  waterAt(x, z) {
    const t = this.tiles.get(this.key(this.tileX(x), this.tileY(z))), w = t?.bf?.water;
    if (!w) return false;
    const p = w.geometry.attributes.position.array, ix = w.geometry.index.array, px = x - t.x0, pz = z - t.z0;
    for (let i = 0; i < ix.length; i += 3) {
      const a = ix[i] * 3, b = ix[i + 1] * 3, c = ix[i + 2] * 3;
      const ax = p[a], az = p[a + 2], bx = p[b], bz = p[b + 2], cx = p[c], cz = p[c + 2];
      if ((px < ax && px < bx && px < cx) || (px > ax && px > bx && px > cx) || (pz < az && pz < bz && pz < cz) || (pz > az && pz > bz && pz > cz)) continue;
      const d1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz), d2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz), d3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
      if (!((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0))) return true;
    }
    return false;
  }

  /**
   * The building standing at a point of the world, if any: { top, base } heights (m) of its roof (the top of
   * whatever stands on it) and of the foot of its walls. Null where there is none, or none loaded.
   */
  buildingAt(x, z) {
    const t = this.tiles.get(this.key(this.tileX(x), this.tileY(z)));
    if (!t) return null;
    const lx = x - t.x0, lz = z - t.z0, q = (lx >= this.size / 2 ? 1 : 0) + (lz >= this.size / 2 ? 2 : 0);
    const N = t.near[q];
    const L = N && N.state === 'ready' ? N : t.mid && t.mid.state === 'ready' ? t.mid : t.tall && t.tall.state === 'ready' ? t.tall : null;
    const f = L && L.foot;
    if (!f) return null;
    const b = f.box, p = f.pts;
    let best = null;
    for (let i = 0, k = 0; k < b.length; i++, k += 7) {
      if (lx < b[k] || lx > b[k + 2] || lz < b[k + 1] || lz > b[k + 3]) continue;
      let c = false;
      for (let a = f.start[i], e = f.start[i + 1], j = e - 2; a < e; j = a, a += 2) if ((p[a + 1] > lz) !== (p[j + 1] > lz) && lx < p[a] + ((lz - p[a + 1]) / (p[j + 1] - p[a + 1])) * (p[j] - p[a])) c = !c;
      if (c && (!best || b[k + 4] > best.top)) best = { top: b[k + 4], base: b[k + 5] };
    }
    return best;
  }
  /** Height of the roof at a point, or -Infinity where no building stands. */
  roofAt(x, z) { const b = this.buildingAt(x, z); return b ? b.top : -Infinity; }
  /** Is this point (a THREE.Vector3, the aircraft's position) inside a building? `r`: clearance wanted above the roof (m). */
  hit(p, r = 1.2) {
    if (!this.tiles.size) return false;
    const b = this.buildingAt(p.x, p.z);
    this.lastHit = 'building';
    if (!!b && p.y < b.top + r && p.y > b.base) return true;
    if (this.bridgeHit(p, r)) { this.lastHit = 'bridge'; return true; }
    return false;
  }

  /**
   * Bridges near a point: calls seg(top, under, above, d, hw) for each stretch of deck the point lies over or under
   * (top: the running surface's height there, under: the depth of the structure below it, above: the height of
   * what stands on it, d: meters from the center line, hw: half its width) and pier(u, v, a, b, top) for each
   * pier near it (u, v: the point's place across and along the pier; a, b: the pier's half-sizes). Either may
   * return true to stop. Decks and piers of the tile's neighbors are looked at within reach of its edges.
   */
  bridgesNear(x, z, reach, seg, pier) {
    const s = this.size, tx = this.tileX(x), ty = this.tileY(z);
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const t = this.tiles.get(this.key(tx + i, ty + j));
      if (!t) continue;
      const L = t.bn && t.bn.state === 'ready' && t.bn.coll ? t.bn : t.bf && t.bf.state === 'ready' ? t.bf : null, C = L && L.coll;
      if (!C || !C.ids.length) continue;
      const lx = x - t.x0, lz = z - t.z0;
      if (lx < -reach || lz < -reach || lx > s + reach || lz > s + reach) continue;
      const G = C.G, cell = Math.min(G - 1, Math.max(0, Math.floor((lz / s) * G))) * G + Math.min(G - 1, Math.max(0, Math.floor((lx / s) * G)));
      const S = C.segs, P = C.piers, nSeg = S.length / 9;
      for (let k = C.start[cell]; k < C.start[cell + 1]; k++) {
        const id = C.ids[k];
        if (id < nSeg) {
          const o = id * 9, ex = S[o + 3] - S[o], ez = S[o + 4] - S[o + 1], l2 = ex * ex + ez * ez || 1, u = ((lx - S[o]) * ex + (lz - S[o + 1]) * ez) / l2;
          if (u < -0.01 || u > 1.01) continue;
          const d = Math.abs((lx - S[o]) * ez - (lz - S[o + 1]) * ex) / Math.sqrt(l2);
          if (d > S[o + 6] + reach) continue;
          if (seg && seg(S[o + 2] + (S[o + 5] - S[o + 2]) * u, S[o + 7], S[o + 8], d, S[o + 6], C)) return true;
        } else if (pier) {
          const o = (id - nSeg) * 7, dx = lx - P[o], dz = lz - P[o + 1], u = dx * P[o + 2] + dz * P[o + 3], v = -dx * P[o + 3] + dz * P[o + 2];
          if (Math.abs(u) > P[o + 4] + reach || Math.abs(v) > P[o + 5] + reach) continue;
          if (pier(u, v, P[o + 4], P[o + 5], P[o + 6])) return true;
        }
      }
    }
    return false;
  }
  /** Has this point (the aircraft) struck a bridge? The deck is a slab and the piers are piers: the air between and beneath them is free. */
  bridgeHit(p, r = 1.2) {
    const y = p.y;
    return this.bridgesNear(p.x, p.z, r,
      (top, under, above) => y < top + above + r && y > top - under - r,
      (u, v, a, b, top) => y < top + r);
  }
  /** Height of the highest bridge deck over a point that is no higher than `below` (m), or -Infinity where there is none. */
  deckAt(x, z, below = Infinity) {
    let best = -Infinity;
    this.bridgesNear(x, z, 0, (top) => { if (top <= below && top > best) best = top; return false; }, null);
    return best;
  }
  /** The bridge deck over a point, if any: { top, bottom } heights (m) of its running surface and of the underside of its structure (the highest, where decks are stacked). */
  bridgeAt(x, z) {
    let best = null;
    this.bridgesNear(x, z, 0, (top, under) => { if (!best || top > best.top) best = { top, bottom: top - under }; return false; }, null);
    return best;
  }
  /** Is there a building here? (For anything that places things on the ground from the main thread.) */
  covered(x, z) { return this.buildingAt(x, z) !== null; }
  /**
   * Raise a grid of ground heights to the roofs of the buildings that stand on it, for anything that marches a
   * height field toward the sun (world/groundlight.js fills its 40 m map from dem.sampleGrid the same way: with
   * this, a downtown throws its shadow across the land and the lower buildings for kilometers).
   * x0, z0: the first sample; step: spacing (m); n: samples a side; h: Float32Array(n * n), raised in place.
   * Only buildings at least minH meters high count. Returns how many samples were raised.
   */
  raise(x0, z0, step, n, h, minH = 18) {
    let raised = 0;
    const s = this.size, x1 = x0 + (n - 1) * step, z1 = z0 + (n - 1) * step;
    for (let ty = this.tileY(z0 - step); ty <= this.tileY(z1 + step); ty++) for (let tx = this.tileX(x0 - step); tx <= this.tileX(x1 + step); tx++) {
      const t = this.tiles.get(this.key(tx, ty));
      const L = t && (t.mid && t.mid.state === 'ready' ? t.mid : t.tall && t.tall.state === 'ready' ? t.tall : null);
      const f = L && L.foot;
      if (!f) continue;
      const b = f.box, p = f.pts, ox = t.x0 - x0, oz = t.z0 - z0;
      for (let i = 0, k = 0; k < b.length; i++, k += 7) {
        if (b[k + 4] - b[k + 6] < minH) continue;
        const i0 = Math.max(0, Math.round((b[k] + ox) / step)), i1 = Math.min(n - 1, Math.round((b[k + 2] + ox) / step));
        const j0 = Math.max(0, Math.round((b[k + 1] + oz) / step)), j1 = Math.min(n - 1, Math.round((b[k + 3] + oz) / step));
        const big = i1 - i0 > 1 && j1 - j0 > 1;              // wide enough for the samples to trace its outline
        for (let j = j0; j <= j1; j++) for (let ii = i0; ii <= i1; ii++) {
          if (big) {
            const lx = ii * step - ox, lz = j * step - oz; let c = false;
            for (let a = f.start[i], e = f.start[i + 1], q = e - 2; a < e; q = a, a += 2) if ((p[a + 1] > lz) !== (p[q + 1] > lz) && lx < p[a] + ((lz - p[a + 1]) / (p[q + 1] - p[a + 1])) * (p[q] - p[a])) c = !c;
            if (!c) continue;
          }
          if (b[k + 4] > h[j * n + ii]) { h[j * n + ii] = b[k + 4]; raised++; }
        }
      }
    }
    return raised;
  }
  /** How much of the near level around the camera is in the scene, 0..1 (the town lights dim by it). */
  nearShare() { let want = 0, have = 0; for (const t of this.tiles.values()) for (let q = 0; q < 4; q++) if (t.want & (16 << q)) { want++; if (t.near[q]?.state === 'ready') have++; } return want ? have / want : 0; }

  // ---------------------------------------------------------------- once a frame

  /**
   * dt: seconds; camera: the game's camera, placed for this frame; dark: 0 by day .. 1 at night (the lit
   * windows follow it); exposure: the eye's adaptation, which the lights are held back by.
   */
  update(dt, camera, dark = 0, exposure = 1, clock = null) {
    this.frame++;
    const cam = camera.position;
    if (this.enabled && this.worker) {
      const now = performance.now();
      if (now > this.planT || this.last.distanceTo(cam) > 150) {            // four times a second, or when the camera has jumped
        this.planT = now + 250; this.last.copy(cam);
        this.plan(cam, Math.max(0, cam.y - groundHeight(cam.x, cam.z)));
      }
      this.dispatch();
      this.stage();
    }
    // light: the windows come on at dusk, as the airfield lamps do
    const sky = ENV.uAmbSky.value, lum = sky.r * 0.25 + sky.g * 0.6 + sky.b * 0.15;
    const on = Math.max(1 - Math.min(1, Math.max(0, (lum - 0.035) / 0.11)), dark);
    this.uLit.value = on < 0.25 ? 0 : (0.42 * Math.min(1, (on - 0.25) / 0.45)) / Math.sqrt(Math.max(exposure, 1));
    this.uLevel.value = on < 0.04 ? 0 : (3 + 9 * on) / Math.sqrt(Math.max(exposure, 1));
    this.uBridgeLamp.value = on < 0.25 ? 0 : (1.5 + 3.5 * Math.min(1, (on - 0.25) / 0.45)) / Math.sqrt(Math.max(exposure, 1));
    const dispSig = (this.uLevel.value > 0 ? 1 : 0) | (this.uBridgeLamp.value > 0 ? 2 : 0)
      | ((this.uShade.value.x > 0 || this.uShade.value.y > 0) ? 4 : 0) | (this.roads ? 8 : 0) | (this.bridges ? 16 : 0);
    if (this.displayDirty || dispSig !== this._dispSig) {
      this._dispSig = dispSig; this.displayDirty = false;
      this.display();
    }
    // the traffic: clock = { time: seconds of game time, hour: the time of day }
    if (clock) this.traffic.update(clock.time, cam, this.uRoadFade.value.y, clock.hour, on);
    // Stagger building-cover and water-cover GPU passes across frames so they never spike the same frame.
    if (!this.cover(cam)) this.waterCover(cam);
    while (this.grave.length && this.frame - this.grave[0][0] > GRAVE) this.grave.shift()[1].dispose();
  }
}
