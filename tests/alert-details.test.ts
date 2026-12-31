/**
 * The details of the push alerts: the display text of a message alert, the
 * alerts of the late receipts, the devices that are served side by side, the
 * clock of the offline alert and the records of the requests that go when
 * their message expired or is gone.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenCheck, TokenClaims } from "../src/auth/tokens.ts";
import { systemClock, type Clock } from "../src/clock.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type EventLog } from "../src/groups/events.ts";
import { openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { dropCopiesWhenLast } from "../src/groups/messages.ts";
import { createRouter } from "../src/http/router.ts";
import { deliverPendingEvents, openReceiptLog } from "../src/messaging/delivery.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import {
  publishFrameHandler,
  publishRequestServices,
  publishRoutes,
  type MessageRecord,
  type PublishStores,
} from "../src/messaging/publish.ts";
import { addPendingEvent, type PendingEvent } from "../src/messaging/queue.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore, type TopicStore } from "../src/messaging/topics.ts";
import {
  createAlertPublisher,
  removeStaleAlertRequests,
  requestLateAlerts,
  requestMessageAlerts,
  requestOfflineAlerts,
  type PushOptions,
  type PushResult,
  type PushSender,
} from "../src/push/fallback.ts";
import type { PushPayload } from "../src/push/payload.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import type { Session, SessionState } from "../src/session/handshake.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import { createSessionRegistry, type SessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY } from "./fixtures/env.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

/** The time of the start of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The lifetime of the messages of the tests, in seconds. */
const LIFETIME = 86_400;

/** The largest number of events without a receipt that are in flight on one session (MSG-33). */
const LIMIT = 32;

/** The identifier of the device group of the account `a1`. */
const GROUP_ID = "g1";

/** The status with which the test push service answers. */
const STATUS = 201;

/** The text of an alert for a message without a display text. */
const GENERIC_TEXT = "You have a new message.";

/** The URL of the publish request. */
const MESSAGES_URL = "https://gateway.test/v1/messages";

/** The base64url text of the application message of the tests: base64url of `application-message-marker`. */
const APPLICATION_MESSAGE = Buffer.from("application-message-marker", "utf8").toString("base64url");

/** The base64url text of the commit of the tests. */
const COMMIT = "Y29tbWl0";

/** The largest number of characters of the text of an application message. */
const MAX_CHARS = 49_152;

/** The data directory of a test. */
let dir: string;
/** The record store of the data directory. */
let records: RecordStore;
/** The store of the devices over the record store. */
let devices: DeviceStore;
/** The store of the groups over the record store. */
let groups: GroupStore;
/** The pool of the key packages over the record store. */
let pool: KeyPackagePool;
/** The store of the grants over the record store. */
let grants: GrantStore;
/** The store of the settings of the topics over the record store. */
let topics: TopicStore;
/** The store of the revocations over the record store. */
let revocations: RevocationStore;
/** The registry of the open sessions. */
let registry: SessionRegistry;
/** The log of the group events over the record store. */
let events: EventLog;
/** The log of the confirmations of the members over the record store. */
let confirmations: ConfirmationLog;
/** The time of the replaceable clock of the tests, in seconds. */
let now: number;
/** The replaceable clock of the tests. */
let clock: Clock;
/** The test push service behind the adapter of the platform `webpush`. */
let service: TestPushService;
/** The adapters of the platforms: the test push service is the adapter of `webpush`. */
let adapters: Map<string, PushSender>;
/** The hook that requests the alerts of a new message. */
let publish: (message: MessageRecord) => Promise<void>;
/** The sessions that the tests opened, which the delivery serves. */
let sessions: RecordingSession[];

/** One request that a test push service received. */
interface PushRequest {
  device: DeviceRecord;
  payload: PushPayload;
  options: PushOptions;
}

/** A test push service: it records each request and answers as the test chose. */
interface TestPushService {
  requests: PushRequest[];
  sender: PushSender;
  /** The answer of the service to a request: the default answers at once with the status `STATUS`. */
  answer(device: DeviceRecord): Promise<Outcome<PushResult>>;
}

/** A session that records the frames it sends and the codes with which it closes. */
interface RecordingSession extends Session {
  sent: object[];
  codes: number[];
}

/** A gate that lets every request that waits for it pass when it opens. */
interface Latch {
  open(): void;
  pass(): Promise<void>;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tukyr-alert-details-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(dir, dataKey));
  devices = value(await openDeviceStore(records, dataKey));
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  grants = openGrantStore(records);
  topics = openTopicStore(records);
  revocations = value(await openRevocationStore(records));
  registry = createSessionRegistry();
  events = openEventLog(records);
  confirmations = openConfirmationLog(records);
  sessions = [];

  now = NOW;
  clock = { now: () => now };
  service = testPushService();
  adapters = new Map<string, PushSender>([["webpush", service.sender]]);
  publish = createAlertPublisher(records, registry, devices, adapters, revocations, clock, readGroup);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** A test push service that records each request and answers with the status `STATUS`. */
function testPushService(): TestPushService {
  const service: TestPushService = {
    requests: [],
    async answer(): Promise<Outcome<PushResult>> {
      return success({ result: "sent", reason: null, status: STATUS, retryAfter: null });
    },
    sender: {
      async send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> {
        service.requests.push({ device, payload, options });
        return service.answer(device);
      },
    },
  };
  return service;
}

/** The record of a group, as the store of the groups reads it. */
function readGroup(id: string): Promise<Outcome<GroupRecord>> {
  return groups.read(id);
}

/** The JSON object that the gateway sends for a payload. */
function jsonOf(payload: PushPayload): Record<string, unknown> {
  const parsed: unknown = JSON.parse(JSON.stringify(payload));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The payload is not a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/** The requests that the test push service received for a device. */
function requestsOf(deviceId: string): PushRequest[] {
  return service.requests.filter((request) => request.device.deviceId === deviceId);
}

/** The request at an index of the requests that the test push service received. */
function requestAt(index: number): PushRequest {
  const request = service.requests[index];
  if (request === undefined) throw new Error("The test push service received no request at this index.");
  return request;
}

/** The request that the test push service received for a device and a message. */
function requestFor(deviceId: string, messageId: string): PushRequest {
  const request = requestsOf(deviceId).find((candidate) => candidate.payload.messageId === messageId);
  if (request === undefined) throw new Error("The test push service received no request for this device and this message.");
  return request;
}

/** The record of an alert request, as its text holds it. */
async function alertRecord(id: string): Promise<Record<string, unknown>> {
  return JSON.parse(value(await records.read("alert-request", id))) as Record<string, unknown>;
}

/** The identifiers of the records of the alert requests. */
async function alertRecords(): Promise<string[]> {
  return value(await records.list("alert-request"));
}

/**
 * A valid web push subscription: an `https` endpoint on a host of the
 * allowlist, a `p256dh` key of 65 bytes and an `auth` secret of 16 bytes.
 */
function subscription(endpoint: string): string {
  return JSON.stringify({
    endpoint,
    expirationTime: null,
    keys: {
      p256dh: TEST_VAPID_PUBLIC_KEY,
      auth: Buffer.alloc(16, 9).toString("base64url"),
    },
  });
}

/** A valid client device: the platform `webpush`, a valid web push subscription and one key package. */
function clientDevice(account: string, deviceId: string): DeviceRecord {
  return {
    account,
    deviceId,
    platform: "webpush",
    kind: "client",
    token: subscription(`https://push.test/${deviceId}`),
    keyPackages: [`kp-${deviceId}`],
  };
}

/** A valid notifier: the platform `webpush` and a valid web push subscription. */
function notifier(account: string, deviceId: string): DeviceRecord {
  return {
    account,
    deviceId,
    platform: "webpush",
    kind: "notifier",
    token: subscription(`https://push.test/${deviceId}`),
    keyPackages: [],
  };
}

/** Saves a device in the device store. */
async function save(record: DeviceRecord): Promise<void> {
  expect((await devices.save(record)).ok).toBe(true);
}

/** Adds the key package of a device whose signature key is the given key: the connection token of the device names it. */
async function bind(account: string, deviceId: string, key: MemberKey): Promise<void> {
  const added = await pool.add({
    id: `kp-${deviceId}`,
    account,
    deviceId,
    leaf: JSON.stringify({ signature_key: key.jwk.x }),
    signatureKey: key.jwk.x,
    state: "available",
    taker: null,
    mls: null,
  });
  expect(added.ok).toBe(true);
}

/** The record of a device group of the given accounts, whose members are the given members. */
function groupRecord(id: string, members: string[], accounts: string[] = ["a1"]): GroupRecord {
  return { id, kind: "device", accounts, service: null, epoch: 0, members, broken: false };
}

/** Creates a device group with the given members. */
async function createGroup(id: string, members: string[], accounts: string[] = ["a1"]): Promise<GroupRecord> {
  const record = groupRecord(id, members, accounts);
  expect((await groups.create(record)).ok).toBe(true);
  return record;
}

/** The record of a message of the group `g1` on the topic `alerts`, sent by the given member. */
function messageRecord(id: string, sequence: number, changes: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id,
    sender: "d1",
    recipient: "a1",
    channel: "device",
    groupId: GROUP_ID,
    topic: "alerts",
    sequence,
    expiresAt: NOW + LIFETIME,
    message: APPLICATION_MESSAGE,
    ...changes,
  };
}

/** The pending event of a message for its sender. */
function pendingEventOf(message: MessageRecord, number: number): PendingEvent {
  return {
    account: message.recipient,
    deviceId: message.sender,
    groupId: message.groupId,
    number,
    messageId: message.id,
    topic: message.topic,
    sequence: message.sequence,
    expiresAt: message.expiresAt,
  };
}

/**
 * Accepts a message as the gateway does: the log of the group numbers it, its
 * record is written and one pending event is queued for each member.
 */
async function accept(message: MessageRecord, group: GroupRecord): Promise<void> {
  const event = value(await events.append(message.groupId, "message", group.epoch, message.sender, message.message));
  expect((await records.write("message", `${message.groupId}/${message.id}`, JSON.stringify(message))).ok).toBe(true);
  const queued = await addPendingEvent(records, group, pendingEventOf(message, event.number));
  expect(queued.ok).toBe(true);
}

/** Queues an event that is not a message, a commit or a welcome, as the gateway does when it accepts one. */
async function acceptOtherEvent(
  group: GroupRecord,
  kind: string,
  event: { messageId: string; topic: string; sequence: number; expiresAt: number },
): Promise<PendingEvent> {
  const member = group.members[0] ?? "d1";
  const logged = value(await events.append(group.id, kind, group.epoch, member, COMMIT));
  const pending: PendingEvent = { account: group.accounts[0] ?? "a1", deviceId: member, groupId: group.id, number: logged.number, ...event };
  expect((await addPendingEvent(records, group, pending)).ok).toBe(true);
  return pending;
}

/** Sends the pending events of every open session, as the gateway does when it accepts a message. */
async function deliver(): Promise<void> {
  for (const session of sessions) {
    value(await deliverPendingEvents(records, confirmations, session, LIMIT, clock.now()));
  }
}

/** Accepts a message, sends it on the open sessions and requests its alerts. */
async function publishMessage(message: MessageRecord, group: GroupRecord): Promise<void> {
  await accept(message, group);
  await deliver();
  await publish(message);
}

/** A session that records the frames it sends and the codes with which it closes. */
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

/** Opens a session of a member and keeps it in the registry. */
function open(account: string, member: string): RecordingSession {
  const recording = session(account, member);
  registry.add(recording);
  sessions.push(recording);
  return recording;
}

/** The stores of the acceptance of a publish request. */
function publishStores(): PublishStores {
  return {
    policy: { permits: () => false, names: () => false },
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
}

/** The check of the connection token of the device whose key package holds the given key. */
function checkOf(key: MemberKey, account = "a1"): TokenCheck {
  const claims: TokenClaims = { subject: account, audience: "tukyr", scopes: ["tukyr"], expiresAt: NOW + 3600, notBefore: NOW, jkt: key.thumbprint };
  return async () => success(claims);
}

/** The body of a publish request of the device `d1` to its own account. */
function publishBody(changes: Record<string, unknown> = {}): string {
  return JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: APPLICATION_MESSAGE, ...changes });
}

/** A gate that lets every request that waits for it pass when it opens. */
function latch(): Latch {
  let opened = false;
  let release: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    open(): void {
      opened = true;
      release();
    },
    async pass(): Promise<void> {
      if (!opened) await wait;
    },
  };
}

/** Waits until a condition holds, for the work that a publish request started without waiting for it. */
async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error("The condition of the test was not met.");
}

/** Waits until the record store holds the given number of records of alert requests. */
async function untilRecords(count: number): Promise<void> {
  for (let attempt = 0; attempt < 400 && (await alertRecords()).length < count; attempt += 1) {
    await Bun.sleep(5);
  }
}

/** A record store whose write of the given records of the kind `alert-request` fails. */
function failingWrites(store: RecordStore, ids: string[]): RecordStore {
  return {
    read(kind: string, id: string): Promise<Outcome<string>> {
      return store.read(kind, id);
    },
    list(kind: string): Promise<Outcome<string[]>> {
      return store.list(kind);
    },
    remove(kind: string, id: string): Promise<Outcome<void>> {
      return store.remove(kind, id);
    },
    async write(kind: string, id: string, value: string): Promise<Outcome<void>> {
      if (kind === "alert-request" && ids.includes(id)) return failure("unwritable", "The record cannot be written.");
      return store.write(kind, id, value);
    },
  };
}

/** A record store whose read of one record throws. */
function throwingRead(store: RecordStore, kind: string, id: string): RecordStore {
  return {
    async read(readKind: string, readId: string): Promise<Outcome<string>> {
      if (readKind === kind && readId === id) throw new Error("The store threw.");
      return store.read(readKind, readId);
    },
    write(writeKind: string, writeId: string, value: string): Promise<Outcome<void>> {
      return store.write(writeKind, writeId, value);
    },
    list(listKind: string): Promise<Outcome<string[]>> {
      return store.list(listKind);
    },
    remove(removeKind: string, removeId: string): Promise<Outcome<void>> {
      return store.remove(removeKind, removeId);
    },
  };
}

test("PSH-18: the message alert carries the display text of the message that it names", async () => {
  // The device group of the account `a1`, whose only member is the device `d1`, which has no session.
  await createGroup("device-group", ["d1"]);
  await save(clientDevice("a1", "d1"));
  const key = await createMemberKey();
  await bind("a1", "d1", key);
  const stores = publishStores();

  // A publish request over HTTP with a display text.
  const router = createRouter();
  publishRoutes(router, checkOf(key), publishRequestServices(stores, publish));
  const answer = await router.handle(
    new Request(MESSAGES_URL, { method: "POST", headers: { "content-type": "application/json" }, body: publishBody({ display_text: "display-marker-3" }) }),
  );
  expect(answer.status).toBe(202);
  const accepted = (await answer.json()) as { message_id: string; sequence: number };
  expect(accepted.sequence).toBe(1);
  await until(() => service.requests.length === 1);

  // The payload holds the display text, the message identifier, the topic and the sequence number, and no application message.
  const overHttp = requestFor("d1", accepted.message_id);
  expect(overHttp.payload.text).toBe("display-marker-3");
  expect(jsonOf(overHttp.payload)).toEqual({ text: "display-marker-3", message_id: accepted.message_id, topic: "alerts", sequence: 1 });
  expect(JSON.stringify(overHttp.payload)).not.toContain(APPLICATION_MESSAGE);

  // The record of the message holds the display text, and the record of the request holds none.
  const stored = JSON.parse(value(await records.read("message", `device-group/${accepted.message_id}`))) as Record<string, unknown>;
  expect(stored.displayText).toBe("display-marker-3");
  expect(value(await records.read("alert-request", `a1/d1/${accepted.message_id}`))).not.toContain("display-marker-3");

  // A `publish` frame on a session with a display text.
  const table: FrameTable = createFrameTable();
  table.set("publish", publishFrameHandler(stores, publish));
  const published = await table.handle(session("a1", "d1"), {
    type: "publish",
    request_id: "r1",
    epoch: 0,
    recipient: "a1",
    channel: "device",
    topic: "alerts",
    message: APPLICATION_MESSAGE,
    display_text: "frame-marker-4",
  });
  const frame = value(published) as Record<string, unknown>;
  expect(frame.type).toBe("published");
  const frameId = String(frame.message_id);
  expect(frame.sequence).toBe(2);
  await until(() => service.requests.length === 2);
  const overSession = requestFor("d1", frameId);
  expect(overSession.payload.text).toBe("frame-marker-4");
  expect(jsonOf(overSession.payload)).toEqual({ text: "frame-marker-4", message_id: frameId, topic: "alerts", sequence: 2 });
  expect(JSON.parse(value(await records.read("message", `device-group/${frameId}`))) as Record<string, unknown>).toMatchObject({ displayText: "frame-marker-4" });

  // The alert of a call names the newest pending message and shows its text, which is not the text of the message of the call.
  const other = await createGroup("g2", ["d2"]);
  await save(clientDevice("a1", "d2"));
  const first = messageRecord("m1", 1, { sender: "d2", groupId: "g2", displayText: "first-marker" });
  const second = messageRecord("m2", 2, { sender: "d2", groupId: "g2", displayText: "second-marker" });
  await accept(first, other);
  await accept(second, other);
  expect(value(await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, first, other))).toBe(1);
  expect(requestFor("d2", "m2").payload.text).toBe("second-marker");
  expect(requestsOf("d2")).toHaveLength(1);

  // The display text goes when the record of its message goes: the receipt of the last pending event of the second
  // message removed that record, and the next alert shows the text of the first message.
  expect((await records.remove("pending-event", "a1/d2/g2/2")).ok).toBe(true);
  expect((await dropCopiesWhenLast(records, pendingEventOf(second, 2))).ok).toBe(true);
  expect(await records.read("message", "g2/m2")).toMatchObject({ ok: false, reason: "not_found" });
  expect(value(await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, first, other))).toBe(1);
  expect(requestFor("d2", "m1").payload.text).toBe("first-marker");

  // A message whose record has no display text, as every record of a message without one and every record of today, gets the generic text.
  const third = messageRecord("m3", 3, { sender: "d2", groupId: "g2" });
  expect(Object.hasOwn(third, "displayText")).toBe(false);
  await accept(third, other);
  expect(value(await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, third, other))).toBe(1);
  expect(jsonOf(requestFor("d2", "m3").payload)).toEqual({ text: GENERIC_TEXT, message_id: "m3", topic: "alerts", sequence: 3 });
});

test("MSG-47: a late receipt gets a message alert", async () => {
  const group = await createGroup(GROUP_ID, ["d1"]);
  await save(clientDevice("a1", "d1"));
  const d1 = open("a1", "d1");
  const message = messageRecord("m1", 1, { displayText: "late-marker" });

  // The member receives the message on its session, and no receipt arrives.
  await publishMessage(message, group);
  expect(d1.sent).toHaveLength(1);
  expect(service.requests).toHaveLength(0);

  // Before 30 seconds no receipt is late, and the periodic work requests no alert.
  now = NOW + 29;
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(0);
  expect(service.requests).toHaveLength(0);

  // 31 seconds later the receipt is late, and the periodic work requests the message alert of the message.
  now = NOW + 31;
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(1);
  const request = requestAt(0);
  expect(request.device.deviceId).toBe("d1");
  expect(jsonOf(request.payload)).toEqual({ text: "late-marker", message_id: "m1", topic: "alerts", sequence: 1 });
  expect(request.options.ttlSeconds).toBe(LIFETIME - 31);

  // A later call sends no second alert for the message.
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(0);
  expect(service.requests).toHaveLength(1);

  // A second message and a commit wait in the queue of the member, and the commit is newer than the message.
  const second = await createGroup("g2", ["d1"]);
  const other = messageRecord("m2", 1, { groupId: "g2", displayText: "other-marker" });
  await accept(other, second);
  await acceptOtherEvent(second, "commit", { messageId: "c1", topic: "alerts", sequence: 2, expiresAt: NOW + LIFETIME });
  // The session receives the message. The receipt log holds a send of the commit as well, and no receipt of either.
  await deliver();
  expect((await openReceiptLog(records).sent("a1/d1/g2/2", now)).ok).toBe(true);

  // A commit alone is late in a third group.
  const third = await createGroup("g3", ["d1"]);
  await acceptOtherEvent(third, "commit", { messageId: "c2", topic: "alerts", sequence: 1, expiresAt: NOW + LIFETIME });
  await deliver();

  // An expired message is late in a fourth group: its event is still in the queue.
  const fourth = await createGroup("g4", ["d1"]);
  await accept(messageRecord("m4", 1, { groupId: "g4", expiresAt: NOW + 10 }), fourth);
  await deliver();

  // A message of a revoked account is late in a fifth group.
  const fifth = await createGroup("g5", ["d2"], ["a2"]);
  await save(clientDevice("a2", "d2"));
  open("a2", "d2");
  await accept(messageRecord("m5", 1, { sender: "d2", recipient: "a2", groupId: "g5" }), fifth);
  await deliver();
  expect((await revocations.add("a2")).ok).toBe(true);

  // Every one of these events is late.
  now = NOW + 62;
  expect(value(await openReceiptLog(records).due(now))).toEqual([
    "a1/d1/g1/1",
    "a1/d1/g2/1",
    "a1/d1/g2/2",
    "a1/d1/g3/1",
    "a1/d1/g4/1",
    "a2/d2/g5/1",
  ]);

  // One alert goes out: for the message of the second group, which is the newest pending message of its group and
  // topic. The commit of that group is not a message, a commit alone gets no alert, and an expired message and a
  // revoked account get none.
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(1);
  expect(service.requests).toHaveLength(2);
  expect(jsonOf(requestAt(1).payload)).toEqual({ text: "other-marker", message_id: "m2", topic: "alerts", sequence: 1 });
  expect(requestsOf("d2")).toEqual([]);
  expect(await alertRecords()).toEqual(["a1/d1/m1", "a1/d1/m2"]);

  // The function of the late receipts removes no record: the records of the two alerts stay.
  expect(await alertRecords()).toEqual(["a1/d1/m1", "a1/d1/m2"]);
});

test("MSG-47: the alert comes when the delivery runs first", async () => {
  const group = await createGroup(GROUP_ID, ["d1"]);
  await save(clientDevice("a1", "d1"));
  const d1 = open("a1", "d1");
  const message = messageRecord("m1", 1, { displayText: "order-marker" });

  // The member receives the message on its session, and no receipt arrives.
  await publishMessage(message, group);
  expect(d1.sent).toHaveLength(1);
  expect(service.requests).toHaveLength(0);

  // 31 seconds later the delivery runs first and sends the event again, and then the periodic work runs: the receipt is
  // late, and one alert goes out.
  now = NOW + 31;
  await deliver();
  expect(d1.sent).toHaveLength(2);
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(1);
  expect(jsonOf(requestAt(0).payload)).toEqual({ text: "order-marker", message_id: "m1", topic: "alerts", sequence: 1 });

  // Both run again: the event is still late, and the message gets no second alert.
  now = NOW + 62;
  await deliver();
  expect(d1.sent).toHaveLength(3);
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(0);
  expect(service.requests).toHaveLength(1);
  expect(await alertRecords()).toEqual(["a1/d1/m1"]);
});

test("a session that hangs gets its alert for the newest message when an older message is late", async () => {
  const group = await createGroup(GROUP_ID, ["d1", "d2"]);
  await save(clientDevice("a1", "d1"));
  await save(clientDevice("a1", "d2"));
  const d1 = open("a1", "d1");
  const d2 = open("a1", "d2");

  // A message of the group arrives every 20 seconds. The session of `d1` sends no receipt, and the session of `d2`
  // sends the receipt of every message.
  const first = messageRecord("m1", 1, { displayText: "first-marker" });
  await publishMessage(first, group);
  expect(d1.sent).toHaveLength(1);
  expect(service.requests).toHaveLength(0);
  expect((await openReceiptLog(records).receipt(`a1/d2/${GROUP_ID}/1`, now)).ok).toBe(true);

  now = NOW + 20;
  const second = messageRecord("m2", 2, { displayText: "second-marker" });
  await publishMessage(second, group);
  expect((await openReceiptLog(records).receipt(`a1/d2/${GROUP_ID}/2`, now)).ok).toBe(true);
  // The receipt of the first message is 20 seconds old: no receipt is late.
  expect(requestsOf("d1")).toEqual([]);

  now = NOW + 40;
  const third = messageRecord("m3", 3, { displayText: "third-marker" });
  // The third message waits, and the session was not served again: the receipt of the first message is 40 seconds
  // old and late, and the newest pending message is the third, whose own receipt cannot be late.
  await accept(third, group);
  await publish(third);
  // The alert names the third message. The receipts of `d2` arrived: it gets no alert.
  expect(requestsOf("d1")).toHaveLength(1);
  expect(requestsOf("d2")).toEqual([]);
  expect(jsonOf(requestFor("d1", "m3").payload)).toEqual({ text: "third-marker", message_id: "m3", topic: "alerts", sequence: 3 });
  expect(await alertRecords()).toEqual(["a1/d1/m3"]);

  // The session receives the third message and the first message again, whose receipt was late, and `d2` sends the
  // receipt of the third message.
  await deliver();
  expect(d1.sent).toHaveLength(4);
  expect((await openReceiptLog(records).receipt(`a1/d2/${GROUP_ID}/3`, now)).ok).toBe(true);

  // The lateness of an older message gives no further alert, whatever message a later call names: the alert of `d1`
  // names the third message, which is still the newest pending message.
  now = NOW + 71;
  expect(value(await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, first, group))).toBe(0);
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(0);
  expect(requestsOf("d1")).toHaveLength(1);
  expect(await alertRecords()).toEqual(["a1/d1/m3"]);

  // A fourth message, which `d2` sends and whose receipt it sends: no receipt of `d2` is late, and it gets no alert.
  // The session of `d1` sends no receipt: its alert names the fourth message, which is its newest pending message.
  const fourth = messageRecord("m4", 4, { sender: "d2" });
  await accept(fourth, group);
  await deliver();
  expect(d2.sent).toHaveLength(4);
  expect((await openReceiptLog(records).receipt(`a1/d2/${GROUP_ID}/4`, now)).ok).toBe(true);
  now = NOW + 102;
  expect(value(await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, fourth, group))).toBe(1);
  expect(requestFor("d1", "m4").payload.sequence).toBe(4);
  expect(requestsOf("d2")).toEqual([]);
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(0);
  expect(await alertRecords()).toEqual(["a1/d1/m3", "a1/d1/m4"]);
});

test("a push service that does not answer does not delay the alert of another device", async () => {
  const group = await createGroup(GROUP_ID, ["d1", "d2", "d3"]);
  for (const deviceId of ["d1", "d2", "d3"]) await save(clientDevice("a1", deviceId));
  await save(notifier("a1", "n1"));
  await save(notifier("a1", "n2"));
  const message = messageRecord("m1", 1);
  await accept(message, group);

  // The push service never answers the device `d1` and the notifier `n1` until the gate opens.
  const gate = latch();
  service.answer = async (device: DeviceRecord): Promise<Outcome<PushResult>> => {
    if (device.deviceId === "d1" || device.deviceId === "n1") await gate.pass();
    return success({ result: "sent", reason: null, status: STATUS, retryAfter: null });
  };
  // The record of the alert of the device `d3` and of the notifier `n2` cannot be written.
  const failing = failingWrites(records, ["a1/d3/m1", "a1/n2/m1"]);

  const messages = requestMessageAlerts(failing, registry, devices, adapters, revocations, clock, message, group);
  const offline = requestOfflineAlerts(failing, registry, devices, adapters, revocations, message, group, clock);
  let returned = 0;
  void messages.then(() => {
    returned += 1;
  });
  void offline.then(() => {
    returned += 1;
  });

  // The other devices are served while the push service of `d1` and `n1` does not answer, and neither call returned.
  await until(() => requestsOf("d2").length === 1 && requestsOf("n2").length === 1 && requestsOf("d3").length === 1);
  expect(requestsOf("d1")).toHaveLength(1);
  expect(requestsOf("n1")).toHaveLength(1);
  expect(returned).toBe(0);

  // The push service answers: both calls return, and each one reports the failure of its device.
  gate.open();
  expect(await messages).toEqual(failure("unwritable", "The record cannot be written."));
  expect(await offline).toEqual(failure("unwritable", "The record cannot be written."));
  expect(returned).toBe(2);
  expect(await alertRecords()).toEqual(["a1/d1/m1", "a1/d2/m1", "a1/n1/m1"]);
  expect(await alertRecord("a1/d2/m1")).toMatchObject({ alert: "message", messageId: "m1", result: "sent", status: STATUS });
  expect(await alertRecord("a1/n1/m1")).toMatchObject({ alert: "offline", messageId: "m1", result: "sent", status: STATUS });

  // A store that throws for one device: the other devices are served, and the call gives an unknown.
  const throwing = throwingRead(records, "pending-event", `a1/d3/${GROUP_ID}/2`);
  const second = messageRecord("m2", 2);
  await accept(second, group);
  expect(await requestMessageAlerts(throwing, registry, devices, adapters, revocations, clock, second, group)).toEqual({
    kind: "unknown",
    ok: false,
    cause: "A store or a function threw while an alert was requested.",
  });
  expect(requestFor("d1", "m2").payload.sequence).toBe(2);
  expect(requestFor("d2", "m2").payload.sequence).toBe(2);
  expect(await alertRecords()).toEqual(["a1/d1/m1", "a1/d1/m2", "a1/d2/m1", "a1/d2/m2", "a1/n1/m1"]);
});

test("PSH-43: the offline alert reads the clock of the gateway", async () => {
  const group = await createGroup(GROUP_ID, ["d1"]);
  await save(clientDevice("a1", "d1"));
  await save(notifier("a1", "n1"));
  const message = messageRecord("m1", 1, { expiresAt: NOW + 60 });
  await accept(message, group);

  // The clock of the gateway is 20 seconds after the start: the alert lives 40 more seconds.
  const gatewayClock: Clock = { now: () => NOW + 20 };
  expect(value(await requestOfflineAlerts(records, registry, devices, adapters, revocations, message, group, gatewayClock))).toBe(1);
  expect(requestAt(0).options.ttlSeconds).toBe(40);
  expect((await alertRecord("a1/n1/m1")).requestedAt).toBe(NOW + 20);

  // The hook of the publish path passes the clock of the gateway.
  const second = messageRecord("m2", 2, { expiresAt: NOW + 60 });
  await accept(second, group);
  await publish(second);
  expect(requestsOf("n1")).toHaveLength(2);
  expect(requestsOf("n1")[1]?.options.ttlSeconds).toBe(60);
  expect((await alertRecord("a1/n1/m2")).requestedAt).toBe(NOW);

  // Without the parameter the function reads the clock of the process.
  const before = systemClock().now();
  const third = messageRecord("m3", 3, { expiresAt: before + 3600 });
  await accept(third, group);
  expect(value(await requestOfflineAlerts(records, registry, devices, adapters, revocations, third, group))).toBe(1);
  const after = systemClock().now();
  const requestedAt = (await alertRecord("a1/n1/m3")).requestedAt;
  expect(typeof requestedAt).toBe("number");
  expect(Number(requestedAt)).toBeGreaterThanOrEqual(before);
  expect(Number(requestedAt)).toBeLessThanOrEqual(after);
  const ttlSeconds = requestsOf("n1")[2]?.options.ttlSeconds ?? 0;
  expect(ttlSeconds).toBeGreaterThanOrEqual(3599);
  expect(ttlSeconds).toBeLessThanOrEqual(3600);
});

test("the record of an alert request goes when its message expired or is gone", async () => {
  const group = await createGroup(GROUP_ID, ["d1"]);
  await save(clientDevice("a1", "d1"));
  await save(notifier("a1", "n1"));
  const first = messageRecord("m1", 1, { expiresAt: NOW + LIFETIME });
  const second = messageRecord("m2", 2, { topic: "news", expiresAt: NOW + 60 });
  const third = messageRecord("m3", 3, { expiresAt: NOW + 120 });
  for (const message of [first, second, third]) await publishMessage(message, group);
  expect(service.requests).toHaveLength(6);
  const all = ["a1/d1/m1", "a1/d1/m2", "a1/d1/m3", "a1/n1/m1", "a1/n1/m2", "a1/n1/m3"];
  expect(await alertRecords()).toEqual(all);

  // Every message waits: no record goes.
  expect(value(await removeStaleAlertRequests(records, clock))).toBe(0);
  expect(await alertRecords()).toEqual(all);

  // The second message expired: the records of its two alerts go, and the other records stay.
  now = NOW + 61;
  expect(value(await removeStaleAlertRequests(records, clock))).toBe(2);
  expect(await alertRecords()).toEqual(["a1/d1/m1", "a1/d1/m3", "a1/n1/m1", "a1/n1/m3"]);

  // The first message is gone: the receipt of its last pending event removed the record of the message.
  expect((await records.remove("pending-event", `a1/d1/${GROUP_ID}/1`)).ok).toBe(true);
  expect((await dropCopiesWhenLast(records, pendingEventOf(first, 1))).ok).toBe(true);
  expect(await records.read("message", `${GROUP_ID}/m1`)).toMatchObject({ ok: false, reason: "not_found" });
  expect(value(await removeStaleAlertRequests(records, clock))).toBe(2);
  expect(await alertRecords()).toEqual(["a1/d1/m3", "a1/n1/m3"]);

  // A record that was removed leads to no second alert for its message: the message is gone or expired, and the
  // message alert and the offline alert of each of the two messages are requested again for nothing.
  expect(value(await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, first, group))).toBe(0);
  expect(value(await requestOfflineAlerts(records, registry, devices, adapters, revocations, first, group, clock))).toBe(0);
  expect(value(await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, second, group))).toBe(0);
  expect(value(await requestOfflineAlerts(records, registry, devices, adapters, revocations, second, group, clock))).toBe(0);
  expect(value(await requestLateAlerts(records, devices, adapters, revocations, clock, readGroup))).toBe(0);
  expect(service.requests).toHaveLength(6);
  expect(await alertRecords()).toEqual(["a1/d1/m3", "a1/n1/m3"]);

  // The record of a message that waits stays, and a new message gets its alerts.
  const fourth = messageRecord("m4", 4, { expiresAt: NOW + LIFETIME });
  await publishMessage(fourth, group);
  expect(service.requests).toHaveLength(8);
  expect(await alertRecords()).toEqual(["a1/d1/m3", "a1/d1/m4", "a1/n1/m3", "a1/n1/m4"]);
  expect(value(await removeStaleAlertRequests(records, clock))).toBe(0);
  expect(await alertRecords()).toEqual(["a1/d1/m3", "a1/d1/m4", "a1/n1/m3", "a1/n1/m4"]);
});

test("a slow push service does not delay the answer of a publish request", async () => {
  await createGroup("device-group", ["d1"]);
  await save(clientDevice("a1", "d1"));
  const key = await createMemberKey();
  await bind("a1", "d1", key);
  const stores = publishStores();

  // The push service does not answer until the gate opens.
  const gate = latch();
  service.answer = async (): Promise<Outcome<PushResult>> => {
    await gate.pass();
    return success({ result: "sent", reason: null, status: STATUS, retryAfter: null });
  };

  // A publish request over HTTP is answered while the push service does not answer.
  const router = createRouter();
  publishRoutes(router, checkOf(key), publishRequestServices(stores, publish));
  const answer = await router.handle(
    new Request(MESSAGES_URL, { method: "POST", headers: { "content-type": "application/json" }, body: publishBody({ display_text: "slow-marker" }) }),
  );
  expect(answer.status).toBe(202);
  const accepted = (await answer.json()) as { message_id: string; sequence: number };
  expect(accepted.sequence).toBe(1);
  expect(await alertRecords()).toEqual([]);

  // The request reached the push service, which did not answer yet, and the record of the alert is written when it answers.
  await until(() => service.requests.length === 1);
  expect(requestAt(0).payload.text).toBe("slow-marker");
  expect(await alertRecords()).toEqual([]);
  gate.open();
  await untilRecords(1);
  expect(await alertRecords()).toEqual([`a1/d1/${accepted.message_id}`]);

  // A `publish` frame is answered while the push service does not answer.
  const table: FrameTable = createFrameTable();
  table.set("publish", publishFrameHandler(stores, publish));
  const published = await table.handle(session("a1", "d1"), {
    type: "publish",
    request_id: "r1",
    epoch: 0,
    recipient: "a1",
    channel: "device",
    topic: "alerts",
    message: APPLICATION_MESSAGE,
  });
  const frame = value(published) as Record<string, unknown>;
  expect(frame.type).toBe("published");
  expect(frame.sequence).toBe(2);

  // The record of the alert of the message of the frame is written when the push service answered.
  await untilRecords(2);
  // The store lists the records in the order of their identifiers, and the identifiers of two messages are in no order.
  expect(await alertRecords()).toEqual([`a1/d1/${accepted.message_id}`, `a1/d1/${String(frame.message_id)}`].sort());
});
