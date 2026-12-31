/**
 * The safety number and the demonstration of the trust between two persons.
 *
 * The test computes the safety number on two clients that traded one link.
 */

import { expect, test } from "bun:test";
import { openContactBook, safetyNumber, type Contact, type ContactBook } from "../src/client/contacts.ts";
import { loadIdentity, type Identity } from "../src/client/identity.ts";
import { createInviteLink, openAcceptance, parseInviteLink, sealAcceptance } from "../src/client/invites.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import type { Outcome } from "../src/result.ts";

const ORIGIN = "https://gateway.test";

/**
 * A fixed safety number, computed outside of this project.
 *
 * The identity key of `a1` is the 32 bytes 0 to 31 and the identity key of `a2` is the 32 bytes 32 to 63. The number was computed with the SHA-512 of the `hashlib` module of Python, which shares no code with the library: 5200 rounds for each account, six numbers of 5 bytes modulo 100000, and the two blocks of 30 digits in ascending order.
 */
const VECTOR_FIRST = { account: "a1", identityKey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" };
const VECTOR_SECOND = { account: "a2", identityKey: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8" };
const VECTOR_SAFETY_NUMBER = "491226646688080890388162274809925263768543307930539238523419";

/** A client device of the test: its identity, its contact book and the storage that holds both. */
interface Client {
  identity: Identity;
  book: ContactBook;
}

async function client(account: string, deviceId: string): Promise<Client> {
  const store = memoryStore();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  const sealed = openSealedStore(store, key);
  const identity = expectValue(await loadIdentity(sealed, account, deviceId));
  return { identity, book: openContactBook(sealed) };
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

/** The contact of an account, which the book must hold. */
async function contactOf(book: ContactBook, account: string): Promise<Contact> {
  const contact = expectValue(await book.read(account));
  if (contact === null) throw new Error("The account is no contact.");
  return contact;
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

function expectValue<T>(outcome: Outcome<T>): T {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("IDN-37: both clients compute the same safety number", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await trade(a1, a2);

  // Each client computes the number from its own identity and the pinned key of the other.
  const first = await safetyNumber(a1.identity, await contactOf(a1.book, "a2"));
  const second = await safetyNumber(a2.identity, await contactOf(a2.book, "a1"));
  expect(first).toBe(second);
  expect(first).toMatch(/^[0-9]{60}$/);

  // Another identity key gives another result: another key of the same account, and another account.
  const lost = await client("a2", "d2");
  expect(await safetyNumber(a1.identity, { account: "a2", identityKey: lost.identity.identityKey })).not.toBe(first);
  const a3 = await client("a3", "d3");
  expect(await safetyNumber(a3.identity, await contactOf(a1.book, "a2"))).not.toBe(first);

  // The fixed accounts give the fixed number, in either order.
  expect(await safetyNumber(VECTOR_FIRST, VECTOR_SECOND)).toBe(VECTOR_SAFETY_NUMBER);
  expect(await safetyNumber(VECTOR_SECOND, VECTOR_FIRST)).toBe(VECTOR_SAFETY_NUMBER);

  // A text that is no identity key is refused, and the error names no key.
  for (const identityKey of ["", "not-a-key", VECTOR_FIRST.identityKey.slice(0, -1), `${VECTOR_FIRST.identityKey}=`]) {
    await expect(safetyNumber(VECTOR_FIRST, { account: "a2", identityKey })).rejects.toThrow(
      "The identity key is not valid.",
    );
  }
});
