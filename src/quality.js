/**
 * Adaptive quality watchdog.
 *
 * Watches an exponential moving average of the frame time and, when the frame
 * budget is *sustainably* blown, walks the cost down one step at a time:
 *
 *   1. drop a fluid resolution tier   (biggest win, least visible)
 *   2. shed particles, never below MIN_ADAPTIVE_PARTICLES
 *   3. switch bloom off               (last resort)
 *
 * It only ever reduces quality. Recovering automatically would oscillate
 * against the very load that triggered the drop; the user can raise quality
 * again from the panel or with Reset.
 */

/** Frame-time EMA above this (ms) for longer than the cooldown triggers a drop. */
export const DEGRADE_FRAME_MS = 23; // ~43 fps
/** The watchdog will never reduce the particle count below this. */
export const MIN_ADAPTIVE_PARTICLES = 20000;
/** Minimum gap between two automatic changes, so each one can be measured. */
export const DEGRADE_COOLDOWN_MS = 2500;
/** Frames longer than this are treated as stalls (tab switch, GC) and ignored. */
export const STALL_FRAME_MS = 200;
/** Smoothing factor of the frame-time EMA. */
const EMA_ALPHA = 0.06;
const NOMINAL_FRAME_MS = 1000 / 60;

export class QualityWatchdog {
  /**
   * @param {object} config shared mutable config
   * @param {{onQualityChange: () => void, onChanged: (reason: string) => void}} hooks
   */
  constructor(config, hooks) {
    this.config = config;
    this.hooks = hooks;
    this.emaFrameMs = NOMINAL_FRAME_MS;
    this.lastChangeMs = 0;
    this.warmupUntilMs = 0;
  }

  /** Suppress measurement for `ms` — used at startup and after tab switches. */
  warmup(nowMs, ms = 1500) {
    this.warmupUntilMs = nowMs + ms;
    this.emaFrameMs = NOMINAL_FRAME_MS;
    this.lastChangeMs = nowMs;
  }

  /**
   * Feed one frame. Returns the name of the change that was applied, or null.
   * @param {number} nowMs
   * @param {number} frameMs
   * @returns {string|null}
   */
  sample(nowMs, frameMs) {
    if (nowMs < this.warmupUntilMs || frameMs > STALL_FRAME_MS) return null;
    this.emaFrameMs += (frameMs - this.emaFrameMs) * EMA_ALPHA;

    if (!this.config.adaptiveQuality) return null;
    if (this.emaFrameMs <= DEGRADE_FRAME_MS) return null;
    if (nowMs - this.lastChangeMs < DEGRADE_COOLDOWN_MS) return null;

    const reason = this.#degrade();
    if (!reason) return null;

    this.lastChangeMs = nowMs;
    this.emaFrameMs = NOMINAL_FRAME_MS; // re-measure from scratch
    this.hooks.onChanged?.(reason);
    return reason;
  }

  /** Apply the cheapest-looking reduction still available. */
  #degrade() {
    const config = this.config;

    if (config.quality > 0) {
      config.quality -= 1;
      this.hooks.onQualityChange();
      return 'resolution';
    }

    if (config.particleCount > MIN_ADAPTIVE_PARTICLES) {
      config.particleCount = Math.max(
        MIN_ADAPTIVE_PARTICLES,
        Math.round(config.particleCount * 0.7),
      );
      return 'particles';
    }

    if (config.bloom) {
      config.bloom = false;
      return 'bloom';
    }

    return null; // nothing left to give up
  }
}
