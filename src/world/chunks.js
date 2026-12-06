// Quadtree level-of-detail terrain built from streamed real elevation.
// Each node is a 33x33 vertex patch plus a 129x129 data texture (surface
// normal, curvature, water mask) sampled from elevation tiles at a zoom
// matched to the patch size, so lighting detail is four times finer than the
// geometry. The surface itself (forest, prairie, cropland, sagebrush, rock,
// snow, water) is decided per pixel in the shader from height, slope and
// regional moisture where the satellite picture has not loaded.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import * as dem from './dem.js';
import { metersPerPixel, WORLD_HALF, LAND_HALF, REGION } from './geo.js';
import {
  flatsIn, applyFlats, flatWeight, baseHeight, baseWater, URBAN,
  moisture, treeline, oceanWoods, BN,
  seasonMapTSL, seasonOfTSL, treeLineTSL,
} from './terrain.js';
import { townsIn, urbanDensity } from './towns.js';
import { mulberry32 } from '../core/noise.js';
import { ENV } from '../core/env.js';
import { Trees } from './trees.js';
import { waterCoverTSL, buildingCoverTSL } from './cities.js';
import { landCoverTSL } from './landcover.js';
import { terrainLightTSL, localShadowTSL, cloudShadowTSL, treeShadeTSL, localLightTSL } from './groundlight.js';
import { skyRadianceTSL, skyIrradianceTSL, applyAtmosphereTSL } from './atmosphere.js';
import { imageryViewTSL, imageryDetailTSL, imageryLowTSL } from './imagery.js';
import { uSharedTex, uSharedTexArray, tslMaterial, finiteVec3 } from '../render/tsl.js';
// Streaming: a patch's data is worked out in a worker (patchbuild.js, through workers.js) and only handed to
// the graphics card here, a few a frame as the shared upload budget allows.
import { DOUBT_Z } from './water.js';
import { N, V, TN, VERTS, buildPatch, buffersOf } from './patchbuild.js';
import { pool } from './workers.js';
import { uploads } from '../render/budget.js';
import { perf } from '../render/perf.js';

// Retain cross-module reference to buildingCoverTSL contract with cities.js.
void buildingCoverTSL;

const MIN_SIZE = 512, TREE_SIZE = 1024;
const PATCH_BYTES = TN * TN * 4 + VERTS * 8 * 4;       // what one patch sends to the graphics card: its texture layer and its vertices
const ATLAS_LAYERS = 128;            // 128 array layers (34 MB vs 68 MB) = 512 2x2 patch slots (>2x peak quadtree occupancy)
const LAYERS = ATLAS_LAYERS * 4;     // 4 patches packed 2x2 per array layer (258x258x128 = 512 patch slots)
// A patch gives way to its four children inside SPLIT sizes of the camera. They are asked for a little earlier
// (AHEAD), so they are usually built by then and can appear in their parent's shape (see geomorphing below);
// a late arrival is the only pop left. They are let go beyond MERGE.
const SPLIT = 2.3, AHEAD = 2.42, MERGE = 2.7;
// Elevation zoom for a patch: about 64 source pixels across it. Patches up to 8 km take zoom 11 at the least:
// from there down the data is the fine survey, in which every lake of a few acres can be told (water.js);
// the coarser tiles only show the big ones. (Worked out when a patch is made: the scale follows the window of the world.)
const zoomFor = (size) => { const z = Math.max(4, Math.min(dem.MAX_Z, Math.round(Math.log2((metersPerPixel(0) * 64) / size)))); return size <= 8192 ? Math.max(z, 11) : z; };

// The towns' built-up density (the grid towns.placeTowns() returns), which a patch in a town is built from.
// A worker cannot ask towns.js, so a job carries the piece of the grid under its patch; until the game has
// handed the grid over (setUrbanGrid), such patches are built on the main thread instead.
let URBAN_GRID = null;
export function setUrbanGrid(grid) { URBAN_GRID = grid && grid.length === BN * BN ? grid : null; }
function urbanCrop(x0, z0, x1, z1) {
  const g = URBAN_GRID, f = (v) => Math.floor(((v + WORLD_HALF) / (2 * WORLD_HALF)) * (BN - 1));
  const i0 = Math.max(0, Math.min(BN - 2, f(x0) - 1)), i1 = Math.max(i0 + 1, Math.min(BN - 1, f(x1) + 2));
  const j0 = Math.max(0, Math.min(BN - 2, f(z0) - 1)), j1 = Math.max(j0 + 1, Math.min(BN - 1, f(z1) + 2));
  const w = i1 - i0 + 1, h = j1 - j0 + 1, data = new Float32Array(w * h);
  for (let j = 0; j < h; j++) data.set(g.subarray((j0 + j) * BN + i0, (j0 + j) * BN + i0 + w), j * w);
  return { bn: BN, i0, j0, w, data };
}
const nextTurn = (() => {                     // (a timer would do, but a hidden tab's timers run once a second)
  const ch = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null, waiting = [];
  if (ch) ch.port1.onmessage = () => { const w = waiting.shift(); if (w) w(); };
  return () => new Promise((r) => { if (ch) { waiting.push(r); ch.port2.postMessage(0); } else setTimeout(r, 0); });
})();

// ------------------------------------------------------------------ terrain TSL shader

// Geomorphing: a patch eases toward its parent's height and data texture between MORPH_FROM and MORPH_TO
// of the parent's merge distance, measured the same way Terrain.dist() measures it.
const MORPH_FROM = 0.81, MORPH_TO = 0.98;

// 2D rotation helpers matching column-major GLSL mat2(c, s, -s, c):
//   rot2(v, c, s)   = R * v  = (c*vx - s*vy,  s*vx + c*vy)
//   unrot2(v, c, s) = v * R  = (c*vx + s*vy, -s*vx + c*vy)
const rot2 = (v, c, s) => TSL.vec2(v.x.mul(c).sub(v.y.mul(s)), v.x.mul(s).add(v.y.mul(c)));
const unrot2 = (v, c, s) => TSL.vec2(v.x.mul(c).add(v.y.mul(s)), v.x.mul(-s).add(v.y.mul(c)));

// The season on what grows (se: seasonOf).
const seasonGroundTSL = TSL.Fn(([cIn, se, coni, n, field]) => {
  const c = cIn.toVar();
  const lum = TSL.dot(c, TSL.vec3(0.3, 0.55, 0.15));
  const mx = TSL.max(c.r, TSL.max(c.g, c.b));
  const mn = TSL.min(c.r, TSL.min(c.g, c.b));
  const chroma = mx.sub(mn).div(TSL.max(mx, 1.0e-4));
  const green = TSL.clamp(c.g.sub(c.r).div(TSL.max(c.g, 1.0e-4)).mul(3.0), 0.0, 1.0);
  const canopy = TSL.float(1.0).sub(TSL.smoothstep(0.07, 0.16, lum)).mul(TSL.float(1.0).sub(field));
  const decid = canopy.mul(TSL.float(1.0).sub(coni))
    .mul(TSL.smoothstep(0.006, 0.02, lum))
    .mul(TSL.smoothstep(0.12, 0.3, chroma))
    .mul(TSL.float(1.0).sub(TSL.smoothstep(0.95, 1.15, c.r.div(TSL.max(c.g, 1.0e-4)))));
  const fall0 = TSL.mix(
    TSL.mix(TSL.vec3(0.75, 0.17, 0.06), TSL.vec3(0.85, 0.40, 0.07), TSL.smoothstep(0.3, 0.55, n)),
    TSL.vec3(0.70, 0.55, 0.10),
    TSL.smoothstep(0.55, 0.8, n),
  );
  const fall = fall0.mul(lum.div(TSL.dot(fall0, TSL.vec3(0.3, 0.55, 0.15))).mul(1.25));
  c.assign(TSL.mix(c, fall, se.y.mul(se.x).mul(decid)));
  c.assign(TSL.mix(c, TSL.vec3(1.0, 0.9, 0.78).mul(n.mul(0.03).add(0.07)), TSL.float(1.0).sub(se.x).mul(decid)));
  const grass = TSL.float(1.0).sub(canopy).mul(green);
  const straw = TSL.vec3(1.18, 1.0, 0.62).mul(lum).mul(1.1);
  c.assign(TSL.mix(c, straw, grass.mul(TSL.max(se.w.mul(0.85), se.y.mul(0.3)))));
  c.assign(TSL.mix(c, c.mul(TSL.vec3(1.02, 1.14, 0.78)), se.z.mul(green)));
  return c;
});

// How far a color of the picture is hard, bare ground: gray and not dark (roads, roofs, gravel, rock). 0..1.
const hardGroundTSL = TSL.Fn(([c]) => {
  const mx = TSL.max(c.r, TSL.max(c.g, c.b));
  const mn = TSL.min(c.r, TSL.min(c.g, c.b));
  return TSL.float(1.0).sub(TSL.smoothstep(0.1, 0.3, mx.sub(mn).div(TSL.max(mx, 0.004)))).mul(TSL.smoothstep(0.03, 0.08, mx));
});

function makeTerrainMaterial(tChunks, tFields) {
  const posLocal = TSL.positionLocal;
  const uvAttr = TSL.uv();
  const aLayer = TSL.attribute('aLayer', 'float');
  const aMorph = TSL.attribute('aMorph', 'vec4');
  const aUvP = TSL.attribute('aUvP', 'vec2');

  const w0 = TSL.modelWorldMatrix.mul(TSL.vec4(posLocal, 1.0));
  const d = TSL.length(TSL.vec3(w0.x.sub(TSL.cameraPosition.x), w0.z.sub(TSL.cameraPosition.z), TSL.cameraPosition.y.sub(aMorph.w)));
  const morph = TSL.select(aMorph.z.greaterThan(0.0), TSL.smoothstep(aMorph.z.mul(MORPH_FROM), aMorph.z.mul(MORPH_TO), d), TSL.float(0.0));
  const pos = TSL.vec3(posLocal.x, TSL.mix(posLocal.y, aMorph.x, morph), posLocal.z);
  const wPos = TSL.modelWorldMatrix.mul(TSL.vec4(pos, 1.0)).xyz;
  const mv = TSL.cameraViewMatrix.mul(TSL.vec4(wPos, 1.0));
  const vertexNode = TSL.cameraProjectionMatrix.mul(mv);

  // Centroid varyings prevent MSAA extrapolation outside thin horizon triangles from producing NaNs.
  const vWorld = TSL.varying(wPos, 'vTerWorld');
  const vUv = TSL.varying(uvAttr, 'vTerUv');
  const vUvP = TSL.varying(aUvP, 'vTerUvP');
  const vSeason = TSL.varying(seasonMapTSL(wPos.xz), 'vTerSeason');
  const vDist = TSL.varying(TSL.length(mv.xyz), 'vTerDist').setInterpolation('perspective', 'centroid');
  const vLayer = TSL.varying(aLayer, 'vTerLayer').setInterpolation('perspective', 'centroid');
  const vLayerP = TSL.varying(aMorph.y, 'vTerLayerP').setInterpolation('perspective', 'centroid');
  const vMorph = TSL.varying(morph, 'vTerMorph').setInterpolation('perspective', 'centroid');

  const samplePatch = (uv, slotF) => {
    const slot = TSL.int(TSL.round(slotF));
    const arrLayer = slot.shiftRight(TSL.int(2));
    const qx = TSL.float(slot.bitAnd(TSL.int(1)));
    const qy = TSL.float(slot.shiftRight(TSL.int(1)).bitAnd(TSL.int(1)));
    return tChunks.sample(uv.mul(0.5).add(TSL.vec2(qx, qy).mul(0.5))).depth(arrLayer).level(0);
  };

  const fragmentNode = TSL.Fn(() => {
    const ch = samplePatch(vUv, vLayer).toVar();
    TSL.If(vMorph.greaterThan(0.002), () => {
      ch.assign(TSL.mix(ch, samplePatch(vUvP, vLayerP), vMorph));
    });
    const nxz = ch.rg.mul(2.0).sub(1.0);
    const N = TSL.vec3(nxz.x, TSL.sqrt(TSL.max(TSL.float(1.0).sub(TSL.dot(nxz, nxz)), 0.01)), nxz.y);
    const water = TSL.max(TSL.smoothstep(0.35, 0.65, ch.a), waterCoverTSL(vWorld.xz));
    const h = vWorld.y, slope = TSL.float(1.0).sub(N.y);
    const reg = ENV.tRegion.sample(vWorld.xz.div(ENV.uWxHalf.mul(2.0)).add(0.5)).level(0).toVar();
    // Blue is how built-up the land is, or (negative) how far out on big open water this is.
    const hReg = TSL.max(reg.r, 0.0), moist = reg.g, town = TSL.max(reg.b, 0.0), openWater = TSL.max(reg.b.negate(), 0.0);

    // Precompute derivatives eagerly in uniform control flow (WGSL requirement for all explicit .grad() taps inside branches).
    const imGx = TSL.vec2(0.0).toVar(); imGx.assign(TSL.dFdx(vWorld.xz));
    const imGy = TSL.vec2(0.0).toVar(); imGy.assign(TSL.dFdy(vWorld.xz));
    const dWyDx = TSL.float(0.0).toVar(); dWyDx.assign(TSL.dFdx(vWorld.y));
    const dWyDy = TSL.float(0.0).toVar(); dWyDy.assign(TSL.dFdy(vWorld.y));
    const distC = TSL.max(vDist, 0.0);
    const L = ENV.uSunDir;
    const Vv = TSL.normalize(TSL.cameraPosition.sub(vWorld));

    // Shared by land and water: satellite base color & broad terrain/local/cloud shadows.
    const im = imageryViewTSL(vWorld.xz, imGx, imGy).toVar();
    const gLit = terrainLightTSL(vWorld, hReg).toVar();
    const shadowBase = gLit.x.mul(localShadowTSL(vWorld)).mul(TSL.float(1.0).sub(cloudShadowTSL(vWorld).mul(0.9))).toVar();
    const col = TSL.vec3(0.0).toVar();

    // ---- land (skipped completely on pure open-water pixels, saving 12-20 texture taps per ocean fragment)
    TSL.If(water.lessThan(0.996), () => {
      // Each noise scale is sampled on its own rotated grid with explicit gradients so tiling never aligns.
      const d1 = ENV.tDetail.sample(rot2(vWorld.xz, 0.84, 0.54).div(19.0))
        .grad(rot2(imGx, 0.84, 0.54).div(19.0), rot2(imGy, 0.84, 0.54).div(19.0)).toVar();
      const d2 = ENV.tDetail.sample(rot2(vWorld.xz, 0.60, -0.80).div(173.0))
        .grad(rot2(imGx, 0.60, -0.80).div(173.0), rot2(imGy, 0.60, -0.80).div(173.0)).toVar();
      const d3 = ENV.tDetail.sample(rot2(vWorld.xz, 0.94, 0.34).div(1470.0))
        .grad(rot2(imGx, 0.94, 0.34).div(1470.0), rot2(imGy, 0.94, 0.34).div(1470.0)).toVar();
      const d4 = ENV.tDetail.sample(vWorld.xz.div(11300.0)).grad(imGx.div(11300.0), imGy.div(11300.0)).toVar();
      const nearK = TSL.exp(distC.div(-700.0)), midK = TSL.exp(distC.div(-9000.0)), closeK = TSL.exp(distC.div(-140.0));

      // Snow scalars first so close-up detail tap d0 can skip distant dry terrain.
      const hSnow = h.add(d3.r.sub(0.5).mul(420.0)).add(d2.r.sub(0.5).mul(130.0)).sub(reg.a.sub(N.z.negate().mul(ENV.uRegion.z).mul(260.0)));
      const steep = TSL.float(1.0).sub(TSL.smoothstep(0.5, 0.82, slope).mul(0.85));
      const standing = TSL.smoothstep(-130.0, 170.0, hSnow.sub(TSL.max(ENV.uTAnom, 0.0).mul(150.0))).mul(steep);
      const hToday = hSnow.sub(ENV.uTAnom.mul(150.0));
      const wetNow = ENV.uWet.mul(TSL.float(1.0).sub(TSL.smoothstep(350.0, 650.0, hToday).mul(0.85)));
      const fall = TSL.max(
        ENV.uSnow.mul(TSL.float(1.0).sub(TSL.smoothstep(2.0, 7.0, TSL.float(2.2).sub(hToday.div(150.0)).sub(TSL.max(ENV.uGroundT, 1.8))))),
        ENV.uWet.mul(0.8).mul(TSL.smoothstep(100.0, 400.0, hToday)),
      );
      const d0 = TSL.vec4(0.5).toVar();
      TSL.If(distC.lessThan(1200.0).or(fall.greaterThan(0.001)), () => {
        d0.assign(ENV.tDetail.sample(vWorld.xz.div(3.3)).grad(imGx.div(3.3), imGy.div(3.3)));
      });

      // ---- what grows here (shared biome masks for snow, shading, and imagery shadows)
      const tl = treeLineTSL(vWorld.xz).add(d3.r.sub(0.5).mul(90.0));
      const mJ = moist.add(d3.g.sub(0.5).mul(0.14)).add(d4.r.sub(0.5).mul(0.08));
      const farm = TSL.float(1.0).sub(TSL.smoothstep(0.03, 0.09, slope))
        .mul(TSL.smoothstep(0.25, 0.42, mJ))
        .mul(TSL.float(1.0).sub(TSL.smoothstep(0.66, 0.78, mJ)))
        .mul(TSL.float(1.0).sub(TSL.smoothstep(tl.sub(1500.0), tl.sub(1100.0), h)));
      const forest0 = TSL.smoothstep(0.42, 0.6, mJ)
        .mul(TSL.float(1.0).sub(TSL.smoothstep(tl.sub(100.0), tl.add(50.0), h)))
        .mul(TSL.float(1.0).sub(TSL.smoothstep(0.38, 0.62, slope)))
        .mul(TSL.float(1.0).sub(farm.mul(0.9)));
      const lc = landCoverTSL(vWorld.xz).toVar();
      const field = lc.y.mul(TSL.float(1.0).sub(lc.x));
      const forest = TSL.max(forest0.mul(TSL.float(1.0).sub(field)), lc.x.mul(TSL.float(1.0).sub(TSL.smoothstep(tl.sub(100.0), tl.add(50.0), h))));
      const alpine = TSL.smoothstep(tl.sub(50.0), tl.add(350.0), h);
      const cDrop = TSL.min(1700.0, tl.mul(0.5).add(TSL.smoothstep(900.0, 1300.0, tl).oneMinus().mul(900.0)));
      const cBand = TSL.min(600.0, tl.mul(0.25));
      const conifer = TSL.clamp(TSL.smoothstep(tl.sub(cDrop), tl.sub(cDrop).add(cBand), h).add(ENV.uRegion.w.mul(0.45).mul(TSL.smoothstep(0.7, 0.86, moist))), 0.0, 1.0);
      const rock = TSL.max(
        TSL.smoothstep(0.3, 0.55, slope.add(d2.r.sub(0.5).mul(0.12))),
        TSL.smoothstep(tl.add(250.0), tl.add(700.0), h.add(d3.g.sub(0.5).mul(300.0))).mul(0.85),
      );
      // Cliffs: only fetch banded strata textures on actual slopes (explicit gradients for WGSL uniformity).
      const strata = TSL.float(0.5).toVar();
      TSL.If(slope.greaterThan(0.25), () => {
        const face = TSL.vec2(TSL.dot(vWorld.xz, TSL.vec2(0.71, 0.71)), vWorld.y);
        const faceDx = TSL.vec2(TSL.dot(imGx, TSL.vec2(0.71, 0.71)), dWyDx);
        const faceDy = TSL.vec2(TSL.dot(imGy, TSL.vec2(0.71, 0.71)), dWyDy);
        const s1 = ENV.tDetail.sample(face.div(TSL.vec2(260.0, 38.0))).grad(faceDx.div(TSL.vec2(260.0, 38.0)), faceDy.div(TSL.vec2(260.0, 38.0)));
        const s2 = ENV.tDetail.sample(face.div(TSL.vec2(31.0, 190.0))).grad(faceDx.div(TSL.vec2(31.0, 190.0)), faceDy.div(TSL.vec2(31.0, 190.0)));
        strata.assign(TSL.mix(0.5, s1.r.mul(0.6).add(s2.g.mul(0.4)), TSL.smoothstep(0.25, 0.6, slope)));
      });
      const se = seasonOfTSL(vSeason, vWorld.y);

      const alb = TSL.vec3(0.0).toVar();
      TSL.If(im.a.lessThan(0.996), () => {
        const sage0 = TSL.mix(TSL.vec3(0.30, 0.27, 0.185), TSL.vec3(0.235, 0.22, 0.15), TSL.smoothstep(0.3, 0.75, d3.r.add(d2.g.sub(0.5).mul(0.3))));
        const sage = TSL.mix(sage0, TSL.vec3(0.13, 0.15, 0.105), TSL.smoothstep(0.52, 0.72, TSL.mix(d2.g, d1.g, nearK).add(d3.r.sub(0.5).mul(0.4))).mul(nearK.mul(0.3).add(0.3)));
        const prairie = TSL.mix(TSL.vec3(0.31, 0.29, 0.14), TSL.vec3(0.22, 0.24, 0.10), TSL.smoothstep(0.35, 0.7, d3.g.add(d2.r.sub(0.5).mul(0.3))));
        const a0 = TSL.mix(TSL.mix(sage, prairie, TSL.smoothstep(0.24, 0.38, mJ)), TSL.vec3(0.14, 0.215, 0.07), TSL.smoothstep(0.42, 0.72, mJ));
        const a1 = TSL.mix(a0, TSL.vec3(0.26, 0.245, 0.14), alpine.mul(0.8))
          .mul(d2.r.mul(0.32).add(0.84)).mul(TSL.mix(1.0, d0.g.mul(0.6).add(0.7), closeK));
        const fields0 = tFields.sample(vWorld.xz.div(6437.4).add(d4.rg.mul(0.003))).grad(imGx.div(6437.4), imGy.div(6437.4)).rgb;
        const fields = TSL.mix(fields0, TSL.vec3(1.25, 1.12, 0.72).mul(TSL.dot(fields0, TSL.vec3(0.33))), TSL.smoothstep(0.3, 0.46, mJ).oneMinus().mul(0.6));
        const a2 = TSL.mix(a1, fields.mul(d2.g.mul(0.3).add(0.85)), farm.mul(midK.mul(0.45).add(0.55)));
        const woods = TSL.mix(
          TSL.mix(TSL.vec3(0.040, 0.078, 0.026), TSL.vec3(0.060, 0.098, 0.030), d3.r),
          TSL.mix(TSL.vec3(0.024, 0.047, 0.027), TSL.vec3(0.036, 0.062, 0.030), d3.r),
          conifer,
        ).mul(TSL.mix(d2.g, d1.g, nearK).mul(0.6).add(0.7));
        const a3 = TSL.mix(a2, woods, forest.mul(TSL.float(1.0).sub(town.mul(0.7))));
        const blocks = tFields.sample(rot2(vWorld.xz, 0.60, -0.80).div(610.0)).grad(rot2(imGx, 0.60, -0.80).div(610.0), rot2(imGy, 0.60, -0.80).div(610.0)).rgb;
        const roofs = TSL.mix(d1.g, d0.r, closeK);
        const urban0 = TSL.mix(TSL.vec3(0.20, 0.20, 0.205), TSL.vec3(0.30, 0.27, 0.24), d1.r).mul(roofs.mul(0.44).add(0.78));
        const urban1 = TSL.mix(urban0, blocks.mul(0.75), TSL.smoothstep(0.45, 0.6, d2.g).mul(0.35));
        const urban = TSL.mix(urban1, TSL.vec3(0.07, 0.11, 0.05), TSL.smoothstep(0.62, 0.75, d2.r).mul(0.6));
        const a4 = TSL.mix(a3, urban, TSL.smoothstep(0.25, 0.7, town.add(d2.r.sub(0.5).mul(0.5))).mul(0.85).mul(TSL.float(1.0).sub(TSL.smoothstep(0.25, 0.5, slope))));
        const stone0 = TSL.mix(TSL.vec3(0.20, 0.20, 0.205), TSL.vec3(0.27, 0.235, 0.19), TSL.smoothstep(0.4, 0.7, d4.g))
          .mul(TSL.float(0.55).add(TSL.mix(d2.r, d1.r, nearK).mul(0.5)).add(strata.mul(0.55)));
        const stone = TSL.mix(stone0, stone0.mul(TSL.vec3(0.8, 0.86, 0.72)), forest.mul(0.6));
        const a5 = TSL.mix(a4, stone, rock);
        const shore = TSL.float(1.0).sub(TSL.smoothstep(0.6, 3.5, h.sub(0.2))).mul(TSL.float(1.0).sub(TSL.smoothstep(0.05, 0.2, slope)));
        const a6 = TSL.mix(a5, TSL.vec3(0.33, 0.32, 0.30).mul(d1.r.mul(0.4).add(0.8)), shore.mul(TSL.float(1.0).sub(forest)));
        alb.assign(seasonGroundTSL(a6, se, conifer, d2.r.mul(0.6).add(d3.g.mul(0.4)), field));
      });

      const fresh0 = TSL.smoothstep(0.0, 1.0, fall.mul(3.5).sub(d1.r.mul(0.5).add(d2.g.mul(0.3)).add(d0.r.mul(0.2))).mul(2.0))
        .mul(TSL.mix(0.55, 1.0, TSL.smoothstep(0.1, 0.45, fall))).mul(steep);
      const slush = wetNow.mul(TSL.float(1.0).sub(TSL.smoothstep(0.2, 0.6, fall))).mul(TSL.float(1.0).sub(standing));
      const fresh = fresh0.mul(TSL.float(1.0).sub(slush.mul(0.35)));
      const snow = TSL.max(standing, fresh).toVar();
      const snowCol0 = TSL.mix(
        TSL.vec3(0.86, 0.89, 0.93),
        TSL.vec3(0.72, 0.82, 0.90),
        TSL.smoothstep(0.55, 0.8, d3.g).mul(TSL.float(1.0).sub(TSL.smoothstep(0.1, 0.3, slope))),
      );
      const snowCol = TSL.mix(snowCol0, TSL.vec3(0.40, 0.42, 0.45), slush.mul(0.7));

      // ---- the real thing: satellite imagery where it has loaded, the rules above everywhere else
      TSL.If(im.a.greaterThan(0.004), () => {
        const ph = im.rgb.toVar();
        const det = imageryDetailTSL(vWorld.xz, imGx, imGy).toVar();
        const dt = TSL.vec3(1.0).toVar();
        TSL.If(det.a.greaterThan(0.004), () => {
          const dt0 = TSL.clamp(det.rgb, 0.2, 3.0);
          dt.assign(TSL.sqrt(TSL.mix(TSL.vec3(1.0), TSL.mix(dt0, TSL.pow(dt0, TSL.vec3(0.82)), TSL.step(dt0, TSL.vec3(1.0))), det.a)));
          ph.assign(TSL.mix(ph, imageryLowTSL(vWorld.xz, ph), det.a));
        });
        const lum = TSL.dot(ph, TSL.vec3(0.3, 0.55, 0.15));
        const shade = TSL.smoothstep(0.03, 0.25, ph.b.sub(TSL.max(ph.r, ph.g)).div(TSL.max(ph.b, 0.004)))
          .mul(TSL.float(1.0).sub(TSL.smoothstep(0.22, 0.45, lum)))
          .mul(TSL.smoothstep(0.04, 0.16, slope));
        ph.assign(TSL.mix(ph, TSL.mix(TSL.vec3(1.10, 1.0, 0.84), TSL.vec3(0.45, 0.8, 0.35), forest).mul(lum.mul(1.6).add(0.012)), shade.mul(0.85)));
        const baked = TSL.max(TSL.dot(N, TSL.normalize(TSL.vec3(0.25, 0.72, ENV.uRegion.z.mul(0.64)))), 0.0);
        const photo0 = ph.mul(dt).mul(2.9).div(TSL.mix(1.0, baked.mul(0.85).add(0.42), 0.55));
        const photo1 = photo0.div(photo0.mul(1.45).add(1.0))
          .mul(TSL.smoothstep(1.6, 2.9, TSL.dot(photo0, TSL.vec3(0.3, 0.55, 0.15))).mul(0.55).add(1.0)).mul(dt);
        const faceK = TSL.smoothstep(0.25, 0.5, slope);
        const fine = d1.r.toVar();
        TSL.If(distC.greaterThan(250.0).and(distC.lessThan(12000.0)), () => {
          const f2 = ENV.tDetail.sample(rot2(vWorld.xz, 0.94, 0.34).div(71.0))
            .grad(rot2(imGx, 0.94, 0.34).div(71.0), rot2(imGy, 0.94, 0.34).div(71.0)).g;
          fine.assign(TSL.mix(d1.r, f2, TSL.smoothstep(250.0, 900.0, distC)));
        });
        const amp = TSL.mix(0.52, 0.86, nearK);
        const grit = d0.g.toVar();
        TSL.If(det.a.greaterThan(0.004).and(distC.lessThan(1200.0)), () => {
          const g2 = ENV.tDetail.sample(rot2(vWorld.xz, 0.60, -0.80).div(7.3))
            .grad(rot2(imGx, 0.60, -0.80).div(7.3), rot2(imGy, 0.60, -0.80).div(7.3)).r;
          grit.assign(TSL.mix(d0.g, d0.g.add(g2).mul(0.5), det.a));
        });
        const grainK = TSL.mix(
          1.0,
          TSL.float(1.0).sub(amp.mul(0.5)).add(amp.mul(fine)),
          TSL.exp(distC.div(-2200.0)).mul(TSL.float(1.0).sub(faceK.mul(0.8))).mul(TSL.float(1.0).sub(det.a.mul(0.88))),
        );
        const gritAmp = TSL.mix(0.68, 0.26, det.a);
        const gritK = TSL.mix(1.0, grit.mul(gritAmp).add(TSL.float(1.0).sub(gritAmp.mul(0.5))), TSL.max(closeK, det.a.mul(TSL.exp(distC.div(-220.0)))));
        const strataK = TSL.mix(1.0, strata.mul(0.56).add(0.72), faceK.mul(midK));
        const woodsP = TSL.smoothstep(0.024, 0.05, TSL.dot(im.rgb, TSL.vec3(0.3, 0.55, 0.15))).oneMinus()
          .mul(TSL.step(im.r, im.g.mul(1.1)))
          .mul(TSL.step(im.b, im.g.mul(1.15)))
          .mul(TSL.float(1.0).sub(field));
        const photo2 = photo1.mul(grainK).mul(gritK).mul(strataK)
          .mul(TSL.mix(1.0, 0.6, woodsP.mul(TSL.float(1.0).sub(TSL.smoothstep(3500.0, 9000.0, distC)))));
        const photo = seasonGroundTSL(photo2, se, conifer.mul(0.3), d2.r.mul(0.6).add(d3.g.mul(0.4)), field);
        const lumP = TSL.dot(im.rgb, TSL.vec3(0.3, 0.55, 0.15));
        const hardP = hardGroundTSL(im.rgb);
        const photoSnow0 = TSL.mix(
          photo,
          snowCol.mul(TSL.float(1.0).sub(hardP.mul(0.3))),
          fresh.mul(TSL.mix(0.5, 1.0, TSL.smoothstep(0.02, 0.06, lumP))).mul(TSL.float(1.0).sub(hardP.mul(0.5))),
        );
        const winter = standing.mul(TSL.smoothstep(-9.0, -3.0, vSeason.g).oneMinus());
        const photoSnow = TSL.mix(
          photoSnow0,
          snowCol.mul(TSL.float(1.0).sub(hardP.mul(0.3))),
          winter.mul(TSL.mix(0.55, 1.0, TSL.smoothstep(0.02, 0.06, lumP))).mul(TSL.float(1.0).sub(hardP.mul(0.6))),
        );
        snow.assign(TSL.max(snow, winter.mul(im.a)));
        alb.assign(TSL.mix(TSL.mix(alb, snowCol, snow), photoSnow, im.a));
      }).Else(() => {
        alb.assign(TSL.mix(alb, snowCol, snow));
      });

      // Wet ground is darker and its color deeper.
      const wetG = wetNow.mul(TSL.float(1.0).sub(snow));
      const hard = TSL.select(im.a.greaterThan(0.5), TSL.max(rock, hardGroundTSL(im.rgb)), rock);
      TSL.If(wetG.greaterThan(0.004), () => {
        const aLum = TSL.dot(alb, TSL.vec3(0.3, 0.55, 0.15));
        alb.assign(TSL.mix(TSL.vec3(aLum), alb, wetG.mul(0.22).add(1.0)).mul(TSL.mix(1.0, TSL.mix(0.8, 0.62, hard), wetG)));
      });

      // ---- surface detail and light
      const bump = TSL.mix(TSL.mix(0.45, 0.9, forest), 1.25, rock).mul(TSL.float(1.0).sub(snow.mul(0.75)));
      const dn = d0.ba.sub(0.5).mul(1.1).mul(closeK)
        .add(unrot2(d1.ba.sub(0.5), 0.84, 0.54).mul(1.3).mul(nearK))
        .add(unrot2(d2.ba.sub(0.5), 0.60, -0.80).mul(0.9).mul(midK))
        .add(unrot2(d3.ba.sub(0.5), 0.94, 0.34).mul(0.3))
        .mul(bump);
      const Nd = TSL.normalize(N.add(TSL.vec3(dn.x, 0.0, dn.y)));
      const trees = treeShadeTSL(vWorld, imGx, imGy).toVar();
      const shadow = shadowBase.mul(TSL.float(1.0).sub(trees.mul(0.9)));
      const ao = TSL.float(1.0).sub(gLit.y.mul(0.5)).mul(TSL.clamp(ch.b.mul(0.76).add(0.62), 0.55, 1.15)).mul(TSL.float(1.0).sub(trees.mul(ENV.uTreeShadeP.y).mul(0.21)));
      const ndl = TSL.max(TSL.dot(Nd, L), 0.0);
      const amb = skyIrradianceTSL(Nd).mul(ao);
      col.assign(alb.mul(ENV.uSunCol.mul(ndl).mul(shadow).add(amb).add(localLightTSL(vWorld, Nd))));
      // Snow sparkles and sheen
      const rSun = TSL.reflect(L.negate(), Nd);
      col.addAssign(ENV.uSunCol.mul(snow).mul(shadow).mul(TSL.pow(TSL.max(TSL.dot(rSun, Vv), 0.0), 24.0)).mul(0.18));
      // Sheen of wet roads and rock: sky mirrored at a low angle, and sun glint
      const sheen = wetG.mul(TSL.mix(0.1, 0.8, hard));
      TSL.If(sheen.greaterThan(0.02), () => {
        const fr = TSL.pow(TSL.clamp(TSL.float(1.0).sub(TSL.dot(Nd, Vv)), 0.0, 1.0), 5.0);
        const Rw0 = TSL.reflect(Vv.negate(), Nd);
        const Rw = TSL.vec3(Rw0.x, TSL.abs(Rw0.y), Rw0.z);
        const F = fr.mul(0.6).add(0.02).mul(sheen);
        col.assign(
          col.mul(TSL.float(1.0).sub(F))
            .add(skyRadianceTSL(Rw).mul(F))
            .add(ENV.uSunCol.mul(shadow).mul(sheen).mul(TSL.pow(TSL.max(TSL.dot(rSun, Vv), 0.0), 60.0)).mul(0.5)),
        );
      });
    });

    // ---- water
    TSL.If(water.greaterThan(0.01), () => {
      const wind = TSL.clamp(ENV.uWind.div(14.0), 0.06, 1.0);
      // Three wave trains on differently rotated grids, so no ripple pattern lines up with the view.
      const wq = rot2(vWorld.xz, 0.89, 0.45);
      const wqDx = rot2(imGx, 0.89, 0.45), wqDy = rot2(imGy, 0.89, 0.45);
      const w12 = TSL.vec2(0.0).toVar();
      TSL.If(distC.lessThan(18000.0), () => {
        const w1 = unrot2(ENV.tDetail.sample(wq.div(37.0).add(TSL.vec2(0.021, 0.013).mul(ENV.uTime))).grad(wqDx.div(37.0), wqDy.div(37.0)).ba.sub(0.5), 0.89, 0.45);
        const w2 = unrot2(ENV.tDetail.sample(rot2(vWorld.xz, 0.75, -0.66).div(11.0).sub(TSL.vec2(0.034, 0.027).mul(ENV.uTime))).grad(rot2(imGx, 0.75, -0.66).div(11.0), rot2(imGy, 0.75, -0.66).div(11.0)).ba.sub(0.5), 0.75, -0.66);
        w12.assign(w1.add(w2.mul(0.6)));
      });
      const w3 = unrot2(ENV.tDetail.sample(rot2(vWorld.xz, 0.45, 0.89).div(210.0).add(TSL.vec2(0.006, -0.004).mul(ENV.uTime))).grad(rot2(imGx, 0.45, 0.89).div(210.0), rot2(imGy, 0.45, 0.89).div(210.0)).ba.sub(0.5), 0.45, 0.89);
      const fade = TSL.exp(distC.div(-3500.0));
      const lake = TSL.smoothstep(1.0, 4.0, h);
      const lakeK = lake.mul(TSL.float(1.0).sub(openWater.mul(0.85)));
      const rough = ENV.uSea.mul(TSL.float(1.0).sub(lakeK.mul(0.6)));
      const s4 = ENV.tDetail.sample(wq.mul(TSL.vec2(1.0 / 70.0, 1.0 / 112.0)).add(TSL.vec2(0.085, 0.004).mul(ENV.uTime)))
        .grad(wqDx.mul(TSL.vec2(1.0 / 70.0, 1.0 / 112.0)), wqDy.mul(TSL.vec2(1.0 / 70.0, 1.0 / 112.0))).toVar();
      const w4 = unrot2(s4.ba.sub(0.5).mul(TSL.vec2(1.0, 0.62)), 0.89, 0.45);
      const wxz = w12.mul(TSL.float(0.2).add(wind).add(rough.mul(0.8))).mul(fade).mul(TSL.float(1.0).sub(lakeK.mul(0.45)))
        .add(w3.mul(TSL.float(0.03).add(wind.mul(0.24)).add(rough.mul(0.3))).mul(TSL.float(1.0).sub(lakeK.mul(0.8))))
        .add(w4.mul(rough.mul(1.1).mul(TSL.exp(distC.div(-12000.0)))));
      const wn = TSL.normalize(TSL.vec3(wxz.x, 1.0, wxz.y));
      const fres = TSL.float(0.02).add(TSL.pow(TSL.clamp(TSL.float(1.0).sub(TSL.dot(Vv, wn)), 0.0, 1.0), 5.0).mul(0.98));
      const R0 = TSL.reflect(Vv.negate(), wn);
      const R = TSL.vec3(R0.x, TSL.abs(R0.y), R0.z);
      const refl = skyRadianceTSL(R);
      const depth = TSL.mix(TSL.max(reg.r.negate(), 0.0), 40.0, lake);
      const sea = TSL.mix(TSL.vec3(0.045, 0.19, 0.20), TSL.vec3(0.008, 0.035, 0.07), TSL.float(1.0).sub(TSL.exp(depth.div(-14.0))));
      const lakeC = TSL.mix(TSL.vec3(0.014, 0.045, 0.062), TSL.vec3(0.016, 0.075, 0.10), openWater);
      const body0 = TSL.mix(TSL.mix(sea, lakeC, lake), im.rgb.mul(3.2), im.a.mul(0.6).mul(TSL.float(1.0).sub(openWater.mul(0.9))))
        .mul(ENV.uSunCol.mul(TSL.max(L.y, 0.0)).mul(shadowBase).mul(0.75).add(TSL.mix(ENV.uAmbGround, ENV.uAmbSky, 0.85).mul(1.2)));
      const bLum = TSL.dot(body0, TSL.vec3(0.3, 0.55, 0.15));
      const body = TSL.mix(body0, TSL.vec3(0.86, 1.0, 0.96).mul(bLum), rough.mul(0.4))
        .mul(TSL.float(1.0).sub(rough.mul(0.2)))
        .mul(TSL.float(1.0).add(s4.r.sub(0.5).mul(1.6).mul(rough).mul(TSL.exp(distC.div(-8000.0)))));

      // Whitecaps
      const caps = TSL.float(0.0).toVar();
      TSL.If(rough.greaterThan(0.12), () => {
        const whK = TSL.smoothstep(0.12, 0.95, rough);
        const cuScale = TSL.vec2(1.0 / 40.0, 1.0 / 62.0);
        const cu = wq.mul(cuScale).add(s4.rg.sub(0.5).mul(0.1)).add(TSL.vec2(0.11, 0.008).mul(ENV.uTime));
        const cuDx = wqDx.mul(cuScale), cuDy = wqDy.mul(cuScale);
        // Approximate bias(2.5) with scaled explicit gradients (2^2.5 ≈ 5.657) so it stays WGSL uniformity-safe.
        const cf = ENV.tDetail.sample(cu).grad(cuDx.mul(5.657), cuDy.mul(5.657));
        const grp = ENV.tDetail.sample(rot2(vWorld.xz, 0.45, 0.89).div(420.0).add(TSL.vec2(0.004, 0.002).mul(ENV.uTime)))
          .grad(rot2(imGx, 0.45, 0.89).div(420.0), rot2(imGy, 0.45, 0.89).div(420.0)).r;
        const cd = cf.r.sub(0.62);
        const crest = TSL.float(1.0).sub(TSL.smoothstep(0.015, 0.038, TSL.abs(cd)));
        const trail = TSL.step(0.0, cd).mul(TSL.float(1.0).sub(TSL.smoothstep(0.0, 0.13, cd)))
          .mul(TSL.smoothstep(0.35, 0.65, ENV.tDetail.sample(cu.mul(5.3).add(0.31)).grad(cuDx.mul(5.3), cuDy.mul(5.3)).g));
        const mth = TSL.mix(0.78, 0.44, whK);
        const near = TSL.max(crest, trail.mul(0.6)).mul(TSL.smoothstep(0.001, 0.012, TSL.float(0.5).sub(cf.b)))
          .mul(TSL.smoothstep(mth, mth.add(0.18), s4.r.mul(0.6).add(grp.mul(0.4))));
        const far = TSL.mix(0.006, 0.05, whK).mul(grp.mul(1.4).add(0.3));
        const fwX = TSL.abs(cuDx.x).add(TSL.abs(cuDy.x)), fwY = TSL.abs(cuDx.y).add(TSL.abs(cuDy.y));
        const fw = TSL.sqrt(TSL.max(fwX.mul(fwY), 0.0));
        caps.assign(TSL.mix(far, near, TSL.float(1.0).sub(TSL.smoothstep(0.012, 0.05, fw))));
      });

      // Surf (only evaluated on actual shoreline pixels where 0.35 < ch.a < 0.95)
      const surfK = TSL.max(TSL.float(1.0).sub(lake), TSL.smoothstep(0.08, 0.5, openWater).mul(TSL.smoothstep(3.0, 10.0, ENV.uWind)));
      const surf = TSL.float(0.0).toVar();
      TSL.If(surfK.greaterThanEqual(0.01).and(ch.a.greaterThan(0.35)).and(ch.a.lessThan(0.95)), () => {
        const sNoise = ENV.tDetail.sample(rot2(vWorld.xz, 0.60, -0.80).div(140.0).add(TSL.vec2(0.008, 0.005).mul(ENV.uTime)))
          .grad(rot2(imGx, 0.60, -0.80).div(140.0), rot2(imGy, 0.60, -0.80).div(140.0)).r;
        const d1g = ENV.tDetail.sample(rot2(vWorld.xz, 0.84, 0.54).div(19.0))
          .grad(rot2(imGx, 0.84, 0.54).div(19.0), rot2(imGy, 0.84, 0.54).div(19.0)).g;
        surf.assign(
          surfK.mul(TSL.smoothstep(0.35, 0.5, ch.a))
            .mul(TSL.float(1.0).sub(TSL.smoothstep(0.55, 0.95, ch.a)))
            .mul(TSL.smoothstep(0.35, 0.6, d1g.add(sNoise.sub(0.5).mul(0.5)))),
        );
      });
      TSL.If(surf.greaterThan(0.004), () => {
        const O = 24.0;
        const mapSea = TSL.min(
          TSL.min(waterCoverTSL(vWorld.xz.add(TSL.vec2(O, 0.0))), waterCoverTSL(vWorld.xz.sub(TSL.vec2(O, 0.0)))),
          TSL.min(waterCoverTSL(vWorld.xz.add(TSL.vec2(0.0, O))), waterCoverTSL(vWorld.xz.sub(TSL.vec2(0.0, O)))),
        );
        surf.mulAssign(TSL.float(1.0).sub(TSL.smoothstep(0.9, 1.0, TSL.min(mapSea, waterCoverTSL(vWorld.xz)))));
        TSL.If(lake.lessThan(0.5).and(surf.greaterThan(0.004)), () => {
          const deep = TSL.float(0.0).toVar();
          TSL.Loop({ start: TSL.int(0), end: TSL.int(8), type: 'int' }, ({ i }) => {
            const a = TSL.float(i).mul(0.7853982);
            const o = TSL.select(i.lessThan(4), TSL.float(600.0), TSL.float(1100.0));
            const ruv = vWorld.xz.add(TSL.vec2(TSL.cos(a), TSL.sin(a)).mul(o)).div(ENV.uWxHalf.mul(2.0)).add(0.5);
            deep.assign(TSL.max(deep, ENV.tRegion.sample(ruv).level(0).r.negate()));
          });
          surf.mulAssign(TSL.mix(TSL.smoothstep(1.8, 3.6, deep).mul(TSL.float(1.0).sub(TSL.smoothstep(2.4, 4.2, reg.r))), 1.0, lake));
        });
      });

      const spec = TSL.pow(TSL.max(TSL.dot(R, ENV.uSkySun), 0.0), TSL.mix(1400.0, 160.0, wind)).mul(shadowBase).mul(TSL.step(0.0, ENV.uSkySun.y));
      const wcol = body.mul(TSL.float(1.0).sub(fres)).add(refl.mul(fres)).add(ENV.uSunCol.mul(spec).mul(14.0)).toVar();
      const foam = TSL.clamp(caps.add(surf), 0.0, 1.0).mul(0.8);
      TSL.If(foam.greaterThan(0.002), () => {
        const wAmb = skyIrradianceTSL(N).mul(TSL.float(1.0).sub(gLit.y.mul(0.5)));
        wcol.assign(TSL.mix(wcol, TSL.vec3(0.8, 0.84, 0.86).mul(ENV.uSunCol.mul(TSL.max(L.y, 0.0)).mul(shadowBase).add(wAmb)), foam));
      });
      col.assign(TSL.mix(col, wcol, water));
    });

    // Alpha tags the surface for post-processing: 1 = land, 0.25 = open water (reflective).
    return TSL.vec4(finiteVec3(applyAtmosphereTSL(col, TSL.cameraPosition, vWorld)), TSL.float(1.0).sub(water.mul(0.75)));
  })();

  const mat = tslMaterial({ vertexNode, fragmentNode });
  mat.uniforms = { tChunks, tFields };
  return mat;
}

/** Tiling noise: r, g = two fractal value-noise fields; b, a = the slope of the first (a detail normal). */
function makeDetailTexture() {
  const S = 512, f = [new Float32Array(S * S), new Float32Array(S * S)];
  for (let c = 0; c < 2; c++) {
    let amp = 0.5, norm = 0;
    for (const freq of [4, 8, 16, 32, 64, 128]) {
      const r = mulberry32(100 + c * 17 + freq), g = new Float32Array(freq * freq);
      for (let i = 0; i < g.length; i++) g[i] = r();
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        const fx = (x / S) * freq, fy = (y / S) * freq, ix = Math.floor(fx), iy = Math.floor(fy);
        let u = fx - ix, v = fy - iy; u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v);
        const a = g[(iy % freq) * freq + (ix % freq)], b = g[(iy % freq) * freq + ((ix + 1) % freq)];
        const cc = g[((iy + 1) % freq) * freq + (ix % freq)], d = g[((iy + 1) % freq) * freq + ((ix + 1) % freq)];
        f[c][y * S + x] += amp * ((a + (b - a) * u) * (1 - v) + (cc + (d - cc) * u) * v);
      }
      norm += amp; amp *= 0.55;
    }
    for (let i = 0; i < S * S; i++) f[c][i] /= norm;
  }
  // Stretch contrast so the fields use the full range.
  for (const a of f) { let lo = 1, hi = 0; for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; } for (let i = 0; i < a.length; i++) a[i] = (a[i] - lo) / (hi - lo); }
  const data = new Uint8Array(S * S * 4), h = f[0];
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const k = y * S + x, o = k * 4;
    const dx = h[y * S + ((x + 1) % S)] - h[y * S + ((x + S - 1) % S)], dy = h[((y + 1) % S) * S + x] - h[((y + S - 1) % S) * S + x];
    data[o] = h[k] * 255; data[o + 1] = f[1][k] * 255;
    data[o + 2] = Math.max(0, Math.min(255, 127.5 - dx * 900)); data[o + 3] = Math.max(0, Math.min(255, 127.5 - dy * 900));
  }
  const t = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = 8; t.needsUpdate = true;
  return t;
}

/**
 * A tiling patchwork of Midwestern cropland, four miles to the side: square sections split into quarters and
 * strips, in corn and soybean greens, small grain, hay and bare earth, with farmsteads, section roads and the
 * odd center-pivot circle.
 */
function makeFieldsTexture() {
  if (typeof document === 'undefined') return null;
  const S = 1024, c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d'), r = mulberry32(77), mile = S / 4;
  const palette = ['#3f6a2c', '#4a7631', '#557f35', '#3a6229', '#628a3b', '#6f8f40', '#8c9a4c', '#a8a25a', '#b9ad68', '#7a6a48', '#8d7a55', '#4f7a34', '#5b8438', '#9aa052'];
  const field = (x, y, w, h) => {
    g.fillStyle = palette[Math.floor(r() * palette.length)];
    g.fillRect(x, y, w + 1, h + 1);
    if (r() < 0.5) {                                             // rows, swaths and tramlines
      g.globalAlpha = 0.09; g.fillStyle = r() < 0.5 ? '#000' : '#fff';
      const horiz = r() < 0.5, n = 6 + Math.floor(r() * 14);
      for (let i = 0; i < n; i += 2) horiz ? g.fillRect(x, y + (h * i) / n, w, h / n) : g.fillRect(x + (w * i) / n, y, w / n, h);
      g.globalAlpha = 1;
    }
    g.strokeStyle = 'rgba(40,50,25,0.3)'; g.lineWidth = 1; g.strokeRect(x, y, w, h);
  };
  for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
    const x0 = sx * mile, y0 = sy * mile, q = mile / 2;
    for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
      const x = x0 + qx * q, y = y0 + qy * q, k = r();
      if (k < 0.4) field(x, y, q, q);                                                     // a quarter section whole
      else if (k < 0.7) { const t = r() < 0.5; field(x, y, t ? q / 2 : q, t ? q : q / 2); field(t ? x + q / 2 : x, t ? y : y + q / 2, t ? q / 2 : q, t ? q : q / 2); }   // halved
      else if (k < 0.9) { const n = 2 + Math.floor(r() * 3), t = r() < 0.5; for (let i = 0; i < n; i++) t ? field(x + (q * i) / n, y, q / n, q) : field(x, y + (q * i) / n, q, q / n); }   // strips
      else {                                                                               // a pivot circle in its square
        field(x, y, q, q);
        g.fillStyle = palette[Math.floor(r() * 6)]; g.beginPath(); g.arc(x + q / 2, y + q / 2, q * 0.47, 0, 7); g.fill();
        g.strokeStyle = 'rgba(30,45,20,0.35)'; g.beginPath(); g.moveTo(x + q / 2, y + q / 2); const a = r() * 7; g.lineTo(x + q / 2 + Math.cos(a) * q * 0.47, y + q / 2 + Math.sin(a) * q * 0.47); g.stroke();
      }
      if (r() < 0.3) { g.fillStyle = 'rgba(22,44,20,0.9)'; const fx = x + 3 + r() * 8, fy = y + 3 + r() * 8; g.fillRect(fx, fy, 6 + r() * 5, 5 + r() * 5); g.fillStyle = 'rgba(190,185,170,0.9)'; g.fillRect(fx + 2, fy + 2, 2, 2); }   // a farmstead in its grove
    }
  }
  g.strokeStyle = 'rgba(150,140,115,0.75)'; g.lineWidth = 1.2;                           // gravel roads on the section lines
  for (let i = 0; i <= 4; i++) { g.beginPath(); g.moveTo(i * mile, 0); g.lineTo(i * mile, S); g.moveTo(0, i * mile); g.lineTo(S, i * mile); g.stroke(); }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;
  return t;
}

function makeIndex() {
  const idx = [];
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const a = j * V + i, b = a + V, c = a + 1, d = b + 1;
    idx.push(a, b, c, c, b, d);
  }
  const edge = [(k) => k, (k) => N * V + k, (k) => k * V, (k) => k * V + N];
  for (let e = 0; e < 4; e++) for (let k = 0; k < N; k++) {
    const a = edge[e](k), b = edge[e](k + 1), sa = V * V + e * V + k, sb = sa + 1;
    idx.push(a, b, sa, b, sb, sa, a, sa, b, b, sa, sb);
  }
  return new THREE.BufferAttribute(new Uint16Array(idx), 1);
}
function makeUv() {
  const uv = new Float32Array((V * V + 4 * V) * 2), edge = [(k) => k, (k) => N * V + k, (k) => k * V, (k) => k * V + N];
  // Texel centers sit exactly on the patch lattice, so neighboring patches agree along their shared edge.
  const tc = (t) => (t * (TN - 1) + 0.5) / TN;
  for (let j = 0; j < V; j++) for (let i = 0; i < V; i++) { uv[(j * V + i) * 2] = tc(i / N); uv[(j * V + i) * 2 + 1] = tc(j / N); }
  for (let e = 0; e < 4; e++) for (let k = 0; k < V; k++) { const s = edge[e](k) * 2, d = (V * V + e * V + k) * 2; uv[d] = uv[s]; uv[d + 1] = uv[s + 1]; }
  return new THREE.BufferAttribute(uv, 2);
}

/** Where a patch's vertices lie in its parent's data texture, for the quarter (qx, qz) of the parent it covers. */
function makeUvParent(qx, qz) {
  const uv = new Float32Array((V * V + 4 * V) * 2), edge = [(k) => k, (k) => N * V + k, (k) => k * V, (k) => k * V + N];
  const tc = (t) => (t * (TN - 1) + 0.5) / TN;
  for (let j = 0; j < V; j++) for (let i = 0; i < V; i++) { uv[(j * V + i) * 2] = tc((qx + i / N) / 2); uv[(j * V + i) * 2 + 1] = tc((qz + j / N) / 2); }
  for (let e = 0; e < 4; e++) for (let k = 0; k < V; k++) { const s = edge[e](k) * 2, d = (V * V + e * V + k) * 2; uv[d] = uv[s]; uv[d + 1] = uv[s + 1]; }
  return new THREE.BufferAttribute(uv, 2);
}

class Node {
  constructor(x0, z0, size, parent = null, quarter = 0) {
    this.x0 = x0; this.z0 = z0; this.size = size; this.zoom = zoomFor(size);
    this.parent = parent; this.quarter = quarter;      // quarter of the parent: 1 = east half, 2 = south half
    this.mesh = null; this.trees = null; this.children = null;
    this.queued = false; this.midY = 0; this.prio = 0;
    this.job = null;                                   // its build, while that is with a worker or waiting to be shown: { canceled, result }
  }
}

export class Terrain {
  constructor(scene, quality = 'high') {
    this.group = new THREE.Group();
    this.group.matrixAutoUpdate = false;
    this.group.matrixWorldAutoUpdate = false;
    scene.add(this.group);
    ENV.tDetail.value = makeDetailTexture();
    this.atlas = new THREE.DataArrayTexture(new Uint8Array((TN * 2) * (TN * 2) * 4 * ATLAS_LAYERS), TN * 2, TN * 2, ATLAS_LAYERS);
    this.atlas.format = THREE.RGBAFormat; this.atlas.minFilter = this.atlas.magFilter = THREE.LinearFilter; this.atlas.needsUpdate = true;
    this.free = Array.from({ length: LAYERS }, (_, i) => LAYERS - 1 - i);
    this.tChunks = uSharedTexArray(this.atlas);
    this.tFields = uSharedTex(makeFieldsTexture());
    this.material = makeTerrainMaterial(this.tChunks, this.tFields);
    this.trees = new Trees(this.group, quality);
    this.index = makeIndex(); this.uv = makeUv(); this.uvParent = [0, 1, 2, 3].map((q) => makeUvParent(q & 1, q >> 1));
    this.queue = []; this.shown = []; this.chunkCount = 0;
    this.done = []; this.flying = 0; this.nudge = null;       // builds come back from the workers; in flight; who to tell
    this.pool = pool;                                         // (for the debug tools)
    this.stats = { sent: 0, dropped: 0, shown: 0 };            // patches sent to the workers; answers dropped because the camera had moved on; patches shown
    // Geometry that has just been made is sent to the graphics card on the next frame whether or not it is in
    // view yet: a mesh of it sits in this group for that one frame, with a material that draws nothing
    // (three.js uploads a mesh's buffers as it walks the scene). So uploads follow the budget, not the camera.
    this.fresh = new THREE.Group();
    this.fresh.matrixAutoUpdate = false;
    this.fresh.matrixWorldAutoUpdate = false;
    this.group.add(this.fresh);
    this.freshMat = new THREE.MeshBasicNodeMaterial({ visible: false });
    this.trees.upload = (g) => this.upload(g);
    this.trees.urbanCrop = (x0, z0, x1, z1) => (URBAN_GRID ? urbanCrop(x0, z0, x1, z1) : null);
    perf.tag(this.material, 'terrain');
    this.root = null; this.apron = null;
    // Two flat layers for the ground beyond the edge of the world: one of land, one of water.
    this.apronLayers = [this.free.pop(), this.free.pop()];
    this.apronLayers.forEach((slot, water) => {
      const tex = new Uint8Array(TN * TN * 4);
      for (let o = 0; o < TN * TN * 4; o += 4) { tex[o] = tex[o + 1] = tex[o + 2] = 127.5; tex[o + 3] = water ? 255 : 0; }
      this.writeSlot(slot, tex);
    });
  }

  /** Write a TNxTN RGBA patch texture into its 2x2 quadrant slot inside the 256-layer atlas. */
  writeSlot(slot, src) {
    const arrLayer = slot >> 2, qx = slot & 1, qy = (slot >> 1) & 1;
    const W = TN * 2, rowBytes = TN * 4, dst = this.atlas.image.data;
    const base = arrLayer * W * W * 4 + (qy * TN * W + qx * TN) * 4;
    for (let j = 0; j < TN; j++) dst.set(src.subarray(j * rowBytes, (j + 1) * rowBytes), base + j * W * 4);
    this.atlas.addLayerUpdate(arrLayer);
    this.atlas.needsUpdate = true;
  }

  /** Let go of every patch (and its trees): the window of the world is about to move. Call init() again afterward. */
  reset() {
    if (this.root) this.dispose(this.root);              // (cancels what the workers still have of it)
    this.root = null; this.queue.length = 0; this.shown.length = 0; this.done.length = 0;
    this.fresh.clear();
    pool.forget();
    this.trees?.reset();
    if (this.apron) { this.group.remove(this.apron); this.apron.geometry.dispose(); this.apron = null; }
  }

  /**
   * The world is a square window; past its edge the ground carries on at the level it had there, out to
   * where the haze takes it, so the land never ends in a cliff. A ring of plain quads, land or water as
   * the edge was.
   */
  buildApron() {
    const H = WORLD_HALF, n = 48, ring = [], pos = [], uv = [], lay = [];
    for (let k = 0; k < n; k++) ring.push([-H + (2 * H * k) / n, -H]);
    for (let k = 0; k < n; k++) ring.push([H, -H + (2 * H * k) / n]);
    for (let k = 0; k < n; k++) ring.push([H - (2 * H * k) / n, H]);
    for (let k = 0; k < n; k++) ring.push([-H, H - (2 * H * k) / n]);
    const inset = (p) => [p[0] * 0.999, p[1] * 0.999], y = (p) => Math.max(baseHeight(...inset(p)), 0), far = 2.4;
    for (let k = 0; k < ring.length; k++) {
      const a = ring[k], b = ring[(k + 1) % ring.length], ya = y(a), yb = y(b), m = inset([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      const layer = this.apronLayers[baseWater(m[0], m[1]) ? 1 : 0];
      // inner edge a little under the terrain's own edge (its skirt covers the join), outer edge far away
      pos.push(a[0], ya - 3, a[1], a[0] * far, ya - 3, a[1] * far, b[0], yb - 3, b[1], b[0], yb - 3, b[1], a[0] * far, ya - 3, a[1] * far, b[0] * far, yb - 3, b[1] * far);
      for (let v = 0; v < 6; v++) { uv.push(0.5, 0.5); lay.push(layer); }
    }
    const vCount = lay.length;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2));
    g.setAttribute('aUvP', new THREE.BufferAttribute(new Float32Array(vCount * 2), 2));
    g.setAttribute('aMorph', new THREE.BufferAttribute(new Float32Array(vCount * 4), 4));
    g.setAttribute('aLayer', new THREE.BufferAttribute(new Float32Array(lay), 1));
    this.apron = new THREE.Mesh(g, this.material);
    this.apron.frustumCulled = false; this.apron.matrixAutoUpdate = false; this.apron.updateMatrixWorld(true);
    this.group.add(this.apron);
  }

  /** Forward quality tier to the trees. */
  setQuality(level) {
    this.trees.setQuality(level);
  }

  /** Load the coarse zoom levels for the whole window of the world, then build the root patch. (Again after reset().) */
  async init() {
    const H = WORLD_HALF, gen = (this.initGen = (this.initGen || 0) + 1);
    this.reset();
    const root = new Node(-WORLD_HALF, -WORLD_HALF, WORLD_HALF * 2);
    await Promise.all([4, 5, 6, 7].map((z) => dem.loadArea(z, -H, -H, H, H, 0)));
    if (gen !== this.initGen) return;
    this.build(root);
    this.root = root;
    this.buildApron();
  }

  ready(node, prio) {
    const m = (node.size / (TN - 1)) * 2, x0 = node.x0 - m, z0 = node.z0 - m, x1 = node.x0 + node.size + m, z1 = node.z0 + node.size + m;
    // In a town the water of a fine patch is checked against the zoom where holes in the survey can be told from lakes.
    const doubt = node.zoom < 11 || !townsIn(node.x0, node.z0, node.x0 + node.size, node.z0 + node.size) || dem.wantDoubt(x0, z0, x1, z1, prio);
    return dem.ensure(node.zoom, x0, z0, x1, z1, prio) && doubt;
  }

  /**
   * Everything a patch is built from, gathered for patchbuild.buildPatch: the elevation under it, the airfields
   * and town that touch it, its parent's heights. Cheap (copies of a few tens of kilobytes). The node must
   * have its layer of the data texture already.
   */
  prepare(node) {
    const { x0, z0, size, zoom } = node, step = size / (TN - 1), par = node.parent;
    const xa = x0 - step, za = z0 - step, xb = x0 + size + step, zb = z0 + size + step;
    const town = townsIn(x0, z0, x0 + size, z0 + size), towny = zoom >= 11 && town, trees = size === TREE_SIZE;
    const job = {
      x0, z0, size, zoom, region: [REGION.lat0, REGION.lon0], layer: node.layer, quarter: node.quarter,
      win: dem.cut(zoom, xa, za, xb, zb),
      flats: flatsIn(xa, za, xb, zb),
      towny, doubt: towny ? dem.cut(DOUBT_Z, xa, za, xb, zb, false) : null,
      urban: !(towny || (trees && town)) ? null : URBAN_GRID ? urbanCrop(xa, za, xb, zb) : { fn: urbanDensity },
      parent: null,
      trees: trees ? { P: this.trees.layout, m: [moisture(x0, z0), moisture(x0 + size, z0), moisture(x0, z0 + size), moisture(x0 + size, z0 + size)], tl: treeline(z0 + size / 2), sea: oceanWoods(), towny: town } : null,
    };
    if (par && par.mesh) {
      const pp = par.mesh.geometry.attributes.position.array, h = new Float32Array(V * V);
      for (let i = 0; i < V * V; i++) h[i] = pp[i * 3 + 1];
      job.parent = { h, layer: par.layer, midY: par.midY, end: SPLIT * par.size };
    }
    return job;
  }

  /** Build a patch here and now, on the main thread: the root, and every patch when there are no workers. */
  build(node) {
    node.layer = this.free.pop();
    this.apply(node, buildPatch(this.prepare(node)));
  }

  /** Hand a patch to a worker. Its answer waits in `done` until a frame has room to show it. */
  send(node) {
    node.layer = this.free.pop();
    const job = this.prepare(node), state = node.job = { canceled: false, result: null };
    if (job.urban && job.urban.fn) { node.job = null; this.apply(node, buildPatch(job)); return; }     // (no grid to send: see setUrbanGrid)
    const flats = job.flats, step = node.size / (TN - 1), transfer = buffersOf(job);
    job.flats = null;
    this.flying++; this.stats.sent++;
    pool.run({ t: 'patch', job, flats, rect: [node.x0 - step, node.z0 - step, node.x0 + node.size + step, node.z0 + node.size + step] }, transfer).then((r) => {
      this.flying--;
      perf.worker('patch build', r.ms);
      if (state.canceled) { this.stats.dropped++; return; }
      state.result = r; this.done.push(node);
      if (this.nudge) { const f = this.nudge; this.nudge = null; f(); }
    }, (r) => {
      this.flying--;
      if (state.canceled) return;
      if (!r.dead) console.warn('A terrain patch could not be built in a worker:', r.err);
      node.job = null; node.queued = false; this.free.push(node.layer);         // back in the queue at the next walk
    });
  }

  /** Make a patch's mesh from its built data (r: see patchbuild.buildPatch) and its trees with it. */
  apply(node, r) {
    const { x0, z0, size } = node, layer = node.layer, half = size / 2, skirt = size * 0.05 + 6, { lo, hi } = r;
    this.writeSlot(layer, r.tex);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(r.pos, 3));
    g.setAttribute('uv', this.uv);
    g.setAttribute('aUvP', this.uvParent[node.quarter]);
    g.setAttribute('aMorph', new THREE.BufferAttribute(r.morph, 4));
    g.setAttribute('aLayer', new THREE.BufferAttribute(r.lay, 1));
    g.setIndex(this.index);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, (lo + hi) / 2, 0), Math.hypot(half * 1.4143, (hi - lo) / 2 + skirt));
    const mesh = new THREE.Mesh(g, this.material);
    mesh.position.set(x0 + half, 0, z0 + half);
    mesh.matrixAutoUpdate = false; mesh.updateMatrix(); mesh.updateMatrixWorld(true);
    mesh.visible = false;
    this.group.add(mesh);
    node.mesh = mesh; node.midY = (lo + hi) / 2;
    node.job = null; node.queued = false;
    this.chunkCount++; this.stats.shown++;
    this.upload(g);
    if (r.trees) node.trees = this.trees.apply(node, r.trees);
  }

  /** Have a new geometry's buffers sent to the graphics card on the next frame (see `fresh` in the constructor). */
  upload(geometry) {
    const m = new THREE.Mesh(geometry, this.freshMat);
    m.frustumCulled = false; m.matrixAutoUpdate = false;
    this.fresh.add(m);
  }

  dispose(node) {
    node.queued = false;
    // a build still with a worker, or back and waiting its turn: its answer is dropped, its layer is free again
    if (node.job) { node.job.canceled = true; node.job = null; this.free.push(node.layer); }
    if (node.children) { for (const c of node.children) this.dispose(c); node.children = null; }
    if (node.mesh) {
      this.group.remove(node.mesh); node.mesh.geometry.dispose(); node.mesh = null; this.chunkCount--; this.free.push(node.layer);
    }
    if (node.trees) { this.trees.dispose(node.trees); node.trees = null; }
  }

  dist(node, cam) {
    const dx = Math.max(node.x0 - cam.x, 0, cam.x - (node.x0 + node.size));
    const dz = Math.max(node.z0 - cam.z, 0, cam.z - (node.z0 + node.size));
    const dy = cam.y - node.midY;
    return Math.sqrt(dx * dx + dz * dz + dy * dy);
  }

  visit(node, cam) {
    if (node.trees) this.trees.show(node.trees);
    const d = this.dist(node, cam);
    const want = node.size > MIN_SIZE && d < node.size * (node.children ? MERGE : AHEAD);
    if (want) {
      if (!node.children) {
        const h = node.size / 2;
        node.children = [new Node(node.x0, node.z0, h, node, 0), new Node(node.x0 + h, node.z0, h, node, 1),
          new Node(node.x0, node.z0 + h, h, node, 2), new Node(node.x0 + h, node.z0 + h, h, node, 3)];
      }
      let ready = true;
      for (const c of node.children) {
        if (!c.mesh) {
          ready = false;
          c.prio = this.dist(c, cam) / c.size;
          if (!c.queued) { c.queued = true; this.queue.push(c); }
        }
      }
      // Inside SPLIT the children are drawn; outside it they wait, built, and this patch is drawn (the two are the
      // same surface there, so the swap can go either way without a jump and needs no hysteresis of its own).
      if (ready && d < node.size * SPLIT) { for (const c of node.children) this.visit(c, cam); return; }
      for (const c of node.children) if (c.children) { for (const g of c.children) this.dispose(g); c.children = null; }
    } else if (node.children) {
      for (const c of node.children) this.dispose(c);
      node.children = null;
    }
    node.mesh.visible = true; this.shown.push(node.mesh);
  }

  /**
   * Refine around the camera. Patches wait in the queue until their elevation tiles arrive, are built by the
   * workers nearest first, and are shown as the frame's upload budget allows (render/budget.js).
   * budgetMs: the most main-thread time to spend building when there are no workers. shared: false while a
   * flight is loading and no frame is at stake: then everything that is ready is taken at once.
   * Returns how many patches are still to come.
   */
  update(cam, budgetMs = 5, shared = true) {
    if (!this.root || !this.root.mesh) return 0;
    perf.cpuBegin('terrain walk');
    for (const m of this.shown) m.visible = false;
    this.shown.length = 0;
    this.fresh.clear();                                 // last frame's new geometry is with the graphics card by now
    this.trees.begin();
    this.queue = this.queue.filter((n) => n.queued && !n.mesh && !n.job);
    this.visit(this.root, cam);
    perf.cpuEnd();
    this.trees.update(cam, shared);
    const free = !shared || uploads.open, t0 = performance.now();
    // Patches the workers have finished, nearest first: each is a texture layer and a vertex buffer for the
    // graphics card, and a frame takes only what the budget has room for.
    if (this.done.length) {
      perf.cpuBegin('terrain upload');
      const done = this.done.filter((n) => n.job && n.job.result).sort((a, b) => a.prio - b.prio);
      let i = 0;
      for (; i < done.length; i++) {
        const n = done[i], r = n.job.result, bytes = PATCH_BYTES + (r.trees ? r.trees.count * 16 : 0);
        if (!free && !uploads.take(bytes)) break;
        const t = performance.now();
        this.apply(n, r);
        if (!free) uploads.spend(performance.now() - t);
      }
      this.done = done.slice(i);
      perf.cpuEnd();
    }
    if (this.queue.length) {
      this.queue.sort((a, b) => a.prio - b.prio);
      if (pool.ok) {
        // Two jobs a worker: one being built, one to go straight on with. Getting a job ready is a few copies
        // (about a tenth of a millisecond); all the same none is started on a frame that is already late, and
        // a frame spends a millisecond on it at most.
        perf.cpuBegin('terrain dispatch');
        const t1 = performance.now();
        for (const n of this.queue) {
          if (this.flying >= pool.size * 2 || !this.free.length) break;
          if (!n.queued || n.job || !this.ready(n, n.prio)) continue;
          if (!free && (uploads.behind || performance.now() - t1 > 1)) break;
          this.send(n);
        }
        perf.cpuEnd();
      } else {
        // no workers: build here, inside the time allowed, and not at all on a frame that is already late
        perf.cpuBegin('terrain build');
        for (const n of this.queue) {
          if (!n.queued || !this.free.length || !this.ready(n, n.prio)) continue;
          if (!free && !uploads.take(PATCH_BYTES)) break;
          const t = performance.now();
          this.build(n);
          if (!free) uploads.spend(performance.now() - t);
          if (performance.now() - t0 > budgetMs) break;
        }
        perf.cpuEnd();
      }
    }
    return this.queue.length + this.flying + this.done.length;
  }

  /** Resolve once full detail is built around a point (or a time limit passes). */
  async warm(cam, timeoutMs = 9000) {
    const t0 = performance.now();
    let idle = 0;
    while (performance.now() - t0 < timeoutMs) {
      const left = this.update(cam, 40, false);
      idle = left === 0 ? idle + 1 : 0;
      if (idle > 2) break;
      // wait for a tile or a finished patch (or a moment, whichever is first)
      if (left) await Promise.race([new Promise((r) => setTimeout(r, 30)), dem.arrived(), new Promise((r) => { this.nudge = r; })]);
      else await nextTurn();
    }
  }
}
