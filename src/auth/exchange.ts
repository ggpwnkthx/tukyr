/**
 * The token exchange: the route `POST /v1/token`.
 *
 * The exchange turns the token pair of a listed issuer and two proofs of
 * possession into a connection token that the gateway mints itself. The
 * access token of a listed issuer is not a connection token: its type is not
 * `at+jwt` and it names no key, so it is useless at a session and at a route
 * of the gateway. The ID token of the pair is no connection token either.
 *
 * ## The request
 *
 * - The header `Authorization` carries the access token after the scheme
 *   `DPoP`. The exchange takes the access token there and nowhere else: a
 *   header that is absent, that names another scheme or that carries a bare
 *   token carries no access token of the exchange.
 * - The header `DPoP` carries the signature proof: an ordinary proof of
 *   possession (`dpop+jwt`) that the Ed25519 signature key of the member
 *   signs for this request.
 * - The body is a JSON object with exactly the keys `id_token`,
 *   `binding_proof` and optionally `device_id` and `purpose`. A `device_id`
 *   that is absent or `null` asks for the token of a service. A `purpose` that
 *   is absent asks for a connection token. The `purpose` `device_registration`
 *   asks for a registration token and needs a `device_id` that names a device;
 *   every other `purpose`, and the purpose `device_registration` without a
 *   `device_id`, is an invalid exchange request.
 * - The `binding_proof` is a `dpop+jwt` that the key of the `cnf` claim of
 *   the ID token signs for this request, with the claim `signature_jkt`: the
 *   key thumbprint of the signature key.
 *
 * ## The order of the checks
 *
 * The exchange stops at the first failed check and answers with the reason of
 * that check:
 *
 * 1. the body has the keys above, or the request is an invalid exchange
 *    request. Then the access token is read: it is the token of the
 *    `Authorization` header after the scheme `DPoP`, whatever the case of the
 *    scheme. A header that is absent, that names another scheme or that
 *    carries a bare token gives no access token, and that is an invalid
 *    access token,
 * 2. the token pair is checked against the listed issuer of the access token
 *    (`verifyTokenPair`): the access token, the ID token, the `cnf` claim of
 *    the ID token, the `jti` of both tokens and the `sub` of both tokens. An
 *    access token whose issuer is the gateway itself is refused before that:
 *    a minted token cannot be exchanged,
 * 3. the binding proof is checked with the key that the issuer bound
 *    (`verifyBindingProof`), and it names the thumbprint of the signature key,
 * 4. the signature proof is checked with `verifyProof` against that
 *    thumbprint. Both proofs share one list of used `jti` values, so a `jti`
 *    that one proof used is a used `jti` for the other,
 * 5. the rate limit of the account, which is taken only now so that a caller
 *    without the keys cannot use up the limit of an account, then the
 *    revocation of the account, then the device or the service (`bindMember`,
 *    the rule of a session). A request for a registration token is not bound
 *    to a member: its device need not be registered, and the route of the
 *    registration of a device settles the identifier,
 * 6. the gateway mints the token with its own key: the subject is the account
 *    of the pair, the audience is the configured one, the `cnf.jkt` claim is
 *    the thumbprint of the signature key, and the token expires when the pair
 *    expires or after the longest lifetime of a token, whichever comes first.
 *    A connection token carries the configured scope. A registration token
 *    carries the scope `device_registration` alone and the claim `device_id`,
 *    and it expires after 60 seconds at the most. The clock is read once for
 *    that expiry, for the `expires_in` of the answer and for the minting, so
 *    that no tick of the clock falls between them. A pair that expires between
 *    its check and the minting is refused like an access token that is not
 *    valid for the exchange: the pair has expired.
 *
 * ## The answers
 *
 * A successful exchange answers 200 with the keys `access_token`,
 * `token_type` and `expires_in` and with the header `Cache-Control: no-store`.
 * Every other answer is a problem document whose `detail` is the message of
 * the reason:
 *
 * | Status | Title | Reason |
 * | --- | --- | --- |
 * | 400 | `Invalid exchange request` | the body is not a JSON object with exactly the keys `id_token` and `binding_proof` and optionally `device_id` and `purpose`, or its `purpose` is not `device_registration` beside a `device_id` that names a device |
 * | 401 | `Invalid access token` | the access token is absent, is not carried after the scheme `DPoP`, or is not valid for the exchange, or the pair expires before the gateway mints its token |
 * | 401 | `Invalid ID token` | the ID token is not valid for the issuer of the access token |
 * | 401 | `Unbound token` | the ID token has no `cnf` claim |
 * | 401 | `Unsupported binding key` | the `cnf` claim holds no key that the gateway accepts |
 * | 401 | `Unpaired tokens` | the `jti` claims are absent or differ |
 * | 401 | `Subject mismatch` | the `sub` claims differ |
 * | 401 | `Invalid binding proof` | the binding proof is absent or fails a check |
 * | 401 | `Invalid signature proof` | the signature proof is absent or fails a check |
 * | 403 | `Account revoked` | the account of the pair is revoked |
 * | 403 | `Device not permitted` | the device is not a client device of the account |
 * | 403 | `Service not permitted` | no rule of the publish policy names the service |
 * | 429 | `Too Many Requests` | the account exceeds its exchange requests per minute |
 * | 503 | `Issuer unavailable` | the keys of the listed issuer cannot be read |
 * | 500 | `Internal Server Error` | a store cannot tell |
 *
 * The route writes nothing to a log. It keeps no token, no claim and no key
 * after it answers: the only values it keeps are the entries of the used
 * `jti` values and the counters of the rate limit, in the memory of the
 * process.
 */

import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { createRateLimiter } from "../messaging/ratelimit.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import { bindMember } from "../session/handshake.ts";
import type { DeviceStore } from "../store/devices.ts";
import type { RevocationStore } from "../store/revocations.ts";
import { verifyBindingProof } from "./binding.ts";
import { proofFailure, verifyProof } from "./dpop.ts";
import { REGISTRATION_SCOPE, type GatewayKey } from "./minted.ts";
import { unverifiedIssuer, verifyTokenPair, type ExchangeIssuerKeys } from "./pair.ts";
import type { TokenClaims } from "./tokens.ts";

/** What the token exchange needs. */
export interface ExchangeParts {
  config: Config;
  clock: Clock;
  /** The listed issuers with the keys of their metadata. */
  issuers: readonly ExchangeIssuerKeys[];
  /** The key of the gateway, which signs the connection tokens of the exchange. */
  own: GatewayKey;
  devices: DeviceStore;
  revocations: RevocationStore;
}

/** The body of an exchange request whose form is valid. */
interface ExchangeBody {
  idToken: string;
  bindingProof: string;
  /** The device of the request, or `null` for the request of a service. */
  deviceId: string | null;
  /** `true` if the request asks for a registration token, `false` if it asks for a connection token. */
  registration: boolean;
}

/** The path of the token exchange. */
const EXCHANGE_PATH = "/v1/token";

/** The seconds of the window of the limit of the exchange requests of an account. */
const WINDOW_SECONDS = 60;

/** The seconds after which a registration token expires at the latest. */
const REGISTRATION_LIFETIME_SECONDS = 60;

/** The `purpose` of a request that asks for a registration token. */
const REGISTRATION_PURPOSE = "device_registration";

/**
 * The `Authorization` header of an exchange request: the scheme `DPoP` and
 * the access token. The scheme of an `Authorization` header is compared
 * without the case of its letters. The checks that the other routes share
 * read their token after the scheme `Bearer` or `DPoP` or alone, and they
 * stay as they are.
 */
const AUTHORIZATION = /^DPoP[ \t]+([^\s]+)$/i;

/** The keys of the body of an exchange request. */
const BODY_KEYS = new Set(["id_token", "binding_proof", "device_id", "purpose"]);

/** The status and the title of the answer to each kind of refusal. */
const REFUSALS = {
  request: { status: 400, title: "Invalid exchange request" },
  access_token: { status: 401, title: "Invalid access token" },
  id_token: { status: 401, title: "Invalid ID token" },
  unbound: { status: 401, title: "Unbound token" },
  binding_key: { status: 401, title: "Unsupported binding key" },
  pairing: { status: 401, title: "Unpaired tokens" },
  subject: { status: 401, title: "Subject mismatch" },
  binding_proof: { status: 401, title: "Invalid binding proof" },
  signature_proof: { status: 401, title: "Invalid signature proof" },
  revoked: { status: 403, title: "Account revoked" },
  device: { status: 403, title: "Device not permitted" },
  service: { status: 403, title: "Service not permitted" },
  rate_limited: { status: 429, title: "Too Many Requests" },
  unavailable: { status: 503, title: "Issuer unavailable" },
} as const;

type Refusal = keyof typeof REFUSALS;

const MESSAGES = {
  request: "The body of the request is not a JSON object with exactly the keys id_token and binding_proof and optionally device_id and purpose, and the purpose device_registration needs a device_id that names a device.",
  no_access_token: "The request carries no access token after the scheme DPoP.",
  own_token: "A connection token of the gateway is not a token of an issuer of the exchange.",
  pair_expired: "The token pair has expired.",
  revoked: "The account of the token pair is revoked.",
  device: "The device is not a client device of the account of the token pair.",
  service: "No rule of the publish policy names the service of the account of the token pair.",
} as const;

/**
 * Adds the route `POST /v1/token` to a router.
 *
 * The list of used `jti` values of the proofs and the counters of the rate
 * limit belong to the route and live in the memory of the process. The route
 * exists only if a caller adds it: a gateway without a listed issuer does not.
 */
export function tokenExchangeRoute(router: Router, parts: ExchangeParts): void {
  const { config, clock, issuers, own, devices, revocations } = parts;
  const used = new Set<string>();
  const limiter = createRateLimiter(config.tokenExchangeRequestsPerMinute, WINDOW_SECONDS, clock);
  const rateLimited = `The account exceeds ${config.tokenExchangeRequestsPerMinute} token exchange requests per minute.`;

  router.add("POST", EXCHANGE_PATH, async (request: Request): Promise<Response> => {
    const body = await readBody(request);
    if (!body.ok) return refused("request", body);
    const { idToken, bindingProof, deviceId, registration } = body.value;

    const accessToken = readAccessToken(request);
    if (typeof accessToken !== "string") return refused("access_token", accessToken);
    // The signature proof of the `DPoP` header, or `null` if the header is absent.
    const signatureProof = request.headers.get("dpop");

    // The issuer of the access token is read before its signature is checked.
    // A token of the gateway itself is refused here, whatever it claims.
    if (unverifiedIssuer(accessToken) === own.issuer) return refused("access_token", failure("own_token", MESSAGES.own_token));

    const pair = await verifyTokenPair(accessToken, idToken, issuers, config, clock);
    if (!pair.ok) return pairRefusal(pair);
    const { account, boundJkt, expiresAt } = pair.value;

    // The two proofs share the list of used `jti` values: the binding proof
    // first, because it names the key that the signature proof must have.
    const binding = await verifyBindingProof(bindingProof, request, boundJkt, clock, used);
    if (!binding.ok) return refused("binding_proof", binding);
    const { signatureJkt } = binding.value;

    const claims: TokenClaims = {
      subject: account,
      audience: config.oidcAudience,
      scopes: [],
      expiresAt,
      notBefore: clock.now(),
      jkt: signatureJkt,
    };
    const signature = signatureProof === null ? proofFailure("missing") : await verifyProof(signatureProof, request, claims, clock, used);
    if (!signature.ok) return refused("signature_proof", signature);

    // The limit is taken only now: a request that failed a check of a token
    // or of a proof is not counted.
    if (!limiter.take(account, clock.now()).ok) return refused("rate_limited", failure("rate_limited", rateLimited));

    const revoked = await revocations.isRevoked(account);
    if (!revoked.ok) return internal(revoked);
    if (revoked.value) return refused("revoked", failure("revoked", MESSAGES.revoked));

    // A registration token is for a device that the account does not hold yet,
    // so its request is bound to no member. Every other request is bound to
    // the device or the service of the account.
    if (!registration) {
      const member = await bindMember(account, deviceId, devices, config.publishPolicy);
      if (!member.ok) return memberRefusal(member, deviceId);
    }

    // One read of the clock decides the expiry, gives the `expires_in` of the
    // answer and is the time of the minting: a clock that ticks during the
    // request cannot make the gateway sign a token whose expiry is not later
    // than the time of its signature.
    const now = clock.now();
    const expiry = registration
      ? registrationExpiry(expiresAt, now, config.tokenMaxLifetimeSeconds)
      : mintedExpiry(expiresAt, now, config.tokenMaxLifetimeSeconds);
    // The pair was valid when it was checked, and it may have expired since.
    if (!(expiry > now)) return refused("access_token", failure("pair_expired", MESSAGES.pair_expired));
    const minted = await own.mint(
      {
        subject: account,
        audience: config.oidcAudience,
        scope: registration ? REGISTRATION_SCOPE : config.oidcScope,
        jkt: signatureJkt,
        expiresAt: expiry,
        // A connection token names no device.
        ...(registration && deviceId !== null ? { deviceId } : {}),
      },
      { now: (): number => now },
    );
    if (!minted.ok) return internal(minted);

    return new Response(JSON.stringify({ access_token: minted.value, token_type: "DPoP", expires_in: expiry - now }), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  });
}

/**
 * Reads the body of an exchange request.
 *
 * The body must be a JSON object whose keys are `id_token`, `binding_proof`
 * and optionally `device_id` and `purpose`. The ID token and the binding
 * proof must be strings, and `device_id` must be a string that is not empty,
 * or `null`. The `purpose` is absent or `device_registration`, and that
 * purpose needs a `device_id` that is a string that is not empty and holds no
 * `/`. Everything else is the failure `request`.
 */
async function readBody(request: Request): Promise<Outcome<ExchangeBody>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return requestFailure();
  }
  if (!isRecord(parsed)) return requestFailure();
  if (Object.keys(parsed).some((name) => !BODY_KEYS.has(name))) return requestFailure();

  const { id_token: idToken, binding_proof: bindingProof, device_id: deviceId, purpose } = parsed;
  if (typeof idToken !== "string" || typeof bindingProof !== "string") return requestFailure();
  if (deviceId !== undefined && deviceId !== null && (typeof deviceId !== "string" || deviceId === "")) return requestFailure();
  // A `purpose` of `null` is a purpose that the exchange does not know.
  const registration = purpose === REGISTRATION_PURPOSE;
  if (purpose !== undefined && !registration) return requestFailure();
  if (registration && (typeof deviceId !== "string" || deviceId.includes("/"))) return requestFailure();

  return success({ idToken, bindingProof, deviceId: typeof deviceId === "string" ? deviceId : null, registration });
}

/**
 * Reads the access token of an exchange request: the token of the
 * `Authorization` header after the scheme `DPoP`.
 *
 * A header that is absent, that names another scheme or that carries no token
 * after the scheme gives the failure `access_token`.
 */
function readAccessToken(request: Request): string | Failure {
  const header = request.headers.get("authorization");
  const accessToken = header === null ? undefined : AUTHORIZATION.exec(header.trim())?.[1];
  if (accessToken === undefined) return failure("access_token", MESSAGES.no_access_token);
  return accessToken;
}

/**
 * The expiry of a minted token in whole seconds since the Unix epoch: the
 * time at which the pair expires, or the time after the longest lifetime of
 * a token, whichever comes first.
 */
export function mintedExpiry(pairExpiresAt: number, now: number, maxLifetimeSeconds: number): number {
  return Math.min(pairExpiresAt, now + maxLifetimeSeconds);
}

/**
 * The expiry of a registration token in whole seconds since the Unix epoch:
 * the time at which the pair expires, the time after 60 seconds, or the time
 * after the longest lifetime of a token, whichever comes first.
 */
export function registrationExpiry(pairExpiresAt: number, now: number, maxLifetimeSeconds: number): number {
  return Math.min(pairExpiresAt, now + REGISTRATION_LIFETIME_SECONDS, now + maxLifetimeSeconds);
}

/** The answer to a token pair that `verifyTokenPair` refused. */
function pairRefusal(outcome: Failure | Unknown): Response {
  if (outcome.kind === "unknown") return internal(outcome);
  const reason = outcome.reason;
  if (reason.startsWith("access_token_")) return refused("access_token", outcome);
  if (reason.startsWith("id_token_")) return refused("id_token", outcome);
  switch (reason) {
    case "unbound":
      return refused("unbound", outcome);
    case "binding_key":
      return refused("binding_key", outcome);
    case "pairing":
      return refused("pairing", outcome);
    case "subject":
      return refused("subject", outcome);
    case "unreadable":
      return refused("unavailable", outcome);
    default:
      // A reason that the exchange does not know is refused as well.
      return refused("access_token", outcome);
  }
}

/**
 * The answer to a device or a service that `bindMember` refused.
 *
 * A request without a device asks for the token of a service, so a refusal
 * of the rule of the publish policy is a service that is not permitted. A
 * device that the store does not hold, that belongs to another account or
 * that is a notifier is a device that is not permitted. A store that cannot
 * tell is an internal error.
 */
function memberRefusal(outcome: Failure | Unknown, deviceId: string | null): Response {
  if (outcome.kind === "unknown") return internal(outcome);
  if (outcome.reason === "protocol") return refused("request", requestFailure());
  if (outcome.reason === "forbidden" || outcome.reason === "not_found") {
    return deviceId === null
      ? refused("service", failure("service", MESSAGES.service))
      : refused("device", failure("device", MESSAGES.device));
  }
  return internal(outcome);
}

/** The problem document of a refusal: the status and the title of its kind, and the message of its reason. */
function refused(kind: Refusal, outcome: Failure | Unknown): Response {
  return problem(REFUSALS[kind].status, REFUSALS[kind].title, detail(outcome));
}

/** The answer to a store that cannot tell, and to a token that the gateway cannot sign. */
function internal(outcome: Failure | Unknown): Response {
  return problem(500, "Internal Server Error", detail(outcome));
}

/** The failure of a request that is not an exchange request. */
function requestFailure(): Failure {
  return failure("request", MESSAGES.request);
}

/** The message of an outcome that is not a success. */
function detail(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
