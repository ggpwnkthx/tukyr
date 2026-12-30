/**
 * A token issuer for the tests.
 *
 * `createTestIssuer` starts an issuer on the loopback interface that serves
 * its authorization server metadata, its OpenID Connect discovery document and
 * its public key, and it signs connection tokens with the key of that issuer.
 *
 * The key pair is generated for each issuer and never leaves the process: the
 * private key is not extractable, and the fixture holds no key and no address
 * of a real issuer. The fixture signs no token of a real issuer: the `iss`
 * claim is the address of the test issuer, or a name of the reserved domains
 * `example`, `test`, `invalid` and `localhost` that a test names for a token
 * of another issuer.
 *
 * The header of a token is always `{ typ: "at+jwt", alg: "ES256", kid }`. A
 * test that needs another header changes the header of a signed token.
 */

import type { webcrypto } from "node:crypto";
import type { Clock } from "../../src/clock.ts";

/** A token issuer of the tests. */
export interface TestIssuer {
  /** The address of the issuer, without a trailing slash. */
  url: string;
  /** Signs a connection token with the claims of the argument and the defaults of the issuer. */
  token(claims: Record<string, unknown>): Promise<string>;
  /** Stops the issuer. */
  close(): Promise<void>;
}

/** The identifier of the key of a test issuer. */
const KEY_ID = "test-key-1";

/** The lifetime of a token whose claims hold no `exp`: the largest lifetime that the gateway permits. */
const DEFAULT_LIFETIME_SECONDS = 3600;

const AUTHORIZATION_SERVER = "/.well-known/oauth-authorization-server";
const OPENID_CONFIGURATION = "/.well-known/openid-configuration";
const KEYS = "/keys.json";

/** The hosts of the reserved domains of RFC 2606 and RFC 6761, which name no real issuer. */
const RESERVED_HOSTS = ["example", "test", "invalid", "localhost"];

/**
 * Starts a token issuer whose tokens are valid at the time of the clock.
 *
 * The claims of `token` replace the defaults of the issuer: `iss` is the
 * address of the issuer, `iat` is the time of the clock, `nbf` is `iat` and
 * `exp` is `iat` plus 3600 seconds. The other claims, `sub`, `aud`, `scope`
 * and `cnf`, have no default.
 */
export async function createTestIssuer(clock: Clock): Promise<TestIssuer> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk: webcrypto.JsonWebKey & { kid: string } = { ...publicKey, kid: KEY_ID, alg: "ES256", use: "sig" };

  const metadata = (origin: string): Response =>
    Response.json({ issuer: origin, jwks_uri: `${origin}${KEYS}` });

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request: Request): Response {
      const url = new URL(request.url);
      switch (url.pathname) {
        case AUTHORIZATION_SERVER:
        case OPENID_CONFIGURATION:
          return metadata(url.origin);
        case KEYS:
          return Response.json({ keys: [jwk] });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const url = server.url.origin;

  return {
    url,

    async token(claims: Record<string, unknown>): Promise<string> {
      const issuer = claims.iss ?? url;
      if (!isTestIssuerName(issuer, url)) {
        throw new Error(
          `A test issuer signs no token of a real issuer: the issuer ${String(issuer)} is neither ${url} nor a name of the reserved domains ${RESERVED_HOSTS.join(", ")}.`,
        );
      }
      const issuedAt = claims.iat ?? clock.now();
      const payload = {
        ...claims,
        iss: issuer,
        iat: issuedAt,
        nbf: claims.nbf ?? issuedAt,
        exp: claims.exp ?? Number(issuedAt) + DEFAULT_LIFETIME_SECONDS,
      };
      const header = { typ: "at+jwt", alg: "ES256", kid: KEY_ID };
      const signingInput = `${encode(header)}.${encode(payload)}`;
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        new TextEncoder().encode(signingInput),
      );
      return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
    },

    async close(): Promise<void> {
      await server.stop(true);
    },
  };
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
