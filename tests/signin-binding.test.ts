/**
 * The bound sign-in of the web app.
 *
 * The tests of this file run the sign-in against an authorization endpoint and
 * a token endpoint that behave like authentik:
 *
 * - the authorization endpoint refuses the scope `bound_key` without the
 *   parameter `dpop_jkt`, and it refuses `dpop_jkt` without that scope. It
 *   issues a code that is bound to the key of `dpop_jkt` and to the nonce of
 *   the request;
 * - the token endpoint checks the proof of possession of the request: its
 *   signature, its method, its URL, its time, its key thumbprint, which must
 *   be the thumbprint of the code, and its claim `c_s256`, which must be the
 *   hash of the code. It answers with the token pair of the authentik fixture,
 *   whose ID token names the key of the proof in its `cnf` claim and carries
 *   the nonce of the code.
 *
 * The token endpoint of a sign-in without `bound_key` answers as the token
 * endpoint of `tests/signin.test.ts`: with a connection token that is bound to
 * the key of the proof.
 *
 * A test changes the tokens of the answer, and it reads the session, the
 * answers and the requests of the sign-in.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { problem } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import {
  finishSignin,
  signinAnswer,
  signinProof,
  signinThumbprint,
  startSignin,
  type SigninRequest,
  type SigninSession,
} from "../src/webapp/signin.ts";
import {
  createAuthentikIssuer,
  createBoundKey,
  type AuthentikIssuer,
  type TokenChanges,
} from "./fixtures/authentik.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const CALLBACK = `${ORIGIN}/auth/callback`;
const ACCOUNT = "a1";

/** The paths of the sign-in. */
const LOGIN_PATH = "/auth/login";
const CALLBACK_PATH = "/auth/callback";

/** The lifetime of a token of the authentik fixture, in seconds. */
const LIFETIME_SECONDS = 300;

/** The scopes of the bound sign-in of the tests. */
const BOUND_SCOPES = "tukyr bound_key";

/** The settings of a bound sign-in, without the addresses of the issuer. */
const BOUND_SETTINGS: Record<string, string> = {
  OIDC_SIGNIN_SCOPES: BOUND_SCOPES,
  OIDC_SIGNIN_CODE_HASH_CLAIM: "c_s256",
};

/** A clock that only a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

function manualClock(): ManualClock {
  let now = NOW;
  return {
    now(): number {
      return now;
    },
    advance(seconds: number): void {
      now += seconds;
    },
  };
}

/** A token request that the test token endpoint recorded. */
interface RecordedTokenRequest {
  url: string;
  method: string;
  headers: Headers;
  body: URLSearchParams;
}

/** The proof of possession of a token request, after its check. */
type CheckedProof =
  | {
      ok: true;
      htm: string;
      htu: string;
      iat: number;
      jti: string;
      thumbprint: string;
      jwk: Record<string, unknown>;
      c_s256: unknown;
    }
  | { ok: false; reason: string };

/** An authorization code that the test authorization endpoint issued. */
interface AuthorizationCode {
  code: string;
  nonce: string;
  /** The key thumbprint that the code is bound to, or `null` for a code without a binding. */
  dpopJkt: string | null;
  challenge: string;
}

/** What the token endpoint of a test answers. */
interface TokenAnswer {
  /** The subject of the tokens: `a1` by default. */
  subject?: string;
  /** The changes to the header and the claims of each token of the pair. */
  changes?: { access?: TokenChanges; id?: TokenChanges };
  /** The answer holds no ID token. */
  withoutIdToken?: boolean;
  /** The pair is the pair of the foreign issuer. */
  foreign?: boolean;
  /** The key of the `cnf` claim of the ID token, if it is not the key of the proof. */
  boundKey?: unknown;
  /** The connection token of a sign-in without a binding has no `cnf` claim. */
  withoutBinding?: boolean;
}

/** A gateway with its issuer, its endpoints and its sign-in. */
interface TestGateway {
  config: Config;
  router: Router;
  keys: CryptoKeyPair;
  pending: Map<string, SigninRequest>;
  sessions: SigninSession[];
  /** The codes that the test authorization endpoint issued. */
  codes: Map<string, AuthorizationCode>;
  tokenRequests: RecordedTokenRequest[];
  /** The addresses of the issuer that the sign-in read, without the token endpoint. */
  reads: string[];
  /** What the token endpoint answers. */
  answer: TokenAnswer;
  /** The issuer whose pair a test answers with, if it is not the issuer of the gateway. */
  foreign: AuthentikIssuer | null;
  /** Tells whether the metadata and the keys of the issuer can be read. */
  readable: boolean;
  /** The fetch function of the sign-in: the test token endpoint and the issuer. */
  fetchFn: typeof fetch;
  environment: TestEnv;
  issuer: AuthentikIssuer | TestIssuer;
}

/** A sign-in from the login to its callback. */
interface Signin {
  login: Response;
  /** The value of the header `Cookie` of the browser that started the sign-in. */
  cookie: string;
  /** The redirect of `/auth/login` to the authorization endpoint. */
  location: URL;
  /** The sign-in request that the redirect started. */
  request: SigninRequest;
  /** The answer of the test authorization endpoint to that redirect. */
  authorized: Response;
  /** The answer of `/auth/callback`, or `null` if the authorization endpoint issued no code. */
  callback: Response | null;
  session: SigninSession | undefined;
}

/** The base64url of the SHA-256 hash of a text. */
function sha256(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

/** The JSON object of a base64url part, or `null` if the part is not such an object. */
function decode(part: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** The SHA-256 thumbprint of a public key (RFC 7638). */
function thumbprint(jwk: Record<string, unknown>): string {
  return sha256(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));
}

/** The thumbprint of the public key of the sign-in of a gateway. */
async function signinKeyThumbprint(gateway: TestGateway): Promise<string> {
  const exported = await crypto.subtle.exportKey("jwk", gateway.keys.publicKey);
  return thumbprint({ crv: exported.crv, kty: exported.kty, x: exported.x, y: exported.y });
}

/** The status, the headers and the body of an answer as one text. */
async function answerText(answer: Response): Promise<string> {
  return `${answer.status}\n${JSON.stringify([...answer.headers])}\n${await answer.text()}`;
}

let clock: ManualClock;
let gateways: TestGateway[];

beforeEach(() => {
  clock = manualClock();
  gateways = [];
});

afterEach(async () => {
  for (const gateway of gateways) {
    await gateway.issuer.close();
    if (gateway.foreign !== null) await gateway.foreign.close();
    gateway.environment.cleanup();
  }
});

/**
 * Starts a gateway for a sign-in whose settings are replaced.
 *
 * A sign-in whose scopes hold `bound_key` runs against the authentik fixture,
 * which signs its token pairs with RS256. Every other sign-in runs against
 * the test issuer, which signs connection tokens with ES256.
 *
 * `otherIssuers` are the issuers that the exchange lists besides the issuer
 * of the sign-in, and `listedFirst` are the issuers that it lists before the
 * issuer of the sign-in.
 */
async function openGateway(
  overrides: Record<string, string | undefined> = {},
  otherIssuers: string[] = [],
  listedFirst: string[] = [],
): Promise<TestGateway> {
  const scopes = Object.hasOwn(overrides, "OIDC_SIGNIN_SCOPES") ? overrides.OIDC_SIGNIN_SCOPES ?? "" : BOUND_SCOPES;
  const bound = scopes.split(" ").includes("bound_key");
  const issuer = bound ? await createAuthentikIssuer(clock) : await createTestIssuer(clock);
  const origin = new URL(issuer.url).origin;
  const entry = (url: string): { issuer: string; audience: string; token_types: string[] } => ({
    issuer: url,
    audience: "tukyr",
    token_types: ["JWT"],
  });
  const environment = createTestEnv({
    OIDC_ISSUER: issuer.url,
    OIDC_ALGORITHMS: bound ? "RS256" : "ES256",
    OIDC_AUTHORIZATION_ENDPOINT: bound ? `${origin}/application/o/authorize/` : `${issuer.url}/authorize`,
    OIDC_TOKEN_ENDPOINT: bound ? `${origin}/application/o/token/` : `${issuer.url}/token`,
    OIDC_REDIRECT_URI: CALLBACK,
    TOKEN_EXCHANGE_ISSUERS: bound
      ? JSON.stringify([...listedFirst.map(entry), entry(issuer.url), ...otherIssuers.map(entry)])
      : undefined,
    ...BOUND_SETTINGS,
    ...overrides,
  });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") {
    throw new Error(`The environment of the test is not valid: ${loaded.kind === "failure" ? loaded.message : loaded.cause}`);
  }
  const config = loaded.value;

  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const gateway: TestGateway = {
    config,
    router: createRouter(),
    keys,
    pending: new Map(),
    sessions: [],
    codes: new Map(),
    tokenRequests: [],
    reads: [],
    answer: {},
    foreign: null,
    readable: true,
    fetchFn: (() => Promise.reject(new Error("The fetch function is not set."))) as unknown as typeof fetch,
    environment,
    issuer,
  };

  // The token endpoint is a test endpoint that records its request. Every
  // other address, the metadata of the issuer and its keys, is the issuer.
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.href !== config.oidcTokenEndpoint) {
      gateway.reads.push(url.href);
      if (!gateway.readable) return Promise.resolve(new Response(null, { status: 503 }));
      return fetch(input, init);
    }
    const recorded: RecordedTokenRequest = {
      url: url.href,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: new URLSearchParams(typeof init?.body === "string" ? init.body : ""),
    };
    gateway.tokenRequests.push(recorded);
    return answerTokenRequest(gateway, recorded);
  }) as unknown as typeof fetch;

  gateway.fetchFn = fetchFn;
  gateway.router.add("GET", LOGIN_PATH, async (request) => {
    const outcome = startSignin(request, config, clock, keys, gateway.pending, await signinThumbprint(config, keys));
    if (outcome.ok) return outcome.value;
    return problem(503, "Sign-in unavailable", outcome.kind === "failure" ? outcome.message : "unknown");
  });
  gateway.router.add("GET", CALLBACK_PATH, async (request) => {
    const outcome = await finishSignin(request, config, clock, keys, fetchFn, gateway.pending);
    if (outcome.ok) gateway.sessions.push(outcome.value);
    return signinAnswer(outcome);
  });
  gateways.push(gateway);
  return gateway;
}

/**
 * Checks the proof of possession of a token request the way an issuer does.
 *
 * The check verifies the signature with the public key of the header of the
 * proof, and it reads the claims `htm`, `htu`, `iat`, `jti` and `c_s256`.
 */
async function checkProof(proof: string | null, htu: string, now: number): Promise<CheckedProof> {
  if (proof === null) return { ok: false, reason: "missing" };
  const parts = proof.split(".");
  const headerPart = parts[0];
  const payloadPart = parts[1];
  const signaturePart = parts[2];
  if (parts.length !== 3 || headerPart === undefined || payloadPart === undefined || signaturePart === undefined) {
    return { ok: false, reason: "malformed" };
  }
  const header = decode(headerPart);
  const payload = decode(payloadPart);
  if (header === null || payload === null) return { ok: false, reason: "malformed" };
  if (header.typ !== "dpop+jwt" || header.alg !== "ES256") return { ok: false, reason: "header" };

  const jwk = header.jwk;
  if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) return { ok: false, reason: "key" };
  const key = jwk as Record<string, unknown>;
  if (key.kty !== "EC" || key.crv !== "P-256") return { ok: false, reason: "key" };

  let verified = false;
  try {
    const publicKey = await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, [
      "verify",
    ]);
    verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      Buffer.from(signaturePart, "base64url"),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    return { ok: false, reason: "key" };
  }
  if (!verified) return { ok: false, reason: "signature" };

  const { htm, iat, jti } = payload;
  if (typeof htm !== "string" || typeof iat !== "number" || typeof jti !== "string" || jti === "") {
    return { ok: false, reason: "claims" };
  }
  if (htm !== "POST" || payload.htu !== htu || iat !== now) return { ok: false, reason: "claims" };
  return { ok: true, htm, htu, iat, jti, thumbprint: thumbprint(key), jwk: key, c_s256: payload.c_s256 };
}

/** The answer of the test token endpoint to a recorded request. */
async function answerTokenRequest(gateway: TestGateway, recorded: RecordedTokenRequest): Promise<Response> {
  const { config, answer } = gateway;
  const refuse = (error: string): Response => Response.json({ error }, { status: 400 });
  const code = gateway.codes.get(recorded.body.get("code") ?? "");
  if (code === undefined) return refuse("invalid_grant");
  if (
    recorded.method !== "POST" ||
    recorded.body.get("grant_type") !== "authorization_code" ||
    recorded.body.get("redirect_uri") !== config.oidcRedirectUri ||
    recorded.body.get("client_id") !== config.oidcClientId ||
    recorded.body.get("client_secret") !== config.oidcClientSecret
  ) {
    return refuse("invalid_request");
  }
  if (sha256(recorded.body.get("code_verifier") ?? "") !== code.challenge) return refuse("invalid_grant");

  const proof = await checkProof(recorded.headers.get("dpop"), config.oidcTokenEndpoint, clock.now());
  if (!proof.ok) return refuse("invalid_dpop_proof");
  // A code that is bound to a key takes a proof of that key with the hash of the code.
  if (code.dpopJkt !== null && (proof.thumbprint !== code.dpopJkt || proof.c_s256 !== sha256(code.code))) {
    return refuse("invalid_dpop_proof");
  }

  if (!config.oidcSigninScopes.includes("bound_key")) {
    const claims: Record<string, unknown> = { sub: answer.subject ?? ACCOUNT, aud: "tukyr", scope: "tukyr" };
    if (answer.withoutBinding !== true) claims.cnf = { jkt: proof.thumbprint };
    return Response.json({
      access_token: await (gateway.issuer as TestIssuer).token(claims),
      token_type: "DPoP",
      expires_in: 3600,
    });
  }

  const foreign = answer.foreign === true ? gateway.foreign : null;
  const issuer = foreign ?? (gateway.issuer as AuthentikIssuer);
  const pair = await issuer.pair(answer.subject ?? ACCOUNT, answer.boundKey ?? proof.jwk, "code", {
    access: answer.changes?.access,
    id: { ...answer.changes?.id, claims: { nonce: code.nonce, ...answer.changes?.id?.claims } },
  });
  return Response.json({
    access_token: pair.accessToken,
    ...(answer.withoutIdToken === true ? {} : { id_token: pair.idToken }),
    token_type: "DPoP",
    expires_in: LIFETIME_SECONDS,
  });
}

/**
 * The answer of the test authorization endpoint to the redirect of
 * `/auth/login`.
 *
 * The endpoint refuses the scope `bound_key` without `dpop_jkt` and `dpop_jkt`
 * without that scope, as authentik does. It issues a code for a request with
 * the client, the redirect URI, the response type `code`, a `S256` challenge,
 * a state and a nonce.
 */
function authorize(gateway: TestGateway, location: URL): Response {
  const { config } = gateway;
  const refuse = (): Response => Response.json({ error: "invalid_request" }, { status: 400 });
  if (`${location.origin}${location.pathname}` !== config.oidcAuthorizationEndpoint) {
    return new Response(null, { status: 404 });
  }
  const query = location.searchParams;
  const scopes = (query.get("scope") ?? "").split(" ");
  const dpopJkt = query.get("dpop_jkt");
  if (scopes.includes("bound_key") !== (dpopJkt !== null)) return refuse();
  if (
    query.get("client_id") !== config.oidcClientId ||
    query.get("redirect_uri") !== config.oidcRedirectUri ||
    query.get("response_type") !== "code" ||
    query.get("code_challenge_method") !== "S256"
  ) {
    return refuse();
  }
  const nonce = query.get("nonce");
  const state = query.get("state");
  const challenge = query.get("code_challenge");
  if (nonce === null || state === null || challenge === null) return refuse();

  const code = crypto.randomUUID();
  gateway.codes.set(code, { code, nonce, dpopJkt, challenge });
  const redirect = new URL(config.oidcRedirectUri);
  redirect.searchParams.set("code", code);
  redirect.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { location: redirect.href } });
}

/** The cookie `__Host-signin` that an answer of `/auth/login` sets. */
function signinCookie(answer: Response): string {
  const pair = (answer.headers.get("set-cookie") ?? "").split(";")[0]?.trim() ?? "";
  if (!pair.startsWith("__Host-signin=")) throw new Error("The login set no cookie for the browser.");
  return pair;
}

/** Signs a person in: the login, the authorization endpoint and the callback. */
async function signIn(gateway: TestGateway): Promise<Signin> {
  const login = await gateway.router.handle(new Request(`${ORIGIN}${LOGIN_PATH}`));
  const location = new URL(login.headers.get("location") ?? "about:blank");
  const request = gateway.pending.get(location.searchParams.get("state") ?? "");
  if (request === undefined) throw new Error("The sign-in request is not pending.");
  const authorized = authorize(gateway, location);
  const target = authorized.headers.get("location");
  const cookie = signinCookie(login);
  const callback = target === null ? null : await gateway.router.handle(new Request(target, { headers: { cookie } }));
  return { login, location, request, cookie, authorized, callback, session: gateway.sessions[gateway.sessions.length - 1] };
}

/** The answer of the callback of a sign-in, which the authorization endpoint issued a code for. */
function callbackOf(signin: Signin): Response {
  if (signin.callback === null) throw new Error("The authorization endpoint issued no code.");
  return signin.callback;
}

/** The only token request of a sign-in. */
function onlyTokenRequest(gateway: TestGateway): RecordedTokenRequest {
  expect(gateway.tokenRequests).toHaveLength(1);
  const request = gateway.tokenRequests[0];
  if (request === undefined) throw new Error("The token endpoint recorded no request.");
  return request;
}

/** Checks that a callback created no session and answers with a problem document. */
async function expectRefused(
  gateway: TestGateway,
  signin: Signin,
  status: number,
  title: string,
  detail: string,
): Promise<void> {
  const answer = callbackOf(signin);
  expect(answer.status).toBe(status);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");
  expect(await answer.json()).toEqual({ type: "about:blank", title, status, detail });
  expect(answer.headers.get("set-cookie")).toBeNull();
  expect(gateway.sessions).toHaveLength(0);
  expect(gateway.pending.size).toBe(0);
}

test("a bound sign-in creates the session of the account of the pair", async () => {
  const gateway = await openGateway();
  const signin = await signIn(gateway);

  // The redirect carries the two scopes of the sign-in and the thumbprint of the key of its proof.
  expect(signin.login.status).toBe(302);
  const query = signin.location.searchParams;
  expect([...query.keys()].sort()).toEqual([
    "client_id",
    "code_challenge",
    "code_challenge_method",
    "dpop_jkt",
    "nonce",
    "redirect_uri",
    "response_type",
    "scope",
    "state",
  ]);
  const dpopJkt = query.get("dpop_jkt") ?? "";
  expect(query.get("scope")).toBe(BOUND_SCOPES);
  expect(dpopJkt).toBe(await signinKeyThumbprint(gateway));
  expect(query.get("code_challenge")).toBe(sha256(signin.request.verifier));
  expect(query.get("state")).toBe(signin.request.state);
  expect(query.get("nonce")).toBe(signin.request.nonce);

  // The authorization endpoint accepts the redirect and issues a code that is bound to that thumbprint.
  expect(signin.authorized.status).toBe(302);
  const target = new URL(signin.authorized.headers.get("location") ?? "about:blank");
  expect(`${target.origin}${target.pathname}`).toBe(CALLBACK);
  expect(target.searchParams.get("state")).toBe(signin.request.state);
  const code = gateway.codes.get(target.searchParams.get("code") ?? "");
  if (code === undefined) throw new Error("The authorization endpoint issued no code.");
  expect(code.dpopJkt).toBe(dpopJkt);
  expect(code.nonce).toBe(query.get("nonce") ?? "");

  // The token request carries the verifier, the proof of the key of `dpop_jkt` and the hash of the code.
  const request = onlyTokenRequest(gateway);
  expect(request.url).toBe(gateway.config.oidcTokenEndpoint);
  expect(request.body.get("grant_type")).toBe("authorization_code");
  expect(request.body.get("code")).toBe(code.code);
  expect(sha256(request.body.get("code_verifier") ?? "")).toBe(query.get("code_challenge") ?? "");
  const proof = await checkProof(request.headers.get("dpop"), gateway.config.oidcTokenEndpoint, NOW);
  expect(proof.ok).toBe(true);
  if (!proof.ok) throw new Error("The proof of the token request is not valid.");
  expect(proof.thumbprint).toBe(dpopJkt);
  expect(proof.c_s256).toBe(sha256(code.code));

  // The callback sets the cookie of the session, and the answer holds no token.
  const answer = callbackOf(signin);
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe("/");
  const session = signin.session;
  if (session === undefined) throw new Error("The sign-in created no session.");
  const cookie = answer.headers.get("set-cookie") ?? "";
  expect(cookie.split(";")[0]).toBe(`__Host-session=${session.id}`);
  expect(cookie).not.toContain("token");
  expect(gateway.pending.size).toBe(0);

  // The session keeps the account of the pair, the expiry of the token that expires first and no token.
  expect(session.account).toBe(ACCOUNT);
  expect(session.token).toBe("");
  expect(session.expiresAt).toBe(NOW + LIFETIME_SECONDS);
});

test("the session of a bound sign-in ends with the token that expires first", async () => {
  const gateway = await openGateway();
  gateway.answer = { changes: { id: { claims: { exp: NOW + 120 } } } };

  const signin = await signIn(gateway);

  expect(callbackOf(signin).status).toBe(303);
  expect(signin.session?.account).toBe(ACCOUNT);
  expect(signin.session?.expiresAt).toBe(NOW + 120);
  expect(signin.session?.token).toBe("");
});

test("a second bound sign-in reads the keys of the issuer one time", async () => {
  const gateway = await openGateway();

  const first = await signIn(gateway);
  const readsAfterFirst = gateway.reads.length;
  expect(callbackOf(first).status).toBe(303);
  expect(readsAfterFirst).toBeGreaterThan(0);

  const second = await signIn(gateway);
  expect(callbackOf(second).status).toBe(303);
  expect(gateway.sessions).toHaveLength(2);
  expect(second.session?.id).not.toBe(first.session?.id);
  expect(gateway.reads).toHaveLength(readsAfterFirst);
});

test("the bound sign-in uses the entry of OIDC_ISSUER when the exchange lists another issuer first", async () => {
  const other = await createAuthentikIssuer(clock);
  const gateway = await openGateway({}, [], [other.url]);
  try {
    // The issuer of the sign-in is not the first entry of the list of the exchange.
    expect(gateway.config.tokenExchangeIssuers.map((entry) => entry.issuer)).toEqual([other.url, gateway.issuer.url]);

    const signin = await signIn(gateway);

    expect(callbackOf(signin).status).toBe(303);
    expect(gateway.sessions).toHaveLength(1);
    expect(signin.session?.account).toBe(ACCOUNT);
    // The pair is checked with the keys of the issuer of the sign-in: the issuer that is listed first is not read.
    expect(gateway.reads.some((url) => url.startsWith(other.url))).toBe(false);
  } finally {
    await other.close();
  }
});

test("a nonce that is not the nonce of the sign-in request creates no session", async () => {
  for (const nonce of ["another-nonce", undefined]) {
    const gateway = await openGateway();
    gateway.answer = { changes: { id: { claims: { nonce } } } };

    const signin = await signIn(gateway);

    await expectRefused(gateway, signin, 401, "Invalid token", "The nonce of the ID token is not the nonce of the sign-in.");
    expect(gateway.tokenRequests).toHaveLength(1);
  }
});

test("an answer without an ID token creates no session", async () => {
  const gateway = await openGateway();
  gateway.answer = { withoutIdToken: true };

  const signin = await signIn(gateway);

  await expectRefused(gateway, signin, 401, "Unbound token", "The issuer did not bind the token pair to the key of the sign-in.");
  expect(gateway.tokenRequests).toHaveLength(1);

  // The failure of `finishSignin` has the reason `unbound_token` and the detail of the pair.
  const started = startSignin(
    new Request(`${ORIGIN}${LOGIN_PATH}`),
    gateway.config,
    clock,
    gateway.keys,
    gateway.pending,
    await signinThumbprint(gateway.config, gateway.keys),
  );
  if (!started.ok) throw new Error("The sign-in did not start.");
  const location = new URL(started.value.headers.get("location") ?? "about:blank");
  const issued = authorize(gateway, location);
  const outcome = await finishSignin(
    new Request(issued.headers.get("location") ?? "about:blank", { headers: { cookie: signinCookie(started.value) } }),
    gateway.config,
    clock,
    gateway.keys,
    gateway.fetchFn,
    gateway.pending,
  );
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The sign-in was not refused with a failure.");
  expect(outcome.reason).toBe("unbound_token");
  expect(outcome.message).toBe("The issuer did not bind the token pair to the key of the sign-in.");
  expect(gateway.sessions).toHaveLength(0);
});

test("a pair that is bound to another key creates no session", async () => {
  const other = await createBoundKey();
  const answers: TokenAnswer[] = [
    { boundKey: other.jwk },
    { changes: { id: { claims: { cnf: undefined } } } },
    { changes: { id: { claims: { cnf: { jkt: other.thumbprint } } } } },
    { boundKey: { kty: "OKP", crv: "Ed25519", x: other.thumbprint } },
  ];
  for (const answer of answers) {
    const gateway = await openGateway();
    gateway.answer = answer;

    const signin = await signIn(gateway);

    await expectRefused(gateway, signin, 401, "Unbound token", "The issuer did not bind the token pair to the key of the sign-in.");
    expect(gateway.tokenRequests).toHaveLength(1);
  }
});

test("two tokens that are not one pair create no session", async () => {
  const cases = [
    { changes: { id: { claims: { jti: "another-jti" } } }, detail: "The access token and the ID token are not a pair." },
    { changes: { id: { claims: { jti: undefined } } }, detail: "The access token and the ID token are not a pair." },
    { changes: { access: { claims: { jti: undefined } } }, detail: "The access token and the ID token are not a pair." },
    {
      changes: { id: { claims: { sub: "a2" } } },
      detail: "The subject of the access token and the subject of the ID token differ.",
    },
  ];
  for (const { changes, detail } of cases) {
    const gateway = await openGateway();
    gateway.answer = { changes };

    const signin = await signIn(gateway);

    await expectRefused(gateway, signin, 401, "Invalid token", detail);
    expect(gateway.tokenRequests).toHaveLength(1);
  }
});

test("a token of the pair that is not valid creates no session", async () => {
  const cases = [
    {
      changes: { id: { claims: { iat: NOW - LIFETIME_SECONDS - 1, exp: NOW - 1 } } },
      detail: "The ID token has expired.",
    },
    { changes: { access: { claims: { iat: NOW - LIFETIME_SECONDS - 1, exp: NOW - 1 } } }, detail: "The access token has expired." },
    { changes: { access: { header: { typ: "at+jwt" } } }, detail: "The type of the access token is not permitted for its issuer." },
    { changes: { id: { header: { typ: "JWT" } } }, detail: "The type of the ID token is not valid." },
    { changes: { access: { claims: { aud: "another-gateway" } } }, detail: "The audience of the access token is not the audience of its issuer." },
    { changes: { access: { claims: { scope: "openid profile" } } }, detail: "The scope of the access token does not contain the scope of the gateway." },
  ];
  for (const { changes, detail } of cases) {
    const gateway = await openGateway();
    gateway.answer = { changes };

    const signin = await signIn(gateway);

    await expectRefused(gateway, signin, 401, "Invalid token", detail);
    expect(gateway.tokenRequests).toHaveLength(1);
  }
});

test("a pair of a foreign issuer creates no session", async () => {
  const gateway = await openGateway();
  gateway.foreign = await createAuthentikIssuer(clock);
  const foreignUrl = gateway.foreign.url;

  // The pair of an issuer that is not an entry of the exchange.
  gateway.answer = { foreign: true };
  let signin = await signIn(gateway);
  await expectRefused(gateway, signin, 401, "Invalid token", "The issuer of the access token is not an issuer of the exchange.");
  expect(gateway.reads.some((url) => url.startsWith(foreignUrl))).toBe(false);

  // An ID token that names another issuer than the access token of its pair.
  gateway.answer = { changes: { id: { claims: { iss: "https://other.example" } } } };
  signin = await signIn(gateway);
  await expectRefused(gateway, signin, 401, "Invalid token", "The issuer of the ID token is not the issuer of the access token.");
  expect(gateway.reads.some((url) => url.startsWith(foreignUrl))).toBe(false);

  // A foreign issuer that is an entry of the exchange, and is not the issuer of the sign-in.
  const listed = await openGateway({}, [foreignUrl]);
  listed.foreign = gateway.foreign;
  listed.answer = { foreign: true };
  signin = await signIn(listed);
  await expectRefused(listed, signin, 401, "Invalid token", "The issuer of the access token is not an issuer of the exchange.");
  expect(listed.reads.some((url) => url.startsWith(foreignUrl))).toBe(false);
});

test("an issuer that cannot be read answers as it does without a binding", async () => {
  const bound = await openGateway();
  bound.readable = false;
  const boundSignin = await signIn(bound);

  const unbound = await openGateway({ OIDC_SIGNIN_SCOPES: undefined, OIDC_SIGNIN_CODE_HASH_CLAIM: undefined });
  unbound.readable = false;
  const unboundSignin = await signIn(unbound);

  const boundText = await answerText(callbackOf(boundSignin));
  expect(boundText).toBe(await answerText(callbackOf(unboundSignin)));
  expect(boundText.startsWith("401\n")).toBe(true);
  expect(JSON.parse(boundText.split("\n")[2] ?? "")).toEqual({
    type: "about:blank",
    title: "Invalid token",
    status: 401,
    detail: "The metadata of the token issuer cannot be read.",
  });
  expect(bound.sessions).toHaveLength(0);
});

test("the token endpoint refuses a bound code whose proof has no hash of the code", async () => {
  const gateway = await openGateway({ OIDC_SIGNIN_CODE_HASH_CLAIM: undefined });

  const signin = await signIn(gateway);

  // The authorization endpoint issues the code, and the token endpoint refuses the token request.
  expect(signin.authorized.status).toBe(302);
  const answer = callbackOf(signin);
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe("/?signin=failed");
  expect(answer.headers.get("set-cookie")).toBeNull();
  expect(gateway.sessions).toHaveLength(0);
  expect(gateway.tokenRequests).toHaveLength(1);
});

test("a bound sign-in without a thumbprint does not start", async () => {
  const gateway = await openGateway();

  // The caller of `startSignin` gives no thumbprint: the sign-in is refused and nothing waits for a callback.
  const started = startSignin(new Request(`${ORIGIN}${LOGIN_PATH}`), gateway.config, clock, gateway.keys, gateway.pending);
  expect(started.ok).toBe(false);
  if (started.kind !== "failure") throw new Error("The sign-in was not refused with a failure.");
  expect(started.reason).toBe("not_configured");
  expect(gateway.pending.size).toBe(0);

  // The route of the login computes the thumbprint.
  expect(await signinThumbprint(gateway.config, gateway.keys)).toBe(await signinKeyThumbprint(gateway));
  const login = await gateway.router.handle(new Request(`${ORIGIN}${LOGIN_PATH}`));
  expect(login.status).toBe(302);
});

test("the authorization endpoint refuses the scope bound_key without dpop_jkt, and dpop_jkt without it", async () => {
  const gateway = await openGateway();
  const login = await gateway.router.handle(new Request(`${ORIGIN}${LOGIN_PATH}`));
  const location = new URL(login.headers.get("location") ?? "about:blank");

  // The redirect of the gateway is accepted as it is.
  expect(authorize(gateway, location).status).toBe(302);

  // The same redirect without `dpop_jkt`, and with `dpop_jkt` and without the scope.
  const withoutJkt = new URL(location.href);
  withoutJkt.searchParams.delete("dpop_jkt");
  expect(authorize(gateway, withoutJkt).status).toBe(400);
  const withoutScope = new URL(location.href);
  withoutScope.searchParams.set("scope", "tukyr");
  expect(authorize(gateway, withoutScope).status).toBe(400);

  // A thumbprint of a sign-in whose scopes hold no `bound_key` is not sent.
  const unbound = await openGateway({ OIDC_SIGNIN_SCOPES: "openid tukyr", OIDC_SIGNIN_CODE_HASH_CLAIM: undefined });
  expect(await signinThumbprint(unbound.config, unbound.keys)).toBeUndefined();
  const started = startSignin(
    new Request(`${ORIGIN}${LOGIN_PATH}`),
    unbound.config,
    clock,
    unbound.keys,
    unbound.pending,
    await signinKeyThumbprint(unbound),
  );
  if (!started.ok) throw new Error("The sign-in did not start.");
  const unboundLocation = new URL(started.value.headers.get("location") ?? "about:blank");
  expect(unboundLocation.searchParams.get("scope")).toBe("openid tukyr");
  expect(unboundLocation.searchParams.has("dpop_jkt")).toBe(false);
  expect(authorize(unbound, unboundLocation).status).toBe(302);
});

test("two scopes without bound_key keep the sign-in of today", async () => {
  const gateway = await openGateway({ OIDC_SIGNIN_SCOPES: "openid tukyr", OIDC_SIGNIN_CODE_HASH_CLAIM: undefined });

  const signin = await signIn(gateway);

  expect(signin.location.searchParams.get("scope")).toBe("openid tukyr");
  expect(signin.location.searchParams.has("dpop_jkt")).toBe(false);
  expect(signin.authorized.status).toBe(302);

  // The proof of the token request has the four claims of today and no hash of the code.
  const request = onlyTokenRequest(gateway);
  const proof = decode(request.headers.get("dpop")?.split(".")[1] ?? "");
  expect(proof === null ? null : Object.keys(proof).sort()).toEqual(["htm", "htu", "iat", "jti"]);

  // The session keeps the connection token of the issuer.
  const answer = callbackOf(signin);
  expect(answer.status).toBe(303);
  const session = signin.session;
  if (session === undefined) throw new Error("The sign-in created no session.");
  expect(session.account).toBe(ACCOUNT);
  expect(session.token.split(".")).toHaveLength(3);
  expect(session.expiresAt).toBe(NOW + 3600);
});

test("without the settings the sign-in is the sign-in of today", async () => {
  const gateway = await openGateway({ OIDC_SIGNIN_SCOPES: undefined, OIDC_SIGNIN_CODE_HASH_CLAIM: undefined });

  const signin = await signIn(gateway);

  // The redirect carries the eight parameters of today and no `dpop_jkt`.
  const query = signin.location.searchParams;
  expect([...query.keys()].sort()).toEqual([
    "client_id",
    "code_challenge",
    "code_challenge_method",
    "nonce",
    "redirect_uri",
    "response_type",
    "scope",
    "state",
  ]);
  expect(query.get("scope")).toBe(gateway.config.oidcScope);
  expect(signin.authorized.status).toBe(302);
  expect(await signinThumbprint(gateway.config, gateway.keys)).toBeUndefined();

  // The token request carries the verifier, the client secret and a proof of the four claims of today.
  const request = onlyTokenRequest(gateway);
  expect(request.method).toBe("POST");
  expect(request.body.get("grant_type")).toBe("authorization_code");
  expect(request.body.get("code_verifier")).toBe(signin.request.verifier);
  expect(request.body.get("client_secret")).toBe(gateway.config.oidcClientSecret);
  const proof = await checkProof(request.headers.get("dpop"), gateway.config.oidcTokenEndpoint, NOW);
  expect(proof.ok).toBe(true);
  if (!proof.ok) throw new Error("The proof of the token request is not valid.");
  expect(proof.c_s256).toBeUndefined();

  // The session keeps the connection token, and no answer holds it.
  const answer = callbackOf(signin);
  expect(answer.status).toBe(303);
  const session = signin.session;
  if (session === undefined) throw new Error("The sign-in created no session.");
  expect(session.account).toBe(ACCOUNT);
  expect(session.token.split(".")).toHaveLength(3);
  expect(await answerText(answer)).not.toContain(session.token);
  expect(await answerText(signin.login)).not.toContain(session.token);

  // A connection token without a binding creates no session.
  const unbound = await openGateway({ OIDC_SIGNIN_SCOPES: undefined, OIDC_SIGNIN_CODE_HASH_CLAIM: undefined });
  unbound.answer = { withoutBinding: true };
  const refused = await signIn(unbound);
  await expectRefused(unbound, refused, 401, "Unbound token", "The connection token is not bound to a key.");
});

test("the proof of the token request carries the hash of the code only with the setting", async () => {
  const gateway = await openGateway();
  const code = "code-of-the-sign-in-1";

  const withHash = await signinProof("POST", gateway.config.oidcTokenEndpoint, clock, gateway.keys, {
    claim: "c_s256",
    code,
  });
  const withoutHash = await signinProof("POST", gateway.config.oidcTokenEndpoint, clock, gateway.keys);
  if (!withHash.ok || !withoutHash.ok) throw new Error("The proof of possession was not signed.");

  const claims = (proof: string): Record<string, unknown> | null => decode(proof.split(".")[1] ?? "");
  expect(claims(withHash.value)).toEqual({ jti: expect.any(String), htm: "POST", htu: gateway.config.oidcTokenEndpoint, iat: NOW, c_s256: sha256(code) });
  expect(claims(withoutHash.value)).toEqual({ jti: expect.any(String), htm: "POST", htu: gateway.config.oidcTokenEndpoint, iat: NOW });

  // The signature of each proof is the signature of its header and its payload.
  for (const proof of [withHash.value, withoutHash.value]) {
    expect((await checkProof(proof, gateway.config.oidcTokenEndpoint, NOW)).ok).toBe(true);
  }
});

test("no answer of a bound sign-in holds a token of the pair or a proof", async () => {
  const gateway = await openGateway();
  gateway.answer = { changes: { id: { claims: { exp: NOW + 120 } } } };

  const signin = await signIn(gateway);

  const request = onlyTokenRequest(gateway);
  const proof = request.headers.get("dpop") ?? "";
  const code = request.body.get("code") ?? "";
  const texts = [await answerText(signin.login), await answerText(callbackOf(signin))];
  for (const text of texts) {
    expect(text).not.toMatch(/(access_token|id_token|dpop\+id_token)/);
    expect(text).not.toContain(proof);
    expect(text).not.toContain(code);
    expect(text).not.toContain(sha256(code));
  }
  // The browser gets the cookie, which holds the identifier of the session and no token.
  const cookie = callbackOf(signin).headers.get("set-cookie") ?? "";
  expect(cookie).toBe(`__Host-session=${signin.session?.id}; Path=/; Secure; HttpOnly; SameSite=Lax`);
});
