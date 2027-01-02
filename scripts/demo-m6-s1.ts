/**
 * The demonstration of a chat of three accounts: one person trades an invite
 * link with each of two others, creates a chat, adds both and writes; one of
 * them leaves, and another writes to the two that stay.
 *
 * The script starts the gateway with `startGateway` on a port of the loopback
 * interface, with a test issuer, an issuer that imitates authentik and a
 * temporary data directory. Each person is one client of `createClient`:
 * `src/client/client.ts` is the only module of the client library that the
 * script imports. It writes
 *
 * ```text
 * chat created by a1
 * a2 and a3 joined the chat
 * message of a1 reached a2 and a3
 * a3 left the chat
 * message of a2 did not reach a3
 * ```
 *
 * The five lines are the steps of the demonstration:
 *
 * 1. `a1` trades one invite link with `a2` and one with `a3`: it creates the
 *    link, the other person redeems it, and `a1` accepts the message request.
 *    It creates a chat, which no frame and no file of the gateway names.
 * 2. `a1` adds `a2` and `a3`. Each of them gets the message request of the
 *    chat and accepts it, and `a1` reads the state of the chat with its three
 *    members.
 * 3. `a1` writes one text, and the applications of `a2` and `a3` receive it.
 * 4. `a3` leaves the chat. It says so in encrypted content, which `a1` and
 *    `a2` read before the commit that removes its leaf.
 * 5. `a2` writes one text. It reaches `a1`, and the application of `a3`, which
 *    left the chat, holds no text of it.
 *
 * A line is written only after the step that it names succeeded, and a step
 * that fails stops the script with an error before it writes the line of that
 * step. No error names a token, a proof, a key, an invite link, the name of a
 * chat or a text of a message, and no answer of the gateway is written.
 *
 * The script reads nothing from the environment of the process, and it uses
 * no token, no subscription and no key of a person: the token issuers are the
 * test issuers of the tests on the loopback interface, the data key and the
 * VAPID key pair are generated for the run, and the data directory is a
 * temporary directory that the script removes. The clock is a clock that the
 * script moves: no step waits for a real time.
 */

import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createClient,
  type Client,
  type ClientEvent,
  type ClientStore,
  type Clock,
  type MessageRequest,
  type TokenSource,
} from "../src/client/client.ts";
import { loadConfig } from "../src/config.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import type { Failure, Outcome, Unknown } from "../src/result.ts";
import { createAuthentikIssuer, type AuthentikIssuer } from "../tests/fixtures/authentik.ts";
import { createTestIssuer, type TestIssuer } from "../tests/fixtures/issuer.ts";

/** The origin at which the gateway of the demonstration is reached. */
const ORIGIN = "https://gateway.test";

/** The origin of the page of a person, which the sessions of the demonstration carry. */
const PAGE_ORIGIN = "https://app.example";

/** The audience and the scope of the connection tokens of the demonstration. */
const AUDIENCE = "tukyr";
const SCOPE = "tukyr";

/** The accounts of the three persons and their devices. */
const FIRST_ACCOUNT = "a1";
const SECOND_ACCOUNT = "a2";
const THIRD_ACCOUNT = "a3";
const FIRST_DEVICE = "d1";
const SECOND_DEVICE = "d2";
const THIRD_DEVICE = "d3";

/** The name of the chat, which only its members read. */
const CHAT_NAME = "a chat of three";

/** The texts that the persons exchange in the chat. */
const FIRST_TEXT = "hello from a1";
const SECOND_TEXT = "hello from a2";

/** The time at which the clock of the demonstration stands. */
const NOW = 1_700_000_000;

/** The milliseconds between two looks at a state that a step waits for. */
const LOOK_MS = 5;

/** The milliseconds after which a step that waits for a state moves the clock. */
const PROBE_MS = 1_000;

/** The number of times that a step moves the clock before it waits for its state without a move. */
const MOVES = 4;

/** The milliseconds after which a step that waits for a state gives up. */
const WAIT_MS = 20_000;

/** The seconds that the clock moves when a state that a step waits for is not there yet. */
const RETRY_SECONDS = 5;

/** The reason of a failure that passes: the account has no key package at the gateway yet. */
const KEY_PACKAGE = "key_package";

/** A clock whose time the script moves. */
interface DemoClock extends Clock {
  advance(seconds: number): void;
}

/** The application of a person: what it does with the events of its client. */
interface Application {
  /** The events that the client gave to the application, in their order. */
  events: ClientEvent[];
  /** Gives an event of the client to the application. */
  emit(event: ClientEvent): void;
}

/** A person of the demonstration: the storage of the device, its tokens and its application. */
interface Person {
  account: string;
  deviceId: string;
  store: ClientStore;
  key: CryptoKey;
  source: TokenSource;
  app: Application;
  /** The clock of the run, which the client of the person reads. */
  clock: Clock;
}

/** Runs the demonstration. */
export async function runChatDemo(write: (line: string) => void): Promise<void> {
  const clock = demoClock();
  const issuer = await createTestIssuer(clock);
  const authentik = await createAuthentikIssuer(clock);
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-m6-s1-"));
  let gateway: GatewayHandle | null = null;
  let restore: (() => void) | null = null;
  const clients: Client[] = [];
  try {
    const env = await environment(directory, issuer.url, authentik.url);
    const loaded = loadConfig(env);
    if (!loaded.ok) throw new Error(message(loaded));
    const started = await startGateway(env, { clock, publicOrigin: ORIGIN });
    if (!started.ok) throw new Error(message(started));
    gateway = started.value;
    const base = `http://127.0.0.1:${gateway.port}`;
    restore = loopback(base);

    // The gateway listens and has read the keys of the test issuer.
    const ready = await fetch(`${base}/readyz`);
    if (ready.status !== 200) throw new Error(`The gateway is not ready: /readyz answered with status ${ready.status}.`);

    const first = await person(clock, authentik, FIRST_ACCOUNT, FIRST_DEVICE);
    const second = await person(clock, authentik, SECOND_ACCOUNT, SECOND_DEVICE);
    const third = await person(clock, authentik, THIRD_ACCOUNT, THIRD_DEVICE);
    const a1 = await open(first);
    const a2 = await open(second);
    const a3 = await open(third);
    clients.push(a1, a2, a3);

    // The first person trades one link with the second and one with the third, and creates a chat.
    await trade(clock, a1, a2, SECOND_ACCOUNT);
    await trade(clock, a1, a3, THIRD_ACCOUNT);
    const chat = check(await a1.chats.create(CHAT_NAME));
    write(`chat created by ${FIRST_ACCOUNT}`);

    // The first person adds both. Each of them gets the message request of the chat and accepts it, and the
    // first person reads the state of the chat with its three members.
    check(await a1.chats.members.add(chat, SECOND_ACCOUNT));
    check(await a1.chats.members.add(chat, THIRD_ACCOUNT));
    await until(
      clock,
      () => requestsOf(second.app.events, chat) === 1 && requestsOf(third.app.events, chat) === 1,
      `the message requests of ${SECOND_ACCOUNT} and ${THIRD_ACCOUNT}`,
    );
    check(await a2.chats.members.decide(chat, true));
    check(await a3.chats.members.decide(chat, true));
    await until(clock, () => membersOf(first.app.events, chat).length === 3, `the three members of the chat at ${FIRST_ACCOUNT}`);
    write(`${SECOND_ACCOUNT} and ${THIRD_ACCOUNT} joined the chat`);

    // The first person writes: the text reaches the applications of the two other persons.
    check(await a1.chats.send(chat, FIRST_TEXT));
    await until(
      clock,
      () => textsOf(second.app.events, chat).includes(FIRST_TEXT) && textsOf(third.app.events, chat).includes(FIRST_TEXT),
      `the text of ${FIRST_ACCOUNT} at ${SECOND_ACCOUNT} and ${THIRD_ACCOUNT}`,
    );
    write(`message of ${FIRST_ACCOUNT} reached ${SECOND_ACCOUNT} and ${THIRD_ACCOUNT}`);

    // The third person leaves the chat. The two that stay read the content that says so.
    check(await a3.chats.members.decide(chat, false));
    await until(
      clock,
      () => leftOf(first.app.events, chat).includes(THIRD_ACCOUNT) && leftOf(second.app.events, chat).includes(THIRD_ACCOUNT),
      `the leave of ${THIRD_ACCOUNT} at ${FIRST_ACCOUNT} and ${SECOND_ACCOUNT}`,
    );
    write(`${THIRD_ACCOUNT} left the chat`);

    // The second person writes: the text reaches the first person, and the application of the third person holds
    // no text of it.
    check(await a2.chats.send(chat, SECOND_TEXT));
    await until(clock, () => textsOf(first.app.events, chat).includes(SECOND_TEXT), `the text of ${SECOND_ACCOUNT} at ${FIRST_ACCOUNT}`);
    const count = textsOf(third.app.events, chat).filter((text) => text === SECOND_TEXT).length;
    if (count !== 0) throw new Error(`The message of ${SECOND_ACCOUNT} reached ${THIRD_ACCOUNT}, which left the chat.`);
    write(`message of ${SECOND_ACCOUNT} did not reach ${THIRD_ACCOUNT}`);
  } finally {
    for (const client of clients) client.close();
    if (restore !== null) restore();
    if (gateway !== null) await gateway.stop();
    await issuer.close();
    await authentik.close();
    await removeDirectory(directory);
  }
}

/**
 * Removes the data directory of the demonstration.
 *
 * The gateway can still store the last receipt of a session when `stop` has returned, and that write creates the
 * directory again. The function therefore removes it until it is absent for 100 milliseconds.
 */
async function removeDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    await Bun.sleep(100);
    if (!existsSync(directory)) return;
  }
}

/**
 * Trades one invite link between two persons: the admin creates the link, the member redeems it, and the admin
 * accepts the message request.
 *
 * The decision opens the conversation, which takes a key package of the member at the gateway. The key packages
 * of a device reach the gateway right after its first session opened, so a decision that comes before that gives
 * the failure `key_package` and is made again.
 */
async function trade(clock: DemoClock, admin: Client, member: Client, account: string): Promise<void> {
  const link = check(await admin.invite());
  check(await member.redeem(link));
  const requests = check(await admin.conversations.requests());
  const request: MessageRequest | undefined = requests.find((entry) => entry.account === account);
  if (request === undefined) throw new Error(`The admin got no message request of ${account}.`);
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const decided = await admin.conversations.decide(request.inviteId, true);
    if (decided.ok) return;
    if (!(decided.kind === "failure" && decided.reason === KEY_PACKAGE)) throw new Error(message(decided));
    if (Date.now() >= deadline) throw new Error(`The demonstration waited for the key packages of ${account}.`);
    await Bun.sleep(LOOK_MS);
  }
}

/**
 * Waits for a state of the demonstration.
 *
 * A member that reads its ratchet tree before the admin stored it at the gateway, and an event that the inbox
 * keeps for a later attempt, are tried again 5 seconds of the clock later. The clock therefore moves when the
 * state is not there yet, and the step waits for the state and never for a time.
 */
async function until(clock: DemoClock, condition: () => boolean, what: string): Promise<void> {
  for (let move = 0; move < MOVES; move += 1) {
    if (await probe(condition, PROBE_MS)) return;
    clock.advance(RETRY_SECONDS);
  }
  if (!(await probe(condition, WAIT_MS))) throw new Error(`The demonstration waited for ${what}.`);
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
 * as well, and its body names no member. Only the state of a commit or of a leave names the members and the
 * accounts that left.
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

/** The accounts that the last state of a chat names as left. */
function leftOf(events: ClientEvent[], groupId: string): string[] {
  const left: unknown = stateOf(events, groupId)?.left;
  return Array.isArray(left) ? left.filter((account): account is string => typeof account === "string") : [];
}

/** The application of a person: it keeps the events of its client. */
function application(): Application {
  const events: ClientEvent[] = [];
  return {
    events,
    emit(event: ClientEvent): void {
      events.push(event);
    },
  };
}

/** A clock that stands at the time of the demonstration and that the script moves. */
function demoClock(): DemoClock {
  let time = NOW;
  return {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
}

/** The settings of the gateway of the run, with a data key and a VAPID key pair that are generated for it. */
async function environment(directory: string, issuer: string, authentik: string): Promise<Record<string, string | undefined>> {
  const vapid = await createVapidKeys(directory);
  const dataKeyFile = join(directory, "data.key");
  await writeFile(dataKeyFile, `${base64url(crypto.getRandomValues(new Uint8Array(32)))}\n`, { mode: 0o600 });
  await chmod(dataKeyFile, 0o600);
  return {
    DATA_DIR: join(directory, "data"),
    PORT: "0",
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: AUDIENCE,
    OIDC_SCOPE: SCOPE,
    OIDC_ALGORITHMS: "ES256,RS256",
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik, audience: AUDIENCE, token_types: ["JWT"] }]),
    // The exchange of one account must not meet the limit of ten while a decision is made again.
    TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1000",
    // The script moves its clock: a session that answers no heartbeat in that time stays open.
    HEARTBEAT_INTERVAL_SECONDS: "1",
    HEARTBEAT_TIMEOUT_SECONDS: "86400",
    ORIGIN_ALLOWLIST: PAGE_ORIGIN,
    DATA_KEY_FILE: dataKeyFile,
    VAPID_SUBJECT: "mailto:ops@tukyr.test",
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY_FILE: vapid.privateKeyFile,
  };
}

/**
 * Creates the VAPID key pair of the run and writes its private key into a file of mode `0600`.
 *
 * The demonstration sends no push notification. The settings let the gateway
 * start with its adapter of Web Push, so that it writes no line about a push
 * adapter that is off.
 */
async function createVapidKeys(directory: string): Promise<{ publicKey: string; privateKeyFile: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The VAPID key of the demonstration is not a key pair.");
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (typeof jwk.d !== "string") throw new Error("The VAPID key of the demonstration has no private key.");

  const privateKeyFile = join(directory, "vapid.key");
  await writeFile(privateKeyFile, `${jwk.d}\n`, { mode: 0o600 });
  await chmod(privateKeyFile, 0o600);
  return { publicKey, privateKeyFile };
}

/**
 * Stands in for the reverse proxy that ends TLS in front of the gateway, and
 * gives back the function that ends the stand-in.
 *
 * The library sends every request to the public origin of the gateway, and
 * the sessions to `wss://` at that origin. The stand-in sends each of them to
 * the address of the gateway on the loopback interface, and it gives each
 * session the `Origin` header that a browser sends.
 */
function loopback(base: string): () => void {
  const realFetch = globalThis.fetch;
  const RealSocket = globalThis.WebSocket;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${ORIGIN}/`)) return realFetch(input, init);
    const target = `${base}${url.slice(ORIGIN.length)}`;
    return input instanceof Request ? realFetch(new Request(target, input)) : realFetch(target, init);
  }) as typeof fetch;
  globalThis.WebSocket = class extends RealSocket {
    constructor(url: string | URL) {
      super(`${base.replace(/^http/, "ws")}${new URL(url).pathname}`, { headers: { origin: PAGE_ORIGIN } });
    }
  };
  return () => {
    globalThis.fetch = realFetch;
    globalThis.WebSocket = RealSocket;
  };
}

/** A person with a storage in the memory of the run and the token pair of the issuer that imitates authentik. */
async function person(clock: Clock, authentik: AuthentikIssuer, account: string, deviceId: string): Promise<Person> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The storage key of the person is not a secret key.");
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("The key of the token pair is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const { x, y } = exported;
  if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the token pair has no coordinates.");
  const source: TokenSource = {
    origin: ORIGIN,
    async pair(): Promise<{ accessToken: string; idToken: string; boundKeys: CryptoKeyPair }> {
      const pair = await authentik.pair(account, { crv: "P-256", kty: "EC", x, y }, "code");
      return { ...pair, boundKeys: keys };
    },
  };
  return { account, deviceId, clock, store: memoryStore(), key, source, app: application() };
}

/** Starts the client of a person, or starts it again over the same storage. */
async function open(person: Person): Promise<Client> {
  return check(
    await createClient({
      source: person.source,
      store: person.store,
      storageKey: person.key,
      account: person.account,
      deviceId: person.deviceId,
      push: null,
      clock: person.clock,
      emit: person.app.emit,
    }),
  );
}

/** A storage in the memory of the run. */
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

/** The base64url of bytes. */
function base64url(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");
}

/** The value of a result that succeeded. */
function check<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(message(outcome));
  return outcome.value;
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

if (import.meta.main) {
  await runChatDemo((line) => console.log(line));
}
