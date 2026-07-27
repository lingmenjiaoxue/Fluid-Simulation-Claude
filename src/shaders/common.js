/**
 * Shared GLSL ES 3.00 preamble + the fullscreen vertex shaders.
 *
 * Shaders live in JS modules (rather than .glsl files fetched at runtime) so
 * the project runs from any static server with no loader, no build step and no
 * async shader compilation stalls on the first frame.
 */

export const VERSION = '#version 300 es\n';

export const PRECISION =
  'precision highp float;\n'
  + 'precision highp sampler2D;\n';

/** Standard fragment shader header: version, precision, single colour output. */
export const FRAG_HEAD = VERSION + PRECISION + 'layout(location = 0) out vec4 fragColor;\n';

/** Standard vertex shader header. */
export const VERT_HEAD = VERSION + PRECISION;

/**
 * Fullscreen quad vertex shader that also emits the four neighbour UVs.
 * Doing the neighbour offsets here (instead of in the fragment shader) keeps
 * the Jacobi / divergence / curl passes free of dependent texture reads.
 */
export const BASE_VERT = `${VERT_HEAD}
layout(location = 0) in vec2 aPosition;

uniform vec2 uTexelSize;

out vec2 vUv;
out vec2 vL;
out vec2 vR;
out vec2 vT;
out vec2 vB;

void main() {
  vUv = aPosition * 0.5 + 0.5;
  vL = vUv - vec2(uTexelSize.x, 0.0);
  vR = vUv + vec2(uTexelSize.x, 0.0);
  vT = vUv + vec2(0.0, uTexelSize.y);
  vB = vUv - vec2(0.0, uTexelSize.y);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

/** Minimal fullscreen vertex shader for passes that only need the centre UV. */
export const SIMPLE_VERT = `${VERT_HEAD}
layout(location = 0) in vec2 aPosition;

out vec2 vUv;

void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

/** Cheap hash helpers reused by the dither and the particle respawn logic. */
export const HASH_GLSL = `
float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

vec2 hash21(float p) {
  vec3 p3 = fract(vec3(p) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
`;
