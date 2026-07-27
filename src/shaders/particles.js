/**
 * GPU particle shaders.
 *
 * Particles never touch the CPU after their initial upload. Each frame:
 *   1. UPDATE_VERT runs with RASTERIZER_DISCARD + transform feedback, reading
 *      buffer A and writing the integrated state into buffer B.
 *   2. RENDER_VERT draws the freshly written buffer as GL_POINTS, sampling the
 *      ink texture in the vertex shader so particles inherit the local colour.
 *
 * Interleaved vertex layout (stride 24 bytes / 6 floats):
 *   aPosition : vec2  normalised simulation-space position
 *   aData     : vec4  (age, lifespan, sizeSeed, idSeed)
 */

import { VERT_HEAD, FRAG_HEAD, HASH_GLSL } from './common.js';

/** Transform-feedback update stage: advect by the fluid velocity, age, respawn. */
export const PARTICLE_UPDATE_VERT = `${VERT_HEAD}
${HASH_GLSL}
layout(location = 0) in vec2 aPosition;
layout(location = 1) in vec4 aData;

uniform sampler2D uVelocity;
uniform vec2 uTexelSize;   // velocity grid texel size (velocity is in texels/s)
uniform float uDt;
uniform float uSpeed;
uniform float uTime;
uniform float uLifeMin;
uniform float uLifeSpan;   // lifeMax - lifeMin

out vec2 vPosition;
out vec4 vData;

void main() {
  vec2 velocity = texture(uVelocity, aPosition).xy;
  vec2 position = aPosition + velocity * uTexelSize * uDt * uSpeed;

  float age = aData.x + uDt;
  float lifespan = aData.y;

  // Respawn when the particle dies or drifts outside the domain. The seed is
  // rotated each time so a particle does not repeat the same track forever.
  bool dead = age >= lifespan
    || position.x < -0.01 || position.x > 1.01
    || position.y < -0.01 || position.y > 1.01;

  if (dead) {
    float seed = fract(aData.w + uTime * 0.7311 + float(gl_VertexID) * 0.00137);
    position = hash21(seed * 4093.17 + 11.7);
    age = 0.0;
    lifespan = uLifeMin + hash11(seed * 811.3 + 3.1) * uLifeSpan;
    vData = vec4(age, lifespan, aData.z, seed);
  } else {
    vData = vec4(age, lifespan, aData.z, aData.w);
  }

  vPosition = position;
  // Transform feedback only; the position output is unused by the rasteriser.
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
}
`;

/** Required companion stage for the feedback program (rasterisation is off). */
export const PARTICLE_UPDATE_FRAG = `${FRAG_HEAD}
void main() {
  fragColor = vec4(0.0);
}
`;

/** Point-sprite draw stage. Colour comes from the ink field at the particle. */
export const PARTICLE_RENDER_VERT = `${VERT_HEAD}
layout(location = 0) in vec2 aPosition;
layout(location = 1) in vec4 aData;

uniform sampler2D uDye;
uniform sampler2D uVelocity;
uniform vec2 uTexelSize;
uniform float uSize;
uniform float uOpacity;
uniform float uPixelRatio;

out vec3 vColor;
out float vAlpha;

void main() {
  gl_Position = vec4(aPosition * 2.0 - 1.0, 0.0, 1.0);

  float t = clamp(aData.x / max(aData.y, 0.0001), 0.0, 1.0);
  // Fade in quickly, hold, then fade out: no popping at either end of life.
  float envelope = smoothstep(0.0, 0.10, t) * (1.0 - smoothstep(0.62, 1.0, t));

  float sizeSeed = aData.z;                 // 0..1
  float speed = length(texture(uVelocity, aPosition).xy * uTexelSize);

  gl_PointSize = uSize * uPixelRatio * (0.45 + sizeSeed * 1.25)
               * (1.0 + min(speed * 3.0, 1.1));

  vec3 ink = texture(uDye, aPosition).rgb;
  float inkLuma = dot(ink, vec3(0.299, 0.587, 0.114));

  // Tint towards the local ink but keep a cool highlight so particles read as
  // glints on the water rather than as another layer of dye.
  vec3 highlight = mix(vec3(0.55, 0.72, 1.0), normalize(ink + 0.0001), min(inkLuma * 2.2, 1.0));
  vColor = mix(vec3(0.62, 0.78, 1.0), highlight, 0.75);

  // Brighter where the ink is and where the flow is fast; dim in still water.
  float energy = 0.28 + min(inkLuma * 1.5, 0.85) + min(speed * 2.2, 0.55);
  vAlpha = envelope * uOpacity * energy * (0.55 + 0.45 * aData.w);
}
`;

/** Soft round sprite, premultiplied for additive blending. */
export const PARTICLE_RENDER_FRAG = `${FRAG_HEAD}
in vec3 vColor;
in float vAlpha;

void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r2 = dot(d, d);
  if (r2 > 0.25) discard;                    // circular sprite, no square edges

  // Squared smooth falloff => tight core with a soft halo.
  float falloff = 1.0 - r2 * 4.0;
  falloff *= falloff;

  float alpha = clamp(falloff * vAlpha, 0.0, 1.0);
  fragColor = vec4(vColor * alpha, alpha);   // premultiplied, blend = (ONE, ONE)
}
`;
