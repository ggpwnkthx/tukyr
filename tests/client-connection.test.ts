/**
 * The session of the client library, end to end over real sockets.
 *
 * Every test starts the gateway with `startGateway` on a port of the loopback
 * interface with a temporary data directory. The listed issuer of the exchange
 * is the issuer that imitates authentik, `tests/fixtures/authentik.ts`, and
 * the clock is a clock that the test moves: a delay of 1 to 60 seconds or a
 * renewal after 240 seconds is a move of the clock, and the test waits only
 * for the timer of the library, which reads the clock several times a second.
 *
 * The server of Bun reports an `http` address for the gateway of the tests,
 * and the modules demand an `https` address. The tests tell the gateway its
 * public origin, `https://gateway.test`. The library sends its requests to
 * that origin, and the test replaces `fetch` with a function that sends a
 * request for the public origin to the loopback address, as a proxy that ends
 * TLS does. The function `connect` of the library gets the address of the
 * session at the public origin and opens the socket to the loopback address.
 *
 * The function `connect` gives a socket that the test watches: it notes the
 * time of every connection, every frame that the library sends and every
 * frame that it receives.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import type { Clock } from "../src/clock.ts";
import { openConnection, type Connection } from "../src/client/connection.ts";
import { loadIdentity, type Identity } from "../src/client/identity.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import { ensureDevice, openConnectionTokens, type ConnectionTokens, type TokenSource } from "../src/client/token.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import { createAuthentikIssuer, type AuthentikIssuer } from "./fixtures/authentik.ts";
import { createTestEnv } from "./fixtures/env.ts";
import { createTestIssuer } from "./fixtures/issuer.ts";
import { createWebAppFixture } from "./fixtures/webapp-files.ts";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The origin that the allowlist of the test environment permits. */
const ALLOWED_ORIGIN = "https://app.example";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The milliseconds that a test waits for a frame, a session or a close that it expects. */
const WAIT_MS = 8000;

/** The milliseconds that a test waits for the timer of the library to read the time. */
const PAUSE_MS = 300;

/** A clock whose time a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** What a test sees of the sockets of a connection. */
interface Watch {
  /** The time of the clock of every connection that the library opened. */
  connects: number[];
  /** The frames that the library sent, with the time of the clock. */
  sent: { frame: Record<string, unknown>; at: number }[];
  /** The frames that the library received. */
  received: Record<string, unknown>[];
  /** `true` when the library has read the close of its current socket. */
  closed: boolean;
  /** The frames of a type that the library sent. */
  frames(type: string): Record<string, unknown>[];
}

/** A connection of a test and what the test sees of it. */
interface Opened {
  connection: Connection;
  watch: Watch;
}

/** A client device of a test. */
interface Device {
  identity: Identity;
  tokens: ConnectionTokens;
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Harness {
  clock: ManualClock;
  gateway: GatewayHandle;
  /** The address of the server on the loopback interface. */
  base: string;
  /** A client device of an account whose device is registered at the gateway. */
  device(account: string, deviceId: string, seconds?: number): Promise<Device>;
  /** Opens a connection whose sockets the test watches. */
  open(tokens: ConnectionTokens, identity: Identity): Opened;
  stop(): Promise<void>;
}

const running: Harness[] = [];
const connections: Connection[] = [];

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`The outcome is not a success: ${JSON.stringify(outcome)}`);
  return outcome.value;
}

/** The base64url text of bytes. */
function base64url(bytes: Uint8Array<ArrayBuffer>): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The identifier of a group: the base64url of 32 bytes that the creator chooses. */
function groupId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Waits for a condition of a test, and gives up after the seconds that a frame may take. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`The test waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(5);
  }
}

/** Waits until the timer of the library had the time to read the time of the clock. */
async function pause(): Promise<void> {
  await Bun.sleep(PAUSE_MS);
}

/** The own `number` field of a frame. */
function numberOf(frame: object): number {
  const number: unknown = (frame as Record<string, unknown>).number;
  if (typeof number !== "number") throw new Error("The frame has no number.");
  return number;
}

/** A storage in the memory of the test. */
function memoryStore(): ClientStore {
  const values = new Map<string, Uint8Array>();
  return {
    async read(key: string): Promise<Uint8Array | null> {
      return values.get(key) ?? null;
    },
    async write(key: string, value: Uint8Array): Promise<void> {
      values.set(key, value);
    },
    async remove(key: string): Promise<void> {
      values.delete(key);
    },
    async list(prefix: string): Promise<string[]> {
      return [...values.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

/** A storage key for AES-256-GCM, which the test generates. */
async function storageKey(): Promise<CryptoKey> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  return key;
}

/** A socket that notes what the library sends and receives, and when it reads the close of the socket. */
function watching(socket: WebSocket, watch: Watch, clock: Clock): WebSocket {
  return new Proxy(socket, {
    get(target, property) {
      if (property === "send") {
        return (data: string): void => {
          const parsed: unknown = JSON.parse(data);
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            watch.sent.push({ frame: parsed as Record<string, unknown>, at: clock.now() });
          }
          target.send(data);
        };
      }
      if (property === "close") {
        return (code?: number, reason?: string): void => target.close(code, reason);
      }
      return Reflect.get(target, property);
    },
    set(target, property, value: unknown) {
      if (property === "onmessage") {
        target.onmessage = (event: MessageEvent) => {
          const parsed: unknown = JSON.parse(String(event.data));
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            watch.received.push(parsed as Record<string, unknown>);
          }
          (value as ((event: MessageEvent) => void) | null)?.call(target, event);
        };
        return true;
      }
      if (property === "onclose") {
        target.onclose = (event: CloseEvent) => {
          watch.closed = true;
          (value as ((event: CloseEvent) => void) | null)?.call(target, event);
        };
        return true;
      }
      return Reflect.set(target, property, value);
    },
  });
}

/** Starts a gateway for a test. */
async function harness(overrides: Record<string, string | undefined> = {}): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const issuer = await createTestIssuer(clock);
  const authentik: AuthentikIssuer = await createAuthentikIssuer(clock);
  const environment = createTestEnv({
    PORT: "0",
    OIDC_ISSUER: issuer.url,
    OIDC_ALGORITHMS: "ES256,RS256",
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["JWT"] }]),
    // A test that makes many exchange requests of one account must not meet the limit of ten.
    TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1000",
    HEARTBEAT_INTERVAL_SECONDS: "1",
    // A test that moves its clock by more than a few seconds must not lose a session that answers no heartbeat.
    HEARTBEAT_TIMEOUT_SECONDS: "86400",
    ...overrides,
  });
  const webApp = createWebAppFixture();
  const logged = spyOn(console, "log").mockImplementation(() => undefined);
  const lookup = (host: string): Promise<Outcome<string[]>> =>
    Promise.resolve(
      host === "push.test" ? success(["203.0.113.5"]) : failure("not_found", "The host of the endpoint cannot be resolved."),
    );
  const started = await startGateway(environment.env, {
    clock,
    webAppDir: webApp.dir,
    publicOrigin: ORIGIN,
    lookup,
    secondMilliseconds: 20,
  });
  if (!started.ok) {
    logged.mockRestore();
    await issuer.close();
    await authentik.close();
    environment.cleanup();
    webApp.cleanup();
    throw new Error("The gateway of the test does not start.");
  }
  const gateway = started.value;
  const base = `http://127.0.0.1:${gateway.port}`;

  // The library sends its requests to the public origin, and this function sends them to the loopback address.
  const real = fetch;
  const proxied = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${ORIGIN}/`)) return real(input, init);
    const target = `${base}${url.slice(ORIGIN.length)}`;
    return input instanceof Request ? real(new Request(target, input)) : real(target, init);
  }) as typeof fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(proxied);

  const boundKeys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (!("privateKey" in boundKeys)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", boundKeys.publicKey);
  const { x, y } = exported;
  if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the test has no coordinates.");
  const boundJwk = { crv: "P-256", kty: "EC", x, y };

  let stopped: Promise<void> | null = null;
  const built: Harness = {
    clock,
    gateway,
    base,

    async device(account: string, deviceId: string, seconds = 300): Promise<Device> {
      const identity = value(await loadIdentity(openSealedStore(memoryStore(), await storageKey()), account, deviceId));
      const source: TokenSource = {
        origin: ORIGIN,
        async pair() {
          // Every call gives a new pair, as a token endpoint does, and the pair is valid for `seconds`.
          const exp = clock.now() + seconds;
          const changes = { access: { claims: { exp } }, id: { claims: { exp } } };
          const pair = await authentik.pair(account, boundJwk, "code", changes);
          return { ...pair, boundKeys };
        },
      };
      value(await ensureDevice(source, identity, null, clock));
      return { identity, tokens: openConnectionTokens(source, identity, clock) };
    },

    open(tokens: ConnectionTokens, identity: Identity): Opened {
      const watch: Watch = {
        connects: [],
        sent: [],
        received: [],
        closed: false,
        frames(type: string): Record<string, unknown>[] {
          return watch.sent.filter((entry) => entry.frame.type === type).map((entry) => entry.frame);
        },
      };
      const connection = openConnection(tokens, identity, clock, (url: string) => {
        const target = new URL(url);
        watch.connects.push(clock.now());
        watch.closed = false;
        const socket = new WebSocket(`ws://127.0.0.1:${gateway.port}${target.pathname}`, { headers: { origin: ALLOWED_ORIGIN } });
        return watching(socket, watch, clock);
      });
      connections.push(connection);
      return { connection, watch };
    },

    stop(): Promise<void> {
      stopped ??= (async () => {
        await gateway.stop();
        spy.mockRestore();
        logged.mockRestore();
        await issuer.close();
        await authentik.close();
        environment.cleanup();
        webApp.cleanup();
      })();
      return stopped;
    },
  };
  running.push(built);
  return built;
}

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close();
  for (const harnessOfTest of running.splice(0)) await harnessOfTest.stop();
});

test("LIB-7: the token is renewed before its expiry", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const { connection, watch } = h.open(tokens, identity);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });
  const authenticate = (): { frame: Record<string, unknown>; at: number }[] =>
    watch.sent.filter((entry) => entry.frame.type === "authenticate");

  await waitFor(() => opened === 1, "the first session");
  expect(authenticate()).toHaveLength(1);
  const first = authenticate()[0];
  expect(first?.at).toBe(NOW);
  expect(first?.frame.device_id).toBe("d1");
  expect(watch.received.filter((frame) => frame.type === "authenticated")).toHaveLength(1);

  // The token is valid for 300 seconds: 61 seconds before its expiry the library sends nothing.
  h.clock.advance(239);
  await pause();
  expect(authenticate()).toHaveLength(1);

  // 60 seconds before its expiry it sends a second `authenticate` frame, with a new token.
  h.clock.advance(1);
  await waitFor(() => authenticate().length === 2, "the second authenticate frame");
  const second = authenticate()[1];
  expect(second?.at).toBe(NOW + 240);
  expect(second?.frame.token).not.toBe(first?.frame.token);
  expect(second?.frame.proof).not.toBe(first?.frame.proof);
  await waitFor(() => watch.received.filter((frame) => frame.type === "authenticated").length === 2, "the second authenticated frame");

  // It is the same session: no handler of `onOpen` ran again, and a frame is answered.
  const group = groupId();
  const created = await connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: group });
  expect(created).toEqual({ kind: "success", ok: true, value: { type: "group_created", group_id: group, epoch: 0 } });
  expect(opened).toBe(1);
  expect(watch.connects).toHaveLength(1);

  // The gateway sends a heartbeat, which the library answers.
  h.clock.advance(1);
  await waitFor(() => watch.frames("heartbeat_ack").length > 0, "the answer to the heartbeat");
  expect(watch.received.some((frame) => frame.type === "heartbeat")).toBe(true);
  expect(opened).toBe(1);
});

test("LIB-8: the delay doubles up to 60 seconds", async () => {
  const h = await harness();
  // The token of every session is valid for 20 seconds, so that the gateway closes each session when it expires.
  const { identity, tokens } = await h.device("a1", "d1", 20);
  const { connection, watch } = h.open(tokens, identity);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });
  await waitFor(() => opened === 1, "the first session");

  const delays: number[] = [];
  let closedAt = h.clock.now() + 20;
  for (const delay of [1, 2, 4, 8, 16, 32, 60, 60]) {
    // The token of the session expires: the gateway closes the session with code 4401.
    h.clock.advance(20);
    await waitFor(() => watch.closed, "the close of the session");

    // The library waits for the delay: one second before it, it opens no session.
    h.clock.advance(delay - 1);
    await pause();
    expect(watch.connects).toHaveLength(delays.length + 1);

    h.clock.advance(1);
    await waitFor(() => watch.connects.length === delays.length + 2, "the next session");
    const connectedAt = watch.connects[watch.connects.length - 1] ?? 0;
    delays.push(connectedAt - closedAt);
    closedAt = connectedAt + 20;
    await waitFor(() => opened === delays.length + 1, "the next open session");
  }

  expect(delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
  expect(watch.connects).toHaveLength(9);
  // Every session used a new token.
  const tokensOfSessions = watch.frames("authenticate").map((frame) => frame.token);
  expect(new Set(tokensOfSessions).size).toBe(9);
});

test("LIB-8: a refused device does not connect again", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const { connection, watch } = h.open(tokens, identity);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });
  await waitFor(() => opened === 1, "the first session");

  // The device is removed: the gateway closes its session with code 4403.
  const current = value(await tokens.current());
  const url = `${ORIGIN}/v1/devices/d1`;
  const removed = await fetch(`${h.base}/v1/devices/d1`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${current.token}`, dpop: await tokens.proof("DELETE", url, current.token) },
  });
  expect(removed.status).toBe(200);
  await waitFor(() => watch.closed, "the close of the session");

  // The library opens no session, whatever the time of the clock.
  h.clock.advance(120);
  await pause();
  expect(watch.connects).toHaveLength(1);
  expect(opened).toBe(1);

  // Each `send` gives the failure `forbidden`.
  const sent = await connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: groupId() });
  expect(sent).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The gateway refused the device or the account.",
  });
});

test("LIB-7: a handler can send and wait", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const { connection } = h.open(tokens, identity);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });
  await waitFor(() => opened === 1, "the first session");

  const group = groupId();
  const order: string[] = [];
  const answers: Outcome<object>[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  connection.onFrame("event", async (frame: object) => {
    const number = numberOf(frame);
    order.push(`start ${number}`);
    // The handler waits for the answer of its own `send`.
    answers.push(await connection.send({ type: "receipt", group_id: group, number }));
    if (number === 1) await gate;
    order.push(`end ${number}`);
  });

  const publish = (requestId: string, message: string): Promise<Outcome<object>> =>
    connection.send({
      type: "publish",
      request_id: requestId,
      epoch: 0,
      group_id: group,
      recipient: "a1",
      channel: "device",
      topic: "alerts",
      message,
    });

  // The two messages of the device group give two events of its own messages.
  expect(value(await connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: group }))).toEqual({
    type: "group_created",
    group_id: group,
    epoch: 0,
  });
  const first = await publish("request-1", "AAAA");
  expect(first).toMatchObject({ kind: "success", ok: true, value: { type: "published", request_id: "request-1", sequence: 1 } });
  const second = await publish("request-2", "BBBB");
  expect(second).toMatchObject({ kind: "success", ok: true, value: { type: "published", request_id: "request-2", sequence: 2 } });

  // The handler of the first event got the answer of its `send` while it was running.
  await waitFor(() => answers.length === 1, "the answer of the first receipt");
  expect(answers[0]).toEqual({ kind: "success", ok: true, value: { type: "receipt", group_id: group, number: 1 } });
  expect(order).toEqual(["start 1"]);

  // The second event waits behind the first handler of its type.
  await pause();
  expect(order).toEqual(["start 1"]);
  release();
  await waitFor(() => order.length === 4, "the end of the second handler");
  expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  expect(answers[1]).toEqual({ kind: "success", ok: true, value: { type: "receipt", group_id: group, number: 2 } });
});

test("LIB-7: an open request is not known after a fault", async () => {
  // A session that sends more than one counted frame in a minute is closed before the gateway reads the next one.
  const h = await harness({ SESSION_FRAMES_PER_MINUTE: "1" });
  const { identity, tokens } = await h.device("a1", "d1");
  const { connection, watch } = h.open(tokens, identity);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });
  await waitFor(() => opened === 1, "the first session");

  const create = (): Promise<Outcome<object>> =>
    connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: groupId() });
  const first = await create();
  expect(first).toMatchObject({ kind: "success", ok: true, value: { type: "group_created" } });

  // The session closes before the answer: the request is not known.
  const second = await create();
  expect(second).toEqual({ kind: "unknown", ok: false, cause: "The session closed before the answer." });
  await waitFor(() => watch.closed, "the close of the session");

  // A `send` without an open session is not known either.
  expect(await create()).toEqual({ kind: "unknown", ok: false, cause: "The session is not open." });

  // The library connects again after 1 second, and the new session answers. The gateway holds the device
  // group of the account already, so its answer is an `error` frame.
  h.clock.advance(1);
  await waitFor(() => opened === 2, "the second session");
  expect(watch.connects).toEqual([NOW, NOW + 1]);
  expect(await create()).toMatchObject({ kind: "success", ok: true, value: { type: "error", code: "conflict" } });
});
