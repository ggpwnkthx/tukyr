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
import { registerDevice, removeDevice } from "../src/push/devices.ts";
import type { Outcome } from "../src/result.ts";
import {
  acceptSession,
  attachSocket,
  authenticateSession,
  type Session,
  type SessionSocket,
} from "../src/session/handshake.ts";
import { createSessionRegistry, type SessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;
const CONNECT_URL = `${ORIGIN}/v1/connect`;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The key of RFC 6455 of the upgrade request of a session. */
const WEBSOCKET_KEY = "dGhlLWtleS1vZi10aGUtdGVzdHM=";

/**
 * The device token of a valid web push subscription: the JSON text of the
 * `endpoint` and the `keys` object. The `p256dh` key is the 65 byte public key
 * of the test VAPID key pair.
 *
 * Every device of the tests has its own endpoint, because a registration whose
 * token is the token of a device of another account removes that device.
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

/** The record of one pending event of a device, as a message to the device without a session leaves it. */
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

/** A gateway whose routes are the registration and the removal of a device. */
interface Gateway {
  router: Router;
  devices: DeviceStore;
  records: RecordStore;
  registry: SessionRegistry;
}

/** A member of the tests: its signature key and its connection token. */
interface Member {
  key: MemberKey;
  token: string;
}

/** A socket that records the frames of a session and the codes with which it closes. */
interface RecordingSocket extends SessionSocket {
  sent: object[];
  codes: number[];
}

/** An open session of a device, with the socket that records how it closes. */
interface OpenSession {
  session: Session;
  socket: RecordingSocket;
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
  const directory = mkdtempSync(join(tmpdir(), "tukyr-removal-"));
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
  const registry = createSessionRegistry();
  const router = createRouter();
  const check = createTokenCheck(config, keys, clock);
  const possession = createProofCheck(check, clock);
  registerDevice(router, devices, check, possession, config, records);
  removeDevice(router, devices, check, possession, registry, records);
  return { router, devices, records, registry };
}

/** The member of an account of the tests. */
function memberOf(account: string): Member {
  const member = members.get(account);
  if (member === undefined) throw new Error(`The test has no member of the account ${account}.`);
  return member;
}

/** The connection token of a member of the tests. */
function tokenOf(account: string): string {
  return memberOf(account).token;
}

/** The proof of possession of a member for a request. */
async function proofOf(account: string, method: string, url: string): Promise<string> {
  const member = memberOf(account);
  proofs += 1;
  return member.key.sign({
    htm: method,
    htu: url,
    iat: clock.now(),
    jti: `proof-${proofs}`,
    ath: await hash(member.token),
  });
}

/** A registration with the connection token of the account and a valid proof of possession. */
async function registrationRequest(account: string, body: unknown): Promise<Request> {
  return new Request(REGISTRATION_URL, {
    method: "POST",
    headers: {
      authorization: `DPoP ${tokenOf(account)}`,
      dpop: await proofOf(account, "POST", REGISTRATION_URL),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** The URL of the removal of a device. */
function removalUrl(deviceId: string): string {
  return `${ORIGIN}/v1/devices/${deviceId}`;
}

/** A removal with the connection token of the account and a valid proof of possession. */
async function removalRequest(account: string, deviceId: string): Promise<Request> {
  const url = removalUrl(deviceId);
  return new Request(url, {
    method: "DELETE",
    headers: { authorization: `DPoP ${tokenOf(account)}`, dpop: await proofOf(account, "DELETE", url) },
  });
}

/** Registers a device for an account and gives the answer of the gateway. */
async function register(gateway: Gateway, account: string, body: unknown): Promise<Response> {
  return gateway.router.handle(await registrationRequest(account, body));
}

/** Removes a device of an account and gives the answer of the gateway. */
async function remove(gateway: Gateway, account: string, deviceId: string): Promise<Response> {
  return gateway.router.handle(await removalRequest(account, deviceId));
}

/** The device identifiers of the devices of an account. */
async function deviceIds(gateway: Gateway, account: string): Promise<string[]> {
  return value(await gateway.devices.list(account)).map((device) => device.deviceId);
}

/** The identifiers of the records of the pending events that the queue holds. */
async function pendingEvents(gateway: Gateway): Promise<string[]> {
  return value(await gateway.records.list("pending-event"));
}

function recordingSocket(): RecordingSocket {
  const sent: object[] = [];
  const codes: number[] = [];
  return {
    sent,
    codes,
    send(text: string): void {
      sent.push(JSON.parse(text) as object);
    },
    close(code: number): void {
      codes.push(code);
    },
  };
}

/**
 * Opens a session of a device of an account and keeps it in the registry.
 *
 * The session goes through `acceptSession` and `authenticateSession` with the
 * connection token of the account and a proof of possession for the upgrade
 * request, and its socket records what it sends and how it closes.
 */
async function openSession(gateway: Gateway, account: string, deviceId: string): Promise<OpenSession> {
  const request = new Request(CONNECT_URL, { headers: { upgrade: "websocket", "sec-websocket-key": WEBSOCKET_KEY } });
  const accepted = await acceptSession(request, config, clock);
  if (!accepted.ok) throw new Error("The gateway does not accept the session of the test.");
  const session = accepted.value;
  const socket = recordingSocket();
  attachSocket(session, socket);
  const authenticated = await authenticateSession(
    session,
    { type: "authenticate", token: tokenOf(account), device_id: deviceId, proof: await proofOf(account, "GET", CONNECT_URL) },
    config,
    keys,
    clock,
    gateway.devices,
  );
  if (!authenticated.ok) throw new Error("The gateway does not authenticate the session of the test.");
  gateway.registry.add(session);
  return { session, socket };
}

test("PSH-7: a removal is accepted only at its path and method", async () => {
  const gateway = await createGateway();
  expect((await register(gateway, "a1", clientDevice("d1", "https://push.test/e1"))).status).toBe(201);

  // The path of a removal has the method DELETE and no other method.
  const post = await gateway.router.handle(new Request(removalUrl("d1"), { method: "POST" }));
  expect(post.status).toBe(405);
  expect(post.headers.get("allow")).toBe("DELETE");
  const get = await gateway.router.handle(new Request(removalUrl("d1"), { method: "GET" }));
  expect(get.status).toBe(405);

  // A removal is accepted nowhere else: not at the path of the registration and not at a path with one segment less.
  const atRegistration = await gateway.router.handle(
    new Request(REGISTRATION_URL, { method: "DELETE", headers: { authorization: `DPoP ${tokenOf("a1")}` } }),
  );
  expect(atRegistration.status).toBe(405);
  expect(atRegistration.headers.get("allow")).toBe("POST");
  const otherPath = await gateway.router.handle(
    new Request(`${ORIGIN}/v1/device/d1`, {
      method: "DELETE",
      headers: { authorization: `DPoP ${tokenOf("a1")}` },
    }),
  );
  expect(otherPath.status).toBe(404);

  // A removal without a valid connection token or without a valid proof of possession is not accepted.
  const withoutToken = await gateway.router.handle(new Request(removalUrl("d1"), { method: "DELETE" }));
  expect(withoutToken.status).toBe(401);
  const withoutProof = await gateway.router.handle(
    new Request(removalUrl("d1"), { method: "DELETE", headers: { authorization: `DPoP ${tokenOf("a1")}` } }),
  );
  expect(withoutProof.status).toBe(401);
  // A proof of possession of the registration is not a proof of the removal.
  const wrongProof = await gateway.router.handle(
    new Request(removalUrl("d1"), {
      method: "DELETE",
      headers: { authorization: `DPoP ${tokenOf("a1")}`, dpop: await proofOf("a1", "POST", REGISTRATION_URL) },
    }),
  );
  expect(wrongProof.status).toBe(401);

  expect(await deviceIds(gateway, "a1")).toEqual(["d1"]);
});

test("PSH-8: a removal of an unknown device gets 404", async () => {
  const gateway = await createGateway();

  const unknown = await remove(gateway, "a1", "unknown");
  expect(unknown.status).toBe(404);
  expect(unknown.headers.get("content-type")).toBe("application/problem+json");

  // The device of another account is unknown to the account of the token.
  expect((await register(gateway, "a1", clientDevice("d1", "https://push.test/e1"))).status).toBe(201);
  const otherAccount = await remove(gateway, "a2", "d1");
  expect(otherAccount.status).toBe(404);
  expect(await deviceIds(gateway, "a1")).toEqual(["d1"]);
  expect(await deviceIds(gateway, "a2")).toEqual([]);

  // The account of the token cannot name a device of another account through an encoded slash.
  const encoded = await remove(gateway, "a2", "..%2Fa1%2Fd1");
  expect(encoded.status).toBe(404);
  expect(await deviceIds(gateway, "a1")).toEqual(["d1"]);
});

test("PSH-9: a removed device leaves no pending event", async () => {
  const gateway = await createGateway();
  expect((await register(gateway, "a1", clientDevice("d1", "https://push.test/e1"))).status).toBe(201);
  expect((await register(gateway, "a1", clientDevice("d2", "https://push.test/e2"))).status).toBe(201);
  expect((await register(gateway, "a2", clientDevice("d3", "https://push.test/e3"))).status).toBe(201);

  // A message to `d1` of `a1` without a session leaves a pending event of the device in the queue.
  // The queue holds two events of `d1` of `a1`, an event of another device of `a1` and an event of a device of `a2`.
  const events = [
    gateway.records.write("pending-event", "a1/d1/g1/1", pendingEvent("a1", "d1", 1)),
    gateway.records.write("pending-event", "a1/d1/g1/2", pendingEvent("a1", "d1", 2)),
    gateway.records.write("pending-event", "a1/d2/g1/1", pendingEvent("a1", "d2", 1)),
    gateway.records.write("pending-event", "a2/d3/g1/1", pendingEvent("a2", "d3", 1)),
  ];
  for (const written of await Promise.all(events)) expect(written.ok).toBe(true);
  expect(await pendingEvents(gateway)).toEqual(["a1/d1/g1/1", "a1/d1/g1/2", "a1/d2/g1/1", "a2/d3/g1/1"]);

  const open = await openSession(gateway, "a1", "d1");
  const other = await openSession(gateway, "a1", "d2");
  expect(gateway.registry.ofDevice("a1", "d1")).toEqual([open.session]);
  expect(gateway.registry.ofDevice("a2", "d3")).toEqual([]);

  const answer = await remove(gateway, "a1", "d1");
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("");

  // The record of the device is gone, the queue holds no pending event of the device and the registry no session of it.
  const record = await gateway.devices.read("a1/d1");
  expect(record.ok).toBe(false);
  expect(await deviceIds(gateway, "a1")).toEqual(["d2"]);
  expect(await pendingEvents(gateway)).toEqual(["a1/d2/g1/1", "a2/d3/g1/1"]);
  expect(gateway.registry.ofDevice("a1", "d1")).toEqual([]);
  expect(gateway.registry.ofAccount("a1")).toEqual([other.session]);

  // The sessions of the device were closed before the answer, with the code of a device that is not permitted.
  expect(open.session.state).toBe("closed");
  expect(open.socket.codes).toEqual([4403]);
  expect(other.session.state).toBe("open");
  expect(other.socket.codes).toEqual([]);

  // The removal of a device that is removed gets 404.
  expect((await remove(gateway, "a1", "d1")).status).toBe(404);
});
