import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { Vector3, Quaternion } from 'three';
import { clamp, smoothstep, noise1, mulberry32 } from '../src/core/noise.js';
import { uploads } from '../src/render/budget.js';
import { decodeTile, inRing } from '../src/world/mvt.js';
import { RE, MU_E, makeClock, enu, dot, len } from '../src/space/frames.js';
import { elements, coast, predict, makePath } from '../src/space/orbit.js';
import { Aircraft } from '../src/aircraft/physics.js';
import { AIRCRAFT } from '../src/aircraft/variants.js';
import { Weather } from '../src/weather/weather.js';
import * as dem from '../src/world/dem.js';
import { tierForHardware } from '../src/render/autoquality.js';
import { aerialCovers } from '../src/world/imagery.js';
import { MapTiles, SatTiles } from '../src/ui/maptiles.js';

describe('core/noise', () => {
  it('clamp handles NaN and out-of-range values safely', () => {
    assert.equal(clamp(NaN, 0, 1), 0);
    assert.equal(clamp(-5, 0, 1), 0);
    assert.equal(clamp(5, 0, 1), 1);
    assert.equal(clamp(0.4, 0, 1), 0.4);
  });

  it('smoothstep handles degenerate equal edges without NaN', () => {
    assert.equal(smoothstep(2, 2, 1), 0);
    assert.equal(smoothstep(2, 2, 2), 1);
    assert.equal(smoothstep(2, 2, 3), 1);
    assert.equal(smoothstep(0, 1, 0.5), 0.5);
  });

  it('noise1 is deterministic and bounded', () => {
    const a = noise1(12.345, 7);
    const b = noise1(12.345, 7);
    assert.equal(a, b);
    assert.ok(Number.isFinite(a) && a >= 0 && a <= 1);
  });

  it('mulberry32 produces finite [0,1) sequence', () => {
    const r = mulberry32(42);
    for (let i = 0; i < 100; i++) {
      const v = r();
      assert.ok(v >= 0 && v < 1);
    }
  });
});

describe('render/budget', () => {
  it('spend ignores work while open and caps carry-over debt', () => {
    uploads.open = false;
    uploads.leftMs = 0; uploads.leftBytes = 0;
    uploads.begin(16.7);
    const fullMs = uploads.leftMs;
    uploads.open = true;
    uploads.spend(500);
    assert.equal(uploads.leftMs, fullMs);

    uploads.open = false;
    uploads.take(uploads.bytes * 10);
    uploads.spend(500);
    // Next frame caps debt to one frame's budget so streaming cannot starve for seconds.
    uploads.begin(16.7);
    assert.ok(uploads.leftMs >= 0);
    assert.ok(uploads.leftBytes >= 0);
  });
});

describe('world/mvt', () => {
  it('inRing accurately classifies points inside and outside polygons', () => {
    const sq = [0, 0, 10, 0, 10, 10, 0, 10];
    assert.equal(inRing(5, 5, sq), true);
    assert.equal(inRing(-1, 5, sq), false);
    assert.equal(inRing(15, 5, sq), false);
    assert.equal(inRing(5, 5, []), false);
  });

  it('decodeTile survives truncated or malformed protobuf payloads without throwing', () => {
    assert.deepEqual(decodeTile(new Uint8Array(0)), {});
    // Truncated length-delimited field claiming huge length.
    const bad = new Uint8Array([0x1a, 0xff, 0xff, 0x01, 0x00]);
    const res = decodeTile(bad);
    assert.equal(typeof res, 'object');
  });
});

describe('space/frames', () => {
  it('enu produces an orthonormal right-handed frame at poles and equator', () => {
    const B = new Array(9);
    for (const r of [[0, 0, RE], [0, 0, -RE], [RE, 0, 0], [0, RE, 0]]) {
      enu(r, B);
      const e = B.slice(0, 3), n = B.slice(3, 6), u = B.slice(6, 9);
      assert.ok(Math.abs(len(e) - 1) < 1e-12);
      assert.ok(Math.abs(len(n) - 1) < 1e-12);
      assert.ok(Math.abs(len(u) - 1) < 1e-12);
      assert.ok(Math.abs(dot(e, n)) < 1e-12);
      assert.ok(Math.abs(dot(e, u)) < 1e-12);
      assert.ok(Math.abs(dot(n, u)) < 1e-12);
    }
  });
});

describe('space/orbit', () => {
  it('elements handles circular, parabolic, radial, and hyperbolic trajectories without NaN', () => {
    const r0 = [RE + 400e3, 0, 0];
    const vCirc = Math.sqrt(MU_E / r0[0]);
    const circ = elements(r0, [0, vCirc, 0], MU_E, RE);
    assert.equal(circ.bound, true);
    assert.ok(Math.abs(circ.pe - 400e3) < 1);
    assert.ok(Math.abs(circ.ap - 400e3) < 1);

    const vEsc = Math.sqrt((2 * MU_E) / r0[0]);
    const para = elements(r0, [0, vEsc, 0], MU_E, RE);
    assert.equal(para.bound, false);
    assert.ok(Number.isFinite(para.pe));

    const radial = elements(r0, [0, 0, 0], MU_E, RE);
    assert.ok(Number.isFinite(radial.pe));

    const hyp = elements(r0, [-2000, vEsc * 1.4, 0], MU_E, RE);
    assert.equal(hyp.bound, false);
    assert.ok(Number.isFinite(hyp.tPe) && hyp.tPe > 0);
  });

  it('coast terminates early on Earth impact', () => {
    const clock = makeClock(0, 80, 12, 0.25);
    const r = [RE + 50e3, 0, 0];
    const v = [-5000, 0, 0];
    const done = coast(clock, 0, r, v, 3600);
    assert.ok(done < 60, `expected early impact termination, got ${done}s`);
  });

  it('predict completes cleanly for low-altitude suborbital arc', () => {
    const clock = makeClock(0, 80, 12, 0.25);
    const path = makePath(200);
    predict(clock, 0, [RE + 20e3, 0, 0], [500, 2000, 0], path, 3600);
    assert.ok(path.n > 1);
  });
});

describe('aircraft/physics', () => {
  const makeEnv = (wx = 0, wz = 0) => ({
    wind: new Vector3(wx, 0, wz),
    turb: 0,
    ground: () => 0,
    surface: () => 'paved',
  });
  const neutralCtl = { pitch: 0, roll: 0, yaw: 0 };

  it('remains finite through 90-degree knife-edge bank and large dt steps', () => {
    const c172 = AIRCRAFT.find((a) => a.id === 'c172').spec;
    const ac = new Aircraft(c172);
    ac.placeInAir(0, 1000, 0, 0, 55);
    ac.quat.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, -1), Math.PI / 2));
    const env = makeEnv();
    for (let i = 0; i < 240; i++) {
      ac.step(i === 10 ? 1.5 : 1 / 60, neutralCtl, env);
      assert.ok(Number.isFinite(ac.pos.x) && Number.isFinite(ac.pos.y) && Number.isFinite(ac.pos.z));
      assert.ok(Number.isFinite(ac.bank) && Number.isFinite(ac.pitch) && Number.isFinite(ac.heading));
      assert.ok(Number.isFinite(ac.gLoad));
    }
  });

  it('reports ~1g while parked on runway with strong tailwind', () => {
    const b737 = AIRCRAFT.find((a) => a.id === 'b737').spec;
    const ac = new Aircraft(b737);
    ac.placeOnGround(0, 0, 0, 0);
    const env = makeEnv(0, -20);
    for (let i = 0; i < 120; i++) ac.step(1 / 60, neutralCtl, env);
    assert.ok(Number.isFinite(ac.gLoad) && Math.abs(ac.gLoad - 1) < 0.25, `expected ~1g parked, got ${ac.gLoad}`);
    assert.equal(ac.crashed, null);
  });
});

describe('weather/weather', () => {
  it('sets up situations, transitions with zero haze guard, and updates grain after transition', () => {
    const w = new Weather();
    w.setup('storms', { ax: 0, az: 0, bx: 0, bz: 0 }, 14, 1); // zero-length route tests dist || 1 guard
    assert.ok(Number.isFinite(w.density(0, 1500, 0)));
    const g0 = { ...w.grain() };
    w.haze = 0; // pathological zero haze should not produce NaN during transition
    w.transitionTo('gale', { ax: 0, az: 0, bx: 50000, bz: 0 }, 10, 2);
    for (let i = 0; i < 12; i++) w.update(1);
    assert.ok(Number.isFinite(w.haze) && w.haze > 0);
    assert.equal(w.trans, null);
    const g1 = w.grain();
    assert.ok(Number.isFinite(g1.x) && Number.isFinite(g1.z));
    assert.ok(Math.hypot(g1.x, g1.z) > 0.99);
    // Shift moisture + forming state cleanly
    w.shift(4000, -4000);
    assert.ok(Number.isFinite(w.density(0, 1500, 0)));
    assert.ok(Number.isFinite(g0.x));
  });
});

describe('world/dem', () => {
  it('heightAt returns finite fallback when tiles are unloaded', () => {
    assert.ok(Number.isFinite(dem.heightAt(0, 0, 11)));
  });
});

describe('render/autoquality', () => {
  const mkWebGPU = (adapterInfo) => ({ backend: { isWebGPUBackend: true, device: { adapterInfo } } });
  const mkWebGL = (renderer) => ({
    getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 1 }),
    getParameter: () => renderer,
  });

  it('detects discrete and modern WebGPU adapterInfo architectures accurately', () => {
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'nvidia', architecture: 'ada-lovelace', device: '', description: '' })), 'high');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'nvidia', architecture: 'ampere', device: '', description: '' })), 'high');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'amd', architecture: 'rdna-3', device: '', description: '' })), 'high');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'intel', architecture: 'xe-hpg', device: '', description: '' })), 'high');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'apple', architecture: 'metal-3', device: '', description: '' })), 'high');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'apple', architecture: 'metal-2', device: '', description: '' })), 'med');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'intel', architecture: 'xe-lpg', device: '', description: '' })), 'med');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'intel', architecture: 'gen-9', device: '', description: '' })), 'low');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'google', architecture: 'swiftshader', device: '', description: '' })), 'low');
    assert.equal(tierForHardware(mkWebGPU({ vendor: 'qualcomm', architecture: 'adreno-7xx', device: '', description: '' })), 'low');
  });

  it('preserves WebGL renderer string classification', () => {
    assert.equal(tierForHardware(mkWebGL('ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11)')), 'high');
    assert.equal(tierForHardware(mkWebGL('Intel(R) Iris(R) Xe Graphics')), 'med');
    assert.equal(tierForHardware(mkWebGL('Google SwiftShader')), 'low');
  });
});

describe('world/imagery & ui/maptiles', () => {
  it('aerialCovers supports global non-polar regions', () => {
    assert.equal(aerialCovers(44.45, -68.36), true);   // Maine
    assert.equal(aerialCovers(47.37, 8.54), true);     // Zurich
    assert.equal(aerialCovers(35.68, 139.69), true);   // Tokyo
    assert.equal(aerialCovers(-33.86, 151.21), true);  // Sydney
    assert.equal(aerialCovers(89.5, 0), false);
  });

  it('SatTiles and MapTiles pick bounded zoom levels cleanly', () => {
    const map = new MapTiles(), sat = new SatTiles();
    assert.equal(map.zoomFor(1e-7), 0);
    assert.equal(map.zoomFor(10), 14);
    assert.equal(sat.zoomFor(1e-7), 0);
    assert.equal(sat.zoomFor(10), 17);
    assert.ok(sat.zoomFor(0.05) >= map.zoomFor(0.05));
  });
});
