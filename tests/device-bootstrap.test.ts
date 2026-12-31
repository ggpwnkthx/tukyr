/**
 * The first registration of a device, end to end over real sockets.
 *
 * Every test starts the gateway with `startGateway` on a port of the loopback
 * interface. The listed issuer of the exchange is the issuer that imitates
 * authentik, `tests/fixtures/authentik.ts`, and the token issuer of the
 * gateway is the test issuer of `tests/fixtures/issuer.ts`, whose connection
 * tokens register the devices that the tests need. The clock is a clock that
 * the test moves, and the gateway is told its public origin,
 * `https://gateway.test`, as a gateway behind a proxy that ends TLS is.
 *
 * A test reads a refusal as its status and its title, and it checks that no
 * log line holds a token, a proof, a key thumbprint or a subject.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { IssuerKeys } from "../src/auth/issuer.ts";
import { createGatewayKey } from "../src/auth/minted.ts";
import { createRegistrationChecks } from "../src/auth/registration.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
import type { RevocationStore } from "../src/store/revocations.ts";
import {
  createAuthentikIssuer,
  createBoundKey,
  type AuthentikIssuer,
  type AuthentikPair,
  type BoundKey,
} from "./fixtures/authentik.ts";
import {
  createTestEnv,
  TEST_OPERATOR_KEY_ID,
  TEST_OPERATOR_PRIVATE_KEY,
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

/** The URL of the token exchange at the public origin. */
const EXCHANGE_URL = `${ORIGIN}/v1/token`;

/** The URL of the registration of a device at the public origin. */
const DEVICES_URL = `${ORIGIN}/v1/devices`;

/** The URL of the upgrade request of a session at the public origin. */
const CONNECT_URL = `${ORIGIN}/v1/connect`;

/** The milliseconds that a test waits for a frame or for a close that it expects. */
const WAIT_MS = 4000;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The prefix of the PKCS#8 encoding of a raw Ed25519 private key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The message of a token of the gateway that is offered at the exchange. */
const OWN_TOKEN_MESSAGE = "A connection token of the gateway is not a token of an issuer of the exchange.";

const encoder = new TextEncoder();

/** A clock whose time a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** The exchange request of a test. */
interface ExchangeInput {
  pair: AuthentikPair;
  /** The key that signs the binding proof. */
  bound: BoundKey;
  /** The signature key of the member, which signs the signature proof. */
  member: MemberKey;
  /** The `device_id` of the request, as the test gives it. A device that is absent or `null` asks for the token of a service. */
  deviceId?: unknown;
  /** The `purpose` of the request, if the test gives one. */
  purpose?: unknown;
  /** The body, if the test makes its own. */
  body?: string;
}

/** One session of the tests, over the WebSocket client of Bun. */
class Live {
  readonly frames: Record<string, unknown>[] = [];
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
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        this.frames.push(parsed as Record<string, unknown>);
      }
    };
  }

  send(frame: object): void {
    this.socket.send(JSON.stringify(frame));
  }

  /** The frame of the given type, which the session sent. */
  async next(type: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const frame = this.frames.find((candidate) => candidate.type === type);
      if (frame !== undefined) return frame;
      if (this.end !== null) throw new Error(`The session closed with code ${this.end.code} before it sent a frame ${type}.`);
      if (Date.now() >= deadline) throw new Error(`The session sent no frame ${type} in ${WAIT_MS} ms.`);
      await Bun.sleep(5);
    }
  }

  /** The code with which the session closed. */
  async closed(): Promise<number> {
    if (this.end !== null) return this.end.code;
    const raced = await Promise.race([
      this.ended,
      Bun.sleep(WAIT_MS).then(() => {
        throw new Error("The session did not close in time.");
      }),
    ]);
    return raced.code;
  }

  close(): void {
    this.socket.close(1000);
  }
}

/** The gateway of a test, with what the test needs to talk to it. */
interface Harness {
  clock: ManualClock;
  issuer: TestIssuer;
  authentik: AuthentikIssuer;
  environment: TestEnv;
  webApp: WebAppFixture;
  gateway: GatewayHandle;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The lines that the gateway and its modules wrote to the log. */
  logs(): string[];
  /** An exchange request for the pair, with fresh proofs. */
  exchange(input: ExchangeInput): Promise<Response>;
  /** A request with a token and a proof of possession for the public origin, or without a proof. */
  call(method: string, path: string, token: string, key: MemberKey | null, body?: string): Promise<Response>;
  /** A request to `POST /v1/devices` with a token, a proof of its key or no proof, and a body. */
  register(token: string, key: MemberKey | null, body: Record<string, unknown>, proof?: string): Promise<Response>;
  /** A request that the test operator signs for the public origin. */
  operator(method: string, path: string): Promise<Response>;
  /** Opens a session with the origin of the allowlist. */
  connect(): Promise<Live>;
  /** Sends the `authenticate` frame of a connection token and gives the `authenticated` frame. */
  authenticate(live: Live, token: string, key: MemberKey | null, deviceId?: string | null): Promise<Record<string, unknown>>;
  /** The names of the records of the devices in the data directory. */
  deviceRecords(): string[];
  /** The directory of the data of the gateway. */
  dataDir(): string;
  /** Stops the gateway and keeps its log lines, without closing the issuer and the files of the test. */
  finish(): Promise<void>;
  /** Stops the gateway and closes everything that the test opened. */
  stop(): Promise<void>;
}

const running: Harness[] = [];

/** The tokens, the proofs and the key thumbprints of a test, which no log line may hold. */
const secrets = new Set<string>();

/** The subjects of the tests, which no log line may hold. */
const SUBJECTS = ["a1", "a2"];

/** Remembers a value that no log line may hold. */
function remember(...values: (string | undefined)[]): void {
  for (const value of values) {
    if (value !== undefined && value !== "") secrets.add(value);
  }
}

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`The outcome is not a success: ${JSON.stringify(outcome)}`);
  return outcome.value;
}

/** The text of an outcome that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** The JSON object of a value that must be one. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The value is not a JSON object.");
  return value as Record<string, unknown>;
}

/** The header (`index` 0) or the claims (`index` 1) of a token, read without a check of its signature. */
function partOf(token: string, index: number): Record<string, unknown> {
  const value: unknown = JSON.parse(Buffer.from(token.split(".")[index] ?? "", "base64url").toString("utf8"));
  return record(value);
}

/** The web push subscription of a device of the tests: an endpoint of the host `push.test` of the allowlist. */
function subscription(deviceId: string): string {
  return JSON.stringify({
    endpoint: `https://push.test/${deviceId}`,
    keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
  });
}

/** The body of the registration of a client device of the platform `webpush`. */
function clientDevice(deviceId: string, token = subscription(deviceId)): Record<string, unknown> {
  return { device_id: deviceId, platform: "webpush", token, key_packages: [`kp-${deviceId}`] };
}

/** The answer of an exchange that succeeded: the minted token and the number of seconds until it expires. */
async function minted(response: Response): Promise<{ token: string; expiresIn: number }> {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = record(await response.json());
  expect(Object.keys(body).sort()).toEqual(["access_token", "expires_in", "token_type"]);
  expect(body.token_type).toBe("DPoP");
  const token = String(body.access_token);
  remember(token);
  return { token, expiresIn: Number(body.expires_in) };
}

/** Reads a refusal: the status, the title, the four keys of the problem document, and a detail that holds no secret. */
async function expectProblem(response: Response, status: number, title: string): Promise<string> {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  const body = record(await response.json());
  expect(Object.keys(body).sort()).toEqual(["detail", "status", "title", "type"]);
  expect(body.type).toBe("about:blank");
  expect(body.status).toBe(status);
  expect(body.title).toBe(title);
  expect(typeof body.detail).toBe("string");
  const detail = String(body.detail);
  expect(detail.length).toBeGreaterThan(0);
  for (const secret of secrets) expect(detail.includes(secret)).toBe(false);
  return detail;
}

/** Starts a gateway for a test. A gateway after another one takes the issuer, the environment and the files of that one. */
async function harness(
  overrides: Record<string, string | undefined> = {},
  options: { previous?: Harness } = {},
): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const previous = options.previous;
  const issuer = previous?.issuer ?? (await createTestIssuer(clock));
  const authentik = previous?.authentik ?? (await createAuthentikIssuer(clock));
  const environment =
    previous?.environment ??
    createTestEnv({
      PORT: "0",
      OIDC_ISSUER: issuer.url,
      OIDC_ALGORITHMS: "ES256,RS256",
      TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["JWT"] }]),
      // A test that makes many exchange requests of one account must not meet the limit of ten.
      TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1000",
      HEARTBEAT_INTERVAL_SECONDS: "1",
      HEARTBEAT_TIMEOUT_SECONDS: "86400",
      ...overrides,
    });
  const webApp = previous?.webApp ?? createWebAppFixture();
  const logged = spyOn(console, "log").mockImplementation(() => undefined);
  const testFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://push.test/")) return Promise.resolve(new Response(null, { status: 201 }));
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
    if (previous === undefined) {
      await issuer.close();
      await authentik.close();
      environment.cleanup();
      webApp.cleanup();
    }
    throw new Error(`The gateway of the test does not start: ${message(started)}`);
  }
  const gateway = started.value;
  const base = `http://127.0.0.1:${gateway.port}`;

  const exchange = async (input: ExchangeInput): Promise<Response> => {
    const { pair, bound, member } = input;
    const bindingProof = await bound.proof(
      { method: "POST", url: EXCHANGE_URL, token: pair.accessToken, signatureJkt: member.thumbprint },
      clock,
    );
    const signatureProof = await member.proof({ method: "POST", url: EXCHANGE_URL, token: pair.accessToken }, clock);
    const body =
      input.body ??
      JSON.stringify({
        id_token: pair.idToken,
        binding_proof: bindingProof,
        ...(input.deviceId === undefined ? {} : { device_id: input.deviceId }),
        ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      });
    const headers = new Headers({
      "content-type": "application/json",
      authorization: `DPoP ${pair.accessToken}`,
      dpop: signatureProof,
    });
    remember(pair.accessToken, pair.idToken, bindingProof, signatureProof, member.thumbprint, bound.thumbprint);
    return fetch(`${base}/v1/token`, { method: "POST", headers, body });
  };

  const call = async (method: string, path: string, token: string, key: MemberKey | null, body?: string): Promise<Response> => {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (key !== null) headers.set("dpop", await key.proof({ method, url: `${ORIGIN}${path}`, token }, clock));
    if (body !== undefined) headers.set("content-type", "application/json");
    remember(token, key?.thumbprint);
    return fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  };

  const register = async (
    token: string,
    key: MemberKey | null,
    body: Record<string, unknown>,
    proof?: string,
  ): Promise<Response> => {
    const headers = new Headers({ authorization: `DPoP ${token}`, "content-type": "application/json" });
    const dpop = proof ?? (key === null ? undefined : await key.proof({ method: "POST", url: DEVICES_URL, token }, clock));
    if (dpop !== undefined) headers.set("dpop", dpop);
    remember(token, dpop, key?.thumbprint);
    return fetch(`${base}/v1/devices`, { method: "POST", headers, body: JSON.stringify(body) });
  };

  const operatorKey = await crypto.subtle.importKey(
    "pkcs8",
    Buffer.concat([PKCS8_PREFIX, Buffer.from(TEST_OPERATOR_PRIVATE_KEY, "base64url")]),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  let nonces = 0;
  const operator = async (method: string, path: string): Promise<Response> => {
    nonces += 1;
    const url = `${ORIGIN}${path}`;
    const digest = `sha-256=:${Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(""))).toString("base64")}:`;
    const parameters = `;alg="ed25519";created=${clock.now()};keyid="${TEST_OPERATOR_KEY_ID}";nonce="n-${nonces}"`;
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
    });
  };

  const connect = (): Promise<Live> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${gateway.port}/v1/connect`, { headers: { origin: ALLOWED_ORIGIN } });
      socket.onopen = () => resolve(new Live(socket));
      socket.onerror = () => reject(new Error("The session request was refused."));
    });

  const authenticate = async (
    live: Live,
    token: string,
    key: MemberKey | null,
    deviceId?: string | null,
  ): Promise<Record<string, unknown>> => {
    const proof = key === null ? undefined : await key.proof({ method: "GET", url: CONNECT_URL, token }, clock);
    remember(token, proof);
    live.send({
      type: "authenticate",
      token,
      ...(proof === undefined ? {} : { proof }),
      ...(deviceId === undefined ? {} : { device_id: deviceId }),
    });
    return live.next("authenticated");
  };

  let finished: Promise<void> | null = null;
  let closed = false;
  const built: Harness = {
    clock,
    issuer,
    authentik,
    environment,
    webApp,
    gateway,
    base,
    logs: () => logged.mock.calls.map((args: unknown[]) => args.map(String).join(" ")),
    exchange,
    call,
    register,
    operator,
    connect,
    authenticate,
    deviceRecords(): string[] {
      const dataDir = environment.env.DATA_DIR;
      if (dataDir === undefined) throw new Error("The test environment has no data directory.");
      const directory = join(dataDir, "device");
      return existsSync(directory) ? readdirSync(directory).sort() : [];
    },
    dataDir(): string {
      const directory = environment.env.DATA_DIR;
      if (directory === undefined) throw new Error("The test environment has no data directory.");
      return directory;
    },
    finish(): Promise<void> {
      finished ??= gateway.stop().then(() => {
        const lines = logged.mock.calls.map((args: unknown[]) => args.map(String).join(" "));
        logged.mockRestore();
        built.logs = () => lines;
      });
      return finished;
    },

    async stop(): Promise<void> {
      await built.finish();
      if (previous === undefined && !closed) {
        closed = true;
        await issuer.close();
        await authentik.close();
        environment.cleanup();
        webApp.cleanup();
      }
    },
  };
  running.push(built);
  return built;
}

afterEach(async () => {
  const lines: string[] = [];
  for (const harnessOfTest of running.splice(0)) {
    await harnessOfTest.stop();
    lines.push(...harnessOfTest.logs());
  }
  // No line of the log holds a token, a proof, a key thumbprint or a subject (GTW-71).
  for (const line of lines) {
    for (const secret of secrets) expect(line.includes(secret)).toBe(false);
    for (const subject of SUBJECTS) expect(line.includes(`"${subject}"`)).toBe(false);
  }
  secrets.clear();
});

/** The key that an issuer binds, the signature key of a member and a pair for the account. */
async function memberOf(h: Harness, account = "a1") {
  const bound = await createBoundKey();
  const member = await createMemberKey();
  const pair = await h.authentik.pair(account, bound.jwk, "refresh");
  return { bound, member, pair };
}

/** A registration token for the device, with fresh proofs. */
async function registrationToken(
  h: Harness,
  member: { bound: BoundKey; member: MemberKey; pair: AuthentikPair },
  deviceId: string,
): Promise<string> {
  const response = await h.exchange({ ...member, deviceId, purpose: "device_registration" });
  return (await minted(response)).token;
}

/** Registers a client device with a connection token of the test issuer. */
async function registerWithIssuer(h: Harness, account: string, deviceId: string, key: MemberKey, token = subscription(deviceId)): Promise<Response> {
  const connectionToken = await h.issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
  remember(connectionToken);
  return h.register(connectionToken, key, clientDevice(deviceId, token));
}

/** Opens a session with a token and a proof of its key, and gives the code with which the session closes. */
async function sessionRefused(h: Harness, token: string, key: MemberKey | null, deviceId?: string | null): Promise<number> {
  const live = await h.connect();
  const refused = h.authenticate(live, token, key, deviceId).then(
    () => -1,
    () => live.closed(),
  );
  return refused;
}

/** The configuration of an environment whose settings are replaced. */
function loadFrom(overrides: Record<string, string | undefined>): Outcome<Config> {
  const { env, cleanup } = createTestEnv(overrides);
  try {
    return loadConfig({ ...env, ...overrides });
  } finally {
    cleanup();
  }
}

describe("the first registration of a device", () => {
  test("a new client device registers with a registration token, exchanges its pair for a connection token and opens a session", async () => {
    const h = await harness();
    const member = await memberOf(h);
    const { bound, member: key, pair } = member;

    // The device is not registered: the exchange of a connection token refuses it.
    const before = await expectProblem(await h.exchange({ pair, bound, member: key, deviceId: "d1" }), 403, "Device not permitted");
    expect(before).toBe("The device is not a client device of the account of the token pair.");

    // The exchange of the same pair with the purpose of a registration mints a registration token.
    const response = await h.exchange({ pair, bound, member: key, deviceId: "d1", purpose: "device_registration" });
    expect(response.headers.get("content-type")).toBe("application/json");
    const { token, expiresIn } = await minted(response);
    expect(expiresIn).toBe(60);
    const header = partOf(token, 0);
    expect(header.typ).toBe("at+jwt");
    expect(header.alg).toBe("EdDSA");
    const claims = partOf(token, 1);
    expect(claims.iss).toBe(ORIGIN);
    expect(claims.aud).toBe("tukyr");
    expect(claims.sub).toBe("a1");
    expect(claims.scope).toBe("device_registration");
    expect(claims.device_id).toBe("d1");
    expect(claims.cnf).toEqual({ jkt: key.thumbprint });
    expect(claims.iat).toBe(NOW);
    expect(claims.nbf).toBe(NOW);
    expect(claims.exp).toBe(NOW + 60);

    // The registration token registers the client device with its key packages.
    const registered = await h.register(token, key, clientDevice("d1"));
    expect(registered.status).toBe(201);
    expect(await registered.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });

    // The registered device exchanges a pair for a connection token, which names no device.
    const next = await memberOf(h);
    const connection = await minted(await h.exchange({ pair: next.pair, bound: next.bound, member: key, deviceId: "d1" }));
    const connectionClaims = partOf(connection.token, 1);
    expect(connectionClaims.scope).toBe("tukyr");
    expect(connectionClaims.device_id).toBeUndefined();
    expect(connectionClaims.cnf).toEqual({ jkt: key.thumbprint });

    // The connection token opens a session of the device.
    const live = await h.connect();
    expect(await h.authenticate(live, connection.token, key, "d1")).toMatchObject({ type: "authenticated", account: "a1", device_id: "d1" });
    live.close();
  });

  test("the exchange mints no registration token for a service, and refuses a purpose it does not know", async () => {
    const h = await harness();
    const { bound, member, pair } = await memberOf(h);
    const purposes: unknown[] = [
      "other",
      "",
      null,
      7,
      ["device_registration"],
      "DEVICE_REGISTRATION",
      // The purpose of a registration needs a device that names no path.
      "device_registration",
    ];
    for (const purpose of purposes) {
      const deviceIds: unknown[] = purpose === "device_registration" ? [undefined, null, "", "d1/d2", 7] : ["d1"];
      for (const deviceId of deviceIds) {
        await expectProblem(await h.exchange({ pair, bound, member, deviceId, purpose }), 400, "Invalid exchange request");
      }
    }
    // The form of the body is checked before the tokens: a request without an access token is refused as an invalid exchange request.
    const body = JSON.stringify({ id_token: pair.idToken, binding_proof: "b", purpose: "other" });
    await expectProblem(await fetch(`${h.base}/v1/token`, { method: "POST", body }), 400, "Invalid exchange request");
    expect(h.deviceRecords()).toEqual([]);
  });

  test("a registration token expires with the pair, after 60 seconds at the most", async () => {
    const h = await harness();
    const bound = await createBoundKey();
    const member = await createMemberKey();

    // The pair expires in 20 seconds: the registration token expires with it.
    const early = await h.authentik.pair("a1", bound.jwk, "refresh", { id: { claims: { exp: NOW + 20 } } });
    const first = await minted(await h.exchange({ pair: early, bound, member, deviceId: "d1", purpose: "device_registration" }));
    expect(first.expiresIn).toBe(20);
    expect(partOf(first.token, 1).exp).toBe(NOW + 20);

    // The pair expires in 300 seconds: the registration token expires after 60 seconds.
    const pair = await h.authentik.pair("a1", bound.jwk, "refresh");
    const second = await minted(await h.exchange({ pair, bound, member, deviceId: "d1", purpose: "device_registration" }));
    expect(second.expiresIn).toBe(60);
    expect(partOf(second.token, 1).exp).toBe(NOW + 60);

    // The rule takes the earliest of the three times.
    const rule = await import("../src/auth/exchange.ts");
    expect(rule.registrationExpiry(NOW + 300, NOW, 3600)).toBe(NOW + 60);
    expect(rule.registrationExpiry(NOW + 20, NOW, 3600)).toBe(NOW + 20);
    expect(rule.registrationExpiry(NOW + 300, NOW, 30)).toBe(NOW + 30);
    expect(rule.registrationExpiry(NOW + 10, NOW, 3600)).toBe(NOW + 10);
  });

  test("a registration token is refused at a session and at every other route", async () => {
    const h = await harness();
    const member = await memberOf(h);
    const key = member.member;
    const token = await registrationToken(h, member, "d1");
    expect((await h.register(token, key, clientDevice("d1"))).status).toBe(201);

    // The token is bound to the key of the member and its proof is valid: only the scope of the token is refused.
    expect(await sessionRefused(h, token, key, "d1")).toBe(4401);
    const routes: [string, string, string?][] = [
      ["POST", "/v1/messages", JSON.stringify({ sender: "a1", topic: "alerts", payload: "aGk" })],
      ["GET", "/v1/accounts/a1/key-packages"],
      ["POST", "/v1/services/a1/key-packages", JSON.stringify({ key_packages: ["kp-2"] })],
      ["POST", "/v1/accounts/a1/key-packages/kp-d1/take", JSON.stringify({ device_id: "d1" })],
      ["GET", "/v1/accounts/a1/grants"],
      ["DELETE", "/v1/devices/d1"],
    ];
    for (const [method, path, body] of routes) {
      const response = await h.call(method, path, token, key, body);
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain(token);
    }

    // The token is no token of an issuer: the exchange refuses it.
    const offered = await h.exchange({
      pair: { accessToken: token, idToken: member.pair.idToken },
      bound: member.bound,
      member: key,
      deviceId: "d1",
      purpose: "device_registration",
    });
    expect(await expectProblem(offered, 401, "Invalid access token")).toBe(OWN_TOKEN_MESSAGE);

    // The device is still registered: the removal was refused.
    const next = await memberOf(h);
    const connection = await minted(await h.exchange({ pair: next.pair, bound: next.bound, member: key, deviceId: "d1" }));
    const live = await h.connect();
    expect(await h.authenticate(live, connection.token, key, "d1")).toMatchObject({ type: "authenticated", account: "a1", device_id: "d1" });
    live.close();
  });

  test("a registration token is refused for another device, and nothing is written", async () => {
    const h = await harness();
    const key = await createMemberKey();
    // The account `a2` holds the device `d1`, whose token is the subscription of `d1`.
    expect((await registerWithIssuer(h, "a2", "d1", key)).status).toBe(201);
    const records = h.deviceRecords();
    expect(records.length).toBe(1);

    const member = await memberOf(h);
    const token = await registrationToken(h, member, "d2");

    // The registration of the device of another account carries the token of its holder, which would take the device over.
    const takeover = await expectProblem(await h.register(token, member.member, clientDevice("d1")), 403, "Forbidden");
    expect(takeover).toBe("The device identifier of the registration is not the device of the registration token.");
    expect(h.deviceRecords()).toEqual(records);
    // The holder still has its device.
    expect((await registerWithIssuer(h, "a2", "d1", key)).status).toBe(200);

    // The registration of a device that no account holds is refused as well, and writes nothing.
    await expectProblem(await h.register(token, member.member, clientDevice("d3")), 403, "Forbidden");
    expect(h.deviceRecords()).toEqual(records);
    for (const deviceId of ["d1", "d2", "d3"]) {
      await expectProblem(await h.exchange({ ...member, deviceId }), 403, "Device not permitted");
    }

    // The token registers the device it names.
    expect((await h.register(token, member.member, clientDevice("d2"))).status).toBe(201);
    expect(h.deviceRecords().length).toBe(2);
  });

  test("a registration token follows the rule of the takeover of POST /v1/devices", async () => {
    const h = await harness();
    const holderKey = await createMemberKey();
    // The account `a2` holds the device `d1`, whose token is the subscription of `d1`.
    expect((await registerWithIssuer(h, "a2", "d1", holderKey)).status).toBe(201);
    const records = h.deviceRecords();
    expect(records).toEqual(["a2%2Fd1"]);
    const holder = readFileSync(join(h.dataDir(), "device", "a2%2Fd1"), "utf8");

    // The account `a1` holds a registration token for the device of `a2`.
    const member = await memberOf(h);
    const token = await registrationToken(h, member, "d1");

    // A registration with another push token is refused as it is with a connection token, and nothing is written.
    const refused = await h.register(token, member.member, clientDevice("d1", subscription("other")));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      type: "about:blank",
      title: "Conflict",
      status: 409,
      detail: "The device identifier belongs to another account.",
    });
    expect(h.deviceRecords()).toEqual(records);
    expect(readFileSync(join(h.dataDir(), "device", "a2%2Fd1"), "utf8")).toBe(holder);

    // A registration with the push token of the holder takes the device over, as it does with a connection token.
    const taken = await h.register(token, member.member, clientDevice("d1"));
    expect(taken.status).toBe(201);
    expect(await taken.json()).toEqual({ status: 201, kind: "client", device_id: "d1" });
    expect(h.deviceRecords()).toEqual(["a1%2Fd1"]);

    // The new holder exchanges its pair for a connection token of the device, which opens a session.
    const connection = await minted(await h.exchange({ ...member, deviceId: "d1" }));
    const live = await h.connect();
    expect(await h.authenticate(live, connection.token, member.member, "d1")).toMatchObject({ type: "authenticated", account: "a1", device_id: "d1" });
    live.close();
  });

  test("a registration token needs the proof of possession of its key", async () => {
    const h = await harness();
    const member = await memberOf(h);
    const other = await createMemberKey();
    const token = await registrationToken(h, member, "d1");

    // Without a proof, with the proof of another key, and with a proof for another request.
    const withoutProof = await expectProblem(await h.register(token, null, clientDevice("d1")), 401, "Unauthorized");
    expect(withoutProof).toBe("The request has no valid proof of possession.");
    const proofs = [
      await other.proof({ method: "POST", url: DEVICES_URL, token }, h.clock),
      await member.member.proof({ method: "GET", url: DEVICES_URL, token }, h.clock),
      await member.member.proof({ method: "POST", url: `${ORIGIN}/v1/other`, token }, h.clock),
      await member.member.proof({ method: "POST", url: DEVICES_URL, token: member.pair.accessToken }, h.clock),
    ];
    for (const proof of proofs) {
      const detail = await expectProblem(await h.register(token, member.member, clientDevice("d1"), proof), 401, "Unauthorized");
      expect(detail).toBe("The request has no valid proof of possession.");
      expect(h.deviceRecords()).toEqual([]);
    }

    // A proof of the key of the token registers the device, and the same proof a second time is a replay.
    const proof = await member.member.proof({ method: "POST", url: DEVICES_URL, token }, h.clock);
    expect((await h.register(token, member.member, clientDevice("d1"), proof)).status).toBe(201);
    await expectProblem(await h.register(token, member.member, clientDevice("d1"), proof), 401, "Unauthorized");
    expect(h.deviceRecords().length).toBe(1);
  });

  test("a registration token is refused after 60 seconds", async () => {
    const h = await harness();
    const member = await memberOf(h);
    const token = await registrationToken(h, member, "d1");

    h.clock.advance(60);
    await expectProblem(await h.register(token, member.member, clientDevice("d1")), 401, "Unauthorized");
    expect(h.deviceRecords()).toEqual([]);

    // A new registration token works after the first one expired.
    const next = await memberOf(h);
    expect((await h.register(await registrationToken(h, next, "d1"), next.member, clientDevice("d1"))).status).toBe(201);
  });

  test("a registration token of an earlier process is refused after a restart", async () => {
    const first = await harness();
    const member = await memberOf(first);
    const token = await registrationToken(first, member, "d1");
    await first.finish();

    const second = await harness({}, { previous: first });
    await expectProblem(await second.register(token, member.member, clientDevice("d1")), 401, "Unauthorized");
    expect(second.deviceRecords()).toEqual([]);

    // The key of the new process signs a new registration token.
    const next = await memberOf(second);
    expect((await second.register(await registrationToken(second, next, "d1"), next.member, clientDevice("d1"))).status).toBe(201);
  });

  test("a revoked account gets no registration token, and its registration token is refused", async () => {
    const h = await harness();
    const member = await memberOf(h);
    const token = await registrationToken(h, member, "d1");
    expect((await h.operator("POST", "/v1/accounts/a1/revocation")).status).toBe(204);

    await expectProblem(await h.register(token, member.member, clientDevice("d1")), 401, "Unauthorized");
    expect(h.deviceRecords()).toEqual([]);

    const next = await memberOf(h);
    const detail = await expectProblem(
      await h.exchange({ ...next, deviceId: "d2", purpose: "device_registration" }),
      403,
      "Account revoked",
    );
    expect(detail).toBe("The account of the token pair is revoked.");
  });

  test("a token of the issuer with the scope device_registration is refused", async () => {
    const h = await harness();
    const key = await createMemberKey();
    const token = await h.issuer.token({ sub: "a1", aud: "tukyr", scope: "device_registration", cnf: { jkt: key.thumbprint } });
    remember(token);
    await expectProblem(await h.register(token, key, clientDevice("d1")), 401, "Unauthorized");
    expect(h.deviceRecords()).toEqual([]);

    // An access token of the listed issuer with that scope is no token of the exchange either.
    const bound = await createBoundKey();
    const pair = await h.authentik.pair("a1", bound.jwk, "refresh", { access: { claims: { scope: "openid profile device_registration" } } });
    await expectProblem(await h.exchange({ pair, bound, member: key, deviceId: "d1", purpose: "device_registration" }), 401, "Invalid access token");
  });

  test("without TOKEN_EXCHANGE_ISSUERS the registration route takes a connection token alone", async () => {
    const h = await harness({ TOKEN_EXCHANGE_ISSUERS: undefined });
    expect((await fetch(`${h.base}/v1/token`, { method: "POST", body: "{}" })).status).toBe(404);

    const key = await createMemberKey();
    const token = await h.issuer.token({ sub: "a1", aud: "tukyr", scope: "device_registration", cnf: { jkt: key.thumbprint } });
    remember(token);
    await expectProblem(await h.register(token, key, clientDevice("d1")), 401, "Unauthorized");
    expect(h.deviceRecords()).toEqual([]);

    // A connection token registers a device as before.
    expect((await registerWithIssuer(h, "a1", "d1", key)).status).toBe(201);
  });

  test("with TOKEN_EXCHANGE_ISSUERS an OIDC_SCOPE of device_registration is invalid", async () => {
    const issuers = JSON.stringify([{ issuer: "https://issuer.test", audience: "tukyr", token_types: ["JWT"] }]);
    const refused = loadFrom({ TOKEN_EXCHANGE_ISSUERS: issuers, OIDC_SCOPE: "device_registration" });
    expect(refused.ok).toBe(false);
    if (refused.kind !== "failure") throw new Error("The configuration is not a failure.");
    expect(refused.reason).toBe("invalid");
    expect(refused.message).toBe("Missing or invalid settings: OIDC_SCOPE.");

    // Without the exchange the scope is a scope like any other.
    const without = loadFrom({ OIDC_SCOPE: "device_registration" });
    expect(without.ok).toBe(true);
    expect(value(without).oidcScope).toBe("device_registration");
    // With the exchange another scope is valid.
    expect(loadFrom({ TOKEN_EXCHANGE_ISSUERS: issuers, OIDC_SCOPE: "tukyr" }).ok).toBe(true);

    // The gateway refuses to start with that scope beside the exchange.
    const environment = createTestEnv({ PORT: "0", TOKEN_EXCHANGE_ISSUERS: issuers, OIDC_SCOPE: "device_registration" });
    const webApp = createWebAppFixture();
    try {
      const started = await startGateway(environment.env, { clock: { now: () => NOW }, webAppDir: webApp.dir, publicOrigin: ORIGIN });
      expect(started.ok).toBe(false);
      if (started.kind !== "failure") throw new Error("The start is not a failure.");
      expect(started.message).toBe("Missing or invalid settings: OIDC_SCOPE.");
    } finally {
      environment.cleanup();
      webApp.cleanup();
    }
  });

  test("the exchange and the registration write no line to the log", async () => {
    const h = await harness();
    const member = await memberOf(h);
    const before = h.logs().length;

    const token = await registrationToken(h, member, "d1");
    await expectProblem(await h.register(token, member.member, clientDevice("d2")), 403, "Forbidden");
    await expectProblem(await h.register(token, null, clientDevice("d1")), 401, "Unauthorized");
    expect((await h.register(token, member.member, clientDevice("d1"))).status).toBe(201);

    expect(h.logs().length).toBe(before);
  });
});

describe("the check of a registration token", () => {
  /** The configuration of the test environment, whose scope is `tukyr`. */
  const config = value(loadFrom({}));
  const clock: Clock = { now: () => NOW };
  const revocations: RevocationStore = {
    add: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
    remove: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
    isRevoked: (): Promise<Outcome<boolean>> => Promise.resolve(success(false)),
  };
  const refused = failure("scope", "The scope of the connection token does not contain the configured scope.");

  /** The checks of a registration token whose key is the given key of the gateway. */
  function checksOf(own: Awaited<ReturnType<typeof createGatewayKey>>): ReturnType<typeof createRegistrationChecks> {
    const keys: IssuerKeys = {
      keys: (): Promise<Outcome<CryptoKey[]>> => Promise.resolve(success([])),
      refresh: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
      sweep: (): Promise<void> => Promise.resolve(),
      readable: (): boolean => true,
      own,
    };
    return createRegistrationChecks(keys, config, clock, revocations);
  }

  /** A request that carries a token. */
  function requestOf(token: string): Request {
    return new Request(DEVICES_URL, { method: "POST", headers: { authorization: `DPoP ${token}` } });
  }

  test("a token with both scopes is neither a registration token nor a connection token", async () => {
    const own = await createGatewayKey(ORIGIN);
    const key = await createMemberKey();
    const claims = { subject: "a1", audience: "tukyr", jkt: key.thumbprint, expiresAt: NOW + 60 };
    const checks = checksOf(own);

    // The scope of the registration alone, with a device, is a registration token.
    const registration = value(await own.mint({ ...claims, scope: "device_registration", deviceId: "d1" }, clock));
    const accepted = await checks.token(requestOf(registration), refused);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) throw new Error("The registration token is refused.");
    expect(accepted.value.deviceId).toBe("d1");
    expect(accepted.value.subject).toBe("a1");
    expect(accepted.value.jkt).toBe(key.thumbprint);

    // The scope of a connection token, with or without the scope of the registration beside it, is refused as a registration token.
    for (const scope of ["tukyr", "tukyr device_registration", "device_registration tukyr", "device_registration device_registration"]) {
      const token = value(await own.mint({ ...claims, scope, deviceId: "d1" }, clock));
      const outcome = await checks.token(requestOf(token), refused);
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The refusal is not a failure.");
      expect(outcome.reason).toBe("scope");
    }

    // A token with the scope of the registration and no device is refused.
    const withoutDevice = value(await own.mint({ ...claims, scope: "device_registration" }, clock));
    const noDevice = await checks.token(requestOf(withoutDevice), refused);
    expect(noDevice.ok).toBe(false);
    if (noDevice.kind !== "failure") throw new Error("The refusal is not a failure.");
    expect(noDevice.reason).toBe("device");
  });

  test("minting refuses a device identifier that names no device", async () => {
    const own = await createGatewayKey(ORIGIN);
    const key = await createMemberKey();
    for (const deviceId of ["", "d1/d2"]) {
      const outcome = await own.mint(
        { subject: "a1", audience: "tukyr", scope: "device_registration", jkt: key.thumbprint, expiresAt: NOW + 60, deviceId },
        clock,
      );
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The refusal is not a failure.");
      expect(outcome.reason).toBe("device");
    }
  });

  test("without the key of the gateway every token gets the failure of the check of the connection token", async () => {
    const keys: IssuerKeys = {
      keys: (): Promise<Outcome<CryptoKey[]>> => Promise.resolve(success([])),
      refresh: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
      sweep: (): Promise<void> => Promise.resolve(),
      readable: (): boolean => true,
    };
    const checks = createRegistrationChecks(keys, config, clock, revocations);
    expect(await checks.token(requestOf("a.b.c"), refused)).toBe(refused);
    expect(await checks.token(new Request(DEVICES_URL, { method: "POST" }), refused)).toBe(refused);
  });
});
