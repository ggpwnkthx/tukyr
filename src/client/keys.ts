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
 * ## The keys of small order
 *
 * The curve of Ed25519 has eight points whose order divides 8. A signature
 * with such a key needs no private key, because every multiple of the point
 * is a multiple of the neutral point: the neutral point as identity key and
 * the bytes 1, 0, 0, … as signature make a valid certificate for anybody.
 * A text is therefore only a public key if it is the canonical base64url of
 * 32 bytes that are no encoding of a point of small order.
 *
 * The module uses only the text codecs of a browser. It writes nothing to a
 * log.
 */

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The length of a public key of Ed25519. */
const KEY_BYTES = 32;

/**
 * Every encoding of a point of small order of Ed25519, as the 64 hexadecimal
 * digits of its 32 bytes.
 *
 * Source: RFC 8032, section 5.1.3, with the curve equation
 * −x² + y² = 1 + d·x²·y² over the field of p = 2^255 − 19 elements. The eight
 * points of small order are the neutral point (0, 1), the point (0, −1) of
 * order 2, the points (±√−1, 0) of order 4 and four points of order 8.
 *
 * The blocklist of `ge25519_has_small_order` in libsodium 1.0.18
 * (`src/libsodium/crypto_core/ed25519/ref10/ed25519_ref10.c`) lists the seven
 * values of y of these points: 0, 1, p − 1, p, p + 1 and the two values of y
 * of the points of order 8. It compares the 255 bits of y and leaves the
 * sign bit aside. The list below is the same seven values of y with both
 * values of the sign bit, which is every encoding of a point of small order:
 * a decoder that takes a y that is not below p, or the sign bit of a point
 * whose x is 0, reads these points from more than one encoding.
 *
 * The test `IDN-44: a key of small order is refused` checks the list with the
 * curve equation.
 */
export const SMALL_ORDER_KEYS: readonly string[] = [
  // y = 1: the neutral point.
  "0100000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000080",
  // y = p − 1: the point of order 2.
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  // y = 0: the two points of order 4.
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  // y = p: the two points of order 4 with a y that is not below p.
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  // y = p + 1: the neutral point with a y that is not below p.
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  // The two values of y of the four points of order 8.
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
];

/** The bytes of every key of `SMALL_ORDER_KEYS`. */
const SMALL_ORDER_BYTES: readonly Uint8Array[] = SMALL_ORDER_KEYS.map(bytesOfHex);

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

/**
 * Tells whether a value is the canonical base64url of the 32 bytes of a public
 * key of Ed25519 that is not of small order.
 */
export function isPublicKey(value: unknown): value is string {
  return typeof value === "string" && publicKeyBytes(value) !== null;
}

/** The 32 bytes of a public key in its canonical base64url form, or `null` if the text is no such key. */
export function publicKeyBytes(text: string): Uint8Array<ArrayBuffer> | null {
  const bytes = fromBase64Url(text);
  if (bytes === null || bytes.length !== KEY_BYTES) return null;
  const small = SMALL_ORDER_BYTES.some((small) => small.every((byte, index) => bytes[index] === byte));
  return small ? null : bytes;
}

/** The bytes of a text of hexadecimal digits. */
function bytesOfHex(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
