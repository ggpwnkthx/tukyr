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
 * Only `pin` creates a contact, and only `pin` with the state `invited`
 * replaces a pinned key, because a new invite link is the decision of the
 * person. `verify` names the identity key whose safety number the person
 * compared: the contact becomes `verified` with that key as its pinned key.
 * `present` never replaces a pinned key, and `pin` with the state `introduced`
 * replaces nothing and lowers no state.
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
 * Every key is named by the base64url of its 32 public key bytes (see
 * `identity.ts`).
 *
 * The module uses only the Web Crypto API and the text codecs of a browser.
 * It writes nothing to a log, and no failure names a key or a certificate.
 */

import { failure, success, type Failure, type Outcome } from "../result.ts";
import { readCertificate } from "./identity.ts";
import type { SealedStore } from "./store.ts";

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
   * The state `invited` replaces an earlier key, and keeps the state
   * `verified` of a contact whose pinned key is that key. The state
   * `introduced` keeps an earlier contact as it is. Every other state is
   * refused.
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
   * stays without a contact.
   */
  present(account: string, key: string): Promise<Outcome<Contact>>;
}

/** The prefix of the name under which the encrypted storage holds a contact. */
const STORAGE_PREFIX = "contact/";

const INVITED = "invited";
const INTRODUCED = "introduced";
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
 * The operations of one book run one after the other, so that a `present`
 * cannot overwrite the pinned key that a `pin` wrote at the same moment.
 */
export function openContactBook(store: SealedStore): ContactBook {
  let pending: Promise<unknown> = Promise.resolve();

  /** Runs an operation after the operations that were started before it. */
  function enqueue<T>(operation: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
    const result = pending.then(operation);
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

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
      return enqueue(() => load(account));
    },

    pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>> {
      return enqueue(async () => {
        if (state !== INVITED && state !== INTRODUCED) return refused("state");
        const existing = await load(account);
        if (!existing.ok) return existing;
        const contact = existing.value;
        // An introduction gives a key to an account that has none. An account
        // that has a pinned key keeps it and keeps its state.
        if (state === INTRODUCED && contact !== null) return success(contact);
        // A link with the key that the persons already compared changes nothing.
        if (state === INVITED && contact !== null && contact.state === VERIFIED && contact.identityKey === identityKey) {
          return success(contact);
        }
        return save({ account, identityKey, state, presentedKey: null });
      });
    },

    verify(account: string, key: string): Promise<Outcome<Contact>> {
      return enqueue(async () => {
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
      return enqueue(async () => {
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
 * A failure of the storage is the failure of the storage.
 */
export async function checkMember(book: ContactBook, credential: string, signatureKey: string): Promise<Outcome<Contact>> {
  const certificate = await readCertificate(credential);
  if (!certificate.ok) return refused("certificate");
  const { account, identityKey } = certificate.value;
  if (certificate.value.signatureKey !== signatureKey) return refused("leaf_key");

  const found = await book.read(account);
  if (!found.ok) return found;
  const contact = found.value;
  if (contact === null) return refused("unknown_member");
  if (contact.identityKey !== identityKey) {
    const presented = await book.present(account, identityKey);
    if (!presented.ok) return presented;
    return refused("changed_key");
  }
  return success(contact);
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
