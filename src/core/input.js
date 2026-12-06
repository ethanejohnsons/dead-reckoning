// Keyboard, mouse and gamepad input. Flight axes are smoothed so tapping a
// key gives a gentle nudge and holding it ramps to full deflection.

const AXES = {
  pitch: [['KeyS', 'ArrowDown'], ['KeyW', 'ArrowUp']],      // + is stick back / nose up
  roll: [['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']],
  yaw: [['KeyE'], ['KeyQ']],
  throttle: [['KeyR', 'Equal'], ['KeyF', 'Minus']],
};
const AXIS_NAMES = ['pitch', 'roll', 'yaw'];
const ACTIONS = {
  KeyC: 'camera', KeyM: 'chart', KeyT: 'timeAccel', KeyG: 'autopilot', KeyH: 'help', Escape: 'pause', KeyP: 'pause',
  KeyV: 'wxPanel',
  Backquote: 'debug',          // developer tools: not listed in the game's own help
};
const deadzone = (v) => (Math.abs(v) < 0.12 ? 0 : (v - Math.sign(v) * 0.12) / 0.88);
const PAD_EDGES = [[1, 'camera'], [9, 'pause'], [8, 'chart'], [3, 'wxPanel']];

export class Input {
  constructor(el) {
    this.el = el;
    this.keys = new Set();
    this.pitch = 0; this.roll = 0; this.yaw = 0;      // smoothed -1..1
    this.raw = { pitch: 0, roll: 0, yaw: 0, throttle: 0 };
    this.brake = 0;
    this.look = { yaw: 0, pitch: 0, dragging: false, idle: 0 };
    this.zoom = 1; this.zoomTarget = 1;        // the wheel moves the target; the game eases zoom toward it every frame
    this.handlers = {};
    this.padPrev = [];
    this.enabled = true;

    this._onKeyDown = (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      // Space on a button reached with the keyboard presses it, as on any page (main.js blurs what the mouse clicks,
      // so a button keeps the focus only when Tab put it there).
      if (e.code === 'Space' && e.target instanceof Element && e.target.closest('button, summary, [role=option], [role=listbox]')) return;
      if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'ArrowDown' || e.code === 'ArrowLeft' || e.code === 'ArrowRight') e.preventDefault();
      if (e.repeat) return;
      this.keys.add(e.code);
      const a = ACTIONS[e.code];
      if (a) this.fire(a, e.shiftKey);
    };
    this._onKeyUp = (e) => this.keys.delete(e.code);
    this._onBlur = () => { this.keys.clear(); this.look.dragging = false; };
    this._onDown = (e) => { this.look.dragging = true; try { el.setPointerCapture(e.pointerId); } catch {} };
    this._onUp = () => { this.look.dragging = false; };
    this._onMove = (e) => {
      if (!this.look.dragging) return;
      this.look.yaw -= e.movementX * 0.005; this.look.pitch = Math.max(-1.2, Math.min(1.3, this.look.pitch + e.movementY * 0.004));
      this.look.idle = 0;
    };
    this._onWheel = (e) => { const px = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY; this.zoomTarget = Math.max(0.5, Math.min(3, this.zoomTarget * Math.exp(Math.max(-240, Math.min(240, px)) * 0.0011))); e.preventDefault(); };
    this._onDbl = () => { this.look.yaw = 0; this.look.pitch = 0; };

    addEventListener('keydown', this._onKeyDown);
    addEventListener('keyup', this._onKeyUp);
    addEventListener('blur', this._onBlur);
    el.addEventListener('pointerdown', this._onDown);
    el.addEventListener('pointerup', this._onUp);
    el.addEventListener('pointercancel', this._onUp);
    el.addEventListener('lostpointercapture', this._onUp);
    el.addEventListener('pointermove', this._onMove);
    el.addEventListener('wheel', this._onWheel, { passive: false });
    el.addEventListener('dblclick', this._onDbl);
  }

  dispose() {
    const el = this.el;
    removeEventListener('keydown', this._onKeyDown);
    removeEventListener('keyup', this._onKeyUp);
    removeEventListener('blur', this._onBlur);
    el.removeEventListener('pointerdown', this._onDown);
    el.removeEventListener('pointerup', this._onUp);
    el.removeEventListener('pointercancel', this._onUp);
    el.removeEventListener('lostpointercapture', this._onUp);
    el.removeEventListener('pointermove', this._onMove);
    el.removeEventListener('wheel', this._onWheel);
    el.removeEventListener('dblclick', this._onDbl);
  }

  on(action, fn) { this.handlers[action] = fn; }
  fire(action, shift) { if (this.enabled) this.handlers[action]?.(shift); }
  axis(name) {
    const [pos, neg] = AXES[name], keys = this.keys;
    let v = 0;
    for (let i = 0; i < pos.length; i++) if (keys.has(pos[i])) { v += 1; break; }
    for (let i = 0; i < neg.length; i++) if (keys.has(neg[i])) { v -= 1; break; }
    return v;
  }

  update(dt) {
    const r = this.raw;
    r.pitch = this.axis('pitch'); r.roll = this.axis('roll'); r.yaw = this.axis('yaw'); r.throttle = this.axis('throttle');
    let brake = this.keys.has('Space') || this.keys.has('KeyB') ? 1 : 0;

    let gp = null;
    const pads = navigator.getGamepads?.();
    if (pads) for (let i = 0; i < pads.length; i++) { const p = pads[i]; if (p && p.connected && p.axes.length >= 2) { gp = p; break; } }
    let analog = false;
    if (gp) {
      const ax = deadzone(gp.axes[0]), ay = deadzone(gp.axes[1]), az = deadzone(gp.axes[2] || 0);
      if (ax || ay || az) { analog = true; this.roll = ax * Math.abs(ax); this.pitch = ay * Math.abs(ay); this.yaw = az; r.roll = ax; r.pitch = ay; r.yaw = az; }
      const btns = gp.buttons;
      r.throttle += (btns[7]?.value || 0) - (btns[6]?.value || 0);
      brake = Math.max(brake, btns[0]?.value || 0);
      for (let j = 0; j < PAD_EDGES.length; j++) {
        const idx = PAD_EDGES[j][0], d = (btns[idx]?.value || 0) > 0.5;
        if (d && !this.padPrev[idx]) this.fire(PAD_EDGES[j][1]);
        this.padPrev[idx] = d;
      }
    }
    if (!analog) {
      for (let i = 0; i < 3; i++) {
        const k = AXIS_NAMES[i], target = r[k], cur = this[k];
        const rate = target !== 0 ? (Math.sign(target) !== Math.sign(cur) && cur !== 0 ? 6 : 2.6) : 5;
        this[k] = cur + Math.max(-rate * dt, Math.min(rate * dt, target - cur));
      }
    }
    this.brake = brake;
    // Free-look springs back after a few idle seconds.
    if (!this.look.dragging) {
      this.look.idle += dt;
      if (this.look.idle > 4) { const k = Math.exp(-dt * 2.5); this.look.yaw *= k; this.look.pitch *= k; }
    }
  }
}
