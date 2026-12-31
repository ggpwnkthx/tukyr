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

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { startGateway, type GatewayHandle, type GatewayOptions } from "../src/gateway.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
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
  private readonly waiters: { type: string | null; number: number | null; resolve: (frame: Record<string, unknown>) => void }[] = [];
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
        if (waiter.number !== null && waiter.number !== frame.number) continue;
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

  /** The number of frames of one type, and of one number when it is given, that the session received. */
  count(type: string, number?: number): number {
    return this.frames.filter((frame) => frame.type === type && (number === undefined || frame.number === number)).length;
  }

  /** The next frame that the session did not give yet, of the type and of the number when they are given. */
  next(type?: string, number?: number): Promise<Record<string, unknown>> {
    const wanted = (frame: Record<string, unknown>): boolean =>
      (type === undefined || frame.type === type) && (number === undefined || frame.number === number);
    const index = this.frames.findIndex((frame, at) => !this.taken.has(at) && wanted(frame));
    if (index !== -1) {
      this.taken.add(index);
      const frame = this.frames[index];
      if (frame !== undefined) return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        type: type ?? null,
        number: number ?? null,
        resolve: (frame: Record<string, unknown>): void => {
          clearTimeout(timer);
          this.taken.add(this.frames.indexOf(frame));
          resolve(frame);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`The session received no frame ${type ?? ""} ${number ?? ""} in ${WAIT_MS} ms: ${JSON.stringify(this.frames)}`));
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

/** The base64url text of bytes. */
function base64url(bytes: Uint8Array<ArrayBuffer>): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The identifier of a group: the base64url of 32 bytes that the creator chooses. */
function groupId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Waits for a condition of a test, and gives up after the seconds that a frame may take. */
async function waitFor(condition: () => boolean | Promise<boolean>, what: string | (() => string)): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await condition())) {
    if (Date.now() >= deadline) {
      throw new Error(`The test waited ${WAIT_MS} ms for ${typeof what === "string" ? what : what()}.`);
    }
    await Bun.sleep(10);
  }
}

/**
 * Waits until no record of the given kinds is in a record store, and names the records that are left when it gives up.
 *
 * The periodic work removes an expired pending event and then the copies of its message, so that a test
 * which watches the store sees the one without the other for a moment.
 */
async function waitForNoRecords(records: RecordStore, kinds: string[]): Promise<void> {
  let remaining: Record<string, string[]> = {};
  await waitFor(
    async () => {
      remaining = {};
      for (const kind of kinds) {
        const ids = value(await records.list(kind));
        if (ids.length > 0) remaining[kind] = ids;
      }
      return Object.keys(remaining).length === 0;
    },
    () => `the removal of the records of the kinds ${kinds.join(", ")}, of which are left ${JSON.stringify(remaining)}`,
  );
}

/** The web push subscription of a device of the tests: an endpoint of the host `push.test` of the allowlist. */
function subscription(deviceId: string): string {
  return JSON.stringify({
    endpoint: `https://push.test/${deviceId}`,
    keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
  });
}

/** Starts a gateway for a test. */
async function harness(
  overrides: Record<string, string | undefined> = {},
  options: GatewayOptions = {},
): Promise<Harness> {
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
    ...options,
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
    records,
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

describe("the gateway", () => {
  test("the gateway starts and answers its health paths", async () => {
    const h = await harness();

    const health = await fetch(`${h.base}/healthz`);
    expect(health.status).toBe(200);
    const ready = await fetch(`${h.base}/readyz`);
    expect(ready.status).toBe(200);

    const unknown = await fetch(`${h.base}/v1/nothing`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toBe("application/problem+json");
    const wrongMethod = await fetch(`${h.base}/healthz`, { method: "POST" });
    expect(wrongMethod.status).toBe(405);

    // A request that carries a connection token is answered with `Cache-Control: no-store` (GTW-38).
    const alice = await h.member("a1", "d1");
    const cached = await h.call("GET", "/v1/accounts/a1/grants", alice);
    expect(cached.status).toBe(200);
    expect(cached.headers.get("cache-control")).toBe("no-store");
  });

  test("the gateway answers 503 on its readiness path while the token issuer cannot be read", async () => {
    const environment = createTestEnv({ OIDC_ISSUER: "https://issuer.test", PORT: "0" });
    const webApp = createWebAppFixture();
    const unreachable = ((): Promise<Response> => Promise.reject(new Error("The issuer is unreachable."))) as unknown as typeof fetch;
    const started = await startGateway(environment.env, {
      clock: { now: () => NOW },
      fetch: unreachable,
      webAppDir: webApp.dir,
      publicOrigin: ORIGIN,
      secondMilliseconds: 20,
    });
    try {
      const gateway = value(started);
      expect((await fetch(`http://127.0.0.1:${gateway.port}/healthz`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${gateway.port}/readyz`)).status).toBe(503);
      await gateway.stop();
    } finally {
      environment.cleanup();
      webApp.cleanup();
    }
  });

  test("the readiness path turns from 503 to 200 when the keys of the token issuer arrive", async () => {
    const clock = { now: () => NOW };
    const issuer = await createTestIssuer(clock);
    const environment = createTestEnv({ OIDC_ISSUER: issuer.url, PORT: "0" });
    const webApp = createWebAppFixture();
    let reachable = false;
    const fetchFn = ((input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      reachable ? fetch(input, init) : Promise.reject(new Error("The issuer is unreachable."))) as unknown as typeof fetch;
    const started = await startGateway(environment.env, {
      clock,
      fetch: fetchFn,
      webAppDir: webApp.dir,
      publicOrigin: ORIGIN,
      secondMilliseconds: 20,
    });
    try {
      const gateway = value(started);
      const status = async (path: string): Promise<number> =>
        (await fetch(`http://127.0.0.1:${gateway.port}${path}`)).status;
      // The gateway is alive, and it accepts no session while it cannot read the metadata of the issuer (GTW-11).
      expect(await status("/healthz")).toBe(200);
      expect(await status("/readyz")).toBe(503);

      // The issuer answers again: the periodic work reads its keys, and the gateway is ready (GTW-9).
      reachable = true;
      await waitFor(async () => (await status("/readyz")) === 200, "the readiness of the gateway");
      expect(await status("/healthz")).toBe(200);

      // A session opens now that the keys of the issuer are known.
      const key = await createMemberKey();
      const token = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
      const registered = await fetch(`http://127.0.0.1:${gateway.port}/v1/devices`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          dpop: await key.proof({ method: "POST", url: `${ORIGIN}/v1/devices`, token }, clock),
          "content-type": "application/json",
        },
        body: JSON.stringify({ device_id: "d1", platform: "webpush", token: subscription("d1"), key_packages: ["kp-d1"] }),
      });
      expect(registered.status).toBe(201);
      await gateway.stop();
    } finally {
      await issuer.close();
      environment.cleanup();
      webApp.cleanup();
    }
  }, 20_000);

  test("a missing setting stops the start and names it", async () => {
    const environment = createTestEnv({ DATA_DIR: undefined });
    try {
      const outcome = await startGateway(environment.env, { clock: { now: () => NOW }, publicOrigin: ORIGIN });
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The start is not a failure.");
      expect(outcome.reason).toBe("invalid");
      expect(outcome.message).toBe("Missing or invalid settings: DATA_DIR.");
    } finally {
      environment.cleanup();
    }
  });

  test("a public origin that is not an https origin stops the start and names it", async () => {
    const environment = createTestEnv({ PUBLIC_ORIGIN: "http://gateway.test" });
    try {
      const outcome = await startGateway(environment.env, { clock: { now: () => NOW } });
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The start is not a failure.");
      expect(outcome.message).toBe("Missing or invalid settings: PUBLIC_ORIGIN.");
    } finally {
      environment.cleanup();
    }

    const webApp = createWebAppFixture();
    try {
      const option = await startGateway(createTestEnv().env, { clock: { now: () => NOW }, publicOrigin: "http://gateway.test" });
      expect(option.ok).toBe(false);
      if (option.kind !== "failure") throw new Error("The start is not a failure.");
      expect(option.message).toBe("The public origin of the gateway must be an https origin.");
    } finally {
      webApp.cleanup();
    }
  });

  test("a member registers a device and opens a live session", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");

    const registered = await h.register(alice);
    expect(registered.status).toBe(201);
    expect(await registered.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });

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

    const live = await h.connect();
    const authenticated = await h.authenticate(live, alice);
    expect(authenticated).toMatchObject({ type: "authenticated", heartbeat_interval: 1, account: "a1", device_id: "d1" });
    expect(typeof authenticated.session_id).toBe("string");

    // The gateway sends a heartbeat frame every interval of the configuration (SES-40). It starts the
    // heartbeat of a session right after the `authenticated` frame: the test moves its clock, once a
    // second, until the first heartbeat frame arrives.
    let beat: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 5 && beat === undefined; attempt += 1) {
      await Bun.sleep(100);
      h.clock.advance(1);
      try {
        beat = await live.next("heartbeat");
      } catch {
        // The heartbeat of the gateway had not started yet when the clock moved.
      }
    }
    expect(beat).toEqual({ type: "heartbeat" });
    live.send({ type: "heartbeat_ack" });
    expect(await live.stillOpen()).toBe(true);

    // The session is open: the table of the frames answers a frame of a member of the group.
    const group = groupId();
    live.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: group });
    expect(await live.next("group_created")).toEqual({ type: "group_created", group_id: group, epoch: 0 });
    live.close();
  }, 20_000);

  test("an authenticate frame without a valid proof of possession closes the session with 4401", async () => {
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

  test("a frame of an unknown type closes the live session with 4400", async () => {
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
    text.send({ type: "publish" });
    expect(await text.next("error")).toMatchObject({ type: "error", code: "bad_request" });
    text.sendText("not a frame");
    expect(await text.closed()).toBe(4400);
  });

  test("a frame that is larger than the limit of a frame closes the session with 4413", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    expect((await h.register(alice)).status).toBe(201);

    const live = await h.connect();
    await h.authenticate(live, alice);
    live.send({ type: "publish", padding: "x".repeat(70 * 1024) });
    expect(await live.closed()).toBe(4413);
  });

  test("a session that sends no authenticate frame is closed with 4408 after five seconds", async () => {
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

  test("a session whose connection token expires is closed with 4401 while it sends nothing", async () => {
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

    h.clock.advance(29);
    expect(await live.stillOpen()).toBe(true);
    h.clock.advance(1);
    expect(await live.closed()).toBe(4401);
  });

  test("a revoked account loses its session and cannot register", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    expect((await h.register(alice)).status).toBe(201);
    const live = await h.connect();
    await h.authenticate(live, alice);

    // A revocation without a valid operator credential is refused (GTW-28).
    const anonymous = await fetch(`${h.base}/v1/accounts/a1/revocation`, { method: "POST" });
    expect(anonymous.status).toBe(401);
    expect(await live.stillOpen()).toBe(true);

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

    // The operator removes the revocation, and the account can register again (GTW-29).
    const removed = await h.operator("DELETE", "/v1/accounts/a1/revocation");
    expect(removed.status).toBe(204);
    expect((await h.register(alice)).status).toBe(200);
  });

  test("two members exchange a message over live sessions", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a2", "d2");
    const { groupId: group, first, second } = await h.conversation(alice, bob);
    // The second member received its welcome and confirmed it.
    expect(await second.next("event")).toMatchObject({ kind: "welcome", number: 2, payload: WELCOME });
    second.send({ type: "receipt", group_id: group, number: 2 });
    expect(await second.next("receipt", 2)).toEqual({ type: "receipt", group_id: group, number: 2 });
    expect(await first.next("event")).toMatchObject({ kind: "commit", number: 1, payload: COMMIT });
    first.send({ type: "receipt", group_id: group, number: 1 });
    expect(await first.next("receipt", 1)).toEqual({ type: "receipt", group_id: group, number: 1 });

    // The recipient grants the sender the conversation.
    const granted = await h.call("PUT", "/v1/accounts/a2/grants/a1", bob);
    expect(granted.status).toBe(200);
    expect(await granted.json()).toEqual({ account: "a2", sender: "a1", state: "granted" });

    // The first member publishes a message of the epoch of the group.
    first.send({
      type: "publish",
      request_id: "request-1",
      epoch: 1,
      group_id: group,
      recipient: "a2",
      channel: "conversation",
      topic: "alerts",
      message: MESSAGE,
    });
    const published = await first.next("published");
    expect(published).toMatchObject({ type: "published", request_id: "request-1", sequence: 1 });
    expect(typeof published.message_id).toBe("string");

    // The second member receives the event of the message and sends its receipt.
    expect(await second.next("event")).toEqual({
      type: "event",
      group_id: group,
      number: 3,
      kind: "message",
      epoch: 1,
      sender: "d1",
      message_id: published.message_id,
      topic: "alerts",
      sequence: 1,
      message: MESSAGE,
      expires_at: NOW + 86_400,
    });
    second.send({ type: "receipt", group_id: group, number: 3 });
    expect(await second.next("receipt", 3)).toEqual({ type: "receipt", group_id: group, number: 3 });
    // The sender is a member of the group and receives the event of its own message.
    expect(await first.next("event", 3)).toMatchObject({ kind: "message", number: 3, sender: "d1" });

    // The receipt took the event out of the queue of the second member: it is not sent again.
    h.clock.advance(31);
    await Bun.sleep(TICK_MS);
    expect(second.count("event", 3)).toBe(1);

    const records = await h.records();
    expect(value(await records.list("pending-event"))).toEqual([`a1/d1/${group}/3`]);
  });

  test("a service publishes over HTTP and the member with an open session receives the event", async () => {
    // A service group carries the messages of every topic: the rule of the policy permits the service and the account on `*`.
    const h = await harness({ PUBLISH_POLICY: JSON.stringify([{ service: "p1", account: "a1", topics: ["*"] }]) });
    const alice = await h.member("a1", "d1");
    expect((await h.register(alice)).status).toBe(201);

    // The device publishes its key package, which binds its signature key to its account.
    const id = "kp-d1";
    const body = {
      id,
      device_id: "d1",
      protocol_version: "mls10",
      cipher_suite: "0x0001",
      leaf: { signature_key: alice.key.jwk.x, credential: alice.token },
    };
    const signature = await alice.key.signBytes(encoder.encode(JSON.stringify(body)));
    expect((await h.call("POST", "/v1/services/p1/key-packages", alice, { ...body, signature })).status).toBe(201);

    const live = await h.connect();
    await h.authenticate(live, alice);

    // The session of a service carries no device: a rule of the publish policy names the service (SES-25, SES-26).
    const serviceKey = await createMemberKey();
    const serviceToken = await h.issuer.token({ sub: "p1", aud: "tukyr", scope: "tukyr", cnf: { jkt: serviceKey.thumbprint } });
    const service: Member = { account: "p1", deviceId: "", key: serviceKey, token: serviceToken };
    const serviceLive = await h.connect();
    const possession = await serviceKey.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token: serviceToken }, h.clock);
    serviceLive.send({ type: "authenticate", token: serviceToken, proof: possession });
    expect(await serviceLive.next("authenticated")).toMatchObject({ type: "authenticated", account: "p1", device_id: null });

    // The service creates its group with the account, takes the key package of the device and adds it.
    const group = groupId();
    serviceLive.send({ type: "create_group", kind: "service", accounts: ["a1"], service: "p1", group_id: group });
    expect(await serviceLive.next("group_created")).toEqual({ type: "group_created", group_id: group, epoch: 0 });
    const taken = await h.call("POST", `/v1/accounts/a1/key-packages/${id}/take`, service, { device_id: "service:p1" });
    expect(taken.status).toBe(200);
    serviceLive.send({
      type: "commit",
      group_id: group,
      epoch: 0,
      sender: "service:p1",
      proposals: [{ kind: "add", leaf: "d1", key_package: id, account: "a1", welcome: WELCOME }],
      payload: COMMIT,
    });
    expect(await serviceLive.next("commit_result")).toEqual({ type: "commit_result", group_id: group, epoch: 1 });
    expect(await live.next("event", 2)).toEqual({
      type: "event",
      group_id: group,
      number: 2,
      kind: "welcome",
      epoch: 1,
      sender: "service:p1",
      payload: WELCOME,
    });

    // The service publishes a message with an HTTP request that carries its connection token and a proof of possession.
    const answer = await h.call("POST", "/v1/messages", service, {
      recipient: "a1",
      channel: "service",
      topic: "alerts",
      message: MESSAGE,
    });
    expect(answer.status).toBe(202);
    const published: unknown = await answer.json();
    expect(published).toMatchObject({ sequence: 1 });
    if (typeof published !== "object" || published === null || !("message_id" in published)) throw new Error("The answer holds no message identifier.");

    // The pending events of the members with an open session are delivered.
    expect(await live.next("event", 3)).toEqual({
      type: "event",
      group_id: group,
      number: 3,
      kind: "message",
      epoch: 1,
      sender: "service:p1",
      message_id: published.message_id,
      topic: "alerts",
      sequence: 1,
      message: MESSAGE,
      expires_at: NOW + 86_400,
    });
    expect(await serviceLive.next("event", 3)).toMatchObject({ kind: "message", sender: "service:p1" });
    // A member that receives the message on its session gets no push notification for it.
    await Bun.sleep(TICK_MS);
    expect(h.pushes).toEqual([]);
  });

  test("a commit adds a member, who receives its welcome over a live session", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a2", "d2");
    const { groupId: group, first, second } = await h.conversation(alice, bob);

    // The new member receives its welcome, and not the commit of the group it joined.
    expect(await second.next("event", 2)).toEqual({
      type: "event",
      group_id: group,
      number: 2,
      kind: "welcome",
      epoch: 1,
      sender: "d1",
      payload: WELCOME,
    });
    // The committer receives the commit.
    expect(await first.next("event", 1)).toEqual({
      type: "event",
      group_id: group,
      number: 1,
      kind: "commit",
      epoch: 1,
      sender: "d1",
      payload: COMMIT,
    });

    const records = await h.records();
    expect(value(await records.list("pending-event"))).toEqual([`a1/d1/${group}/1`, `a2/d2/${group}/2`]);
  });

  test("a member is told the pending changes of its device group over live sessions", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a1", "d2");
    expect((await h.register(alice)).status).toBe(201);

    // `d1` opens a session and creates the device group of the account.
    const first = await h.connect();
    await h.authenticate(first, alice);
    const group = groupId();
    first.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: group });
    expect(await first.next("group_created")).toEqual({ type: "group_created", group_id: group, epoch: 0 });

    // `d2` registers with a key package and publishes it: the session of `d1` receives a `group_sync` frame
    // that names `d2` in its additions (GRP-31, GRP-32).
    expect((await h.register(bob)).status).toBe(201);
    const id = `kp-${bob.deviceId}`;
    const body = {
      id,
      device_id: bob.deviceId,
      protocol_version: "mls10",
      cipher_suite: "0x0001",
      leaf: { signature_key: bob.key.jwk.x, credential: bob.token },
    };
    const signature = await bob.key.signBytes(encoder.encode(JSON.stringify(body)));
    expect((await h.call("POST", "/v1/services/p1/key-packages", bob, { ...body, signature })).status).toBe(201);
    expect(await first.next("group_sync")).toEqual({
      type: "group_sync",
      group_id: group,
      epoch: 0,
      additions: [{ account: "a1", device_id: "d2" }],
      removals: [],
    });

    // `d1` takes the key package of `d2` and adds `d2` with a commit and a welcome.
    const second = await h.connect();
    await h.authenticate(second, bob);
    const taken = await h.call("POST", `/v1/accounts/a1/key-packages/${id}/take`, alice, { device_id: "d1" });
    expect(taken.status).toBe(200);
    first.send({
      type: "commit",
      group_id: group,
      epoch: 0,
      sender: "d1",
      proposals: [{ kind: "add", leaf: "d2", key_package: id, account: "a1", welcome: WELCOME }],
      payload: COMMIT,
    });
    expect(await first.next("commit_result")).toEqual({ type: "commit_result", group_id: group, epoch: 1 });
    // `d2` receives its welcome.
    expect(await second.next("event", 2)).toEqual({
      type: "event",
      group_id: group,
      number: 2,
      kind: "welcome",
      epoch: 1,
      sender: "d1",
      payload: WELCOME,
    });
    // The gateway names the new member in a `group_sync` frame (section 4.7 of the specification of groups).
    const named = { type: "group_sync", group_id: group, epoch: 1, additions: [{ account: "a1", device_id: "d2" }], removals: [] };
    expect(await first.next("group_sync")).toEqual(named);
    expect(await second.next("group_sync")).toEqual(named);

    // `d2` is removed over HTTP: its session ends (SES-30), and the session of `d1` receives a `group_sync`
    // frame that names the leaf of `d2` in its removals (GRP-33).
    expect((await h.call("DELETE", "/v1/devices/d2", bob)).status).toBe(200);
    expect(await second.closed()).toBe(4403);
    expect(await first.next("group_sync")).toEqual({ type: "group_sync", group_id: group, epoch: 1, additions: [], removals: ["d2"] });

    // No frame said nothing: the three frames are the pending member, the new member and the pending removal.
    await Bun.sleep(TICK_MS);
    expect(first.count("group_sync")).toBe(3);
    expect(second.count("group_sync")).toBe(1);
  });

  test("the pending events of a member are delivered when its session opens", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    expect((await h.register(alice)).status).toBe(201);

    // The member creates a device group and publishes a message, and its session ends without a receipt.
    const first = await h.connect();
    await h.authenticate(first, alice);
    const group = groupId();
    first.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: group });
    expect(await first.next("group_created")).toMatchObject({ epoch: 0 });
    first.send({
      type: "publish",
      request_id: "request-1",
      epoch: 0,
      group_id: group,
      recipient: "a1",
      channel: "device",
      topic: "alerts",
      message: MESSAGE,
    });
    expect(await first.next("published")).toMatchObject({ type: "published", request_id: "request-1" });
    expect(await first.next("event", 1)).toMatchObject({ number: 1, kind: "message" });
    first.close();
    expect(await first.closed()).toBe(1000);

    // The next session of the member receives the pending event that waits in the queue.
    const second = await h.connect();
    await h.authenticate(second, alice);
    expect(await second.next("event", 1)).toMatchObject({ type: "event", group_id: group, number: 1, kind: "message", sender: "d1", message: MESSAGE });
    second.close();
  });

  test("a commit that follows a message reaches the member after the receipts of the earlier events", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a2", "d2");
    const { groupId: group, first, second } = await h.conversation(alice, bob);
    expect(await second.next("event", 2)).toMatchObject({ kind: "welcome" });
    second.send({ type: "receipt", group_id: group, number: 2 });
    expect(await first.next("event", 1)).toMatchObject({ kind: "commit" });
    expect(await h.call("PUT", "/v1/accounts/a2/grants/a1", bob)).toMatchObject({ status: 200 });

    // A message, and then a commit that changes nothing but the epoch: the commit is a barrier behind the message.
    first.send({ type: "publish", request_id: "request-1", epoch: 1, group_id: group, recipient: "a2", channel: "conversation", topic: "alerts", message: MESSAGE });
    expect(await first.next("published")).toMatchObject({ sequence: 1 });
    first.send({ type: "commit", group_id: group, epoch: 1, sender: "d1", proposals: [{ kind: "update", leaf: "d1", key_package: null }], payload: COMMIT });
    expect(await first.next("commit_result")).toEqual({ type: "commit_result", group_id: group, epoch: 2 });

    // The commit waits for the receipts of the commit of the addition and of the message.
    expect(await first.next("event", 3)).toMatchObject({ kind: "message" });
    expect(await second.next("event", 3)).toMatchObject({ kind: "message" });
    await Bun.sleep(TICK_MS);
    expect(first.count("event")).toBe(2);
    expect(second.count("event")).toBe(2);
    first.send({ type: "receipt", group_id: group, number: 3 });
    await Bun.sleep(TICK_MS);
    expect(first.count("event")).toBe(2);
    // The receipt of the commit of the addition lets the commit pass: the pending events are delivered after a receipt.
    first.send({ type: "receipt", group_id: group, number: 1 });
    expect(await first.next("event", 4)).toMatchObject({ kind: "commit", epoch: 2, payload: COMMIT });
    expect(second.count("event")).toBe(2);
    second.send({ type: "receipt", group_id: group, number: 3 });
    expect(await second.next("event", 4)).toMatchObject({ kind: "commit", epoch: 2 });
  });

  test("a late receipt is sent again after 30 seconds, an expired event is removed, both by the periodic work", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a2", "d2");
    const { groupId: group, first, second } = await h.conversation(alice, bob);
    expect(await second.next("event", 2)).toMatchObject({ kind: "welcome" });
    second.send({ type: "receipt", group_id: group, number: 2 });
    expect(await first.next("event", 1)).toMatchObject({ kind: "commit" });
    first.send({ type: "receipt", group_id: group, number: 1 });
    expect(await h.call("PUT", "/v1/accounts/a2/grants/a1", bob)).toMatchObject({ status: 200 });

    first.send({
      type: "publish",
      request_id: "request-1",
      epoch: 1,
      group_id: group,
      recipient: "a2",
      channel: "conversation",
      topic: "alerts",
      message: MESSAGE,
      ttl_seconds: 60,
    });
    const published = await first.next("published");
    const event = await second.next("event", 3);
    expect(event).toMatchObject({ kind: "message", number: 3, expires_at: NOW + 60 });
    // The first member confirms its own event, so that only the second member is late.
    expect(await first.next("event", 3)).toEqual(event);
    const records = await h.records();
    first.send({ type: "receipt", group_id: group, number: 3 });
    await waitFor(
      async () => !(await records.read("pending-event", `a1/d1/${group}/3`)).ok,
      "the receipt of the first member",
    );
    // The second member sends no receipt: 29 seconds later the event was not sent again.
    h.clock.advance(29);
    await Bun.sleep(TICK_MS);
    expect(second.count("event", 3)).toBe(1);
    // After 30 seconds the gateway sends the event a second time, with the same number (MSG-36).
    h.clock.advance(2);
    expect(await second.next("event", 3)).toEqual(event);

    // The receipt is late: the push fallback requests a message alert for the device of the member (MSG-47).
    await waitFor(() => h.pushes.length > 0, "the message alert of the late receipt");
    expect(h.pushes).toEqual(["https://push.test/d2"]);
    const alertId = `a2/d2/${String(published.message_id)}`;
    await waitFor(async () => (await records.read("alert-request", alertId)).ok, "the record of the alert request");
    const alert = await records.read("alert-request", alertId);
    expect(alert.ok).toBe(true);
    if (alert.ok) {
      expect(JSON.parse(alert.value)).toMatchObject({ alert: "message", deviceId: "d2", topic: "alerts", result: "sent", status: 201 });
    }

    // The message expires: the periodic work removes its pending events and every copy of the message (GTW-19).
    h.clock.advance(30);
    await waitForNoRecords(records, ["pending-event", "message", "application-message", "group-event"]);
    await waitFor(async () => (value(await records.list("alert-request"))).length === 0, "the removal of the stale alert records");
  });

  test("a push service that never answers does not hold the delivery and the expiry", async () => {
    const pushes: string[] = [];
    // The push service sends no answer: a request ends when the adapter gives it up after the seconds of inactivity.
    const silent = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://push.test/")) return fetch(input, init);
      pushes.push(url);
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("The request was aborted.")));
      });
    }) as typeof fetch;
    const h = await harness({ WEBPUSH_INACTIVITY_SECONDS: "1", PUSH_RETRY_DELAYS_SECONDS: "10" }, { fetch: silent });
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a2", "d2");
    const { groupId: group, first, second } = await h.conversation(alice, bob);
    const records = await h.records();
    second.send({ type: "receipt", group_id: group, number: 2 });
    first.send({ type: "receipt", group_id: group, number: 1 });
    expect(await h.call("PUT", "/v1/accounts/a2/grants/a1", bob)).toMatchObject({ status: 200 });

    // Two messages that live 120 seconds, which the second member does not confirm.
    const messages = ["AAAA", "BBBB"];
    for (const [index, message] of messages.entries()) {
      first.send({
        type: "publish",
        request_id: `request-${index + 1}`,
        epoch: 1,
        group_id: group,
        recipient: "a2",
        channel: "conversation",
        topic: "alerts",
        message,
        ttl_seconds: 120,
      });
      expect(await first.next("published")).toMatchObject({ request_id: `request-${index + 1}`, sequence: index + 1 });
      expect(await first.next("event", index + 3)).toMatchObject({ kind: "message", message });
      expect(await second.next("event", index + 3)).toMatchObject({ kind: "message", message });
      // The first member confirms its own event, so that only the second member is late.
      first.send({ type: "receipt", group_id: group, number: index + 3 });
      await waitFor(
        async () => !(await records.read("pending-event", `a1/d1/${group}/${index + 3}`)).ok,
        "the receipt of the first member",
      );
    }

    // After 30 seconds the events are sent again (MSG-36).
    h.clock.advance(31);
    expect(await second.next("event", 3)).toMatchObject({ kind: "message", message: "AAAA" });
    expect(await second.next("event", 4)).toMatchObject({ kind: "message", message: "BBBB" });

    // The alerts of the late receipts wait for the push service, which never answers: the first attempt
    // ends after one second and the retry waits ten seconds.
    await waitFor(() => pushes.length > 0, "the message alert of the late receipt");
    expect(pushes).toEqual(["https://push.test/d2"]);
    await Bun.sleep(1500);

    // The delivery is not held: 30 seconds later the events are sent a third time.
    h.clock.advance(30);
    expect(await second.next("event", 3)).toMatchObject({ kind: "message", message: "AAAA" });
    expect(await second.next("event", 4)).toMatchObject({ kind: "message", message: "BBBB" });

    // The expiry is not held: the messages expire, and their pending events and their copies are removed.
    h.clock.advance(60);
    await waitForNoRecords(records, ["pending-event", "message", "application-message"]);

    // The stop ends the wait of the retry at once: it does not wait for the push service.
    const before = Date.now();
    await h.gateway.stop();
    expect(Date.now() - before).toBeLessThan(4000);
  }, 20_000);

  test("a removed device loses its session", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    expect((await h.register(alice)).status).toBe(201);
    const live = await h.connect();
    await h.authenticate(live, alice);

    const removed = await h.call("DELETE", "/v1/devices/d1", alice);
    expect(removed.status).toBe(200);
    // The open session of the removed device ends with code 4403 (SES-30).
    expect(await live.closed()).toBe(4403);
    // A device that the account does not hold is unknown to the removal.
    expect((await h.call("DELETE", "/v1/devices/d1", alice)).status).toBe(404);
  });

  test("an operator sets the lifetime of a topic and a grant, and the account reads them", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");

    const topic = await h.operator("PUT", "/v1/accounts/a1/topics/alerts", JSON.stringify({ ttl_seconds: 3600 }));
    expect(topic.status).toBe(200);
    expect(await topic.json()).toEqual({ account: "a1", topic: "alerts", ttl_seconds: 3600 });
    const read = await h.call("GET", "/v1/accounts/a1/topics/alerts", alice);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ account: "a1", topic: "alerts", ttl_seconds: 3600 });

    const grant = await h.operator("PUT", "/v1/accounts/a1/grants/p1", "", "nonce-of-the-test");
    expect(grant.status).toBe(200);
    const grants = await h.call("GET", "/v1/accounts/a1/grants", alice);
    expect(grants.status).toBe(200);
    expect(await grants.json()).toEqual({ account: "a1", grants: [{ sender: "p1", state: "granted" }] });

    // The routes of the grants and of the topics share one set of nonces: a nonce is used once (GTW-32).
    const replay = await h.operator("PUT", "/v1/accounts/a1/topics/alerts", JSON.stringify({ ttl_seconds: 60 }), "nonce-of-the-test");
    expect(replay.status).toBe(401);
    // A request without a credential reads nothing.
    expect((await fetch(`${h.base}/v1/accounts/a1/grants`)).status).toBe(401);
  });

  test("the limits of a session close it with 4429", async () => {
    const h = await harness({ SESSION_MAX_SESSIONS_PER_ACCOUNT: "1", SESSION_FRAMES_PER_MINUTE: "2" });
    const alice = await h.member("a1", "d1");
    expect((await h.register(alice)).status).toBe(201);

    // The account has one open session: a second session is closed with code 4429 (SES-33).
    const first = await h.connect();
    await h.authenticate(first, alice);
    const second = await h.connect();
    const proof = await alice.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token: alice.token }, h.clock);
    second.send({ type: "authenticate", token: alice.token, proof, device_id: "d1" });
    expect(await second.closed()).toBe(4429);

    // A receipt and a heartbeat acknowledgement are not counted: the third counted frame closes the session (SES-37, SES-38).
    first.send({ type: "heartbeat_ack" });
    first.send({ type: "receipt", group_id: groupId(), number: 1 });
    first.send({ type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: groupId() });
    expect(await first.next("group_created")).toMatchObject({ epoch: 0 });
    const commit = { type: "commit", group_id: groupId(), epoch: 0, sender: "d1", proposals: [], payload: COMMIT };
    first.send(commit);
    expect(await first.next("error")).toMatchObject({ type: "error", code: "not_found" });
    first.send(commit);
    expect(await first.closed()).toBe(4429);
  });

  test("one gateway with several changed limits sees each of them act", async () => {
    const h = await harness({
      HTTP_BODY_LIMIT_BYTES: "1024",
      SESSION_FRAMES_PER_MINUTE: "6",
      MAX_EVENTS_IN_FLIGHT: "1",
      MAX_APPLICATION_MESSAGE_CHARS: "8",
      PUBLISH_REQUESTS_PER_MINUTE: "3",
    });
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a2", "d2");

    // The body of a request is at most 1024 bytes (GTW-35).
    const large = await h.call("POST", "/v1/devices", alice, {
      device_id: "d1",
      platform: "webpush",
      token: subscription("d1"),
      key_packages: ["x".repeat(1100)],
    });
    expect(large.status).toBe(413);

    const { groupId: group, first, second } = await h.conversation(alice, bob);
    expect(await second.next("event", 2)).toMatchObject({ kind: "welcome" });
    second.send({ type: "receipt", group_id: group, number: 2 });
    expect(await first.next("event", 1)).toMatchObject({ kind: "commit" });
    first.send({ type: "receipt", group_id: group, number: 1 });
    expect(await h.call("PUT", "/v1/accounts/a2/grants/a1", bob)).toMatchObject({ status: 200 });
    const publish = (requestId: string, message: string): void => {
      first.send({
        type: "publish",
        request_id: requestId,
        epoch: 1,
        group_id: group,
        recipient: "a2",
        channel: "conversation",
        topic: "alerts",
        message,
      });
    };

    // An application message of more than 8 characters is refused (Groups 4.5).
    publish("request-1", "AAAAAAAAAAAA");
    expect(await first.next("error")).toEqual({ type: "error", request_id: "request-1", code: "too_large", status: 413 });

    // A message of 4 characters is accepted, and both members receive its event.
    publish("request-2", "AAAA");
    expect(await first.next("published")).toMatchObject({ request_id: "request-2", sequence: 1 });
    expect(await first.next("event", 3)).toMatchObject({ kind: "message", message: "AAAA" });
    expect(await second.next("event", 3)).toMatchObject({ kind: "message", message: "AAAA" });

    // One event without a receipt is in flight on a session: the next event stays in the queue (MSG-33).
    publish("request-3", "BBBB");
    expect(await first.next("published")).toMatchObject({ request_id: "request-3", sequence: 2 });
    await Bun.sleep(TICK_MS);
    expect(first.count("event", 4)).toBe(0);
    expect(second.count("event", 4)).toBe(0);
    // The receipt of the first member frees a place for the second event on its session only.
    first.send({ type: "receipt", group_id: group, number: 3 });
    expect(await first.next("event", 4)).toMatchObject({ kind: "message", message: "BBBB" });
    await Bun.sleep(TICK_MS);
    expect(second.count("event", 4)).toBe(0);

    // The sender sent 3 publish requests in the minute: the fourth is refused (MSG-39, MSG-43).
    publish("request-4", "CCCC");
    expect(await first.next("error")).toEqual({ type: "error", request_id: "request-4", code: "rate_limited", status: 429 });

    // The session sent 6 counted frames in the minute: the seventh closes it (SES-37).
    first.send({ type: "commit", group_id: group, epoch: 1, sender: "d1", proposals: [], payload: COMMIT });
    expect(await first.closed()).toBe(4429);
  });

  test("Web Push without its keys fails the start when the operator named it, and warns when it is only the default", async () => {
    const withoutKeys = { VAPID_SUBJECT: undefined, VAPID_PUBLIC_KEY: undefined, VAPID_PRIVATE_KEY_FILE: undefined };
    const environment = createTestEnv({ ...withoutKeys, PUSH_ADAPTERS: "webpush" });
    try {
      const outcome = await startGateway(environment.env, { clock: { now: () => NOW }, publicOrigin: ORIGIN });
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The start is not a failure.");
      expect(outcome.reason).toBe("invalid");
      expect(outcome.message).toBe("Missing or invalid settings: VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY_FILE.");
    } finally {
      environment.cleanup();
    }

    // The default list of the adapters names Web Push as well: the gateway starts, and one line says that push is off.
    const h = await harness(withoutKeys);
    expect((await fetch(`${h.base}/healthz`)).status).toBe(200);
    await h.stop();
    const warnings = h.logs.map((line): Record<string, unknown> => JSON.parse(line)).filter((line) => line.event === "push_disabled");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ level: "warn", platform: "webpush" });
  });

  test("a token that lives longer than 24 days still closes its session when it expires", async () => {
    const month = 30 * 86_400;
    // The gateway accepts a token whose lifetime is at most TOKEN_MAX_LIFETIME_SECONDS.
    const h = await harness({ TOKEN_MAX_LIFETIME_SECONDS: String(month) });
    const alice = await h.member("a1", "d1");
    expect((await h.register(alice)).status).toBe(201);
    const token = await h.issuer.token({
      sub: "a1",
      aud: "tukyr",
      scope: "tukyr",
      cnf: { jkt: alice.key.thumbprint },
      exp: NOW + month,
    });

    const live = await h.connect();
    const proof = await alice.key.proof({ method: "GET", url: `${ORIGIN}/v1/connect`, token }, h.clock);
    live.send({ type: "authenticate", token, proof, device_id: "d1" });
    expect(await live.next("authenticated")).toMatchObject({ type: "authenticated", account: "a1" });

    h.clock.advance(month - 1);
    expect(await live.stillOpen()).toBe(true);
    h.clock.advance(1);
    expect(await live.closed()).toBe(4401);
  });

  test("stop closes the live sessions with 1012", async () => {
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

  test("the public origin decides what the web app and the proofs of possession see", async () => {
    // Without a public origin the modules see the `http` address of the server: the web app answers 400
    // and a proof of possession for the `https` origin is not a proof for the request.
    const plain = await harness({}, { publicOrigin: undefined });
    const alice = await plain.member("a1", "d1");
    const page = await fetch(`${plain.base}/`);
    expect(page.status).toBe(400);
    expect(await page.json()).toMatchObject({ title: "Not encrypted" });
    expect((await fetch(`${plain.base}/manifest.json`)).status).toBe(400);
    expect((await plain.register(alice)).status).toBe(401);
    // The session is refused as well: it is not on an encrypted connection (SES-1).
    const upgrade = await fetch(`${plain.base}/v1/connect`, {
      headers: { upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    expect(upgrade.status).toBe(400);

    // The setting PUBLIC_ORIGIN tells the gateway the origin at which it is reached.
    const proxied = await harness({ PUBLIC_ORIGIN: ORIGIN }, { publicOrigin: undefined });
    const bob = await proxied.member("a1", "d1");
    const hint = await fetch(`${proxied.base}/`);
    expect(hint.status).toBe(200);
    expect(hint.headers.get("content-type")).toBe("text/html");
    expect(hint.headers.get("x-tukyr-page-hint")).toBe('{"signedIn":false,"failed":false}');
    const files: [string, string][] = [
      ["/manifest.json", "application/manifest+json"],
      ["/sw.js", "text/javascript"],
      ["/app.js", "text/javascript"],
      ["/icons/icon-192.png", "image/png"],
      ["/icons/icon-512.png", "image/png"],
      ["/vapid-public-key.json", "application/json"],
    ];
    for (const [path, contentType] of files) {
      const file = await fetch(`${proxied.base}${path}`);
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe(contentType);
    }
    expect(await (await fetch(`${proxied.base}/vapid-public-key.json`)).json()).toEqual({ public_key: TEST_VAPID_PUBLIC_KEY });
    expect((await proxied.register(bob)).status).toBe(201);
    const live = await proxied.connect();
    expect(await proxied.authenticate(live, bob)).toMatchObject({ type: "authenticated", account: "a1" });
    live.close();
  });

  test("the sign-in of the web app and the registration of a notifier work over the gateway", async () => {
    const h = await harness();

    // The sign-in is not configured for a callback of the test environment: the redirect of the login is
    // answered, and the callback of an unknown state is refused.
    const login = await fetch(`${h.base}/auth/login`, { redirect: "manual" });
    expect(login.status).toBe(302);
    const location = login.headers.get("location");
    expect(location).not.toBeNull();
    if (location !== null) {
      const url = new URL(location);
      expect(url.origin).toBe("https://issuer.test");
      expect(url.searchParams.get("client_id")).toBe("tukyr-gateway");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    }
    const callback = await fetch(`${h.base}/auth/callback?state=unknown&code=abc`, { redirect: "manual" });
    expect(callback.status).toBe(400);
    const logout = await fetch(`${h.base}/auth/logout`, { method: "POST", redirect: "manual" });
    expect(logout.status).toBe(303);
    expect(logout.headers.get("set-cookie")).toContain("__Host-session=;");

    // A registration of the web app without a sign-in session is refused (WEB-18).
    const anonymous = await fetch(`${h.base}/v1/webapp/registration`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ device_id: "n1", platform: "webpush", token: JSON.parse(subscription("n1")) }),
    });
    expect(anonymous.status).toBe(401);
  });

  test("the entry point starts, answers its health paths, logs without the configuration and stops on SIGTERM", async () => {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 204 }) });
    const port = probe.port;
    await probe.stop(true);
    const issuer = await createTestIssuer({ now: () => Math.floor(Date.now() / 1000) });
    const environment = createTestEnv({ OIDC_ISSUER: issuer.url, PORT: String(port) });
    const main = join(import.meta.dir, "..", "src", "main.ts");
    const child = Bun.spawn(["bun", "run", main], {
      env: { ...process.env, ...environment.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const healthy = async (path: string): Promise<boolean> => {
        try {
          return (await fetch(`http://127.0.0.1:${port}${path}`)).status === 200;
        } catch {
          return false;
        }
      };
      await waitFor(() => healthy("/healthz"), "the health path of the entry point");
      expect(await healthy("/readyz")).toBe(true);

      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      const output = await new Response(child.stdout).text();
      const lines = output.trim().split("\n").map((line): Record<string, unknown> => JSON.parse(line));
      expect(lines.map((line) => line.event)).toEqual(["gateway_started", "gateway_stopping", "gateway_stopped"]);
      expect(lines[0]).toMatchObject({ port, level: "info", time: expect.any(Number) });
      expect(lines[1]).toMatchObject({ signal: "SIGTERM" });
      const text = output + (await new Response(child.stderr).text());
      for (const secret of [TEST_DATA_KEY, TEST_VAPID_PRIVATE_KEY, "test-oidc-client-secret", environment.env.PUBLISH_POLICY]) {
        expect(text).not.toContain(secret);
      }
      for (const name of ["dataKey", "oidcClientSecret", "vapidPrivateKey", "publishPolicy", "operatorKeys"]) {
        expect(text).not.toContain(name);
      }
    } finally {
      child.kill();
      await issuer.close();
      environment.cleanup();
    }
  }, 20_000);

  test("the entry point stops with the exit code 1 and names a missing setting", async () => {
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

  test("no line of the log holds a secret or the configuration", async () => {
    const h = await harness();
    const alice = await h.member("a1", "d1");
    const bob = await h.member("a2", "d2");
    const { first, second } = await h.conversation(alice, bob);
    second.close();
    first.close();
    await h.stop();

    const lines = h.logs;
    const text = lines.join("\n");
    for (const secret of [TEST_DATA_KEY, TEST_VAPID_PRIVATE_KEY, "test-oidc-client-secret", alice.token, subscription("d1"), MESSAGE, WELCOME, COMMIT]) {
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
});

describe("the settings of the gateway", () => {
  /** The failure of `loadConfig` for an environment, which the test cleans up after its use. */
  function load(overrides: Record<string, string | undefined>): Outcome<Config> {
    const environment = createTestEnv(overrides);
    try {
      return loadConfig(environment.env);
    } finally {
      environment.cleanup();
    }
  }

  /** The name of each setting that the configuration of an environment names as missing or not valid. */
  function invalid(overrides: Record<string, string | undefined>): string {
    const outcome = load(overrides);
    if (outcome.kind !== "failure") throw new Error("The configuration is not a failure.");
    return outcome.message;
  }

  test("a value that becomes a timer is at most 2147483 seconds", () => {
    for (const setting of ["AUTHENTICATE_TIMEOUT_SECONDS", "WEBPUSH_INACTIVITY_SECONDS", "PUSH_RETRY_DELAYS_SECONDS"]) {
      expect(load({ [setting]: "2147483" }).ok).toBe(true);
      expect(invalid({ [setting]: "2147484" })).toBe(`Missing or invalid settings: ${setting}.`);
    }
    // A setting whose value is no timer may be larger.
    expect(load({ MESSAGE_MAX_TTL_SECONDS: "2147484" }).ok).toBe(true);
  });

  test("the timeout of the heartbeat is larger than its interval", () => {
    expect(load({ HEARTBEAT_INTERVAL_SECONDS: "10", HEARTBEAT_TIMEOUT_SECONDS: "11" }).ok).toBe(true);
    expect(invalid({ HEARTBEAT_TIMEOUT_SECONDS: "30" })).toBe("Missing or invalid settings: HEARTBEAT_TIMEOUT_SECONDS.");
    expect(invalid({ HEARTBEAT_INTERVAL_SECONDS: "45" })).toBe("Missing or invalid settings: HEARTBEAT_TIMEOUT_SECONDS.");
    expect(invalid({ HEARTBEAT_INTERVAL_SECONDS: "10", HEARTBEAT_TIMEOUT_SECONDS: "10" })).toBe(
      "Missing or invalid settings: HEARTBEAT_TIMEOUT_SECONDS.",
    );
  });

  test("the lifetime of a message is not above the largest lifetime of a topic", () => {
    expect(load({ MESSAGE_MAX_TTL_SECONDS: "3600", MESSAGE_DEFAULT_TTL_SECONDS: "3600" }).ok).toBe(true);
    expect(invalid({ MESSAGE_DEFAULT_TTL_SECONDS: "604801" })).toBe("Missing or invalid settings: MESSAGE_DEFAULT_TTL_SECONDS.");
    expect(invalid({ MESSAGE_MAX_TTL_SECONDS: "86399" })).toBe("Missing or invalid settings: MESSAGE_DEFAULT_TTL_SECONDS.");
  });
});
