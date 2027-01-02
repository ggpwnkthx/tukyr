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

test("WEB-42 WEB-43 WEB-44: the redirect of the login carries the scopes of the sign-in and dpop_jkt only with bound_key", async () => {
  const cases: { settings: Record<string, string | undefined>; scope?: string; bound: boolean }[] = [
    { settings: {}, scope: BOUND_SCOPES, bound: true },
    { settings: { OIDC_SIGNIN_SCOPES: "openid tukyr", OIDC_SIGNIN_CODE_HASH_CLAIM: undefined }, scope: "openid tukyr", bound: false },
    { settings: { OIDC_SIGNIN_SCOPES: undefined, OIDC_SIGNIN_CODE_HASH_CLAIM: undefined }, bound: false },
  ];
  for (const item of cases) {
    const gateway = await openGateway(item.settings);
    const login = await gateway.router.handle(new Request(`${ORIGIN}${LOGIN_PATH}`));
    expect(login.status).toBe(302);
    const location = new URL(login.headers.get("location") ?? "about:blank");
    // Without the setting the scopes are the scope of the gateway alone.
    expect(location.searchParams.get("scope")).toBe(item.scope ?? gateway.config.oidcScope);
    expect(location.searchParams.get("dpop_jkt")).toBe(item.bound ? await signinKeyThumbprint(gateway) : null);
    // The authorization endpoint accepts the redirect as it is.
    expect(authorize(gateway, location).status).toBe(302);
  }
});

test("WEB-45: the proof of the token request carries the hash of the code only with the setting", async () => {
  // With the setting: the proof of the token request carries the hash of the code of the callback.
  const gateway = await openGateway();
  const signin = await signIn(gateway);
  expect(callbackOf(signin).status).toBe(303);
  const request = onlyTokenRequest(gateway);
  const code = request.body.get("code") ?? "";
  expect(code).not.toBe("");
  const proof = await checkProof(request.headers.get("dpop"), gateway.config.oidcTokenEndpoint, NOW);
  expect(proof.ok).toBe(true);
  if (!proof.ok) throw new Error("The proof of the token request is not valid.");
  expect(proof.c_s256).toBe(sha256(code));

  // Without the setting: the proof has no hash of the code, the token endpoint refuses the token request,
  // and the callback creates no session.
  const without = await openGateway({ OIDC_SIGNIN_CODE_HASH_CLAIM: undefined });
  const refused = await signIn(without);
  expect(refused.authorized.status).toBe(302);
  const refusedRequest = onlyTokenRequest(without);
  const claims = decode(refusedRequest.headers.get("dpop")?.split(".")[1] ?? "");
  expect(claims === null ? null : Object.keys(claims).sort()).toEqual(["htm", "htu", "iat", "jti"]);
  const answer = callbackOf(refused);
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe("/?signin=failed");
  expect(answer.headers.get("set-cookie")).toBeNull();
  expect(without.sessions).toHaveLength(0);
});

test("WEB-46: the pair of a bound sign-in is checked with the entry of OIDC_ISSUER, and a pair that is not valid for it creates no session", async () => {
  // The entry of the issuer of the sign-in is used, also when the exchange lists another issuer first.
  const other = await createAuthentikIssuer(clock);
  const first = await openGateway({}, [], [other.url]);
  try {
    expect(first.config.tokenExchangeIssuers.map((entry) => entry.issuer)).toEqual([other.url, first.issuer.url]);
    const signin = await signIn(first);
    expect(callbackOf(signin).status).toBe(303);
    expect(first.sessions).toHaveLength(1);
    expect(signin.session?.account).toBe(ACCOUNT);
    // The pair is checked with the keys of the issuer of the sign-in: the issuer that is listed first is not read.
    expect(first.reads.some((url) => url.startsWith(other.url))).toBe(false);
  } finally {
    await other.close();
  }

  // A token response whose pair is not valid for that entry creates no session.
  const cases: { answer: TokenAnswer; title: string; detail: string }[] = [
    { answer: { withoutIdToken: true }, title: "Unbound token", detail: "The issuer did not bind the token pair to the key of the sign-in." },
    {
      answer: { changes: { id: { claims: { iat: NOW - LIFETIME_SECONDS - 1, exp: NOW - 1 } } } },
      title: "Invalid token",
      detail: "The ID token has expired.",
    },
    {
      answer: { changes: { access: { claims: { iat: NOW - LIFETIME_SECONDS - 1, exp: NOW - 1 } } } },
      title: "Invalid token",
      detail: "The access token has expired.",
    },
    {
      answer: { changes: { access: { header: { typ: "at+jwt" } } } },
      title: "Invalid token",
      detail: "The type of the access token is not permitted for its issuer.",
    },
    { answer: { changes: { id: { header: { typ: "JWT" } } } }, title: "Invalid token", detail: "The type of the ID token is not valid." },
    {
      answer: { changes: { access: { claims: { aud: "another-gateway" } } } },
      title: "Invalid token",
      detail: "The audience of the access token is not the audience of its issuer.",
    },
    {
      answer: { changes: { access: { claims: { scope: "openid profile" } } } },
      title: "Invalid token",
      detail: "The scope of the access token does not contain the scope of the gateway.",
    },
    {
      answer: { changes: { id: { claims: { iss: "https://other.example" } } } },
      title: "Invalid token",
      detail: "The issuer of the ID token is not the issuer of the access token.",
    },
  ];
  for (const item of cases) {
    const gateway = await openGateway();
    gateway.answer = item.answer;
    const signin = await signIn(gateway);
    await expectRefused(gateway, signin, 401, item.title, item.detail);
    expect(gateway.tokenRequests).toHaveLength(1);
  }

  // A pair of an issuer that is not an entry of the exchange, and a pair of a foreign issuer that is an entry
  // of the exchange and is not the issuer of the sign-in: the keys of the foreign issuer are not read.
  const foreign = await createAuthentikIssuer(clock);
  try {
    const unlisted = await openGateway();
    unlisted.foreign = foreign;
    unlisted.answer = { foreign: true };
    await expectRefused(unlisted, await signIn(unlisted), 401, "Invalid token", "The issuer of the access token is not an issuer of the exchange.");
    expect(unlisted.reads.some((url) => url.startsWith(foreign.url))).toBe(false);

    const listed = await openGateway({}, [foreign.url]);
    listed.foreign = foreign;
    listed.answer = { foreign: true };
    await expectRefused(listed, await signIn(listed), 401, "Invalid token", "The issuer of the access token is not an issuer of the exchange.");
    expect(listed.reads.some((url) => url.startsWith(foreign.url))).toBe(false);
  } finally {
    await foreign.close();
  }

  // An issuer whose metadata and keys cannot be read.
  const unreadable = await openGateway();
  unreadable.readable = false;
  await expectRefused(unreadable, await signIn(unreadable), 401, "Invalid token", "The metadata of the token issuer cannot be read.");
});

test("WEB-47: two tokens that are not one pair create no session", async () => {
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

test("WEB-48: a pair that is bound to another key creates no session", async () => {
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

test("WEB-49: a nonce that is not the nonce of the sign-in request creates no session", async () => {
  for (const nonce of ["another-nonce", undefined]) {
    const gateway = await openGateway();
    gateway.answer = { changes: { id: { claims: { nonce } } } };

    const signin = await signIn(gateway);

    await expectRefused(gateway, signin, 401, "Invalid token", "The nonce of the ID token is not the nonce of the sign-in.");
    expect(gateway.tokenRequests).toHaveLength(1);
  }
});

test("WEB-50: the session of a bound sign-in keeps the account of the pair and the smaller expiry of the two tokens, and the browser gets only the cookie", async () => {
  const gateway = await openGateway();
  const signin = await signIn(gateway);

  const answer = callbackOf(signin);
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe("/");
  const session = signin.session;
  if (session === undefined) throw new Error("The sign-in created no session.");
  // The browser gets only the cookie: the answer holds no token.
  const cookie = answer.headers.get("set-cookie") ?? "";
  expect(cookie.split(";")[0]).toBe(`__Host-session=${session.id}`);
  expect(cookie).not.toContain("token");
  expect(await answer.text()).toBe("");
  expect(gateway.pending.size).toBe(0);

  // The session keeps the account of the pair, the expiry of the token that expires first and no token.
  expect(session.account).toBe(ACCOUNT);
  expect(session.token).toBe("");
  expect(session.expiresAt).toBe(NOW + LIFETIME_SECONDS);

  // A pair whose ID token expires first.
  const earlier = await openGateway();
  earlier.answer = { changes: { id: { claims: { exp: NOW + 120 } } } };
  const second = await signIn(earlier);
  expect(callbackOf(second).status).toBe(303);
  expect(second.session?.account).toBe(ACCOUNT);
  expect(second.session?.expiresAt).toBe(NOW + 120);
  expect(second.session?.token).toBe("");
});

test("WEB-51: no answer of a bound sign-in holds a token of the pair or a proof", async () => {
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
