/**
 * The demonstration of a chat of three accounts, and a chat of 100 accounts,
 * end to end over the real gateway of the test process.
 *
 * The tests start a gateway on a port of the loopback interface with a
 * temporary data directory and clients that `createClient` builds, beside the
 * test that runs `runChatDemo` of `scripts/demo-m6-s1.ts`. The clock is a
 * clock that the test moves, and no test waits for a real time, except for
 * the ticks of the timers of the runtime, which read that clock.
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
import { runChatDemo } from "../scripts/demo-m6-s1.ts";
import { createClient, type Client, type ClientEvent, type ClientStore, type MessageRequest, type TokenSource } from "../src/client/client.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import type { Failure, Outcome, Unknown } from "../src/result.ts";
import { createAuthentikIssuer, type AuthentikIssuer } from "./fixtures/authentik.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The origin that the allowlist of the test environment permits. */
const ALLOWED_ORIGIN = "https://app.example";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The number of accounts of the chat of the second test, which is the limit of a chat. */
const ACCOUNTS = 100;

/** The largest number of bytes of a frame of a session, which no frame of a chat of 100 accounts reaches. */
const FRAME_BYTES = 65_536;

/** The number of counted frames of the admin in the last minute of the clock from which the test moves its clock: a session sends at most 120 of them in a minute. */
const FRAMES_BEFORE_MOVE = 100;

/** The seconds of the minute of the frames of a session, by which the test moves its clock. */
const MINUTE_SECONDS = 60;

/** The seconds of the clock after which a frame of a session that waits for its answer ends the session. */
const ANSWER_SECONDS = 30;

/** The frames of a session that wait for an answer, each with the type of the frame that answers it. */
const ANSWERED: ReadonlyMap<string, string> = new Map([
  ["authenticate", "authenticated"],
  ["create_group", "group_created"],
  ["commit", "commit_result"],
  ["publish", "published"],
  ["receipt", "receipt"],
]);

/** The milliseconds between two looks of a test that waits for a state. */
const LOOK_MS = 5;

/** The milliseconds after which a test that waits for a state moves the clock. */
const PROBE_MS = 1_000;

/** The number of times that a test moves its clock before it waits for a state without a move. */
const MOVES = 4;

/** The milliseconds after which a test that waits for a state gives up. */
const WAIT_MS = 20_000;

/** The seconds that the clock moves when a state that a test waits for is not there yet. */
const RETRY_SECONDS = 5;

/** The milliseconds after which a test gives up. */
const TEST_MS = 60_000;

/** The number of key packages that a device publishes at the gateway when its first session opens. */
const KEY_PACKAGES = 5;

/** The five lines of the demonstration. */
const LINES = [
  "chat created by a1",
  "a2 and a3 joined the chat",
  "message of a1 reached a2 and a3",
  "a3 left the chat",
  "message of a2 did not reach a3",
];

/** The `WebSocket` of the runtime. */
const RealSocket = globalThis.WebSocket;

/** A clock whose time a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** One frame that a client gave to its socket. */
interface SentFrame {
  /** The device of the session, which its `authenticate` frame names. */
  device: string;
  /** The type of the frame. */
  type: string;
  /** The time of the clock at which the client sent the frame. */
  at: number;
}

/** One frame that a client got from its socket. */
interface ReceivedFrame {
  /** The device of the session. */
  device: string;
  /** The type of the frame. */
  type: string;
}

/** What a test reads from the network of its clients. */
interface Network {
  /** The number of counted frames that the device sent in the last minute of the clock. */
  counted(deviceId: string): number;
  /** The number of bytes of the largest frame of a session, in each direction. */
  largest(): number;
  /** The number of key packages that the device published at the gateway. */
  published(deviceId: string): number;
  /** Whether no frame of the device waits for its answer and the device got a frame in the last 30 seconds of the clock. */
  quiet(deviceId: string): boolean;
  /** Takes the frames and the publications away. */
  reset(): void;
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Run {
  clock: ManualClock;
  /** The issuer that gives the token pairs of the clients. */
  authentik: AuthentikIssuer;
  /** The network of the clients. */
  network: Network;
  stop(): Promise<void>;
}

/** A person of a test: the storage of the device, its tokens and the events of its application. */
interface Person {
  account: string;
  deviceId: string;
  store: ClientStore;
  /** The storage key of the device, which a restart reads again. */
  key: CryptoKey;
  source: TokenSource;
  /** The events that the client gave to the application, in their order. */
  events: ClientEvent[];
  /** Gives an event of the client to the application. */
  emit(event: ClientEvent): void;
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

const running: Run[] = [];
const started: Client[] = [];

afterEach(async () => {
  for (const client of started.splice(0)) client.close();
  for (const run of running.splice(0)) await run.stop();
});

/** The state of the network of the clients of a test. */
const networkState = {
  /** The frames that the clients gave to their sockets, each with the device of its session. */
  frames: [] as SentFrame[],
  /** The frames that the clients got from their sockets, each with the device of its session. */
  received: [] as ReceivedFrame[],
  /** The time of the clock at which each device got its last frame. */
  lastReceivedAt: new Map<string, number>(),
  /** The number of bytes of the largest frame of a session, in each direction. */
  largest: 0,
  /** The number of key packages that each device published at the gateway. */
  published: new Map<string, number>(),
};

/** The port of the gateway of the test that runs. */
let port = 0;

/** The time of the clock of the test that runs. */
let time = NOW;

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

/** The number of bytes of the data of a frame of a session. */
function bytesOf(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8");
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (data instanceof Blob) return data.size;
  return 0;
}

/**
 * The socket of a client of a test, which reaches the gateway on the loopback
 * interface and records the size of each frame of the session.
 */
class TestSocket extends RealSocket {
  /** The device of the session of the socket, which its `authenticate` frame names. */
  device: string | null = null;

  constructor(url: string | URL) {
    super(loopbackAddress(url), { headers: { origin: ALLOWED_ORIGIN } });
    this.addEventListener("message", (event: MessageEvent) => {
      const data: unknown = event.data;
      networkState.largest = Math.max(networkState.largest, bytesOf(data));
      if (typeof data !== "string" || this.device === null) return;
      const type = frameOf(data)?.type;
      if (typeof type !== "string") return;
      networkState.received.push({ device: this.device, type });
      networkState.lastReceivedAt.set(this.device, time);
    });
  }

  override send(data: Parameters<WebSocket["send"]>[0]): void {
    networkState.largest = Math.max(networkState.largest, bytesOf(data));
    if (typeof data === "string") {
      const frame = frameOf(data);
      const type = frame?.type;
      if (typeof type === "string") {
        const device = type === "authenticate" && typeof frame?.device_id === "string" ? frame.device_id : this.device;
        this.device = device;
        if (device !== null) networkState.frames.push({ device, type, at: time });
      }
    }
    super.send(data);
  }
}

/** The network of the clients. */
const network: Network = {
  counted(deviceId: string): number {
    return networkState.frames.filter(
      (frame) => frame.device === deviceId && frame.type !== "receipt" && frame.type !== "heartbeat_ack" && time - frame.at < MINUTE_SECONDS,
    ).length;
  },

  largest: () => networkState.largest,

  published: (deviceId: string) => networkState.published.get(deviceId) ?? 0,

  quiet(deviceId: string): boolean {
    const sent = networkState.frames.filter((frame) => frame.device === deviceId);
    const received = networkState.received.filter((frame) => frame.device === deviceId);
    for (const [type, answer] of ANSWERED) {
      if (sent.filter((frame) => frame.type === type).length !== received.filter((frame) => frame.type === answer).length) return false;
    }
    const last = networkState.lastReceivedAt.get(deviceId);
    return last !== undefined && time - last < ANSWER_SECONDS;
  },

  reset(): void {
    networkState.frames.length = 0;
    networkState.received.length = 0;
    networkState.lastReceivedAt.clear();
    networkState.largest = 0;
    networkState.published.clear();
  },
};

/** The `fetch` that sends every request for the public origin of the gateway to its address on the loopback interface. */
function loopbackFetch(base: string): typeof fetch {
  const real = globalThis.fetch;
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${ORIGIN}/`)) return real(input, init);
    const target = `${base}${url.slice(ORIGIN.length)}`;
    const answer = input instanceof Request ? real(new Request(target, input)) : real(target, init);
    // A device publishes its key packages with a request whose body names the device.
    const body: unknown = typeof init?.body === "string" ? frameOf(init.body)?.device_id : undefined;
    if (typeof body !== "string" || !url.endsWith("/v1/services/client/key-packages")) return answer;
    return answer.then((response) => {
      if (response.status === 201) networkState.published.set(body, (networkState.published.get(body) ?? 0) + 1);
      return response;
    });
  }) as typeof fetch;
}

/** The value of a result that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(message(outcome));
  return outcome.value;
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** Waits for a state of a test, and gives up after the milliseconds that a frame may take. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (condition()) return;
    if (Date.now() >= deadline) throw new Error(`The test waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(LOOK_MS);
  }
}

/**
 * Waits for a state of a test.
 *
 * A member that reads its ratchet tree before the admin stored it at the gateway, and an event that the inbox
 * keeps for a later attempt, are tried again 5 seconds of the clock later. The clock therefore moves when the
 * state is not there yet, and the test waits for the state and never for a time.
 */
async function until(run: Run, condition: () => boolean, what: string): Promise<void> {
  for (let move = 0; move < MOVES; move += 1) {
    if (await probe(condition, PROBE_MS)) return;
    run.clock.advance(RETRY_SECONDS);
  }
  await waitFor(condition, what);
}

/**
 * Moves the clock by a minute when the admin sent enough counted frames in the last minute of the clock.
 *
 * A frame of a session that waits for its answer for 30 seconds of the clock, and a session that got no frame
 * for 90 seconds of the clock, end the session of the client. The clock therefore moves only when the session
 * of the admin has no frame without its answer and got a frame in the last 30 seconds of the clock.
 */
async function minute(run: Run): Promise<void> {
  if (network.counted("d1") < FRAMES_BEFORE_MOVE) return;
  await until(run, () => network.quiet("d1"), "a session of the admin without a frame that waits for its answer");
  run.clock.advance(MINUTE_SECONDS);
}

/** Looks at a condition for some milliseconds, and tells whether it holds. */
async function probe(condition: () => boolean, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  for (;;) {
    if (condition()) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(LOOK_MS);
  }
}

/** Starts the gateway of a test. */
async function startRun(): Promise<Run> {
  let now = NOW;
  time = now;
  const clock: ManualClock = {
    now: () => now,
    advance(seconds: number): void {
      now += seconds;
      time = now;
    },
  };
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
  });
  const loaded = loadConfig(environment.env);
  if (!loaded.ok) throw new Error("The environment of the test is not valid.");
  const logged = spyOn(console, "log").mockImplementation(() => undefined);
  const startedGateway = await startGateway(environment.env, { clock, publicOrigin: ORIGIN });
  if (!startedGateway.ok) {
    logged.mockRestore();
    await issuer.close();
    await authentik.close();
    environment.cleanup();
    throw new Error("The gateway of the test does not start.");
  }
  const gateway: GatewayHandle = startedGateway.value;
  port = gateway.port;
  const real = globalThis.fetch;
  globalThis.fetch = loopbackFetch(`http://127.0.0.1:${port}`);
  globalThis.WebSocket = TestSocket;
  network.reset();
  const run: Run = {
    clock,
    authentik,
    network,
    async stop(): Promise<void> {
      globalThis.fetch = real;
      globalThis.WebSocket = RealSocket;
      network.reset();
      logged.mockRestore();
      await gateway.stop();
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
  return {
    account,
    deviceId,
    store: memoryStore(),
    key,
    source,
    events,
    emit(event: ClientEvent): void {
      events.push(event);
    },
  };
}

/** Starts the client of a person, or starts it again over the same storage. */
async function open(person: Person, clock: Clock): Promise<Client> {
  const client = value(
    await createClient({
      source: person.source,
      store: person.store,
      storageKey: person.key,
      account: person.account,
      deviceId: person.deviceId,
      push: null,
      clock,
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

/**
 * Accepts the message request of an account: the admin accepts the redemption of its invite, which pins the
 * key of the account and opens the conversation of the two.
 */
async function accept(admin: Client, account: string): Promise<void> {
  const requests = value(await admin.conversations.requests());
  const request: MessageRequest | undefined = requests.find((entry) => entry.account === account);
  if (request === undefined) throw new Error(`The admin got no message request of ${account}.`);
  value(await admin.conversations.decide(request.inviteId, true));
}

/** The number of message requests of a chat that an application received. */
function requestsOf(events: ClientEvent[], groupId: string): number {
  return events.filter((event) => event.kind === "chat_request" && event.groupId === groupId).length;
}

/** The texts that an application received in a chat, in their order. */
function textsOf(events: ClientEvent[], groupId: string): string[] {
  const texts: string[] = [];
  for (const event of events) {
    if (event.kind !== "text" || event.groupId !== groupId) continue;
    const body: unknown = event.content?.body;
    if (typeof body === "object" && body !== null && "text" in body && typeof body.text === "string") texts.push(body.text);
  }
  return texts;
}

/**
 * The body of the last state of a chat that an application received from a commit or a leave, or `null` when it
 * received none.
 *
 * The state that an admin sends as encrypted content reaches the application as an event of the kind `chat_state`
 * as well, and its body names no member. Only the state of a commit or of a leave names the members.
 */
function stateOf(events: ClientEvent[], groupId: string): Record<string, unknown> | null {
  const states = events.filter((event) => {
    if (event.kind !== "chat_state" || event.groupId !== groupId) return false;
    const body: unknown = event.content?.body;
    return typeof body === "object" && body !== null && !Array.isArray(body) && "members" in body;
  });
  const body: unknown = states[states.length - 1]?.content?.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** The accounts that the last state of a chat names as its members. */
function membersOf(events: ClientEvent[], groupId: string): string[] {
  const members: unknown = stateOf(events, groupId)?.members;
  return Array.isArray(members) ? members.filter((member): member is string => typeof member === "string") : [];
}

/** Runs the demonstration once, and records what it wrote and what it left. */
async function runDemo(): Promise<DemoRun> {
  const run: DemoRun = { lines: [], requests: [], left: [], ready: null };
  // The demonstration makes its temporary directory below `TMPDIR`. A directory of its own keeps the check of
  // the files that it leaves to this run, whatever other runs of the tests leave in the directory of the system.
  const root = mkdtempSync(join(tmpdir(), "tukyr-demo-m6-s1-test-"));
  const temporary = globalThis.process.env.TMPDIR;
  globalThis.process.env.TMPDIR = root;
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    run.requests.push(input instanceof Request ? input.url : String(input));
    return real(input, init);
  }) as typeof fetch;
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await runChatDemo((line) => run.lines.push(line));
  } finally {
    log.mockRestore();
    globalThis.fetch = real;
    run.ready = run.requests.find((url) => new URL(url).pathname === "/readyz") ?? null;
    if (temporary === undefined) delete globalThis.process.env.TMPDIR;
    else globalThis.process.env.TMPDIR = temporary;
    run.left = readdirSync(root);
    rmSync(root, { recursive: true, force: true });
  }
  return run;
}

test("CHT-14 CHT-26: three accounts exchange messages", async () => {
  const run = await runDemo();

  expect(run.lines[0]).toBe("chat created by a1");
  expect(run.lines[run.lines.length - 1]).toBe("message of a2 did not reach a3");
  expect(run.lines).toEqual(LINES);

  // The script keeps no file and no process after its end: its temporary directory is empty and its gateway
  // answers no request.
  expect(run.left).toEqual([]);
  expect(run.ready).not.toBeNull();
  await expect(fetch(run.ready ?? "")).rejects.toThrow();
}, TEST_MS);

test("CHT-6 CHT-16: a chat of 100 accounts stays below the frame limit", async () => {
  const run = await startRun();
  const admin = await person(run, "a1", "d1");
  const a1 = await open(admin, run.clock);
  const text = "hello to a hundred accounts";

  // Each of the 99 other accounts starts and publishes its key packages at the gateway, while the admin has
  // no conversation yet.
  const members: Person[] = [];
  const clients: Client[] = [];
  for (let number = 2; number <= ACCOUNTS; number += 1) {
    const member = await person(run, `a${number}`, `d${number}`);
    clients.push(await open(member, run.clock));
    members.push(member);
  }

  // Each account redeems one invite link of the admin and stops. The admin accepts the message request, which
  // pins the key of the account and opens the conversation of the two.
  for (let index = 0; index < members.length; index += 1) {
    // A session sends at most 120 counted frames in a minute of the clock: the clock moves before the admin
    // comes near that limit, as a person who adds one account after the other does over the minutes.
    await minute(run);
    const member = members[index];
    const client = clients[index];
    if (member === undefined || client === undefined) throw new Error("The test lost an account.");
    // The key packages of a device reach the gateway right after its first session opened: the admin takes
    // one of them for the conversation and one for the chat.
    await until(run, () => network.published(member.deviceId) >= KEY_PACKAGES, `the key packages of ${member.account}`);
    const link = value(await a1.invite());
    value(await client.redeem(link));
    client.close();
    await accept(a1, member.account);
  }

  // No account is connected while the chat grows: the gateway queues the events of a member that is not
  // connected, and the test shows the chat of 100 accounts without 100 clients processing each of its 198
  // events, which takes minutes.

  // The admin creates the chat and adds the 99 accounts, one after the other.
  const chat = value(await a1.chats.create("a chat of a hundred"));
  for (let number = 2; number <= ACCOUNTS; number += 1) {
    await minute(run);
    value(await a1.chats.members.add(chat, `a${number}`));
  }

  // The last account starts again, gets the message request of the chat, accepts it and reads one text of
  // the chat of 100 accounts.
  const last = members[members.length - 1];
  if (last === undefined) throw new Error("The chat has no member.");
  const lastClient = await open(last, run.clock);
  await until(run, () => requestsOf(last.events, chat) === 1, "the message request of the last account");
  value(await lastClient.chats.members.decide(chat, true));
  value(await a1.chats.send(chat, text));
  await until(run, () => textsOf(last.events, chat).includes(text), "the text at the last account");
  expect(membersOf(admin.events, chat)).toHaveLength(ACCOUNTS);

  // No frame of a session, in either direction, is as large as the limit of a frame.
  expect(network.largest()).toBeLessThan(FRAME_BYTES);
}, TEST_MS);
