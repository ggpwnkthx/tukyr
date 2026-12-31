/**
 * The key that an issuer bound to a token pair, and the proof of its possession.
 *
 * An issuer binds a public key to the ID token of a token pair with the claim
 * `cnf`. The gateway knows that key only by its thumbprint of RFC 7638: the
 * base64url of the SHA-256 hash of the JSON object of the required members of
 * the key, in lexicographic order and without whitespace.
 *
 * `jwkThumbprint` computes the thumbprint of a public key. It accepts an EC
 * key of the curves P-256, P-384 and P-521 and an RSA key whose modulus has
 * 2048 to 8192 bits. Every member of the key must be in its canonical form:
 * base64url without padding and without unused bits, a coordinate of the full
 * size of its curve and without a bit above the size of the curve, and a
 * modulus and an exponent without a leading zero byte. A key of any other
 * type (OKP, AKP, `oct`), a key without a required member, a member that is
 * not canonical and a key that carries a private member (`d`, `p`, `q`, `dp`,
 * `dq`, `qi`, `priv`, `k`) give the failure `binding_key`. The other members
 * of a key, for example `kid`, `use`, `alg` and `key_ops`, are not part of the
 * thumbprint.
 *
 * `verifyBindingProof` checks the proof of possession of the bound key for a
 * request. A binding proof is a JSON Web Token with the type `dpop+jwt`
 * (RFC 9449) whose header carries the public key and whose payload carries the
 * claims `htm`, `htu`, `iat`, `jti`, `ath` and `signature_jkt`. The check
 * follows the check of `verifyProof` in `dpop.ts`, in this order:
 *
 * 1. the proof has three base64url parts, and its header is a JSON object
 *    without a `crit` member,
 * 2. the type of the header is `dpop+jwt`,
 * 3. the algorithm of the header is one of `ES256`, `ES384`, `ES512`, `RS256`,
 *    `RS384`, `RS512`, `PS256`, `PS384` and `PS512`,
 * 4. the key of the header is a key that `jwkThumbprint` accepts, and its
 *    thumbprint is the thumbprint that the issuer bound,
 * 5. the algorithm fits the key: `ES256` with P-256, `ES384` with P-384,
 *    `ES512` with P-521, and each of the six RSA algorithms with an RSA key,
 * 6. the signature is valid for that key,
 * 7. the payload is a JSON object, and its `signature_jkt` is the thumbprint
 *    of a key: 43 characters of base64url,
 * 8. the claims are valid for the request: `htm` is the method of the request,
 *    `htu` is the URL of the request without its query, `iat` is at most 60
 *    seconds old and not in the future, `ath` is the base64url of the SHA-256
 *    hash of the token of the `Authorization` header, and `jti` is a non-empty
 *    string that was not used in the last 60 seconds.
 *
 * The payload is read only after the signature is checked, so that no claim of
 * an unsigned proof is interpreted. The key is imported from its public
 * required members only, so that no other member of the header of the proof
 * changes the key or its uses. The check keeps no proof after it gives its
 * result: it writes nothing to a log, and the only value it keeps is the entry
 * of the `jti` in the list of used `jti` values.
 */

import type { webcrypto } from "node:crypto";
import type { Clock } from "../clock.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import { checkProofClaims, decodeBytes, decodePart, proofFailure, readProofHeader } from "./dpop.ts";

/** The length of the base64url text of a SHA-256 hash: the thumbprint of a key. */
const THUMBPRINT_LENGTH = 43;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The members of a JSON Web Key that hold a private key. */
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "priv", "k"] as const;

/** The smallest modulus of an RSA key that the gateway accepts, in bytes: 2048 bits. */
const MIN_MODULUS_BYTES = 256;

/** The largest modulus of an RSA key that the gateway accepts, in bytes: 8192 bits. */
const MAX_MODULUS_BYTES = 1024;

/** The size of a coordinate of each curve in bytes, and the number of bits of a coordinate. */
const CURVES = new Map<string, { bytes: number; bits: number }>([
  ["P-256", { bytes: 32, bits: 256 }],
  ["P-384", { bytes: 48, bits: 384 }],
  ["P-521", { bytes: 66, bits: 521 }],
]);

/** The parameters of a signature algorithm of a binding proof, and the key that it fits. */
interface AlgorithmParameters {
  /** The type of the key that the algorithm fits. */
  kty: "EC" | "RSA";
  /** The curve that the algorithm fits, for an EC key. */
  crv: string | null;
  /** The parameters of the import of the key. */
  import: webcrypto.EcKeyImportParams | webcrypto.RsaHashedImportParams;
  /** The parameters of the verification of the signature. */
  verify: webcrypto.Algorithm | webcrypto.RsaPssParams | webcrypto.EcdsaParams;
}

const ALGORITHMS = new Map<string, AlgorithmParameters>([
  ["ES256", { kty: "EC", crv: "P-256", import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } }],
  ["ES384", { kty: "EC", crv: "P-384", import: { name: "ECDSA", namedCurve: "P-384" }, verify: { name: "ECDSA", hash: "SHA-384" } }],
  ["ES512", { kty: "EC", crv: "P-521", import: { name: "ECDSA", namedCurve: "P-521" }, verify: { name: "ECDSA", hash: "SHA-512" } }],
  ["RS256", { kty: "RSA", crv: null, import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } }],
  ["RS384", { kty: "RSA", crv: null, import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verify: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" } }],
  ["RS512", { kty: "RSA", crv: null, import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verify: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" } }],
  ["PS256", { kty: "RSA", crv: null, import: { name: "RSA-PSS", hash: "SHA-256" }, verify: { name: "RSA-PSS", hash: "SHA-256", saltLength: 32 } }],
  ["PS384", { kty: "RSA", crv: null, import: { name: "RSA-PSS", hash: "SHA-384" }, verify: { name: "RSA-PSS", hash: "SHA-384", saltLength: 48 } }],
  ["PS512", { kty: "RSA", crv: null, import: { name: "RSA-PSS", hash: "SHA-512" }, verify: { name: "RSA-PSS", hash: "SHA-512", saltLength: 64 } }],
]);

/** A public key that the gateway accepts for a binding. */
interface BoundKey {
  /** The public required members, which are the only members that are imported. */
  members: webcrypto.JsonWebKey;
  /** The JSON of the required members in lexicographic order and without whitespace. */
  canonical: string;
  /** The type of the key. */
  kty: "EC" | "RSA";
  /** The curve of an EC key, or `null` for an RSA key. */
  crv: string | null;
}

const encoder = new TextEncoder();

/**
 * Computes the thumbprint of RFC 7638 of a public JSON Web Key.
 *
 * The result is the failure `binding_key` for a key that the gateway does not
 * accept: a key of another type than EC and RSA, a key without a required
 * member, a member that is not in its canonical form, and a key that carries a
 * private member.
 */
export async function jwkThumbprint(jwk: unknown): Promise<Outcome<string>> {
  const key = readKey(jwk);
  if (key === null) return unacceptableKey();
  return success(await sha256(key.canonical));
}

/**
 * Tells whether a value is the thumbprint of a key: the base64url text of a
 * SHA-256 hash, which has 43 characters.
 */
export function isJwkThumbprint(value: unknown): value is string {
  return typeof value === "string" && value.length === THUMBPRINT_LENGTH && decodeBytes(value) !== null;
}

/**
 * Checks the binding proof of a request and gives the thumbprint of the
 * signature key that the proof names.
 *
 * `boundJkt` is the thumbprint of the key that the issuer bound to the token
 * pair. The token of the request is the token of its `Authorization` header,
 * after the scheme `Bearer` or `DPoP`, or the token alone.
 *
 * The result is a failure with one of the reasons of the check of a proof of
 * possession: `malformed`, `type`, `algorithm`, `signature`, `claims` or
 * `replay`. A proof that passes every check adds its `jti` to `used`; a proof
 * that fails a check adds nothing.
 */
export async function verifyBindingProof(
  proof: string,
  request: Request,
  boundJkt: string,
  clock: Clock,
  used: Set<string>,
): Promise<Outcome<{ signatureJkt: string }>> {
  const read = readProofHeader(proof);
  if (!read.ok) return read;
  const { headerPart, payloadPart, signaturePart, header } = read.value;

  const alg = header.alg;
  const algorithm = typeof alg === "string" ? ALGORITHMS.get(alg) : undefined;
  if (algorithm === undefined) return proofFailure("algorithm");

  // The gateway knows the bound key only by its thumbprint, so it takes the
  // key from the header and checks that the thumbprint is the bound thumbprint.
  const key = readKey(header.jwk);
  if (key === null || (await sha256(key.canonical)) !== boundJkt) return proofFailure("signature");
  // An algorithm of the header that does not fit the key of the header is not
  // permitted, whatever the algorithm and the key are on their own.
  if (algorithm.kty !== key.kty || (key.crv !== null && algorithm.crv !== key.crv)) return proofFailure("algorithm");

  const signature = decodeBytes(signaturePart);
  if (signature === null) return proofFailure("malformed");

  const signed = encoder.encode(`${headerPart}.${payloadPart}`);
  let verified = false;
  try {
    const imported = await crypto.subtle.importKey("jwk", key.members, algorithm.import, false, ["verify"]);
    verified = await crypto.subtle.verify(algorithm.verify, imported, signature, signed);
  } catch {
    // The key or the signature is not a value that the algorithm accepts.
  }
  if (!verified) return proofFailure("signature");

  // The payload is read only now, after the signature is checked.
  const payload = decodePart(payloadPart);
  if (payload === null) return proofFailure("malformed");

  const signatureJkt = payload.signature_jkt;
  if (!isJwkThumbprint(signatureJkt)) return proofFailure("claims");

  const checked = await checkProofClaims(payload, request, clock, used);
  if (!checked.ok) return checked;

  return success({ signatureJkt });
}

/** The failure of a key that the gateway does not accept for a binding. */
function unacceptableKey(): Failure {
  return failure("binding_key", "The key is not a public key that the gateway accepts.");
}

/**
 * Reads a public key that the gateway accepts for a binding, or `null` for a
 * key that it does not accept.
 */
function readKey(jwk: unknown): BoundKey | null {
  if (!isRecord(jwk)) return null;
  for (const member of PRIVATE_MEMBERS) {
    if (jwk[member] !== undefined) return null;
  }

  switch (jwk.kty) {
    case "EC": {
      const crv = jwk.crv;
      if (typeof crv !== "string") return null;
      const curve = CURVES.get(crv);
      if (curve === undefined) return null;
      const x = coordinate(jwk.x, curve);
      const y = coordinate(jwk.y, curve);
      if (x === null || y === null) return null;
      const members = { kty: "EC", crv, x: x.toString("base64url"), y: y.toString("base64url") };
      return {
        members,
        canonical: JSON.stringify({ crv, kty: "EC", x: members.x, y: members.y }),
        kty: "EC",
        crv,
      };
    }
    case "RSA": {
      const n = memberBytes(jwk.n);
      const e = memberBytes(jwk.e);
      if (n === null || e === null || n[0] === 0 || e[0] === 0) return null;
      if (n.length < MIN_MODULUS_BYTES || n.length > MAX_MODULUS_BYTES) return null;
      // The exponent is an odd number from 3 to 2^64.
      const last = e[e.length - 1] ?? 0;
      if (e.length > 8 || last % 2 === 0 || (e.length === 1 && last < 3)) return null;
      const members = { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") };
      return {
        members,
        canonical: JSON.stringify({ e: members.e, kty: "RSA", n: members.n }),
        kty: "RSA",
        crv: null,
      };
    }
    default:
      return null;
  }
}

/**
 * The bytes of a member of a key, or `null` if the member is not a text in
 * canonical base64url: no padding, no character outside the alphabet and no
 * unused bit in the last character.
 */
function memberBytes(value: unknown): Buffer | null {
  if (typeof value !== "string" || !BASE64URL.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length > 0 && bytes.toString("base64url") === value ? bytes : null;
}

/**
 * The bytes of a coordinate of a curve, or `null` if the member is not the
 * canonical text of a coordinate: the full size of the curve, without a bit
 * above the size of the curve.
 */
function coordinate(value: unknown, curve: { bytes: number; bits: number }): Buffer | null {
  const bytes = memberBytes(value);
  if (bytes === null || bytes.length !== curve.bytes) return null;
  // A coordinate of P-521 has 521 bits in 66 bytes: its first byte is 0 or 1.
  const unusedBits = curve.bytes * 8 - curve.bits;
  if (unusedBits > 0 && ((bytes[0] ?? 0) >> (8 - unusedBits)) !== 0) return null;
  return bytes;
}

/** The base64url of the SHA-256 hash of a text. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Buffer.from(digest).toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
