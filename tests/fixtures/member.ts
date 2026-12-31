/**
 * The signature key of a member and its proofs of possession, for the tests.
 *
 * `createMemberKey` generates an Ed25519 key pair, which is the signature key
 * of a member, and gives the thumbprint of RFC 7638 that the `cnf.jkt` claim
 * of a connection token names. The private key never leaves the fixture and
 * cannot be exported.
 */

import type { Clock } from "../../src/clock.ts";

/** The request that a proof of possession is for. */
export interface ProofTarget {
  /** The method of the request, or `GET` for the upgrade request of a session. */
  method: string;
  /** The URL of the request. Its query is not part of the `htu` claim. */
  url: string;
  /** The connection token of the request. */
  token: string;
}

/** The signature key of a member: an Ed25519 key pair that a test generates. */
export interface MemberKey {
  /** The public key, as the header of a proof carries it. */
  jwk: { kty: "OKP"; crv: "Ed25519"; x: string };
  /** The thumbprint of the public key, which the `cnf` claim of a connection token names. */
  thumbprint: string;
  /** Signs a proof of possession with the key. The header is the default header with the given changes. */
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
  /** Signs a valid proof of possession for a request of a connection token, with the given changes to its claims. */
  proof(target: ProofTarget, clock: Clock, changes?: Record<string, unknown>): Promise<string>;
  /** The base64url of the Ed25519 signature of bytes with the key. */
  signBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string>;
}

/** The base64url of the SHA-256 hash of a connection token: the `ath` claim of a proof. */
export async function hashToken(token: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

/** Generates the signature key of a member. */
export async function createMemberKey(): Promise<MemberKey> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof exported.x !== "string") throw new Error("The public key of the test has no member `x`.");
  const jwk = { kty: "OKP", crv: "Ed25519", x: exported.x } as const;
  // The thumbprint of RFC 7638: the required members in lexicographic order, without whitespace.
  const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${jwk.x}"}`;
  const thumbprint = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));

  const sign = async (claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> => {
    const signingInput = `${encode({ typ: "dpop+jwt", alg: "EdDSA", jwk, ...header })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(signingInput));
    return `${signingInput}.${base64url(signature)}`;
  };

  return {
    jwk,
    thumbprint,
    sign,

    async proof(target: ProofTarget, clock: Clock, changes: Record<string, unknown> = {}): Promise<string> {
      const url = new URL(target.url);
      return sign({
        htm: target.method,
        htu: `${url.origin}${url.pathname}`,
        iat: clock.now(),
        jti: crypto.randomUUID(),
        ath: await hashToken(target.token),
        ...changes,
      });
    },

    async signBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
      return base64url(await crypto.subtle.sign("Ed25519", pair.privateKey, bytes));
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
