import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The data key of the tests as a key that seals and opens. */
async function importDataKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

test("GTW-17: a record survives a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-store-"));
  try {
    const dataKey = await importDataKey();
    // The data directory does not exist yet: the store creates it.
    const dataDir = join(dir, "data");

    const first = await openRecordStore(dataDir, dataKey);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const written = await first.value.write("device", "d1", '{"deviceId":"d1"}');
    expect(written.ok).toBe(true);

    // The second store is the gateway after a restart: it opens the same directory again.
    const second = await openRecordStore(dataDir, dataKey);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const read = await second.value.read("device", "d1");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value).toBe('{"deviceId":"d1"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
