import { expect, test } from "bun:test";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import type { Failure, Outcome } from "../src/result.ts";

/** A storage in the memory of the test, whose raw bytes a test reads. */
interface MemoryStore extends ClientStore {
  /** The raw bytes of a key, or `null` if the storage holds no value for the key. */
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

test("LIB-2: a stored value is encrypted and another storage key cannot read it", async () => {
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

  // Another storage key cannot read the value.
  expect(expectValue(await sealed.write("marker", "marker-1"))).toBeUndefined();
  const other = openSealedStore(store, await storageKey());
  const refused = expectFailure(await other.read("marker"), "storage_key");
  expect(refused.message).toBe("The stored value does not decrypt with the storage key.");

  // The refusal names neither the value nor a key, and the value is still readable with its key.
  expect(refused.message).not.toContain("marker-1");
  expect(expectValue(await sealed.read("marker"))).toBe("marker-1");
});
