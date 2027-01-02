import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import type { PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type GroupEvent } from "../src/groups/events.ts";
import { openGroupStore, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { deliverPendingEvents } from "../src/messaging/delivery.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore, type IdempotencyStore } from "../src/messaging/idempotency.ts";
import { pendingEventsOf, type PendingEvent } from "../src/messaging/queue.ts";
import {
  publishFrameHandler,
  type MessageRecord,
  type PublishStores,
} from "../src/messaging/publish.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore, type TopicStore } from "../src/messaging/topics.ts";
import { failure, type Outcome } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";
import { createMemberKey } from "./fixtures/member.ts";

/** The time of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The base64url text of the application message of the tests, which is the base64url of the plain text `message-marker-1`. */
const MESSAGE = "bWVzc2FnZS1tYXJrZXItMQ";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The identifier of the device group of the account `a1`, which holds `d1` and `d2` at the epoch 0. */
const G1 = Buffer.alloc(32, 1).toString("base64url");

/** An identifier that no group of the tests has. */
const UNKNOWN = Buffer.alloc(32, 9).toString("base64url");

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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

let directory: string;
let records: RecordStore;
let devices: DeviceStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let grants: GrantStore;
let topics: TopicStore;
let revocations: RevocationStore;
let confirmations: ConfirmationLog;
let clock: Clock;
/** The records of the messages that the hook of the alerts received. */
let alerts: MessageRecord[];
/** The table of the frames of a session with its handlers of the types `publish` and `commit`. */
let table: FrameTable;
/** The session of device `d1` of the account `a1`, a member of the group `G1`. */
let d1: RecordingSession;
/** The session of device `d2` of the account `a1`, a member of the group `G1`. */
let d2: RecordingSession;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "tukyr-publish-frame-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(join(directory, "data"), dataKey));
  devices = value(await openDeviceStore(records, dataKey));
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  grants = openGrantStore(records);
  topics = openTopicStore(records);
  revocations = value(await openRevocationStore(records));
  confirmations = openConfirmationLog(records);
  clock = { now: () => NOW };
  alerts = [];

  for (const deviceId of ["d1", "d2"]) {
    const key = await createMemberKey();
    const saved = await devices.save({
      account: "a1",
      deviceId,
      platform: "webpush",
      kind: "client",
      token: `token-${deviceId}`,
      keyPackages: [`kp-${deviceId}`],
    });
    expect(saved.ok).toBe(true);
    const added = await pool.add({
      id: `kp-${deviceId}`,
      account: "a1",
      deviceId,
      leaf: JSON.stringify({ signature_key: key.jwk.x }),
      signatureKey: key.jwk.x,
      state: "available",
      taker: null,
      mls: null,
    });
    expect(added.ok).toBe(true);
  }
  expect((await groups.create({ id: G1, kind: "device", accounts: ["a1"], service: null, epoch: 0, members: ["d1", "d2"], broken: false })).ok).toBe(true);

  table = tableFor(records, 120);
  d1 = openSession("a1", "d1");
  d2 = openSession("a1", "d2");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The stores that the acceptance of a message reads, over the given record store. */
function stores(over: Partial<PublishStores> = {}): PublishStores {
  return {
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
    ...over,
  };
}

/**
 * The table of frames whose `publish` handler reads and writes the given
 * record store, takes the given store of idempotency keys and permits `limit`
 * publish requests per minute, and whose `commit` handler writes the events of
 * the groups.
 */
function tableFor(store: RecordStore, limit: number, keys: IdempotencyStore = openIdempotencyStore(records)): FrameTable {
  const frameTable = createFrameTable();
  frameTable.set(
    "publish",
    publishFrameHandler(
      stores({ records: store, groups: openGroupStore(store), limiter: createRateLimiter(limit, 60, clock), idempotency: keys }),
      async (message) => {
        alerts.push(message);
      },
    ),
  );
  frameTable.set("commit", commitHandler(groups, pool, openEventLog(records)));
  return frameTable;
}

/** A `publish` frame of the group `G1` at the epoch `0`, which device `d1` sends to its own account. */
function publish(changes: Record<string, unknown> = {}): object {
  return {
    type: "publish",
    request_id: "r0",
    group_id: G1,
    epoch: 0,
    recipient: "a1",
    channel: "device",
    topic: "alerts",
    message: MESSAGE,
    idempotency_key: "k1",
    ...changes,
  };
}

/**
 * The answer of the gateway to a frame that a session sent.
 *
 * The table gives the frame of the answer, and the caller of the table sends
 * it to the session, as the wiring of a session does.
 */
async function answer(frameTable: FrameTable, session: RecordingSession, frame: object): Promise<Record<string, unknown>> {
  const outcome = await frameTable.handle(session, frame);
  if (!outcome.ok) throw new Error("The table of frames gave no frame.");
  session.sent.push(outcome.value);
  return outcome.value as Record<string, unknown>;
}

/** The record of a message of a group. */
async function messageOf(groupId: string, messageId: string): Promise<MessageRecord> {
  return JSON.parse(value(await records.read("message", `${groupId}/${messageId}`))) as MessageRecord;
}

/** The pending events of a member. */
async function eventsOf(account: string, deviceId: string): Promise<PendingEvent[]> {
  const pending = await pendingEventsOf(records, account, deviceId);
  return pending.ok ? pending.value : [];
}

/** The events of a group. */
async function groupEvents(groupId: string): Promise<GroupEvent[]> {
  return value(await openEventLog(records).of(groupId));
}

/** The identifiers of the records of the given kinds. */
async function listed(...kinds: string[]): Promise<Record<string, string[]>> {
  const all: Record<string, string[]> = {};
  for (const kind of kinds) all[kind] = value(await records.list(kind));
  return all;
}

test("MSG-40 MSG-41: a publish frame uses the member of the session", async () => {
  // A `publish` frame from the session of device `d1` is answered with a `published` frame. No key of the frame names the sender.
  const published = await answer(table, d1, publish({ request_id: "r1", sender: "d9", member: "d9" }));
  expect(published.type).toBe("published");
  const messageId = String(published.message_id);

  // The sender of the message is the member of the session, `d1`: the record of the message and the event of the group name it.
  expect((await messageOf(G1, messageId)).sender).toBe("d1");
  const events = await groupEvents(G1);
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({ groupId: G1, number: 1, kind: "message", epoch: 0, sender: "d1", payload: MESSAGE });

  // One pending event is in the queue of each member of the group, and the member `d2` receives the event of the sender `d1`.
  for (const deviceId of ["d1", "d2"]) {
    expect((await eventsOf("a1", deviceId)).map((event) => [event.number, event.messageId, event.topic, event.sequence])).toEqual([[1, messageId, "alerts", 1]]);
  }
  expect(value(await deliverPendingEvents(records, confirmations, d2, 32, NOW))).toBe(1);
  expect(d2.sent[0]).toEqual({
    type: "event",
    group_id: G1,
    number: 1,
    kind: "message",
    epoch: 0,
    sender: "d1",
    message_id: messageId,
    topic: "alerts",
    sequence: 1,
    message: MESSAGE,
    expires_at: NOW + 86_400,
  });

  // The application message is stored under the identifier of the group and of the message, and the hook of the alerts
  // receives the record of the new message.
  expect(value(await records.read("application-message", `${G1}/${messageId}`))).toBe(MESSAGE);
  expect(alerts).toEqual([await messageOf(G1, messageId)]);

  // The other member of the group sends a message of its own, and its sender is `d2`.
  const second = await answer(table, d2, publish({ request_id: "r2", idempotency_key: "k2" }));
  expect(second.type).toBe("published");
  expect((await messageOf(G1, String(second.message_id))).sender).toBe("d2");

  // A frame for the device group of `a1` from a session of another account is refused: its member is not a member of the group.
  for (const stranger of [openSession("a2", "d2"), openSession("a2", "d9"), openSession("a1", "d9")]) {
    const refused = await answer(table, stranger, publish({ request_id: "r3" }));
    expect(refused).toEqual({ type: "error", request_id: "r3", code: "forbidden", status: 403 });
    expect(stranger.state).toBe("open");
  }
  expect(await groupEvents(G1)).toHaveLength(2);
});

test("MSG-42: the published frame carries its three keys", async () => {
  // The `published` frame holds the request identifier `r1`, a `message_id` and the sequence `1`.
  const published = await answer(table, d1, publish({ request_id: "r1" }));
  expect(published).toEqual({ type: "published", request_id: "r1", message_id: expect.any(String), sequence: 1 });
  expect(Object.keys(published).sort()).toEqual(["message_id", "request_id", "sequence", "type"]);
  const messageId = String(published.message_id);
  expect(messageId).toMatch(UUID_V7);
  // The first 48 bits of the identifier are the time of the acceptance in milliseconds.
  expect(Number.parseInt(messageId.replaceAll("-", "").slice(0, 12), 16)).toBe(NOW * 1000);

  // The identifier and the sequence number are those of the record of the message and of its pending events.
  expect(await messageOf(G1, messageId)).toEqual({
    id: messageId,
    sender: "d1",
    senderAccount: "a1",
    recipient: "a1",
    channel: "device",
    groupId: G1,
    topic: "alerts",
    sequence: 1,
    expiresAt: NOW + 86_400,
    message: MESSAGE,
  });
  expect((await eventsOf("a1", "d2"))[0]).toMatchObject({ messageId, sequence: 1, topic: "alerts" });

  // The next message of the topic gets the next number, and another topic of the group starts at 1.
  const second = await answer(table, d1, publish({ request_id: "r2", idempotency_key: "k2" }));
  expect(second).toMatchObject({ request_id: "r2", sequence: 2 });
  const other = await answer(table, d1, publish({ request_id: "r3", idempotency_key: "k3", topic: "news" }));
  expect(other).toMatchObject({ request_id: "r3", sequence: 1 });

  // A frame that repeats the key of the first message with the same application message gets the identifier and the
  // sequence number of the first message, under its own request identifier. It is no new message and asks for no alert.
  const repeated = await answer(table, d1, publish({ request_id: "r4" }));
  expect(repeated).toEqual({ type: "published", request_id: "r4", message_id: messageId, sequence: 1 });
  expect(alerts.map((message) => message.id)).toEqual([messageId, String(second.message_id), String(other.message_id)]);
  expect(await groupEvents(G1)).toHaveLength(3);

  // The time to live and the display text of the frame are read like those of a publish request.
  const short = await answer(table, d1, publish({ request_id: "r5", idempotency_key: "k5", ttl_seconds: 60, display_text: "A message waits." }));
  expect((await messageOf(G1, String(short.message_id))).expiresAt).toBe(NOW + 60);

  // A frame without a group identifier is accepted in the group of its channel, its sender and its recipient.
  const unnamed = await answer(table, d1, publish({ request_id: "r6", idempotency_key: "k6", group_id: undefined }));
  expect(unnamed).toMatchObject({ type: "published", request_id: "r6", sequence: 4 });
});

test("MSG-43 MSG-44: a rejected frame gives an error frame and keeps the session", async () => {
  // A `publish` frame with an application message of the wrong epoch gives an `error` frame with the request
  // identifier `r2`, the code `conflict` and the status 409, and the session stays open.
  const refused = await answer(table, d1, publish({ request_id: "r2", epoch: 1 }));
  expect(refused).toEqual({ type: "error", request_id: "r2", code: "conflict", status: 409 });
  expect(Object.keys(refused).sort()).toEqual(["code", "request_id", "status", "type"]);
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);

  // The rejected frame wrote nothing: no message, no event, no pending event, no application message and no sequence number.
  expect(await listed("message", "group-event", "pending-event", "application-message", "topic-sequence", "idempotency-key")).toEqual({
    message: [],
    "group-event": [],
    "pending-event": [],
    "application-message": [],
    "topic-sequence": [],
    "idempotency-key": [],
  });
  expect(alerts).toEqual([]);

  // The session sends a valid frame after the rejected one.
  const published = await answer(table, d1, publish({ request_id: "r3", idempotency_key: "k3" }));
  expect(published).toMatchObject({ type: "published", request_id: "r3", sequence: 1 });

  // Every rejected frame is answered with an `error` frame whose code and status are those of table 4 of the
  // specification, and no rejected frame closes the session.
  const rejected: { frame: object; code: string; status: number }[] = [
    // The frame is not a publish frame, or a key of the frame is not valid.
    { frame: { type: "publish", request_id: "e1", group_id: G1, epoch: 0, message: MESSAGE }, code: "bad_request", status: 400 },
    { frame: { type: "publish", group_id: G1, epoch: 0, recipient: "a1", channel: "device", topic: "alerts", message: MESSAGE }, code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e2", channel: "room" }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e3", topic: "Alerts!" }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e4", message: "not base64url!" }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e5", ttl_seconds: 1.5 }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e6", idempotency_key: "a".repeat(129) }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: 7 }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e16", epoch: "0" }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e17", epoch: 1.5 }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e18", epoch: -1 }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e19", epoch: undefined }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e20", group_id: 1 }), code: "bad_request", status: 400 },
    { frame: publish({ request_id: "e21", group_id: "" }), code: "bad_request", status: 400 },
    // The sender has no permission, or the member is not in the group.
    { frame: publish({ request_id: "e7", recipient: "a2" }), code: "forbidden", status: 403 },
    // The epoch, the group or the idempotency key is in conflict.
    { frame: publish({ request_id: "e8", group_id: UNKNOWN }), code: "conflict", status: 409 },
    { frame: publish({ request_id: "e9", epoch: 2 }), code: "conflict", status: 409 },
    { frame: publish({ request_id: "e10", idempotency_key: "k3", message: "b3RoZXItbWVzc2FnZQ" }), code: "conflict", status: 409 },
    // The application message is too large.
    { frame: publish({ request_id: "e11", idempotency_key: "k11", message: "A".repeat(MAX_CHARS + 1) }), code: "too_large", status: 413 },
  ];
  for (const { frame, code, status } of rejected) {
    const requestId = typeof (frame as Record<string, unknown>).request_id === "string" ? (frame as Record<string, unknown>).request_id : "";
    expect(await answer(table, d1, frame)).toEqual({ type: "error", request_id: requestId, code, status });
  }

  // A frame for a group of another channel than the channel of its recipient is in conflict with the group of the frame.
  const serviceGroup = Buffer.alloc(32, 2).toString("base64url");
  expect((await groups.create({ id: serviceGroup, kind: "service", accounts: ["a1"], service: "p1", epoch: 0, members: ["service:p1", "d1"], broken: false })).ok).toBe(true);
  expect(await answer(table, d1, publish({ request_id: "e12", group_id: serviceGroup }))).toEqual({
    type: "error",
    request_id: "e12",
    code: "conflict",
    status: 409,
  });

  // The sender that sends more than its publish requests per minute gets the code `rate_limited` and the status 429.
  const strict = tableFor(records, 1);
  expect(await answer(strict, d2, publish({ request_id: "e13", idempotency_key: "k13" }))).toMatchObject({ type: "published" });
  expect(await answer(strict, d2, publish({ request_id: "e14", idempotency_key: "k14" }))).toEqual({
    type: "error",
    request_id: "e14",
    code: "rate_limited",
    status: 429,
  });

  // A check that fails because of a store has no code of table 4: the frame carries the reason of the failure and the status 500.
  const unreadable: RecordStore = {
    ...records,
    read(kind: string, id: string): Promise<Outcome<string>> {
      return kind === "group" ? Promise.resolve(failure("unreadable", "The record cannot be read.")) : records.read(kind, id);
    },
  };
  const broken = tableFor(unreadable, 120);
  expect(await broken.handle(d1, publish({ request_id: "e15" }))).toEqual({
    ok: true,
    kind: "success",
    value: { type: "error", request_id: "e15", code: "unreadable", status: 500 },
  });

  // Every rejected frame left the session open, and only the accepted frames wrote a message.
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);
  expect(value(await records.list("message"))).toHaveLength(2);
  expect(await groupEvents(G1)).toHaveLength(2);
});
