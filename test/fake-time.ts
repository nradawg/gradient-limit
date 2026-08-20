/**
 * Deterministic clock and timer host for the integration tests.
 *
 * The limiter takes both as injectable options, so a test can park 100
 * requests in the queue, advance simulated time in exact steps, and assert
 * on the precise RTT values the controller saw. Real timers would make the
 * dispatch-versus-enqueue distinction unobservable: at wall clock speed the
 * queue drains in milliseconds and every sample looks the same.
 */

interface ScheduledTimer {
  id: number;
  at: number;
  callback: () => void;
}

export class FakeTime {
  #now = 0;
  #nextId = 1;
  #scheduled: ScheduledTimer[] = [];

  readonly clock = (): number => this.#now;

  readonly timers = {
    setTimeout: (callback: () => void, ms: number): unknown => {
      const timer: ScheduledTimer = { id: this.#nextId, at: this.#now + ms, callback };
      this.#nextId += 1;
      this.#scheduled.push(timer);
      return timer.id;
    },
    clearTimeout: (handle: unknown): void => {
      const index = this.#scheduled.findIndex((timer) => timer.id === handle);
      if (index !== -1) this.#scheduled.splice(index, 1);
    },
  };

  get now(): number {
    return this.#now;
  }

  /** Resolve after `ms` of fake time; the limiter measures this as backend RTT. */
  sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.timers.setTimeout(resolve, ms);
    });
  }

  /**
   * Advance fake time by ms, firing due timers in timestamp order and
   * letting promise continuations settle between fires so that a completion
   * can dispatch the next queued task before the next timer fires.
   */
  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      let best = -1;
      for (let i = 0; i < this.#scheduled.length; i += 1) {
        const timer = this.#scheduled[i]!;
        if (timer.at <= target && (best === -1 || timer.at < this.#scheduled[best]!.at)) best = i;
      }
      if (best === -1) break;
      const [timer] = this.#scheduled.splice(best, 1);
      this.#now = Math.max(this.#now, timer!.at);
      timer!.callback();
      await drainMicrotasks();
    }
    this.#now = target;
    await drainMicrotasks();
  }
}

/**
 * Everything between timer fires is promise-based (no real timers), so a
 * bounded number of microtask ticks settles every pending continuation.
 */
export async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 32; i += 1) {
    await Promise.resolve();
  }
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
