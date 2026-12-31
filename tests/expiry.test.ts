import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import type { GroupRecord } from "../src/groups/groups.ts";
import { addPendingEvent, pendingEventsOf, removeExpiredEvents, type PendingEvent } from "../src/messaging/queue.ts";
import type { Outcome } from "../src/result.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The time of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The lifetime of the first message of the tests, in seconds. */
const LIFETIME = 3_600;

/** The data directory of a test. */
let dir: string;
/** The record store of the data directory. */
let records: RecordStore;

/** A clock that only the test moves. */
interface ManualClock extends Clock {
  set(seconds: number): void;
}

function manualClock(seconds: number): ManualClock {
  let current = seconds;
  return {
    now(): number {
      return current;
    },
    set(next: number): void {
      current = next;
    },
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tukyr-expiry-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(dir, dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The record of the device group of the account `a1`, whose members are the given members. */
function groupRecord(id: string, members: string[]): GroupRecord {
  return { id, kind: "device", accounts: ["a1"], service: null, epoch: 0, members, broken: false };
}

/** A pending event of the group `g1` and the topic `alerts` for the account `a1` and the device `d1`. */
function pendingEvent(number: number, expiresAt: number): PendingEvent {
  return {
    account: "a1",
    deviceId: "d1",
    groupId: "g1",
    number,
    messageId: `018f0000-0000-7000-8000-00000000000${number}`,
    topic: "alerts",
    sequence: number,
    expiresAt,
  };
}

/** The numbers of the pending events of a member. */
async function numbersOf(account: string, deviceId: string): Promise<number[]> {
  const pending = await pendingEventsOf(records, account, deviceId);
  return pending.ok ? pending.value.map((event) => event.number) : [];
}

test("MSG-29 MSG-30: an expired message leaves no pending event and no alert request", async () => {
  const clock = manualClock(NOW);
  const record = groupRecord("g1", ["d1", "d2"]);
  // The first message expires at `NOW + LIFETIME`, and the second one lives twice as long.
  expect(value(await addPendingEvent(records, record, pendingEvent(1, NOW + LIFETIME)))).toBe(2);
  expect(value(await addPendingEvent(records, record, pendingEvent(2, NOW + 2 * LIFETIME)))).toBe(2);

  // Before the expiry time of the first message, and at that time, no event is expired.
  clock.set(NOW + LIFETIME - 1);
  expect(value(await removeExpiredEvents(records, clock.now()))).toEqual([]);
  clock.set(NOW + LIFETIME);
  expect(value(await removeExpiredEvents(records, clock.now()))).toEqual([]);
  expect(await numbersOf("a1", "d1")).toEqual([1, 2]);
  expect(await numbersOf("a1", "d2")).toEqual([1, 2]);

  // After the clock passes the expiry time of the message, its pending events leave the queue.
  clock.set(NOW + LIFETIME + 1);
  const removed = value(await removeExpiredEvents(records, clock.now()));
  expect(removed).toEqual([
    { ...pendingEvent(1, NOW + LIFETIME), deviceId: "d1" },
    { ...pendingEvent(1, NOW + LIFETIME), deviceId: "d2" },
  ]);
  expect(await numbersOf("a1", "d1")).toEqual([2]);
  expect(await numbersOf("a1", "d2")).toEqual([2]);
  expect(value(await records.list("pending-event"))).toEqual(["a1/d1/g1/2", "a1/d2/g1/2"]);

  // An expired message asks for no alert: the data directory holds no record of the kind `alert-request`, and the sweep wrote no record of another kind.
  expect(value(await records.list("alert-request"))).toEqual([]);
  expect(existsSync(join(dir, "alert-request"))).toBe(false);
  expect(readdirSync(dir)).toEqual(["pending-event"]);

  // A later sweep removes the events of the second message when their time comes, and it removes no event of a member that is not expired.
  clock.set(NOW + 2 * LIFETIME + 1);
  expect(value(await removeExpiredEvents(records, clock.now())).map((event) => event.deviceId)).toEqual(["d1", "d2"]);
  expect(value(await records.list("pending-event"))).toEqual([]);
  expect(readdirSync(dir)).toEqual(["pending-event"]);

  // A record of the kind that is not a pending event makes the result unknown, and a time that is not a number is refused.
  expect((await records.write("pending-event", "a1/d1/g1/3", "{")).ok).toBe(true);
  expect(await removeExpiredEvents(records, clock.now())).toEqual({ kind: "unknown", ok: false, cause: "A record of the kind pending-event is not a pending event." });
  expect(await removeExpiredEvents(records, Number.NaN)).toMatchObject({ ok: false, reason: "invalid" });
});
