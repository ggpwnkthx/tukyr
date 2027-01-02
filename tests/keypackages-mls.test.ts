import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createGatewayKey } from "../src/auth/minted.ts";
import { createRegistrationChecks } from "../src/auth/registration.ts";
import { createTokenCheck, type TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { openEventLog } from "../src/groups/events.ts";
import { openGroupStore, type GroupRecord } from "../src/groups/groups.ts";
import { keyPackageRoutes, openKeyPackagePool, serviceKeyPackages, type KeyPackagePool } from "../src/groups/keypackages.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import type { MessageRecord } from "../src/messaging/publish.ts";
import { addPendingEvent, pendingEventsOf } from "../src/messaging/queue.ts";
import { registerDevice } from "../src/push/devices.ts";
import { createAlertPublisher, type PushResult, type PushSender } from "../src/push/fallback.ts";
import { success, type Outcome } from "../src/result.ts";
import { acceptSession, authenticateSession } from "../src/session/handshake.ts";
import { createSessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const PUBLISH_PATH = "/v1/services/p1/key-packages";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;
const CONNECT_URL = `${ORIGIN}/v1/connect`;

/** The text that a test publishes as the member `mls` of a key package. */
const MLS = "bWxz";

/** The largest number of characters of the member `mls` of a key package. */
const MLS_LIMIT = 8192;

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
  return new Request(`${ORIGIN}/v1/accounts/${account}/key-packages`, { headers: await headersOf("GET", `${ORIGIN}/v1/accounts/${account}/key-packages`, token) });
}

/** A registration of a device with a token and a valid proof of possession of the key of the member. */
async function registration(member: Member, body: unknown, token: string = member.token): Promise<Request> {
  const proof = await member.key.proof({ method: "POST", url: REGISTRATION_URL, token }, clock);
  return new Request(REGISTRATION_URL, {
    method: "POST",
    headers: { authorization: `DPoP ${token}`, dpop: proof, "content-type": "application/json" },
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

test("PSH-54: a client device needs no push destination", async () => {
  // A device of the platform `none` that registers a key package is a client, and its record holds no device token.
  const accepted = await router.handle(await registration(d1, { device_id: "d1", platform: "none", key_packages: ["k1"] }));
  expect(accepted.status).toBe(201);
  expect(await accepted.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });
  expect(expectValue(await devices.read("a1/d1"))).toEqual({
    account: "a1",
    deviceId: "d1",
    platform: "none",
    kind: "client",
    token: null,
    keyPackages: ["k1"],
  });

  // A session of the device opens.
  const session = expectValue(await acceptSession(new Request(CONNECT_URL, { headers: { upgrade: "websocket" } }), config, clock));
  const proof = await d1.key.proof({ method: "GET", url: CONNECT_URL, token: d1.token }, clock);
  const opened = await authenticateSession(session, { type: "authenticate", token: d1.token, device_id: "d1", proof }, config, keys, clock, devices);
  expect(opened.ok).toBe(true);
  expect(session.state).toBe("open");
  expect(session.member).toBe("d1");

  // The device is a member of a group and has no session: the message stays in its queue, it gets no message alert
  // and no offline alert, and no error is logged.
  const groups = openGroupStore(records);
  const group: GroupRecord = { id: "g1", kind: "device", accounts: ["a1"], service: null, epoch: 0, members: ["d1"], broken: false };
  expect((await groups.create(group)).ok).toBe(true);
  const message: MessageRecord = {
    id: "m1",
    sender: "d1",
    recipient: "a1",
    channel: "device",
    groupId: "g1",
    topic: "alerts",
    sequence: 1,
    expiresAt: NOW + 3600,
    message: "aGk",
  };
  const event = expectValue(await openEventLog(records).append("g1", "message", 0, "d1", message.message));
  expect((await records.write("message", "g1/m1", JSON.stringify(message))).ok).toBe(true);
  const queued = await addPendingEvent(records, group, {
    account: "a1",
    deviceId: "d1",
    groupId: "g1",
    number: event.number,
    messageId: "m1",
    topic: "alerts",
    sequence: 1,
    expiresAt: message.expiresAt,
  });
  expect(queued.ok).toBe(true);

  const sent: string[] = [];
  const sender: PushSender = {
    async send(device: DeviceRecord): Promise<Outcome<PushResult>> {
      sent.push(device.deviceId);
      return success({ result: "sent", reason: null, status: 201, retryAfter: null });
    },
  };
  const revocations = expectValue(await openRevocationStore(records));
  const publish = createAlertPublisher(
    records,
    createSessionRegistry(),
    devices,
    new Map<string, PushSender>([["webpush", sender]]),
    revocations,
    clock,
    (id) => groups.read(id),
  );
  const lines: string[] = [];
  const logged = spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    await publish(message);
  } finally {
    logged.mockRestore();
  }
  expect(sent).toEqual([]);
  expect(expectValue(await records.list("alert-request"))).toEqual([]);
  expect(expectValue(await pendingEventsOf(records, "a1", "d1")).map((pending) => pending.messageId)).toEqual(["m1"]);
  expect(lines.filter((line) => line.includes('"level":"error"'))).toEqual([]);

  // The first registration of a device with a registration token works in the same way.
  const own = await createGatewayKey(ORIGIN);
  const minting: IssuerKeys = { ...keys, own };
  const token = expectValue(
    await own.mint(
      { subject: "a2", audience: config.oidcAudience, scope: "device_registration", jkt: d2.key.thumbprint, expiresAt: NOW + 60, deviceId: "d2" },
      clock,
    ),
  );
  const first = createRouter();
  registerDevice(
    first,
    devices,
    check,
    createProofCheck(check, clock),
    config,
    records,
    undefined,
    undefined,
    createRegistrationChecks(minting, config, clock, revocations),
  );
  const registered = await first.handle(await registration(d2, { device_id: "d2", platform: "none", key_packages: ["k2"] }, token));
  expect(registered.status).toBe(201);
  expect(await registered.json()).toEqual({ status: 201, kind: "client", device_id: "d2" });
  expect(expectValue(await devices.read("a2/d2"))).toEqual({
    account: "a2",
    deviceId: "d2",
    platform: "none",
    kind: "client",
    token: null,
    keyPackages: ["k2"],
  });
});
