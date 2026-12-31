/**
 * The rate limit of the publish requests of a sender.
 *
 * A rate limit is the maximum number of operations in a time window. The
 * limiter counts the publish requests of one sender in one window of
 * `windowSeconds` seconds: a sender that sends more than `limit` requests in
 * the window that ends at the time of its request is refused, and a refused
 * request is not counted. Each sender has its own counter, and the counter of
 * a sender tells nothing about another sender.
 *
 * The window is the minute that ends at the time of the request and not a
 * minute that starts with the first request of the sender, so that a sender
 * cannot send twice the limit around the start of a fixed minute. It is the
 * rule of `checkFrameRate` of `src/session/limits.ts` for the frames of a
 * session.
 *
 * The counters are in memory: the limiter starts again at a restart of the
 * gateway, and it keeps nothing in the data directory.
 */

import type { Clock } from "../clock.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";

export interface RateLimiter {
  take(sender: string, now: number): Outcome<number>;
}

/** The times of the counted requests of one sender, in the order of their arrival. */
type Window = number[];

/**
 * Creates a limiter of `limit` requests per `windowSeconds` seconds.
 *
 * `take` counts one request of a sender and gives the number of requests
 * that the sender may still send in the window, or the failure `rate_limited`
 * when the sender has sent `limit` requests in the window. The time of the
 * request is the `now` of the call, which a caller takes from the clock of
 * the gateway; a call that passes no time takes the time of the `clock`.
 *
 * The limiter forgets a sender whose window is over, so that it keeps no
 * counter for a sender that sends nothing any more.
 */
export function createRateLimiter(limit: number, windowSeconds: number, clock: Clock): RateLimiter {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("The limit of a rate limiter is a whole number of at least 1.");
  }
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 1) {
    throw new RangeError("The window of a rate limiter is a whole number of at least 1 second.");
  }

  const windows = new Map<string, Window>();
  let prunedAt: number | null = null;

  /** Erases the counters of the senders whose last request is out of the window, at most once per window. */
  const forgetSenders = (time: number): void => {
    if (prunedAt !== null && time - prunedAt < windowSeconds) return;
    prunedAt = time;
    for (const [sender, window] of windows) {
      const last = window[window.length - 1];
      if (last === undefined || time - last >= windowSeconds) windows.delete(sender);
    }
  };

  return {
    take(sender: string, now: number = clock.now()): Outcome<number> {
      if (sender === "") return invalidSender();
      forgetSenders(now);

      const window = windows.get(sender) ?? [];
      // A request of a whole window ago is out of the window.
      for (;;) {
        const oldest = window[0];
        if (oldest === undefined || now - oldest < windowSeconds) break;
        window.shift();
      }

      if (window.length >= limit) return rateLimited(limit, windowSeconds);
      window.push(now);
      windows.set(sender, window);
      return success(limit - window.length);
    },
  };
}

function invalidSender(): Failure {
  return failure("invalid", "The sender of a publish request must not be empty.");
}

function rateLimited(limit: number, windowSeconds: number): Failure {
  return failure("rate_limited", `The sender exceeds ${limit} publish requests per ${windowSeconds} seconds.`);
}
