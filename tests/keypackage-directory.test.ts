import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck, type TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import {
  keyPackageRoutes,
  openKeyPackagePool,
  serviceKeyPackages,
  type KeyPackage,
  type KeyPackagePool,
} from "../src/groups/keypackages.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const PUBLISH_PATH = "/v1/services/p1/key-packages";

/**
 * The text of the device token of the client devices of the test.
 *
 * The device token is a web push subscription: an `https` endpoint on a host
 * of the allowlist, a `p256dh` key of 65 bytes and an `auth` secret of 16
 * bytes. The endpoint holds the marker, so that a test can tell whether an
 * answer of the gateway carries a piece of a device token.
 */
const TOKEN_MARKER = "token-marker-3";

/** The base64url of 16 bytes: the `auth` secret of the subscription. */
const SUBSCRIPTION_AUTH = "AAAAAAAAAAAAAAAAAAAAAA";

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

/** An entry of the answer of the directory. */
interface DirectoryEntry {
  id: string;
  device_id: string;
  leaf: string;
  signature_key: string;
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
let other: Member;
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

  directory = mkdtempSync(join(tmpdir(), "tukyr-keypackage-directory-"));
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

  keysOfToken = new Map();
  d1 = await member("a1", "d1");
  d2 = await member("a1", "d2");
  other = await member("a2", "d1");

  // The client devices of account `a1` are registered with a device token and one key package each.
  expect(Buffer.from(TEST_VAPID_PUBLIC_KEY, "base64url")).toHaveLength(65);
  expect(Buffer.from(SUBSCRIPTION_AUTH, "base64url")).toHaveLength(16);
  for (const device of [d1, d2]) {
    const saved = await devices.save({
      account: device.account,
      deviceId: device.deviceId,
      platform: "webpush",
      kind: "client",
      token: subscription(device.deviceId),
      keyPackages: [`kp${device.deviceId.slice(1)}`],
    });
    expect(saved.ok).toBe(true);
  }

  // The key packages `kp1` of `d1` and `kp2` of `d2` belong to account `a1`, the key package `kp3` to account `a2`.
  for (const [id, owner] of [
    ["kp1", d1],
    ["kp2", d2],
    ["kp3", other],
  ] as const) {
    const accepted = await router.handle(await post(await keyPackage(id, owner), owner.token));
    expect(accepted.status).toBe(201);
  }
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

/** The web push subscription of a device: its endpoint holds the marker of the device token. */
function subscription(deviceId: string): string {
  return JSON.stringify({
    endpoint: `https://push.test/${TOKEN_MARKER}/${deviceId}`,
    keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: SUBSCRIPTION_AUTH },
  });
}

/** The body of a key package that the member signs with its signature key. */
async function keyPackage(id: string, owner: Member): Promise<Record<string, unknown>> {
  const body = {
    id,
    device_id: owner.deviceId,
    protocol_version: "mls10",
    cipher_suite: "0x0001",
    leaf: { signature_key: owner.signatureKey, credential: owner.token },
  };
  // The signature covers the JSON text of the key package without its `signature` member.
  const signature = await owner.key.signBytes(new TextEncoder().encode(JSON.stringify(body)));
  return { ...body, signature };
}

/** The headers of a request with the connection token of a caller and a valid proof of possession. */
async function headersOf(method: string, url: string, token: string | null): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
    const key = keysOfToken.get(token);
    if (key !== undefined) headers.dpop = await key.proof({ method, url, token }, clock);
  }
  return headers;
}

/** A `POST` request with a body, the connection token of a caller and a valid proof of possession. */
async function post(body: unknown, token: string | null, path = PUBLISH_PATH): Promise<Request> {
  const url = `${ORIGIN}${path}`;
  return new Request(url, { method: "POST", headers: await headersOf("POST", url, token), body: JSON.stringify(body) });
}

/** A `POST` request that takes a key package of an account for a device. */
function take(packageId: string, deviceId: string, token: string | null = d1.token, account = "a1"): Promise<Request> {
  return post({ device_id: deviceId }, token, `/v1/accounts/${account}/key-packages/${packageId}/take`);
}

/** A `GET` request for the directory of the key packages of an account. */
async function read(token: string | null, account = "a1"): Promise<Request> {
  const url = `${ORIGIN}/v1/accounts/${account}/key-packages`;
  return new Request(url, { headers: await headersOf("GET", url, token) });
}

/** The title, the status and the detail of the problem document of an answer. */
async function problemOf(response: Response): Promise<{ title: string; status: number; detail: string }> {
  const document = (await response.json()) as { title: string; status: number; detail: string };
  return { title: document.title, status: document.status, detail: document.detail };
}

/** The entries and the text of the answer of the directory. */
async function directoryOf(token: string, account = "a1"): Promise<{ entries: DirectoryEntry[]; text: string }> {
  const answer = await router.handle(await read(token, account));
  expect(answer.status).toBe(200);
  expect(answer.headers.get("content-type")).toContain("application/json");
  const text = await answer.text();
  return { entries: JSON.parse(text) as DirectoryEntry[], text };
}

/** The record of a key package in the record store. */
async function recordOf(account: string, id: string): Promise<KeyPackage> {
  const stored = expectValue(await records.read("key-package", `${account}/${id}`));
  return JSON.parse(stored) as KeyPackage;
}

function expectValue<T>(outcome: { ok: true; value: T } | { ok: false }): T {
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error("The result is not a success.");
  return outcome.value;
}

test("GRP-5: a taken key package has the state taken", async () => {
  const answer = await router.handle(await take("kp1", "d1"));
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    id: "kp1",
    device_id: "d1",
    leaf: JSON.stringify({ signature_key: d1.signatureKey }),
    signature_key: d1.signatureKey,
    mls: null,
  });

  // The record of the key package has the state `taken` and the taker `d1`, and nothing else of it changed.
  const record = await recordOf("a1", "kp1");
  expect(record.state).toBe("taken");
  expect(record.taker).toBe("d1");
  expect(record).toEqual({
    id: "kp1",
    account: "a1",
    deviceId: "d1",
    leaf: JSON.stringify({ signature_key: d1.signatureKey }),
    signatureKey: d1.signatureKey,
    state: "taken",
    taker: "d1",
    mls: null,
  });

  // The taken list of `d1` holds the key package, and the taken list of `d2` does not.
  expect(expectValue(await pool.taken("a1", "d1")).map((item) => item.id)).toEqual(["kp1"]);
  expect(expectValue(await pool.taken("a1", "d2"))).toEqual([]);
  expect(expectValue(await pool.available("a1")).map((item) => item.id)).toEqual(["kp2"]);

  // A key package of another account is taken in the same way.
  const across = await router.handle(await take("kp3", "d1", d1.token, "a2"));
  expect(across.status).toBe(200);
  expect((await recordOf("a2", "kp3")).taker).toBe("d1");
});

test("GRP-5: a second take of the same key package is refused", async () => {
  const first = await router.handle(await take("kp1", "d1"));
  expect(first.status).toBe(200);

  const second = await router.handle(await take("kp1", "d1"));
  expect(second.status).toBe(409);
  expect(await problemOf(second)).toEqual({
    title: "Key package not available",
    status: 409,
    detail: "The key package is not available.",
  });
  const record = await recordOf("a1", "kp1");
  expect(record.state).toBe("taken");
  expect(record.taker).toBe("d1");

  // A take without a connection token is refused, and it changes nothing.
  const without = await router.handle(await take("kp1", "d2", null));
  expect(without.status).toBe(401);
  expect((await recordOf("a1", "kp1")).taker).toBe("d1");

  // Two takes that arrive at the same moment give the key package to one device only.
  const [byD1, byD2] = await Promise.all([
    router.handle(await take("kp2", "d1")),
    router.handle(await take("kp2", "d2")),
  ]);
  expect([byD1.status, byD2.status].sort()).toEqual([200, 409]);
  const taken = await recordOf("a1", "kp2");
  expect(taken.state).toBe("taken");
  expect(taken.taker).toBe(byD1.status === 200 ? "d1" : "d2");

  // A key package that does not exist is not a key package that is not available.
  const unknown = await router.handle(await take("kp9", "d1"));
  expect(unknown.status).toBe(404);
  const unknownAccount = await router.handle(await take("kp1", "d1", d1.token, "a9"));
  expect(unknownAccount.status).toBe(404);
  const noName = await router.handle(await take("kp1%2F..%2Fa2%2Fkp3", "d1"));
  expect(noName.status).toBe(404);

  // A key package that a commit has used exists as well, and is not available.
  expect(expectValue(await pool.setState({ ...record, state: "used" }))).toBeUndefined();
  const used = await router.handle(await take("kp1", "d1"));
  expect(used.status).toBe(409);

  // The body of a take request names the device: a body without a valid device identifier gets 400.
  for (const body of [{}, { device_id: "" }, { device_id: "d1/x" }, { device_id: 1 }, { device_id: "d1", account: "a1" }]) {
    const invalid = await router.handle(await post(body, d1.token, "/v1/accounts/a1/key-packages/kp2/take"));
    expect(invalid.status).toBe(400);
  }
  // Both key packages of the account are taken: none is available.
  expect(expectValue(await pool.available("a1"))).toEqual([]);
});

test("GRP-8: the directory holds the available key packages of the account", async () => {
  const { entries } = await directoryOf(d1.token);
  expect(entries).toEqual([
    { id: "kp1", device_id: "d1", leaf: JSON.stringify({ signature_key: d1.signatureKey }), signature_key: d1.signatureKey },
    { id: "kp2", device_id: "d2", leaf: JSON.stringify({ signature_key: d2.signatureKey }), signature_key: d2.signatureKey },
  ]);

  // The directory holds the key packages of its account only: `kp3` belongs to account `a2`.
  expect(entries.map((entry) => entry.id)).toEqual(["kp1", "kp2"]);
  const across = await directoryOf(d1.token, "a2");
  expect(across.entries.map((entry) => entry.id)).toEqual(["kp3"]);
  expect((await directoryOf(d1.token, "a9")).entries).toEqual([]);

  // The directory is read from the pool at every request: a key package that the pool gets afterwards is in the answer.
  const added = await pool.add({
    id: "kp4",
    account: "a1",
    deviceId: "d1",
    leaf: JSON.stringify({ signature_key: d1.signatureKey }),
    signatureKey: d1.signatureKey,
    state: "available",
    taker: null,
    mls: null,
  });
  expect(added.ok).toBe(true);
  expect((await directoryOf(d2.token)).entries.map((entry) => entry.id)).toEqual(["kp1", "kp2", "kp4"]);
});

test("GRP-8: the directory holds the actual list after a take", async () => {
  expect((await directoryOf(d1.token)).entries.map((entry) => entry.id)).toEqual(["kp1", "kp2"]);

  const taken = await router.handle(await take("kp2", "d1"));
  expect(taken.status).toBe(200);

  const { entries, text } = await directoryOf(d1.token);
  expect(entries.map((entry) => entry.id)).toEqual(["kp1"]);
  expect(text).not.toContain("kp2");
});

test("GRP-9: the directory needs a connection token", async () => {
  const without = await router.handle(await read(null));
  expect(without.status).toBe(401);
  expect(await problemOf(without)).toEqual({
    title: "Unauthorized",
    status: 401,
    detail: "The connection token is absent or not valid.",
  });

  const invalid = await router.handle(await read("not-a-token"));
  expect(invalid.status).toBe(401);
  expect((await problemOf(invalid)).detail).toBe("The connection token is absent or not valid.");
});

test("GRP-10: the answer holds no device token, platform or subscription", async () => {
  // The devices of the account hold a device token with the marker, a platform and a key package.
  const stored = expectValue(await devices.list("a1"));
  expect(stored.map((device) => [device.deviceId, device.platform, device.token])).toEqual([
    ["d1", "webpush", subscription("d1")],
    ["d2", "webpush", subscription("d2")],
  ]);
  expect(subscription("d1")).toContain(TOKEN_MARKER);

  const { entries, text } = await directoryOf(d1.token);
  expect(entries).toHaveLength(2);
  for (const entry of entries) {
    expect(Object.keys(entry).sort()).toEqual(["device_id", "id", "leaf", "signature_key"]);
    expect(entry).not.toHaveProperty("token");
    expect(entry).not.toHaveProperty("platform");
    expect(entry).not.toHaveProperty("subscription");
  }
  expect(text).not.toContain(TOKEN_MARKER);
  expect(text).not.toContain("webpush");
  expect(text).not.toContain("push.test");

  // The answer of a take holds an entry of the directory and the member `mls`, which is `null` for a key package without it.
  const taken = await router.handle(await take("kp2", "d1"));
  expect(taken.status).toBe(200);
  const answer = await taken.text();
  expect(Object.keys(JSON.parse(answer) as object).sort()).toEqual(["device_id", "id", "leaf", "mls", "signature_key"]);
  expect(answer).not.toContain(TOKEN_MARKER);
});
