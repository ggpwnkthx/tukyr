/**
 * The contacts of the client library and the check of a member against them.
 *
 * A contact is another account whose identity key the library keeps. The
 * identity key of a contact is its pinned key, and one contact is one value of
 * the encrypted storage of the library.
 *
 * ## The states of a contact
 *
 * | State | Meaning |
 * | --- | --- |
 * | `invited` | An invite link gave the identity key. |
 * | `introduced` | A member of a chat gave the identity key. |
 * | `verified` | The two persons compared their safety number. |
 * | `changed` | The account presents an identity key that is not the pinned key. |
 *
 * The name under which a contact is stored is `contact/` and the account.
 * The name of a key is not encrypted (see `store.ts`).
 *
 * Only `pin` creates a contact. A pinned key is replaced only by `verify` and
 * by `pin` with the state `replaced`, which is the confirmation of the person
 * that the key of a new invite link is the new key of the contact. `pin` with
 * the state `invited` keeps the pinned key and gives the failure
 * `changed_key` for another key, so a link alone replaces nothing. `verify`
 * names the identity key whose safety number the person compared: the contact
 * becomes `verified` with that key as its pinned key. `present` never replaces
 * a pinned key, and `pin` with the state `introduced` replaces nothing and
 * lowers no state.
 *
 * ## The check of a member
 *
 * `checkMember` accepts a member only if its credential is a valid device
 * certificate, if the signature key of the leaf is the signature key of that
 * certificate, and if the identity key of the certificate is the pinned key of
 * its account. A connection token is no certificate, so a token that the
 * gateway signed is no evidence. The check knows no account that is not a
 * contact: it pins no key by itself and sends no request. `present` refuses an
 * account that is no contact, so that no key is pinned on first use.
 *
 * Every key is named by the base64url of its 32 public key bytes, and a key
 * of small order is no key (see `keys.ts`).
 *
 * ## The order of the operations
 *
 * The operations of every book over one storage run one after the other (see
 * `inTurn` in `store.ts`): a `present` of one book cannot overwrite the pinned
 * key that a `pin` of another book wrote at the same moment. Two tabs of a
 * browser that write one storage are out of scope: each tab has its own
 * objects, and no turn of this module reaches another tab.
 *
 * ## The safety number
 *
 * `safetyNumber` gives the 60 digits that two persons compare. The digits of
 * one account come from 5200 rounds of SHA-512: the first round hashes the
 * text `0001`, the 32 bytes of the identity key and the text of the account,
 * and every later round hashes the last hash and the 32 bytes of the identity
 * key. The first 30 bytes of the last hash are six numbers of 5 bytes, each
 * taken modulo 100000 and written with 5 digits. The 30 digits of the two
 * accounts stand in ascending order, so that both persons read the same
 * number.
 *
 * The module uses only the Web Crypto API and the text codecs of a browser.
 * It writes nothing to a log, and no failure names a key or a certificate.
 */

import { failure, success, type Failure, type Outcome } from "../result.ts";
import { readCertificate } from "./identity.ts";
import { isPublicKey, publicKeyBytes } from "./keys.ts";
import { inTurn, type SealedStore } from "./store.ts";

/** A contact of the client library. */
export interface Contact {
  /** The account of the contact. */
  account: string;
  /** The pinned identity key: the base64url of its 32 bytes. */
  identityKey: string;
  /** The state of the contact: `invited`, `introduced`, `verified` or `changed`. */
  state: string;
  /** The identity key that the contact presented instead of the pinned key, in the state `changed`. */
  presentedKey: string | null;
}

/** The contacts of one client device. */
export interface ContactBook {
  /** The contact of an account, or `null` if the account is no contact. */
  read(account: string): Promise<Outcome<Contact | null>>;
  /**
   * Pins an identity key for an account. This is the only way to create a contact.
   *
   * The state `invited` keeps the pinned key of an earlier contact: the same
   * key keeps the state `verified` and makes a contact in the state `changed`
   * `invited` again, and another key gives the failure `changed_key` without
   * storing anything. The state `replaced` is the confirmation of the person:
   * it replaces the pinned key and stores the state `invited` with no
   * presented key. The state `introduced` keeps an earlier contact as it is.
   * Every other state is refused.
   *
   * An identity key that is not the canonical base64url of the 32 bytes of a
   * public key is no key: the failure `certificate` is given and nothing is
   * stored.
   */
  pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>>;
  /**
   * Confirms the identity key whose safety number the person compared.
   *
   * The contact becomes `verified` and keeps the pinned key. A contact in the
   * state `changed` whose presented key is the given key gets that key as its
   * pinned key. Every other key is refused, and an account that is no contact
   * stays without a contact.
   */
  verify(account: string, key: string): Promise<Outcome<Contact>>;
  /**
   * Records the identity key that an account presents.
   *
   * The contact keeps its pinned key, the key becomes its presented key and
   * its state becomes `changed`. An account that is no contact is refused and
   * stays without a contact. A key that is no public key is refused with the
   * failure `certificate`, and nothing is stored.
   */
  present(account: string, key: string): Promise<Outcome<Contact>>;
}

/** The prefix of the name under which the encrypted storage holds a contact. */
const STORAGE_PREFIX = "contact/";

/** The version of the safety number, which its first round hashes. */
const SAFETY_NUMBER_VERSION = "0001";

/** The rounds of SHA-512 of the digits of one account, the first one included. */
const SAFETY_NUMBER_ROUNDS = 5200;

/** The bytes of one number of the digits of an account, and the number of the numbers. */
const SAFETY_NUMBER_GROUP_BYTES = 5;
const SAFETY_NUMBER_GROUPS = 6;

/** The largest number of one group of digits, which is written with 5 digits. */
const SAFETY_NUMBER_GROUP_MODULO = 100000;
const SAFETY_NUMBER_GROUP_DIGITS = 5;

/** The message of the error that `safetyNumber` throws for an identity key that is no key. */
const KEY_ERROR = "The identity key is not valid.";

const encoder = new TextEncoder();

const INVITED = "invited";
const INTRODUCED = "introduced";
const REPLACED = "replaced";
const VERIFIED = "verified";
const CHANGED = "changed";

/** The states that a stored contact may have. */
const STATES: readonly string[] = [INVITED, INTRODUCED, VERIFIED, CHANGED];

const MESSAGES = {
  certificate: "The device certificate is not valid.",
  leaf_key: "The certificate names another signature key.",
  unknown_member: "The account is not a contact.",
  changed_key: "The identity key of the contact changed.",
  contact: "The stored contact is not valid.",
  state: "The state of the contact is not valid.",
} as const;

/**
 * Opens the contact book of a client device on the encrypted storage of the library.
 *
 * Every operation takes its turn on the storage, so that a `present` of one
 * book cannot overwrite the pinned key that a `pin` of another book wrote at
 * the same moment.
 */
export function openContactBook(store: SealedStore): ContactBook {
  async function load(account: string): Promise<Outcome<Contact | null>> {
    const stored = await store.read(nameOf(account));
    if (!stored.ok) return stored;
    if (stored.value === null) return success(null);
    const contact = parseContact(stored.value, account);
    return contact === null ? refused("contact") : success(contact);
  }

  async function save(contact: Contact): Promise<Outcome<Contact>> {
    const written = await store.write(nameOf(contact.account), JSON.stringify(contact));
    return written.ok ? success(contact) : written;
  }

  return {
    read(account: string): Promise<Outcome<Contact | null>> {
      return inTurn(store, () => load(account));
    },

    pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>> {
      return inTurn(store, async () => {
        if (state !== INVITED && state !== INTRODUCED && state !== REPLACED) return refused("state");
        if (!isPublicKey(identityKey)) return refused("certificate");
        const existing = await load(account);
        if (!existing.ok) return existing;
        const contact = existing.value;
        // An introduction gives a key to an account that has none. An account
        // that has a pinned key keeps it and keeps its state.
        if (state === INTRODUCED && contact !== null) return success(contact);
        // The person confirmed that the key of the link is the new key.
        if (state === REPLACED) return save({ account, identityKey, state: INVITED, presentedKey: null });
        // A link with the key that the persons already compared changes nothing.
        if (contact !== null && contact.state === VERIFIED && contact.identityKey === identityKey) {
          return success(contact);
        }
        // A link with another key than the pinned key is refused. Only the
        // person can replace a pinned key.
        if (contact !== null && contact.identityKey !== identityKey) return refused("changed_key");
        return save({ account, identityKey, state, presentedKey: null });
      });
    },

    verify(account: string, key: string): Promise<Outcome<Contact>> {
      return inTurn(store, async () => {
        const existing = await load(account);
        if (!existing.ok) return existing;
        const contact = existing.value;
        if (contact === null) return refused("unknown_member");
        // Only the key that the person compared is confirmed. A key that
        // arrived after the comparison is refused, and nothing is stored.
        if (contact.identityKey !== key && contact.presentedKey !== key) return refused("changed_key");
        return save({ account, identityKey: key, state: VERIFIED, presentedKey: null });
      });
    },

    present(account: string, key: string): Promise<Outcome<Contact>> {
      return inTurn(store, async () => {
        if (!isPublicKey(key)) return refused("certificate");
        const existing = await load(account);
        if (!existing.ok) return existing;
        const contact = existing.value;
        // Only `pin` creates a contact, so that no key is pinned on first use.
        if (contact === null) return refused("unknown_member");
        if (contact.identityKey === key || contact.presentedKey === key) return success(contact);
        return save({ account, identityKey: contact.identityKey, state: CHANGED, presentedKey: key });
      });
    },
  };
}

/**
 * Checks a member of a group against the contacts of the client.
 *
 * `credential` is the credential of the leaf of the member and `signatureKey`
 * is the signature key of that leaf, each in the form that the device
 * certificate uses. The result is the contact of the member, or the first
 * failure of these:
 *
 * - `certificate`: the credential is no device certificate with a valid
 *   signature. A connection token gives this failure,
 * - `leaf_key`: the certificate names another signature key than the leaf has,
 * - `unknown_member`: the account of the certificate is no contact,
 * - `changed_key`: the certificate names another identity key than the pinned
 *   key of the contact. The key of the certificate is recorded as the
 *   presented key of the contact, whose state becomes `changed`.
 *
 * The identity key of the certificate is presented to the book in one
 * operation, which records it if it is not the pinned key and gives the
 * contact with its pinned key. No other operation of a book over the same
 * storage runs between the read of the contact and the record.
 *
 * A failure of the storage is the failure of the storage.
 */
export async function checkMember(book: ContactBook, credential: string, signatureKey: string): Promise<Outcome<Contact>> {
  const certificate = await readCertificate(credential);
  if (!certificate.ok) return refused("certificate");
  const { account, identityKey } = certificate.value;
  if (certificate.value.signatureKey !== signatureKey) return refused("leaf_key");

  const found = await book.present(account, identityKey);
  if (!found.ok) return found;
  const contact = found.value;
  if (contact.identityKey !== identityKey) return refused("changed_key");
  return success(contact);
}

/**
 * Computes the safety number of two accounts: 60 digits that are the same for both persons.
 *
 * Each account gives 30 digits, and the digits of the two accounts stand in
 * ascending order. The digits of an account come from 5200 rounds of SHA-512
 * over the text `0001`, the 32 bytes of its identity key and the text of its
 * account, as the header comment of this module describes. An identity key
 * that is not the canonical base64url of 32 bytes, or that is of small order,
 * is no key, and the function throws an error whose message names no key.
 */
export async function safetyNumber(
  first: { account: string; identityKey: string },
  second: { account: string; identityKey: string },
): Promise<string> {
  const digits = await Promise.all([digitsOf(first), digitsOf(second)]);
  // Two texts of 30 digits are in ascending order when their numbers are.
  return digits.sort().join("");
}

/** The 30 digits of one account. */
async function digitsOf(account: { account: string; identityKey: string }): Promise<string> {
  const key = keyBytesOf(account.identityKey);
  let input = join(encoder.encode(SAFETY_NUMBER_VERSION), key, encoder.encode(account.account));
  let hash = await digest(input);
  for (let round = 1; round < SAFETY_NUMBER_ROUNDS; round += 1) {
    input = join(hash, key);
    hash = await digest(input);
  }

  let digits = "";
  for (let group = 0; group < SAFETY_NUMBER_GROUPS; group += 1) {
    const start = group * SAFETY_NUMBER_GROUP_BYTES;
    const bytes = hash.subarray(start, start + SAFETY_NUMBER_GROUP_BYTES);
    // Five bytes are a number below 2^40, which a `number` holds exactly.
    const value = bytes.reduce((number, byte) => number * 256 + byte, 0) % SAFETY_NUMBER_GROUP_MODULO;
    digits += String(value).padStart(SAFETY_NUMBER_GROUP_DIGITS, "0");
  }
  return digits;
}

/** The SHA-512 hash of bytes. */
async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
}

/** The bytes of the parts one after the other. */
function join(...parts: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** The 32 bytes of an identity key in its canonical base64url form. */
function keyBytesOf(text: string): Uint8Array<ArrayBuffer> {
  const bytes = publicKeyBytes(text);
  if (bytes === null) throw new Error(KEY_ERROR);
  return bytes;
}

/** The name under which the encrypted storage holds the contact of an account. */
function nameOf(account: string): string {
  return `${STORAGE_PREFIX}${account}`;
}

/** The contact of a stored text, or `null` if the text is no stored contact of the account. */
function parseContact(text: string, account: string): Contact | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { account: stored, identityKey, state, presentedKey } = value;
  if (stored !== account || typeof identityKey !== "string" || identityKey === "") return null;
  if (typeof state !== "string" || !STATES.includes(state)) return null;
  if (state === CHANGED ? typeof presentedKey !== "string" || presentedKey === "" : presentedKey !== null) return null;
  return { account, identityKey, state, presentedKey: typeof presentedKey === "string" ? presentedKey : null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The failure of a reason of `MESSAGES`, which every fault of that reason gives. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}
