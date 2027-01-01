/**
 * The gateway, end to end over real sockets.
 *
 * Every test starts the gateway with `startGateway` on a port of the loopback
 * interface and talks to it as a client talks to it: HTTP requests with
 * `fetch` and sessions with the WebSocket client of Bun. The token issuer is
 * the test issuer of `tests/fixtures/issuer.ts`, the clock is a clock that
 * the test moves, the host of the web push endpoints resolves to a public
 * address and the requests of the adapter of Web Push go to a test push
 * service that answers 201.
 *
 * The server of Bun reports an `http` address for the gateway of the tests,
 * and the modules demand an `https` address. The tests tell the gateway its
 * public origin, `https://gateway.test`, and every proof of possession and
 * every operator signature is made for that origin, as a client behind a
 * proxy that ends TLS makes them.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
import {
  createTestEnv,
  TEST_DATA_KEY,
  TEST_OPERATOR_KEY_ID,
  TEST_OPERATOR_PRIVATE_KEY,
  TEST_VAPID_PRIVATE_KEY,
  TEST_VAPID_PUBLIC_KEY,
  type TestEnv,
} from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";
import { createWebAppFixture, type WebAppFixture } from "./fixtures/webapp-files.ts";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The origin that the allowlist of the test environment permits. */
const ALLOWED_ORIGIN = "https://app.example";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The milliseconds that a test waits for a frame or for a close that it expects. */
const WAIT_MS = 4000;

/** The milliseconds that a test waits for a tick of the periodic work after it moved the clock. */
const TICK_MS = 120;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The prefix of the PKCS#8 encoding of a raw Ed25519 private key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The base64url text of the commit of the tests, which the gateway forwards without reading it. */
const COMMIT = Buffer.from("commit-of-the-test", "utf8").toString("base64url");

/** The base64url text of the welcome of the tests, which the gateway forwards without reading it. */
const WELCOME = Buffer.from("welcome-of-the-test", "utf8").toString("base64url");

/** The base64url text of the application message of the tests, which the gateway cannot read. */
const MESSAGE = Buffer.from("application-message-of-the-test", "utf8").toString("base64url");

/** The number of bytes of the text of a `publish` frame whose only field is a padding of `bytes - 31` characters. */
const FRAME_HEAD_BYTES = 31;

/** The display text of the message of the test of the log, which the gateway sends with the message alert of the message. */
const DISPLAY_TEXT = "display-text-of-the-test";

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
  private readonly waiters: { type: string | null; resolve: (frame: Record<string, unknown>) => void }[] = [];
  private end: { code: number; reason: string } | null = null;
  private readonly ended: Promise<{ code: number; reason: string }>;

  constructor(readonly socket: WebSocket) {
    this.ended = new Promise((resolve) => {
      socket.onclose = (event: CloseEvent) => {
        this.end = { code: event.code, reason: event.reason };
        resolve(this.end);
      };
    });
    socket.onmessage = (event: MessageEvent) => {
      const parsed: unknown = JSON.parse(String(event.data));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const frame = parsed as Record<string, unknown>;
      this.frames.push(frame);
      for (const waiter of [...this.waiters]) {
        if (waiter.type !== null && waiter.type !== frame.type) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(frame);
      }
    };
  }

  send(frame: object): void {
    this.socket.send(JSON.stringify(frame));
  }

  sendBinary(bytes: Uint8Array): void {
    this.socket.send(bytes);
  }

  sendText(text: string): void {
    this.socket.send(text);
  }

  /** The next frame that the session did not give yet, of the type when it is given. */
  next(type?: string): Promise<Record<string, unknown>> {
    const wanted = (frame: Record<string, unknown>): boolean => type === undefined || frame.type === type;
    const index = this.frames.findIndex((frame, at) => !this.taken.has(at) && wanted(frame));
    if (index !== -1) {
      this.taken.add(index);
      const frame = this.frames[index];
      if (frame !== undefined) return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        type: type ?? null,
        resolve: (frame: Record<string, unknown>): void => {
          clearTimeout(timer);
          this.taken.add(this.frames.indexOf(frame));
          resolve(frame);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`The session received no frame ${type ?? ""} in ${WAIT_MS} ms: ${JSON.stringify(this.frames)}`));
      }, WAIT_MS);
      this.waiters.push(waiter);
    });
  }

  /** The code with which the session closed. */
  async closed(): Promise<number> {
    if (this.end !== null) return this.end.code;
    const raced = await Promise.race([
      this.ended,
      Bun.sleep(WAIT_MS).then(() => {
        throw new Error(`The session did not close in ${WAIT_MS} ms: ${JSON.stringify(this.frames)}`);
      }),
    ]);
    return raced.code;
  }

  /** Tells whether the session is still open after the periodic work had the time to run. */
  async stillOpen(): Promise<boolean> {
    await Bun.sleep(TICK_MS);
    return this.end === null;
  }

  close(): void {
    this.socket.close(1000);
  }
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Harness {
  clock: ManualClock;
  issuer: TestIssuer;
  environment: TestEnv;
  webApp: WebAppFixture;
  gateway: GatewayHandle;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The addresses of the push notifications that the test push service received. */
  pushes: string[];
  /** The lines that the gateway and its modules wrote to the log. */
  logs: string[];
  member(account: string, deviceId: string): Promise<Member>;
  /** A request with the connection token of a member and a proof of possession for the public origin. */
  call(method: string, path: string, member: Member | null, body?: unknown, proofUrl?: string): Promise<Response>;
  /** A request that the test operator signs for the public origin, with the given body and the given nonce. */
  operator(method: string, path: string, body?: string, nonce?: string): Promise<Response>;
  /** Registers the device of a member, a client device of the platform `webpush` with one key package. */
  register(member: Member): Promise<Response>;
  /** Opens a session with the origin of the allowlist. */
  connect(): Promise<Live>;
  /** Sends the `authenticate` frame of a member and gives the `authenticated` frame. */
  authenticate(live: Live, member: Member): Promise<Record<string, unknown>>;
  /** A conversation group of two members over live sessions: the first member adds the second with a commit that carries a welcome. */
  conversation(first: Member, second: Member): Promise<{ groupId: string; first: Live; second: Live }>;
  stop(): Promise<void>;
}

const running: Harness[] = [];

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

/** Waits for a condition of a test, and gives up after the seconds that a frame may take. */
async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error(`The test waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(10);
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
async function harness(overrides: Record<string, string | undefined> = {}): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const issuer = await createTestIssuer(clock);
  const environment = createTestEnv({
    OIDC_ISSUER: issuer.url,
    PORT: "0",
    HEARTBEAT_INTERVAL_SECONDS: "1",
    // A test that moves its clock by more than a few seconds must not lose a session that answers no heartbeat.
    HEARTBEAT_TIMEOUT_SECONDS: "86400",
    ...overrides,
  });
  const webApp = createWebAppFixture();
  const pushes: string[] = [];
  const logged = spyOn(console, "log").mockImplementation(() => undefined);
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
    webAppDir: webApp.dir,
    publicOrigin: ORIGIN,
    lookup,
    secondMilliseconds: 20,
  });

  const member = async (account: string, deviceId: string): Promise<Member> => {
    const key = await createMemberKey();
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    return { account, deviceId, key, token };
  };

  if (!started.ok) {
    logged.mockRestore();
    await issuer.close();
    environment.cleanup();
    webApp.cleanup();
    throw new Error(`The gateway of the test does not start: ${message(started)}`);
  }
  const gateway = started.value;
  const base = `http://127.0.0.1:${gateway.port}`;

  const call = async (
    method: string,
    path: string,
    caller: Member | null,
    body?: unknown,
    proofUrl?: string,
  ): Promise<Response> => {
    const headers = new Headers();
    if (caller !== null) {
      headers.set("authorization", `Bearer ${caller.token}`);
      headers.set("dpop", await caller.key.proof({ method, url: proofUrl ?? `${ORIGIN}${path}`, token: caller.token }, clock));
    }
    let text: string | undefined;
    if (body !== undefined) {
      text = JSON.stringify(body);
      headers.set("content-type", "application/json");
    }
    return fetch(`${base}${path}`, { method, headers, body: text });
  };

  const operatorKey = await crypto.subtle.importKey(
    "pkcs8",
    Buffer.concat([PKCS8_PREFIX, Buffer.from(TEST_OPERATOR_PRIVATE_KEY, "base64url")]),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  let nonces = 0;
  const operator = async (method: string, path: string, body = "", nonce?: string): Promise<Response> => {
    nonces += 1;
    const url = `${ORIGIN}${path}`;
    const digest = `sha-256=:${Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(body))).toString("base64")}:`;
    const parameters = `;alg="ed25519";created=${clock.now()};keyid="${TEST_OPERATOR_KEY_ID}";nonce="${nonce ?? `n-${nonces}`}"`;
    const lines = [
      `"@method": ${method}`,
      `"@target-uri": ${url}`,
      `"@authority": ${new URL(url).host}`,
      `"content-digest": ${digest}`,
      `"@signature-params": ("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
    ].join("\n");
    const signature = await crypto.subtle.sign("Ed25519", operatorKey, encoder.encode(lines));
    return fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Signature keyid="${TEST_OPERATOR_KEY_ID}"`,
        "content-digest": digest,
        "signature-input": `sig1=("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
        signature: `sig1=:${Buffer.from(signature).toString("base64")}:`,
      },
      body: body === "" ? undefined : body,
    });
  };

  const register = (person: Member): Promise<Response> =>
    call("POST", "/v1/devices", person, {
      device_id: person.deviceId,
      platform: "webpush",
      token: subscription(person.deviceId),
      key_packages: [`kp-${person.deviceId}`],
    });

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

  const conversation = async (
    first: Member,
    second: Member,
  ): Promise<{ groupId: string; first: Live; second: Live }> => {
    expect((await register(first)).status).toBe(201);
    expect((await register(second)).status).toBe(201);
    const firstLive = await connect();
    await authenticate(firstLive, first);
    const secondLive = await connect();
    await authenticate(secondLive, second);

    // The second member publishes its key package, which binds its signature key to its account.
    const id = `kp-${second.deviceId}`;
    const body = {
      id,
      device_id: second.deviceId,
      protocol_version: "mls10",
      cipher_suite: "0x0001",
      leaf: { signature_key: second.key.jwk.x, credential: second.token },
    };
    const signature = await second.key.signBytes(encoder.encode(JSON.stringify(body)));
    const published = await call("POST", "/v1/services/p1/key-packages", second, { ...body, signature });
    expect(published.status).toBe(201);

    // Every valid token may read the directory of the key packages of every account.
    const directory = await call("GET", `/v1/accounts/${second.account}/key-packages`, first);
    expect(directory.status).toBe(200);
    expect(await directory.json()).toEqual([
      { id, device_id: second.deviceId, leaf: JSON.stringify({ signature_key: second.key.jwk.x }), signature_key: second.key.jwk.x },
    ]);

    // The first member creates the conversation group, takes the key package and adds the second member.
    const group = groupId();
    firstLive.send({ type: "create_group", kind: "conversation", accounts: [first.account, second.account], service: null, group_id: group });
    expect(await firstLive.next("group_created")).toEqual({ type: "group_created", group_id: group, epoch: 0 });
    const taken = await call("POST", `/v1/accounts/${second.account}/key-packages/${id}/take`, first, { device_id: first.deviceId });
    expect(taken.status).toBe(200);
    firstLive.send({
      type: "commit",
      group_id: group,
      epoch: 0,
      sender: first.deviceId,
      proposals: [{ kind: "add", leaf: second.deviceId, key_package: id, account: second.account, welcome: WELCOME }],
      payload: COMMIT,
    });
    expect(await firstLive.next("commit_result")).toEqual({ type: "commit_result", group_id: group, epoch: 1 });
    return { groupId: group, first: firstLive, second: secondLive };
  };

  let stopped: Promise<void> | null = null;
  const built: Harness = {
    clock,
    issuer,
    environment,
    webApp,
    gateway,
    base,
    pushes,
    logs: [],
    member,
    call,
    operator,
    register,
    connect,
    authenticate,
    conversation,
    stop(): Promise<void> {
      stopped ??= (async () => {
        await gateway.stop();
        built.logs = logged.mock.calls.map((args: unknown[]) => args.map(String).join(" "));
        logged.mockRestore();
        await issuer.close();
        environment.cleanup();
        webApp.cleanup();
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

test("SES-2 SES-22: an origin outside the allowlist and a request without a valid proof of possession are refused", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);

  // A request without a proof of possession, and a proof for another address, are refused (SES-22).
  const withoutProof = await fetch(`${h.base}/v1/devices`, {
    method: "POST",
    headers: { authorization: `Bearer ${alice.token}`, "content-type": "application/json" },
    body: JSON.stringify({ device_id: "d2", platform: "none" }),
  });
  expect(withoutProof.status).toBe(401);
  const otherAddress = await h.call("POST", "/v1/devices", alice, { device_id: "d2", platform: "none" }, `${ORIGIN}/v1/other`);
  expect(otherAddress.status).toBe(401);

  // An origin that the allowlist does not permit is refused with status 403 (SES-2).
  const refused = await fetch(`${h.base}/v1/connect`, {
    headers: { upgrade: "websocket", origin: "https://evil.example", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
  });
  expect(refused.status).toBe(403);
});

test("SES-19 SES-24: an authenticate frame without a valid proof of possession closes the session with 4401", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);

  const withoutProof = await h.connect();
  withoutProof.send({ type: "authenticate", token: alice.token, device_id: "d1" });
  expect(await withoutProof.closed()).toBe(4401);

  const wrongToken = await h.connect();
  const other = await h.member("a1", "d2");
  const proof = await alice.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token: other.token }, h.clock);
  wrongToken.send({ type: "authenticate", token: other.token, proof, device_id: "d1" });
  expect(await wrongToken.closed()).toBe(4401);

  // A device that the account did not register cannot open a session (SES-24).
  const unknownDevice = await h.connect();
  unknownDevice.send({ type: "authenticate", token: alice.token, proof: await alice.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token: alice.token }, h.clock), device_id: "d9" });
  expect(await unknownDevice.closed()).toBe(4403);
});

test("SES-35 SES-36: a frame of an unknown type closes the live session with 4400", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);

  const live = await h.connect();
  await h.authenticate(live, alice);
  live.send({ type: "nonsense" });
  expect(await live.closed()).toBe(4400);

  // A binary frame and a frame that is no JSON object are not valid either (SES-35, SES-36).
  const binary = await h.connect();
  await h.authenticate(binary, alice);
  binary.sendBinary(new Uint8Array([1, 2, 3]));
  expect(await binary.closed()).toBe(4400);

  const text = await h.connect();
  await h.authenticate(text, alice);
  text.sendText("not a frame");
  expect(await text.closed()).toBe(4400);
});

test("SES-34: a frame that is larger than the limit of a frame closes the session with 4413", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);

  // A frame of 64 KiB is read: it names no message, and the session stays open.
  const live = await h.connect();
  await h.authenticate(live, alice);
  const frameOf = (bytes: number): object => ({ type: "publish", padding: "x".repeat(bytes - FRAME_HEAD_BYTES) });
  expect(Buffer.byteLength(JSON.stringify(frameOf(65_536)), "utf8")).toBe(65_536);
  live.send(frameOf(65_536));
  expect(await live.next("error")).toMatchObject({ type: "error", code: "bad_request" });
  expect(await live.stillOpen()).toBe(true);

  // A frame of one byte more closes the session with code 4413.
  live.send(frameOf(65_537));
  expect(await live.closed()).toBe(4413);
});

test("SES-6 SES-7: a session that sends no authenticate frame is closed with 4408 after five seconds", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);

  const silent = await h.connect();
  // The first frame must arrive in five seconds: the session is open for the five seconds of SES-6.
  h.clock.advance(5);
  expect(await silent.stillOpen()).toBe(true);
  h.clock.advance(1);
  expect(await silent.closed()).toBe(4408);

  // A frame that is not an `authenticate` frame closes the session at once (SES-7).
  const early = await h.connect();
  early.send({ type: "heartbeat_ack" });
  expect(await early.closed()).toBe(4400);
});

test("SES-28 GTW-16: a session whose connection token expires is closed with 4401 while it sends nothing", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);
  // A connection token that is valid for 30 seconds.
  const token = await h.issuer.token({
    sub: "a1",
    aud: "tukyr",
    scope: "tukyr",
    cnf: { jkt: alice.key.thumbprint },
    exp: NOW + 30,
  });

  const live = await h.connect();
  const proof = await alice.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token }, h.clock);
  live.send({ type: "authenticate", token, proof, device_id: "d1" });
  expect(await live.next("authenticated")).toMatchObject({ type: "authenticated", account: "a1" });

  // The gateway reads the time of the expiry from the clock that the test moves (GTW-16): no real wait is needed.
  h.clock.advance(29);
  expect(await live.stillOpen()).toBe(true);
  h.clock.advance(1);
  expect(await live.closed()).toBe(4401);
});

test("GTW-30 SES-31: a revoked account loses its session and gets no registration and no message", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);
  const live = await h.connect();
  await h.authenticate(live, alice);

  const revoked = await h.operator("POST", "/v1/accounts/a1/revocation");
  expect(revoked.status).toBe(204);
  // The open session of the account ends with code 4403 (SES-31).
  expect(await live.closed()).toBe(4403);

  // The account cannot register a device any more (GTW-30).
  const registered = await h.register(alice);
  expect(registered.status).toBe(401);
  expect(await registered.json()).toMatchObject({ status: 401, title: "Unauthorized" });

  // A new session of the account is closed with code 4403.
  const again = await h.connect();
  const proof = await alice.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token: alice.token }, h.clock);
  again.send({ type: "authenticate", token: alice.token, proof, device_id: "d1" });
  expect(await again.closed()).toBe(4403);

  // A message for the account is refused: the rule of the publish policy names the service `p1` and the account `a1`.
  const service = await h.member("p1", "");
  const published = await h.call("POST", "/v1/messages", service, {
    recipient: "a1",
    channel: "service",
    topic: "alerts",
    message: MESSAGE,
  });
  expect(published.status).toBe(403);
  expect(await published.json()).toMatchObject({ status: 403, title: "Forbidden" });
});

test("SES-30: a removed device loses its session", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);
  const live = await h.connect();
  await h.authenticate(live, alice);

  const removed = await h.call("DELETE", "/v1/devices/d1", alice);
  expect(removed.status).toBe(200);
  // The open session of the removed device ends with code 4403 (SES-30).
  expect(await live.closed()).toBe(4403);
});

test("GTW-15: stop closes the live sessions with 1012", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  expect((await h.register(alice)).status).toBe(201);
  const live = await h.connect();
  await h.authenticate(live, alice);
  const waiting = await h.connect();

  await h.gateway.stop();
  expect(await live.closed()).toBe(1012);
  expect(await waiting.closed()).toBe(1012);
  // The server accepts no request any more.
  await expect(fetch(`${h.base}/healthz`)).rejects.toThrow();
  // A second stop is the same stop.
  await h.gateway.stop();
});

test("GTW-21 GTW-22 GTW-23: no line of the log holds a secret or the configuration", async () => {
  const h = await harness();
  const alice = await h.member("a1", "d1");
  const bob = await h.member("a2", "d2");
  const { groupId: group, first, second } = await h.conversation(alice, bob);

  // The first member publishes a message with a display text. Neither member confirms it: 30 seconds later the
  // gateway sends a message alert with the display text to the push service of both devices (GTW-23).
  expect((await h.call("PUT", "/v1/accounts/a2/grants/a1", bob)).status).toBe(200);
  first.send({
    type: "publish",
    request_id: "request-1",
    epoch: 1,
    group_id: group,
    recipient: "a2",
    channel: "conversation",
    topic: "alerts",
    message: MESSAGE,
    displayText: DISPLAY_TEXT,
  });
  expect(await first.next("published")).toMatchObject({ type: "published", request_id: "request-1" });
  h.clock.advance(31);
  await waitFor(() => h.pushes.length > 0, "the message alert of the late receipt");

  second.close();
  first.close();
  await h.stop();

  const lines = h.logs;
  const text = lines.join("\n");
  for (const secret of [TEST_DATA_KEY, TEST_VAPID_PRIVATE_KEY, "test-oidc-client-secret", alice.token, subscription("d1"), MESSAGE, WELCOME, COMMIT, DISPLAY_TEXT]) {
    expect(text).not.toContain(secret);
  }
  for (const name of ["dataKey", "oidcClientSecret", "vapidPrivateKey", "publishPolicy", "operatorKeys", "originAllowlist"]) {
    expect(text).not.toContain(name);
  }
  // Every line is one JSON object with the keys `time`, `level` and `event` (GTW-21).
  for (const line of lines) {
    const parsed: unknown = JSON.parse(line);
    expect(parsed).toMatchObject({ time: expect.any(Number), level: expect.any(String), event: expect.any(String) });
  }
});

test("GTW-2 GTW-3: the entry point stops with the exit code 1 and names a missing setting", async () => {
  const environment = createTestEnv({ DATA_DIR: undefined });
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const child = Bun.spawn(["bun", "run", main], { env: { ...process.env, ...environment.env }, stdout: "pipe", stderr: "pipe" });
  try {
    expect(await child.exited).toBe(1);
    const lines = (await new Response(child.stdout).text()).trim().split("\n").map((line): Record<string, unknown> => JSON.parse(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: "gateway_start_failed",
      level: "error",
      reason: "invalid",
      detail: "Missing or invalid settings: DATA_DIR.",
    });
  } finally {
    child.kill();
    environment.cleanup();
  }
}, 20_000);
