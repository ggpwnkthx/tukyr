import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { problem } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { openDeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { webAppRoutes } from "../src/webapp/files.ts";
import {
  endSignin,
  finishSignin,
  openSigninSessions,
  pageHint,
  signinAnswer,
  startSignin,
  type PageHint,
  type SigninRequest,
  type SigninSession,
  type SigninSessions,
} from "../src/webapp/signin.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createWebAppFixture, type WebAppFixture } from "./fixtures/webapp-files.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const CALLBACK = `${ORIGIN}/auth/callback`;
const CODE = "code-of-the-sign-in-1";
const ACCOUNT = "a1";

/** The paths of the sign-in and of the registration of the web app. */
const LOGIN_PATH = "/auth/login";
const CALLBACK_PATH = "/auth/callback";
const LOGOUT_PATH = "/auth/logout";
const REGISTRATION_PATH = "/v1/webapp/registration";

/** The name of the cookie of a sign-in session. */
const SESSION_COOKIE = "__Host-session";

/** The header of the answer of `/` that carries the hint of the page. */
const HINT_HEADER = "x-tukyr-page-hint";

/** The path to which the gateway redirects the person after a failed token request. */
const SIGNIN_FAILED_PATH = "/?signin=failed";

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

/** What the test token endpoint does with a token request. */
type TokenEndpoint =
  /** It answers with a connection token that is bound to the key of the proof. */
  | "token"
  /** It answers with the status 500. */
  | "server_error"
  /** It answers with the status 200 and no connection token. */
  | "no_token"
  /** It answers with a connection token for another audience. */
  | "other_audience"
  /** The request to it fails. */
  | "unreachable";

/** The gateway of a test: its sign-in sessions and its router. */
interface Gateway {
  sessions: SigninSessions;
  router: Router;
}

/** A sign-in that the redirect of `/auth/login` started. */
interface StartedSignin {
  state: string;
  verifier: string;
  /** The value of the header `Cookie` of the browser that started the sign-in. */
  cookie: string;
}

/** A sign-in that its callback finished. */
interface SignedIn {
  session: SigninSession;
  /** The value of the header `Cookie` of the browser of the person. */
  cookie: string;
  /** The code verifier of the sign-in request. */
  verifier: string;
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

/** The name and the text of every file below a directory. */
function filesBelow(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...filesBelow(path));
    } else {
      files.push(`${path}\n${readFileSync(path, "utf8")}`);
    }
  }
  return files;
}

/** The data key of the tests as a key that seals and opens. */
async function importDataKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** The hint of the page that the answer of `/` carries. */
function hintOf(answer: Response): PageHint {
  const header = answer.headers.get(HINT_HEADER);
  if (header === null) throw new Error("The answer of the page carries no hint.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(header);
  } catch {
    throw new Error(`The hint of the page is not JSON: ${header}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`The hint of the page is not a PageHint: ${header}`);
  }
  const hint = parsed as Record<string, unknown>;
  if (typeof hint.signedIn !== "boolean" || typeof hint.failed !== "boolean") {
    throw new Error(`The hint of the page is not a PageHint: ${header}`);
  }
  // A hint that holds another member is no hint of the page.
  expect(Object.keys(hint).sort()).toEqual(["failed", "signedIn"]);
  return { signedIn: hint.signedIn, failed: hint.failed };
}

/** A request for a path of the gateway, with a cookie if the test gives one. */
function request(path: string, cookie?: string): Request {
  return new Request(`${ORIGIN}${path}`, cookie === undefined ? undefined : { headers: { cookie } });
}

/** The cookie `__Host-signin` that an answer of `/auth/login` sets. */
function signinCookie(answer: Response): string {
  const pair = (answer.headers.get("set-cookie") ?? "").split(";")[0]?.trim() ?? "";
  if (!pair.startsWith("__Host-signin=")) throw new Error("The login set no cookie for the browser.");
  return pair;
}

/** The request of a callback of the issuer, with the cookie of the browser that sends it. */
function callbackRequest(state: string, cookie: string): Request {
  return request(`${CALLBACK_PATH}?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(state)}`, cookie);
}

let clock: ManualClock;
let issuer: TestIssuer;
let environment: TestEnv;
let webapp: WebAppFixture;
let config: Config;
let keys: CryptoKeyPair;
let pending: Map<string, SigninRequest>;
let gateway: Gateway;
let tokenEndpoint: TokenEndpoint;
/** The addresses of the requests that the test token endpoint received. */
let tokenRequests: string[];

/**
 * Starts the gateway of a test.
 *
 * A start makes new sign-in sessions and a new router over the same
 * configuration and the same data directory. The second start of a test is the
 * restart of the gateway.
 */
function startGateway(): Gateway {
  // The sessions read the time of the test, like the token of the test issuer.
  const sessions = openSigninSessions(clock);
  const router = createRouter();
  webAppRoutes(router, webapp.dir, config, sessions);

  router.add("GET", LOGIN_PATH, async (request) => {
    const outcome = startSignin(request, config, clock, keys, pending);
    if (outcome.ok) return outcome.value;
    return problem(503, "Sign-in unavailable", outcome.kind === "failure" ? outcome.message : "unknown");
  });
  router.add("GET", CALLBACK_PATH, async (request) => {
    const outcome = await finishSignin(request, config, clock, keys, fetchFn, pending);
    if (outcome.ok) sessions.add(outcome.value);
    return signinAnswer(outcome);
  });
  router.add("POST", LOGOUT_PATH, async (request) => {
    const outcome = endSignin(sessions, request);
    if (outcome.ok) return outcome.value;
    return problem(500, "Internal Server Error", "The gateway could not end the sign-in.");
  });

  return { sessions, router };
}

/**
 * Adds the rule of the registration of the web app to the router of a gateway.
 *
 * The registration route belongs to the card M3-S2-T04, which is not a part of
 * this branch. Until it exists, the test mounts this stand-in, which follows
 * the step 2 of that card: a request without a valid sign-in session gets the
 * status 401. The stand-in reads the session of the request with `pageHint`,
 * so it holds no cookie parser of its own.
 */
function mountRegistration(gateway: Gateway): void {
  gateway.router.add("POST", REGISTRATION_PATH, async (request) => {
    if (!pageHint(request, gateway.sessions).signedIn) {
      return problem(401, "Unauthorized", "The sign-in session is absent or not valid.");
    }
    return new Response(null, { status: 201 });
  });
}

/** The answer of the test token endpoint to a token request. */
async function answerTokenRequest(init: RequestInit | undefined): Promise<Response> {
  const proof = new Headers(init?.headers).get("dpop") ?? "";
  const header = decode(proof.split(".")[0] ?? "");
  const jwk = header === null ? null : header.jwk;
  if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) {
    return Response.json({ error: "invalid_dpop_proof" }, { status: 400 });
  }
  const key = jwk as Record<string, unknown>;
  const claims: Record<string, unknown> = {
    sub: ACCOUNT,
    aud: tokenEndpoint === "other_audience" ? "another-gateway" : "tukyr",
    scope: "tukyr",
    cnf: { jkt: sha256(JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y })) },
  };
  return Response.json({
    access_token: await issuer.token(claims),
    token_type: "DPoP",
    expires_in: 3600,
  });
}

/**
 * The fetch function of the gateway.
 *
 * The token endpoint is a test endpoint that records each request and answers
 * as `tokenEndpoint` says. Every other address, the metadata of the issuer and
 * its keys, is the test issuer.
 */
const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.href !== config.oidcTokenEndpoint) return fetch(input, init);

  tokenRequests.push(url.href);
  switch (tokenEndpoint) {
    case "server_error":
      return Promise.resolve(new Response(null, { status: 500 }));
    case "no_token":
      return Promise.resolve(Response.json({ error: "invalid_grant" }, { status: 200 }));
    case "unreachable":
      return Promise.reject(new Error("The token endpoint is unreachable."));
    case "token":
    case "other_audience":
      return answerTokenRequest(init);
  }
}) as unknown as typeof fetch;

/** Opens `/auth/login` and reads the sign-in request that its redirect started. */
async function startSigninRequest(): Promise<StartedSignin> {
  const answer = await gateway.router.handle(request(LOGIN_PATH));
  const location = new URL(answer.headers.get("location") ?? "about:blank");
  const state = location.searchParams.get("state") ?? "";
  const signin = pending.get(state);
  if (signin === undefined) throw new Error("The sign-in request is not pending.");
  return { state, verifier: signin.verifier, cookie: signinCookie(answer) };
}

/** Signs a person in and reads the session of the callback. */
async function signIn(): Promise<SignedIn> {
  const started = await startSigninRequest();
  const answer = await gateway.router.handle(callbackRequest(started.state, started.cookie));
  if (answer.status !== 303) throw new Error(`The sign-in answered with the status ${answer.status}.`);
  const cookie = answer.headers.get("set-cookie") ?? "";
  const id = cookie.split(";")[0]?.split("=")[1] ?? "";
  const session = gateway.sessions.get(id);
  if (session === null) throw new Error("The sign-in created no session.");
  return { session, cookie: `${SESSION_COOKIE}=${id}`, verifier: started.verifier };
}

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
  tokenEndpoint = "token";
  tokenRequests = [];
  gateway = startGateway();
});

afterEach(async () => {
  await issuer.close();
  webapp.cleanup();
  environment.cleanup();
});

test("WEB-15: the logout deletes the session and the cookie", async () => {
  const first = await signIn();
  const second = await signIn();
  expect(gateway.sessions.size()).toBe(2);

  // A browser sends its other cookies in the same header.
  const answer = await gateway.router.handle(
    new Request(`${ORIGIN}${LOGOUT_PATH}`, {
      method: "POST",
      headers: { cookie: `theme=dark; ${first.cookie}` },
    }),
  );

  // The session of the cookie is gone, and the session of the other browser stays.
  expect(gateway.sessions.size()).toBe(1);
  expect(gateway.sessions.get(first.session.id)).toBeNull();
  expect(gateway.sessions.get(second.session.id)).toEqual(second.session);

  // The answer redirects the person to the page and sets a cookie that deletes `__Host-session`.
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe("/");
  const cookie = answer.headers.get("set-cookie") ?? "";
  const [pair, ...attributes] = cookie.split(";").map((part) => part.trim());
  expect(pair).toBe(`${SESSION_COOKIE}=`);
  expect(attributes.map((attribute) => attribute.toLowerCase()).sort()).toEqual([
    "expires=thu, 01 jan 1970 00:00:00 gmt",
    "httponly",
    "max-age=0",
    "path=/",
    "samesite=lax",
    "secure",
  ]);
  expect(cookie).not.toContain(first.session.token);

  // The cookie of the person who ended the sign-in names no session any more.
  const page = await gateway.router.handle(request("/", first.cookie));
  expect(hintOf(page)).toEqual({ signedIn: false, failed: false });
  const other = await gateway.router.handle(request("/", second.cookie));
  expect(hintOf(other)).toEqual({ signedIn: true, failed: false });

  // The end of a sign-in that is not there succeeds and changes no session.
  for (const cookie of [undefined, first.cookie]) {
    const again = await gateway.router.handle(
      new Request(`${ORIGIN}${LOGOUT_PATH}`, {
        method: "POST",
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      }),
    );
    expect(again.status).toBe(303);
    expect(again.headers.get("set-cookie")).toBe(answer.headers.get("set-cookie"));
    expect(gateway.sessions.size()).toBe(1);
  }

  // Only `POST /auth/logout` ends a sign-in.
  const get = await gateway.router.handle(request(LOGOUT_PATH, first.cookie));
  expect(get.status).toBe(405);
  expect(gateway.sessions.size()).toBe(1);
});

test("WEB-16: the gateway makes one attempt at the token endpoint", async () => {
  for (const mode of ["server_error", "unreachable"] as const) {
    tokenEndpoint = mode;
    const started = await startSigninRequest();

    const answer = await gateway.router.handle(callbackRequest(started.state, started.cookie));

    // One callback sends one token request.
    expect(tokenRequests).toEqual([config.oidcTokenEndpoint]);
    expect(answer.headers.get("set-cookie")).toBeNull();
    expect(gateway.sessions.size()).toBe(0);

    // The callback that follows sends none: the state of a callback is used once.
    const replay = await gateway.router.handle(callbackRequest(started.state, started.cookie));
    expect(replay.status).toBe(400);
    expect(tokenRequests).toEqual([config.oidcTokenEndpoint]);

    tokenRequests = [];
  }
});

test("WEB-17: a failed token request gives no session", async () => {
  for (const mode of ["server_error", "no_token", "unreachable"] as const) {
    tokenEndpoint = mode;
    const started = await startSigninRequest();

    const answer = await gateway.router.handle(callbackRequest(started.state, started.cookie));

    // No session, no cookie, and the person goes to the page of the failed sign-in.
    expect(gateway.sessions.size()).toBe(0);
    expect(pending.size).toBe(0);
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe(SIGNIN_FAILED_PATH);
    expect(answer.headers.get("set-cookie")).toBeNull();

    // The page tells the person that the token request failed.
    const page = await gateway.router.handle(request(SIGNIN_FAILED_PATH));
    expect(page.status).toBe(200);
    expect(hintOf(page)).toEqual({ signedIn: false, failed: true });
  }

  // A token that the gateway refuses is no failed token request: the answer
  // stays the problem document of the card M3-S2-T02.
  tokenEndpoint = "other_audience";
  const started = await startSigninRequest();
  const refused = await gateway.router.handle(callbackRequest(started.state, started.cookie));
  expect(refused.status).toBe(401);
  expect(refused.headers.get("content-type")).toBe("application/problem+json");
  expect(refused.headers.get("set-cookie")).toBeNull();
  expect(gateway.sessions.size()).toBe(0);
});

test("WEB-21: the hint tells the page that it has a session", async () => {
  const { session, cookie } = await signIn();

  const withCookie = await gateway.router.handle(request("/", cookie));
  expect(withCookie.status).toBe(200);
  expect(withCookie.headers.get("content-type")).toBe("text/html");
  expect(withCookie.headers.get(HINT_HEADER)).toBe('{"signedIn":true,"failed":false}');
  expect(hintOf(withCookie)).toEqual({ signedIn: true, failed: false });
  expect(pageHint(request("/", cookie), gateway.sessions)).toEqual({ signedIn: true, failed: false });

  // The page is the file of the web app as it is.
  expect(await withCookie.text()).toBe(readFileSync(join(webapp.dir, "index.html"), "utf8"));

  // The answer of the page carries no connection token and no identifier of a session.
  const text = `${withCookie.status}\n${JSON.stringify([...withCookie.headers])}`;
  expect(text).not.toContain(session.token);
  expect(text).not.toContain(session.id);

  // The answer of one person goes to no other person through a cache.
  expect(withCookie.headers.get("cache-control")).toBe("no-store");
  expect(withCookie.headers.get("vary")).toBe("cookie");

  // A request without a cookie, with a cookie of another value and with an empty cookie has no session.
  for (const other of [undefined, `${SESSION_COOKIE}=another-session`, `${SESSION_COOKIE}=`]) {
    const without = await gateway.router.handle(request("/", other));
    expect(without.headers.get(HINT_HEADER)).toBe('{"signedIn":false,"failed":false}');
    expect(hintOf(without)).toEqual({ signedIn: false, failed: false });
    expect(pageHint(request("/", other), gateway.sessions)).toEqual({ signedIn: false, failed: false });
  }

  // The hint follows the sessions: it is false after the end of the sign-in.
  await gateway.router.handle(new Request(`${ORIGIN}${LOGOUT_PATH}`, { method: "POST", headers: { cookie } }));
  expect(hintOf(await gateway.router.handle(request("/", cookie)))).toEqual({ signedIn: false, failed: false });

  // The other files of the web app carry no hint.
  const manifest = await gateway.router.handle(request("/manifest.json", cookie));
  expect(manifest.headers.get(HINT_HEADER)).toBeNull();

  // A session whose connection token expired is no session: one second before the expiry of the token it is valid.
  const expiring = await signIn();
  const lifetime = expiring.session.expiresAt - clock.now();
  clock.advance(lifetime - 1);
  expect(hintOf(await gateway.router.handle(request("/", expiring.cookie)))).toEqual({ signedIn: true, failed: false });
  expect(gateway.sessions.size()).toBe(1);

  // At the moment the token expires the session is no session, and it leaves the memory.
  clock.advance(1);
  expect(hintOf(await gateway.router.handle(request("/", expiring.cookie)))).toEqual({ signedIn: false, failed: false });
  expect(gateway.sessions.size()).toBe(0);
});

test("WEB-22: the hint tells the page that the token request failed", async () => {
  const { cookie } = await signIn();

  // The query of the failed sign-in tells the page that the token request failed.
  const without = await gateway.router.handle(request(SIGNIN_FAILED_PATH));
  expect(hintOf(without)).toEqual({ signedIn: false, failed: true });
  expect(pageHint(request(SIGNIN_FAILED_PATH), gateway.sessions)).toEqual({ signedIn: false, failed: true });

  // A request that has a session gets no failure, whatever its query is.
  const withCookie = await gateway.router.handle(request(SIGNIN_FAILED_PATH, cookie));
  expect(hintOf(withCookie)).toEqual({ signedIn: true, failed: false });
  expect(pageHint(request(SIGNIN_FAILED_PATH, cookie), gateway.sessions)).toEqual({ signedIn: true, failed: false });

  // Only the query `signin=failed` tells a failure.
  for (const path of ["/", "/?signin=other", "/?signin=", "/?other=failed", "/?SIGNIN=failed"]) {
    expect(hintOf(await gateway.router.handle(request(path)))).toEqual({ signedIn: false, failed: false });
  }

  // A cookie that names no session is a request without a session.
  const unknown = await gateway.router.handle(request(SIGNIN_FAILED_PATH, `${SESSION_COOKIE}=another-session`));
  expect(hintOf(unknown)).toEqual({ signedIn: false, failed: true });
});

test("GTW-20: a restart ends every sign-in", async () => {
  // The gateway keeps its records in its data directory.
  const dataKey = await importDataKey();
  const records = await openRecordStore(config.dataDir, dataKey);
  if (!records.ok) throw new Error("The data directory cannot be opened.");
  const devices = await openDeviceStore(records.value, dataKey);
  if (!devices.ok) throw new Error("The store of the devices cannot be opened.");
  const saved = await devices.value.save({
    account: ACCOUNT,
    deviceId: "n1",
    platform: "webpush",
    kind: "notifier",
    token: null,
    keyPackages: [],
  });
  expect(saved.ok).toBe(true);

  // The person signs in, and a registration with the cookie of the session succeeds.
  const signedIn = await signIn();
  const waiting = await startSigninRequest();
  mountRegistration(gateway);
  const registration = () =>
    gateway.router.handle(
      new Request(`${ORIGIN}${REGISTRATION_PATH}`, { method: "POST", headers: { cookie: signedIn.cookie } }),
    );
  expect((await registration()).status).toBe(201);
  expect(gateway.sessions.size()).toBe(1);

  // The gateway restarts: the same configuration and the same data directory,
  // and new sessions, new sign-in requests and a new router.
  gateway = startGateway();
  pending = new Map();
  mountRegistration(gateway);
  expect(gateway.sessions.size()).toBe(0);
  expect(gateway.sessions.get(signedIn.session.id)).toBeNull();

  // A registration with the old cookie gets the status 401.
  const afterRestart = await registration();
  expect(afterRestart.status).toBe(401);
  expect(await afterRestart.json()).toEqual({
    type: "about:blank",
    title: "Unauthorized",
    status: 401,
    detail: "The sign-in session is absent or not valid.",
  });
  expect(hintOf(await gateway.router.handle(request("/", signedIn.cookie)))).toEqual({ signedIn: false, failed: false });

  // A callback of a sign-in that the first run started is no callback of the second run.
  const late = await gateway.router.handle(callbackRequest(waiting.state, waiting.cookie));
  expect(late.status).toBe(400);
  expect(gateway.sessions.size()).toBe(0);

  // The records of the data directory survived the restart, and no file of
  // the data directory holds a session.
  const reopened = await openRecordStore(config.dataDir, dataKey);
  if (!reopened.ok) throw new Error("The data directory cannot be opened again.");
  const devicesAfterRestart = await openDeviceStore(reopened.value, dataKey);
  if (!devicesAfterRestart.ok) throw new Error("The store of the devices cannot be opened again.");
  const listed = await devicesAfterRestart.value.list(ACCOUNT);
  expect(listed.ok).toBe(true);
  if (!listed.ok) return;
  expect(listed.value.map((device) => device.deviceId)).toEqual(["n1"]);

  const files = filesBelow(config.dataDir);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    expect(file).not.toContain(signedIn.session.id);
    expect(file).not.toContain(signedIn.session.token);
    expect(file).not.toContain(signedIn.verifier);
    expect(file).not.toContain(waiting.verifier);
    expect(file).not.toContain(SESSION_COOKIE);
    expect(file.toLowerCase()).not.toContain("session");
  }
});
