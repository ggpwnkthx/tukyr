/**
 * The registration of a notifier for the web app (WEB-18, WEB-19, WEB-20).
 *
 * The gateway of a test holds the real router, the real sign-in sessions, the
 * real store of the devices and the real record store over a temporary
 * directory. The lookup that resolves the host of the endpoint is a lookup of
 * the tests, which gives the addresses that the test chooses, so that no test
 * needs a name server.
 *
 * The subscription of the tests is a valid web push subscription: an `https`
 * endpoint on the host `push.test` of the allowlist of the test environment, a
 * `p256dh` key of 65 bytes and an `auth` secret of 16 bytes. The notifier of
 * the tests is a device identifier, the platform `webpush` and that
 * subscription.
 */

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import type { DnsLookup } from "../src/push/endpoint.ts";
import { subscriptionToken, type WebPushSubscription } from "../src/push/subscription.ts";
import { failure, success, unknown, type Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { webappRegistration } from "../src/webapp/registration.ts";
import { openSigninSessions, type SigninSessions } from "../src/webapp/signin.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REGISTRATION_PATH = "/v1/webapp/registration";

/** The host of the endpoint of the tests. */
const HOST = "push.test";

/** A public address of the documentation range of RFC 5737, which the tests resolve the host to. */
const PUBLIC_ADDRESS = "203.0.113.5";

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The `p256dh` key of a valid web push subscription: the 65 byte public key of the test VAPID key pair. */
const P256DH_KEY = TEST_VAPID_PUBLIC_KEY;

/** The identifier of the session of the account `a1`. */
const SESSION_A1 = "session-of-a1";

/** The identifier of the session of the account `a2`. */
const SESSION_A2 = "session-of-a2";

/** The cookie of the session of the account `a1`. */
const COOKIE_A1 = `__Host-session=${SESSION_A1}`;

/** The cookie of the session of the account `a2`. */
const COOKIE_A2 = `__Host-session=${SESSION_A2}`;

/** The connection token of a session, which stays in the memory of the gateway. */
const CONNECTION_TOKEN = "connection-token-of-the-test";

/** The problem of a registration without a valid sign-in session. */
const UNAUTHORIZED = {
  type: "about:blank",
  title: "Unauthorized",
  status: 401,
  detail: "The sign-in session is absent or not valid.",
};

/** The problem of a registration whose origin is not the origin of the gateway. */
const FORBIDDEN = {
  type: "about:blank",
  title: "Forbidden",
  status: 403,
  detail: "The origin of the request is not the origin of the gateway.",
};

/** A valid web push subscription: an `https` endpoint on a host of the allowlist and valid keys. */
function validSubscription(endpoint: string = `https://${HOST}/e1`): WebPushSubscription {
  return { endpoint, expirationTime: null, keys: { p256dh: P256DH_KEY, auth: AUTH_SECRET } };
}

/**
 * A valid notifier as the page of the web app sends it: a device identifier,
 * the platform `webpush` and the subscription as the `token`.
 */
function notifier(deviceId: string, subscription: unknown = validSubscription(), platform: unknown = "webpush"): object {
  return { device_id: deviceId, platform, token: subscription };
}

/** The record of one pending event of a device. */
function pendingEvent(account: string, deviceId: string, number: number): string {
  return JSON.stringify({
    account,
    deviceId,
    groupId: "g1",
    number,
    messageId: `m${number}`,
    topic: "alerts",
    sequence: number,
    expiresAt: 0,
  });
}

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The name and the text of every file below a directory. */
function filesBelow(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...filesBelow(path));
    } else {
      files.push(`${path}\n${readFileSync(path, "utf8")}`);
    }
  }
  return files;
}

/** What a test tells about the request of a registration. */
interface RegistrationOptions {
  /** The cookie of the sign-in session, or `null` for a request without a cookie. The session of `a1` by default. */
  cookie?: string | null;
  /** The value of the header `Origin`, or `null` for a request without that header. The origin of the gateway by default. */
  origin?: string | null;
}

/** The request of a registration: the body is a JSON text, or the text itself when it is a string. */
function registrationRequest(body: unknown, options: RegistrationOptions = {}): Request {
  const headers = new Headers({ "content-type": "application/json" });
  const cookie = options.cookie === undefined ? COOKIE_A1 : options.cookie;
  if (cookie !== null) headers.set("cookie", cookie);
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  if (origin !== null) headers.set("origin", origin);
  return new Request(`${ORIGIN}${REGISTRATION_PATH}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** How a gateway of the tests calls `webappRegistration`. */
type Wiring =
  /** With the record store and with the lookup of the tests: the wiring of the gateway process. */
  | "full"
  /** Without a record store and with the lookup of the tests. */
  | "no-records"
  /** With the record store and without a lookup: the lookup is the resolver of the system. */
  | "no-lookup"
  /** With the four arguments of the card: without a record store and without a lookup. */
  | "four-arguments";

/** A gateway of the tests: its sign-in sessions, its router and its stores. */
interface Gateway {
  config: Config;
  router: Router;
  sessions: SigninSessions;
  devices: DeviceStore;
  records: RecordStore;
  /** The directory of the records of the gateway. */
  dir: string;
}

/** The time of the tests. */
let now: number;
/** The addresses that the lookup of the tests gives for the host `push.test`. */
let addresses: string[];
/** The hosts that the lookup of the tests was asked for. */
let asked: string[];
/** What the lookup of the tests answers. */
let lookupAnswer: "addresses" | "not_found" | "unknown";

/** The lookup of the tests: it gives the addresses that the test chooses, and no test needs a name server. */
const lookup: DnsLookup = async (host) => {
  asked.push(host);
  if (lookupAnswer === "not_found") return failure("not_found", "The host of the endpoint cannot be resolved.");
  if (lookupAnswer === "unknown") return unknown("The resolver does not answer.");
  if (host !== HOST) return failure("not_found", "The host of the endpoint cannot be resolved.");
  return success([...addresses]);
};

const environments: TestEnv[] = [];
const directories: string[] = [];

/**
 * Starts a gateway over a temporary directory.
 *
 * The sessions are the sessions of the accounts `a1` and `a2`, and both are
 * valid until an hour after `NOW`. `wiring` tells how the route of the
 * registration is added to the router.
 */
async function createGateway(wiring: Wiring = "full", overrides: Record<string, string | undefined> = {}): Promise<Gateway> {
  const environment = createTestEnv(overrides);
  environments.push(environment);
  const config = value(loadConfig(environment.env));

  const dir = mkdtempSync(join(tmpdir(), "tukyr-webapp-registration-"));
  directories.push(dir);
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = value(await openRecordStore(dir, dataKey));
  const devices = value(await openDeviceStore(records, dataKey));

  const clock: Clock = { now: () => now };
  const sessions = openSigninSessions(clock);
  sessions.add({ id: SESSION_A1, account: "a1", token: CONNECTION_TOKEN, expiresAt: NOW + 3600 });
  sessions.add({ id: SESSION_A2, account: "a2", token: CONNECTION_TOKEN, expiresAt: NOW + 3600 });

  const router = createRouter();
  if (wiring === "full") webappRegistration(router, sessions, devices, config, records, lookup);
  if (wiring === "no-records") webappRegistration(router, sessions, devices, config, undefined, lookup);
  if (wiring === "no-lookup") webappRegistration(router, sessions, devices, config, records);
  if (wiring === "four-arguments") webappRegistration(router, sessions, devices, config);

  return { config, router, sessions, devices, records, dir };
}

/** Registers a notifier and gives the answer of the gateway. */
async function register(gateway: Gateway, body: unknown, options: RegistrationOptions = {}): Promise<Response> {
  return gateway.router.handle(registrationRequest(body, options));
}

/** The device identifiers of the devices of an account. */
async function deviceIds(gateway: Gateway, account: string): Promise<string[]> {
  return value(await gateway.devices.list(account)).map((device) => device.deviceId);
}

/** The record of a notifier of an account, as the store of the devices keeps it. */
function notifierRecord(account: string, deviceId: string, token: string): DeviceRecord {
  return { account, deviceId, platform: "webpush", kind: "notifier", token, keyPackages: [] };
}

beforeEach(() => {
  now = NOW;
  addresses = [PUBLIC_ADDRESS];
  asked = [];
  lookupAnswer = "addresses";
});

afterEach(() => {
  mock.restore();
  for (const environment of environments.splice(0)) environment.cleanup();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test("WEB-18: a registration without a cookie gets 401", async () => {
  const gateway = await createGateway();
  const body = notifier("n1");

  // A registration without a cookie.
  const without = await register(gateway, body, { cookie: null });
  expect(without.status).toBe(401);
  expect(without.headers.get("content-type")).toBe("application/problem+json");
  expect(await without.json()).toEqual(UNAUTHORIZED);

  // A cookie of another name, an empty cookie and a cookie that names no session.
  for (const cookie of ["session=session-of-a1", "__Host-session=", "__Host-session=another-session", "theme=dark"]) {
    const refused = await register(gateway, body, { cookie });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual(UNAUTHORIZED);
  }

  // A refused registration resolves no host and stores no device.
  expect(asked).toEqual([]);
  expect(await deviceIds(gateway, "a1")).toEqual([]);
  expect(await deviceIds(gateway, "a2")).toEqual([]);
  expect(value(await gateway.records.list("device"))).toEqual([]);

  // The call with the four arguments of the card reads the session as well.
  const fourArguments = await createGateway("four-arguments");
  const bare = await register(fourArguments, body, { cookie: null });
  expect(bare.status).toBe(401);
  expect(await bare.json()).toEqual(UNAUTHORIZED);

  // A request with a session is no request without a session.
  const accepted = await register(gateway, body);
  expect(accepted.status).toBe(201);
  expect(await deviceIds(gateway, "a1")).toEqual(["n1"]);

  // Only `POST /v1/webapp/registration` registers a notifier.
  const get = await gateway.router.handle(new Request(`${ORIGIN}${REGISTRATION_PATH}`, { headers: { cookie: COOKIE_A1 } }));
  expect(get.status).toBe(405);
  const otherPath = await gateway.router.handle(
    new Request(`${ORIGIN}/v1/webapp/registrations`, {
      method: "POST",
      headers: { cookie: COOKIE_A1, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  expect(otherPath.status).toBe(404);

  // A session whose connection token has expired is no session.
  const later = await createGateway();
  now = NOW + 3600;
  const expired = await register(later, body);
  expect(expired.status).toBe(401);
  expect(await expired.json()).toEqual(UNAUTHORIZED);
  expect(later.sessions.size()).toBe(0);
  now = NOW;
  expect(await deviceIds(later, "a1")).toEqual([]);
});

test("WEB-19: an origin of another site is refused", async () => {
  const gateway = await createGateway();
  const body = notifier("n1");

  const other = await register(gateway, body, { origin: "https://other.test" });
  expect(other.status).toBe(403);
  expect(other.headers.get("content-type")).toBe("application/problem+json");
  expect(await other.json()).toEqual(FORBIDDEN);

  // Another scheme, another port, a host that ends with the host of the gateway, a path and the origin `null` are other origins.
  for (const origin of [
    "http://gateway.test",
    "https://gateway.test:8443",
    "https://gateway.test.other.test",
    "https://other.test/https://gateway.test",
    "https://gateway.test/",
    "null",
    "",
  ]) {
    const refused = await register(gateway, body, { origin });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual(FORBIDDEN);
  }

  // A refused registration reads no body, resolves no host and stores no device.
  expect(asked).toEqual([]);
  expect(await deviceIds(gateway, "a1")).toEqual([]);
  expect(await deviceIds(gateway, "a2")).toEqual([]);
  expect(value(await gateway.records.list("device"))).toEqual([]);

  // The origin of the gateway is accepted, and a request without the header is no request of another origin.
  expect((await register(gateway, notifier("n1"), { origin: ORIGIN })).status).toBe(201);
  expect((await register(gateway, notifier("n2"), { origin: null })).status).toBe(201);
  expect(await deviceIds(gateway, "a1")).toEqual(["n1", "n2"]);

  // A request of another origin without a session gets the answer of a request without a session.
  const withoutSession = await register(gateway, body, { origin: "https://other.test", cookie: null });
  expect(withoutSession.status).toBe(401);
  expect(await withoutSession.json()).toEqual(UNAUTHORIZED);
});

test("WEB-20: a valid registration stores a notifier", async () => {
  const gateway = await createGateway();
  const subscription = validSubscription();
  const token = subscriptionToken(subscription);

  // A new device identifier of the account of the session gives the status 201.
  const first = await register(gateway, notifier("n1", subscription));
  expect(first.status).toBe(201);
  expect(first.headers.get("content-type")).toBe("application/json");
  expect(await first.json()).toEqual({ status: 201, kind: "notifier", device_id: "n1" });

  // The gateway holds one notifier for the account `a1`: the platform `webpush`, the token of the subscription and no key package.
  expect(value(await gateway.devices.read("a1/n1"))).toEqual(notifierRecord("a1", "n1", token));
  expect(await deviceIds(gateway, "a1")).toEqual(["n1"]);
  expect(await deviceIds(gateway, "a2")).toEqual([]);
  expect(asked).toEqual([HOST]);

  // A second registration of the same device gives the status 200 and one device.
  const second = await register(gateway, notifier("n1", subscription));
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ status: 200, kind: "notifier", device_id: "n1" });
  expect(await deviceIds(gateway, "a1")).toEqual(["n1"]);

  // The token of the device is the `endpoint` and the `keys` of the subscription, whatever else the browser sends.
  const extra = { ...subscription, options: { userVisibleOnly: true } };
  expect((await register(gateway, notifier("n2", extra))).status).toBe(201);
  expect(value(await gateway.devices.read("a1/n2")).token).toBe(token);

  // A subscription with an expiration time keeps it.
  const expiring: WebPushSubscription = { endpoint: `https://${HOST}/e3`, expirationTime: 1_800_000_000_000, keys: subscription.keys };
  expect((await register(gateway, notifier("n3", expiring))).status).toBe(201);
  expect(value(await gateway.devices.read("a1/n3")).token).toBe(subscriptionToken(expiring));

  // A second registration replaces the subscription of the device: the browser can hold a new subscription at the next open.
  const renewed = validSubscription(`https://${HOST}/e4`);
  expect((await register(gateway, notifier("n1", renewed))).status).toBe(200);
  expect(value(await gateway.devices.read("a1/n1")).token).toBe(subscriptionToken(renewed));

  // The account of a notifier is the account of the session, whatever the body holds.
  const otherAccount = validSubscription(`https://${HOST}/other-account`);
  expect((await register(gateway, { ...notifier("n4", otherAccount), account: "a2", key_packages: ["key-package-1"] }, { cookie: COOKIE_A2 })).status).toBe(201);
  expect(value(await gateway.devices.read("a2/n4"))).toEqual(notifierRecord("a2", "n4", subscriptionToken(otherAccount)));
  expect((await gateway.devices.read("a1/n4")).ok).toBe(false);
  expect(await deviceIds(gateway, "a1")).toEqual(["n1", "n2", "n3"]);
  expect(await deviceIds(gateway, "a2")).toEqual(["n4"]);

  // The answer holds no connection token and no subscription.
  const answer = await register(gateway, notifier("n1", renewed));
  const text = `${answer.status}\n${JSON.stringify([...answer.headers])}\n${await answer.text()}`;
  expect(text).not.toContain(CONNECTION_TOKEN);
  expect(text).not.toContain("push.test");

  // The route writes no subscription to a log, and the data directory holds no subscription in clear text.
  const lines: string[] = [];
  const write = (line: unknown): void => {
    lines.push(String(line));
  };
  const log = spyOn(console, "log").mockImplementation(write);
  const info = spyOn(console, "info").mockImplementation(write);
  const warn = spyOn(console, "warn").mockImplementation(write);
  const error = spyOn(console, "error").mockImplementation(write);
  expect((await register(gateway, notifier("n5", subscription))).status).toBe(201);
  expect([log, info, warn, error].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0]);
  expect(lines).toEqual([]);
  mock.restore();
  const files = filesBelow(gateway.dir);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    expect(file).not.toContain("push.test");
    expect(file).not.toContain(AUTH_SECRET);
    expect(file).not.toContain(P256DH_KEY);
  }

  // A body that is no registration gets the status 400 and stores nothing.
  const invalidBodies: unknown[] = [
    "not json",
    "null",
    "[]",
    "5",
    {},
    { platform: "webpush", token: subscription },
    { device_id: "", platform: "webpush", token: subscription },
    { device_id: "a1/n5", platform: "webpush", token: subscription },
    { device_id: 5, platform: "webpush", token: subscription },
    { device_id: null, platform: "webpush", token: subscription },
    { device_id: "n6", token: subscription },
    { device_id: "n6", platform: "apns", token: subscription },
    { device_id: "n6", platform: "none", token: subscription },
    { device_id: "n6", platform: "WebPush", token: subscription },
    { device_id: "n6", platform: "webpush" },
    { device_id: "n6", platform: "webpush", token: null },
    { device_id: "n6", platform: "webpush", token: JSON.stringify(subscription) },
    { device_id: "n6", platform: "webpush", token: [subscription] },
    { device_id: "n6", platform: "webpush", token: { endpoint: subscription.endpoint } },
    { device_id: "n6", platform: "webpush", token: { endpoint: subscription.endpoint, keys: { p256dh: P256DH_KEY } } },
  ];
  for (const body of invalidBodies) {
    const refused = await register(gateway, body);
    expect(refused.status).toBe(400);
    expect(refused.headers.get("content-type")).toBe("application/problem+json");
  }

  // A subscription that fails a check gets the status 400, and its host is not resolved.
  const invalidSubscriptions: unknown[] = [
    { ...subscription, endpoint: "" },
    { ...subscription, endpoint: `http://${HOST}/e1` },
    { ...subscription, endpoint: "https://other.test/e1" },
    { ...subscription, endpoint: "https://192.0.2.1/e1" },
    { ...subscription, endpoint: "push.test/e1" },
    { ...subscription, keys: { p256dh: P256DH_KEY, auth: Buffer.alloc(15, 0x2a).toString("base64url") } },
    { ...subscription, keys: { p256dh: Buffer.alloc(64, 0x04).toString("base64url"), auth: AUTH_SECRET } },
    { ...subscription, keys: { p256dh: P256DH_KEY, auth: "secret with spaces" } },
  ];
  asked = [];
  for (const invalid of invalidSubscriptions) {
    const refused = await register(gateway, notifier("n6", invalid));
    expect(refused.status).toBe(400);
    expect((await refused.json() as { title: string }).title).toBe("Invalid subscription");
  }
  expect(asked).toEqual([]);

  // An endpoint whose host resolves to an address that is not public, to something that is no address or to no address gets the status 400.
  for (const address of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "169.254.1.1", "::1", "fe80::1", "::ffff:127.0.0.1"]) {
    addresses = [PUBLIC_ADDRESS, address];
    const refused = await register(gateway, notifier("n6", subscription));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      type: "about:blank",
      title: "Blocked endpoint",
      status: 400,
      detail: "The endpoint resolves to a private, loopback or link-local address.",
    });
  }
  addresses = ["push.test"];
  expect((await register(gateway, notifier("n6", subscription))).status).toBe(400);
  addresses = [];
  const noAddress = await register(gateway, notifier("n6", subscription));
  expect(noAddress.status).toBe(400);
  expect((await noAddress.json() as { title: string }).title).toBe("Blocked endpoint");
  addresses = [PUBLIC_ADDRESS];

  // A host that the lookup cannot resolve gets the status 400 as well, and the registration writes nothing.
  for (const answer of ["not_found", "unknown"] as const) {
    lookupAnswer = answer;
    const refused = await register(gateway, notifier("n6", subscription));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      type: "about:blank",
      title: "Unresolved endpoint",
      status: 400,
      detail: "The host of the endpoint of the subscription cannot be resolved.",
    });
  }
  lookupAnswer = "addresses";

  // Every refused registration stored nothing.
  expect((await gateway.devices.read("a1/n6")).ok).toBe(false);
  expect(await deviceIds(gateway, "a1")).toEqual(["n1", "n2", "n3", "n5"]);
  expect(await deviceIds(gateway, "a2")).toEqual(["n4"]);

  // A subscription that is the token of a device of another account removes that device and its pending events.
  const shared = validSubscription(`https://${HOST}/shared`);
  const sharedToken = subscriptionToken(shared);
  const other = await createGateway();
  expect((await other.devices.save(notifierRecord("a2", "n0", sharedToken))).ok).toBe(true);
  expect((await other.records.write("pending-event", "a2/n0/g1/1", pendingEvent("a2", "n0", 1))).ok).toBe(true);
  expect((await other.records.write("pending-event", "a2/n0/g1/2", pendingEvent("a2", "n0", 2))).ok).toBe(true);
  expect((await other.records.write("pending-event", "a2/n9/g1/1", pendingEvent("a2", "n9", 1))).ok).toBe(true);
  expect((await other.records.write("pending-event", "a1/n1/g1/1", pendingEvent("a1", "n1", 1))).ok).toBe(true);
  const taken = await register(other, notifier("n1", shared));
  expect(taken.status).toBe(201);
  expect(value(await other.devices.read("a1/n1")).token).toBe(sharedToken);
  expect(await deviceIds(other, "a2")).toEqual([]);
  expect(value(await other.records.list("pending-event"))).toEqual(["a1/n1/g1/1", "a2/n9/g1/1"]);

  // A device of the account itself that holds the subscription stays.
  expect((await register(other, notifier("n2", shared))).status).toBe(201);
  expect(await deviceIds(other, "a1")).toEqual(["n1", "n2"]);

  // A device identifier that another account holds is refused, and the device of the other account stays.
  const conflict = await createGateway();
  const own = validSubscription(`https://${HOST}/own`);
  expect((await conflict.devices.save(notifierRecord("a2", "n1", subscriptionToken(own)))).ok).toBe(true);
  expect((await conflict.records.write("pending-event", "a2/n1/g1/1", pendingEvent("a2", "n1", 1))).ok).toBe(true);
  const refused = await register(conflict, notifier("n1", shared));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({
    type: "about:blank",
    title: "Conflict",
    status: 409,
    detail: "The device identifier belongs to another account.",
  });
  expect(await deviceIds(conflict, "a1")).toEqual([]);
  expect(value(await conflict.devices.read("a2/n1")).token).toBe(subscriptionToken(own));
  expect(value(await conflict.records.list("pending-event"))).toEqual(["a2/n1/g1/1"]);

  // Two accounts that register one new identifier at the same moment: one registration creates the device and the other is refused.
  const raced = await createGateway();
  const answers = await Promise.all([
    register(raced, notifier("n9", shared), { cookie: COOKIE_A1 }),
    register(raced, notifier("n9", own), { cookie: COOKIE_A2 }),
  ]);
  expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
  expect(value(await raced.records.list("device"))).toHaveLength(1);

  // A caller without a record store registers nothing: it cannot refuse an identifier that another account holds,
  // and it cannot remove the pending events of a device of another account. The request without a session and the
  // request of another origin keep their answers.
  for (const wiring of ["no-records", "four-arguments"] as const) {
    const unavailable = await createGateway(wiring);
    expect((await unavailable.devices.save(notifierRecord("a2", "n1", sharedToken))).ok).toBe(true);
    asked = [];
    const answer = await register(unavailable, notifier("n1", shared));
    expect(answer.status).toBe(503);
    expect(answer.headers.get("content-type")).toBe("application/problem+json");
    expect(await answer.json()).toEqual({
      type: "about:blank",
      title: "Registration unavailable",
      status: 503,
      detail: "The gateway has no record store for the registration of the web app.",
    });
    expect((await register(unavailable, notifier("n2", own), { origin: "https://other.test" })).status).toBe(403);
    expect((await register(unavailable, notifier("n2", own), { cookie: null })).status).toBe(401);
    expect(asked).toEqual([]);
    expect(await deviceIds(unavailable, "a1")).toEqual([]);
    expect(await deviceIds(unavailable, "a2")).toEqual(["n1"]);
    expect(value(await unavailable.records.list("pending-event"))).toEqual([]);
  }

  // A caller without a lookup resolves the host with the resolver of the system: the check of the addresses runs,
  // and a host of the local machine is no destination for a push notification.
  const system = await createGateway("no-lookup", { WEBPUSH_ENDPOINT_ALLOWLIST: "localhost" });
  const local = await register(system, notifier("n1", validSubscription("https://localhost/e1")));
  expect(local.status).toBe(400);
  expect(await deviceIds(system, "a1")).toEqual([]);
});
