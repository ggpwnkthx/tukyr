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
 *
 * The tests of a session that dies without a close event, of a frame that
 * gets no answer and of a device that is being registered use a socket that
 * reaches no gateway: the tokens are still the tokens of the real gateway,
 * and the socket gives no frame and no close event unless the test makes it.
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

/** The entry of a list at an index, which the test expects to exist. */
function at<T>(list: readonly T[], index: number): T {
  const entry = list[index];
  if (entry === undefined) throw new Error(`The list has no entry at the index ${index}.`);
  return entry;
}

/** The part of a WebSocket that the library uses, which a socket of a test gives. */
interface SocketLike {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** A socket of a test that reaches no gateway. */
interface FakeSocket {
  /** The socket, as the library takes it. */
  socket: WebSocket;
  /** The frames that the library sent. */
  sent: Record<string, unknown>[];
  /** Tells whether the library closed the socket. */
  closed(): boolean;
  /** Opens the socket, as the runtime does when the handshake is done. */
  open(): void;
  /** Gives a frame of the gateway to the library. */
  deliver(frame: object): void;
  /** Gives the close event of the socket to the library. */
  end(code: number): void;
  /** The socket answers no further `authenticate` frame. */
  mute(): void;
}

/**
 * Makes a socket that reaches no gateway.
 *
 * The socket sends no frame and no close event unless the test makes it, and
 * its `close` gives no close event, as the close of a socket on a dead
 * network gives none. A socket that `answers` sends an `authenticated` frame
 * after each `authenticate` frame.
 */
function fakeSocket(answers: boolean): FakeSocket {
  const sent: Record<string, unknown>[] = [];
  let closed = false;
  let answering = answers;
  const socket: SocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,

    send(data: string): void {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const frame = parsed as Record<string, unknown>;
      sent.push(frame);
      if (answering && frame.type === "authenticate") {
        setTimeout(() => deliver({ type: "authenticated", account: "a1", device_id: "d1" }), 0);
      }
    },

    close(): void {
      closed = true;
    },
  };

  function deliver(frame: object): void {
    socket.onmessage?.({ data: JSON.stringify(frame) });
  }

  return {
    socket: socket as WebSocket,
    sent,
    closed: () => closed,
    open: () => socket.onopen?.(new Event("open")),
    deliver,
    end: (code: number) => socket.onclose?.({ code }),
    mute: () => {
      answering = false;
    },
  };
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

  // The token is valid for 300 seconds: 61 seconds before its expiry the library sends nothing. The clock
  // moves in steps of at most 60 seconds, and the gateway sends a heartbeat after each step, so that the
  // session gets a frame of the gateway in less than the 90 seconds after which a silent session ends.
  // The gateway starts its heartbeat after it sent the `authenticated` frame. The answer to another frame shows that
  // it did, so that the first step of the clock does not come before the start.
  expect((await connection.send({ type: "receipt", group_id: groupId(), number: 1 })).ok).toBe(true);
  for (const step of [60, 60, 60, 59]) {
    const received = watch.received.length;
    h.clock.advance(step);
    await waitFor(() => watch.received.length > received, "a heartbeat of the gateway");
  }
  expect(h.clock.now()).toBe(NOW + 239);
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

  // The gateway sends a heartbeat, which the library answers: every heartbeat got its answer.
  const beats = watch.received.filter((frame) => frame.type === "heartbeat").length;
  const received = watch.received.length;
  h.clock.advance(1);
  await waitFor(() => watch.received.length > received, "a heartbeat of the gateway");
  expect(watch.received.filter((frame) => frame.type === "heartbeat")).toHaveLength(beats + 1);
  await waitFor(() => watch.frames("heartbeat_ack").length === beats + 1, "the answer to the heartbeat");
  expect(opened).toBe(1);
}, 30_000);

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

test("LIB-8: a silent session ends", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const sockets: FakeSocket[] = [];
  const connects: number[] = [];
  const connection = openConnection(tokens, identity, h.clock, () => {
    // The first socket answers the `authenticate` frame, the later ones answer nothing.
    const socket = fakeSocket(sockets.length === 0);
    sockets.push(socket);
    connects.push(h.clock.now());
    return socket.socket;
  });
  connections.push(connection);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });

  // The first session opens. 61 seconds later a request of it waits for its answer, and then the socket is
  // silent: the request has 30 seconds of its own, which end after the 90 seconds of the silent session.
  const first = at(sockets, 0);
  first.open();
  await waitFor(() => opened === 1, "the first session");
  h.clock.advance(61);
  const pending = connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: groupId() });
  let settled = false;
  void pending.then(() => {
    settled = true;
  });

  // 89 seconds without a frame of the gateway: the session stays open.
  h.clock.advance(28);
  await pause();
  expect(settled).toBe(false);
  expect(first.closed()).toBe(false);
  expect(connects).toEqual([NOW]);

  // 90 seconds without a frame: the session ends at once. The open request is not known, and the library
  // closed the socket without waiting for a close event.
  h.clock.advance(1);
  expect(await pending).toEqual({ kind: "unknown", ok: false, cause: "The session closed before the answer." });
  expect(first.closed()).toBe(true);
  expect(connects).toEqual([NOW]);

  // The new session starts after the delay of 1 second. Its socket opens and answers nothing.
  h.clock.advance(1);
  await waitFor(() => connects.length === 2, "the second session");
  const second = at(sockets, 1);
  second.open();
  await waitFor(
    () => second.sent.some((frame) => frame.type === "authenticate"),
    "the authenticate frame of the second socket",
  );
  expect(opened).toBe(1);

  // 29 seconds without an `authenticated` frame: the socket stays.
  h.clock.advance(29);
  await pause();
  expect(second.closed()).toBe(false);
  expect(connects).toEqual([NOW, NOW + 91]);

  // 30 seconds without an `authenticated` frame: the session ends at once, and the library closed the socket.
  h.clock.advance(1);
  await waitFor(() => second.closed(), "the end of the second session");
  expect(connects).toEqual([NOW, NOW + 91]);
  expect(await connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: groupId() })).toEqual({
    kind: "unknown",
    ok: false,
    cause: "The session is not open.",
  });

  // The second closed session doubles the delay: the third session starts 2 seconds later.
  h.clock.advance(1);
  await pause();
  expect(connects).toEqual([NOW, NOW + 91]);
  h.clock.advance(1);
  await waitFor(() => connects.length === 3, "the third session");
  expect(connects).toEqual([NOW, NOW + 91, NOW + 123]);
  expect(opened).toBe(1);
});

test("LIB-8: a late close changes nothing", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const sockets: FakeSocket[] = [];
  const connects: number[] = [];
  const connection = openConnection(tokens, identity, h.clock, () => {
    const socket = fakeSocket(true);
    sockets.push(socket);
    connects.push(h.clock.now());
    return socket.socket;
  });
  connections.push(connection);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });

  // The first session opens, gets no frame for 90 seconds and ends. The second session starts after 1 second.
  const first = at(sockets, 0);
  first.open();
  await waitFor(() => opened === 1, "the first session");
  h.clock.advance(90);
  await waitFor(() => first.closed(), "the end of the first session");
  h.clock.advance(1);
  await waitFor(() => connects.length === 2, "the second session");
  const second = at(sockets, 1);
  second.open();
  await waitFor(() => opened === 2, "the open second session");
  expect(connects).toEqual([NOW, NOW + 91]);

  // A request of the second session waits for its answer.
  const group = groupId();
  const pending = connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: group });
  let settled = false;
  void pending.then(() => {
    settled = true;
  });

  // The first socket gives a late heartbeat, a late answer, a late `authenticated` frame and its late close event.
  const sent = first.sent.length;
  first.deliver({ type: "heartbeat" });
  first.deliver({ type: "group_created", group_id: group, epoch: 0 });
  first.deliver({ type: "authenticated", account: "a1", device_id: "d1" });
  first.end(1006);
  await pause();

  // Nothing changed: the library sent no frame to the first socket, the request of the second session is
  // still open, and no session ended.
  expect(first.sent).toHaveLength(sent);
  expect(settled).toBe(false);
  expect(connects).toEqual([NOW, NOW + 91]);
  expect(opened).toBe(2);

  // The second session answers the request.
  second.deliver({ type: "group_created", group_id: group, epoch: 0 });
  expect(await pending).toEqual({ kind: "success", ok: true, value: { type: "group_created", group_id: group, epoch: 0 } });

  // The second session gets no frame for 90 seconds and ends. It stayed open for 90 seconds, so the delay
  // is back to 1 second: a late close event of the first socket that counted would make it 2 seconds.
  h.clock.advance(90);
  await waitFor(() => second.closed(), "the end of the second session");
  h.clock.advance(1);
  await waitFor(() => connects.length === 3, "the third session");
  expect(connects).toEqual([NOW, NOW + 91, NOW + 182]);
  expect(opened).toBe(2);
});

test("LIB-39: a frame without an answer ends the session", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const sockets: FakeSocket[] = [];
  const connects: number[] = [];
  const connection = openConnection(tokens, identity, h.clock, () => {
    const socket = fakeSocket(true);
    sockets.push(socket);
    connects.push(h.clock.now());
    return socket.socket;
  });
  connections.push(connection);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });
  const create = (group: string): Promise<Outcome<object>> =>
    connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: group });
  const closed: Outcome<object> = { kind: "unknown", ok: false, cause: "The session closed before the answer." };

  // The first session opens, and two requests of it wait for their answers.
  const first = at(sockets, 0);
  first.open();
  await waitFor(() => opened === 1, "the first session");
  const group = groupId();
  const other = groupId();
  const pending = create(group);
  const second = create(other);
  let settled = 0;
  void pending.then(() => {
    settled += 1;
  });
  void second.then(() => {
    settled += 1;
  });

  // The gateway sends a heartbeat every 10 seconds, which the library answers: a heartbeat does not extend the 30 seconds of a request.
  for (const step of [10, 10, 9]) {
    first.deliver({ type: "heartbeat" });
    h.clock.advance(step);
    await pause();
    expect(settled).toBe(0);
    expect(first.closed()).toBe(false);
  }
  expect(first.sent.filter((frame) => frame.type === "heartbeat_ack")).toHaveLength(3);

  // 30 seconds after the requests, one second after a heartbeat: the session ends at once. Every open request is not known, and the library closed the socket without waiting for a close event.
  h.clock.advance(1);
  expect(await pending).toEqual(closed);
  expect(await second).toEqual(closed);
  expect(first.closed()).toBe(true);
  expect(connects).toEqual([NOW]);

  // The library connects again after 1 second, and the second session opens.
  h.clock.advance(1);
  await waitFor(() => connects.length === 2, "the second session");
  const next = at(sockets, 1);
  next.open();
  await waitFor(() => opened === 2, "the open second session");
  expect(connects).toEqual([NOW, NOW + 31]);

  // A request of the second session waits for its answer, and the first socket gives the late answer of the first request: it is no answer to the request of the second session.
  const third = groupId();
  const nextPending = create(third);
  let nextSettled = false;
  void nextPending.then(() => {
    nextSettled = true;
  });
  first.deliver({ type: "group_created", group_id: group, epoch: 0 });
  first.deliver({ type: "group_created", group_id: other, epoch: 0 });
  await pause();
  expect(nextSettled).toBe(false);
  expect(first.sent.filter((frame) => frame.type === "heartbeat_ack")).toHaveLength(3);
  expect(connects).toEqual([NOW, NOW + 31]);

  // The second session answers its request.
  next.deliver({ type: "group_created", group_id: third, epoch: 0 });
  expect(await nextPending).toEqual({ kind: "success", ok: true, value: { type: "group_created", group_id: third, epoch: 0 } });
});

test("LIB-7: a renewal without an answer ends the session", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const sockets: FakeSocket[] = [];
  const connects: number[] = [];
  const connection = openConnection(tokens, identity, h.clock, () => {
    const socket = fakeSocket(true);
    sockets.push(socket);
    connects.push(h.clock.now());
    return socket.socket;
  });
  connections.push(connection);
  let opened = 0;
  connection.onOpen(async () => {
    opened += 1;
  });
  const authenticate = (socket: FakeSocket): Record<string, unknown>[] => socket.sent.filter((frame) => frame.type === "authenticate");

  // The first session opens, and the socket answers no further `authenticate` frame.
  const first = at(sockets, 0);
  first.open();
  await waitFor(() => opened === 1, "the first session");
  first.mute();

  // The token is valid for 300 seconds: 240 seconds later the library renews it, and the gateway answers nothing.
  for (let step = 0; step < 8; step += 1) {
    h.clock.advance(30);
    first.deliver({ type: "heartbeat" });
  }
  await waitFor(() => authenticate(first).length === 2, "the renewal of the token");
  expect(opened).toBe(1);

  // 29 seconds without an `authenticated` frame, one second after a heartbeat: the session stays open.
  h.clock.advance(29);
  first.deliver({ type: "heartbeat" });
  await pause();
  expect(first.closed()).toBe(false);
  expect(connects).toEqual([NOW]);

  // 30 seconds after the renewal: the session ends at once, and the library closed the socket.
  h.clock.advance(1);
  await waitFor(() => first.closed(), "the end of the session");
  expect(connects).toEqual([NOW]);

  // The library connects again after 1 second, and the second session opens.
  h.clock.advance(1);
  await waitFor(() => connects.length === 2, "the second session");
  const second = at(sockets, 1);
  second.open();
  await waitFor(() => opened === 2, "the open second session");
  expect(connects).toEqual([NOW, NOW + 271]);
});

test("LIB-8: a device that is being registered is not refused for good", async () => {
  const h = await harness();
  const { identity, tokens } = await h.device("a1", "d1");
  const sockets: FakeSocket[] = [];
  const connects: number[] = [];
  let registered = false;
  const connection = openConnection(
    tokens,
    identity,
    h.clock,
    () => {
      const socket = fakeSocket(true);
      sockets.push(socket);
      connects.push(h.clock.now());
      return socket.socket;
    },
    () => registered,
  );
  connections.push(connection);
  const create = (): Promise<Outcome<object>> =>
    connection.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: groupId() });
  const refused: Outcome<object> = {
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The gateway refused the device or the account.",
  };

  /** Opens the socket of the next session, which the gateway closes with code 4403 as soon as it is authenticated. */
  async function refusedSession(index: number): Promise<void> {
    const socket = at(sockets, index);
    socket.open();
    await waitFor(() => socket.sent.some((frame) => frame.type === "authenticate"), `the authenticate frame of the session ${index}`);
    socket.end(4403);
  }

  // The gateway holds no device yet: it closes the session with code 4403. The registration is not over, so the library connects again after 1 second, and after 2 seconds.
  await refusedSession(0);
  h.clock.advance(1);
  await waitFor(() => connects.length === 2, "the second session");
  await refusedSession(1);
  h.clock.advance(1);
  await pause();
  expect(connects).toEqual([NOW, NOW + 1]);
  h.clock.advance(1);
  await waitFor(() => connects.length === 3, "the third session");
  expect(connects).toEqual([NOW, NOW + 1, NOW + 3]);
  expect(await create()).toEqual({ kind: "unknown", ok: false, cause: "The session is not open." });

  // The registration is over, and the gateway still refuses the device: the connection ends for good.
  registered = true;
  await refusedSession(2);
  expect(await create()).toEqual(refused);
  h.clock.advance(120);
  await pause();
  expect(connects).toEqual([NOW, NOW + 1, NOW + 3]);
  expect(await create()).toEqual(refused);
});
