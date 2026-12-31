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
import type { Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/**
 * The device token of a valid web push subscription: the JSON text of the
 * `endpoint` and the `keys` object. The `p256dh` key is the 65 byte public key
 * of the test VAPID key pair.
 */
function subscription(endpoint: string): string {
  return JSON.stringify({ endpoint, keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET } });
}

/** A valid client device: the platform `webpush`, a subscription and one key package. */
function clientDevice(deviceId: string, endpoint: string): Record<string, unknown> {
  return {
    device_id: deviceId,
    platform: "webpush",
    token: subscription(endpoint),
    key_packages: ["key-package-1"],
  };
}

/** A valid notifier: the platform `webpush` and a subscription, and no key package. */
function notifierDevice(deviceId: string, endpoint: string): Record<string, unknown> {
  return { device_id: deviceId, platform: "webpush", token: subscription(endpoint) };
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

/** A gateway over a new data directory, with the real checks of the token and of the proof. */
async function createGateway(): Promise<Gateway> {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-registration-"));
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
  const check = createTokenCheck(config, keys, clock);
  registerDevice(router, devices, check, createProofCheck(check, clock), config, records);
  return { router, devices, records };
}

/** The connection token of a member of the tests. */
function tokenOf(account: string): string {
  const member = members.get(account);
  if (member === undefined) throw new Error(`The test has no member of the account ${account}.`);
  return member.token;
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

/** The device identifiers of the devices of an account. */
async function deviceIds(gateway: Gateway, account: string): Promise<string[]> {
  return value(await gateway.devices.list(account)).map((device) => device.deviceId);
}

test("PSH-1: a registration is accepted only at its path and method", async () => {
  const gateway = await createGateway();

  const get = await gateway.router.handle(new Request(REGISTRATION_URL, { method: "GET" }));
  expect(get.status).toBe(405);

  const otherPath = await gateway.router.handle(
    new Request(`${ORIGIN}/v1/device`, {
      method: "POST",
      headers: { authorization: `DPoP ${tokenOf("a1")}` },
      body: JSON.stringify(clientDevice("d1", "https://push.test/e1")),
    }),
  );
  expect(otherPath.status).toBe(404);
});

test("PSH-2: a registration without a token gets 401", async () => {
  const gateway = await createGateway();

  const withoutToken = await gateway.router.handle(
    new Request(REGISTRATION_URL, { method: "POST", body: JSON.stringify(clientDevice("d1", "https://push.test/e1")) }),
  );
  expect(withoutToken.status).toBe(401);

  // A connection token without a proof of possession is not enough.
  const withoutProof = await gateway.router.handle(
    new Request(REGISTRATION_URL, {
      method: "POST",
      headers: { authorization: `DPoP ${tokenOf("a1")}` },
      body: JSON.stringify(clientDevice("d1", "https://push.test/e1")),
    }),
  );
  expect(withoutProof.status).toBe(401);

  expect(await deviceIds(gateway, "a1")).toEqual([]);
});

test("PSH-3: an invalid platform gets 400", async () => {
  const gateway = await createGateway();

  const answer = await register(gateway, "a1", {
    device_id: "d1",
    platform: "sms",
    token: subscription("https://push.test/e1"),
    key_packages: ["key-package-1"],
  });
  expect(answer.status).toBe(400);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");

  expect(await deviceIds(gateway, "a1")).toEqual([]);
});

test("PSH-4 PSH-5: a new device gets 201 and a known device gets 200", async () => {
  const gateway = await createGateway();

  const first = await register(gateway, "a1", clientDevice("d1", "https://push.test/e1"));
  expect(first.status).toBe(201);
  expect(await first.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });

  const second = await register(gateway, "a1", clientDevice("d1", "https://push.test/e2"));
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ status: 200, kind: "client", device_id: "d1" });

  const record = value(await gateway.devices.read("a1/d1"));
  expect(record.token).toBe(subscription("https://push.test/e2"));
  expect(await deviceIds(gateway, "a1")).toEqual(["d1"]);
});

test("PSH-6: a token of another account removes that device", async () => {
  const gateway = await createGateway();
  const token = subscription("https://push.test/e1");

  const first = await register(gateway, "a1", clientDevice("d1", "https://push.test/e1"));
  expect(first.status).toBe(201);
  // An event of `d1`, a second event of `d1` and an event of another device of `a1`.
  const events = [
    gateway.records.write("pending-event", "a1/d1/g1/1", pendingEvent("a1", "d1", 1)),
    gateway.records.write("pending-event", "a1/d1/g1/2", pendingEvent("a1", "d1", 2)),
    gateway.records.write("pending-event", "a1/d9/g1/1", pendingEvent("a1", "d9", 1)),
  ];
  for (const written of await Promise.all(events)) expect(written.ok).toBe(true);

  const second = await register(gateway, "a2", notifierDevice("d2", "https://push.test/e1"));
  expect(second.status).toBe(201);

  // The device of `a1` and its pending events are gone, and the token is the token of `d2`.
  expect(await deviceIds(gateway, "a1")).toEqual([]);
  expect(value(await gateway.records.list("pending-event"))).toEqual(["a1/d9/g1/1"]);
  expect(await deviceIds(gateway, "a2")).toEqual(["d2"]);
  expect(value(await gateway.devices.read("a2/d2")).token).toBe(token);
});

test("PSH-10: the kind follows the key packages", async () => {
  const gateway = await createGateway();

  const client = await register(gateway, "a1", clientDevice("d1", "https://push.test/e1"));
  expect(client.status).toBe(201);
  expect(await client.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });

  const notifier = await register(gateway, "a1", notifierDevice("d2", "https://push.test/e2"));
  expect(notifier.status).toBe(201);
  expect(await notifier.json()).toEqual({ status: 201, kind: "notifier", device_id: "d2" });

  expect(value(await gateway.devices.read("a1/d1")).kind).toBe("client");
  expect(value(await gateway.devices.read("a1/d2")).kind).toBe("notifier");
  expect(value(await gateway.devices.read("a1/d2")).keyPackages).toEqual([]);
});

test("PSH-12: a platform without an adapter gets 400", async () => {
  const gateway = await createGateway();
  // The configuration of the test names the adapter of `webpush` and no adapter of `fcm`.
  expect(config.pushAdapters).toEqual(["webpush"]);

  const answer = await register(gateway, "a1", { device_id: "d1", platform: "fcm", token: "fcm-token-1" });
  expect(answer.status).toBe(400);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");

  expect(await deviceIds(gateway, "a1")).toEqual([]);
});
