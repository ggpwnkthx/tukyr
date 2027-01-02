/**
 * The block of a sender at the gateway.
 *
 * Every test starts the real gateway with `startGateway` on a port of the
 * loopback interface, in a temporary directory, with the test issuer of
 * `tests/fixtures/issuer.ts` and a clock that the test moves. The host of the
 * web push endpoints resolves to a public address, and the requests of the
 * adapter of Web Push go to a test push service that records each request and
 * answers 201 when the test lets it answer.
 *
 * The gateway of the tests is reached at the public origin
 * `https://gateway.test`, so every proof of possession is made for that origin.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The origin that the allowlist of the test environment permits. */
const ALLOWED_ORIGIN = "https://app.example";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The milliseconds that a test waits for a frame or for a request of the push service. */
const WAIT_MS = 4000;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The base64url text of the commit of the tests, which the gateway forwards without reading it. */
const COMMIT = Buffer.from("commit-of-the-test", "utf8").toString("base64url");

/** The base64url text of the welcome of the tests, which the gateway forwards without reading it. */
const WELCOME = Buffer.from("welcome-of-the-test", "utf8").toString("base64url");

/** The base64url text of the application message of the tests, which the gateway cannot read. */
const MESSAGE = Buffer.from("application-message-of-the-test", "utf8").toString("base64url");

const encoder = new TextEncoder();

/** A clock whose time a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** A member of the tests: an account, one device, its signature key and its connection token. */
interface Member {
  account: string;
  deviceId: string;
  key: MemberKey;
  token: string;
}

/** One session of the tests, over the WebSocket client of Bun. */
class Live {
  readonly frames: Record<string, unknown>[] = [];
  /** The code with which the session closed, or `null` while it is open. */
  code: number | null = null;
  private readonly taken = new Set<number>();
  private readonly waiters: { type: string; number: number | null; resolve: (frame: Record<string, unknown>) => void }[] = [];

  constructor(readonly socket: WebSocket) {
    socket.onmessage = (event: MessageEvent) => {
      const parsed: unknown = JSON.parse(String(event.data));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const frame = parsed as Record<string, unknown>;
      this.frames.push(frame);
      const waiter = this.waiters.find((entry) => entry.type === frame.type && (entry.number === null || entry.number === frame.number));
      if (waiter === undefined) return;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      this.taken.add(this.frames.length - 1);
      waiter.resolve(frame);
    };
    socket.onclose = (event: CloseEvent) => {
      this.code = event.code;
    };
  }

  send(frame: object): void {
    this.socket.send(JSON.stringify(frame));
  }

  /** The next frame of one type, and of one number when it is given, that the session did not give yet. */
  next(type: string, number?: number): Promise<Record<string, unknown>> {
    const wanted = (frame: Record<string, unknown>): boolean => frame.type === type && (number === undefined || frame.number === number);
    const index = this.frames.findIndex((frame, at) => !this.taken.has(at) && wanted(frame));
    const frame = index === -1 ? undefined : this.frames[index];
    if (index !== -1 && frame !== undefined) {
      this.taken.add(index);
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`The session received no frame ${type} ${number ?? ""} in ${WAIT_MS} ms: ${JSON.stringify(this.frames)}`));
      }, WAIT_MS);
      const waiter = { type, number: number ?? null, resolve: (answer: Record<string, unknown>): void => {
        clearTimeout(timer);
        resolve(answer);
      } };
      this.waiters.push(waiter);
    });
  }
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Harness {
  clock: ManualClock;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The addresses of the push notifications that the test push service received. */
  pushes: string[];
  /** The lines that the gateway and its modules wrote to the log. */
  logs: string[];
  member(account: string, deviceId: string): Promise<Member>;
  /** A request with the connection token of a member and a proof of possession for the public origin. */
  call(method: string, path: string, caller: Member | null, body?: unknown): Promise<Response>;
  /** Registers the device of a member, a client device of the platform `webpush` with one key package. */
  register(member: Member): Promise<Response>;
  /** Publishes the key package that binds the signature key of a member to its device, under the identifier `kp-<device>` or under another one. */
  keyPackage(member: Member, id?: string): Promise<Response>;
  /** Opens a session with the origin of the allowlist. */
  connect(): Promise<Live>;
  /** Sends the `authenticate` frame of a member and gives the `authenticated` frame. */
  authenticate(live: Live, member: Member): Promise<Record<string, unknown>>;
  /** The number of the records of the kind `block` in the data directory of the gateway. */
  blocks(): Promise<number>;
  /** Lets the test push service answer the requests that it holds. */
  release(): void;
  stop(): Promise<void>;
}

const running: Harness[] = [];

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`The outcome is not a success: ${JSON.stringify(outcome)}`);
  return outcome.value;
}

/** The text of an outcome that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** The base64url text of bytes. */
function base64url(bytes: Uint8Array<ArrayBuffer>): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The identifier of a group: the base64url of 32 bytes that the creator chooses. */
function groupId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Waits for a condition of a test, and gives up after the time that a frame may take. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`The test waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(10);
  }
}

/**
 * Awaits an answer of the gateway, which must arrive while the test push
 * service holds its requests.
 */
async function answered<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The gateway did not answer in ${WAIT_MS} ms while the push service held its requests.`)), WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The web push subscription of a device of the tests: an endpoint of the host `push.test` of the allowlist. */
function subscription(deviceId: string): string {
  return JSON.stringify({
    endpoint: `https://push.test/${deviceId}`,
    keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
  });
}

/** Starts a gateway for a test. */
async function harness(): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const issuer: TestIssuer = await createTestIssuer(clock);
  const environment: TestEnv = createTestEnv({
    OIDC_ISSUER: issuer.url,
    PORT: "0",
    // A test that moves its clock by more than a few seconds must not lose a session that answers no heartbeat.
    HEARTBEAT_TIMEOUT_SECONDS: "86400",
  });
  const pushes: string[] = [];
  const held: (() => void)[] = [];
  const lines: string[] = [];
  const logged = spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const testFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://push.test/")) return fetch(input, init);
    pushes.push(url);
    // The test push service records the request and answers only when the test lets it answer.
    return new Promise<Response>((resolve) => {
      held.push(() => resolve(new Response(null, { status: 201 })));
    });
  }) as typeof fetch;
  const lookup = (host: string): Promise<Outcome<string[]>> =>
    Promise.resolve(
      host === "push.test" ? success(["203.0.113.5"]) : failure("not_found", "The host of the endpoint cannot be resolved."),
    );
  const started = await startGateway(environment.env, { clock, fetch: testFetch, publicOrigin: ORIGIN, lookup, secondMilliseconds: 20 });

  const cleanup = async (): Promise<void> => {
    logged.mockRestore();
    await issuer.close();
    environment.cleanup();
  };
  if (!started.ok) {
    await cleanup();
    throw new Error(`The gateway of the test does not start: ${message(started)}`);
  }
  const gateway: GatewayHandle = started.value;
  const base = `http://127.0.0.1:${gateway.port}`;

  const member = async (account: string, deviceId: string): Promise<Member> => {
    const key = await createMemberKey();
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    return { account, deviceId, key, token };
  };

  const call = async (method: string, path: string, caller: Member | null, body?: unknown): Promise<Response> => {
    const headers = new Headers();
    if (caller !== null) {
      headers.set("authorization", `Bearer ${caller.token}`);
      headers.set("dpop", await caller.key.proof({ method, url: `${ORIGIN}${path}`, token: caller.token }, clock));
    }
    let text: string | undefined;
    if (body !== undefined) {
      text = JSON.stringify(body);
      headers.set("content-type", "application/json");
    }
    return fetch(`${base}${path}`, { method, headers, body: text });
  };

  const register = (person: Member): Promise<Response> =>
    call("POST", "/v1/devices", person, {
      device_id: person.deviceId,
      platform: "webpush",
      token: subscription(person.deviceId),
      key_packages: [`kp-${person.deviceId}`],
    });

  const keyPackage = async (person: Member, id = `kp-${person.deviceId}`): Promise<Response> => {
    const body = {
      id,
      device_id: person.deviceId,
      protocol_version: "mls10",
      cipher_suite: "0x0001",
      leaf: { signature_key: person.key.jwk.x, credential: person.token },
    };
    const signature = await person.key.signBytes(encoder.encode(JSON.stringify(body)));
    return call("POST", "/v1/services/p1/key-packages", person, { ...body, signature });
  };

  const connect = (): Promise<Live> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${gateway.port}/v1/connect`, { headers: { origin: ALLOWED_ORIGIN } });
      socket.onopen = () => resolve(new Live(socket));
      socket.onerror = () => reject(new Error("The session request was refused."));
    });

  const authenticate = async (live: Live, person: Member): Promise<Record<string, unknown>> => {
    const proof = await person.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token: person.token }, clock);
    live.send({ type: "authenticate", token: person.token, proof, device_id: person.deviceId });
    return live.next("authenticated");
  };

  const blocks = async (): Promise<number> => {
    const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
    const directory = environment.env.DATA_DIR;
    if (directory === undefined) throw new Error("The test environment has no data directory.");
    const records: RecordStore = value(await openRecordStore(directory, dataKey));
    return value(await records.list("block")).length;
  };

  let stopped: Promise<void> | null = null;
  const built: Harness = {
    clock,
    base,
    pushes,
    logs: lines,
    member,
    call,
    register,
    keyPackage,
    connect,
    authenticate,
    blocks,
    release(): void {
      for (const answer of held.splice(0)) answer();
    },
    stop(): Promise<void> {
      stopped ??= (async () => {
        built.release();
        await gateway.stop();
        await cleanup();
      })();
      return stopped;
    },
  };
  running.push(built);
  return built;
}

afterEach(async () => {
  for (const harnessOfTest of running.splice(0)) await harnessOfTest.stop();
});

/** What a session received of one group since a frame of its list, in the order of the frames, without the names that differ from one recipient to another. */
function transcript(live: Live, group: string, recipient: Member, from = 0): unknown[] {
  const withoutNames = (key: string, entry: unknown): unknown => {
    if (key === "message_id" && typeof entry === "string") return "<message>";
    if (entry === group) return "<group>";
    if (entry === recipient.account) return "<account>";
    if (entry === recipient.deviceId) return "<device>";
    return entry;
  };
  return live.frames
    .slice(from)
    // A `published` frame names no group: it is the answer to the `publish` frame of the exchange.
    .filter((frame) => frame.group_id === group || frame.type === "published")
    .map((frame) => JSON.parse(JSON.stringify(frame, withoutNames)) as unknown);
}

/** The types of the frames of a transcript, in their order. */
function typesOf(frames: unknown[]): unknown[] {
  return frames.map((frame) => (typeof frame === "object" && frame !== null && "type" in frame ? frame.type : null));
}

/** What the sender sees of the answer to a publish request: its status, its headers and its body without the identifier of the message. */
async function seen(answer: Response): Promise<unknown> {
  const body: unknown = await answer.json();
  const entries = typeof body === "object" && body !== null ? Object.entries(body) : [];
  return {
    status: answer.status,
    // The header `date` is the time of the process, which is no part of the answer of the gateway.
    headers: [...answer.headers.entries()].filter(([name]) => name !== "date").sort(),
    body: Object.fromEntries(entries.map(([name, entry]) => [name, name === "message_id" ? "<message>" : entry])),
  };
}

/** Confirms the event of one number that a session received. */
async function receipt(live: Live, group: string, number: number): Promise<void> {
  live.send({ type: "receipt", group_id: group, number });
  await live.next("receipt", number);
}

/** Receives the event of one number on a session and confirms it. */
async function confirm(live: Live, group: string, number: number): Promise<void> {
  await live.next("event", number);
  await receipt(live, group, number);
}

/** What the sender saw in its exchange with one recipient. */
interface Exchange {
  group: string;
  /** The answer to the publish request over HTTP. */
  http: unknown;
  /** The frames of the group that the session of the sender received. */
  frames: unknown[];
}

/**
 * The exchange of the sender with one recipient whose device has no session:
 * the sender creates a conversation, adds the device of the recipient with a
 * commit that carries a welcome, and sends one message in a publish request
 * over HTTP and one message in a `publish` frame.
 */
async function exchange(h: Harness, live: Live, sender: Member, recipient: Member): Promise<Exchange> {
  const group = groupId();
  const keyPackageId = `kp-${recipient.deviceId}`;
  const from = live.frames.length;
  live.send({ type: "create_group", kind: "conversation", accounts: [sender.account, recipient.account], service: null, group_id: group });
  await live.next("group_created");
  expect((await h.call("POST", `/v1/accounts/${recipient.account}/key-packages/${keyPackageId}/take`, sender, { device_id: sender.deviceId })).status).toBe(200);

  live.send({
    type: "commit",
    group_id: group,
    epoch: 0,
    sender: sender.deviceId,
    proposals: [{ kind: "add", leaf: recipient.deviceId, key_package: keyPackageId, account: recipient.account, welcome: WELCOME }],
    payload: COMMIT,
  });
  await live.next("commit_result");
  await live.next("event", 1);
  await live.next("group_sync");
  await receipt(live, group, 1);

  const http = await answered(
    h.call("POST", "/v1/messages", sender, { recipient: recipient.account, channel: "conversation", topic: "alerts", message: MESSAGE }),
  );
  await live.next("event", 3);
  await receipt(live, group, 3);

  live.send({
    type: "publish",
    request_id: "request-2",
    epoch: 1,
    group_id: group,
    recipient: recipient.account,
    channel: "conversation",
    topic: "alerts",
    message: MESSAGE,
  });
  await live.next("published");
  await live.next("event", 4);
  await receipt(live, group, 4);

  return { group, http: await seen(http), frames: transcript(live, group, recipient, from) };
}

test("MSG-48 MSG-49: only the account sets and removes its block", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  const bob = await h.member("a2", "d2");
  const path = "/v1/accounts/a1/blocks/a2";

  expect((await h.call("PUT", path, alice)).status).toBe(200);
  expect(await h.blocks()).toBe(1);

  // The connection token of another account, and no credential at all, are no credential of the account of the path.
  for (const caller of [bob, null]) {
    expect((await h.call("PUT", path, caller)).status).toBe(401);
    expect((await h.call("DELETE", path, caller)).status).toBe(401);
    expect(await h.blocks()).toBe(1);
  }

  expect((await h.call("DELETE", path, alice)).status).toBe(204);
  expect(await h.blocks()).toBe(0);
});

test("MSG-50 MSG-51: a block stops only the push notification", async () => {
  const h = await harness();
  const sender = await h.member("a2", "d2");
  const blocked = await h.member("a1", "d1");
  const open = await h.member("a3", "d3");
  for (const person of [sender, blocked, open]) {
    expect((await h.register(person)).status).toBe(201);
    expect((await h.keyPackage(person)).status).toBe(201);
  }

  // Both recipients let the sender start a conversation with them. The account `a1` blocks the sender, the account `a3` does not.
  expect((await h.call("PUT", "/v1/accounts/a1/blocks/a2", blocked)).status).toBe(200);
  expect((await h.call("PUT", "/v1/accounts/a1/grants/a2", blocked)).status).toBe(200);
  expect((await h.call("PUT", "/v1/accounts/a3/grants/a2", open)).status).toBe(200);

  const live = await h.connect();
  await h.authenticate(live, sender);

  // The sender gets the same answers and the same frames with the account that blocked it and with the account that did not.
  const withBlock = await exchange(h, live, sender, blocked);
  const withoutBlock = await exchange(h, live, sender, open);
  expect(withBlock.http).toEqual(withoutBlock.http);
  expect(withBlock.frames).toEqual(withoutBlock.frames);
  expect(typesOf(withBlock.frames)).toEqual([
    "group_created",
    "commit_result",
    "event",
    "group_sync",
    "receipt",
    "event",
    "receipt",
    "published",
    "event",
    "receipt",
  ]);

  // The push service received one request for each message of the account that did not block, and no request for the blocked account. It
  // answered each request only after the answers of the gateway had reached the sender.
  await waitFor(() => h.pushes.length >= 2, "the push notifications of the account that did not block");
  h.release();
  const notifications = [`https://push.test/${open.deviceId}`, `https://push.test/${open.deviceId}`];
  expect(h.pushes).toEqual(notifications);

  // The events of both recipients waited for their devices: each device receives the welcome and the two messages, in the same order.
  const blockedSession = await h.connect();
  const openSession = await h.connect();
  const pairs = [
    { ...withBlock, recipient: blocked, session: blockedSession },
    { ...withoutBlock, recipient: open, session: openSession },
  ];
  const received: unknown[][] = [];
  for (const { group, recipient, session } of pairs) {
    await h.authenticate(session, recipient);
    for (const number of [2, 3, 4]) await confirm(session, group, number);
    received.push(transcript(session, group, recipient));
  }
  expect(received[0]).toEqual(received[1]);
  expect(typesOf(received[0] ?? [])).toEqual(["event", "event", "event", "receipt", "receipt", "receipt"]);

  // Both devices are online and confirm no message of the sender. 30 seconds later the receipt is late and the alert of the message is requested.
  for (const { group, recipient } of pairs) {
    live.send({
      type: "publish",
      request_id: "request-3",
      epoch: 1,
      group_id: group,
      recipient: recipient.account,
      channel: "conversation",
      topic: "alerts",
      message: MESSAGE,
    });
    await live.next("published");
    await live.next("event", 5);
    await receipt(live, group, 5);
  }
  for (const { session } of pairs) await session.next("event", 5);
  h.clock.advance(31);
  await waitFor(() => h.pushes.length >= 3, "the alert of the late receipt of the account that did not block");
  h.release();
  expect(h.pushes).toEqual([...notifications, `https://push.test/${open.deviceId}`]);

  // The sender starts a chat with both recipients and makes the account that blocked it an admin. It sends a message in the chat, and the
  // admin removes it before the receipt of the message is late.
  const chat = groupId();
  const from = live.frames.length;
  live.send({ type: "create_group", kind: "chat", accounts: [sender.account], service: null, group_id: chat });
  await live.next("group_created");
  for (const person of [blocked, open]) {
    // The key packages of the conversations are used: each device publishes another one for the chat.
    const id = `kp-chat-${person.deviceId}`;
    expect((await h.keyPackage(person, id)).status).toBe(201);
    const taken = await h.call("POST", `/v1/accounts/${person.account}/key-packages/${id}/take`, sender, { device_id: sender.deviceId });
    expect(taken.status).toBe(200);
  }
  live.send({
    type: "commit",
    group_id: chat,
    epoch: 0,
    sender: sender.deviceId,
    proposals: [blocked, open].map((person) => ({
      kind: "add",
      leaf: person.deviceId,
      key_package: `kp-chat-${person.deviceId}`,
      account: person.account,
      welcome: WELCOME,
    })),
    payload: COMMIT,
  });
  await live.next("commit_result");
  live.send({ type: "chat_roles", group_id: chat, admins: [sender.account, blocked.account], post_policy: "everyone" });
  await live.next("chat_updated");
  live.send({ type: "publish", request_id: "request-chat", epoch: 1, group_id: chat, channel: "chat", topic: "alerts", message: MESSAGE });
  await live.next("published");
  for (const session of [live, blockedSession, openSession]) await session.next("event", 4);
  blockedSession.send({
    type: "commit",
    group_id: chat,
    epoch: 1,
    sender: blocked.deviceId,
    proposals: [{ kind: "remove", leaf: sender.deviceId, key_package: null, account: sender.account }],
    payload: COMMIT,
  });
  expect(await blockedSession.next("commit_result")).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });
  await blockedSession.next("event", 5);

  // The sender is no member of the chat any more when the receipt of the message is late: the block holds all the same. The push service
  // received no request for the device of the account that blocked the sender, and one request for the device of the account that did not.
  h.clock.advance(31);
  await waitFor(() => h.pushes.length >= 4, "the alert of the chat for the account that did not block");
  h.release();
  expect(h.pushes).toEqual([...notifications, `https://push.test/${open.deviceId}`, `https://push.test/${open.deviceId}`]);

  // The block changed nothing for the sender: it got the answer to its publish frame and the events of its commit and of its message.
  expect(live.frames.slice(from).filter((frame) => frame.type === "published").map((frame) => frame.request_id)).toEqual(["request-chat"]);
  const events = live.frames.slice(from).filter((frame) => frame.group_id === chat && frame.type === "event");
  expect([...new Set(events.map((frame) => frame.number))]).toEqual([1, 4]);

  // No session was closed, a block changes no grant, and no line of the log names the account or the sender of the block.
  expect([live, ...pairs.map(({ session }) => session)].map((session) => session.code)).toEqual([null, null, null]);
  for (const person of [blocked, open]) {
    const grants = await h.call("GET", `/v1/accounts/${person.account}/grants`, person);
    expect(await grants.json()).toEqual({ account: person.account, grants: [{ sender: sender.account, state: "replied" }] });
  }
  const names = [blocked.account, sender.account].map((name) => `"${name}"`);
  expect(h.logs.filter((line) => names.some((name) => line.includes(name)))).toEqual([]);
});
