import { expect, test } from "bun:test";
import type { Clock } from "../src/clock.ts";
import { openSigninSessions, pageHint, type SigninSession } from "../src/webapp/signin.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";

/** The name of the cookie of a sign-in session. */
const SESSION_COOKIE = "__Host-session";

/** The lifetime of the connection token of a session, in seconds. */
const LIFETIME_SECONDS = 3600;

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

/** A sign-in session whose connection token expires at `expiresAt`. */
function session(id: string, expiresAt: number): SigninSession {
  return { id, account: "a1", token: `token-of-${id}`, expiresAt };
}

/** A request for a path of the gateway, with the cookie of a session. */
function request(path: string, id: string): Request {
  return new Request(`${ORIGIN}${path}`, { headers: { cookie: `${SESSION_COOKIE}=${id}` } });
}

test("WEB-21: an expired sign-in session is no session", () => {
  const clock = manualClock();
  const sessions = openSigninSessions(clock);
  sessions.add(session("s1", NOW + LIFETIME_SECONDS));

  // One second before the token expires the session is valid.
  clock.advance(LIFETIME_SECONDS - 1);
  expect(pageHint(request("/", "s1"), sessions).signedIn).toBe(true);
  expect(sessions.size()).toBe(1);

  // At the moment the token expires the session is no session.
  clock.advance(1);
  expect(pageHint(request("/", "s1"), sessions).signedIn).toBe(false);
  expect(sessions.size()).toBe(0);
});

test("GTW-20: expired sign-in sessions leave the memory", () => {
  const clock = manualClock();
  const sessions = openSigninSessions(clock);
  sessions.add(session("s1", NOW + LIFETIME_SECONDS));
  expect(sessions.size()).toBe(1);

  // The second sign-in removes the first session, whose token has expired.
  clock.advance(LIFETIME_SECONDS + 1);
  sessions.add(session("s2", NOW + 2 * LIFETIME_SECONDS + 1));
  expect(sessions.get("s1")).toBeNull();
  expect(sessions.size()).toBe(1);
});
