import { afterEach, beforeEach, expect, test } from "bun:test";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import type { TokenClaims } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { attachSocket, type Session, type SessionSocket } from "../src/session/handshake.ts";
import { checkFrameRate, DEFAULT_SESSION_LIMITS, type SessionLimits } from "../src/session/limits.ts";
import {
  countOpenSessions,
  createSessionRegistry,
  readSessionFrame,
  replaceToken,
  sessionRoutes,
  upgradeSession,
  type SessionRegistry,
} from "../src/session/registry.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const GATEWAY = "https://gateway.test";
const CONNECT_URL = `${GATEWAY}/v1/connect`;

/** The key of the upgrade requests of the tests. */
const WEBSOCKET_KEY = "dGhlLWtleS1vZi10aGUtdGVzdHM=";

/** The limits of the specification: 10 sessions, 120 frames, 64 KiB and 1 MiB. */
const LIMITS: SessionLimits = {
  maxSessionsPerAccount: 10,
  framesPerMinute: 120,
  maxFrameBytes: 65_536,
  maxUnsentBytes: 1_048_576,
};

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

/** The parts of a gateway that a test of the limits uses. */
interface Gateway {
  config: Config;
  devices: DeviceStore;
  revocations: RevocationStore;
  registry: SessionRegistry;
  router: Router;
  environment: TestEnv;
}

/** A socket that records the frames of a session and the codes with which it closes. */
interface RecordingSocket extends SessionSocket {
  sent: object[];
  codes: number[];
}

/** A socket that holds the bytes that the test puts into it and never sends them. */
interface BacklogSocket extends RecordingSocket {
  unsent: number;
}

/** A session that the route of the gateway accepted, and its socket. */
interface TestSession {
  session: Session;
  socket: RecordingSocket;
}

let clock: ManualClock;
let issuer: TestIssuer;
let keys: IssuerKeys;
let gateway: Gateway;
let member: MemberKey;
const opened: Gateway[] = [];

beforeEach(async () => {
  clock = manualClock();
  issuer = await createTestIssuer(clock);
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);
  member = await createMemberKey();
  gateway = await openGateway();
});

afterEach(async () => {
  for (const each of opened) each.environment.cleanup();
  opened.length = 0;
  await issuer.close();
});

/**
 * Opens a gateway whose token issuer is the test issuer.
 *
 * The device store holds the client device `d1` of the account `a1` and the
 * client device `d2` of the account `a2`. The publish policy of the
 * environment names the service `p1`.
 */
async function openGateway(overrides: Record<string, string | undefined> = {}): Promise<Gateway> {
  const environment = createTestEnv({ OIDC_ISSUER: issuer.url, ...overrides });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  const config = loaded.value;

  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = await openRecordStore(config.dataDir, dataKey);
  if (!records.ok) throw new Error("The record store of the test cannot be opened.");
  const deviceStore = await openDeviceStore(records.value, dataKey);
  if (!deviceStore.ok) throw new Error("The device store of the test cannot be opened.");
  const revocationStore = await openRevocationStore(records.value);
  if (!revocationStore.ok) throw new Error("The revocation store of the test cannot be opened.");

  const devices = deviceStore.value;
  for (const record of [
    { account: "a1", deviceId: "d1", platform: "webpush", kind: "client", token: "device-token-1", keyPackages: ["key-package-1"] },
    { account: "a2", deviceId: "d2", platform: "webpush", kind: "client", token: "device-token-2", keyPackages: ["key-package-2"] },
  ]) {
    expect((await devices.save(record)).ok).toBe(true);
  }

  const registry = createSessionRegistry();
  const router = createRouter();
  sessionRoutes(router, config, devices, revocationStore.value, keys, clock, registry);
  const each: Gateway = { config, devices, revocations: revocationStore.value, registry, router, environment };
  opened.push(each);
  return each;
}

/** The claims of a valid token of account `a1`, which is bound to the key of the member. */
function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint }, ...overrides };
}

/** The claims that a checked token of a subject gives. */
function claimsOf(subject: string, lifetimeSeconds = 3600): TokenClaims {
  return { subject, audience: "tukyr", scopes: ["tukyr"], expiresAt: clock.now() + lifetimeSeconds, notBefore: clock.now(), jkt: member.thumbprint };
}

/** An upgrade request to the gateway on an encrypted connection. */
function upgradeRequest(path = "/v1/connect", headers: Record<string, string> = {}): Request {
  return new Request(`${GATEWAY}${path}`, {
    headers: { upgrade: "websocket", "sec-websocket-key": WEBSOCKET_KEY, ...headers },
  });
}

function recordingSocket(): RecordingSocket {
  const sent: object[] = [];
  const codes: number[] = [];
  return {
    sent,
    codes,
    send(text: string): void {
      sent.push(JSON.parse(text) as object);
    },
    close(code: number): void {
      codes.push(code);
    },
  };
}

function backlogSocket(): BacklogSocket {
  const socket: BacklogSocket = {
    sent: [],
    codes: [],
    unsent: 0,
    get bufferedAmount(): number {
      return socket.unsent;
    },
    send(text: string): void {
      socket.sent.push(JSON.parse(text) as object);
    },
    close(code: number): void {
      socket.codes.push(code);
    },
  };
  return socket;
}

/** The session that the route of the gateway accepted for an upgrade request. */
async function acceptedSession(each: Gateway = gateway): Promise<Session> {
  const request = upgradeRequest();
  const answer = await each.router.handle(request);
  let accepted: Session | undefined;
  const upgraded = upgradeSession(request, answer, {
    upgrade(_request: Request, options: { data: Session }): boolean {
      accepted = options.data;
      return true;
    },
  });
  if (answer.status !== 101 || !upgraded || accepted === undefined) {
    throw new Error("The route of the gateway does not accept the session.");
  }
  return accepted;
}

/**
 * A session in the state `waiting` whose socket records what it sends and how
 * it closes.
 */
async function waitingSession(socket: RecordingSocket = recordingSocket(), each: Gateway = gateway): Promise<TestSession> {
  const session = await acceptedSession(each);
  attachSocket(session, socket);
  return { session, socket };
}

/** Reads a frame on a session, as the route of the gateway reads it. */
function read(target: TestSession | Session, frame: object): Promise<Outcome<Session>> {
  const session = "session" in target ? target.session : target;
  return readSessionFrame(session, JSON.stringify(frame));
}

/** An `authenticate` frame with a valid proof of possession for its connection token. */
async function authenticateFrame(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = typeof fields.token === "string" ? fields.token : "";
  return { type: "authenticate", ...fields, proof: await member.proof({ method: "GET", url: CONNECT_URL, token }, clock) };
}

/** Reads an `authenticate` frame on a session, as the route of the gateway reads it. */
async function authenticate(target: TestSession, fields: Record<string, unknown>): Promise<Outcome<Session>> {
  return read(target, await authenticateFrame(fields));
}

/** Opens a session of the client device `d1` of the account `a1` through the route of the gateway. */
async function openSession(token = ""): Promise<TestSession> {
  const target = await waitingSession();
  const connectionToken = token === "" ? await issuer.token(validClaims()) : token;
  expectSession(await authenticate(target, { token: connectionToken, device_id: "d1" }));
  return target;
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectSession(outcome: Outcome<Session>): Session {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("SES-28: an expired token closes the session", async () => {
  const target = await waitingSession();
  const token = await issuer.token(validClaims({ exp: NOW + 60 }));
  expectSession(await authenticate(target, { token, device_id: "d1" }));
  expect(target.session.state).toBe("open");
  expect(countOpenSessions(gateway.registry, "a1")).toBe(1);

  // One second before the expiry time of the token the session stays open.
  clock.advance(59);
  expectSession(await read(target, { type: "heartbeat_ack" }));
  expect(target.socket.codes).toEqual([]);
  expect(gateway.registry.ofAccount("a1")).toEqual([target.session]);

  // At the expiry time the next frame closes the session with code 4401.
  clock.advance(1);
  const refused = expectFailure(await read(target, { type: "heartbeat_ack" }), "expired");
  expect(refused.message).toBe("The connection token of the session has expired.");
  expect(target.session.state).toBe("closed");
  expect(target.socket.codes).toEqual([4401]);
  expect(countOpenSessions(gateway.registry, "a1")).toBe(0);

  // A new token does not keep a session open after the expiry of its token.
  const late = await waitingSession();
  expectSession(await authenticate(late, { token: await issuer.token(validClaims({ exp: clock.now() + 60 })), device_id: "d1" }));
  clock.advance(61);
  expectFailure(await authenticate(late, { token: await issuer.token(validClaims()), device_id: "d1" }), "expired");
  expect(late.session.state).toBe("closed");
  expect(late.socket.codes).toEqual([4401]);
  // The session answered its first token only.
  expect(late.socket.sent).toHaveLength(1);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);
});

test("SES-29: a new token for the same member replaces the token", async () => {
  const target = await waitingSession();
  const first = await issuer.token(validClaims({ exp: NOW + 60 }));
  expectSession(await authenticate(target, { token: first, device_id: "d1" }));

  // The second token is the token of the same member.
  const second = await issuer.token(validClaims({ exp: NOW + 3600 }));
  expectSession(await authenticate(target, { token: second, device_id: "d1" }));
  expect(target.session.state).toBe("open");
  expect(target.socket.codes).toEqual([]);
  expect(target.socket.sent).toHaveLength(2);
  expect(countOpenSessions(gateway.registry, "a1")).toBe(1);

  // The session holds the second token: it stays open after the expiry time of the first one.
  clock.advance(61);
  expectSession(await read(target, { type: "heartbeat_ack" }));
  expect(target.socket.codes).toEqual([]);
  expect(gateway.registry.ofAccount("a1")).toEqual([target.session]);

  // It closes at the expiry time of the second token.
  clock.advance(3600 - 61);
  expectFailure(await read(target, { type: "heartbeat_ack" }), "expired");
  expect(target.socket.codes).toEqual([4401]);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);

  // Neither the registry nor a frame of the session holds a token.
  expect(JSON.stringify(gateway.registry)).not.toContain(second);
  expect(JSON.stringify(gateway.registry.ofAccount("a1"))).not.toContain(second);
  expect(JSON.stringify(target.socket.sent)).not.toContain(second);

  // `replaceToken` keeps the claims of a token of the member of the session.
  const other = await openSession();
  expectSession(replaceToken(gateway.registry, other.session, claimsOf("a1", 10)));
  clock.advance(10);
  expectFailure(await read(other, { type: "heartbeat_ack" }), "expired");
  expect(other.socket.codes).toEqual([4401]);
  // A session that is not open gets no token.
  expectFailure(replaceToken(gateway.registry, other.session, claimsOf("a1", 10)), "protocol");
  expect(other.socket.codes).toEqual([4401]);
});

test("SES-32: a frame for another member closes the session", async () => {
  const target = await openSession();
  const sibling = await openSession();

  // The device `d2` is registered to the account `a2`, and the token is a token of `a1`.
  const refused = expectFailure(
    await authenticate(target, { token: await issuer.token(validClaims()), device_id: "d2" }),
    "forbidden",
  );
  expect(refused.message).toBe("The authenticate frame names another member.");
  expect(target.session.state).toBe("closed");
  expect(target.socket.codes).toEqual([4401]);
  expect(gateway.registry.ofAccount("a1")).toEqual([sibling.session]);

  // The token of another account, for the device of that account.
  const stranger = await openSession();
  expectFailure(
    await authenticate(stranger, { token: await issuer.token(validClaims({ sub: "a2" })), device_id: "d2" }),
    "forbidden",
  );
  expect(stranger.socket.codes).toEqual([4401]);

  // A token that is not valid.
  const invalid = await openSession();
  expectFailure(await authenticate(invalid, { token: "not-a-token", device_id: "d1" }), "malformed");
  expect(invalid.socket.codes).toEqual([4401]);

  // The claims of another member close the session in `replaceToken`.
  const replaced = await openSession();
  expectFailure(replaceToken(gateway.registry, replaced.session, claimsOf("a2")), "forbidden");
  expect(replaced.session.state).toBe("closed");
  expect(replaced.socket.codes).toEqual([4401]);
  expect(gateway.registry.ofAccount("a1")).toEqual([sibling.session]);
  expect(gateway.registry.ofAccount("a2")).toEqual([]);
});

test("SES-33: an account with ten sessions refuses a new session", async () => {
  const token = await issuer.token(validClaims());
  const sessions: TestSession[] = [];
  for (let index = 0; index < 10; index++) {
    sessions.push(await openSession(token));
  }
  expect(countOpenSessions(gateway.registry, "a1")).toBe(10);
  expect(countOpenSessions(gateway.registry, "a2")).toBe(0);

  // The eleventh session of the account closes with code 4429, and the registry keeps ten sessions.
  const eleventh = await waitingSession();
  const refused = expectFailure(await authenticate(eleventh, { token, device_id: "d1" }), "rate_limit");
  expect(refused.message).toBe("The account of the session has too many open sessions.");
  expect(eleventh.session.state).toBe("closed");
  expect(eleventh.socket.codes).toEqual([4429]);
  expect(countOpenSessions(gateway.registry, "a1")).toBe(10);
  expect(gateway.registry.ofDevice("a1", "d1")).toHaveLength(10);

  // An account with fewer sessions opens one.
  const other = await waitingSession();
  expectSession(await authenticate(other, { token: await issuer.token(validClaims({ sub: "a2" })), device_id: "d2" }));
  expect(countOpenSessions(gateway.registry, "a2")).toBe(1);

  // A new token of a session that is open is not a new session.
  expectSession(await authenticate(sessions[0] as TestSession, { token, device_id: "d1" }));
  expect(sessions[0]?.socket.codes).toEqual([]);
  expect(countOpenSessions(gateway.registry, "a1")).toBe(10);

  // A session that ended is not counted.
  const ended = sessions[9] as TestSession;
  gateway.registry.remove(ended.session);
  ended.session.close(1000);
  expect(countOpenSessions(gateway.registry, "a1")).toBe(9);
  const next = await waitingSession();
  expectSession(await authenticate(next, { token, device_id: "d1" }));
  expect(countOpenSessions(gateway.registry, "a1")).toBe(10);
});

test("SES-37: a session above 120 frames closes", async () => {
  const target = await openSession();

  // The counter starts with the first frame after the authentication: 120 frames leave the session open.
  for (let index = 0; index < 120; index++) {
    expectSession(await read(target, { type: "publish", topic: "alerts", message: "aGk" }));
  }
  expect(target.session.state).toBe("open");
  expect(target.socket.codes).toEqual([]);

  // The 121st frame of the minute closes the session with code 4429.
  const refused = expectFailure(await read(target, { type: "publish", topic: "alerts", message: "aGk" }), "rate_limit");
  expect(refused.message).toBe("The session sends more frames than the limit of a minute.");
  expect(target.session.state).toBe("closed");
  expect(target.socket.codes).toEqual([4429]);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);

  // The frames of a minute ago are not counted, in whichever minute of the session they were sent.
  const other = await openSession();
  for (let index = 0; index < 60; index++) {
    expectSession(await read(other, { type: "publish", topic: "alerts", message: "aGk" }));
  }
  clock.advance(30);
  for (let index = 0; index < 60; index++) {
    expectSession(await read(other, { type: "publish", topic: "alerts", message: "aGk" }));
  }
  expect(other.socket.codes).toEqual([]);
  // The first 60 frames are a minute old: the 60 frames of the last minute leave 60 frames of the limit.
  clock.advance(30);
  for (let index = 0; index < 60; index++) {
    expectSession(await read(other, { type: "publish", topic: "alerts", message: "aGk" }));
  }
  expect(other.socket.codes).toEqual([]);
  expectFailure(await read(other, { type: "publish", topic: "alerts", message: "aGk" }), "rate_limit");
  expect(other.socket.codes).toEqual([4429]);

  // `checkFrameRate` counts with the limits of its caller.
  const strict = await openSession();
  const limits: SessionLimits = { ...LIMITS, framesPerMinute: 2 };
  expect(checkFrameRate(strict.session, limits, clock, "publish")).toEqual({ kind: "success", ok: true, value: undefined });
  expect(checkFrameRate(strict.session, limits, clock, "publish").ok).toBe(true);
  expectFailure(checkFrameRate(strict.session, limits, clock, "publish"), "rate_limit");
  expect(strict.socket.codes).toEqual([4429]);
  // A closed session has no counter.
  expectFailure(checkFrameRate(strict.session, limits, clock, "publish"), "protocol");
  expect(strict.socket.codes).toEqual([4429]);
});

test("SES-38: a receipt and a heartbeat do not count", async () => {
  const target = await openSession();

  // 121 receipts and 121 heartbeat acknowledgements in one minute leave the session open.
  for (let index = 0; index < 121; index++) {
    expectSession(await read(target, { type: "receipt", event_id: "e1" }));
    expectSession(await read(target, { type: "heartbeat_ack" }));
  }
  expect(target.session.state).toBe("open");
  expect(target.socket.codes).toEqual([]);
  expect(countOpenSessions(gateway.registry, "a1")).toBe(1);

  // The frames that count still count: the 121st frame of the minute closes the session.
  for (let index = 0; index < 120; index++) {
    expectSession(await read(target, { type: "publish", topic: "alerts", message: "aGk" }));
  }
  expect(target.socket.codes).toEqual([]);
  expectFailure(await read(target, { type: "publish", topic: "alerts", message: "aGk" }), "rate_limit");
  expect(target.socket.codes).toEqual([4429]);

  // `checkFrameRate` leaves the counter of a session alone for a receipt and for a heartbeat acknowledgement.
  const other = await openSession();
  const limits: SessionLimits = { ...LIMITS, framesPerMinute: 1 };
  expect(checkFrameRate(other.session, limits, clock, "receipt").ok).toBe(true);
  expect(checkFrameRate(other.session, limits, clock, "heartbeat_ack").ok).toBe(true);
  expect(checkFrameRate(other.session, limits, clock, "publish").ok).toBe(true);
  expect(checkFrameRate(other.session, limits, clock, "receipt").ok).toBe(true);
  expect(checkFrameRate(other.session, limits, clock, "heartbeat_ack").ok).toBe(true);
  expectFailure(checkFrameRate(other.session, limits, clock, "publish"), "rate_limit");
  expect(other.socket.codes).toEqual([4429]);
});

test("SES-39: unsent data above 1 MiB closes the session", async () => {
  const socket = backlogSocket();
  const target = await waitingSession(socket);
  expectSession(await authenticate(target, { token: await issuer.token(validClaims()), device_id: "d1" }));
  expect(socket.sent).toHaveLength(1);

  // 1 MiB of unsent data leaves the session open.
  socket.unsent = LIMITS.maxUnsentBytes;
  target.session.send({ type: "event", event_id: "e1" });
  expect(socket.sent).toHaveLength(2);
  expect(socket.codes).toEqual([]);
  expect(target.session.state).toBe("open");

  // One byte more closes the session with code 1013.
  socket.unsent = LIMITS.maxUnsentBytes + 1;
  target.session.send({ type: "event", event_id: "e2" });
  expect(target.session.state).toBe("closed");
  expect(socket.codes).toEqual([1013]);
  // The registry drops the session with its next frame.
  expectFailure(await read(target, { type: "heartbeat_ack" }), "protocol");
  expect(gateway.registry.ofAccount("a1")).toEqual([]);

  // The frames of a session that waits for its socket are unsent data too.
  const pending = await acceptedSession();
  expectSession(await read(pending, await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d1" })));
  for (let index = 0; index < 10; index++) {
    pending.send({ type: "event", event_id: "e", data: "x".repeat(100_000) });
  }
  expect(pending.state).toBe("open");
  pending.send({ type: "event", event_id: "e", data: "x".repeat(100_000) });
  expect(pending.state).toBe("closed");
  const late = recordingSocket();
  attachSocket(pending, late);
  expect(late.codes).toEqual([1013]);
  expect(late.sent).toEqual([]);

  // A socket that does not report its unsent data closes no session.
  const quiet = await openSession();
  for (let index = 0; index < 11; index++) {
    quiet.session.send({ type: "event", event_id: "e", data: "x".repeat(100_000) });
  }
  expect(quiet.session.state).toBe("open");
  expect(quiet.socket.codes).toEqual([]);
});
