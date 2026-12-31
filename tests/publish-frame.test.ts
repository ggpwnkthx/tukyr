import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import type { PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type GroupEvent } from "../src/groups/events.ts";
import { openGroupStore, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { deliverPendingEvents } from "../src/messaging/delivery.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore, type IdempotencyStore } from "../src/messaging/idempotency.ts";
import { pendingEventsOf, type PendingEvent } from "../src/messaging/queue.ts";
import {
  publishFrameHandler,
  publishRequestServices,
  publishRoutes,
  type MessageRecord,
  type PublishStores,
} from "../src/messaging/publish.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore, type TopicStore } from "../src/messaging/topics.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

/** The time of the tests, in seconds. */
const NOW = 1_700_000_000;

const MESSAGES_URL = "https://gateway.test/v1/messages";

/** The base64url text of the application message of the tests, which is the base64url of the plain text `message-marker-1`. */
const MESSAGE = "bWVzc2FnZS1tYXJrZXItMQ";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The identifier of the device group of the account `a1`, which holds `d1` and `d2` at the epoch 0. */
const G1 = Buffer.alloc(32, 1).toString("base64url");

/** An identifier that no group of the tests has. */
const UNKNOWN = Buffer.alloc(32, 9).toString("base64url");

/** The identifier of the conversation group of the accounts `a1` and `a2`, which holds `d1` of `a1` and `d3` of `a2`. */
const CONVERSATION = Buffer.alloc(32, 3).toString("base64url");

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
/** The signature key of the device `d1` of the account `a1`, which the connection token of the tests is bound to. */
let first: MemberKey;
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
    if (deviceId === "d1") first = key;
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

/** The check of the connection token of the tests: the token of the account `a1` that is bound to the key of the device `d1`. */
const tokenCheck: TokenCheck = async () =>
  success({ subject: "a1", audience: "tukyr", scopes: ["tukyr"], expiresAt: NOW + 3600, notBefore: NOW, jkt: first.thumbprint });

/** A router with the route of the publish request over the given stores and the given hook of the alerts. */
function gateway(shared: PublishStores, hook?: (message: MessageRecord) => Promise<void>): Router {
  const router = createRouter();
  publishRoutes(router, tokenCheck, publishRequestServices(shared, hook));
  return router;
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

/** A `commit` frame of the group `G1`, whose sender is `d1` and which has no proposal. */
function commit(): object {
  return { type: "commit", group_id: G1, epoch: 0, sender: "d1", proposals: [], payload: "Y29tbWl0" };
}

/** A publish request of the device `d1` to its own account, with the given changes. */
function httpRequest(changes: Record<string, unknown> = {}): Request {
  return new Request(MESSAGES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: MESSAGE, ...changes }),
  });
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

test("one published message gives one event number, one message record and one pending event for each member", async () => {
  // A `publish` frame of device `d1`.
  const published = await answer(table, d1, publish({ request_id: "r1" }));
  expect(published).toMatchObject({ type: "published", sequence: 1 });
  // The handler of the frame stores the application message of the frame.
  await expectOneMessage(G1, 1, String(published.message_id), 1);
  expect(value(await records.read("application-message", `${G1}/${String(published.message_id)}`))).toBe(MESSAGE);

  // A publish request of the same device over HTTP.
  const router = gateway(stores());
  const accepted = await router.handle(httpRequest());
  expect(accepted.status).toBe(202);
  const body = (await accepted.json()) as { message_id: string; sequence: number };
  expect(body.sequence).toBe(2);
  await expectOneMessage(G1, 2, body.message_id, 2);
  // The route stores the text of the message in the record of the kind `message` and in the event of the group only.
  expect(await records.read("application-message", `${G1}/${body.message_id}`)).toMatchObject({ ok: false, reason: "not_found" });

  // The log of the group holds the two message events, each one time and in the order of their numbers.
  expect(await groupEvents(G1)).toEqual([
    { groupId: G1, number: 1, kind: "message", epoch: 0, sender: "d1", payload: MESSAGE },
    { groupId: G1, number: 2, kind: "message", epoch: 0, sender: "d1", payload: MESSAGE },
  ]);
  expect(value(await records.read("group-event-number", G1))).toBe("2");
  // The two identifiers of the messages differ in random bits after the time, so the list of the records of the kind
  // `message` is compared as a sorted list.
  const all = await listed("message", "application-message", "pending-event");
  expect(all["application-message"]).toEqual([`${G1}/${String(published.message_id)}`]);
  expect(all["pending-event"]).toEqual([`a1/d1/${G1}/1`, `a1/d1/${G1}/2`, `a1/d2/${G1}/1`, `a1/d2/${G1}/2`]);
  expect([...(all["message"] ?? [])].sort()).toEqual([`${G1}/${String(published.message_id)}`, `${G1}/${body.message_id}`].sort());
});

/**
 * Checks that the store holds exactly one record of the kind `message`, one
 * event of the group and one pending event for each member for the message of
 * the given identifier.
 */
async function expectOneMessage(groupId: string, number: number, messageId: string, sequence: number): Promise<void> {
  expect(await messageOf(groupId, messageId)).toEqual({
    id: messageId,
    sender: "d1",
    recipient: "a1",
    channel: "device",
    groupId,
    topic: "alerts",
    sequence,
    expiresAt: NOW + 86_400,
    message: MESSAGE,
  });
  const logged = (await groupEvents(groupId)).filter((event) => event.number === number);
  expect(logged).toEqual([{ groupId, number, kind: "message", epoch: 0, sender: "d1", payload: MESSAGE }]);
  for (const deviceId of ["d1", "d2"]) {
    const events = (await eventsOf("a1", deviceId)).filter((event) => event.groupId === groupId && event.number === number);
    expect(events).toEqual([
      {
        account: "a1",
        deviceId,
        groupId,
        number,
        messageId,
        topic: "alerts",
        sequence,
        expiresAt: NOW + 86_400,
      },
    ]);
  }
}

test("GTW-30: a publish frame for a revoked account gives an error frame with 403", async () => {
  // The account `a2` has a device, and it lets the account `a1` send messages to it.
  const saved = await devices.save({ account: "a2", deviceId: "d3", platform: "webpush", kind: "client", token: "token-d3", keyPackages: ["kp-d3"] });
  expect(saved.ok).toBe(true);
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  const created = await groups.create({
    id: CONVERSATION,
    kind: "conversation",
    accounts: ["a1", "a2"],
    service: null,
    epoch: 0,
    members: ["d1", "d3"],
    broken: false,
  });
  expect(created.ok).toBe(true);
  const frame = publish({ request_id: "r1", group_id: CONVERSATION, recipient: "a2", channel: "conversation", idempotency_key: "k1" });

  // An operator revokes the account `a2`: a frame of `d1` for `a2` gets an `error` frame with the code `forbidden` and
  // the status 403, the session stays open, and nothing is written.
  expect((await revocations.add("a2")).ok).toBe(true);
  const refused = await answer(table, d1, frame);
  expect(refused).toEqual({ type: "error", request_id: "r1", code: "forbidden", status: 403 });
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);
  expect(await listed("message", "group-event", "pending-event", "application-message", "topic-sequence")).toEqual({
    message: [],
    "group-event": [],
    "pending-event": [],
    "application-message": [],
    "topic-sequence": [],
  });

  // The account of the sender is revoked as well: a frame of `d1` for its own account is refused the same way.
  expect((await revocations.add("a1")).ok).toBe(true);
  expect(await answer(table, d1, publish({ request_id: "r2" }))).toEqual({ type: "error", request_id: "r2", code: "forbidden", status: 403 });
  expect(d1.state).toBe("open");

  // The operator removes the revocation of `a2`, and the frame is accepted.
  expect((await revocations.remove("a2")).ok).toBe(true);
  const published = await answer(table, d1, frame);
  expect(published).toMatchObject({ type: "published", request_id: "r1", sequence: 1 });
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);
});

test("MSG-39: the limit counts both paths together", async () => {
  // The route and the handler of the frame share the stores, and so the limiter of the sender `a1/d1`.
  const shared = stores();
  const frameTable = createFrameTable();
  frameTable.set("publish", publishFrameHandler(shared));
  const router = gateway(shared);

  // 60 messages over HTTP and 60 messages on the session of `d1`.
  for (let index = 0; index < 60; index += 1) {
    const accepted = await router.handle(httpRequest());
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ message_id: expect.any(String), sequence: index + 1 });
  }
  for (let index = 0; index < 60; index += 1) {
    const published = await answer(frameTable, d1, publish({ request_id: `r${index}`, idempotency_key: "" }));
    expect(published).toMatchObject({ type: "published", sequence: 61 + index });
  }

  // The next message of the sender is refused on both paths, and the session stays open.
  const refused = await router.handle(httpRequest());
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({
    type: "about:blank",
    title: "Too many requests",
    status: 429,
    detail: "The sender exceeds 120 publish requests per minute.",
  });
  expect(await answer(frameTable, d1, publish({ request_id: "r-next", idempotency_key: "" }))).toEqual({
    type: "error",
    request_id: "r-next",
    code: "rate_limited",
    status: 429,
  });
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);
  expect(value(await records.list("message"))).toHaveLength(120);

  // A frame that was read and refused by a check counts for the limit like an accepted frame: the one request of a
  // sender that may send one request per minute is used by a frame of the wrong epoch.
  const strict = tableFor(records, 1);
  expect(await answer(strict, d2, publish({ request_id: "s1", epoch: 1 }))).toEqual({ type: "error", request_id: "s1", code: "conflict", status: 409 });
  expect(await answer(strict, d2, publish({ request_id: "s2" }))).toEqual({ type: "error", request_id: "s2", code: "rate_limited", status: 429 });
  // A frame that is not a publish frame is read before the limiter and is not counted.
  const lenient = tableFor(records, 1);
  expect(await answer(lenient, d2, publish({ request_id: "s3", channel: "room" }))).toEqual({ type: "error", request_id: "s3", code: "bad_request", status: 400 });
  expect(await answer(lenient, d2, publish({ request_id: "s4" }))).toMatchObject({ type: "published" });
});

test("a commit before the acceptance gives conflict", async () => {
  // The lookup of the idempotency key of the frame waits, so that the frame of device `d1` has passed the check of
  // the channel, the grant, the group and the membership when the commit arrives.
  let markReached = (): void => {};
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let open = (): void => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const keys = openIdempotencyStore(records);
  const gated: IdempotencyStore = {
    async find(sender: string, key: string): Promise<Outcome<string>> {
      markReached();
      await gate;
      return keys.find(sender, key);
    },
    save: keys.save,
    sweep: keys.sweep,
  };
  const frameTable = tableFor(records, 2, gated);

  const pending = frameTable.handle(d1, publish({ request_id: "r1", idempotency_key: "k1", epoch: 0 }));
  await reached;

  // A commit of `d1` ends the epoch 0 of the group while the message waits: it is the event 1 of the group.
  const committed = await frameTable.handle(d1, commit());
  expect(committed).toEqual({ ok: true, kind: "success", value: { type: "commit_result", group_id: G1, epoch: 1 } });
  expect(value(await groups.read(G1))).toMatchObject({ epoch: 1, members: ["d1", "d2"] });
  open();

  // The message of the epoch 0 is refused with `conflict`, and nothing is written for it.
  expect(await pending).toEqual({
    ok: true,
    kind: "success",
    value: { type: "error", request_id: "r1", code: "conflict", status: 409 },
  });
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);
  expect(await listed("message", "pending-event", "application-message", "topic-sequence", "idempotency-key")).toEqual({
    message: [],
    "pending-event": [],
    "application-message": [],
    "topic-sequence": [],
    "idempotency-key": [],
  });
  expect(await groupEvents(G1)).toEqual([{ groupId: G1, number: 1, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" }]);
  expect(value(await records.read("group-event-number", G1))).toBe("1");

  // The refused frame counts for the limit: the sender may send two requests per minute, the refused frame is the
  // first one, a frame of the epoch 1 is the second one, and a later frame is refused by the limiter.
  const accepted = await answer(frameTable, d1, publish({ request_id: "r2", idempotency_key: "k2", epoch: 1 }));
  expect(accepted).toMatchObject({ type: "published", request_id: "r2", sequence: 1 });
  expect((await messageOf(G1, String(accepted.message_id))).sender).toBe("d1");
  expect(await answer(frameTable, d1, publish({ request_id: "r3", idempotency_key: "k3", epoch: 1 }))).toEqual({
    type: "error",
    request_id: "r3",
    code: "rate_limited",
    status: 429,
  });
});

test("a repeated key answers after the epoch moved on", async () => {
  // Device `d1` publishes a message of the epoch 0 with the key `k1`.
  const published = await answer(table, d1, publish({ request_id: "r1", idempotency_key: "k1", epoch: 0 }));
  expect(published).toMatchObject({ type: "published", sequence: 1 });
  const messageId = String(published.message_id);

  // A commit of `d1` ends the epoch 0: it is the event 2 of the group, after the message.
  const committed = await table.handle(d1, commit());
  expect(committed).toMatchObject({ ok: true, value: { type: "commit_result", group_id: G1, epoch: 1 } });
  expect(await groupEvents(G1)).toEqual([
    { groupId: G1, number: 1, kind: "message", epoch: 0, sender: "d1", payload: MESSAGE },
    { groupId: G1, number: 2, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" },
  ]);

  // The same frame again gets the identifier and the sequence number of the first message, and no new message is written.
  const repeated = await answer(table, d1, publish({ request_id: "r2", idempotency_key: "k1", epoch: 0 }));
  expect(repeated).toEqual({ type: "published", request_id: "r2", message_id: messageId, sequence: 1 });
  expect(await groupEvents(G1)).toHaveLength(2);
  expect(value(await records.list("message"))).toEqual([`${G1}/${messageId}`]);

  // The key with another application message is in conflict, and a new key with the epoch 0 is refused by the epoch.
  expect(await answer(table, d1, publish({ request_id: "r3", idempotency_key: "k1", epoch: 0, message: "b3RoZXItbWVzc2FnZQ" }))).toEqual({
    type: "error",
    request_id: "r3",
    code: "conflict",
    status: 409,
  });
  expect(await answer(table, d1, publish({ request_id: "r4", idempotency_key: "k2", epoch: 0 }))).toEqual({
    type: "error",
    request_id: "r4",
    code: "conflict",
    status: 409,
  });
  expect(await groupEvents(G1)).toHaveLength(2);
  expect(value(await records.list("message"))).toEqual([`${G1}/${messageId}`]);
});

test("the alerts of a new message start without holding the answer", async () => {
  // The hook of the alerts never settles, like a push service that is silent.
  let started = 0;
  const never = (): Promise<void> => {
    started += 1;
    return new Promise<void>(() => {
      // The alerts of this message never end.
    });
  };
  const frameTable = createFrameTable();
  frameTable.set("publish", publishFrameHandler(stores(), never));
  const router = gateway(stores(), never);

  // The answer of the frame does not wait for the alerts, and the alerts of the new message were started.
  const published = await answer(frameTable, d1, publish({ request_id: "r1", idempotency_key: "k1" }));
  expect(published).toMatchObject({ type: "published", request_id: "r1", sequence: 1 });
  expect(started).toBe(1);

  // The answer of the publish request does not wait for the alerts either.
  const accepted = await router.handle(httpRequest());
  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toEqual({ message_id: expect.any(String), sequence: 2 });
  expect(started).toBe(2);

  // A repeated idempotency key is no new message: its alerts are not started, and its answer is the first message.
  const repeated = await answer(frameTable, d1, publish({ request_id: "r2", idempotency_key: "k1" }));
  expect(repeated).toEqual({ type: "published", request_id: "r2", message_id: published.message_id, sequence: 1 });
  const repeatedRequest = await router.handle(httpRequest({ idempotency_key: "k1" }));
  expect(repeatedRequest.status).toBe(202);
  expect(await repeatedRequest.json()).toEqual({ message_id: published.message_id, sequence: 1 });
  expect(started).toBe(2);

  // A hook of the alerts that rejects changes no answer, and its rejection is caught.
  const failing = (): Promise<void> => Promise.reject(new Error("The push service failed."));
  const failingFrames = createFrameTable();
  failingFrames.set("publish", publishFrameHandler(stores(), failing));
  const failingRouter = gateway(stores(), failing);
  expect(await answer(failingFrames, d1, publish({ request_id: "r3", idempotency_key: "k3" }))).toMatchObject({
    type: "published",
    request_id: "r3",
    sequence: 3,
  });
  const acceptedAgain = await failingRouter.handle(httpRequest({ idempotency_key: "k5" }));
  expect(acceptedAgain.status).toBe(202);
  expect(await acceptedAgain.json()).toEqual({ message_id: expect.any(String), sequence: 4 });
  // A hook that throws before it returns a promise fails like a hook that rejects.
  const throwing = (): Promise<void> => {
    throw new Error("The hook of the alerts is broken.");
  };
  const throwingFrames = createFrameTable();
  throwingFrames.set("publish", publishFrameHandler(stores(), throwing));
  expect(await answer(throwingFrames, d1, publish({ request_id: "r4", idempotency_key: "k4" }))).toMatchObject({
    type: "published",
    request_id: "r4",
    sequence: 5,
  });

  // The rejections were handled: a rejection that no handler caught would fail this test.
  await Bun.sleep(10);
  expect(started).toBe(2);
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);
});
