import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { addPendingEvent, nextSequence, pendingEventsOf, type PendingEvent } from "../src/messaging/queue.ts";
import type { Outcome } from "../src/result.ts";
import { openDeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The time of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The lifetime of the messages of the tests, in seconds. */
const LIFETIME = 86_400;

/** The data directory of a test. */
let dir: string;
/** The data key of the tests as a key that seals and opens. */
let dataKey: CryptoKey;
/** The record store of the data directory. */
let records: RecordStore;
/** The store of the groups over the record store. */
let groups: GroupStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tukyr-pending-events-"));
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(dir, dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  groups = openGroupStore(records);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The record of a group of the given accounts, whose members are the given members. */
function groupRecord(id: string, accounts: string[], members: string[]): GroupRecord {
  return { id, kind: accounts.length === 2 ? "conversation" : "device", accounts, service: null, epoch: 0, members, broken: false };
}

/** A pending event of the group `g1` and the topic `alerts` for the account `a1` and the device `d1`. */
function pendingEvent(number: number): PendingEvent {
  return {
    account: "a1",
    deviceId: "d1",
    groupId: "g1",
    number,
    messageId: `018f0000-0000-7000-8000-00000000000${number}`,
    topic: "alerts",
    sequence: number,
    expiresAt: NOW + LIFETIME,
  };
}

test("MSG-25: the sequence numbers of a topic start at 1", async () => {
  expect(value(await nextSequence(records, "g1", "alerts"))).toBe(1);
  expect(value(await nextSequence(records, "g1", "alerts"))).toBe(2);

  // Each group and topic has its own numbers.
  expect(value(await nextSequence(records, "g1", "news"))).toBe(1);
  expect(value(await nextSequence(records, "g2", "alerts"))).toBe(1);

  // The numbers are in the data directory, so a restart of the gateway keeps them.
  const reopened = await openRecordStore(dir, dataKey);
  expect(reopened.ok).toBe(true);
  if (!reopened.ok) return;
  expect(value(await nextSequence(reopened.value, "g1", "alerts"))).toBe(3);
});

test("MSG-26: one pending event is added for each member", async () => {
  const record = groupRecord("g1", ["a1"], ["d1", "d2"]);
  expect((await groups.create(record)).ok).toBe(true);

  expect(value(await addPendingEvent(records, record, pendingEvent(1)))).toBe(2);

  const first = value(await pendingEventsOf(records, "a1", "d1"));
  const second = value(await pendingEventsOf(records, "a1", "d2"));
  expect(first).toHaveLength(1);
  expect(second).toHaveLength(1);
  expect(first[0]?.deviceId).toBe("d1");
  expect(second[0]?.deviceId).toBe("d2");
  expect(first[0]?.messageId).toBe(pendingEvent(1).messageId);

  // The members of a group of two accounts get the event under their own account.
  const devices = await openDeviceStore(records, dataKey);
  expect(devices.ok).toBe(true);
  if (!devices.ok) return;
  const own = await devices.value.save({ account: "a1", deviceId: "d1", platform: "none", kind: "client", token: null, keyPackages: [] });
  const other = await devices.value.save({ account: "a2", deviceId: "d3", platform: "none", kind: "client", token: null, keyPackages: [] });
  expect(own.ok && other.ok).toBe(true);

  const conversation = groupRecord("g2", ["a1", "a2"], ["d1", "d3"]);
  expect((await groups.create(conversation)).ok).toBe(true);
  const event = { ...pendingEvent(1), groupId: "g2" };
  expect(value(await addPendingEvent(records, conversation, event))).toBe(2);
  // The events of a member follow each other group by group.
  expect(value(await pendingEventsOf(records, "a1", "d1")).map((pending) => pending.groupId)).toEqual(["g1", "g2"]);
  expect(value(await pendingEventsOf(records, "a2", "d3")).map((pending) => pending.groupId)).toEqual(["g2"]);
});

test("MSG-27: a member that joins later gets no pending event", async () => {
  const record = groupRecord("g1", ["a1"], ["d1"]);
  expect((await groups.create(record)).ok).toBe(true);
  expect(value(await addPendingEvent(records, record, pendingEvent(1)))).toBe(1);

  // The member `d2` joins the group after the gateway accepted the message.
  const joined = { ...record, members: ["d1", "d2"] };
  expect((await groups.save(joined)).ok).toBe(true);

  const none = await pendingEventsOf(records, "a1", "d2");
  expect(none.ok).toBe(false);
  if (none.ok) return;
  expect(none.kind).toBe("failure");
  if (none.kind !== "failure") return;
  expect(none.reason).toBe("not_found");
  expect(none.message).toBe("There is no pending event of this member.");

  // The next message of the group reaches both members.
  expect(value(await addPendingEvent(records, joined, pendingEvent(2)))).toBe(2);
  expect(value(await pendingEventsOf(records, "a1", "d2")).map((event) => event.number)).toEqual([2]);
  expect(value(await pendingEventsOf(records, "a1", "d1")).map((event) => event.number)).toEqual([1, 2]);
});

test("MSG-28: a pending event stays until a receipt or the expiry", async () => {
  const record = groupRecord("g1", ["a1"], ["d1"]);
  expect((await groups.create(record)).ok).toBe(true);
  expect(value(await addPendingEvent(records, record, pendingEvent(1)))).toBe(1);

  // The event is in the data directory when the call answers: a store that is
  // opened again reads it.
  const reopened = await openRecordStore(dir, dataKey);
  expect(reopened.ok).toBe(true);
  if (!reopened.ok) return;
  const events = value(await pendingEventsOf(reopened.value, "a1", "d1"));
  expect(events).toHaveLength(1);
  expect(events[0]?.number).toBe(1);
  expect(events[0]?.sequence).toBe(1);
  expect(events[0]?.expiresAt).toBe(NOW + LIFETIME);

  // The record holds the identifier of the message and no text of the message.
  const stored = await reopened.value.read("pending-event", "a1/d1/g1/1");
  expect(stored.ok).toBe(true);
  if (!stored.ok) return;
  expect(Object.keys(JSON.parse(stored.value) as object).sort()).toEqual([
    "account",
    "deviceId",
    "expiresAt",
    "groupId",
    "messageId",
    "number",
    "sequence",
    "topic",
  ]);
});
