import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type EventLog, type GroupEvent } from "../src/groups/events.ts";
import type { GroupRecord } from "../src/groups/groups.ts";
import { deliverPendingEvents, eventFrame } from "../src/messaging/delivery.ts";
import { addPendingEvent, pendingEventsOf, type PendingEvent } from "../src/messaging/queue.ts";
import type { Outcome } from "../src/result.ts";
import type { Session, SessionState } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The time of the tests, in seconds. */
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

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tukyr-delivery-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(dir, dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  log = openEventLog(records);
  confirmations = openConfirmationLog(records);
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
  const kinds = ["group-event", "group-event-number", "pending-event"];
  const all: Record<string, string> = {};
  for (const kind of kinds) {
    for (const id of value(await records.list(kind))) all[`${kind}/${id}`] = value(await records.read(kind, id));
  }
  return all;
}

test("MSG-31 GRP-28: the events of a group arrive in the order of the numbers", async () => {
  const record = groupRecord("g1", ["d1", "d2"]);
  const first = await append("g1", "message", 0, "d1", text("message-1"));
  const second = await append("g1", "message", 0, "d1", text("message-2"));
  const third = await append("g1", "message", 0, "d2", text("message-3"));
  expect([first.number, second.number, third.number]).toEqual([1, 2, 3]);

  // The events enter the queue in another order than the order of their numbers.
  await queue(record, pendingEvent("g1", 3));
  await queue(record, pendingEvent("g1", 1));
  await queue(record, pendingEvent("g1", 2));

  const d1 = session("a1", "d1");
  const d2 = session("a1", "d2");
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT))).toBe(3);
  expect(numbers(d2)).toEqual([1, 2, 3]);
  expect(frames(d2).map((frame) => frame.message)).toEqual([text("message-1"), text("message-2"), text("message-3")]);
  expect(frames(d2).map((frame) => frame.sender)).toEqual(["d1", "d1", "d2"]);

  // Every member of the group receives its own events in the order of the numbers, and the events stay in the queue.
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT))).toBe(3);
  expect(numbers(d1)).toEqual([1, 2, 3]);
  expect(await queueLength("a1", "d2")).toBe(3);

  // The events of a group follow each other group by group, and the numbers of a group are whole numbers: 10 comes after 9.
  const other = groupRecord("g2", ["d2"]);
  for (let number = 1; number <= 11; number += 1) {
    await append("g2", "message", 0, "d1", text(`other-${number}`));
    await queue(other, pendingEvent("g2", number));
  }
  const fresh = session("a1", "d2");
  expect(value(await deliverPendingEvents(records, confirmations, fresh, LIMIT))).toBe(14);
  expect(numbers(fresh)).toEqual([1, 2, 3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  expect(frames(fresh).map((frame) => frame.group_id)).toEqual(["g1", "g1", "g1", ...Array<string>(11).fill("g2")]);
});

test("MSG-32: the event frame has the keys of table 3", async () => {
  const record = groupRecord("g1", ["d2"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  const commit = await append("g1", "commit", 1, "d1", "Y29tbWl0");
  await queue(record, pendingEvent("g1", message.number));
  await queue(record, pendingEvent("g1", commit.number));

  const before = await snapshot();
  // The commit is a barrier: `d2` confirmed the message, so the delivery sends both events.
  expect((await confirmations.confirm("g1", "d2", 1)).ok).toBe(true);
  const d2 = session("a1", "d2");
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT))).toBe(2);

  // A message event carries the keys of table 3, and no key `payload`.
  const event = pendingEvent("g1", 1);
  const messageFrame = frameAt(d2, 0);
  expect(Object.keys(messageFrame).sort()).toEqual(
    ["type", "group_id", "number", "kind", "epoch", "sender", "message_id", "topic", "sequence", "message", "expires_at"].sort(),
  );
  expect(messageFrame).toEqual({
    type: "event",
    group_id: "g1",
    number: 1,
    kind: "message",
    epoch: 0,
    sender: "d1",
    message_id: event.messageId,
    topic: "alerts",
    sequence: 1,
    message: text("message-1"),
    expires_at: NOW + LIFETIME,
  });
  expect(eventFrame(event, "message", 0, "d1", text("message-1"))).toEqual(messageFrame);

  // A commit carries the key `payload` and none of the keys of a message event.
  const commitFrame = frameAt(d2, 1);
  expect(commitFrame).toEqual({ type: "event", group_id: "g1", number: 2, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" });
  for (const key of ["message", "message_id", "topic", "sequence", "expires_at"]) {
    expect(Object.hasOwn(commitFrame, key)).toBe(false);
  }
  const barrier = pendingEvent("g1", commit.number);
  expect(eventFrame(barrier, "commit", 1, "d1", "Y29tbWl0")).toEqual(commitFrame);

  // A welcome is a frame of the same keys as a commit, and a payload that is `null` gives a key of the value `null`.
  expect(eventFrame(barrier, "welcome", 1, "d1", "d2")).toEqual({ type: "event", group_id: "g1", number: 2, kind: "welcome", epoch: 1, sender: "d1", payload: "d2" });
  expect(eventFrame(event, "message", 0, "d1", null)).toMatchObject({ kind: "message", message: null });
  expect(eventFrame(barrier, "commit", 1, "d1", null)).toMatchObject({ kind: "commit", payload: null });

  // The delivery writes no record: the text of the message is in the frame that the session sent and nowhere else.
  expect(await snapshot()).toEqual(before);
  expect(Object.keys(before).sort()).toEqual(["group-event-number/g1", "group-event/g1/1", "group-event/g1/2", "pending-event/a1/d2/g1/1", "pending-event/a1/d2/g1/2"]);
});

test("MSG-33: at most 32 events are in flight without a receipt", async () => {
  const record = groupRecord("g1", ["d1"]);
  for (let number = 1; number <= 33; number += 1) {
    await append("g1", "message", 0, "d1", text(`message-${number}`));
    await queue(record, pendingEvent("g1", number));
  }

  const d1 = session("a1", "d1");
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT))).toBe(32);
  expect(d1.sent).toHaveLength(32);
  expect(numbers(d1)).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));

  // The thirty third event stays in the queue, and no receipt removed an event.
  const pending = value(await pendingEventsOf(records, "a1", "d1"));
  expect(pending).toHaveLength(33);
  expect(pending[32]?.number).toBe(33);

  // No call sends more than 32 events, whatever its limit is, and a call without a receipt sends the events again.
  expect(value(await deliverPendingEvents(records, confirmations, d1, 1000))).toBe(32);
  expect(numbers(d1)).toEqual([...Array.from({ length: 32 }, (_, index) => index + 1), ...Array.from({ length: 32 }, (_, index) => index + 1)]);
  expect(value(await deliverPendingEvents(records, confirmations, d1, 5))).toBe(5);
  expect(numbers(d1).slice(64)).toEqual([1, 2, 3, 4, 5]);
  expect(value(await deliverPendingEvents(records, confirmations, d1, 0))).toBe(0);
  expect(d1.sent).toHaveLength(69);
  expect(await queueLength("a1", "d1")).toBe(33);

  // A limit that is not a whole number that is not negative is refused, and a member without an event receives no frame.
  for (const limit of [-1, 1.5, Number.NaN]) {
    expect(await deliverPendingEvents(records, confirmations, d1, limit)).toMatchObject({ ok: false, reason: "invalid" });
  }
  const other = session("a1", "d2");
  expect(value(await deliverPendingEvents(records, confirmations, other, LIMIT))).toBe(0);
  expect(other.sent).toEqual([]);
});

test("GRP-29: a barrier waits for the confirmations of the earlier events", async () => {
  const record = groupRecord("g1", ["d1", "d2"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  const commit = await append("g1", "commit", 1, "d1", "Y29tbWl0");
  const next = await append("g1", "message", 1, "d1", text("message-2"));
  const welcome = await append("g1", "welcome", 1, "d1", "d2");
  expect([message.number, commit.number, next.number, welcome.number]).toEqual([1, 2, 3, 4]);
  for (const number of [1, 2, 3, 4]) await queue(record, pendingEvent("g1", number));

  // With a message and a commit in its queue, the session of `d2` receives the message and no commit.
  const d1 = session("a1", "d1");
  const d2 = session("a1", "d2");
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT))).toBe(1);
  expect(numbers(d2)).toEqual([1]);
  expect(frameAt(d2, 0)).toMatchObject({ kind: "message", message: text("message-1") });
  expect(d2.sent.some((frame) => (frame as Record<string, unknown>).kind === "commit")).toBe(false);

  // The confirmation of another member does not open the barrier of `d2`: a barrier of a member holds no event of another member.
  expect((await confirmations.confirm("g1", "d1", 1)).ok).toBe(true);
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT))).toBe(1);
  expect(numbers(d2)).toEqual([1, 1]);
  expect(await queueLength("a1", "d2")).toBe(4);

  // After the confirmation of the message, `d2` receives the commit. The message that follows the commit is no barrier, and the welcome waits for the confirmations of the commit and of that message.
  expect((await confirmations.confirm("g1", "d2", 1)).ok).toBe(true);
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT))).toBe(3);
  expect(numbers(d2)).toEqual([1, 1, 1, 2, 3]);
  expect(frameAt(d2, 3)).toEqual({ type: "event", group_id: "g1", number: 2, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" });

  // The welcome is a barrier as well. The confirmation of the commit alone does not open it: every earlier event of the group must be confirmed.
  // The barrier of a group holds no event of another group: the commit of `g2`, whose number is 1, is sent.
  const second = groupRecord("g2", ["d2"]);
  const alone = await append("g2", "commit", 1, "d1", "Y29tbWl0");
  await queue(second, pendingEvent("g2", alone.number));
  expect((await confirmations.confirm("g1", "d2", 2)).ok).toBe(true);
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT))).toBe(4);
  expect(numbers(d2).slice(5)).toEqual([1, 2, 3, 1]);
  expect(frameAt(d2, 8)).toEqual({ type: "event", group_id: "g2", number: 1, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" });

  // After the confirmation of the message that follows the commit, `d2` receives the welcome.
  expect((await confirmations.confirm("g1", "d2", 3)).ok).toBe(true);
  expect(value(await deliverPendingEvents(records, confirmations, d2, LIMIT))).toBe(5);
  expect(frames(d2).slice(-5).map((frame) => frame.kind)).toEqual(["message", "commit", "message", "welcome", "commit"]);
  expect(frameAt(d2, 12)).toEqual({ type: "event", group_id: "g1", number: 4, kind: "welcome", epoch: 1, sender: "d1", payload: "d2" });
  expect(numbers(d2)).toEqual([1, 1, 1, 2, 3, 1, 2, 3, 1, 1, 2, 3, 4, 1]);

  // A member that confirmed every earlier event receives the message, the commit, the next message and the welcome of its group.
  expect((await confirmations.confirm("g1", "d1", 2)).ok).toBe(true);
  expect((await confirmations.confirm("g1", "d1", 3)).ok).toBe(true);
  expect(value(await deliverPendingEvents(records, confirmations, d1, LIMIT))).toBe(4);
  expect(numbers(d1)).toEqual([1, 2, 3, 4]);
  expect(frames(d1).map((frame) => frame.kind)).toEqual(["message", "commit", "message", "welcome"]);

  // Every event of `d2` is still in the queue: a barrier that waits sends nothing, and no receipt removed an event.
  expect(await queueLength("a1", "d2")).toBe(5);
});

test("GRP-30: a session in the state waiting receives no event", async () => {
  const record = groupRecord("g1", ["d1"]);
  const message = await append("g1", "message", 0, "d1", text("message-1"));
  await queue(record, pendingEvent("g1", message.number));

  // A session in the state `waiting` receives no frame, whatever its account and its member are.
  const waiting = session("a1", "d1", "waiting");
  expect(value(await deliverPendingEvents(records, confirmations, waiting, LIMIT))).toBe(0);
  expect(waiting.sent).toEqual([]);
  const unbound = session("", "", "waiting");
  expect(value(await deliverPendingEvents(records, confirmations, unbound, LIMIT))).toBe(0);
  expect(unbound.sent).toEqual([]);

  // A closed session receives no frame either, and the event stays in the queue.
  const closed = session("a1", "d1", "closed");
  expect(value(await deliverPendingEvents(records, confirmations, closed, LIMIT))).toBe(0);
  expect(closed.sent).toEqual([]);
  expect(await queueLength("a1", "d1")).toBe(1);

  // The session that is open receives the event.
  const open = session("a1", "d1");
  expect(value(await deliverPendingEvents(records, confirmations, open, LIMIT))).toBe(1);
  expect(numbers(open)).toEqual([1]);
  expect(frames(open).every((frame) => frame.type === "event")).toBe(true);
});
