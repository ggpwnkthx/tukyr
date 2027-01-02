import { expect, test } from "bun:test";
import { createIssuerKeys } from "../src/auth/issuer.ts";
import { createGatewayKey } from "../src/auth/minted.ts";
import { verifyToken } from "../src/auth/tokens.ts";
import { checkMember, openContactBook, safetyNumber, type Contact, type ContactBook } from "../src/client/contacts.ts";
import { loadIdentity, type Identity } from "../src/client/identity.ts";
import { SMALL_ORDER_KEYS } from "../src/client/keys.ts";
import { createInviteLink, openAcceptance, parseInviteLink, sealAcceptance } from "../src/client/invites.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { createTestEnv } from "./fixtures/env.ts";
import { createTestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const GATEWAY_ISSUER = "https://gateway.test";

/** A client device of the test: its identity, its contact book and the storage that holds both. */
interface Client {
  identity: Identity;
  book: ContactBook;
  store: ClientStore;
  key: CryptoKey;
}

async function client(account: string, deviceId: string): Promise<Client> {
  const store = memoryStore();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  const identity = expectValue(await loadIdentity(openSealedStore(store, key), account, deviceId));
  return { identity, book: openContactBook(openSealedStore(store, key)), store, key };
}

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

/** A storage in the memory of the test that can hold one read. */
interface HoldingStore extends ClientStore {
  /** Makes the next read wait, and gives a promise that is fulfilled when that read waits. */
  hold(): Promise<void>;
  /** Lets the held read go on. */
  release(): void;
}

/**
 * A storage that holds the next read: the read takes the value that the storage
 * has when it starts, tells the test that it waits, and gives the value after
 * the test released it.
 */
function holdingStore(): HoldingStore {
  const values = new Map<string, Uint8Array>();
  let held = false;
  let entered: () => void = () => undefined;
  let released: () => void = () => undefined;
  return {
    async read(key: string): Promise<Uint8Array | null> {
      const value = values.get(key) ?? null;
      if (held) {
        held = false;
        entered();
        await new Promise<void>((resolve) => {
          released = resolve;
        });
      }
      return value;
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
    hold(): Promise<void> {
      held = true;
      return new Promise<void>((resolve) => {
        entered = resolve;
      });
    },
    release(): void {
      released();
    },
  };
}

/** A client device of the test whose storage can hold one read: its identity and two books over its storage. */
interface HoldingClient {
  identity: Identity;
  /** The book over the first sealed storage of the storage. */
  first: ContactBook;
  /** The book over a second sealed storage of the same storage of bytes. */
  second: ContactBook;
  store: HoldingStore;
}

async function holdingClient(account: string, deviceId: string): Promise<HoldingClient> {
  const store = holdingStore();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  const identity = expectValue(await loadIdentity(openSealedStore(store, key), account, deviceId));
  return {
    identity,
    first: openContactBook(openSealedStore(store, key)),
    second: openContactBook(openSealedStore(store, key)),
    store,
  };
}

/** The contact of an account, which the book must hold. */
async function contactOf(book: ContactBook, account: string): Promise<Contact> {
  const contact = expectValue(await book.read(account));
  if (contact === null) throw new Error("The account is no contact.");
  return contact;
}

/** The signature key of an identity, as its certificate names it. */
async function signatureKeyOf(identity: Identity): Promise<string> {
  const exported = await crypto.subtle.exportKey("jwk", identity.signatureKeys.publicKey);
  if (typeof exported.x !== "string") throw new Error("The key of the test has no member `x`.");
  return exported.x;
}

/** The contact of an account in the state `invited` with its pinned key. */
function invited(account: string, identityKey: string): Contact {
  return { account, identityKey, state: "invited", presentedKey: null };
}

/**
 * One link from the first client to the second: the second pins the first from
 * the link, and the first pins the second from the acceptance.
 */
async function trade(first: Client, second: Client): Promise<void> {
  const link = expectValue(parseInviteLink((await createInviteLink(ORIGIN, first.identity)).link));
  expectValue(await second.book.pin(link.account, link.identityKey, "invited"));
  const acceptance = await sealAcceptance(link, second.identity);
  const certificate = expectValue(await openAcceptance(link, second.identity.account, acceptance));
  expectValue(await first.book.pin(certificate.account, certificate.identityKey, "invited"));
}

/** A certificate whose signature is the signature of the certificate with one byte changed. */
function withChangedSignature(certificate: string): string {
  const parts = certificate.split(".");
  const signature = Buffer.from(parts[1] ?? "", "base64url");
  const last = signature.length - 1;
  signature[last] = (signature[last] ?? 0) ^ 0xff;
  return [parts[0], signature.toString("base64url")].join(".");
}

/** A certificate whose payload is the payload of the certificate with one byte changed. */
function withChangedPayload(certificate: string): string {
  const parts = certificate.split(".");
  const payload = Buffer.from(parts[0] ?? "", "base64url");
  const last = payload.length - 2;
  payload[last] = (payload[last] ?? 0) ^ 0x01;
  return [payload.toString("base64url"), parts[1]].join(".");
}

/** A certificate whose payload the key pair signs, whatever the payload is. */
async function signCertificate(pair: CryptoKeyPair, payload: unknown): Promise<string> {
  const prefix = Buffer.from("tukyr device certificate v1");
  const signed = Buffer.concat([prefix, Buffer.from([0]), Buffer.from(JSON.stringify(payload), "utf8")]);
  const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, signed);
  return `${signed.subarray(prefix.length + 1).toString("base64url")}.${Buffer.from(signature).toString("base64url")}`;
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

test("IDN-5: a leaf without a valid certificate is refused", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await trade(a1, a2);
  const key = await signatureKeyOf(a2.identity);

  // The leaf of `a2` with its certificate and its signature key passes.
  expect(expectValue(await checkMember(a1.book, a2.identity.certificate, key))).toEqual(invited("a2", a2.identity.identityKey));

  // An empty credential, and a certificate with one changed byte.
  const refused = expectFailure(await checkMember(a1.book, "", key), "certificate");
  expect(refused.message).toBe("The device certificate is not valid.");
  expectFailure(await checkMember(a1.book, withChangedSignature(a2.identity.certificate), key), "certificate");
  expectFailure(await checkMember(a1.book, withChangedPayload(a2.identity.certificate), key), "certificate");

  // Texts that are no certificate: a JSON Web Token, a bare signature key, a certificate without its signature.
  const [payload, signature] = a2.identity.certificate.split(".");
  for (const credential of [
    `${Buffer.from(JSON.stringify({ typ: "at+jwt", alg: "EdDSA" })).toString("base64url")}.${payload}.${signature}`,
    key,
    `${payload}.`,
    "not-a-certificate",
  ]) {
    expectFailure(await checkMember(a1.book, credential, key), "certificate");
  }

  // No refused leaf changed the contact.
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", a2.identity.identityKey));
});

test("IDN-6: a leaf with the certificate of another device is refused", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  const a3 = await client("a3", "d3");
  await trade(a1, a2);
  const keyOfD2 = await signatureKeyOf(a2.identity);
  const keyOfD3 = await signatureKeyOf(a3.identity);

  // The certificate of `d2` with the signature key of `d3`.
  const refused = expectFailure(await checkMember(a1.book, a2.identity.certificate, keyOfD3), "leaf_key");
  expect(refused.message).toBe("The certificate names another signature key.");

  // The same certificate with the signature key that it names passes, and a leaf without a signature key does not.
  expect(expectValue(await checkMember(a1.book, a2.identity.certificate, keyOfD2)).account).toBe("a2");
  expectFailure(await checkMember(a1.book, a2.identity.certificate, ""), "leaf_key");
  expectFailure(await checkMember(a1.book, a2.identity.certificate, `${keyOfD2}=`), "leaf_key");

  // The check of the leaf key comes first: the certificate of `d3` with a wrong signature key is no leaf of `a3`.
  expectFailure(await checkMember(a1.book, a3.identity.certificate, keyOfD2), "leaf_key");
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", a2.identity.identityKey));
  expect(expectValue(await a1.book.read("a3"))).toBeNull();
});

test("IDN-7 IDN-34: another identity key sets the contact to changed", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await trade(a1, a2);

  // A new client for `a2` with an empty storage has another identity key.
  const lost = await client("a2", "d2");
  expect(lost.identity.identityKey).not.toBe(a2.identity.identityKey);
  const refused = expectFailure(
    await checkMember(a1.book, lost.identity.certificate, await signatureKeyOf(lost.identity)),
    "changed_key",
  );
  expect(refused.message).toBe("The identity key of the contact changed.");
  expect(await contactOf(a1.book, "a2")).toEqual({
    account: "a2",
    identityKey: a2.identity.identityKey,
    state: "changed",
    presentedKey: lost.identity.identityKey,
  });

  // The leaf of the pinned key still passes, and the contact keeps its state.
  const pinned = expectValue(await checkMember(a1.book, a2.identity.certificate, await signatureKeyOf(a2.identity)));
  expect(pinned.identityKey).toBe(a2.identity.identityKey);
  expect(pinned.state).toBe("changed");

  // A third key is refused as well and becomes the presented key. The pinned key stays.
  const third = await client("a2", "d2");
  expectFailure(await checkMember(a1.book, third.identity.certificate, await signatureKeyOf(third.identity)), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual({
    account: "a2",
    identityKey: a2.identity.identityKey,
    state: "changed",
    presentedKey: third.identity.identityKey,
  });

  // The confirmation of the pinned key keeps the pinned key and ends the state `changed`.
  expect(expectValue(await a1.book.verify("a2", a2.identity.identityKey))).toEqual({
    account: "a2",
    identityKey: a2.identity.identityKey,
    state: "verified",
    presentedKey: null,
  });
  expectFailure(await checkMember(a1.book, lost.identity.certificate, await signatureKeyOf(lost.identity)), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual({
    account: "a2",
    identityKey: a2.identity.identityKey,
    state: "changed",
    presentedKey: lost.identity.identityKey,
  });

  // The other book knows nothing of the new key.
  expect(await contactOf(a2.book, "a1")).toEqual(invited("a1", a1.identity.identityKey));
});

test("IDN-8: a token that the gateway signed is no evidence", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await trade(a1, a2);

  // The gateway mints a connection token for `a2`, and its own check of connection tokens accepts the token.
  const clock: Clock = { now: () => NOW };
  const issuer = await createTestIssuer(clock);
  const environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  try {
    const loaded = loadConfig(environment.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
    const keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
    expect((await keys.refresh()).ok).toBe(true);
    const gateway = await createGatewayKey(GATEWAY_ISSUER);
    const member = await createMemberKey();
    const token = expectValue(
      await gateway.mint(
        { subject: "a2", audience: "tukyr", scope: "tukyr", jkt: member.thumbprint, expiresAt: NOW + 600 },
        clock,
      ),
    );
    const claims = expectValue(await verifyToken(token, loaded.value, { ...keys, own: gateway }, clock));
    expect(claims.subject).toBe("a2");

    // The token is no device certificate, whatever the signature key of the leaf is.
    const refused = expectFailure(await checkMember(a1.book, token, await signatureKeyOf(a2.identity)), "certificate");
    expect(refused.message).toBe("The device certificate is not valid.");
    expectFailure(await checkMember(a1.book, token, member.thumbprint), "certificate");
    expectFailure(await checkMember(a1.book, `Bearer ${token}`, member.thumbprint), "certificate");
  } finally {
    await issuer.close();
    environment.cleanup();
  }

  // The token made no contact and changed no contact.
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", a2.identity.identityKey));
  expect(expectValue(await a1.book.read("a3"))).toBeNull();
});

test("IDN-33: one link gives both identity keys", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");

  const link = expectValue(parseInviteLink((await createInviteLink(ORIGIN, a1.identity)).link));
  expect(link.account).toBe("a1");
  expect(link.identityKey).toBe(a1.identity.identityKey);

  // `a2` pins `a1` from the link.
  expect(expectValue(await a2.book.pin(link.account, link.identityKey, "invited"))).toEqual(
    invited("a1", a1.identity.identityKey),
  );

  // `a1` pins `a2` from the acceptance of the redemption of `a2`.
  const certificate = expectValue(await openAcceptance(link, "a2", await sealAcceptance(link, a2.identity)));
  expect(certificate.account).toBe("a2");
  expect(certificate.identityKey).toBe(a2.identity.identityKey);
  expect(expectValue(await a1.book.pin(certificate.account, certificate.identityKey, "invited"))).toEqual(
    invited("a2", a2.identity.identityKey),
  );

  // Each book holds the key of the other in the state `invited`, and each accepts the leaf of the other.
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", a2.identity.identityKey));
  expect(await contactOf(a2.book, "a1")).toEqual(invited("a1", a1.identity.identityKey));
  expect(expectValue(await checkMember(a1.book, a2.identity.certificate, await signatureKeyOf(a2.identity))).account).toBe("a2");
  expect(expectValue(await checkMember(a2.book, a1.identity.certificate, await signatureKeyOf(a1.identity))).account).toBe("a1");

  // An acceptance that is not for the redeemer pins nothing.
  const other = await client("a3", "d3");
  const third = expectValue(parseInviteLink((await createInviteLink(ORIGIN, a1.identity)).link));
  const acceptance = await sealAcceptance(third, other.identity);
  expectFailure(await openAcceptance(third, "a2", acceptance), "acceptance");
  expect(expectValue(await a1.book.read("a3"))).toBeNull();
  expect(expectValue(await other.book.read("a1"))).toBeNull();

  // The contacts are in the encrypted storage: a second start of a book reads them.
  const restarted = openContactBook(openSealedStore(a1.store, a1.key));
  expect(await contactOf(restarted, "a2")).toEqual(invited("a2", a2.identity.identityKey));
  expect(expectValue(await restarted.read("a1"))).toBeNull();
});

test("IDN-36: a pinned key changes only after a link or a confirmation", async () => {
  const a1 = await client("a1", "d1");
  const devices = await Promise.all([
    client("a2", "d1"),
    client("a2", "d2"),
    client("a2", "d3"),
    client("a2", "d4"),
    client("a2", "d5"),
  ]);
  const [k0, k1, k2, k3, k4] = devices.map((device) => device.identity.identityKey);
  if (k0 === undefined || k1 === undefined || k2 === undefined || k3 === undefined || k4 === undefined) {
    throw new Error("The test has no five identity keys.");
  }
  expectValue(await a1.book.pin("a2", k0, "invited"));

  // Five presentations of other keys keep the pinned key.
  for (const key of [k1, k1, k2, k1, k2]) {
    expect(expectValue(await a1.book.present("a2", key))).toEqual({
      account: "a2",
      identityKey: k0,
      state: "changed",
      presentedKey: key,
    });
  }
  expect(await contactOf(a1.book, "a2")).toEqual({ account: "a2", identityKey: k0, state: "changed", presentedKey: k2 });

  // An introduction replaces no key and lowers no state.
  expect(expectValue(await a1.book.pin("a2", k3, "introduced"))).toEqual({
    account: "a2",
    identityKey: k0,
    state: "changed",
    presentedKey: k2,
  });

  // A confirmation of the presented key pins it.
  expect(expectValue(await a1.book.verify("a2", k2))).toEqual({ account: "a2", identityKey: k2, state: "verified", presentedKey: null });

  // An introduction lowers no state, and a link with the same key keeps the state `verified`.
  expect(expectValue(await a1.book.pin("a2", k0, "introduced"))).toEqual({
    account: "a2",
    identityKey: k2,
    state: "verified",
    presentedKey: null,
  });
  expect(expectValue(await a1.book.pin("a2", k2, "invited"))).toEqual({
    account: "a2",
    identityKey: k2,
    state: "verified",
    presentedKey: null,
  });

  // The confirmed key stays through five presentations of another key. The contact keeps the state
  // `changed` until the person confirms, also when the pinned key is presented again.
  for (let round = 0; round < 5; round++) {
    expectValue(await a1.book.present("a2", k4));
  }
  expect(expectValue(await a1.book.present("a2", k2))).toEqual({
    account: "a2",
    identityKey: k2,
    state: "changed",
    presentedKey: k4,
  });
  expect(expectValue(await a1.book.pin("a2", k0, "introduced"))).toEqual({
    account: "a2",
    identityKey: k2,
    state: "changed",
    presentedKey: k4,
  });
  expect(await contactOf(a1.book, "a2")).toEqual({ account: "a2", identityKey: k2, state: "changed", presentedKey: k4 });

  // No state but `invited` and `introduced` is a pin.
  for (const state of ["verified", "changed", "introduced ", "Invited", ""]) {
    expectFailure(await a1.book.pin("a2", k0, state), "state");
  }
  expect((await contactOf(a1.book, "a2")).identityKey).toBe(k2);

  // A link for a changed contact makes the contact `invited`, also with the key that is pinned.
  expect(expectValue(await a1.book.pin("a2", k2, "invited"))).toEqual(invited("a2", k2));
  expect(expectValue(await a1.book.pin("a2", k2, "invited"))).toEqual(invited("a2", k2));

  // A new invite link alone replaces nothing: it is refused, and the pinned key stays.
  expectFailure(await a1.book.pin("a2", k4, "invited"), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", k2));

  // After the confirmation of the person the key of the link is the pinned key and the contact is `invited` again.
  expect(expectValue(await a1.book.pin("a2", k4, "replaced"))).toEqual(invited("a2", k4));
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", k4));

  // A leaf of a key that was pinned before is refused and changes nothing of the pinned key.
  const old = devices[0];
  if (old === undefined) throw new Error("The test has no first device.");
  expectFailure(await checkMember(a1.book, old.identity.certificate, await signatureKeyOf(old.identity)), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual({
    account: "a2",
    identityKey: k4,
    state: "changed",
    presentedKey: k0,
  });

  // An introduction of an account that is no contact is the one key that is pinned without a link.
  expect(expectValue(await a1.book.pin("a3", k3, "introduced"))).toEqual({
    account: "a3",
    identityKey: k3,
    state: "introduced",
    presentedKey: null,
  });
  // A presentation for an account that is no contact stores nothing.
  expectFailure(await a1.book.present("a4", k1), "unknown_member");
  expect(expectValue(await a1.book.read("a4"))).toBeNull();
});

test("IDN-36: a key that arrives during the comparison is not confirmed", async () => {
  const a1 = await client("a1", "d1");
  const devices = await Promise.all([client("a2", "d1"), client("a2", "d2"), client("a2", "d3"), client("a2", "d4")]);
  const [first, second, third, fourth] = devices;
  if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
    throw new Error("The test has no four devices.");
  }
  const k1 = first.identity.identityKey;
  const k2 = second.identity.identityKey;
  const k3 = third.identity.identityKey;
  const k4 = fourth.identity.identityKey;
  expectValue(await a1.book.pin("a2", k1, "invited"));

  // `a2` presents K2, and the persons compare the number of K2.
  expect(expectValue(await a1.book.present("a2", k2))).toEqual({
    account: "a2",
    identityKey: k1,
    state: "changed",
    presentedKey: k2,
  });

  // During the comparison the gateway shows a certificate with K3.
  expectFailure(await checkMember(a1.book, third.identity.certificate, await signatureKeyOf(third.identity)), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual({ account: "a2", identityKey: k1, state: "changed", presentedKey: k3 });

  // The confirmation of K2 changes nothing: the pinned key stays K1 and K3 stays the presented key.
  const refused = expectFailure(await a1.book.verify("a2", k2), "changed_key");
  expect(refused.message).toBe("The identity key of the contact changed.");
  expect(await contactOf(a1.book, "a2")).toEqual({ account: "a2", identityKey: k1, state: "changed", presentedKey: k3 });

  // A key that the contact never presented is refused as well.
  expectFailure(await a1.book.verify("a2", k4), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual({ account: "a2", identityKey: k1, state: "changed", presentedKey: k3 });

  // The confirmation of K3 pins K3.
  expect(expectValue(await a1.book.verify("a2", k3))).toEqual({
    account: "a2",
    identityKey: k3,
    state: "verified",
    presentedKey: null,
  });

  // After that K2 is a key like every key that is not pinned.
  expectFailure(await a1.book.verify("a2", k2), "changed_key");
  expectFailure(await a1.book.verify("a2", k4), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual({ account: "a2", identityKey: k3, state: "verified", presentedKey: null });
});

test("IDN-38: only a confirmation gives the state verified", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  const a3 = await client("a3", "d3");
  await trade(a1, a2);

  // After the link the state is `invited`, and nothing but `verify` makes it `verified`.
  expect((await contactOf(a1.book, "a2")).state).toBe("invited");
  expectValue(await a1.book.present("a2", a2.identity.identityKey));
  expectValue(await a1.book.pin("a2", a2.identity.identityKey, "introduced"));
  expectValue(await checkMember(a1.book, a2.identity.certificate, await signatureKeyOf(a2.identity)));
  expectFailure(await a1.book.pin("a2", a2.identity.identityKey, "verified"), "state");
  expect((await contactOf(a1.book, "a2")).state).toBe("invited");

  // The confirmation of the person sets `verified`, and a link with the same key keeps it.
  expect(expectValue(await a1.book.verify("a2", a2.identity.identityKey)).state).toBe("verified");
  expect((await contactOf(a1.book, "a2")).state).toBe("verified");
  expect(expectValue(await a1.book.verify("a2", a2.identity.identityKey)).state).toBe("verified");
  expect(expectValue(await a1.book.pin("a2", a2.identity.identityKey, "invited")).state).toBe("verified");

  // An account that is no contact cannot be confirmed, cannot present a key and is no member.
  expectFailure(await a1.book.verify("a3", a3.identity.identityKey), "unknown_member");
  expectFailure(await a1.book.present("a3", a3.identity.identityKey), "unknown_member");
  expect(expectValue(await a1.book.read("a3"))).toBeNull();
  const refused = expectFailure(
    await checkMember(a1.book, a3.identity.certificate, await signatureKeyOf(a3.identity)),
    "unknown_member",
  );
  expect(refused.message).toBe("The account is not a contact.");
  expect(expectValue(await a1.book.read("a3"))).toBeNull();

  // A stored value that is no contact is refused, and a storage that fails gives the kind `unknown`.
  const corrupt = memoryStore();
  const key = a1.key;
  const sealed = openSealedStore(corrupt, key);
  expectValue(await sealed.write("contact/a2", JSON.stringify({ account: "a2", identityKey: "k", state: "verified" })));
  expectFailure(await openContactBook(sealed).read("a2"), "contact");
  const failing = openContactBook(
    openSealedStore(
      {
        ...memoryStore(),
        read: async (): Promise<never> => {
          throw new Error("The storage of the test fails.");
        },
      },
      key,
    ),
  );
  const read = await failing.read("a2");
  expect(read.ok).toBe(false);
  if (read.kind !== "unknown") throw new Error("The result is not an unknown outcome.");
  expect(read.cause).toBe("The storage did not complete the operation.");
});

test("IDN-33: a text that is no identity key is not pinned", async () => {
  const a1 = await client("a1", "d1");
  const key = a1.identity.identityKey;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // The last character of a key holds two bits, so a character with another value names the same bytes.
  const last = alphabet.indexOf(key.slice(-1)) | 1;

  const notKeys = [
    "",
    "not-a-key",
    `${key}=`,
    key.slice(0, -1),
    `${key}AA`,
    `${key.slice(0, -1)}${alphabet[last] ?? ""}`,
    Buffer.from(Buffer.from(key, "base64url")).toString("base64"),
    Buffer.alloc(31).toString("base64url"),
    Buffer.alloc(33).toString("base64url"),
  ];
  for (const text of notKeys) {
    const refused = expectFailure(await a1.book.pin("a2", text, "invited"), "certificate");
    expect(refused.message).toBe("The device certificate is not valid.");
    expectFailure(await a1.book.pin("a2", text, "introduced"), "certificate");
    expect(expectValue(await a1.book.read("a2"))).toBeNull();
  }

  // The key itself is pinned, and no text that is no key becomes the presented key of the contact.
  expect(expectValue(await a1.book.pin("a2", key, "invited"))).toEqual(invited("a2", key));
  for (const text of notKeys) {
    expectFailure(await a1.book.present("a2", text), "certificate");
    expectFailure(await a1.book.verify("a2", text), "changed_key");
    expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", key));
  }

  // A key of 32 bytes in its canonical form is a key, whatever its bytes are.
  const other = Buffer.alloc(32, 7).toString("base64url");
  expect(expectValue(await a1.book.pin("a3", other, "introduced"))).toEqual({
    account: "a3",
    identityKey: other,
    state: "introduced",
    presentedKey: null,
  });
});

test("IDN-44: a key of small order is no key of a contact", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  const keys = SMALL_ORDER_KEYS.map((key) => Buffer.from(key, "hex").toString("base64url"));
  expect(keys).toHaveLength(14);

  // Neither a link nor an introduction pins a key of small order, and no account becomes a contact.
  for (const key of keys) {
    expectFailure(await a1.book.pin("a2", key, "invited"), "certificate");
    expectFailure(await a1.book.pin("a2", key, "introduced"), "certificate");
    expectFailure(await a1.book.pin("a2", key, "replaced"), "certificate");
    expect(expectValue(await a1.book.read("a2"))).toBeNull();
  }

  // The contact with the key of `a2` stays what it is: no key of small order is presented or confirmed.
  expect(expectValue(await a1.book.pin("a2", a2.identity.identityKey, "invited"))).toEqual(invited("a2", a2.identity.identityKey));
  for (const key of keys) {
    expectFailure(await a1.book.present("a2", key), "certificate");
    expectFailure(await a1.book.verify("a2", key), "changed_key");
    expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", a2.identity.identityKey));
  }

  // The safety number of a key of small order is no number.
  for (const key of keys) {
    await expect(safetyNumber(a1.identity, { account: "a2", identityKey: key })).rejects.toThrow("The identity key is not valid.");
    await expect(safetyNumber({ account: "a1", identityKey: key }, a2.identity)).rejects.toThrow("The identity key is not valid.");
  }
  expect(await safetyNumber(a1.identity, a2.identity)).toMatch(/^[0-9]{60}$/);

  // A member whose certificate names a signature key of small order is refused. The certificate is valid
  // for the identity key that it names, which is another key than the pinned key of `a2`.
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof exported.x !== "string") throw new Error("The key of the test has no member `x`.");
  for (const key of keys) {
    const certificate = await signCertificate(pair, {
      v: 1,
      account: "a2",
      device_id: "d2",
      identity_key: exported.x,
      signature_key: key,
    });
    expectFailure(await checkMember(a1.book, certificate, key), "certificate");
  }

  // The member without a private key: the neutral point as identity key and the bytes 1, 0, 0, … as
  // signature. The leaf names the signature key of `a2`.
  const signature = new Uint8Array(64);
  signature[0] = 1;
  const forged = `${Buffer.from(
    JSON.stringify({ v: 1, account: "a2", device_id: "d2", identity_key: keys[0], signature_key: await signatureKeyOf(a2.identity) }),
    "utf8",
  ).toString("base64url")}.${Buffer.from(signature).toString("base64url")}`;
  expectFailure(await checkMember(a1.book, forged, await signatureKeyOf(a2.identity)), "certificate");

  // No refused member changed the contact, and the leaf of `a2` with its own certificate still passes.
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", a2.identity.identityKey));
  expect(expectValue(await checkMember(a1.book, a2.identity.certificate, await signatureKeyOf(a2.identity))).account).toBe("a2");
});

test("IDN-43: a link replaces a pinned key only after a confirmation", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  // `a2` loses its device: a client with an empty storage has another identity key.
  const lost = await client("a2", "d2");
  const third = await client("a2", "d2");
  const oldKey = a2.identity.identityKey;
  const newKey = lost.identity.identityKey;
  const thirdKey = third.identity.identityKey;
  expect(newKey).not.toBe(oldKey);

  // The first link pins the key of `a2`.
  expect(expectValue(await a1.book.pin("a2", oldKey, "invited"))).toEqual(invited("a2", oldKey));

  // A link with another key is refused, and nothing is stored.
  const refused = expectFailure(await a1.book.pin("a2", newKey, "invited"), "changed_key");
  expect(refused.message).toBe("The identity key of the contact changed.");
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", oldKey));

  // The leaf of the new key is refused and makes the contact `changed`. A link with the presented key or
  // with a third key is refused as well, and the contact stays as it is.
  expectFailure(await checkMember(a1.book, lost.identity.certificate, await signatureKeyOf(lost.identity)), "changed_key");
  const changed = { account: "a2", identityKey: oldKey, state: "changed", presentedKey: newKey };
  expect(await contactOf(a1.book, "a2")).toEqual(changed);
  expectFailure(await a1.book.pin("a2", newKey, "invited"), "changed_key");
  expectFailure(await a1.book.pin("a2", thirdKey, "invited"), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual(changed);

  // A link with the pinned key of a contact in the state `changed` makes it `invited` again.
  expect(expectValue(await a1.book.pin("a2", oldKey, "invited"))).toEqual(invited("a2", oldKey));

  // The person confirms the key of the link: it replaces the pinned key, the state is `invited` and no
  // key is presented. The leaf of the new key passes, and a link with the old key is refused.
  expect(expectValue(await a1.book.pin("a2", newKey, "replaced"))).toEqual(invited("a2", newKey));
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", newKey));
  expect(expectValue(await checkMember(a1.book, lost.identity.certificate, await signatureKeyOf(lost.identity)))).toEqual(
    invited("a2", newKey),
  );
  expectFailure(await a1.book.pin("a2", oldKey, "invited"), "changed_key");
  expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", newKey));

  // The confirmation replaces the key of a contact in every state, and it ends the state `changed`.
  expect(expectValue(await a1.book.verify("a2", newKey))).toEqual({ account: "a2", identityKey: newKey, state: "verified", presentedKey: null });
  expect(expectValue(await a1.book.pin("a2", thirdKey, "replaced"))).toEqual(invited("a2", thirdKey));
  expectValue(await a1.book.present("a2", oldKey));
  expect(expectValue(await a1.book.pin("a2", newKey, "replaced"))).toEqual(invited("a2", newKey));

  // The stored contact is the replaced one: a second start of the book reads it.
  const restarted = openContactBook(openSealedStore(a1.store, a1.key));
  expect(await contactOf(restarted, "a2")).toEqual(invited("a2", newKey));

  // No state but `invited`, `introduced` and `replaced` is a pin.
  for (const state of ["verified", "changed", "Invited", "Replaced", "replaced ", "introduced ", ""]) {
    expectFailure(await a1.book.pin("a2", thirdKey, state), "state");
    expect(await contactOf(a1.book, "a2")).toEqual(invited("a2", newKey));
  }
});

test("IDN-36: two books over one storage do not lose a pin", async () => {
  // Two books of `a1`: one over a sealed storage, one over a second sealed storage of the same storage of bytes.
  const a1 = await holdingClient("a1", "d1");
  const devices = await Promise.all([client("a2", "d1"), client("a2", "d2"), client("a2", "d3")]);
  const [k0, k1, k2] = devices.map((device) => device.identity.identityKey);
  if (k0 === undefined || k1 === undefined || k2 === undefined) throw new Error("The test has no three identity keys.");
  expectValue(await a1.first.pin("a2", k0, "invited"));

  // The first book starts to record the key K2 that `a2` presents, and its read of the contact waits.
  const held = a1.store.hold();
  const presenting = a1.first.present("a2", k2);
  await held;

  // While the first book waits, the second book records K1 and the person confirms K1. The second book
  // takes its turn after the first book, so the test waits for it as long as it takes its turn at once.
  const confirming = (async () => {
    expectValue(await a1.second.present("a2", k1));
    return expectValue(await a1.second.verify("a2", k1));
  })();
  await Promise.race([confirming, Bun.sleep(100)]);
  a1.store.release();
  const [presented, confirmed] = await Promise.all([presenting, confirming]);

  // The operation that started first ends first, and the pin of the confirmation is not lost.
  expect(expectValue(presented)).toEqual({ account: "a2", identityKey: k0, state: "changed", presentedKey: k2 });
  expect(confirmed).toEqual({ account: "a2", identityKey: k1, state: "verified", presentedKey: null });
  const verified = { account: "a2", identityKey: k1, state: "verified", presentedKey: null };
  expect(await contactOf(a1.first, "a2")).toEqual(verified);
  expect(await contactOf(a1.second, "a2")).toEqual(verified);
});

test("IDN-34: a check that starts before a replacement ends before it", async () => {
  const a1 = await holdingClient("a1", "d1");
  const devices = await Promise.all([client("a2", "d1"), client("a2", "d2"), client("a2", "d3")]);
  const [pinned, member, third] = devices;
  if (pinned === undefined || member === undefined || third === undefined) throw new Error("The test has no three devices.");
  const k0 = pinned.identity.identityKey;
  const k2 = third.identity.identityKey;
  expectValue(await a1.first.pin("a2", k0, "invited"));

  // The check of a member with another identity key starts, and its read of the contact waits.
  const held = a1.store.hold();
  const checking = checkMember(a1.first, member.identity.certificate, await signatureKeyOf(member.identity));
  await held;

  // While the check waits, the book replaces the pinned key with the key K2.
  const replacing = a1.first.pin("a2", k2, "replaced");
  a1.store.release();
  const [checked, replaced] = await Promise.all([checking, replacing]);

  // The check that started first ends first: it records the key of the member as the presented key of the
  // pinned key K0. The replacement that started second ends last: its key is the pinned key.
  expectFailure(checked, "changed_key");
  expect(expectValue(replaced)).toEqual(invited("a2", k2));
  expect(await contactOf(a1.first, "a2")).toEqual(invited("a2", k2));
});
