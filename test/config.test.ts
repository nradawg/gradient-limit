import { describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  GradientLimitError,
  InvalidSampleError,
  QueueOverflowError,
  QueueTimeoutError,
  createLimiter,
} from '../src/index.js';

describe('createLimiter configuration', () => {
  it('refuses to run without options, and says why maxQueue has no default', () => {
    expect(() => createLimiter(undefined as never)).toThrowError(ConfigurationError);
    try {
      createLimiter(undefined as never);
    } catch (error) {
      expect((error as ConfigurationError).message).toContain('maxQueue');
    }
  });

  it('refuses an options object without maxQueue', () => {
    expect(() => createLimiter({} as never)).toThrowError(ConfigurationError);
    try {
      createLimiter({} as never);
    } catch (error) {
      const message = (error as ConfigurationError).message;
      expect(message).toContain('maxQueue');
      expect(message).toContain('unbounded');
    }
  });

  it('accepts maxQueue 0 as an explicit no-queue policy', () => {
    const limiter = createLimiter({ maxQueue: 0 });
    expect(limiter.stats().maxQueue).toBe(0);
  });

  it('rejects a negative maxQueue', () => {
    expect(() => createLimiter({ maxQueue: -1 })).toThrowError(ConfigurationError);
  });

  it('rejects a fractional maxQueue instead of rounding it', () => {
    expect(() => createLimiter({ maxQueue: 10.5 })).toThrowError(ConfigurationError);
  });

  it('rejects a string maxQueue instead of coercing it', () => {
    expect(() => createLimiter({ maxQueue: '100' } as never)).toThrowError(ConfigurationError);
  });

  it('rejects queueTimeoutMs of 0 or less', () => {
    expect(() => createLimiter({ maxQueue: 10, queueTimeoutMs: 0 })).toThrowError(ConfigurationError);
    expect(() => createLimiter({ maxQueue: 10, queueTimeoutMs: -5 })).toThrowError(ConfigurationError);
  });

  it('rejects a non-finite queueTimeoutMs', () => {
    expect(() => createLimiter({ maxQueue: 10, queueTimeoutMs: Number.NaN })).toThrowError(ConfigurationError);
  });

  it('rejects unknown option keys instead of silently ignoring a typo', () => {
    expect(() => createLimiter({ maxQueue: 10, maxqueue: 20 } as never)).toThrowError(ConfigurationError);
    try {
      createLimiter({ maxQueue: 10, queueTimeout: 100 } as never);
    } catch (error) {
      expect((error as ConfigurationError).message).toContain('queueTimeout');
      expect((error as ConfigurationError).message).toContain('queueTimeoutMs');
    }
  });

  it('rejects a clock that is not a function', () => {
    expect(() => createLimiter({ maxQueue: 10, clock: 5 } as never)).toThrowError(ConfigurationError);
  });

  it('rejects a timer host missing clearTimeout', () => {
    expect(() =>
      createLimiter({ maxQueue: 10, timers: { setTimeout: () => 0 } } as never),
    ).toThrowError(ConfigurationError);
  });

  it('validates gradient options at construction, not at first sample', () => {
    expect(() => createLimiter({ maxQueue: 10, tolerance: 0.5 })).toThrowError(ConfigurationError);
    expect(() => createLimiter({ maxQueue: 10, initialLimit: 0 })).toThrowError(ConfigurationError);
  });

  it('passes gradient options through to the enforced limit', () => {
    const limiter = createLimiter({ maxQueue: 10, initialLimit: 7 });
    expect(limiter.limit).toBe(7);
    expect(limiter.stats().limit).toBe(7);
  });
});

describe('error classes', () => {
  it('all extend GradientLimitError and Error with stable codes', () => {
    const config = new ConfigurationError('m');
    const sample = new InvalidSampleError('m');
    const overflow = new QueueOverflowError({ limit: 1, inFlight: 1, queued: 1, maxQueue: 1 });
    const timeout = new QueueTimeoutError({ waitedMs: 10, timeoutMs: 5 });
    for (const error of [config, sample, overflow, timeout]) {
      expect(error).toBeInstanceOf(GradientLimitError);
      expect(error).toBeInstanceOf(Error);
    }
    expect(config.code).toBe('ERR_GRADIENT_LIMIT_CONFIG');
    expect(sample.code).toBe('ERR_GRADIENT_LIMIT_SAMPLE');
    expect(overflow.code).toBe('ERR_GRADIENT_LIMIT_QUEUE_FULL');
    expect(timeout.code).toBe('ERR_GRADIENT_LIMIT_QUEUE_TIMEOUT');
  });

  it('uses the concrete class name as the error name', () => {
    expect(new ConfigurationError('m').name).toBe('ConfigurationError');
    expect(new QueueOverflowError({ limit: 1, inFlight: 1, queued: 0, maxQueue: 0 }).name).toBe('QueueOverflowError');
  });

  it('QueueOverflowError exposes the numbers a caller needs for backoff decisions', () => {
    const error = new QueueOverflowError({ limit: 8, inFlight: 8, queued: 32, maxQueue: 32 });
    expect(error.limit).toBe(8);
    expect(error.inFlight).toBe(8);
    expect(error.queued).toBe(32);
    expect(error.maxQueue).toBe(32);
  });

  it('QueueTimeoutError exposes waitedMs and timeoutMs', () => {
    const error = new QueueTimeoutError({ waitedMs: 231.4, timeoutMs: 200 });
    expect(error.waitedMs).toBeCloseTo(231.4);
    expect(error.timeoutMs).toBe(200);
  });
});
