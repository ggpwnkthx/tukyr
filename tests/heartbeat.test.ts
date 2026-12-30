import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Session } from "../src/session/handshake.ts";
import { answerHeartbeat, startHeartbeat } from "../src/session/heartbeat.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";

const NOW = 1_700_000_000;

/** A clock that only a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

function manualClock(): ManualClock {
  let now = NOW;
  return {
    now(): number {
      return now;
    },
    advance(seconds: number): void {
      now += seconds;
    },
  };
}

/** A session in the state `open` that records the frames it sends and the codes with which it closes. */
interface RecordingSession extends Session {
  sent: object[];
  codes: number[];
}

function openSession(): RecordingSession {
  const sent: object[] = [];
  const codes: number[] = [];
  const session: RecordingSession = {
    id: "s1",
    state: "open",
    account: "a1",
    member: "d1",
    sent,
    codes,
    send(frame: object): void {
      sent.push(frame);
    },
    close(code: number): void {
      codes.push(code);
      session.state = "closed";
    },
  };
  return session;
}

/** The ticks of the timers that `startHeartbeat` started, and the timers that it cleared. */
let ticks: Array<() => void>;
let cleared: unknown[];
let environment: TestEnv;
let config: Config;

beforeEach(() => {
  ticks = [];
  cleared = [];
  // The test stands in for the timer of the runtime: it keeps the tick of each timer and the handle of the timer.
  const fakeSetInterval = ((handler: Bun.TimerHandler): ReturnType<typeof setInterval> => {
    ticks.push(handler as () => void);
    return ticks.length as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  spyOn(globalThis, "setInterval").mockImplementation(fakeSetInterval);
  spyOn(globalThis, "clearInterval").mockImplementation((timer) => {
    cleared.push(timer);
  });

  environment = createTestEnv();
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;
});

afterEach(() => {
  mock.restore();
  environment.cleanup();
});

/** Calls the tick of the timer that the heartbeat of a session started. */
function tick(index = 0): void {
  const handler = ticks[index];
  if (handler === undefined) throw new Error("The heartbeat started no timer with this index.");
  handler();
}

test("SES-40: the gateway sends a heartbeat every 30 seconds", () => {
  const clock = manualClock();
  const session = openSession();
  const heartbeat = startHeartbeat(session, clock, config);
  expect(ticks).toHaveLength(1);
  expect(cleared).toEqual([]);

  // No heartbeat frame before 30 seconds.
  tick();
  clock.advance(29);
  tick();
  expect(session.sent).toEqual([]);

  // One heartbeat frame after 30 seconds, and a second one after 60 seconds.
  // A live session answers the first frame: without an answer the session closes after 45 seconds (SES-41).
  clock.advance(1);
  tick();
  expect(session.sent).toEqual([{ type: "heartbeat" }]);
  answerHeartbeat(session, clock);
  clock.advance(29);
  tick();
  expect(session.sent).toEqual([{ type: "heartbeat" }]);
  clock.advance(1);
  tick();
  expect(session.sent).toEqual([{ type: "heartbeat" }, { type: "heartbeat" }]);
  expect(session.codes).toEqual([]);
  expect(session.state).toBe("open");
  expect(cleared).toEqual([]);

  // `stop` clears the timer of the heartbeat, once, and a later tick does nothing.
  heartbeat.stop();
  heartbeat.stop();
  expect(cleared).toEqual([1]);
  clock.advance(30);
  tick();
  expect(session.sent).toHaveLength(2);
  expect(session.codes).toEqual([]);

  // A session that is not open has no heartbeat and no timer.
  const waiting = openSession();
  waiting.state = "waiting";
  startHeartbeat(waiting, clock, config);
  expect(ticks).toHaveLength(1);
  clock.advance(60);
  tick();
  expect(waiting.sent).toEqual([]);
  expect(waiting.codes).toEqual([]);

  // A session has one heartbeat: the earlier timer is cleared.
  const again = openSession();
  startHeartbeat(again, clock, config);
  startHeartbeat(again, clock, config);
  expect(ticks).toHaveLength(3);
  expect(cleared).toEqual([1, 2]);
  clock.advance(30);
  tick(1);
  expect(again.sent).toEqual([]);
  tick(2);
  expect(again.sent).toEqual([{ type: "heartbeat" }]);
});

test("SES-41: a session without an answer closes", () => {
  const clock = manualClock();
  const session = openSession();
  startHeartbeat(session, clock, config);

  // The session receives a heartbeat after 30 seconds and has not answered it in 45 seconds.
  clock.advance(30);
  tick();
  expect(session.sent).toEqual([{ type: "heartbeat" }]);
  clock.advance(15);
  tick();
  expect(session.codes).toEqual([]);
  expect(session.state).toBe("open");

  // After 46 seconds without an answer the session closes with code 1001, and the timer of the heartbeat is cleared.
  clock.advance(1);
  tick();
  expect(session.codes).toEqual([1001]);
  expect(session.state).toBe("closed");
  expect(cleared).toEqual([1]);
  expect(session.sent).toEqual([{ type: "heartbeat" }]);

  // The heartbeat of the closed session is gone: a later tick sends no frame and closes nothing.
  clock.advance(60);
  tick();
  answerHeartbeat(session, clock);
  expect(session.codes).toEqual([1001]);
  expect(session.sent).toEqual([{ type: "heartbeat" }]);

  // An answer resets the 45 seconds in which the session must answer.
  const other = manualClock();
  const answered = openSession();
  startHeartbeat(answered, other, config);
  other.advance(30);
  tick(1);
  expect(answered.sent).toEqual([{ type: "heartbeat" }]);
  other.advance(1);
  answerHeartbeat(answered, other);

  // 46 seconds after the start, and 15 seconds after the answer: the session is open and sends no frame.
  other.advance(15);
  tick(1);
  expect(answered.codes).toEqual([]);
  expect(answered.sent).toEqual([{ type: "heartbeat" }]);

  // The frames keep their interval of 30 seconds: the next one goes 60 seconds after the start.
  other.advance(14);
  tick(1);
  expect(answered.sent).toEqual([{ type: "heartbeat" }, { type: "heartbeat" }]);
  other.advance(1);
  tick(1);
  expect(answered.sent).toHaveLength(2);

  // 45 seconds after the answer the session is open, and one second later it closes with code 1001.
  other.advance(15);
  tick(1);
  expect(answered.codes).toEqual([]);
  other.advance(1);
  tick(1);
  expect(answered.codes).toEqual([1001]);
  expect(answered.state).toBe("closed");
  expect(cleared).toEqual([1, 2]);

  // A session that the gateway closes for another reason loses its heartbeat at the next tick.
  const closed = openSession();
  startHeartbeat(closed, other, config);
  expect(ticks).toHaveLength(3);
  closed.close(4403);
  tick(2);
  expect(cleared).toEqual([1, 2, 3]);
  other.advance(60);
  tick(2);
  expect(closed.codes).toEqual([4403]);
  expect(closed.sent).toEqual([]);
});
