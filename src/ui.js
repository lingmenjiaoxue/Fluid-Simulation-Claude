/**
 * Control panel.
 *
 * The panel is built once from a declarative spec and then writes directly
 * into the shared `config` object — there is no state duplication, no
 * observers and no per-frame DOM work. The only recurring DOM writes are the
 * three `textContent` updates in `setStats`, which are throttled by the caller
 * and skipped when the value has not changed.
 */

import { config, QUALITY_LEVELS, MAX_PARTICLES, resetConfig } from './config.js';

/** Slider definitions, grouped in panel order. */
const SLIDER_GROUPS = [
  {
    label: 'Simulation',
    items: [
      {
        key: 'quality',
        name: 'Fluid resolution',
        min: 0,
        max: QUALITY_LEVELS.length - 1,
        step: 1,
        format: (v) => QUALITY_LEVELS[v].name,
        hook: 'quality',
      },
      { key: 'viscosity', name: 'Viscosity', min: 0, max: 4, step: 0.01, format: f2 },
      { key: 'vorticity', name: 'Vorticity', min: 0, max: 60, step: 0.5, format: f1 },
      { key: 'dyeDissipation', name: 'Dye dissipation', min: 0, max: 4, step: 0.01, format: f2 },
      { key: 'ambientForce', name: 'Ambient motion', min: 0, max: 3, step: 0.01, format: f2 },
    ],
  },
  {
    label: 'Pointer',
    items: [
      { key: 'pointerForce', name: 'Pointer force', min: 200, max: 16000, step: 50, format: f0 },
      { key: 'inkAmount', name: 'Ink amount', min: 0, max: 1.2, step: 0.005, format: f2 },
      { key: 'splatRadius', name: 'Splat radius', min: 0.02, max: 0.8, step: 0.005, format: f2 },
    ],
  },
  {
    label: 'Ripples',
    items: [
      { key: 'rippleStrength', name: 'Ripple strength', min: 0, max: 2, step: 0.01, format: f2 },
      { key: 'rippleDamping', name: 'Ripple damping', min: 0.95, max: 0.9999, step: 0.0001, format: f4 },
      { key: 'refraction', name: 'Refraction', min: 0, max: 1.5, step: 0.01, format: f2 },
      { key: 'specular', name: 'Surface sheen', min: 0, max: 2, step: 0.01, format: f2 },
    ],
  },
  {
    label: 'Particles',
    items: [
      {
        key: 'particleCount',
        name: 'Particle count',
        min: 0,
        max: MAX_PARTICLES,
        step: 1000,
        format: (v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : String(v)),
      },
      { key: 'particleSize', name: 'Particle size', min: 0.5, max: 6, step: 0.1, format: f1 },
      { key: 'particleOpacity', name: 'Particle glow', min: 0, max: 1, step: 0.01, format: f2 },
      { key: 'particleSpeed', name: 'Particle drift', min: 0, max: 3, step: 0.01, format: f2 },
    ],
  },
  {
    label: 'Look',
    items: [
      { key: 'colorSpeed', name: 'Colour cycling', min: 0, max: 1.5, step: 0.005, format: f3 },
      { key: 'bloomIntensity', name: 'Bloom', min: 0, max: 2, step: 0.01, format: f2 },
      { key: 'bloomThreshold', name: 'Bloom threshold', min: 0.05, max: 1.5, step: 0.01, format: f2 },
      { key: 'exposure', name: 'Exposure', min: 0.3, max: 3, step: 0.01, format: f2 },
    ],
  },
];

const TOGGLES = [
  { key: 'particlesEnabled', name: 'Particles' },
  { key: 'bloom', name: 'Bloom / glow' },
  { key: 'showStats', name: 'Performance display', hook: 'stats' },
  { key: 'adaptiveQuality', name: 'Adaptive quality' },
];

function f0(v) { return String(Math.round(v)); }
function f1(v) { return v.toFixed(1); }
function f2(v) { return v.toFixed(2); }
function f3(v) { return v.toFixed(3); }
function f4(v) { return v.toFixed(4); }

/**
 * @param {object} hooks
 * @param {() => void} hooks.onQualityChange  reallocate simulation targets
 * @param {() => void} hooks.onReset          clear fields + reseed particles
 * @param {() => void} hooks.onSplash         random ink burst
 * @param {(paused: boolean) => void} hooks.onPauseChange
 */
export function createUI(hooks) {
  const panel = document.getElementById('panel');
  const body = document.getElementById('panel-body');
  const toggleButton = document.getElementById('panel-toggle');
  const statsEl = document.getElementById('stats');
  const hintEl = document.getElementById('hint');

  const fpsEl = document.getElementById('stat-fps');
  const particlesEl = document.getElementById('stat-particles');
  const resEl = document.getElementById('stat-res');

  /** Live slider/label registry so external changes can refresh the panel. */
  const bindings = [];

  for (const group of SLIDER_GROUPS) {
    const heading = document.createElement('div');
    heading.className = 'group__label';
    heading.textContent = group.label;
    body.appendChild(heading);

    for (const spec of group.items) {
      bindings.push(buildSlider(body, spec, hooks));
    }
  }

  const toggleHeading = document.createElement('div');
  toggleHeading.className = 'group__label';
  toggleHeading.textContent = 'Options';
  body.appendChild(toggleHeading);

  for (const spec of TOGGLES) {
    bindings.push(buildToggle(body, spec, hooks, () => applyStatsVisibility()));
  }

  // --- buttons ---------------------------------------------------------
  const buttons = document.createElement('div');
  buttons.className = 'buttons';
  body.appendChild(buttons);

  const pauseButton = makeButton(buttons, 'Pause', () => setPaused(!config.paused));
  makeButton(buttons, 'Splash', () => hooks.onSplash());
  const resetButton = makeButton(buttons, 'Reset simulation', () => doReset());
  resetButton.classList.add('btn--wide');

  const note = document.createElement('p');
  note.className = 'note';
  note.innerHTML = '<kbd>space</kbd> pause &middot; <kbd>R</kbd> reset &middot; '
    + '<kbd>P</kbd> particles &middot; <kbd>S</kbd> stats &middot; <kbd>H</kbd> panel';
  body.appendChild(note);

  // --- panel collapse ---------------------------------------------------
  let collapsed = false;
  function setCollapsed(value) {
    collapsed = value;
    panel.classList.toggle('is-collapsed', collapsed);
    toggleButton.textContent = collapsed ? '+' : '–';
    toggleButton.setAttribute('aria-expanded', String(!collapsed));
  }
  toggleButton.addEventListener('click', () => setCollapsed(!collapsed));

  // Start collapsed on narrow screens so the canvas is not covered.
  if (window.innerWidth < 720) setCollapsed(true);

  // --- actions ----------------------------------------------------------
  function setPaused(value) {
    config.paused = value;
    pauseButton.textContent = value ? 'Resume' : 'Pause';
    hooks.onPauseChange(value);
  }

  function doReset() {
    const wasCollapsed = collapsed;
    resetConfig();
    refresh();
    setCollapsed(wasCollapsed);
    setPaused(false);
    applyStatsVisibility();
    hooks.onQualityChange();
    hooks.onReset();
  }

  function applyStatsVisibility() {
    statsEl.hidden = !config.showStats;
  }
  applyStatsVisibility();

  /** Push current config values back into every control (after a reset). */
  function refresh() {
    for (const binding of bindings) binding.refresh();
  }

  // --- keyboard shortcuts ------------------------------------------------
  function onKeyDown(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    switch (event.key.toLowerCase()) {
      case ' ':
      case 'spacebar':
        event.preventDefault();
        setPaused(!config.paused);
        break;
      case 'r': doReset(); break;
      case 'p':
        config.particlesEnabled = !config.particlesEnabled;
        refresh();
        break;
      case 's':
        config.showStats = !config.showStats;
        applyStatsVisibility();
        refresh();
        break;
      case 'h': setCollapsed(!collapsed); break;
      default: break;
    }
  }
  window.addEventListener('keydown', onKeyDown);

  // --- hint fade ---------------------------------------------------------
  let hintHidden = false;
  function hideHint() {
    if (hintHidden) return;
    hintHidden = true;
    hintEl.classList.add('is-hidden');
  }
  window.setTimeout(hideHint, 6000);

  // --- stats -------------------------------------------------------------
  let lastFps = -1;
  let lastParticles = -1;
  let lastRes = '';

  return {
    /** Throttled, change-guarded stats write. No layout is read here. */
    setStats(fps, particleCount, resolutionLabel) {
      if (!config.showStats) return;
      if (fps !== lastFps) { fpsEl.textContent = String(fps); lastFps = fps; }
      if (particleCount !== lastParticles) {
        particlesEl.textContent = particleCount.toLocaleString('en-US');
        lastParticles = particleCount;
      }
      if (resolutionLabel !== lastRes) {
        resEl.textContent = resolutionLabel;
        lastRes = resolutionLabel;
      }
    },
    /** Called by the adaptive-quality watchdog so the slider stays truthful. */
    refresh,
    setPaused,
    hideHint,
    dispose() {
      window.removeEventListener('keydown', onKeyDown);
      body.replaceChildren();
    },
  };
}

function buildSlider(parent, spec, hooks) {
  const row = document.createElement('div');
  row.className = 'ctrl';

  const head = document.createElement('div');
  head.className = 'ctrl__head';

  const name = document.createElement('span');
  name.className = 'ctrl__name';
  name.textContent = spec.name;

  const value = document.createElement('span');
  value.className = 'ctrl__value';

  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(spec.min);
  input.max = String(spec.max);
  input.step = String(spec.step);
  input.setAttribute('aria-label', spec.name);

  head.append(name, value);
  row.append(head, input);
  parent.appendChild(row);

  function paint() {
    const current = config[spec.key];
    input.value = String(current);
    value.textContent = spec.format(current);
  }

  input.addEventListener('input', () => {
    const parsed = spec.step >= 1 ? parseInt(input.value, 10) : parseFloat(input.value);
    config[spec.key] = parsed;
    value.textContent = spec.format(parsed);
    if (spec.hook === 'quality') hooks.onQualityChange();
  });

  paint();
  return { refresh: paint };
}

function buildToggle(parent, spec, hooks, onStatsChange) {
  const row = document.createElement('label');
  row.className = 'toggle';
  row.tabIndex = 0;
  row.setAttribute('role', 'switch');

  const name = document.createElement('span');
  name.textContent = spec.name;

  const knob = document.createElement('span');
  knob.className = 'toggle__switch';

  row.append(name, knob);
  parent.appendChild(row);

  function paint() {
    const on = !!config[spec.key];
    row.classList.toggle('is-on', on);
    row.setAttribute('aria-checked', String(on));
  }

  function flip() {
    config[spec.key] = !config[spec.key];
    paint();
    if (spec.hook === 'stats') onStatsChange();
  }

  row.addEventListener('click', flip);
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      flip();
    }
  });

  paint();
  return { refresh: paint };
}

function makeButton(parent, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn';
  button.textContent = label;
  button.addEventListener('click', onClick);
  parent.appendChild(button);
  return button;
}
