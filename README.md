# Ink & Water

An interactive WebGL2 water-and-ink simulation. Pointer movement injects
momentum into a real fluid solver, stamps expanding ripples into a surface
height field, and releases luminous ink that advects, curls and dissipates
through the flow. Tens of thousands of GPU particles ride the same velocity
field to add fine detail.

Plain HTML, CSS, JavaScript modules, WebGL2 and GLSL. No frameworks, no build
step, no external assets.

## Running it

### No server — just open the file

**Double-click `ink-and-water.html`.** It is a single self-contained file with
the stylesheet and all twelve modules inlined; it runs straight from
`file://` with nothing installed and nothing serving.

### With a server (for development)

`index.html` loads `src/` as ES modules. Module scripts are fetched by the
browser, and `file://` pages have an opaque origin, so that entry point needs
HTTP. A zero-dependency static server is included — no `npm install` needed:

```bash
node scripts/dev-server.js       # or: npm start   ->  http://localhost:5173
```

Pass a port as the first argument (`node scripts/dev-server.js 8080`) if 5173
is taken. Any other static server works too — `npx serve .`,
`python -m http.server`, or Vite.

### Rebuilding the standalone file

`ink-and-water.html` is generated. After editing anything under `src/` or
`styles.css`, regenerate it:

```bash
node scripts/build.js            # or: npm run build
```

`scripts/build.js` walks the import graph from `src/main.js`, topologically
sorts it, strips the `import`/`export` syntax, and inlines the result as one
classic script. It refuses to run on anything it cannot express flatly
(default exports, `export { ... }` lists, dynamic `import()`, namespace
imports, circular edges), so a silently wrong bundle is not possible.

**Requirements:** a browser with WebGL2 and `EXT_color_buffer_float` (Chrome,
Edge, Firefox, Safari 15+). If either is missing the page shows an explanatory
message instead of a blank canvas.

## Controls

| Input | Action |
| --- | --- |
| Move / drag the pointer | Stir the fluid, inject ink, raise ripples |
| Multi-touch | Each finger is an independent force source |
| <kbd>space</kbd> | Pause / resume |
| <kbd>R</kbd> | Reset simulation and restore default settings |
| <kbd>P</kbd> | Toggle particles |
| <kbd>S</kbd> | Toggle the performance readout |
| <kbd>H</kbd> | Collapse / expand the control panel |

The panel exposes fluid resolution, viscosity, vorticity, dye dissipation,
ambient motion, pointer force, ink amount, splat radius, ripple strength,
ripple damping, refraction, surface sheen, particle count / size / glow /
drift, colour-cycling speed, bloom, exposure, plus pause, reset, splash and
the particle and stats toggles.

## How it works

### Fluid solver (`src/fluid.js`, `src/shaders/fluid.js`)

A Stam-style semi-Lagrangian solver, one fragment shader pass per operator.
Every field lives in a texture; passes read one texture and render into
another, then swap (ping-pong), so nothing is ever read and written at once.

```
splats (pointer / ambient)
  -> ambient curl-noise force
  -> curl -> vorticity confinement
  -> divergence -> pressure decay -> Jacobi x N -> gradient subtract
  -> advect velocity -> advect dye
  -> ripple wave steps
  -> bloom chain -> display composite
```

| Field | Format | Layout |
| --- | --- | --- |
| velocity | `RG16F` | ping-pong, simulation grid, texels/second |
| dye | `RGBA16F` | ping-pong, ink grid |
| pressure | `R16F` | ping-pong, simulation grid |
| divergence, curl | `R16F` | single, fully rewritten each pass |
| ripple | `RG16F` | ping-pong, fixed 256 grid — `(height, prevHeight)` |
| bloom | `RGBA16F` | mip chain off the ink grid |

Ripples are an explicit finite-difference wave equation,
`h(t+1) = 2h(t) − h(t−1) + c²∇²h`, damped each step. The previous height is
carried in the green channel, which is why one ping-pong `RG16F` target is
enough. The grid is a fixed 256 (not tied to quality) so wave speed stays
identical at every resolution; three substeps per frame give a natural
propagation rate.

The display pass refracts the ink through the height-field gradient, adds a
specular and Fresnel response from the derived surface normal, blends in bloom,
tone maps, and applies a 1/255 dither so wide dark gradients do not band.

When there is no pointer input, a divergence-free curl-noise field derived
analytically from a scalar stream function keeps stirring the fluid, and ink
drops fall periodically — the tank never goes static.

### Particles (`src/particles.js`, `src/shaders/particles.js`)

Transform feedback, entirely GPU-resident. State lives in two interleaved
vertex buffers (`position.xy, age, lifespan, sizeSeed, idSeed`). Each frame the
update program reads buffer A with `RASTERIZER_DISCARD` on, integrates against
the velocity texture and writes buffer B; the buffers swap and B is drawn as
`GL_POINTS`. Particles sample the ink texture in the vertex shader so they
inherit local colour, vary in size, brightness, opacity and lifetime, and
respawn on death or when they leave the domain.

Buffers are allocated once at the 200,000 maximum and never re-uploaded, so
moving the count slider costs nothing but fill rate.

### Performance

- Default settings target a comfortable 60 fps: 128-texel simulation grid,
  768-texel ink grid, 20 Jacobi iterations, 30,000 particles.
- Device pixel ratio is capped at 2.
- The adaptive watchdog (`src/quality.js`) tracks an EMA of frame time and,
  when it stays above ~23 ms, steps quality down: fluid resolution first, then
  particles (never below 20,000), then bloom. It only reduces — automatic
  recovery would oscillate against the load that caused the drop.
- No per-frame allocation: one scratch colour object, pooled pointer records,
  a single reused fullscreen-quad VAO, cached uniform locations, and stats
  written with `textContent` only when the value actually changes.

### Reliability

- `webglcontextlost` is prevented and the loop stops; `webglcontextrestored`
  re-acquires extensions (they are context state — `EXT_color_buffer_float`
  must be requested again or every float target comes back incomplete),
  restores fixed-function state, and rebuilds all GPU resources.
- Shader compilation and program linking throw with the info log and a
  line-numbered source dump.
- Every framebuffer is checked for completeness at creation.
- Resizing and quality changes dispose the textures and framebuffers they
  replace; velocity and ink are resampled into the new targets so the picture
  survives.

## Project layout

```
ink-and-water.html       GENERATED single-file build — open this directly
index.html               markup, fallback card, stats readout
styles.css               fullscreen layout, control panel, no page scrolling
scripts/dev-server.js    zero-dependency static server
scripts/build.js         zero-dependency single-file bundler
src/
  main.js                wiring, render loop, resize, context-loss recovery
  config.js              all tunable values and quality tiers, in one place
  glcore.js              context, shader/program compilation, FBOs, blitter
  fluid.js               solver passes, bloom chain, display composite
  particles.js           transform-feedback particle system
  input.js               pointer events, pooled records, HSV colour cycling
  ui.js                  declarative control panel
  quality.js             adaptive quality watchdog
  shaders/
    common.js            GLSL preamble, fullscreen vertex shaders, hashes
    fluid.js             advection, divergence, curl, vorticity, pressure,
                         gradient subtract, ambient, ripple, display
    bloom.js             prefilter and blur
    particles.js         transform-feedback update, point-sprite render
```

Shaders are JS modules exporting GLSL strings rather than files fetched at
runtime: no loader, no async stall on the first frame, and the whole project
stays a static directory.

## Debugging

`window.__fluid` exposes `{ config, fluid, particles, input, running }` from
the console. Mutating `config` takes effect on the next frame; changing
`config.quality` additionally needs `__fluid.fluid.resize()`.
