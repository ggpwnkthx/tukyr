import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck, type TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { keyPackageRoutes, openKeyPackagePool, serviceKeyPackages, type KeyPackagePool } from "../src/groups/keypackages.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { registerDevice } from "../src/push/devices.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const PUBLISH_PATH = "/v1/services/p1/key-packages";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;

/** The text that a test publishes as the member `mls` of a key package. */
const MLS = "bWxz";

/** The largest number of characters of the member `mls` of a key package. */
const MLS_LIMIT = 8192;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** A client device with its signature key and its connection token. */
interface Member {
  account: string;
  deviceId: string;
  /** The signature key of the device, which signs the key package and the proofs of possession. */
  key: MemberKey;
  /** The base64url of the raw Ed25519 public key of the device. */
  signatureKey: string;
  token: string;
}

/** The parts of a key package of a request. */
interface KeyPackageOptions {
  id: string;
  member: Member;
  /** The member `mls`, if the key package has one. */
  mls?: string;
}

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let check: TokenCheck;
let directory: string;
let dataKey: CryptoKey;
let records: RecordStore;
let devices: DeviceStore;
let pool: KeyPackagePool;
let router: Router;
let d1: Member;
let d2: Member;
/** The signature key of each member, by its connection token. */
let keysOfToken: Map<string, MemberKey>;

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);
  check = createTokenCheck(config, keys, clock);

  directory = mkdtempSync(join(tmpdir(), "tukyr-keypackages-mls-"));
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(directory, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  const deviceStore = await openDeviceStore(records, dataKey);
  if (!deviceStore.ok) throw new Error("The device store of the test cannot be opened.");
  devices = deviceStore.value;
  pool = openKeyPackagePool(records);
  router = createRouter();
  // The routes take the check of the gateway: the token check that demands a
  // proof of possession. The credential of a leaf is a token as a document,
  // and the plain token check verifies it.
  serviceKeyPackages(router, pool, createBoundTokenCheck(check, clock), check);
  keyPackageRoutes(router, pool, createBoundTokenCheck(check, clock));
  registerDevice(router, devices, check, createProofCheck(check, clock), config, records);

  keysOfToken = new Map();
  d1 = await member("a1", "d1");
  d2 = await member("a2", "d2");
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

/** A client device whose connection token binds its account to its signature key. */
async function member(account: string, deviceId: string): Promise<Member> {
  const key = await createMemberKey();
  const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
  keysOfToken.set(token, key);
  return { account, deviceId, key, signatureKey: key.jwk.x, token };
}

/** The body of a key package that the member signs with its signature key. */
async function keyPackage(options: KeyPackageOptions): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    id: options.id,
    device_id: options.member.deviceId,
    protocol_version: "mls10",
    cipher_suite: "0x0001",
    leaf: { signature_key: options.member.signatureKey, credential: options.member.token },
  };
  if (options.mls !== undefined) body.mls = options.mls;
  // The signature covers the JSON text of the key package without its `signature` member, with `mls` after `leaf`.
  const signature = await options.member.key.signBytes(new TextEncoder().encode(JSON.stringify(body)));
  return { ...body, signature };
}

/** The headers of a request with the connection token of a caller and a valid proof of possession. */
async function headersOf(method: string, url: string, token: string): Promise<Record<string, string>> {
  const key = keysOfToken.get(token);
  if (key === undefined) throw new Error("The test has no key for this connection token.");
  return { authorization: `Bearer ${token}`, dpop: await key.proof({ method, url, token }, clock) };
}

/** A `POST` request with a body, the connection token of a caller and a valid proof of possession. */
async function post(body: unknown, token: string, path = PUBLISH_PATH): Promise<Request> {
  const url = `${ORIGIN}${path}`;
  return new Request(url, { method: "POST", headers: await headersOf("POST", url, token), body: JSON.stringify(body) });
}

/** A `POST` request that takes a key package of an account for a device. */
function take(packageId: string, deviceId: string, token: string, account: string): Promise<Request> {
  return post({ device_id: deviceId }, token, `/v1/accounts/${account}/key-packages/${packageId}/take`);
}

/** A `GET` request for the directory of the key packages of an account. */
async function read(token: string, account: string): Promise<Request> {
  const url = `${ORIGIN}/v1/accounts/${account}/key-packages`;
  return new Request(url, { headers: await headersOf("GET", url, token) });
}

/** The device token of a valid web push subscription. */
function subscription(endpoint: string): string {
  return JSON.stringify({ endpoint, keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET } });
}

/** A registration of a device with the connection token of a member and a valid proof of possession. */
async function registration(member: Member, body: unknown): Promise<Request> {
  const proof = await member.key.proof({ method: "POST", url: REGISTRATION_URL, token: member.token }, clock);
  return new Request(REGISTRATION_URL, {
    method: "POST",
    headers: { authorization: `DPoP ${member.token}`, dpop: proof, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** The title, the status and the detail of the problem document of an answer. */
async function problemOf(response: Response): Promise<{ title: string; status: number; detail: string }> {
  const document = (await response.json()) as { title: string; status: number; detail: string };
  return { title: document.title, status: document.status, detail: document.detail };
}

function expectValue<T>(outcome: { ok: true; value: T } | { ok: false }): T {
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error("The result is not a success.");
  return outcome.value;
}

/** The only key package of an account in the pool. */
async function onlyKeyPackage(account: string): Promise<{ id: string; mls: string | null }> {
  const available = expectValue(await pool.available(account));
  expect(available).toHaveLength(1);
  const item = available[0];
  if (item === undefined) throw new Error("The pool holds no key package of the account.");
  return item;
}

test("IDN-9: a key package with an mls member is accepted up to its limit", async () => {
  const atLimit = "A".repeat(MLS_LIMIT);
  const accepted = await router.handle(await post(await keyPackage({ id: "kp1", member: d1, mls: atLimit }), d1.token));
  expect(accepted.status).toBe(201);
  // The gateway keeps the text as it is and does not decode it.
  expect((await onlyKeyPackage("a1")).mls).toBe(atLimit);

  const tooLong = await router.handle(await post(await keyPackage({ id: "kp2", member: d1, mls: "A".repeat(MLS_LIMIT + 1) }), d1.token));
  expect(tooLong.status).toBe(400);
  expect(await problemOf(tooLong)).toEqual({
    title: "Invalid key package",
    status: 400,
    detail: "The member mls is not valid.",
  });

  const notBase64url = await router.handle(await post(await keyPackage({ id: "kp3", member: d1, mls: "a+b" }), d1.token));
  expect(notBase64url.status).toBe(400);
  expect((await problemOf(notBase64url)).detail).toBe("The member mls is not valid.");

  // The refused key packages are not in the pool.
  expect((await onlyKeyPackage("a1")).id).toBe("kp1");
});

test("IDN-10: the taker gets the same mls member", async () => {
  const published = await router.handle(await post(await keyPackage({ id: "kp2", member: d2, mls: MLS }), d2.token));
  expect(published.status).toBe(201);

  // The directory of the account leaves the member out.
  const directoryAnswer = await router.handle(await read(d1.token, "a2"));
  expect(directoryAnswer.status).toBe(200);
  expect(await directoryAnswer.json()).toEqual([
    { id: "kp2", device_id: "d2", leaf: JSON.stringify({ signature_key: d2.signatureKey }), signature_key: d2.signatureKey },
  ]);

  const answer = await router.handle(await take("kp2", "d1", d1.token, "a2"));
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    id: "kp2",
    device_id: "d2",
    leaf: JSON.stringify({ signature_key: d2.signatureKey }),
    signature_key: d2.signatureKey,
    mls: MLS,
  });

  // The signature covers the member: a key package of the format that came before, whose member `mls` is added
  // after its signature, is refused.
  const signed = await keyPackage({ id: "kp3", member: d2 });
  const changed = await router.handle(await post({ ...signed, mls: MLS }, d2.token));
  expect(changed.status).toBe(400);
  expect((await problemOf(changed)).detail).toBe("The signature of the key package is not valid.");
});

test("IDN-11: a key package without an mls member is accepted", async () => {
  const accepted = await router.handle(await post(await keyPackage({ id: "kp1", member: d1 }), d1.token));
  expect(accepted.status).toBe(201);

  const item = await onlyKeyPackage("a1");
  expect(item.id).toBe("kp1");
  expect(item.mls).toBeNull();
  const stored = expectValue(await records.read("key-package", "a1/kp1"));
  expect((JSON.parse(stored) as { mls: unknown }).mls).toBeNull();

  // A record of the format that came before has no member, and reads as `null` as well.
  const earlier = expectValue(
    await records.write(
      "key-package",
      "a1/kp0",
      JSON.stringify({
        id: "kp0",
        account: "a1",
        deviceId: "d1",
        leaf: JSON.stringify({ signature_key: d1.signatureKey }),
        signatureKey: d1.signatureKey,
        state: "available",
        taker: null,
      }),
    ),
  );
  expect(earlier).toBeUndefined();
  const available = expectValue(await pool.available("a1"));
  expect(available.map((entry) => [entry.id, entry.mls])).toEqual([
    ["kp0", null],
    ["kp1", null],
  ]);
});

test("IDN-9: a device registration accepts the mls member", async () => {
  const accepted = await router.handle(
    await registration(d1, {
      device_id: "d1",
      platform: "webpush",
      token: subscription("https://push.test/e1"),
      key_packages: [{ mls: MLS }],
    }),
  );
  expect(accepted.status).toBe(201);
  expect(await accepted.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });

  // The key packages of the device hold the text of the member.
  const record = expectValue(await devices.read("a1/d1"));
  expect(record.keyPackages).toEqual([`{"mls":"${MLS}"}`]);

  // The registration reads the member with the parser of the key packages: a member that is not valid writes nothing.
  const refused = await router.handle(
    await registration(d1, {
      device_id: "d2",
      platform: "webpush",
      token: subscription("https://push.test/e2"),
      key_packages: [{ mls: "a+b" }],
    }),
  );
  expect(refused.status).toBe(400);
  expect((await problemOf(refused)).detail).toBe("The member mls is not valid.");
  expect(expectValue(await devices.list("a1")).map((device) => device.deviceId)).toEqual(["d1"]);
});
