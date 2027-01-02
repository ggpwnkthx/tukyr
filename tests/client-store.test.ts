import { expect, test } from "bun:test";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import type { Failure, Outcome } from "../src/result.ts";

/** A storage in the memory of the test, whose raw bytes a test reads and moves. */
interface MemoryStore extends ClientStore {
  /** The raw bytes of a key, or `null` if the storage holds no value for the key. */
  raw(key: string): Uint8Array | null;
  /** Puts the raw bytes of a key under another key name. */
  move(from: string, to: string): void;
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
    move(from: string, to: string): void {
      const value = values.get(from);
      if (value === undefined) return;
      values.delete(from);
      values.set(to, value);
    },
  };
}

/** A storage whose operation with the given name throws. */
function failingStore(operation: "read" | "write" | "remove" | "list"): ClientStore {
  const store = memoryStore();
  return {
    ...store,
    [operation]: async (): Promise<never> => {
      throw new Error("The storage of the test fails.");
    },
  };
}

/** A storage key for AES-256-GCM, which the test generates. */
async function storageKey(): Promise<CryptoKey> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  return key;
}

/** The raw bytes of a key as text, in which a test searches for a value that must not be there. */
function rawText(store: MemoryStore, key: string): string {
  const raw = store.raw(key);
  if (raw === null) throw new Error("The storage holds no value for the key.");
  return Buffer.from(raw).toString("latin1");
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

test("LIB-2: a stored value is encrypted", async () => {
  const store = memoryStore();
  const sealed = openSealedStore(store, await storageKey());

  // A key without a value reads as no value.
  expect(expectValue(await sealed.read("marker"))).toBeNull();

  expect(expectValue(await sealed.write("marker", "marker-1"))).toBeUndefined();
  const raw = rawText(store, "marker");
  expect(raw).not.toContain("marker-1");
  expect(Buffer.from(raw, "latin1").length).toBe(12 + "marker-1".length + 16);
  expect(expectValue(await sealed.read("marker"))).toBe("marker-1");

  // A second write of the same text takes another nonce, so the raw bytes differ.
  expect(expectValue(await sealed.write("marker", "marker-1"))).toBeUndefined();
  expect(rawText(store, "marker")).not.toBe(raw);
  expect(expectValue(await sealed.read("marker"))).toBe("marker-1");

  // A text of several bytes per character, an empty text and a text that is a JSON value.
  for (const value of ["", "ünïcödé ✓", JSON.stringify({ marker: "marker-1" })]) {
    expect(expectValue(await sealed.write("marker", value))).toBeUndefined();
    expect(rawText(store, "marker")).not.toContain("marker-1");
    expect(expectValue(await sealed.read("marker"))).toBe(value);
  }

  // A value replaces the earlier value of its key, `list` gives the names and `remove` removes the value.
  expect(expectValue(await sealed.write("marker/2", "marker-2"))).toBeUndefined();
  expect(expectValue(await sealed.write("other", "marker-3"))).toBeUndefined();
  expect(expectValue(await sealed.list("marker")).sort()).toEqual(["marker", "marker/2"]);
  expect(expectValue(await sealed.remove("marker"))).toBeUndefined();
  expect(expectValue(await sealed.read("marker"))).toBeNull();
  expect(expectValue(await sealed.list("marker"))).toEqual(["marker/2"]);
});

test("LIB-2: another storage key cannot read the value", async () => {
  const store = memoryStore();
  const sealed = openSealedStore(store, await storageKey());
  expect(expectValue(await sealed.write("marker", "marker-1"))).toBeUndefined();

  const other = openSealedStore(store, await storageKey());
  const refused = expectFailure(await other.read("marker"), "storage_key");
  expect(refused.message).toBe("The stored value does not decrypt with the storage key.");

  // The refusal names neither the value nor a key, and the value is still readable with its key.
  expect(refused.message).not.toContain("marker-1");
  expect(expectValue(await sealed.read("marker"))).toBe("marker-1");
});

test("LIB-2: a value that moved to another key name is refused", async () => {
  const store = memoryStore();
  const sealed = openSealedStore(store, await storageKey());
  expect(expectValue(await sealed.write("a", "marker-1"))).toBeUndefined();
  expect(expectValue(await sealed.write("b", "marker-2"))).toBeUndefined();

  store.move("a", "b");
  expectFailure(await sealed.read("b"), "storage_key");

  // The moved value is refused under every other name, and the storage holds no value under its own name.
  store.move("b", "c");
  expectFailure(await sealed.read("c"), "storage_key");
  expect(expectValue(await sealed.read("b"))).toBeNull();
  expect(expectValue(await sealed.read("a"))).toBeNull();

  // Under its own name the value reads again.
  store.move("c", "a");
  expect(expectValue(await sealed.read("a"))).toBe("marker-1");

  // Bytes that are no value of the library are refused as well.
  for (const bytes of [new Uint8Array(0), new Uint8Array(11), new Uint8Array(12), new Uint8Array(40)]) {
    await store.write("raw", bytes);
    expectFailure(await sealed.read("raw"), "storage_key");
  }
});

test("LIB-2: a storage that fails is not known", async () => {
  const key = await storageKey();

  // A storage whose `write` throws: the operation is not known to have completed.
  const failingWrite = openSealedStore(failingStore("write"), key);
  const written = await failingWrite.write("marker", "marker-1");
  expect(written.ok).toBe(false);
  if (written.kind !== "unknown") throw new Error("The result is not an unknown outcome.");
  expect(written.cause).toBe("The storage did not complete the operation.");

  // The other three operations give the same kind.
  for (const operation of ["read", "remove", "list"] as const) {
    const outcome = await openSealedStore(failingStore(operation), key)[operation]("marker");
    expect(outcome.ok).toBe(false);
    if (outcome.kind !== "unknown") throw new Error("The result is not an unknown outcome.");
    expect(outcome.cause).toBe("The storage did not complete the operation.");
  }

  // A storage whose read throws gives no failure of the key, and a failure of the storage
  // is no reason to change the stored value.
  const store = memoryStore();
  const sealed = openSealedStore(store, key);
  expect(expectValue(await sealed.write("marker", "marker-1"))).toBeUndefined();
  const sealedFailingRead = openSealedStore(failingStore("read"), key);
  const read = await sealedFailingRead.read("marker");
  expect(read.ok).toBe(false);
  if (read.kind !== "unknown") throw new Error("The result is not an unknown outcome.");
  expect(expectValue(await sealed.read("marker"))).toBe("marker-1");
});

test("LIB-2: a storage key that does not encrypt gives a failure", async () => {
  const store = memoryStore();

  // Keys of other algorithms, and a key for AES-GCM that may only decrypt.
  const hmac = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const cbc = await crypto.subtle.generateKey({ name: "AES-CBC", length: 256 }, false, ["encrypt", "decrypt"]);
  const decryptOnly = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["decrypt"]);

  for (const key of [hmac, pair.publicKey, pair.privateKey, cbc, decryptOnly]) {
    const sealed = openSealedStore(store, key);
    const refused = expectFailure(await sealed.write("marker", "marker-1"), "storage_key");
    expect(refused.message).toBe("The storage key does not encrypt the value.");

    // The refusal names neither the value nor a key, and the storage holds no value for the key.
    expect(refused.message).not.toContain("marker-1");
    expect(store.raw("marker")).toBeNull();
    expect(expectValue(await sealed.read("marker"))).toBeNull();
  }

  // A key for AES-GCM that may encrypt writes as before.
  const sealed = openSealedStore(store, await storageKey());
  expect(expectValue(await sealed.write("marker", "marker-1"))).toBeUndefined();
  expect(expectValue(await sealed.read("marker"))).toBe("marker-1");
});
