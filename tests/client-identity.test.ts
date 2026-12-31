import { expect, test } from "bun:test";
import { loadIdentity, readCertificate, type Identity } from "../src/client/identity.ts";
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
