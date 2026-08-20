import { ConfigurationError } from './errors.js';

/**
 * Option validation shared by the controller and the limiter.
 *
 * The rule throughout: refuse, never coerce. A limiter is a piece of
 * production plumbing whose misconfiguration only shows up under load, so a
 * value that is almost right (a float where an integer was needed, a string
 * "10", a misspelled key) is treated as a bug to report now rather than a
 * value to repair silently.
 */

/**
 * Reject option keys that are not in the allowlist. A misspelled option
 * (maxqueue, queueTimeout, tolerence) would otherwise be ignored and the
 * default used in its place, which turns a typo into a production incident
 * with no error message anywhere.
 */
export function rejectUnknownKeys(
  options: Record<string, unknown>,
  allowed: readonly string[],
  context: string,
): void {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new ConfigurationError(
        `Unknown option "${key}" passed to ${context}. Unrecognized options are refused rather than ignored, because a misspelled option would silently fall back to a default you did not choose. The options ${context} accepts are: ${allowed.join(', ')}.`,
      );
    }
  }
}

export function requireInteger(
  value: unknown,
  name: string,
  context: string,
  bounds: { min?: number; max?: number } = {},
): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be an integer, but received ${describe(value)}. Rounding or coercing it silently could change the limiter's capacity behavior in a way you never chose, so the value is refused. Pass a plain integer literal instead.`,
    );
  }
  if (bounds.min !== undefined && value < bounds.min) {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be at least ${bounds.min}, but received ${value}. A smaller value has no meaningful interpretation for a concurrency limiter, so it is refused rather than clamped.`,
    );
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be at most ${bounds.max}, but received ${value}. Accepting it would contradict another option you set, so it is refused rather than reconciled silently.`,
    );
  }
  return value;
}

export function requireNumber(
  value: unknown,
  name: string,
  context: string,
  bounds: { min?: number; minExclusive?: number; max?: number } = {},
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be a finite number, but received ${describe(value)}. NaN or Infinity here would propagate through every limit calculation and freeze the limiter in an arbitrary state, so the value is refused.`,
    );
  }
  if (bounds.min !== undefined && value < bounds.min) {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be at least ${bounds.min}, but received ${value}. Values below that bound would make the control loop misbehave by construction, so the value is refused rather than clamped.`,
    );
  }
  if (bounds.minExclusive !== undefined && value <= bounds.minExclusive) {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be strictly greater than ${bounds.minExclusive}, but received ${value}. At or below that bound the control loop degenerates (for example, a smoothing of 0 means the limit can never change), so the value is refused.`,
    );
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be at most ${bounds.max}, but received ${value}. Beyond that bound the control loop misbehaves by construction, so the value is refused rather than clamped.`,
    );
  }
  return value;
}

export function requireFunction<T>(value: unknown, name: string, context: string): T {
  if (typeof value !== 'function') {
    throw new ConfigurationError(
      `The option "${name}" passed to ${context} must be a function, but received ${describe(value)}. There is no sensible fallback for it, so the value is refused.`,
    );
  }
  return value as T;
}

/** Render a value for an error message without throwing on exotic inputs. */
function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  if (typeof value === 'number') return `the number ${String(value)}`;
  return `a value of type ${typeof value}`;
}
