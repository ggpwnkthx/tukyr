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
 * `signinAnswer` is the answer of `/auth/callback`: a redirect to `/` that
 * sets the cookie `__Host-session` with the identifier of the session, or the
 * problem document of a failure (WEB-13).
 *
 * The key pair of the sign-in is the key of the proof of possession, and the
 * issuer binds the connection token to the thumbprint of its public key. The
 * key pair is the same for the request of `/auth/login` and for its callback.
 *
 * The keys of the issuer for `verifyToken` come from one client per issuer and
 * per fetch function, so that the callbacks after the first one read neither
 * the metadata of the issuer nor its keys again.
 *
 * This module writes nothing to a file and to no log. It keeps no state besides
 * the maps that the caller passes to it and the clients of the issuer keys.
 */

import { createIssuerKeys, type IssuerKeys } from "../auth/issuer.ts";
import { verifyToken } from "../auth/tokens.ts";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { problem, type Readiness } from "../http/answers.ts";
import { failure, success, unknown, type Failure, type Outcome } from "../result.ts";

/** A sign-in request that waits for its callback. */
export interface SigninRequest {
  state: string;
  nonce: string;
  /** The code verifier of the `code_challenge` of the redirect. */
  verifier: string;
  redirectUri: string;
  createdAt: number;
}

/** A sign-in session: the record that links a browser cookie to the connection token of an account. */
export interface SigninSession {
  id: string;
  account: string;
  /** The connection token, which stays in the memory of the gateway. */
  token: string;
  expiresAt: number;
}

/** A sign-in request waits this many seconds for its callback. */
const SIGNIN_REQUEST_SECONDS = 600;

/** The name of the cookie of a sign-in session. */
const SESSION_COOKIE = "__Host-session";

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
  token_request: { status: 502, title: "Bad Gateway" },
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
 * The query of the redirect holds `response_type` with the value `code`, and it
 * holds `scope` with the configured scope if that setting is not empty.
 *
 * The outcome is a failure with the reason `not_configured` if the gateway has
 * no client identifier, no authorization endpoint, no token endpoint or no
 * `https` redirect URI, or if the key pair is not a P-256 key pair for signing.
 */
export function startSignin(
  config: Config,
  clock: Clock,
  keys: CryptoKeyPair,
  pending: Map<string, SigninRequest>,
): Outcome<Response> {
  if (!isConfigured(config) || !isProofKey(keys)) return refused("not_configured");

  const now = clock.now();
  for (const [state, request] of pending) {
    if (now - request.createdAt >= SIGNIN_REQUEST_SECONDS) pending.delete(state);
  }

  const state = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const verifier = randomVerifier();
  pending.set(state, { state, nonce, verifier, redirectUri: config.oidcRedirectUri, createdAt: now });

  const url = new URL(config.oidcAuthorizationEndpoint);
  url.searchParams.set("client_id", config.oidcClientId);
  url.searchParams.set("redirect_uri", config.oidcRedirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("response_type", "code");
  if (config.oidcScope !== "") url.searchParams.set("scope", config.oidcScope);
  return success(new Response(null, { status: 302, headers: { location: url.href } }));
}

/**
 * Finishes a sign-in with the callback of the issuer.
 *
 * The `state` of the callback must name a `SigninRequest` of `pending` that is
 * younger than 600 seconds. That request is removed from `pending` before the
 * token request, so that a callback is used once. A callback with another
 * state gives the failure `invalid_state` and sends no request (WEB-10).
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
 * - `invalid_state`: the callback has no state, or its state names no sign-in
 *   request that waits for a callback;
 * - `invalid_callback`: the callback has no code;
 * - `not_configured`: the gateway has no configuration for the sign-in;
 * - `proof`: the proof of possession could not be signed;
 * - `token_request`: the token endpoint did not answer with a connection token;
 * - `unbound_token`: the connection token has no `cnf.jkt` claim;
 * - `invalid_token`: `verifyToken` refused the connection token for another
 *   reason, and its message is the message of the failure.
 *
 * The outcome is `unknown` if `verifyToken` cannot tell whether the token is
 * valid.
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
  // The state is used once, whatever the answer of the issuer is.
  pending.delete(state);
  if (clock.now() - signin.createdAt >= SIGNIN_REQUEST_SECONDS) return refused("invalid_state");

  const code = url.searchParams.get("code");
  if (code === null || code === "") return refused("invalid_callback");
  if (!isConfigured(config) || !isProofKey(keys)) return refused("not_configured");

  const target = new URL(config.oidcTokenEndpoint);
  target.search = "";
  target.hash = "";
  const proof = await signinProof("POST", target.href, clock, keys);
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
  const token = await readToken(response);
  if (token === null) return refused("token_request");

  const claims = await verifyToken(token, config, issuerKeys(config.oidcIssuer, fetchFn, clock), clock);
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
 * The outcome is a failure with the reason `proof` if the key pair cannot sign
 * the proof.
 */
export async function signinProof(
  htm: string,
  htu: string,
  clock: Clock,
  keys: CryptoKeyPair,
): Promise<Outcome<string>> {
  try {
    const exported = await crypto.subtle.exportKey("jwk", keys.publicKey);
    const { kty, crv, x, y } = exported;
    if (kty === undefined || crv === undefined || x === undefined || y === undefined) {
      return refused("proof");
    }
    const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
    const payload = { jti: crypto.randomUUID(), htm, htu, iat: clock.now() };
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
 * A failure is a problem document with the status and the title of its reason:
 * `400 Invalid state`, `400 Invalid callback`, `401 Unbound token`,
 * `401 Invalid token`, `502 Bad Gateway` or `503 Sign-in unavailable`. A
 * failure of another reason, and an `unknown` outcome, give the status 500.
 */
export function signinAnswer(outcome: Outcome<SigninSession>): Response {
  if (outcome.ok) {
    const cookie = `${SESSION_COOKIE}=${outcome.value.id}; Path=/; Secure; HttpOnly; SameSite=Lax`;
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": cookie } });
  }
  if (outcome.kind === "unknown") {
    return problem(500, "Internal Server Error", "The gateway could not finish the sign-in.");
  }
  const answer = PROBLEMS[outcome.reason];
  if (answer === undefined) {
    return problem(500, "Internal Server Error", "The gateway could not finish the sign-in.");
  }
  return problem(answer.status, answer.title, outcome.message);
}

/**
 * The client of the keys of an issuer for a fetch function.
 *
 * The client of an issuer is created at its first callback and is kept for the
 * callbacks that follow, so that they reuse the keys of its last read. The
 * client keeps the clock of its first callback.
 */
function issuerKeys(issuer: string, fetchFn: typeof fetch, clock: Clock): IssuerKeys {
  let clients = issuerClients.get(fetchFn);
  if (clients === undefined) {
    clients = new Map();
    issuerClients.set(fetchFn, clients);
  }
  let client = clients.get(issuer);
  if (client === undefined) {
    client = createIssuerKeys(issuer, fetchFn, clock, SIGNIN_READINESS);
    clients.set(issuer, client);
  }
  return client;
}

/** The failure of a reason of `MESSAGES`. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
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

/** The `S256` code challenge of a code verifier: the base64url of its SHA-256 hash. */
function codeChallenge(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** The connection token of the answer of the token endpoint, or `null`. */
async function readToken(response: Response): Promise<string | null> {
  let value: unknown;
  try {
    value = JSON.parse(await response.text());
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const token = (value as Record<string, unknown>).access_token;
  return typeof token === "string" && token !== "" ? token : null;
}
