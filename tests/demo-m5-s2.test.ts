/**
 * The client of the client library and the demonstration of a private
 * conversation, end to end over the real gateway of the test process.
 *
 * The tests start a gateway on a port of the loopback interface with a
 * temporary data directory and clients that `createClient` builds, beside the
 * test that runs `runConversationDemo` of `scripts/demo-m5-s2.ts`. The clock
 * is a clock that the test moves, and no test waits for a real time, except
 * for the ticks of the timers of the runtime, which read that clock.
 *
 * The server of Bun reports an `http` address for the gateway, and the
 * modules demand an `https` address. The tests tell the gateway its public
 * origin, `https://gateway.test`, and send every request for that origin and
 * every session to the loopback address, as a proxy that ends TLS does.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConversationDemo } from "../scripts/demo-m5-s2.ts";
import { createClient, type Client } from "../src/client/client.ts";
import { openGroupBook, type GroupEntry } from "../src/client/groups.ts";
import type { ClientEvent } from "../src/client/inbox.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import type { TokenSource } from "../src/client/token.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { unknown, type Outcome } from "../src/result.ts";
import { createAuthentikIssuer, type AuthentikIssuer } from "./fixtures/authentik.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The origin that the allowlist of the test environment permits. */
const ALLOWED_ORIGIN = "https://app.example";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The milliseconds that a test waits for a frame or for a state that it expects. */
const WAIT_MS = 20_000;

/** The milliseconds between two looks of a test that waits for a condition. */
const LOOK_MS = 5;

/** The milliseconds after which a test that waits for a frame gives up. */
const TEST_MS = 60_000;

/** The five lines of the demonstration. */
const LINES = [
  "message request from a2",
  "a2 received: hello from a1",
  "a1 received: hello from a2",
  "the gateway holds no text",
  "message deleted after 60 seconds",
];

/** The `WebSocket` of the runtime. */
const RealSocket = globalThis.WebSocket;

/** A clock whose time a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** One frame that a client gave to its socket. */
interface SentFrame {
  /** The device of the session, which its `authenticate` frame names, or `null` before that frame. */
  device: string | null;
  /** The type of the frame, or `null` when it has none. */
  type: string | null;
  /** The frame. */
  frame: Record<string, unknown>;
}

/** What the tests do with the sockets of the clients. */
interface Sockets {
  /** The frames that the clients gave to their sockets, in the order of the calls. */
  frames: SentFrame[];
  /** No socket opens any more. */
  refuse(): void;
  /** The number of sockets that were refused. */
  refused(): number;
  /** The number of frames of a type that the device gave to its sockets. */
  count(deviceId: string, type: string): number;
  /** The number of sockets of the device that are open. */
  open(deviceId: string): number;
  /** Takes the refusals away. */
  reset(): void;
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Run {
  clock: ManualClock;
  /** The gateway, or `null` after a test stopped it. */
  gateway: GatewayHandle | null;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The issuer that gives the token pairs of the clients. */
  authentik: AuthentikIssuer;
  /** The sockets of the clients. */
  sockets: Sockets;
  stop(): Promise<void>;
}

/** A person of a test: the storage of the device, its tokens and the events of its application. */
interface Person {
  account: string;
  deviceId: string;
  store: ClientStore;
  /** The storage key of the device, which a restart reads again. */
  key: CryptoKey;
  /** The clock of the run, which the test moves. */
  clock: ManualClock;
  source: TokenSource;
  /** The events that the client gave to the application, in their order. */
  events: ClientEvent[];
  /** Gives an event of the client to the application. */
  emit(event: ClientEvent): void;
  /** Waits for the event of a text that the person received from the other person. */
  received(text: string): Promise<ClientEvent>;
  /** Waits for the event of a text that the device of the person sent. */
  sent(text: string): Promise<ClientEvent>;
}

/** A text that an application waits for. */
interface Waiter {
  text: string;
  /** Whether the text is one that the device of the application sent itself. */
  own: boolean;
  resolve(event: ClientEvent): void;
}

const running: Run[] = [];
const started: Client[] = [];

afterEach(async () => {
  for (const client of started.splice(0)) client.close();
  for (const run of running.splice(0)) await run.stop();
});

/** The state of the sockets of the clients of a test. */
const socketState = {
  refuse: false,
  refused: 0,
  /** The frames that the clients gave to their sockets, each with the device of its session. */
  frames: [] as SentFrame[],
  open: [] as TestSocket[],
};

/**
 * The socket of a client of a test, which reaches the gateway on the loopback
 * interface and records what the client sends.
 */
class TestSocket extends RealSocket {
  /** The device of the session of the socket, which its `authenticate` frame names. */
  device: string | null = null;

  constructor(url: string | URL) {
    if (socketState.refuse) {
      socketState.refused += 1;
      throw new Error("The socket is refused.");
    }
    super(loopbackAddress(url), { headers: { origin: ALLOWED_ORIGIN } });
    socketState.open.push(this);
  }

  override send(data: Parameters<WebSocket["send"]>[0]): void {
    if (typeof data === "string") {
      const frame = frameOf(data);
      if (frame !== null) {
        if (frame.type === "authenticate" && typeof frame.device_id === "string") this.device = frame.device_id;
        socketState.frames.push({ device: this.device, type: typeof frame.type === "string" ? frame.type : null, frame });
      }
    }
    super.send(data);
  }
}

/** The sockets of the clients of a test. */
const sockets: Sockets = {
  frames: socketState.frames,

  refuse(): void {
    socketState.refuse = true;
  },

  refused: () => socketState.refused,

  count(deviceId: string, type: string): number {
    return socketState.frames.filter((item) => item.device === deviceId && item.type === type).length;
  },

  open(deviceId: string): number {
    return socketState.open.filter((socket) => socket.device === deviceId && socket.readyState === RealSocket.OPEN).length;
  },

  reset(): void {
    socketState.refuse = false;
    socketState.refused = 0;
    socketState.frames.length = 0;
    socketState.open.length = 0;
  },
};

/** The port of the gateway of the test that runs. */
let port = 0;

/** The address of a session on the loopback interface. */
function loopbackAddress(url: string | URL): string {
  const address = new URL(url);
  return address.host === new URL(ORIGIN).host ? `ws://127.0.0.1:${port}${address.pathname}${address.search}` : address.toString();
}

/** The JSON object of the text of a frame, or `null` if the text is no such object. */
function frameOf(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/** The `fetch` that sends every request for the public origin of the gateway to its address on the loopback interface. */
function loopbackFetch(base: string): typeof fetch {
  const real = globalThis.fetch;
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${ORIGIN}/`)) return real(input, init);
    const target = `${base}${url.slice(ORIGIN.length)}`;
    return input instanceof Request ? real(new Request(target, init)) : real(target, init);
  }) as typeof fetch;
}

/** A clock that stands at the time of the tests and that a test moves. */
function manualClock(): ManualClock {
  let time = NOW;
  return {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
}

/** The `fetch` of a network that is off: every request is refused. */
function offlineFetch(): typeof fetch {
  return ((_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
    Promise.reject(new Error("The network is off."))) as typeof fetch;
}

/** The options of `createClient` for a person. */
function optionsOf(person: Person): Parameters<typeof createClient>[0] {
  return {
    source: person.source,
    store: person.store,
    storageKey: person.key,
    account: person.account,
    deviceId: person.deviceId,
    push: null,
    clock: person.clock,
    emit: person.emit,
  };
}

/** The value of a result that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`The outcome is not a success: ${outcome.kind === "failure" ? outcome.reason : "unknown"}.`);
  return outcome.value;
}

/** Waits for a condition of a test, and gives up after the milliseconds that a frame may take. */
async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`The test waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(LOOK_MS);
  }
}

/** Starts the gateway of a test. */
async function startRun(overrides: Record<string, string | undefined> = {}): Promise<Run> {
  const clock = manualClock();
  const issuer: TestIssuer = await createTestIssuer(clock);
  const authentik: AuthentikIssuer = await createAuthentikIssuer(clock);
  const environment: TestEnv = createTestEnv({
    PORT: "0",
    OIDC_ISSUER: issuer.url,
    OIDC_ALGORITHMS: "ES256,RS256",
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["JWT"] }]),
    // A client that starts again must not meet the limit of ten exchanges.
    TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1000",
    HEARTBEAT_INTERVAL_SECONDS: "1",
    // A test that moves its clock must not lose a session that answers no heartbeat.
    HEARTBEAT_TIMEOUT_SECONDS: "86400",
    ...overrides,
  });
  const loaded = loadConfig(environment.env);
  if (!loaded.ok) throw new Error("The environment of the test is not valid.");
  const logged = spyOn(console, "log").mockImplementation(() => undefined);
  const startedGateway = await startGateway(environment.env, { clock, publicOrigin: ORIGIN, secondMilliseconds: 20 });
  if (!startedGateway.ok) {
    logged.mockRestore();
    await issuer.close();
    await authentik.close();
    environment.cleanup();
    throw new Error("The gateway of the test does not start.");
  }
  port = startedGateway.value.port;
  const base = `http://127.0.0.1:${port}`;
  const real = globalThis.fetch;
  globalThis.fetch = loopbackFetch(base);
  globalThis.WebSocket = TestSocket;
  sockets.reset();
  const run: Run = {
    clock,
    gateway: startedGateway.value,
    base,
    authentik,
    sockets,
    async stop(): Promise<void> {
      globalThis.fetch = real;
      globalThis.WebSocket = RealSocket;
      sockets.reset();
      logged.mockRestore();
      if (run.gateway !== null) await run.gateway.stop();
      await issuer.close();
      await authentik.close();
      environment.cleanup();
    },
  };
  running.push(run);
  return run;
}

/** A person with a storage in the memory of the test and the token pair of the issuer that imitates authentik. */
async function person(run: Run, account: string, deviceId: string): Promise<Person> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const { x, y } = exported;
  if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the test has no coordinates.");
  const source: TokenSource = {
    origin: ORIGIN,
    async pair(): Promise<{ accessToken: string; idToken: string; boundKeys: CryptoKeyPair }> {
      const pair = await run.authentik.pair(account, { crv: "P-256", kty: "EC", x, y }, "code");
      return { ...pair, boundKeys: keys };
    },
  };
  const events: ClientEvent[] = [];
  const waiters: Waiter[] = [];

  /** The event of a text that the application holds, or `null`. */
  function held(text: string, own: boolean): ClientEvent | null {
    return (
      events.find((event) => event.kind === "text" && (event.sender === account) === own && textOf(event) === text) ?? null
    );
  }

  /** Gives each waiting call the event that it waits for, if the application holds it. */
  function settle(): void {
    for (const item of [...waiters]) {
      const event = held(item.text, item.own);
      if (event === null) continue;
      waiters.splice(waiters.indexOf(item), 1);
      item.resolve(event);
    }
  }

  /** Waits for the event of a text. */
  function wait(text: string, own: boolean): Promise<ClientEvent> {
    return new Promise((resolve) => {
      waiters.push({ text, own, resolve });
      settle();
    });
  }

  const person: Person = {
    account,
    deviceId,
    store: memoryStore(),
    key,
    clock: run.clock,
    source,
    events,
    emit(event: ClientEvent): void {
      events.push(event);
      settle();
    },
    received: (text: string) => wait(text, false),
    sent: (text: string) => wait(text, true),
  };
  return person;
}

/** Starts the client of a person, or starts it again over the same storage. */
async function open(person: Person): Promise<Client> {
  const client = value(
    await createClient({
      source: person.source,
      store: person.store,
      storageKey: person.key,
      account: person.account,
      deviceId: person.deviceId,
      push: null,
      clock: person.clock,
      emit: person.emit,
    }),
  );
  started.push(client);
  return client;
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

/** The text of an event of the kind `text`, or `null` for another event. */
function textOf(event: ClientEvent): string | null {
  const body: unknown = event.content?.body;
  if (typeof body !== "object" || body === null || !("text" in body)) return null;
  return typeof body.text === "string" ? body.text : null;
}

/** The texts that the application of a person received from the other person, in their order. */
function textsOf(person: Person): string[] {
  return person.events
    .filter((event) => event.kind === "text" && event.sender !== person.account)
    .map((event) => textOf(event) ?? "");
}

/** The entry of a group that the storage of a person holds, or `null`. */
async function entryOf(person: Person, groupId: string): Promise<GroupEntry | null> {
  const book = openGroupBook(openSealedStore(person.store, person.key));
  return value(await book.read(groupId));
}

/** The content of the message of a person that is still in the outgoing messages of a group. */
async function outgoingOf(person: Person, groupId: string, messageId: string): Promise<{ kind: string; timer: number | null } | null> {
  const entry = await entryOf(person, groupId);
  const message = entry?.outgoing.find((item) => item.messageId === messageId);
  return message === undefined ? null : { kind: message.content.kind, timer: message.content.timer };
}

/**
 * The conversation of two persons: the first invites, the second redeems, the
 * first accepts the message request, and the second holds the group of the
 * welcome.
 */
async function connect(first: Person, second: Person): Promise<{ a1: Client; a2: Client; group: string }> {
  const a1 = await open(first);
  const a2 = await open(second)
  const link = value(await a1.invite());
  value(await a2.redeem(link));
  const requests = value(await a1.conversations.requests());
  expect(requests.map((request) => request.account)).toEqual([second.account]);
  const request = requests[0];
  if (request === undefined) throw new Error("The first person got no message request.");
  value(await a1.conversations.decide(request.inviteId, true));
  const group = value(await a1.conversations.open(second.account));
  await waitFor(async () => {
    const held = value(await openGroupBook(openSealedStore(second.store, second.key)).list());
    return held.length === 1 && held[0] === group && (await entryOf(second, group))?.state !== null;
  }, `the welcome of ${second.account}`);
  return { a1, a2, group };
}

/**
 * The intervals of the client library that a block of code starts and does
 * not clear. The gateway of the test process starts intervals of its own: only
 * an interval whose stack names `src/client` is one of the library.
 */
function trackIntervals(): { live(): number; restore(): void } {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set<unknown>();
  globalThis.setInterval = ((handler: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => {
    const timer = realSet(handler, milliseconds, ...args);
    if (new Error().stack?.includes("src/client") ?? false) live.add(timer);
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer?: unknown): void => {
    live.delete(timer);
    realClear(timer as ReturnType<typeof setInterval>);
  }) as typeof clearInterval;
  return {
    live: () => live.size,
    restore(): void {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}

/** What one run of the demonstration gave the test. */
interface DemoRun {
  /** The lines that the demonstration wrote. */
  lines: string[];
  /** The addresses of the requests that the demonstration sent. */
  requests: string[];
  /** The names that the run left in its own temporary directory. */
  left: string[];
  /** The address of `/readyz` of the gateway of the run. */
  ready: string | null;
}

/** Runs the demonstration once, and records what it wrote and what it left. */
async function runDemo(): Promise<DemoRun> {
  const run: DemoRun = { lines: [], requests: [], left: [], ready: null };
  // The demonstration makes its temporary directory below `TMPDIR`. A directory of its own keeps the check of
  // the files that it leaves to this run, whatever other runs of the tests leave in the directory of the system.
  const root = mkdtempSync(join(tmpdir(), "tukyr-demo-m5-s2-test-"));
  const temporary = globalThis.process.env.TMPDIR;
  globalThis.process.env.TMPDIR = root;
  const real = globalThis.fetch;
  const sending = loopbackFetch("");
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    run.requests.push(input instanceof Request ? input.url : String(input));
    return sending(input, init);
  }) as typeof fetch;
  globalThis.WebSocket = TestSocket;
  sockets.reset();
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await runConversationDemo((line) => run.lines.push(line));
  } finally {
    log.mockRestore();
    globalThis.WebSocket = RealSocket;
    globalThis.fetch = real;
    run.ready = run.requests.find((url) => new URL(url).pathname === "/readyz") ?? null;
    sockets.reset();
    if (temporary === undefined) delete globalThis.process.env.TMPDIR;
    else globalThis.process.env.TMPDIR = temporary;
    run.left = readdirSync(root);
    rmSync(root, { recursive: true, force: true });
  }
  return run;
}

/** The text of a member of a JSON object, which it must hold. */
function textOfBody(body: string, member: string): string {
  const value: unknown = JSON.parse(body);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The body is no JSON object.");
  const text = (value as Record<string, unknown>)[member];
  if (typeof text !== "string" || text === "") throw new Error(`The body has no text member ${member}.`);
  return text;
}

test("LIB-20 LIB-30: two persons exchange disappearing messages", async () => {
  const run = await runDemo();

  expect(run.lines[0]).toBe("message request from a2");
  expect(run.lines[run.lines.length - 1]).toBe("message deleted after 60 seconds");
  expect(run.lines).toEqual(LINES);

  // The script keeps no file and no process after its end: its temporary directory is empty and its gateway
  // answers no request.
  expect(run.left).toEqual([]);
  expect(run.ready).not.toBeNull();
  await expect(fetch(run.ready ?? "")).rejects.toThrow();
}, TEST_MS);

test("LIB-38: a device that was registered before starts without a network", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, a2: second, group } = await connect(a1, a2);
  first.close();
  second.close();

  // Every request is refused by the network.
  const online = globalThis.fetch;
  let registrations = 0;
  const counting = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    // The registration of the device of the first person.
    if (url === `${ORIGIN}/v1/devices` && typeof init?.body === "string" && init.body.includes('"device_id":"d1"')) registrations += 1;
    return online(input, init);
  }) as typeof fetch;
  globalThis.fetch = offlineFetch();
  run.sockets.refuse();
  try {
    // The first start of a device needs the network, and gives its result as before.
    const stranger = await person(run, "a3", "d3");
    expect(await createClient(optionsOf(stranger))).toEqual(unknown("The gateway did not answer the token request."));

    // The start of the first person gives the client at once, and its session is tried in the background.
    const offline = await open(a1);
    expect(run.sockets.refused()).toBeGreaterThan(0);
    expect(run.sockets.open("d1")).toBe(0);

    // The text is stored, and it meets no session.
    expect(await offline.send("a2", "offline text")).toEqual(unknown("The session is not open."));
    const entry = await entryOf(a1, group);
    const message = entry?.outgoing[0];
    if (message === undefined) throw new Error("The text of the first person is not in the outgoing messages of the conversation.");
    expect(entry?.outgoing).toHaveLength(1);
    expect(textOfBody(JSON.stringify(message.content.body), "text")).toBe("offline text");

    // The network is back, and the second person starts again. One second of the clock later the registration and the session of the first person are tried again: the text goes out with the first session, and it arrives one time.
    globalThis.fetch = counting;
    run.sockets.reset();
    await open(a2);
    run.clock.advance(1);
    await a2.received("offline text");
    await a1.sent("offline text");
    expect(textsOf(a2)).toEqual(["offline text"]);
    expect(run.sockets.count("d1", "publish")).toBe(1);
    expect(registrations).toBe(1);
    expect(await outgoingOf(a1, group, message.messageId)).toEqual(null);
  } finally {
    globalThis.fetch = online;
    run.sockets.reset();
  }
}, TEST_MS);

test("LIB-41: a closed client leaves no interval, whatever it was doing", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, a2: second } = await connect(a1, a2);
  first.close();
  second.close();
  const intervals = trackIntervals();
  const online = globalThis.fetch;
  try {
    // The first person starts while every request is refused by the network: the registration and the session are tried in the background.
    globalThis.fetch = offlineFetch();
    run.sockets.refuse();
    const offline = await open(a1);
    expect(intervals.live()).toBeGreaterThan(0);
    offline.close();
    expect(intervals.live()).toBe(0);

    // The network is back and the clock moves: nothing is tried any more.
    globalThis.fetch = online;
    run.sockets.reset();
    run.clock.advance(120);
    await Bun.sleep(300);
    expect(run.sockets.refused()).toBe(0);
    expect(run.sockets.open("d1")).toBe(0);

    // The second person starts, and the storage refuses the write of the entry of the next event: the inbox keeps the event and tries it again.
    const store = a2.store;
    let failing = true;
    a2.store = {
      ...store,
      write(key: string, bytes: Uint8Array): Promise<void> {
        if (failing && key.startsWith("group/")) return Promise.reject(new Error("The storage stopped."));
        return store.write(key, bytes);
      },
    };
    const again = await open(a2);
    const sender = await open(a1);
    await waitFor(() => run.sockets.open("d1") === 1 && run.sockets.open("d2") === 1, "the sessions of the two persons");
    value(await sender.send("a2", "held text"));
    await waitFor(() => intervals.live() >= 3, "the timer of the inbox");
    const before = intervals.live();
    again.close();
    // The session and the timer of the inbox of the second person are gone.
    expect(intervals.live()).toBe(before - 2);

    // The storage works again and the clock moves: the event is not processed any more, and it gets no receipt.
    failing = false;
    run.clock.advance(10);
    await Bun.sleep(300);
    expect(a2.events).toEqual([]);
    const receipts = run.sockets.frames.filter((item) => item.device === "d2" && item.type === "receipt");
    expect(receipts.filter((item) => item.frame.number === 3)).toEqual([]);
    sender.close();
    expect(intervals.live()).toBe(0);
  } finally {
    globalThis.fetch = online;
    intervals.restore();
  }
}, TEST_MS);
