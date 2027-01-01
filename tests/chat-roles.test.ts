/**
 * The roles of a chat and the leave of an account, end to end over real
 * sockets.
 *
 * Every test starts the gateway with `startGateway` on a random port of the
 * loopback interface with a temporary data directory, and talks to it as a
 * client talks to it: sessions over the WebSocket client of Bun and requests
 * with `fetch`. The token issuer is the test issuer of
 * `tests/fixtures/issuer.ts`, and the clock is a clock that the test moves.
 *
 * The server of Bun reports an `http` address for the gateway of the tests,
 * and the modules demand an `https` address. The tests tell the gateway its
 * public origin, `https://gateway.test`, and every proof of possession is
 * made for that origin, as a client behind a proxy that ends TLS makes them.
 *
 * A member of a test is an account with one registered device, which
 * published one key package. A commit that adds a member carries the key
 * package that the committer took and a welcome message.
 *
 * The `publish` frame of a chat is the card M6-S1-T04, which this branch does
 * not hold. The test of CHT-8 queues its message with `addPendingEvent`, the
 * step that a message of a group takes to reach the members of the group, and
 * reads the queue of the members.
 */

import { afterEach, expect, test } from "bun:test";
import { openChatStore, type ChatRecord } from "../src/chats/chats.ts";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { openGroupStore } from "../src/groups/groups.ts";
import { addPendingEvent, pendingEventsOf } from "../src/messaging/queue.ts";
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

/** The milliseconds that a test waits for a frame that it expects. */
const WAIT_MS = 4000;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The base64url text of the commit of the tests, which the gateway forwards without reading it. */
const COMMIT = Buffer.from("commit-of-the-test", "utf8").toString("base64url");

/** The base64url text of the welcome of the tests, which the gateway forwards without reading it. */
const WELCOME = Buffer.from("welcome-of-the-test", "utf8").toString("base64url");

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
  private readonly taken = new Set<number>();

  constructor(readonly socket: WebSocket) {
    socket.onmessage = (event: MessageEvent) => {
      const parsed: unknown = JSON.parse(String(event.data));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      this.frames.push(parsed as Record<string, unknown>);
    };
  }

  send(frame: object): void {
    this.socket.send(JSON.stringify(frame));
  }

  /** The next frame that the session did not give yet, of the given type. */
  next(type: string): Promise<Record<string, unknown>> {
    return this.nextOf([type]);
  }

  /** The next frame that the session did not give yet, of one of the given types, that `match` accepts. */
  nextOf(types: string[], match: (frame: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown>> {
    const wanted = new Set(types);
    const index = this.frames.findIndex((frame, at) => !this.taken.has(at) && wanted.has(String(frame.type)) && match(frame));
    const frame = index === -1 ? undefined : this.frames[index];
    if (index !== -1 && frame !== undefined) {
      this.taken.add(index);
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const at = this.frames.findIndex((entry, position) => !this.taken.has(position) && wanted.has(String(entry.type)) && match(entry));
        const found = at === -1 ? undefined : this.frames[at];
        if (at !== -1 && found !== undefined) {
          clearInterval(timer);
          this.taken.add(at);
          resolve(found);
        } else if (Date.now() - started >= WAIT_MS) {
          clearInterval(timer);
          reject(new Error(`The session received no frame ${types.join(" or ")} in ${WAIT_MS} ms: ${JSON.stringify(this.frames)}`));
        }
      }, 5);
    });
  }

  close(): void {
    this.socket.close(1000);
  }
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Harness {
  clock: ManualClock;
  gateway: GatewayHandle;
  /** A member whose device is registered at the gateway and that published one key package. */
  member(account: string): Promise<Member>;
  /** Opens a session of a member and gives it after its `authenticated` frame. */
  session(member: Member): Promise<Live>;
  /** A request with the connection token of a member and a proof of possession for the public origin. */
  call(method: string, path: string, caller: Member, body?: unknown): Promise<Response>;
  /** The record store of the data directory of the gateway, for a test that reads its records. */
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
  // The requests of the adapter of Web Push go to a test push service that answers 201.
  const testFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://push.test/")) return Promise.resolve(new Response(null, { status: 201 }));
    return fetch(input, init);
  }) as typeof fetch;
  const started = await startGateway(environment.env, {
    clock,
    fetch: testFetch,
    publicOrigin: ORIGIN,
    lookup: () => Promise.resolve(success(["203.0.113.5"])),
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

/** The record of a chat in the data directory of the gateway. */
async function chatRecord(h: Harness, chat: string): Promise<ChatRecord> {
  return value(await openChatStore(await h.records()).read(chat));
}

/** The numbers of the pending events of the device of an account in a chat. */
async function pendingOf(h: Harness, account: string, chat: string): Promise<number[]> {
  const events = await pendingEventsOf(await h.records(), account, `d-${account}`);
  if (!events.ok) return [];
  return events.value.filter((event) => event.groupId === chat).map((event) => event.number);
}

test("CHT-8: an account that left gets no event", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a3 = await h.member("a3");
  const admin = await h.session(a1);
  const leaver = await h.session(a3);
  const chat = await createChat(admin, a1);

  // The admin adds `a2` and `a3`: the chat is at the epoch 2, and `a3` waits for its welcome.
  await grant(h, a2, a1);
  await grant(h, a3, a1);
  await take(h, a1, a2);
  await take(h, a1, a3);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });
  expect(await commit(admin, a1, chat, 1, [add(a3)])).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });
  expect(await pendingOf(h, "a3", chat)).toEqual([4]);

  // `a3` leaves the chat: its account is in `left`, and it waits for no event of the chat.
  leaver.send({ type: "chat_leave", group_id: chat });
  expect(await leaver.next("chat_updated")).toEqual({ type: "chat_updated", group_id: chat, admins: ["a1"], post_policy: "everyone" });
  const record = await chatRecord(h, chat);
  expect(record.left).toEqual(["a3"]);
  expect(record.accounts).toEqual(["a1", "a2", "a3"]);
  expect(await pendingOf(h, "a3", chat)).toEqual([]);

  // A message of `a1` in the chat reaches `a2` and not `a3`: the record of the group holds the accounts that did not leave.
  const records = await h.records();
  const group = value(await openGroupStore(records).read(chat));
  expect(group.accounts).toEqual(["a1", "a2"]);
  const queued = await addPendingEvent(records, group, {
    account: "a1",
    deviceId: "d-a1",
    groupId: chat,
    number: 5,
    messageId: "message-of-the-test",
    topic: "chat",
    sequence: 1,
    expiresAt: h.clock.now() + 60,
  });
  expect(queued).toEqual(success(2));
  expect(await pendingOf(h, "a2", chat)).toContain(5);
  expect(await pendingOf(h, "a3", chat)).toEqual([]);
});

test("CHT-9: the leaves of the account are removals", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a3 = await h.member("a3");
  const admin = await h.session(a1);
  const member = await h.session(a2);
  const leaver = await h.session(a3);
  const chat = await createChat(admin, a1);

  // The admin adds `a2` and `a3`: the chat is at the epoch 2.
  await grant(h, a2, a1);
  await grant(h, a3, a1);
  await take(h, a1, a2);
  await take(h, a1, a3);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });
  expect(await commit(admin, a1, chat, 1, [add(a3)])).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });

  // `a3` leaves the chat: `a1` and `a2` learn that the leaf of `a3` is a removal.
  leaver.send({ type: "chat_leave", group_id: chat });
  const leaves = (frame: Record<string, unknown>): boolean => Array.isArray(frame.removals) && frame.removals.includes(a3.deviceId);
  const frames = await Promise.all([admin.nextOf(["group_sync"], leaves), member.nextOf(["group_sync"], leaves)]);
  for (const frame of frames) {
    expect(frame.group_id).toBe(chat);
    expect(frame.removals).toEqual([a3.deviceId]);
    expect(frame.additions).toEqual([]);
  }

  // The leaf is still a member of the group: the member `a2` removes it.
  expect(await commit(member, a2, chat, 2, [{ kind: "remove", leaf: a3.deviceId, key_package: null }])).toEqual({
    type: "commit_result",
    group_id: chat,
    epoch: 3,
  });
  expect((await chatRecord(h, chat)).left).toEqual([]);
});

test("CHT-11: only an admin changes the roles", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const admin = await h.session(a1);
  const member = await h.session(a2);
  const chat = await createChat(admin, a1);

  // The admin adds `a2`: the chat is at the epoch 1.
  await grant(h, a2, a1);
  await take(h, a1, a2);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });

  // The member `a2` makes itself the only admin.
  member.send({ type: "chat_roles", group_id: chat, admins: ["a2"], post_policy: "everyone" });
  expect(await member.next("error")).toEqual({ type: "error", code: "forbidden", message: "Only an admin changes the roles of a chat." });
  expect((await chatRecord(h, chat)).admins).toEqual(["a1"]);

  // The admin `a1` makes `a2` an admin.
  admin.send({ type: "chat_roles", group_id: chat, admins: ["a1", "a2"], post_policy: "admins" });
  expect(await admin.next("chat_updated")).toEqual({ type: "chat_updated", group_id: chat, admins: ["a1", "a2"], post_policy: "admins" });
  const record = await chatRecord(h, chat);
  expect(record.admins).toEqual(["a1", "a2"]);
  expect(record.postPolicy).toBe("admins");
});

test("CHT-12: a chat keeps an admin", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a3 = await h.member("a3");
  const admin = await h.session(a1);
  const member = await h.session(a2);
  const other = await h.session(a3);
  const chat = await createChat(admin, a1);

  // The admin adds `a2`: the chat is at the epoch 1.
  await grant(h, a2, a1);
  await take(h, a1, a2);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });

  // The only admin of the chat leaves it while `a2` stays.
  admin.send({ type: "chat_leave", group_id: chat });
  expect(await admin.next("error")).toEqual({ type: "error", code: "conflict", message: "A chat needs an admin." });
  expect((await chatRecord(h, chat)).left).toEqual([]);

  // With a second admin the leave is accepted.
  admin.send({ type: "chat_roles", group_id: chat, admins: ["a1", "a2"], post_policy: "everyone" });
  expect(await admin.next("chat_updated")).toEqual({ type: "chat_updated", group_id: chat, admins: ["a1", "a2"], post_policy: "everyone" });
  admin.send({ type: "chat_leave", group_id: chat });
  expect(await admin.next("chat_updated")).toEqual({ type: "chat_updated", group_id: chat, admins: ["a2"], post_policy: "everyone" });
  const record = await chatRecord(h, chat);
  expect(record.left).toEqual(["a1"]);
  expect(record.accounts).toEqual(["a1", "a2"]);

  // No account stays: the chat has no record.
  member.send({ type: "chat_leave", group_id: chat });
  expect(await member.next("chat_updated")).toEqual({ type: "chat_updated", group_id: chat, admins: [], post_policy: "everyone" });
  const records = await h.records();
  expect(await openChatStore(records).read(chat)).toEqual(failure("not_found", "There is no chat of this identifier."));
  expect(await openGroupStore(records).read(chat)).toEqual(failure("not_found", "There is no group of this identifier."));

  // Two frames of one chat at the same moment: the admin makes `a3` the only admin, and `a3` leaves.
  const second = await createChat(admin, a1);
  await grant(h, a3, a1);
  await take(h, a1, a3);
  expect(await commit(admin, a1, second, 0, [add(a3)])).toEqual({ type: "commit_result", group_id: second, epoch: 1 });
  admin.send({ type: "chat_roles", group_id: second, admins: ["a3"], post_policy: "everyone" });
  other.send({ type: "chat_leave", group_id: second });
  const answers = await Promise.all([admin.nextOf(["chat_updated", "error"]), other.nextOf(["chat_updated", "error"])]);
  // One frame is accepted and the other is refused, whatever their order was.
  expect(answers.filter((answer) => answer.type === "chat_updated")).toHaveLength(1);
  expect(answers.filter((answer) => answer.type === "error")).toEqual([{ type: "error", code: "conflict", message: "A chat needs an admin." }]);
  const after = await chatRecord(h, second);
  expect(after.admins.filter((account) => !after.left.includes(account))).toHaveLength(1);
});
