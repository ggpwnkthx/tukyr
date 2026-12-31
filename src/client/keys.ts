/**
 * The public keys of the client library.
 *
 * A public key of Ed25519 is named by the base64url of its 32 bytes without
 * padding, which is the member `x` of its JSON Web Key. The device
 * certificate, the invite link, the contact and the safety number name a key
 * by that text. This module holds the one encoder and the one decoder of the
 * text: the decoder gives bytes only for a text in its canonical form, so
 * that one key has one name.
 *
 * The module uses only the text codecs of a browser. It writes nothing to a
 * log.
 */

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The length of a public key of Ed25519. */
const KEY_BYTES = 32;

/** The base64url of bytes, without padding. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of a base64url text in its canonical form, or `null` if the text is not such a form. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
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

/** Tells whether a value is the canonical base64url of a number of bytes. */
export function isBytes(value: unknown, length: number): value is string {
  if (typeof value !== "string") return false;
  const bytes = fromBase64Url(value);
  return bytes !== null && bytes.length === length;
}

/** Tells whether a value is the canonical base64url of the 32 bytes of a public key. */
export function isPublicKey(value: unknown): value is string {
  return isBytes(value, KEY_BYTES);
}
