import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createRevokedCheck } from "../src/auth/revoked.ts";
import { createTokenCheck, type TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { registerDevice } from "../src/push/devices.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The failure of the wrapper for the token of a revoked account. */
const REVOKED = failure("revoked", "The account of the connection token is revoked.");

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

/** A member of the tests: its signature key and its connection token. */
interface Member {
  key: MemberKey;
  token: string;
}

/** A gateway whose only route is the registration of a device. */
interface Gateway {
  router: Router;
  devices: DeviceStore;
  records: RecordStore;
}

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let check: TokenCheck;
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
  check = createTokenCheck(config, keys, clock);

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

/** The real record store of a new temporary data directory. */
async function createRecords(): Promise<RecordStore> {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-revoked-"));
  directories.push(directory);
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  return value(await openRecordStore(directory, dataKey));
}

/** The real revocation store over a new temporary data directory. */
async function createRevocations(): Promise<RevocationStore> {
  return value(await openRevocationStore(await createRecords()));
}

/** The connection token of a member of the tests. */
function tokenOf(account: string): string {
  const member = members.get(account);
  if (member === undefined) throw new Error(`The test has no member of the account ${account}.`);
  return member.token;
}

/** A request that carries the connection token of an account. */
function tokenRequest(account: string): Request {
  return new Request(REGISTRATION_URL, { headers: { authorization: `DPoP ${tokenOf(account)}` } });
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

/**
 * A gateway over a new data directory, whose registration route takes the
 * token check of the revocations and the real check of the proof.
 */
async function createGateway(revocations: RevocationStore): Promise<Gateway> {
  const records = await createRecords();
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const devices = value(await openDeviceStore(records, dataKey));
  const router = createRouter();
  registerDevice(router, devices, createRevokedCheck(check, revocations), createProofCheck(check, clock), config, records);
  return { router, devices, records };
}

test("GTW-30: a token of a revoked account is refused", async () => {
  const revocations = await createRevocations();
  const revokedCheck = createRevokedCheck(check, revocations);

  // The token of an account that is not revoked gives its claims.
  const first = await revokedCheck(tokenRequest("a1"));
  expect(first.ok).toBe(true);
  expect(value(first).subject).toBe("a1");

  // The revocation of the account refuses its token.
  expect((await revocations.add("a1")).ok).toBe(true);
  expect(await revokedCheck(tokenRequest("a1"))).toEqual(REVOKED);

  // The token of another account still gives its claims.
  const other = await revokedCheck(tokenRequest("a2"));
  expect(other.ok).toBe(true);
  expect(value(other).subject).toBe("a2");

  // The removal of the revocation accepts the token again.
  expect((await revocations.remove("a1")).ok).toBe(true);
  const again = await revokedCheck(tokenRequest("a1"));
  expect(again.ok).toBe(true);
  expect(value(again).subject).toBe("a1");
});

test("GTW-30: a store that cannot be read refuses the token", async () => {
  const unreadable = failure("unreadable", "The revocation of the account cannot be read.");
  const store: RevocationStore = {
    async add(): Promise<Outcome<void>> {
      return success(undefined);
    },
    async remove(): Promise<Outcome<void>> {
      return success(undefined);
    },
    async isRevoked(): Promise<Outcome<boolean>> {
      return unreadable;
    },
  };
  const revokedCheck = createRevokedCheck(check, store);

  // A valid token is refused with the failure of the store.
  expect(await revokedCheck(tokenRequest("a1"))).toEqual(unreadable);
});

test("GTW-30: a revoked account cannot register a device", async () => {
  const revocations = await createRevocations();
  expect((await revocations.add("a1")).ok).toBe(true);
  const gateway = await createGateway(revocations);

  const answer = await gateway.router.handle(
    await registrationRequest("a1", clientDevice("d1", "https://push.test/e1")),
  );
  expect(answer.status).toBe(401);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");

  // The route wrote no device record.
  expect(value(await gateway.devices.list("a1"))).toEqual([]);
  expect(value(await gateway.records.list("device"))).toEqual([]);
});
