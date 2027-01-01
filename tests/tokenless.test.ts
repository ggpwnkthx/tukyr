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
import { registerDevice, tokenlessRecord } from "../src/push/devices.ts";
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

/** The subscription of the tests: a valid web push subscription on a host of the allowlist. */
const SUBSCRIPTION = JSON.stringify({
  endpoint: "https://push.test/e1",
  keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
});

/** A valid client device: the platform `webpush`, a subscription and one key package. */
function clientDevice(deviceId: string): Record<string, unknown> {
  return { device_id: deviceId, platform: "webpush", token: SUBSCRIPTION, key_packages: ["key-package-1"] };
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
  // The configuration of the tests names no host of a web push endpoint: the
  // registration of a tokenless device must succeed without an allowlist.
  environment = createTestEnv({ OIDC_ISSUER: issuer.url, WEBPUSH_ENDPOINT_ALLOWLIST: undefined });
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
 * of the proof.
 *
 * The allowlist of endpoints of the configuration is empty unless the argument
 * names the hosts of the endpoints of the devices of the test: a registration
 * of a web push device whose endpoint host is not in the allowlist gets status
 * 400 (PSH-36).
 */
async function createGateway(allowlist?: string): Promise<Gateway> {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-tokenless-"));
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
  const gatewayConfig =
    allowlist === undefined
      ? config
      : value(loadConfig({ ...environment.env, WEBPUSH_ENDPOINT_ALLOWLIST: allowlist }));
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

test("PSH-13 PSH-16: a tokenless device registers without a token", async () => {
  const gateway = await createGateway();
  // The check of the platform `none` reads no allowlist of endpoints.
  expect(config.webpushEndpointAllowlist).toEqual([]);

  const answer = await register(gateway, "a1", tokenlessDevice("d1"));
  expect(answer.status).toBe(201);
  expect(await answer.json()).toEqual({ status: 201, kind: "notifier", device_id: "d1" });

  // The record of the device holds no token, and no key package.
  const record = await device(gateway, "a1", "d1");
  expect(record).toEqual({ account: "a1", deviceId: "d1", platform: "none", kind: "notifier", token: null, keyPackages: [] });

  // The sealed form of the record holds no empty token: the field is `null`, and no text of a token.
  const sealed = JSON.parse(value(await gateway.records.read("device", "a1/d1"))) as Record<string, unknown>;
  expect(sealed.token).toBeNull();
  expect(value(await gateway.records.read("device", "a1/d1"))).not.toContain('"token":""');

  // No token matches the device: not the subscription of a client, not an empty token.
  expect(value(await gateway.devices.byToken(SUBSCRIPTION))).toEqual([]);
  expect(value(await gateway.devices.byToken(""))).toEqual([]);

  // The record that the registration stores holds no field that a device token can fill.
  expect(tokenlessRecord("a1", "d1")).toEqual(record);
  expect(() => {
    tokenlessRecord("a1", "d1").token = SUBSCRIPTION;
  }).toThrow();
});

test("PSH-15: a tokenless registration removes no device and replaces no token", async () => {
  // The gateway names the host of the endpoint of the web push device.
  const gateway = await createGateway("push.test");

  const first = await register(gateway, "a1", clientDevice("d1"));
  expect(first.status).toBe(201);

  const second = await register(gateway, "a2", tokenlessDevice("d2"));
  expect(second.status).toBe(201);

  // The device of `a1` is still in its account, with its subscription.
  const record = await device(gateway, "a1", "d1");
  expect(record.account).toBe("a1");
  expect(record.deviceId).toBe("d1");
  expect(record.token).toBe(SUBSCRIPTION);
  expect(value(await gateway.devices.list("a1")).map((entry) => entry.deviceId)).toEqual(["d1"]);

  // The device of `a2` is the tokenless device, and it holds no token.
  expect((await device(gateway, "a2", "d2")).token).toBeNull();
  expect(value(await gateway.devices.list("a2")).map((entry) => entry.deviceId)).toEqual(["d2"]);

  // A tokenless device of the same account replaces no token of another device.
  const third = await register(gateway, "a1", tokenlessDevice("d3"));
  expect(third.status).toBe(201);
  expect((await device(gateway, "a1", "d1")).token).toBe(SUBSCRIPTION);
  expect((await device(gateway, "a1", "d3")).token).toBeNull();
  expect(value(await gateway.devices.byToken(SUBSCRIPTION)).map((entry) => entry.deviceId)).toEqual(["d1"]);

  // The identifier of the device of `a1` names one device: a tokenless registration of `a2` with that identifier is refused, and it replaces nothing.
  const refused = await register(gateway, "a2", tokenlessDevice("d1"));
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { detail: string }).detail).toBe("The device identifier belongs to another account.");
  expect(await device(gateway, "a1", "d1")).toEqual(record);
  expect(value(await gateway.devices.list("a2")).map((entry) => entry.deviceId)).toEqual(["d2"]);
});
