import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The data key of the tests as a key that seals and opens. */
async function importDataKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** The record store of a new data directory below a new temporary directory. */
async function openStore(dir: string): Promise<RecordStore> {
  const opened = await openRecordStore(join(dir, "data"), await importDataKey());
  if (!opened.ok) throw new Error("The record store cannot be opened.");
  return opened.value;
}

/** The file name of an identifier by the rule of today: plain characters as they are, every other byte as `%` and two upper case hexadecimal digits. */
function oldFileName(value: string): string {
  let name = "";
  for (const byte of new TextEncoder().encode(value)) {
    const character = String.fromCharCode(byte);
    name += /[a-z0-9_-]/.test(character) ? character : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return name;
}

/** The name of the file of a record whose identifier is too long for a file name of today: `~` and the SHA-256 of the identifier in lower case hexadecimal. */
async function hashedFileName(id: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return `~${Buffer.from(digest).toString("hex")}`;
}

test("a record with a long identifier is written, read, listed and removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-record-names-"));
  try {
    const store = await openStore(dir);
    // The identifier of a sequence number of a group of 43 characters and a topic of 64 upper case letters.
    const id = `${"g".repeat(43)}/${"T".repeat(64)}`;
    // Its file name of today is 238 bytes, and the temporary file of a write made it 279 bytes.
    expect(oldFileName(id).length).toBeGreaterThan(214);

    const written = await store.write("topic-sequence", id, "7");
    expect(written).toEqual({ kind: "success", ok: true, value: undefined });

    const read = await store.read("topic-sequence", id);
    expect(read).toEqual({ kind: "success", ok: true, value: "7" });

    // A foreign file and a temporary file of the directory of the kind are no records.
    const kindDir = join(dir, "data", "topic-sequence");
    writeFileSync(join(kindDir, `~${"0".repeat(64)}`), "a file that is no record");
    writeFileSync(join(kindDir, `~${"0".repeat(64)}.${"0".repeat(36)}.tmp`), "a temporary file");
    const listed = await store.list("topic-sequence");
    expect(listed).toEqual({ kind: "success", ok: true, value: [id] });

    // One record is one file, and the name of that file fits in a file name.
    // The directory holds that file, the foreign file and the temporary file.
    const recordFile = await hashedFileName(id);
    expect(Buffer.byteLength(recordFile)).toBeLessThanOrEqual(255);
    expect(readdirSync(kindDir).sort()).toEqual(
      [`~${"0".repeat(64)}`, `~${"0".repeat(64)}.${"0".repeat(36)}.tmp`, recordFile].sort(),
    );

    const removed = await store.remove("topic-sequence", id);
    expect(removed).toEqual({ kind: "success", ok: true, value: undefined });
    const gone = await store.read("topic-sequence", id);
    expect(gone).toEqual({ kind: "failure", ok: false, reason: "not_found", message: "The record does not exist." });
    const left = await store.list("topic-sequence");
    expect(left).toEqual({ kind: "success", ok: true, value: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an identifier at the limit and one byte above both work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-record-names-"));
  try {
    const store = await openStore(dir);
    // A file name holds 255 bytes and the temporary file of a write adds 41 bytes, so the limit is 214 bytes.
    const atLimit = `${"A".repeat(71)}b`;
    const above = `${atLimit}c`;
    expect(oldFileName(atLimit)).toHaveLength(214);
    expect(oldFileName(above)).toHaveLength(215);

    expect((await store.write("k", atLimit, "at the limit")).ok).toBe(true);
    expect((await store.write("k", above, "above the limit")).ok).toBe(true);

    expect(await store.read("k", atLimit)).toEqual({ kind: "success", ok: true, value: "at the limit" });
    expect(await store.read("k", above)).toEqual({ kind: "success", ok: true, value: "above the limit" });
    expect(await store.list("k")).toEqual({ kind: "success", ok: true, value: [atLimit, above] });

    // The identifier at the limit is written where it always was. The other one is not.
    const kindDir = join(dir, "data", "k");
    expect(existsSync(join(kindDir, oldFileName(atLimit)))).toBe(true);
    expect(existsSync(join(kindDir, oldFileName(above)))).toBe(false);
    expect(readdirSync(kindDir)).toHaveLength(2);
    for (const name of readdirSync(kindDir)) expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);

    expect((await store.remove("k", atLimit)).ok).toBe(true);
    expect((await store.remove("k", above)).ok).toBe(true);
    expect(await store.list("k")).toEqual({ kind: "success", ok: true, value: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two long identifiers with the same start are two records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-record-names-"));
  try {
    const store = await openStore(dir);
    const start = "s".repeat(500);
    const first = `${start}1`;
    const second = `${start}2`;

    expect((await store.write("k", first, "first")).ok).toBe(true);
    expect((await store.write("k", second, "second")).ok).toBe(true);

    expect(await store.read("k", first)).toEqual({ kind: "success", ok: true, value: "first" });
    expect(await store.read("k", second)).toEqual({ kind: "success", ok: true, value: "second" });
    expect(await store.list("k")).toEqual({ kind: "success", ok: true, value: [first, second] });
    expect(readdirSync(join(dir, "data", "k"))).toHaveLength(2);

    // The value of one is written over the value of the other, and the other keeps its own value.
    expect((await store.write("k", first, "first again")).ok).toBe(true);
    expect(await store.read("k", first)).toEqual({ kind: "success", ok: true, value: "first again" });
    expect(await store.read("k", second)).toEqual({ kind: "success", ok: true, value: "second" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a record of today's layout is still read and listed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-record-names-"));
  try {
    const store = await openStore(dir);
    // The files are written by the rule of today, as a data directory of an earlier run holds them.
    const kindDir = join(dir, "data", "device");
    mkdirSync(kindDir, { recursive: true });
    const id = "acc/Dev-1";
    const plain = "d2";
    writeFileSync(join(kindDir, oldFileName(id)), '{"deviceId":"Dev-1"}');
    writeFileSync(join(kindDir, plain), '{"deviceId":"d2"}');
    // A temporary file of an earlier write is no record.
    writeFileSync(join(kindDir, `${oldFileName(id)}.2f1c1b4e-0000-4000-8000-000000000000.tmp`), "a part of a value");

    expect(await store.read("device", id)).toEqual({ kind: "success", ok: true, value: '{"deviceId":"Dev-1"}' });
    expect(await store.read("device", plain)).toEqual({ kind: "success", ok: true, value: '{"deviceId":"d2"}' });
    expect(await store.list("device")).toEqual({ kind: "success", ok: true, value: [id, plain] });

    // A record of today's layout is written over, at the place of today.
    expect((await store.write("device", id, '{"deviceId":"Dev-1","platform":"webpush"}')).ok).toBe(true);
    expect(await store.read("device", id)).toEqual({
      kind: "success",
      ok: true,
      value: '{"deviceId":"Dev-1","platform":"webpush"}',
    });
    expect(existsSync(join(kindDir, oldFileName(id)))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a record moved to the place of another long identifier is not read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-record-names-"));
  try {
    const store = await openStore(dir);
    const first = `${"m".repeat(300)}1`;
    const second = `${"m".repeat(300)}2`;
    expect((await store.write("k", first, "first")).ok).toBe(true);
    expect((await store.write("k", second, "second")).ok).toBe(true);

    const kindDir = join(dir, "data", "k");
    renameSync(join(kindDir, await hashedFileName(first)), join(kindDir, await hashedFileName(second)));

    const read = await store.read("k", second);
    expect(read).toEqual({ kind: "failure", ok: false, reason: "not_found", message: "The record does not exist." });
    expect(await store.list("k")).toEqual({ kind: "success", ok: true, value: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
