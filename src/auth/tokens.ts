/**
 * The check of the connection token of a request.
 *
 * A connection token is a JSON Web Token with the type `at+jwt` (RFC 9068).
 * `verifyToken` checks every claim of the token in this order:
 *
 * 1. the gateway has a configured token issuer,
 * 2. the token has three base64url parts, and its header is a JSON object,
 * 3. the type of the header is `at+jwt`,
 * 4. the algorithm of the header is permitted for the key that the `kid` names,
 * 5. the signature is valid for that key,
 * 6. the payload is a JSON object with a subject and whole seconds for `iat` and `exp`,
 * 7. the issuer and the audience are the expected ones,
 * 8. the scope contains the configured scope,
 * 9. the lifetime `exp` minus `iat` is not longer than `TOKEN_MAX_LIFETIME_SECONDS`,
 * 10. the time of the clock is not before `nbf` (or `iat`, if the token has no `nbf`) and before `exp`,
 * 11. the `cnf` claim holds a `jkt`.
 *
 * A token has two possible key sources. A token whose `kid` is the identifier
 * of the key of the gateway, the member `own` of `IssuerKeys`, is checked with
 * that key alone: its algorithm must be `EdDSA`, whatever `OIDC_ALGORITHMS`
 * permits, and its issuer must be the issuer of that key. Every other token is
 * checked with the keys of the token issuer, with the algorithms of
 * `OIDC_ALGORITHMS` and with the configured issuer. The two sources stay
 * apart: a token of the issuer that claims the issuer of the gateway key is
 * refused because the key of the gateway did not sign it, and a token of the
 * gateway key that claims the configured issuer is refused because it does not
 * name the issuer of that key. A gateway without a token issuer refuses every
 * token, whatever its content.
 *
 * `readSignedToken` holds the steps 2 to 10 for a signed token of any type. It
 * takes the type, the algorithms, the issuer, the audience, the scope and the
 * maximum lifetime from its rules, and it reads no `cnf` claim. `verifyToken`
 * uses it for both key sources, and the token exchange uses it to read the
 * tokens of an issuer.
 *
 * The payload is read only after the signature is checked, so that no claim of
 * an unsigned token is interpreted. The check keeps no token, no claim and no
 * key after it gives its result: it writes nothing to a log and holds no state.
 *
 * A token whose issuer keys cannot be read gives the failure of that read.
 * A `kid` that the issuer does not know gives the failure `signature`.
 *
 * `requestToken` and `tokenHeader` are the two reads that a check beside
 * `verifyToken` needs: the token of the `Authorization` header of a request,
 * and the header of a token, whose `kid` is read before the signature of the
 * token is checked. The check of the registration token
 * (`src/auth/registration.ts`) uses them with `readSignedToken`.
 */

import type { webcrypto } from "node:crypto";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { IssuerKeys } from "./issuer.ts";

/** The claims of a connection token that the gateway keeps. */
export interface TokenClaims {
  subject: string;
  audience: string;
  scopes: string[];
  expiresAt: number;
  notBefore: number;
  /** The thumbprint of the key of the member, from the `cnf` claim. */
  jkt: string;
}

/** A function that checks the connection token of a request. */
export type TokenCheck = (request: Request) => Promise<Outcome<TokenClaims>>;

/** The type of a connection token in its header. */
export const TOKEN_TYPE = "at+jwt";

/** The algorithm of the key of the gateway, the only algorithm of a token that this key signed. */
export const GATEWAY_ALGORITHM = "EdDSA";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The `Authorization` header of a request: a scheme and a token, or the token alone. */
const AUTHORIZATION = /^(?:(?:Bearer|DPoP)[ \t]+)?([^\s]+)$/i;

const MESSAGES = {
  malformed: "The connection token is not a JSON Web Token.",
  type: "The type of the connection token is not valid.",
  algorithm: "The algorithm of the connection token is not permitted.",
  signature: "The signature of the connection token is not valid.",
  issuer: "The issuer of the connection token is not the configured issuer.",
  audience: "The audience of the connection token is not the configured audience.",
  scope: "The scope of the connection token does not contain the configured scope.",
  lifetime: "The lifetime of the connection token is longer than the configured maximum.",
  not_yet_valid: "The connection token is not yet valid.",
  expired: "The connection token has expired.",
  unbound: "The connection token is not bound to a key.",
  no_issuer: "The gateway has no token issuer.",
  missing: "The request has no connection token.",
} as const;

/** The parameters of the signature algorithms of the JSON Web Signature registry. */
const ALGORITHMS = new Map<string, webcrypto.Algorithm | webcrypto.RsaPssParams | webcrypto.EcdsaParams>([
  ["ES256", { name: "ECDSA", hash: "SHA-256" }],
  ["ES384", { name: "ECDSA", hash: "SHA-384" }],
  ["ES512", { name: "ECDSA", hash: "SHA-512" }],
  ["PS256", { name: "RSA-PSS", hash: "SHA-256", saltLength: 32 }],
  ["PS384", { name: "RSA-PSS", hash: "SHA-384", saltLength: 48 }],
  ["PS512", { name: "RSA-PSS", hash: "SHA-512", saltLength: 64 }],
  ["RS256", { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }],
  ["RS384", { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }],
  ["RS512", { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }],
  ["EdDSA", { name: "Ed25519" }],
]);

const decoder = new TextDecoder("utf-8", { fatal: true });

/** The rules of a signed token that `readSignedToken` checks. */
export interface SignedTokenRules {
  /** The types that the header of the token may have. */
  types: readonly string[];
  /** The signature algorithms that the header of the token may have. */
  algorithms: readonly string[];
  /** The issuer that the token must name. */
  issuer: string;
  /** The audience that the token must have. */
  audience: string;
  /** The scope that the token must contain, or `null` if the token needs no scope. */
  scope: string | null;
  /** The longest lifetime `exp` minus `iat` that the token may have. */
  maxLifetimeSeconds: number;
}

/** A signed token that `readSignedToken` checked. */
export interface SignedToken {
  /** The header of the token. */
  header: Record<string, unknown>;
  /** The payload of the token. */
  payload: Record<string, unknown>;
  /** The subject of the token. */
  subject: string;
  /** The audiences of the token. */
  audiences: string[];
  /** The scopes of the token: the words of its `scope` claim, or an empty list if it has none. */
  scopes: string[];
  /** The `iat` of the token in whole seconds since the Unix epoch. */
  issuedAt: number;
  /** The `exp` of the token in whole seconds since the Unix epoch. */
  expiresAt: number;
  /** The `nbf` of the token, or its `iat` if it has no `nbf`. */
  notBefore: number;
}

/**
 * Checks a signed token against its rules and gives its header, its payload and its claims.
 *
 * The checks are the steps 2 to 10 of `verifyToken`, in that order and with
 * the same reasons: the form of the token, the type of its header, the
 * algorithm of its header, the signature, the form of its payload, the issuer,
 * the audience, the scope, the lifetime and the time of the clock. The claim
 * `cnf` is not read.
 *
 * `keysOf` gives the keys of a key identifier. The token must be signed by one
 * of the keys of its `kid`; a `kid` without a key gives the failure
 * `signature`, and a failure of `keysOf` is the result of the read.
 *
 * A rule `scope` of `null` skips the check of the scope alone: a token whose
 * `scope` claim is absent or is not a scope gives an empty list of scopes.
 */
export async function readSignedToken(
  token: string,
  rules: SignedTokenRules,
  keysOf: (kid: string) => Promise<Outcome<CryptoKey[]>>,
  clock: Clock,
): Promise<Outcome<SignedToken>> {
  const parts = token.split(".");
  if (parts.length !== 3) return refused("malformed");
  const headerPart = parts[0];
  const payloadPart = parts[1];
  const signaturePart = parts[2];
  if (headerPart === undefined || payloadPart === undefined || signaturePart === undefined) {
    return refused("malformed");
  }

  const header = decodePart(headerPart);
  if (header === null) return refused("malformed");
  // An extension of the header that the gateway must understand is not supported.
  if (header.crit !== undefined) return refused("malformed");
  if (typeof header.typ !== "string" || !rules.types.includes(header.typ)) return refused("type");

  const alg = typeof header.alg === "string" ? header.alg : "";
  const algorithm = ALGORITHMS.get(alg);
  if (algorithm === undefined || !rules.algorithms.includes(alg)) return refused("algorithm");

  const signature = decodeBytes(signaturePart);
  if (signature === null) return refused("malformed");

  const kid = header.kid;
  if (typeof kid !== "string" || kid === "") return refused("signature");
  const found = await keysOf(kid);
  if (!found.ok) return found;

  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  let verified = false;
  for (const key of found.value) {
    try {
      if (await crypto.subtle.verify(algorithm, key, signature, signed)) {
        verified = true;
        break;
      }
    } catch {
      // The key is not a key of the algorithm of the token.
    }
  }
  if (!verified) return refused("signature");

  // The payload is read only now, after the signature is checked.
  const payload = decodePart(payloadPart);
  if (payload === null) return refused("malformed");

  const subject = payload.sub;
  const issuedAt = payload.iat;
  const expiresAt = payload.exp;
  if (typeof subject !== "string" || subject === "") return refused("malformed");
  if (!isWholeSeconds(issuedAt) || !isWholeSeconds(expiresAt)) return refused("malformed");
  const notBeforeClaim = payload.nbf;
  if (notBeforeClaim !== undefined && !isWholeSeconds(notBeforeClaim)) return refused("malformed");

  if (payload.iss !== rules.issuer) return refused("issuer");

  const audiences = stringList(payload.aud);
  if (audiences === null || !audiences.includes(rules.audience)) return refused("audience");

  const scopes = scopeList(payload.scope);
  if (rules.scope !== null && (scopes === null || !scopes.includes(rules.scope))) return refused("scope");

  if (expiresAt - issuedAt > rules.maxLifetimeSeconds) return refused("lifetime");

  const now = clock.now();
  const notBefore = notBeforeClaim ?? issuedAt;
  if (now < notBefore) return refused("not_yet_valid");
  if (now >= expiresAt) return refused("expired");

  return success({
    header,
    payload,
    subject,
    audiences,
    scopes: scopes ?? [],
    issuedAt,
    expiresAt,
    notBefore,
  });
}

/**
 * Checks a connection token and gives its claims.
 *
 * The token is read with `readSignedToken`, by the key of the gateway if the
 * `kid` of its header is the identifier of that key and by the keys of the
 * token issuer otherwise. Then the `cnf` claim of the token must hold a `jkt`.
 *
 * The result is a failure with one of the reasons of `MESSAGES`, or the
 * failure of the issuer keys if their metadata cannot be read.
 */
export async function verifyToken(
  token: string,
  config: Config,
  keys: IssuerKeys,
  clock: Clock,
): Promise<Outcome<TokenClaims>> {
  // A gateway without a token issuer refuses every token, whatever its content.
  if (config.oidcIssuer === "") return refused("no_issuer");

  const own = keys.own;
  let rules: SignedTokenRules;
  let keysOf: (kid: string) => Promise<Outcome<CryptoKey[]>>;
  if (own !== undefined && tokenHeader(token)?.kid === own.kid) {
    rules = {
      types: [TOKEN_TYPE],
      algorithms: [GATEWAY_ALGORITHM],
      issuer: own.issuer,
      audience: config.oidcAudience,
      scope: config.oidcScope,
      maxLifetimeSeconds: config.tokenMaxLifetimeSeconds,
    };
    keysOf = async (): Promise<Outcome<CryptoKey[]>> => success([own.publicKey]);
  } else {
    rules = {
      types: [TOKEN_TYPE],
      algorithms: config.oidcAlgorithms,
      issuer: config.oidcIssuer,
      audience: config.oidcAudience,
      scope: config.oidcScope,
      maxLifetimeSeconds: config.tokenMaxLifetimeSeconds,
    };
    keysOf = (kid: string): Promise<Outcome<CryptoKey[]>> => keys.keys(kid);
  }

  const read = await readSignedToken(token, rules, keysOf, clock);
  if (!read.ok) return read;

  const { payload, subject, audiences, scopes, expiresAt, notBefore } = read.value;
  const confirmation = payload.cnf;
  const jkt = isRecord(confirmation) ? confirmation.jkt : undefined;
  if (typeof jkt !== "string" || jkt === "") return refused("unbound");

  return success({
    subject,
    audience: audiences.find((entry) => entry === config.oidcAudience) ?? audiences[0] ?? "",
    scopes,
    expiresAt,
    notBefore,
    jkt,
  });
}

/**
 * Creates the check of the connection token of a request.
 *
 * The check reads the token of the request with `requestToken`. A request
 * without the header, or with a header of another scheme, gives the failure
 * `missing`.
 */
export function createTokenCheck(config: Config, keys: IssuerKeys, clock: Clock): TokenCheck {
  return async (request: Request): Promise<Outcome<TokenClaims>> => {
    const token = requestToken(request);
    if (token === null) return refused("missing");
    return verifyToken(token, config, keys, clock);
  };
}

/**
 * The connection token of the `Authorization` header of a request, or `null`.
 *
 * The header holds the token after the scheme `Bearer` or `DPoP`, or the token
 * alone. A request without the header, or with a header of another scheme,
 * has no connection token.
 */
export function requestToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  return header === null ? null : AUTHORIZATION.exec(header.trim())?.[1] ?? null;
}

/**
 * The header of a token, or `null` if the token has no header that is a JSON
 * object. The header is not authenticated, so only the `kid` is read from it.
 */
export function tokenHeader(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  const headerPart = parts.length === 3 ? parts[0] : undefined;
  return headerPart === undefined ? null : decodePart(headerPart);
}

/** The failure of a reason of `MESSAGES`. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}

/** The bytes of a base64url part, or `null` if the part is not base64url in its canonical form. */
function decodeBytes(part: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(part)) return null;
  const decoded = Buffer.from(part, "base64url");
  return decoded.toString("base64url") === part ? new Uint8Array(decoded) : null;
}

/** The JSON object of a base64url part, or `null` if the part is not base64url, not UTF-8 or not such an object. */
function decodePart(part: string): Record<string, unknown> | null {
  const bytes = decodeBytes(part);
  if (bytes === null) return null;
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(value) ? value : null;
}

/** The non-empty strings of a claim that is a string or a list of strings, or `null` for another type. */
function stringList(value: unknown): string[] | null {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (!Array.isArray(value)) return null;
  const entries: unknown[] = value;
  if (!entries.every((entry: unknown) => typeof entry === "string")) return null;
  return entries.filter((entry): entry is string => entry !== "");
}

/** The scopes of a `scope` claim: the words of a string, or the non-empty strings of a list. */
function scopeList(value: unknown): string[] | null {
  if (typeof value === "string") return value.split(/\s+/).filter((entry) => entry !== "");
  return stringList(value);
}

function isWholeSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
