import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type EventLog, type GroupEvent } from "../src/groups/events.ts";
import type { GroupRecord } from "../src/groups/groups.ts";
import { deliverPendingEvents, openReceiptLog, receiptHandler, type ReceiptLog } from "../src/messaging/delivery.ts";
import { addPendingEvent, pendingEventsOf, removeExpiredEvents, removePendingEvent, type PendingEvent } from "../src/messaging/queue.ts";
import type { Outcome } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session, SessionState } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The time of the start of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The lifetime of the messages of the tests, in seconds. */
const LIFETIME = 86_400;

/** The largest number of events without a receipt that are in flight on one session (MSG-33). */
const LIMIT = 32;

/** The base64url text of an application message of the tests. */
function text(message: string): string {
  return Buffer.from(message, "utf8").toString("base64url");
}

/** The data directory of a test. */
let dir: string;
/** The record store of the data directory. */
let records: RecordStore;
/** The log of the group events over the record store. */
let log: EventLog;
/** The log of the confirmations of the members over the record store. */
let confirmations: ConfirmationLog;
/** The log of the sends and the receipts over the record store. */
let receipts: ReceiptLog;
/** The table of the frames of a session with its handler of the type `receipt`. */
let table: FrameTable;
/** The time of the replaceable clock of the tests, in seconds. */
let now: number;
/** The replaceable clock of the tests. */
let clock: Clock;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tukyr-receipts-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(dir, dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  log = openEventLog(records);
  confirmations = openConfirmationLog(records);
  receipts = openReceiptLog(records);
  now = NOW;
  clock = { now: () => now };
  table = createFrameTable();
  table.set("receipt", receiptHandler(records, confirmations, clock));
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

/** A pending event of the given group and number for the account `a1` and the device `d1`. */
function pendingEvent(groupId: string, number: number): PendingEvent {
  return {
    account: "a1",
    deviceId: "d1",
    groupId,
    number,
    messageId: `018f0000-0000-7000-8000-${String(number).padStart(12, "0")}`,
    topic: "alerts",
    sequence: number,
    expiresAt: NOW + LIFETIME,
  };
}

/** Appends an event to the log of a group and gives the event with its number. */
async function append(group: string, kind: string, epoch: number, sender: string, payload: string): Promise<GroupEvent> {
  return value(await log.append(group, kind, epoch, sender, payload));
}

/** Adds a pending event for each member of a group. */
async function queue(record: GroupRecord, event: PendingEvent): Promise<void> {
  const written = await addPendingEvent(records, record, event);
  if (!written.ok) throw new Error("The pending event of the test cannot be written.");
}

/** A session that records the frames it sends and the codes with which it closes. */
interface RecordingSession extends Session {
  sent: object[];
  codes: number[];
}

function session(account: string, member: string, state: SessionState = "open"): RecordingSession {
  const sent: object[] = [];
  const codes: number[] = [];
  const recording: RecordingSession = {
    id: `session-${account}-${member}`,
    state,
    account,
    member,
    sent,
    codes,
    send(frame: object): void {
      sent.push(frame);
    },
    close(code: number): void {
      codes.push(code);
      recording.state = "closed";
    },
  };
  return recording;
}

/**
 * The answer of the gateway to a frame that a session sent.
 *
 * The table gives the frame of the answer, and the caller of the table sends
 * it to the session, as the wiring of a session does.
 */
async function answer(session: RecordingSession, frame: object): Promise<Record<string, unknown>> {
  const outcome = await table.handle(session, frame);
  if (!outcome.ok) throw new Error("The table of frames gave no frame.");
  session.sent.push(outcome.value);
  return outcome.value as Record<string, unknown>;
}

/** The frames that a session received, as records of fields. */
function frames(recording: RecordingSession): Record<string, unknown>[] {
  return recording.sent.map((frame) => frame as Record<string, unknown>);
}

/** The numbers of the events of the frames that a session received. */
function numbers(recording: RecordingSession): number[] {
  return frames(recording).map((frame) => frame.number as number);
}

/** The frame at an index of the frames that a session received. */
function frameAt(recording: RecordingSession, index: number): Record<string, unknown> {
  const frame = frames(recording)[index];
  if (frame === undefined) throw new Error("The session of the test received no frame at this index.");
  return frame;
}

/** The number of the pending events of a member. */
async function queueLength(account: string, deviceId: string): Promise<number> {
  const pending = await pendingEventsOf(records, account, deviceId);
  return pending.ok ? pending.value.length : 0;
}

/** Every record of the data directory, by kind and by identifier. */
async function snapshot(): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const id of value(await records.list(entry.name))) all[`${entry.name}/${id}`] = value(await records.read(entry.name, id));
  }
  return all;
}

test("MSG-34: a receipt needs the keys group_id and number", async () => {
  const record = groupRecord("g1", ["d1", "d2"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  const commit = await append("g1", "commit", 1, "d1", "Y29tbWl0");
  for (const number of [message.number, commit.number]) await queue(record, pendingEvent("g1", number));

  const d1 = session("a1", "d1");

  // A frame without both keys, or with a key of the wrong kind, gets an `error` frame with the code `bad_request`.
  const refused: object[] = [
    { type: "receipt", group_id: "g1" },
    { type: "receipt", number: 1 },
    { type: "receipt" },
    { type: "receipt", group_id: "g1", number: "1" },
    { type: "receipt", group_id: "g1", number: 0 },
    { type: "receipt", group_id: "g1", number: 1.5 },
    { type: "receipt", group_id: "g1", number: Number.NaN },
    { type: "receipt", group_id: "", number: 1 },
    { type: "receipt", group_id: "g/1", number: 1 },
    { type: "receipt", group_id: 1, number: 1 },
    // A property of the prototype of a frame is not a key of the frame.
    Object.assign(Object.create({ group_id: "g1", number: 1 }), { type: "receipt" }),
  ];
  for (const frame of refused) {
    expect(await table.handle(d1, frame)).toMatchObject({ ok: true, value: { type: "error", code: "bad_request" } });
  }

  // A refused frame records nothing, sends nothing and leaves the session open.
  expect(d1.sent).toEqual([]);
  expect(d1.codes).toEqual([]);
  expect(d1.state).toBe("open");
  expect(await queueLength("a1", "d1")).toBe(2);
  expect(value(await confirmations.ready("g1", "d1", 2))).toBe(false);
  expect(value(await receipts.due(NOW + 31))).toEqual([]);

  // A frame with the keys `group_id` and `number` is accepted.
  const accepted = await table.handle(d1, { type: "receipt", group_id: "g1", number: 1 });
  expect(accepted).toEqual({ ok: true, kind: "success", value: { type: "receipt", group_id: "g1", number: 1 } });
  expect(d1.sent).toEqual([]);
  expect(d1.codes).toEqual([]);
  expect(await queueLength("a1", "d1")).toBe(1);
  expect(value(await confirmations.ready("g1", "d1", 2))).toBe(true);
});

test("MSG-35: a receipt removes the pending event", async () => {
  const record = groupRecord("g1", ["d1", "d2"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  const commit = await append("g1", "commit", 1, "d1", "Y29tbWl0");
  for (const number of [message.number, commit.number]) await queue(record, pendingEvent("g1", number));

  // The session of `d1` receives the message, and the commit waits for the confirmation of the message.
  const d1 = session("a1", "d1");
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  expect(numbers(d1)).toEqual([1]);
  expect(value(await receipts.due(NOW + 31))).toEqual(["a1/d1/g1/1"]);

  // The receipt of `d1` for the group `g1` and the number `1`.
  expect(await answer(d1, { type: "receipt", group_id: "g1", number: 1 })).toEqual({ type: "receipt", group_id: "g1", number: 1 });
  expect(d1.codes).toEqual([]);
  // The entry of the receipt is read here, because the check of the receipts removes the entry of an event that is gone.
  const receiptRecord = value(await records.read("event-receipt", "a1/d1/g1/1"));

  // The queue of `d1` holds no pending event of the number `1`, and the log holds the confirmation.
  expect(value(await pendingEventsOf(records, "a1", "d1")).map((event) => event.number)).toEqual([2]);
  expect(value(await confirmations.ready("g1", "d1", 2))).toBe(true);
  expect(value(await receipts.due(NOW + 31))).toEqual([]);
  expect(await records.read("event-receipt", "a1/d1/g1/1")).toMatchObject({ ok: false, reason: "not_found" });

  // The receipt of `d1` removes no event of `d2` and confirms nothing for `d2`.
  expect(await queueLength("a1", "d2")).toBe(2);
  expect(value(await confirmations.ready("g1", "d2", 2))).toBe(false);
  const d2 = session("a1", "d2");
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT, now))).toBe(1);
  expect(numbers(d2)).toEqual([1]);

  // The barrier of `d1` passes: the commit follows the message that the receipt confirmed.
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  expect(frameAt(d1, 2)).toEqual({ type: "event", group_id: "g1", number: 2, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" });

  // `removePendingEvent` removes the event of one member, one group and one number.
  expect(value(await removePendingEvent(records, "a1", "d2", "g1", 1))).toBe(true);
  expect(value(await pendingEventsOf(records, "a1", "d2")).map((event) => event.number)).toEqual([2]);
  expect(await queueLength("a1", "d1")).toBe(1);
  expect(await removePendingEvent(records, "a1", "d1", "g1", 1)).toEqual({
    ok: false,
    kind: "failure",
    reason: "not_found",
    message: "There is no pending event of this member.",
  });
  expect(await removePendingEvent(records, "a1", "d2", "g1", 1)).toEqual({
    ok: false,
    kind: "failure",
    reason: "not_found",
    message: "There is no pending event of this member.",
  });
  for (const args of [
    ["a1", "d1", "g1", 0],
    ["a1", "d1", "g1", 1.5],
    ["a1", "", "g1", 1],
    ["a1", "d1", "g/1", 1],
  ] as const) {
    expect(await removePendingEvent(records, args[0], args[1], args[2], args[3])).toMatchObject({ ok: false, reason: "invalid" });
  }

  // A receipt for an event that is gone is accepted: the expiry or an earlier receipt removed it.
  expect(await table.handle(d1, { type: "receipt", group_id: "g1", number: 1 })).toMatchObject({ ok: true });
  expect(d1.codes).toEqual([]);
  expect(await queueLength("a1", "d1")).toBe(1);

  // The data directory holds no text of a message in a record of the receipts.
  expect(JSON.parse(receiptRecord)).toEqual({ sentAt: NOW, receiptAt: NOW });
});

test("MSG-35: a receipt for an event that is not pending writes nothing", async () => {
  const record = groupRecord("g1", ["d1", "d2"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  const commit = await append("g1", "commit", 1, "d1", "Y29tbWl0");
  for (const number of [message.number, commit.number]) await queue(record, pendingEvent("g1", number));
  // The group `g2` has `d2` as its only member: `d1` has no event of that group.
  const other = groupRecord("g2", ["d2"]);
  const alone = await append("g2", "message", 0, "d2", text("other-1"));
  await queue(other, pendingEvent("g2", alone.number));

  const d1 = session("a1", "d1");
  const before = await snapshot();

  // A receipt for a group that the member does not know, for a number that is not in its queue, and for the event of another member.
  const foreign: { group_id: string; number: number }[] = [
    { group_id: "g9", number: 1 },
    { group_id: "g1", number: 7 },
    { group_id: "g2", number: 1 },
  ];
  for (const frame of foreign) {
    expect(await table.handle(d1, { type: "receipt", ...frame })).toEqual({
      ok: true,
      kind: "success",
      value: { type: "receipt", group_id: frame.group_id, number: frame.number },
    });
  }

  // Every record kind is the same before and after: no confirmation and no entry of the receipts.
  expect(await snapshot()).toEqual(before);
  expect(value(await confirmations.ready("g1", "d1", 2))).toBe(false);
  expect(await queueLength("a1", "d1")).toBe(2);
  expect(await queueLength("a1", "d2")).toBe(3);
  expect(d1.codes).toEqual([]);

  // The receipt of an event that is pending writes its records.
  expect(await table.handle(d1, { type: "receipt", group_id: "g1", number: 1 })).toMatchObject({ ok: true });
  const after = await snapshot();
  expect(after).not.toEqual(before);
  expect(value(await pendingEventsOf(records, "a1", "d1")).map((event) => event.number)).toEqual([2]);
  expect(value(await confirmations.ready("g1", "d1", 2))).toBe(true);

  // A second receipt for the same event is accepted, and every record kind is the same before and after.
  expect(await table.handle(d1, { type: "receipt", group_id: "g1", number: 1 })).toEqual({
    ok: true,
    kind: "success",
    value: { type: "receipt", group_id: "g1", number: 1 },
  });
  expect(await snapshot()).toEqual(after);
  expect(value(await pendingEventsOf(records, "a1", "d1")).map((event) => event.number)).toEqual([2]);
  expect(value(await confirmations.ready("g1", "d1", 2))).toBe(true);
  expect(value(await confirmations.ready("g1", "d2", 2))).toBe(false);
  expect(await queueLength("a1", "d2")).toBe(3);
  expect(d1.codes).toEqual([]);
});

test("MSG-36: an event without a receipt comes again after 30 seconds", async () => {
  const record = groupRecord("g1", ["d1"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  await queue(record, pendingEvent("g1", message.number));

  // The session of `d1` receives the event, and no receipt arrives.
  const d1 = session("a1", "d1");
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  const first = frameAt(d1, 0);
  expect(first).toMatchObject({ type: "event", group_id: "g1", number: 1, kind: "message", message: text("message-1") });

  // 29 seconds after the send, the receipt is not late and the event is not sent again.
  now = NOW + 29;
  expect(value(await receipts.due(now))).toEqual([]);
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(0);
  expect(d1.sent).toHaveLength(1);
  expect(await queueLength("a1", "d1")).toBe(1);

  // 31 seconds after the send, the event comes a second time and keeps its event number.
  now = NOW + 31;
  expect(value(await receipts.due(now))).toEqual(["a1/d1/g1/1"]);
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  expect(d1.sent).toHaveLength(2);
  expect(frameAt(d1, 1)).toEqual(first);
  expect(numbers(d1)).toEqual([1, 1]);

  // The 30 seconds run from the last send: nothing at the same time, and the event again 30 seconds later.
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(0);
  now += 30;
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  expect(frameAt(d1, 2)).toEqual(first);

  // The receipt removes the event, and the delivery does not send the removed event again.
  expect(await table.handle(d1, { type: "receipt", group_id: "g1", number: 1 })).toMatchObject({ ok: true });
  expect(await pendingEventsOf(records, "a1", "d1")).toMatchObject({ ok: false, reason: "not_found" });
  now += 31;
  expect(value(await receipts.due(now))).toEqual([]);
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(0);
  expect(d1.sent).toHaveLength(3);

  // A new session of the member has nothing in flight: it receives the pending events at once.
  const other = groupRecord("g2", ["d1"]);
  for (let number = 1; number <= 33; number += 1) {
    await append("g2", "message", 0, "d1", text(`other-${number}`));
    await queue(other, pendingEvent("g2", number));
  }
  const second = session("a1", "d1");
  expect(value(await deliverPendingEvents(records, confirmations, second, LIMIT, now))).toBe(32);
  expect(numbers(second)).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));

  // 32 events without a receipt are in flight: a later call sends nothing, and the thirty third event stays in the queue.
  expect(value(await deliverPendingEvents(records, confirmations, second, LIMIT, now))).toBe(0);
  expect(value(await deliverPendingEvents(records, confirmations, second, 1000, now))).toBe(0);
  expect(await queueLength("a1", "d1")).toBe(33);

  // 31 seconds later the 32 events come again, and the thirty third event stays in the queue.
  now += 31;
  expect(value(await deliverPendingEvents(records, confirmations, second, LIMIT, now))).toBe(32);
  expect(numbers(second).slice(32)).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));
  expect(await queueLength("a1", "d1")).toBe(33);

  // A receipt ends the flight of its event: the thirty third event takes the place of the first one.
  expect(await table.handle(second, { type: "receipt", group_id: "g2", number: 1 })).toMatchObject({ ok: true });
  expect(value(await deliverPendingEvents(records, confirmations, second, LIMIT, now))).toBe(1);
  expect(frameAt(second, 64)).toMatchObject({ type: "event", group_id: "g2", number: 33, kind: "message" });
  expect(await queueLength("a1", "d1")).toBe(32);

  // The removed event is not sent again, and the event of the number 33 comes a second time.
  now += 31;
  expect(value(await deliverPendingEvents(records, confirmations, second, LIMIT, now))).toBe(32);
  const last = numbers(second).slice(65);
  expect(last).toEqual(Array.from({ length: 32 }, (_, index) => index + 2));
  expect(last).not.toContain(1);
  expect(frameAt(second, 96)).toEqual(frameAt(second, 64));
  expect(await queueLength("a1", "d1")).toBe(32);

  // The log refuses an identifier that is empty and a time that is not a number of seconds.
  expect(await receipts.sent("", now)).toMatchObject({ ok: false, reason: "invalid" });
  expect(await receipts.sent("a1/d1/g2/1", Number.NaN)).toMatchObject({ ok: false, reason: "invalid" });
  expect(await receipts.receipt("", now)).toMatchObject({ ok: false, reason: "invalid" });
  expect(await receipts.due(Number.POSITIVE_INFINITY)).toMatchObject({ ok: false, reason: "invalid" });
  expect(await deliverPendingEvents(records, confirmations, second, LIMIT, Number.NaN)).toMatchObject({ ok: false, reason: "invalid" });

  // A record of the kind that is not the record of a send and a receipt is corrupt.
  expect((await records.write("event-receipt", "a1/d1/g2/99", "not-an-entry")).ok).toBe(true);
  expect(await receipts.due(now)).toMatchObject({ ok: false, reason: "corrupt" });
});

test("MSG-47: an event that was sent again is still late", async () => {
  const record = groupRecord("g1", ["d1"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  await queue(record, pendingEvent("g1", message.number));

  // The session of `d1` receives the event, and no receipt arrives.
  const d1 = session("a1", "d1");
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);

  // 29 seconds after the first send, the receipt is not late.
  now = NOW + 29;
  expect(value(await receipts.late(now))).toEqual([]);

  // 31 seconds after the first send the delivery runs first and sends the event again: the event is not due any more, and it is still late.
  now = NOW + 31;
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  expect(value(await receipts.due(now))).toEqual([]);
  expect(value(await receipts.late(now))).toEqual(["a1/d1/g1/1"]);

  // The record of the entry keeps the time of the first send beside the time of the last send.
  expect(JSON.parse(value(await records.read("event-receipt", "a1/d1/g1/1")))).toEqual({ sentAt: NOW + 31, firstSentAt: NOW, receiptAt: null });

  // A later send does not change the time of the first send: the event stays late, whatever the number of its sends.
  now = NOW + 62;
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  now = NOW + 91;
  expect(value(await receipts.due(now))).toEqual([]);
  expect(value(await receipts.late(now))).toEqual(["a1/d1/g1/1"]);

  // A record without the time of the first send, which was written before that time was kept, counts its last send as its first send.
  const other = groupRecord("g2", ["d1"]);
  const second = await append("g2", "message", 0, "d1", text("message-2"));
  await queue(other, pendingEvent("g2", second.number));
  expect((await records.write("event-receipt", "a1/d1/g2/1", JSON.stringify({ sentAt: NOW + 91, receiptAt: null }))).ok).toBe(true);
  expect(value(await receipts.late(NOW + 120))).toEqual(["a1/d1/g1/1"]);
  expect(value(await receipts.late(NOW + 122))).toEqual(["a1/d1/g1/1", "a1/d1/g2/1"]);

  // An event that expired is not late, although it is still in the queue, and the entry of an event that is gone is removed.
  const third = groupRecord("g3", ["d1"]);
  const expired = await append("g3", "message", 0, "d1", text("message-3"));
  await queue(third, { ...pendingEvent("g3", expired.number), expiresAt: NOW + 100 });
  expect((await records.write("event-receipt", "a1/d1/g3/1", JSON.stringify({ sentAt: NOW, receiptAt: null }))).ok).toBe(true);
  expect((await records.write("event-receipt", "a1/d1/g4/1", JSON.stringify({ sentAt: NOW, receiptAt: null }))).ok).toBe(true);
  expect(value(await receipts.late(NOW + 122))).toEqual(["a1/d1/g1/1", "a1/d1/g2/1"]);
  expect(await records.read("event-receipt", "a1/d1/g3/1")).toMatchObject({ ok: true });
  expect(await records.read("event-receipt", "a1/d1/g4/1")).toMatchObject({ ok: false, reason: "not_found" });

  // The receipt of the member ends the lateness of its event.
  expect(await table.handle(d1, { type: "receipt", group_id: "g1", number: 1 })).toMatchObject({ ok: true });
  expect(value(await receipts.late(NOW + 122))).toEqual(["a1/d1/g2/1"]);

  // The log refuses a time that is not a number of seconds, and a record that is not an entry.
  expect(await receipts.late(Number.POSITIVE_INFINITY)).toMatchObject({ ok: false, reason: "invalid" });
  expect((await records.write("event-receipt", "a1/d1/g2/9", "not-an-entry")).ok).toBe(true);
  expect(await receipts.late(NOW + 122)).toMatchObject({ ok: false, reason: "corrupt" });
});

test("MSG-30: an expired event is not due", async () => {
  const record = groupRecord("g1", ["d1"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  await queue(record, pendingEvent("g1", message.number));

  // The session of `d1` receives the event, and no receipt arrives.
  const d1 = session("a1", "d1");
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(1);
  expect(value(await receipts.due(NOW + 31))).toEqual(["a1/d1/g1/1"]);

  // The message expires and its event leaves the queue.
  now = NOW + LIFETIME + 1;
  expect(value(await removeExpiredEvents(records, now)).map((event) => event.number)).toEqual([1]);
  expect(await records.read("event-receipt", "a1/d1/g1/1")).toMatchObject({ ok: true });

  // 31 seconds after the send, the event is not due, and the record of its send is gone.
  expect(value(await receipts.due(NOW + 31))).toEqual([]);
  expect(await records.read("event-receipt", "a1/d1/g1/1")).toMatchObject({ ok: false, reason: "not_found" });
  expect(value(await records.list("alert-request"))).toEqual([]);
  expect(await queueLength("a1", "d1")).toBe(0);
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT, now))).toBe(0);
  expect(d1.sent).toHaveLength(1);
});
