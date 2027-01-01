/**
 * The client of the client library and the demonstration of a private
 * conversation, end to end over the real gateway of the test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and clients that `createClient` builds, beside the
 * tests that run `runConversationDemo` of `scripts/demo-m5-s2.ts`. The clock
 * is a clock that the test moves, and no test waits for a real time, except
 * for the ticks of the timers of the runtime, which read that clock.
 *
 * The server of Bun reports an `http` address for the gateway, and the
 * modules demand an `https` address. The tests tell the gateway its public
 * origin, `https://gateway.test`, and send every request for that origin and
 * every session to the loopback address, as a proxy that ends TLS does.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countFilesWithText, runConversationDemo } from "../scripts/demo-m5-s2.ts";
import { createClient, type Client } from "../src/client/client.ts";
import { openGroupBook, type GroupEntry } from "../src/client/groups.ts";
import { loadIdentity } from "../src/client/identity.ts";
import type { ClientEvent } from "../src/client/inbox.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import { openConnectionTokens, type TokenSource } from "../src/client/token.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, unknown, type Outcome } from "../src/result.ts";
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

/** The milliseconds after which a child process that does not end by itself is stopped. */
const CHILD_MS = 30_000;

/** The milliseconds after which a test that waits for a frame or for a child process gives up. */
const TEST_MS = 60_000;

/** The directory of the project. */
const ROOT = join(import.meta.dir, "..");

/** The five lines of the demonstration. */
const LINES = [
  "message request from a2",
  "a2 received: hello from a1",
  "a1 received: hello from a2",
  "the gateway holds no text",
  "message deleted after 60 seconds",
];

/** The text that the first person sends. */
const FIRST_TEXT = "hello from a1";

/** The text that the second person sends. */
const SECOND_TEXT = "hello from a2";

/** The `WebSocket` of the runtime. */
const RealSocket = globalThis.WebSocket;

const encoder = new TextEncoder();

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
  /** The next `event` frame of the kind `message` that the device receives is kept from its client. */
  holdMessage(deviceId: string): void;
  /** Whether an `event` frame is kept from the client of the device. */
  keepsMessage(deviceId: string): boolean;
  /** Gives the `event` frame that was kept from the client of the device, if there is one. */
  releaseMessage(deviceId: string): void;
  /** No socket opens any more. */
  refuse(): void;
  /** The number of sockets that were refused. */
  refused(): number;
  /** The number of frames of a type that the device gave to its sockets. */
  count(deviceId: string, type: string): number;
  /** The number of sockets of the device that are open. */
  open(deviceId: string): number;
  /** Takes the holds and the refusals away. */
  reset(): void;
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Run {
  clock: ManualClock;
  /** The gateway, or `null` after a test stopped it. */
  gateway: GatewayHandle | null;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The data directory of the gateway. */
  dataDir: string;
  /** The issuer that gives the token pairs of the clients. */
  authentik: AuthentikIssuer;
  /** The sockets of the clients. */
  sockets: Sockets;
  /** The lines that the gateway and its modules wrote to the log. */
  logs(): string[];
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

/** One request that a run sent. */
interface RecordedRequest {
  method: string;
  url: string;
  /** The `Authorization` header of the request, or `null`. */
  authorization: string | null;
  /** The `DPoP` header of the request, or `null`. */
  proof: string | null;
  body: string;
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
  held: new Set<string>(),
  frames: [] as SentFrame[],
  open: [] as TestSocket[],
};

/**
 * The socket of a client of a test, which reaches the gateway on the loopback
 * interface and records what the client sends.
 *
 * A test keeps the next `event` frame of the kind `message` of a device from
 * its client: that is an own event that the inbox of the device never gets,
 * unless the test gives it to the client later.
 */
class TestSocket extends RealSocket {
  /** The device of the session of the socket, which its `authenticate` frame names. */
  device: string | null = null;
  /** The event that a test kept from the client of the socket. */
  kept: MessageEvent | null = null;
  /** The handler of the messages of the socket, which the client set. */
  handler: ((event: MessageEvent) => void) | null = null;

  constructor(url: string | URL) {
    if (socketState.refuse) {
      socketState.refused += 1;
      throw new Error("The socket is refused.");
    }
    super(loopbackAddress(url), { headers: { origin: ALLOWED_ORIGIN } });
    socketState.open.push(this);
    const setter = Object.getOwnPropertyDescriptor(RealSocket.prototype, "onmessage")?.set;
    Object.defineProperty(this, "onmessage", {
      configurable: true,
      get: () => this.handler,
      set: (value: ((event: MessageEvent) => void) | null) => {
        this.handler = value;
        setter?.call(this, (event: MessageEvent) => {
          if (value === null) return;
          if (keeps(this, event.data)) this.kept = event;
          else value(event);
        });
      },
    });
  }

  /** Gives the event that a test kept to the client of the socket. */
  release(): void {
    const event = this.kept;
    this.kept = null;
    if (event !== null) this.handler?.(event);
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

  holdMessage(deviceId: string): void {
    socketState.held.add(deviceId);
  },

  keepsMessage(deviceId: string): boolean {
    return socketState.open.some((socket) => socket.device === deviceId && socket.kept !== null);
  },

  releaseMessage(deviceId: string): void {
    for (const socket of socketState.open) {
      if (socket.device === deviceId) socket.release();
    }
  },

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
    socketState.held.clear();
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

/** Whether a frame of the gateway is the `event` frame of a message that a test keeps from a device. */
function keeps(socket: TestSocket, data: unknown): boolean {
  if (typeof data !== "string" || socket.device === null || !socketState.held.has(socket.device)) return false;
  const frame = frameOf(data);
  if (frame === null || frame.type !== "event" || frame.kind !== "message") return false;
  socketState.held.delete(socket.device);
  return true;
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
function loopbackFetch(base: string, record?: RecordedRequest[]): typeof fetch {
  const real = globalThis.fetch;
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const request = input instanceof Request ? new Request(input, init) : new Request(url, init);
    record?.push({
      method: request.method,
      url,
      authorization: request.headers.get("authorization"),
      proof: request.headers.get("dpop"),
      body: typeof init?.body === "string" ? init.body : "",
    });
    if (!url.startsWith(`${ORIGIN}/`)) return real(input, init);
    const target = `${base}${url.slice(ORIGIN.length)}`;
    return input instanceof Request ? real(new Request(target, input)) : real(target, init);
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

/** A promise whose value a test gives it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
    dataDir: environment.env.DATA_DIR ?? "",
    authentik,
    sockets,
    logs: () => logged.mock.calls.map((args: unknown[]) => args.map(String).join(" ")),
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

/** The group of a message, which is the first part of its identifier. */
function groupOf(messageId: string): string {
  return messageId.slice(0, messageId.indexOf("/"));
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
  /** The lines that the gateway and its modules wrote to the log. */
  logs: string[];
  /** The requests that the demonstration sent. */
  requests: RecordedRequest[];
  /** The frames that the clients of the demonstration gave to their sockets. */
  frames: SentFrame[];
  /** The names that the run left in its own temporary directory. */
  left: string[];
  /** The address of `/readyz` of the gateway of the run. */
  ready: string | null;
}

/** Runs the demonstration once, and records what it sent and what the gateway wrote. */
async function runDemo(): Promise<DemoRun> {
  const run: DemoRun = { lines: [], logs: [], requests: [], frames: socketState.frames, left: [], ready: null };
  // The demonstration makes its temporary directory below `TMPDIR`. A directory of its own keeps the check of
  // the files that it leaves to this run, whatever other runs of the tests leave in the directory of the system.
  const root = mkdtempSync(join(tmpdir(), "tukyr-demo-m5-s2-test-"));
  const temporary = globalThis.process.env.TMPDIR;
  globalThis.process.env.TMPDIR = root;
  const real = globalThis.fetch;
  globalThis.fetch = loopbackFetch("", run.requests);
  globalThis.WebSocket = TestSocket;
  sockets.reset();
  const log = spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    run.logs.push(values.map((value) => String(value)).join(" "));
  });
  try {
    await runConversationDemo((line) => run.lines.push(line));
  } finally {
    log.mockRestore();
    globalThis.WebSocket = RealSocket;
    globalThis.fetch = real;
    run.frames = [...socketState.frames];
    run.ready = run.requests.find((request) => new URL(request.url).pathname === "/readyz")?.url ?? null;
    sockets.reset();
    if (temporary === undefined) delete globalThis.process.env.TMPDIR;
    else globalThis.process.env.TMPDIR = temporary;
    run.left = readdirSync(root);
    rmSync(root, { recursive: true, force: true });
  }
  return run;
}

/** The base64url of a text. */
function base64url(text: string): string {
  return Buffer.from(encoder.encode(text)).toString("base64url");
}

/** The text of a member of a JSON object, which it must hold. */
function textOfBody(body: string, member: string): string {
  const value: unknown = JSON.parse(body);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The body is no JSON object.");
  const text = (value as Record<string, unknown>)[member];
  if (typeof text !== "string" || text === "") throw new Error(`The body has no text member ${member}.`);
  return text;
}

/** Runs a child process and gives its exit code and its output; a child that does not end by itself is stopped. */
async function child(source: string, environment: Record<string, string>): Promise<{ code: number | null; output: string; ended: boolean }> {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-client-child-"));
  const file = join(directory, "child.ts");
  writeFileSync(file, source);
  const spawned = Bun.spawn([globalThis.process.execPath, "run", file], {
    cwd: ROOT,
    env: { ...globalThis.process.env, ...environment },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text()]).then(
    ([out, err]) => `${out}${err}`,
  );
  const ended = await Promise.race([
    spawned.exited.then(() => true),
    Bun.sleep(CHILD_MS).then(() => false),
  ]);
  if (!ended) spawned.kill();
  const code = ended ? await spawned.exited : null;
  const text = await output;
  rmSync(directory, { recursive: true, force: true });
  return { code, output: text, ended };
}

/** The token pairs and the key of the clients of a child process. */
async function pairsOf(run: Run, accounts: string[]): Promise<{ pairs: { account: string; accessToken: string; idToken: string }[]; key: string }> {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("The key of the test is not a key pair.");
  const publicJwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const privateJwk = await crypto.subtle.exportKey("jwk", keys.privateKey);
  const { x, y } = publicJwk;
  if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the test has no coordinates.");
  const pairs = [];
  for (const account of accounts) {
    const pair = await run.authentik.pair(account, { crv: "P-256", kty: "EC", x, y }, "code");
    pairs.push({ account, ...pair });
  }
  return { pairs, key: JSON.stringify(privateJwk) };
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

test("LIB-3 LIB-15: a restart loses no message", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, a2: second } = await connect(a1, a2);

  // The first text arrives while the second person is online, and the second text while its application is stopped.
  value(await first.send("a2", "first text"));
  await a2.received("first text");
  await a1.sent("first text");
  await waitFor(() => run.sockets.count("d1", "receipt") >= 2 && run.sockets.count("d2", "receipt") >= 2, "the receipts of the first text");
  second.close();

  value(await first.send("a2", "second text"));
  await a1.sent("second text");
  await waitFor(() => run.sockets.count("d1", "receipt") >= 3, "the receipt of the own event of the second text");

  // The second person starts again over the same storage: the message that waited at the gateway arrives, and the
  // message that it had received already is not given to the application a second time.
  const again = await open(a2);
  await a2.received("second text");
  await waitFor(() => run.sockets.count("d2", "receipt") >= 3, "the receipts of the second person after its start");
  expect(textsOf(a2)).toEqual(["first text", "second text"]);
  expect(a2.events.filter((event) => event.kind === "text").map((event) => event.sender)).toEqual(["a1", "a1"]);

  // The restarted client is the client of the conversation: it answers with the same conversation.
  expect(value(await again.conversations.open("a1"))).toBe(groupOf(value(await first.send("a2", "third text"))));
  await a2.received("third text");
  expect(textsOf(a2)).toEqual(["first text", "second text", "third text"]);
}, TEST_MS);

test("LIB-24: a block holds in the application, and after an unblock both persons write again", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, a2: second, group } = await connect(a1, a2);

  // The gateway accepts a text of a2 before the block, and the event of that text is kept at the socket of a1.
  run.sockets.holdMessage("d1");
  value(await second.send("a1", "before the block"));
  await a2.sent("before the block");
  await waitFor(() => run.sockets.keepsMessage("d1"), "the event at the socket of a1");

  // The block comes, and then the gateway delivers the event: it is not given to the application of a1.
  value(await first.conversations.block("a2"));
  expect(value(await first.conversations.blocks())).toEqual(["a2"]);
  run.sockets.releaseMessage("d1");
  await waitFor(() => run.sockets.count("d1", "receipt") >= 2, "the receipt of the event of the blocked account");
  expect(textsOf(a1)).toEqual([]);
  expect(await a1.store.list("message/")).toEqual([]);
  expect((await second.send("a1", "while blocked")).ok).toBe(false);

  // The unblock sets the grant again, and both persons write in the same conversation.
  value(await first.conversations.unblock("a2"));
  expect(value(await first.conversations.blocks())).toEqual([]);
  const again = value(await second.send("a1", "after the unblock"));
  expect(groupOf(again)).toBe(group);
  await a1.received("after the unblock");
  const mine = value(await first.send("a2", "from a1 again"));
  expect(groupOf(mine)).toBe(group);
  await a2.received("from a1 again");
  expect(textsOf(a1)).toEqual(["after the unblock"]);
  expect(textsOf(a2)).toEqual(["from a1 again"]);
}, TEST_MS);

test("LIB-2: the gateway holds no text", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, a2: second } = await connect(a1, a2);
  const queue = join(run.dataDir, "pending-event");

  // The second person is off. The first person writes, and the gateway queues the message for the device that is off.
  second.close();
  const messageId = value(await first.send("a2", FIRST_TEXT));
  const group = groupOf(messageId);
  expect(await countFilesWithText(queue, `"deviceId":"d2","groupId":"${group}"`)).toBeGreaterThan(0);
  expect(await countFilesWithText(queue, '"topic":"chat"')).toBeGreaterThan(0);

  // No file of the data directory holds a text of a message, in any form.
  expect(await countFilesWithText(run.dataDir, FIRST_TEXT)).toBe(0);
  expect(await countFilesWithText(run.dataDir, SECOND_TEXT)).toBe(0);

  // The same search finds a text that is there: the account of the device that is off, in the record of its
  // pending event, and the identifier of the conversation, which the records of the gateway hold.
  expect(await countFilesWithText(queue, '"account":"a2","deviceId":"d2"')).toBeGreaterThan(0);
  expect(await countFilesWithText(run.dataDir, group)).toBeGreaterThan(0);

  // The same search finds the text of a message that a client sends without encrypting it. The first person
  // stops, and a session of its device sends the base64url of the text as the message of a `publish` frame.
  first.close();
  const store = openSealedStore(a1.store, a1.key);
  const identity = value(await loadIdentity(store, "a1", "d1"));
  const tokens = openConnectionTokens(a1.source, identity, run.clock);
  const current = value(await tokens.current());
  const socket = new RealSocket(`ws://127.0.0.1:${run.gateway?.port ?? 0}/v1/connect`, { headers: { origin: ALLOWED_ORIGIN } });
  const answers: Record<string, unknown>[] = [];
  socket.onmessage = (event: MessageEvent) => {
    const frame = typeof event.data === "string" ? frameOf(event.data) : null;
    if (frame !== null) answers.push(frame);
  };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("The session of the test did not open."));
  });
  socket.send(
    JSON.stringify({
      type: "authenticate",
      token: current.token,
      proof: await tokens.proof("GET", `${ORIGIN}/v1/connect`, current.token),
      device_id: "d1",
    }),
  );
  await waitFor(() => answers.some((frame) => frame.type === "authenticated"), "the session of the test");
  const entry = await entryOf(a1, group);
  const epoch = entry?.state?.epoch;
  if (epoch === undefined) throw new Error("The first person holds no state of the conversation.");
  const requestId = crypto.randomUUID();
  socket.send(
    JSON.stringify({
      type: "publish",
      request_id: requestId,
      group_id: group,
      epoch,
      recipient: "a2",
      channel: "conversation",
      topic: "chat",
      message: base64url(FIRST_TEXT),
      idempotency_key: crypto.randomUUID(),
    }),
  );
  await waitFor(() => answers.some((frame) => frame.request_id === requestId), "the answer of the gateway to the message");
  expect(answers.find((frame) => frame.request_id === requestId)?.type).toBe("published");

  // The gateway keeps the text of that message as the client sent it: the search finds it, as it found no text of
  // the message of the library.
  expect(await countFilesWithText(run.dataDir, FIRST_TEXT)).toBeGreaterThan(0);
  socket.close();
}, TEST_MS);

test("LIB-29: a text sent at once after a change of the timer carries the new timer", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, group } = await connect(a1, a2);

  // The change of the timer returns when the gateway took it: the entry of the group gets the new value only
  // with the own event of the change, which comes a moment later.
  value(await first.timers.set(group, 60));
  value(await first.send("a2", "at once"));
  expect((await a2.received("at once")).content?.timer).toBe(60);

  // With the own event of the change, the timer of the entry is the new value and no change is in the outgoing
  // messages: a later text goes out with the timer of the entry.
  await a1.sent("at once");
  await waitFor(async () => (await entryOf(a1, group))?.timer === 60, "the timer of the entry of the first person");
  const later = value(await first.send("a2", "later"));
  expect((await a2.received("later")).content?.timer).toBe(60);
  await a1.sent("later");
  expect(await outgoingOf(a1, group, later)).toEqual(null);
}, TEST_MS);

test("LIB-29: a text sent before the own event of a change of the timer carries the new timer", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, group } = await connect(a1, a2);

  // The own event of the change never reaches the inbox of the first person: its entry keeps the old timer, and
  // the change stays in the outgoing messages.
  run.sockets.holdMessage("d1");
  value(await first.timers.set(group, 60));
  value(await first.send("a2", "without the event"));
  expect((await a2.received("without the event")).content?.timer).toBe(60);
  const entry = await entryOf(a1, group);
  expect(entry?.timer).toBe(null);
  expect(entry?.outgoing.some((item) => item.content.kind === "timer")).toBe(true);
  expect(entry?.outgoing.every((item) => item.content.timer === 60)).toBe(true);
  // The second person got the change with the event of the message of the first person.
  await waitFor(async () => (await entryOf(a2, group))?.timer === 60, "the timer of the entry of the second person");
}, TEST_MS);

test("LIB-29: a text sent at once after the timer is switched off carries no timer", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, group } = await connect(a1, a2);

  value(await first.timers.set(group, 60));
  await waitFor(async () => (await entryOf(a1, group))?.timer === 60, "the timer of the entry of the first person");
  value(await first.timers.set(group, null));
  value(await first.send("a2", "no timer"));
  expect((await a2.received("no timer")).content?.timer).toBe(null);
}, TEST_MS);

test("LIB-29: a text sent without a session after a change of the timer carries the new timer", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, group } = await connect(a1, a2);

  // The session of the first person ends and no socket opens again: the device is off, and the library is not
  // closed. The gateway took no change of the timer, and the entry of the group keeps the old value.
  if (run.gateway !== null) await run.gateway.stop();
  run.gateway = null;
  run.sockets.refuse();
  await waitFor(() => run.sockets.open("d1") === 0, "the end of the session of the first person");
  const notOpen = unknown("The session is not open.");
  expect(await first.timers.set(group, 60)).toEqual(notOpen);
  expect(await first.send("a2", "offline")).toEqual(notOpen);
  expect(await first.send("a2", "offline again")).toEqual(notOpen);

  // The change is in the outgoing messages of the entry: both texts go out with the new timer when the device
  // is online again, although the timer of the entry is still the old one.
  const entry = await entryOf(a1, group);
  expect(entry?.timer).toBe(null);
  expect(entry?.outgoing.map((item) => item.content.kind)).toEqual(["timer", "text", "text"]);
  expect(entry?.outgoing.map((item) => item.content.timer)).toEqual([60, 60, 60]);

  // The same without a session from the start: the timer is switched off again, and the next text goes out
  // without a timer.
  expect(await first.timers.set(group, null)).toEqual(notOpen);
  expect(await first.send("a2", "offline without timer")).toEqual(notOpen);
  const without = await entryOf(a1, group);
  expect(without?.timer).toBe(null);
  expect(without?.outgoing.map((item) => item.content.timer)).toEqual([60, 60, 60, null, null]);
}, TEST_MS);

test("M5-S2-T09: a step that gives no success closes the parts and gives its result", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const intervals = trackIntervals();
  try {
    // The storage holds the identity of the device, which another storage key does not decrypt.
    const client = await open(a1);
    expect(intervals.live()).toBe(1);
    client.close();
    expect(intervals.live()).toBe(0);
    const otherKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    if ("privateKey" in otherKey) throw new Error("The key of the test is not a secret key.");
    const wrongKey = await createClient({
      source: a1.source,
      store: a1.store,
      storageKey: otherKey,
      account: a1.account,
      deviceId: a1.deviceId,
      push: null,
      clock: run.clock,
      emit: () => undefined,
    });
    expect(wrongKey).toEqual(failure("storage_key", "The stored value does not decrypt with the storage key."));

    // The gateway refuses a token pair that another issuer signed.
    const stranger = await person(run, "a1", "d9");
    const refused = await createClient({
      source: {
        origin: ORIGIN,
        async pair(): Promise<{ accessToken: string; idToken: string; boundKeys: CryptoKeyPair }> {
          const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
          if (!("privateKey" in keys)) throw new Error("The key of the test is not a key pair.");
          const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
          const pair = await run.authentik.pair("a1", exported, "code", { access: { claims: { iss: "https://other.test/" } } });
          return { ...pair, boundKeys: keys };
        },
      },
      store: stranger.store,
      storageKey: stranger.key,
      account: stranger.account,
      deviceId: stranger.deviceId,
      push: null,
      clock: run.clock,
      emit: () => undefined,
    });
    expect(refused).toEqual(failure("refused", "The gateway refused the token pair."));

    // No socket opens: the session does not open, and the clock passes the 30 seconds of its limit.
    const offline = await person(run, "a2", "d2");
    run.sockets.refuse();
    const pending = createClient({
      source: offline.source,
      store: offline.store,
      storageKey: offline.key,
      account: offline.account,
      deviceId: offline.deviceId,
      push: null,
      clock: run.clock,
      emit: () => undefined,
    });
    // The connection tries its first socket at once: the wait for the session has begun.
    await waitFor(() => run.sockets.refused() >= 1, "the first attempt to open a session");
    expect(intervals.live()).toBe(2);
    run.clock.advance(29);
    run.clock.advance(1);
    expect(await pending).toEqual(unknown("The session did not open."));

    // Each start that gave no client left no interval of the runtime: the timers and the connection are closed.
    expect(intervals.live()).toBe(0);
  } finally {
    intervals.restore();
  }
}, TEST_MS);

test("M5-S2-T09: a closed client leaves no interval and its process ends by itself", async () => {
  const run = await startRun();
  const { pairs, key } = await pairsOf(run, ["a1", "a2"]);
  const source = `
import { createClient } from ${JSON.stringify(join(ROOT, "src/client/client.ts"))};

const ORIGIN = "https://gateway.test";
const PAGE_ORIGIN = "https://app.example";
const base = process.env.TUKYR_TEST_BASE ?? "";
const pairs = JSON.parse(process.env.TUKYR_TEST_PAIRS ?? "[]");
const jwk = JSON.parse(process.env.TUKYR_TEST_KEY ?? "{}");

// The intervals that the process started and did not clear.
const live = new Set();
const realSet = globalThis.setInterval;
const realClear = globalThis.clearInterval;
globalThis.setInterval = (handler, milliseconds, ...args) => {
  const timer = realSet(handler, milliseconds, ...args);
  live.add(timer);
  return timer;
};
globalThis.clearInterval = (timer) => {
  live.delete(timer);
  realClear(timer);
};

// The stand-in for the proxy that ends TLS.
const realFetch = globalThis.fetch;
const RealSocket = globalThis.WebSocket;
globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith(ORIGIN + "/")) return realFetch(input, init);
  const target = base + url.slice(ORIGIN.length);
  return input instanceof Request ? realFetch(new Request(target, input)) : realFetch(target, init);
};
globalThis.WebSocket = class extends RealSocket {
  constructor(url) {
    super(base.replace(/^http/, "ws") + new URL(url).pathname, { headers: { origin: PAGE_ORIGIN } });
  }
};

function ok(outcome) {
  if (!outcome.ok) throw new Error(outcome.kind === "failure" ? outcome.message : outcome.cause);
  return outcome.value;
}

const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
const publicKey = await crypto.subtle.importKey(
  "jwk",
  { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["verify"],
);
const clock = { now: () => Number(process.env.TUKYR_TEST_NOW ?? "0") };
const store = () => {
  const values = new Map();
  return {
    read: async (key) => values.get(key) ?? null,
    write: async (key, value) => void values.set(key, value),
    remove: async (key) => void values.delete(key),
    list: async (prefix) => [...values.keys()].filter((key) => key.startsWith(prefix)),
  };
};
const client = async (account, deviceId, emit) => {
  const pair = pairs.find((entry) => entry.account === account);
  return createClient({
    source: { origin: ORIGIN, pair: async () => ({ accessToken: pair.accessToken, idToken: pair.idToken, boundKeys: { privateKey, publicKey } }) },
    store: store(),
    storageKey: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    account,
    deviceId,
    push: null,
    clock,
    emit,
  });
};

let received;
const got = new Promise((resolve) => {
  received = resolve;
});
const a1 = ok(await client("a1", "d1", () => undefined));
const a2 = ok(await client("a2", "d2", (event) => {
  if (event.kind === "text" && event.sender === "a1") received();
}));
const link = ok(await a1.invite());
ok(await a2.redeem(link));
const requests = ok(await a1.conversations.requests());
ok(await a1.conversations.decide(requests[0].inviteId, true));
const group = ok(await a1.conversations.open("a2"));
ok(await a1.timers.set(group, 60));
ok(await a1.send("a2", "hello from a1"));
await got;
const before = live.size;
a1.close();
a2.close();
console.log("intervals " + before + " " + live.size);
`;
  const result = await child(source, {
    TUKYR_TEST_BASE: run.base,
    TUKYR_TEST_PAIRS: JSON.stringify(pairs),
    TUKYR_TEST_KEY: key,
    TUKYR_TEST_NOW: String(run.clock.now()),
  });

  // The child ends by itself after `close`, with no interval of the library left.
  expect(result.ended).toBe(true);
  expect(result.output).toContain("intervals 3 0");
  expect(result.code).toBe(0);
});

test("M5-S2-T09: the demonstration ends by itself and writes its five lines", async () => {
  const source = `import { runConversationDemo } from ${JSON.stringify(join(ROOT, "scripts/demo-m5-s2.ts"))};\nawait runConversationDemo((line) => console.log(line));\n`;
  const result = await child(source, {});

  expect(result.ended).toBe(true);
  expect(result.code).toBe(0);
  expect(result.output.trim().split("\n")).toEqual(LINES);
}, TEST_MS);

test("M5-S2-T09: the demonstration writes no text, token, key or link", async () => {
  const run = await runDemo();

  // The values that the run sent to the gateway beside the messages: the tokens of the requests, their proofs of
  // possession, the redemption key and the acceptance of the second person.
  const redemption = run.requests.find((request) => request.method === "POST" && /^\/v1\/invites\/[^/]+\/redemption$/.test(new URL(request.url).pathname));
  if (redemption === undefined) throw new Error("The demonstration sent no redemption of an invite.");
  const credentials = run.requests.flatMap((request) =>
    request.authorization === null || request.proof === null ? [] : [request.authorization.replace(/^Bearer /, ""), request.proof],
  );
  const values = [textOfBody(redemption.body, "key"), textOfBody(redemption.body, "acceptance"), ...credentials];
  expect(credentials.length).toBeGreaterThan(0);

  // No line that the demonstration or the gateway wrote holds one of the values, and no line holds a text of a
  // message, which the persons wrote and which is no part of a line of the demonstration.
  const lines = [...run.lines, ...run.logs];
  expect(lines.filter((line) => values.some((value) => line.includes(value))).length).toBe(0);
  expect(run.logs.length).toBe(0);

  // No frame of a session holds a text of a message, and a `publish` frame carries the keys of the outbox alone.
  const frames = run.frames.map((item) => JSON.stringify(item.frame));
  expect(run.frames.filter((item) => item.type === "publish").length).toBe(3);
  for (const frame of frames) {
    expect(frame.includes(FIRST_TEXT) || frame.includes(SECOND_TEXT)).toBe(false);
    expect(frame.includes(base64url(FIRST_TEXT)) || frame.includes(base64url(SECOND_TEXT))).toBe(false);
  }
  for (const item of run.frames.filter((entry) => entry.type === "publish")) {
    expect(Object.keys(item.frame).sort()).toEqual(
      ["channel", "epoch", "group_id", "idempotency_key", "message", "recipient", "request_id", "topic", "type"].sort(),
    );
  }

  // The connection tokens of the sessions are the tokens of the requests, and no line of the log holds one of them.
  const tokens = run.frames.flatMap((item) => (typeof item.frame.token === "string" ? [item.frame.token] : []));
  expect(tokens.length).toBeGreaterThan(0);
  for (const token of tokens) expect(credentials.includes(token)).toBe(true);
}, TEST_MS);

test("M5-S2-T09: a failure of the client names no text of a message", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first } = await connect(a1, a2);
  const secret = "a text that no failure names";

  // No contact accepted a message request of the third person, and no message leaves.
  const refused = await first.send("a3", secret);
  expect(refused).toEqual(failure("not_accepted", "The contact did not accept a message request."));
  expect(run.sockets.count("d1", "publish")).toBe(0);

  // A text that is too long is refused before it is encrypted, and the failure names no part of it.
  const tooLong = await first.send("a2", "x".repeat(16_385));
  expect(tooLong).toEqual(failure("too_large", "The text is larger than 16384 bytes."));
  expect(run.sockets.count("d1", "publish")).toBe(0);
  const allowed = value(await first.send("a2", "x".repeat(16_384)));
  expect(allowed.startsWith(`${groupOf(allowed)}/a1/`)).toBe(true);
  await a2.received("x".repeat(16_384));

  // The timers refuse a timer that is not valid, and a closed client sends nothing.
  const group = groupOf(allowed);
  expect(await first.timers.set(group, 4)).toEqual(failure("timer", "The timer is not valid."));
  first.close();
  expect(await first.send("a2", secret)).toEqual(unknown("The session is not open."));
  expect(await first.timers.set(group, 60)).toEqual(failure("closed", "The timers are closed."));
  expect(await first.timers.sweep()).toEqual(success([]));
}, TEST_MS);

test("M5-S2-T09: a device that was registered before starts without a network", async () => {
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

test("M5-S2-T09: a refusal of the registration in the background reaches the application", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const first = await open(a1);
  first.close();

  // The gateway limits the first exchange of the registration, and then answers.
  const online = globalThis.fetch;
  let limited = true;
  let exchanges = 0;
  let registrations = 0;
  const watching = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    if (url === `${ORIGIN}/v1/token` && body.includes('"purpose":"device_registration"')) {
      exchanges += 1;
      if (limited) {
        limited = false;
        return Promise.resolve(new Response(null, { status: 429 }));
      }
    }
    if (url === `${ORIGIN}/v1/devices`) registrations += 1;
    return online(input, init);
  }) as typeof fetch;
  globalThis.fetch = watching;
  try {
    // A limit passes: nothing is told to the application, and the registration is tried again after 1 second of the clock.
    const client = await open(a1);
    await waitFor(() => run.sockets.open("d1") === 1, "the session of the first person");
    expect(a1.events).toEqual([]);
    run.clock.advance(1);
    await waitFor(() => registrations === 1, "the registration after the limit");
    expect(exchanges).toBe(2);
    expect(a1.events).toEqual([]);
    client.close();

    // The gateway refuses the token pair of the device at the next start.
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    if (!("privateKey" in keys)) throw new Error("The key of the token pair is not a key pair.");
    const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
    const { x, y } = exported;
    if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the token pair has no coordinates.");
    const refused: TokenSource = {
      origin: ORIGIN,
      async pair(): Promise<{ accessToken: string; idToken: string; boundKeys: CryptoKeyPair }> {
        const pair = await run.authentik.pair("a1", { crv: "P-256", kty: "EC", x, y }, "code", { access: { claims: { iss: "https://other.test/" } } });
        return { ...pair, boundKeys: keys };
      },
    };
    const before = exchanges;
    const again = value(await createClient({ ...optionsOf(a1), source: refused }));
    await waitFor(() => a1.events.some((event) => event.kind === "registration_refused"), "the event of the refused registration");
    expect(a1.events).toEqual([{ kind: "registration_refused", groupId: "", messageId: null, sender: null, content: null, missing: 0 }]);

    // The registration is not tried again, whatever the clock says.
    run.clock.advance(120);
    await Bun.sleep(300);
    expect(exchanges).toBe(before + 1);
    again.close();
  } finally {
    globalThis.fetch = online;
  }
}, TEST_MS);

// The outbox and the conversations have no close of their own: the interval of a message that the gateway limited or that waits for a newer commit, and the 30 seconds of the runtime that `open` waits for a welcome, stay after `close` of the client.
test.todo("M5-S2-T09: a closed client leaves no interval of the outbox and no timeout of the conversations");

test("M5-S2-T09: nothing reaches the application after close", async () => {
  const run = await startRun();
  const a1 = await person(run, "a1", "d1");
  const a2 = await person(run, "a2", "d2");
  const { a1: first, a2: second } = await connect(a1, a2);
  second.close();

  // The storage of the second person waits at every read of a message while the gate is closed.
  const store = a2.store;
  let gate: Promise<void> | null = null;
  let reached = false;
  a2.store = {
    ...store,
    async read(key: string): Promise<Uint8Array | null> {
      if (gate !== null && key.startsWith("message/")) {
        reached = true;
        await gate;
      }
      return store.read(key);
    },
  };
  const again = await open(a2);
  const waiting = deferred();
  gate = waiting.promise;

  // The first person writes, and the inbox of the second person reads the message of the event.
  value(await first.send("a2", "after the close"));
  await waitFor(() => reached, "the read of the message of the event");

  // The application closes its client while the event is being processed.
  again.close();
  waiting.resolve();
  gate = null;
  await Bun.sleep(300);
  expect(a2.events).toEqual([]);
}, TEST_MS);

test("M5-S2-T09: a closed client leaves no interval, whatever it was doing", async () => {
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
