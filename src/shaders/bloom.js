/**
 * Bloom passes.
 *
 * Classic mip-chain bloom:
 *   prefilter (soft-knee threshold)  ->  N downsample blurs  ->
 *   N additive upsample blurs        ->  chain[0] sampled by the display pass
 *
 * Each blur is a 4-tap box using the neighbour UVs the base vertex shader
 * already emits, which is why `uTexelSize` is re-uploaded per mip level.
 */

import { FRAG_HEAD } from './common.js';

/**
 * Soft-knee brightness threshold. `uCurve` packs
 * (threshold - knee, 2*knee, 0.25/knee) so the shader stays branch free.
 */
export const BLOOM_PREFILTER_FRAG = `${FRAG_HEAD}
in vec2 vUv;
uniform sampler2D uTexture;
uniform vec3 uCurve;
uniform float uThreshold;

void main() {
  vec3 color = texture(uTexture, vUv).rgb;
  float brightness = max(color.r, max(color.g, color.b));

  float soft = clamp(brightness - uCurve.x, 0.0, uCurve.y);
  soft = uCurve.z * soft * soft;

  float contribution = max(soft, brightness - uThreshold) / max(brightness, 0.0001);
  fragColor = vec4(color * contribution, 1.0);
}
`;

/** 4-tap box blur; doubles as the down- and up-sample filter. */
export const BLOOM_BLUR_FRAG = `${FRAG_HEAD}
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
uniform sampler2D uTexture;

void main() {
  vec3 sum = texture(uTexture, vL).rgb
           + texture(uTexture, vR).rgb
           + texture(uTexture, vT).rgb
           + texture(uTexture, vB).rgb;
  fragColor = vec4(sum * 0.25, 1.0);
}
`;
