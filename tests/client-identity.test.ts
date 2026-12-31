import { expect, test } from "bun:test";
import { loadIdentity, readCertificate, type Identity } from "../src/client/identity.ts";
import { SMALL_ORDER_KEYS } from "../src/client/keys.ts";
import { openSealedStore, type ClientStore, type SealedStore } from "../src/client/store.ts";
import type { Failure, Outcome } from "../src/result.ts";

/** A storage in the memory of the test, whose raw bytes a test reads. */
interface MemoryStore extends ClientStore {
  raw(key: string): Uint8Array | null;
}

function memoryStore(): MemoryStore {
  const values = new Map<string, Uint8Array>();
  return {
    async read(key: string): Promise<Uint8Array | null> {
      return values.get(key) ?? null;
    },
    async write(key: string, value: Uint8Array): Promise<void> {
      values.set(key, value);
    },
    async remove(key: string): Promise<void> {
      values.delete(key);
    },
    async list(prefix: string): Promise<string[]> {
      return [...values.keys()].filter((key) => key.startsWith(prefix));
    },
    raw(key: string): Uint8Array | null {
      return values.get(key) ?? null;
    },
  };
}

/** A storage key for AES-256-GCM, which the test generates. */
async function storageKey(): Promise<CryptoKey> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  return key;
}

/** The raw bytes of the stored identity as text, in which a test searches for a value that must not be there. */
function rawText(store: MemoryStore): string {
  const raw = store.raw("identity");
  if (raw === null) throw new Error("The storage holds no identity.");
  return Buffer.from(raw).toString("latin1");
}

/** The base64url of bytes. */
function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** The bytes of a base64url text. */
function decode(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(text, "base64url"));
}

/** The public key of a key pair in base64url, which is the name of the key. */
async function publicKey(key: CryptoKey): Promise<string> {
  const exported = await crypto.subtle.exportKey("jwk", key);
  if (typeof exported.x !== "string") throw new Error("The key of the test has no member `x`.");
  return exported.x;
}

/** The payload and the signature of a certificate. */
function partsOf(certificate: string): { payload: string; signature: string } {
  const [payload, signature] = certificate.split(".");
  if (payload === undefined || signature === undefined) throw new Error("The certificate has no two parts.");
  return { payload, signature };
}

/** A certificate whose payload the key pair signs, whatever the payload is. */
async function signCertificate(pair: CryptoKeyPair, payload: unknown): Promise<string> {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  const prefix = Buffer.from("tukyr device certificate v1");
  const signed = Buffer.concat([prefix, Buffer.from([0]), Buffer.from(text, "utf8")]);
  const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, signed);
  return `${base64url(signed.subarray(prefix.length + 1))}.${base64url(new Uint8Array(signature))}`;
}

/** A certificate whose signature is the signature of the certificate with one byte changed. */
function withChangedSignature(certificate: string): string {
  const { payload, signature } = partsOf(certificate);
  const bytes = decode(signature);
  const last = bytes.length - 1;
  bytes[last] = (bytes[last] ?? 0) ^ 0xff;
  return `${payload}.${base64url(bytes)}`;
}

/** The prime p = 2^255 − 19 of the field of the curve of Ed25519. */
const FIELD = (1n << 255n) - 19n;

/** The order of the base point of the curve. */
const ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;

/** The parameter d = −121665/121666 of the curve equation −x² + y² = 1 + d·x²·y². */
const CURVE_D = (modulo(FIELD - 121665n) * power(121666n, FIELD - 2n)) % FIELD;

/** A point of the curve. */
interface Point {
  x: bigint;
  y: bigint;
}

/** The neutral point of the curve. */
const NEUTRAL: Point = { x: 0n, y: 1n };

/** The number of a field element between 0 and p − 1. */
function modulo(value: bigint): bigint {
  return ((value % FIELD) + FIELD) % FIELD;
}

/** The power of a field element. */
function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let factor = modulo(base);
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if ((rest & 1n) === 1n) result = (result * factor) % FIELD;
    factor = (factor * factor) % FIELD;
  }
  return result;
}

/** The sum of two points of the curve. */
function add(first: Point, second: Point): Point {
  const product = (CURVE_D * first.x * second.x * first.y * second.y) % FIELD;
  return {
    x: (modulo(first.x * second.y + second.x * first.y) * power(1n + product, FIELD - 2n)) % FIELD,
    y: (modulo(first.y * second.y + first.x * second.x) * power(1n - product, FIELD - 2n)) % FIELD,
  };
}

/** The multiple of a point of the curve. */
function times(factor: bigint, point: Point): Point {
  let result = NEUTRAL;
  for (let rest = factor; rest > 0n; rest >>= 1n) {
    if ((rest & 1n) === 1n) result = add(result, point);
    point = add(point, point);
  }
  return result;
}

/** Tells whether two points are the same point. */
function samePoint(first: Point, second: Point): boolean {
  return first.x === second.x && first.y === second.y;
}

/**
 * The point of the 32 bytes of an encoding, or `null` if no point of the curve
 * has that y. The sign bit tells the even x from the odd x, and a point whose
 * x is 0 has an encoding with each value of the bit.
 */
function decodePoint(bytes: Uint8Array): Point | null {
  let y = 0n;
  for (let index = 31; index >= 0; index -= 1) y = (y << 8n) | BigInt(bytes[index] ?? 0);
  const sign = (y >> 255n) & 1n;
  y &= (1n << 255n) - 1n;
  // The curve equation gives x² = (y² − 1) / (d·y² + 1).
  const square = (modulo(y * y - 1n) * power(modulo(CURVE_D * y * y + 1n), FIELD - 2n)) % FIELD;
  let x = power(square, (FIELD + 3n) / 8n);
  if (modulo(x * x) !== square) {
    // A square root of −1 turns the other square root into the root.
    x = (x * power(2n, (FIELD - 1n) / 4n)) % FIELD;
    if (modulo(x * x) !== square) return null;
  }
  if (x !== 0n && (x & 1n) !== sign) x = FIELD - x;
  return { x, y };
}

/** The 32 bytes of the encoding of a point with a value of y and a sign bit. */
function encodePoint(y: bigint, sign: bigint): Uint8Array {
  const bytes = new Uint8Array(32);
  let rest = y | (sign << 255n);
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return bytes;
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectValue<T>(outcome: Outcome<T>): T {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("IDN-1: the identity key stays the same after a second start", async () => {
  const store = memoryStore();
  const key = await storageKey();
  const first = expectValue(await loadIdentity(openSealedStore(store, key), "a1", "d1"));
  const second = expectValue(await loadIdentity(openSealedStore(store, key), "a1", "d1"));

  expect(first.account).toBe("a1");
  expect(first.deviceId).toBe("d1");
  expect(second.identityKey).toBe(first.identityKey);
  expect(await publicKey(second.signatureKeys.publicKey)).toBe(await publicKey(first.signatureKeys.publicKey));
  expect(second.certificate).toBe(first.certificate);

  // The identity is the six members of its interface and no private identity key.
  expect(Object.keys(first).sort()).toEqual(["account", "certificate", "deviceId", "identityKey", "sign", "signatureKeys"]);

  // The stored record is encrypted: its raw bytes hold neither the account nor a key.
  const raw = rawText(store);
  expect(raw).not.toContain("a1");
  expect(raw).not.toContain(first.identityKey);
  expect(raw).not.toContain(await publicKey(first.signatureKeys.publicKey));

  // An empty storage gives another identity key and another signature key.
  const other = expectValue(await loadIdentity(openSealedStore(memoryStore(), await storageKey()), "a1", "d1"));
  expect(other.identityKey).not.toBe(first.identityKey);
  expect(await publicKey(other.signatureKeys.publicKey)).not.toBe(await publicKey(first.signatureKeys.publicKey));
  expect(other.certificate).not.toBe(first.certificate);
});

test("IDN-2: a changed certificate is refused", async () => {
  const identity = expectValue(await loadIdentity(openSealedStore(memoryStore(), await storageKey()), "a1", "d1"));
  const { payload, signature } = partsOf(identity.certificate);

  // The signature is valid for the identity key over the fixed text, one zero byte and the payload.
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: identity.identityKey },
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  const prefix = Buffer.from("tukyr device certificate v1");
  const signed = Buffer.concat([prefix, Buffer.from([0]), decode(payload)]);
  expect(await crypto.subtle.verify({ name: "Ed25519" }, key, decode(signature), signed)).toBe(true);

  // One changed byte of the signature, and one changed byte of the payload.
  const refused = expectFailure(await readCertificate(withChangedSignature(identity.certificate)), "certificate");
  expect(refused.message).toBe("The device certificate is not valid.");
  const payloadBytes = decode(payload);
  const last = payloadBytes.length - 2;
  payloadBytes[last] = (payloadBytes[last] ?? 0) ^ 0x01;
  expectFailure(await readCertificate(`${base64url(payloadBytes)}.${signature}`), "certificate");

  // The form of the certificate, with payloads that a key pair of the test signs.
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const x = await publicKey(pair.publicKey);
  const valid = { v: 1, account: "a1", device_id: "d1", identity_key: x, signature_key: x };
  const statement = expectValue(await readCertificate(await signCertificate(pair, valid)));
  expect(statement).toEqual({ account: "a1", deviceId: "d1", identityKey: x, signatureKey: x });
  const faulty: unknown[] = [
    { ...valid, v: 2 },
    { ...valid, v: "1" },
    { ...valid, account: "" },
    { ...valid, device_id: "" },
    { ...valid, account: 1 },
    { ...valid, identity_key: `${x}AA` },
    { ...valid, identity_key: x.slice(0, -1) },
    { ...valid, signature_key: "" },
    { ...valid, signature_key: null },
    { account: "a1", device_id: "d1", identity_key: x, signature_key: x },
    { ...valid, extra: "member" },
    { device_id: "d1", v: 1, account: "a1", identity_key: x, signature_key: x },
    JSON.stringify(valid, null, 1),
    // The same statement with another JSON form of the version and of the account.
    JSON.stringify(valid).replace('"v":1', '"v":1.0').replace('"account":"a1"', '"account":"a\\u0061"'),
    "not json",
    [valid],
  ];
  for (const payloadValue of faulty) {
    expectFailure(await readCertificate(await signCertificate(pair, payloadValue)), "certificate");
  }

  // A payload whose signature is not 64 bytes, a part that is not base64url, and a text that is no certificate.
  const short = decode(signature).subarray(0, 63);
  const malformed = [
    `${payload}.${base64url(short)}`,
    `${payload}.`,
    `.${signature}`,
    `${payload}.${signature}=`,
    `${payload}.${signature}.${signature}`,
    `${payload}${signature}`,
    `${payload}.${signature.slice(0, -1)}!`,
    "",
    "not-a-certificate",
    identity.certificate.replace(".", ""),
  ];
  for (const text of malformed) {
    expectFailure(await readCertificate(text), "certificate");
  }

  // A certificate that another key pair signed for the key of the payload is refused.
  const other = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in other)) throw new Error("The key of the test is not a key pair.");
  const forged = await signCertificate(other, { ...valid, identity_key: identity.identityKey });
  expectFailure(await readCertificate(forged), "certificate");
});

test("IDN-3: the certificate names the account, the device and the keys", async () => {
  const identity: Identity = expectValue(
    await loadIdentity(openSealedStore(memoryStore(), await storageKey()), "a1", "d1"),
  );

  const certificate = expectValue(await readCertificate(identity.certificate));
  expect(certificate).toEqual({
    account: "a1",
    deviceId: "d1",
    identityKey: identity.identityKey,
    signatureKey: await publicKey(identity.signatureKeys.publicKey),
  });
  expect(certificate.identityKey).not.toBe(certificate.signatureKey);

  // The payload holds the version and the four members in their order.
  const { payload } = partsOf(identity.certificate);
  const value: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  expect(value).toEqual({
    v: 1,
    account: "a1",
    device_id: "d1",
    identity_key: identity.identityKey,
    signature_key: certificate.signatureKey,
  });
  expect(Object.keys(value as object)).toEqual(["v", "account", "device_id", "identity_key", "signature_key"]);

  // The identity key is 32 bytes, and `sign` signs with the signature key that the certificate names.
  expect(decode(identity.identityKey)).toHaveLength(32);
  const bytes = new TextEncoder().encode("a message of the device");
  const signature = decode(await identity.sign(bytes));
  expect(signature).toHaveLength(64);
  expect(await crypto.subtle.verify({ name: "Ed25519" }, identity.signatureKeys.publicKey, signature, bytes)).toBe(true);

  // Another device of another account gets a certificate of its own.
  const other = expectValue(await loadIdentity(openSealedStore(memoryStore(), await storageKey()), "a2", "d2"));
  expect(expectValue(await readCertificate(other.certificate))).toEqual({
    account: "a2",
    deviceId: "d2",
    identityKey: other.identityKey,
    signatureKey: await publicKey(other.signatureKeys.publicKey),
  });
});

test("IDN-1: the storage of another account is refused", async () => {
  const store = memoryStore();
  const key = await storageKey();
  const sealed: SealedStore = openSealedStore(store, key);
  const a1 = expectValue(await loadIdentity(sealed, "a1", "d1"));

  const refused = expectFailure(await loadIdentity(sealed, "a2", "d2"), "account");
  expect(refused.message).toBe("The storage belongs to another account.");

  // The refusal changed nothing: the storage still gives the identity of `a1`.
  expect(expectValue(await loadIdentity(sealed, "a1", "d1")).identityKey).toBe(a1.identityKey);

  // The same account and another device identifier get a certificate for that device with the keys of `a1`.
  const sameAccount = expectValue(await loadIdentity(sealed, "a1", "d2"));
  expect(sameAccount.identityKey).toBe(a1.identityKey);
  expect(expectValue(await readCertificate(sameAccount.certificate)).deviceId).toBe("d2");

  // A storage of its own gives `a2` an identity of its own.
  const a2 = expectValue(await loadIdentity(openSealedStore(memoryStore(), await storageKey()), "a2", "d2"));
  expect(a2.identityKey).not.toBe(a1.identityKey);

  // A stored value that is no identity is refused, and a storage that fails gives the kind `unknown`.
  const corrupt = memoryStore();
  expect(expectValue(await openSealedStore(corrupt, key).write("identity", JSON.stringify({ account: "a1" })))).toBeUndefined();
  expectFailure(await loadIdentity(openSealedStore(corrupt, key), "a1", "d1"), "identity");
  const failing = openSealedStore(
    {
      ...memoryStore(),
      read: async (): Promise<never> => {
        throw new Error("The storage of the test fails.");
      },
    },
    key,
  );
  const read = await loadIdentity(failing, "a1", "d1");
  expect(read.ok).toBe(false);
  if (read.kind !== "unknown") throw new Error("The result is not an unknown outcome.");
  expect(read.cause).toBe("The storage did not complete the operation.");
});

test("IDN-44: a key of small order is refused", async () => {
  // The list of the library is the complete set of the encodings of the points of small order.
  const points: Point[] = [];
  for (const key of SMALL_ORDER_KEYS) {
    const bytes = Buffer.from(key, "hex");
    expect(bytes).toHaveLength(32);
    const point = decodePoint(bytes);
    if (point === null) throw new Error("An encoding of the list is no point of the curve.");
    // The point is on the curve, and eight times the point is the neutral point.
    expect(modulo(point.y * point.y - point.x * point.x)).toBe(modulo(1n + CURVE_D * point.x * point.x * point.y * point.y));
    expect(samePoint(times(8n, point), NEUTRAL)).toBe(true);
    // An encoding whose y is below p is the canonical encoding of its point.
    if (point.y < FIELD) points.push(point);
  }

  // The canonical encodings give the eight points of the torsion, and the eight points are closed under
  // addition. The group of the curve has 8·l elements and l is prime, so they are all its points whose
  // order divides 8.
  expect(new Set(points.map((point) => `${point.x},${point.y}`)).size).toBe(8);
  for (const first of points) {
    for (const second of points) {
      const sum = add(first, second);
      expect(points.some((point) => samePoint(point, sum))).toBe(true);
    }
  }

  // Every encoding of these points is in the list: both values of the sign bit, and y + p where y + p is
  // below 2^255. The encodings whose x is 0 have both values of the sign bit for the same point.
  const encodings = new Set<string>();
  for (const point of points) {
    for (const y of [point.y, point.y + FIELD]) {
      for (const sign of [0n, 1n]) {
        if (y < 1n << 255n) encodings.add(Buffer.from(encodePoint(y, sign)).toString("hex"));
      }
    }
  }
  expect(encodings.size).toBe(14);
  expect([...encodings].sort()).toEqual([...SMALL_ORDER_KEYS].sort());

  // A key pair of the test signs a payload with any key in it.
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const x = await publicKey(pair.publicKey);
  const statement = { v: 1, account: "a1", device_id: "d1", identity_key: x, signature_key: x };

  // No encoding of the list is an identity key or a signature key of a certificate.
  for (const key of SMALL_ORDER_KEYS) {
    const text = base64url(Buffer.from(key, "hex"));
    const refused = expectFailure(
      await readCertificate(await signCertificate(pair, { ...statement, identity_key: text })),
      "certificate",
    );
    expect(refused.message).toBe("The device certificate is not valid.");
    expectFailure(await readCertificate(await signCertificate(pair, { ...statement, signature_key: text })), "certificate");
  }

  // The forgery without a private key: the neutral point as identity key and the bytes 1, 0, 0, … as
  // signature, which the verification of the runtime accepts for that key.
  const neutral = base64url(Buffer.from(SMALL_ORDER_KEYS[0] ?? "", "hex"));
  const signature = new Uint8Array(64);
  signature[0] = 1;
  const forged = `${base64url(Buffer.from(JSON.stringify({ ...statement, identity_key: neutral })))}.${base64url(signature)}`;
  expectFailure(await readCertificate(forged), "certificate");

  // The base point of the curve is no point of small order: its order is l, so the list holds no
  // encoding of it.
  const base = decodePoint(encodePoint((4n * power(5n, FIELD - 2n)) % FIELD, 0n));
  if (base === null) throw new Error("The base point is no point of the curve.");
  expect(samePoint(times(8n, base), NEUTRAL)).toBe(false);
  expect(samePoint(times(ORDER, base), NEUTRAL)).toBe(true);
  expect(SMALL_ORDER_KEYS).not.toContain(Buffer.from(encodePoint(base.y, 0n)).toString("hex"));

  // A key that the runtime generates is no key of small order: its certificate passes.
  expect(expectValue(await readCertificate(await signCertificate(pair, statement)))).toEqual({
    account: "a1",
    deviceId: "d1",
    identityKey: x,
    signatureKey: x,
  });
});

test("IDN-1: two first starts at the same moment give one identity key", async () => {
  const store = memoryStore();
  const key = await storageKey();
  const sealed = openSealedStore(store, key);

  // Three starts of a client on an empty storage at the same moment: two over one sealed storage, one over
  // a second sealed storage of the same storage of bytes.
  const [first, second, third] = await Promise.all([
    loadIdentity(sealed, "a1", "d1"),
    loadIdentity(sealed, "a1", "d2"),
    loadIdentity(openSealedStore(store, key), "a1", "d3"),
  ]);
  const d1 = expectValue(first);
  const d2 = expectValue(second);
  const d3 = expectValue(third);
  const signatureKey = await publicKey(d1.signatureKeys.publicKey);

  // Every start got the same identity key and the same signature key, and the certificate of its own device.
  expect(d2.identityKey).toBe(d1.identityKey);
  expect(d3.identityKey).toBe(d1.identityKey);
  expect(await publicKey(d2.signatureKeys.publicKey)).toBe(signatureKey);
  expect(await publicKey(d3.signatureKeys.publicKey)).toBe(signatureKey);
  expect(expectValue(await readCertificate(d1.certificate))).toEqual({ account: "a1", deviceId: "d1", identityKey: d1.identityKey, signatureKey });
  expect(expectValue(await readCertificate(d2.certificate))).toEqual({ account: "a1", deviceId: "d2", identityKey: d1.identityKey, signatureKey });
  expect(expectValue(await readCertificate(d3.certificate))).toEqual({ account: "a1", deviceId: "d3", identityKey: d1.identityKey, signatureKey });

  // The storage holds the keys that every caller uses: a later start reads them, and the device of a later
  // start signs with the identity key of the first start.
  const later = expectValue(await loadIdentity(openSealedStore(store, key), "a1", "d1"));
  expect(later.identityKey).toBe(d1.identityKey);
  expect(later.certificate).toBe(d1.certificate);
  const bytes = new TextEncoder().encode("a message of the device");
  const leafKey = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: signatureKey }, { name: "Ed25519" }, false, ["verify"]);
  expect(await crypto.subtle.verify({ name: "Ed25519" }, leafKey, decode(await later.sign(bytes)), bytes)).toBe(true);

  // The certificate that a start gives is valid for the identity key of the storage: a leaf of another
  // device with the signature key of this identity passes the check of the stored key.
  const identityKey = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: later.identityKey }, { name: "Ed25519" }, false, ["verify"]);
  const { payload, signature } = partsOf(d3.certificate);
  const prefix = Buffer.from("tukyr device certificate v1");
  const signed = Buffer.concat([prefix, Buffer.from([0]), decode(payload)]);
  expect(await crypto.subtle.verify({ name: "Ed25519" }, identityKey, decode(signature), signed)).toBe(true);

  // A start whose storage fails does not hold up the next start: the next start makes the identity.
  let fails = true;
  const flaky = openSealedStore(
    {
      ...memoryStore(),
      read: async (name: string): Promise<Uint8Array | null> => {
        if (fails) {
          fails = false;
          throw new Error("The storage of the test fails.");
        }
        return store.read(name);
      },
    },
    key,
  );
  const [failed, made] = await Promise.all([loadIdentity(flaky, "a1", "d1"), loadIdentity(flaky, "a1", "d2")]);
  expect(failed.ok).toBe(false);
  if (failed.kind !== "unknown") throw new Error("The result is not an unknown outcome.");
  expect(made.ok).toBe(true);
  expect(expectValue(await loadIdentity(openSealedStore(store, key), "a1", "d1")).identityKey).toBe(d1.identityKey);
});
