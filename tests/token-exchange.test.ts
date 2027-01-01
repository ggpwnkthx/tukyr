/**
 * The token exchange, end to end over real sockets.
 *
 * Every test starts the gateway with `startGateway` on a port of the loopback
 * interface. The listed issuer of the exchange is the issuer that imitates
 * authentik, `tests/fixtures/authentik.ts`, and the token issuer of the
 * gateway is the test issuer of `tests/fixtures/issuer.ts`, whose connection
 * tokens register the devices of the tests. The clock is a clock that the
 * test moves, and the gateway is told its public origin, `https://gateway.test`,
 * as a gateway behind a proxy that ends TLS is.
 *
 * A test reads a refusal as its status and its title, and it checks that no
 * log line holds a token, a proof, a key thumbprint or a subject.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
import {
  createAuthentikIssuer,
  createBoundKey,
  type AuthentikGrant,
  type AuthentikIssuer,
  type AuthentikPair,
  type BoundKey,
  type TokenChanges,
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

/** The URL of the upgrade request of a session at the public origin. */
const CONNECT_URL = `${ORIGIN}/v1/connect`;

/** The milliseconds that a test waits for a frame or for a close that it expects. */
const WAIT_MS = 4000;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The prefix of the PKCS#8 encoding of a raw Ed25519 private key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const encoder = new TextEncoder();

/** A clock whose time a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

/** The exchange request of a test, with what it changes. */
interface ExchangeInput {
  pair: AuthentikPair;
  /** The key that signs the binding proof. */
  bound: BoundKey;
  /** The signature key of the member, which signs the signature proof. */
  member: MemberKey;
  /** The device of the request. A device that is absent or `null` asks for the token of a service. */
  deviceId?: string | null;
  /** The purpose of the request, if the test gives one. */
  purpose?: string;
  /** The binding proof, if the test makes its own. */
  bindingProof?: string;
  /** The signature proof, if the test makes its own. `null` sends no `DPoP` header. */
  signatureProof?: string | null;
  /** The `Authorization` header, if the test makes its own. `null` sends no header. */
  authorization?: string | null;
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
  /** A request with a connection token and a proof of possession for the public origin, or without a proof. */
  call(method: string, path: string, token: string, key: MemberKey | null): Promise<Response>;
  /** A request that the test operator signs for the public origin. */
  operator(method: string, path: string, body?: string): Promise<Response>;
  /** Registers a device of the platform `webpush` with a connection token of the token issuer. */
  register(account: string, deviceId: string, key: MemberKey, notifier?: boolean): Promise<Response>;
  /** Opens a session with the origin of the allowlist. */
  connect(): Promise<Live>;
  /** Sends the `authenticate` frame of a connection token and gives the `authenticated` frame. */
  authenticate(live: Live, token: string, key: MemberKey | null, deviceId?: string | null): Promise<Record<string, unknown>>;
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
const SUBJECTS = ["a1", "a2", "p1"];

/** Remembers a value that no log line may hold. */
function remember(...values: (string | undefined)[]): void {
  for (const value of values) {
    if (value !== undefined && value !== "") secrets.add(value);
  }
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

/** A token whose signature differs from the signature of the token. */
function withChangedSignature(token: string): string {
  const parts = token.split(".");
  const signature = Buffer.from(parts[2] ?? "", "base64url");
  const last = signature.length - 1;
  signature[last] = (signature[last] ?? 0) ^ 0xff;
  return [parts[0], parts[1], signature.toString("base64url")].join(".");
}

/** The web push subscription of a device of the tests: an endpoint of the host `push.test` of the allowlist. */
function subscription(deviceId: string): string {
  return JSON.stringify({
    endpoint: `https://push.test/${deviceId}`,
    keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
  });
}

/** The answer of an exchange that succeeded: the minted token and the number of seconds until it expires. */
async function minted(response: Response): Promise<{ token: string; expiresIn: number }> {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = record(await response.json());
  expect(Object.keys(body).sort()).toEqual(["access_token", "expires_in", "token_type"]);
  expect(body.token_type).toBe("DPoP");
  expect(typeof body.access_token).toBe("string");
  expect(typeof body.expires_in).toBe("number");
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
  options: { fetch?: typeof fetch; previous?: Harness; issuer?: TestIssuer; authentik?: AuthentikIssuer } = {},
): Promise<Harness> {
  let time = NOW;
  const clock: ManualClock = {
    now: () => time,
    advance(seconds: number): void {
      time += seconds;
    },
  };
  const previous = options.previous;
  const issuer = previous?.issuer ?? options.issuer ?? (await createTestIssuer(clock));
  const authentik = previous?.authentik ?? options.authentik ?? (await createAuthentikIssuer(clock));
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
  const testFetch =
    options.fetch ??
    (((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://push.test/")) return Promise.resolve(new Response(null, { status: 201 }));
      return fetch(input, init);
    }) as typeof fetch);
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
    const bindingProof =
      input.bindingProof ??
      (await bound.proof({ method: "POST", url: EXCHANGE_URL, token: pair.accessToken, signatureJkt: member.thumbprint }, clock));
    const signatureProof =
      input.signatureProof === undefined
        ? await member.proof({ method: "POST", url: EXCHANGE_URL, token: pair.accessToken }, clock)
        : input.signatureProof;
    const deviceId = input.deviceId;
    const body =
      input.body ??
      JSON.stringify({
        id_token: pair.idToken,
        binding_proof: bindingProof,
        ...(deviceId === undefined ? {} : { device_id: deviceId }),
        ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      });
    const headers = new Headers({ "content-type": "application/json" });
    const authorization = input.authorization === undefined ? `DPoP ${pair.accessToken}` : input.authorization;
    if (authorization !== null) headers.set("authorization", authorization);
    if (signatureProof !== null) headers.set("dpop", signatureProof);
    remember(pair.accessToken, pair.idToken, bindingProof, signatureProof ?? undefined, member.thumbprint, bound.thumbprint);
    return fetch(`${base}/v1/token`, { method: "POST", headers, body });
  };

  const call = async (method: string, path: string, token: string, key: MemberKey | null): Promise<Response> => {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (key !== null) headers.set("dpop", await key.proof({ method, url: `${ORIGIN}${path}`, token }, clock));
    remember(token, key?.thumbprint);
    return fetch(`${base}${path}`, { method, headers });
  };

  const operatorKey = await crypto.subtle.importKey(
    "pkcs8",
    Buffer.concat([PKCS8_PREFIX, Buffer.from(TEST_OPERATOR_PRIVATE_KEY, "base64url")]),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  let nonces = 0;
  const operator = async (method: string, path: string, body = ""): Promise<Response> => {
    nonces += 1;
    const url = `${ORIGIN}${path}`;
    const digest = `sha-256=:${Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(body))).toString("base64")}:`;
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
      body: body === "" ? undefined : body,
    });
  };

  const register = async (account: string, deviceId: string, key: MemberKey, notifier = false): Promise<Response> => {
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    const response = await fetch(`${base}/v1/devices`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        dpop: await key.proof({ method: "POST", url: `${ORIGIN}/v1/devices`, token }, clock),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        device_id: deviceId,
        platform: "webpush",
        token: subscription(deviceId),
        ...(notifier ? {} : { key_packages: [`kp-${deviceId}`] }),
      }),
    });
    expect(response.status).toBe(201);
    return response;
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
    operator,
    register,
    connect,
    authenticate,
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

/** The key that an issuer binds, the signature key of a member and a pair of the given grant. */
async function memberOf(h: Harness, grant: AuthentikGrant = "refresh", account = "a1") {
  const bound = await createBoundKey();
  const member = await createMemberKey();
  const pair = await h.authentik.pair(account, bound.jwk, grant);
  return { bound, member, pair };
}

/** Registers the client device `d1` and the notifier `n1` of the account `a1`, and the client device `d2` of the account `a2`. */
async function devices(h: Harness): Promise<void> {
  const key = await createMemberKey();
  await h.register("a1", "d1", key);
  await h.register("a1", "n1", key, true);
  await h.register("a2", "d2", key);
}

/** Opens a session with a connection token and a proof of its key, and gives the code with which the session closes. */
async function sessionRefused(h: Harness, token: string, key: MemberKey | null, deviceId?: string | null): Promise<number> {
  const live = await h.connect();
  const refused = h.authenticate(live, token, key, deviceId).then(
    () => -1,
    () => live.closed(),
  );
  return refused;
}

describe("the token exchange", () => {
  test("GTW-66 GTW-68 GTW-69 GTW-75 SES-42: a pair of a listed issuer becomes a connection token that a session and a route accept", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member, pair } = await memberOf(h);
    const other = await createMemberKey();

    const response = await h.exchange({ pair, bound, member, deviceId: "d1" });
    const { token, expiresIn } = await minted(response);

    // The answer and the minted token (GTW-66, GTW-75).
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(expiresIn).toBe(300);
    const header = partOf(token, 0);
    expect(header.typ).toBe("at+jwt");
    expect(header.alg).toBe("EdDSA");
    expect(typeof header.kid).toBe("string");
    const claims = partOf(token, 1);
    expect(claims.iss).toBe(ORIGIN);
    expect(claims.aud).toBe("tukyr");
    expect(claims.sub).toBe("a1");
    expect(claims.scope).toBe("tukyr");
    expect(claims.iat).toBe(NOW);
    expect(claims.nbf).toBe(NOW);
    expect(claims.exp).toBe(NOW + 300);
    expect(typeof claims.jti).toBe("string");

    // The minted token is bound to the signature key of the proof: a session opens with a proof of that key
    // (GTW-68, SES-42), and a proof of another key is refused (GTW-68).
    expect(claims.cnf).toEqual({ jkt: member.thumbprint });
    const live = await h.connect();
    expect(await h.authenticate(live, token, member, "d1")).toMatchObject({ type: "authenticated", account: "a1", device_id: "d1" });
    live.close();
    expect(await sessionRefused(h, token, other, "d1")).toBe(4401);
    expect((await h.call("GET", "/v1/accounts/a1/grants", token, other)).status).toBe(401);
    expect((await h.call("GET", "/v1/accounts/a1/grants", token, null)).status).toBe(401);

    // The minted token is accepted at a route (GTW-69).
    const route = await h.call("GET", "/v1/accounts/a1/grants", token, member);
    expect(route.status).toBe(200);
    expect(route.headers.get("cache-control")).toBe("no-store");
  });

  test("GTW-52: the allowlist of types of an issuer applies at the exchange alone, and its default is at+jwt", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member, pair } = await memberOf(h);
    expect(partOf(pair.accessToken, 0).typ).toBe("JWT");

    // The type `JWT` is in the allowlist of the issuer: the pair is exchanged. A type that the issuer does not list is refused.
    const { token } = await minted(await h.exchange({ pair, bound, member, deviceId: "d1" }));
    expect(partOf(token, 1).sub).toBe("a1");
    const standard = await h.authentik.pair("a1", bound.jwk, "refresh", { access: { header: { typ: "at+jwt" } } });
    await expectProblem(await h.exchange({ pair: standard, bound, member, deviceId: "d1" }), 401, "Invalid access token");

    // A session and a route accept only the type `at+jwt`, whatever `token_types` holds: an access token, an ID token,
    // a logout token and a token of the type `dpop+id_token` are refused at a session and at a route.
    const logout = await h.authentik.pair("a1", bound.jwk, "refresh", { access: { header: { typ: "logout+jwt" } } });
    const idType = await h.authentik.pair("a1", bound.jwk, "refresh", { access: { header: { typ: "dpop+id_token" } } });
    const tokens = [pair.accessToken, pair.idToken, logout.accessToken, idType.accessToken];
    for (const issuerToken of tokens) {
      expect(partOf(issuerToken, 0).typ).not.toBe("at+jwt");
      // The proof of the member is valid for the token: only the token is refused.
      expect(await sessionRefused(h, issuerToken, member, "d1")).toBe(4401);
      const route = await h.call("GET", "/v1/accounts/a1/grants", issuerToken, member);
      expect(route.status).toBe(401);
      expect(await route.text()).not.toContain(issuerToken);
      // The token is not a connection token even with the proof of the key that the issuer bound.
      const boundProof = await bound.proof(
        { method: "GET", url: `${ORIGIN}/v1/accounts/a1/grants`, token: issuerToken, signatureJkt: member.thumbprint },
        h.clock,
      );
      remember(boundProof);
      const withBoundProof = await fetch(`${h.base}/v1/accounts/a1/grants`, {
        headers: { authorization: `Bearer ${issuerToken}`, dpop: boundProof },
      });
      expect(withBoundProof.status).toBe(401);
    }

    // A token of the token issuer with the type `at+jwt` is still accepted at a session and at a route.
    const issuerKey = await createMemberKey();
    const issuerToken = await h.issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: issuerKey.thumbprint } });
    expect((await h.call("GET", "/v1/accounts/a1/grants", issuerToken, issuerKey)).status).toBe(200);
    const live = await h.connect();
    expect(await h.authenticate(live, issuerToken, issuerKey, "d1")).toMatchObject({ type: "authenticated", account: "a1" });
    live.close();

    // An issuer without `token_types` takes the default list `at+jwt`.
    const authentik = await createAuthentikIssuer({ now: () => NOW });
    const other = await harness({ TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr" }]) }, { authentik });
    await devices(other);
    const refused = await memberOf(other);
    expect(partOf(refused.pair.accessToken, 0).typ).toBe("JWT");
    const detail = await expectProblem(
      await other.exchange({ pair: refused.pair, bound: refused.bound, member: refused.member, deviceId: "d1" }),
      401,
      "Invalid access token",
    );
    expect(detail).toBe("The type of the access token is not permitted for its issuer.");
    const accepted = await authentik.pair("a1", refused.bound.jwk, "refresh", { access: { header: { typ: "at+jwt" } } });
    expect((await other.exchange({ pair: accepted, bound: refused.bound, member: refused.member, deviceId: "d1" })).status).toBe(200);
  });

  test("GTW-48: a body that is not a JSON object with the keys of the exchange is refused with 400", async () => {
    const h = await harness();
    const { bound, member, pair } = await memberOf(h);

    const bodies = [
      "not json",
      "",
      "[]",
      '"a string"',
      JSON.stringify({ binding_proof: "b" }),
      JSON.stringify({ id_token: "a" }),
      JSON.stringify({ id_token: "a", binding_proof: "b", other: "c" }),
      JSON.stringify({ id_token: "a", binding_proof: "b", purpose: "device_registration" }),
      JSON.stringify({ id_token: 1, binding_proof: "b" }),
      JSON.stringify({ id_token: "a", binding_proof: null }),
      JSON.stringify({ id_token: "a", binding_proof: "b", device_id: 7 }),
      JSON.stringify({ id_token: "a", binding_proof: "b", device_id: "" }),
    ];
    for (const body of bodies) {
      await expectProblem(await h.exchange({ pair, bound, member, body }), 400, "Invalid exchange request");
    }
  });

  test("GTW-49: an Authorization header without the scheme DPoP gives 401 Invalid access token", async () => {
    const h = await harness();
    const { bound, member, pair } = await memberOf(h);

    // No header, another scheme, a bare token and a scheme without a token.
    for (const authorization of [null, `Bearer ${pair.accessToken}`, pair.accessToken, "DPoP", `Basic ${pair.accessToken}`, `DPoP ${pair.accessToken} extra`]) {
      const detail = await expectProblem(await h.exchange({ pair, bound, member, authorization }), 401, "Invalid access token");
      expect(detail).toBe("The request carries no access token after the scheme DPoP.");
    }
  });

  test("GTW-47: a request of another method is refused with 405", async () => {
    const h = await harness();

    const wrongMethod = await fetch(`${h.base}/v1/token`, { method: "GET", headers: { authorization: "DPoP a.b.c" } });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
  });

  test("GTW-53: an ID token that is not valid for the issuer of the access token is refused with 401 Invalid ID token", async () => {
    const h = await harness();
    const { bound, member } = await memberOf(h);
    const cases: TokenChanges[] = [
      { claims: { iss: "https://other.test" } },
      { claims: { aud: "other" } },
      { claims: { exp: NOW + 3601 } },
      { claims: { iat: NOW + 60, exp: NOW + 360 } },
      { claims: { exp: NOW - 1 } },
      { header: { typ: "JWT" } },
      { header: { typ: "logout+jwt" } },
      { header: { alg: "RS512" } },
    ];
    for (const id of cases) {
      const pair = await h.authentik.pair("a1", bound.jwk, "refresh", { id });
      await expectProblem(await h.exchange({ pair, bound, member }), 401, "Invalid ID token");
    }
    const pair = await h.authentik.pair("a1", bound.jwk, "refresh");
    const tokens = { accessToken: pair.accessToken, idToken: withChangedSignature(pair.idToken) };
    await expectProblem(await h.exchange({ pair: tokens, bound, member }), 401, "Invalid ID token");
  });

  test("GTW-55: an ID token without a cnf claim is refused with 401 Unbound token", async () => {
    const h = await harness();
    const { bound, member } = await memberOf(h);
    const detail = await expectProblem(
      await h.exchange({ pair: await h.authentik.pair("a1", bound.jwk, "refresh", { id: { claims: { cnf: undefined } } }), bound, member }),
      401,
      "Unbound token",
    );
    expect(detail).toBe("The ID token is not bound to a key.");
    for (const cnf of [null, {}, "a string", []]) {
      const pair = await h.authentik.pair("a1", bound.jwk, "refresh", { id: { claims: { cnf } } });
      await expectProblem(await h.exchange({ pair, bound, member }), 401, "Unbound token");
    }
  });

  test("GTW-56: a cnf claim with a key that the gateway does not accept is refused with 401 Unsupported binding key, and a jkt alone binds the pair to its key", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member } = await memberOf(h);
    const other = await createBoundKey();
    const bytes = (length: number): string => Buffer.alloc(length, 0xff).toString("base64url");
    // A `cnf` claim holds the key in `jwk`, in `jkt`, or in both.
    const cases: unknown[] = [
      { jwk: member.jwk },
      { jwk: { kty: "EC", crv: "P-256", x: bound.jwk.x } },
      { jwk: { kty: "RSA", e: "AQAB" } },
      { jwk: { ...bound.jwk, d: "cHJpdmF0ZS1rZXk" } },
      { jkt: "not-a-thumbprint" },
      { jkt: bound.thumbprint, jwk: { ...bound.jwk, crv: "P-384" } },
      // A `jwk` and a `jkt` of different keys.
      { jkt: bound.thumbprint, jwk: other.jwk },
      // An unknown curve, a coordinate that is too short, and a coordinate that is outside of the curve P-521.
      { jwk: { ...bound.jwk, crv: "P-192" } },
      { jwk: { ...bound.jwk, x: bytes(31) } },
      { jwk: { kty: "EC", crv: "P-521", x: bytes(66), y: bytes(66) } },
      // An RSA key below 2048 bits, and RSA keys with an exponent that is even or 1.
      { jwk: { kty: "RSA", n: bytes(255), e: "AQAB" } },
      { jwk: { kty: "RSA", n: bytes(256), e: "Ag" } },
      { jwk: { kty: "RSA", n: bytes(256), e: "AQ" } },
    ];
    for (const cnf of cases) {
      const pair = await h.authentik.pair("a1", bound.jwk, "refresh", { id: { claims: { cnf } } });
      await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1" }), 401, "Unsupported binding key");
    }

    // A `jkt` alone is accepted, and the key of the binding proof must have that key thumbprint.
    const thumbprintOnly = await h.authentik.pair("a1", bound.jwk, "refresh", { id: { claims: { cnf: { jkt: bound.thumbprint } } } });
    expect((await h.exchange({ pair: thumbprintOnly, bound, member, deviceId: "d1" })).status).toBe(200);
    const otherProof = await other.proof(
      { method: "POST", url: EXCHANGE_URL, token: thumbprintOnly.accessToken, signatureJkt: member.thumbprint },
      h.clock,
    );
    await expectProblem(
      await h.exchange({ pair: thumbprintOnly, bound, member, deviceId: "d1", bindingProof: otherProof }),
      401,
      "Invalid binding proof",
    );
    // A `jwk` and a `jkt` of the same key.
    const both = await h.authentik.pair("a1", bound.jwk, "refresh", { id: { claims: { cnf: { jwk: bound.jwk, jkt: bound.thumbprint } } } });
    expect((await h.exchange({ pair: both, bound, member, deviceId: "d1" })).status).toBe(200);

    // A public key of every supported type: an EC key of every curve and an RSA key.
    for (const options of [{ crv: "P-256" as const }, { crv: "P-384" as const }, { crv: "P-521" as const }, { kty: "RSA" as const }]) {
      const key = await createBoundKey(options);
      const pair = await h.authentik.pair("a1", key.jwk, "refresh");
      expect((await h.exchange({ pair, bound: key, member, deviceId: "d1" })).status).toBe(200);
    }
  });

  test("GTW-57: tokens whose jti claims are absent or differ are refused with 401 Unpaired tokens", async () => {
    const h = await harness();
    const { bound, member } = await memberOf(h);
    const cases: { access?: TokenChanges; id?: TokenChanges }[] = [
      { access: { claims: { jti: "another-jti" } } },
      { id: { claims: { jti: "another-jti" } } },
      { access: { claims: { jti: undefined } } },
      { id: { claims: { jti: undefined } } },
      { access: { claims: { jti: "" } } },
    ];
    for (const changes of cases) {
      const pair = await h.authentik.pair("a1", bound.jwk, "refresh", changes);
      await expectProblem(await h.exchange({ pair, bound, member }), 401, "Unpaired tokens");
    }
  });

  test("GTW-58: tokens whose sub claims differ are refused with 401 Subject mismatch", async () => {
    const h = await harness();
    const { bound, member } = await memberOf(h);
    const pair = await h.authentik.pair("a1", bound.jwk, "refresh", { id: { claims: { sub: "a2" } } });
    await expectProblem(await h.exchange({ pair, bound, member }), 401, "Subject mismatch");
  });

  test("GTW-54: an issuer whose keys cannot be read gives 503 Issuer unavailable", async () => {
    const first = await createAuthentikIssuer({ now: () => NOW });
    const h = await harness(
      {
        TOKEN_EXCHANGE_ISSUERS: JSON.stringify([
          { issuer: "https://unreachable.test", audience: "tukyr", token_types: ["JWT"] },
          { issuer: first.url, audience: "tukyr", token_types: ["JWT"] },
        ]),
      },
      {
        authentik: first,
        fetch: ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.startsWith("https://unreachable.test")) return Promise.reject(new Error("The issuer is unreachable."));
          return fetch(input, init);
        }) as typeof fetch,
      },
    );

    const bound = await createBoundKey();
    const member = await createMemberKey();
    // The token names the listed issuer whose keys cannot be read.
    const unreachable = await h.authentik.pair("a1", bound.jwk, "refresh", { access: { claims: { iss: "https://unreachable.test" } } });
    const detail = await expectProblem(await h.exchange({ pair: unreachable, bound, member }), 503, "Issuer unavailable");
    expect(detail).toBe("The metadata of the token issuer cannot be read.");

    // The other listed issuer is read at the start: its pairs are exchanged.
    const readable = await h.authentik.pair("p1", bound.jwk, "refresh");
    expect((await h.exchange({ pair: readable, bound, member })).status).toBe(200);
  });

  test("GTW-59: a binding proof that fails a check is refused with 401 Invalid binding proof", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member, pair } = await memberOf(h);
    const other = await createBoundKey();
    const target = { method: "POST", url: EXCHANGE_URL, token: pair.accessToken, signatureJkt: member.thumbprint };
    const proofs: string[] = [
      await other.proof(target, h.clock),
      await bound.proof({ ...target, url: `${ORIGIN}/v1/other` }, h.clock),
      await bound.proof({ ...target, method: "GET" }, h.clock),
      await bound.proof({ ...target, token: pair.idToken }, h.clock),
      await bound.proof({ ...target, signatureJkt: "short" }, h.clock),
      await bound.proof(target, h.clock, { claims: { iat: NOW - 61 } }),
      await bound.proof(target, h.clock, { claims: { iat: NOW + 1 } }),
      await bound.proof(target, h.clock, { claims: { signature_jkt: undefined } }),
      await bound.proof(target, h.clock, { header: { typ: "JWT" } }),
      await bound.proof(target, h.clock, { header: { alg: "ES384" } }),
      await bound.proof(target, h.clock, { header: { alg: "none" } }),
      await bound.proof(target, h.clock, { header: { crit: ["b64"] } }),
      withChangedSignature(await bound.proof(target, h.clock)),
      "not.a.proof",
    ];
    for (const bindingProof of proofs) {
      await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1", bindingProof }), 401, "Invalid binding proof");
    }

    // A binding proof that was used is refused: the same proof a second time.
    const used = await bound.proof(target, h.clock);
    expect((await h.exchange({ pair, bound, member, deviceId: "d1", bindingProof: used })).status).toBe(200);
    await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1", bindingProof: used }), 401, "Invalid binding proof");
  });

  test("GTW-60: a signature proof that is absent or fails a check is refused with 401 Invalid signature proof", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member, pair } = await memberOf(h);
    const other = await createMemberKey();
    const target = { method: "POST", url: EXCHANGE_URL, token: pair.accessToken };
    const proofs: (string | null)[] = [
      null,
      await other.proof(target, h.clock),
      await member.proof({ ...target, method: "GET" }, h.clock),
      await member.proof({ ...target, url: `${ORIGIN}/v1/other` }, h.clock),
      await member.proof({ ...target, token: pair.idToken }, h.clock),
      await member.proof(target, h.clock, { iat: NOW - 61 }),
      await member.proof(target, h.clock, { jti: "" }),
      await member.proof(target, h.clock, { ath: "not-the-hash" }),
      withChangedSignature(await member.proof(target, h.clock)),
    ];
    for (const signatureProof of proofs) {
      await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1", signatureProof }), 401, "Invalid signature proof");
    }

    // A signature proof that was used is refused, and the two proofs share one list of used jti values.
    const bindingTarget = { ...target, signatureJkt: member.thumbprint };
    const bindingProof = await bound.proof(bindingTarget, h.clock);
    const signatureProof = await member.proof(target, h.clock);
    expect((await h.exchange({ pair, bound, member, deviceId: "d1", bindingProof, signatureProof })).status).toBe(200);
    // A new binding proof with the signature proof whose jti was used before.
    const freshBinding = await bound.proof(bindingTarget, h.clock);
    await expectProblem(
      await h.exchange({ pair, bound, member, deviceId: "d1", bindingProof: freshBinding, signatureProof }),
      401,
      "Invalid signature proof",
    );
    // A binding proof and a signature proof with the same jti: the second proof is a replay of the first.
    const jti = crypto.randomUUID();
    const sameJti = await bound.proof(bindingTarget, h.clock, { claims: { jti } });
    const sameJtiSignature = await member.proof(target, h.clock, { jti });
    await expectProblem(
      await h.exchange({ pair, bound, member, deviceId: "d1", bindingProof: sameJti, signatureProof: sameJtiSignature }),
      401,
      "Invalid signature proof",
    );
    // A used jti is forgotten after 60 seconds: a new binding proof with the same jti is accepted.
    h.clock.advance(61);
    const later = await bound.proof(bindingTarget, h.clock, { claims: { jti } });
    const laterSignature = await member.proof(target, h.clock);
    expect((await h.exchange({ pair, bound, member, deviceId: "d1", bindingProof: later, signatureProof: laterSignature })).status).toBe(200);
  });

  test("GTW-61: the exchange stops at the first failed check", async () => {
    // A request that fails several checks is answered with the reason of the first failed check of the order.
    const cases: {
      name: string;
      overrides?: Record<string, string | undefined>;
      prepare?: (h: Harness, input: { pair: AuthentikPair; bound: BoundKey; member: MemberKey }) => Promise<void>;
      request: (h: Harness, input: { pair: AuthentikPair; bound: BoundKey; member: MemberKey }) => Promise<Response>;
      status: number;
      title: string;
    }[] = [
      {
        name: "the form of the body before the access token of the header",
        request: (h, input) => h.exchange({ ...input, authorization: null, body: "not json" }),
        status: 400,
        title: "Invalid exchange request",
      },
      {
        name: "the access token of the header before the token pair",
        request: (h, input) =>
          h.exchange({ ...input, pair: { accessToken: withChangedSignature(input.pair.accessToken), idToken: input.pair.idToken }, authorization: null }),
        status: 401,
        title: "Invalid access token",
      },
      {
        name: "the token pair before the proofs",
        request: (h, input) =>
          h.exchange({
            ...input,
            pair: { accessToken: withChangedSignature(input.pair.accessToken), idToken: input.pair.idToken },
            bindingProof: "not.a.proof",
            signatureProof: "not.a.proof",
          }),
        status: 401,
        title: "Invalid access token",
      },
      {
        name: "the cnf claim of the ID token before the signature proof",
        request: async (h, input) =>
          h.exchange({
            ...input,
            pair: await h.authentik.pair("a1", input.bound.jwk, "refresh", { id: { claims: { cnf: undefined } } }),
            signatureProof: null,
          }),
        status: 401,
        title: "Unbound token",
      },
      {
        name: "the binding proof before the signature proof",
        request: (h, input) => h.exchange({ ...input, bindingProof: "not.a.proof", signatureProof: "not.a.proof" }),
        status: 401,
        title: "Invalid binding proof",
      },
      {
        name: "the signature proof before the device",
        request: (h, input) => h.exchange({ ...input, deviceId: "unknown", signatureProof: "not.a.proof" }),
        status: 401,
        title: "Invalid signature proof",
      },
      {
        name: "the rate limit before the revocation",
        overrides: { TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1" },
        prepare: async (h, input) => {
          await devices(h);
          expect((await h.exchange({ ...input, deviceId: "d1" })).status).toBe(200);
          expect((await h.operator("POST", "/v1/accounts/a1/revocation")).status).toBe(204);
        },
        request: (h, input) => h.exchange({ ...input, deviceId: "d1" }),
        status: 429,
        title: "Too Many Requests",
      },
      {
        name: "the revocation before the device",
        prepare: async (h) => {
          expect((await h.operator("POST", "/v1/accounts/a1/revocation")).status).toBe(204);
        },
        request: (h, input) => h.exchange({ ...input, deviceId: "d9" }),
        status: 403,
        title: "Account revoked",
      },
    ];
    for (const item of cases) {
      const h = await harness(item.overrides ?? {});
      const input = await memberOf(h);
      if (item.prepare !== undefined) await item.prepare(h, input);
      const response = await item.request(h, input);
      await expectProblem(response, item.status, item.title);
    }

    // The limit of an account is taken only after both proofs passed: requests without the keys of the account do not use up its limit.
    const h = await harness({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1" });
    await devices(h);
    const { bound, member, pair } = await memberOf(h);
    const other = await createMemberKey();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expectProblem(
        await h.exchange({
          pair,
          bound,
          member,
          deviceId: "d1",
          signatureProof: await other.proof({ method: "POST", url: EXCHANGE_URL, token: pair.accessToken }, h.clock),
        }),
        401,
        "Invalid signature proof",
      );
    }
    expect((await h.exchange({ pair, bound, member, deviceId: "d1" })).status).toBe(200);
    await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1" }), 429, "Too Many Requests");
  });

  test("GTW-63: a revoked account is refused with 403 Account revoked", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member, pair } = await memberOf(h);
    const registration = await minted(await h.exchange({ pair, bound, member, deviceId: "d1", purpose: "device_registration" }));
    // The gateway accepts the registration token and refuses the empty body.
    expect((await h.call("POST", "/v1/devices", registration.token, member)).status).toBe(400);
    expect((await h.operator("POST", "/v1/accounts/a1/revocation")).status).toBe(204);

    // A registration token that the gateway minted before the revocation is refused as well.
    expect((await h.call("POST", "/v1/devices", registration.token, member)).status).toBe(401);

    const detail = await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1" }), 403, "Account revoked");
    expect(detail).toBe("The account of the token pair is revoked.");
  });

  test("GTW-64: a device that is not a client device of the account is refused with 403 Device not permitted", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member, pair } = await memberOf(h);

    // A device of another account, a notifier and a device that is not registered.
    for (const deviceId of ["d2", "n1", "d9"]) {
      const detail = await expectProblem(await h.exchange({ pair, bound, member, deviceId }), 403, "Device not permitted");
      expect(detail).toBe("The device is not a client device of the account of the token pair.");
    }
    // A device of the account is permitted.
    expect((await h.exchange({ pair, bound, member, deviceId: "d1" })).status).toBe(200);
  });

  test("GTW-65: a service without a rule of the publish policy is refused with 403 Service not permitted", async () => {
    const h = await harness();
    const { bound, member, pair } = await memberOf(h);

    for (const deviceId of [undefined, null]) {
      const detail = await expectProblem(await h.exchange({ pair, bound, member, deviceId }), 403, "Service not permitted");
      expect(detail).toBe("No rule of the publish policy names the service of the account of the token pair.");
    }

    // The publish policy of the test environment names the service `p1`: its pair is exchanged for the token of the service.
    const service = await memberOf(h, "refresh", "p1");
    const { token } = await minted(await h.exchange({ pair: service.pair, bound: service.bound, member: service.member }));
    const live = await h.connect();
    expect(await h.authenticate(live, token, service.member)).toMatchObject({ type: "authenticated", account: "p1", device_id: null });
    live.close();
  });

  test("GTW-62: an account that exceeds its exchange requests per minute gets 429 with Retry-After", async () => {
    const h = await harness({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "2" });
    await devices(h);
    const { bound, member, pair } = await memberOf(h);

    expect((await h.exchange({ pair, bound, member, deviceId: "d1" })).status).toBe(200);
    expect((await h.exchange({ pair, bound, member, deviceId: "d1" })).status).toBe(200);

    const refused = await h.exchange({ pair, bound, member, deviceId: "d1" });
    const detail = await expectProblem(refused, 429, "Too Many Requests");
    expect(detail).toBe("The account exceeds 2 token exchange requests per minute.");
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(refused.headers.get("cache-control")).toBe("no-store");

    // The limit is that of one account: another account is exchanged.
    const other = await memberOf(h, "refresh", "a2");
    expect((await h.exchange({ pair: other.pair, bound: other.bound, member: other.member, deviceId: "d2" })).status).toBe(200);

    // The window is the minute that ends at the request.
    h.clock.advance(59);
    await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1" }), 429, "Too Many Requests");
    h.clock.advance(1);
    expect((await h.exchange({ pair, bound, member, deviceId: "d1" })).status).toBe(200);
  });

  test("GTW-84: a store that cannot tell gives 500", async () => {
    const h = await harness();
    await devices(h);
    const { bound, member, pair } = await memberOf(h);

    // The record of the revocation of the account is a directory: the store cannot read it.
    mkdirSync(join(h.dataDir(), "revocation", "a1"), { recursive: true });
    await expectProblem(await h.exchange({ pair, bound, member, deviceId: "d1" }), 500, "Internal Server Error");

    // The record of a device of another account is a directory: the store cannot read it.
    mkdirSync(join(h.dataDir(), "device", "a2%2Fd9"), { recursive: true });
    const other = await memberOf(h, "refresh", "a2");
    await expectProblem(await h.exchange({ pair: other.pair, bound: other.bound, member: other.member, deviceId: "d9" }), 500, "Internal Server Error");
  });

  test("GTW-67 GTW-70 SES-43: after a restart with the same data directory a minted token of the earlier process is refused, and a new exchange works", async () => {
    const first = await harness();
    await devices(first);
    const { bound, member, pair } = await memberOf(first);
    const { token } = await minted(await first.exchange({ pair, bound, member, deviceId: "d1" }));
    expect((await first.call("GET", "/v1/accounts/a1/grants", token, member)).status).toBe(200);
    await first.finish();

    // The key of the gateway lives only in the memory of the process: the data directory holds no key that
    // verifies the token, so the token of the earlier process is refused at a route and at a session.
    const second = await harness({}, { previous: first });
    expect((await second.call("GET", "/v1/accounts/a1/grants", token, member)).status).toBe(401);
    expect(await sessionRefused(second, token, member, "d1")).toBe(4401);

    // The devices of the data directory are still there: a new exchange works and its token is accepted.
    const next = await memberOf(second);
    const exchanged = await minted(await second.exchange({ pair: next.pair, bound: next.bound, member: next.member, deviceId: "d1" }));
    expect(exchanged.token).not.toBe(token);
    expect((await second.call("GET", "/v1/accounts/a1/grants", exchanged.token, next.member)).status).toBe(200);
    const live = await second.connect();
    expect(await second.authenticate(live, exchanged.token, next.member, "d1")).toMatchObject({ type: "authenticated", account: "a1" });
    live.close();
  });

  test("GTW-44 GTW-72: without TOKEN_EXCHANGE_ISSUERS the path /v1/token is an unknown path", async () => {
    const h = await harness({
      TOKEN_EXCHANGE_ISSUERS: undefined,
      TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: undefined,
      OIDC_SIGNIN_SCOPES: undefined,
      OIDC_SIGNIN_CODE_HASH_CLAIM: undefined,
    });
    const response = await fetch(`${h.base}/v1/token`, { method: "POST", body: "{}" });
    expect(response.status).toBe(404);
    expect(record(await response.json()).title).toBe("Not Found");
    expect((await fetch(`${h.base}/v1/token`)).status).toBe(404);
    await h.finish();
    // The other settings of the exchange change nothing.
    const withLimit = await harness({ TOKEN_EXCHANGE_ISSUERS: undefined, TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "5" });
    expect((await fetch(`${withLimit.base}/v1/token`, { method: "POST", body: "{}" })).status).toBe(404);
  });

  test("GTW-73: with TOKEN_EXCHANGE_ISSUERS and without a public origin the gateway refuses to start and names PUBLIC_ORIGIN", async () => {
    const environment = createTestEnv({
      PORT: "0",
      TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: "https://issuer.test", audience: "tukyr" }]),
    });
    const webApp = createWebAppFixture();
    try {
      const outcome = await startGateway(environment.env, { clock: { now: () => NOW }, webAppDir: webApp.dir, fetch: unreachable });
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The start is not a failure.");
      expect(outcome.reason).toBe("invalid");
      expect(outcome.message).toBe("Missing or invalid settings: PUBLIC_ORIGIN.");
    } finally {
      environment.cleanup();
      webApp.cleanup();
    }
  });

  test("GTW-74: with a public origin that is a listed issuer the gateway refuses to start", async () => {
    const environment = createTestEnv({
      PORT: "0",
      TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: ORIGIN, audience: "tukyr" }]),
    });
    const webApp = createWebAppFixture();
    try {
      const outcome = await startGateway(environment.env, {
        clock: { now: () => NOW },
        webAppDir: webApp.dir,
        publicOrigin: ORIGIN,
        fetch: unreachable,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.kind !== "failure") throw new Error("The start is not a failure.");
      expect(outcome.reason).toBe("invalid");
      expect(outcome.message).toBe("Missing or invalid settings: PUBLIC_ORIGIN. The public origin of the gateway must not be an issuer of the token exchange.");
    } finally {
      environment.cleanup();
      webApp.cleanup();
    }
  });

  test("GTW-71: no refusal after the pair is read names the subject of the pair, in its title or in its detail", async () => {
    const subject = "subject-of-the-pair";
    const device = "d1";
    // Every refusal that the exchange gives after it read the pair, each with the gateway that reaches it.
    const cases: {
      refusal: string;
      status: number;
      title: string;
      overrides?: Record<string, string | undefined>;
      prepare?: (h: Harness) => Promise<void>;
      request: (h: Harness, input: { pair: AuthentikPair; bound: BoundKey; member: MemberKey }) => Promise<Response>;
    }[] = [
      {
        refusal: "a binding proof that is not valid",
        status: 401,
        title: "Invalid binding proof",
        request: (h, input) => h.exchange({ ...input, bindingProof: "not.a.proof" }),
      },
      {
        refusal: "a signature proof that is absent",
        status: 401,
        title: "Invalid signature proof",
        request: (h, input) => h.exchange({ ...input, signatureProof: null }),
      },
      {
        refusal: "the limit of the account",
        status: 429,
        title: "Too Many Requests",
        overrides: { TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1" },
        prepare: async (h) => {
          await h.register(subject, device, await createMemberKey());
        },
        request: async (h, input) => {
          expect((await h.exchange({ ...input, deviceId: device })).status).toBe(200);
          return h.exchange({ ...input, deviceId: device });
        },
      },
      {
        refusal: "a revoked account",
        status: 403,
        title: "Account revoked",
        prepare: async (h) => {
          expect((await h.operator("POST", `/v1/accounts/${subject}/revocation`)).status).toBe(204);
        },
        request: (h, input) => h.exchange({ ...input, deviceId: device }),
      },
      {
        refusal: "a device that is not a client device of the account",
        status: 403,
        title: "Device not permitted",
        request: (h, input) => h.exchange({ ...input, deviceId: "d9" }),
      },
      {
        refusal: "a service that no rule of the publish policy names",
        status: 403,
        title: "Service not permitted",
        request: (h, input) => h.exchange({ ...input, deviceId: null }),
      },
      {
        refusal: "a store that cannot tell whether the account is revoked",
        status: 500,
        title: "Internal Server Error",
        prepare: async (h) => {
          mkdirSync(join(h.dataDir(), "revocation", subject), { recursive: true });
        },
        request: (h, input) => h.exchange({ ...input, deviceId: device }),
      },
      {
        refusal: "a store that cannot tell whether the device is a client device of the account",
        status: 500,
        title: "Internal Server Error",
        prepare: async (h) => {
          mkdirSync(join(h.dataDir(), "device", `${subject}%2F${device}`), { recursive: true });
        },
        request: (h, input) => h.exchange({ ...input, deviceId: device }),
      },
    ];

    for (const { refusal, status, title, overrides, prepare, request } of cases) {
      const h = await harness(overrides ?? {});
      if (prepare !== undefined) await prepare(h);
      const input = await memberOf(h, "refresh", subject);

      const response = await request(h, input);

      expect(response.status).toBe(status);
      const body = record(await response.json());
      // The refusal tells why the request is refused, and it does not tell who asked.
      expect(String(body.title), refusal).not.toContain(subject);
      expect(String(body.detail), refusal).not.toContain(subject);
      expect(body.title).toBe(title);
    }
  });
});

/** A function that reads nothing, for a start that must not ask the token issuer of the test environment. */
const unreachable = ((): Promise<Response> => Promise.reject(new Error("The issuer is unreachable."))) as unknown as typeof fetch;
