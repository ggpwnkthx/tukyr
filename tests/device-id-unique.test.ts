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
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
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

/** A valid tokenless device: the platform `none` and no token. */
function tokenlessDevice(deviceId: string): Record<string, unknown> {
  return { device_id: deviceId, platform: "none" };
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
  const directory = mkdtempSync(join(tmpdir(), "tukyr-device-id-unique-"));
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

/** The keys of the records of every device of the gateway. */
async function deviceKeys(gateway: Gateway): Promise<string[]> {
  return value(await gateway.records.list("device"));
}

/** The refusal of a device identifier that belongs to another account. */
const REFUSED = {
  type: "about:blank",
  title: "Conflict",
  status: 409,
  detail: "The device identifier belongs to another account.",
};

test("PSH-33: a device identifier of another account is refused", async () => {
  const gateway = await createGateway();

  const first = await register(gateway, "a1", clientDevice("d1", "https://push.test/e1"));
  expect(first.status).toBe(201);
  const before = await device(gateway, "a1", "d1");

  // The account `a2` cannot register the identifier of the device of `a1`.
  const refused = await register(gateway, "a2", clientDevice("d1", "https://push.test/e2"));
  expect(refused.status).toBe(409);
  expect(refused.headers.get("content-type")).toBe("application/problem+json");
  expect(await refused.json()).toEqual(REFUSED);

  // The refusal wrote nothing: the record of `a1` is the record of its first
  // registration, and the account `a2` has no record of `d1`.
  expect(await device(gateway, "a1", "d1")).toEqual(before);
  expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
  const other = await gateway.devices.read("a2/d1");
  expect(other.ok).toBe(false);
  expect(value(await gateway.devices.list("a2"))).toEqual([]);

  // The account `a1` keeps replacing its own device.
  const again = await register(gateway, "a1", clientDevice("d1", "https://push.test/e3"));
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ status: 200, kind: "client", device_id: "d1" });
  expect((await device(gateway, "a1", "d1")).token).toBe(subscription("https://push.test/e3"));
  expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
});

test("PSH-33: a tokenless device identifier of another account is refused", async () => {
  const gateway = await createGateway();

  const first = await register(gateway, "a1", tokenlessDevice("d1"));
  expect(first.status).toBe(201);
  const before = await device(gateway, "a1", "d1");

  // The platform `none` is no exception: the identifier of the tokenless
  // device of `a1` names one device in the whole gateway.
  const refused = await register(gateway, "a2", tokenlessDevice("d1"));
  expect(refused.status).toBe(409);
  expect(refused.headers.get("content-type")).toBe("application/problem+json");
  expect(await refused.json()).toEqual(REFUSED);

  expect(await device(gateway, "a1", "d1")).toEqual(before);
  expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
  expect((await gateway.devices.read("a2/d1")).ok).toBe(false);

  // The account `a1` keeps replacing its own tokenless device.
  const again = await register(gateway, "a1", tokenlessDevice("d1"));
  expect(again.status).toBe(200);
  expect(await deviceKeys(gateway)).toEqual(["a1/d1"]);
});

test("PSH-33: two accounts that register one identifier at the same time give one device", async () => {
  const gateway = await createGateway();

  // Both requests reach the registration before either one has written its record.
  const [first, second] = await Promise.all([
    register(gateway, "a1", clientDevice("d1", "https://push.test/e1")),
    register(gateway, "a2", clientDevice("d1", "https://push.test/e2")),
  ]);
  expect([first.status, second.status].sort()).toEqual([201, 409]);

  const winner = first.status === 201 ? "a1" : "a2";
  const loser = first.status === 201 ? "a2" : "a1";
  const refused = first.status === 409 ? first : second;
  expect(await refused.json()).toEqual(REFUSED);

  // The identifier names one device: the record of the winner, and no record of the loser.
  expect(await deviceKeys(gateway)).toEqual([`${winner}/d1`]);
  expect((await device(gateway, winner, "d1")).account).toBe(winner);
  expect((await gateway.devices.read(`${loser}/d1`)).ok).toBe(false);
});
