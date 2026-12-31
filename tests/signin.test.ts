import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { problem } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import {
  finishSignin,
  signinAnswer,
  startSignin,
  type SigninRequest,
  type SigninSession,
} from "../src/webapp/signin.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createWebAppFixture, type WebAppFixture } from "./fixtures/webapp-files.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const CALLBACK = `${ORIGIN}/auth/callback`;
const CODE = "code-of-the-sign-in-1";
const ACCOUNT = "a1";

/** The paths of the sign-in. */
const LOGIN_PATH = "/auth/login";
const CALLBACK_PATH = "/auth/callback";

/** The number of seconds a sign-in request waits for its callback. */
const SIGNIN_REQUEST_SECONDS = 600;

/** The paths of the metadata and of the keys of the test issuer. */
const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
const KEYS_PATH = "/keys.json";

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
  | { ok: true; htm: string; htu: string; iat: number; jti: string; thumbprint: string }
  | { ok: false; reason: string };

/** A sign-in that the redirect of `/auth/login` started. */
interface StartedSignin {
  answer: Response;
  location: URL;
  request: SigninRequest;
  /** The value of the header `Cookie` of the browser that started the sign-in. */
  cookie: string;
}

/** A sign-in that its callback finished. */
interface FinishedSignin {
  answer: Response;
  session: SigninSession;
  request: SigninRequest;
  /** The value of the header `Cookie` of the browser that signed in. */
  cookie: string;
}

/** The base64url of the SHA-256 hash of a text. */
function sha256(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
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

/** The text of every file below a directory. */
function filesBelow(dir: string): string[] {
  const texts: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      texts.push(...filesBelow(path));
    } else {
      texts.push(readFileSync(path, "utf8"));
    }
  }
  return texts;
}

/** The status, the headers and the body of an answer as one text. */
async function answerText(answer: Response): Promise<string> {
  return `${answer.status}\n${JSON.stringify([...answer.headers])}\n${await answer.text()}`;
}

let clock: ManualClock;
let issuer: TestIssuer;
let environment: TestEnv;
let webapp: WebAppFixture;
let config: Config;
let keys: CryptoKeyPair;
let pending: Map<string, SigninRequest>;
let sessions: SigninSession[];
let router: Router;
let tokenRequests: RecordedTokenRequest[];
/** The paths of the issuer that the sign-in read, without the token endpoint. */
let issuerReads: string[];
/** Tells whether the test token endpoint binds its connection token to the key of the proof. */
let bindsToken: boolean;

beforeEach(async () => {
  clock = manualClock();
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({
    OIDC_ISSUER: issuer.url,
    OIDC_AUTHORIZATION_ENDPOINT: `${issuer.url}/authorize`,
    OIDC_TOKEN_ENDPOINT: `${issuer.url}/token`,
    OIDC_REDIRECT_URI: CALLBACK,
  });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;

  webapp = createWebAppFixture();
  keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  pending = new Map();
  sessions = [];
  tokenRequests = [];
  issuerReads = [];
  bindsToken = true;

  // The token endpoint is a test endpoint that records its request. Every
  // other address, the metadata of the issuer and its keys, is the test issuer.
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.href !== config.oidcTokenEndpoint) {
      issuerReads.push(url.pathname);
      return fetch(input, init);
    }
    const recorded: RecordedTokenRequest = {
      url: url.href,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: new URLSearchParams(typeof init?.body === "string" ? init.body : ""),
    };
    tokenRequests.push(recorded);
    return answerTokenRequest(recorded);
  }) as unknown as typeof fetch;

  router = createRouter();
  router.add("GET", LOGIN_PATH, async (request) => {
    const outcome = startSignin(request, config, clock, keys, pending);
    if (outcome.ok) return outcome.value;
    return problem(503, "Sign-in unavailable", outcome.kind === "failure" ? outcome.message : "unknown");
  });
  router.add("GET", CALLBACK_PATH, async (request) => {
    const outcome = await finishSignin(request, config, clock, keys, fetchFn, pending);
    if (outcome.ok) sessions.push(outcome.value);
    return signinAnswer(outcome);
  });
});

afterEach(async () => {
  await issuer.close();
  webapp.cleanup();
  environment.cleanup();
});

/**
 * Checks the proof of possession of a token request the way an issuer does.
 *
 * The check verifies the signature with the public key of the header of the
 * proof, and it reads the claims `htm`, `htu`, `iat` and `jti`.
 */
async function checkProof(proof: string | null): Promise<CheckedProof> {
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

  const { htm, htu, iat, jti } = payload;
  if (typeof htm !== "string" || typeof htu !== "string" || typeof iat !== "number" || typeof jti !== "string") {
    return { ok: false, reason: "claims" };
  }
  return { ok: true, htm, htu, iat, jti, thumbprint: thumbprint(key) };
}

/** The answer of the test token endpoint to a recorded request. */
async function answerTokenRequest(recorded: RecordedTokenRequest): Promise<Response> {
  const proof = await checkProof(recorded.headers.get("dpop"));
  if (!proof.ok) return Response.json({ error: "invalid_dpop_proof", reason: proof.reason }, { status: 400 });

  const claims: Record<string, unknown> = { sub: ACCOUNT, aud: "tukyr", scope: "tukyr" };
  // A token without a `cnf` claim is a token that is not bound to a key.
  if (bindsToken) claims.cnf = { jkt: proof.thumbprint };
  return Response.json({
    access_token: await issuer.token(claims),
    token_type: "DPoP",
    expires_in: 3600,
  });
}

/** The cookie `__Host-signin` that an answer of `/auth/login` sets. */
function signinCookie(answer: Response): string {
  const pair = (answer.headers.get("set-cookie") ?? "").split(";")[0]?.trim() ?? "";
  if (!pair.startsWith("__Host-signin=")) throw new Error("The login set no cookie for the browser.");
  return pair;
}

/** The request of a callback of the issuer, with the cookie of the browser that sends it. */
function callbackRequest(state: string, cookie: string, code: string = CODE): Request {
  return new Request(`${CALLBACK}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
    headers: { cookie },
  });
}

/** Opens `/auth/login` and reads the sign-in request that its redirect started. */
async function startSigninRequest(): Promise<StartedSignin> {
  const answer = await router.handle(new Request(`${ORIGIN}${LOGIN_PATH}`));
  const location = new URL(answer.headers.get("location") ?? "about:blank");
  const state = location.searchParams.get("state") ?? "";
  const request = pending.get(state);
  if (request === undefined) throw new Error("The sign-in request is not pending.");
  return { answer, location, request, cookie: signinCookie(answer) };
}

/** Signs a person in and reads the session of the callback. */
async function signIn(): Promise<FinishedSignin> {
  const started = await startSigninRequest();
  const answer = await router.handle(callbackRequest(started.request.state, started.cookie));
  const session = sessions[sessions.length - 1];
  if (session === undefined) throw new Error("The sign-in created no session.");
  return { answer, session, request: started.request, cookie: started.cookie };
}

test("WEB-7: the login path redirects to the issuer", async () => {
  const answer = await router.handle(new Request(`${ORIGIN}${LOGIN_PATH}`));

  expect(answer.status).toBe(302);
  const location = new URL(answer.headers.get("location") ?? "about:blank");
  expect(`${location.origin}${location.pathname}`).toBe(`${issuer.url}/authorize`);

  // The request is an authorization code request for the configured scope.
  expect(location.searchParams.get("response_type")).toBe("code");
  expect(location.searchParams.get("scope")).toBe(config.oidcScope);

  // The redirect sets the cookie that binds the sign-in to this browser, and no
  // cookie of a session: the session starts at the callback.
  const cookie = answer.headers.get("set-cookie") ?? "";
  expect(cookie.split(";")[0]?.trim()).toMatch(/^__Host-signin=[A-Za-z0-9_-]{43}$/);
  expect(cookie).not.toContain("__Host-session");
  expect(pending.size).toBe(1);
});

test("WEB-8: the redirect carries its six parameters", async () => {
  const first = await startSigninRequest();
  const query = first.location.searchParams;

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
  expect(query.get("response_type")).toBe("code");
  expect(query.get("scope")).toBe(config.oidcScope);
  expect(query.get("client_id")).toBe(config.oidcClientId);
  expect(query.get("redirect_uri")).toBe(CALLBACK);
  expect(query.get("code_challenge_method")).toBe("S256");
  expect(query.get("state")).toBe(first.request.state);
  expect(query.get("nonce")).toBe(first.request.nonce);
  expect(first.request.state).not.toBe(first.request.nonce);

  // The challenge is the `S256` challenge of the verifier of the pending request.
  expect(query.get("code_challenge")).toBe(sha256(first.request.verifier));
  expect(first.request.redirectUri).toBe(CALLBACK);
  expect(first.request.createdAt).toBe(NOW);

  // The verifier never leaves the gateway.
  const answer = first.answer.headers.get("location") ?? "";
  expect(answer).not.toContain(first.request.verifier);
  expect(answer).not.toContain("code_verifier");

  // Every sign-in gets another state, another nonce and another verifier.
  const second = await startSigninRequest();
  expect(second.request.state).not.toBe(first.request.state);
  expect(second.request.nonce).not.toBe(first.request.nonce);
  expect(second.request.verifier).not.toBe(first.request.verifier);

  // A gateway without a configured scope sends no scope, and it sends the
  // response type.
  const withoutScope = startSignin(new Request(`${ORIGIN}${LOGIN_PATH}`), { ...config, oidcScope: "" }, clock, keys, pending);
  if (!withoutScope.ok) throw new Error("The sign-in did not start.");
  const location = new URL(withoutScope.value.headers.get("location") ?? "about:blank");
  expect(location.searchParams.get("response_type")).toBe("code");
  expect(location.searchParams.has("scope")).toBe(false);
  expect(pending.size).toBe(3);
});

test("WEB-9 WEB-11: the token request carries the verifier and a proof", async () => {
  const started = await startSigninRequest();
  const answer = await router.handle(callbackRequest(started.request.state, started.cookie));

  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe("/");

  // One token request goes to the token endpoint of the issuer.
  expect(tokenRequests).toHaveLength(1);
  const request = tokenRequests[0];
  if (request === undefined) throw new Error("The token endpoint recorded no request.");
  expect(request.url).toBe(config.oidcTokenEndpoint);
  expect(request.method).toBe("POST");

  // It holds the code, the code verifier, the client secret and the redirect URI.
  expect(request.body.get("grant_type")).toBe("authorization_code");
  expect(request.body.get("code")).toBe(CODE);
  expect(request.body.get("code_verifier")).toBe(started.request.verifier);
  expect(sha256(request.body.get("code_verifier") ?? "")).toBe(started.location.searchParams.get("code_challenge") ?? "");
  expect(request.body.get("client_secret")).toBe(config.oidcClientSecret);
  expect(request.body.get("redirect_uri")).toBe(CALLBACK);
  expect(request.body.get("client_id")).toBe(config.oidcClientId);

  // It holds a proof of possession of the key of the sign-in in the header `DPoP`.
  const proof = await checkProof(request.headers.get("dpop"));
  expect(proof).toEqual({
    ok: true,
    htm: "POST",
    htu: config.oidcTokenEndpoint,
    iat: NOW,
    jti: expect.any(String),
    thumbprint: expect.any(String),
  });

  // The session keeps the connection token in memory, and the state is used once.
  expect(sessions).toHaveLength(1);
  const session = sessions[0];
  if (session === undefined) throw new Error("The sign-in created no session.");
  expect(session.account).toBe(ACCOUNT);
  expect(session.token.split(".")).toHaveLength(3);
  expect(session.expiresAt).toBeGreaterThan(NOW);
  expect(pending.size).toBe(0);
});

test("WEB-10: a callback with another state creates no session", async () => {
  const first = await signIn();
  expect(sessions).toHaveLength(1);
  expect(first.answer.status).toBe(303);
  const requestsAfterSignin = tokenRequests.length;

  const invalidState = {
    type: "about:blank",
    title: "Invalid state",
    status: 400,
    detail: "The state of the callback does not match the sign-in request.",
  };

  // A callback with a state that names no sign-in request.
  const another = await router.handle(callbackRequest("another-state", first.cookie));
  expect(another.status).toBe(400);
  expect(another.headers.get("content-type")).toBe("application/problem+json");
  expect(await another.json()).toEqual(invalidState);

  // A callback without a state.
  const withoutState = await router.handle(new Request(`${CALLBACK}?code=${CODE}`, { headers: { cookie: first.cookie } }));
  expect(withoutState.status).toBe(400);
  expect(await withoutState.json()).toEqual(invalidState);

  // The state of the first sign-in is used once.
  const replay = await router.handle(callbackRequest(first.request.state, first.cookie));
  expect(replay.status).toBe(400);
  expect(await replay.json()).toEqual(invalidState);

  // A sign-in request that is 600 seconds old or older is no sign-in request.
  const old = await startSigninRequest();
  clock.advance(SIGNIN_REQUEST_SECONDS);
  const late = await router.handle(callbackRequest(old.request.state, old.cookie));
  expect(late.status).toBe(400);
  expect(await late.json()).toEqual(invalidState);
  expect(pending.has(old.request.state)).toBe(false);

  // No callback with another state created a session or sent a token request.
  expect(sessions).toHaveLength(1);
  expect(tokenRequests).toHaveLength(requestsAfterSignin);
  expect(another.headers.get("set-cookie")).toBeNull();
});

test("WEB-12: a token without a binding creates no session", async () => {
  bindsToken = false;
  const started = await startSigninRequest();

  const answer = await router.handle(callbackRequest(started.request.state, started.cookie));

  expect(answer.status).toBe(401);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");
  expect(await answer.json()).toEqual({
    type: "about:blank",
    title: "Unbound token",
    status: 401,
    detail: "The connection token is not bound to a key.",
  });
  expect(answer.headers.get("set-cookie")).toBeNull();
  expect(sessions).toHaveLength(0);
  expect(tokenRequests).toHaveLength(1);
  expect(pending.size).toBe(0);
});

test("WEB-12: a second sign-in reads the keys of the issuer one time", async () => {
  const first = await signIn();
  expect(first.answer.status).toBe(303);
  expect(sessions).toHaveLength(1);
  expect(tokenRequests).toHaveLength(1);
  expect(issuerReads.filter((path) => path === AUTHORIZATION_SERVER_PATH)).toHaveLength(1);
  expect(issuerReads.filter((path) => path === KEYS_PATH)).toHaveLength(1);

  const second = await signIn();
  expect(second.answer.status).toBe(303);
  expect(sessions).toHaveLength(2);
  expect(second.session.id).not.toBe(first.session.id);

  // The second sign-in sends its own token request and reads neither the
  // metadata of the issuer nor its keys again.
  expect(tokenRequests).toHaveLength(2);
  expect(issuerReads.filter((path) => path === AUTHORIZATION_SERVER_PATH)).toHaveLength(1);
  expect(issuerReads.filter((path) => path === KEYS_PATH)).toHaveLength(1);
});

test("WEB-13: the cookie has its four attributes", async () => {
  const { answer, session } = await signIn();

  const cookie = answer.headers.get("set-cookie") ?? "";
  const [pair, ...attributes] = cookie.split(";").map((part) => part.trim());
  expect(pair).toBe(`__Host-session=${session.id}`);
  expect(attributes.map((attribute) => attribute.toLowerCase()).sort()).toEqual([
    "httponly",
    "path=/",
    "samesite=lax",
    "secure",
  ]);

  // The cookie holds the identifier of the session and no token.
  expect(cookie).not.toContain(session.token);
  expect(cookie).not.toContain("token");
  expect(answer.headers.get("location")).toBe("/");
});

test("WEB-14: no answer holds the connection token", async () => {
  const started = await startSigninRequest();
  const login = started.answer;
  const callback = await router.handle(callbackRequest(started.request.state, started.cookie));
  const session = sessions[0];
  if (session === undefined) throw new Error("The sign-in created no session.");
  const page = await router.handle(new Request(`${ORIGIN}/`));

  for (const answer of [login, callback, page]) {
    const text = await answerText(answer);
    expect(text).not.toContain(session.token);
    expect(text).not.toMatch(/"token"\s*:/);
  }

  // The page of the web app holds no token.
  const files = ["index.html", "app.js", "sw.js", "manifest.json"];
  for (const file of files) {
    const source = readFileSync(join(webapp.dir, file), "utf8");
    expect(source).not.toContain(session.token);
    expect(source).not.toMatch(/(access_token|connection[ _-]?token|"token"\s*:)/i);
  }

  // The token and the code verifier are in memory: no file of the data
  // directory of the test holds one of them.
  for (const text of filesBelow(environment.dir)) {
    expect(text).not.toContain(session.token);
    expect(text).not.toContain(started.request.verifier);
  }
});
