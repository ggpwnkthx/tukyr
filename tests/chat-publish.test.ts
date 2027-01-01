/**
 * The messages of a chat at the gateway, end to end over real sockets.
 *
 * Every test starts the gateway with `startGateway` on a random port of the
 * loopback interface with a temporary data directory, and talks to it as a
 * client talks to it: sessions over the WebSocket client of Bun and requests
 * with `fetch`. The token issuer is the test issuer of
 * `tests/fixtures/issuer.ts`, and the clock is a clock that the test moves.
 * The requests of the adapter of Web Push go to a test push service that
 * records each request and answers 201.
 *
 * The server of Bun reports an `http` address for the gateway of the tests,
 * and the modules demand an `https` address. The tests tell the gateway its
 * public origin, `https://gateway.test`, and every proof of possession is
 * made for that origin, as a client behind a proxy that ends TLS makes them.
 *
 * A member of a test is an account with one registered device, which
 * published one key package. A commit that adds a member carries the key
 * package that the committer took and a welcome message.
 */

import { afterEach, expect, test } from "bun:test";
import { openChatStore, type ChatRecord } from "../src/chats/chats.ts";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { openEventLog, type GroupEvent } from "../src/groups/events.ts";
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

/** The milliseconds after which a test gives up waiting for a frame or for a state. */
const WAIT_MS = 8000;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The base64url text of the commit of the tests, which the gateway forwards without reading it. */
const COMMIT = Buffer.from("commit-of-the-test", "utf8").toString("base64url");

/** The base64url text of the welcome of the tests, which the gateway forwards without reading it. */
const WELCOME = Buffer.from("welcome-of-the-test", "utf8").toString("base64url");

/** The base64url text of the application message of the tests, which the gateway cannot read. */
const MESSAGE = Buffer.from("application-message-of-the-test", "utf8").toString("base64url");

/** The time to live of the message of the tests, in seconds. */
const TTL_SECONDS = 60;

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
      const waiter = {
        type,
        number: number ?? null,
        resolve: (answer: Record<string, unknown>): void => {
          clearTimeout(timer);
          resolve(answer);
        },
      };
      this.waiters.push(waiter);
    });
  }
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Harness {
  clock: ManualClock;
  gateway: GatewayHandle;
  /** The addresses of the push notifications that the test push service received. */
  pushes: string[];
  /** A member whose device is registered at the gateway and that published one key package. */
  member(account: string): Promise<Member>;
  /** Opens a session of a member and gives it after its `authenticated` frame. */
  session(member: Member): Promise<Live>;
  /** A request with the connection token of a member and a proof of possession for the public origin. */
  call(method: string, path: string, caller: Member, body?: unknown): Promise<Response>;
  /** The record store of the data directory of the gateway, for a test that reads or writes its records. */
  records(): Promise<RecordStore>;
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

/** The identifier of a group: the base64url of 32 bytes that the creator chooses. */
function groupId(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/** Waits for a state of a test, and gives up after the time that a frame may take. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`The test waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(10);
  }
}

/** The identifier of the key package of a member. */
function keyPackageOf(member: Member): string {
  return `kp-${member.deviceId}`;
}

/** The web push subscription of a device of the tests: an endpoint of the host `push.test` of the allowlist. */
function subscription(deviceId: string): string {
  return JSON.stringify({
    endpoint: `https://push.test/${deviceId}`,
    keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
  });
}

/** Starts a gateway for a test. */
async function start(): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const issuer: TestIssuer = await createTestIssuer(clock);
  const environment: TestEnv = createTestEnv({ OIDC_ISSUER: issuer.url, PORT: "0" });
  const pushes: string[] = [];
  // The requests of the adapter of Web Push go to a test push service that records each request and answers 201.
  const testFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://push.test/")) {
      pushes.push(url);
      return Promise.resolve(new Response(null, { status: 201 }));
    }
    return fetch(input, init);
  }) as typeof fetch;
  const lookup = (host: string): Promise<Outcome<string[]>> =>
    Promise.resolve(
      host === "push.test" ? success(["203.0.113.5"]) : failure("not_found", "The host of the endpoint cannot be resolved."),
    );
  const started = await startGateway(environment.env, {
    clock,
    fetch: testFetch,
    publicOrigin: ORIGIN,
    lookup,
    secondMilliseconds: 20,
  });
  if (!started.ok) {
    await issuer.close();
    environment.cleanup();
    throw new Error(`The gateway of the test does not start: ${message(started)}`);
  }
  const gateway = started.value;
  const base = `http://127.0.0.1:${gateway.port}`;

  const call = async (method: string, path: string, caller: Member, body?: unknown): Promise<Response> => {
    const headers = new Headers({
      authorization: `Bearer ${caller.token}`,
      dpop: await caller.key.proof({ method, url: `${ORIGIN}${path}`, token: caller.token }, clock),
    });
    if (body === undefined) return fetch(`${base}${path}`, { method, headers });
    headers.set("content-type", "application/json");
    return fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
  };

  const member = async (account: string): Promise<Member> => {
    const deviceId = `d-${account}`;
    const key = await createMemberKey();
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    const person: Member = { account, deviceId, key, token };
    // A client device of the platform `webpush` with one key package.
    const registered = await call("POST", "/v1/devices", person, {
      device_id: deviceId,
      platform: "webpush",
      token: subscription(deviceId),
      key_packages: [keyPackageOf(person)],
    });
    expect(registered.status).toBe(201);

    // The key package binds the signature key of the device to its account.
    const id = keyPackageOf(person);
    const body = {
      id,
      device_id: deviceId,
      protocol_version: "mls10",
      cipher_suite: "0x0001",
      leaf: { signature_key: key.jwk.x, credential: token },
    };
    const signature = await key.signBytes(encoder.encode(JSON.stringify(body)));
    const published = await call("POST", "/v1/services/p1/key-packages", person, { ...body, signature });
    expect(published.status).toBe(201);
    return person;
  };

  const session = async (person: Member): Promise<Live> => {
    const socket = new WebSocket(`ws://127.0.0.1:${gateway.port}/v1/connect`, { headers: { origin: ALLOWED_ORIGIN } });
    const live = await new Promise<Live>((resolve, reject) => {
      socket.onopen = () => resolve(new Live(socket));
      socket.onerror = () => reject(new Error("The session request was refused."));
    });
    const proof = await person.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token: person.token }, clock);
    live.send({ type: "authenticate", token: person.token, proof, device_id: person.deviceId });
    await live.next("authenticated");
    return live;
  };

  const records = async (): Promise<RecordStore> => {
    const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
    const directory = environment.env.DATA_DIR;
    if (directory === undefined) throw new Error("The test environment has no data directory.");
    return value(await openRecordStore(directory, dataKey));
  };

  let stopped: Promise<void> | null = null;
  const built: Harness = {
    clock,
    gateway,
    pushes,
    member,
    session,
    call,
    records,
    stop(): Promise<void> {
      stopped ??= (async () => {
        await gateway.stop();
        await issuer.close();
        environment.cleanup();
      })();
      return stopped;
    },
  };
  running.push(built);
  return built;
}

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.stop();
});

/** Gives the account of a member a grant for the sender. */
async function grant(h: Harness, member: Member, sender: Member): Promise<void> {
  const granted = await h.call("PUT", `/v1/accounts/${member.account}/grants/${sender.account}`, member);
  expect(granted.status).toBe(200);
}

/** Takes the key package of an account for the device of a member. */
async function take(h: Harness, taker: Member, account: Member): Promise<void> {
  const taken = await h.call("POST", `/v1/accounts/${account.account}/key-packages/${keyPackageOf(account)}/take`, taker, {
    device_id: taker.deviceId,
  });
  expect(taken.status).toBe(200);
}

/** Creates a chat for the account of a member and gives its identifier. */
async function createChat(live: Live, member: Member): Promise<string> {
  const id = groupId();
  live.send({ type: "create_group", kind: "chat", accounts: [member.account], service: null, group_id: id });
  expect(await live.next("group_created")).toEqual({ type: "group_created", group_id: id, epoch: 0 });
  return id;
}

/** The proposal that adds the device of a member to a chat. */
function add(member: Member): object {
  return { kind: "add", leaf: member.deviceId, key_package: keyPackageOf(member), account: member.account, welcome: WELCOME };
}

/** Sends a commit of a member for the epoch of a chat and gives the `commit_result` frame. */
function commit(live: Live, member: Member, chat: string, epoch: number, proposals: object[]): Promise<Record<string, unknown>> {
  live.send({ type: "commit", group_id: chat, epoch, sender: member.deviceId, proposals, payload: COMMIT });
  return live.next("commit_result");
}

/** Adds the accounts of the given members to a chat of the admin, one commit for each member, and gives the epoch of the chat. */
async function addMembers(h: Harness, admin: Live, creator: Member, chat: string, members: Member[]): Promise<number> {
  let epoch = 0;
  for (const member of members) {
    await grant(h, member, creator);
    await take(h, creator, member);
    epoch += 1;
    expect(await commit(admin, creator, chat, epoch - 1, [add(member)])).toEqual({ type: "commit_result", group_id: chat, epoch });
  }
  return epoch;
}

/**
 * Changes the record of a chat in the data directory of the gateway.
 *
 * The frames that change the roles of a chat are not a part of this card, so
 * a test writes the record, as the handler of such a frame writes it.
 */
async function changeChat(h: Harness, chat: string, change: (record: ChatRecord) => ChatRecord): Promise<void> {
  const store = openChatStore(await h.records());
  const record = value(await store.read(chat));
  expect(await store.save(change(record))).toEqual({ kind: "success", ok: true, value: undefined });
}

/** A `publish` frame for a chat, with the given changes. */
function publish(chat: string, epoch: number, changes: Record<string, unknown> = {}): object {
  return { type: "publish", request_id: "r1", epoch, group_id: chat, channel: "chat", topic: "alerts", message: MESSAGE, ...changes };
}

/** Sends a frame on a session and gives the next frame of one type that the session did not give yet. */
function ask(live: Live, frame: object, type: string): Promise<Record<string, unknown>> {
  live.send(frame);
  return live.next(type);
}

/**
 * Reads the events of a chat on a session up to its message, confirms each
 * event before the message and gives the frame of the message.
 *
 * A commit and a welcome reach a member only after it confirmed the events
 * before them, so the events of a member are confirmed one after the other.
 */
async function receive(live: Live, chat: string): Promise<Record<string, unknown>> {
  for (;;) {
    const frame = await live.next("event");
    if (frame.group_id !== chat) continue;
    if (frame.kind === "message") return frame;
    const number = frame.number;
    if (typeof number !== "number") throw new Error(`An event frame of the session has no number: ${JSON.stringify(frame)}`);
    live.send({ type: "receipt", group_id: chat, number });
    await live.next("receipt", number);
  }
}

/** The frames of the messages of a chat that a session received. */
function messages(live: Live, chat: string): Record<string, unknown>[] {
  return live.frames.filter((frame) => frame.type === "event" && frame.group_id === chat && frame.kind === "message");
}

/** The events of a group in the data directory of the gateway. */
async function groupEvents(h: Harness, group: string): Promise<GroupEvent[]> {
  return value(await openEventLog(await h.records()).of(group));
}

test("CHT-14: each member gets the message", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a3 = await h.member("a3");
  const admin = await h.session(a1);
  const chat = await createChat(admin, a1);
  const epoch = await addMembers(h, admin, a1, chat, [a2, a3]);

  // The account `a2` blocks the account `a1`. The block is the only difference between `a2` and `a3`, whose devices have no session.
  expect((await h.call("PUT", `/v1/accounts/${a2.account}/blocks/${a1.account}`, a2)).status).toBe(200);

  // The admin sends a message in the chat of the three accounts, for the epoch of the chat.
  const published = await ask(admin, publish(chat, epoch, { ttl_seconds: TTL_SECONDS }), "published");
  expect(published.request_id).toBe("r1");
  expect(published.sequence).toBe(1);
  expect(published.message_id).toMatch(UUID_V7);

  // The push service receives the message alert of the account that did not block, and no request for the account that blocked.
  await waitFor(() => h.pushes.length >= 1, "the push notification of the account that did not block");
  expect(h.pushes).toEqual([`https://push.test/${a3.deviceId}`]);

  // The member that blocked the sender and the member that did not receive the same event, and each of them receives one message.
  const blocked = await h.session(a2);
  const open = await h.session(a3);
  const event = {
    type: "event",
    group_id: chat,
    number: 5,
    kind: "message",
    epoch,
    sender: a1.deviceId,
    message_id: published.message_id,
    topic: "alerts",
    sequence: 1,
    message: MESSAGE,
    expires_at: NOW + TTL_SECONDS,
  };
  expect(await receive(blocked, chat)).toEqual(event);
  expect(await receive(open, chat)).toEqual(event);
  expect(messages(blocked, chat)).toHaveLength(1);
  expect(messages(open, chat)).toHaveLength(1);

  // The block is invisible in the chat: the sender and the other member got the same answers as without a block.
  expect([admin, blocked, open].map((live) => live.code)).toEqual([null, null, null]);
});

test("CHT-14: a stranger cannot send", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a3 = await h.member("a3");
  const a4 = await h.member("a4");
  const admin = await h.session(a1);
  const chat = await createChat(admin, a1);
  const epoch = await addMembers(h, admin, a1, chat, [a2, a3]);
  const stranger = await h.session(a4);

  // The account `a4` is no member of the chat, and the group of the second frame does not exist.
  const refused = { type: "error", request_id: "r1", code: "forbidden", status: 403 };
  expect(await ask(stranger, publish(chat, epoch), "error")).toEqual(refused);
  expect(await ask(stranger, publish(groupId(), 0), "error")).toEqual(refused);

  // An account that left the chat is no member of it any more. The frame `chat_leave` is not a part of this card, so the test writes the record.
  await changeChat(h, chat, (record) => ({ ...record, left: [a3.account] }));
  const member = await h.session(a3);
  expect(await ask(member, publish(chat, epoch), "error")).toEqual(refused);

  // No session was closed, and none of the three frames wrote an event of the chat.
  expect([admin, stranger, member].map((live) => live.code)).toEqual([null, null, null]);
  expect((await groupEvents(h, chat)).filter((event) => event.kind === "message")).toEqual([]);
});

test("CHT-13: the post policy admins stops a member", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const admin = await h.session(a1);
  const chat = await createChat(admin, a1);
  const epoch = await addMembers(h, admin, a1, chat, [a2]);
  await changeChat(h, chat, (record) => ({ ...record, postPolicy: "admins" }));

  // The member `a2` sends a message in the chat whose post policy is `admins`.
  const member = await h.session(a2);
  expect(await ask(member, publish(chat, epoch), "error")).toEqual({ type: "error", request_id: "r1", code: "forbidden", status: 403 });

  // The admin `a1` sends a message in the same chat, and the member receives it.
  const published = await ask(admin, publish(chat, epoch, { request_id: "r2" }), "published");
  expect(published.request_id).toBe("r2");
  expect(published.sequence).toBe(1);
  expect(await receive(member, chat)).toEqual({
    type: "event",
    group_id: chat,
    number: 3,
    kind: "message",
    epoch,
    sender: a1.deviceId,
    message_id: published.message_id,
    topic: "alerts",
    sequence: 1,
    message: MESSAGE,
    expires_at: NOW + 86400,
  });
});

test("CHT-15: a conversation is no chat", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const admin = await h.session(a1);
  const conversation = groupId();
  admin.send({ type: "create_group", kind: "conversation", accounts: [a1.account, a2.account], service: null, group_id: conversation });
  expect(await admin.next("group_created")).toEqual({ type: "group_created", group_id: conversation, epoch: 0 });

  // The channel `chat` with the identifier of the conversation of the sender itself.
  const refused = { type: "error", request_id: "r1", code: "bad_request", status: 400 };
  expect(await ask(admin, publish(conversation, 0), "error")).toEqual(refused);

  // A frame of a chat names its group and no recipient: a frame with a recipient, and a frame without `group_id`, are not valid.
  expect(await ask(admin, publish(conversation, 0, { recipient: a2.account }), "error")).toEqual(refused);
  expect(await ask(admin, publish(conversation, 0, { group_id: undefined }), "error")).toEqual(refused);

  // The channel `chat` in a publish request over HTTP.
  const answer = await h.call("POST", "/v1/messages", a1, { recipient: a2.account, channel: "chat", topic: "alerts", message: MESSAGE });
  expect(answer.status).toBe(400);
  expect(await answer.json()).toEqual({ type: "about:blank", title: "Invalid request", status: 400, detail: "The group is not a chat." });

  // No session was closed, and the conversation holds no message.
  expect(admin.code).toBe(null);
  expect(await groupEvents(h, conversation)).toEqual([]);
});
