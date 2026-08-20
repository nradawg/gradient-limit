/**
 * Error types for gradient-limit.
 *
 * Every failure carries a stable `code` so callers can branch on the class of
 * failure without matching message text. Messages are written for humans and
 * may be reworded between versions; the codes and the error classes are the
 * contract, so assert on those in tests and in retry logic.
 */

export class GradientLimitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = new.target.name;
  }
}

/**
 * Thrown synchronously when options passed to createLimiter or the
 * GradientController constructor are missing, contradictory, misspelled, or
 * of the wrong type. This library refuses to guess what a bad option meant:
 * a limiter that silently ran with a default you did not choose would look
 * healthy in development and misbehave under production load, which is the
 * worst possible place to discover a typo.
 */
export class ConfigurationError extends GradientLimitError {
  constructor(message: string) {
    super('ERR_GRADIENT_LIMIT_CONFIG', message);
  }
}

/**
 * Thrown by GradientController.observe when a latency sample is not a finite
 * non-negative number. One corrupt sample would silently poison the latency
 * baseline that every future limit decision compares against, so the
 * controller refuses it loudly instead.
 */
export class InvalidSampleError extends GradientLimitError {
  constructor(message: string) {
    super('ERR_GRADIENT_LIMIT_SAMPLE', message);
  }
}

/**
 * Rejection reason when a request arrives while the limiter is at its
 * concurrency limit and the wait queue already holds maxQueue entries.
 * The request never reached the backend, no latency sample is recorded,
 * and the concurrency limit is unchanged: queue pressure is a fact about
 * demand, not about backend health.
 */
export class QueueOverflowError extends GradientLimitError {
  readonly limit: number;
  readonly inFlight: number;
  readonly queued: number;
  readonly maxQueue: number;

  constructor(info: { limit: number; inFlight: number; queued: number; maxQueue: number }) {
    super(
      'ERR_GRADIENT_LIMIT_QUEUE_FULL',
      `The limiter is at its concurrency limit of ${info.limit} with ${info.inFlight} requests in flight, and the wait queue already holds ${info.queued} of the ${info.maxQueue} entries allowed by maxQueue. Admitting this request would hide overload inside an ever longer queue instead of surfacing it to the caller, so it is rejected immediately without touching the backend. Retry with backoff, shed the request, or raise maxQueue if long waits are genuinely acceptable for this workload.`,
    );
    this.limit = info.limit;
    this.inFlight = info.inFlight;
    this.queued = info.queued;
    this.maxQueue = info.maxQueue;
  }
}

/**
 * Rejection reason when a queued request waited longer than queueTimeoutMs
 * without being dispatched. The backend never saw the request, so no latency
 * sample is recorded and the concurrency limit is unchanged.
 */
export class QueueTimeoutError extends GradientLimitError {
  readonly waitedMs: number;
  readonly timeoutMs: number;

  constructor(info: { waitedMs: number; timeoutMs: number }) {
    super(
      'ERR_GRADIENT_LIMIT_QUEUE_TIMEOUT',
      `This request waited ${Math.round(info.waitedMs)}ms in the limiter queue, which exceeds the configured queueTimeoutMs of ${info.timeoutMs}ms. It was never dispatched, so the backend did not see it, no latency sample is recorded, and the concurrency limit is unchanged. Retry with backoff, or raise queueTimeoutMs if callers can tolerate longer waits.`,
    );
    this.waitedMs = info.waitedMs;
    this.timeoutMs = info.timeoutMs;
  }
}
