import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import type { PublishPolicy } from "../src/config.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog } from "../src/groups/events.ts";
import { openGroupStore, type GroupStore } from "../src/groups/groups.ts";
import { droppingMessageCopies, removeApplicationMessage } from "../src/groups/messages.ts";
import { deliverPendingEvents, receiptHandler } from "../src/messaging/delivery.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import { pendingEventsOf, removeExpiredEvents, removePendingEventsOfDevice } from "../src/messaging/queue.ts";
import { publishFrameHandler, type PublishStores } from "../src/messaging/publish.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore, type TopicStore } from "../src/messaging/topics.ts";
import type { Outcome } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The time of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The lifetime of a message on a topic without settings, in seconds. */
const DAY = 86_400;

/** The base64url text of the application message of the tests, which is the base64url of the plain text `message-marker-2`. */
const MARKER = "bWVzc2FnZS1tYXJrZXItMg";

/** The plain text that the marker text encodes. */
const PLAIN_MARKER = "message-marker-2";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The identifier of the device group of the account `a1` whose only member is `d1`. */
const G1 = Buffer.alloc(32, 1).toString("base64url");

/**
 * The identifier of the conversation group of the accounts `a1` and `a2`, whose members are `d1` of `a1` and `d3` of `a2`.
 * A device group and a conversation group of the same account are two groups of different keys.
 */
const CONVERSATION = Buffer.alloc(32, 2).toString("base64url");

/** A publish policy without a rule, which permits no service. */
const NO_RULES: PublishPolicy = { permits: () => false, names: () => false };

/** A session in the state `open` that records the frames it sends and the codes with which it closes. */
interface RecordingSession extends Session {
  sent: object[];
  codes: number[];
}

function openSession(account: string, member: string): RecordingSession {
  const sent: object[] = [];
  const codes: number[] = [];
  const session: RecordingSession = {
    id: `session-${account}-${member}`,
    state: "open",
    account,
    member,
    sent,
    codes,
    send(frame: object): void {
      sent.push(frame);
    },
    close(code: number): void {
      codes.push(code);
      session.state = "closed";
    },
  };
  return session;
}

/** One file of the data directory with its text. */
interface File {
  path: string;
  text: string;
}

let directory: string;
/** The directory of the records. */
let dataDir: string;
let records: RecordStore;
/** The store that drops the copies of a message when its last pending event leaves the queue. */
let dropping: RecordStore;
let devices: DeviceStore;
let groups: GroupStore;
let grants: GrantStore;
let topics: TopicStore;
let revocations: RevocationStore;
let confirmations: ConfirmationLog;
let clock: Clock;
/** The table of the frames of a session with its handlers of the types `publish` and `receipt`. */
let table: FrameTable;
/** The session of device `d1` of the account `a1`, a member of both groups. */
let d1: RecordingSession;
/** The session of device `d3` of the account `a2`, a member of the conversation group. */
let d3: RecordingSession;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "tukyr-message-copy-"));
  dataDir = join(directory, "data");
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(dataDir, dataKey));
  dropping = droppingMessageCopies(records);
  devices = value(await openDeviceStore(records, dataKey));
  groups = openGroupStore(records);
  grants = openGrantStore(records);
  topics = openTopicStore(records);
  revocations = value(await openRevocationStore(records));
  confirmations = openConfirmationLog(records);
  clock = { now: () => NOW };

  for (const [account, deviceId] of [
    ["a1", "d1"],
    ["a2", "d3"],
  ] as const) {
    const saved = await devices.save({
      account,
      deviceId,
      platform: "webpush",
      kind: "client",
      token: `token-${account}-${deviceId}`,
      keyPackages: [`kp-${account}-${deviceId}`],
    });
    expect(saved.ok).toBe(true);
  }
  const deviceGroup = await groups.create({ id: G1, kind: "device", accounts: ["a1"], service: null, epoch: 0, members: ["d1"], broken: false });
  expect(deviceGroup.ok).toBe(true);
  const conversation = await groups.create({
    id: CONVERSATION,
    kind: "conversation",
    accounts: ["a1", "a2"],
    service: null,
    epoch: 0,
    members: ["d1", "d3"],
    broken: false,
  });
  expect(conversation.ok).toBe(true);
  // The account `a2` lets the account `a1` send messages to it.
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);

  const stores: PublishStores = {
    policy: NO_RULES,
    devices,
    groups,
    records,
    topics,
    revocations,
    grants,
    clock,
    idempotency: openIdempotencyStore(records),
    limiter: createRateLimiter(120, 60, clock),
    maxChars: MAX_CHARS,
  };
  table = createFrameTable();
  table.set("publish", publishFrameHandler(stores));
  // The handler of a receipt gets the store that drops the copies of a message.
  table.set("receipt", receiptHandler(dropping, confirmations, clock));

  d1 = openSession("a1", "d1");
  d3 = openSession("a2", "d3");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** A `publish` frame of a group at the epoch `0`, which device `d1` sends to its own account. */
function publish(groupId: string, requestId: string, key: string, changes: Record<string, unknown> = {}): object {
  return {
    type: "publish",
    request_id: requestId,
    group_id: groupId,
    epoch: 0,
    recipient: "a1",
    channel: "device",
    topic: "alerts",
    message: MARKER,
    idempotency_key: key,
    ...changes,
  };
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

/** Every file below a directory with its text. */
function filesBelow(dir: string): File[] {
  const files: File[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...filesBelow(path));
      continue;
    }
    files.push({ path, text: readFileSync(path, "utf8") });
  }
  return files;
}

/** The paths of the files of the data directory whose text holds the marker text or the plain text that it encodes. */
function filesWithMarker(): string[] {
  return filesBelow(dataDir)
    .filter((file) => file.text.includes(MARKER) || file.text.includes(PLAIN_MARKER))
    .map((file) => file.path.slice(dataDir.length + 1));
}

/** The identifiers of the records of the kinds that hold the text of a message. */
async function copies(): Promise<Record<string, string[]>> {
  const kinds = ["application-message", "message", "group-event"];
  const listed: Record<string, string[]> = {};
  for (const kind of kinds) listed[kind] = value(await records.list(kind));
  return listed;
}

test("GTW-19: the data directory keeps no copy after the last receipt", async () => {
  // Device `d1` publishes a message in the group whose only member is `d1`: the message has one pending event.
  const published = await answer(d1, publish(G1, "r1", "k1"));
  expect(published).toMatchObject({ type: "published", request_id: "r1", sequence: 1 });
  const messageId = String(published.message_id);
  expect(value(await records.list("pending-event"))).toEqual([`a1/d1/${G1}/1`]);
  expect(await copies()).toEqual({
    "application-message": [`${G1}/${messageId}`],
    message: [`${G1}/${messageId}`],
    "group-event": [`${G1}/1`],
  });
  expect(filesWithMarker()).toHaveLength(3);

  // The member receives the event and sends its receipt, which removes the only pending event of the message.
  expect(value(await deliverPendingEvents(dropping, confirmations, d1, 32, NOW))).toBe(1);
  // The session received the answer to its `publish` frame and then the event of the message.
  expect(d1.sent).toHaveLength(2);
  expect(d1.sent[1]).toMatchObject({ type: "event", group_id: G1, number: 1, kind: "message", message: MARKER });
  const receipt = await answer(d1, { type: "receipt", group_id: G1, number: 1 });
  expect(receipt).toEqual({ type: "receipt", group_id: G1, number: 1 });

  // No file of the data directory holds the text of the message, and no record of the three kinds is left.
  expect(filesWithMarker()).toEqual([]);
  expect(await copies()).toEqual({ "application-message": [], message: [], "group-event": [] });
  expect(value(await records.list("pending-event"))).toEqual([]);
  expect(await pendingEventsOf(records, "a1", "d1")).toMatchObject({ ok: false, reason: "not_found" });

  // The records that hold no text of a message stay: the number of the last event of the group, the sequence number
  // of the topic, the confirmation of the member and the idempotency key with its digest.
  expect(value(await records.read("group-event-number", G1))).toBe("1");
  expect(value(await records.read("topic-sequence", `${G1}/alerts`))).toBe("1");
  expect(value(await records.read("group-confirmation", `${G1}/d1/1`))).toBe("1");
  expect(value(await records.read("idempotency-key", `a1%2Fd1/k1`))).not.toContain(MARKER);

  // The next message of the topic gets the next sequence number, and a receipt for the event that is gone writes nothing.
  const next = await answer(d1, publish(G1, "r2", "k2"));
  expect(next).toMatchObject({ type: "published", sequence: 2 });
  const again = await answer(d1, { type: "receipt", group_id: G1, number: 1 });
  expect(again).toEqual({ type: "receipt", group_id: G1, number: 1 });
  expect(await copies()).toEqual({ "application-message": [`${G1}/${String(next.message_id)}`], message: [`${G1}/${String(next.message_id)}`], "group-event": [`${G1}/2`] });

  // The number of the last event of the group stays, so the event of the next message is the event 2 and the order of
  // the events of the group survives the removal of the event 1.
  expect(value(await records.read("group-event-number", G1))).toBe("2");
  expect(value(await openEventLog(records).of(G1)).map((event) => event.number)).toEqual([2]);
});

test("GTW-19: no copy stays after the expiry", async () => {
  // A message of device `d1` in the group whose only member is `d1`.
  const published = await answer(d1, publish(G1, "r1", "k1"));
  const messageId = String(published.message_id);
  expect(filesWithMarker()).toHaveLength(3);

  // The message expires: `removeExpiredEvents` takes its pending event out of the queue over the store that drops the
  // copies of a message.
  const expired = value(await removeExpiredEvents(dropping, NOW + DAY + 1));
  expect(expired.map((event) => [event.groupId, event.number, event.messageId])).toEqual([[G1, 1, messageId]]);
  expect(await copies()).toEqual({ "application-message": [], message: [], "group-event": [] });
  expect(filesWithMarker()).toEqual([]);
  expect(value(await records.list("pending-event"))).toEqual([]);

  // A message of the conversation group waits for `d1` and for `d3`. The removal of the device `d1` takes its pending
  // event out of the queue: the event of `d3` still waits, and the copies of the message stay.
  const both = await answer(d1, publish(CONVERSATION, "r2", "k2", { recipient: "a2", channel: "conversation" }));
  const bothId = String(both.message_id);
  expect(value(await removePendingEventsOfDevice(dropping, "a1", "d1"))).toBe(1);
  expect(value(await pendingEventsOf(records, "a2", "d3")).map((event) => event.messageId)).toEqual([bothId]);
  expect(await copies()).toEqual({
    "application-message": [`${CONVERSATION}/${bothId}`],
    message: [`${CONVERSATION}/${bothId}`],
    "group-event": [`${CONVERSATION}/1`],
  });

  // The member whose event is still waiting receives the text of the message.
  expect(value(await deliverPendingEvents(dropping, confirmations, d3, 32, NOW))).toBe(1);
  expect(d3.sent[0]).toMatchObject({ type: "event", group_id: CONVERSATION, number: 1, kind: "message", message: MARKER });

  // The removal of the device `d3` takes the last pending event of the message out of the queue, and its copies go.
  expect(value(await removePendingEventsOfDevice(dropping, "a2", "d3"))).toBe(1);
  expect(await copies()).toEqual({ "application-message": [], message: [], "group-event": [] });
  expect(filesWithMarker()).toEqual([]);
  expect(value(await records.list("pending-event"))).toEqual([]);
  expect(value(await records.read("group-event-number", CONVERSATION))).toBe("1");
});

test("GTW-19: a message that gets no pending event does not stay", async () => {
  // The devices of the two members of the conversation group are removed: the group still holds `d1` and `d3`, and
  // no member gets a pending event of a message of the group. The account `a2` keeps another device.
  expect((await devices.remove("a1/d1")).ok).toBe(true);
  expect((await devices.remove("a2/d3")).ok).toBe(true);
  const other = await devices.save({ account: "a2", deviceId: "d4", platform: "webpush", kind: "client", token: "token-a2-d4", keyPackages: ["kp-a2-d4"] });
  expect(other.ok).toBe(true);

  // Device `d1` publishes a message to the account `a2`: the message is accepted, and it gets no pending event.
  const published = await answer(d1, publish(CONVERSATION, "r1", "k1", { recipient: "a2", channel: "conversation" }));
  expect(published).toMatchObject({ type: "published", request_id: "r1", sequence: 1 });

  // No record of the message stays in the data directory, and no file holds its text.
  expect(value(await records.list("pending-event"))).toEqual([]);
  expect(await copies()).toEqual({ "application-message": [], message: [], "group-event": [] });
  expect(filesWithMarker()).toEqual([]);

  // The numbers of the group and of the topic stay, so that the next message of the topic gets the sequence 2.
  expect(value(await records.read("group-event-number", CONVERSATION))).toBe("1");
  expect(value(await records.read("topic-sequence", `${CONVERSATION}/alerts`))).toBe("1");
});

test("GTW-19: the message stays while a pending event is in the queue", async () => {
  // Before the receipt, the record of the kind `application-message` holds the text of the message.
  const published = await answer(d1, publish(G1, "r1", "k1"));
  expect(published.type).toBe("published");
  const messageId = String(published.message_id);
  expect(value(await records.read("application-message", `${G1}/${messageId}`))).toBe(MARKER);
  expect(value(await records.read("message", `${G1}/${messageId}`))).toContain(MARKER);
  expect(value(await records.read("group-event", `${G1}/1`))).toContain(MARKER);
  expect(value(await records.list("pending-event"))).toEqual([`a1/d1/${G1}/1`]);

  // A message of a group of two members has two pending events. The receipt of `d1` leaves the pending event of `d3`
  // in the queue, and the copies of the message stay.
  const both = await answer(d1, publish(CONVERSATION, "r2", "k2", { recipient: "a2", channel: "conversation" }));
  expect(both).toMatchObject({ type: "published", sequence: 1 });
  const bothId = String(both.message_id);
  expect(value(await records.list("pending-event"))).toEqual([`a1/d1/${G1}/1`, `a1/d1/${CONVERSATION}/1`, `a2/d3/${CONVERSATION}/1`]);
  expect(await answer(d1, { type: "receipt", group_id: CONVERSATION, number: 1 })).toEqual({ type: "receipt", group_id: CONVERSATION, number: 1 });
  expect(value(await pendingEventsOf(records, "a2", "d3")).map((event) => event.messageId)).toEqual([bothId]);

  // The member whose event is still waiting receives the text of the message.
  expect(value(await deliverPendingEvents(dropping, confirmations, d3, 32, NOW))).toBe(1);
  expect(d3.sent[0]).toMatchObject({
    type: "event",
    group_id: CONVERSATION,
    number: 1,
    kind: "message",
    sender: "d1",
    message_id: bothId,
    message: MARKER,
  });
  expect(value(await records.read("application-message", `${CONVERSATION}/${bothId}`))).toBe(MARKER);
  expect(value(await records.read("message", `${CONVERSATION}/${bothId}`))).toContain(MARKER);
  expect(value(await records.read("group-event", `${CONVERSATION}/1`))).toContain(MARKER);

  // A receipt for an event that is not in the queue removes no copy.
  expect(await answer(d3, { type: "receipt", group_id: CONVERSATION, number: 7 })).toEqual({ type: "receipt", group_id: CONVERSATION, number: 7 });
  expect(value(await records.read("application-message", `${CONVERSATION}/${bothId}`))).toBe(MARKER);

  // The receipt of `d3` removes the last pending event of the message, and its copies go.
  expect(await answer(d3, { type: "receipt", group_id: CONVERSATION, number: 1 })).toEqual({ type: "receipt", group_id: CONVERSATION, number: 1 });
  expect(await copies()).toEqual({ "application-message": [`${G1}/${messageId}`], message: [`${G1}/${messageId}`], "group-event": [`${G1}/1`] });

  // The expiry takes the pending event of the first message out of the queue, and its copies go as well.
  const expired = value(await removeExpiredEvents(dropping, NOW + DAY + 1));
  expect(expired.map((event) => [event.groupId, event.number])).toEqual([[G1, 1]]);
  expect(await copies()).toEqual({ "application-message": [], message: [], "group-event": [] });
  expect(filesWithMarker()).toEqual([]);

  // `removeApplicationMessage` removes the record of one application message. A record that is not there is removed
  // as well, and a name that is not a segment of the identifier of a record names no record.
  expect((await records.write("application-message", `${G1}/m9`, MARKER)).ok).toBe(true);
  expect(await removeApplicationMessage(records, G1, "m9")).toEqual({ kind: "success", ok: true, value: undefined });
  expect(await records.read("application-message", `${G1}/m9`)).toMatchObject({ ok: false, reason: "not_found" });
  expect(await removeApplicationMessage(records, G1, "m9")).toEqual({ kind: "success", ok: true, value: undefined });
  for (const [group, id] of [
    ["", "m9"],
    [G1, ""],
    ["a/b", "m9"],
    [G1, "a/b"],
  ] as const) {
    expect(await removeApplicationMessage(records, group, id)).toMatchObject({ ok: false, reason: "invalid" });
  }
});
