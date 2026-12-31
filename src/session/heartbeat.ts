/**
 * The heartbeat of a session.
 *
 * `startHeartbeat` sends a `heartbeat` frame to an open session every 30
 * seconds (SES-40). A session that does not answer a heartbeat in 45 seconds
 * closes with code 1001 (SES-41). The member answers with a `heartbeat_ack`
 * frame, and `answerHeartbeat` starts the 45 seconds again with the time of
 * the answer.
 *
 * The two intervals are independent. The heartbeat frames go 30 seconds
 * after the start of the heartbeat and 30 seconds after each frame, whatever
 * the time of the answers. The 45 seconds run from the start of the
 * heartbeat, and from the last answer of the session: an answer in 45 seconds
 * keeps the session open, and a session that is still without an answer
 * after 45 seconds closes.
 *
 * The heartbeat reads the time from the `Clock` of the gateway: the timer of
 * the runtime calls a tick once a second, and the tick decides with the time
 * of the clock what it sends and what it closes. A test moves its clock and
 * calls the tick.
 *
 * The heartbeat keeps one record per session in a `WeakMap`: the record goes
 * when the session is gone, and it holds no connection token and no frame.
 * `stop` clears the timer of a heartbeat. A heartbeat also stops itself when
 * its session is no longer `open`, so the timer of a closed session is
 * cleared. The module never closes a session with another code than 1001.
 */

import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import type { Session } from "./handshake.ts";

/** The heartbeat of a session. */
export interface Heartbeat {
  stop(): void;
}

/** The milliseconds between two ticks of the timer of the runtime. */
const TICK_MILLISECONDS = 1000;

/** The code of a close for a session that does not answer the heartbeat. */
const CLOSE_NO_ANSWER = 1001;

/** What a heartbeat keeps besides the timer of the runtime. */
interface Beat {
  /** The time of the clock of the last answer of the session, or of the start of the heartbeat. */
  answeredAt: number;
  /** The time of the clock of the last heartbeat frame, or of the start of the heartbeat. */
  sentAt: number;
  /** The timer of the runtime, or `null` once the heartbeat is stopped. */
  timer: ReturnType<typeof setInterval> | null;
  /** The seconds between two heartbeat frames, of the configuration (SES-40). */
  intervalSeconds: number;
  /** The seconds in which the session must answer a heartbeat, of the configuration (SES-41). */
  timeoutSeconds: number;
}

/** The heartbeat of each session that has one. */
const beats = new WeakMap<Session, Beat>();

/**
 * Starts the heartbeat of a session.
 *
 * The session must be `open`: a heartbeat of a session in another state is
 * stopped at once and has no timer. A session that has a heartbeat already
 * keeps one heartbeat: the earlier one is stopped.
 *
 * The configuration is a parameter of the signature of the card M1-S2-T04.
 * The interval and the timeout are the settings `HEARTBEAT_INTERVAL_SECONDS`
 * and `HEARTBEAT_TIMEOUT_SECONDS` of the configuration, which default to the
 * 30 and 45 seconds of the specification.
 */
export function startHeartbeat(session: Session, clock: Clock, config: Config): Heartbeat {
  const earlier = beats.get(session);
  if (earlier !== undefined) stopBeat(session, earlier);

  const startedAt = clock.now();
  const beat: Beat = {
    answeredAt: startedAt,
    sentAt: startedAt,
    timer: null,
    intervalSeconds: config.heartbeatIntervalSeconds,
    timeoutSeconds: config.heartbeatTimeoutSeconds,
  };
  const heartbeat: Heartbeat = {
    stop(): void {
      stopBeat(session, beat);
    },
  };
  beats.set(session, beat);

  if (session.state === "open") {
    beat.timer = setInterval(() => {
      tick(session, clock, beat);
    }, TICK_MILLISECONDS);
  }
  return heartbeat;
}

/**
 * Records the answer of a session to a heartbeat.
 *
 * The session has 45 seconds from the answer to answer again. The frames of
 * the heartbeat keep their interval of 30 seconds. The answer of a session
 * without a heartbeat, or of a session whose heartbeat is stopped, does
 * nothing.
 *
 * This function is not in the `Gives` of the card M1-S2-T04: `Heartbeat` has
 * the method `stop` only, and `startHeartbeat` takes no frame, so the answer
 * of a session needs a name of its own.
 */
export function answerHeartbeat(session: Session, clock: Clock): void {
  const beat = beats.get(session);
  if (beat === undefined || beat.timer === null) return;
  beat.answeredAt = clock.now();
}

/**
 * Sends the heartbeat frame that is due and closes a session that did not
 * answer in time.
 *
 * The timeout runs from the last answer of the session, or from the start of
 * the heartbeat: an answer in 45 seconds keeps the session open, and a
 * session that is still without an answer after 45 seconds closes with code
 * 1001. A heartbeat frame goes 30 seconds after the start of the heartbeat
 * and 30 seconds after the last frame. A tick of a stopped heartbeat does
 * nothing.
 */
function tick(session: Session, clock: Clock, beat: Beat): void {
  if (beat.timer === null) return;
  if (session.state !== "open") {
    stopBeat(session, beat);
    return;
  }

  const now = clock.now();
  if (now - beat.answeredAt > beat.timeoutSeconds) {
    stopBeat(session, beat);
    session.close(CLOSE_NO_ANSWER);
    return;
  }
  if (now - beat.sentAt >= beat.intervalSeconds) {
    beat.sentAt = now;
    session.send({ type: "heartbeat" });
  }
}

/** Clears the timer of a heartbeat and forgets it. */
function stopBeat(session: Session, beat: Beat): void {
  if (beat.timer !== null) {
    clearInterval(beat.timer);
    beat.timer = null;
  }
  if (beats.get(session) === beat) beats.delete(session);
}
