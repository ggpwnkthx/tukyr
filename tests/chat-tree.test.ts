/**
 * The ratchet tree of a chat over HTTP, end to end over real sockets.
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
 * package that the committer took and a welcome message, which makes the
 * epoch of the commit an epoch whose tree a new member needs.
 */

import { afterEach, expect, test } from "bun:test";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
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

/** The largest ratchet tree that the gateway stores, in bytes. */
const LIMIT_BYTES = 262144;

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

  /** The next frame that the session did not give yet, of the given type, that `match` accepts. */
  next(type: string, match: (frame: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown>> {
    const index = this.frames.findIndex((frame, at) => !this.taken.has(at) && frame.type === type && match(frame));
    const frame = index === -1 ? undefined : this.frames[index];
    if (index !== -1 && frame !== undefined) {
      this.taken.add(index);
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const at = this.frames.findIndex((entry, position) => !this.taken.has(position) && entry.type === type && match(entry));
        const found = at === -1 ? undefined : this.frames[at];
        if (at !== -1 && found !== undefined) {
          clearInterval(timer);
          this.taken.add(at);
          resolve(found);
        } else if (Date.now() - started >= WAIT_MS) {
          clearInterval(timer);
          reject(new Error(`The session received no frame ${type} in ${WAIT_MS} ms: ${JSON.stringify(this.frames)}`));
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
  /** A request for the ratchet tree of an epoch of a chat: `PUT` stores the bytes, `GET` reads them. */
  tree(method: "PUT" | "GET", caller: Member, chat: string, epoch: number, bytes?: Uint8Array): Promise<Response>;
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

/** The bytes of a ratchet tree of a test: `size` bytes that the gateway stores without reading them. */
function treeBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + 7) % 256;
  return bytes;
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

  const tree = async (method: "PUT" | "GET", caller: Member, chat: string, epoch: number, bytes?: Uint8Array): Promise<Response> => {
    const path = `/v1/groups/${chat}/tree`;
    const headers = new Headers({
      authorization: `Bearer ${caller.token}`,
      dpop: await caller.key.proof({ method, url: `${ORIGIN}${path}`, token: caller.token }, clock),
      epoch: String(epoch),
    });
    if (bytes === undefined) return fetch(`${base}${path}`, { method, headers });
    headers.set("content-type", "application/octet-stream");
    return fetch(`${base}${path}`, { method, headers, body: bytes });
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

  let stopped: Promise<void> | null = null;
  const built: Harness = {
    clock,
    gateway,
    member,
    session,
    call,
    tree,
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

test("CHT-16: the limit is 262144 bytes", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const admin = await h.session(a1);
  const chat = await createChat(admin, a1);

  // The admin adds `a2`, which has no session: the epoch 1 is the epoch of a welcome that waits for its receipt.
  await grant(h, a2, a1);
  await take(h, a1, a2);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });

  // The committer of the epoch 1 stores a tree of the largest size, and a tree of one byte more is refused.
  expect((await h.tree("PUT", a1, chat, 1, treeBytes(LIMIT_BYTES))).status).toBe(204);
  const tooLarge = await h.tree("PUT", a1, chat, 1, treeBytes(LIMIT_BYTES + 1));
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toEqual({
    type: "about:blank",
    title: "Content Too Large",
    status: 413,
    detail: "The ratchet tree is larger than 262144 bytes.",
  });
});

test("CHT-17 CHT-37: only the committer stores the current tree", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a3 = await h.member("a3");
  const admin = await h.session(a1);
  const member = await h.session(a2);
  const chat = await createChat(admin, a1);
  const tree = treeBytes(96);

  // The admin adds `a2` at the epoch 1 and `a3`, which has no session, at the epoch 2.
  await grant(h, a2, a1);
  await grant(h, a3, a1);
  await take(h, a1, a2);
  await take(h, a1, a3);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });
  expect(await commit(admin, a1, chat, 1, [add(a3)])).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });

  // The member `a2` did not make the epoch 2.
  expect((await h.tree("PUT", a2, chat, 2, tree)).status).toBe(403);

  // The admin `a1` makes the epoch 3. A member makes no commit without a proposal: it removes the leaf of an account that left, or it
  // replaces a leaf to replace, and nothing else. The gateway cannot read the payload of a commit.
  expect(await commit(admin, a1, chat, 2, [])).toEqual({ type: "commit_result", group_id: chat, epoch: 3 });
  expect(await commit(member, a2, chat, 3, [{ kind: "update", leaf: a2.deviceId, key_package: null }])).toEqual({
    type: "commit_result",
    group_id: chat,
    epoch: 3,
    code: "forbidden",
  });

  // The committer of the epoch 2 stores the tree of the epoch 2, and `a1` stores no tree of the epoch 3 that it made, as no other member does.
  expect((await h.tree("PUT", a1, chat, 2, tree)).status).toBe(204);
  expect((await h.tree("PUT", a1, chat, 3, tree)).status).toBe(403);
  expect((await h.tree("PUT", a2, chat, 3, tree)).status).toBe(403);
});

test("CHT-28: a tree stays until the last welcome has its receipt", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a3 = await h.member("a3");
  const admin = await h.session(a1);
  const chat = await createChat(admin, a1);
  const tree = treeBytes(2048);

  // The admin adds `a2` at the epoch 1 and `a3` at the epoch 2: neither has a session, and the welcome of `a3` waits for its receipt.
  await grant(h, a2, a1);
  await grant(h, a3, a1);
  await take(h, a1, a2);
  await take(h, a1, a3);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });
  expect(await commit(admin, a1, chat, 1, [add(a3)])).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });
  expect((await h.tree("PUT", a1, chat, 2, tree)).status).toBe(204);

  // Two later commits: the epochs 3 and 4.
  expect(await commit(admin, a1, chat, 2, [])).toEqual({ type: "commit_result", group_id: chat, epoch: 3 });
  expect(await commit(admin, a1, chat, 3, [])).toEqual({ type: "commit_result", group_id: chat, epoch: 4 });

  // `a3` opens a session and gets its welcome of the epoch 2. The tree of the epoch 2 is still there.
  const joiner = await h.session(a3);
  const welcome = await joiner.next("event", (frame) => frame.kind === "welcome");
  expect(welcome.epoch).toBe(2);
  const read = await h.tree("GET", a3, chat, 2);
  expect(read.status).toBe(200);
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(tree);

  // The receipt of the welcome of the epoch 2 removes the tree of the epoch 2. The tree of the epoch 1 stays, because the welcome of `a2` waits for its receipt.
  joiner.send({ type: "receipt", group_id: chat, number: welcome.number });
  expect(await joiner.next("receipt")).toEqual({ type: "receipt", group_id: chat, number: welcome.number });
  expect((await h.tree("GET", a3, chat, 2)).status).toBe(404);
  expect((await h.tree("GET", a3, chat, 1)).status).toBe(404);
});

test("CHT-18: only an account of the chat reads the tree", async () => {
  const h = await start();
  const a1 = await h.member("a1");
  const a2 = await h.member("a2");
  const a4 = await h.member("a4");
  const admin = await h.session(a1);
  const chat = await createChat(admin, a1);
  const tree = treeBytes(512);

  // The admin adds `a2` at the epoch 1 and stores the tree of the epoch 1.
  await grant(h, a2, a1);
  await take(h, a1, a2);
  expect(await commit(admin, a1, chat, 0, [add(a2)])).toEqual({ type: "commit_result", group_id: chat, epoch: 1 });
  expect((await h.tree("PUT", a1, chat, 1, tree)).status).toBe(204);

  // `a2` reads the bytes that the admin stored, and `a4`, which is no account of the chat, reads nothing.
  const read = await h.tree("GET", a2, chat, 1);
  expect(read.status).toBe(200);
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(tree);
  expect((await h.tree("GET", a4, chat, 1)).status).toBe(404);
});
