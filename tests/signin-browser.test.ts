/**
 * The sign-in of the web app belongs to the browser that started it.
 *
 * Every test starts the gateway with `startGateway` on a port of the loopback
 * interface and talks to it over real sockets. It runs a sign-in without
 * `bound_key` against the test issuer and a bound sign-in against the issuer
 * that imitates authentik. The token endpoint of both is a test endpoint that
 * records each request: it checks the proof of possession the way an issuer
 * does, and it answers with a connection token or with a token pair.
 *
 * A test plays the attack of a login CSRF: an attacker starts a sign-in in
 * their own browser, signs in at the issuer with their own account, and makes
 * the browser of a victim open the callback URL. A browser of this file is a
 * jar of cookies: it keeps the cookies that an answer sets, it drops a cookie
 * that an answer deletes, and it sends its cookies with every request.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
import { createAuthentikIssuer, type AuthentikIssuer } from "./fixtures/authentik.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createWebAppFixture, type WebAppFixture } from "./fixtures/webapp-files.ts";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The paths of the sign-in. */
const LOGIN_PATH = "/auth/login";
const CALLBACK_PATH = "/auth/callback";

/** The redirect URI of the sign-in. */
const CALLBACK = `${ORIGIN}${CALLBACK_PATH}`;

/** The name of the cookie that binds a sign-in to its browser, and the name of the cookie of a session. */
const SIGNIN_COOKIE = "__Host-signin";
const SESSION_COOKIE = "__Host-session";

/** The header of the answer of `/` that tells whether the request has a session. */
const HINT_HEADER = "x-tukyr-page-hint";

/** The accounts of the attack: the attacker signs in at the issuer with their own account. */
const ATTACKER = "attacker";
const VICTIM = "victim";

/** The seconds for which the cookie of a sign-in is kept. */
const SIGNIN_REQUEST_SECONDS = 600;

/** The canonical base64url of 32 bytes: 43 characters. */
const BROWSER_VALUE = /^[A-Za-z0-9_-]{43}$/;

/** The two kinds of sign-in. */
const KINDS = [
  { name: "a sign-in without bound_key", bound: false },
  { name: "a bound sign-in", bound: true },
] as const;

/** The clock of the tests, which does not move. */
const clock: Clock = { now: (): number => NOW };

/** A token request that the test token endpoint recorded. */
interface RecordedTokenRequest {
  url: string;
  method: string;
  headers: Headers;
  body: URLSearchParams;
}

/** The proof of possession of a token request, after its check. */
type CheckedProof =
  | { ok: true; thumbprint: string; jwk: Record<string, unknown>; c_s256: unknown }
  | { ok: false; reason: string };

/** A code that the test authorization endpoint issued for a sign-in. */
interface IssuedCode {
  code: string;
  nonce: string;
  /** The key thumbprint that the code is bound to, or `null` for a code without a binding. */
  dpopJkt: string | null;
  challenge: string;
  account: string;
}

/** The options of a gateway of a test. */
interface HarnessOptions {
  /** The settings that replace the settings of the test environment. */
  overrides?: Record<string, string | undefined>;
  /** The first request to the issuer fails, so that the gateway writes a log line at its start. */
  unreadableFirstRead?: boolean;
}

/** A gateway of a test, with what the test needs to talk to it. */
interface Harness {
  bound: boolean;
  /** The address of the server on the loopback interface. */
  base: string;
  /** The codes of the test authorization endpoint that no token request has used. */
  codes: Map<string, IssuedCode>;
  /** The token requests that the test token endpoint recorded. */
  tokenRequests: RecordedTokenRequest[];
  /** The addresses of the issuer that the gateway read, without the token endpoint. */
  issuerReads: string[];
  /** The lines that the gateway wrote to the log. */
  logs(): string[];
  /** The directory of the data of the gateway. */
  dataDir: string;
  stop(): Promise<void>;
}

/** A sign-in that the redirect of `/auth/login` started. */
interface Started {
  answer: Response;
  /** The redirect of `/auth/login` to the authorization endpoint. */
  location: URL;
  state: string;
  nonce: string;
  challenge: string;
  dpopJkt: string | null;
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

/** The text of an outcome that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/**
 * Checks the proof of possession of a token request the way an issuer does.
 *
 * The check verifies the signature with the public key of the header of the
 * proof, and it reads the claims `htm`, `htu`, `iat`, `jti` and `c_s256`.
 */
async function checkProof(proof: string | null, htu: string): Promise<CheckedProof> {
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
  if (htm !== "POST" || payload.htu !== htu || iat !== NOW) return { ok: false, reason: "claims" };
  const thumbprint = sha256(JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y }));
  return { ok: true, thumbprint, jwk: key, c_s256: payload.c_s256 };
}

const running: Harness[] = [];

/**
 * Starts a gateway of a test.
 *
 * A sign-in whose scopes hold `bound_key` runs against the authentik fixture,
 * which signs its token pairs with RS256. A sign-in without that scope runs
 * against the test issuer, which signs connection tokens with ES256. The
 * token endpoint of both is the test endpoint of the fetch function.
 */
async function harness(bound: boolean, options: HarnessOptions = {}): Promise<Harness> {
  const issuer: TestIssuer | AuthentikIssuer = bound
    ? await createAuthentikIssuer(clock)
    : await createTestIssuer(clock);
  const origin = new URL(issuer.url).origin;
  const tokenEndpoint = bound ? `${origin}/application/o/token/` : `${issuer.url}/token`;
  const environment = createTestEnv({
    PORT: "0",
    OIDC_ISSUER: issuer.url,
    OIDC_ALGORITHMS: bound ? "RS256" : "ES256",
    OIDC_AUTHORIZATION_ENDPOINT: bound ? `${origin}/application/o/authorize/` : `${issuer.url}/authorize`,
    OIDC_TOKEN_ENDPOINT: tokenEndpoint,
    OIDC_REDIRECT_URI: CALLBACK,
    ...(bound
      ? {
          TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: issuer.url, audience: "tukyr", token_types: ["JWT"] }]),
          OIDC_SIGNIN_SCOPES: "tukyr bound_key",
          OIDC_SIGNIN_CODE_HASH_CLAIM: "c_s256",
        }
      : {}),
    ...options.overrides,
  });
  const webApp = createWebAppFixture();

  const codes = new Map<string, IssuedCode>();
  const tokenRequests: RecordedTokenRequest[] = [];
  const issuerReads: string[] = [];
  const lines: string[] = [];
  let unreadable = options.unreadableFirstRead === true ? 1 : 0;
  const logged = spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const testFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === tokenEndpoint) {
      const recorded: RecordedTokenRequest = {
        url: url.href,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: new URLSearchParams(typeof init?.body === "string" ? init.body : ""),
      };
      tokenRequests.push(recorded);
      return answerTokenRequest(issuer, bound, codes, recorded);
    }
    if (url.href.startsWith(issuer.url)) {
      issuerReads.push(url.href);
      if (unreadable > 0) {
        unreadable -= 1;
        return Promise.reject(new Error("The issuer cannot be read."));
      }
    }
    return fetch(input, init);
  }) as typeof fetch;
  const lookup = (host: string): Promise<Outcome<string[]>> =>
    Promise.resolve(
      host === "push.test"
        ? success(["203.0.113.5"])
        : failure("not_found", "The host of the endpoint cannot be resolved."),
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
    environment.cleanup();
    webApp.cleanup();
    throw new Error(`The gateway of the test does not start: ${message(started)}`);
  }
  const gateway: GatewayHandle = started.value;
  // The reads of the issuer that the start needed are no read of a sign-in.
  issuerReads.length = 0;

  const result: Harness = {
    bound,
    base: `http://127.0.0.1:${gateway.port}`,
    codes,
    tokenRequests,
    issuerReads,
    logs: (): string[] => [...lines],
    dataDir: environment.env.DATA_DIR ?? "",
    async stop(): Promise<void> {
      await gateway.stop();
      logged.mockRestore();
      await issuer.close();
      environment.cleanup();
      webApp.cleanup();
    },
  };
  running.push(result);
  return result;
}

/** The answer of the test token endpoint to a recorded request. */
async function answerTokenRequest(
  issuer: TestIssuer | AuthentikIssuer,
  bound: boolean,
  codes: Map<string, IssuedCode>,
  recorded: RecordedTokenRequest,
): Promise<Response> {
  const refuse = (error: string): Response => Response.json({ error }, { status: 400 });
  // A code is used once, as the code of an issuer is.
  const issued = recorded.body.get("code") ?? "";
  const code = codes.get(issued);
  if (code === undefined) return refuse("invalid_grant");
  codes.delete(issued);
  if (
    recorded.method !== "POST" ||
    recorded.body.get("grant_type") !== "authorization_code" ||
    recorded.body.get("redirect_uri") !== CALLBACK
  ) {
    return refuse("invalid_request");
  }
  if (sha256(recorded.body.get("code_verifier") ?? "") !== code.challenge) return refuse("invalid_grant");

  const proof = await checkProof(recorded.headers.get("dpop"), recorded.url);
  if (!proof.ok) return refuse("invalid_dpop_proof");
  // A code that is bound to a key takes a proof of that key with the hash of the code.
  if (code.dpopJkt !== null && (proof.thumbprint !== code.dpopJkt || proof.c_s256 !== sha256(code.code))) {
    return refuse("invalid_dpop_proof");
  }

  if (!bound) {
    const claims: Record<string, unknown> = {
      sub: code.account,
      aud: "tukyr",
      scope: "tukyr",
      cnf: { jkt: proof.thumbprint },
    };
    return Response.json({
      access_token: await (issuer as TestIssuer).token(claims),
      token_type: "DPoP",
      expires_in: 3600,
    });
  }
  const pair = await (issuer as AuthentikIssuer).pair(code.account, proof.jwk, "code", {
    id: { claims: { nonce: code.nonce } },
  });
  return Response.json({ access_token: pair.accessToken, id_token: pair.idToken, token_type: "DPoP", expires_in: 300 });
}

/** The value of the header `Cookie` that a browser sends, or `undefined` if it holds no cookie. */
function cookieHeader(browser: Map<string, string>): string | undefined {
  return browser.size === 0 ? undefined : [...browser].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** Takes the cookies that an answer sets, as a browser does. */
function receive(browser: Map<string, string>, answer: Response): void {
  for (const cookie of answer.headers.getSetCookie()) {
    const parts = cookie.split(";").map((part) => part.trim());
    const pair = parts[0] ?? "";
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    const deleted = parts.slice(1).some((attribute) => /^(max-age=0|expires=thu, 01 jan 1970)/i.test(attribute));
    if (deleted) browser.delete(pair.slice(0, separator));
    else browser.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
}

/** Sends a request to the gateway with the header `Cookie` that is given. */
async function open(h: Harness, path: string, cookie: string | undefined): Promise<Response> {
  return fetch(`${h.base}${path}`, { redirect: "manual", ...(cookie === undefined ? {} : { headers: { cookie } }) });
}

/** A browser visits a path of the gateway: it sends its cookies and takes the cookies of the answer. */
async function visit(h: Harness, browser: Map<string, string>, path: string): Promise<Response> {
  const answer = await open(h, path, cookieHeader(browser));
  receive(browser, answer);
  return answer;
}

/** A browser opens `/auth/login`, with the header `Cookie` that is given or with its own cookies. */
async function login(h: Harness, browser: Map<string, string>, cookie?: string): Promise<Started> {
  const answer = await open(h, LOGIN_PATH, cookie ?? cookieHeader(browser));
  receive(browser, answer);
  const location = new URL(answer.headers.get("location") ?? "about:blank");
  return {
    answer,
    location,
    state: location.searchParams.get("state") ?? "",
    nonce: location.searchParams.get("nonce") ?? "",
    challenge: location.searchParams.get("code_challenge") ?? "",
    dpopJkt: location.searchParams.get("dpop_jkt"),
  };
}

/**
 * The authorization endpoint of the test: it issues a code for the sign-in of
 * an account, and it answers the address of the callback.
 */
function authorize(h: Harness, started: Started, account: string): string {
  const code = `code-of-${account}-${crypto.randomUUID()}`;
  h.codes.set(code, { code, nonce: started.nonce, dpopJkt: started.dpopJkt, challenge: started.challenge, account });
  return `${CALLBACK_PATH}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(started.state)}`;
}

/** Tells whether the request of a browser has a sign-in session. */
async function signedIn(h: Harness, cookie: string | undefined): Promise<boolean> {
  const page = await open(h, "/", cookie);
  expect(page.status).toBe(200);
  return page.headers.get(HINT_HEADER) === '{"signedIn":true,"failed":false}';
}

/**
 * Checks that a callback is refused as a callback of an unknown state is: the
 * status, the problem document, no cookie, no token request and no read of the
 * issuer.
 */
async function expectInvalidState(h: Harness, answer: Response): Promise<Record<string, unknown>> {
  expect(answer.status).toBe(400);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");
  const body: unknown = await answer.json();
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("The answer is no problem document.");
  }
  // The answer sets no cookie: no session starts, and the cookie of the sign-in is not deleted.
  expect(answer.headers.getSetCookie()).toEqual([]);
  expect(h.tokenRequests).toHaveLength(0);
  expect(h.issuerReads).toHaveLength(0);
  return body as Record<string, unknown>;
}

/** The cookie `__Host-signin` of a browser. */
function signinValue(browser: Map<string, string>): string {
  const value = browser.get(SIGNIN_COOKIE);
  if (value === undefined) throw new Error("The browser holds no cookie of a sign-in.");
  return value;
}

/** The headers `Cookie` of a callback that the browser of the sign-in must not finish. */
function malformedCookies(good: string): { name: string; cookie: string }[] {
  // The last character of the canonical base64url of 32 bytes is one of `AEIMQUYcgkosw048`.
  const other = `${good.slice(0, 42)}${good.endsWith("A") ? "Q" : "A"}`;
  return [
    { name: "no cookie", cookie: "" },
    { name: "an empty value", cookie: `${SIGNIN_COOKIE}=` },
    { name: "a value of 42 characters", cookie: `${SIGNIN_COOKIE}=${good.slice(0, 42)}` },
    { name: "a value of 44 characters", cookie: `${SIGNIN_COOKIE}=${good}A` },
    { name: "a padded value", cookie: `${SIGNIN_COOKIE}=${good}=` },
    { name: "a value with the characters + and /", cookie: `${SIGNIN_COOKIE}=${"A".repeat(41)}+/` },
    { name: "a value whose last character is not canonical", cookie: `${SIGNIN_COOKIE}=${"A".repeat(42)}B` },
    { name: "a value with a space", cookie: `${SIGNIN_COOKIE}=${good.slice(0, 21)} ${good.slice(22)}` },
    { name: "a quoted value", cookie: `${SIGNIN_COOKIE}="${good}"` },
    { name: "a value that is not base64url", cookie: `${SIGNIN_COOKIE}=${good.slice(0, 42)}.` },
    { name: "a flag without a value", cookie: SIGNIN_COOKIE },
    { name: "a cookie of another name", cookie: `signin=${good}; __Host-signin-2=${good}` },
    { name: "the value twice with another value", cookie: `${SIGNIN_COOKIE}=${good}; ${SIGNIN_COOKIE}=${other}` },
    { name: "another value and the value", cookie: `${SIGNIN_COOKIE}=${other}; ${SIGNIN_COOKIE}=${good}` },
    { name: "the value and a malformed value", cookie: `${SIGNIN_COOKIE}=${good}; ${SIGNIN_COOKIE}=short` },
  ];
}

afterEach(async () => {
  for (const h of running.splice(0)) await h.stop();
});

for (const { name, bound } of KINDS) {
  test(`${name}: the callback of another browser creates no session and sends no request to the issuer`, async () => {
    const h = await harness(bound);
    const attacker = new Map<string, string>();
    const victim = new Map<string, string>();
    const started = await login(h, attacker);
    // The attacker signs in at the issuer with their own account, and the issuer redirects to the callback.
    const target = authorize(h, started, ATTACKER);

    // The victim opens the callback URL of the attacker in a browser that holds no cookie.
    const withoutCookie = await open(h, target, undefined);
    const refusedWithout = await expectInvalidState(h, withoutCookie);

    // The victim opens it in a browser that holds the cookie of a sign-in of its own.
    const own = await login(h, victim);
    const ownTarget = authorize(h, own, VICTIM);
    const withOwnCookie = await open(h, target, cookieHeader(victim));
    const refusedWithOwn = await expectInvalidState(h, withOwnCookie);

    // The answer tells nothing of the cookie: it is the answer of a callback whose state is unknown.
    const unknown = await open(h, `${CALLBACK_PATH}?code=code-of-the-attacker&state=unknown`, cookieHeader(victim));
    expect(unknown.status).toBe(400);
    const unknownBody = await expectInvalidState(h, unknown);
    expect(refusedWithout).toEqual(unknownBody);
    expect(refusedWithOwn).toEqual(unknownBody);
    expect(refusedWithOwn).toEqual({
      type: "about:blank",
      title: "Invalid state",
      status: 400,
      detail: "The state of the callback does not match the sign-in request.",
    });

    // The browser of the victim has no session: it is not signed in to the account of the attacker.
    expect(await signedIn(h, cookieHeader(victim))).toBe(false);
    expect(await signedIn(h, undefined)).toBe(false);

    // The browser that started the sign-in still finishes it, and it gets the session of the attacker.
    const finished = await visit(h, attacker, target);
    expect(finished.status).toBe(303);
    expect(finished.headers.get("location")).toBe("/");
    expect(finished.headers.get("set-cookie") ?? "").toStartWith(`${SESSION_COOKIE}=`);
    expect(h.tokenRequests).toHaveLength(1);
    expect(h.tokenRequests[0]?.body.get("code")).toBe(new URL(target, ORIGIN).searchParams.get("code"));
    expect([...attacker.keys()].sort()).toEqual([SESSION_COOKIE, SIGNIN_COOKIE]);
    expect(await signedIn(h, cookieHeader(attacker))).toBe(true);

    // The state of the sign-in works once: a second callback with the cookie of the attacker is refused.
    const replay = await visit(h, attacker, target);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual(unknownBody);
    expect(h.tokenRequests).toHaveLength(1);

    // The callback of the attacker used nothing of the sign-in of the victim, which still finishes.
    const ownFinished = await visit(h, victim, ownTarget);
    expect(ownFinished.status).toBe(303);
    expect(h.tokenRequests).toHaveLength(2);
    expect(await signedIn(h, cookieHeader(victim))).toBe(true);
  });

  test(`${name}: two tabs of one browser both finish`, async () => {
    const h = await harness(bound);
    const browser = new Map<string, string>();

    // The first tab opens `/auth/login`, and the browser keeps the cookie of the sign-in.
    const first = await login(h, browser);
    const value = signinValue(browser);
    expect(value).toMatch(BROWSER_VALUE);

    // The second tab opens `/auth/login` with that cookie: it keeps the value and gets another state.
    const second = await login(h, browser);
    expect(signinValue(browser)).toBe(value);
    expect(second.state).not.toBe(first.state);

    // The first tab finishes, and its callback does not delete the cookie of the sign-in.
    const firstAnswer = await visit(h, browser, authorize(h, first, "a1"));
    expect(firstAnswer.status).toBe(303);
    expect(signinValue(browser)).toBe(value);

    // The second tab finishes with the same cookie.
    const secondAnswer = await visit(h, browser, authorize(h, second, "a2"));
    expect(secondAnswer.status).toBe(303);
    expect(h.tokenRequests).toHaveLength(2);
    expect(await signedIn(h, cookieHeader(browser))).toBe(true);
  });

  test(`${name}: a callback with a malformed cookie is refused and leaves the sign-in to its browser`, async () => {
    const h = await harness(bound);
    const browser = new Map<string, string>();
    const started = await login(h, browser);
    const target = authorize(h, started, "a1");
    const good = signinValue(browser);
    const cases = [
      ...malformedCookies(good),
      // The browser of another sign-in holds a well-formed cookie, and it is not the cookie of this sign-in.
      { name: "the cookie of another browser", cookie: `${SIGNIN_COOKIE}=${"A".repeat(42)}A` },
    ];
    expect(cases).toHaveLength(16);

    for (const { name: label, cookie } of cases) {
      const answer = await open(h, target, cookie === "" ? undefined : cookie);
      const body = await expectInvalidState(h, answer);
      expect(body).toEqual({
        type: "about:blank",
        title: "Invalid state",
        status: 400,
        detail: "The state of the callback does not match the sign-in request.",
      });
    }

    // The browser that started the sign-in still finishes it.
    const finished = await visit(h, browser, target);
    expect(finished.status).toBe(303);

    // The same value twice is one cookie: the next sign-in of the browser finishes with it as well.
    const next = await login(h, browser);
    const twice = await open(h, authorize(h, next, "a2"), `${SIGNIN_COOKIE}=${good}; ${SIGNIN_COOKIE}=${good}`);
    expect(twice.status).toBe(303);
    expect(h.tokenRequests).toHaveLength(2);
  });

  test(`${name}: a login with a cookie that is not well formed gets a new value`, async () => {
    const h = await harness(bound);
    const good = "A".repeat(42) + "Q";
    const headers = [...malformedCookies(good), { name: "a well-formed cookie", cookie: `${SIGNIN_COOKIE}=${good}` }];

    for (const { name: label, cookie } of headers) {
      const browser = new Map<string, string>();
      const started = await login(h, browser, cookie);
      expect(started.answer.status).toBe(302);
      const value = signinValue(browser);
      expect(value).toMatch(BROWSER_VALUE);
      if (label === "a well-formed cookie") {
        // The same value twice is one well-formed cookie as well.
        expect(value).toBe(good);
      } else {
        // The new value is none of the values that the request brought.
        expect(value).not.toBe(good);
        expect(value).not.toBe(`${good.slice(0, 42)}${good.endsWith("A") ? "Q" : "A"}`);
        expect(cookie).not.toContain(value);
      }

      // The value of the answer finishes the sign-in that the answer started.
      const answer = await visit(h, browser, authorize(h, started, "a1"));
      expect(answer.status).toBe(303);
    }
    expect(h.tokenRequests).toHaveLength(headers.length);
  });

  test(`${name}: the cookie of the sign-in has its five attributes`, async () => {
    const h = await harness(bound);
    const browser = new Map<string, string>();

    // The login sets one cookie, with the attributes of a cookie that only the
    // browser of the origin reads and that expires after ten minutes.
    const started = await login(h, browser);
    expect(started.answer.status).toBe(302);
    const cookies = started.answer.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const [pair, ...attributes] = (cookies[0] ?? "").split(";").map((part) => part.trim());
    expect(pair).toBe(`${SIGNIN_COOKIE}=${signinValue(browser)}`);
    expect(attributes.map((attribute) => attribute.toLowerCase()).sort()).toEqual([
      "httponly",
      `max-age=${SIGNIN_REQUEST_SECONDS}`,
      "path=/",
      "samesite=lax",
      "secure",
    ]);

    // The login of a second tab sets the same cookie again.
    const second = await login(h, browser);
    expect(second.answer.headers.getSetCookie()).toEqual(cookies);

    // A refused callback sets no cookie, and a finished callback sets the
    // cookie of the session and no cookie of the sign-in.
    const target = authorize(h, started, "a1");
    const refused = await open(h, target, undefined);
    expect(refused.status).toBe(400);
    expect(refused.headers.getSetCookie()).toEqual([]);
    const finished = await visit(h, browser, target);
    expect(finished.status).toBe(303);
    const set = finished.headers.getSetCookie();
    expect(set).toHaveLength(1);
    expect(set[0]).toStartWith(`${SESSION_COOKIE}=`);
  });

  test(`${name}: the value of the cookie is random and is in no log, no body and no redirect`, async () => {
    const h = await harness(bound, { unreadableFirstRead: true });
    const first = new Map<string, string>();
    const second = new Map<string, string>();
    const a = await login(h, first);
    const b = await login(h, second);
    const value = signinValue(first);
    const hash = sha256(value);

    // The value is 32 random bytes: it is not the value of another browser, and
    // it is derived from neither the state, nor the nonce, nor the code
    // challenge, nor the key thumbprint of the redirect.
    expect(value).toMatch(BROWSER_VALUE);
    expect(Buffer.from(value, "base64url")).toHaveLength(32);
    expect(signinValue(second)).not.toBe(value);
    const query = a.location.searchParams;
    expect([...query.keys()].sort()).toEqual([
      "client_id",
      "code_challenge",
      "code_challenge_method",
      ...(bound ? ["dpop_jkt"] : []),
      "nonce",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    for (const text of [...query.values(), a.location.href]) {
      expect(text).not.toContain(value);
      expect(text).not.toContain(hash);
      expect(sha256(text)).not.toBe(value);
    }
    expect(value).not.toBe(b.state);

    // The sign-in of the first browser, with a refusal and a success, and the page.
    const target = authorize(h, a, "a1");
    const refused = await open(h, target, cookieHeader(second));
    const finished = await visit(h, first, target);
    const page = await visit(h, first, "/");
    expect(refused.status).toBe(400);
    expect(finished.status).toBe(303);
    expect(page.status).toBe(200);

    // The value and its hash are in no body, in no header of an answer other
    // than the cookie that sets the value, in no log line and in no file of
    // the data directory.
    const texts = [
      a.location.href,
      await a.answer.text(),
      await b.answer.text(),
      b.location.href,
      JSON.stringify([...refused.headers]),
      await refused.text(),
      JSON.stringify([...finished.headers]),
      await finished.text(),
      JSON.stringify([...page.headers]),
      ...h.logs(),
      ...filesBelow(h.dataDir),
    ];
    expect(h.logs().length).toBeGreaterThan(0);
    for (const text of texts) {
      expect(text).not.toContain(value);
      expect(text).not.toContain(hash);
    }
  });

  test(`${name}: a start that is refused sets no cookie`, async () => {
    // A redirect URI that is not encrypted is no configuration for the sign-in.
    const h = await harness(bound, { overrides: { OIDC_REDIRECT_URI: `http://gateway.test${CALLBACK_PATH}` } });
    const value = "A".repeat(42) + "Q";

    for (const cookie of [undefined, `${SIGNIN_COOKIE}=${value}`]) {
      const answer = await open(h, LOGIN_PATH, cookie);
      expect(answer.status).toBe(503);
      expect(answer.headers.get("content-type")).toBe("application/problem+json");
      expect(answer.headers.getSetCookie()).toEqual([]);
      const body: unknown = await answer.json();
      expect(body).toEqual({
        type: "about:blank",
        title: "Sign-in unavailable",
        status: 503,
        detail: "The gateway has no configuration for the sign-in.",
      });
    }
  });
}
