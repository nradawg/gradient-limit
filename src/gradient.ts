import { InvalidSampleError } from './errors.js';
import { rejectUnknownKeys, requireInteger, requireNumber } from './validate.js';

/**
 * The pure control loop: latency samples in, concurrency limit out.
 *
 * This class holds no queue and starts no timers, which is deliberate. The
 * single hardest bug in adaptive concurrency limiting lives in WHERE the
 * latency sample is measured, not in the arithmetic below. Keeping the
 * arithmetic pure means a test can feed it enqueue-contaminated samples and
 * dispatch-measured samples side by side and watch the first collapse the
 * limit while the second holds it, which is exactly what test/gradient.test.ts
 * does. The limiter in limiter.ts owns the measurement discipline.
 */

export interface GradientOptions {
  /** Starting concurrency limit before any samples arrive. Default 10. */
  initialLimit?: number;
  /** Hard floor for the limit. Default 1. */
  minLimit?: number;
  /** Hard ceiling for the limit. Default 200. */
  maxLimit?: number;
  /**
   * Fraction of each computed adjustment applied per sample, in (0, 1].
   * Default 0.2. Lower values react more slowly but overshoot less.
   */
  smoothing?: number;
  /**
   * How many times slower than baseline a sample may be before it counts as
   * degradation, at least 1. Default 2.0: latency up to twice the baseline is
   * treated as noise, beyond that the limit shrinks.
   */
  tolerance?: number;
  /** Sample window for the fast latency average, at least 1. Default 10. */
  shortWindow?: number;
  /**
   * Sample window for the slow baseline average, greater than shortWindow.
   * Default 600. Deliberately long: the baseline defines "healthy", and a
   * baseline that absorbs a slowdown within a few dozen samples would
   * declare the slowdown normal and stop defending against it.
   */
  longWindow?: number;
}

export interface GradientSnapshot {
  /** The internal fractional limit, clamped to [minLimit, maxLimit]. */
  limit: number;
  /** The integer limit the limiter enforces: max(minLimit, floor(limit)). */
  concurrency: number;
  /** Fast exponential average of recent RTT samples, null before any sample. */
  shortRttMs: number | null;
  /** Slow baseline average of RTT samples, null before any sample. */
  longRttMs: number | null;
  /** Total samples observed. */
  sampleCount: number;
}

const GRADIENT_OPTION_KEYS = [
  'initialLimit',
  'minLimit',
  'maxLimit',
  'smoothing',
  'tolerance',
  'shortWindow',
  'longWindow',
] as const;

/**
 * The gradient never drops below 0.5, so one observation can shrink the
 * limit by at most half before smoothing. A single wild sample (GC pause,
 * one slow disk read) should dent the limit, not destroy it; sustained
 * degradation still reaches the floor quickly because the halving compounds
 * across consecutive samples.
 */
const MAX_SHRINK_GRADIENT = 0.5;

export class GradientController {
  readonly minLimit: number;
  readonly maxLimit: number;
  readonly smoothing: number;
  readonly tolerance: number;
  readonly shortWindow: number;
  readonly longWindow: number;

  #limit: number;
  #shortRtt: number | null = null;
  #longRtt: number | null = null;
  #sampleCount = 0;
  readonly #alphaShort: number;
  readonly #alphaLongUp: number;

  constructor(options: GradientOptions = {}) {
    rejectUnknownKeys(options as Record<string, unknown>, GRADIENT_OPTION_KEYS, 'GradientController');
    const ctx = 'GradientController';
    this.minLimit = options.minLimit === undefined ? 1 : requireInteger(options.minLimit, 'minLimit', ctx, { min: 1 });
    this.maxLimit =
      options.maxLimit === undefined
        ? Math.max(200, this.minLimit)
        : requireInteger(options.maxLimit, 'maxLimit', ctx, { min: this.minLimit });
    this.#limit =
      options.initialLimit === undefined
        ? Math.min(Math.max(10, this.minLimit), this.maxLimit)
        : requireInteger(options.initialLimit, 'initialLimit', ctx, { min: this.minLimit, max: this.maxLimit });
    this.smoothing =
      options.smoothing === undefined
        ? 0.2
        : requireNumber(options.smoothing, 'smoothing', ctx, { minExclusive: 0, max: 1 });
    // WHY tolerance >= 1: a tolerance below 1 demands that current latency be
    // BETTER than the baseline just to stand still. Since the baseline chases
    // the best latency ever observed, that condition is unsatisfiable under
    // any real jitter and the limit would ratchet to the floor against a
    // perfectly healthy backend. Refusing the value here turns a guaranteed
    // production collapse into an immediate configuration error.
    this.tolerance =
      options.tolerance === undefined ? 2.0 : requireNumber(options.tolerance, 'tolerance', ctx, { min: 1 });
    this.shortWindow =
      options.shortWindow === undefined ? 10 : requireInteger(options.shortWindow, 'shortWindow', ctx, { min: 1 });
    this.longWindow =
      options.longWindow === undefined
        ? Math.max(600, this.shortWindow + 1)
        : requireInteger(options.longWindow, 'longWindow', ctx, { min: this.shortWindow + 1 });
    this.#alphaShort = 2 / (this.shortWindow + 1);
    this.#alphaLongUp = 2 / (this.longWindow + 1);
  }

  /** The internal fractional limit. The limiter enforces `concurrency`. */
  get limit(): number {
    return this.#limit;
  }

  /** The integer concurrency the limiter should enforce right now. */
  get concurrency(): number {
    return Math.max(this.minLimit, Math.floor(this.#limit));
  }

  /**
   * Feed one latency sample and return the updated fractional limit.
   *
   * @param rttMs Round trip time of one completed request in milliseconds,
   *   measured from DISPATCH to completion. Never include time the request
   *   spent waiting in a queue: queue wait is a consequence of the current
   *   limit, and feeding it back in creates the death spiral this library
   *   exists to prevent.
   * @param inFlightAtDispatch How many requests were in flight when this one
   *   was dispatched, used to decide whether the limit was actually being
   *   tested and may therefore grow.
   */
  observe(rttMs: number, inFlightAtDispatch: number): number {
    if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) {
      throw new InvalidSampleError(
        `An RTT sample must be a finite number of milliseconds greater than or equal to zero, but observe() received ${String(rttMs)}. One nonsense sample would silently corrupt the latency baseline that every future limit decision compares against, so it is refused. Measure elapsed time with a monotonic clock and pass the result in milliseconds.`,
      );
    }
    if (typeof inFlightAtDispatch !== 'number' || !Number.isFinite(inFlightAtDispatch) || inFlightAtDispatch < 0) {
      throw new InvalidSampleError(
        `The inFlightAtDispatch argument to observe() must be a finite number greater than or equal to zero, but received ${String(inFlightAtDispatch)}. It gates whether the limit is allowed to grow, so a nonsense value would let the limit drift without evidence. Pass the number of requests that were in flight when this request was dispatched.`,
      );
    }

    this.#sampleCount += 1;
    this.#shortRtt =
      this.#shortRtt === null ? rttMs : this.#shortRtt + this.#alphaShort * (rttMs - this.#shortRtt);

    if (this.#longRtt === null) {
      this.#longRtt = rttMs;
    } else {
      // WHY the asymmetric baseline: the baseline is supposed to answer "how
      // fast is this backend when it is healthy", so it should chase the best
      // service time quickly (fast alpha downward) and absorb slowdowns only
      // reluctantly (slow alpha upward). A symmetric average would let a few
      // minutes of congestion raise the baseline, and a raised baseline
      // declares the congestion normal, which disables the one signal that
      // was supposed to detect it.
      const alpha = rttMs < this.#longRtt ? this.#alphaShort : this.#alphaLongUp;
      this.#longRtt = this.#longRtt + alpha * (rttMs - this.#longRtt);
    }

    // WHY a warmup period: before shortWindow samples exist the two averages
    // are dominated by their first values, so the ratio between them is
    // noise. Acting on noise at startup means the very first slow request
    // could halve the limit before any baseline exists to compare against.
    if (this.#sampleCount < this.shortWindow) {
      return this.#limit;
    }

    // WHY the zero guard: a backend faster than the clock's resolution
    // produces shortRtt of 0, and 0/0 is NaN. NaN compares false with
    // everything, which would freeze the limit forever. Treat an
    // unmeasurably fast backend as maximally healthy instead.
    const shortRtt = this.#shortRtt;
    const ratio = shortRtt <= 0 ? Number.POSITIVE_INFINITY : (this.tolerance * this.#longRtt) / shortRtt;

    let desired: number;
    if (ratio >= 1) {
      // WHY the utilization gate: an idle limiter sees healthy latency by
      // definition, because nothing is queued behind the limit. Growing on
      // that evidence would inflate the limit without ever testing it, and
      // the first real burst would then slam the backend with a limit no
      // observation ever justified. Growth requires that at least half the
      // limit was actually in use when the sample was taken.
      const limitWasTested = inFlightAtDispatch * 2 >= this.#limit;
      // WHY additive growth but multiplicative shrink: growing by sqrt(limit)
      // probes for headroom gently at small limits and proportionally slower
      // at large ones, while shrinking multiplicatively backs off fast when
      // the backend degrades. This is the classic AIMD shape that keeps the
      // system stable around its true capacity instead of oscillating hard.
      desired = limitWasTested ? this.#limit + Math.sqrt(this.#limit) : this.#limit;
    } else {
      desired = this.#limit * Math.max(ratio, MAX_SHRINK_GRADIENT);
    }

    const next = this.#limit + this.smoothing * (desired - this.#limit);
    this.#limit = Math.min(this.maxLimit, Math.max(this.minLimit, next));
    return this.#limit;
  }

  snapshot(): GradientSnapshot {
    return {
      limit: this.#limit,
      concurrency: this.concurrency,
      shortRttMs: this.#shortRtt,
      longRttMs: this.#longRtt,
      sampleCount: this.#sampleCount,
    };
  }
}
