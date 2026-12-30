import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { attachSocket, type Session, type SessionSocket } from "../src/session/handshake.ts";
import {
  closeSessionsOfAccount,
  closeSessionsOfDevice,
  createSessionRegistry,
  readSessionFrame,
  sessionRoutes,
  upgradeSession,
  type SessionRegistry,
} from "../src/session/registry.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const GATEWAY = "https://gateway.test";
const CONNECT_URL = `${GATEWAY}/v1/connect`;

/** The key of RFC 6455 that turns the key of a request into the key of the answer. */
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** The key of the upgrade requests of the tests. */
const WEBSOCKET_KEY = "dGhlLWtleS1vZi10aGUtdGVzdHM=";

let clock: Clock;
let issuer: TestIssuer;
let keys: IssuerKeys;
let gateway: Gateway;
let member: MemberKey;
const opened: Gateway[] = [];

/** The parts of a gateway that a test of the sessions uses. */
interface Gateway {
  config: Config;
  devices: DeviceStore;
  revocations: RevocationStore;
  registry: SessionRegistry;
  router: Router;
  environment: TestEnv;
}

/** A socket that records the frames of a session and the codes with which it closes. */
interface RecordingSocket extends SessionSocket {
  sent: object[];
  codes: number[];
}

/** A session in the state `waiting` whose socket records what it sends and how it closes. */
interface TestSession {
  session: Session;
  socket: RecordingSocket;
}

/** A session on a real WebSocket that goes through the route of `/v1/connect`. */
interface LiveSession {
  send(frame: object): void;
  /** The next frame that the gateway sent. */
  next(): Promise<Record<string, unknown>>;
  /** Waits until the gateway read the frames that the session sent. */
  settled(): Promise<void>;
  /** The code with which the gateway closed the session. */
  closed(): Promise<number>;
  stop(): Promise<void>;
}

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);
  member = await createMemberKey();
  gateway = await openGateway();
});

afterEach(async () => {
  for (const each of opened) each.environment.cleanup();
  opened.length = 0;
  await issuer.close();
});

/**
 * Opens a gateway whose token issuer is the test issuer.
 *
 * The device store holds the client device `d1` of the account `a1`, the
 * client device `d2` of the account `a2` and the notifier `n1` of the account
 * `a1`. The publish policy of the environment names the service `p1`.
 */
async function openGateway(overrides: Record<string, string | undefined> = {}): Promise<Gateway> {
  const environment = createTestEnv({ OIDC_ISSUER: issuer.url, ...overrides });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  const config = loaded.value;

  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = await openRecordStore(config.dataDir, dataKey);
  if (!records.ok) throw new Error("The record store of the test cannot be opened.");
  const deviceStore = await openDeviceStore(records.value, dataKey);
  if (!deviceStore.ok) throw new Error("The device store of the test cannot be opened.");
  const revocationStore = await openRevocationStore(records.value);
  if (!revocationStore.ok) throw new Error("The revocation store of the test cannot be opened.");

  const devices = deviceStore.value;
  for (const record of [
    { account: "a1", deviceId: "d1", platform: "webpush", kind: "client", token: "device-token-1", keyPackages: ["key-package-1"] },
    { account: "a2", deviceId: "d2", platform: "webpush", kind: "client", token: "device-token-2", keyPackages: ["key-package-2"] },
    { account: "a1", deviceId: "n1", platform: "webpush", kind: "notifier", token: "device-token-3", keyPackages: [] },
  ]) {
    expect((await devices.save(record)).ok).toBe(true);
  }

  const registry = createSessionRegistry();
  const router = createRouter();
  sessionRoutes(router, config, devices, revocationStore.value, keys, clock, registry);
  const each: Gateway = { config, devices, revocations: revocationStore.value, registry, router, environment };
  opened.push(each);
  return each;
}

/** The claims of a valid token of account `a1`, which is bound to the key of the member. */
function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint }, ...overrides };
}

/** An `authenticate` frame with a valid proof of possession for its connection token. */
async function authenticateFrame(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = typeof fields.token === "string" ? fields.token : "";
  return { type: "authenticate", ...fields, proof: await member.proof({ method: "GET", url: CONNECT_URL, token }, clock) };
}

/** An upgrade request to the gateway on an encrypted connection. */
function upgradeRequest(path = "/v1/connect", headers: Record<string, string> = {}): Request {
  return new Request(`${GATEWAY}${path}`, {
    headers: { upgrade: "websocket", "sec-websocket-key": WEBSOCKET_KEY, ...headers },
  });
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
 * A session in the state `waiting` that the route of the gateway accepted.
 *
 * The server of the test takes the session of the answer of the handshake and
 * gives it a socket that records what it sends and how it closes.
 */
async function waitingSession(each: Gateway = gateway): Promise<TestSession> {
  const request = upgradeRequest();
  const answer = await each.router.handle(request);
  let accepted: Session | undefined;
  const upgraded = upgradeSession(request, answer, {
    upgrade(_request: Request, options: { data: Session }): boolean {
      accepted = options.data;
      return true;
    },
  });
  if (answer.status !== 101 || !upgraded || accepted === undefined) {
    throw new Error("The route of the gateway does not accept the session.");
  }
  const socket = recordingSocket();
  attachSocket(accepted, socket);
  return { session: accepted, socket };
}

/** Reads an `authenticate` frame on a session, as the route of the gateway reads it. */
async function authenticate(each: Gateway, target: TestSession, fields: Record<string, unknown>): Promise<Outcome<Session>> {
  return readSessionFrame(target.session, JSON.stringify(await authenticateFrame(fields)));
}

/** Opens a session of the client device `d1` of the account `a1` through the route of the gateway. */
async function openSession(each: Gateway = gateway): Promise<TestSession> {
  const target = await waitingSession(each);
  expectSession(await authenticate(each, target, { token: await issuer.token(validClaims()), device_id: "d1" }));
  return target;
}

/**
 * A session on a real WebSocket that goes through the route of the gateway.
 *
 * The server of the test stands in for the proxy that ends TLS: the gateway
 * sees the request on an encrypted connection. It answers a request with the
 * router, and it upgrades a request whose route answer is the answer of a
 * handshake, as the module of the registry describes it.
 */
async function liveSession(each: Gateway = gateway): Promise<LiveSession> {
  const server = Bun.serve<Session>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      const secure = new Request(`${GATEWAY}${new URL(request.url).pathname}`, { headers: request.headers });
      const response = await each.router.handle(secure);
      return upgradeSession(request, response, server) ? undefined : response;
    },
    websocket: {
      open(ws) {
        attachSocket(ws.data, ws);
      },
      message(ws, message) {
        if (typeof message === "string") reads.push(readSessionFrame(ws.data, message));
      },
      close(ws, code) {
        ws.data.close(code);
      },
    },
  });

  const reads: Promise<unknown>[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${server.port ?? 0}/v1/connect`);
  const frames: Record<string, unknown>[] = [];
  const waiting: ((frame: Record<string, unknown>) => void)[] = [];
  const closed = Promise.withResolvers<number>();
  socket.onmessage = (event: MessageEvent) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    const next = waiting.shift();
    if (next === undefined) {
      frames.push(frame);
    } else {
      next(frame);
    }
  };
  socket.onclose = (event: CloseEvent) => closed.resolve(event.code);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("The session of the test cannot be opened."));
    });
  } catch (error) {
    await server.stop(true);
    throw error;
  }

  return {
    send(frame: object): void {
      socket.send(JSON.stringify(frame));
    },

    next(): Promise<Record<string, unknown>> {
      const frame = frames.shift();
      if (frame !== undefined) return Promise.resolve(frame);
      return new Promise((resolve) => waiting.push(resolve));
    },

    async settled(): Promise<void> {
      await Promise.all(reads.splice(0));
    },

    closed(): Promise<number> {
      return closed.promise;
    },

    async stop(): Promise<void> {
      socket.close();
      await server.stop(true);
    },
  };
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectSession(outcome: Outcome<Session>): Session {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("SES-23: a session is bound to its account and device", async () => {
  const token = await issuer.token(validClaims());
  const target = await waitingSession();

  // Before the authenticate frame the registry holds no session, and the session sends no frame.
  expect(gateway.registry.ofAccount("a1")).toEqual([]);
  expect(target.socket.sent).toEqual([]);

  expectSession(await authenticate(gateway, target, { token, device_id: "d1" }));
  expect(target.session.state).toBe("open");
  expect(target.session.account).toBe("a1");
  expect(target.session.member).toBe("d1");
  expect(target.socket.sent).toEqual([
    { type: "authenticated", heartbeat_interval: 30, session_id: target.session.id, account: "a1", device_id: "d1" },
  ]);
  expect(target.socket.codes).toEqual([]);

  // The registry holds the session of the device and of the account, and no session of another account or device.
  expect(gateway.registry.ofDevice("a1", "d1")).toEqual([target.session]);
  expect(gateway.registry.ofAccount("a1")).toEqual([target.session]);
  expect(gateway.registry.ofDevice("a2", "d1")).toEqual([]);
  expect(gateway.registry.ofDevice("a1", "d2")).toEqual([]);
  expect(gateway.registry.ofAccount("a2")).toEqual([]);

  // The registry keeps no connection token.
  expect(JSON.stringify(gateway.registry)).not.toContain(token);
  expect(JSON.stringify(gateway.registry.ofAccount("a1"))).not.toContain(token);
  expect(JSON.stringify(target.socket.sent)).not.toContain(token);

  // The route of the sessions is the only route that the module adds.
  expect((await gateway.router.handle(upgradeRequest("/v1/socket"))).status).toBe(404);
  expect((await gateway.router.handle(new Request(`${GATEWAY}/v1/connect`, { method: "POST" }))).status).toBe(405);
  expect((await gateway.router.handle(new Request(`${GATEWAY}/v1/connect`))).status).toBe(400);
  expect((await gateway.router.handle(upgradeRequest("/v1/connect", { origin: "https://other.example" }))).status).toBe(403);
  expect(
    (await gateway.router.handle(new Request("http://gateway.test/v1/connect", { headers: { upgrade: "websocket" } }))).status,
  ).toBe(400);
  expect(
    (await gateway.router.handle(new Request(`${GATEWAY}/v1/connect`, { headers: { upgrade: "websocket" } }))).status,
  ).toBe(400);

  // The route answers an accepted request with the answer of the handshake, and the server upgrades the request with its session.
  const request = upgradeRequest();
  const answer = await gateway.router.handle(request);
  expect(answer.status).toBe(101);
  expect(answer.headers.get("upgrade")).toBe("websocket");
  expect(answer.headers.get("connection")).toBe("Upgrade");
  expect(answer.headers.get("sec-websocket-accept")).toBe(
    createHash("sha1").update(`${WEBSOCKET_KEY}${WEBSOCKET_GUID}`).digest("base64"),
  );
  const upgraded: Session[] = [];
  const server = {
    upgrade(_request: Request, options: { data: Session }): boolean {
      upgraded.push(options.data);
      return true;
    },
  };
  expect(upgradeSession(request, answer, server)).toBe(true);
  expect(upgraded).toHaveLength(1);
  expect(upgraded[0]?.state).toBe("waiting");
  // One answer upgrades one request.
  expect(upgradeSession(request, answer, server)).toBe(false);
  expect(upgraded).toHaveLength(1);
  // An answer of another route upgrades no request.
  expect(upgradeSession(request, await gateway.router.handle(upgradeRequest("/v1/socket")), server)).toBe(false);

  // A session on a real WebSocket goes through the route, and the registry keeps it.
  const live = await liveSession();
  try {
    live.send(await authenticateFrame({ token, device_id: "d1" }));
    const frame = await live.next();
    await live.settled();
    expect(frame).toEqual({
      type: "authenticated",
      heartbeat_interval: 30,
      session_id: expect.any(String),
      account: "a1",
      device_id: "d1",
    });
    const sessionId = String(frame.session_id);
    const ids = (): string[] => gateway.registry.ofDevice("a1", "d1").map((session) => session.id);
    expect(ids()).toContain(sessionId);
    expect(ids()).toHaveLength(2);

    // A second authenticate frame of the same member leaves one session of the connection in the registry.
    live.send(await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d1" }));
    expect(await live.next()).toEqual(frame);
    await live.settled();
    expect(ids().filter((id) => id === sessionId)).toHaveLength(1);
    expect(gateway.registry.ofAccount("a1")).toHaveLength(2);
  } finally {
    await live.stop();
  }
});

test("SES-24: a device of another account closes the session", async () => {
  const target = await waitingSession();

  // The device `d2` is registered to the account `a2`, and the token is a token of `a1`.
  const refused = expectFailure(
    await authenticate(gateway, target, { token: await issuer.token(validClaims()), device_id: "d2" }),
    "not_found",
  );
  expect(refused.message).toBe("The record does not exist.");
  expect(target.session.state).toBe("closed");
  expect(target.socket.codes).toEqual([4403]);
  expect(target.socket.sent).toEqual([]);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);
  expect(gateway.registry.ofDevice("a2", "d2")).toEqual([]);
  expect(gateway.registry.ofAccount("a2")).toEqual([]);

  // A device that no account knows closes the session as well.
  const unknown = await waitingSession();
  expectFailure(await authenticate(gateway, unknown, { token: await issuer.token(validClaims()), device_id: "d3" }), "not_found");
  expect(unknown.socket.codes).toEqual([4403]);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);

  // The device of the account of the token opens the session.
  const own = await openSession();
  expect(own.session.member).toBe("d1");
});

test("SES-25: a session without a device binds to its service", async () => {
  const target = await waitingSession();

  // The publish policy of the environment has a rule for the service `p1`, for the account `a1` and the topic `alerts`.
  expectSession(await authenticate(gateway, target, { token: await issuer.token(validClaims({ sub: "p1" })) }));
  expect(target.session.state).toBe("open");
  expect(target.session.account).toBe("p1");
  expect(target.session.member).toBe("service:p1");
  expect(target.socket.sent).toEqual([
    { type: "authenticated", heartbeat_interval: 30, session_id: target.session.id, account: "p1", device_id: null },
  ]);
  expect(target.socket.codes).toEqual([]);

  // The session is a session of the account of its token, and it is the session of no device.
  expect(gateway.registry.ofAccount("p1")).toEqual([target.session]);
  expect(gateway.registry.ofDevice("p1", "p1")).toEqual([]);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);
});

test("SES-26: a service without a rule closes the session", async () => {
  const empty = await openGateway({ PUBLISH_POLICY: "[]" });
  const target = await waitingSession(empty);

  const refused = expectFailure(
    await authenticate(empty, target, { token: await issuer.token(validClaims({ sub: "p1" })) }),
    "forbidden",
  );
  expect(refused.message).toBe("The service of the session has no rule in the publish policy.");
  expect(target.session.state).toBe("closed");
  expect(target.socket.codes).toEqual([4403]);
  expect(target.socket.sent).toEqual([]);
  expect(empty.registry.ofAccount("p1")).toEqual([]);

  // A rule for another service permits no session of the service `p1`.
  const other = await openGateway({ PUBLISH_POLICY: JSON.stringify([{ service: "p2", account: "*", topics: ["*"] }]) });
  const stranger = await waitingSession(other);
  expectFailure(await authenticate(other, stranger, { token: await issuer.token(validClaims({ sub: "p1" })) }), "forbidden");
  expect(stranger.socket.codes).toEqual([4403]);
  expect(other.registry.ofAccount("p1")).toEqual([]);

  // The rule of the first gateway names `p1`, whatever its account and its topics.
  const named = await waitingSession();
  expectSession(await authenticate(gateway, named, { token: await issuer.token(validClaims({ sub: "p1" })) }));
  expect(named.session.member).toBe("service:p1");
  expect(gateway.registry.ofAccount("p1")).toEqual([named.session]);
});

test("SES-27: a notifier cannot open a session", async () => {
  const target = await waitingSession();

  // The device `n1` of the account `a1` is a notifier: its record holds no key package.
  const refused = expectFailure(
    await authenticate(gateway, target, { token: await issuer.token(validClaims()), device_id: "n1" }),
    "forbidden",
  );
  expect(refused.message).toBe("A notifier cannot open a session.");
  expect(target.session.state).toBe("closed");
  expect(target.socket.codes).toEqual([4403]);
  expect(target.socket.sent).toEqual([]);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);
  expect(gateway.registry.ofDevice("a1", "n1")).toEqual([]);

  // The client device of the same account opens a session.
  const client = await openSession();
  expect(client.session.member).toBe("d1");
  expect(gateway.registry.ofDevice("a1", "d1")).toEqual([client.session]);
});

test("SES-30: a removed device loses its sessions", async () => {
  const first = await openSession();
  const second = await openSession();
  const other = await waitingSession();
  expectSession(await authenticate(gateway, other, { token: await issuer.token(validClaims({ sub: "a2" })), device_id: "d2" }));
  expect(gateway.registry.ofDevice("a1", "d1")).toHaveLength(2);

  expect(closeSessionsOfDevice(gateway.registry, "a1", "d1")).toBe(2);
  expect(gateway.registry.ofDevice("a1", "d1")).toEqual([]);
  expect(gateway.registry.ofAccount("a1")).toEqual([]);
  for (const target of [first, second]) {
    expect(target.session.state).toBe("closed");
    expect(target.socket.codes).toEqual([4403]);
  }

  // The session of the other device stays open, and a second removal closes nothing.
  expect(gateway.registry.ofDevice("a2", "d2")).toEqual([other.session]);
  expect(other.socket.codes).toEqual([]);
  expect(closeSessionsOfDevice(gateway.registry, "a1", "d1")).toBe(0);
  expect(closeSessionsOfDevice(gateway.registry, "a1", "unknown")).toBe(0);
  expect(first.socket.codes).toEqual([4403]);
});

test("SES-31: a revoked account loses its sessions", async () => {
  const first = await openSession();
  const second = await openSession();
  const other = await waitingSession();
  expectSession(await authenticate(gateway, other, { token: await issuer.token(validClaims({ sub: "a2" })), device_id: "d2" }));
  const live = await liveSession();
  live.send(await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d1" }));
  const frame = await live.next();
  await live.settled();
  expect(gateway.registry.ofAccount("a1")).toHaveLength(3);

  expect((await gateway.revocations.add("a1")).ok).toBe(true);
  expect(await gateway.revocations.isRevoked("a1")).toEqual({ kind: "success", ok: true, value: true });

  try {
    // The route reads the revocation store: the next frame of a session of the account closes it with code 4403.
    live.send({ type: "heartbeat_ack" });
    expect(await live.closed()).toBe(4403);
    await live.settled();
    expect(gateway.registry.ofAccount("a1").map((session) => session.id)).not.toContain(frame.session_id);

    expect(closeSessionsOfAccount(gateway.registry, "a1")).toBe(2);
    expect(gateway.registry.ofAccount("a1")).toEqual([]);
    for (const target of [first, second]) {
      expect(target.session.state).toBe("closed");
      expect(target.socket.codes).toEqual([4403]);
    }
    expect(closeSessionsOfAccount(gateway.registry, "a1")).toBe(0);

    // The session of the other account stays open.
    expect(gateway.registry.ofAccount("a2")).toEqual([other.session]);
    expect(other.socket.codes).toEqual([]);

    // A session that authenticates while the account is revoked closes with code 4403, and the registry does not keep it.
    const late = await waitingSession();
    expectFailure(await authenticate(gateway, late, { token: await issuer.token(validClaims()), device_id: "d1" }), "forbidden");
    expect(late.session.state).toBe("closed");
    expect(late.socket.codes).toEqual([4403]);
    expect(gateway.registry.ofAccount("a1")).toEqual([]);
  } finally {
    await live.stop();
  }

  // The account that is no longer revoked opens a session again.
  expect((await gateway.revocations.remove("a1")).ok).toBe(true);
  const again = await openSession();
  expect(gateway.registry.ofAccount("a1")).toEqual([again.session]);
});
