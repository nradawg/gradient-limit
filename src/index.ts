/**
 * gradient-limit: adaptive concurrency limiting from dispatch-measured
 * latency.
 *
 * Most callers need exactly one function:
 *
 *   const limiter = createLimiter({ maxQueue: 100 });
 *   const result = await limiter.run(() => callBackend());
 *
 * GradientController is exported for callers who already own their queueing
 * and only want the control loop. If you use it directly, feed it latency
 * measured from dispatch, never from enqueue; the class documentation
 * explains what goes wrong otherwise.
 */

export { createLimiter, GradientLimiter } from './limiter.js';
export type { LimiterOptions, LimiterStats, TimerHost } from './limiter.js';
export { GradientController } from './gradient.js';
export type { GradientOptions, GradientSnapshot } from './gradient.js';
export {
  GradientLimitError,
  ConfigurationError,
  InvalidSampleError,
  QueueOverflowError,
  QueueTimeoutError,
} from './errors.js';
