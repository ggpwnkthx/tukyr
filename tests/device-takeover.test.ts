/**
 * The takeover of a device identifier that another account holds (PSH-33, PSH-34).
 *
 * A browser keeps its device identifier in local storage, so a second person
 * who signs in on the same phone registers the identifier of the device of the
 * first account. The two registration routes, `POST /v1/devices` and
 * `POST /v1/webapp/registration`, treat such an identifier in the same way:
 * a registration that carries the token of the holder takes the device over,
 * and every other registration of a held identifier is refused with status 409
 * and writes nothing.
 *
 * The gateway of a test holds both routes over one store of the devices, with
 * the real checks of the connection token and of the proof of possession, the
 * real sign-in sessions and the registry of the sessions. The lookup that
 * resolves the host of the endpoint gives the addresses that the test chooses,
 * so that no test needs a name server.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { registerDevice } from "../src/push/devices.ts";
import type { DnsLookup } from "../src/push/endpoint.ts";
import { subscriptionToken, type WebPushSubscription } from "../src/push/subscription.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import type { Session } from "../src/session/handshake.ts";
import { createSessionRegistry, type SessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { webappRegistration } from "../src/webapp/registration.ts";
import { openSigninSessions, type SigninSessions } from "../src/webapp/signin.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const DEVICE_URL = `${ORIGIN}/v1/devices`;
const WEBAPP_URL = `${ORIGIN}/v1/webapp/registration`;

/** The host of the endpoint of the tests, a host of the allowlist of the test environment. */
const HOST = "push.test";

/** A public address of the documentation range of RFC 5737, which the tests resolve the host to. */
const PUBLIC_ADDRESS = "203.0.113.5";

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The routes that register a device. */
const ROUTES = ["devices", "webapp"] as const;
type Route = (typeof ROUTES)[number];

/** The time after which the gate of the tests opens, whatever the number of requests that reached it. */
const GATE_TIMEOUT_MS = 200;

/** A gate that lets a request pass when two requests have reached it, or when its time is over. */
interface Gate {
  pass(): Promise<void>;
}

/**
 * Creates a gate for the listing of the device records.
 *
 * Two registrations that take no turn of their identifier both list the
 * device records before either one writes a record, so a gate that opens
 * when the second listing arrives lets both see the same list. A gate that
 * never opened would hold up a gateway whose routes take turns, so the gate
 * opens after its time as well.
 */
function createGate(): Gate {
  const { promise, resolve } = Promise.withResolvers<void>();
  let arrived = 0;
  return {
    async pass(): Promise<void> {
      arrived += 1;
      if (arrived >= 2) resolve();
      await Promise.race([promise, Bun.sleep(GATE_TIMEOUT_MS)]);
    },
  };
}

/** A record store whose listing of the device records waits for a gate, and that keeps every other call. */
function gatedRecords(records: RecordStore, gate: Gate): RecordStore {
  return {
    read: (kind, id) => records.read(kind, id),
    write: (kind, id, value) => records.write(kind, id, value),
    remove: (kind, id) => records.remove(kind, id),
    async list(kind: string): Promise<Outcome<string[]>> {
      if (kind === "device") await gate.pass();
      return records.list(kind);
    },
  };
}

/** The refusal of a device identifier that belongs to another account. */
const REFUSED = {
  type: "about:blank",
  title: "Conflict",
  status: 409,
  detail: "The device identifier belongs to another account.",
};

/** A valid web push subscription: an `https` endpoint on a host of the allowlist and valid keys. */
function subscription(endpoint: string): WebPushSubscription {
  return { endpoint, expirationTime: null, keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET } };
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

/** A member of the tests: its signature key and its connection token. */
interface Member {
  key: MemberKey;
  token: string;
}

/** A session of the tests, which records the codes with which it closes. */
interface TestSession extends Session {
  codes: number[];
}

/** A gateway with both registration routes, the registry of the sessions and its stores. */
interface Gateway {
  router: Router;
  sessions: SigninSessions;
  devices: DeviceStore;
  records: RecordStore;
  registry: SessionRegistry;
}

/** The lookup of the tests: it gives the addresses that the test chooses, and no test needs a name server. */
const lookup: DnsLookup = async (host) =>
  host === HOST ? success([PUBLIC_ADDRESS]) : failure("not_found", "The host of the endpoint cannot be resolved.");

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let members: Map<string, Member>;
let directories: string[];

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  config = value(loadConfig(environment.env));
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);

  members = new Map();
  for (const account of ["a1", "a2"]) {
    const key = await createMemberKey();
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    members.set(account, { key, token });
  }
  directories = [];
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/**
 * A gateway over a new data directory, with both registration routes and the
 * registry of the sessions.
 *
 * A test that passes a gate gets routes whose listing of the device records
 * waits for that gate.
 */
async function createGateway(gate?: Gate): Promise<Gateway> {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-device-takeover-"));
  directories.push(directory);
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const opened = value(await openRecordStore(directory, dataKey));
  const devices = value(await openDeviceStore(opened, dataKey));
  const records = gate === undefined ? opened : gatedRecords(opened, gate);

  const sessions = openSigninSessions(clock);
  sessions.add({ id: "session-of-a1", account: "a1", token: "connection-token-of-a1", expiresAt: NOW + 3600 });
  sessions.add({ id: "session-of-a2", account: "a2", token: "connection-token-of-a2", expiresAt: NOW + 3600 });

  const registry = createSessionRegistry();
  const router = createRouter();
  const check = createTokenCheck(config, keys, clock);
  registerDevice(router, devices, check, createProofCheck(check, clock), config, records, undefined, registry);
  webappRegistration(router, sessions, devices, config, records, lookup, registry);
  return { router, sessions, devices, records: opened, registry };
}

/** The connection token of a member of the tests. */
function tokenOf(account: string): string {
  const member = members.get(account);
  if (member === undefined) throw new Error(`The test has no member of the account ${account}.`);
  return member.token;
}

/**
 * Registers a device through `POST /v1/devices`, with the connection token of
 * the account and a valid proof of possession.
 *
 * A client device of the platform `webpush` sends its subscription as the
 * token and one key package. A tokenless device of the platform `none` sends
 * no token, whatever the subscription is.
 */
async function registerDeviceRoute(
  gateway: Gateway,
  account: string,
  deviceId: string,
  deviceSubscription: WebPushSubscription | null,
): Promise<Response> {
  const member = members.get(account);
  if (member === undefined) throw new Error(`The test has no member of the account ${account}.`);
  const body =
    deviceSubscription === null
      ? { device_id: deviceId, platform: "none" }
      : {
          device_id: deviceId,
          platform: "webpush",
          token: JSON.stringify({ endpoint: deviceSubscription.endpoint, keys: deviceSubscription.keys }),
          key_packages: ["key-package-1"],
        };
  const proof = await member.key.proof({ method: "POST", url: DEVICE_URL, token: member.token }, clock);
  return gateway.router.handle(
    new Request(DEVICE_URL, {
      method: "POST",
      headers: { authorization: `DPoP ${member.token}`, dpop: proof, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/**
 * Registers a notifier through `POST /v1/webapp/registration`, with the cookie
 * of the sign-in session of the account and the origin of the gateway.
 */
function registerWebAppRoute(
  gateway: Gateway,
  account: string,
  deviceId: string,
  deviceSubscription: WebPushSubscription,
): Promise<Response> {
  return gateway.router.handle(
    new Request(WEBAPP_URL, {
      method: "POST",
      headers: {
        cookie: `__Host-session=session-of-${account}`,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ device_id: deviceId, platform: "webpush", token: deviceSubscription }),
    }),
  );
}

/** Registers a device through one of the two registration routes. */
function register(
  gateway: Gateway,
  route: Route,
  account: string,
  deviceId: string,
  deviceSubscription: WebPushSubscription | null,
): Promise<Response> {
  if (route === "devices") return registerDeviceRoute(gateway, account, deviceId, deviceSubscription);
  if (deviceSubscription === null) throw new Error("The web app registers no tokenless device.");
  return registerWebAppRoute(gateway, account, deviceId, deviceSubscription);
}

/** The record of a device of an account. */
async function device(gateway: Gateway, account: string, deviceId: string): Promise<DeviceRecord> {
  return value(await gateway.devices.read(`${account}/${deviceId}`));
}

/** The keys of the records of every device of the gateway. */
async function deviceKeys(gateway: Gateway): Promise<string[]> {
  return value(await gateway.records.list("device"));
}

/** The keys of the records of the pending events of the gateway. */
async function pendingEvents(gateway: Gateway): Promise<string[]> {
  return value(await gateway.records.list("pending-event"));
}

/** Writes two pending events of a device and one pending event of another device of the same account. */
async function writePendingEvents(gateway: Gateway, account: string, deviceId: string): Promise<void> {
  const written = await Promise.all([
    gateway.records.write("pending-event", `${account}/${deviceId}/g1/1`, pendingEvent(account, deviceId, 1)),
    gateway.records.write("pending-event", `${account}/${deviceId}/g1/2`, pendingEvent(account, deviceId, 2)),
    gateway.records.write("pending-event", `${account}/d9/g1/1`, pendingEvent(account, "d9", 1)),
  ]);
  for (const outcome of written) expect(outcome.ok).toBe(true);
}

/** Opens a session of a device of an account in the registry of the gateway. */
function openSession(gateway: Gateway, account: string, deviceId: string): TestSession {
  const codes: number[] = [];
  const session: TestSession = {
    id: `session-${account}-${deviceId}`,
    state: "open",
    account,
    member: deviceId,
    codes,
    send(): void {},
    close(code: number): void {
      codes.push(code);
      session.state = "closed";
    },
  };
  gateway.registry.add(session);
  return session;
}

test("PSH-34: the same subscription under a second account takes the device over", async () => {
  const s1 = subscription(`https://${HOST}/s1`);
  const token = subscriptionToken(s1);

  // The account `a1` holds the identifier `d1` with the subscription `s1` through one route, and the
  // account `a2` registers `d1` with `s1` through the same route or through the other one.
  for (const holderRoute of ROUTES) {
    for (const takerRoute of ROUTES) {
      const gateway = await createGateway();
      expect((await register(gateway, holderRoute, "a1", "d1", s1)).status).toBe(201);
      await writePendingEvents(gateway, "a1", "d1");
      const closed = openSession(gateway, "a1", "d1");
      const kept = openSession(gateway, "a1", "d9");

      const taken = await register(gateway, takerRoute, "a2", "d1", s1);
      expect(taken.status).toBe(201);
      expect(await taken.json()).toEqual({
        status: 201,
        kind: takerRoute === "devices" ? "client" : "notifier",
        device_id: "d1",
      });

      // The record of `a1` and its pending events are gone, and the device belongs to `a2`.
      expect((await gateway.devices.read("a1/d1")).ok).toBe(false);
      expect(await deviceKeys(gateway)).toEqual(["a2/d1"]);
      const record = await device(gateway, "a2", "d1");
      expect(record.account).toBe("a2");
      expect(record.token).toBe(token);
      expect(await pendingEvents(gateway)).toEqual(["a1/d9/g1/1"]);

      // The session of the device that the takeover removed is closed with code 4403, and the session of another device stays open.
      expect(closed.state).toBe("closed");
      expect(closed.codes).toEqual([4403]);
      expect(gateway.registry.ofDevice("a1", "d1")).toEqual([]);
      expect(kept.state).toBe("open");
      expect(kept.codes).toEqual([]);
      expect(gateway.registry.ofDevice("a1", "d9")).toEqual([kept]);
    }
  }
});

test("PSH-33: another subscription under a second account is still refused", async () => {
  const s1 = subscription(`https://${HOST}/s1`);
  const s2 = subscription(`https://${HOST}/s2`);

  for (const route of ROUTES) {
    const gateway = await createGateway();
    expect((await register(gateway, route, "a1", "d1", s1)).status).toBe(201);
    const before = await device(gateway, "a1", "d1");
    await writePendingEvents(gateway, "a1", "d1");
    const session = openSession(gateway, "a1", "d1");

    // The account `a2` cannot register the identifier of the device of `a1` with another subscription.
    const refused = await register(gateway, route, "a2", "d1", s2);
    expect(refused.status).toBe(409);
    expect(refused.headers.get("content-type")).toBe("application/problem+json");
    expect(await refused.json()).toEqual(REFUSED);

    // The refusal wrote nothing: the record of `a1` is the record of its first registration, its
    // pending events are kept, its session stays open, and the account `a2` has no record of `d1`.
    expect(await device(gateway, "a1", "d1")).toEqual(before);
    expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
    expect((await gateway.devices.read("a2/d1")).ok).toBe(false);
    expect(await pendingEvents(gateway)).toEqual(["a1/d1/g1/1", "a1/d1/g1/2", "a1/d9/g1/1"]);
    expect(session.state).toBe("open");
    expect(session.codes).toEqual([]);

    // The account `a1` keeps replacing its own device.
    const again = await register(gateway, route, "a1", "d1", s2);
    expect(again.status).toBe(200);
    expect((await device(gateway, "a1", "d1")).token).toBe(subscriptionToken(s2));
    expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
  }

  // A registration without a token never takes a device over, whatever token the holder has.
  const gateway = await createGateway();
  expect((await registerDeviceRoute(gateway, "a1", "d1", s1)).status).toBe(201);
  const before = await device(gateway, "a1", "d1");
  const refused = await registerDeviceRoute(gateway, "a2", "d1", null);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual(REFUSED);
  expect(await device(gateway, "a1", "d1")).toEqual(before);
  expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
});

test("PSH-33: the two routes take turns for one identifier", async () => {
  const s1 = subscription(`https://${HOST}/s1`);
  const s2 = subscription(`https://${HOST}/s2`);
  // The listing of the device records of both routes waits for the gate, so that both registrations
  // read the list of the device records at the same moment: without a turn that both routes share,
  // both would read an empty list and both would write a record.
  const gateway = await createGateway(createGate());

  // The registration of `a1` at `/v1/devices` and the registration of `a2` at `/v1/webapp/registration`
  // reach the gateway at the same moment, with different subscriptions: one creates the device and
  // the other is refused.
  const answers = await Promise.all([
    registerDeviceRoute(gateway, "a1", "d1", s1),
    registerWebAppRoute(gateway, "a2", "d1", s2),
  ]);
  expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);

  const [first, second] = answers;
  if (first === undefined || second === undefined) throw new Error("The gateway gave no answer.");
  const winner = first.status === 201 ? "a1" : "a2";
  const loser = first.status === 201 ? "a2" : "a1";
  const refused = first.status === 409 ? first : second;
  expect(await refused.json()).toEqual(REFUSED);

  // The identifier names one device: the record of the winner, and no record of the loser.
  expect(await deviceKeys(gateway)).toEqual([`${winner}/d1`]);
  expect((await device(gateway, winner, "d1")).account).toBe(winner);
  expect((await gateway.devices.read(`${loser}/d1`)).ok).toBe(false);
});

test("the web app does not replace a client device", async () => {
  const s1 = subscription(`https://${HOST}/s1`);
  const s2 = subscription(`https://${HOST}/s2`);
  const gateway = await createGateway();

  // The account `a1` holds the client device `d1` with its key packages.
  const client = await registerDeviceRoute(gateway, "a1", "d1", s1);
  expect(client.status).toBe(201);
  expect(await client.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });
  const before = await device(gateway, "a1", "d1");
  expect(before.keyPackages).toEqual(["key-package-1"]);
  await writePendingEvents(gateway, "a1", "d1");
  const session = openSession(gateway, "a1", "d1");

  // The web app of the same account registers a notifier with the identifier of the client device.
  const refused = await registerWebAppRoute(gateway, "a1", "d1", s2);
  expect(refused.status).toBe(409);
  expect(refused.headers.get("content-type")).toBe("application/problem+json");
  expect(await refused.json()).toEqual({
    type: "about:blank",
    title: "Conflict",
    status: 409,
    detail: "The device identifier belongs to a client device.",
  });

  // The client device and its key packages are unchanged, and nothing was written.
  expect(await device(gateway, "a1", "d1")).toEqual(before);
  expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
  expect(await pendingEvents(gateway)).toEqual(["a1/d1/g1/1", "a1/d1/g1/2", "a1/d9/g1/1"]);
  expect(session.state).toBe("open");

  // A notifier of the same account is replaced as before.
  expect((await registerWebAppRoute(gateway, "a1", "n1", s1)).status).toBe(201);
  const again = await registerWebAppRoute(gateway, "a1", "n1", s2);
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ status: 200, kind: "notifier", device_id: "n1" });
  expect(await deviceKeys(gateway)).toEqual(["a1/d1", "a1/n1"]);
});
