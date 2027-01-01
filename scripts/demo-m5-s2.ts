/**
 * The demonstration of a private conversation: two persons trade one invite
 * link through a running gateway, exchange two texts that disappear, and the
 * gateway holds no text of them.
 *
 * The script starts the gateway with `startGateway` on a port of the loopback
 * interface, with a test issuer, an issuer that imitates authentik and a
 * temporary data directory. Each person is one client of `createClient`:
 * `src/client/client.ts` is the only module of the client library that the
 * script imports. It writes
 *
 * ```text
 * message request from a2
 * a2 received: hello from a1
 * a1 received: hello from a2
 * the gateway holds no text
 * message deleted after 60 seconds
 * ```
 *
 * The five lines are the steps of the demonstration:
 *
 * 1. `a1` creates an invite link and `a2` redeems it. The application of `a1`
 *    reads its message requests, which name `a2`, and accepts the request.
 *    `a1` sets the timer of the conversation to 60 seconds.
 * 2. The application of `a2` stops, and `a1` writes. The gateway queues the
 *    message for the device of `a2`, which is off, and the script reads the
 *    data directory of the gateway while the message waits there. `a2` starts
 *    again and its application receives the text.
 * 3. The application of `a1` stops, and `a2` answers. The gateway queues the
 *    answer, the script reads the data directory again, and `a1` starts again
 *    and receives the text.
 * 4. No file of the data directory holds a text of the two messages, neither
 *    as the text nor as the base64url text of an application message.
 * 5. The script moves its clock by 60 seconds: the timers delete the messages
 *    and tell the applications about it.
 *
 * The persons stop and start again so that each message is queued at the
 * gateway when the script searches its data directory: a message whose last
 * pending event is gone leaves no copy there, and a search after its delivery
 * would find nothing whatever the library sent.
 *
 * A line is written only after the step that it names succeeded, and a step
 * that fails stops the script with an error before it writes the line of that
 * step. No error names a token, a proof, a key, an invite link or a text of a
 * message, and no answer of the gateway is written.
 *
 * The script reads nothing from the environment of the process, and it uses
 * no token, no subscription and no key of a person: the token issuers are the
 * test issuers of the tests on the loopback interface, the data key and the
 * VAPID key pair are generated for the run, and the data directory is a
 * temporary directory that the script removes. The clock is a clock that the
 * script moves: no step waits for a real time.
 */

import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type Client, type ClientEvent, type ClientStore, type Clock, type TokenSource } from "../src/client/client.ts";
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

/** The accounts of the two persons and their devices. */
const FIRST_ACCOUNT = "a1";
const SECOND_ACCOUNT = "a2";
const FIRST_DEVICE = "d1";
const SECOND_DEVICE = "d2";

/** The texts that the two persons exchange. */
const FIRST_TEXT = "hello from a1";
const SECOND_TEXT = "hello from a2";

/** The seconds of the timer of the conversation, after which the messages disappear. */
const TIMER_SECONDS = 60;

/** The time at which the clock of the demonstration stands. */
const NOW = 1_700_000_000;

const encoder = new TextEncoder();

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
  /** Waits for the text of the other person that the application received, and gives the event of that text. */
  received(text: string): Promise<ClientEvent>;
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
export async function runConversationDemo(write: (line: string) => void): Promise<void> {
  const clock = demoClock();
  const issuer = await createTestIssuer(clock);
  const authentik = await createAuthentikIssuer(clock);
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-m5-s2-"));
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
    const a1 = await open(first);
    const a2 = await open(second);
    clients.push(a1, a2);

    // The first person creates the link, the second person redeems it, and the application of the first person
    // reads its message requests and accepts the request of the second person.
    const link = check(await a1.invite());
    check(await a2.redeem(link));
    const requests = check(await a1.conversations.requests());
    const request = requests.find((entry) => entry.account === SECOND_ACCOUNT);
    if (request === undefined) throw new Error("The first person got no message request of the second person.");
    write(`message request from ${request.account}`);
    check(await a1.conversations.decide(request.inviteId, true));

    // The timer of the conversation is 60 seconds from now on. The first person writes at once: the text goes
    // out with the new timer although the entry of the group still holds the old one.
    const group = check(await a1.conversations.open(SECOND_ACCOUNT));
    check(await a1.timers.set(group, TIMER_SECONDS));

    // The application of the second person stops and the first person writes. The gateway queues the message
    // for the device that is off, and the data directory is read while the message waits there.
    a2.close();
    check(await a1.send(SECOND_ACCOUNT, FIRST_TEXT));
    let found = await textsIn(join(directory, "data"));

    // The second person starts again: the application receives the text that waited at the gateway, and shows it.
    const a2Again = await open(second);
    clients.push(a2Again);
    await show(a2Again, await second.app.received(FIRST_TEXT));
    write(`${SECOND_ACCOUNT} received: ${FIRST_TEXT}`);

    // The application of the first person stops and the second person answers. The gateway queues the answer,
    // and the data directory is read while it waits there.
    a1.close();
    check(await a2Again.send(FIRST_ACCOUNT, SECOND_TEXT));
    found += await textsIn(join(directory, "data"));

    // The first person starts again: the application receives the answer, and shows it.
    const a1Again = await open(first);
    clients.push(a1Again);
    await show(a1Again, await first.app.received(SECOND_TEXT));
    write(`${FIRST_ACCOUNT} received: ${SECOND_TEXT}`);
    if (found !== 0) throw new Error("The data directory of the gateway holds the text of a message.");
    write("the gateway holds no text");

    // The clock moves by the timer of the conversation: the timers delete the messages of both persons and tell
    // the applications about it.
    clock.advance(TIMER_SECONDS);
    check(await a1Again.timers.sweep());
    check(await a2Again.timers.sweep());
    if (!first.app.events.some((event) => event.kind === "deleted")) {
      throw new Error("The timers deleted no message of the first person.");
    }
    write(`message deleted after ${TIMER_SECONDS} seconds`);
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
 * The number of files below a directory whose content holds a text.
 *
 * A file holds a text when its content has the text itself or the base64url
 * form of its bytes: the gateway stores the text of an application message as
 * the member sent it, which is base64url. A file that is removed while the
 * directory is read is no file.
 */
export async function countFilesWithText(directory: string, text: string): Promise<number> {
  const forms = [text, Buffer.from(encoder.encode(text)).toString("base64url")];
  let count = 0;
  for (const path of await filesBelow(directory)) {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch {
      continue;
    }
    if (forms.some((form) => content.includes(form))) count += 1;
  }
  return count;
}

/** The paths of the files below a directory. */
async function filesBelow(directory: string): Promise<string[]> {
  const paths: string[] = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return paths;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await filesBelow(path)));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
}

/** The number of files of the data directory of the gateway that hold one of the two texts. */
async function textsIn(dataDirectory: string): Promise<number> {
  return (await countFilesWithText(dataDirectory, FIRST_TEXT)) + (await countFilesWithText(dataDirectory, SECOND_TEXT));
}

/** Shows a text that the application received: the timer of a message that is shown starts. */
async function show(client: Client, event: ClientEvent): Promise<void> {
  const messageId = event.messageId;
  const timer = event.content?.timer ?? null;
  if (messageId === null || timer === null) return;
  check(await client.timers.started(messageId, timer));
}

/** The text of an event of the kind `text`, or `null` for another event. */
function textOf(event: ClientEvent): string | null {
  const body: unknown = event.content?.body;
  if (typeof body !== "object" || body === null || !("text" in body)) return null;
  return typeof body.text === "string" ? body.text : null;
}

/** The application of a person: it keeps the events of its client and gives the text of the other person. */
function application(account: string): Application {
  const events: ClientEvent[] = [];
  const waiting: { text: string; resolve: (event: ClientEvent) => void }[] = [];

  /** The event of a text of the other person that the application holds, or `null`. */
  function held(text: string): ClientEvent | null {
    return (
      events.find(
        (event) => event.kind === "text" && event.sender !== null && event.sender !== account && textOf(event) === text,
      ) ?? null
    );
  }

  /** Gives each waiting call the event that it waits for, if the application holds it. */
  function settle(): void {
    for (const item of [...waiting]) {
      const event = held(item.text);
      if (event === null) continue;
      waiting.splice(waiting.indexOf(item), 1);
      item.resolve(event);
    }
  }

  return {
    events,
    emit(event: ClientEvent): void {
      events.push(event);
      settle();
    },
    received(text: string): Promise<ClientEvent> {
      return new Promise((resolve) => {
        waiting.push({ text, resolve });
        settle();
      });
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
    // The persons start again: the exchanges of one account must not meet the limit of ten.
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
  return { account, deviceId, clock, store: memoryStore(), key, source, app: application(account) };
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
  await runConversationDemo((line) => console.log(line));
}
