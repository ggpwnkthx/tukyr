import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removePendingEventsOfDevice } from "../src/messaging/queue.ts";
import { openRecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The data key of the tests as a key that seals and opens. */
async function importDataKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** The record of one pending event of a device. */
function pendingEvent(account: string, deviceId: string, number: number): string {
  return JSON.stringify({
    account,
    deviceId,
    groupId: "g1",
    number,
    messageId: `m${number}`,
    topic: "alerts",
    sequence: number,
    expiresAt: 0,
  });
}

test("GTW-17: the queue removes the pending events of a device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-queue-"));
  try {
    const dataKey = await importDataKey();
    const records = await openRecordStore(dir, dataKey);
    expect(records.ok).toBe(true);
    if (!records.ok) return;

    const first = await records.value.write("pending-event", "a1/d1/g1/1", pendingEvent("a1", "d1", 1));
    const second = await records.value.write("pending-event", "a1/d1/g1/2", pendingEvent("a1", "d1", 2));
    const other = await records.value.write("pending-event", "a1/d2/g1/1", pendingEvent("a1", "d2", 1));
    expect(first.ok && second.ok && other.ok).toBe(true);

    const removed = await removePendingEventsOfDevice(records.value, "a1", "d1");
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.value).toBe(2);

    const list = await records.value.list("pending-event");
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    expect(list.value).toEqual(["a1/d2/g1/1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
