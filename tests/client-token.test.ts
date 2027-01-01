/**
 * The connection tokens and the registration of a device, end to end over real sockets.
 *
 * Every test starts the gateway with `startGateway` on a port of the loopback
 * interface with a temporary data directory. The listed issuer of the exchange
 * is the issuer that imitates authentik, `tests/fixtures/authentik.ts`, and
 * the clock is a clock that the test moves.
 *
 * The server of Bun reports an `http` address for the gateway of the tests,
 * and the modules demand an `https` address. The tests tell the gateway its
 * public origin, `https://gateway.test`, and the library sends its requests to
 * that origin: the test replaces `fetch` with a function that sends a request
 * for the public origin to the loopback address, as a proxy that ends TLS
 * does, and it counts the requests of the exchange.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import type { Clock } from "../src/clock.ts";
import { loadIdentity, type Identity } from "../src/client/identity.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import {
  closeConnectionTokens,
  ensureDevice,
  openConnectionTokens,
  type ConnectionTokens,
  type PushDestination,
  type TokenSource,
} from "../src/client/token.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, unknown, type Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceRecord } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { createAuthentikIssuer, type AuthentikIssuer, type AuthentikPair } from "./fixtures/authentik.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY } from "./fixtures/env.ts";
import { createTestIssuer } from "./fixtures/issuer.ts";
import { createWebAppFixture } from "./fixtures/webapp-files.ts";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The seconds for which a token pair of the issuer that imitates authentik is valid. */
const PAIR_SECONDS = 300;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** A clock whose time a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** A storage in the memory of the test, whose raw bytes a test reads. */
interface MemoryStore extends ClientStore {
  text(): string;
}

/** A client of a test: its identity and the storage that holds it. */
interface Client {
  identity: Identity;
  store: MemoryStore;
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Harness {
  clock: ManualClock;
  authentik: AuthentikIssuer;
  gateway: GatewayHandle;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The number of requests that the library sent to the token exchange. */
  exchanges(): number;
  /** The record of a device in the data directory of the gateway, or `null` when the gateway holds none. */
  device(account: string, deviceId: string): Promise<DeviceRecord | null>;
  /** A client whose identity is in a storage of the memory of the test. */
  client(account: string, deviceId: string): Promise<Client>;
  /** A token source of an account: every call gives a new pair, as a token endpoint does. */
  source(account: string, keys: CryptoKeyPair): TokenSource;
  /** A request with the connection token of `tokens` and a new proof of possession for the public origin. */
  call(method: string, path: string, tokens: ConnectionTokens): Promise<Response>;
  stop(): Promise<void>;
}

const running: Harness[] = [];

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`The outcome is not a success: ${JSON.stringify(outcome)}`);
  return outcome.value;
}

/** A storage in the memory of the test. */
function memoryStore(): MemoryStore {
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
    text(): string {
      return [...values.values()].map((raw) => Buffer.from(raw).toString("latin1")).join("\n");
    },
  };
}

/** A storage key for AES-256-GCM, which the test generates. */
async function storageKey(): Promise<CryptoKey> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  return key;
}

/**
 * A key that an issuer binds to a token pair: an EC key of the curve P-256,
 * whose public members are the members of the `cnf` claim of the ID token.
 */
async function boundKeys(): Promise<{ keys: CryptoKeyPair; jwk: Record<string, string> }> {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const { x, y } = exported;
  if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the test has no coordinates.");
  return { keys, jwk: { crv: "P-256", kty: "EC", x, y } };
}

/** The web push subscription of a device of the tests: an endpoint of the host `push.test` of the allowlist. */
function subscription(deviceId: string): string {
  return JSON.stringify({
    endpoint: `https://push.test/${deviceId}`,
    keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
  });
}

/** Waits for a condition of a test, and gives up after the milliseconds that a request may take. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`The test waited 5000 ms for ${what}.`);
    await Bun.sleep(5);
  }
}

/**
 * Replaces `fetch` until the function that is given back is called: a request for `path` is held until its
 * signal ends it, and `held` tells how many requests for the path were held.
 */
function holdRequests(path: string): { held: () => number; restore(): void } {
  const real = globalThis.fetch;
  let held = 0;
  const wrapper = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== path) return real(input, init);
    held += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("The request of the test is ended.")));
    });
  }) as typeof fetch;
  globalThis.fetch = wrapper;
  return {
    held: () => held,
    restore(): void {
      globalThis.fetch = real;
    },
  };
}

/** Starts a gateway for a test. */
async function harness(
  overrides: Record<string, string | undefined> = {},
  unreachable: string | null = null,
): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const issuer = await createTestIssuer(clock);
  const authentik = await createAuthentikIssuer(clock);
  const environment = createTestEnv({
    PORT: "0",
    OIDC_ISSUER: issuer.url,
    OIDC_ALGORITHMS: "ES256,RS256",
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["JWT"] }]),
    // A test that makes several exchange requests of one account must not meet the limit of ten.
    TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1000",
    HEARTBEAT_INTERVAL_SECONDS: "1",
    // A test that moves its clock must not lose a session that answers no heartbeat.
    HEARTBEAT_TIMEOUT_SECONDS: "86400",
    ...overrides,
  });
  const webApp = createWebAppFixture();
  const logged = spyOn(console, "log").mockImplementation(() => undefined);
  const testFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://push.test/")) return Promise.resolve(new Response(null, { status: 201 }));
    if (unreachable !== null && url.startsWith(unreachable)) return Promise.reject(new Error("The issuer is unreachable."));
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
  if (!started.ok) {
    logged.mockRestore();
    await issuer.close();
    await authentik.close();
    environment.cleanup();
    webApp.cleanup();
    throw new Error("The gateway of the test does not start.");
  }
  const gateway = started.value;
  const base = `http://127.0.0.1:${gateway.port}`;

  // The library sends its requests to the public origin, and this function sends them to the loopback address.
  const real = fetch;
  let exchanges = 0;
  const proxied = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${ORIGIN}/v1/token`) exchanges += 1;
    if (!url.startsWith(`${ORIGIN}/`)) return real(input, init);
    const target = `${base}${url.slice(ORIGIN.length)}`;
    return input instanceof Request ? real(new Request(target, input)) : real(target, init);
  }) as typeof fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(proxied);

  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const directory = environment.env.DATA_DIR;
  if (directory === undefined) throw new Error("The test environment has no data directory.");

  let stopped: Promise<void> | null = null;
  const built: Harness = {
    clock,
    authentik,
    gateway,
    base,
    exchanges: () => exchanges,

    async device(account: string, deviceId: string): Promise<DeviceRecord | null> {
      const devices = value(await openDeviceStore(value(await openRecordStore(directory, dataKey)), dataKey));
      const record = await devices.read(`${account}/${deviceId}`);
      return record.ok ? record.value : null;
    },

    async client(account: string, deviceId: string): Promise<Client> {
      const store = memoryStore();
      const identity = value(await loadIdentity(openSealedStore(store, await storageKey()), account, deviceId));
      return { identity, store };
    },

    source(account: string, keys: CryptoKeyPair): TokenSource {
      return {
        origin: ORIGIN,
        async pair() {
          const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
          const { x, y } = exported;
          if (typeof x !== "string" || typeof y !== "string") throw new Error("The key of the test has no coordinates.");
          const pair: AuthentikPair = await authentik.pair(account, { crv: "P-256", kty: "EC", x, y }, "code");
          return { ...pair, boundKeys: keys };
        },
      };
    },

    async call(method: string, path: string, tokens: ConnectionTokens): Promise<Response> {
      const current = value(await tokens.current());
      const url = `${ORIGIN}${path}`;
      return real(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${current.token}`, dpop: await tokens.proof(method, url, current.token) },
      });
    },

    stop(): Promise<void> {
      stopped ??= (async () => {
        await gateway.stop();
        spy.mockRestore();
        logged.mockRestore();
        await issuer.close();
        await authentik.close();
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

test("LIB-5: a token pair gives a connection token", async () => {
  const h = await harness();
  const { identity, store } = await h.client("a1", "d1");
  const keys = await boundKeys();
  const source = h.source("a1", keys.keys);
  const tokens = openConnectionTokens(source, identity, h.clock);

  // The registration of the device needs one exchange, the connection token another one.
  expect(value(await ensureDevice(source, identity, null, h.clock))).toBeUndefined();
  expect(h.exchanges()).toBe(1);

  // Two calls at one moment share one exchange.
  const [first, same] = await Promise.all([tokens.current(), tokens.current()]);
  if (!first.ok || !same.ok) throw new Error("The exchange did not succeed.");
  expect(first.value.expiresAt).toBe(NOW + PAIR_SECONDS);
  expect(same.value).toEqual(first.value);
  expect(h.exchanges()).toBe(2);

  // A second call in the lifetime of the token sends no request.
  const second = value(await tokens.current());
  expect(second).toEqual(first.value);
  expect(h.exchanges()).toBe(2);

  // The gateway accepts the token at a route, with a proof of possession for the request.
  const grants = await h.call("GET", "/v1/accounts/a1/grants", tokens);
  expect(grants.status).toBe(200);
  expect(await grants.json()).toEqual({ account: "a1", grants: [] });

  // Every request gets a new proof: a proof that was used is refused the second time.
  const url = `${ORIGIN}/v1/accounts/a1/grants`;
  const headers = { authorization: `Bearer ${first.value.token}`, dpop: await tokens.proof("GET", url, first.value.token) };
  expect((await fetch(`${h.base}/v1/accounts/a1/grants`, { headers })).status).toBe(200);
  expect((await fetch(`${h.base}/v1/accounts/a1/grants`, { headers })).status).toBe(401);

  // The token is in no storage.
  expect(store.text()).not.toContain(first.value.token);

  // A call in the last 60 seconds of the lifetime of the token exchanges a new one.
  h.clock.advance(PAIR_SECONDS - 60);
  const renewed = value(await tokens.current());
  expect(renewed.token).not.toBe(first.value.token);
  expect(renewed.expiresAt).toBe(NOW + PAIR_SECONDS - 60 + PAIR_SECONDS);
  expect(h.exchanges()).toBe(3);
  expect((await h.call("GET", "/v1/accounts/a1/grants", tokens)).status).toBe(200);
});

test("LIB-6: a new device registers itself", async () => {
  const h = await harness();
  const { identity } = await h.client("a1", "d1");
  const keys = await boundKeys();
  const source = h.source("a1", keys.keys);
  const tokens = openConnectionTokens(source, identity, h.clock);

  // The device is new: the gateway holds no device `d1` for `a1`, and it refuses a connection token for it.
  expect(await h.device("a1", "d1")).toBeNull();
  const before = await tokens.current();
  expect(before.ok).toBe(false);
  if (before.kind !== "failure") throw new Error("The result is not a failure.");
  expect(before.reason).toBe("refused");

  expect(value(await ensureDevice(source, identity, null, h.clock))).toBeUndefined();
  const record = await h.device("a1", "d1");
  expect(record).toMatchObject({ account: "a1", deviceId: "d1", platform: "none", kind: "client", token: null });
  // The registration names one key package, which makes the device a client device.
  expect(record?.keyPackages).toHaveLength(1);
  expect(record?.keyPackages[0]).not.toBe("");

  // `current` then gives a token, which the gateway accepts at a route.
  const current = value(await tokens.current());
  expect(current.expiresAt).toBe(NOW + PAIR_SECONDS);
  expect((await h.call("GET", "/v1/accounts/a1/grants", tokens)).status).toBe(200);

  // A second call registers the device again: the gateway holds one device `d1` for `a1`.
  expect(value(await ensureDevice(source, identity, null, h.clock))).toBeUndefined();
  expect(await h.device("a1", "d1")).toMatchObject({ account: "a1", deviceId: "d1", kind: "client" });
});

test("LIB-35: the push destination decides the platform", async () => {
  const h = await harness();
  const first = await h.client("a1", "d1");
  const second = await h.client("a2", "d2");
  const keys = await boundKeys();
  const push: PushDestination = { platform: "webpush", token: subscription("d1") };

  expect(value(await ensureDevice(h.source("a1", keys.keys), first.identity, push, h.clock))).toBeUndefined();
  expect(value(await ensureDevice(h.source("a2", keys.keys), second.identity, null, h.clock))).toBeUndefined();

  // The device with a web push subscription has the platform `webpush` and the token of its subscription.
  expect(await h.device("a1", "d1")).toMatchObject({
    account: "a1",
    deviceId: "d1",
    platform: "webpush",
    kind: "client",
    token: subscription("d1"),
  });
  // The device without a push destination has the platform `none` and no token. Both are client devices.
  expect(await h.device("a2", "d2")).toMatchObject({
    account: "a2",
    deviceId: "d2",
    platform: "none",
    kind: "client",
    token: null,
  });

  // Both devices get a connection token and may open a session, whatever their platform.
  for (const [client, account] of [
    [first, "a1"],
    [second, "a2"],
  ] as const) {
    const tokens = openConnectionTokens(h.source(account, keys.keys), client.identity, h.clock);
    expect((await h.call("GET", `/v1/accounts/${account}/grants`, tokens)).status).toBe(200);
  }
});

test("LIB-5: a refused token pair is a failure", async () => {
  const h = await harness();
  const { identity } = await h.client("a1", "d1");
  const keys = await boundKeys();

  // The ID token is not the pair of the access token: the gateway answers 401.
  const unpaired: TokenSource = {
    origin: ORIGIN,
    async pair() {
      const pair = await h.authentik.pair("a1", keys.jwk, "code", { id: { claims: { jti: "another-identifier" } } });
      return { ...pair, boundKeys: keys.keys };
    },
  };
  const refused = await openConnectionTokens(unpaired, identity, h.clock).current();
  expect(refused).toEqual({ kind: "failure", ok: false, reason: "refused", message: "The gateway refused the token pair." });

  // A connection that is closed at once gives the kind `unknown`. The port stays taken while the listener is
  // open: a closed port could be taken by another process that starts a server beside this run.
  const probe = Bun.listen({
    port: 0,
    hostname: "127.0.0.1",
    socket: {
      data() {},
      open(socket) {
        socket.end();
      },
    },
  });
  const closed: TokenSource = {
    origin: `http://127.0.0.1:${probe.port}`,
    async pair() {
      const pair = await h.authentik.pair("a1", keys.jwk, "code");
      return { ...pair, boundKeys: keys.keys };
    },
  };
  const unknown = await openConnectionTokens(closed, identity, h.clock).current();
  expect(unknown).toEqual({ kind: "unknown", ok: false, cause: "The gateway did not answer the token request." });
  probe.stop(true);

  // No message of a failure holds a token of the pair.
  const pair = await h.authentik.pair("a1", keys.jwk, "code");
  for (const outcome of [refused, unknown]) {
    const text = JSON.stringify(outcome);
    expect(text).not.toContain(pair.accessToken);
    expect(text).not.toContain(pair.idToken);
  }
  await h.stop();

  // The second exchange request of an account in a minute is answered with 429.
  const limited = await harness({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1" });
  const client = await limited.client("a1", "d1");
  const limitedSource = limited.source("a1", keys.keys);
  expect(value(await ensureDevice(limitedSource, client.identity, null, limited.clock))).toBeUndefined();
  const rateLimited = await openConnectionTokens(limitedSource, client.identity, limited.clock).current();
  expect(rateLimited).toEqual({
    kind: "failure",
    ok: false,
    reason: "rate_limited",
    message: "The gateway limits the token exchange.",
  });
  await limited.stop();

  // A gateway whose listed issuer cannot be read answers 503, which is a status of 500 or more.
  const issuer = "https://issuer.unreadable.test";
  const unreadable = await harness(
    { TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer, audience: "tukyr", token_types: ["JWT"] }]) },
    issuer,
  );
  const other = await unreadable.client("a1", "d1");
  const source: TokenSource = {
    origin: ORIGIN,
    async pair() {
      const changes = { access: { claims: { iss: issuer } }, id: { claims: { iss: issuer } } };
      const pair = await unreadable.authentik.pair("a1", keys.jwk, "code", changes);
      return { ...pair, boundKeys: keys.keys };
    },
  };
  const unavailable = await openConnectionTokens(source, other.identity, unreadable.clock).current();
  expect(unavailable).toEqual({ kind: "unknown", ok: false, cause: "The gateway did not answer the token request." });
});

test("M5-S2-T09: closed tokens end their exchange, and a signal ends the registration", async () => {
  const h = await harness();
  const { identity } = await h.client("a1", "d1");
  const keys = await boundKeys();
  const source = h.source("a1", keys.keys);
  const tokens = openConnectionTokens(source, identity, h.clock);

  // The exchange of the connection token is under way when the tokens are closed.
  const held = holdRequests(`${ORIGIN}/v1/token`);
  try {
    const current = tokens.current();
    await until(() => held.held() === 1, "the exchange of the connection token");
    closeConnectionTokens(tokens);
    expect(await current).toEqual(unknown("The gateway did not answer the token request."));

    // A later call sends no request, and a second close does nothing.
    closeConnectionTokens(tokens);
    expect(await tokens.current()).toEqual(unknown("The connection tokens are closed."));
    expect(held.held()).toBe(1);
  } finally {
    held.restore();
  }

  // The registration of the device is under way when its signal ends it.
  const registration = holdRequests(`${ORIGIN}/v1/devices`);
  try {
    const ending = new AbortController();
    const registering = ensureDevice(source, identity, null, h.clock, ending.signal);
    await until(() => registration.held() === 1, "the registration of the device");
    ending.abort();
    expect(await registering).toEqual(unknown("The gateway did not answer the token request."));

    // A signal that ended already sends no request.
    const ended = new AbortController();
    ended.abort();
    expect(await ensureDevice(source, identity, null, h.clock, ended.signal)).toEqual(unknown("The gateway did not answer the token request."));
    expect(registration.held()).toBe(1);
  } finally {
    registration.restore();
  }

  // Tokens of another implementation are left as they are.
  const other: ConnectionTokens = { current: () => Promise.resolve(success({ token: "t", expiresAt: NOW })), proof: () => Promise.resolve("p") };
  expect(() => closeConnectionTokens(other)).not.toThrow();
});
