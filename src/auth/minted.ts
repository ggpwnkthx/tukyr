/**
 * The key of the gateway and the connection tokens that it mints.
 *
 * `createGatewayKey` generates an Ed25519 key pair for the gateway. The private
 * key is not extractable and lives only in the memory of the process: nothing
 * writes it to a file, a log or an answer, and a restart of the gateway gives a
 * new key with a new random identifier. The public key is the only key that
 * leaves the module, through the member `publicKey`.
 *
 * `mint` signs a token with that key. The header of the token is
 * `{ typ: "at+jwt", alg: "EdDSA", kid }`, and its claims are the issuer of the
 * key, the audience, the subject, the scope, `iat`, `nbf`, `exp`, a random
 * `jti` and `cnf.jkt`. The `iat` and the `nbf` of a token are the time of the
 * clock, and its `exp` is the `expiresAt` of the claims.
 *
 * A registration token is such a token whose scope is `REGISTRATION_SCOPE`
 * and that names its device in the claim `device_id`: the claim is in the
 * token only if the claims give a `deviceId`. A connection token names no
 * device.
 *
 * Minting refuses an empty subject, audience, scope or `jkt`, a `deviceId`
 * that is empty or holds the character `/`, and an expiry that is not later
 * than the time of the clock, so that the gateway never signs a token that
 * its own check refuses for one of those reasons. The module keeps no token
 * and no claim after it gives its result, and no message of a failure names a
 * claim, a key or a token.
 */

import type { Clock } from "../clock.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";

/** The claims of a connection token that the gateway mints. */
export interface MintedClaims {
  /** The subject of the token: the account of the member. */
  subject: string;
  /** The audience of the token. */
  audience: string;
  /** The scope of the token. */
  scope: string;
  /** The thumbprint of the key of the member, for the `cnf` claim of the token. */
  jkt: string;
  /** The expiry of the token in whole seconds since the Unix epoch. */
  expiresAt: number;
  /** The device that a registration token names. A connection token has no such claim. */
  deviceId?: string;
}

/** The key of the gateway, which signs the connection tokens of the token exchange. */
export interface GatewayKey {
  /** The random identifier of the key, which every token of the key carries in its header. */
  readonly kid: string;
  /** The issuer of every token of the key. */
  readonly issuer: string;
  /** The public key, for a check that verifies a token of the key. */
  readonly publicKey: CryptoKey;
  /** Signs a connection token with the given claims at the time of the clock. */
  mint(claims: MintedClaims, clock: Clock): Promise<Outcome<string>>;
}

/** The type of a connection token in its header. */
const TOKEN_TYPE = "at+jwt";

/**
 * The scope of a registration token, its only scope. It is never the scope of
 * a connection token: `loadConfig` refuses the setting `OIDC_SCOPE` with this
 * value when the configuration lists an issuer of the token exchange.
 */
export const REGISTRATION_SCOPE = "device_registration";

/** The algorithm of the key of the gateway, as the header of a token names it. */
const ALGORITHM = "EdDSA";

/** The algorithm of the key of the gateway, as the Web Crypto API names it. */
const KEY_ALGORITHM = "Ed25519";

/** The number of random bytes of an identifier: the `kid` of the key and the `jti` of a token. */
const IDENTIFIER_BYTES = 16;

const MESSAGES = {
  subject: "The subject of the connection token is empty.",
  audience: "The audience of the connection token is empty.",
  scope: "The scope of the connection token is empty.",
  jkt: "The connection token is not bound to a key.",
  device: "The registration token names no device.",
  expiry: "The connection token has expired.",
  signing: "The connection token cannot be signed.",
} as const;

const encoder = new TextEncoder();

/**
 * Creates the key of the gateway.
 *
 * `issuer` is the issuer of every connection token that the key signs. Each
 * call generates a new key pair and a new random identifier.
 */
export async function createGatewayKey(issuer: string): Promise<GatewayKey> {
  const pair = await crypto.subtle.generateKey(KEY_ALGORITHM, false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the gateway is not a key pair.");
  const kid = identifier();

  return {
    kid,
    issuer,
    publicKey: pair.publicKey,

    async mint(claims: MintedClaims, clock: Clock): Promise<Outcome<string>> {
      const now = clock.now();
      if (typeof claims.subject !== "string" || claims.subject === "") return refused("subject");
      if (typeof claims.audience !== "string" || claims.audience === "") return refused("audience");
      if (typeof claims.scope !== "string" || claims.scope === "") return refused("scope");
      if (typeof claims.jkt !== "string" || claims.jkt === "") return refused("jkt");
      const deviceId = claims.deviceId;
      if (deviceId !== undefined && (typeof deviceId !== "string" || !isDeviceId(deviceId))) return refused("device");
      if (!(claims.expiresAt > now)) return refused("expiry");

      const header = { typ: TOKEN_TYPE, alg: ALGORITHM, kid };
      const payload = {
        iss: issuer,
        aud: claims.audience,
        sub: claims.subject,
        scope: claims.scope,
        iat: now,
        nbf: now,
        exp: claims.expiresAt,
        jti: identifier(),
        cnf: { jkt: claims.jkt },
        ...(claims.deviceId === undefined ? {} : { device_id: claims.deviceId }),
      };
      const signingInput = `${encode(header)}.${encode(payload)}`;
      try {
        const signature = await crypto.subtle.sign(KEY_ALGORITHM, pair.privateKey, encoder.encode(signingInput));
        return success(`${signingInput}.${Buffer.from(signature).toString("base64url")}`);
      } catch {
        return refused("signing");
      }
    },
  };
}

/** Tells whether a text names a device: it is not empty and holds no `/`. */
function isDeviceId(value: string): boolean {
  return value !== "" && !value.includes("/");
}

/** The failure of a reason of `MESSAGES`. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}

/** A random identifier in base64url. */
function identifier(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(IDENTIFIER_BYTES))).toString("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
