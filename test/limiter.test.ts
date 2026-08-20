import { describe, expect, it } from 'vitest';
import { QueueOverflowError, QueueTimeoutError, createLimiter } from '../src/index.js';
import { FakeTime, deferred, drainMicrotasks } from './fake-time.js';

describe('basic dispatch', () => {
  it('resolves with the value the task returns', async () => {
    const limiter = createLimiter({ maxQueue: 10 });
    await expect(limiter.run(() => 'value')).resolves.toBe('value');
  });

  it('resolves concurrent tasks with their own values', async () => {
    const limiter = createLimiter({ maxQueue: 10 });
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => limiter.run(() => n * 10)));
    expect(results).toEqual([10, 20, 30, 40, 50]);
  });

  it('rejects with the exact error instance the task threw and records no sample', async () => {
    const limiter = createLimiter({ maxQueue: 10 });
    const boom = new Error('backend exploded');
    await expect(limiter.run(() => Promise.reject(boom))).rejects.toBe(boom);
    const stats = limiter.stats();
    expect(stats.failed).toBe(1);
    expect(stats.sampleCount).toBe(0);
  });

  it('turns a synchronous throw into a rejection and releases the permit', async () => {
    const limiter = createLimiter({ maxQueue: 10, initialLimit: 1 });
    const boom = new Error('sync throw');
    await expect(
      limiter.run(() => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    // The permit must be back: a leaked permit here would deadlock this run.
    await expect(limiter.run(() => 'after')).resolves.toBe('after');
    expect(limiter.stats().inFlight).toBe(0);
  });

  it('rejects a non-function argument with a TypeError', async () => {
    const limiter = createLimiter({ maxQueue: 10 });
    await expect(limiter.run(123 as never)).rejects.toBeInstanceOf(TypeError);
  });

  it('never lets more tasks run at once than the limit allows', async () => {
    const fake = new FakeTime();
    const limiter = createLimiter({
      maxQueue: 50,
      initialLimit: 3,
      maxLimit: 3,
      clock: fake.clock,
      timers: fake.timers,
    });
    let active = 0;
    let maxActive = 0;
    const tasks = Array.from({ length: 20 }, () =>
      limiter.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await fake.sleep(10);
        active -= 1;
      }),
    );
    for (let i = 0; i < 20; i += 1) await fake.advance(10);
    await Promise.all(tasks);
    expect(maxActive).toBe(3);
    expect(limiter.stats().completed).toBe(20);
  });

  it('dispatches queued tasks in FIFO order', async () => {
    const limiter = createLimiter({ maxQueue: 10, initialLimit: 1, maxLimit: 1 });
    const order: number[] = [];
    const tasks = [0, 1, 2, 3, 4].map((n) =>
      limiter.run(() => {
        order.push(n);
      }),
    );
    await Promise.all(tasks);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it('tracks completed and failed counts separately', async () => {
    const limiter = createLimiter({ maxQueue: 10 });
    await limiter.run(() => 'ok');
    await limiter.run(() => 'ok');
    await limiter.run(() => Promise.reject(new Error('nope'))).catch(() => undefined);
    const stats = limiter.stats();
    expect(stats.completed).toBe(2);
    expect(stats.failed).toBe(1);
    expect(stats.sampleCount).toBe(2);
  });
});

describe('queue overflow: the queue depth signal', () => {
  it('rejects with QueueOverflowError when the queue is full, carrying the numbers', async () => {
    const limiter = createLimiter({ maxQueue: 2, initialLimit: 2, maxLimit: 2 });
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const running = [limiter.run(() => gateA.promise), limiter.run(() => gateB.promise)];
    await drainMicrotasks();
    const queued = [limiter.run(() => 'q1'), limiter.run(() => 'q2')];
    const overflow = limiter.run(() => 'q3');
    await expect(overflow).rejects.toBeInstanceOf(QueueOverflowError);
    const error = await overflow.catch((e: unknown) => e as QueueOverflowError);
    expect(error.code).toBe('ERR_GRADIENT_LIMIT_QUEUE_FULL');
    expect(error.limit).toBe(2);
    expect(error.inFlight).toBe(2);
    expect(error.queued).toBe(2);
    expect(error.maxQueue).toBe(2);
    gateA.resolve();
    gateB.resolve();
    await Promise.all([...running, ...queued]);
  });

  it('does not shrink the limit or record a sample when shedding load', async () => {
    const limiter = createLimiter({ maxQueue: 0, initialLimit: 2, maxLimit: 2 });
    const gate = deferred<void>();
    const running = [limiter.run(() => gate.promise), limiter.run(() => gate.promise)];
    await drainMicrotasks();
    for (let i = 0; i < 25; i += 1) {
      await expect(limiter.run(() => 'shed')).rejects.toBeInstanceOf(QueueOverflowError);
    }
    const stats = limiter.stats();
    // 25 rejections and the controller never heard about any of them:
    // demand pressure is not evidence that the backend got slower.
    expect(stats.rejectedOverflow).toBe(25);
    expect(stats.sampleCount).toBe(0);
    expect(stats.limit).toBe(2);
    gate.resolve();
    await Promise.all(running);
  });

  it('with maxQueue 0 rejects the moment the limit is reached', async () => {
    const limiter = createLimiter({ maxQueue: 0, initialLimit: 1, maxLimit: 1 });
    const gate = deferred<void>();
    const running = limiter.run(() => gate.promise);
    await drainMicrotasks();
    await expect(limiter.run(() => 'no')).rejects.toBeInstanceOf(QueueOverflowError);
    gate.resolve();
    await running;
  });

  it('accepts again as soon as a permit frees', async () => {
    const limiter = createLimiter({ maxQueue: 0, initialLimit: 1, maxLimit: 1 });
    const gate = deferred<string>();
    const running = limiter.run(() => gate.promise);
    await drainMicrotasks();
    await expect(limiter.run(() => 'rejected')).rejects.toBeInstanceOf(QueueOverflowError);
    gate.resolve('first');
    await expect(running).resolves.toBe('first');
    await expect(limiter.run(() => 'second')).resolves.toBe('second');
  });
});

describe('queue timeout', () => {
  it('rejects a task that waited past queueTimeoutMs, with the wait it endured', async () => {
    const fake = new FakeTime();
    const limiter = createLimiter({
      maxQueue: 10,
      initialLimit: 1,
      maxLimit: 1,
      queueTimeoutMs: 100,
      clock: fake.clock,
      timers: fake.timers,
    });
    const gate = deferred<void>();
    const running = limiter.run(() => gate.promise);
    await drainMicrotasks();
    const waiting = limiter.run(() => 'never dispatched');
    await fake.advance(150);
    await expect(waiting).rejects.toBeInstanceOf(QueueTimeoutError);
    const error = await waiting.catch((e: unknown) => e as QueueTimeoutError);
    expect(error.code).toBe('ERR_GRADIENT_LIMIT_QUEUE_TIMEOUT');
    expect(error.timeoutMs).toBe(100);
    expect(error.waitedMs).toBeGreaterThanOrEqual(100);
    gate.resolve();
    await running;
  });

  it('records no sample for a timed out task and leaves the limit alone', async () => {
    const fake = new FakeTime();
    const limiter = createLimiter({
      maxQueue: 10,
      initialLimit: 1,
      maxLimit: 1,
      queueTimeoutMs: 50,
      clock: fake.clock,
      timers: fake.timers,
    });
    const gate = deferred<void>();
    const running = limiter.run(() => gate.promise);
    await drainMicrotasks();
    const waiting = limiter.run(() => 'never');
    await fake.advance(100);
    await expect(waiting).rejects.toBeInstanceOf(QueueTimeoutError);
    const stats = limiter.stats();
    expect(stats.rejectedTimeout).toBe(1);
    expect(stats.sampleCount).toBe(0);
    expect(stats.limit).toBe(1);
    expect(stats.queued).toBe(0);
    gate.resolve();
    await running;
  });

  it('does not fire the timeout for a task that was dispatched in time', async () => {
    const fake = new FakeTime();
    const limiter = createLimiter({
      maxQueue: 10,
      initialLimit: 1,
      maxLimit: 1,
      queueTimeoutMs: 100,
      clock: fake.clock,
      timers: fake.timers,
    });
    const gate = deferred<void>();
    const running = limiter.run(() => gate.promise);
    await drainMicrotasks();
    // Queued at t=0, dispatched at t=40 when the first task completes, and
    // its own work then takes until t=240: well past the 100ms queue
    // timeout. It must still resolve, because the timeout bounds queue wait
    // only, never backend time.
    const waiting = limiter.run(() => fake.sleep(200).then(() => 'made it'));
    await fake.advance(40);
    gate.resolve();
    await drainMicrotasks();
    await fake.advance(300);
    await expect(waiting).resolves.toBe('made it');
    expect(limiter.stats().rejectedTimeout).toBe(0);
  });
});

describe('stats', () => {
  it('reports inFlight and queued mid-flight', async () => {
    const limiter = createLimiter({ maxQueue: 10, initialLimit: 2, maxLimit: 2 });
    const gate = deferred<void>();
    const tasks = Array.from({ length: 5 }, () => limiter.run(() => gate.promise));
    await drainMicrotasks();
    const stats = limiter.stats();
    expect(stats.inFlight).toBe(2);
    expect(stats.queued).toBe(3);
    expect(stats.maxQueue).toBe(10);
    expect(stats.limit).toBe(2);
    gate.resolve();
    await Promise.all(tasks);
    expect(limiter.stats().inFlight).toBe(0);
    expect(limiter.stats().queued).toBe(0);
  });

  it('skips the sample when the clock runs backwards instead of feeding a lie', async () => {
    let now = 1000;
    const limiter = createLimiter({ maxQueue: 10, clock: () => now });
    await limiter.run(() => {
      now = 0;
      return 'ok';
    });
    const stats = limiter.stats();
    expect(stats.completed).toBe(1);
    expect(stats.sampleCount).toBe(0);
    expect(stats.limit).toBe(10);
  });
});

describe('the burst that kills the naive limiter', () => {
  it(
    'measures 50ms RTT for every request in a 100 deep burst, despite second-long queue waits',
    { timeout: 30000 },
    async () => {
      const fake = new FakeTime();
      const limiter = createLimiter({ maxQueue: 200, clock: fake.clock, timers: fake.timers });
      const tasks = Array.from({ length: 100 }, () => limiter.run(() => fake.sleep(50)));
      await drainMicrotasks();
      expect(limiter.stats().inFlight).toBe(10);
      expect(limiter.stats().queued).toBe(90);
      for (let i = 0; i < 40; i += 1) await fake.advance(50);
      await Promise.all(tasks);
      const stats = limiter.stats();
      expect(stats.completed).toBe(100);
      // The last requests in the burst waited hundreds of milliseconds in
      // the queue, yet every recorded sample is the backend's own 50ms,
      // because the RTT clock starts at dispatch. An enqueue-measured
      // limiter would have recorded 550ms and worse here.
      expect(stats.shortRttMs).not.toBeNull();
      expect(stats.shortRttMs!).toBeCloseTo(50, 5);
      expect(stats.longRttMs!).toBeCloseTo(50, 5);
    },
  );

  it(
    'holds and grows the limit through the burst instead of spiraling to the floor',
    { timeout: 30000 },
    async () => {
      const fake = new FakeTime();
      const limiter = createLimiter({ maxQueue: 200, clock: fake.clock, timers: fake.timers });
      const tasks = Array.from({ length: 100 }, () => limiter.run(() => fake.sleep(50)));
      for (let i = 0; i < 40; i += 1) await fake.advance(50);
      await Promise.all(tasks);
      const stats = limiter.stats();
      // The death spiral verdict: a limiter that fed itself queue wait ends
      // this scenario pinned at its floor of 1. This one ends above where
      // it started, because nothing it measured ever degraded.
      expect(stats.limit).toBeGreaterThanOrEqual(10);
      expect(stats.limit).toBeGreaterThan(10);
    },
  );

  it(
    'still shrinks for genuine degradation and recovers when it clears',
    { timeout: 30000 },
    async () => {
      const fake = new FakeTime();
      let serviceMs = 50;
      const limiter = createLimiter({ maxQueue: 400, clock: fake.clock, timers: fake.timers });
      const backend = (): Promise<void> => fake.sleep(serviceMs);

      // Phase 1: healthy baseline under real load.
      const phase1 = Array.from({ length: 30 }, () => limiter.run(backend));
      for (let i = 0; i < 20; i += 1) await fake.advance(50);
      await Promise.all(phase1);
      const healthyLimit = limiter.stats().limit;
      expect(healthyLimit).toBeGreaterThanOrEqual(10);

      // Phase 2: the backend genuinely slows to 10x. This is the case the
      // limiter exists for, and it must NOT be confused with queue wait:
      // the RTT rise here is measured from dispatch, so it is real.
      serviceMs = 500;
      const phase2 = Array.from({ length: 60 }, () => limiter.run(backend));
      for (let i = 0; i < 400; i += 1) await fake.advance(100);
      await Promise.all(phase2);
      const degradedLimit = limiter.stats().limit;
      expect(degradedLimit).toBeLessThan(healthyLimit);
      expect(degradedLimit).toBeLessThanOrEqual(Math.ceil(healthyLimit / 2));

      // Phase 3: the backend heals, and the limit climbs back.
      serviceMs = 50;
      const phase3 = Array.from({ length: 80 }, () => limiter.run(backend));
      for (let i = 0; i < 200; i += 1) await fake.advance(50);
      await Promise.all(phase3);
      expect(limiter.stats().limit).toBeGreaterThan(degradedLimit);
      expect(limiter.stats().completed).toBe(170);
    },
  );
});
