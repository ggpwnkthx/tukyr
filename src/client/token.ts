/**
 * The connection tokens of the client library and the registration of its device.
 *
 * The application gives the library a `TokenSource`: the origin of the gateway
 * and the token pair of the person, which is the answer of the token endpoint
 * of the issuer. `openConnectionTokens` turns that pair into the connection
 * token of the gateway with `POST /v1/token`, and `ensureDevice` registers
 * the device with a registration token before its first session.
 *
 * ## The token exchange
 *
 * The exchange takes the access token in the header `Authorization` after the
 * scheme `DPoP`, the signature proof in the header `DPoP` and the body
 * `{ id_token, binding_proof, device_id }`, with the member `purpose` for a
 * registration token. Both proofs are proofs of possession for the request:
 * the binding proof is signed by the key that the issuer bound to the pair
 * (`boundKeys`), and the signature proof by the signature key of the identity.
 * The binding proof names the thumbprint of the signature key. Every proof
 * has its own `jti`, and the two proofs of one request never share it.
 *
 * `current` keeps the token in the memory of this module alone. It gives the
 * held token while more than 60 seconds remain before its expiry, so that a
 * second call in that time sends no request, and it exchanges a new token
 * after that: the renewal of a session asks for a token when 60 seconds or
 * less remain, and it must get a new one. Two calls at the same moment share
 * one exchange. The token is in no storage and in no message of a failure.
 *
 * ## The answers of the gateway
 *
 * | Answer | Result |
 * | --- | --- |
 * | 401 or 403 | `failure("refused", "The gateway refused the token pair.")` |
 * | 429 | `failure("rate_limited", "The gateway limits the token exchange.")` |
 * | a network fault, or a status of 500 or more | `unknown("The gateway did not answer the token request.")` |
 *
 * A request without an answer after 20 seconds is a network fault: every
 * later call shares the exchange that is under way, so a request on a dead
 * network must not hold them up. The runtime measures these seconds, for the
 * answer and for the text of its body.
 *
 * The same results are given for the request that registers the device. An
 * answer that this table does not name is a failure of the reason `invalid`,
 * and a registration whose device identifier belongs to another account is a
 * failure of the reason `conflict`.
 *
 * ## The end
 *
 * `closeConnectionTokens` ends the tokens of a device: the request of the
 * exchange that is under way is ended at once, the token in memory is
 * dropped, and each later call of `current` gives
 * `unknown("The connection tokens are closed.")` without a request. The
 * client calls it when it is closed, after the parts that ask for a token.
 *
 * `ensureDevice` takes a signal that ends its two requests the same way: the
 * registration of a device that runs in the background passes the signal of
 * its `stop`. The call of the application that gives the token pair is no
 * request of this module, and no signal ends it.
 *
 * The module uses only the Web Crypto API, the text codecs and the `fetch`
 * of a browser. It writes nothing to a log, and no failure names a token, a
 * proof, a key or a push destination.
 */

import type { Clock } from "../clock.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { Identity } from "./identity.ts";
import { fromBase64Url, isPublicKey, toBase64Url } from "./keys.ts";

/** The token pair of the person, as the application gives it to the library. */
export interface TokenSource {
  /** The origin of the gateway, for example `https://gateway.example`. */
  origin: string;
  /** The access token and the ID token of one answer of the token endpoint, with the key that the issuer bound to them. */
  pair(): Promise<{ accessToken: string; idToken: string; boundKeys: CryptoKeyPair }>;
}

/** The connection token of the library. */
export interface ConnectionTokens {
  /** The connection token and the time of its expiry in whole seconds since the Unix epoch. */
  current(): Promise<Outcome<{ token: string; expiresAt: number }>>;
  /** A proof of possession of the signature key of the device for a request with the given method, URL and token. */
  proof(method: string, url: string, token: string): Promise<string>;
}

/** The push destination of a device: the platform and its device token. */
export interface PushDestination {
  /** The platform of the device, for example `webpush`. */
  platform: string;
  /** The device token of the platform: a web push subscription for the platform `webpush`. */
  token: string;
}

/** The path of the token exchange. */
const EXCHANGE_PATH = "/v1/token";

/** The path of the registration of a device. */
const DEVICES_PATH = "/v1/devices";

/** The `purpose` of an exchange that asks for a registration token. */
const REGISTRATION_PURPOSE = "device_registration";

/** The platform of a device without a push destination. */
const TOKENLESS_PLATFORM = "none";

/** The seconds before the expiry of a token from which `current` exchanges a new one. */
const RENEW_SECONDS = 60;

/** The milliseconds after which a request without a complete answer ends. */
const REQUEST_MILLISECONDS = 20_000;

/** The type of a proof of possession in its header. */
const PROOF_TYPE = "dpop+jwt";

/** The algorithm of the signature key of a device, as the header of a proof names it. */
const SIGNATURE_ALGORITHM = "EdDSA";

/** The algorithm of the signature key of a device, as the Web Crypto API names it. */
const SIGNATURE_KEY_ALGORITHM = "Ed25519";

/** The hash of each curve of an EC key, which the algorithm of its proof names. */
const EC_ALGORITHMS = new Map<string, { jws: string; hash: string }>([
  ["P-256", { jws: "ES256", hash: "SHA-256" }],
  ["P-384", { jws: "ES384", hash: "SHA-384" }],
  ["P-521", { jws: "ES512", hash: "SHA-512" }],
]);

/** The algorithm of a proof that an RSA key signs, by the name of its hash. */
const RSA_ALGORITHMS = new Map<string, { jws: string; saltLength: number }>([
  ["SHA-256", { jws: "RS256", saltLength: 32 }],
  ["SHA-384", { jws: "RS384", saltLength: 48 }],
  ["SHA-512", { jws: "RS512", saltLength: 64 }],
]);

const MESSAGES = {
  refused: "The gateway refused the token pair.",
  rate_limited: "The gateway limits the token exchange.",
  no_answer: "The gateway did not answer the token request.",
  no_pair: "The application gave no token pair.",
  no_proof: "The proofs of the request cannot be signed.",
  bad_answer: "The answer of the token request is not valid.",
  closed: "The connection tokens are closed.",
  invalid_exchange: "The gateway did not accept the request of the token exchange.",
  invalid_registration: "The gateway did not accept the registration of the device.",
  conflict: "The device identifier belongs to another account.",
  bound_key: "The key of the token pair is not a key that the gateway accepts.",
  signature_key: "The signature key of the device is not a key of Ed25519.",
} as const;

/** A token of the gateway and the time of its expiry. */
interface Minted {
  token: string;
  expiresAt: number;
}

/** What `openConnectionTokens` keeps for one `ConnectionTokens`. */
interface TokenState {
  /** The origin of the gateway, without a trailing slash. */
  origin: string;
  /** The token of the last exchange that succeeded, or `null` when no token is held. */
  held: Minted | null;
  /** The exchange that is under way, or `null` when none is. */
  exchange: Promise<Outcome<Minted>> | null;
  /** Ends the request of the exchange that is under way. */
  ending: AbortController;
}

/** The parameters of a signature of the Web Crypto API. */
interface SignParameters {
  name: string;
  hash?: string;
  saltLength?: number;
}

/** The state of each `ConnectionTokens` that `openConnectionTokens` made. */
const states = new WeakMap<ConnectionTokens, TokenState>();

const encoder = new TextEncoder();

/**
 * Opens the connection tokens of a device.
 *
 * The first call of `current` sends the token pair of the source and the two
 * proofs to `POST /v1/token` and keeps the token of the answer in memory.
 * `closeConnectionTokens` ends the tokens.
 */
export function openConnectionTokens(source: TokenSource, identity: Identity, clock: Clock): ConnectionTokens {
  const state: TokenState = { origin: sourceOrigin(source), held: null, exchange: null, ending: new AbortController() };
  const ended = state.ending.signal;

  const tokens: ConnectionTokens = {
    current(): Promise<Outcome<Minted>> {
      if (ended.aborted) return Promise.resolve(unknown(MESSAGES.closed));
      const held = state.held;
      if (held !== null && held.expiresAt - clock.now() > RENEW_SECONDS) {
        return Promise.resolve(success({ token: held.token, expiresAt: held.expiresAt }));
      }
      // The exchange is started once: a second call that arrives while it runs
      // gets the result of the first one.
      state.exchange ??= exchangeTokens(source, identity, clock, state.origin, false, ended).then((outcome) => {
        state.exchange = null;
        if (outcome.ok && !ended.aborted) state.held = outcome.value;
        return outcome;
      });
      return state.exchange;
    },

    proof(method: string, url: string, token: string): Promise<string> {
      return signatureProof(identity, clock, method, url, token);
    },
  };
  states.set(tokens, state);
  return tokens;
}

/**
 * Registers the device of an identity, or replaces its registration.
 *
 * The function asks for a registration token for the device and sends it with
 * a proof of possession to `POST /v1/devices`. The body names the platform
 * and the token of `push`, or the platform `none` and no token when `push` is
 * `null`, and it names one key package, which makes the device a client
 * device that may open a session.
 *
 * A device that the account holds already keeps its identifier: the gateway
 * replaces its record and answers with status 200.
 *
 * `signal` ends the two requests of the registration: an exchange that is
 * under way and the registration itself each give
 * `unknown("The gateway did not answer the token request.")` then.
 */
export async function ensureDevice(
  source: TokenSource,
  identity: Identity,
  push: PushDestination | null,
  clock: Clock,
  signal?: AbortSignal,
): Promise<Outcome<void>> {
  const origin = sourceOrigin(source);
  const exchanged = await exchangeTokens(source, identity, clock, origin, true, signal);
  if (!exchanged.ok) return exchanged;

  const url = `${origin}${DEVICES_PATH}`;
  const token = exchanged.value.token;
  let proof: string;
  try {
    proof = await signatureProof(identity, clock, "POST", url, token);
  } catch {
    return failure("invalid", MESSAGES.no_proof);
  }

  const body = {
    device_id: identity.deviceId,
    platform: push === null ? TOKENLESS_PLATFORM : push.platform,
    ...(push === null ? {} : { token: push.token }),
    key_packages: [`kp-${identity.deviceId}`],
  };

  const answer = await ask(
    url,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, dpop: proof, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    signal,
  );
  if (answer === null) return unknown(MESSAGES.no_answer);

  if (answer.status === 200 || answer.status === 201) return success(undefined);
  if (answer.status === 409) return failure("conflict", MESSAGES.conflict);
  if (answer.status >= 400 && answer.status < 500) return statusFailure(answer.status, MESSAGES.invalid_registration);
  return unknown(MESSAGES.no_answer);
}

/**
 * The origin of the gateway of a `ConnectionTokens` that `openConnectionTokens`
 * made, or `null` for another implementation of the interface.
 *
 * This function is not in the `Gives` of the card M5-S2-T01. `ConnectionTokens`
 * holds no origin, and a session needs it: the proof of possession of its
 * `authenticate` frame is for the address of its upgrade request, which is the
 * public origin of the gateway.
 */
export function gatewayOrigin(tokens: ConnectionTokens): string | null {
  return states.get(tokens)?.origin ?? null;
}

/**
 * Forgets the token that a `ConnectionTokens` holds, so that its next call of
 * `current` exchanges a new one.
 *
 * This function is not in the `Gives` of the card M5-S2-T01. A session calls
 * it when the gateway closes it with code 4401, which is the code of a token
 * that the gateway does not accept: the token in memory may be a token of a
 * gateway that restarted with a new key.
 */
export function forgetConnectionToken(tokens: ConnectionTokens): void {
  const state = states.get(tokens);
  if (state !== undefined) state.held = null;
}

/**
 * Ends the connection tokens that `openConnectionTokens` made: the request of
 * the exchange that is under way is ended at once, the token in memory is
 * dropped, and each later call of `current` gives
 * `unknown("The connection tokens are closed.")` without a request. A second
 * call does nothing. Another implementation of `ConnectionTokens` is left as
 * it is.
 *
 * This function is not in the `Gives` of the card M5-S2-T01. The client calls
 * it when it is closed, so that no exchange of a token keeps running.
 */
export function closeConnectionTokens(tokens: ConnectionTokens): void {
  const state = states.get(tokens);
  if (state === undefined) return;
  state.held = null;
  state.ending.abort();
}

/** The origin of the gateway of a source, without a trailing slash. */
function sourceOrigin(source: TokenSource): string {
  return source.origin.replace(/\/+$/, "");
}

/**
 * Sends the token pair of the source and the two proofs to the exchange, and
 * gives the token of the answer. `signal` ends the request of the exchange.
 */
async function exchangeTokens(
  source: TokenSource,
  identity: Identity,
  clock: Clock,
  origin: string,
  registration: boolean,
  signal?: AbortSignal,
): Promise<Outcome<Minted>> {
  let pair: Awaited<ReturnType<TokenSource["pair"]>>;
  try {
    pair = await source.pair();
  } catch {
    // The application did not complete its own operation: nothing was sent.
    return unknown(MESSAGES.no_pair);
  }

  const url = `${origin}${EXCHANGE_PATH}`;
  let bindingProof: string;
  let proof: string;
  try {
    const signatureJkt = await signatureThumbprint(identity.signatureKeys.publicKey);
    bindingProof = await boundProof(pair.boundKeys, clock, "POST", url, pair.accessToken, signatureJkt);
    proof = await signatureProof(identity, clock, "POST", url, pair.accessToken);
  } catch {
    return failure("invalid", MESSAGES.no_proof);
  }

  const body = {
    id_token: pair.idToken,
    binding_proof: bindingProof,
    device_id: identity.deviceId,
    ...(registration ? { purpose: REGISTRATION_PURPOSE } : {}),
  };

  const answer = await ask(
    url,
    {
      method: "POST",
      headers: { authorization: `DPoP ${pair.accessToken}`, dpop: proof, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    signal,
  );
  if (answer === null) return unknown(MESSAGES.no_answer);
  if (answer.status !== 200) return statusFailure(answer.status, MESSAGES.invalid_exchange);

  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.text);
  } catch {
    return unknown(MESSAGES.bad_answer);
  }
  if (!isRecord(parsed)) return unknown(MESSAGES.bad_answer);
  const { access_token: accessToken, expires_in: expiresIn } = parsed;
  if (typeof accessToken !== "string" || accessToken === "" || !isWholeSeconds(expiresIn) || expiresIn < 1) {
    return unknown(MESSAGES.bad_answer);
  }
  return success({ token: accessToken, expiresAt: clock.now() + expiresIn });
}

/**
 * Sends a request and reads the text of its answer, at most 20 seconds.
 *
 * `signal` ends the request at once, and a request that `signal` has ended
 * already is not sent. A request that fails or that is ended gives `null`. No
 * timer of the runtime runs after the answer.
 */
async function ask(url: string, init: RequestInit, signal?: AbortSignal): Promise<{ status: number; text: string } | null> {
  if (signal?.aborted === true) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_MILLISECONDS);
  const end = (): void => controller.abort();
  signal?.addEventListener("abort", end, { once: true });
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { status: response.status, text: await response.text() };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", end);
  }
}

/** The result of an answer of the gateway whose status is not a success. */
function statusFailure(status: number, invalid: string): Failure | Unknown {
  if (status === 401 || status === 403) return failure("refused", MESSAGES.refused);
  if (status === 429) return failure("rate_limited", MESSAGES.rate_limited);
  if (status >= 500) return unknown(MESSAGES.no_answer);
  return failure("invalid", invalid);
}

/**
 * A proof of possession for a request that the signature key of the device signs.
 *
 * @throws if the signature key is no key of Ed25519, or if the URL is no absolute URL.
 */
async function signatureProof(identity: Identity, clock: Clock, method: string, url: string, token: string): Promise<string> {
  const x = await signatureKeyName(identity.signatureKeys.publicKey);
  const claims = { htm: method, htu: targetOf(url), iat: clock.now(), jti: crypto.randomUUID(), ath: await hashOf(token) };
  const header = { typ: PROOF_TYPE, alg: SIGNATURE_ALGORITHM, jwk: { kty: "OKP", crv: SIGNATURE_KEY_ALGORITHM, x } };
  const input = `${encode(header)}.${encode(claims)}`;
  return `${input}.${await identity.sign(encoder.encode(input))}`;
}

/**
 * The binding proof of a request: a proof of possession that the key signs
 * which the issuer bound to the token pair, and that names the thumbprint of
 * the signature key of the device.
 *
 * @throws if the bound key is no key that the gateway accepts, or if it cannot sign.
 */
async function boundProof(
  keys: CryptoKeyPair,
  clock: Clock,
  method: string,
  url: string,
  token: string,
  signatureJkt: string,
): Promise<string> {
  const { jws, parameters, jwk } = await boundKey(keys.publicKey);
  const claims = {
    htm: method,
    htu: targetOf(url),
    iat: clock.now(),
    jti: crypto.randomUUID(),
    ath: await hashOf(token),
    signature_jkt: signatureJkt,
  };
  const input = `${encode({ typ: PROOF_TYPE, alg: jws, jwk })}.${encode(claims)}`;
  const signature = await crypto.subtle.sign(parameters, keys.privateKey, encoder.encode(input));
  return `${input}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * The algorithm of the proof of a bound key and the public members of the key
 * that its header carries: the required members of RFC 7638 and no other.
 *
 * @throws if the key is no EC key of a known curve and no RSA key with a known hash.
 */
async function boundKey(key: CryptoKey): Promise<{ jws: string; parameters: SignParameters; jwk: Record<string, string> }> {
  const exported = await crypto.subtle.exportKey("jwk", key);
  const refused = new Error(MESSAGES.bound_key);

  if (exported.kty === "EC") {
    const crv = exported.crv;
    if (typeof crv !== "string") throw refused;
    const curve = EC_ALGORITHMS.get(crv);
    if (curve === undefined) throw refused;
    return {
      jws: curve.jws,
      parameters: { name: "ECDSA", hash: curve.hash },
      jwk: { kty: "EC", crv, x: member(exported.x, refused), y: member(exported.y, refused) },
    };
  }

  if (exported.kty === "RSA") {
    // The hash is a member of the algorithm of an RSA key, whatever its type.
    const algorithm: unknown = key.algorithm;
    const hash = isRecord(algorithm) && isRecord(algorithm.hash) ? algorithm.hash.name : undefined;
    const named = typeof hash === "string" ? RSA_ALGORITHMS.get(hash) : undefined;
    if (named === undefined) throw refused;
    const pss = key.algorithm.name === "RSA-PSS";
    return {
      jws: pss ? named.jws.replace("RS", "PS") : named.jws,
      parameters: pss ? { name: "RSA-PSS", saltLength: named.saltLength } : { name: "RSASSA-PKCS1-v1_5" },
      jwk: { kty: "RSA", n: member(exported.n, refused), e: member(exported.e, refused) },
    };
  }

  throw refused;
}

/** The canonical base64url of a member of a key. */
function member(value: string | undefined, refused: Error): string {
  const bytes = typeof value === "string" ? fromBase64Url(value) : null;
  if (bytes === null) throw refused;
  return toBase64Url(bytes);
}

/** The name of the signature key of the device: the base64url of its 32 public key bytes. */
async function signatureKeyName(key: CryptoKey): Promise<string> {
  const exported = await crypto.subtle.exportKey("jwk", key);
  const x = exported.x;
  if (typeof x !== "string" || !isPublicKey(x)) throw new Error(MESSAGES.signature_key);
  return x;
}

/** The thumbprint of RFC 7638 of the signature key of the device. */
async function signatureThumbprint(key: CryptoKey): Promise<string> {
  const x = await signatureKeyName(key);
  return hashOf(JSON.stringify({ crv: SIGNATURE_KEY_ALGORITHM, kty: "OKP", x }));
}

/** The base64url of the SHA-256 hash of a text. */
async function hashOf(text: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

/** The URL of a request without its query and its fragment. */
function targetOf(url: string): string {
  const target = new URL(url);
  return `${target.origin}${target.pathname}`;
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return toBase64Url(encoder.encode(JSON.stringify(value)));
}

function isWholeSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
