import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type EventLog } from "../src/groups/events.ts";
import { openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { deliverPendingEvents } from "../src/messaging/delivery.ts";
import type { MessageRecord } from "../src/messaging/publish.ts";
import { addPendingEvent } from "../src/messaging/queue.ts";
import { tokenlessRecord } from "../src/push/devices.ts";
import {
  createAlertPublisher,
  requestMessageAlerts,
  type PushOptions,
  type PushResult,
  type PushSender,
} from "../src/push/fallback.ts";
import type { PushPayload } from "../src/push/payload.ts";
import { success, type Outcome } from "../src/result.ts";
import type { Session, SessionState } from "../src/session/handshake.ts";
import { createSessionRegistry, type SessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY } from "./fixtures/env.ts";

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

/** The base64url text of the application message of the tests: base64url of `application-message-marker`. */
const APPLICATION_MESSAGE = Buffer.from("application-message-marker", "utf8").toString("base64url");

/** The data directory of a test. */
let dir: string;
/** The record store of the data directory. */
let records: RecordStore;
/** The store of the devices over the record store. */
let devices: DeviceStore;
/** The store of the groups over the record store. */
let groups: GroupStore;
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

/** One request that a test push service received. */
interface PushRequest {
  device: DeviceRecord;
  payload: PushPayload;
  options: PushOptions;
}

/** A test push service: it records each request and answers with the status that the test chose. */
interface TestPushService {
  requests: PushRequest[];
  sender: PushSender;
}

/** A session that records the frames it sends and the codes with which it closes. */
interface RecordingSession extends Session {
  sent: object[];
  codes: number[];
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tukyr-push-fallback-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(dir, dataKey));
  devices = value(await openDeviceStore(records, dataKey));
  groups = openGroupStore(records);
  revocations = value(await openRevocationStore(records));
  registry = createSessionRegistry();
  events = openEventLog(records);
  confirmations = openConfirmationLog(records);

  now = NOW;
  clock = { now: () => now };
  service = testPushService();
  adapters = new Map<string, PushSender>([["webpush", service.sender]]);
  publish = createAlertPublisher(records, registry, devices, adapters, revocations, clock, (id) => groups.read(id));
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
  const requests: PushRequest[] = [];
  const sender: PushSender = {
    async send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> {
      requests.push({ device, payload, options });
      return success({ result: "sent", reason: null, status: STATUS, retryAfter: null });
    },
  };
  return { requests, sender };
}

/** The request at an index of the requests that the test push service received. */
function requestAt(index: number): PushRequest {
  const request = service.requests[index];
  if (request === undefined) throw new Error("The test push service received no request at this index.");
  return request;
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

/** The record of the device group of the account `a1`, whose members are the given members. */
function groupRecord(members: string[]): GroupRecord {
  return { id: GROUP_ID, kind: "device", accounts: ["a1"], service: null, epoch: 0, members, broken: false };
}

/** Creates the device group of the account `a1` with the given members. */
async function createGroup(members: string[]): Promise<GroupRecord> {
  const record = groupRecord(members);
  expect((await groups.create(record)).ok).toBe(true);
  return record;
}

/** The record of a message of the group `g1` on the topic `alerts`, sent by the given member. */
function messageRecord(id: string, sequence: number, sender = "d1"): MessageRecord {
  return {
    id,
    sender,
    recipient: "a1",
    channel: "device",
    groupId: GROUP_ID,
    topic: "alerts",
    sequence,
    expiresAt: NOW + LIFETIME,
    message: APPLICATION_MESSAGE,
  };
}

/**
 * Accepts a message as the gateway does: the log of the group numbers it, its
 * record is written and one pending event is queued for each member.
 */
async function accept(message: MessageRecord, group: GroupRecord): Promise<void> {
  const event = value(await events.append(message.groupId, "message", group.epoch, message.sender, message.message));
  expect((await records.write("message", `${message.groupId}/${message.id}`, JSON.stringify(message))).ok).toBe(true);
  const queued = await addPendingEvent(records, group, {
    account: message.recipient,
    deviceId: message.sender,
    groupId: message.groupId,
    number: event.number,
    messageId: message.id,
    topic: message.topic,
    sequence: message.sequence,
    expiresAt: message.expiresAt,
  });
  expect(queued.ok).toBe(true);
}

/** Sends the pending events of every open session of the account `a1`, as the gateway does when it accepts a message. */
async function deliver(): Promise<void> {
  for (const session of registry.ofAccount("a1")) {
    value(await deliverPendingEvents(records, confirmations, session, LIMIT, clock.now()));
  }
}

/** Accepts a message, sends it on the open sessions and requests its alerts. */
async function publishMessage(message: MessageRecord, group: GroupRecord): Promise<void> {
  await accept(message, group);
  await deliver();
  await publish(message);
}

/** Opens a session of a member of the account `a1` and keeps it in the registry. */
function open(member: string, state: SessionState = "open"): RecordingSession {
  const sent: object[] = [];
  const codes: number[] = [];
  const recording: RecordingSession = {
    id: `session-a1-${member}`,
    state,
    account: "a1",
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
  registry.add(recording);
  return recording;
}

test("MSG-37: a member without a session gets a message alert", async () => {
  const group = await createGroup(["d1"]);
  await save(clientDevice("a1", "d1"));
  const message = messageRecord("m1", 1);

  await publishMessage(message, group);

  expect(service.requests).toHaveLength(1);
  const request = requestAt(0);
  expect(request.device.deviceId).toBe("d1");
  expect(request.payload.messageId).toBe("m1");
  expect(request.payload.topic).toBe("alerts");
  expect(request.payload.sequence).toBe(1);
  expect(jsonOf(request.payload)).toEqual({ text: "You have a new message.", message_id: "m1", topic: "alerts", sequence: 1 });
  expect(request.options).toEqual({ ttlSeconds: LIFETIME, urgency: "high", topic: "alerts" });

  // The payload carries no application message, and the record of the request holds the result of the provider and no device token.
  expect(JSON.stringify(request.payload)).not.toContain(APPLICATION_MESSAGE);
  expect(value(await records.list("alert-request"))).toEqual(["a1/d1/m1"]);
  const record = value(await records.read("alert-request", "a1/d1/m1"));
  expect(JSON.parse(record)).toEqual({
    account: "a1",
    deviceId: "d1",
    platform: "webpush",
    alert: "message",
    groupId: GROUP_ID,
    messageId: "m1",
    topic: "alerts",
    sequence: 1,
    requestedAt: NOW,
    ttlSeconds: LIFETIME,
    urgency: "high",
    collapse: "alerts",
    result: "sent",
    reason: null,
    status: STATUS,
    retryAfter: null,
  });
  expect(record).not.toContain("push.test");
  expect(record).not.toContain(TEST_VAPID_PUBLIC_KEY);

  // A message that has no group gets no alert.
  await publish({ ...message, id: "m2", groupId: "g2" });
  expect(service.requests).toHaveLength(1);
});

test("MSG-38: a device outside the group gets an offline alert", async () => {
  const group = await createGroup(["d1"]);
  await save(clientDevice("a1", "d1"));
  await save(notifier("a1", "n1"));
  open("d1");
  const message = messageRecord("m1", 1);

  await publishMessage(message, group);

  expect(service.requests).toHaveLength(1);
  const request = requestAt(0);
  expect(request.device.deviceId).toBe("n1");
  expect(request.payload.text).toBe("You have a new message.");
  expect(jsonOf(request.payload)).toEqual({ text: "You have a new message." });
  expect(jsonOf(request.payload)).not.toHaveProperty("topic");
  expect(request.options.urgency).toBe("high");
  expect(request.options.topic).toBeNull();
  expect(request.options.ttlSeconds).toBeGreaterThanOrEqual(0);
  expect(value(await records.list("alert-request"))).toEqual(["a1/n1/m1"]);
});

test("MSG-47: a late receipt gets a message alert", async () => {
  const group = await createGroup(["d1"]);
  await save(clientDevice("a1", "d1"));
  const session = open("d1");
  const message = messageRecord("m1", 1);

  // The member receives the message on its session, and no receipt arrives.
  await publishMessage(message, group);
  expect(session.sent).toHaveLength(1);
  expect(service.requests).toHaveLength(0);

  // 31 seconds later the receipt is late, and the message alert of the message is requested.
  now = NOW + 31;
  const requested = await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, message, group);
  expect(value(requested)).toBe(1);
  expect(service.requests).toHaveLength(1);
  const request = requestAt(0);
  expect(request.device.deviceId).toBe("d1");
  expect(request.payload.messageId).toBe("m1");
  expect(request.payload.topic).toBe("alerts");
  expect(request.payload.sequence).toBe(1);
  expect(request.options.ttlSeconds).toBe(LIFETIME - 31);

  // The late receipt requests one message alert: a later call for the same message sends no second alert.
  const again = await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, message, group);
  expect(value(again)).toBe(0);
  expect(service.requests).toHaveLength(1);
  expect(value(await records.list("alert-request"))).toEqual(["a1/d1/m1"]);
});

test("PSH-14: a tokenless device gets no push notification", async () => {
  const group = await createGroup(["d2"]);
  await save(tokenlessRecord("a1", "d1"));
  await save(clientDevice("a1", "d2"));
  open("d2");
  const message = messageRecord("m1", 1, "d2");

  await publishMessage(message, group);

  expect(requestsOf("d1")).toEqual([]);
  expect(service.requests).toHaveLength(0);
  expect(value(await records.list("alert-request"))).toEqual([]);
});

test("PSH-17: only the adapter of the platform sends", async () => {
  const group = await createGroup(["d1"]);
  await save(clientDevice("a1", "d1"));
  await save(tokenlessRecord("a1", "d2"));
  // The map holds an adapter for the platform `none` as well, which the gateway never configures: the device of that platform gets nothing even then.
  const other = testPushService();
  adapters.set("none", other.sender);
  const message = messageRecord("m1", 1);

  await publishMessage(message, group);

  expect(service.requests).toHaveLength(1);
  expect(requestAt(0).device.deviceId).toBe("d1");
  expect(requestAt(0).device.platform).toBe("webpush");
  expect(requestsOf("d2")).toEqual([]);
  expect(other.requests).toEqual([]);
});

test("PSH-20: one message alert for the newest message", async () => {
  const group = await createGroup(["d1"]);
  await save(clientDevice("a1", "d1"));
  const first = messageRecord("m1", 1);
  const second = messageRecord("m2", 2);

  // Both messages wait in the queue of the device before the alerts of the second message are requested.
  await accept(first, group);
  await accept(second, group);
  await publish(second);

  expect(service.requests).toHaveLength(1);
  const request = requestAt(0);
  expect(request.device.deviceId).toBe("d1");
  expect(request.payload.messageId).toBe("m2");
  expect(request.payload.topic).toBe("alerts");
  expect(request.payload.sequence).toBe(2);
  expect(value(await records.list("alert-request"))).toEqual(["a1/d1/m2"]);
});

test("PSH-23: a revoked account gets no push notification", async () => {
  const group = await createGroup(["d1"]);
  await save(clientDevice("a1", "d1"));
  await save(notifier("a1", "n1"));
  const message = messageRecord("m1", 1);
  expect((await revocations.add("a1")).ok).toBe(true);

  await publishMessage(message, group);

  expect(service.requests).toHaveLength(0);
  expect(value(await records.list("alert-request"))).toEqual([]);
});

test("PSH-52: a member of the group gets no offline alert", async () => {
  const group = await createGroup(["d1", "d2"]);
  await save(clientDevice("a1", "d1"));
  await save(clientDevice("a1", "d2"));
  await save(notifier("a1", "n1"));
  open("d1");
  open("d2");
  const message = messageRecord("m1", 1);

  await publishMessage(message, group);

  expect(requestsOf("d1")).toEqual([]);
  expect(service.requests).toHaveLength(1);
  expect(requestAt(0).device.deviceId).toBe("n1");
});
