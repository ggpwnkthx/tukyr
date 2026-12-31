/**
 * The adapter of Web Push.
 *
 * The adapter sends the push notifications of the platform `webpush`. For each
 * push notification it sends one request to the endpoint of the subscription
 * of the device:
 *
 * - `encryptPayload` encrypts the payload with the keys of the subscription
 *   (the `aes128gcm` encoding of RFC 8291).
 * - `vapidHeader` signs the request with the VAPID key pair of the gateway
 *   (RFC 8292).
 * - `createWebPushAdapter` gives the `PushSender` of the platform: it checks
 *   the endpoint again before each attempt, builds the request and records the
 *   result of the provider.
 *
 * ## The request
 *
 * The request is a `POST` to the endpoint with the headers `TTL`,
 * `Urgency`, `Authorization`, `Content-Encoding: aes128gcm`,
 * `Content-Type: application/octet-stream` and, when the topic of the options
 * fits the provider, `Topic`.
 *
 * The `TTL` header is the number of whole seconds that the options give, and
 * it is never below 0. The `Urgency` header is `high` with every request
 * (PSH-44): the adapter sends `high` whatever `options.urgency` holds, because
 * the requirement names one urgency for every Web Push notification and the
 * gateway gives that urgency to every request. The `Topic` header is the topic
 * of the options when it matches `[A-Za-z0-9_-]{1,32}`, and a topic that does
 * not fit gives no `Topic` header (PSH-47).
 *
 * The request follows no redirect: the gateway sends one request to the
 * endpoint that it checked, and an answer with a status from 300 to 399 is an
 * answer of table 2 of the push specification like every other status.
 *
 * ## The check of the endpoint
 *
 * The adapter runs `checkEndpointBeforeSend` before each attempt, so every
 * attempt of a push notification and every retry runs the whole check again
 * (PSH-39). A check that fails sends no request and gives the result `unknown`
 * with no reason (PSH-40). A device whose token is no subscription gets that
 * result as well: the gateway sends no request whose endpoint it cannot check.
 *
 * ## The end of a request
 *
 * A request with no activity on its connection for 10 seconds ends (PSH-45).
 * The 10 seconds cover the time until the answer: the adapter aborts the
 * request when the endpoint sends no answer headers for the seconds of
 * `WEBPUSH_INACTIVITY_SECONDS`, and it gives the result `unknown` with no
 * reason.
 *
 * The status of an answer counts as soon as it is there. The adapter needs the
 * status and the headers of an answer only, so it releases the body of every
 * answer at once: it cancels the body, and an error of the cancel is ignored.
 * A body that breaks off or that never ends cannot turn an answer with a
 * status into a request without an answer.
 *
 * ## The result
 *
 * The result of an answer is the result that `classifyAnswer` gives to its
 * status, with the seconds of its `Retry-After` header. A request that ends
 * without an answer gives the result `unknown`. A payload that is larger than
 * 3993 bytes before the encryption, and a VAPID key pair that cannot sign,
 * give a failure and send no request.
 *
 * The module writes no line to a log, so it writes no private key and no
 * subscription to a log. It reads the VAPID settings and the limits of the
 * configuration, and no other setting, no file and no record of the data
 * directory: the payload bytes, the seconds of inactivity and the lifetime of
 * the VAPID header.
 */

import type { webcrypto } from "node:crypto";
import type { Clock } from "../clock.ts";
import { DEFAULT_WEBPUSH_MAX_PAYLOAD_BYTES, type Config } from "../config.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { DeviceRecord } from "../store/devices.ts";
import { checkEndpointBeforeSend, type DnsLookup } from "./endpoint.ts";
import type { PushOptions, PushResult, PushSender } from "./fallback.ts";
import type { PushPayload } from "./payload.ts";
import { classifyAnswer } from "./results.ts";
import { parseSubscription, type WebPushSubscription } from "./subscription.ts";

/** The size of the record of the `aes128gcm` encoding, in bytes. */
const RECORD_SIZE = 4096;

/** The bytes of the salt of the `aes128gcm` encoding. */
const SALT_BYTES = 16;

/** The bytes of the uncompressed public key of the P-256 curve, which the encoding carries as its key identifier. */
const KEY_ID_BYTES = 65;

/** The fewest bytes of the `auth` secret of a subscription. */
const AUTH_BYTES = 16;

/** The topic that Web Push accepts as the collapse identifier. */
const TOPIC = /^[A-Za-z0-9_-]{1,32}$/;

/** The base64url text of a key or of a secret, without padding. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The whole seconds of a `Retry-After` header. */
const WHOLE_SECONDS = /^\d+$/;

const encoder = new TextEncoder();

/**
 * Encrypts a payload with the keys of a subscription.
 *
 * The function builds the `aes128gcm` body of RFC 8291: a random salt, the
 * size of the record, the public key of an ephemeral P-256 key pair of this
 * call and the cipher text. The cipher text is the payload and the delimiter
 * `0x02` of the last record, encrypted with AES-128-GCM. The keys come from
 * the ECDH secret of the ephemeral key pair and the `p256dh` key of the
 * subscription, and from the `auth` secret of the subscription.
 *
 * A payload above `maxBytes` before the encryption gives
 * `failure("too_large", "The payload is larger than <maxBytes> bytes.")`, and
 * keys that are no `p256dh` key of 65 bytes or no `auth` secret of at least 16
 * bytes give `failure("invalid", "The keys of the subscription are not valid.")`.
 * The ephemeral key pair is generated for each call and is never stored.
 *
 * `maxBytes` is the setting `WEBPUSH_MAX_PAYLOAD_BYTES` of the configuration,
 * which defaults to 3993 bytes: one record of 4096 bytes without its overhead.
 */
export async function encryptPayload(
  payload: PushPayload,
  subscription: WebPushSubscription,
  maxBytes: number = DEFAULT_WEBPUSH_MAX_PAYLOAD_BYTES,
): Promise<Outcome<Uint8Array>> {
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.byteLength > maxBytes) {
    return failure("too_large", `The payload is larger than ${maxBytes} bytes.`);
  }

  const userPublic = decodeBase64url(subscription.keys.p256dh);
  const auth = decodeBase64url(subscription.keys.auth);
  if (
    userPublic === null ||
    userPublic.length !== KEY_ID_BYTES ||
    auth === null ||
    auth.length < AUTH_BYTES
  ) {
    return failure("invalid", "The keys of the subscription are not valid.");
  }

  try {
    const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    if (!("privateKey" in ephemeral)) return cannotEncrypt();
    const userKey = await crypto.subtle.importKey("raw", userPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "ECDH", public: userKey }, ephemeral.privateKey, 256),
    );
    const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));

    // The input keying material: HKDF-Expand of the key of the `auth` secret, which is one block of HMAC-SHA-256.
    const authKey = await hmac(auth, shared);
    const input = await hmac(
      authKey,
      join(encoder.encode("WebPush: info\0"), userPublic, serverPublic, new Uint8Array([1])),
    );

    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const contentKey = await hkdf(input, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdf(input, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
    const aesKey = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      aesKey,
      join(plaintext, new Uint8Array([2])),
    );

    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, RECORD_SIZE);
    return success(join(salt, size, new Uint8Array([KEY_ID_BYTES]), serverPublic, new Uint8Array(cipher)));
  } catch {
    return cannotEncrypt();
  }
}

/**
 * Builds the `Authorization` header of a Web Push request: the VAPID header
 * of RFC 8292.
 *
 * The header is `vapid t=<token>, k=<public key>`. The token is a JWT with
 * the header `{ typ: "JWT", alg: "ES256" }` and the claims `aud` (the
 * audience), `exp` (the expiry time in seconds) and `sub` (the subject), which
 * the private key signs with ECDSA on P-256 and SHA-256. The public key is
 * the base64url text of the uncompressed public key of the key pair.
 *
 * The subject must be a `mailto` address or an `https` address, the audience
 * must be the origin of an `https` address, the public key must be a P-256
 * public key of 65 bytes and the private key must be a P-256 key that can
 * sign. A value that is not valid gives a failure with the reason `subject`,
 * `audience`, `expiry` or `key`, and no header.
 */
export async function vapidHeader(
  subject: string,
  audience: string,
  publicKey: string,
  privateKey: CryptoKey,
  expiresAt: number,
): Promise<Outcome<string>> {
  if (!isSubject(subject)) return failure("subject", "The subject of the VAPID header is not a mailto or https address.");
  if (!isHttpsOrigin(audience)) return failure("audience", "The audience of the VAPID header is not the origin of an https address.");
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) return failure("expiry", "The expiry time of the VAPID header is not a number of seconds.");
  if (!isP256PublicKey(publicKey)) return failure("key", "The public key of the VAPID header is not a P-256 public key.");
  if (!canSign(privateKey)) return failure("key", "The private key of the VAPID header cannot sign.");

  const header = encodeBase64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = encodeBase64url(encoder.encode(JSON.stringify({ aud: audience, exp: expiresAt, sub: subject })));
  const signingInput = `${header}.${claims}`;
  try {
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      encoder.encode(signingInput),
    );
    // The signature of WebCrypto is the concatenation of `r` and `s`, which is the signature of JWS ES256.
    return success(`vapid t=${signingInput}.${encodeBase64url(new Uint8Array(signature))}, k=${publicKey}`);
  } catch {
    return failure("key", "The private key of the VAPID header cannot sign.");
  }
}

/**
 * Creates the adapter of Web Push.
 *
 * The adapter checks the endpoint of the subscription of the device again
 * before each attempt and sends one request to it. The VAPID header of a
 * request is valid for `config.vapidLifetimeSeconds` from the time of the
 * clock, which is 12 hours by default. An answer gives the result of
 * `classifyAnswer` with the seconds of its `Retry-After` header, and a
 * request that ends without an answer gives the result `unknown`.
 *
 * `fetchFn` sends the request, so that a test sends it to a test push service
 * instead of the endpoint. `lookup` resolves the host of the endpoint, so that
 * a test needs no name server.
 */
export function createWebPushAdapter(
  config: Config,
  fetchFn: typeof fetch,
  clock: Clock,
  lookup: DnsLookup,
): PushSender {
  let signingKey: Promise<Outcome<CryptoKey>> | null = null;
  const privateKey = (): Promise<Outcome<CryptoKey>> => {
    signingKey ??= importPrivateKey(config.vapidPublicKey, config.vapidPrivateKey);
    return signingKey;
  };

  return {
    async send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> {
      const parsed = device.token === null ? null : parseSubscription(device.token);
      if (parsed === null || !parsed.ok) return success(noAnswer());
      const subscription = parsed.value;

      // The whole check runs again before each attempt: a host can resolve to another address since the registration.
      const checked = await checkEndpointBeforeSend(subscription, config.webpushEndpointAllowlist, lookup);
      if (!checked.ok) return success(noAnswer());

      const body = await encryptPayload(payload, subscription, config.webpushMaxPayloadBytes);
      if (!body.ok) return body;

      const key = await privateKey();
      if (!key.ok) return key;

      const origin = originOf(subscription.endpoint);
      if (origin === null) return success(noAnswer());
      const authorization = await vapidHeader(
        config.vapidSubject,
        origin,
        config.vapidPublicKey,
        key.value,
        clock.now() + config.vapidLifetimeSeconds,
      );
      if (!authorization.ok) return authorization;

      const headers = new Headers({
        authorization: authorization.value,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(Math.max(0, Math.floor(Number.isFinite(options.ttlSeconds) ? options.ttlSeconds : 0))),
        urgency: "high",
      });
      if (options.topic !== null && TOPIC.test(options.topic)) headers.set("topic", options.topic);

      const answer = await request(fetchFn, subscription.endpoint, headers, body.value, config.webpushInactivitySeconds);
      if (answer === null) return success(noAnswer());
      return success(classifyAnswer(answer.status, retryAfterOf(answer.headers.get("retry-after"), clock)));
    },
  };
}

/** The result of an attempt that got no answer of a provider. */
function noAnswer(): PushResult {
  return { result: "unknown", reason: null, status: null, retryAfter: null };
}

/** The failure of a payload that the keys of its subscription cannot encrypt. */
function cannotEncrypt(): ReturnType<typeof failure> {
  return failure("encryption", "The payload cannot be encrypted with the keys of the subscription.");
}

/** The answer of a provider: its status and its headers, which are all that the adapter reads. */
interface Answer {
  status: number;
  headers: Headers;
}

/**
 * Sends one request and gives the status and the headers of the answer of the
 * provider, or `null` when the request ends without an answer.
 *
 * The request ends when the endpoint sends no answer for `inactivitySeconds`.
 * The status of an answer counts as soon as it is there: the body of the answer is
 * cancelled at once and is never read, so that a body that breaks off or that
 * never ends cannot fail a request whose answer has a status, and a cancel
 * that fails does not fail the request either.
 */
async function request(
  fetchFn: typeof fetch,
  url: string,
  headers: Headers,
  body: Uint8Array,
  inactivitySeconds: number,
): Promise<Answer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), inactivitySeconds * 1000);
  try {
    const answer = await fetchFn(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: controller.signal,
    });
    await answer.body?.cancel().catch(() => undefined);
    return { status: answer.status, headers: answer.headers };
  } catch {
    // No answer came: the request was aborted, or the connection failed.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The seconds of a `Retry-After` header: the whole seconds of a number, or
 * the seconds from the time of the clock until a date. A header that is
 * absent or that is neither a number nor a date gives `null`.
 */
function retryAfterOf(header: string | null, clock: Clock): number | null {
  if (header === null) return null;
  const text = header.trim();
  if (WHOLE_SECONDS.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  const date = Date.parse(text);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.ceil(date / 1000 - clock.now()));
}

/**
 * Imports the VAPID private key of the gateway for signing.
 *
 * The key is the 32 byte scalar of a P-256 private key, and the public key
 * gives the point of the key pair.
 */
async function importPrivateKey(publicKey: string, privateKey: string): Promise<Outcome<CryptoKey>> {
  const invalid = failure("vapid", "The VAPID key pair of the gateway is not valid.");
  const point = decodeBase64url(publicKey);
  const scalar = decodeBase64url(privateKey);
  if (point === null || point.length !== KEY_ID_BYTES || scalar === null || scalar.length !== 32) return invalid;

  const jwk: webcrypto.JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    d: privateKey,
    x: encodeBase64url(point.slice(1, 33)),
    y: encodeBase64url(point.slice(33, 65)),
  };
  try {
    return success(await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]));
  } catch {
    return invalid;
  }
}

/** The origin of an endpoint, or `null` when the endpoint is no address. */
function originOf(endpoint: string): string | null {
  try {
    return new URL(endpoint).origin;
  } catch {
    return null;
  }
}

/** Tells whether a subject is a `mailto` address or an `https` address. */
function isSubject(subject: string): boolean {
  let url: URL;
  try {
    url = new URL(subject);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return url.hostname !== "";
  return url.protocol === "mailto:" && /^[^@\s]+@[^@\s]+$/.test(url.pathname);
}

/** Tells whether an audience is the origin of an `https` address. */
function isHttpsOrigin(audience: string): boolean {
  let url: URL;
  try {
    url = new URL(audience);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.origin === audience;
}

/** Tells whether a text is the base64url text of an uncompressed P-256 public key of 65 bytes. */
function isP256PublicKey(text: string): boolean {
  const point = decodeBase64url(text);
  return point !== null && point.length === KEY_ID_BYTES && point[0] === 0x04;
}

/** Tells whether a key is a P-256 key for ECDSA that can sign. */
function canSign(key: CryptoKey): boolean {
  const algorithm = key.algorithm;
  return (
    algorithm.name === "ECDSA" &&
    "namedCurve" in algorithm &&
    algorithm.namedCurve === "P-256" &&
    key.usages.includes("sign")
  );
}

/** The bytes of a base64url text, or `null` when the text is no base64url text. */
function decodeBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(text)) return null;
  return new Uint8Array(Buffer.from(text, "base64url"));
}

/** The base64url text of bytes, without padding. */
function encodeBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** One block of HMAC-SHA-256 of data under a key. */
async function hmac(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const hmacKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, data));
}

/** The first bytes of the HKDF-SHA-256 output of an input keying material, a salt and an info string. */
async function hkdf(
  input: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", input, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** The bytes of the parts, one after the other. */
function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
