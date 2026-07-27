/**
 * Application entry point: wiring, the render loop, resize handling, the
 * adaptive-quality watchdog and WebGL context-loss recovery.
 */

import { config, MAX_PARTICLES } from './config.js';
import {
  createContext, Blitter, acquireExtensions, applyDefaultState,
} from './glcore.js';
import { FluidSimulation } from './fluid.js';
import { ParticleSystem } from './particles.js';
import { InputManager } from './input.js';
import { createUI } from './ui.js';
import { QualityWatchdog } from './quality.js';

/** Longest pointer stroke segment (in normalised units) before subdividing. */
const MAX_SEGMENT = 0.014;
/** Upper bound on sub-splats per pointer per frame — caps worst-case cost. */
const MAX_SUBSPLATS = 14;

const canvas = document.getElementById('scene');
const fallback = document.getElementById('fallback');
const fallbackReason = document.getElementById('fallback-reason');

/** Scratch objects — reused every frame, never re-allocated. */
const splatColor = { r: 0, g: 0, b: 0 };

const created = createContext(canvas);
if (created.error) {
  showFallback(created.error);
} else {
  start(created.gl, created.ext);
}

function showFallback(message) {
  fallbackReason.textContent = message;
  fallback.hidden = false;
  canvas.style.display = 'none';
  document.getElementById('panel').style.display = 'none';
  document.getElementById('stats').style.display = 'none';
  document.getElementById('hint').style.display = 'none';
}

function start(gl, initialExt) {
  let ext = initialExt;
  let blitter = null;
  let fluid = null;
  let particles = null;
  let input = null;
  let ui = null;

  let rafHandle = 0;
  let running = false;
  let contextLost = false;

  let lastTime = performance.now();
  let pixelRatio = 1;

  // FPS accounting (windowed, so the readout is stable).
  let framesInWindow = 0;
  let windowStart = lastTime;
  let displayedFps = 0;

  /** @type {QualityWatchdog} */
  let watchdog = null;

  // Ambient (idle) ink drops.
  let ambientTimer = 0;

  // ---------------------------------------------------------------- boot

  try {
    blitter = new Blitter(gl);
    fluid = new FluidSimulation(gl, ext, blitter, config);
    particles = new ParticleSystem(gl, config);
  } catch (error) {
    console.error(error);
    showFallback(`The simulation failed to initialise: ${error.message}`);
    return;
  }

  input = new InputManager(canvas, config);

  function applyQualityChange() {
    try {
      fluid.resize();
    } catch (error) {
      console.error('Failed to reallocate simulation targets:', error);
    }
  }

  watchdog = new QualityWatchdog(config, {
    onQualityChange: applyQualityChange,
    onChanged: (reason) => {
      console.info(`Adaptive quality: reduced ${reason} to hold the frame budget.`);
      ui.refresh();
    },
  });
  watchdog.warmup(lastTime);

  ui = createUI({
    onQualityChange: () => {
      applyQualityChange();
      watchdog.warmup(performance.now());
    },
    onReset: () => {
      fluid.clear();
      particles.reset();
      ambientTimer = 0;
      watchdog.warmup(performance.now());
      initialSplash();
    },
    onSplash: () => initialSplash(),
    onPauseChange: () => { /* the loop reads config.paused directly */ },
  });

  resizeCanvas();
  initialSplash();

  // ------------------------------------------------------------- resizing

  function resizeCanvas() {
    pixelRatio = Math.min(window.devicePixelRatio || 1, config.maxDevicePixelRatio);

    const width = Math.max(1, Math.round(canvas.clientWidth * pixelRatio));
    const height = Math.max(1, Math.round(canvas.clientHeight * pixelRatio));

    input.updateBounds();
    if (canvas.width === width && canvas.height === height) return false;

    canvas.width = width;
    canvas.height = height;
    try {
      fluid.resize();
    } catch (error) {
      console.error('Resize failed:', error);
    }
    return true;
  }

  const resizeObserver = new ResizeObserver(() => resizeCanvas());
  resizeObserver.observe(canvas);
  // devicePixelRatio can change without a size change (monitor switch, zoom).
  window.addEventListener('resize', resizeCanvas);

  // ---------------------------------------------------------------- input

  /**
   * Turn accumulated pointer movement into force + ink + ripple splats.
   * Long strokes are subdivided so a fast flick deposits a continuous trail
   * instead of one enormous impulse (which is what destabilises the solver).
   */
  function processPointers(dt) {
    for (const pointer of input.pointers.values()) {
      if (!pointer.moved) continue;
      pointer.moved = false;

      const startX = pointer.prevX;
      const startY = pointer.prevY;
      const rawX = pointer.x - startX;
      const rawY = pointer.y - startY;
      const dx = input.correctDeltaX(rawX);
      const dy = input.correctDeltaY(rawY);
      const distance = Math.hypot(dx, dy);

      pointer.prevX = pointer.x;
      pointer.prevY = pointer.y;
      if (distance < 1e-5) continue;

      // While paused the stroke is still consumed (so it does not accumulate
      // into one huge impulse on resume) but nothing is injected.
      if (config.paused) continue;

      const steps = Math.min(MAX_SUBSPLATS, Math.max(1, Math.ceil(distance / MAX_SEGMENT)));
      const invSteps = 1 / steps;

      // Total injected momentum is independent of how finely we subdivide.
      const forceX = dx * config.pointerForce * invSteps;
      const forceY = dy * config.pointerForce * invSteps;

      // Speed in screens/second drives ink volume and ripple amplitude.
      const speed = distance / Math.max(dt, 1 / 240);
      const intensity = Math.min(1, 0.3 + speed * 0.55);
      const inkScale = config.inkAmount * intensity * pointer.pressure / Math.sqrt(steps);

      const color = input.colorAt(pointer.hueOffset);
      splatColor.r = color.r * inkScale;
      splatColor.g = color.g * inkScale;
      splatColor.b = color.b * inkScale;

      const ripple = config.rippleStrength * intensity * invSteps;

      // Walk the segment from the previous frame's position to the current one.
      for (let i = 1; i <= steps; i++) {
        const t = i * invSteps;
        fluid.splat(
          startX + rawX * t,
          startY + rawY * t,
          forceX, forceY, splatColor, ripple,
        );
      }
    }
  }

  /** Keep the tank alive: periodic ink drops once the pointer has gone quiet. */
  function ambientDrops(dt) {
    if (config.paused || !input.isIdle || config.inkAmount <= 0) return;
    ambientTimer -= dt;
    if (ambientTimer > 0) return;
    ambientTimer = config.ambientSplatInterval * (0.7 + Math.random() * 0.6);

    const x = 0.12 + Math.random() * 0.76;
    const y = 0.12 + Math.random() * 0.76;
    const angle = Math.random() * Math.PI * 2;
    const strength = config.pointerForce * (0.0009 + Math.random() * 0.0016);

    const color = input.colorAt(Math.random() * 0.12);
    const amount = config.inkAmount * 0.9;
    splatColor.r = color.r * amount;
    splatColor.g = color.g * amount;
    splatColor.b = color.b * amount;

    fluid.splat(x, y, Math.cos(angle) * strength, Math.sin(angle) * strength,
      splatColor, config.rippleStrength * 0.8);
  }

  /** A burst of ink used at startup, on reset, and by the Splash button. */
  function initialSplash() {
    const count = 9;
    for (let i = 0; i < count; i++) {
      const x = 0.15 + Math.random() * 0.7;
      const y = 0.15 + Math.random() * 0.7;
      const angle = Math.random() * Math.PI * 2;
      const strength = 800 + Math.random() * 1600;

      const color = input.colorAt(i / count, 0.9, 1);
      const amount = Math.max(config.inkAmount, 0.2) * 1.2;
      splatColor.r = color.r * amount;
      splatColor.g = color.g * amount;
      splatColor.b = color.b * amount;

      fluid.splat(x, y, Math.cos(angle) * strength, Math.sin(angle) * strength,
        splatColor, config.rippleStrength * 1.4);
    }
    input.idleTime = 0;
  }

  // ------------------------------------------------------------- the loop

  function frame(now) {
    rafHandle = requestAnimationFrame(frame);
    if (contextLost) return;

    const frameMs = now - lastTime;
    lastTime = now;

    // Clamp to keep the solver stable after a stall, tab switch or breakpoint.
    const dt = Math.min(Math.max(frameMs / 1000, config.minTimestep), config.maxTimestep);

    input.advance(dt);
    processPointers(dt);
    ambientDrops(dt);

    if (!config.paused) {
      fluid.step(dt);
      if (config.particlesEnabled) particles.update(dt, fluid);
    }

    fluid.render();
    if (config.particlesEnabled) particles.render(fluid, pixelRatio);

    // --- stats + watchdog ---
    framesInWindow++;
    if (now - windowStart >= 500) {
      displayedFps = Math.round((framesInWindow * 1000) / (now - windowStart));
      framesInWindow = 0;
      windowStart = now;
      ui.setStats(
        displayedFps,
        config.particlesEnabled ? particles.count : 0,
        `${fluid.simWidth}×${fluid.simHeight}`,
      );
    }
    watchdog.sample(now, frameMs);
  }

  function startLoop() {
    if (running) return;
    running = true;
    lastTime = performance.now();
    windowStart = lastTime;
    framesInWindow = 0;
    rafHandle = requestAnimationFrame(frame);
  }

  function stopLoop() {
    running = false;
    cancelAnimationFrame(rafHandle);
    rafHandle = 0;
  }

  // --------------------------------------------------------- context loss

  canvas.addEventListener('webglcontextlost', (event) => {
    // Preventing the default is what makes restoration possible at all.
    event.preventDefault();
    contextLost = true;
    stopLoop();
    console.warn('WebGL context lost — waiting for restoration.');
  }, false);

  canvas.addEventListener('webglcontextrestored', () => {
    console.info('WebGL context restored — rebuilding GPU resources.');
    try {
      // Enabled extensions and fixed-function state are part of the context:
      // both are back at their defaults and must be re-established *before*
      // any float render target is allocated.
      ext = acquireExtensions(gl);
      if (!ext.colorBufferFloat) {
        throw new Error('float render targets are unavailable on the restored context');
      }
      applyDefaultState(gl);

      // Every GL object from the old context is gone; rebuild from scratch.
      blitter = new Blitter(gl);
      fluid = new FluidSimulation(gl, ext, blitter, config);
      particles = new ParticleSystem(gl, config);
      contextLost = false;
      resizeCanvas();
      initialSplash();
      watchdog.warmup(performance.now());
      startLoop();
    } catch (error) {
      console.error(error);
      showFallback(`Could not rebuild after context loss: ${error.message}`);
    }
  }, false);

  // Avoid a huge first dt (and a velocity explosion) when returning to the tab.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastTime = performance.now();
      windowStart = lastTime;
      framesInWindow = 0;
      watchdog.warmup(lastTime, 1000);
    }
  });

  window.addEventListener('beforeunload', () => {
    stopLoop();
    resizeObserver.disconnect();
    input.dispose();
    ui.dispose();
    particles.dispose();
    fluid.dispose();
    blitter.dispose();
  });

  // Fade the hint away as soon as the user actually interacts.
  canvas.addEventListener('pointerdown', () => ui.hideHint(), { once: true });
  canvas.addEventListener('pointermove', () => ui.hideHint(), { once: true });

  startLoop();

  // Small debugging handle. Uses getters so it keeps pointing at the live
  // objects even after a context-loss rebuild replaces them.
  window.__fluid = {
    config,
    input,
    MAX_PARTICLES,
    get fluid() { return fluid; },
    get particles() { return particles; },
    get running() { return running && !contextLost; },
  };
}
