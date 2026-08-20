import { describe, expect, it } from 'vitest';
import { ConfigurationError, GradientController, InvalidSampleError } from '../src/index.js';

/** Feed n identical samples at full utilization (limit is being tested). */
function feed(ctrl: GradientController, rttMs: number, n: number): void {
  for (let i = 0; i < n; i += 1) {
    ctrl.observe(rttMs, ctrl.concurrency);
  }
}

describe('GradientController configuration', () => {
  it('applies documented defaults', () => {
    const ctrl = new GradientController();
    const snap = ctrl.snapshot();
    expect(snap.limit).toBe(10);
    expect(snap.concurrency).toBe(10);
    expect(snap.shortRttMs).toBeNull();
    expect(snap.longRttMs).toBeNull();
    expect(snap.sampleCount).toBe(0);
  });

  it('rejects minLimit below 1', () => {
    expect(() => new GradientController({ minLimit: 0 })).toThrowError(ConfigurationError);
  });

  it('rejects maxLimit below minLimit', () => {
    expect(() => new GradientController({ minLimit: 10, maxLimit: 5 })).toThrowError(ConfigurationError);
  });

  it('rejects initialLimit below minLimit', () => {
    expect(() => new GradientController({ minLimit: 5, initialLimit: 2 })).toThrowError(ConfigurationError);
  });

  it('rejects initialLimit above maxLimit', () => {
    expect(() => new GradientController({ maxLimit: 20, initialLimit: 50 })).toThrowError(ConfigurationError);
  });

  it('rejects a non-integer initialLimit instead of rounding it', () => {
    expect(() => new GradientController({ initialLimit: 7.5 })).toThrowError(ConfigurationError);
  });

  it('rejects smoothing of 0, which would freeze the limit forever', () => {
    expect(() => new GradientController({ smoothing: 0 })).toThrowError(ConfigurationError);
  });

  it('rejects smoothing above 1', () => {
    expect(() => new GradientController({ smoothing: 1.5 })).toThrowError(ConfigurationError);
  });

  it('rejects NaN smoothing', () => {
    expect(() => new GradientController({ smoothing: Number.NaN })).toThrowError(ConfigurationError);
  });

  it('rejects tolerance below 1, which would guarantee collapse against a healthy backend', () => {
    expect(() => new GradientController({ tolerance: 0.9 })).toThrowError(ConfigurationError);
  });

  it('rejects shortWindow below 1', () => {
    expect(() => new GradientController({ shortWindow: 0 })).toThrowError(ConfigurationError);
  });

  it('rejects longWindow not greater than shortWindow', () => {
    expect(() => new GradientController({ shortWindow: 10, longWindow: 10 })).toThrowError(ConfigurationError);
  });

  it('rejects unknown option keys instead of silently ignoring a typo', () => {
    expect(() => new GradientController({ tolerence: 2 } as never)).toThrowError(ConfigurationError);
    try {
      new GradientController({ tolerence: 2 } as never);
    } catch (error) {
      expect((error as ConfigurationError).code).toBe('ERR_GRADIENT_LIMIT_CONFIG');
      expect((error as ConfigurationError).message).toContain('tolerence');
    }
  });

  it('rejects a string where a number is required instead of coercing it', () => {
    expect(() => new GradientController({ initialLimit: '10' } as never)).toThrowError(ConfigurationError);
  });
});

describe('GradientController samples', () => {
  it('rejects a NaN RTT sample', () => {
    const ctrl = new GradientController();
    expect(() => ctrl.observe(Number.NaN, 5)).toThrowError(InvalidSampleError);
  });

  it('rejects a negative RTT sample', () => {
    const ctrl = new GradientController();
    expect(() => ctrl.observe(-1, 5)).toThrowError(InvalidSampleError);
  });

  it('rejects an infinite RTT sample', () => {
    const ctrl = new GradientController();
    expect(() => ctrl.observe(Number.POSITIVE_INFINITY, 5)).toThrowError(InvalidSampleError);
  });

  it('rejects a nonsense inFlightAtDispatch', () => {
    const ctrl = new GradientController();
    expect(() => ctrl.observe(50, Number.NaN)).toThrowError(InvalidSampleError);
    expect(() => ctrl.observe(50, -1)).toThrowError(InvalidSampleError);
  });

  it('does not count a rejected sample', () => {
    const ctrl = new GradientController();
    try {
      ctrl.observe(Number.NaN, 5);
    } catch {
      // expected
    }
    expect(ctrl.snapshot().sampleCount).toBe(0);
  });
});

describe('GradientController behavior', () => {
  it('does not move the limit during warmup', () => {
    const ctrl = new GradientController({ shortWindow: 10 });
    for (let i = 0; i < 9; i += 1) {
      // Wildly slow samples during warmup: without the warmup guard these
      // would halve the limit before any baseline exists to justify it.
      ctrl.observe(5000, ctrl.concurrency);
    }
    expect(ctrl.limit).toBe(10);
  });

  it('grows the limit on flat RTT when the limit is actually being tested', () => {
    const ctrl = new GradientController();
    feed(ctrl, 50, 40);
    expect(ctrl.limit).toBeGreaterThan(10);
  });

  it('does not grow the limit when traffic never comes close to it', () => {
    const ctrl = new GradientController();
    for (let i = 0; i < 40; i += 1) {
      ctrl.observe(50, 1);
    }
    expect(ctrl.limit).toBe(10);
  });

  it('caps growth at maxLimit', () => {
    const ctrl = new GradientController({ maxLimit: 12 });
    feed(ctrl, 50, 200);
    expect(ctrl.limit).toBeLessThanOrEqual(12);
    expect(ctrl.concurrency).toBe(12);
  });

  it('shrinks the limit when dispatch-measured RTT degrades', () => {
    const ctrl = new GradientController();
    feed(ctrl, 50, 30);
    const healthy = ctrl.limit;
    feed(ctrl, 500, 30);
    expect(ctrl.limit).toBeLessThan(healthy);
  });

  it('clamps sustained degradation at exactly minLimit', () => {
    const ctrl = new GradientController({ minLimit: 2 });
    feed(ctrl, 50, 30);
    feed(ctrl, 2000, 200);
    expect(ctrl.limit).toBe(2);
    expect(ctrl.concurrency).toBe(2);
  });

  it('shrinks at most about 10 percent on a single wild outlier', () => {
    const ctrl = new GradientController();
    feed(ctrl, 50, 30);
    const before = ctrl.limit;
    ctrl.observe(100000, ctrl.concurrency);
    // Gradient floor 0.5 with smoothing 0.2 bounds one observation at a
    // factor of 0.9. One GC pause should dent the limit, not destroy it.
    expect(ctrl.limit).toBeGreaterThanOrEqual(before * 0.9 - 1e-9);
    expect(ctrl.limit).toBeLessThan(before);
  });

  it('regrows the limit once degraded RTT returns to baseline', () => {
    const ctrl = new GradientController();
    feed(ctrl, 50, 30);
    feed(ctrl, 500, 100);
    const degraded = ctrl.limit;
    feed(ctrl, 50, 60);
    expect(ctrl.limit).toBeGreaterThan(degraded);
  });

  it('pulls the baseline down quickly when the backend gets faster', () => {
    const ctrl = new GradientController();
    feed(ctrl, 500, 20);
    feed(ctrl, 50, 15);
    const long = ctrl.snapshot().longRttMs;
    expect(long).not.toBeNull();
    expect(long!).toBeLessThan(100);
  });

  it('raises the baseline only reluctantly on a slow sample', () => {
    const ctrl = new GradientController();
    feed(ctrl, 50, 20);
    ctrl.observe(5000, ctrl.concurrency);
    const snap = ctrl.snapshot();
    // The fast average reacts, the baseline barely moves: that gap is the
    // degradation signal, and a symmetric average would erase it.
    expect(snap.shortRttMs!).toBeGreaterThan(500);
    expect(snap.longRttMs!).toBeLessThan(100);
  });

  it('survives a backend faster than the clock resolution without producing NaN', () => {
    const ctrl = new GradientController();
    feed(ctrl, 0, 30);
    expect(Number.isFinite(ctrl.limit)).toBe(true);
    expect(ctrl.limit).toBeGreaterThan(10);
  });
});

describe('the death spiral: where the sample is measured decides everything', () => {
  // The scenario from the naive implementation, simulated numerically:
  // backend service time is a constant 50ms (a limit of 10 sustains 200
  // requests per second), demand arrives at a modest 40 requests per
  // second, and a burst parks 100 requests in the limiter queue. The ONLY
  // difference between the two controllers below is what their samples
  // contain. The naive one measures from enqueue, so each sample carries
  // the queue wait the limiter itself imposed: (backlog / limit) * 50ms.
  // The correct one measures from dispatch, so each sample is 50ms flat.
  // The backlog evolves with the limit: each completion removes one entry,
  // and arrivals add 2 per 50ms of simulated time, so a collapsed limit
  // makes the backlog GROW even though demand is far below what the
  // backend can do.
  const OPTS = { initialLimit: 10, minLimit: 1, maxLimit: 50 } as const;
  const SERVICE_MS = 50;
  const ARRIVALS_PER_SERVICE = 2;

  function simulate(measuredFrom: 'enqueue' | 'dispatch'): {
    ctrl: GradientController;
    history: number[];
    backlog: number;
  } {
    const ctrl = new GradientController(OPTS);
    // Calm period first: the controller learns the true 50ms baseline.
    // Below saturation the queue is empty, so enqueue time equals dispatch
    // time and both measurement policies see identical samples. This is
    // exactly why naive test suites stay green: the bug cannot appear
    // until a queue forms.
    for (let i = 0; i < 20; i += 1) {
      ctrl.observe(SERVICE_MS, ctrl.concurrency);
    }
    let backlog = 100;
    const history: number[] = [];
    for (let i = 0; i < 400; i += 1) {
      const limit = ctrl.concurrency;
      const queueWaitMs = (backlog / limit) * SERVICE_MS;
      const sample = measuredFrom === 'enqueue' ? SERVICE_MS + queueWaitMs : SERVICE_MS;
      // While a backlog exists the limit is fully used; once it drains,
      // 40 rps of demand keeps only about 2 requests in flight.
      const inFlightAtDispatch = backlog > 0 ? limit : Math.min(2, limit);
      ctrl.observe(sample, inFlightAtDispatch);
      backlog = Math.max(0, backlog + ARRIVALS_PER_SERVICE / limit - 1);
      history.push(ctrl.concurrency);
    }
    return { ctrl, history, backlog };
  }

  it('enqueue-measured samples collapse the limit to the floor against a healthy backend', () => {
    const { ctrl } = simulate('enqueue');
    // 50ms of real service time, and the limit still hit 1: every shrink
    // lengthened the queue wait, which fed the next sample, which shrank
    // the limit again. Throughput against a healthy backend is now about
    // 20 requests per second, a tenth of the offered 40 rps load.
    expect(ctrl.concurrency).toBe(1);
  });

  it('the collapse is permanent because every later sample contains the queue it created', () => {
    const { history, backlog } = simulate('enqueue');
    const tail = history.slice(-100);
    expect(tail.every((limit) => limit === 1)).toBe(true);
    // The unserved demand keeps piling up behind the collapsed limit, which
    // keeps making the poisoned samples worse. The loop feeds itself.
    expect(backlog).toBeGreaterThan(100);
  });

  it('dispatch-measured samples hold and grow the limit through the same burst', () => {
    const { ctrl, backlog } = simulate('dispatch');
    expect(ctrl.concurrency).toBeGreaterThan(10);
    // And because the limit held, the burst actually drained.
    expect(backlog).toBe(0);
  });

  it('the two controllers diverge by an order of magnitude on identical traffic', () => {
    const naive = simulate('enqueue');
    const correct = simulate('dispatch');
    expect(correct.ctrl.concurrency / naive.ctrl.concurrency).toBeGreaterThanOrEqual(10);
  });
});
