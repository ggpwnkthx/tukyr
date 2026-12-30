/**
 * The clock of the gateway.
 *
 * The gateway reads the time for expiry, retries and rate limits from one
 * clock, and a test replaces that clock with a clock of its own.
 */

export interface Clock {
  now(): number;
}

/** The clock of the process: the whole seconds since the Unix epoch. */
export function systemClock(): Clock {
  return {
    now(): number {
      return Math.floor(Date.now() / 1000);
    },
  };
}
