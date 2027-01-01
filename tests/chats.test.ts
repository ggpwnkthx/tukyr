/**
 * The creation of a chat at the gateway, end to end over real sockets.
 *
 * Every test starts the gateway with `startGateway` on a random port of the
 * loopback interface with a temporary data directory, and talks to it as a
 * client talks to it: a session over the WebSocket client of Bun and requests
 * with `fetch`. The token issuer is the test issuer of
 * `tests/fixtures/issuer.ts`, and the clock is a clock that the test moves.
 *
 * The server of Bun reports an `http` address for the gateway of the tests,
 * and the modules demand an `https` address. The tests tell the gateway its
 * public origin, `https://gateway.test`, and every proof of possession is
 * made for that origin, as a client behind a proxy that ends TLS makes them.
 */

import { afterEach, expect, test } from "bun:test";
import type { Clock } from "../src/clock.ts";
import { openChatStore } from "../src/chats/chats.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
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

  /** The number of frames of one type that the session received. */
  count(type: string): number {
    return this.frames.filter((frame) => frame.type === type).length;
  }

  /** The next frame that the session did not give yet, of the given type. */
  next(type: string): Promise<Record<string, unknown>> {
    const index = this.frames.findIndex((frame, at) => !this.taken.has(at) && frame.type === type);
    const frame = index === -1 ? undefined : this.frames[index];
    if (index !== -1 && frame !== undefined) {
      this.taken.add(index);
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const at = this.frames.findIndex((entry, position) => !this.taken.has(position) && entry.type === type);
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
  /** A member whose device is registered at the gateway. */
  member(account: string, deviceId: string): Promise<Member>;
  /** Opens a session of a member and gives it after its `authenticated` frame. */
  session(member: Member): Promise<Live>;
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

  /** A request with the connection token of a member and a proof of possession for the public origin. */
  const call = async (method: string, path: string, caller: Member, body: unknown): Promise<Response> => {
    const headers = new Headers({
      authorization: `Bearer ${caller.token}`,
      dpop: await caller.key.proof({ method, url: `${ORIGIN}${path}`, token: caller.token }, clock),
      "content-type": "application/json",
    });
    return fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
  };

  const member = async (account: string, deviceId: string): Promise<Member> => {
    const key = await createMemberKey();
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    const person: Member = { account, deviceId, key, token };
    // A client device of the platform `webpush` with one key package.
    const registered = await call("POST", "/v1/devices", person, {
      device_id: deviceId,
      platform: "webpush",
      token: subscription(deviceId),
      key_packages: [`kp-${deviceId}`],
    });
    expect(registered.status).toBe(201);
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

test("CHT-1: a chat is created at epoch 0", async () => {
  const h = await start();
  const a1 = await h.member("a1", "d1");
  const live = await h.session(a1);
  const id = groupId();

  live.send({ type: "create_group", kind: "chat", accounts: ["a1"], service: null, group_id: id });
  expect(await live.next("group_created")).toEqual({ type: "group_created", group_id: id, epoch: 0 });
});

test("CHT-2: the creator is the only account and admin", async () => {
  const h = await start();
  const a1 = await h.member("a1", "d1");
  const live = await h.session(a1);
  const id = groupId();

  live.send({ type: "create_group", kind: "chat", accounts: ["a1"], service: null, group_id: id });
  expect(await live.next("group_created")).toEqual({ type: "group_created", group_id: id, epoch: 0 });

  const chat = value(await openChatStore(await h.records()).read(id));
  expect(chat.accounts).toEqual(["a1"]);
  expect(chat.admins).toEqual(["a1"]);
});

test("CHT-3: one account can have two chats", async () => {
  const h = await start();
  const a1 = await h.member("a1", "d1");
  const live = await h.session(a1);
  const first = groupId();
  const second = groupId();

  live.send({ type: "create_group", kind: "chat", accounts: ["a1"], service: null, group_id: first });
  live.send({ type: "create_group", kind: "chat", accounts: ["a1"], service: null, group_id: second });
  const created = [await live.next("group_created"), await live.next("group_created")];

  expect(created.map((frame) => frame.group_id).sort()).toEqual([first, second].sort());
  expect(live.count("error")).toBe(0);
});

test("CHT-1: a chat with two accounts at its creation is refused", async () => {
  const h = await start();
  const a1 = await h.member("a1", "d1");
  const live = await h.session(a1);

  live.send({ type: "create_group", kind: "chat", accounts: ["a1", "a2"], service: null, group_id: groupId() });
  expect(await live.next("error")).toMatchObject({ type: "error", code: "bad_request" });
});
