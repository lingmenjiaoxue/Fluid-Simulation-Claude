/**
 * GPU particle system (WebGL2 transform feedback).
 *
 * State lives permanently in two interleaved vertex buffers. Each frame the
 * update program reads buffer A, integrates position/age against the fluid
 * velocity texture and writes buffer B via transform feedback; the buffers then
 * swap and the render program draws B directly as GL_POINTS.
 *
 * Nothing is read back to the CPU and no buffer is re-uploaded after startup,
 * so raising the particle count costs nothing but fill rate.
 *
 * Interleaved layout, 6 floats (24 bytes) per particle:
 *   [0..1] position (normalised simulation space)
 *   [2]    age (seconds)
 *   [3]    lifespan (seconds)
 *   [4]    size seed 0..1
 *   [5]    identity seed 0..1
 */

import { Program } from './glcore.js';
import {
  PARTICLE_UPDATE_VERT, PARTICLE_UPDATE_FRAG,
  PARTICLE_RENDER_VERT, PARTICLE_RENDER_FRAG,
} from './shaders/particles.js';
import { MAX_PARTICLES } from './config.js';

const FLOATS_PER_PARTICLE = 6;
const STRIDE = FLOATS_PER_PARTICLE * 4;

export class ParticleSystem {
  /**
   * @param {WebGL2RenderingContext} gl
   * @param {object} config shared mutable config
   */
  constructor(gl, config) {
    this.gl = gl;
    this.config = config;
    this.capacity = MAX_PARTICLES;
    this.time = 0;
    this.sourceIndex = 0;

    this.updateProgram = new Program(gl, PARTICLE_UPDATE_VERT, PARTICLE_UPDATE_FRAG, {
      label: 'particleUpdate',
      feedbackVaryings: ['vPosition', 'vData'],
    });
    this.renderProgram = new Program(gl, PARTICLE_RENDER_VERT, PARTICLE_RENDER_FRAG, {
      label: 'particleRender',
    });

    // One scratch array, reused by reset(); never allocated per frame.
    this.seedData = new Float32Array(this.capacity * FLOATS_PER_PARTICLE);

    this.buffers = [gl.createBuffer(), gl.createBuffer()];
    this.vaos = [gl.createVertexArray(), gl.createVertexArray()];
    this.transformFeedback = gl.createTransformFeedback();

    for (let i = 0; i < 2; i++) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[i]);
      gl.bufferData(gl.ARRAY_BUFFER, this.seedData.byteLength, gl.DYNAMIC_COPY);

      gl.bindVertexArray(this.vaos[i]);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, STRIDE, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, STRIDE, 8);
      gl.bindVertexArray(null);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    this.reset();
  }

  /** Number of particles actually simulated and drawn this frame. */
  get count() {
    return Math.max(0, Math.min(this.capacity, this.config.particleCount | 0));
  }

  /**
   * Fill both buffers with a fresh random population. Both get identical data
   * so raising the count later exposes valid (not stale-garbage) particles.
   */
  reset() {
    const gl = this.gl;
    const data = this.seedData;
    const { particleLifeMin, particleLifeMax } = this.config;
    const lifeSpan = Math.max(0.1, particleLifeMax - particleLifeMin);

    for (let i = 0, o = 0; i < this.capacity; i++, o += FLOATS_PER_PARTICLE) {
      data[o] = Math.random();                                   // x
      data[o + 1] = Math.random();                               // y
      // Stagger initial ages so the population does not blink in unison.
      data[o + 3] = particleLifeMin + Math.random() * lifeSpan;  // lifespan
      data[o + 2] = Math.random() * data[o + 3];                 // age
      data[o + 4] = Math.random();                               // size seed
      data[o + 5] = Math.random();                               // identity seed
    }

    for (let i = 0; i < 2; i++) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[i]);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.sourceIndex = 0;
    this.time = 0;
  }

  /**
   * Integrate one step. Rasterisation is disabled so this pass costs only the
   * vertex work plus one velocity texture fetch per particle.
   * @param {number} dt seconds
   * @param {import('./fluid.js').FluidSimulation} fluid
   */
  update(dt, fluid) {
    const gl = this.gl;
    const count = this.count;
    if (count === 0) return;

    this.time += dt;
    const destIndex = this.sourceIndex ^ 1;
    this.updateProgram.bind();
    const u = this.updateProgram.uniforms;

    gl.uniform1i(u.uVelocity, fluid.velocity.read.attach(0));
    gl.uniform2f(u.uTexelSize, fluid.velocity.texelSizeX, fluid.velocity.texelSizeY);
    gl.uniform1f(u.uDt, dt);
    gl.uniform1f(u.uSpeed, this.config.particleSpeed);
    gl.uniform1f(u.uTime, this.time);
    gl.uniform1f(u.uLifeMin, this.config.particleLifeMin);
    gl.uniform1f(u.uLifeSpan,
      Math.max(0.1, this.config.particleLifeMax - this.config.particleLifeMin));

    // A buffer may not be bound to ARRAY_BUFFER and TRANSFORM_FEEDBACK_BUFFER
    // at the same time, so clear the generic binding first.
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindVertexArray(this.vaos[this.sourceIndex]);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.transformFeedback);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, this.buffers[destIndex]);

    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);

    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    gl.bindVertexArray(null);

    this.sourceIndex = destIndex;
  }

  /**
   * Draw the current state additively over the composited fluid.
   * @param {import('./fluid.js').FluidSimulation} fluid
   * @param {number} pixelRatio device pixel ratio the canvas was sized with
   */
  render(fluid, pixelRatio) {
    const gl = this.gl;
    const count = this.count;
    if (count === 0) return;

    this.renderProgram.bind();
    const u = this.renderProgram.uniforms;

    gl.uniform1i(u.uDye, fluid.dye.read.attach(0));
    gl.uniform1i(u.uVelocity, fluid.velocity.read.attach(1));
    gl.uniform2f(u.uTexelSize, fluid.velocity.texelSizeX, fluid.velocity.texelSizeY);
    gl.uniform1f(u.uSize, this.config.particleSize);
    gl.uniform1f(u.uOpacity, this.config.particleOpacity);
    gl.uniform1f(u.uPixelRatio, pixelRatio);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);

    // Premultiplied additive: bright where particles pile up, never opaque.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);

    gl.bindVertexArray(this.vaos[this.sourceIndex]);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.bindVertexArray(null);

    gl.disable(gl.BLEND);
  }

  dispose() {
    const gl = this.gl;
    for (const buffer of this.buffers) gl.deleteBuffer(buffer);
    for (const vao of this.vaos) gl.deleteVertexArray(vao);
    gl.deleteTransformFeedback(this.transformFeedback);
    this.updateProgram.dispose();
    this.renderProgram.dispose();
    this.buffers.length = 0;
    this.vaos.length = 0;
  }
}
