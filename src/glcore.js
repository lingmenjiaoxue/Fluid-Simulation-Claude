/**
 * Thin WebGL2 layer: context creation, shader/program compilation with real
 * error reporting, render targets (single + ping-pong), and a reusable
 * fullscreen-quad blitter.
 *
 * Every object created here is tracked by its owner so it can be deleted on
 * resize / reset / context-loss without leaking GPU memory.
 */

/**
 * Create the WebGL2 context and probe the extensions the solver needs.
 * @returns {{gl: WebGL2RenderingContext, ext: object}|{error: string}}
 */
export function createContext(canvas) {
  const params = {
    alpha: false,
    depth: false,
    stencil: false,
    antialias: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
    desynchronized: true,
    failIfMajorPerformanceCaveat: false,
  };

  const gl = canvas.getContext('webgl2', params);
  if (!gl) {
    return { error: 'This browser or device did not provide a WebGL2 context.' };
  }

  const ext = acquireExtensions(gl);
  if (!ext.colorBufferFloat) {
    return {
      error: 'WebGL2 is available but floating point render targets '
        + '(EXT_color_buffer_float) are not supported by this GPU driver.',
    };
  }

  applyDefaultState(gl);
  return { gl, ext };
}

/**
 * Query the extensions the solver needs.
 *
 * This MUST be re-run after a context restore: enabled extensions are part of
 * the context state, so a restored context has RGBA16F render targets disabled
 * again and every framebuffer would come back INCOMPLETE_ATTACHMENT.
 */
export function acquireExtensions(gl) {
  return {
    // Rendering *into* half-float textures is what the whole ping-pong
    // pipeline depends on.
    colorBufferFloat: gl.getExtension('EXT_color_buffer_float')
      || gl.getExtension('EXT_color_buffer_half_float'),
    // Only relevant for blending into 32F targets; the bloom chain is 16F.
    floatBlend: gl.getExtension('EXT_float_blend'),
    debugRendererInfo: gl.getExtension('WEBGL_debug_renderer_info'),
  };
}

/** Reset the fixed-function state the renderer assumes. Also needed on restore. */
export function applyDefaultState(gl) {
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.STENCIL_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.BLEND);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
}

/** Compile one shader stage, throwing a readable error with the source line. */
export function compileShader(gl, type, source, label = 'shader') {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);

  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || '(no log)';
    const numbered = source
      .split('\n')
      .map((line, i) => `${String(i + 1).padStart(3, ' ')}| ${line}`)
      .join('\n');
    gl.deleteShader(shader);
    throw new Error(`Failed to compile ${label}:\n${log}\n\n${numbered}`);
  }
  return shader;
}

/**
 * Link a program. `transformFeedbackVaryings` must be supplied *before*
 * linking, which is why it is a parameter rather than a later call.
 */
export function createProgram(gl, vertexSource, fragmentSource, options = {}) {
  const { label = 'program', feedbackVaryings = null } = options;
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource, `${label} (vertex)`);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource, `${label} (fragment)`);

  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);

  if (feedbackVaryings) {
    gl.transformFeedbackVaryings(program, feedbackVaryings, gl.INTERLEAVED_ATTRIBS);
  }

  gl.linkProgram(program);
  // Shader objects are reference-counted by the program; detach + delete now.
  gl.detachShader(program, vs);
  gl.detachShader(program, fs);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || '(no log)';
    gl.deleteProgram(program);
    throw new Error(`Failed to link ${label}: ${log}`);
  }
  return program;
}

/** Program + cached uniform locations. Uniform lookups never happen per frame. */
export class Program {
  constructor(gl, vertexSource, fragmentSource, options = {}) {
    this.gl = gl;
    this.label = options.label || 'program';
    this.program = createProgram(gl, vertexSource, fragmentSource, options);
    this.uniforms = Object.create(null);
    this.attributes = Object.create(null);

    const uniformCount = gl.getProgramParameter(this.program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < uniformCount; i++) {
      const info = gl.getActiveUniform(this.program, i);
      if (!info) continue;
      const name = info.name.replace(/\[0\]$/, '');
      this.uniforms[name] = gl.getUniformLocation(this.program, info.name);
    }

    const attribCount = gl.getProgramParameter(this.program, gl.ACTIVE_ATTRIBUTES);
    for (let i = 0; i < attribCount; i++) {
      const info = gl.getActiveAttrib(this.program, i);
      if (!info) continue;
      this.attributes[info.name] = gl.getAttribLocation(this.program, info.name);
    }
  }

  bind() {
    this.gl.useProgram(this.program);
    return this;
  }

  dispose() {
    this.gl.deleteProgram(this.program);
    this.program = null;
  }
}

/**
 * A single render target: texture + framebuffer + precomputed texel size.
 * Framebuffer completeness is validated up front so failures surface early.
 */
export class Framebuffer {
  constructor(gl, width, height, internalFormat, format, type, filter) {
    this.gl = gl;
    this.width = width;
    this.height = height;
    this.internalFormat = internalFormat;
    this.format = format;
    this.type = type;
    this.filter = filter;
    this.texelSizeX = 1 / width;
    this.texelSizeY = 1 / height;

    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    // CLAMP_TO_EDGE everywhere: wrapping is what produces hard rectangular
    // seams when advection samples past the border.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, null);

    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);

    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.dispose();
      throw new Error(`Framebuffer incomplete (${framebufferStatusName(gl, status)}) `
        + `for ${width}x${height} target.`);
    }

    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Bind this target's texture to a texture unit and return the unit index. */
  attach(unit) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    return unit;
  }

  clear(r = 0, g = 0, b = 0, a = 1) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(r, g, b, a);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  dispose() {
    const gl = this.gl;
    if (this.texture) { gl.deleteTexture(this.texture); this.texture = null; }
    if (this.fbo) { gl.deleteFramebuffer(this.fbo); this.fbo = null; }
  }
}

/** Two framebuffers with a swap(): the read/write pair every solver pass uses. */
export class DoubleFramebuffer {
  constructor(gl, width, height, internalFormat, format, type, filter) {
    this.gl = gl;
    this.width = width;
    this.height = height;
    this.texelSizeX = 1 / width;
    this.texelSizeY = 1 / height;
    this.read = new Framebuffer(gl, width, height, internalFormat, format, type, filter);
    this.write = new Framebuffer(gl, width, height, internalFormat, format, type, filter);
  }

  swap() {
    const tmp = this.read;
    this.read = this.write;
    this.write = tmp;
  }

  clear(r = 0, g = 0, b = 0, a = 1) {
    this.read.clear(r, g, b, a);
    this.write.clear(r, g, b, a);
  }

  dispose() {
    this.read.dispose();
    this.write.dispose();
  }
}

function framebufferStatusName(gl, status) {
  switch (status) {
    case gl.FRAMEBUFFER_INCOMPLETE_ATTACHMENT: return 'INCOMPLETE_ATTACHMENT';
    case gl.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT: return 'MISSING_ATTACHMENT';
    case gl.FRAMEBUFFER_INCOMPLETE_DIMENSIONS: return 'INCOMPLETE_DIMENSIONS';
    case gl.FRAMEBUFFER_UNSUPPORTED: return 'UNSUPPORTED';
    case gl.FRAMEBUFFER_INCOMPLETE_MULTISAMPLE: return 'INCOMPLETE_MULTISAMPLE';
    default: return `0x${status.toString(16)}`;
  }
}

/**
 * Reusable fullscreen-quad renderer. One VAO, one VBO, one IBO for the entire
 * application — every fragment pass goes through `blit()`.
 */
export class Blitter {
  constructor(gl) {
    this.gl = gl;
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    this.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);

    this.ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);

    // Location 0 is forced in every fullscreen vertex shader via `layout`.
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  /**
   * Draw the quad into `target` (a Framebuffer, or null for the canvas).
   * @param {Framebuffer|null} target
   * @param {boolean} clear  clear the target to black first
   */
  blit(target, clear = false) {
    const gl = this.gl;
    if (target === null) {
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    } else {
      gl.viewport(0, 0, target.width, target.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    }
    if (clear) {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindVertexArray(this.vao);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
  }

  dispose() {
    const gl = this.gl;
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.vbo);
    gl.deleteBuffer(this.ibo);
  }
}

/**
 * Grid size for a given "resolution" (the short axis), matched to the canvas
 * aspect ratio so simulation cells stay square.
 */
export function getResolution(gl, resolution) {
  let aspect = gl.drawingBufferWidth / gl.drawingBufferHeight;
  if (aspect < 1) aspect = 1 / aspect;

  const min = Math.max(2, Math.round(resolution));
  const max = Math.max(2, Math.round(resolution * aspect));

  return gl.drawingBufferWidth > gl.drawingBufferHeight
    ? { width: max, height: min }
    : { width: min, height: max };
}
