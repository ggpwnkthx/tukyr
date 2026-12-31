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
  openKeyPackagePool,
  serviceKeyPackages,
  type KeyPackage,
  type KeyPackagePool,
} from "../src/groups/keypackages.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const PATH = "/v1/services/p1/key-packages";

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

/** The parts of a key package of a request that a test replaces. */
interface KeyPackageOptions {
  id: string;
  member: Member;
  version?: string;
  suite?: string;
  credential?: string;
  /** The key that signs the key package, if it is not the key of the member. */
  signer?: MemberKey;
}

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let check: TokenCheck;
let directory: string;
let dataDir: string;
let dataKey: CryptoKey;
let records: RecordStore;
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

  directory = mkdtempSync(join(tmpdir(), "tukyr-keypackages-"));
  dataDir = join(directory, "data");
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(dataDir, dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  pool = openKeyPackagePool(records);
  router = createRouter();
  // The route takes the check of the gateway: the token check that demands a
  // proof of possession. The credential of a leaf is a token as a document,
  // and the plain token check verifies it.
  serviceKeyPackages(router, pool, createBoundTokenCheck(check, clock), check);

  keysOfToken = new Map();
  d1 = await member("a1", "d1");
  d2 = await member("a1", "d2");
  other = await member("a2", "d1");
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
  const body = {
    id: options.id,
    device_id: options.member.deviceId,
    protocol_version: options.version ?? "mls10",
    cipher_suite: options.suite ?? "0x0001",
    leaf: { signature_key: options.member.signatureKey, credential: options.credential ?? options.member.token },
  };
  // The signature covers the JSON text of the key package without its `signature` member.
  const signature = await (options.signer ?? options.member.key).signBytes(new TextEncoder().encode(JSON.stringify(body)));
  return { ...body, signature };
}

/** A `POST` request with a key package, the connection token of a caller and a valid proof of possession. */
async function post(body: unknown, token: string | null = d1.token, path = PATH): Promise<Request> {
  const url = `${ORIGIN}${path}`;
  const headers: Record<string, string> = {};
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
    const key = keysOfToken.get(token);
    if (key !== undefined) headers.dpop = await key.proof({ method: "POST", url, token }, clock);
  }
  return new Request(url, { method: "POST", headers, body: JSON.stringify(body) });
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

test("GRP-1: a key package is accepted only at its path and method", async () => {
  const accepted = await router.handle(await post(await keyPackage({ id: "kp1", member: d1 })));
  expect(accepted.status).toBe(201);
  expect(await accepted.text()).toBe("");

  const get = await router.handle(new Request(`${ORIGIN}${PATH}`, { headers: { authorization: `Bearer ${d1.token}` } }));
  expect(get.status).toBe(405);

  const wrongPath = await router.handle(await post(await keyPackage({ id: "kp2", member: d1 }), d1.token, "/v1/services/p1/key-package"));
  expect(wrongPath.status).toBe(404);

  // The accepted key package is stored in the state `available` and without a
  // taker, and the record holds no connection token.
  const stored = expectValue(await records.read("key-package", "a1/kp1"));
  expect(JSON.parse(stored)).toEqual({
    id: "kp1",
    account: "a1",
    deviceId: "d1",
    leaf: JSON.stringify({ signature_key: d1.signatureKey }),
    signatureKey: d1.signatureKey,
    state: "available",
    taker: null,
    mls: null,
  });
  expect(stored.includes(d1.token)).toBe(false);
  expect(expectValue(await pool.available("a1")).map((item) => item.id)).toEqual(["kp1"]);
  expect(expectValue(await pool.taken("a1", "d1"))).toEqual([]);
});

test("GRP-2: an invalid version, suite or signature gets 400", async () => {
  const version = await router.handle(await post(await keyPackage({ id: "kp1", member: d1, version: "mls11" })));
  expect(version.status).toBe(400);
  expect(await problemOf(version)).toEqual({
    title: "Invalid key package",
    status: 400,
    detail: "The protocol version or the cipher suite is not valid.",
  });

  const suite = await router.handle(await post(await keyPackage({ id: "kp1", member: d1, suite: "0x0002" })));
  expect(suite.status).toBe(400);
  expect((await problemOf(suite)).detail).toBe("The protocol version or the cipher suite is not valid.");

  // The key package is signed by a key that is not the signature key of its leaf.
  const signature = await router.handle(await post(await keyPackage({ id: "kp1", member: d1, signer: d2.key })));
  expect(signature.status).toBe(400);
  expect(await problemOf(signature)).toEqual({
    title: "Invalid key package",
    status: 400,
    detail: "The signature of the key package is not valid.",
  });

  // A body that is not a key package is refused as well.
  const malformed = await router.handle(await post({ id: "kp1", leaf: { signature_key: d1.signatureKey } }));
  expect(malformed.status).toBe(400);
  expect((await problemOf(malformed)).detail).toBe("The body of the request is not a key package.");

  expect(expectValue(await pool.available("a1"))).toEqual([]);
});

test("GRP-3: an unbound credential gets 403", async () => {
  const unbound = { title: "Unbound credential", status: 403, detail: "The credential of the leaf does not bind the signature key." };

  // The credential is the token of another member of the account, and the token of a member of another account.
  const sameAccount = await router.handle(await post(await keyPackage({ id: "kp1", member: d1, credential: d2.token })));
  expect(sameAccount.status).toBe(403);
  expect(await problemOf(sameAccount)).toEqual(unbound);

  const otherAccount = await router.handle(await post(await keyPackage({ id: "kp1", member: d1, credential: other.token })));
  expect(otherAccount.status).toBe(403);
  expect(await problemOf(otherAccount)).toEqual(unbound);

  // The credential has no `cnf.jkt` claim for the leaf.
  const without = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr" });
  const noClaim = await router.handle(await post(await keyPackage({ id: "kp1", member: d1, credential: without })));
  expect(noClaim.status).toBe(403);
  expect(await problemOf(noClaim)).toEqual(unbound);

  expect(expectValue(await pool.available("a1"))).toEqual([]);
});

test("GRP-4: a sixth key package gets 429", async () => {
  for (let number = 1; number <= 5; number += 1) {
    const accepted = await router.handle(await post(await keyPackage({ id: `kp${number}`, member: d1 })));
    expect(accepted.status).toBe(201);
  }

  const sixth = await router.handle(await post(await keyPackage({ id: "kp6", member: d1 })));
  expect(sixth.status).toBe(429);
  expect(sixth.headers.get("retry-after")).toBe("1");
  expect(await problemOf(sixth)).toEqual({
    title: "Too many key packages",
    status: 429,
    detail: "The member has 5 available key packages.",
  });

  const available = expectValue(await pool.available("a1"));
  expect(available.filter((item) => item.deviceId === "d1")).toHaveLength(5);
  expect(available.every((item) => item.state === "available" && item.taker === null)).toBe(true);

  // The limit is the limit of one device: another device of the account is not refused.
  const otherDevice = await router.handle(await post(await keyPackage({ id: "kp7", member: d2 })));
  expect(otherDevice.status).toBe(201);
  expect(expectValue(await pool.available("a1"))).toHaveLength(6);

  // A key package that is no longer available does not count, and a key package whose identifier exists is refused.
  const first = available.find((item) => item.id === "kp1");
  if (first === undefined) throw new Error("The pool does not hold the key package kp1.");
  const taken: KeyPackage = { ...first, state: "taken", taker: "d2" };
  expect(expectValue(await pool.setState(taken))).toBeUndefined();
  expect(expectValue(await pool.taken("a1", "d2")).map((item) => item.id)).toEqual(["kp1"]);
  expect(expectValue(await pool.available("a1")).map((item) => item.id)).not.toContain("kp1");

  const again = await router.handle(await post(await keyPackage({ id: "kp6", member: d1 })));
  expect(again.status).toBe(201);
  const duplicate = await router.handle(await post(await keyPackage({ id: "kp7", member: d2 })));
  expect(duplicate.status).toBe(409);
  expect((await problemOf(duplicate)).detail).toBe("The key package exists already.");

  // A restart of the gateway keeps the pool: a second store on the same directory reads the same list.
  const reopened = await openRecordStore(dataDir, dataKey);
  if (!reopened.ok) throw new Error("The record store of the test cannot be opened again.");
  const afterRestart = expectValue(await openKeyPackagePool(reopened.value).available("a1"));
  expect(afterRestart.filter((item) => item.deviceId === "d1" && item.state === "available")).toHaveLength(5);
  expect(afterRestart.map((item) => item.id)).toEqual(["kp2", "kp3", "kp4", "kp5", "kp6", "kp7"]);
});

test("GRP-1: a request without a connection token gets 401", async () => {
  const body = await keyPackage({ id: "kp1", member: d1 });

  const without = await router.handle(await post(body, null));
  expect(without.status).toBe(401);
  expect(await problemOf(without)).toEqual({
    title: "Unauthorized",
    status: 401,
    detail: "The connection token is absent or not valid.",
  });

  const invalid = await router.handle(await post(body, "not-a-token"));
  expect(invalid.status).toBe(401);

  expect(expectValue(await pool.available("a1"))).toEqual([]);
});
