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
import {
  checkSubscription,
  matchDeviceBySubscription,
  parseSubscription,
  subscriptionToken,
  type WebPushSubscription,
} from "../src/push/subscription.ts";
import type { Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The `p256dh` key of a valid web push subscription: the 65 byte public key of the test VAPID key pair. */
const P256DH_KEY = TEST_VAPID_PUBLIC_KEY;

/** A valid web push subscription: an `https` endpoint on a host of the allowlist and valid keys. */
function validSubscription(endpoint: string): WebPushSubscription {
  return { endpoint, expirationTime: null, keys: { p256dh: P256DH_KEY, auth: AUTH_SECRET } };
}

/** The JSON text that a browser sends for a subscription. */
function browserText(subscription: unknown): string {
  return JSON.stringify(subscription);
}

/** A valid client device: the platform `webpush`, a subscription and one key package. */
function clientDevice(deviceId: string, subscription: unknown): Record<string, unknown> {
  return {
    device_id: deviceId,
    platform: "webpush",
    token: browserText(subscription),
    key_packages: ["key-package-1"],
  };
}

/** A valid notifier: the platform `webpush` and a subscription, and no key package. */
function notifierDevice(deviceId: string, subscription: unknown): Record<string, unknown> {
  return { device_id: deviceId, platform: "webpush", token: browserText(subscription) };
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

/** The signature key of a member: an Ed25519 key pair that the test generates. */
interface MemberKey {
  /** The thumbprint of the public key, which the `cnf` claim of a connection token names. */
  thumbprint: string;
  /** Signs a proof of possession with the key. */
  sign(claims: Record<string, unknown>): Promise<string>;
}

async function memberKey(): Promise<MemberKey> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof exported.x !== "string") throw new Error("The public key of the test has no member `x`.");
  const jwk = { kty: "OKP", crv: "Ed25519", x: exported.x } as const;
  // The thumbprint of RFC 7638: the required members in lexicographic order, without whitespace.
  const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${jwk.x}"}`;
  const thumbprint = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));

  return {
    thumbprint,
    async sign(claims: Record<string, unknown>): Promise<string> {
      const signingInput = `${encode({ typ: "dpop+jwt", alg: "EdDSA", jwk })}.${encode(claims)}`;
      const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(signingInput));
      return `${signingInput}.${base64url(signature)}`;
    },
  };
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function base64url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of the SHA-256 hash of a connection token: the `ath` claim of a proof. */
async function hash(value: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** A gateway whose only route is the registration of a device. */
interface Gateway {
  router: Router;
  devices: DeviceStore;
  records: RecordStore;
}

/** A member of the tests: its signature key and its connection token. */
interface Member {
  key: MemberKey;
  token: string;
}

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let members: Map<string, Member>;
let proofs: number;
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
    const key = await memberKey();
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    members.set(account, { key, token });
  }
  proofs = 0;
  directories = [];
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/**
 * A gateway over a new data directory, with the real checks of the token and
 * of the proof. The allowlist of the configuration is the allowlist of the
 * tests unless the argument names another one.
 */
async function createGateway(allowlist?: string): Promise<Gateway> {
  const gatewayConfig =
    allowlist === undefined
      ? config
      : value(loadConfig({ ...environment.env, WEBPUSH_ENDPOINT_ALLOWLIST: allowlist }));
  const directory = mkdtempSync(join(tmpdir(), "tukyr-subscription-"));
  directories.push(directory);
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = value(await openRecordStore(directory, dataKey));
  const devices = value(await openDeviceStore(records, dataKey));
  const router = createRouter();
  const check = createTokenCheck(gatewayConfig, keys, clock);
  registerDevice(router, devices, check, createProofCheck(check, clock), gatewayConfig, records);
  return { router, devices, records };
}

/** A registration with the connection token of the account and a valid proof of possession. */
async function registrationRequest(account: string, body: unknown): Promise<Request> {
  const member = members.get(account);
  if (member === undefined) throw new Error(`The test has no member of the account ${account}.`);
  proofs += 1;
  const proof = await member.key.sign({
    htm: "POST",
    htu: REGISTRATION_URL,
    iat: clock.now(),
    jti: `proof-${proofs}`,
    ath: await hash(member.token),
  });
  return new Request(REGISTRATION_URL, {
    method: "POST",
    headers: { authorization: `DPoP ${member.token}`, dpop: proof, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Registers a device for an account and gives the answer of the gateway. */
async function register(gateway: Gateway, account: string, body: unknown): Promise<Response> {
  return gateway.router.handle(await registrationRequest(account, body));
}

/** The record of a device of an account. */
async function device(gateway: Gateway, account: string, deviceId: string): Promise<DeviceRecord> {
  return value(await gateway.devices.read(`${account}/${deviceId}`));
}

/** The device identifiers of the devices of an account. */
async function deviceIds(gateway: Gateway, account: string): Promise<string[]> {
  return value(await gateway.devices.list(account)).map((entry) => entry.deviceId);
}

/** The JSON object of a stored device token. */
function tokenJson(token: string | null): Record<string, unknown> {
  if (token === null) throw new Error("The device holds no token.");
  const parsed: unknown = JSON.parse(token);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The device token is not a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

test("PSH-30: the token holds the endpoint and the keys", async () => {
  const gateway = await createGateway();
  const subscription = validSubscription("https://push.test/e1");

  const answer = await register(gateway, "a1", clientDevice("d1", subscription));
  expect(answer.status).toBe(201);

  const record = await device(gateway, "a1", "d1");
  expect(record.platform).toBe("webpush");
  expect(record.token).toBe(subscriptionToken(subscription));
  const token = tokenJson(record.token);
  expect(token.endpoint).toBe("https://push.test/e1");
  expect(token.keys).toEqual({ p256dh: P256DH_KEY, auth: AUTH_SECRET });
  // The token holds the endpoint and the keys only.
  expect(Object.keys(token).sort()).toEqual(["endpoint", "keys"]);

  // The token is the JSON text that `subscriptionToken` gives for the subscription.
  expect(record.token).toBe('{"endpoint":"https://push.test/e1","keys":{"p256dh":"' + P256DH_KEY + '","auth":"' + AUTH_SECRET + '"}}');
});

test("PSH-31: an invalid subscription gets 400", async () => {
  const gateway = await createGateway();
  const detail = "The subscription has no endpoint, no valid key or no valid secret.";

  // A subscription without an endpoint.
  const withoutEndpoint = await register(gateway, "a1", clientDevice("d1", { keys: { p256dh: P256DH_KEY, auth: AUTH_SECRET } }));
  expect(withoutEndpoint.status).toBe(400);
  expect(withoutEndpoint.headers.get("content-type")).toBe("application/problem+json");
  expect(await withoutEndpoint.json()).toEqual({
    type: "about:blank",
    title: "Invalid subscription",
    status: 400,
    detail,
  });

  // A `p256dh` key of 64 bytes.
  const shortKey = await register(
    gateway,
    "a1",
    clientDevice("d1", { endpoint: "https://push.test/e1", keys: { p256dh: Buffer.alloc(64, 0x04).toString("base64url"), auth: AUTH_SECRET } }),
  );
  expect(shortKey.status).toBe(400);
  expect((await shortKey.json() as { detail: string }).detail).toBe(detail);

  // An `auth` secret of 15 bytes.
  const shortSecret = await register(
    gateway,
    "a1",
    clientDevice("d1", { endpoint: "https://push.test/e1", keys: { p256dh: P256DH_KEY, auth: Buffer.alloc(15, 0x2a).toString("base64url") } }),
  );
  expect(shortSecret.status).toBe(400);
  expect((await shortSecret.json() as { detail: string }).detail).toBe(detail);

  // No device was written, and the checks of the module refuse each subscription.
  expect(await deviceIds(gateway, "a1")).toEqual([]);
  for (const text of ["", "[]", "null", '"https://push.test/e1"']) {
    const parsed = parseSubscription(text);
    expect(parsed.ok).toBe(false);
    if (parsed.kind !== "failure") throw new Error("The result is not a failure.");
    expect(parsed.reason).toBe("invalid");
    expect(parsed.message).toBe("The subscription is not a JSON object.");
  }
  const parsed = value(parseSubscription(browserText(validSubscription("https://push.test/e1"))));
  expect(parsed).toEqual(validSubscription("https://push.test/e1"));
  expect(checkSubscription(parsed, config.webpushEndpointAllowlist).ok).toBe(true);
  // An `auth` secret of 16 bytes is valid, and one of 32 bytes is valid as well.
  const allowlist = config.webpushEndpointAllowlist;
  expect(checkSubscription({ ...parsed, keys: { p256dh: P256DH_KEY, auth: Buffer.alloc(32, 0x2a).toString("base64url") } }, allowlist).ok).toBe(true);
  expect(checkSubscription({ ...parsed, keys: { p256dh: P256DH_KEY, auth: Buffer.alloc(15, 0x2a).toString("base64url") } }, allowlist).ok).toBe(false);
  expect(checkSubscription({ ...parsed, keys: { p256dh: Buffer.alloc(64, 0x04).toString("base64url"), auth: AUTH_SECRET } }, allowlist).ok).toBe(false);
  expect(checkSubscription({ ...parsed, endpoint: "" }, allowlist).ok).toBe(false);
});

test("PSH-32: a subscription with an expiration time is accepted", async () => {
  const gateway = await createGateway();
  const subscription: WebPushSubscription = { ...validSubscription("https://push.test/e1"), expirationTime: 1_800_000_000_000 };

  const answer = await register(gateway, "a1", clientDevice("d1", subscription));
  expect(answer.status).toBe(201);

  const token = tokenJson((await device(gateway, "a1", "d1")).token);
  expect(token.expirationTime).toBe(1_800_000_000_000);
  expect(token.endpoint).toBe("https://push.test/e1");
  expect(token.keys).toEqual({ p256dh: P256DH_KEY, auth: AUTH_SECRET });
  expect(Object.keys(token).sort()).toEqual(["endpoint", "expirationTime", "keys"]);

  // A subscription that the browser sends without an expiration time keeps no such key.
  const withoutTime = await register(gateway, "a1", clientDevice("d2", { endpoint: "https://push.test/e2", keys: { p256dh: P256DH_KEY, auth: AUTH_SECRET } }));
  expect(withoutTime.status).toBe(201);
  expect(Object.keys(tokenJson((await device(gateway, "a1", "d2")).token)).sort()).toEqual(["endpoint", "keys"]);

  // A field besides the endpoint, the keys and the expiration time is not stored.
  const extra = await register(gateway, "a1", clientDevice("d3", { endpoint: "https://push.test/e3", keys: { p256dh: P256DH_KEY, auth: AUTH_SECRET }, options: { userVisibleOnly: true } }));
  expect(extra.status).toBe(201);
  expect(Object.keys(tokenJson((await device(gateway, "a1", "d3")).token)).sort()).toEqual(["endpoint", "keys"]);
});

test("PSH-33: a registration matches the device identifier", async () => {
  const gateway = await createGateway();

  const first = await register(gateway, "a1", clientDevice("d1", validSubscription("https://push.test/e1")));
  expect(first.status).toBe(201);
  expect(await first.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });

  const second = await register(gateway, "a1", clientDevice("d1", validSubscription("https://push.test/e2")));
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ status: 200, kind: "client", device_id: "d1" });

  // The record of the device identifier holds the second endpoint, and the account holds one device.
  expect(tokenJson((await device(gateway, "a1", "d1")).token).endpoint).toBe("https://push.test/e2");
  expect(await deviceIds(gateway, "a1")).toEqual(["d1"]);
});

test("PSH-34: an endpoint of another account removes that device", async () => {
  const gateway = await createGateway();
  const subscription = validSubscription("https://push.test/e1");

  const first = await register(gateway, "a1", clientDevice("d1", subscription));
  expect(first.status).toBe(201);
  // An event of `d1` and an event of another device of `a1`.
  expect((await gateway.records.write("pending-event", "a1/d1/g1/1", pendingEvent("a1", "d1", 1))).ok).toBe(true);
  expect((await gateway.records.write("pending-event", "a1/d9/g1/1", pendingEvent("a1", "d9", 1))).ok).toBe(true);

  const second = await register(gateway, "a2", notifierDevice("d2", subscription));
  expect(second.status).toBe(201);

  // The device of `a1` and its pending events are gone, and the endpoint belongs to `d2` of `a2`.
  expect(await deviceIds(gateway, "a1")).toEqual([]);
  expect(value(await gateway.records.list("pending-event"))).toEqual(["a1/d9/g1/1"]);
  expect(await deviceIds(gateway, "a2")).toEqual(["d2"]);
  expect((await device(gateway, "a2", "d2")).token).toBe(subscriptionToken(subscription));

  // The match gives the device of the other account that holds the token, and no device of the account itself.
  const token = subscriptionToken(subscription);
  expect(value(await matchDeviceBySubscription(gateway.devices, token, "a1"))).toEqual(value(await gateway.devices.read("a2/d2")));
  expect(value(await matchDeviceBySubscription(gateway.devices, token, "a2"))).toBeNull();
  expect(value(await matchDeviceBySubscription(gateway.devices, subscriptionToken(validSubscription("https://push.test/e9")), "a1"))).toBeNull();
});

test("PSH-35: a scheme other than https gets 400", async () => {
  const gateway = await createGateway();

  const answer = await register(gateway, "a1", clientDevice("d1", validSubscription("http://push.test/e1")));
  expect(answer.status).toBe(400);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");
  expect(await answer.json()).toEqual({
    type: "about:blank",
    title: "Invalid subscription",
    status: 400,
    detail: "The endpoint of the subscription is not an https address.",
  });

  // An endpoint that is no address at all is refused as well.
  const withoutScheme = await register(gateway, "a1", clientDevice("d1", validSubscription("push.test/e1")));
  expect(withoutScheme.status).toBe(400);

  expect(await deviceIds(gateway, "a1")).toEqual([]);
  const checked = checkSubscription(validSubscription("http://push.test/e1"), config.webpushEndpointAllowlist);
  expect(checked.ok).toBe(false);
  if (checked.kind !== "failure") throw new Error("The result is not a failure.");
  expect(checked.reason).toBe("scheme");
});

test("PSH-36: a host outside the allowlist gets 400", async () => {
  // The allowlist of this gateway names no host `push.test`.
  const gateway = await createGateway("other.test, *.push.apple.com");

  const answer = await register(gateway, "a1", clientDevice("d1", validSubscription("https://push.test/e1")));
  expect(answer.status).toBe(400);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");
  expect(await answer.json()).toEqual({
    type: "about:blank",
    title: "Invalid subscription",
    status: 400,
    detail: "The host of the endpoint of the subscription is not in the allowlist.",
  });
  expect(await deviceIds(gateway, "a1")).toEqual([]);

  // A host of the allowlist is accepted, and a pattern matches a host below it.
  const allowlist = ["other.test", "*.push.apple.com"];
  const subscription = validSubscription("https://other.test/e1");
  expect(checkSubscription(subscription, allowlist).ok).toBe(true);
  expect(checkSubscription(validSubscription("https://web.push.apple.com/e1"), allowlist).ok).toBe(true);
  expect(checkSubscription(validSubscription("https://push.apple.com/e1"), allowlist).ok).toBe(false);
  expect(checkSubscription(validSubscription("https://push.test/e1"), allowlist).ok).toBe(false);
  // A host name that only differs in the case of its letters is the same host.
  expect(checkSubscription(validSubscription("https://OTHER.test/e1"), allowlist).ok).toBe(true);
});

test("PSH-37: an IP host gets 400", async () => {
  const gateway = await createGateway();

  const answer = await register(gateway, "a1", clientDevice("d1", validSubscription("https://192.0.2.1/e1")));
  expect(answer.status).toBe(400);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");
  expect(await answer.json()).toEqual({
    type: "about:blank",
    title: "Invalid subscription",
    status: 400,
    detail: "The host of the endpoint of the subscription is an IP address.",
  });

  // An IPv6 host is refused as well, whatever the allowlist holds.
  const loopback = await register(gateway, "a1", clientDevice("d1", validSubscription("https://[::1]/e1")));
  expect(loopback.status).toBe(400);
  expect(await deviceIds(gateway, "a1")).toEqual([]);

  const checked = checkSubscription(validSubscription("https://192.0.2.1/e1"), ["192.0.2.1", "::1"]);
  expect(checked.ok).toBe(false);
  if (checked.kind !== "failure") throw new Error("The result is not a failure.");
  expect(checked.reason).toBe("host");
});
