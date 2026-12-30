import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDeviceStore, type DeviceRecord } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The data key of the tests as a key that seals and opens. */
async function importDataKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Every byte of every file below a directory. */
function readBytes(dir: string): Buffer {
  const parts: Buffer[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    parts.push(entry.isDirectory() ? readBytes(path) : readFileSync(path));
  }
  return Buffer.concat(parts);
}

test("PSH-11: a device token is sealed in the data directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-devices-"));
  try {
    const dataKey = await importDataKey();
    const records = await openRecordStore(dir, dataKey);
    expect(records.ok).toBe(true);
    if (!records.ok) return;
    const devices = await openDeviceStore(records.value, dataKey);
    expect(devices.ok).toBe(true);
    if (!devices.ok) return;

    const record: DeviceRecord = {
      account: "a1",
      deviceId: "d1",
      platform: "webpush",
      kind: "client",
      token: "token-marker-1",
      keyPackages: ["key-package-1"],
    };
    const saved = await devices.value.save(record);
    expect(saved.ok).toBe(true);

    const bytes = readBytes(dir);
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes.includes("token-marker-1")).toBe(false);

    const read = await devices.value.read("a1/d1");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.token).toBe("token-marker-1");
    expect(read.value).toEqual(record);

    // The opened token finds the device again.
    const found = await devices.value.byToken("token-marker-1");
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.value).toEqual([record]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
