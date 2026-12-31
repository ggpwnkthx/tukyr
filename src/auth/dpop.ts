/**
 * The check of the proof of possession of a request.
 *
 * A proof of possession is a JSON Web Token with the type `dpop+jwt` (RFC 9449).
 * Its header carries the public key of the member, and its payload carries the
 * claims `htm`, `htu`, `iat`, `jti` and `ath`. `verifyProof` checks the proof
 * in this order:
 *
 * 1. the proof has three base64url parts, and its header is a JSON object,
 * 2. the type of the header is `dpop+jwt`,
 * 3. the algorithm of the header is `EdDSA`, the algorithm of the signature key
 *    of a member, which is an Ed25519 key pair,
 * 4. the key of the header is an Ed25519 public key whose thumbprint is the
 *    `jkt` of the connection token, and the signature is valid for that key,
 * 5. the payload is a JSON object, and its claims are valid for the request:
 *    `htm` is the method of the request, `htu` is the URL of the request
 *    without its query, `iat` is at most 60 seconds old and not in the future,
 *    `ath` is the base64url of the SHA-256 hash of the connection token of the
 *    request, and `jti` is a non-empty string,
 * 6. the `jti` was not used in the last 60 seconds.
 *
 * The payload is read only after the signature is checked, so that no claim of
 * an unsigned proof is interpreted. The check keeps no proof after it gives
 * its result: it writes nothing to a log, and the only value it keeps is the
 * entry of the `jti` in the list of used `jti` values.
 *
 * The list of used `jti` values is the `Set` of the caller. Each entry that
 * `verifyProof` adds is the time of the use in whole seconds, a colon and the
 * `jti`, for example `1700000000:proof-1`. On each check it removes the
 * entries that are older than 60 seconds, so that the list holds no entry that
 * is older than 60 seconds, and it adds an entry only for a proof that passes
 * every check. An entry without such a time, which `verifyProof` did not add,
 * counts as a used `jti` and stays in the list, because its age is unknown.
 *
 * The steps 1, 2, 5 and 6 are the same for every kind of proof of possession,
 * whatever key signed it. `readProofHeader` holds the steps 1 and 2, and
 * `checkProofClaims` holds the steps 5 and 6: the binding proof of the token
 * exchange (`binding.ts`) uses them for its own key and its own algorithm.
 */

import type { Clock } from "../clock.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { TokenCheck, TokenClaims } from "./tokens.ts";

/** The claims of a proof of possession. */
export interface ProofClaims {
  /** The method of the request. */
  htm: string;
  /** The URL of the request without its query. */
  htu: string;
  /** The time of the proof in whole seconds since the Unix epoch. */
  iat: number;
  /** The identifier of the proof, which is used one time. */
  jti: string;
  /** The base64url of the SHA-256 hash of the connection token. */
  ath: string;
}

/** A function that checks the connection token and the proof of possession of a request. */
export type ProofCheck = (request: Request) => Promise<Outcome<void>>;

/** The type of a proof of possession in its header. */
const PROOF_TYPE = "dpop+jwt";

/** The algorithm of the signature key of a member, which is an Ed25519 key pair. */
const ALGORITHM = "EdDSA";

/** A proof is valid for this many seconds, and its `jti` is kept for this many seconds. */
const WINDOW_SECONDS = 60;

/** The length of the public key of an Ed25519 key pair. */
const KEY_LENGTH_BYTES = 32;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** An entry of the list of used `jti` values: the time of the use, a colon and the `jti`. */
const USED_ENTRY = /^(\d{1,16}):([\s\S]*)$/;

/** The `Authorization` header of a request: a scheme and a token, or the token alone. */
const AUTHORIZATION = /^(?:(?:Bearer|DPoP)[ \t]+)?([^\s]+)$/i;

const MESSAGES = {
  malformed: "The proof of possession is not a JSON Web Token.",
  type: "The type of the proof of possession is not valid.",
  algorithm: "The algorithm of the proof of possession is not permitted.",
  signature: "The proof of possession is not valid.",
  claims: "The proof of possession does not match the request.",
  replay: "The proof of possession was used before.",
  missing: "The request has no proof of possession.",
} as const;

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/**
 * Checks a proof of possession for a request and gives its claims.
 *
 * The connection token of the request is the token of its `Authorization`
 * header, after the scheme `Bearer` or `DPoP`, or the token alone: the check
 * of the token gives the claims of the token and keeps no token, so the hash
 * of the token is computed from the header of the request.
 *
 * The result is a failure with one of the reasons of `MESSAGES`. A proof that
 * passes every check adds its `jti` to `used`; a proof that fails a check adds
 * nothing.
 */
export async function verifyProof(
  proof: string,
  request: Request,
  claims: TokenClaims,
  clock: Clock,
  used: Set<string>,
): Promise<Outcome<ProofClaims>> {
  const read = readProofHeader(proof);
  if (!read.ok) return read;
  const { headerPart, payloadPart, signaturePart, header } = read.value;
  if (header.alg !== ALGORITHM) return proofFailure("algorithm");

  // The gateway knows the key of the member only by its thumbprint, so it
  // takes the key from the header and checks that the thumbprint is the `jkt`.
  const jwk = isRecord(header.jwk) ? header.jwk : null;
  const x = jwk?.x;
  if (jwk === null || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof x !== "string") {
    return proofFailure("signature");
  }
  const keyBytes = decodeBytes(x);
  if (keyBytes === null || keyBytes.length !== KEY_LENGTH_BYTES) return proofFailure("signature");
  // The thumbprint of RFC 7638: the SHA-256 hash of the JSON object of the
  // required members of the key, in lexicographic order and without whitespace.
  const thumbprint = await sha256(JSON.stringify({ crv: "Ed25519", kty: "OKP", x }));
  if (thumbprint !== claims.jkt) return proofFailure("signature");

  const signature = decodeBytes(signaturePart);
  if (signature === null) return proofFailure("malformed");

  const signed = encoder.encode(`${headerPart}.${payloadPart}`);
  let verified = false;
  try {
    // The key is imported from its three members only, so that no other member
    // of the header of the proof changes the key or its uses.
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify({ name: "Ed25519" }, key, signature, signed);
  } catch {
    // The key or the signature is not a value that the algorithm accepts.
  }
  if (!verified) return proofFailure("signature");

  // The payload is read only now, after the signature is checked.
  const payload = decodePart(payloadPart);
  if (payload === null) return proofFailure("malformed");

  return checkProofClaims(payload, request, clock, used);
}

/** The header of a proof of possession and the base64url parts of the proof. */
export interface ProofHeader {
  /** The base64url part of the header. */
  headerPart: string;
  /** The base64url part of the payload. */
  payloadPart: string;
  /** The base64url part of the signature. */
  signaturePart: string;
  /** The header of the proof. */
  header: Record<string, unknown>;
}

/**
 * Reads the header of a proof of possession and gives it with the parts of the proof.
 *
 * This is the steps 1 and 2 of `verifyProof`: the proof has three base64url
 * parts, its header is a JSON object without a `crit` member, and the type of
 * the header is `dpop+jwt`. The result is a failure with the reason `malformed`
 * or `type`.
 */
export function readProofHeader(proof: string): Outcome<ProofHeader> {
  const parts = proof.split(".");
  if (parts.length !== 3) return proofFailure("malformed");
  const headerPart = parts[0];
  const payloadPart = parts[1];
  const signaturePart = parts[2];
  if (headerPart === undefined || payloadPart === undefined || signaturePart === undefined) {
    return proofFailure("malformed");
  }

  const header = decodePart(headerPart);
  if (header === null) return proofFailure("malformed");
  // An extension of the header that the gateway must understand is not supported.
  if (header.crit !== undefined) return proofFailure("malformed");
  if (header.typ !== PROOF_TYPE) return proofFailure("type");

  return success({ headerPart, payloadPart, signaturePart, header });
}

/**
 * Checks the claims of a proof of possession for a request and gives them.
 *
 * This is the steps 5 and 6 of `verifyProof`: the claims `htm`, `htu`, `iat`,
 * `jti` and `ath` are valid for the request, and the `jti` was not used in the
 * last 60 seconds. The payload must be the payload of a proof whose signature
 * was checked, because its claims are interpreted here.
 *
 * The result is a failure with the reason `claims` or `replay`. A proof that
 * passes every check adds its `jti` to `used`; a proof that fails a check adds
 * nothing.
 */
export async function checkProofClaims(
  payload: Record<string, unknown>,
  request: Request,
  clock: Clock,
  used: Set<string>,
): Promise<Outcome<ProofClaims>> {
  const { htm, htu, iat, jti, ath } = payload;
  if (
    typeof htm !== "string" ||
    typeof htu !== "string" ||
    typeof jti !== "string" ||
    typeof ath !== "string" ||
    !isWholeSeconds(iat) ||
    jti === ""
  ) {
    return proofFailure("claims");
  }

  const now = clock.now();
  if (htm !== request.method) return proofFailure("claims");
  if (htu !== targetOf(request)) return proofFailure("claims");
  if (iat > now || now - iat > WINDOW_SECONDS) return proofFailure("claims");

  const token = tokenOf(request);
  if (token === null) return proofFailure("claims");
  if (ath !== (await sha256(token))) return proofFailure("claims");

  // The search and the entry happen without an interruption between them, so
  // that two requests with the same `jti` at the same moment cannot both pass.
  let replay = false;
  for (const entry of used) {
    const record = USED_ENTRY.exec(entry);
    const time = record === null ? null : Number(record[1]);
    if (time !== null && Number.isSafeInteger(time) && now - time > WINDOW_SECONDS) {
      used.delete(entry);
      continue;
    }
    if (record === null ? entry === jti : record[2] === jti) replay = true;
  }
  if (replay) return proofFailure("replay");
  used.add(`${now}:${jti}`);

  return success({ htm, htu, iat, jti, ath });
}

/**
 * Creates the check of the proof of possession of a request.
 *
 * The check reads the `DPoP` header of the request. A request without the
 * header gives the failure `missing`. Then it runs the check of the connection
 * token, and a request whose token is not valid gives the failure of that
 * check. The list of used `jti` values belongs to the check and lives in the
 * memory of the process.
 */
export function createProofCheck(check: TokenCheck, clock: Clock): ProofCheck {
  const used = new Set<string>();
  return async (request: Request): Promise<Outcome<void>> => {
    const proof = request.headers.get("dpop");
    if (proof === null || proof.trim() === "") return proofFailure("missing");
    const claims = await check(request);
    if (!claims.ok) return claims;
    const verified = await verifyProof(proof, request, claims.value, clock, used);
    if (!verified.ok) return verified;
    return success(undefined);
  };
}

/** The failure of a reason of `MESSAGES`, which every proof of possession gives for the same reason. */
export function proofFailure(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}

/** The base64url of the SHA-256 hash of a text. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Buffer.from(digest).toString("base64url");
}

/** The URL of a request without its query and its fragment. */
function targetOf(request: Request): string {
  const url = new URL(request.url);
  return `${url.origin}${url.pathname}`;
}

/** The connection token of the `Authorization` header of a request, or `null`. */
function tokenOf(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  return AUTHORIZATION.exec(header.trim())?.[1] ?? null;
}

/** The bytes of a base64url part, or `null` if the part is not base64url in its canonical form. */
export function decodeBytes(part: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(part)) return null;
  const decoded = Buffer.from(part, "base64url");
  return decoded.toString("base64url") === part ? new Uint8Array(decoded) : null;
}

/** The JSON object of a base64url part, or `null` if the part is not base64url, not UTF-8 or not such an object. */
export function decodePart(part: string): Record<string, unknown> | null {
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

function isWholeSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
