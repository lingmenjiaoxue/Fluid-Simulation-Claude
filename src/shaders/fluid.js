/**
 * Fragment shaders for the fluid solver.
 *
 * The solver is a standard Stam-style semi-Lagrangian scheme executed entirely
 * on the GPU, one fragment pass per operator:
 *
 *   curl -> vorticity confinement -> divergence -> pressure (Jacobi) ->
 *   gradient subtract -> advect velocity -> advect dye
 *
 * Velocity is stored in "simulation texels per second", which is why every
 * advection step multiplies by the velocity grid's texel size.
 */

import { FRAG_HEAD, HASH_GLSL } from './common.js';

/** Copy a texture, optionally scaled. Used for resize-preserving blits. */
export const COPY_FRAG = `${FRAG_HEAD}
in vec2 vUv;
uniform sampler2D uTexture;
uniform float uScale;

void main() {
  fragColor = texture(uTexture, vUv) * uScale;
}
`;

/**
 * Gaussian "splat": adds a soft blob of colour/force at uPoint.
 * Used for velocity (RG), ink (RGB) and the ripple height field (R).
 * The exponential falloff is what keeps splats from showing quad edges.
 */
export const SPLAT_FRAG = `${FRAG_HEAD}
in vec2 vUv;
uniform sampler2D uTarget;
uniform vec2 uPoint;
uniform vec3 uColor;
uniform float uRadius;
uniform float uAspectRatio;

void main() {
  vec2 p = vUv - uPoint;
  p.x *= uAspectRatio;                       // circular splats on any aspect
  vec3 splat = exp(-dot(p, p) / uRadius) * uColor;
  vec3 base = texture(uTarget, vUv).xyz;
  fragColor = vec4(base + splat, 1.0);
}
`;

/**
 * Semi-Lagrangian advection: trace the velocity field backwards and resample.
 * `uDissipation` is expressed per second so the look is frame-rate independent.
 */
export const ADVECTION_FRAG = `${FRAG_HEAD}
in vec2 vUv;
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 uTexelSize;      // velocity grid texel size
uniform float uDt;
uniform float uDissipation;

void main() {
  vec2 coord = vUv - uDt * texture(uVelocity, vUv).xy * uTexelSize;
  vec4 result = texture(uSource, coord);
  float decay = 1.0 + uDissipation * uDt;
  fragColor = result / decay;
}
`;

/** Discrete divergence of the velocity field, with free-slip walls. */
export const DIVERGENCE_FRAG = `${FRAG_HEAD}
in vec2 vUv;
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
uniform sampler2D uVelocity;

void main() {
  float L = texture(uVelocity, vL).x;
  float R = texture(uVelocity, vR).x;
  float T = texture(uVelocity, vT).y;
  float B = texture(uVelocity, vB).y;

  // Reflect the centre sample at the borders so no flow leaves the domain.
  vec2 C = texture(uVelocity, vUv).xy;
  if (vL.x < 0.0)  { L = -C.x; }
  if (vR.x > 1.0)  { R = -C.x; }
  if (vT.y > 1.0)  { T = -C.y; }
  if (vB.y < 0.0)  { B = -C.y; }

  fragColor = vec4(0.5 * (R - L + T - B), 0.0, 0.0, 1.0);
}
`;

/** Curl (z component of vorticity) of the 2D velocity field. */
export const CURL_FRAG = `${FRAG_HEAD}
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
uniform sampler2D uVelocity;

void main() {
  float L = texture(uVelocity, vL).y;
  float R = texture(uVelocity, vR).y;
  float T = texture(uVelocity, vT).x;
  float B = texture(uVelocity, vB).x;
  fragColor = vec4(0.5 * (R - L - T + B), 0.0, 0.0, 1.0);
}
`;

/**
 * Vorticity confinement: push velocity back along the gradient of |curl| so
 * the small eddies numerical diffusion eats are re-injected.
 */
export const VORTICITY_FRAG = `${FRAG_HEAD}
in vec2 vUv;
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform float uCurlStrength;
uniform float uDt;

void main() {
  float L = texture(uCurl, vL).x;
  float R = texture(uCurl, vR).x;
  float T = texture(uCurl, vT).x;
  float B = texture(uCurl, vB).x;
  float C = texture(uCurl, vUv).x;

  vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
  force /= length(force) + 0.0001;
  force *= uCurlStrength * C;
  force.y *= -1.0;

  vec2 velocity = texture(uVelocity, vUv).xy;
  velocity += force * uDt;
  // Hard clamp: a runaway cell here is what makes fast pointer strokes explode.
  velocity = clamp(velocity, -1000.0, 1000.0);
  fragColor = vec4(velocity, 0.0, 1.0);
}
`;

/** One Jacobi iteration of the pressure Poisson equation. */
export const PRESSURE_FRAG = `${FRAG_HEAD}
in vec2 vUv;
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
uniform sampler2D uPressure;
uniform sampler2D uDivergence;

void main() {
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  float divergence = texture(uDivergence, vUv).x;
  fragColor = vec4((L + R + B + T - divergence) * 0.25, 0.0, 0.0, 1.0);
}
`;

/** Project the velocity field back onto its divergence-free part. */
export const GRADIENT_SUBTRACT_FRAG = `${FRAG_HEAD}
in vec2 vUv;
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
uniform sampler2D uPressure;
uniform sampler2D uVelocity;

void main() {
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  vec2 velocity = texture(uVelocity, vUv).xy;
  velocity -= vec2(R - L, T - B);
  fragColor = vec4(velocity, 0.0, 1.0);
}
`;

/**
 * Ambient motion. A divergence-free curl-noise field derived analytically from
 * a scalar stream function, so it stirs the fluid without fighting the pressure
 * solver. This is what keeps the simulation alive with no pointer input.
 */
export const AMBIENT_FRAG = `${FRAG_HEAD}
in vec2 vUv;
uniform sampler2D uVelocity;
uniform float uTime;
uniform float uStrength;
uniform float uDt;
uniform float uAspectRatio;

// Scalar stream function; velocity = perpendicular gradient => divergence free.
float streamFunction(vec2 p, float t) {
  float s = 0.0;
  s += 1.00 * sin(p.x * 3.10 + t * 0.31) * cos(p.y * 2.70 - t * 0.27);
  s += 0.52 * sin(p.x * 6.30 - t * 0.47) * cos(p.y * 5.10 + t * 0.39);
  s += 0.26 * sin(p.x * 11.7 + t * 0.68) * cos(p.y * 9.40 - t * 0.55);
  return s;
}

void main() {
  vec2 p = vec2(vUv.x * uAspectRatio, vUv.y);
  const float eps = 0.0035;

  float dSdy = streamFunction(p + vec2(0.0, eps), uTime)
             - streamFunction(p - vec2(0.0, eps), uTime);
  float dSdx = streamFunction(p + vec2(eps, 0.0), uTime)
             - streamFunction(p - vec2(eps, 0.0), uTime);

  vec2 force = vec2(dSdy, -dSdx) / (2.0 * eps);

  // Taper towards the walls so ambient flow never piles up in a corner.
  vec2 edge = smoothstep(0.0, 0.12, vUv) * smoothstep(0.0, 0.12, 1.0 - vUv);
  force *= edge.x * edge.y;

  vec2 velocity = texture(uVelocity, vUv).xy;
  velocity += force * uStrength * uDt;
  fragColor = vec4(velocity, 0.0, 1.0);
}
`;

/**
 * Ripple height field — an explicit finite-difference wave equation.
 *   h(t+1) = 2h(t) - h(t-1) + c^2 * laplacian(h),  then damped.
 * R holds the current height, G holds the previous height (needed for the
 * second time derivative), so one RG16F ping-pong target is enough.
 */
export const RIPPLE_FRAG = `${FRAG_HEAD}
in vec2 vUv;
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
uniform sampler2D uHeight;
uniform float uSpeed;     // c^2, must stay <= 0.5 for explicit stability
uniform float uDamping;

void main() {
  float h = texture(uHeight, vUv).r;
  float hPrev = texture(uHeight, vUv).g;

  float l = texture(uHeight, vL).r;
  float r = texture(uHeight, vR).r;
  float t = texture(uHeight, vT).r;
  float b = texture(uHeight, vB).r;

  float laplacian = (l + r + t + b) - 4.0 * h;
  float next = 2.0 * h - hPrev + laplacian * uSpeed;
  next *= uDamping;

  // Kill denormal drift so an idle field settles to exactly flat water.
  next = abs(next) < 1e-6 ? 0.0 : clamp(next, -4.0, 4.0);

  fragColor = vec4(next, h, 0.0, 1.0);
}
`;

/**
 * Final composite: refract the ink through the water surface, add a specular
 * sheen and a Fresnel rim from the height-field normal, blend in bloom, tone
 * map, and dither to keep large soft gradients free of banding.
 */
export const DISPLAY_FRAG = `${FRAG_HEAD}
${HASH_GLSL}
in vec2 vUv;
uniform sampler2D uDye;
uniform sampler2D uRipple;
uniform sampler2D uBloom;
uniform vec2 uRippleTexel;
uniform float uRefraction;
uniform float uSpecular;
uniform float uBloomIntensity;
uniform float uExposure;
uniform float uUseBloom;

void main() {
  // Height gradient -> surface normal.
  float hL = texture(uRipple, vUv - vec2(uRippleTexel.x, 0.0)).r;
  float hR = texture(uRipple, vUv + vec2(uRippleTexel.x, 0.0)).r;
  float hT = texture(uRipple, vUv + vec2(0.0, uRippleTexel.y)).r;
  float hB = texture(uRipple, vUv - vec2(0.0, uRippleTexel.y)).r;
  vec2 grad = vec2(hR - hL, hT - hB);

  // The ink is "under" the water: bend the lookup by the surface slope.
  vec2 uv = clamp(vUv + grad * uRefraction, 0.0, 1.0);
  vec3 color = texture(uDye, uv).rgb;

  // A gentle normal scale and a wide specular lobe: a tight lobe on a steep
  // wave front reads as white scratches rather than as light on water.
  vec3 normal = normalize(vec3(-grad * 14.0, 1.0));
  vec3 lightDir = normalize(vec3(0.38, 0.55, 0.74));

  float spec = pow(max(dot(normal, lightDir), 0.0), 22.0) * uSpecular * 0.7;
  float fresnel = pow(1.0 - normal.z, 3.0) * 0.5 * uSpecular;

  color += texture(uBloom, vUv).rgb * uBloomIntensity * uUseBloom;
  color += vec3(spec) * vec3(0.85, 0.93, 1.0);
  color += vec3(0.10, 0.28, 0.55) * fresnel;

  // Filmic-ish exposure tone map keeps highlights from clipping to white.
  color = vec3(1.0) - exp(-color * uExposure);
  color = pow(color, vec3(0.92));

  // 1/255 triangular dither: removes banding in the dark falloff.
  float dither = (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
  fragColor = vec4(color + dither, 1.0);
}
`;
