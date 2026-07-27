/**
 * GPU fluid solver + compositor.
 *
 * ---------------------------------------------------------------------------
 * Framebuffer workflow
 * ---------------------------------------------------------------------------
 * Every field lives in a texture. Passes never read and write the same texture:
 * they read `read`, render into `write`, then `swap()` (ping-pong). Scratch
 * fields that are fully rewritten each pass (divergence, curl) are single
 * buffers.
 *
 *   velocity   RG16F    ping-pong   simulation grid   (texels/second)
 *   dye        RGBA16F  ping-pong   ink grid          (linear colour)
 *   pressure   R16F     ping-pong   simulation grid
 *   divergence R16F     single      simulation grid
 *   curl       R16F     single      simulation grid
 *   ripple     RG16F    ping-pong   fixed 256 grid    (height, prevHeight)
 *   bloom[]    RGBA16F  single      mip chain from the ink grid
 *
 * ---------------------------------------------------------------------------
 * Per-frame pass order
 * ---------------------------------------------------------------------------
 *   splats (pointer / ambient)
 *   ambient curl-noise force
 *   curl -> vorticity confinement
 *   divergence -> pressure decay -> Jacobi xN -> gradient subtract
 *   advect velocity -> advect dye
 *   ripple wave steps
 *   bloom chain -> display composite
 */

import {
  Framebuffer, DoubleFramebuffer, Program, getResolution,
} from './glcore.js';
import { BASE_VERT, SIMPLE_VERT } from './shaders/common.js';
import {
  COPY_FRAG, SPLAT_FRAG, ADVECTION_FRAG, DIVERGENCE_FRAG, CURL_FRAG,
  VORTICITY_FRAG, PRESSURE_FRAG, GRADIENT_SUBTRACT_FRAG, AMBIENT_FRAG,
  RIPPLE_FRAG, DISPLAY_FRAG,
} from './shaders/fluid.js';
import { BLOOM_PREFILTER_FRAG, BLOOM_BLUR_FRAG } from './shaders/bloom.js';
import { currentQuality } from './config.js';

/** The ripple grid is resolution-independent so wave speed never changes. */
const RIPPLE_RESOLUTION = 256;
/** Wave steps per frame — raises propagation speed without hurting stability. */
const RIPPLE_SUBSTEPS = 3;
/** Bloom mip chain never goes below this many texels on the short axis. */
const BLOOM_MIN_SIZE = 6;

export class FluidSimulation {
  /**
   * @param {WebGL2RenderingContext} gl
   * @param {object} ext        extensions from createContext
   * @param {import('./glcore.js').Blitter} blitter
   * @param {object} config     the shared mutable config object
   */
  constructor(gl, ext, blitter, config) {
    this.gl = gl;
    this.ext = ext;
    this.blit = blitter;
    this.config = config;

    this.velocity = null;
    this.dye = null;
    this.pressure = null;
    this.divergence = null;
    this.curl = null;
    this.ripple = null;
    this.bloomChain = [];

    this.simWidth = 0;
    this.simHeight = 0;
    this.dyeWidth = 0;
    this.dyeHeight = 0;

    this.time = 0;

    this.#createPrograms();
    this.#createBlackTexture();
    this.resize();
  }

  // ---------------------------------------------------------------- setup

  #createPrograms() {
    const gl = this.gl;
    const mk = (vert, frag, label) => new Program(gl, vert, frag, { label });

    this.programs = {
      copy: mk(SIMPLE_VERT, COPY_FRAG, 'copy'),
      splat: mk(SIMPLE_VERT, SPLAT_FRAG, 'splat'),
      advection: mk(SIMPLE_VERT, ADVECTION_FRAG, 'advection'),
      divergence: mk(BASE_VERT, DIVERGENCE_FRAG, 'divergence'),
      curl: mk(BASE_VERT, CURL_FRAG, 'curl'),
      vorticity: mk(BASE_VERT, VORTICITY_FRAG, 'vorticity'),
      pressure: mk(BASE_VERT, PRESSURE_FRAG, 'pressure'),
      gradientSubtract: mk(BASE_VERT, GRADIENT_SUBTRACT_FRAG, 'gradientSubtract'),
      ambient: mk(SIMPLE_VERT, AMBIENT_FRAG, 'ambient'),
      ripple: mk(BASE_VERT, RIPPLE_FRAG, 'ripple'),
      bloomPrefilter: mk(SIMPLE_VERT, BLOOM_PREFILTER_FRAG, 'bloomPrefilter'),
      bloomBlur: mk(BASE_VERT, BLOOM_BLUR_FRAG, 'bloomBlur'),
      display: mk(SIMPLE_VERT, DISPLAY_FRAG, 'display'),
    };
  }

  /** 1x1 black texture used as the bloom input when bloom is switched off. */
  #createBlackTexture() {
    const gl = this.gl;
    this.blackTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.blackTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA,
      gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  }

  /**
   * (Re)allocate every render target for the current canvas size and quality.
   * Existing velocity/ink content is resampled into the new targets so a window
   * resize or a quality change does not wipe the picture.
   */
  resize() {
    const gl = this.gl;
    const quality = currentQuality();

    const sim = getResolution(gl, quality.sim);
    const dye = getResolution(gl, quality.dye);
    const ripple = getResolution(gl, RIPPLE_RESOLUTION);

    const RGBA16F = { internal: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT };
    const RG16F = { internal: gl.RG16F, format: gl.RG, type: gl.HALF_FLOAT };
    const R16F = { internal: gl.R16F, format: gl.RED, type: gl.HALF_FLOAT };

    this.simWidth = sim.width;
    this.simHeight = sim.height;
    this.dyeWidth = dye.width;
    this.dyeHeight = dye.height;

    this.velocity = this.#resizeDouble(this.velocity, sim.width, sim.height, RG16F, gl.LINEAR);
    this.dye = this.#resizeDouble(this.dye, dye.width, dye.height, RGBA16F, gl.LINEAR);
    this.ripple = this.#resizeDouble(this.ripple, ripple.width, ripple.height, RG16F, gl.LINEAR);

    // Scratch fields are regenerated from scratch every frame: just realloc.
    if (this.pressure) this.pressure.dispose();
    if (this.divergence) this.divergence.dispose();
    if (this.curl) this.curl.dispose();

    this.pressure = new DoubleFramebuffer(gl, sim.width, sim.height,
      R16F.internal, R16F.format, R16F.type, gl.NEAREST);
    this.divergence = new Framebuffer(gl, sim.width, sim.height,
      R16F.internal, R16F.format, R16F.type, gl.NEAREST);
    this.curl = new Framebuffer(gl, sim.width, sim.height,
      R16F.internal, R16F.format, R16F.type, gl.NEAREST);

    this.#buildBloomChain(dye.width, dye.height, quality.bloomIterations, RGBA16F);
  }

  /** Reallocate a ping-pong target, resampling the old contents into it. */
  #resizeDouble(existing, width, height, fmt, filter) {
    const gl = this.gl;
    if (existing && existing.width === width && existing.height === height) {
      return existing;
    }

    const next = new DoubleFramebuffer(gl, width, height,
      fmt.internal, fmt.format, fmt.type, filter);

    if (existing) {
      // Blit the old field into the new one before releasing it.
      const copy = this.programs.copy.bind();
      gl.uniform1f(copy.uniforms.uScale, 1);
      gl.uniform1i(copy.uniforms.uTexture, existing.read.attach(0));
      this.blit.blit(next.read);
      existing.dispose();
    }
    return next;
  }

  /** Build the bloom mip chain (half res, quarter res, ...). */
  #buildBloomChain(baseWidth, baseHeight, iterations, fmt) {
    const gl = this.gl;
    for (const fb of this.bloomChain) fb.dispose();
    this.bloomChain.length = 0;

    let width = baseWidth >> 1;
    let height = baseHeight >> 1;

    for (let i = 0; i < iterations; i++) {
      if (width < BLOOM_MIN_SIZE || height < BLOOM_MIN_SIZE) break;
      this.bloomChain.push(new Framebuffer(gl, width, height,
        fmt.internal, fmt.format, fmt.type, gl.LINEAR));
      width = Math.max(1, width >> 1);
      height = Math.max(1, height >> 1);
    }
  }

  /** Aspect ratio of the drawing buffer (>= used for circular splats). */
  get aspectRatio() {
    return this.gl.drawingBufferWidth / this.gl.drawingBufferHeight;
  }

  // ----------------------------------------------------------------- input

  /**
   * Inject momentum, ink and a surface ripple at one point.
   * @param {number} x  0..1, left to right
   * @param {number} y  0..1, bottom to top (GL orientation)
   * @param {number} dx horizontal impulse
   * @param {number} dy vertical impulse
   * @param {{r:number,g:number,b:number}} color
   * @param {number} rippleAmount  height-field amplitude (0 disables)
   */
  splat(x, y, dx, dy, color, rippleAmount = 0) {
    const gl = this.gl;
    const cfg = this.config;
    const splat = this.programs.splat.bind();
    const aspect = this.aspectRatio;

    gl.uniform1f(splat.uniforms.uAspectRatio, aspect);
    gl.uniform2f(splat.uniforms.uPoint, x, y);

    // --- velocity -------------------------------------------------------
    gl.uniform1i(splat.uniforms.uTarget, this.velocity.read.attach(0));
    gl.uniform1f(splat.uniforms.uRadius, this.#correctRadius(cfg.splatRadius / 100));
    gl.uniform3f(splat.uniforms.uColor, dx, dy, 0);
    this.blit.blit(this.velocity.write);
    this.velocity.swap();

    // --- ink ------------------------------------------------------------
    gl.uniform1i(splat.uniforms.uTarget, this.dye.read.attach(0));
    gl.uniform1f(splat.uniforms.uRadius, this.#correctRadius(cfg.splatRadius / 100));
    gl.uniform3f(splat.uniforms.uColor, color.r, color.g, color.b);
    this.blit.blit(this.dye.write);
    this.dye.swap();

    // --- ripple ---------------------------------------------------------
    if (rippleAmount !== 0) {
      // A tighter radius makes the wave front crisp instead of a soft dome.
      gl.uniform1i(splat.uniforms.uTarget, this.ripple.read.attach(0));
      gl.uniform1f(splat.uniforms.uRadius, this.#correctRadius(cfg.splatRadius / 380));
      gl.uniform3f(splat.uniforms.uColor, rippleAmount, 0, 0);
      this.blit.blit(this.ripple.write);
      this.ripple.swap();
    }
  }

  #correctRadius(radius) {
    const aspect = this.aspectRatio;
    return aspect > 1 ? radius * aspect : radius;
  }

  // ------------------------------------------------------------------ step

  /** Advance the whole simulation by `dt` seconds. */
  step(dt) {
    const gl = this.gl;
    const cfg = this.config;
    const quality = currentQuality();

    this.time += dt;
    gl.disable(gl.BLEND);

    this.#ambient(dt);
    this.#vorticity(dt);
    this.#project(quality.pressureIterations);
    this.#advect(dt);
    this.#ripples();
  }

  /** Divergence-free ambient stirring so the fluid never goes fully static. */
  #ambient(dt) {
    if (this.config.ambientForce <= 0) return;
    const gl = this.gl;
    const p = this.programs.ambient.bind();
    gl.uniform1i(p.uniforms.uVelocity, this.velocity.read.attach(0));
    gl.uniform1f(p.uniforms.uTime, this.time);
    gl.uniform1f(p.uniforms.uStrength, this.config.ambientForce * 12);
    gl.uniform1f(p.uniforms.uDt, dt);
    gl.uniform1f(p.uniforms.uAspectRatio, this.aspectRatio);
    this.blit.blit(this.velocity.write);
    this.velocity.swap();
  }

  /** Curl pass followed by the vorticity confinement force. */
  #vorticity(dt) {
    const gl = this.gl;

    const curlProgram = this.programs.curl.bind();
    gl.uniform2f(curlProgram.uniforms.uTexelSize,
      this.velocity.texelSizeX, this.velocity.texelSizeY);
    gl.uniform1i(curlProgram.uniforms.uVelocity, this.velocity.read.attach(0));
    this.blit.blit(this.curl);

    if (this.config.vorticity <= 0) return;

    const vort = this.programs.vorticity.bind();
    gl.uniform2f(vort.uniforms.uTexelSize,
      this.velocity.texelSizeX, this.velocity.texelSizeY);
    gl.uniform1i(vort.uniforms.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(vort.uniforms.uCurl, this.curl.attach(1));
    gl.uniform1f(vort.uniforms.uCurlStrength, this.config.vorticity);
    gl.uniform1f(vort.uniforms.uDt, dt);
    this.blit.blit(this.velocity.write);
    this.velocity.swap();
  }

  /** Divergence removal: solve for pressure, then subtract its gradient. */
  #project(iterations) {
    const gl = this.gl;

    const div = this.programs.divergence.bind();
    gl.uniform2f(div.uniforms.uTexelSize,
      this.velocity.texelSizeX, this.velocity.texelSizeY);
    gl.uniform1i(div.uniforms.uVelocity, this.velocity.read.attach(0));
    this.blit.blit(this.divergence);

    // Reuse last frame's pressure (scaled down) as the initial guess: the
    // Jacobi solver converges far faster than starting from zero.
    const copy = this.programs.copy.bind();
    gl.uniform1f(copy.uniforms.uScale, this.config.pressureDissipation);
    gl.uniform1i(copy.uniforms.uTexture, this.pressure.read.attach(0));
    this.blit.blit(this.pressure.write);
    this.pressure.swap();

    const jacobi = this.programs.pressure.bind();
    gl.uniform2f(jacobi.uniforms.uTexelSize,
      this.velocity.texelSizeX, this.velocity.texelSizeY);
    gl.uniform1i(jacobi.uniforms.uDivergence, this.divergence.attach(0));
    for (let i = 0; i < iterations; i++) {
      gl.uniform1i(jacobi.uniforms.uPressure, this.pressure.read.attach(1));
      this.blit.blit(this.pressure.write);
      this.pressure.swap();
    }

    const grad = this.programs.gradientSubtract.bind();
    gl.uniform2f(grad.uniforms.uTexelSize,
      this.velocity.texelSizeX, this.velocity.texelSizeY);
    gl.uniform1i(grad.uniforms.uPressure, this.pressure.read.attach(0));
    gl.uniform1i(grad.uniforms.uVelocity, this.velocity.read.attach(1));
    this.blit.blit(this.velocity.write);
    this.velocity.swap();
  }

  /** Advect velocity by itself, then advect the ink by the new velocity. */
  #advect(dt) {
    const gl = this.gl;
    const advect = this.programs.advection.bind();

    // Velocity is expressed in velocity-grid texels, so both advections use
    // the *velocity* grid texel size regardless of the ink resolution.
    gl.uniform2f(advect.uniforms.uTexelSize,
      this.velocity.texelSizeX, this.velocity.texelSizeY);
    gl.uniform1f(advect.uniforms.uDt, dt);

    const velocityId = this.velocity.read.attach(0);
    gl.uniform1i(advect.uniforms.uVelocity, velocityId);
    gl.uniform1i(advect.uniforms.uSource, velocityId);
    gl.uniform1f(advect.uniforms.uDissipation, this.config.viscosity);
    this.blit.blit(this.velocity.write);
    this.velocity.swap();

    gl.uniform1i(advect.uniforms.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(advect.uniforms.uSource, this.dye.read.attach(1));
    gl.uniform1f(advect.uniforms.uDissipation, this.config.dyeDissipation);
    this.blit.blit(this.dye.write);
    this.dye.swap();
  }

  /** Explicit wave-equation steps for the surface height field. */
  #ripples() {
    const gl = this.gl;
    const p = this.programs.ripple.bind();
    gl.uniform2f(p.uniforms.uTexelSize, this.ripple.texelSizeX, this.ripple.texelSizeY);
    gl.uniform1f(p.uniforms.uSpeed, Math.min(this.config.rippleSpeed, 0.49));
    gl.uniform1f(p.uniforms.uDamping, this.config.rippleDamping);

    for (let i = 0; i < RIPPLE_SUBSTEPS; i++) {
      gl.uniform1i(p.uniforms.uHeight, this.ripple.read.attach(0));
      this.blit.blit(this.ripple.write);
      this.ripple.swap();
    }
  }

  // --------------------------------------------------------------- display

  /** Bloom prefilter + downsample/upsample chain. Result lands in chain[0]. */
  #applyBloom() {
    const gl = this.gl;
    const cfg = this.config;
    const chain = this.bloomChain;
    if (chain.length < 2) return false;

    const knee = Math.max(cfg.bloomThreshold * cfg.bloomSoftKnee, 0.0001);
    const pre = this.programs.bloomPrefilter.bind();
    gl.uniform3f(pre.uniforms.uCurve,
      cfg.bloomThreshold - knee, knee * 2, 0.25 / knee);
    gl.uniform1f(pre.uniforms.uThreshold, cfg.bloomThreshold);
    gl.uniform1i(pre.uniforms.uTexture, this.dye.read.attach(0));
    this.blit.blit(chain[0]);

    const blur = this.programs.bloomBlur.bind();

    // Downsample: each level blurs the level above it.
    for (let i = 1; i < chain.length; i++) {
      const source = chain[i - 1];
      gl.uniform2f(blur.uniforms.uTexelSize, source.texelSizeX, source.texelSizeY);
      gl.uniform1i(blur.uniforms.uTexture, source.attach(0));
      this.blit.blit(chain[i]);
    }

    // Upsample, adding each level back into the one above it.
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.enable(gl.BLEND);
    for (let i = chain.length - 2; i >= 0; i--) {
      const source = chain[i + 1];
      gl.uniform2f(blur.uniforms.uTexelSize, source.texelSizeX, source.texelSizeY);
      gl.uniform1i(blur.uniforms.uTexture, source.attach(0));
      this.blit.blit(chain[i]);
    }
    gl.disable(gl.BLEND);
    return true;
  }

  /** Composite the frame into the default framebuffer. */
  render() {
    const gl = this.gl;
    const cfg = this.config;

    const bloomReady = cfg.bloom ? this.#applyBloom() : false;

    const display = this.programs.display.bind();
    gl.uniform1i(display.uniforms.uDye, this.dye.read.attach(0));
    gl.uniform1i(display.uniforms.uRipple, this.ripple.read.attach(1));

    if (bloomReady) {
      gl.uniform1i(display.uniforms.uBloom, this.bloomChain[0].attach(2));
      gl.uniform1f(display.uniforms.uUseBloom, 1);
    } else {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.blackTexture);
      gl.uniform1i(display.uniforms.uBloom, 2);
      gl.uniform1f(display.uniforms.uUseBloom, 0);
    }

    gl.uniform2f(display.uniforms.uRippleTexel,
      this.ripple.texelSizeX, this.ripple.texelSizeY);
    // Slider is 0..1; the internal scale keeps refraction in a plausible range.
    gl.uniform1f(display.uniforms.uRefraction, cfg.refraction * 0.35);
    gl.uniform1f(display.uniforms.uSpecular, cfg.specular);
    gl.uniform1f(display.uniforms.uBloomIntensity, cfg.bloomIntensity);
    gl.uniform1f(display.uniforms.uExposure, cfg.exposure);

    this.blit.blit(null);
  }

  /** Wipe every field back to a still, empty tank. */
  clear() {
    this.velocity.clear();
    this.dye.clear();
    this.pressure.clear();
    this.divergence.clear();
    this.curl.clear();
    this.ripple.clear();
    for (const fb of this.bloomChain) fb.clear();
    this.time = 0;
  }

  dispose() {
    const gl = this.gl;
    this.velocity?.dispose();
    this.dye?.dispose();
    this.pressure?.dispose();
    this.divergence?.dispose();
    this.curl?.dispose();
    this.ripple?.dispose();
    for (const fb of this.bloomChain) fb.dispose();
    this.bloomChain.length = 0;
    for (const key of Object.keys(this.programs)) this.programs[key].dispose();
    if (this.blackTexture) gl.deleteTexture(this.blackTexture);
    this.blackTexture = null;
  }
}
