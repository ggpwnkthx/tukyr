import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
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
import { createServer, stopGateway, trackOpenSessions } from "../src/main.ts";
import { registerDevice } from "../src/push/devices.ts";
import type { Outcome } from "../src/result.ts";
import {
  acceptSession,
  attachSocket,
  authenticateSession,
  type Session,
  type SessionSocket,
} from "../src/session/handshake.ts";
import { startHeartbeat } from "../src/session/heartbeat.ts";
import { createSessionRegistry, type SessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;
const CONNECT_URL = `${ORIGIN}/v1/connect`;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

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

/** A gateway that listens on the loopback interface and registers devices. */
interface Gateway {
  server: { listen(port: number): Promise<void>; stop(): Promise<void> };
  /** The address of the gateway: `http://127.0.0.1` and the port. */
  address: string;
  router: Router;
  devices: DeviceStore;
  registry: SessionRegistry;
  readiness: Readiness;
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
let member: MemberKey;
let token: string;
let proofs: number;
let directories: string[];
let servers: Gateway["server"][];

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  config = value(loadConfig(environment.env));
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);

  member = await memberKey();
  token = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  proofs = 0;
  directories = [];
  servers = [];
});

afterEach(async () => {
  mock.restore();
  for (const server of servers) await server.stop();
  await issuer.close();
  environment.cleanup();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/** A port of the loopback interface that no server listens on. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 204 }) });
  const port = probe.port;
  await probe.stop(true);
  if (typeof port !== "number") throw new Error("The test found no free port.");
  return port;
}

/** Starts a gateway over a new data directory, with the real checks of the token and of the proof. */
async function startGateway(): Promise<Gateway> {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-shutdown-"));
  directories.push(directory);
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = value(await openRecordStore(directory, dataKey));
  const devices: DeviceStore = value(await openDeviceStore(records, dataKey));
  const registry = trackOpenSessions(createSessionRegistry());
  const router = createRouter();
  const check = createTokenCheck(config, keys, clock);
  const possession = createProofCheck(check, clock);
  registerDevice(router, devices, check, possession, config, records);

  const readiness: Readiness = { alive: true, ready: true, issuerReadable: true };
  const server = createServer(config, router, readiness);
  servers.push(server);
  const port = await freePort();
  await server.listen(port);
  return { server, address: `http://127.0.0.1:${port}`, router, devices, registry, readiness };
}

/** Registers a device for account `a1` and gives the answer of the gateway. */
async function register(gateway: Gateway, body: unknown): Promise<Response> {
  proofs += 1;
  const proof = await member.sign({
    htm: "POST",
    htu: REGISTRATION_URL,
    iat: clock.now(),
    jti: `proof-${proofs}`,
    ath: await hash(token),
  });
  return gateway.router.handle(
    new Request(REGISTRATION_URL, {
      method: "POST",
      headers: { authorization: `DPoP ${token}`, dpop: proof, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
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
 * Opens a session of a device of account `a1` and keeps it in the registry.
 *
 * The session goes through `acceptSession` and `authenticateSession` with the
 * connection token of the account and a proof of possession for the upgrade
 * request, and its socket records what it sends and how it closes.
 */
async function openSession(gateway: Gateway, deviceId: string): Promise<OpenSession> {
  const request = new Request(CONNECT_URL, { headers: { upgrade: "websocket" } });
  const accepted = await acceptSession(request, config, clock);
  if (!accepted.ok) throw new Error("The gateway does not accept the session of the test.");
  const session = accepted.value;
  const socket = recordingSocket();
  attachSocket(session, socket);
  const authenticated = await authenticateSession(
    session,
    {
      type: "authenticate",
      token,
      device_id: deviceId,
      proof: await member.sign({
        htm: "GET",
        htu: CONNECT_URL,
        iat: clock.now(),
        jti: crypto.randomUUID(),
        ath: await hash(token),
      }),
    },
    config,
    keys,
    clock,
    gateway.devices,
  );
  if (!authenticated.ok) throw new Error("The gateway does not authenticate the session of the test.");
  gateway.registry.add(session);
  return { session, socket };
}

/** Tells whether the gateway answers a request to the path `/healthz`. */
async function answers(gateway: Gateway): Promise<boolean> {
  try {
    const answer = await fetch(`${gateway.address}/healthz`);
    return answer.status === 200;
  } catch {
    return false;
  }
}

test("GTW-14: the in-flight requests finish before the stop", async () => {
  const gateway = await startGateway();
  expect(await answers(gateway)).toBe(true);

  // One request is in flight: its handler waits for the gate.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = (): void => undefined;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  gateway.router.add("GET", "/slow", async () => {
    started();
    await gate;
    return new Response("finished", { status: 200 });
  });

  const inFlight = fetch(`${gateway.address}/slow`);
  // The test does not wait for a handler that never starts.
  await Promise.race([begun, inFlight.catch(() => undefined)]);

  let settled = false;
  const stopping = stopGateway(gateway.server, gateway.registry).then((outcome) => {
    settled = true;
    return outcome;
  });

  try {
    // The gateway accepts no new request, and it does not stop while the request is in flight.
    expect(gateway.readiness.ready).toBe(false);
    await Bun.sleep(20);
    expect(settled).toBe(false);
    expect(await answers(gateway)).toBe(false);
  } finally {
    release();
  }

  // The request in flight is answered with status 200, and the gateway stops after the answer.
  const answer = await inFlight;
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("finished");
  expect(await stopping).toEqual({ kind: "success", ok: true, value: 0 });
  expect(settled).toBe(true);
  expect(await answers(gateway)).toBe(false);
});

test("GTW-15: every open session closes with code 1012", async () => {
  const gateway = await startGateway();
  expect((await register(gateway, clientDevice("d1", "https://push.test/e1"))).status).toBe(201);
  expect((await register(gateway, clientDevice("d2", "https://push.test/e2"))).status).toBe(201);
  const first = await openSession(gateway, "d1");
  const second = await openSession(gateway, "d2");
  expect(gateway.registry.ofAccount("a1")).toEqual([first.session, second.session]);

  // The test stands in for the timer of the runtime: it keeps the tick of each heartbeat and the handle of the timer.
  const ticks: Array<() => void> = [];
  const cleared: unknown[] = [];
  const fakeSetInterval = ((handler: Bun.TimerHandler): ReturnType<typeof setInterval> => {
    ticks.push(handler as () => void);
    return ticks.length as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  spyOn(globalThis, "setInterval").mockImplementation(fakeSetInterval);
  spyOn(globalThis, "clearInterval").mockImplementation((timer) => {
    cleared.push(timer);
  });
  startHeartbeat(first.session, clock, config);
  startHeartbeat(second.session, clock, config);
  expect(ticks).toHaveLength(2);
  expect(cleared).toEqual([]);

  expect(await stopGateway(gateway.server, gateway.registry)).toEqual({ kind: "success", ok: true, value: 2 });

  // Each session was closed with code 1012, and the registry holds no session.
  expect(first.socket.codes).toEqual([1012]);
  expect(second.socket.codes).toEqual([1012]);
  expect(first.session.state).toBe("closed");
  expect(second.session.state).toBe("closed");
  expect(gateway.registry.ofAccount("a1")).toEqual([]);
  expect(gateway.registry.ofDevice("a1", "d1")).toEqual([]);

  // The stop starts no timer, and the heartbeat of each closed session clears its timer at its next tick.
  expect(ticks).toHaveLength(2);
  for (const tick of ticks) tick();
  expect(cleared).toEqual([1, 2]);

  // A stop of a gateway without an open session closes no session.
  expect(await stopGateway(gateway.server, gateway.registry)).toEqual({ kind: "success", ok: true, value: 0 });

  // A registry whose open sessions the stop cannot read gives a failure, and then nothing is stopped.
  let stopped = false;
  const unreadable = await stopGateway(
    {
      async stop(): Promise<void> {
        stopped = true;
      },
    },
    createSessionRegistry(),
  );
  expect(unreadable.ok).toBe(false);
  expect(unreadable.kind).toBe("failure");
  expect(stopped).toBe(false);
});
