/**
 * The sign-in of a person with the authorization code flow of the token issuer.
 *
 * The page holds no connection token. The person opens `/auth/login`, and
 * `startSignin` answers a redirect to the authorization endpoint of the issuer.
 * The redirect carries the six parameters `client_id`, `redirect_uri`, `state`,
 * `nonce`, `code_challenge` and `code_challenge_method` with the value `S256`
 * (WEB-7, WEB-8). It carries `response_type` with the value `code`, which every
 * authorization endpoint requires, and `scope` with the configured scope, which
 * the token needs for `verifyToken`.
 *
 * `startSignin` keeps the `SigninRequest` in the map `pending` for 600 seconds.
 * The code verifier stays in that map, and it leaves the gateway only in the
 * token request of `finishSignin` (WEB-9).
 *
 * The issuer redirects the person to `/auth/callback` with a code, and
 * `finishSignin` exchanges the code at the token endpoint. It sends the code,
 * the code verifier, the client secret and the redirect URI, and it adds the
 * proof of possession of `signinProof` in the header `DPoP` (WEB-9, WEB-11).
 * It makes one attempt at the token endpoint and no second request.
 *
 * The connection token of the answer goes through `verifyToken`. A token
 * without a `cnf.jkt` claim gives the failure `unbound_token`, and every other
 * refusal of `verifyToken` gives the failure `invalid_token` (WEB-12). The
 * `SigninSession` of a success keeps the token in the memory of the gateway,
 * and no answer of the gateway carries it (WEB-14).
 *
 * A sign-in belongs to the browser that started it (WEB-52 to WEB-58).
 * `startSignin` sets the cookie `__Host-signin` with 32 random bytes in
 * base64url, and the `SigninRequest` in `pending` keeps only the SHA-256 hash
 * of that value. `finishSignin` hashes the cookie of the callback and compares
 * it with the hash of the sign-in request in constant time, before it reads the
 * code and before it sends a request to the issuer. A callback without that
 * cookie, with a malformed cookie, with two cookies of different values or
 * with the cookie of another browser gets the failure `invalid_state`, which
 * is the failure of an unknown state as well, and it leaves the sign-in request
 * in `pending`, so that the browser that started the sign-in can finish it.
 * The callback does not delete the cookie: it expires by itself, and a second
 * tab of the same browser keeps its sign-in.
 *
 * The scopes of the sign-in come from the setting `OIDC_SIGNIN_SCOPES`, and
 * the scope `bound_key` among them turns on the bound sign-in (WEB-42 to
 * WEB-51). A sign-in without that scope is the sign-in of the paragraphs
 * above, whatever the scopes are.
 *
 * A bound sign-in has no connection token: the issuer asserts the binding in
 * the ID token of the token response, and the gateway checks it itself.
 *
 * - The redirect of `startSignin` carries `dpop_jkt` with the key thumbprint of
 *   the public key of the proof of possession of the sign-in, so that the
 *   issuer binds the code to that key. `signinThumbprint` computes the
 *   thumbprint, and `startSignin` refuses a bound sign-in without one.
 * - If the setting `OIDC_SIGNIN_CODE_HASH_CLAIM` is `c_s256`, the proof of the
 *   token request carries the claim `c_s256` with the hash of the code.
 * - `finishSignin` checks the access token and the ID token of the answer with
 *   `verifyTokenPair`, against the entry of `TOKEN_EXCHANGE_ISSUERS` whose
 *   issuer is `OIDC_ISSUER` and with the keys of that issuer. The pair must be
 *   bound to the key that signed the token request, and the `nonce` of the ID
 *   token must be the `nonce` of the sign-in request.
 * - An answer without an ID token, an ID token without a usable `cnf` claim
 *   and a pair that is bound to another key give the failure `unbound_token`.
 *   Every other refusal of the pair gives the failure `invalid_token` with its
 *   message, and a nonce that is not the nonce of the sign-in gives
 *   `invalid_token` as well.
 * - The `SigninSession` of a success keeps the account of the pair and the
 *   expiry of the token that expires first. It holds no token, and the browser
 *   gets only the cookie.
 *
 * `signinAnswer` is the answer of `/auth/callback`: a redirect to `/` that
 * sets the cookie `__Host-session` with the identifier of the session, or the
 * problem document of a failure (WEB-13). A failed token request is no
 * problem document: the answer redirects the person to `/?signin=failed` and
 * creates no session (WEB-16, WEB-17).
 *
 * A gateway process keeps its sessions in a `SigninSessions`, which
 * `openSigninSessions` creates. The sessions stay in the memory of the
 * process: they go to no file and to no log, so a restart ends every sign-in
 * (GTW-20). A session ends earlier when its connection token expires: the
 * session whose `expiresAt` is not later than the time of the clock is no
 * session (WEB-18, WEB-21). `endSignin` answers `POST /auth/logout`: it
 * removes the session of the cookie and sets a cookie that deletes
 * `__Host-session` (WEB-15).
 *
 * `pageHint` tells the page of `/` whether the request has a session and
 * whether the token request failed (WEB-21, WEB-22). The page reads the hint
 * from the answer of `/`; the header comment of `src/webapp/files.ts` tells
 * how.
 *
 * The key pair of the sign-in is the key of the proof of possession. The
 * issuer binds the connection token of a sign-in without `bound_key` to the
 * thumbprint of its public key, and it binds the token pair of a bound sign-in
 * to that thumbprint. The key pair is the same for the request of
 * `/auth/login` and for its callback.
 *
 * The keys of the issuer for `verifyToken` and for the token pair of a bound
 * sign-in come from one client per issuer and per fetch function, so that the
 * callbacks after the first one read neither the metadata of the issuer nor
 * its keys again.
 *
 * This module writes nothing to a file and to no log. It keeps no state besides
 * the maps that the caller passes to it and the clients of the issuer keys.
 * `openSigninSessions` creates one map for the caller and holds no reference
 * to it.
 */

import { timingSafeEqual } from "node:crypto";
import { jwkThumbprint } from "../auth/binding.ts";
import { createIssuerKeys, type IssuerKeys } from "../auth/issuer.ts";
import { verifyTokenPair } from "../auth/pair.ts";
import { verifyToken } from "../auth/tokens.ts";
import { systemClock, type Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { problem, type Readiness } from "../http/answers.ts";
import { failure, success, unknown, type Failure, type Outcome } from "../result.ts";

/** A sign-in request that waits for its callback. */
export interface SigninRequest {
  state: string;
  nonce: string;
  /** The code verifier of the `code_challenge` of the redirect. */
  verifier: string;
  /**
   * The base64url of the SHA-256 hash of the value of the cookie
   * `__Host-signin` of the browser that started the sign-in.
   */
  browserHash: string;
  redirectUri: string;
  createdAt: number;
}

/** A sign-in session: the record that links a browser cookie to the connection token of an account. */
export interface SigninSession {
  id: string;
  account: string;
  /**
   * The connection token, which stays in the memory of the gateway. A bound
   * sign-in has no connection token, and its session holds the empty text.
   */
  token: string;
  expiresAt: number;
}

/** A sign-in request waits this many seconds for its callback. */
const SIGNIN_REQUEST_SECONDS = 600;

/** The scope that turns on the bound sign-in. */
const BOUND_KEY_SCOPE = "bound_key";

/** The claim of the proof of the token request that holds the hash of the code. */
const CODE_HASH_CLAIM = "c_s256";

/** The name of the cookie of a sign-in session. */
const SESSION_COOKIE = "__Host-session";

/** The name of the cookie that binds a sign-in to the browser that started it. */
const SIGNIN_COOKIE = "__Host-signin";

/** The attributes of the cookie that binds a sign-in to its browser. */
const SIGNIN_COOKIE_ATTRIBUTES = `Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SIGNIN_REQUEST_SECONDS}`;

/** The bytes of the random value of the cookie that binds a sign-in to its browser. */
const BROWSER_BYTES = 32;

/** The characters of the canonical base64url of 32 bytes, which has 43 characters. */
const BROWSER_VALUE = /^[A-Za-z0-9_-]{43}$/;

/** The path of the page that tells the person that the token request failed. */
const SIGNIN_FAILED_PATH = "/?signin=failed";

/** The value of the query parameter `signin` of a failed token request. */
const SIGNIN_FAILED = "failed";

/** The attributes of the cookie of a sign-in session. */
const SESSION_COOKIE_ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

/** The date at which a cookie that deletes a cookie expires. */
const COOKIE_EPOCH = "Thu, 01 Jan 1970 00:00:00 GMT";

/** The algorithm of the proof of possession of the sign-in. */
const PROOF_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;

/** A request to the token endpoint gives up after this many milliseconds. */
const REQUEST_TIMEOUT_MS = 10_000;

/** The bytes of the random code verifier. */
const VERIFIER_BYTES = 32;

/** The status and the title of the problem document of each failure of the sign-in. */
const PROBLEMS: Record<string, { status: number; title: string }> = {
  invalid_state: { status: 400, title: "Invalid state" },
  invalid_callback: { status: 400, title: "Invalid callback" },
  unbound_token: { status: 401, title: "Unbound token" },
  invalid_token: { status: 401, title: "Invalid token" },
  not_configured: { status: 503, title: "Sign-in unavailable" },
};

/**
 * The readiness of the client of the issuer keys of the sign-in.
 *
 * The sign-in reads the keys of the issuer for its own check of the connection
 * token. That read tells nothing about the keys that the gateway keeps for the
 * sessions of its members, so it does not change the readiness of the process.
 */
const SIGNIN_READINESS: Readiness = { alive: false, ready: false, issuerReadable: false };

/**
 * The clients of the keys of an issuer, by the address of the issuer, for each
 * fetch function.
 *
 * A client holds the keys of its last successful read. The entry of a fetch
 * function goes when nothing refers to that function any more.
 */
const issuerClients = new WeakMap<typeof fetch, Map<string, IssuerKeys>>();

const MESSAGES = {
  not_configured: "The gateway has no configuration for the sign-in.",
  invalid_state: "The state of the callback does not match the sign-in request.",
  invalid_callback: "The callback has no code.",
  token_request: "The token request to the token endpoint of the issuer failed.",
  unbound_token: "The connection token is not bound to a key.",
  // The detail of `unbound_token` for the token pair of a bound sign-in, which has no connection token.
  unbound_pair: "The issuer did not bind the token pair to the key of the sign-in.",
  nonce: "The nonce of the ID token is not the nonce of the sign-in.",
  proof: "The gateway could not sign the proof of possession.",
} as const;

/**
 * Starts a sign-in and answers the redirect to the authorization endpoint of
 * the issuer.
 *
 * The `SigninRequest` is kept in `pending` under its `state`. An entry that is
 * 600 seconds old or older is removed from `pending` and cannot be used. The
 * verifier of the code challenge stays in `pending` and is in no answer.
 *
 * The query of the redirect holds `response_type` with the value `code`. It
 * holds `scope` with the scopes of `OIDC_SIGNIN_SCOPES` if that setting is not
 * empty, and with the configured scope if that setting is not empty.
 *
 * `thumbprint` is the key thumbprint of the public key of the proof of
 * possession of the sign-in, which `signinThumbprint` computes. The query
 * holds it in `dpop_jkt` if the scopes of the sign-in hold `bound_key`, and it
 * holds no `dpop_jkt` without that scope.
 *
 * The answer sets the cookie `__Host-signin` with the attributes `Path=/`,
 * `Secure`, `HttpOnly`, `SameSite=Lax` and `Max-Age=600`. Its value is 32
 * random bytes in base64url, and it is derived from neither the `state`, nor
 * the `nonce`, nor the code verifier. A request that brings one well-formed
 * `__Host-signin` keeps that value, so that two tabs of one browser both
 * finish; any other request gets a new value. The `SigninRequest` keeps the
 * SHA-256 hash of the value and not the value.
 *
 * The outcome is a failure with the reason `not_configured` if the gateway has
 * no client identifier, no authorization endpoint, no token endpoint or no
 * `https` redirect URI, if the key pair is not a P-256 key pair for signing,
 * or if the scopes hold `bound_key` and no thumbprint is given. A refused
 * sign-in adds nothing to `pending` and sets no cookie.
 */
export function startSignin(
  request: Request,
  config: Config,
  clock: Clock,
  keys: CryptoKeyPair,
  pending: Map<string, SigninRequest>,
  thumbprint?: string,
): Outcome<Response> {
  // A thumbprint of a sign-in without `bound_key` is not sent: an issuer
  // refuses a `dpop_jkt` without that scope.
  const bound = config.oidcSigninScopes.includes(BOUND_KEY_SCOPE);
  const dpopJkt = bound ? thumbprint : undefined;
  if (!isConfigured(config) || !isProofKey(keys)) return refused("not_configured");
  if (bound && (dpopJkt === undefined || dpopJkt === "")) return refused("not_configured");

  const now = clock.now();
  for (const [state, request] of pending) {
    if (now - request.createdAt >= SIGNIN_REQUEST_SECONDS) pending.delete(state);
  }

  const state = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const verifier = randomVerifier();
  const browser = browserValue(request) ?? randomBrowserValue();
  pending.set(state, {
    state,
    nonce,
    verifier,
    browserHash: sha256(browser),
    redirectUri: config.oidcRedirectUri,
    createdAt: now,
  });

  const url = new URL(config.oidcAuthorizationEndpoint);
  url.searchParams.set("client_id", config.oidcClientId);
  url.searchParams.set("redirect_uri", config.oidcRedirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("response_type", "code");
  if (config.oidcSigninScopes.length > 0) {
    url.searchParams.set("scope", config.oidcSigninScopes.join(" "));
  } else if (config.oidcScope !== "") {
    url.searchParams.set("scope", config.oidcScope);
  }
  if (dpopJkt !== undefined) url.searchParams.set("dpop_jkt", dpopJkt);
  return success(
    new Response(null, {
      status: 302,
      headers: { location: url.href, "set-cookie": `${SIGNIN_COOKIE}=${browser}; ${SIGNIN_COOKIE_ATTRIBUTES}` },
    }),
  );
}

/**
 * Gives the key thumbprint for the redirect of a bound sign-in.
 *
 * The result is the key thumbprint of RFC 7638 of the public key of `keys` if
 * the scopes of the sign-in hold `bound_key`. It is `undefined` for a sign-in
 * without that scope and for a key pair whose public key cannot be read or is
 * not a key that the gateway accepts: `startSignin` refuses such a sign-in
 * with `not_configured`.
 */
export async function signinThumbprint(config: Config, keys: CryptoKeyPair): Promise<string | undefined> {
  if (!config.oidcSigninScopes.includes(BOUND_KEY_SCOPE)) return undefined;
  const thumbprint = await keyThumbprint(keys);
  return thumbprint.ok ? thumbprint.value : undefined;
}

/**
 * Finishes a sign-in with the callback of the issuer.
 *
 * The `state` of the callback must name a `SigninRequest` of `pending` that is
 * younger than 600 seconds. A request that is 600 seconds old or older is
 * removed from `pending` and gives the failure `invalid_state`.
 *
 * The cookie `__Host-signin` of the callback must be the cookie of the browser
 * that started the sign-in: its SHA-256 hash must be the `browserHash` of the
 * `SigninRequest`. The comparison is in constant time, and it comes before the
 * code is read and before any request goes to the issuer. A cookie that is
 * absent, malformed, repeated with different values or the cookie of another
 * browser gives the failure `invalid_state`, with the message of an unknown
 * state. Such a callback leaves the `SigninRequest` in `pending`, so that the
 * browser that started the sign-in can still finish it.
 *
 * A `SigninRequest` is removed from `pending` before the token request, so
 * that a callback is used once. A callback with another state gives the
 * failure `invalid_state` and sends no request (WEB-10).
 *
 * The token request is one `POST` request to the token endpoint, and a failed
 * request is not repeated. The connection token of the answer goes through
 * `verifyToken` with the keys of the issuer. The client of those keys is created
 * at the first callback and is kept, so that the callbacks that follow read no
 * key again.
 *
 * The outcome is a success with the `SigninSession` of the account, or a
 * failure with one of these reasons:
 *
 * - `invalid_state`: the callback has no state, its state names no sign-in
 *   request that waits for a callback, or its cookie is not the cookie of the
 *   browser that started the sign-in;
 * - `invalid_callback`: the callback has no code;
 * - `not_configured`: the gateway has no configuration for the sign-in;
 * - `proof`: the proof of possession could not be signed;
 * - `token_request`: the token endpoint did not answer with an access token;
 * - `unbound_token`: the connection token has no `cnf.jkt` claim;
 * - `invalid_token`: `verifyToken` refused the connection token for another
 *   reason, and its message is the message of the failure.
 *
 * The outcome is `unknown` if `verifyToken` cannot tell whether the token is
 * valid.
 *
 * A bound sign-in checks the token pair of the answer instead of a connection
 * token, and its session holds no token. It has these reasons as well:
 *
 * - `unbound_token`: the answer holds no ID token, the ID token has no usable
 *   `cnf` claim, or the pair is bound to another key than the key that signed
 *   the token request;
 * - `invalid_token`: the `nonce` of the ID token is not the `nonce` of the
 *   sign-in request, or `verifyTokenPair` refused the pair for another reason,
 *   and its message is the message of the failure.
 */
export async function finishSignin(
  request: Request,
  config: Config,
  clock: Clock,
  keys: CryptoKeyPair,
  fetchFn: typeof fetch,
  pending: Map<string, SigninRequest>,
): Promise<Outcome<SigninSession>> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const signin = state === null ? undefined : pending.get(state);
  if (state === null || signin === undefined) return refused("invalid_state");
  // An expired request is removed, whatever browser sends the callback.
  if (clock.now() - signin.createdAt >= SIGNIN_REQUEST_SECONDS) {
    pending.delete(state);
    return refused("invalid_state");
  }
  // The callback of another browser leaves the state to the browser that
  // started the sign-in.
  if (!isSameBrowser(request, signin)) return refused("invalid_state");
  // The state is used once, whatever the answer of the issuer is.
  pending.delete(state);

  const code = url.searchParams.get("code");
  if (code === null || code === "") return refused("invalid_callback");
  if (!isConfigured(config) || !isProofKey(keys)) return refused("not_configured");

  const target = new URL(config.oidcTokenEndpoint);
  target.search = "";
  target.hash = "";
  const codeHash = config.oidcSigninCodeHashClaim === CODE_HASH_CLAIM ? { claim: CODE_HASH_CLAIM, code } : undefined;
  const proof = await signinProof("POST", target.href, clock, keys, codeHash);
  if (!proof.ok) return proof;

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: signin.verifier,
    redirect_uri: signin.redirectUri,
    client_id: config.oidcClientId,
    client_secret: config.oidcClientSecret,
  });

  let response: Response;
  try {
    response = await fetchFn(config.oidcTokenEndpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        dpop: proof.value,
      },
      body: body.toString(),
      // A redirect of the token endpoint is a failed request: the body holds
      // the client secret, and it goes to no other address.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return refused("token_request");
  }
  if (!response.ok) return refused("token_request");
  const tokens = await readTokens(response);
  if (tokens === null) return refused("token_request");
  if (config.oidcSigninScopes.includes(BOUND_KEY_SCOPE)) {
    return finishBoundSignin(tokens, signin.nonce, config, clock, keys, fetchFn);
  }

  const token = tokens.accessToken;
  const claims = await verifyToken(token, config, issuerKeys(config.oidcIssuer, fetchFn, clock, config), clock);
  if (!claims.ok) {
    if (claims.kind === "unknown") return unknown(claims.cause);
    if (claims.reason === "unbound") return refused("unbound_token");
    return failure("invalid_token", claims.message);
  }

  return success({
    id: crypto.randomUUID(),
    account: claims.value.subject,
    token,
    expiresAt: claims.value.expiresAt,
  });
}

/**
 * Signs a proof of possession for a request of the sign-in.
 *
 * The proof is a JSON Web Token with the type `dpop+jwt`, the algorithm `ES256`
 * and the public key of `keys` in its header, and with the claims `jti`, `htm`,
 * `htu` and `iat` in its payload. The `htm` claim is the method of the request
 * and the `htu` claim is its URL without the query.
 *
 * `codeHash` adds one claim to the payload: the claim `codeHash.claim` with
 * the base64url of the SHA-256 hash of `codeHash.code`. A proof without
 * `codeHash` has the four claims above and no other claim.
 *
 * The outcome is a failure with the reason `proof` if the key pair cannot sign
 * the proof.
 */
export async function signinProof(
  htm: string,
  htu: string,
  clock: Clock,
  keys: CryptoKeyPair,
  codeHash?: { claim: string; code: string },
): Promise<Outcome<string>> {
  try {
    const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
    const { kty, crv, x, y } = exported;
    if (kty === undefined || crv === undefined || x === undefined || y === undefined) {
      return refused("proof");
    }
    const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
    const payload: Record<string, unknown> = { jti: crypto.randomUUID(), htm, htu, iat: clock.now() };
    if (codeHash !== undefined) payload[codeHash.claim] = codeChallenge(codeHash.code);
    const signingInput = `${encode(header)}.${encode(payload)}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keys.privateKey,
      new TextEncoder().encode(signingInput),
    );
    return success(`${signingInput}.${Buffer.from(signature).toString("base64url")}`);
  } catch {
    // The key pair is not a key pair for signing, or its public key cannot be read.
    return refused("proof");
  }
}

/**
 * Gives the answer of the path `/auth/callback` for the outcome of `finishSignin`.
 *
 * A success is a redirect to `/` that sets the cookie `__Host-session` with the
 * identifier of the session and with the attributes `Secure`, `HttpOnly`,
 * `SameSite=Lax` and `Path=/`. The cookie holds no token.
 *
 * A failure of the reason `token_request` is the failed token request of
 * WEB-17: the answer is a redirect to `/?signin=failed` that sets no cookie
 * and creates no session, whatever the answer of the token endpoint was.
 *
 * Every other failure is a problem document with the status and the title of
 * its reason: `400 Invalid state`, `400 Invalid callback`, `401 Unbound token`,
 * `401 Invalid token` or `503 Sign-in unavailable`. A failure of another
 * reason, and an `unknown` outcome, give the status 500.
 */
export function signinAnswer(outcome: Outcome<SigninSession>): Response {
  if (outcome.ok) {
    const cookie = `${SESSION_COOKIE}=${outcome.value.id}; ${SESSION_COOKIE_ATTRIBUTES}`;
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": cookie } });
  }
  if (outcome.kind === "unknown") {
    return problem(500, "Internal Server Error", "The gateway could not finish the sign-in.");
  }
  if (outcome.reason === "token_request") {
    return new Response(null, { status: 303, headers: { location: SIGNIN_FAILED_PATH } });
  }
  const answer = PROBLEMS[outcome.reason];
  if (answer === undefined) {
    return problem(500, "Internal Server Error", "The gateway could not finish the sign-in.");
  }
  return problem(answer.status, answer.title, outcome.message);
}

/**
 * The sign-in sessions of a gateway process.
 *
 * A session is kept under its identifier, and the cookie of a browser holds
 * that identifier and no token. A session stays in the sessions until its
 * connection token expires, `endSignin` removes it or the process ends, so a
 * restart ends every sign-in (GTW-20).
 *
 * A session whose connection token has expired is no session: `get` gives
 * `null` for it and `size` does not count it (WEB-18, WEB-21).
 */
export interface SigninSessions {
  add(session: SigninSession): void;
  get(id: string): SigninSession | null;
  remove(id: string): void;
  size(): number;
}

/**
 * What the gateway tells the page at `/`.
 *
 * The hint holds no connection token and no identifier of a session, because
 * the page never receives one (WEB-14, WEB-21, WEB-22).
 */
export interface PageHint {
  signedIn: boolean;
  failed: boolean;
}

/**
 * Creates the sign-in sessions of a gateway process.
 *
 * The sessions are kept in memory: the store writes nothing to a file and to
 * no log, and the data directory of the gateway holds no session. The caller
 * keeps the returned store, and a new call gives new sessions that know
 * nothing of the sessions of an earlier call.
 *
 * The time comes from `clock`, which is the clock of the process if the caller
 * gives none. A session is valid until its `expiresAt`: at `expiresAt` and
 * after it the session is no session. `get` gives `null` for such a session
 * and removes it, `add` removes every expired session before it keeps the new
 * one, so that the memory holds no session whose token has expired for longer
 * than until the next `add`, and `size` counts the sessions that are valid.
 */
export function openSigninSessions(clock: Clock = systemClock()): SigninSessions {
  const sessions = new Map<string, SigninSession>();

  /** Tells whether the connection token of the session has expired. */
  function isExpired(session: SigninSession): boolean {
    return session.expiresAt <= clock.now();
  }

  /** Removes every session whose connection token has expired. */
  function removeExpired(): void {
    for (const [id, session] of sessions) {
      if (isExpired(session)) sessions.delete(id);
    }
  }

  return {
    add(session: SigninSession): void {
      removeExpired();
      sessions.set(session.id, session);
    },
    get(id: string): SigninSession | null {
      const session = sessions.get(id);
      if (session === undefined) return null;
      if (isExpired(session)) {
        sessions.delete(id);
        return null;
      }
      return session;
    },
    remove(id: string): void {
      sessions.delete(id);
    },
    size(): number {
      let valid = 0;
      for (const session of sessions.values()) {
        if (!isExpired(session)) valid += 1;
      }
      return valid;
    },
  };
}

/**
 * Ends the sign-in of the request: the answer of `POST /auth/logout`.
 *
 * The session that the cookie `__Host-session` of the request names is removed
 * from `sessions`. The answer is a redirect to `/` that sets a cookie which
 * deletes `__Host-session`: its value is empty, its `Max-Age` is `0` and its
 * `Expires` is in the past, and it has the attributes `Secure`, `HttpOnly`,
 * `SameSite=Lax` and `Path=/` (WEB-15). The answer holds no token.
 *
 * A request without a cookie, and a cookie that names no session, get the same
 * answer: the end of a sign-in that is not there succeeds. The request needs
 * no body, and its body is not read.
 */
export function endSignin(sessions: SigninSessions, request: Request): Outcome<Response> {
  const id = sessionId(request);
  if (id !== null) sessions.remove(id);

  const cookie = `${SESSION_COOKIE}=; ${SESSION_COOKIE_ATTRIBUTES}; Max-Age=0; Expires=${COOKIE_EPOCH}`;
  return success(new Response(null, { status: 303, headers: { location: "/", "set-cookie": cookie } }));
}

/**
 * Gives the hint of the page for a request.
 *
 * `signedIn` is true if the cookie `__Host-session` of the request names a
 * session of `sessions` that is valid, so a cookie whose session has expired
 * gives `signedIn` false (WEB-21). `failed` is true if the query of the request
 * holds `signin=failed` and the request has no session (WEB-22).
 *
 * The page cannot read the cookie, because the cookie is `HttpOnly`. It reads
 * the hint from the answer of `/` instead: `webAppRoutes` of
 * `src/webapp/files.ts` puts the JSON of the hint into the header
 * `X-Tukyr-Page-Hint` of that answer. The page fetches its own address,
 * `location.pathname + location.search`, with the credentials of its origin
 * and reads the header of the answer, because `failed` depends on the query
 * of the address.
 */
export function pageHint(request: Request, sessions: SigninSessions): PageHint {
  const id = sessionId(request);
  const signedIn = id !== null && sessions.get(id) !== null;
  const signin = new URL(request.url).searchParams.get("signin");
  return { signedIn, failed: !signedIn && signin === SIGNIN_FAILED };
}

/**
 * Finishes a bound sign-in with the tokens of the answer of the token endpoint.
 *
 * The pair is checked against the entry of `TOKEN_EXCHANGE_ISSUERS` whose
 * issuer is `OIDC_ISSUER`, with the keys of that issuer. An answer without an
 * ID token, an ID token without a usable `cnf` claim and a pair that is bound
 * to another key than the key of the sign-in give `unbound_token`. Every other
 * refusal of the pair gives `invalid_token` with its message. The `nonce` of
 * the ID token must be the `nonce` of the sign-in request.
 *
 * The session of a success holds the account of the pair, the expiry of the
 * token that expires first and no token.
 */
async function finishBoundSignin(
  tokens: TokenAnswer,
  nonce: string,
  config: Config,
  clock: Clock,
  keys: CryptoKeyPair,
  fetchFn: typeof fetch,
): Promise<Outcome<SigninSession>> {
  const { accessToken, idToken } = tokens;
  if (idToken === null) return unboundPair();
  const thumbprint = await keyThumbprint(keys);
  if (!thumbprint.ok) return thumbprint;

  const entry = config.tokenExchangeIssuers.find((candidate) => candidate.issuer === config.oidcIssuer);
  const issuers = entry === undefined ? [] : [{ entry, keys: issuerKeys(config.oidcIssuer, fetchFn, clock, config) }];
  const pair = await verifyTokenPair(accessToken, idToken, issuers, config, clock);
  if (!pair.ok) {
    if (pair.kind === "unknown") return unknown(pair.cause);
    if (pair.reason === "unbound" || pair.reason === "binding_key") return unboundPair();
    return failure("invalid_token", pair.message);
  }
  if (pair.value.nonce !== nonce) return failure("invalid_token", MESSAGES.nonce);
  if (pair.value.boundJkt !== thumbprint.value) return unboundPair();

  return success({
    id: crypto.randomUUID(),
    account: pair.value.account,
    token: "",
    expiresAt: pair.value.expiresAt,
  });
}

/** The failure of a token pair that the issuer did not bind to the key of the sign-in. */
function unboundPair(): Failure {
  return failure("unbound_token", MESSAGES.unbound_pair);
}

/**
 * The key thumbprint of RFC 7638 of the public key of the sign-in.
 *
 * The thumbprint is the thumbprint of the key in the header of the proof of
 * `signinProof`, which is the public key of the same key pair.
 */
async function keyThumbprint(keys: CryptoKeyPair): Promise<Outcome<string>> {
  try {
    const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", keys.publicKey);
    return jwkThumbprint({ kty, crv, x, y });
  } catch {
    // The public key of the key pair cannot be read.
    return refused("proof");
  }
}

/**
 * The client of the keys of an issuer for a fetch function.
 *
 * The client of an issuer is created at its first callback and is kept for the
 * callbacks that follow, so that they reuse the keys of its last read. The
 * client keeps the clock and the refresh interval of the configuration of its
 * first callback.
 */
function issuerKeys(issuer: string, fetchFn: typeof fetch, clock: Clock, config: Config): IssuerKeys {
  let clients = issuerClients.get(fetchFn);
  if (clients === undefined) {
    clients = new Map();
    issuerClients.set(fetchFn, clients);
  }
  let client = clients.get(issuer);
  if (client === undefined) {
    client = createIssuerKeys(issuer, fetchFn, clock, SIGNIN_READINESS, config.issuerKeysRefreshIntervalSeconds);
    clients.set(issuer, client);
  }
  return client;
}

/** The failure of a reason of `MESSAGES`. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}

/**
 * The identifier of the session of the cookie `__Host-session` of a request, or `null`.
 *
 * A request without the header `Cookie`, without that cookie, or with an empty
 * value for it names no session. A browser sends several cookies in one header,
 * so every pair of the header is read.
 */
function sessionId(request: Request): string | null {
  const value = cookieValues(request, SESSION_COOKIE)[0];
  return value === undefined || value === "" ? null : value;
}

/**
 * The values of the cookie of a name in a request, in the order of the header `Cookie`.
 *
 * A request without the header `Cookie` and a request without that cookie have
 * no value. A browser sends several cookies in one header, so every pair of
 * the header is read, and a cookie of that name that comes twice gives two
 * values. A pair without `=` is no cookie of the name.
 */
function cookieValues(request: Request, name: string): string[] {
  const header = request.headers.get("cookie");
  if (header === null) return [];
  const values: string[] = [];
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator === -1 || pair.slice(0, separator).trim() !== name) continue;
    values.push(pair.slice(separator + 1).trim());
  }
  return values;
}

/**
 * The value of the cookie `__Host-signin` of a request that `/auth/login` keeps, or `null`.
 *
 * A request keeps its value if it brings one well-formed cookie, or the same
 * well-formed value twice. Any other request gets a new value: a request
 * without the cookie, with a malformed value, and with two different values.
 */
function browserValue(request: Request): string | null {
  const values = cookieValues(request, SIGNIN_COOKIE);
  const value = values[0];
  if (value === undefined || !isBrowserValue(value)) return null;
  return values.every((other) => other === value) ? value : null;
}

/**
 * Tells whether the callback comes from the browser that started the sign-in.
 *
 * The cookie `__Host-signin` of the request must be well formed, and the
 * SHA-256 hash of its value must be the `browserHash` of the sign-in request.
 * The two hashes are compared in constant time. A cookie that is absent,
 * malformed or repeated with different values is not the cookie of the
 * browser.
 */
function isSameBrowser(request: Request, signin: SigninRequest): boolean {
  const values = cookieValues(request, SIGNIN_COOKIE);
  const value = values[0];
  if (value === undefined || !isBrowserValue(value)) return false;
  if (!values.every((other) => other === value)) return false;
  const given = Buffer.from(sha256(value), "utf8");
  const expected = Buffer.from(signin.browserHash, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Tells whether a text is the canonical base64url of 32 bytes. */
function isBrowserValue(value: string): boolean {
  if (!BROWSER_VALUE.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === BROWSER_BYTES && bytes.toString("base64url") === value;
}

/** Tells whether the gateway has every setting of the sign-in. */
function isConfigured(config: Config): boolean {
  const redirect = absoluteUrl(config.oidcRedirectUri);
  return (
    config.oidcClientId !== "" &&
    absoluteUrl(config.oidcAuthorizationEndpoint) !== null &&
    absoluteUrl(config.oidcTokenEndpoint) !== null &&
    // The cookie of the session is a `__Host-` cookie, which a browser keeps
    // only on an encrypted connection.
    redirect !== null &&
    redirect.protocol === "https:"
  );
}

/** Tells whether the key pair is a P-256 key pair whose private key signs. */
function isProofKey(keys: CryptoKeyPair): boolean {
  const { algorithm, usages } = keys.privateKey;
  return (
    algorithm.name === PROOF_ALGORITHM.name &&
    "namedCurve" in algorithm &&
    algorithm.namedCurve === PROOF_ALGORITHM.namedCurve &&
    usages.includes("sign")
  );
}

/** The address of a setting that is an absolute address, or `null`. */
function absoluteUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** A code verifier of 32 random bytes in base64url, which has 43 characters. */
function randomVerifier(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(VERIFIER_BYTES))).toString("base64url");
}

/**
 * The value of the cookie that binds a sign-in to its browser: 32 random bytes
 * in base64url, which has 43 characters.
 */
function randomBrowserValue(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(BROWSER_BYTES))).toString("base64url");
}

/** The `S256` code challenge of a text, which is also the hash of a code: the base64url of its SHA-256 hash. */
function codeChallenge(text: string): string {
  return sha256(text);
}

/** The base64url of the SHA-256 hash of a text. */
function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** The tokens of the answer of the token endpoint. */
interface TokenAnswer {
  /** The access token, which a sign-in without a binding reads as a connection token. */
  accessToken: string;
  /** The ID token, or `null` if the answer holds none. */
  idToken: string | null;
}

/** The tokens of the answer of the token endpoint, or `null` if it holds no access token. */
async function readTokens(response: Response): Promise<TokenAnswer | null> {
  let value: unknown;
  try {
    value = JSON.parse(await response.text());
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { access_token: accessToken, id_token: idToken } = value as Record<string, unknown>;
  if (typeof accessToken !== "string" || accessToken === "") return null;
  return { accessToken, idToken: typeof idToken === "string" && idToken !== "" ? idToken : null };
}
