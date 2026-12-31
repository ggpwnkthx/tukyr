/**
 * The identity key of a client device and its device certificate.
 *
 * An identity key is an Ed25519 key pair that stands for one account on its
 * client device, and a signature key is the Ed25519 key pair that the device
 * uses for its key packages, its commits, its messages and its proofs of
 * possession. A key is named by the base64url of its 32 public key bytes,
 * which is the member `x` of its JSON Web Key.
 *
 * `loadIdentity` reads the two key pairs from the encrypted storage of the
 * library and makes two new key pairs if the storage holds none. The private
 * identity key stays inside this module: it signs the device certificate of
 * its own device and nothing else, and no exported function gives it.
 *
 * ## The device certificate
 *
 * A device certificate joins the identity key and the signature key of one
 * device. It is the text `<payload>.<signature>`, whose two parts are
 * base64url. The payload is the JSON object
 * `{"v":1,"account":…,"device_id":…,"identity_key":…,"signature_key":…}`,
 * with its members in this order, and the signature is the Ed25519 signature
 * of the identity key over the bytes of the text `tukyr device certificate
 * v1`, one zero byte and the bytes of the payload.
 *
 * `readCertificate` checks the form of a certificate and its signature. A
 * certificate proves only that the holder of the identity key named in it
 * signed it: a caller pins that identity key first (see `contacts.ts`) and
 * compares the keys.
 *
 * The module uses only the Web Crypto API and the text codecs of a browser.
 * It writes nothing to a log, and no failure names a key, a certificate or an
 * account.
 */

import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { SealedStore } from "./store.ts";

/** The identity of one client device of one account. */
export interface Identity {
  /** The account that the identity key stands for. */
  account: string;
  /** The device that the certificate names. */
  deviceId: string;
  /** The public identity key: the base64url of its 32 bytes. */
  identityKey: string;
  /** The signature key pair of the device, for the protocol package that the library uses. */
  signatureKeys: CryptoKeyPair;
  /** The device certificate: the payload and its signature, in base64url. */
  certificate: string;
  /** Signs bytes with the signature key of the device and gives the base64url of the signature. */
  sign(bytes: Uint8Array): Promise<string>;
}

/** The statement of a device certificate, after its signature was checked. */
export interface DeviceCertificate {
  /** The account that the certificate names. */
  account: string;
  /** The device that the certificate names. */
  deviceId: string;
  /** The public identity key that signed the certificate. */
  identityKey: string;
  /** The public signature key of the device. */
  signatureKey: string;
}

/** The name under which the encrypted storage holds the identity of the device. */
const STORAGE_KEY = "identity";

/** The algorithm of the identity key and of the signature key. */
const ALGORITHM = "Ed25519";

/** The length of a public key, of a private key and of a signature of the algorithm. */
const KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

/** The version of the device certificate. */
const VERSION = 1;

/** The text that stands before the payload in the bytes that the identity key signs. */
const CERTIFICATE_TEXT = "tukyr device certificate v1";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

const MESSAGES = {
  certificate: "The device certificate is not valid.",
  account: "The storage belongs to another account.",
  identity: "The stored identity is not valid.",
} as const;

/** A key pair as the encrypted storage holds it: the public and the private key in base64url. */
interface StoredKey {
  x: string;
  d: string;
}

/** The identity as the encrypted storage holds it. */
interface StoredIdentity {
  account: string;
  identityKey: StoredKey;
  signatureKey: StoredKey;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/**
 * Loads the identity of a client device, and makes it if the storage holds none.
 *
 * The first call for an account makes an identity key and a signature key,
 * stores them encrypted and gives the certificate of the device. Every later
 * call for the same account reads the same keys and gives the same
 * certificate. A storage that holds the identity of another account gives the
 * failure `account`, and a stored value that is no identity gives the failure
 * `identity`.
 */
export async function loadIdentity(store: SealedStore, account: string, deviceId: string): Promise<Outcome<Identity>> {
  const stored = await store.read(STORAGE_KEY);
  if (!stored.ok) return stored;

  let record: StoredIdentity;
  if (stored.value === null) {
    record = {
      account,
      identityKey: await generateKey(),
      signatureKey: await generateKey(),
    };
    const written = await store.write(
      STORAGE_KEY,
      JSON.stringify({ account, identity_key: record.identityKey, signature_key: record.signatureKey }),
    );
    if (!written.ok) return written;
  } else {
    const parsed = parseStored(stored.value);
    if (parsed === null) return refused("identity");
    if (parsed.account !== account) return refused("account");
    record = parsed;
  }

  return success(await openIdentity(record, deviceId));
}

/**
 * Reads a device certificate and checks its form and its signature.
 *
 * The form is the form that `loadIdentity` writes: two base64url parts, a
 * payload with the version 1 and the four members in their order, two keys of
 * 32 bytes, and a signature of 64 bytes. The signature must be valid for the
 * identity key that the payload names. Every fault gives the failure
 * `certificate`.
 */
export async function readCertificate(text: string): Promise<Outcome<DeviceCertificate>> {
  const parts = text.split(".");
  if (parts.length !== 2) return refused("certificate");
  const payloadPart = parts[0];
  const signaturePart = parts[1];
  if (payloadPart === undefined || signaturePart === undefined) return refused("certificate");
  const payloadBytes = fromBase64Url(payloadPart);
  const signature = fromBase64Url(signaturePart);
  if (payloadBytes === null || signature === null || signature.length !== SIGNATURE_BYTES) {
    return refused("certificate");
  }

  let payloadText: string;
  try {
    payloadText = decoder.decode(payloadBytes);
  } catch {
    return refused("certificate");
  }
  const certificate = parsePayload(payloadText);
  if (certificate === null) return refused("certificate");

  let verified = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: certificate.identityKey },
      { name: ALGORITHM },
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify({ name: ALGORITHM }, key, signature, signedBytes(payloadText));
  } catch {
    // The key or the signature is not a value that the algorithm accepts.
  }
  if (!verified) return refused("certificate");

  return success(certificate);
}

/** Makes a new key pair and gives it in the form that the storage holds. */
async function generateKey(): Promise<StoredKey> {
  const pair = await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the identity is not a key pair.");
  return exportKey(pair.privateKey);
}

/** The public and the private key of a key pair, in base64url. */
async function exportKey(key: CryptoKey): Promise<StoredKey> {
  const exported = await crypto.subtle.exportKey("jwk", key);
  const { x, d } = exported;
  if (typeof x !== "string" || typeof d !== "string") throw new Error("The key of the identity cannot be exported.");
  return { x, d };
}

/** Imports a private key for signing. */
function importPrivateKey(key: StoredKey, extractable: boolean): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: key.x, d: key.d },
    { name: ALGORITHM },
    extractable,
    ["sign"],
  );
}

/** Imports a public key for verification. */
function importPublicKey(x: string, extractable: boolean): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x }, { name: ALGORITHM }, extractable, ["verify"]);
}

/** Builds the identity of the device from the stored keys and signs its certificate. */
async function openIdentity(record: StoredIdentity, deviceId: string): Promise<Identity> {
  // The private identity key signs the certificate and stays in this module,
  // so it is imported without the permission to be exported. The signature key
  // pair is the pair that the application uses through `signatureKeys`.
  const identityKey = await importPrivateKey(record.identityKey, false);
  const signaturePublicKey = await importPublicKey(record.signatureKey.x, true);
  const signaturePrivateKey = await importPrivateKey(record.signatureKey, true);

  const payload = JSON.stringify({
    v: VERSION,
    account: record.account,
    device_id: deviceId,
    identity_key: record.identityKey.x,
    signature_key: record.signatureKey.x,
  });
  const signature = await crypto.subtle.sign(ALGORITHM, identityKey, signedBytes(payload));
  const certificate = `${toBase64Url(encoder.encode(payload))}.${toBase64Url(new Uint8Array(signature))}`;

  return {
    account: record.account,
    deviceId,
    identityKey: record.identityKey.x,
    signatureKeys: { publicKey: signaturePublicKey, privateKey: signaturePrivateKey },
    certificate,

    async sign(bytes: Uint8Array): Promise<string> {
      return toBase64Url(new Uint8Array(await crypto.subtle.sign(ALGORITHM, signaturePrivateKey, new Uint8Array(bytes))));
    },
  };
}

/** The bytes that the identity key signs for a payload: the fixed text, one zero byte and the payload. */
function signedBytes(payload: string): Uint8Array<ArrayBuffer> {
  const prefix = encoder.encode(CERTIFICATE_TEXT);
  const bytes = new Uint8Array(prefix.length + 1 + encoder.encode(payload).length);
  bytes.set(prefix);
  bytes[prefix.length] = 0;
  bytes.set(encoder.encode(payload), prefix.length + 1);
  return bytes;
}

/** The statement of a payload, or `null` if the payload is not a payload in its canonical form. */
function parsePayload(text: string): DeviceCertificate | null {
  const value = parseJson(text);
  if (value === null) return null;
  const { v, account, device_id: deviceId, identity_key: identityKey, signature_key: signatureKey } = value;
  if (v !== VERSION) return null;
  if (typeof account !== "string" || account === "" || typeof deviceId !== "string" || deviceId === "") return null;
  if (!isKey(identityKey) || !isKey(signatureKey)) return null;
  // The members are in their order and no other member is present, so that
  // the payload is the payload whose bytes the signature covers.
  const canonical = JSON.stringify({ v, account, device_id: deviceId, identity_key: identityKey, signature_key: signatureKey });
  if (canonical !== text) return null;
  return { account, deviceId, identityKey, signatureKey };
}

/** The stored identity of a text, or `null` if the text is no stored identity. */
function parseStored(text: string): StoredIdentity | null {
  const value = parseJson(text);
  if (value === null || typeof value.account !== "string") return null;
  const identityKey = parseStoredKey(value.identity_key);
  const signatureKey = parseStoredKey(value.signature_key);
  if (identityKey === null || signatureKey === null) return null;
  return { account: value.account, identityKey, signatureKey };
}

/** A stored key pair, or `null` if the value is no stored key pair. */
function parseStoredKey(value: unknown): StoredKey | null {
  if (!isRecord(value)) return null;
  const { x, d } = value;
  if (!isKey(x) || !isKey(d)) return null;
  return { x, d };
}

/** The JSON object of a text, or `null` if the text is not such an object. */
function parseJson(text: string): Record<string, unknown> | null {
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

/** Tells whether a text is the base64url of 32 bytes. */
function isKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = fromBase64Url(value);
  return bytes !== null && bytes.length === KEY_BYTES;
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
