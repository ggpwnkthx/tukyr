import { expect, test } from "bun:test";
import { loadIdentity, type Identity } from "../src/client/identity.ts";
import { SMALL_ORDER_KEYS } from "../src/client/keys.ts";
import {
  createInviteLink,
  openAcceptance,
  parseInviteLink,
  redemptionKey,
  sealAcceptance,
  type InviteLink,
} from "../src/client/invites.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import type { Failure, Outcome } from "../src/result.ts";

const ORIGIN = "https://gateway.test";

/**
 * A fixed invite: the identifier is the bytes 0 to 15 and the secret is the bytes 0 to 31.
 *
 * The two keys and the hash below were computed outside of this project, with
 * an implementation of HKDF-SHA-256 and SHA-256 that shares no code with the
 * library, so that the derivation of the redemption key and the form of its
 * hash are fixed values and not the output of the code that they check.
 */
const VECTOR_ID = "AAECAwQFBgcICQoLDA0ODw";
const VECTOR_SECRET = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const VECTOR_REDEMPTION_KEY = "klPC6j3TfV0DuewEbSBvPPegLLtQ7i3YEdv3eqaB8Ps";
const VECTOR_KEY_HASH = "bo7EqnTeGcQZfb0JaLkLN5GOv-rrEA3h1yXOSZpt0gE";
const VECTOR_ACCEPTANCE_KEY = "y13mohA7hID05hdGLudgqQFD1U0rX3uJBF80p4SZV0E";

/** A storage in the memory of the test. */
function memoryStore(): ClientStore {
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
  };
}

/** The identity of a client device with a storage of its own. */
async function client(account: string, deviceId: string): Promise<Identity> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  return expectValue(await loadIdentity(openSealedStore(memoryStore(), key), account, deviceId));
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** The bytes of a base64url text. */
function decode(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(text, "base64url"));
}

/** The JSON object after the character `#` of a link. */
function fragmentOf(link: string): Record<string, unknown> {
  const part = link.split("#")[1];
  if (part === undefined) throw new Error("The link has no fragment.");
  const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!isRecord(value)) throw new Error("The fragment is not an object.");
  return value;
}

/** A member of the fragment of a link, which is a text. */
function member(fragment: Record<string, unknown>, name: string): string {
  const value = fragment[name];
  if (typeof value !== "string") throw new Error("The fragment has no such text member.");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The base64url of the SHA-256 hash of the UTF-8 bytes of a redemption key. */
async function hashOfKey(key: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))).toString("base64url");
}

/** The public signature key of an identity, as the certificate names it. */
async function signatureKeyOf(identity: Identity): Promise<string> {
  const exported = await crypto.subtle.exportKey("jwk", identity.signatureKeys.publicKey);
  if (typeof exported.x !== "string") throw new Error("The key of the test has no member `x`.");
  return exported.x;
}

/** The certificate of a text, encrypted as an acceptance of the fixed invite with the fixed acceptance key. */
async function encryptForVector(link: InviteLink, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", decode(VECTOR_ACCEPTANCE_KEY), { name: "AES-GCM" }, false, [
    "encrypt",
  ]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = Buffer.concat([decode(link.id), decode(link.identityKey)]);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData },
    key,
    new TextEncoder().encode(text),
  );
  return Buffer.concat([nonce, new Uint8Array(sealed)]).toString("base64url");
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

test("IDN-19: the secret and the identity key stand only after the character #", async () => {
  const a1 = await client("a1", "d1");
  const created = await createInviteLink(ORIGIN, a1);

  const hash = created.link.indexOf("#");
  expect(created.link.slice(0, hash)).toBe("https://gateway.test/i");

  // The part after the character holds the version, the identifier, the account, the identity key and the secret.
  const fragment = fragmentOf(created.link);
  expect(Object.keys(fragment)).toEqual(["v", "id", "account", "identity_key", "secret"]);
  expect(fragment.v).toBe(1);
  expect(fragment.account).toBe("a1");
  expect(fragment.identity_key).toBe(a1.identityKey);
  expect(fragment.id).toBe(created.id);
  expect(decode(created.id)).toHaveLength(16);
  expect(decode(member(fragment, "secret"))).toHaveLength(32);

  // The part before the character holds neither of them, and so does nothing else of the link.
  const before = created.link.slice(0, hash);
  expect(before).not.toContain(a1.identityKey);
  expect(before).not.toContain(member(fragment, "secret"));
  expect(created.link).toBe(`${before}#${encode(fragment)}`);

  // The link reads back to its parts.
  expect(expectValue(parseInviteLink(created.link))).toEqual({
    origin: ORIGIN,
    id: created.id,
    account: "a1",
    identityKey: a1.identityKey,
    secret: member(fragment, "secret"),
  });

  // Every link has an identifier and a secret of its own.
  const second = await createInviteLink(ORIGIN, a1);
  expect(second.id).not.toBe(created.id);
  expect(member(fragmentOf(second.link), "secret")).not.toBe(member(fragment, "secret"));

  // An origin with a trailing slash gives the same link.
  expect((await createInviteLink(`${ORIGIN}/`, a1)).link.split("#")[0]).toBe("https://gateway.test/i");
});

test("IDN-20: the values for the gateway do not hold the secret", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  const created = await createInviteLink(ORIGIN, a1);
  const link = expectValue(parseInviteLink(created.link));

  // The redemption key and its hash are values of their own, and no request to the gateway holds the secret.
  const key = await redemptionKey(link);
  expect(key).toHaveLength(43);
  expect(key).not.toBe(link.secret);
  expect(created.keyHash).not.toBe(link.secret);
  expect(created.keyHash).not.toBe(key);
  expect(created.keyHash).toBe(await hashOfKey(key));
  const acceptance = await sealAcceptance(link, a2);
  expect(acceptance).not.toContain(link.secret);
  expect(acceptance).not.toContain(a2.certificate);
  const requests = JSON.stringify({
    create: { id: created.id, key_hash: created.keyHash },
    redemption: { key, acceptance },
  });
  expect(requests).not.toContain(link.secret);

  // Every invite has a redemption key of its own, and every acceptance other bytes.
  const second = expectValue(parseInviteLink((await createInviteLink(ORIGIN, a1)).link));
  expect(await redemptionKey(second)).not.toBe(key);
  expect(await sealAcceptance(link, a2)).not.toBe(acceptance);

  // The fixed invite gives the fixed redemption key, whose fixed hash is the `key_hash` of the gateway.
  const vector: InviteLink = { origin: ORIGIN, id: VECTOR_ID, account: "a1", identityKey: a1.identityKey, secret: VECTOR_SECRET };
  expect(await redemptionKey(vector)).toBe(VECTOR_REDEMPTION_KEY);
  expect(await hashOfKey(VECTOR_REDEMPTION_KEY)).toBe(VECTOR_KEY_HASH);
});

test("IDN-21: a wrong link is refused", async () => {
  const a1 = await client("a1", "d1");
  const created = await createInviteLink(ORIGIN, a1);
  const valid = fragmentOf(created.link);
  const withFragment = (fragment: unknown): string => `${ORIGIN}/i#${encode(fragment)}`;
  const { id, account, identity_key: identityKey, secret } = valid;

  const wrong = [
    // Another scheme.
    `http://gateway.test/i#${encode(valid)}`,
    // Another version.
    withFragment({ ...valid, v: 2 }),
    // An absent member.
    withFragment({ v: 1, id, account, secret }),
    withFragment({ v: 1, account, identity_key: identityKey, secret }),
    withFragment({ v: 1, id, identity_key: identityKey, secret }),
    withFragment({ v: 1, id, account, identity_key: identityKey }),
    withFragment({ id, account, identity_key: identityKey, secret }),
    // A member that is present and wrong.
    withFragment({ ...valid, v: "1" }),
    withFragment({ ...valid, account: "" }),
    withFragment({ ...valid, account: 1 }),
    withFragment({ ...valid, id: 1 }),
    withFragment({ ...valid, id: String(id).slice(0, -1) }),
    withFragment({ ...valid, id: `${String(id)}AA` }),
    withFragment({ ...valid, secret: "c2hvcnQ" }),
    withFragment({ ...valid, secret: `${String(secret)}=` }),
    withFragment({ ...valid, identity_key: "not-a-key" }),
    // A part after the character that is no JSON object in base64url.
    `${ORIGIN}/i#${encode("not json")}`,
    `${ORIGIN}/i#${encode([valid])}`,
    `${ORIGIN}/i#${encode(valid)}%`,
    `${ORIGIN}/i#`,
    // A text that is no link of an invite.
    `${ORIGIN}/i`,
    `${ORIGIN}/invite#${encode(valid)}`,
    `${ORIGIN}/i?page=2#${encode(valid)}`,
    `gateway.test/i#${encode(valid)}`,
    `https://user@gateway.test/i#${encode(valid)}`,
    "",
  ];
  for (const text of wrong) {
    const refused = expectFailure(parseInviteLink(text), "link");
    expect(refused.message).toBe("The invite link is not valid.");
  }

  // The link itself passes, and a link of another origin names that origin.
  expect(expectValue(parseInviteLink(created.link)).origin).toBe(ORIGIN);
  expect(expectValue(parseInviteLink(`https://other.test:8443/i#${encode(valid)}`)).origin).toBe(
    "https://other.test:8443",
  );
});

test("IDN-27: an acceptance needs the invite secret", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  const created = await createInviteLink(ORIGIN, a1);
  const link = expectValue(parseInviteLink(created.link));

  // The acceptance of `a2` opens with the secret of the link and gives the certificate of `a2`.
  const acceptance = await sealAcceptance(link, a2);
  expect(expectValue(await openAcceptance(link, "a2", acceptance))).toEqual({
    account: "a2",
    deviceId: "d2",
    identityKey: a2.identityKey,
    signatureKey: await signatureKeyOf(a2),
  });

  // The same acceptance does not open with the key of another secret.
  const other = expectValue(parseInviteLink((await createInviteLink(ORIGIN, a1)).link));
  const refused = expectFailure(await openAcceptance(other, "a2", acceptance), "acceptance");
  expect(refused.message).toBe("The acceptance does not belong to this invite.");
  expectFailure(await openAcceptance(link, "a2", await sealAcceptance(other, a2)), "acceptance");

  // The identifier is the salt and the identity key is the additional data of the key, so another
  // identifier or another identity key does not open the acceptance either.
  expectFailure(await openAcceptance({ ...link, id: other.id }, "a2", acceptance), "acceptance");
  expectFailure(await openAcceptance({ ...link, identityKey: a2.identityKey }, "a2", acceptance), "acceptance");

  // An acceptance whose bytes changed, that is too short, or that is no base64url text.
  const bytes = decode(acceptance);
  const last = bytes.length - 1;
  bytes[last] = (bytes[last] ?? 0) ^ 0xff;
  for (const text of [Buffer.from(bytes).toString("base64url"), acceptance.slice(0, -1), "", "not base64url"]) {
    expectFailure(await openAcceptance(link, "a2", text), "acceptance");
  }

  // The fixed invite: the acceptance opens with the fixed acceptance key, which the test holds,
  // only with the nonce first and the identifier and the identity key as the additional data.
  const vector: InviteLink = { origin: ORIGIN, id: VECTOR_ID, account: "a1", identityKey: a1.identityKey, secret: VECTOR_SECRET };
  const sealed = decode(await sealAcceptance(vector, a2));
  expect(sealed.subarray(0, 12)).toHaveLength(12);
  const key = await crypto.subtle.importKey("raw", decode(VECTOR_ACCEPTANCE_KEY), { name: "AES-GCM" }, false, [
    "decrypt",
  ]);
  const additionalData = Buffer.concat([decode(VECTOR_ID), decode(a1.identityKey)]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData },
    key,
    sealed.subarray(12),
  );
  expect(Buffer.from(plain).toString("utf8")).toBe(a2.certificate);
  expect(expectValue(await openAcceptance(vector, "a2", Buffer.from(sealed).toString("base64url"))).account).toBe("a2");
});

test("IDN-28: an acceptance of another account is refused", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  const a3 = await client("a3", "d3");
  const link = expectValue(parseInviteLink((await createInviteLink(ORIGIN, a1)).link));

  // The certificate of `a2` in a redemption of `a3`.
  const refused = expectFailure(await openAcceptance(link, "a3", await sealAcceptance(link, a2)), "acceptance");
  expect(refused.message).toBe("The acceptance does not belong to this invite.");

  // The other way round, and the account of the creator itself.
  expectFailure(await openAcceptance(link, "a2", await sealAcceptance(link, a3)), "acceptance");
  expectFailure(await openAcceptance(link, "a1", await sealAcceptance(link, a2)), "acceptance");

  // A text that is no device certificate is refused as well, whoever the redeemer is.
  const vector: InviteLink = { origin: ORIGIN, id: VECTOR_ID, account: "a1", identityKey: a1.identityKey, secret: VECTOR_SECRET };
  const texts = ["", "a connection token of the gateway", a2.certificate.slice(0, -1), `${a2.certificate}.`];
  for (const text of texts) {
    const acceptance = await encryptForVector(vector, text);
    expectFailure(await openAcceptance(vector, "a2", acceptance), "acceptance");
  }

  // The certificate of `a2` in a redemption of `a2` passes.
  expect(expectValue(await openAcceptance(link, "a2", await sealAcceptance(link, a2))).account).toBe("a2");
});

test("IDN-44: a link with a key of small order is refused", async () => {
  const a1 = await client("a1", "d1");
  const valid = { v: 1, id: VECTOR_ID, account: "a1", identity_key: a1.identityKey, secret: VECTOR_SECRET };

  // No encoding of a point of small order is the identity key of a link.
  for (const key of SMALL_ORDER_KEYS) {
    const identityKey = Buffer.from(key, "hex").toString("base64url");
    const refused = expectFailure(parseInviteLink(`${ORIGIN}/i#${encode({ ...valid, identity_key: identityKey })}`), "link");
    expect(refused.message).toBe("The invite link is not valid.");
  }

  // The key of the client is no key of small order, and the link with that key passes.
  expect(expectValue(parseInviteLink(`${ORIGIN}/i#${encode(valid)}`))).toEqual({
    origin: ORIGIN,
    id: VECTOR_ID,
    account: "a1",
    identityKey: a1.identityKey,
    secret: VECTOR_SECRET,
  });
});
