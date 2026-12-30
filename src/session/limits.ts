/**
 * The limits of a session.
 *
 * A session of an account is one of at most `maxSessionsPerAccount` open
 * sessions of that account, it sends at most `framesPerMinute` frames in a
 * minute, each frame is at most `maxFrameBytes` bytes long and the data that
 * the gateway could not send yet is at most `maxUnsentBytes` bytes.
 * `DEFAULT_SESSION_LIMITS` holds the limits of the specification: 10 sessions,
 * 120 frames, 64 KiB and 1 MiB (SES-33, SES-34, SES-37, SES-39).
 *
 * `checkFrameRate` counts the frames that a member sends. It keeps, for each
 * session, the times of the frames of the last minute, so that a session that
 * sends more than `framesPerMinute` frames in any minute closes with code
 * 4429, and not only in a minute that starts with its first frame. A `receipt`
 * frame and a `heartbeat_ack` frame are not counted (SES-38).
 *
 * The counter of a session starts with the first counted frame after the
 * authentication: the frames of a session that is not `open` are not counted,
 * and the module keeps no counter for them. A session that is closed has no
 * counter: `checkFrameRate` erases it when it sees a frame of a session that
 * is no longer open, and the handshake erases it with `forgetSession` when a
 * session closes. The counters are in a `WeakMap`, so that the counter of a
 * session that nothing holds any more goes with it.
 *
 * This module is not in the `Gives` of the card M1-S2-T03:
 * `DEFAULT_SESSION_LIMITS` is the one place that holds the limits, since the
 * route of the sessions and the handshake need them and their signatures take
 * no limits, and `forgetSession` lets the handshake erase the counter of a
 * session at its close.
 */

import type { Clock } from "../clock.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { Session } from "./handshake.ts";

/** The limits of the sessions of the gateway. */
export interface SessionLimits {
  maxSessionsPerAccount: number;
  framesPerMinute: number;
  maxFrameBytes: number;
  maxUnsentBytes: number;
}

/** The limits of the specification: 10 sessions, 120 frames per minute, 64 KiB per frame and 1 MiB of unsent data. */
export const DEFAULT_SESSION_LIMITS: SessionLimits = Object.freeze({
  maxSessionsPerAccount: 10,
  framesPerMinute: 120,
  maxFrameBytes: 65_536,
  maxUnsentBytes: 1_048_576,
});

/** The seconds of the window of the frames of a session. */
const FRAME_WINDOW_SECONDS = 60;

/** The code of a close for a session that exceeds a rate limit. */
const CLOSE_RATE_LIMIT = 4429;

/** The kinds of frames that are not counted toward the limit of frames of a session (SES-38). */
const UNCOUNTED_KINDS: ReadonlySet<string> = new Set(["receipt", "heartbeat_ack"]);

/** The times of the counted frames of the last minute, in the order of their arrival. */
type FrameWindow = number[];

/** The counted frames of the last minute of each session that has any. */
const windows = new WeakMap<Session, FrameWindow>();

/**
 * Counts a frame that a session sent and tells whether the session stays
 * within the limit of frames of a minute.
 *
 * The frame of a session in the state `waiting` is not counted, because the
 * counter of a session starts with the first frame after its authentication,
 * and it leaves no counter. The frame of a closed session is not counted
 * either: the function erases the counter of the session and gives the failure
 * `protocol`.
 *
 * A counted frame that is the `framesPerMinute` plus first frame of the last
 * minute closes the session with code 4429 and gives the failure `rate_limit`.
 * A frame of a kind that is not counted leaves the counter as it is.
 */
export function checkFrameRate(session: Session, limits: SessionLimits, clock: Clock, kind: string): Outcome<void> {
  if (session.state !== "open") {
    forgetSession(session);
    return session.state === "waiting" ? success(undefined) : failure("protocol", "The session is closed.");
  }
  if (UNCOUNTED_KINDS.has(kind)) return success(undefined);

  const now = clock.now();
  const window = windows.get(session) ?? [];
  // A frame of a minute ago is out of the window.
  for (;;) {
    const oldest = window[0];
    if (oldest === undefined || now - oldest < FRAME_WINDOW_SECONDS) break;
    window.shift();
  }

  if (window.length >= limits.framesPerMinute) {
    session.close(CLOSE_RATE_LIMIT);
    forgetSession(session);
    return failure("rate_limit", "The session sends more frames than the limit of a minute.");
  }
  window.push(now);
  windows.set(session, window);
  return success(undefined);
}

/**
 * Erases the counter of frames of a session.
 *
 * The handshake calls this function when a session closes, so that the module
 * keeps no state of a session after its close. The call for a session that has
 * no counter does nothing.
 */
export function forgetSession(session: Session): void {
  windows.delete(session);
}
