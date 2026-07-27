/**
 * Central configuration for the whole simulation.
 *
 * Everything tweakable lives here so the UI, the fluid solver and the particle
 * system all read from one mutable object. The UI writes straight into `config`
 * (no events, no copies) which keeps the per-frame cost at zero.
 */

/**
 * Discrete quality tiers. `sim` drives the velocity/pressure grid, `dye` drives
 * the colour (ink) grid. The adaptive quality watchdog walks this ladder down
 * when the frame budget is consistently blown.
 */
export const QUALITY_LEVELS = [
  { name: 'Very low', sim: 64, dye: 256, pressureIterations: 12, bloomIterations: 5 },
  { name: 'Low', sim: 96, dye: 384, pressureIterations: 16, bloomIterations: 6 },
  { name: 'Medium', sim: 112, dye: 512, pressureIterations: 18, bloomIterations: 7 },
  { name: 'High', sim: 128, dye: 768, pressureIterations: 20, bloomIterations: 8 },
  { name: 'Ultra', sim: 192, dye: 1024, pressureIterations: 26, bloomIterations: 8 },
];

export const DEFAULT_QUALITY = 3; // "High" — smooth on a modern desktop GPU

/** Hard ceiling on the particle buffers. Sliders cannot exceed this. */
export const MAX_PARTICLES = 200000;

export const config = {
  // ---- resolution / performance -------------------------------------
  quality: DEFAULT_QUALITY,
  /** Device pixel ratio cap. 2 keeps retina sharp without quadrupling fill cost. */
  maxDevicePixelRatio: 2,
  /** Simulation runs on a fixed timestep for stability; frames are clamped. */
  maxTimestep: 1 / 60,
  minTimestep: 1 / 240,

  // ---- fluid solver ---------------------------------------------------
  /** Velocity damping per second. Higher == thicker, more viscous fluid. */
  viscosity: 0.28,
  /** Ink fade per second. Higher == ink disappears faster. */
  dyeDissipation: 0.62,
  /** Pressure field carry-over between frames (helps the solver converge). */
  pressureDissipation: 0.8,
  /** Vorticity confinement strength — puts the small curls back in. */
  vorticity: 26,
  /** Gaussian radius of pointer splats, in fractions of the smaller screen axis. */
  splatRadius: 0.14,
  /** Multiplier on pointer velocity injected into the field. */
  pointerForce: 5800,
  /** How much ink each pointer sample deposits. */
  inkAmount: 0.26,

  // ---- ripples (height field wave equation) ---------------------------
  /** Amplitude of the bump a moving pointer stamps into the height field. */
  rippleStrength: 0.55,
  /** Per-step energy retention of the wave field (1 == no damping). */
  rippleDamping: 0.994,
  /** Wave propagation speed squared. Must stay <= 0.5 for stability. */
  rippleSpeed: 0.36,
  /** How strongly the height gradient bends the ink underneath. */
  refraction: 0.35,
  /** Specular sheen from the water surface. */
  specular: 0.5,

  // ---- colour / look ---------------------------------------------------
  /** Hue rotations per second for the ink colour cycle. */
  colorSpeed: 0.14,
  /** Post-process bloom. */
  bloom: true,
  bloomIntensity: 0.62,
  bloomThreshold: 0.5,
  bloomSoftKnee: 0.7,
  exposure: 1.25,

  // ---- particles --------------------------------------------------------
  particlesEnabled: true,
  particleCount: 30000,
  particleSize: 1.6,
  particleOpacity: 0.28,
  /** Multiplier applied to the sampled fluid velocity when advecting particles. */
  particleSpeed: 1.0,
  particleLifeMin: 2.4,
  particleLifeMax: 7.0,

  // ---- ambient motion (keeps the fluid alive without input) --------------
  /** Strength of the slow curl-noise field applied every frame. */
  ambientForce: 0.5,
  /** Seconds between automatic ink drops when the pointer has been idle. */
  ambientSplatInterval: 0.95,
  /** Idle time before automatic ink drops kick in. */
  idleDelay: 1.2,

  // ---- runtime toggles ---------------------------------------------------
  paused: false,
  showStats: true,
  /** Let the watchdog drop quality when the frame rate collapses. */
  adaptiveQuality: true,
};

/** Snapshot of the defaults so "Reset" can restore them exactly. */
export const DEFAULTS = Object.freeze({ ...config });

/** Convenience accessor used by the solver and the UI. */
export function currentQuality() {
  return QUALITY_LEVELS[Math.max(0, Math.min(QUALITY_LEVELS.length - 1, config.quality | 0))];
}

/** Restore every value to its shipped default (used by the Reset button). */
export function resetConfig() {
  Object.assign(config, DEFAULTS);
}
