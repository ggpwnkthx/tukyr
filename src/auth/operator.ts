/**
 * The check of the operator credential of a request.
 *
 * An operator credential is an Ed25519 key pair. The gateway holds the public
 * keys of the operators with a key identifier in `OPERATOR_KEYS`, and an
 * operator signs each of its requests with the scheme of HTTP Message
 * Signatures (RFC 9421). A request of an operator carries these headers:
 *
 * ```http
 * Authorization: Signature keyid="test-operator-1"
 * Content-Digest: sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:
 * Signature-Input: sig1=("@method" "@target-uri" "@authority" "content-digest");alg="ed25519";created=1700000000;keyid="test-operator-1";nonce="n-1"
 * Signature: sig1=:base64...:
 * ```
 *
 * - `Authorization` carries the key identifier of the operator credential.
 * - `Signature-Input` carries the covered components and the signature
 *   parameters: the algorithm `ed25519`, the time of creation, the key
 *   identifier and the nonce.
 * - `Signature` carries the signature bytes of the label of `Signature-Input`.
 * - `Content-Digest` carries the SHA-256 digest of the body (RFC 9530).
 *
 * The signature base is the one of RFC 9421 section 2.5: one line
 * `"<component>": <value>` for each covered component in the order of
 * `Signature-Input`, and a last line `"@signature-params": ...` with the
 * covered components and the parameters. The `@signature-params` line is
 * written in the canonical form of the structured fields, so the gateway
 * writes it from what it parsed, and a signature does not depend on the
 * whitespace between the items of `Signature-Input`.
 *
 * `verifyOperatorRequest` checks the request in this order:
 *
 * 1. the three headers of the credential are present,
 * 2. the headers are well formed, the label of `Signature` is the label of
 *    `Signature-Input`, the parameters are the four named ones, and the key
 *    identifier of `Authorization` is the key identifier of the parameters,
 * 3. the algorithm is `ed25519`,
 * 4. the configuration holds a public key of the key identifier,
 * 5. the covered components are the method, the target URI, the authority and
 *    the digest of the body, the digest is the digest of the body, and the
 *    signature is valid for the signature base,
 * 6. the time of creation is not in the future and not older than 60 seconds,
 * 7. the nonce was not used in the last 60 seconds.
 *
 * The result is the key identifier of the operator. The check keeps no
 * operator key: it imports the public key of the configuration for the
 * verification and holds nothing after it gives its result. The only value it
 * keeps is the entry of the nonce in the list of used nonces.
 *
 * The list of used nonces is the `Set` of the caller. Each entry that
 * `verifyOperatorRequest` adds is the JSON array of the time of the use in
 * whole seconds, the key identifier and the nonce, for example
 * `[1700000000,"test-operator-1","n-1"]`. On each check it removes the entries
 * that are older than 60 seconds, so that the list holds no entry that is
 * older than 60 seconds, and it adds an entry only for a request that passes
 * every check. An entry that is not such an array, which
 * `verifyOperatorRequest` did not add, counts as a used nonce and stays in the
 * list, because its age is unknown. A nonce is used per key identifier: two
 * operators may choose the same nonce.
 */

import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";

/** The algorithm of the signature of an operator request. */
const ALGORITHM = "ed25519";

/** A signature is fresh for this many seconds, and its nonce is kept for this many seconds. */
const WINDOW_SECONDS = 60;

/** The bytes of a raw Ed25519 public key. */
const KEY_LENGTH_BYTES = 32;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The `Authorization` header: the scheme `Signature` and the key identifier. */
const AUTHORIZATION = /^Signature[ \t]+keyid="((?:[\x20\x21\x23-\x5B\x5D-\x7E]|\\["\\])*)"$/i;

/** The `Signature` header: a label and the base64 signature bytes. */
const SIGNATURE = /^([a-z0-9_.*-]+)=:([A-Za-z0-9+/]*={0,2}):$/;

/** The components that every signature of an operator covers. */
const REQUIRED_COMPONENTS = ["@method", "@target-uri", "@authority", "content-digest"] as const;

/** The names of the parameters of a signature of an operator. */
const PARAMETER_NAMES = new Set(["alg", "created", "keyid", "nonce"]);

const MESSAGES = {
  missing: "The request has no operator credential.",
  malformed: "The operator credential is not an HTTP message signature of this gateway.",
  algorithm: "The algorithm of the operator signature is not permitted.",
  key: "The gateway does not know the key of the operator.",
  signature: "The signature of the operator does not cover the request.",
  stale: "The signature of the operator is not fresh.",
} as const;

const encoder = new TextEncoder();

/** The covered components and the parameters of a signature. */
interface SignatureInput {
  /** The label of the signature, for example `sig1`. */
  label: string;
  /** The covered components, in the order of the header. */
  components: string[];
  /** The parameters, in the order of the header. */
  parameters: Map<string, string | number>;
}

/**
 * Checks the operator credential of a request and gives the key identifier of
 * the operator.
 *
 * `body` is the body of the request as the gateway read it: the digest of the
 * `Content-Digest` header must be the digest of this text. The result is a
 * failure with one of the reasons of `MESSAGES`. A request that passes every
 * check adds its nonce to `nonces`; a request that fails a check adds nothing.
 */
export async function verifyOperatorRequest(
  request: Request,
  body: string,
  config: Config,
  clock: Clock,
  nonces: Set<string>,
): Promise<Outcome<string>> {
  const authorization = request.headers.get("authorization");
  const input = request.headers.get("signature-input");
  const signature = request.headers.get("signature");
  if (authorization === null || input === null || signature === null) return refused("missing");

  const headerKeyId = parseAuthorization(authorization);
  const parameters = parseSignatureInput(input);
  const signatureBytes = parseSignature(signature);
  if (headerKeyId === null || parameters === null || signatureBytes === null) return refused("malformed");
  if (signatureBytes.label !== parameters.label) return refused("malformed");

  const keyId = parameters.parameters.get("keyid");
  const created = parameters.parameters.get("created");
  const nonce = parameters.parameters.get("nonce");
  if (
    typeof keyId !== "string" ||
    keyId === "" ||
    keyId !== headerKeyId ||
    typeof nonce !== "string" ||
    nonce === "" ||
    typeof created !== "number" ||
    !Number.isSafeInteger(created)
  ) {
    return refused("malformed");
  }
  if (parameters.parameters.get("alg") !== ALGORITHM) return refused("algorithm");

  const key = await importOperatorKey(config.operatorKeys, keyId);
  if (key === null) return refused("key");

  const base = await signatureBase(request, parameters, body);
  if (base === null) return refused("signature");
  let verified = false;
  try {
    verified = await crypto.subtle.verify({ name: "Ed25519" }, key, signatureBytes.bytes, encoder.encode(base));
  } catch {
    // The signature is not a value that the algorithm accepts.
  }
  if (!verified) return refused("signature");

  const now = clock.now();
  if (created > now || now - created > WINDOW_SECONDS) return refused("stale");

  // The search and the entry happen without an interruption between them, so
  // that two requests with the same nonce at the same moment cannot both pass.
  let replay = false;
  for (const entry of nonces) {
    const record = parseNonceEntry(entry);
    if (record !== null && now - record.time > WINDOW_SECONDS) {
      nonces.delete(entry);
      continue;
    }
    if (record === null ? entry === nonce : record.keyId === keyId && record.nonce === nonce) replay = true;
  }
  if (replay) return refused("stale");
  nonces.add(JSON.stringify([now, keyId, nonce]));

  return success(keyId);
}

/** The failure of a reason of `MESSAGES`. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}

/** The key identifier of the `Authorization` header, or `null` if the header is not such a header. */
function parseAuthorization(value: string): string | null {
  const match = AUTHORIZATION.exec(value.trim());
  if (match === null) return null;
  const keyId = unescape(match[1] ?? "");
  return keyId === "" ? null : keyId;
}

/** The label and the bytes of the `Signature` header, or `null` if the header is not such a header. */
function parseSignature(value: string): { label: string; bytes: Uint8Array<ArrayBuffer> } | null {
  const match = SIGNATURE.exec(value.trim());
  if (match === null) return null;
  const label = match[1];
  const encoded = match[2];
  if (label === undefined || encoded === undefined) return null;
  if (!BASE64.test(encoded)) return null;
  const bytes = Buffer.from(encoded, "base64");
  // The encoding is canonical, so that one signature has one header value.
  if (bytes.toString("base64") !== encoded) return null;
  return { label, bytes: new Uint8Array(bytes) };
}

/**
 * The covered components and the parameters of the `Signature-Input` header,
 * or `null` if the header is not one signature in the form of this gateway.
 *
 * The form is the inner list of RFC 8941 with the components of
 * `REQUIRED_COMPONENTS` and the names of header fields, and the four
 * parameters of `PARAMETER_NAMES`. A component or a parameter that the
 * gateway does not know is not in the form, and a component and a parameter
 * each appear one time.
 */
function parseSignatureInput(value: string): SignatureInput | null {
  const text = value.trim();
  const label = take(text, /[a-z0-9_.*-]+/y, 0);
  if (label === null || text[label.end] !== "=") return null;
  let index = label.end + 1;
  if (text[index] !== "(") return null;
  index += 1;

  // The items of an inner list stand between parentheses and are separated by whitespace.
  const components: string[] = [];
  for (;;) {
    const after = skipWhitespace(text, index);
    if (components.length > 0 && text[after] === ")") {
      index = after + 1;
      break;
    }
    if (components.length > 0 && after === index) return null;
    const component = take(text, /"(?:@(?:method|target-uri|authority)|[!#$%&'*+\-.^_`|~0-9a-z]+)"/y, after);
    if (component === null) return null;
    const name = component.text.slice(1, -1);
    if (components.includes(name)) return null;
    components.push(name);
    index = component.end;
  }

  const parameters = new Map<string, string | number>();
  while (index < text.length) {
    if (text[index] !== ";") return null;
    const name = take(text, /[!#$%&'*+\-.^_`|~0-9a-z]+/y, index + 1);
    if (name === null || text[name.end] !== "=") return null;
    if (!PARAMETER_NAMES.has(name.text)) return null;
    if (parameters.has(name.text)) return null;
    const textValue = take(text, /"(?:[\x20\x21\x23-\x5B\x5D-\x7E]|\\["\\])*"/y, name.end + 1);
    if (textValue !== null) {
      parameters.set(name.text, unescape(textValue.text.slice(1, -1)));
      index = textValue.end;
      continue;
    }
    const numberValue = take(text, /-?(?:0|[1-9][0-9]{0,14})/y, name.end + 1);
    if (numberValue === null) return null;
    parameters.set(name.text, Number(numberValue.text));
    index = numberValue.end;
  }

  return { label: label.text, components, parameters };
}

/** The text that a pattern matches at an index of a text, and the index after it, or `null`. */
function take(text: string, pattern: RegExp, index: number): { text: string; end: number } | null {
  pattern.lastIndex = index;
  const match = pattern.exec(text);
  if (match === null) return null;
  return { text: match[0], end: pattern.lastIndex };
}

function skipWhitespace(text: string, index: number): number {
  let position = index;
  while (text[position] === " " || text[position] === "\t") position += 1;
  return position;
}

/** The text of a quoted string without its quotes and its escape characters. */
function unescape(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

/** The text of a quoted string with its quotes and its escape characters. */
function escape(value: string): string {
  return value.replace(/[\\"]/g, "\\$&");
}

/**
 * The public key of an operator for the verification of a signature, or `null`
 * if the configuration holds no Ed25519 public key of the key identifier.
 */
async function importOperatorKey(keys: Record<string, string>, keyId: string): Promise<CryptoKey | null> {
  // A key identifier that names a member of the prototype is no key identifier.
  if (!Object.hasOwn(keys, keyId)) return null;
  const encoded = keys[keyId];
  if (encoded === undefined || !BASE64URL.test(encoded)) return null;
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded || bytes.length !== KEY_LENGTH_BYTES) return null;
  try {
    return await crypto.subtle.importKey("raw", new Uint8Array(bytes), { name: "Ed25519" }, false, ["verify"]);
  } catch {
    return null;
  }
}

/**
 * The signature base of a request, or `null` if the signature does not cover
 * the method, the target, the authority and the digest of the body of the
 * request.
 *
 * The covered components may hold header fields besides `content-digest`. A
 * header field that the request does not carry, or a field that a signature
 * must not cover, makes the base `null`.
 */
async function signatureBase(request: Request, parameters: SignatureInput, body: string): Promise<string | null> {
  for (const required of REQUIRED_COMPONENTS) {
    if (!parameters.components.includes(required)) return null;
  }
  if (parameters.components.includes("signature-input") || parameters.components.includes("signature")) return null;

  const target = new URL(request.url);
  target.hash = "";
  const lines: string[] = [];
  for (const component of parameters.components) {
    const value = derivedValue(component, request, target) ?? request.headers.get(component)?.trim();
    if (value === undefined || value === null) return null;
    lines.push(`"${component}": ${value}`);
  }

  // The digest of the header is the digest of the body that the gateway read.
  const digest = `sha-256=:${Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(body))).toString("base64")}:`;
  if (request.headers.get("content-digest")?.trim() !== digest) return null;

  lines.push(`"@signature-params": ${serialize(parameters)}`);
  return lines.join("\n");
}

/** The value of a derived component of a request, or `null` for a header field. */
function derivedValue(component: string, request: Request, target: URL): string | null {
  switch (component) {
    case "@method":
      return request.method;
    case "@target-uri":
      return target.href;
    case "@authority":
      return target.host;
    default:
      return null;
  }
}

/** The covered components and the parameters in the canonical form of the structured fields. */
function serialize(parameters: SignatureInput): string {
  const components = parameters.components.map((component) => `"${component}"`).join(" ");
  const entries = [...parameters.parameters].map(
    ([name, value]) => `;${name}=${typeof value === "number" ? value : `"${escape(value)}"`}`,
  );
  return `(${components})${entries.join("")}`;
}

/** The time, the key identifier and the nonce of an entry of the list of used nonces, or `null` for another entry. */
function parseNonceEntry(entry: string): { time: number; keyId: string; nonce: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const [time, keyId, nonce] = parsed as unknown[];
  if (typeof time !== "number" || !Number.isSafeInteger(time)) return null;
  if (typeof keyId !== "string" || typeof nonce !== "string") return null;
  return { time, keyId, nonce };
}
