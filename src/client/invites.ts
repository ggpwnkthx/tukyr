/**
 * The invite links of the client library.
 *
 * A person sends an invite link through a channel that the person trusts. The
 * link is the origin of the gateway, `/i#` and the base64url of a JSON object
 * with the members `v`, `id`, `account`, `identity_key` and `secret`. The part
 * after the character `#` stays in the client, so the gateway receives neither
 * the identity key of the link nor its invite secret.
 *
 * The invite secret is 32 random bytes and the identifier is 16. HKDF-SHA-256
 * takes the secret as its key material and the identifier as its salt, and
 * gives two keys of 32 bytes that never leave the client:
 *
 * - the redemption key, with the info text `tukyr invite redemption v1`. The
 *   gateway receives only its SHA-256 hash, as the base64url of the hash of
 *   the UTF-8 bytes of the base64url text of the redemption key,
 * - the acceptance key, with the info text `tukyr invite acceptance v1`. It
 *   encrypts the acceptance.
 *
 * The acceptance is the device certificate of the account that redeems the
 * invite, encrypted with AES-256-GCM under the acceptance key. The additional
 * data is the 16 bytes of the identifier followed by the 32 bytes of the
 * identity key of the link, so an acceptance belongs to one invite and to one
 * identity key. The stored form is the 12 random bytes of the nonce followed
 * by the encrypted bytes, in base64url.
 *
 * `openAcceptance` decrypts an acceptance, reads the certificate in it and
 * compares its account with the account of the redemption. It compares
 * nothing else: the identity key of the certificate may be another key than
 * the identity key of the link, and the caller decides whether to pin it,
 * through a channel that the person trusts (see `contacts.ts`).
 *
 * The module uses only the Web Crypto API and the text codecs of a browser.
 * It writes nothing to a log, and no failure names a secret, a key or an
 * acceptance.
 */

import { failure, success, type Failure, type Outcome } from "../result.ts";
import { readCertificate, type DeviceCertificate, type Identity } from "./identity.ts";

/** The parts of an invite link. */
export interface InviteLink {
  /** The origin of the gateway, without a trailing slash. */
  origin: string;
  /** The identifier of the invite: the base64url of 16 bytes. */
  id: string;
  /** The account that created the invite. */
  account: string;
  /** The public identity key of the creator: the base64url of its 32 bytes. */
  identityKey: string;
  /** The invite secret: the base64url of 32 bytes. */
  secret: string;
}

/** The version of the invite link. */
const VERSION = 1;

/** The path of an invite link, between the origin and the character `#`. */
const PATH = "/i";

/** The number of random bytes of the identifier and of the invite secret. */
const ID_BYTES = 16;
const SECRET_BYTES = 32;

/** The length of the public identity key and of each derived key. */
const KEY_BYTES = 32;
const KEY_BITS = 256;

/** The number of bytes of the nonce and of the authentication tag of an acceptance. */
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The info texts of the two keys that HKDF derives from the invite secret. */
const REDEMPTION_INFO = "tukyr invite redemption v1";
const ACCEPTANCE_INFO = "tukyr invite acceptance v1";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

const MESSAGES = {
  link: "The invite link is not valid.",
  acceptance: "The acceptance does not belong to this invite.",
} as const;

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/**
 * Creates an invite link for the identity of its creator.
 *
 * The result is the text of the link, the identifier of the invite and the
 * hash of its redemption key, which are the values that the gateway receives.
 * The secret and the identity key stand only after the character `#`.
 */
export async function createInviteLink(
  origin: string,
  identity: Identity,
): Promise<{ link: string; id: string; keyHash: string }> {
  const id = toBase64Url(crypto.getRandomValues(new Uint8Array(ID_BYTES)));
  const secret = toBase64Url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
  const fragment = toBase64Url(
    encoder.encode(
      JSON.stringify({ v: VERSION, id, account: identity.account, identity_key: identity.identityKey, secret }),
    ),
  );
  const link: InviteLink = { origin, id, account: identity.account, identityKey: identity.identityKey, secret };
  const key = await redemptionKey(link);
  return { link: `${origin.replace(/\/+$/, "")}${PATH}#${fragment}`, id, keyHash: await hashKey(key) };
}

/**
 * Reads an invite link and gives its parts.
 *
 * The scheme must be `https`, the path must be `/i`, and the part after the
 * character `#` must hold the version 1, the identifier of 16 bytes, the
 * account, the identity key of 32 bytes and the secret of 32 bytes. Every
 * other text gives the failure `link`.
 */
export function parseInviteLink(text: string): Outcome<InviteLink> {
  const hash = text.indexOf("#");
  if (hash < 0) return refused("link");
  let url: URL;
  try {
    url = new URL(text.slice(0, hash));
  } catch {
    return refused("link");
  }
  if (url.protocol !== "https:" || url.pathname !== PATH || url.search !== "") return refused("link");
  if (url.username !== "" || url.password !== "") return refused("link");

  const bytes = fromBase64Url(text.slice(hash + 1));
  if (bytes === null) return refused("link");
  const value = parseJson(bytes);
  if (value === null) return refused("link");
  const { v, id, account, identity_key: identityKey, secret } = value;
  if (v !== VERSION) return refused("link");
  if (!isBytes(id, ID_BYTES) || !isBytes(secret, SECRET_BYTES) || !isBytes(identityKey, KEY_BYTES)) {
    return refused("link");
  }
  if (typeof account !== "string" || account === "") return refused("link");

  return success({ origin: url.origin, id, account, identityKey, secret });
}

/**
 * Gives the redemption key of an invite link in base64url.
 *
 * The key is the first of the two keys that HKDF derives from the invite
 * secret. The gateway receives it at a redemption and holds only its hash.
 */
export async function redemptionKey(link: InviteLink): Promise<string> {
  return toBase64Url(await derive(link, REDEMPTION_INFO));
}

/**
 * Seals the device certificate of the identity into the acceptance of an invite link.
 *
 * The acceptance is the base64url of the nonce and the encrypted bytes. Only a
 * holder of the invite secret can make it, and only the holder of the secret
 * can open it.
 */
export async function sealAcceptance(link: InviteLink, identity: Identity): Promise<string> {
  const key = await acceptanceKey(link);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: additionalData(link) },
    key,
    encoder.encode(identity.certificate),
  );
  const bytes = new Uint8Array(NONCE_BYTES + sealed.byteLength);
  bytes.set(nonce);
  bytes.set(new Uint8Array(sealed), NONCE_BYTES);
  return toBase64Url(bytes);
}

/**
 * Opens the acceptance of an invite link and gives the device certificate in it.
 *
 * The acceptance must decrypt with the invite secret of the link, hold a valid
 * device certificate and name the account of the redemption. Every other
 * acceptance gives the failure `acceptance`.
 */
export async function openAcceptance(
  link: InviteLink,
  redeemer: string,
  acceptance: string,
): Promise<Outcome<DeviceCertificate>> {
  const bytes = fromBase64Url(acceptance);
  if (bytes === null || bytes.length < NONCE_BYTES + TAG_BYTES) return refused("acceptance");

  const key = await acceptanceKey(link);
  let text: string;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, NONCE_BYTES), additionalData: additionalData(link) },
      key,
      bytes.subarray(NONCE_BYTES),
    );
    text = decoder.decode(plain);
  } catch {
    // The acceptance was made with another secret, for another invite or for another identity key.
    return refused("acceptance");
  }

  const certificate = await readCertificate(text);
  if (!certificate.ok) return refused("acceptance");
  if (certificate.value.account !== redeemer) return refused("acceptance");
  return success(certificate.value);
}

/** The base64url of the SHA-256 hash of the UTF-8 bytes of a redemption key. */
async function hashKey(key: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key))));
}

/** One of the two keys that HKDF-SHA-256 derives from the invite secret with the identifier as its salt. */
async function derive(link: InviteLink, info: string): Promise<Uint8Array<ArrayBuffer>> {
  const material = await crypto.subtle.importKey("raw", bytesOf(link.secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: bytesOf(link.id), info: encoder.encode(info) },
    material,
    KEY_BITS,
  );
  return new Uint8Array(bits);
}

/** The key for AES-256-GCM with which an acceptance is sealed and opened. */
function acceptanceKey(link: InviteLink): Promise<CryptoKey> {
  return derive(link, ACCEPTANCE_INFO).then((key) =>
    crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
  );
}

/** The additional data of an acceptance: the bytes of the identifier and then the bytes of the identity key. */
function additionalData(link: InviteLink): Uint8Array<ArrayBuffer> {
  const id = bytesOf(link.id);
  const identityKey = bytesOf(link.identityKey);
  const bytes = new Uint8Array(id.length + identityKey.length);
  bytes.set(id);
  bytes.set(identityKey, id.length);
  return bytes;
}

/** The bytes of a base64url member of a link. A member that a caller builds by hand may be wrong. */
function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  const bytes = fromBase64Url(text);
  if (bytes === null) throw new Error(MESSAGES.link);
  return bytes;
}

/** The JSON object of the base64url part of a link, or `null` if the part is not base64url, not UTF-8 or not such an object. */
function parseJson(bytes: Uint8Array): Record<string, unknown> | null {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Tells whether a value is the base64url of a number of bytes. */
function isBytes(value: unknown, length: number): value is string {
  if (typeof value !== "string") return false;
  const bytes = fromBase64Url(value);
  return bytes !== null && bytes.length === length;
}

/** The base64url of bytes, without padding. */
function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of a base64url text in its canonical form, or `null` if the text is not such a form. */
function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return toBase64Url(bytes) === text ? bytes : null;
}

/** The failure of a reason of `MESSAGES`, which every fault of that reason gives. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}
