/**
 * A token issuer that imitates authentik, for the tests.
 *
 * `createAuthentikIssuer` starts an issuer on the loopback interface whose
 * address has a path and a trailing slash like the address of an authentik
 * provider: `http://127.0.0.1:<port>/application/o/tukyr/`. It answers 404 to
 * the authorization server metadata, it serves its OpenID Connect discovery
 * document at `<issuer>.well-known/openid-configuration` and its public key at
 * `<issuer>jwks/`, and it signs its tokens with RS256.
 *
 * `pair` gives the token pair of one response of the token endpoint for a
 * subject and the public key that the issuer bound to that response:
 *
 * - the access token has the header `{ typ: "JWT", alg: "RS256", kid }` and the
 *   claims `iss`, `sub`, `aud`, `azp`, `scope`, `exp`, `iat`, `auth_time`,
 *   `acr`, `jti` and `uid`,
 * - the ID token has the header `{ typ: "dpop+id_token", alg: "RS256", kid }`,
 *   the same claims without `scope`, and the claim `cnf` with the bound key as
 *   its `jwk`,
 * - the `nonce` is in both tokens of the code grant only, and the `jti` is the
 *   same in both tokens.
 *
 * A test changes the header or the claims of each token separately: a member
 * whose value is `undefined` removes the header or the claim.
 *
 * `createBoundKey` makes a key that an issuer may bind, an EC key of the curve
 * P-256 by default and an RSA key on request, and signs a binding proof with
 * it. The proof names the key in its header and carries the claims `htm`,
 * `htu`, `iat`, `jti`, `ath` and `signature_jkt`. A header that names another
 * algorithm than the algorithm of the key keeps the signature of the key.
 *
 * The key pairs are generated for each issuer and each bound key and never
 * leave the process: the private keys are not extractable, and the fixture
 * holds no key and no address of a real issuer. The fixture signs no token of
 * a real issuer: the `iss` claim is the address of the test issuer, or a name
 * of the reserved domains `example`, `test`, `invalid` and `localhost` that a
 * test names for a token of another issuer.
 */

import { createHash, type webcrypto } from "node:crypto";
import type { Clock } from "../../src/clock.ts";
import { hashToken } from "./member.ts";

/** The grants of authentik whose token response holds an access token and an ID token. */
export type AuthentikGrant = "code" | "refresh" | "device_code";

/** The changes that a test makes to one token of a pair. A member whose value is `undefined` removes the header or the claim. */
export interface TokenChanges {
  header?: Record<string, unknown>;
  claims?: Record<string, unknown>;
}

/** The token pair of one response of the token endpoint. */
export interface AuthentikPair {
  /** The access token of the response, whose `typ` header is `JWT`. */
  accessToken: string;
  /** The ID token of the response, whose `typ` header is `dpop+id_token` and whose `cnf` claim holds the bound key. */
  idToken: string;
}

/** A token issuer that imitates authentik. */
export interface AuthentikIssuer {
  /** The address of the issuer, with its path and its trailing slash. */
  url: string;
  /**
   * Signs the token pair of one response for a subject and the public key that
   * the issuer bound to the response. `boundJwk` becomes the `cnf.jwk` claim
   * of the ID token as it is given.
   */
  pair(
    sub: string,
    boundJwk: unknown,
    grant: AuthentikGrant,
    changes?: { access?: TokenChanges; id?: TokenChanges },
  ): Promise<AuthentikPair>;
  /** Stops the issuer. */
  close(): Promise<void>;
}

/** The settings of an issuer that a test may change. */
export interface AuthentikOptions {
  /** The audience of the tokens and their `azp` claim: `tukyr` by default. */
  audience?: string;
  /** The `scope` claim of the access token: `openid profile tukyr` by default. */
  scope?: string;
}

/** The request that a binding proof is for. */
export interface BindingTarget {
  /** The method of the request. */
  method: string;
  /** The URL of the request. Its query is not part of the `htu` claim. */
  url: string;
  /** The access token of the request, whose hash is the `ath` claim. */
  token: string;
  /** The thumbprint of the Ed25519 signature key of the member: the `signature_jkt` claim. */
  signatureJkt: string;
}

/** The kind of key that an issuer binds. */
export interface BoundKeyOptions {
  /** The type of the key: `EC` by default. */
  kty?: "EC" | "RSA";
  /** The curve of an EC key: `P-256` by default. */
  crv?: "P-256" | "P-384" | "P-521";
  /** The number of bits of the modulus of an RSA key: 2048 by default. */
  modulusLength?: number;
  /**
   * The algorithm that the key signs with: the algorithm of its curve for an
   * EC key, and `RS256` for an RSA key by default. An RSA key signs with its
   * algorithm only: the Web Crypto API binds a key to the family of its
   * algorithm, `RSASSA-PKCS1-v1_5` or `RSA-PSS`, and to its hash.
   */
  algorithm?: string;
}

/** A key that an issuer binds to a token pair, and the binding proofs that it signs. */
export interface BoundKey {
  /** The canonical public key: the required members of RFC 7638 and no other member. */
  jwk: Record<string, string>;
  /** The thumbprint of RFC 7638 of the public key. */
  thumbprint: string;
  /** The algorithm that the header of a proof names by default. */
  algorithm: string;
  /**
   * Signs a proof with the key. The header is the default header with the
   * given changes. The signature uses the algorithm of the header when that
   * algorithm fits the key, and the default algorithm of the key otherwise.
   */
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
  /** Signs a valid binding proof for a request, with the given changes to its header and its claims. */
  proof(
    target: BindingTarget,
    clock: Clock,
    changes?: { header?: Record<string, unknown>; claims?: Record<string, unknown> },
  ): Promise<string>;
}

/** The identifier of the key of an issuer that imitates authentik. */
const KEY_ID = "authentik-key-1";

/** The path of the issuer, with its trailing slash. */
const ISSUER_PATH = "/application/o/tukyr/";

/** The lifetime of a token: five minutes, a choice of this fixture. The default validity of an access token of authentik 2026.11.1 is one hour. */
const LIFETIME_SECONDS = 300;

/** The authentication context of the ID token of authentik. */
const ACR = "goauthentik.io/providers/oauth2/default";

/** The type of the access token of authentik in its header. */
const ACCESS_TOKEN_TYPE = "JWT";

/** The type of the ID token of authentik in its header. */
const ID_TOKEN_TYPE = "dpop+id_token";

/** The hosts of the reserved domains of RFC 2606 and RFC 6761, which name no real issuer. */
const RESERVED_HOSTS = ["example", "test", "invalid", "localhost"];

/** The parameters of a signature algorithm of the Web Crypto API. */
interface SignatureParameters {
  /** The name of the algorithm: `ECDSA`, `RSASSA-PKCS1-v1_5` or `RSA-PSS`. */
  name: string;
  /** The name of the hash of the algorithm. */
  hash: string;
  /** The length of the salt of `RSA-PSS`. */
  saltLength?: number;
}

/** The parameters of the signature algorithms that a proof may name, with the type of key that each one fits. */
const SIGNATURES: Record<string, { kty: "EC" | "RSA"; crv: string | null; parameters: SignatureParameters }> = {
  ES256: { kty: "EC", crv: "P-256", parameters: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { kty: "EC", crv: "P-384", parameters: { name: "ECDSA", hash: "SHA-384" } },
  ES512: { kty: "EC", crv: "P-521", parameters: { name: "ECDSA", hash: "SHA-512" } },
  RS256: { kty: "RSA", crv: null, parameters: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } },
  RS384: { kty: "RSA", crv: null, parameters: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" } },
  RS512: { kty: "RSA", crv: null, parameters: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" } },
  PS256: { kty: "RSA", crv: null, parameters: { name: "RSA-PSS", hash: "SHA-256", saltLength: 32 } },
  PS384: { kty: "RSA", crv: null, parameters: { name: "RSA-PSS", hash: "SHA-384", saltLength: 48 } },
  PS512: { kty: "RSA", crv: null, parameters: { name: "RSA-PSS", hash: "SHA-512", saltLength: 64 } },
};

/** The algorithm of an EC key by its curve. */
const EC_ALGORITHMS: Record<string, string> = { "P-256": "ES256", "P-384": "ES384", "P-521": "ES512" };

/**
 * Starts a token issuer that imitates authentik and whose tokens are valid at
 * the time of the clock.
 */
export async function createAuthentikIssuer(clock: Clock, options: AuthentikOptions = {}): Promise<AuthentikIssuer> {
  const audience = options.audience ?? "tukyr";
  const scope = options.scope ?? "openid profile tukyr";
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk: webcrypto.JsonWebKey & { kid: string } = { ...exported, kid: KEY_ID, alg: "RS256", use: "sig" };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request: Request): Response {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) return new Response(null, { status: 404 });
      if (url.pathname === `${ISSUER_PATH}.well-known/openid-configuration`) {
        return Response.json({ issuer: url.origin + ISSUER_PATH, jwks_uri: `${url.origin}${ISSUER_PATH}jwks/` });
      }
      if (url.pathname === `${ISSUER_PATH}jwks/`) return Response.json({ keys: [jwk] });
      return new Response(null, { status: 404 });
    },
  });
  const url = `${server.url.origin}${ISSUER_PATH}`;

  /** Signs a token with the given header and claims. */
  async function sign(header: Record<string, unknown>, claims: Record<string, unknown>): Promise<string> {
    const issuer = claims.iss;
    if (!isTestIssuerName(issuer, url)) {
      throw new Error(
        `A test issuer signs no token of a real issuer: the issuer ${String(issuer)} is neither ${url} nor a name of the reserved domains ${RESERVED_HOSTS.join(", ")}.`,
      );
    }
    const signingInput = `${encode(header)}.${encode(claims)}`;
    const signature = await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      pair.privateKey,
      new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${base64url(signature)}`;
  }

  /**
   * The claims of one token of a pair: the claims of authentik, in the order
   * of its tokens, with the changes of the test.
   */
  function claimsOf(claims: Record<string, unknown>, changes: Record<string, unknown> | undefined): Record<string, unknown> {
    const issuedAt = changes?.iat ?? clock.now();
    return {
      iss: claims.iss,
      sub: claims.sub,
      aud: claims.aud,
      azp: claims.azp,
      ...(claims.scope === undefined ? {} : { scope: claims.scope }),
      exp: changes?.exp ?? Number(issuedAt) + LIFETIME_SECONDS,
      iat: issuedAt,
      auth_time: claims.auth_time,
      acr: claims.acr,
      jti: claims.jti,
      uid: claims.uid,
      ...(claims.nonce === undefined ? {} : { nonce: claims.nonce }),
      ...(claims.cnf === undefined ? {} : { cnf: claims.cnf }),
      ...changes,
    };
  }

  return {
    url,

    async pair(
      sub: string,
      boundJwk: unknown,
      grant: AuthentikGrant,
      changes: { access?: TokenChanges; id?: TokenChanges } = {},
    ): Promise<AuthentikPair> {
      const issuedAt = clock.now();
      const jti = crypto.randomUUID();
      const uid = createHash("sha256").update(sub).digest("base64url");
      // The nonce is in both tokens of the code grant only.
      const nonce = grant === "code" ? { nonce: crypto.randomUUID() } : {};
      const common = {
        iss: url,
        sub,
        aud: audience,
        azp: audience,
        iat: issuedAt,
        auth_time: issuedAt,
        acr: ACR,
        jti,
        uid,
        ...nonce,
      };
      const accessClaims = claimsOf({ ...common, scope }, changes.access?.claims);
      const idClaims = claimsOf({ ...common, cnf: { jwk: boundJwk } }, changes.id?.claims);
      const accessToken = await sign(
        { typ: ACCESS_TOKEN_TYPE, alg: "RS256", kid: KEY_ID, ...changes.access?.header },
        accessClaims,
      );
      const idToken = await sign(
        { typ: ID_TOKEN_TYPE, alg: "RS256", kid: KEY_ID, ...changes.id?.header },
        idClaims,
      );
      return { accessToken, idToken };
    },

    async close(): Promise<void> {
      await server.stop(true);
    },
  };
}

/** Generates a key that an issuer may bind to a token pair. */
export async function createBoundKey(options: BoundKeyOptions = {}): Promise<BoundKey> {
  const kty = options.kty ?? "EC";
  const crv = options.crv ?? "P-256";
  const algorithm = options.algorithm ?? (kty === "RSA" ? "RS256" : (EC_ALGORITHMS[crv] ?? "ES256"));
  const own = SIGNATURES[algorithm];
  if (own === undefined || own.kty !== kty || (kty === "EC" && own.crv !== crv)) {
    throw new Error("The algorithm of the key of the test does not fit the key.");
  }
  const pair =
    kty === "RSA"
      ? await crypto.subtle.generateKey(
          {
            name: own.parameters.name,
            modulusLength: options.modulusLength ?? 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: own.parameters.hash,
          },
          false,
          ["sign", "verify"],
        )
      : await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: crv }, false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");

  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  // The canonical public key: the required members of RFC 7638 in lexicographic order.
  const jwk: Record<string, string> =
    kty === "RSA"
      ? { e: exported.e ?? "", kty: "RSA", n: exported.n ?? "" }
      : { crv, kty: "EC", x: exported.x ?? "", y: exported.y ?? "" };
  const thumbprint = createHash("sha256").update(JSON.stringify(jwk)).digest("base64url");

  const sign = async (claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> => {
    const full = { typ: "dpop+jwt", alg: algorithm, jwk, ...header };
    // A header that names an algorithm of another kind of key keeps the signature of the key itself.
    const named = typeof full.alg === "string" ? SIGNATURES[full.alg] : undefined;
    const same = named !== undefined && named.parameters.name === own.parameters.name && named.parameters.hash === own.parameters.hash;
    const parameters = same ? named.parameters : own.parameters;
    const signingInput = `${encode(full)}.${encode(claims)}`;
    const signature = await crypto.subtle.sign(parameters, pair.privateKey, new TextEncoder().encode(signingInput));
    return `${signingInput}.${base64url(signature)}`;
  };

  return {
    jwk,
    thumbprint,
    algorithm,
    sign,

    async proof(
      target: BindingTarget,
      clock: Clock,
      changes: { header?: Record<string, unknown>; claims?: Record<string, unknown> } = {},
    ): Promise<string> {
      const url = new URL(target.url);
      return sign(
        {
          htm: target.method,
          htu: `${url.origin}${url.pathname}`,
          iat: clock.now(),
          jti: crypto.randomUUID(),
          ath: await hashToken(target.token),
          signature_jkt: target.signatureJkt,
          ...changes.claims,
        },
        changes.header,
      );
    },
  };
}

/** The base64url of bytes. */
function base64url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * Tells whether an issuer identifier names no real issuer.
 *
 * The identifier is an `http` or `https` address of the test issuer itself or
 * of a host of a reserved domain.
 */
function isTestIssuerName(issuer: unknown, own: string): boolean {
  if (typeof issuer !== "string" || issuer === "") return false;
  if (issuer === own) return true;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return RESERVED_HOSTS.some((reserved) => host === reserved || host.endsWith(`.${reserved}`));
}
