/**
 * The encrypted storage of the client library.
 *
 * The application gives the library a `ClientStore`, a storage of bytes that
 * the browser provides, and a `CryptoKey` for AES-256-GCM, the storage key.
 * `openSealedStore` wraps that storage: the library keeps texts, and the
 * wrapper encrypts a text before it is written and decrypts it after it is
 * read. Every later module of the library keeps its state through this
 * wrapper.
 *
 * The stored form of a value is the 12 random bytes of its nonce followed by
 * the encrypted bytes. The name of the key is the additional data of AES-GCM,
 * so a value that is moved to another key name does not decrypt. The name of
 * a key is not encrypted: `list` gives the names as the storage holds them.
 *
 * The module uses only the Web Crypto API and the text codecs of a browser.
 * It writes nothing to a log, and no failure names a value or a key.
 */

import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";

/** The storage of bytes that the application gives to the client library. */
export interface ClientStore {
  /** The bytes of a key, or `null` if the storage holds no value for the key. */
  read(key: string): Promise<Uint8Array | null>;
  /** Puts bytes under a key and replaces the value that the key had. */
  write(key: string, value: Uint8Array): Promise<void>;
  /** Removes the value of a key. A key without a value stays without a value. */
  remove(key: string): Promise<void>;
  /** The names of the keys that start with a prefix, in any order. */
  list(prefix: string): Promise<string[]>;
}

/** The storage of texts of the client library, whose values are encrypted with the storage key. */
export interface SealedStore {
  /** The text of a key, or `null` if the storage holds no value for the key. */
  read(key: string): Promise<Outcome<string | null>>;
  /** Puts a text under a key and replaces the value that the key had. */
  write(key: string, value: string): Promise<Outcome<void>>;
  /** Removes the value of a key. A key without a value stays without a value. */
  remove(key: string): Promise<Outcome<void>>;
  /** The names of the keys that start with a prefix, in any order. */
  list(prefix: string): Promise<Outcome<string[]>>;
}

/** The algorithm of the storage key, which encrypts and authenticates each value. */
const ALGORITHM = "AES-GCM";

/** The number of random bytes of the nonce that stands before the encrypted bytes of a value. */
const NONCE_BYTES = 12;

const MESSAGES = {
  key: "The stored value does not decrypt with the storage key.",
  encrypt: "The storage key does not encrypt the value.",
  storage: "The storage did not complete the operation.",
} as const;

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/**
 * Wraps a storage of bytes into the encrypted storage of texts of the library.
 *
 * `storageKey` is the key for AES-256-GCM that the application gives. Each
 * `write` takes a new random nonce, so two writes of one text give different
 * bytes. A `read` of a value that does not decrypt with the storage key under
 * the name of its key gives the failure `storage_key`, and so does a `write`
 * with a storage key that does not encrypt. An operation that the storage
 * does not complete gives the kind `unknown`.
 */
export function openSealedStore(store: ClientStore, storageKey: CryptoKey): SealedStore {
  return {
    async read(key: string): Promise<Outcome<string | null>> {
      let stored: Uint8Array | null;
      try {
        stored = await store.read(key);
      } catch {
        return storageUnknown();
      }
      if (stored === null) return success(null);

      // The copy gives bytes of one buffer, whatever the buffer of the storage is.
      const bytes = new Uint8Array(stored);
      if (bytes.length < NONCE_BYTES) return storageKeyFailure();
      const nonce = bytes.subarray(0, NONCE_BYTES);
      const sealed = bytes.subarray(NONCE_BYTES);
      try {
        const plain = await crypto.subtle.decrypt(
          { name: ALGORITHM, iv: nonce, additionalData: encoder.encode(key) },
          storageKey,
          sealed,
        );
        return success(decoder.decode(plain));
      } catch {
        // The value was written with another key, under another name, or it is no value of this library.
        return storageKeyFailure();
      }
    },

    async write(key: string, value: string): Promise<Outcome<void>> {
      const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
      let sealed: ArrayBuffer;
      try {
        sealed = await crypto.subtle.encrypt(
          { name: ALGORITHM, iv: nonce, additionalData: encoder.encode(key) },
          storageKey,
          encoder.encode(value),
        );
      } catch {
        // The storage key is no key for this algorithm, or it may not encrypt.
        return failure("storage_key", MESSAGES.encrypt);
      }
      const bytes = new Uint8Array(NONCE_BYTES + sealed.byteLength);
      bytes.set(nonce);
      bytes.set(new Uint8Array(sealed), NONCE_BYTES);
      try {
        await store.write(key, bytes);
      } catch {
        return storageUnknown();
      }
      return success(undefined);
    },

    async remove(key: string): Promise<Outcome<void>> {
      try {
        await store.remove(key);
      } catch {
        return storageUnknown();
      }
      return success(undefined);
    },

    async list(prefix: string): Promise<Outcome<string[]>> {
      let names: string[];
      try {
        names = await store.list(prefix);
      } catch {
        return storageUnknown();
      }
      return success(names);
    },
  };
}

/** The failure of a value that does not decrypt, which every such value gives. */
function storageKeyFailure(): Failure {
  return failure("storage_key", MESSAGES.key);
}

/** The result of an operation that the storage did not complete. */
function storageUnknown(): Unknown {
  return unknown(MESSAGES.storage);
}
