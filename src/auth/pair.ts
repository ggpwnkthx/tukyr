/**
 * The check of the token pair of an issuer of the token exchange.
 *
 * The token exchange takes the two tokens of one response of the token
 * endpoint of an issuer: an access token, and an ID token whose `cnf` claim
 * holds the key that the issuer bound to the response. `verifyTokenPair`
 * checks the pair in this order and refuses it at the first failure:
 *
 * 1. the access token. Its `iss` claim is read before the signature is
 *    checked, and it selects one entry of `issuers` with the keys of that
 *    entry. An issuer that is not an entry is refused here, so that no key of
 *    that issuer is asked for. Then `readSignedToken` checks everything of the
 *    token against the entry: the types of access token of the entry, the
 *    configured algorithms, the issuer and the audience of the entry, the
 *    configured scope and the configured longest lifetime,
 * 2. the ID token, against the same entry and with the same keys, with the
 *    type `dpop+id_token` and without a scope,
 * 3. the `cnf` claim of the ID token, which holds a `jwk`, a `jkt`, or both
 *    for the same key,
 * 4. the `jti` of both tokens, which is the same non-empty string,
 * 5. the `sub` of both tokens, which is the same.
 *
 * The `expiresAt` of the pair is the `exp` of the token that expires first,
 * and its `nonce` is the `nonce` claim of the ID token if that claim is a
 * string.
 *
 * The result is a failure whose reason is `access_token_<reason>` or
 * `id_token_<reason>` for a reason of `readSignedToken`, except the keys of
 * the issuer that cannot be read, which stays `unreadable`. The other reasons
 * are `unbound` for an ID token without a usable `cnf`, `binding_key` for a
 * key that the gateway does not accept, `pairing` for a `jti` that is absent
 * or different, and `subject` for a `sub` that differs. No message names a
 * value of a token.
 *
 * The check keeps no token, no claim and no key after it gives its result: it
 * writes nothing to a log and holds no state.
 */

import type { Clock } from "../clock.ts";
import type { Config, ExchangeIssuer } from "../config.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import { isJwkThumbprint, jwkThumbprint } from "./binding.ts";
import { decodePart } from "./dpop.ts";
import type { IssuerKeys } from "./issuer.ts";
import { readSignedToken } from "./tokens.ts";

/** One issuer of the token exchange with the keys of its metadata. */
export interface ExchangeIssuerKeys {
  /** The issuer, the audience and the types of access token of the issuer. */
  entry: ExchangeIssuer;
  /** The public keys of the issuer. */
  keys: IssuerKeys;
}

/** The token pair that `verifyTokenPair` checked. */
export interface TokenPair {
  /** The account of the pair: the subject of both tokens. */
  account: string;
  /** The issuer of the pair. */
  issuer: string;
  /** The thumbprint of the key that the issuer bound to the pair. */
  boundJkt: string;
  /** The time at which the first of the two tokens expires, in whole seconds since the Unix epoch. */
  expiresAt: number;
  /** The `nonce` claim of the ID token, or `null` if the ID token has no such claim. */
  nonce: string | null;
}

/** The type of the ID token of a pair in its header. */
const ID_TOKEN_TYPE = "dpop+id_token";

/** The reasons of `readSignedToken` that a token of a pair gives. */
const TOKEN_REASONS = [
  "malformed",
  "type",
  "algorithm",
  "signature",
  "issuer",
  "audience",
  "scope",
  "lifetime",
  "not_yet_valid",
  "expired",
] as const;

type TokenReason = (typeof TOKEN_REASONS)[number];

/** The two tokens of a pair. */
type TokenKind = "access_token" | "id_token";

const MESSAGES: Record<TokenKind, Record<TokenReason, string>> = {
  access_token: {
    malformed: "The access token is not a JSON Web Token.",
    type: "The type of the access token is not permitted for its issuer.",
    algorithm: "The algorithm of the access token is not permitted.",
    signature: "The signature of the access token is not valid.",
    issuer: "The issuer of the access token is not an issuer of the exchange.",
    audience: "The audience of the access token is not the audience of its issuer.",
    scope: "The scope of the access token does not contain the scope of the gateway.",
    lifetime: "The lifetime of the access token is longer than the configured maximum.",
    not_yet_valid: "The access token is not yet valid.",
    expired: "The access token has expired.",
  },
  id_token: {
    malformed: "The ID token is not a JSON Web Token.",
    type: "The type of the ID token is not valid.",
    algorithm: "The algorithm of the ID token is not permitted.",
    signature: "The signature of the ID token is not valid.",
    issuer: "The issuer of the ID token is not the issuer of the access token.",
    audience: "The audience of the ID token is not the audience of its issuer.",
    scope: "The scope of the ID token is not valid.",
    lifetime: "The lifetime of the ID token is longer than the configured maximum.",
    not_yet_valid: "The ID token is not yet valid.",
    expired: "The ID token has expired.",
  },
};

const OTHER_MESSAGES = {
  unbound: "The ID token is not bound to a key.",
  binding_key: "The key of the ID token is not a key that the gateway accepts.",
  pairing: "The access token and the ID token are not a pair.",
  subject: "The subject of the access token and the subject of the ID token differ.",
} as const;

/**
 * Checks the token pair of an issuer of the token exchange and gives the pair.
 *
 * `issuers` holds the issuers that the exchange accepts with their keys. The
 * check asks for the keys of the entry that the access token names and for no
 * key of another entry.
 */
export async function verifyTokenPair(
  accessToken: string,
  idToken: string,
  issuers: readonly ExchangeIssuerKeys[],
  config: Config,
  clock: Clock,
): Promise<Outcome<TokenPair>> {
  // The issuer of the access token is read before the signature is checked,
  // and it selects the entry and the keys. It decides nothing else: the token
  // is checked against the entry, whatever it claims.
  const issuer = unverifiedIssuer(accessToken);
  if (issuer === null) return tokenFailure("access_token", "malformed");
  const selected = issuers.find((candidate) => candidate.entry.issuer === issuer);
  if (selected === undefined) return tokenFailure("access_token", "issuer");
  const { entry, keys } = selected;
  const keysOf = (kid: string): Promise<Outcome<CryptoKey[]>> => keys.keys(kid);

  const access = await readSignedToken(
    accessToken,
    {
      types: entry.tokenTypes,
      algorithms: config.oidcAlgorithms,
      issuer: entry.issuer,
      audience: entry.audience,
      scope: config.oidcScope,
      maxLifetimeSeconds: config.tokenMaxLifetimeSeconds,
    },
    keysOf,
    clock,
  );
  if (!access.ok) return readFailure("access_token", access);

  // The ID token is checked against the entry of the access token, whatever
  // issuer the ID token names.
  const id = await readSignedToken(
    idToken,
    {
      types: [ID_TOKEN_TYPE],
      algorithms: config.oidcAlgorithms,
      issuer: entry.issuer,
      audience: entry.audience,
      scope: null,
      maxLifetimeSeconds: config.tokenMaxLifetimeSeconds,
    },
    keysOf,
    clock,
  );
  if (!id.ok) return readFailure("id_token", id);

  const bound = await boundThumbprint(id.value.payload.cnf);
  if (!bound.ok) return bound;

  const accessJti = access.value.payload.jti;
  const idJti = id.value.payload.jti;
  if (typeof accessJti !== "string" || accessJti === "" || accessJti !== idJti) {
    return otherFailure("pairing");
  }
  if (access.value.subject !== id.value.subject) return otherFailure("subject");

  const nonce = id.value.payload.nonce;
  return success({
    account: access.value.subject,
    issuer: entry.issuer,
    boundJkt: bound.value,
    expiresAt: Math.min(access.value.expiresAt, id.value.expiresAt),
    nonce: typeof nonce === "string" ? nonce : null,
  });
}

/**
 * The failure of the read of one token of a pair.
 *
 * The keys of the issuer that cannot be read give the failure of that read,
 * which stays `unreadable`. Every other failure of `readSignedToken` gives
 * its reason behind the name of the token.
 */
function readFailure(kind: TokenKind, read: Failure | Unknown): Failure | Unknown {
  if (read.kind !== "failure" || read.reason === "unreadable" || !isTokenReason(read.reason)) return read;
  return tokenFailure(kind, read.reason);
}

/** The failure of one token of a pair for a reason of `readSignedToken`. */
function tokenFailure(kind: TokenKind, reason: TokenReason): Failure {
  return failure(`${kind}_${reason}`, MESSAGES[kind][reason]);
}

/** The failure of a reason that is not a reason of a token. */
function otherFailure(reason: keyof typeof OTHER_MESSAGES): Failure {
  return failure(reason, OTHER_MESSAGES[reason]);
}

function isTokenReason(reason: string): reason is TokenReason {
  return (TOKEN_REASONS as readonly string[]).includes(reason);
}

/**
 * The thumbprint of the key that the ID token is bound to.
 *
 * The `cnf` claim holds a `jwk`, a `jkt`, or both. A member that is present
 * must be a key that the gateway accepts, and both members must be the same
 * key. A `cnf` claim that holds neither member is `unbound`.
 */
async function boundThumbprint(confirmation: unknown): Promise<Outcome<string>> {
  if (!isRecord(confirmation)) return otherFailure("unbound");
  const jwk = confirmation.jwk;
  const jkt = confirmation.jkt;
  if (jwk === undefined && jkt === undefined) return otherFailure("unbound");

  if (jwk === undefined) return isJwkThumbprint(jkt) ? success(jkt) : otherFailure("binding_key");
  const computed = await jwkThumbprint(jwk);
  if (!computed.ok) return otherFailure("binding_key");
  if (jkt !== undefined && jkt !== computed.value) return otherFailure("binding_key");
  return computed;
}

/**
 * The `iss` claim of a token, read before the signature of the token is
 * checked, or `null` if the token is not a JSON Web Token whose header and
 * payload are JSON objects and whose `iss` claim is a string.
 *
 * A caller reads the claim to choose the issuer whose keys it asks for. The
 * claim decides nothing else, because it is not authenticated.
 */
export function unverifiedIssuer(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const headerPart = parts[0];
  const payloadPart = parts[1];
  if (headerPart === undefined || payloadPart === undefined) return null;
  if (decodePart(headerPart) === null) return null;
  const payload = decodePart(payloadPart);
  if (payload === null) return null;
  const issuer = payload.iss;
  return typeof issuer === "string" ? issuer : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
