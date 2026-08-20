import { ConfigurationError, QueueOverflowError, QueueTimeoutError } from './errors.js';
import { GradientController, type GradientOptions } from './gradient.js';
import { rejectUnknownKeys, requireFunction, requireInteger, requireNumber } from './validate.js';

/**
 * The limiter: a bounded FIFO queue in front of a permit counter, feeding
 * the GradientController with latency measured from DISPATCH.
 *
 * The measurement discipline in this file is the whole point of the library.
 * A limiter that samples latency from enqueue feeds its own queue wait back
 * into the signal that sets the limit: a burst parks requests in the queue,
 * the next sample reads queue wait plus service time, the controller shrinks
 * the limit, queue wait grows further, and the limit ratchets to its floor
 * against a backend that never got slower. Every subsequent sample still
 * contains the queue the limiter itself created, so it never recovers.
 * Tests that stay below saturation cannot catch this, because with an empty
 * queue enqueue time and dispatch time are the same instant.
 */

export interface TimerHost {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LimiterOptions extends GradientOptions {
  /**
   * Maximum number of requests allowed to wait for a permit. Required, with
   * no default: see the ConfigurationError below for why.
   */
  maxQueue: number;
  /**
   * Reject a queued request with QueueTimeoutError if it has not been
   * dispatched within this many milliseconds. Optional; when omitted, queued
   * requests wait until a permit frees or the process exits.
   */
  queueTimeoutMs?: number;
  /**
   * Monotonic millisecond clock, injectable for deterministic tests.
   * Defaults to performance.now when available, Date.now otherwise.
   */
  clock?: () => number;
  /** Timer host for queue timeouts, injectable for deterministic tests. */
  timers?: TimerHost;
}

export interface LimiterStats {
  /** The integer concurrency limit currently enforced. */
  limit: number;
  /** The controller's internal fractional limit. */
  rawLimit: number;
  inFlight: number;
  queued: number;
  maxQueue: number;
  completed: number;
  failed: number;
  rejectedOverflow: number;
  rejectedTimeout: number;
  shortRttMs: number | null;
  longRttMs: number | null;
  sampleCount: number;
}

interface Pending {
  fn: () => unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  enqueuedAt: number;
  timer: unknown;
}

const LIMITER_OPTION_KEYS = [
  'initialLimit',
  'minLimit',
  'maxLimit',
  'smoothing',
  'tolerance',
  'shortWindow',
  'longWindow',
  'maxQueue',
  'queueTimeoutMs',
  'clock',
  'timers',
] as const;

// performance.now and setTimeout are host globals, not ECMAScript, so with
// lib set to ES2022 and zero dependencies they need local declarations.
// performance.now is preferred because it is monotonic; Date.now can jump
// backwards under NTP correction, and a backwards jump would produce a
// negative RTT (those samples are discarded, see #complete below).
// The cast goes through unknown deliberately: with lib set to ES2022 and no
// @types/node, typeof globalThis declares none of these hosts, so a direct
// cast fails to compile on a clean checkout even though it happens to work
// on machines where ambient Node types leak in from elsewhere.
const hostGlobals = globalThis as unknown as {
  performance?: { now: () => number };
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const defaultClock: () => number =
  hostGlobals.performance !== undefined && typeof hostGlobals.performance.now === 'function'
    ? () => hostGlobals.performance!.now()
    : () => Date.now();

const defaultTimers: TimerHost = {
  setTimeout: (callback, ms) => hostGlobals.setTimeout(callback, ms),
  clearTimeout: (handle) => hostGlobals.clearTimeout(handle),
};

export class GradientLimiter {
  readonly #controller: GradientController;
  readonly #clock: () => number;
  readonly #timers: TimerHost;
  readonly #maxQueue: number;
  readonly #queueTimeoutMs: number | null;
  readonly #queue: Pending[] = [];
  #inFlight = 0;
  #completed = 0;
  #failed = 0;
  #rejectedOverflow = 0;
  #rejectedTimeout = 0;

  constructor(options: LimiterOptions) {
    if (options === null || typeof options !== 'object') {
      throw new ConfigurationError(
        'createLimiter requires an options object with at least maxQueue set, but received none. maxQueue has no default because no library can know how much queued latency your callers can absorb: an unbounded queue converts overload into unbounded memory growth and unbounded wait times, which is exactly the failure mode this limiter exists to prevent. Decide how many requests may wait, for example createLimiter({ maxQueue: 100 }).',
      );
    }
    rejectUnknownKeys(options as unknown as Record<string, unknown>, LIMITER_OPTION_KEYS, 'createLimiter');
    if (options.maxQueue === undefined) {
      throw new ConfigurationError(
        'The option maxQueue is required and has no default. No library can know how much queued latency your callers can absorb, and an unbounded queue converts overload into unbounded memory growth and unbounded wait times, which is exactly the failure mode this limiter exists to prevent. Decide how many requests may wait for a permit and pass it explicitly, for example createLimiter({ maxQueue: 100 }). Pass 0 to reject immediately whenever the limit is reached.',
      );
    }
    this.#maxQueue = requireInteger(options.maxQueue, 'maxQueue', 'createLimiter', { min: 0 });
    this.#queueTimeoutMs =
      options.queueTimeoutMs === undefined
        ? null
        : requireNumber(options.queueTimeoutMs, 'queueTimeoutMs', 'createLimiter', { minExclusive: 0 });
    this.#clock =
      options.clock === undefined ? defaultClock : requireFunction<() => number>(options.clock, 'clock', 'createLimiter');
    if (options.timers === undefined) {
      this.#timers = defaultTimers;
    } else {
      const timers = options.timers as unknown as Record<string, unknown>;
      requireFunction(timers['setTimeout'], 'timers.setTimeout', 'createLimiter');
      requireFunction(timers['clearTimeout'], 'timers.clearTimeout', 'createLimiter');
      this.#timers = options.timers;
    }
    this.#controller = new GradientController({
      initialLimit: options.initialLimit,
      minLimit: options.minLimit,
      maxLimit: options.maxLimit,
      smoothing: options.smoothing,
      tolerance: options.tolerance,
      shortWindow: options.shortWindow,
      longWindow: options.longWindow,
    });
  }

  /** The integer concurrency limit currently enforced. */
  get limit(): number {
    return this.#controller.concurrency;
  }

  /**
   * Run fn under the limiter. Resolves or rejects with fn's own outcome, or
   * rejects with QueueOverflowError or QueueTimeoutError if fn was never
   * dispatched. fn may return a value or a promise.
   */
  run<T>(fn: () => T | Promise<T>): Promise<T> {
    if (typeof fn !== 'function') {
      return Promise.reject(
        new TypeError(
          `limiter.run expects a function that starts the work when the limiter dispatches it, but received ${typeof fn}. Passing the result of calling your function (a promise) instead of the function itself would mean the work already started before a permit was granted, so the limiter could neither bound its concurrency nor measure its latency. Wrap the call: limiter.run(() => doWork()).`,
        ),
      );
    }
    if (this.#inFlight >= this.limit && this.#queue.length >= this.#maxQueue) {
      // WHY reject instead of queue-and-hope: a full queue is the queue depth
      // signal doing its job. It says demand exceeds what the current limit
      // can drain within the wait the operator declared acceptable. This is
      // deliberately NOT fed into the latency controller, because demand
      // pressure says nothing about whether the backend got slower.
      this.#rejectedOverflow += 1;
      return Promise.reject(
        new QueueOverflowError({
          limit: this.limit,
          inFlight: this.#inFlight,
          queued: this.#queue.length,
          maxQueue: this.#maxQueue,
        }),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const task: Pending = {
        fn,
        resolve: resolve as (value: unknown) => void,
        reject,
        enqueuedAt: this.#clock(),
        timer: null,
      };
      // Arm the timeout only when the task will actually wait. A task that
      // dispatches synchronously in the #pump call below never races its own
      // timer, which removes a whole class of clear-after-fire bugs.
      if (this.#queueTimeoutMs !== null && this.#inFlight >= this.limit) {
        task.timer = this.#timers.setTimeout(() => this.#expire(task), this.#queueTimeoutMs);
      }
      this.#queue.push(task);
      this.#pump();
    });
  }

  stats(): LimiterStats {
    const snap = this.#controller.snapshot();
    return {
      limit: snap.concurrency,
      rawLimit: snap.limit,
      inFlight: this.#inFlight,
      queued: this.#queue.length,
      maxQueue: this.#maxQueue,
      completed: this.#completed,
      failed: this.#failed,
      rejectedOverflow: this.#rejectedOverflow,
      rejectedTimeout: this.#rejectedTimeout,
      shortRttMs: snap.shortRttMs,
      longRttMs: snap.longRttMs,
      sampleCount: snap.sampleCount,
    };
  }

  #pump(): void {
    while (this.#inFlight < this.limit) {
      const task = this.#queue.shift();
      if (task === undefined) return;
      if (task.timer !== null) {
        this.#timers.clearTimeout(task.timer);
        task.timer = null;
      }
      this.#dispatch(task);
    }
  }

  #dispatch(task: Pending): void {
    this.#inFlight += 1;
    // THE FIX, in one line: the RTT clock starts here, at dispatch, not at
    // enqueue. Everything between run() and this line is wait that the
    // limiter itself imposed. Including it in the sample would tell the
    // controller "the backend takes queueWait + serviceTime", the controller
    // would shrink the limit, the shrink would lengthen the queue, and the
    // next sample would read even worse: a death spiral to the minimum limit
    // against a backend whose service time never changed. From dispatch
    // onward, elapsed time is the backend's alone.
    const dispatchedAt = this.#clock();
    const inFlightAtDispatch = this.#inFlight;
    // Promise.resolve().then(fn) defers fn to a microtask, so a synchronous
    // throw inside fn becomes a rejection of this task instead of an
    // exception ripping through #pump and corrupting the permit count.
    Promise.resolve().then(task.fn).then(
      (value) => {
        this.#complete(dispatchedAt, inFlightAtDispatch);
        task.resolve(value);
      },
      (reason: unknown) => {
        this.#fail();
        task.reject(reason);
      },
    );
  }

  #complete(dispatchedAt: number, inFlightAtDispatch: number): void {
    this.#inFlight -= 1;
    this.#completed += 1;
    const rttMs = this.#clock() - dispatchedAt;
    // WHY discard rather than clamp a negative RTT: it can only mean the
    // clock moved backwards (Date.now under NTP correction), so the sample
    // measures nothing. Clamping it to 0 would feed the controller an
    // impossibly fast backend and grow the limit on evidence that does not
    // exist.
    if (Number.isFinite(rttMs) && rttMs >= 0) {
      this.#controller.observe(rttMs, inFlightAtDispatch);
    }
    this.#pump();
  }

  #fail(): void {
    this.#inFlight -= 1;
    this.#failed += 1;
    // WHY failures produce no sample: a backend refusing connections fails in
    // microseconds. Feeding those RTTs to the controller would read as a
    // backend getting dramatically faster, grow the limit, and pour more
    // traffic into a dependency that is already down. Errors are the
    // caller's signal to handle; the limit reacts only to the latency of
    // work the backend actually performed.
    this.#pump();
  }

  #expire(task: Pending): void {
    const index = this.#queue.indexOf(task);
    // Defensive: if the task was already dispatched its timer was cleared,
    // so a fire for a missing task means the timer host fired after
    // clearTimeout. Ignore it rather than reject a promise that settled.
    if (index === -1) return;
    this.#queue.splice(index, 1);
    task.timer = null;
    this.#rejectedTimeout += 1;
    task.reject(
      new QueueTimeoutError({
        waitedMs: this.#clock() - task.enqueuedAt,
        timeoutMs: this.#queueTimeoutMs ?? 0,
      }),
    );
  }
}

/**
 * Create a GradientLimiter. The one required option is maxQueue; everything
 * else has a documented default. See LimiterOptions for the full surface.
 */
export function createLimiter(options: LimiterOptions): GradientLimiter {
  return new GradientLimiter(options);
}
