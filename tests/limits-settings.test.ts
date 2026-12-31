/**
 * The limits of the gateway as settings (design rule 4).
 *
 * Every limit that a specification names is an optional setting of
 * `src/config.ts` whose default is the number of the specification. The tests
 * of this file check the three parts of that rule:
 *
 * - the default of every setting is the number of its specification, and no
 *   setting is necessary;
 * - a value that is not valid stops the start and is named;
 * - a changed setting changes the behavior of the module that reads it.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck, type TokenCheck, type TokenClaims } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { openConfirmationLog, openEventLog } from "../src/groups/events.ts";
import { createGroup, openGroupStore, type GroupRecord } from "../src/groups/groups.ts";
import { openKeyPackagePool, serviceKeyPackages } from "../src/groups/keypackages.ts";
import { checkApplicationMessage } from "../src/groups/messages.ts";
import { createRouter } from "../src/http/router.ts";
import { DEFAULT_DELIVERY_LIMITS, deliverPendingEvents, openReceiptLog } from "../src/messaging/delivery.ts";
import { IDEMPOTENCY_KEY_LIFETIME_SECONDS, keyExpired, openIdempotencyStore } from "../src/messaging/idempotency.ts";
import { checkPublishRequest, publishRoutes, type PublishRequest, type PublishServices } from "../src/messaging/publish.ts";
import { addPendingEvent, type PendingEvent } from "../src/messaging/queue.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { messageExpiry, openTopicStore, topicRoutes } from "../src/messaging/topics.ts";
import type { DnsLookup } from "../src/push/endpoint.ts";
import type { PushOptions, PushResult, PushSender } from "../src/push/fallback.ts";
import { checkDisplayText, messageAlertPayload } from "../src/push/payload.ts";
import { createRetryPlan, withRetries } from "../src/push/results.ts";
import { subscriptionToken, type WebPushSubscription } from "../src/push/subscription.ts";
import { createWebPushAdapter, encryptPayload } from "../src/push/webpush.ts";
import { failure, success, type Failure, type Outcome } from "../src/result.ts";
import { readFrame } from "../src/session/frames.ts";
import { attachSocket, type Session, type SessionSocket } from "../src/session/handshake.ts";
import { answerHeartbeat, startHeartbeat } from "../src/session/heartbeat.ts";
import { DEFAULT_SESSION_LIMITS, sessionLimitsOf } from "../src/session/limits.ts";
import {
  countOpenSessions,
  createSessionRegistry,
  readSessionFrame,
  sessionRoutes,
  upgradeSession,
  type SessionRegistry,
} from "../src/session/registry.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const GATEWAY = "https://gateway.test";
const CONNECT_URL = `${GATEWAY}/v1/connect`;
const MESSAGES_URL = `${GATEWAY}/v1/messages`;
const KEY_PACKAGES_URL = `${GATEWAY}/v1/services/p1/key-packages`;
const TOPIC_URL = `${GATEWAY}/v1/accounts/a1/topics/alerts`;

/** The key of the upgrade requests of the tests. */
const WEBSOCKET_KEY = "dGhlLWkleS1vZi10aGUtdGVzdHM=";

/** One limit of the gateway: its setting, its property and the number of its specification. */
interface Limit {
  /** The name of the setting. */
  setting: string;
  /** The property of the configuration that the setting gives. */
  property: keyof Config;
  /** The number of the specification, which is the default. */
  value: number | number[];
  /** Where the specification names the number. */
  source: string;
}

const LIMITS: Limit[] = [
  { setting: "HTTP_BODY_LIMIT_BYTES", property: "httpBodyLimitBytes", value: 131_072, source: "GTW-35: 128 KiB" },
  { setting: "SESSION_MAX_SESSIONS_PER_ACCOUNT", property: "sessionMaxSessionsPerAccount", value: 10, source: "SES-33" },
  { setting: "SESSION_FRAMES_PER_MINUTE", property: "sessionFramesPerMinute", value: 120, source: "SES-37" },
  { setting: "SESSION_MAX_FRAME_BYTES", property: "sessionMaxFrameBytes", value: 65_536, source: "SES-34: 64 KiB" },
  { setting: "SESSION_MAX_UNSENT_BYTES", property: "sessionMaxUnsentBytes", value: 1_048_576, source: "SES-39: 1 MiB" },
  { setting: "AUTHENTICATE_TIMEOUT_SECONDS", property: "authenticateTimeoutSeconds", value: 5, source: "SES-6" },
  { setting: "HEARTBEAT_INTERVAL_SECONDS", property: "heartbeatIntervalSeconds", value: 30, source: "SES-40" },
  { setting: "HEARTBEAT_TIMEOUT_SECONDS", property: "heartbeatTimeoutSeconds", value: 45, source: "SES-41" },
  { setting: "ISSUER_KEYS_REFRESH_INTERVAL_SECONDS", property: "issuerKeysRefreshIntervalSeconds", value: 3600, source: "SES-16: one hour" },
  { setting: "MAX_AVAILABLE_KEY_PACKAGES", property: "maxAvailableKeyPackages", value: 5, source: "GRP-4" },
  { setting: "MAX_APPLICATION_MESSAGE_CHARS", property: "maxApplicationMessageChars", value: 49_152, source: "Groups 4.5: 36 KiB of bytes in base64url" },
  { setting: "MAX_EVENTS_IN_FLIGHT", property: "maxEventsInFlight", value: 32, source: "MSG-33" },
  { setting: "EVENT_RESEND_SECONDS", property: "eventResendSeconds", value: 30, source: "MSG-36 and MSG-47" },
  { setting: "PUBLISH_REQUESTS_PER_MINUTE", property: "publishRequestsPerMinute", value: 120, source: "MSG-39" },
  { setting: "IDEMPOTENCY_KEY_LIFETIME_SECONDS", property: "idempotencyKeyLifetimeSeconds", value: 3600, source: "MSG-19: one hour" },
  { setting: "MESSAGE_DEFAULT_TTL_SECONDS", property: "messageDefaultTtlSeconds", value: 86_400, source: "MSG-23: 24 hours" },
  { setting: "MESSAGE_MAX_TTL_SECONDS", property: "messageMaxTtlSeconds", value: 604_800, source: "MSG-22: 7 days" },
  { setting: "MAX_DISPLAY_TEXT_CHARACTERS", property: "maxDisplayTextCharacters", value: 128, source: "PSH-21" },
  { setting: "MAX_IDEMPOTENCY_KEY_CHARACTERS", property: "maxIdempotencyKeyCharacters", value: 128, source: "Messaging 4.11" },
  { setting: "PUSH_RETRY_DELAYS_SECONDS", property: "pushRetryDelaysSeconds", value: [1, 2, 4, 8, 16], source: "PSH-27 and PSH-28" },
  { setting: "WEBPUSH_MAX_PAYLOAD_BYTES", property: "webpushMaxPayloadBytes", value: 3993, source: "PSH-42" },
  { setting: "WEBPUSH_INACTIVITY_SECONDS", property: "webpushInactivitySeconds", value: 10, source: "PSH-45" },
  { setting: "VAPID_LIFETIME_SECONDS", property: "vapidLifetimeSeconds", value: 43_200, source: "half of the day that RFC 8292 allows" },
];

/** The values that no limit takes. */
const INVALID_NUMBERS = ["0", "-1", "1.5", "x", "1e3", "1 2", "99999999999999999999"];
const INVALID_LISTS = ["x", "1,x", "1,0", "1,-2", "1,2.5", "1,1e3", ",", "1 2"];

/** The values above the largest value of the limits that have one. */
const TOO_LARGE: Record<string, string> = {
  WEBPUSH_MAX_PAYLOAD_BYTES: "3994",
  VAPID_LIFETIME_SECONDS: "86401",
};

/** The configuration of an environment, which a test cleans up after its use. */
async function withConfig(overrides: Record<string, string | undefined>, run: (config: Config) => Promise<void> | void): Promise<void> {
  const environment = createTestEnv(overrides);
  try {
    const loaded = loadConfig(environment.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    await run(loaded.value);
  } finally {
    environment.cleanup();
  }
}

/** The failure of an outcome that is no success. */
function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The title, the status and the detail of the problem document of an answer. */
async function problemOf(response: Response): Promise<{ title: string; status: number; detail: string }> {
  const document = (await response.json()) as { title: string; status: number; detail: string };
  return { title: document.title, status: document.status, detail: document.detail };
}

describe("the limits are settings", () => {
  for (const limit of LIMITS) {
    test(`${limit.setting} is optional and defaults to the number of ${limit.source}`, () => {
      const { env, cleanup } = createTestEnv({ [limit.setting]: undefined });
      try {
        const loaded = loadConfig(env);
        expect(loaded.ok).toBe(true);
        if (!loaded.ok) return;
        expect(loaded.value[limit.property]).toEqual(limit.value);
      } finally {
        cleanup();
      }
    });

    test(`${limit.setting} reads the value of its setting`, () => {
      // Two settings must stay valid together: the timeout of the heartbeat is larger than its interval, and the
      // lifetime of a message is not above the largest lifetime of a topic. The test sets the other setting of
      // the pair, so that the value 7 of the setting it reads is a valid one.
      const { env, cleanup } = createTestEnv({
        [limit.setting]: Array.isArray(limit.value) ? "7, 9" : "7",
        ...(limit.setting === "HEARTBEAT_TIMEOUT_SECONDS" ? { HEARTBEAT_INTERVAL_SECONDS: "6" } : {}),
        ...(limit.setting === "MESSAGE_MAX_TTL_SECONDS" ? { MESSAGE_DEFAULT_TTL_SECONDS: "6" } : {}),
      });
      try {
        const loaded = loadConfig(env);
        expect(loaded.ok).toBe(true);
        if (!loaded.ok) return;
        expect(loaded.value[limit.property]).toEqual(Array.isArray(limit.value) ? [7, 9] : 7);
      } finally {
        cleanup();
      }
    });

    test(`${limit.setting}: a value that is not valid stops the start and is named`, () => {
      const values = Array.isArray(limit.value) ? INVALID_LISTS : INVALID_NUMBERS;
      const tooLarge = TOO_LARGE[limit.setting];
      for (const invalid of tooLarge === undefined ? values : [...values, tooLarge]) {
        const { env, cleanup } = createTestEnv({ [limit.setting]: invalid });
        try {
          const outcome = loadConfig(env);
          expect(outcome.ok).toBe(false);
          if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
          expect(outcome.reason).toBe("invalid");
          expect(outcome.message).toBe(`Missing or invalid settings: ${limit.setting}.`);
        } finally {
          cleanup();
        }
      }
    });
  }

  test("every setting that is not valid is named, with the settings that are missing", () => {
    const { env, cleanup } = createTestEnv({
      DATA_DIR: undefined,
      HTTP_BODY_LIMIT_BYTES: "0",
      HEARTBEAT_INTERVAL_SECONDS: "soon",
      PUSH_RETRY_DELAYS_SECONDS: "1,two",
    });
    try {
      const outcome = loadConfig(env);
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
      expect(outcome.reason).toBe("invalid");
      expect(outcome.message).toBe(
        "Missing or invalid settings: DATA_DIR, HTTP_BODY_LIMIT_BYTES, HEARTBEAT_INTERVAL_SECONDS, PUSH_RETRY_DELAYS_SECONDS.",
      );
    } finally {
      cleanup();
    }
  });

  test("a module that gets no value takes the default of its setting", async () => {
    await withConfig({}, async (config) => {
      // The limits of the sessions.
      expect(sessionLimitsOf(config)).toEqual(DEFAULT_SESSION_LIMITS);
      expect(DEFAULT_SESSION_LIMITS).toEqual({
        maxSessionsPerAccount: 10,
        framesPerMinute: 120,
        maxFrameBytes: 65_536,
        maxUnsentBytes: 1_048_576,
      });

      // The body of a request.
      const router = createRouter();
      router.add("POST", "/v1/messages", async (request) => new Response(await request.text(), { status: 200 }));
      const over = await router.handle(new Request(MESSAGES_URL, { method: "POST", body: "x".repeat(config.httpBodyLimitBytes + 1) }));
      expect(over.status).toBe(413);
      expect((await problemOf(over)).detail).toBe("The body is larger than 131072 bytes.");
      const at = await router.handle(new Request(MESSAGES_URL, { method: "POST", body: "x".repeat(config.httpBodyLimitBytes) }));
      expect(at.status).toBe(200);

      // The events in flight and the receipt of an event.
      expect(DEFAULT_DELIVERY_LIMITS).toEqual({ maxEventsInFlight: config.maxEventsInFlight, resendSeconds: config.eventResendSeconds });
      expect(DEFAULT_DELIVERY_LIMITS).toEqual({ maxEventsInFlight: 32, resendSeconds: 30 });

      // The idempotency key.
      expect(IDEMPOTENCY_KEY_LIFETIME_SECONDS).toBe(config.idempotencyKeyLifetimeSeconds);
      expect(keyExpired(NOW, NOW + 3599)).toBe(false);
      expect(keyExpired(NOW, NOW + 3600)).toBe(true);

      // The lifetime of a message.
      expect(messageExpiry(null, null, NOW)).toBe(NOW + config.messageDefaultTtlSeconds);
      expect(messageExpiry(null, null, NOW)).toBe(NOW + 86_400);

      // The display text.
      expect(checkDisplayText("x".repeat(128)).ok).toBe(true);
      expect(expectFailure(checkDisplayText("x".repeat(129)), "too_long").message).toBe("The display text is longer than 128 characters.");

      // The retries of a push notification.
      expect(createRetryPlan()).toEqual({ delays: config.pushRetryDelaysSeconds, attempt: 0 });
      expect(createRetryPlan().delays).toEqual([1, 2, 4, 8, 16]);
    });
  });
});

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

/** The parts of a gateway that a test of the sessions uses. */
interface Gateway {
  config: Config;
  records: RecordStore;
  devices: DeviceStore;
  revocations: RevocationStore;
  registry: SessionRegistry;
  router: ReturnType<typeof createRouter>;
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

/** A session in the state `open` that records the frames it sends and the codes with which it closes. */
interface RecordingSession extends Session {
  sent: object[];
  codes: number[];
}

function recordingSession(account = "a1", member = "d1"): RecordingSession {
  const sent: object[] = [];
  const codes: number[] = [];
  const session: RecordingSession = {
    id: `session-${account}-${member}`,
    state: "open",
    account,
    member,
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

/** A frame of a type whose text is exactly `bytes` bytes long. */
function frameOfBytes(bytes: number): string {
  const head = '{"type":"publish","message":"';
  const tail = '"}';
  return `${head}${"a".repeat(bytes - head.length - tail.length)}${tail}`;
}

/** The base64url of 32 bytes: the identifier of a group. */
const GROUP_ID = Buffer.alloc(32, 7).toString("base64url");

/** The device group of the account `a1`, whose only member is `d1`. */
function groupRecord(): GroupRecord {
  return { id: GROUP_ID, kind: "device", accounts: ["a1"], service: null, epoch: 0, members: ["d1"], broken: false };
}

/** A pending event of the device group for the account `a1` and the device `d1`. */
function pendingEvent(number: number): PendingEvent {
  return {
    account: "a1",
    deviceId: "d1",
    groupId: GROUP_ID,
    number,
    messageId: `018f0000-0000-7000-8000-${String(number).padStart(12, "0")}`,
    topic: "alerts",
    sequence: number,
    expiresAt: NOW + 86_400,
  };
}

let clock: ManualClock;
let issuer: TestIssuer;
let keys: IssuerKeys;
let member: MemberKey;
let gateway: Gateway;
const opened: Gateway[] = [];

beforeEach(async () => {
  clock = manualClock();
  issuer = await createTestIssuer(clock);
  const readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);
  member = await createMemberKey();
  gateway = await openGateway();
});

afterEach(async () => {
  for (const each of opened) each.environment.cleanup();
  opened.length = 0;
  await issuer.close();
  mock.restore();
});

/**
 * Opens a gateway whose token issuer is the test issuer.
 *
 * The device store holds the client device `d1` of the account `a1` and the
 * client device `d2` of the account `a2`. The settings of the environment are
 * the defaults, and `overrides` replaces some of them.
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
  const router = createRouter(config.httpBodyLimitBytes);
  sessionRoutes(router, config, devices, revocationStore.value, keys, clock, registry);
  const each: Gateway = { config, records: records.value, devices, revocations: revocationStore.value, registry, router, environment };
  opened.push(each);
  return each;
}

/** The claims of a valid token of account `a1`, which is bound to the key of the member. */
function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint }, ...overrides };
}

/** The claims that a checked token of the account `a1` gives. */
function claims(): TokenClaims {
  return { subject: "a1", audience: "tukyr", scopes: ["tukyr"], expiresAt: clock.now() + 3600, notBefore: clock.now(), jkt: member.thumbprint };
}

/** A check of a connection token that accepts every request. */
const anyToken: TokenCheck = async () => success(claims());

/** An upgrade request to the gateway on an encrypted connection. */
function upgradeRequest(): Request {
  return new Request(CONNECT_URL, {
    headers: { upgrade: "websocket", "sec-websocket-key": WEBSOCKET_KEY },
  });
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

/** A session in the state `waiting` whose socket records what it sends and how it closes. */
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

/** The open session of the client device `d1` of the account `a1`. */
function expectSession(outcome: Outcome<Session>): Session {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

/** Opens a session of the client device `d1` of the account `a1` through the route of the gateway. */
async function openSession(token = "", each: Gateway = gateway): Promise<TestSession> {
  const target = await waitingSession(recordingSocket(), each);
  const connectionToken = token === "" ? await issuer.token(validClaims()) : token;
  expectSession(await authenticate(target, { token: connectionToken, device_id: "d1" }));
  return target;
}

/** The ticks of the timers that `startHeartbeat` started while the test stands in for the timer of the runtime. */
let ticks: Array<() => void>;

/** Makes `startHeartbeat` keep the tick of each timer instead of starting a timer of the runtime. */
function fakeTimers(): void {
  ticks = [];
  const fakeSetInterval = ((handler: Bun.TimerHandler): ReturnType<typeof setInterval> => {
    ticks.push(handler as () => void);
    return ticks.length as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  spyOn(globalThis, "setInterval").mockImplementation(fakeSetInterval);
  spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
}

/** Calls the tick of the timer that the heartbeat of a session started. */
function tick(index = 0): void {
  const handler = ticks[index];
  if (handler === undefined) throw new Error("The heartbeat started no timer with this index.");
  handler();
}

/** The keys of a subscription that receives the push notifications of the tests. */
async function subscription(): Promise<WebPushSubscription> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    endpoint: "https://push.test/e1",
    expirationTime: null,
    keys: { p256dh: publicKey.toString("base64url"), auth: Buffer.alloc(16, 0x2a).toString("base64url") },
  };
}

/** A device of the account `a1` whose token is the subscription of the tests. */
function webpushDevice(target: WebPushSubscription): DeviceRecord {
  return { account: "a1", deviceId: "d1", platform: "webpush", kind: "client", token: subscriptionToken(target), keyPackages: ["kp-d1"] };
}

/** The lookup that resolves the host of the endpoint of the tests to a public address. */
const publicLookup: DnsLookup = async () => success(["203.0.113.5"]);

/** The options of a message alert. */
const alertOptions: PushOptions = { ttlSeconds: 60, urgency: "high", topic: "alerts" };

describe("a changed limit changes the behavior", () => {
  test("GTW-35: the body limit changes the body that the router accepts", async () => {
    const each = await openGateway({ HTTP_BODY_LIMIT_BYTES: "1024" });
    let handled = 0;
    each.router.add("POST", "/v1/messages", async (request) => {
      handled += 1;
      return new Response(await request.text(), { status: 200 });
    });

    const over = await each.router.handle(new Request(MESSAGES_URL, { method: "POST", body: "x".repeat(1025) }));
    expect(over.status).toBe(413);
    expect(await problemOf(over)).toEqual({ title: "Content Too Large", status: 413, detail: "The body is larger than 1024 bytes." });
    expect(handled).toBe(0);

    // A declared length over the limit is refused without a read of the body.
    const declared = new Request(MESSAGES_URL, { method: "POST", headers: { "content-length": "1025" }, body: "x".repeat(1025) });
    expect((await each.router.handle(declared)).status).toBe(413);
    expect(declared.bodyUsed).toBe(false);
    expect(handled).toBe(0);

    const at = await each.router.handle(new Request(MESSAGES_URL, { method: "POST", body: "x".repeat(1024) }));
    expect(at.status).toBe(200);
    expect(await at.text()).toHaveLength(1024);
    expect(handled).toBe(1);

    // With the limit of the specification the same body is accepted.
    let standardHandled = 0;
    const standard = createRouter();
    standard.add("POST", "/v1/messages", async (request) => {
      standardHandled += 1;
      return new Response(await request.text(), { status: 200 });
    });
    const same = await standard.handle(new Request(MESSAGES_URL, { method: "POST", body: "x".repeat(1025) }));
    expect(same.status).toBe(200);
    expect(standardHandled).toBe(1);
  });

  test("SES-33: the limit of sessions changes the session that an account may open", async () => {
    const each = await openGateway({ SESSION_MAX_SESSIONS_PER_ACCOUNT: "2" });
    const token = await issuer.token(validClaims());
    expectSession(await authenticate(await waitingSession(recordingSocket(), each), { token, device_id: "d1" }));
    expectSession(await authenticate(await waitingSession(recordingSocket(), each), { token, device_id: "d1" }));
    expect(countOpenSessions(each.registry, "a1")).toBe(2);

    const third = await waitingSession(recordingSocket(), each);
    const refused = expectFailure(await authenticate(third, { token, device_id: "d1" }), "rate_limit");
    expect(refused.message).toBe("The account of the session has too many open sessions.");
    expect(third.session.state).toBe("closed");
    expect(third.socket.codes).toEqual([4429]);
    expect(countOpenSessions(each.registry, "a1")).toBe(2);

    // With the limit of the specification the third session of the account opens.
    const standard = await waitingSession();
    expectSession(await authenticate(standard, { token, device_id: "d1" }));
    expect(standard.session.state).toBe("open");
    expect(standard.socket.codes).toEqual([]);
    expect(countOpenSessions(gateway.registry, "a1")).toBe(1);
  });

  test("SES-37: the limit of frames changes the frame that closes a session", async () => {
    const each = await openGateway({ SESSION_FRAMES_PER_MINUTE: "3" });
    const target = await openSession("", each);

    // A receipt is not counted, whatever their number.
    for (let index = 0; index < 5; index++) {
      expectSession(await read(target, { type: "receipt", group_id: GROUP_ID, number: index + 1 }));
    }
    for (let index = 0; index < 3; index++) {
      expectSession(await read(target, { type: "publish", topic: "alerts", message: "aGk" }));
    }
    expect(target.session.state).toBe("open");
    expect(target.socket.codes).toEqual([]);

    const refused = expectFailure(await read(target, { type: "publish", topic: "alerts", message: "aGk" }), "rate_limit");
    expect(refused.message).toBe("The session sends more frames than the limit of a minute.");
    expect(target.session.state).toBe("closed");
    expect(target.socket.codes).toEqual([4429]);

    // With the limit of the specification the fourth frame of the minute leaves the session open.
    const standard = await openSession();
    for (let index = 0; index < 4; index++) {
      expectSession(await read(standard, { type: "publish", topic: "alerts", message: "aGk" }));
    }
    expect(standard.session.state).toBe("open");
    expect(standard.socket.codes).toEqual([]);
  });

  test("SES-40: the heartbeat interval changes the time of the heartbeat frame", async () => {
    const each = await openGateway({ HEARTBEAT_INTERVAL_SECONDS: "10" });
    const session = recordingSession();
    fakeTimers();
    startHeartbeat(session, clock, each.config);
    expect(ticks).toHaveLength(1);

    clock.advance(9);
    tick();
    expect(session.sent).toEqual([]);

    clock.advance(1);
    tick();
    expect(session.sent).toEqual([{ type: "heartbeat" }]);
    answerHeartbeat(session, clock);

    clock.advance(10);
    tick();
    expect(session.sent).toEqual([{ type: "heartbeat" }, { type: "heartbeat" }]);
    expect(session.codes).toEqual([]);
    expect(session.state).toBe("open");

    // With the interval of the specification the heartbeat of the tenth second is not due.
    const standard = recordingSession();
    startHeartbeat(standard, clock, gateway.config);
    clock.advance(10);
    tick(1);
    expect(standard.sent).toEqual([]);
    expect(standard.codes).toEqual([]);

    // The `authenticated` frame of a session carries the interval of the configuration.
    const target = await waitingSession(recordingSocket(), each);
    expectSession(await authenticate(target, { token: await issuer.token(validClaims()), device_id: "d1" }));
    expect(target.socket.sent[0]).toMatchObject({ type: "authenticated", heartbeat_interval: 10 });
  });

  test("SES-41: the heartbeat timeout changes the time at which a session closes", async () => {
    // The timeout is larger than the interval of the heartbeat, which the start requires.
    await withConfig({ HEARTBEAT_TIMEOUT_SECONDS: "10", HEARTBEAT_INTERVAL_SECONDS: "5" }, (config) => {
      const session = recordingSession();
      fakeTimers();
      startHeartbeat(session, clock, config);

      clock.advance(10);
      tick();
      expect(session.codes).toEqual([]);

      clock.advance(1);
      tick();
      expect(session.state).toBe("closed");
      expect(session.codes).toEqual([1001]);

      // With the timeout of the specification the session is still open after 11 seconds.
      const standard = recordingSession();
      startHeartbeat(standard, clock, gateway.config);
      clock.advance(11);
      tick(1);
      expect(standard.state).toBe("open");
      expect(standard.codes).toEqual([]);
    });
  });

  test("SES-6: the authenticate timeout changes the time in which the first frame must arrive", async () => {
    const each = await openGateway({ AUTHENTICATE_TIMEOUT_SECONDS: "10" });
    const target = await waitingSession(recordingSocket(), each);
    clock.advance(6);
    expectSession(await authenticate(target, { token: await issuer.token(validClaims()), device_id: "d1" }));
    expect(target.session.state).toBe("open");

    // With the timeout of the specification the first frame of the sixth second is late.
    const standard = await waitingSession();
    clock.advance(6);
    expectFailure(await authenticate(standard, { token: await issuer.token(validClaims()), device_id: "d1" }), "timeout");
    expect(standard.session.state).toBe("closed");
    expect(standard.socket.codes).toEqual([4408]);
  });

  test("SES-39: the limit of unsent data changes the data that closes a session", async () => {
    const each = await openGateway({ SESSION_MAX_UNSENT_BYTES: "1000" });
    const socket = backlogSocket();
    const target = await waitingSession(socket, each);
    expectSession(await authenticate(target, { token: await issuer.token(validClaims()), device_id: "d1" }));

    socket.unsent = 1000;
    target.session.send({ type: "event", number: 1 });
    expect(target.session.state).toBe("open");
    expect(socket.codes).toEqual([]);

    socket.unsent = 1001;
    target.session.send({ type: "event", number: 2 });
    expect(target.session.state).toBe("closed");
    expect(socket.codes).toEqual([1013]);

    // The frames of a session that waits for its socket are unsent data too.
    // The `authenticated` frame of the session is unsent data that is already there.
    const pending = await acceptedSession(each);
    expectSession(await read(pending, await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d1" })));
    const frame = (characters: number): object => ({ type: "event", data: "x".repeat(characters) });
    const unsent = (characters: number): number => Buffer.byteLength(JSON.stringify(frame(characters)), "utf8");
    const authenticated = Buffer.byteLength(JSON.stringify(target.socket.sent[0]), "utf8");
    pending.send(frame(1000 - authenticated - unsent(0)));
    expect(pending.state).toBe("open");
    pending.send(frame(1));
    expect(pending.state).toBe("closed");
    const late = recordingSocket();
    attachSocket(pending, late);
    expect(late.codes).toEqual([1013]);
    expect(late.sent).toEqual([]);

    // With the limit of the specification the same unsent data leaves the session open.
    const standard = backlogSocket();
    const other = await waitingSession(standard);
    expectSession(await authenticate(other, { token: await issuer.token(validClaims()), device_id: "d1" }));
    standard.unsent = 1001;
    other.session.send({ type: "event", number: 1 });
    expect(other.session.state).toBe("open");
    expect(standard.codes).toEqual([]);
  });

  test("SES-34: the limit of a frame changes the frame that closes a session", async () => {
    const each = await openGateway({ SESSION_MAX_FRAME_BYTES: "100" });
    const limits = sessionLimitsOf(each.config);
    expect(limits.maxFrameBytes).toBe(100);

    const session = recordingSession();
    expect(readFrame(session, frameOfBytes(100), limits)).toMatchObject({ ok: true });
    expect(session.codes).toEqual([]);

    const other = recordingSession();
    expectFailure(readFrame(other, frameOfBytes(101), limits), "too_large");
    expect(other.codes).toEqual([4413]);

    // With the limit of the specification the same frame is read.
    const standard = recordingSession();
    expect(readFrame(standard, frameOfBytes(101), sessionLimitsOf(gateway.config))).toMatchObject({ ok: true });
    expect(standard.codes).toEqual([]);
  });

  test("GRP-4: the limit of key packages changes the key package that is refused", async () => {
    const each = await openGateway({ MAX_AVAILABLE_KEY_PACKAGES: "2" });
    const pool = openKeyPackagePool(each.records);
    const router = createRouter(each.config.httpBodyLimitBytes);
    const check = createTokenCheck(each.config, keys, clock);
    serviceKeyPackages(router, pool, check, check, each.config.maxAvailableKeyPackages);

    const key = await createMemberKey();
    const token = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    const post = async (id: string): Promise<Response> => {
      const body = {
        id,
        device_id: "d1",
        protocol_version: "mls10",
        cipher_suite: "0x0001",
        leaf: { signature_key: key.jwk.x, credential: token },
      };
      const signature = await key.signBytes(new TextEncoder().encode(JSON.stringify(body)));
      return router.handle(
        new Request(KEY_PACKAGES_URL, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ...body, signature }) }),
      );
    };

    expect((await post("kp1")).status).toBe(201);
    expect((await post("kp2")).status).toBe(201);
    const third = await post("kp3");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("1");
    expect(await problemOf(third)).toEqual({ title: "Too many key packages", status: 429, detail: "The member has 2 available key packages." });
    expect(value(await pool.available("a1"))).toHaveLength(2);

    // With the limit of the specification the third key package of the device is accepted.
    const standard = createRouter();
    serviceKeyPackages(standard, pool, check, check, gateway.config.maxAvailableKeyPackages);
    const body = { id: "kp3", device_id: "d1", protocol_version: "mls10", cipher_suite: "0x0001", leaf: { signature_key: key.jwk.x, credential: token } };
    const signature = await key.signBytes(new TextEncoder().encode(JSON.stringify(body)));
    const accepted = await standard.handle(
      new Request(KEY_PACKAGES_URL, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ...body, signature }) }),
    );
    expect(accepted.status).toBe(201);
    expect(value(await pool.available("a1"))).toHaveLength(3);
  });

  test("Groups 4.5: the limit of an application message changes the message that is refused", async () => {
    const each = await openGateway({ MAX_APPLICATION_MESSAGE_CHARS: "10" });
    const groups = openGroupStore(each.records);
    const session = recordingSession();
    expect(value(await createGroup(groups, each.config.publishPolicy, session, { type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: GROUP_ID }))).toMatchObject({
      type: "group_created",
    });

    const frame = (message: string): object => ({ type: "publish", group_id: GROUP_ID, epoch: 0, message });
    expect((await checkApplicationMessage(groups, session, frame("A".repeat(10)), each.config.maxApplicationMessageChars)).ok).toBe(true);
    expectFailure(await checkApplicationMessage(groups, session, frame("A".repeat(11)), each.config.maxApplicationMessageChars), "too_large");

    // With the limit of the specification the same message is accepted.
    expect((await checkApplicationMessage(groups, session, frame("A".repeat(11)), gateway.config.maxApplicationMessageChars)).ok).toBe(true);
  });

  test("MSG-33 and MSG-36: the limits of the delivery change the events that a session receives", async () => {
    const each = await openGateway({ MAX_EVENTS_IN_FLIGHT: "2", EVENT_RESEND_SECONDS: "5" });
    const log = openEventLog(each.records);
    const confirmations = openConfirmationLog(each.records);
    for (let number = 1; number <= 3; number++) {
      value(await log.append(GROUP_ID, "message", 0, "d1", `payload-${number}`));
      value(await addPendingEvent(each.records, groupRecord(), pendingEvent(number)));
    }
    const session = recordingSession();
    const limits = { maxEventsInFlight: each.config.maxEventsInFlight, resendSeconds: each.config.eventResendSeconds };
    const numbers = (): unknown[] => session.sent.map((frame) => (frame as Record<string, unknown>).number);

    // Two events are in flight, and the third stays in the queue.
    expect(value(await deliverPendingEvents(each.records, confirmations, session, 100, NOW, limits))).toBe(2);
    expect(numbers()).toEqual([1, 2]);
    expect(value(await deliverPendingEvents(each.records, confirmations, session, 100, NOW, limits))).toBe(0);

    // The receipts are late after 5 seconds, and not after 4.
    expect(value(await openReceiptLog(each.records, each.config.eventResendSeconds).due(NOW + 4))).toEqual([]);
    expect(value(await openReceiptLog(each.records, each.config.eventResendSeconds).due(NOW + 5))).toEqual([
      `a1/d1/${GROUP_ID}/1`,
      `a1/d1/${GROUP_ID}/2`,
    ]);
    expect(value(await deliverPendingEvents(each.records, confirmations, session, 100, NOW + 4, limits))).toBe(0);
    expect(value(await deliverPendingEvents(each.records, confirmations, session, 100, NOW + 5, limits))).toBe(2);
    expect(numbers()).toEqual([1, 2, 1, 2]);

    // With the limits of the specification the third event is sent at once, and no receipt is late after 5 seconds.
    const standard = recordingSession();
    const defaults = { maxEventsInFlight: gateway.config.maxEventsInFlight, resendSeconds: gateway.config.eventResendSeconds };
    expect(value(await deliverPendingEvents(each.records, confirmations, standard, 100, NOW + 10, defaults))).toBe(3);
    expect(value(await openReceiptLog(each.records, gateway.config.eventResendSeconds).due(NOW + 15))).toEqual([]);
    expect(value(await openReceiptLog(each.records, gateway.config.eventResendSeconds).due(NOW + 40))).toHaveLength(3);
  });

  test("MSG-39: the limit of publish requests changes the request that is refused", async () => {
    const each = await openGateway({ PUBLISH_REQUESTS_PER_MINUTE: "5" });
    const limiter = createRateLimiter(each.config.publishRequestsPerMinute, 60, clock);
    for (let index = 0; index < 5; index++) {
      expect(limiter.take("a1/d1", NOW).ok).toBe(true);
    }
    expectFailure(limiter.take("a1/d1", NOW), "rate_limited");

    const request: PublishRequest = { recipient: "a1", channel: "device", topic: "alerts", message: "aGk", ttlSeconds: null, displayText: null, idempotencyKey: "" };
    const services: PublishServices = {
      async check(): Promise<Outcome<PublishRequest>> {
        return success(request);
      },
      async accept(): Promise<Outcome<never>> {
        return failure("rate_limited", "The sender exceeds 5 publish requests per 60 seconds.");
      },
      async alerts(): Promise<void> {},
    };
    const router = createRouter(each.config.httpBodyLimitBytes);
    publishRoutes(router, anyToken, services, each.config.publishRequestsPerMinute);
    const answer = await router.handle(new Request(MESSAGES_URL, { method: "POST" }));
    expect(answer.status).toBe(429);
    expect(answer.headers.get("retry-after")).toBe("1");
    expect(await problemOf(answer)).toEqual({ title: "Too many requests", status: 429, detail: "The sender exceeds 5 publish requests per minute." });

    // With the limit of the specification the answer names 120 requests.
    const standard = createRouter();
    publishRoutes(standard, anyToken, services, gateway.config.publishRequestsPerMinute);
    const refused = await standard.handle(new Request(MESSAGES_URL, { method: "POST" }));
    expect((await problemOf(refused)).detail).toBe("The sender exceeds 120 publish requests per minute.");
  });

  test("MSG-19: the lifetime of an idempotency key changes the time at which a key expires", async () => {
    const each = await openGateway({ IDEMPOTENCY_KEY_LIFETIME_SECONDS: "60" });
    const lifetime = each.config.idempotencyKeyLifetimeSeconds;
    expect(keyExpired(NOW, NOW + 59, lifetime)).toBe(false);
    expect(keyExpired(NOW, NOW + 60, lifetime)).toBe(true);

    const store = openIdempotencyStore(each.records, lifetime);
    expect((await store.save("a1/d1", "k1", "digest", "m1", NOW, 1)).ok).toBe(true);
    expect(value(await store.sweep(NOW + 59))).toBe(0);
    expect(value(await store.sweep(NOW + 60))).toBe(1);
    expectFailure(await store.find("a1/d1", "k1"), "not_found");
  });

  test("MSG-23: the default lifetime of a message changes the expiry time of a message", async () => {
    const each = await openGateway({ MESSAGE_DEFAULT_TTL_SECONDS: "3600" });
    expect(messageExpiry(null, null, NOW, each.config.messageDefaultTtlSeconds)).toBe(NOW + 3600);
    expect(messageExpiry(null, 60, NOW, each.config.messageDefaultTtlSeconds)).toBe(NOW + 60);
    expect(messageExpiry({ account: "a1", topic: "alerts", ttlSeconds: 7200 }, null, NOW, each.config.messageDefaultTtlSeconds)).toBe(NOW + 7200);

    // With the lifetime of the specification the same message lives 24 hours.
    expect(messageExpiry(null, null, NOW, gateway.config.messageDefaultTtlSeconds)).toBe(NOW + 86_400);
  });

  test("MSG-22: the largest lifetime of a topic changes the lifetime that a topic may have", async () => {
    // The largest lifetime is not below the lifetime of a message on a topic without settings, which the start requires.
    const each = await openGateway({ MESSAGE_MAX_TTL_SECONDS: "3600", MESSAGE_DEFAULT_TTL_SECONDS: "3600" });
    const store = openTopicStore(each.records, each.config.messageMaxTtlSeconds);
    const operator = async (): Promise<Outcome<string>> => success("test-operator-1");
    const router = createRouter(each.config.httpBodyLimitBytes);
    topicRoutes(router, store, anyToken, operator, each.config.messageMaxTtlSeconds);
    const put = async (target: ReturnType<typeof createRouter>, ttlSeconds: number): Promise<Response> =>
      target.handle(new Request(TOPIC_URL, { method: "PUT", body: JSON.stringify({ ttl_seconds: ttlSeconds }) }));

    const refused = await put(router, 3601);
    expect(refused.status).toBe(400);
    expect(await problemOf(refused)).toEqual({ title: "Invalid lifetime", status: 400, detail: "The lifetime of a topic is at most 3600 seconds." });
    expect(expectFailure(await store.set({ account: "a1", topic: "alerts", ttlSeconds: 3601 }), "invalid").message).toBe(
      "The lifetime of a topic is a whole number of seconds from 1 to 3600.",
    );

    const accepted = await put(router, 3600);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ account: "a1", topic: "alerts", ttl_seconds: 3600 });

    // With the largest lifetime of the specification the same lifetime is accepted.
    const standard = createRouter();
    topicRoutes(standard, openTopicStore(each.records, gateway.config.messageMaxTtlSeconds), anyToken, operator, gateway.config.messageMaxTtlSeconds);
    expect((await put(standard, 3601)).status).toBe(200);
  });

  test("PSH-21: the limit of a display text changes the text that is refused", async () => {
    const each = await openGateway({ MAX_DISPLAY_TEXT_CHARACTERS: "200" });
    const limits = {
      maxDisplayTextCharacters: each.config.maxDisplayTextCharacters,
      maxIdempotencyKeyCharacters: each.config.maxIdempotencyKeyCharacters,
      idempotencyKeyLifetimeSeconds: each.config.idempotencyKeyLifetimeSeconds,
      messageDefaultTtlSeconds: each.config.messageDefaultTtlSeconds,
    };
    const groups = openGroupStore(each.records);
    const publishRequest = (fields: Record<string, unknown>): Request =>
      new Request(MESSAGES_URL, { method: "POST", body: JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: "aGk", ...fields }) });

    expect(value(checkDisplayText("x".repeat(200), each.config.maxDisplayTextCharacters))).toBe("x".repeat(200));
    expect(expectFailure(checkDisplayText("x".repeat(201), each.config.maxDisplayTextCharacters), "too_long").message).toBe(
      "The display text is longer than 200 characters.",
    );
    expect(messageAlertPayload("m1", "alerts", 1, "x".repeat(200), each.config.maxDisplayTextCharacters).text).toBe("x".repeat(200));

    const long = await checkPublishRequest(publishRequest({ display_text: "x".repeat(150) }), claims(), each.devices, groups, limits);
    expect(value(long).displayText).toBe("x".repeat(150));

    // With the limit of the specification the same text is refused, and a payload takes the generic text.
    expectFailure(await checkPublishRequest(publishRequest({ display_text: "x".repeat(150) }), claims(), each.devices, groups), "bad_request");
    expect(checkDisplayText("x".repeat(150)).ok).toBe(false);
    expect(messageAlertPayload("m1", "alerts", 1, "x".repeat(150)).text).toBe("You have a new message.");
  });

  test("Messaging 4.11: the limit of an idempotency key changes the key that is refused", async () => {
    const each = await openGateway({ MAX_IDEMPOTENCY_KEY_CHARACTERS: "200" });
    const limits = {
      maxDisplayTextCharacters: each.config.maxDisplayTextCharacters,
      maxIdempotencyKeyCharacters: each.config.maxIdempotencyKeyCharacters,
      idempotencyKeyLifetimeSeconds: each.config.idempotencyKeyLifetimeSeconds,
      messageDefaultTtlSeconds: each.config.messageDefaultTtlSeconds,
    };
    const groups = openGroupStore(each.records);
    const request = new Request(MESSAGES_URL, {
      method: "POST",
      body: JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: "aGk", idempotency_key: "k".repeat(150) }),
    });

    expect(value(await checkPublishRequest(request, claims(), each.devices, groups, limits)).idempotencyKey).toBe("k".repeat(150));

    // With the limit of the specification the same key is refused.
    expectFailure(await checkPublishRequest(request, claims(), each.devices, groups), "bad_request");
  });

  test("PSH-27: the delays of the retries change the requests of a push notification", async () => {
    const each = await openGateway({ PUSH_RETRY_DELAYS_SECONDS: "2,4" });
    expect(createRetryPlan(each.config.pushRetryDelaysSeconds)).toEqual({ delays: [2, 4], attempt: 0 });

    const attempts = async (delays: readonly number[]): Promise<{ requests: number; waits: number[] }> => {
      let requests = 0;
      const waits: number[] = [];
      const sender: PushSender = {
        async send(): Promise<Outcome<PushResult>> {
          requests += 1;
          return success({ result: "unknown", reason: null, status: null, retryAfter: null });
        },
      };
      const retrying = withRetries(sender, async (seconds) => void waits.push(seconds), { devices: each.devices, records: each.records }, delays);
      const outcome = await retrying.send(webpushDevice(await subscription()), messageAlertPayload("m1", "alerts", 1, "hello"), {
        ttlSeconds: 3600,
        urgency: "high",
        topic: "alerts",
      });
      expect(outcome).toEqual(success({ result: "unknown", reason: null, status: null, retryAfter: null }));
      return { requests, waits };
    };

    expect(await attempts(each.config.pushRetryDelaysSeconds)).toEqual({ requests: 3, waits: [2, 4] });
    expect(await attempts(gateway.config.pushRetryDelaysSeconds)).toEqual({ requests: 6, waits: [1, 2, 4, 8, 16] });
  });

  test("PSH-42: the limit of a payload changes the payload that is refused", async () => {
    const each = await openGateway({ WEBPUSH_MAX_PAYLOAD_BYTES: "100" });
    const receiver = await subscription();
    const small = messageAlertPayload("m1", "alerts", 1, "hello");
    const large = messageAlertPayload("m1", "alerts", 1, "x".repeat(200), 200);

    expect((await encryptPayload(small, receiver, each.config.webpushMaxPayloadBytes)).ok).toBe(true);
    expect(await encryptPayload(large, receiver, each.config.webpushMaxPayloadBytes)).toEqual(
      failure("too_large", "The payload is larger than 100 bytes."),
    );

    // With the limit of the specification the same payload is encrypted.
    expect((await encryptPayload(large, receiver, gateway.config.webpushMaxPayloadBytes)).ok).toBe(true);
  });

  test("PSH-45 and RFC 8292: the adapter reads the inactivity and the lifetime of the VAPID header", async () => {
    const each = await openGateway({ WEBPUSH_INACTIVITY_SECONDS: "1", VAPID_LIFETIME_SECONDS: "3600" });
    const receiver = await subscription();
    const device = webpushDevice(receiver);
    const payload = messageAlertPayload("m1", "alerts", 1, "hello");

    // A provider that answers: the VAPID header is valid for the seconds of the setting.
    let authorization: string | null = null;
    const answering = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      authorization = new Headers(init?.headers).get("authorization");
      return Promise.resolve(new Response(null, { status: 201 }));
    }) as unknown as typeof fetch;
    const sent = await createWebPushAdapter(each.config, answering, clock, publicLookup).send(device, payload, alertOptions);
    expect(sent).toEqual(success({ result: "sent", reason: null, status: 201, retryAfter: null }));
    const token = /^vapid t=([^,]+),/.exec(authorization ?? "")?.[1] ?? "";
    const claimsOfHeader = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp: number };
    expect(claimsOfHeader.exp).toBe(NOW + 3600);

    // A provider that sends no answer: the request ends after the seconds of the setting.
    const hanging = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("The request was aborted.")));
      })) as unknown as typeof fetch;
    const started = Date.now();
    const unknown = await createWebPushAdapter(each.config, hanging, clock, publicLookup).send(device, payload, alertOptions);
    expect(unknown).toEqual(success({ result: "unknown", reason: null, status: null, retryAfter: null }));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("SES-16: the interval of the keys of the issuer changes the time at which they are read again", async () => {
    const each = await openGateway({ ISSUER_KEYS_REFRESH_INTERVAL_SECONDS: "60" });
    let reads = 0;
    const counted = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      reads += 1;
      return fetch(input, init);
    }) as typeof fetch;
    const readiness = { alive: true, ready: false, issuerReadable: false };
    const client = createIssuerKeys(issuer.url, counted, clock, readiness, each.config.issuerKeysRefreshIntervalSeconds);
    expect((await client.refresh()).ok).toBe(true);
    const afterRefresh = reads;
    expect(afterRefresh).toBeGreaterThan(0);

    clock.advance(59);
    await client.sweep();
    expect(reads).toBe(afterRefresh);

    clock.advance(1);
    await client.sweep();
    expect(reads).toBeGreaterThan(afterRefresh);

    // With the interval of the specification the keys are not read again after a minute.
    let standardReads = 0;
    const standardCounted = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      standardReads += 1;
      return fetch(input, init);
    }) as typeof fetch;
    const standard = createIssuerKeys(issuer.url, standardCounted, clock, readiness, gateway.config.issuerKeysRefreshIntervalSeconds);
    expect((await standard.refresh()).ok).toBe(true);
    const standardAfterRefresh = standardReads;
    clock.advance(60);
    await standard.sweep();
    expect(standardReads).toBe(standardAfterRefresh);
  });
});
