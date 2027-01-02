/**
 * The clients of the tests of the inbox and the outbox, over the real gateway
 * of the test process.
 *
 * A harness starts the gateway with `startGateway` on a port of the loopback
 * interface, with a temporary data directory, the test issuer and the issuer
 * that imitates authentik. Its clock is a clock that the test moves, and the
 * clients read the same clock. No test waits for a real time: a test that
 * needs a timer of the library moves the clock and waits for the tick of that
 * timer.
 *
 * A client is one device of one account: its identity, its contact book, its
 * storage, its group engine, its group book, its connection tokens, its
 * session, its inbox and its outbox. `stop` ends the session and drops the
 * parts of the library, and `start` builds them again over the same storage,
 * as after a restart of the application.
 *
 * The server of Bun reports an `http` address for the gateway, and the modules
 * demand an `https` address. The harness tells the gateway its public origin,
 * `https://gateway.test`, and sends every request for that origin to the
 * loopback address, as a proxy that ends TLS does.
 *
 * The storage of a client can stop at a write: `failWrite` makes the next
 * write whose name matches fail before it lands or after it lands, which is a
 * stop of the application between two steps. The session of a client can lose
 * a frame or an answer, hold an answer, change an `event` frame before the
 * inbox gets it and keep an `event` frame from the inbox.
 *
 * A session can also act as a gateway that is not honest: `inject` gives a
 * frame of the gateway to the handler of its type, and `tamperAnswer` changes
 * the answer of the gateway before the client gets it.
 *
 * A test can give a client the stored identity of a second device of a person
 * with `secondDeviceIdentity`, and it can build parts over a session that is
 * not open yet with `beforeOpen`.
 */

import { spyOn } from "bun:test";
import { openConnection, type Connection } from "../../src/client/connection.ts";
import { openContactBook, type ContactBook } from "../../src/client/contacts.ts";
import type { Content } from "../../src/client/content.ts";
import { openGroupBook, type GroupBook, type GroupEntry } from "../../src/client/groups.ts";
import { loadIdentity, type Identity } from "../../src/client/identity.ts";
import { openInbox, type ClientEvent, type Inbox } from "../../src/client/inbox.ts";
import { fromBase64Url, toBase64Url } from "../../src/client/keys.ts";
import { openGroupEngine, type GroupCrypto, type GroupEngine, type GroupState } from "../../src/client/mls.ts";
import { openOutbox, type Outbox } from "../../src/client/outbox.ts";
import { openSealedStore, type ClientStore, type SealedStore } from "../../src/client/store.ts";
import { closeConnectionTokens, ensureDevice, openConnectionTokens, type ConnectionTokens, type TokenSource } from "../../src/client/token.ts";
import type { Clock } from "../../src/clock.ts";
import { loadConfig } from "../../src/config.ts";
import { startGateway, type GatewayHandle } from "../../src/gateway.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../../src/result.ts";
import { clientStateDecoder, decode } from "ts-mls";
import { createAuthentikIssuer, type AuthentikIssuer, type AuthentikPair } from "./authentik.ts";
import { createTestEnv, type TestEnv } from "./env.ts";
import { createTestIssuer, type TestIssuer } from "./issuer.ts";
import { createWebAppFixture, type WebAppFixture } from "./webapp-files.ts";

/** The origin at which the gateway of the tests is reached. */
export const ORIGIN = "https://gateway.test";

/** The origin that the allowlist of the test environment permits. */
export const ALLOWED_ORIGIN = "https://app.example";

/** The time of the clock of the tests. */
export const NOW = 1_700_000_000;

/** The milliseconds that a test waits for a frame or for a state that it expects. */
export const WAIT_MS = 5000;

/** The milliseconds between two looks of a test that waits for a condition. */
export const LOOK_MS = 5;

/** A clock whose time a test moves. */
export interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** The storage of a client in the memory of the test, which can stop at a write. */
export interface FaultStore extends ClientStore {
  /** The number of writes that the storage took. */
  writes(): number;
  /** The number of writes at which the storage stopped. */
  stops(): number;
  /** The names of the keys that the storage holds. */
  keys(): string[];
  /** Makes the next write whose name matches fail before it lands or after it lands. */
  failWrite(match: (key: string) => boolean, mode: "before" | "after"): void;
  /** Makes the nth write from now on fail before it lands or after it lands. */
  failNth(nth: number, mode: "before" | "after"): void;
  /** Takes the faults away. */
  heal(): void;
}

/** The session of a client, which can lose a frame or an answer and change the frames of the gateway. */
export interface FaultConnection extends Connection {
  /** Every frame that the client gave to `send`, in the order of the calls. */
  readonly frames: object[];
  /** Every frame that reached the session, in the order of the calls. */
  readonly sent: object[];
  /** Every answer that the session gave to a frame of the client, in the order of the answers. */
  readonly answers: object[];
  /** The number of frames that the session sent and that have no answer yet. */
  unanswered(): number;
  /** The number of frames of a type that the client gave to `send`. */
  count(type: string): number;
  /** The number of frames of a type that reached the session. */
  countSent(type: string): number;
  /** The next frame of a type is not sent. */
  dropNext(type: string): void;
  /**
   * The next frame of a type is sent, and its answer is lost.
   *
   * With `after` the session waits for the answer of the gateway before it gives `unknown`, so that the gateway processed the frame: that is an answer that reached the client and never reached the application.
   */
  loseAnswer(type: string, after?: boolean): void;
  /** The answer of the next frame of a type is given after `release`. */
  holdAnswer(type: string, release: Promise<void>): void;
  /** Changes each `event` frame before the inbox gets it. */
  tamperEvent(change: (frame: object) => object): void;
  /** Changes the answer of the next frame of a type before the client gets it. */
  tamperAnswer(type: string, change: (answer: object) => object): void;
  /** Gives a frame of the gateway to the handler that the client registered for its type. */
  inject(type: string, frame: object): Promise<void>;
  /** Keeps the `event` frames of these numbers from the inbox. */
  keepEvent(...numbers: number[]): void;
  /** Gives the `event` frame of a number to the inbox after `release`. */
  holdEvent(number: number, release: Promise<void>): void;
  /** Every `event` frame that the session received, in the order of the frames. */
  readonly received: Record<string, unknown>[];
  /** Every frame that the session received from the gateway, in the order of the frames. */
  readonly incoming: Record<string, unknown>[];
}

/** One client device of a test. */
export interface Client {
  account: string;
  deviceId: string;
  identity: Identity;
  /** The storage key of the device, which a restart reads again. */
  key: CryptoKey;
  raw: FaultStore;
  store: SealedStore;
  tokens: ConnectionTokens;
  source: TokenSource;
  book: ContactBook;
  engine: GroupEngine & GroupCrypto;
  groups: GroupBook;
  /** The session of the run, which the inbox and the outbox use. */
  connection: FaultConnection;
  inbox: Inbox;
  outbox: Outbox;
  /** Whether the run processes the events of the gateway. */
  hasInbox: boolean;
  /** The events that the application of the run received. */
  events: ClientEvent[];
  /** The messages that the outbox of the run reported as accepted. */
  accepted: { messageId: string; at: number }[];
  /** Ends the session and drops the parts of the library. */
  stop(): void;
  /** Builds the parts of the library again over the same storage and opens a session. */
  start(options?: ClientOptions): Promise<void>;
}

/** The parts of the library that a run of a client builds. */
export interface ClientOptions {
  /** Whether the run opens an inbox. A run without an inbox processes no event of the gateway. */
  inbox?: boolean;
  /** The numbers of the `event` frames that the run keeps from the inbox. */
  keepEvent?: number[];
  /** The stored identity of the device, when a test gives one: the text under the name `identity`. */
  identity?: string;
  /** Runs after the parts of the run are built and before its session opens, so that a test can register its handlers. */
  beforeOpen?: (client: Client) => void;
  /** The application of the run throws for an event for which this gives `true`, as an application that cannot take the event. */
  failEmit?: (event: ClientEvent) => boolean;
}

/** The gateway of a test, with what the test needs to talk to it. */
export interface Harness {
  clock: ManualClock;
  gateway: GatewayHandle;
  /** The temporary directory of the gateway: its data directory is `data` in it. */
  dir: string;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The lines that the gateway and its modules wrote to the log. */
  logs(): string[];
  /** The number of requests of a method that the clients sent to a path of the gateway. */
  requests(method: string, path: string): number;
  /** A client whose device is registered at the gateway and whose session is open. */
  client(account: string, deviceId: string, options?: ClientOptions): Promise<Client>;
  /** A request of a client with its connection token and a proof of possession for the public origin. */
  call(client: Client, method: string, path: string, body?: unknown): Promise<Response>;
  /** The key packages of an account that are available at the gateway. */
  available(client: Client, account: string): Promise<{ id: string; device_id: string }[]>;
  /**
   * A conversation of two clients that the first client created at the
   * gateway and holds as an entry, without a member besides itself: the
   * clients pin each other and they grant each other the right to write.
   */
  group(first: Client, second: Client): Promise<string>;
  /**
   * A conversation of two clients: the group of `group`, then a commit of the
   * first client that adds the second with a welcome, and both inboxes
   * processed the events of the group that the gateway delivered to them. The
   * first event of the group that follows is the event 3. A client without an
   * inbox processes no event, so the gateway keeps its events for a later
   * run.
   */
  conversation(first: Client, second: Client): Promise<string>;
  /** Publishes a key package of a client with an identifier that the test chooses, and with another protocol part when it gives one. */
  publish(client: Client, id: string, mls?: string): Promise<void>;
  /** A content of the kind `text` with a new identifier. */
  text(text: string): Content;
  /**
   * Stops the gateway and starts a new one over the same data directory, as a
   * restart of the process. `between` runs while no gateway listens, and the
   * clients open their sessions again with `start` after it.
   */
  restart(between?: () => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}

/** What a test adds to the gateway of a harness. */
export interface HarnessOptions {
  /** A function that each frame of a session passes before the gateway handles it: the `frameGate` of `GatewayOptions`. */
  frameGate?: (type: string) => Promise<void>;
}

/** The value of a result that succeeded. */
export function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`The outcome is not a success: ${describe(outcome)}`);
  return outcome.value;
}

/** The text of a result that is not a success. */
export function describe(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? `${outcome.reason}: ${outcome.message}` : `unknown: ${outcome.cause}`;
}

/** Waits for a condition of a test, and gives up after the milliseconds that a frame may take. */
export async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`The test waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(LOOK_MS);
  }
}

/** Waits for a promise, and gives up after the milliseconds that a frame may take. */
export async function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The test waited ${WAIT_MS} ms for ${what}.`)), WAIT_MS);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Waits for a tick of the timer of the library, which reads the clock that the test moved. */
export async function tick(): Promise<void> {
  await Bun.sleep(150);
}

/** A promise whose value a test gives it. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The own field of a frame that is a text, or `null`. */
export function textOf(frame: object, name: string): string | null {
  if (!Object.hasOwn(frame, name)) return null;
  const value: unknown = (frame as Record<string, unknown>)[name];
  return typeof value === "string" ? value : null;
}

/** The own field of a frame that is a whole number, or `null`. */
export function numberOf(frame: object, name: string): number | null {
  if (!Object.hasOwn(frame, name)) return null;
  const value: unknown = (frame as Record<string, unknown>)[name];
  return typeof value === "number" ? value : null;
}

/** The frames of a type that a client gave to `send`. */
export function framesOf(connection: FaultConnection, type: string): Record<string, unknown>[] {
  return connection.frames
    .filter((frame) => textOf(frame, "type") === type)
    .map((frame) => frame as Record<string, unknown>);
}

/** The texts of the events of the kind `text` that the application of a client received. */
export function textsOf(events: ClientEvent[]): string[] {
  const texts: string[] = [];
  for (const event of events) {
    if (event.kind !== "text" || event.content === null) continue;
    const body: unknown = event.content.body;
    if (typeof body === "object" && body !== null && "text" in body && typeof body.text === "string") texts.push(body.text);
  }
  return texts;
}

/** The entry of a group that a client holds, or `null`. */
export async function entryOf(client: Client, groupId: string): Promise<GroupEntry | null> {
  return value(await client.groups.read(groupId));
}

/** A clock that stands at the time of the tests and that a test moves. */
export function manualClock(): ManualClock {
  let time = NOW;
  return {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
}

/** A storage in the memory of the test, which can stop at a write. */
export function faultStore(): FaultStore {
  const values = new Map<string, Uint8Array>();
  let writes = 0;
  let stops = 0;
  let fault: { match: (key: string) => boolean; mode: "before" | "after"; left: number } | null = null;

  return {
    async read(key: string): Promise<Uint8Array | null> {
      return values.get(key) ?? null;
    },

    async write(key: string, value: Uint8Array): Promise<void> {
      writes += 1;
      const armed = fault;
      const hit = armed !== null && armed.match(key);
      if (hit && armed.left <= 1) fault = null;
      if (hit && armed.left > 1) armed.left -= 1;
      if (hit) stops += 1;
      if (hit && armed.mode === "before") throw new Error("The storage stopped before the write.");
      values.set(key, value);
      if (hit) throw new Error("The storage stopped after the write.");
    },

    async remove(key: string): Promise<void> {
      values.delete(key);
    },

    async list(prefix: string): Promise<string[]> {
      return [...values.keys()].filter((key) => key.startsWith(prefix));
    },

    writes: () => writes,
    stops: () => stops,
    keys: () => [...values.keys()],

    failWrite(match: (key: string) => boolean, mode: "before" | "after"): void {
      fault = { match, mode, left: 1 };
    },

    failNth(nth: number, mode: "before" | "after"): void {
      fault = { match: () => true, mode, left: nth };
    },

    heal(): void {
      fault = null;
    },
  };
}

/** The session of a client over its real session, which can lose a frame or an answer and change the frames of the gateway. */
export function wrapConnection(real: Connection): FaultConnection {
  const frames: object[] = [];
  const sent: object[] = [];
  const answers: object[] = [];
  let unanswered = 0;
  const faults = new Map<string, { kind: "drop" | "lose" | "hold"; release: Promise<void>; after: boolean }>();
  const kept = new Set<number>();
  const held = new Map<number, Promise<void>>();
  const received: Record<string, unknown>[] = [];
  const incoming: Record<string, unknown>[] = [];
  const handlers = new Map<string, (frame: object) => Promise<void>>();
  const changed = new Map<string, (answer: object) => object>();
  let tamper: ((frame: object) => object) | null = null;

  return {
    frames,
    sent,
    answers,
    unanswered: () => unanswered,
    received,
    incoming,
    count: (type: string) => frames.filter((frame) => textOf(frame, "type") === type).length,
    countSent: (type: string) => sent.filter((frame) => textOf(frame, "type") === type).length,

    dropNext(type: string): void {
      faults.set(type, { kind: "drop", release: Promise.resolve(), after: false });
    },

    loseAnswer(type: string, after = false): void {
      faults.set(type, { kind: "lose", release: Promise.resolve(), after });
    },

    holdAnswer(type: string, release: Promise<void>): void {
      faults.set(type, { kind: "hold", release, after: false });
    },

    tamperEvent(change: (frame: object) => object): void {
      tamper = change;
    },

    tamperAnswer(type: string, change: (answer: object) => object): void {
      changed.set(type, change);
    },

    async inject(type: string, frame: object): Promise<void> {
      const handler = handlers.get(type);
      if (handler === undefined) throw new Error(`The client registered no handler of the frames of the type ${type}.`);
      await handler(frame);
    },

    keepEvent(...numbers: number[]): void {
      for (const number of numbers) kept.add(number);
    },

    holdEvent(number: number, release: Promise<void>): void {
      held.set(number, release);
    },

    async send(frame: object): Promise<Outcome<object>> {
      frames.push(frame);
      const type = textOf(frame, "type");
      const fault = type === null ? undefined : faults.get(type);
      if (fault !== undefined && type !== null) faults.delete(type);
      if (fault?.kind === "drop") return unknown("The frame is lost.");
      sent.push(frame);
      unanswered += 1;
      const answer = real.send(frame).finally(() => {
        unanswered -= 1;
      });
      if (fault?.kind === "lose") {
        if (fault.after) await answer;
        else void answer;
        return unknown("The answer is lost.");
      }
      if (fault?.kind === "hold") await fault.release;
      const settled = await answer;
      if (!settled.ok) return settled;
      const change = type === null ? undefined : changed.get(type);
      if (change !== undefined && type !== null) changed.delete(type);
      const value = change === undefined ? settled.value : change(settled.value);
      answers.push(value);
      return success(value);
    },

    onFrame(type: string, handler: (frame: object) => Promise<void>): void {
      if (type !== "event") {
        const recorded = async (frame: object): Promise<void> => {
          incoming.push(frame as Record<string, unknown>);
          await handler(frame);
        };
        handlers.set(type, recorded);
        real.onFrame(type, recorded);
        return;
      }
      const wrapped = async (frame: object): Promise<void> => {
        received.push(frame as Record<string, unknown>);
        incoming.push(frame as Record<string, unknown>);
        const number = numberOf(frame, "number");
        if (number !== null && kept.has(number)) return;
        if (number !== null) {
          const release = held.get(number);
          if (release !== undefined) {
            held.delete(number);
            await release;
          }
        }
        await handler(tamper === null ? frame : tamper(frame));
      };
      handlers.set(type, wrapped);
      real.onFrame(type, wrapped);
    },

    onOpen(handler: () => Promise<void>): void {
      real.onOpen(handler);
    },

    close(): void {
      real.close();
    },
  };
}

/** A session of a test that answers what the test tells it to, without a gateway. */
export function stubConnection(answer: (frame: object) => Outcome<object>): FaultConnection {
  const connection = wrapConnection({
    send(frame: object): Promise<Outcome<object>> {
      return Promise.resolve(answer(frame));
    },
    onFrame(): void {
      // A stub session sends no frame.
    },
    onOpen(): void {
      // A stub session opens at once and sends nothing.
    },
    close(): void {
      // A stub session holds nothing.
    },
  });
  return connection;
}

/** The tokens of a test that opens no session and sends no request. */
export function stubTokens(clock: Clock): ConnectionTokens {
  return {
    current: () => Promise.resolve(success({ token: "token-of-the-stub", expiresAt: clock.now() + 300 })),
    proof: () => Promise.resolve("proof-of-the-stub"),
  };
}

/** A key that an issuer binds to a token pair: an EC key of the curve P-256. */
async function boundKeys(): Promise<{ keys: CryptoKeyPair; jwk: Record<string, string> }> {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const { x, y } = exported;
  if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the test has no coordinates.");
  return { keys, jwk: { crv: "P-256", kty: "EC", x, y } };
}

/** The public identity key of a key pair that no account uses. */
export async function otherIdentityKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  return toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
}

/** The parts of a client that a test builds without a session of the gateway. */
export interface LocalClient {
  identity: Identity;
  raw: FaultStore;
  store: SealedStore;
  book: ContactBook;
  engine: GroupEngine & GroupCrypto;
  groups: GroupBook;
}

/** A client without a session of the gateway: its identity, its storage, its contact book, its group engine and its groups. */
export async function localClient(account: string, deviceId: string): Promise<LocalClient> {
  const raw = faultStore();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The storage key of the test is not a secret key.");
  const store = openSealedStore(raw, key);
  const identity = value(await loadIdentity(store, account, deviceId));
  const book = openContactBook(store);
  return { identity, raw, store, book, engine: openGroupEngine(identity, book, store), groups: openGroupBook(store) };
}

/** A group of a client without a session: the engine creates it and the client stores its entry. */
export async function localGroup(client: LocalClient, kind: string, accounts: string[]): Promise<string> {
  const groupId = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const entry: GroupEntry = {
    kind,
    accounts,
    state: value(await client.engine.create(groupId)),
    number: 0,
    sequence: null,
    pending: null,
    outgoing: [],
    undelivered: [],
    timer: null,
    stalled: false,
  };
  value(await client.groups.update(groupId, () => Promise.resolve(success({ entry, result: undefined }))));
  return groupId;
}

/**
 * The stored identity of a second device of the person of `first`: the identity key of `first` and a new signature key.
 *
 * A device makes an identity key of its own when its storage holds none, so a test that needs a second device
 * with the identity key of the first one gives the client this text.
 */
export async function secondDeviceIdentity(first: Client): Promise<string> {
  const stored = value(await first.store.read("identity"));
  if (stored === null) throw new Error("The first device holds no identity.");
  const parsed: unknown = JSON.parse(stored);
  if (typeof parsed !== "object" || parsed === null || !("account" in parsed) || !("identity_key" in parsed)) {
    throw new Error("The stored identity of the first device is no identity.");
  }
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const { x, d } = exported;
  if (typeof x !== "string" || typeof d !== "string") throw new Error("The key of the test has no coordinates.");
  return JSON.stringify({ account: parsed.account, identity_key: parsed.identity_key, signature_key: { x, d } });
}

/** The name of a key of the storage of a client. */
export function isGroupKey(key: string): boolean {
  return key.startsWith("group/");
}

/** The name of a message of the storage of a client. */
export function isMessageKey(key: string): boolean {
  return key.startsWith("message/");
}

/** Starts a gateway and the clients of a test. */
export async function startHarness(overrides: Record<string, string | undefined> = {}, options: HarnessOptions = {}): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const issuer: TestIssuer = await createTestIssuer(clock);
  const authentik: AuthentikIssuer = await createAuthentikIssuer(clock);
  const environment: TestEnv = createTestEnv({
    PORT: "0",
    OIDC_ISSUER: issuer.url,
    OIDC_ALGORITHMS: "ES256,RS256",
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["JWT"] }]),
    // A test that makes several exchange requests of one account must not meet the limit of ten.
    TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1000",
    HEARTBEAT_INTERVAL_SECONDS: "1",
    // A test that moves its clock must not lose a session that answers no heartbeat.
    HEARTBEAT_TIMEOUT_SECONDS: "86400",
    ...overrides,
  });
  const loaded = loadConfig(environment.env);
  if (!loaded.ok) throw new Error("The environment of the test is not valid.");
  const webApp: WebAppFixture = createWebAppFixture();
  const logged = spyOn(console, "log").mockImplementation(() => undefined);
  const testFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://push.test/")) return Promise.resolve(new Response(null, { status: 201 }));
    return fetch(input, init);
  }) as typeof fetch;
  const lookup = (host: string): Promise<Outcome<string[]>> =>
    Promise.resolve(
      host === "push.test" ? success(["203.0.113.5"]) : failure("not_found", "The host of the endpoint cannot be resolved."),
    );
  const gatewayOptions = {
    clock,
    fetch: testFetch,
    webAppDir: webApp.dir,
    publicOrigin: ORIGIN,
    lookup,
    secondMilliseconds: 20,
    ...options,
  };
  const started = await startGateway(environment.env, gatewayOptions);
  if (!started.ok) {
    logged.mockRestore();
    await issuer.close();
    await authentik.close();
    environment.cleanup();
    webApp.cleanup();
    throw new Error("The gateway of the test does not start.");
  }
  let gateway: GatewayHandle = started.value;
  let base = `http://127.0.0.1:${gateway.port}`;
  const startedClients: Client[] = [];

  // The library sends its requests to the public origin, and this function sends them to the loopback address.
  const real = fetch;
  const seen: { method: string; path: string }[] = [];
  const proxied = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${ORIGIN}/`)) return real(input, init);
    const path = url.slice(ORIGIN.length);
    seen.push({ method: init?.method ?? (input instanceof Request ? input.method : "GET"), path });
    const target = `${base}${path}`;
    return input instanceof Request ? real(new Request(target, input)) : real(target, init);
  }) as typeof fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(proxied);

  /** A request of a client with its connection token and a proof of possession for the public origin. */
  async function call(client: Client, method: string, path: string, body?: unknown): Promise<Response> {
    const current = value(await client.tokens.current());
    const url = `${ORIGIN}${path}`;
    return real(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${current.token}`,
        dpop: await client.tokens.proof(method, url, current.token),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** Pins the identity key of the second client for the book of the first, as an accepted invite does. */
  async function pin(first: Client, second: Client): Promise<void> {
    value(await first.book.pin(second.identity.account, second.identity.identityKey, "invited"));
  }

  /** Lets the account of a client receive the messages of a sender. */
  async function grant(client: Client, sender: string): Promise<void> {
    const response = await call(client, "PUT", `/v1/accounts/${client.account}/grants/${sender}`);
    if (response.status !== 200) throw new Error(`The gateway did not grant ${sender} to ${client.account}: status ${response.status}.`);
  }

  async function available(client: Client, account: string): Promise<{ id: string; device_id: string }[]> {
    const response = await call(client, "GET", `/v1/accounts/${account}/key-packages`);
    if (response.status !== 200) throw new Error(`The gateway did not list the key packages of ${account}.`);
    const listed: unknown = await response.json();
    if (!Array.isArray(listed)) throw new Error("The directory of the key packages is no list.");
    return listed.map((item: unknown) => {
      if (typeof item !== "object" || item === null || !("id" in item) || !("device_id" in item)) {
        throw new Error("An entry of the directory of the key packages is no entry.");
      }
      const { id, device_id: deviceId } = item;
      if (typeof id !== "string" || typeof deviceId !== "string") throw new Error("An entry of the directory names no key package.");
      return { id, device_id: deviceId };
    });
  }

  async function client(account: string, deviceId: string, options: ClientOptions = {}): Promise<Client> {
    const raw = faultStore();
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    if ("privateKey" in key) throw new Error("The storage key of the test is not a secret key.");
    const store = openSealedStore(raw, key);
    if (options.identity !== undefined) value(await store.write("identity", options.identity));
    const identity = value(await loadIdentity(store, account, deviceId));
    const keys = await boundKeys();
    const source: TokenSource = {
      origin: ORIGIN,
      async pair(): Promise<{ accessToken: string; idToken: string; boundKeys: CryptoKeyPair }> {
        const pair: AuthentikPair = await authentik.pair(account, keys.jwk, "code");
        return { ...pair, boundKeys: keys.keys };
      },
    };
    const tokens = openConnectionTokens(source, identity, clock);
    value(await ensureDevice(source, identity, null, clock));

    // The parts of the library are built by `start`, which needs the client itself.
    const client: Client = {
      account,
      deviceId,
      identity,
      key,
      raw,
      store,
      tokens,
      source,
      book: openContactBook(store),
      engine: openGroupEngine(identity, openContactBook(store), store),
      groups: openGroupBook(store),
      connection: wrapConnection(stubConnection(() => failure("no_session", "The client is not started."))),
      inbox: openInbox(
        wrapConnection(stubConnection(() => failure("no_session", "The client is not started."))),
        identity,
        openGroupEngine(identity, openContactBook(store), store),
        openGroupBook(store),
        store,
        clock,
        () => undefined,
      ),
      outbox: openOutbox(
        wrapConnection(stubConnection(() => failure("no_session", "The client is not started."))),
        tokens,
        identity,
        openGroupEngine(identity, openContactBook(store), store),
        openGroupBook(store),
        openContactBook(store),
        store,
        clock,
      ),
      hasInbox: options.inbox !== false,
      events: [],
      accepted: [],

      stop(): void {
        client.connection.close();
        client.inbox.close();
      },

      async start(run: ClientOptions = {}): Promise<void> {
        const book = openContactBook(store);
        const engine = openGroupEngine(identity, book, store);
        const groups = openGroupBook(store);
        const real = openConnection(client.tokens, identity, clock, () => {
          return new WebSocket(`ws://127.0.0.1:${gateway.port}/v1/connect`, { headers: { origin: ALLOWED_ORIGIN } });
        });
        const connection = wrapConnection(real);
        connection.keepEvent(...(run.keepEvent ?? []));
        const events: ClientEvent[] = [];
        const accepted: { messageId: string; at: number }[] = [];
        const inbox = openInbox(
          connection,
          identity,
          engine,
          groups,
          store,
          clock,
          run.inbox === false
            ? () => undefined
            : (event) => {
                if (run.failEmit?.(event) === true) throw new Error("The application of the test cannot take the event.");
                events.push(event);
              },
        );
        if (run.inbox === false) {
          // A run without an inbox takes no frame of the type `event` from the session.
          connection.onFrame("event", () => Promise.resolve());
        }
        const outbox = openOutbox(connection, client.tokens, identity, engine, groups, book, store, clock);
        outbox.onAccepted((messageId, at) => {
          accepted.push({ messageId, at });
        });
        // The handler of the outbox runs before this one: its key packages are published when this promise is done.
        const opened = new Promise<void>((resolve) => {
          real.onOpen(async () => {
            resolve();
          });
        });
        client.book = book;
        client.engine = engine;
        client.groups = groups;
        client.connection = connection;
        client.inbox = inbox;
        client.outbox = outbox;
        client.hasInbox = run.inbox !== false;
        client.events = events;
        client.accepted = accepted;
        run.beforeOpen?.(client);
        await within(opened, `the session of ${account}/${deviceId}`);
      },
    };

    await client.start(options);
    startedClients.push(client);
    return client;
  }

  let contents = 0;

  const harness: Harness = {
    clock,
    // The gateway and its address follow the run, which a restart replaces.
    get gateway(): GatewayHandle {
      return gateway;
    },
    dir: environment.dir,
    get base(): string {
      return base;
    },
    logs: () => logged.mock.calls.map((args: unknown[]) => args.map(String).join(" ")),
    requests: (method: string, path: string) => seen.filter((request) => request.method === method && request.path === path).length,
    client,
    call,
    available,

    async group(first: Client, second: Client): Promise<string> {
      await pin(first, second);
      await pin(second, first);
      await grant(first, second.account);
      await grant(second, first.account);

      const groupId = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const created = await first.connection.send({
        type: "create_group",
        kind: "conversation",
        accounts: [first.account, second.account],
        service: null,
        group_id: groupId,
      });
      if (!created.ok || textOf(created.value, "type") !== "group_created") {
        throw new Error(`The gateway did not create the group: ${created.ok ? "another answer" : describe(created)}`);
      }
      const state = value(await first.engine.create(groupId));
      const entry: GroupEntry = {
        kind: "conversation",
        accounts: [first.account, second.account],
        state,
        number: 0,
        sequence: null,
        pending: null,
        outgoing: [],
        undelivered: [],
        timer: null,
        stalled: false,
      };
      value(await first.groups.update(groupId, () => Promise.resolve(success({ entry, result: undefined }))));
      return groupId;
    },

    async conversation(first: Client, second: Client): Promise<string> {
      const groupId = await harness.group(first, second);
      const committed = await first.outbox.commit(groupId, [second.account], []);
      if (!committed.ok) throw new Error(`The first client did not add the second: ${describe(committed)}`);
      await waitFor(async () => {
        const joined = await second.groups.read(groupId);
        const own = await first.groups.read(groupId);
        return (
          joined.ok &&
          joined.value !== null &&
          joined.value.state !== null &&
          own.ok &&
          own.value !== null &&
          (!first.hasInbox || own.value.number >= 1) &&
          // The receipts are the last step of each event.
          (!first.hasInbox || first.connection.count("receipt") >= 1) &&
          (!second.hasInbox || second.connection.count("receipt") >= 1)
        );
      }, "the events of the commit and of the welcome");
      return groupId;
    },

    async publish(client: Client, id: string, mls?: string): Promise<void> {
      const made: unknown = value(await client.engine.keyPackage());
      if (typeof made !== "object" || made === null || !("leaf" in made)) throw new Error("The engine gave no key package.");
      const leaf: unknown = made.leaf;
      if (typeof leaf !== "object" || leaf === null || !("signature_key" in leaf) || typeof leaf.signature_key !== "string") {
        throw new Error("The key package of the engine has no signature key.");
      }
      // The members keep the order of the signature of a key package.
      const body: Record<string, unknown> = {
        ...made,
        id,
        leaf: { signature_key: leaf.signature_key, credential: value(await client.tokens.current()).token },
        ...(mls === undefined ? {} : { mls }),
      };
      const signature = await client.identity.sign(new TextEncoder().encode(JSON.stringify(body)));
      const response = await call(client, "POST", "/v1/services/client/key-packages", { ...body, signature });
      if (response.status !== 201) {
        throw new Error(`The gateway did not take the key package ${id} of ${client.account}/${client.deviceId}: status ${response.status}.`);
      }
    },

    text(text: string): Content {
      contents += 1;
      return { version: 1, kind: "text", id: `m${contents}`, timer: null, sentAt: clock.now(), body: { text } };
    },

    async restart(between?: () => Promise<void>): Promise<void> {
      await gateway.stop();
      if (between !== undefined) await between();
      const again = await startGateway(environment.env, gatewayOptions);
      if (!again.ok) throw new Error("The gateway of the test does not start again.");
      gateway = again.value;
      base = `http://127.0.0.1:${gateway.port}`;
      // The connection tokens of the clients were minted by the gateway that stopped, whose key is gone with it: each client takes new ones.
      for (const client of startedClients) {
        closeConnectionTokens(client.tokens);
        client.tokens = openConnectionTokens(client.source, client.identity, clock);
      }
    },

    async stop(): Promise<void> {
      for (const client of startedClients.splice(0)) client.stop();
      await gateway.stop();
      spy.mockRestore();
      logged.mockRestore();
      await issuer.close();
      await authentik.close();
      environment.cleanup();
      webApp.cleanup();
    },
  };
  return harness;
}
