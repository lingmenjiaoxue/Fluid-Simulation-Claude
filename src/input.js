/**
 * Pointer input.
 *
 * Uses Pointer Events exclusively, so mouse, touch and stylus all arrive
 * through one code path and multiple simultaneous touches are tracked
 * independently. Pointer records are pooled — no object is allocated while the
 * user is moving.
 *
 * Coordinates are normalised to 0..1 with the origin at the bottom-left to
 * match GL texture space, and are always derived from the canvas bounding rect
 * so they stay correct after a resize.
 */

/** Reusable pointer record. */
class PointerRecord {
  constructor() {
    this.reset(-1);
  }

  reset(id) {
    this.id = id;
    this.x = 0;
    this.y = 0;
    this.prevX = 0;
    this.prevY = 0;
    this.down = false;
    this.moved = false;
    this.hueOffset = Math.random() * 0.2;
    this.pressure = 1;
  }
}

export class InputManager {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} config shared mutable config
   */
  constructor(canvas, config) {
    this.canvas = canvas;
    this.config = config;

    /** @type {Map<number, PointerRecord>} */
    this.pointers = new Map();
    /** @type {PointerRecord[]} */
    this.pool = [];

    /** Global hue phase, advanced every frame by the colour-cycle speed. */
    this.hue = Math.random();
    /** Seconds since the last real pointer movement (drives idle behaviour). */
    this.idleTime = 0;

    /** Scratch colour object reused by `colorAt` — never allocated per splat. */
    this.scratchColor = { r: 0, g: 0, b: 0 };

    /**
     * Cached canvas rect. Reading getBoundingClientRect() inside pointermove
     * would force a layout on every event, so it is refreshed only on resize.
     */
    this.bounds = { left: 0, top: 0, width: 1, height: 1 };
    this.updateBounds();

    this.#bind();
  }

  /** Re-read the canvas rect. Must be called whenever the canvas is resized. */
  updateBounds() {
    const rect = this.canvas.getBoundingClientRect();
    this.bounds.left = rect.left;
    this.bounds.top = rect.top;
    this.bounds.width = rect.width || 1;
    this.bounds.height = rect.height || 1;
  }

  #bind() {
    const canvas = this.canvas;
    const opts = { passive: false };

    this.onPointerDown = (e) => {
      const p = this.#acquire(e.pointerId);
      this.#setPosition(p, e, true);
      p.down = true;
      p.pressure = readPressure(e);
      this.idleTime = 0;
      // Keep receiving moves when the drag leaves the canvas.
      if (canvas.setPointerCapture) {
        try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      e.preventDefault();
    };

    this.onPointerMove = (e) => {
      let p = this.pointers.get(e.pointerId);
      if (!p) {
        // Hovering mouse / pen: start tracking on the first move.
        p = this.#acquire(e.pointerId);
        this.#setPosition(p, e, true);
        return;
      }
      this.#setPosition(p, e, false);
      p.pressure = readPressure(e);
      p.moved = true;
      this.idleTime = 0;
      e.preventDefault();
    };

    this.onPointerUp = (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      p.down = false;
      // A mouse keeps hovering after the button is released; touch/pen do not.
      if (e.pointerType !== 'mouse') this.#release(e.pointerId);
      if (canvas.releasePointerCapture && canvas.hasPointerCapture?.(e.pointerId)) {
        try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      }
    };

    this.onPointerLeave = (e) => this.#release(e.pointerId);
    this.onContextMenu = (e) => e.preventDefault();
    // Belt and braces alongside `touch-action: none` in CSS.
    this.onTouchMove = (e) => e.preventDefault();

    canvas.addEventListener('pointerdown', this.onPointerDown, opts);
    canvas.addEventListener('pointermove', this.onPointerMove, opts);
    window.addEventListener('pointerup', this.onPointerUp, opts);
    window.addEventListener('pointercancel', this.onPointerUp, opts);
    canvas.addEventListener('pointerleave', this.onPointerLeave, opts);
    canvas.addEventListener('contextmenu', this.onContextMenu);
    canvas.addEventListener('touchmove', this.onTouchMove, opts);
  }

  #acquire(id) {
    let p = this.pointers.get(id);
    if (p) return p;
    p = this.pool.pop() || new PointerRecord();
    p.reset(id);
    this.pointers.set(id, p);
    return p;
  }

  #release(id) {
    const p = this.pointers.get(id);
    if (!p) return;
    this.pointers.delete(id);
    if (this.pool.length < 16) this.pool.push(p);
  }

  /** Convert a client-space event to normalised GL coordinates. */
  #setPosition(p, event, snap) {
    const b = this.bounds;
    const x = (event.clientX - b.left) / b.width;
    const y = 1 - (event.clientY - b.top) / b.height;
    p.x = x;
    p.y = y;
    if (snap) { p.prevX = x; p.prevY = y; }
    // `prev` is deliberately NOT advanced here: the render loop consumes the
    // whole accumulated segment once per frame, so several move events between
    // two frames become one long (sub-divided) stroke instead of being lost.
  }

  /** Advance the colour cycle and the idle timer. Call once per frame. */
  advance(dt) {
    this.hue = (this.hue + dt * this.config.colorSpeed) % 1;
    this.idleTime += dt;
  }

  /** True when nothing has moved for longer than the configured idle delay. */
  get isIdle() {
    return this.idleTime > this.config.idleDelay;
  }

  /**
   * Ink colour for a pointer (or for ambient drops when `offset` is supplied).
   * Returns the shared scratch object — copy it if you need to keep it.
   */
  colorAt(offset = 0, saturation = 0.85, value = 1) {
    return hsvToRgb(this.scratchColor, (this.hue + offset) % 1, saturation, value);
  }

  /** Aspect-correct the horizontal component of a pointer delta. */
  correctDeltaX(delta) {
    const aspect = this.canvas.width / this.canvas.height;
    return aspect < 1 ? delta * aspect : delta;
  }

  /** Aspect-correct the vertical component of a pointer delta. */
  correctDeltaY(delta) {
    const aspect = this.canvas.width / this.canvas.height;
    return aspect > 1 ? delta / aspect : delta;
  }

  dispose() {
    const canvas = this.canvas;
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    canvas.removeEventListener('pointerleave', this.onPointerLeave);
    canvas.removeEventListener('contextmenu', this.onContextMenu);
    canvas.removeEventListener('touchmove', this.onTouchMove);
    this.pointers.clear();
    this.pool.length = 0;
  }
}

/**
 * Only a stylus reports meaningful pressure. A mouse reports 0.5 while a button
 * is held and 0 otherwise, and touch is unreliable — scaling ink by either
 * would make a drag deposit *less* ink than a hover, so both are pinned to 1.
 */
function readPressure(event) {
  if (event.pointerType !== 'pen') return 1;
  return event.pressure > 0 ? Math.max(0.15, event.pressure) : 1;
}

/**
 * HSV -> RGB writing into `out`. Kept here (rather than in a shader) because
 * splat colours are uniforms, and this runs a handful of times per frame.
 */
export function hsvToRgb(out, h, s, v) {
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);

  switch (i % 6) {
    case 0: out.r = v; out.g = t; out.b = p; break;
    case 1: out.r = q; out.g = v; out.b = p; break;
    case 2: out.r = p; out.g = v; out.b = t; break;
    case 3: out.r = p; out.g = q; out.b = v; break;
    case 4: out.r = t; out.g = p; out.b = v; break;
    default: out.r = v; out.g = p; out.b = q; break;
  }
  return out;
}
