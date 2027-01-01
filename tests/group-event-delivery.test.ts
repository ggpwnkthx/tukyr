import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import type { PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type GroupEvent } from "../src/groups/events.ts";
import { openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { droppingMessageCopies } from "../src/groups/messages.ts";
import { deliverPendingEvents, receiptHandler } from "../src/messaging/delivery.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import {
  publishFrameHandler,
  type PublishStores,
} from "../src/messaging/publish.ts";
import {
  pendingEventsOf,
  type PendingEvent,
} from "../src/messaging/queue.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore, type TopicStore } from "../src/messaging/topics.ts";
import { type Outcome } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The time of the start of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The largest number of events without a receipt that are in flight on one session (MSG-33). */
const LIMIT = 32;

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of the application message of the tests, which is the base64url of the plain text `message-marker-1`. */
const MESSAGE = "bWVzc2FnZS1tYXJrZXItMQ";

/** The text of the commit of the tests, which the gateway forwards without reading it. */
const COMMIT = "Y29tbWl0";

/** The base64url text of the welcome of the tests, which the gateway forwards without reading it. */
const WELCOME = "d2VsY29tZQ";

/** The identifier of the device group of the account `a1`, which holds `d1` and `d2` at the epoch 0. */
const G1 = Buffer.alloc(32, 1).toString("base64url");

/** The identifier of the conversation group of the accounts `a1` and `a2`, which holds `d1` of `a1` and `d3` of `a2`. */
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

let directory: string;
let records: RecordStore;
/** The store that drops the payload of an event when its last pending event leaves the queue. */
let dropping: RecordStore;
let devices: DeviceStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let grants: GrantStore;
let topics: TopicStore;
let revocations: RevocationStore;
let confirmations: ConfirmationLog;
/** The time of the replaceable clock of the tests, in seconds. */
let now: number;
let clock: Clock;
/** The table of the frames of a session with its handlers of the types `publish`, `commit` and `receipt`. */
let table: FrameTable;
/** The session of device `d1` of the account `a1`, a member of both groups. */
let d1: RecordingSession;
/** The session of device `d2` of the account `a1`, a member of the device group. */
let d2: RecordingSession;
/** The session of device `d4` of the account `a1`, which is no member of a group. */
let d4: RecordingSession;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "tukyr-group-event-delivery-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(join(directory, "data"), dataKey));
  dropping = droppingMessageCopies(records);
  devices = value(await openDeviceStore(records, dataKey));
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  grants = openGrantStore(records);
  topics = openTopicStore(records);
  revocations = value(await openRevocationStore(records));
  confirmations = openConfirmationLog(records);
  now = NOW;
  clock = { now: () => now };

  for (const [account, deviceId] of [
    ["a1", "d1"],
    ["a1", "d2"],
    ["a1", "d4"],
    ["a1", "d5"],
    ["a2", "d3"],
  ] as const) {
    const saved = await devices.save({
      account,
      deviceId,
      platform: "webpush",
      kind: "client",
      token: `token-${account}-${deviceId}`,
      keyPackages: [`kp-${deviceId}`],
    });
    expect(saved.ok).toBe(true);
    const added = await pool.add(keyPackage(`kp-${deviceId}`, account, deviceId));
    expect(added.ok).toBe(true);
  }
  expect((await groups.create(deviceGroup(G1, ["d1", "d2"]))).ok).toBe(true);
  expect((await groups.create({ id: CONVERSATION, kind: "conversation", accounts: ["a1", "a2"], service: null, epoch: 0, members: ["d1", "d3"], broken: false })).ok).toBe(true);

  table = tableFor(records);
  d1 = openSession("a1", "d1");
  d2 = openSession("a1", "d2");
  d4 = openSession("a1", "d4");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** A key package of a device in the state `available`, without a taker. */
function keyPackage(id: string, account: string, deviceId: string): KeyPackage {
  const signatureKey = Buffer.alloc(32, id.length).toString("base64url");
  return { id, account, deviceId, leaf: JSON.stringify({ signature_key: signatureKey }), signatureKey, state: "available", taker: null, mls: null };
}

/** The record of a device group of the account `a1` at the epoch 0. */
function deviceGroup(id: string, members: string[]): GroupRecord {
  return { id, kind: "device", accounts: ["a1"], service: null, epoch: 0, members, broken: false };
}

/**
 * The table of frames whose `publish` handler is the publish path of the
 * gateway, whose `commit` handler numbers the events of a commit and queues
 * them, and whose `receipt` handler removes a pending event over the store that
 * drops the payload of an event whose last pending event is gone.
 */
function tableFor(store: RecordStore): FrameTable {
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
  const frameTable = createFrameTable();
  frameTable.set("publish", publishFrameHandler(stores));
  frameTable.set("commit", commitHandler(groups, pool, openEventLog(records), store));
  frameTable.set("receipt", receiptHandler(dropping, confirmations, clock));
  return frameTable;
}

/** A `publish` frame of the group `G1`, which device `d1` sends to its own account. */
function publish(requestId: string, epoch: number, changes: Record<string, unknown> = {}): object {
  return {
    type: "publish",
    request_id: requestId,
    group_id: G1,
    epoch,
    recipient: "a1",
    channel: "device",
    topic: "alerts",
    message: MESSAGE,
    ...changes,
  };
}

/** A `commit` frame of a group at an epoch, whose sender is `d1`. */
function commit(groupId: string, epoch: number, proposals: object[] = [], payload: string = COMMIT): object {
  return { type: "commit", group_id: groupId, epoch, sender: "d1", proposals, payload };
}

/** An add proposal of the device `deviceId` of the account `a1`, with or without a welcome. */
function add(deviceId: string, welcome?: string): object {
  return welcome === undefined ? { kind: "add", leaf: deviceId, key_package: `kp-${deviceId}` } : { kind: "add", leaf: deviceId, key_package: `kp-${deviceId}`, welcome };
}

/**
 * The answer of the gateway to a frame that a session sent.
 *
 * The table gives the frame of the answer, and the answer is not pushed to the
 * frames of the session, which then holds the `event` frames of the delivery
 * only.
 */
async function answer(session: RecordingSession, frame: object): Promise<Record<string, unknown>> {
  const outcome = await table.handle(session, frame);
  if (!outcome.ok) throw new Error(`The table of frames gave no frame: ${JSON.stringify(outcome)}`);
  return outcome.value as Record<string, unknown>;
}

/** The number of `event` frames that the delivery sends to a session at the time of the clock. */
async function deliver(session: RecordingSession): Promise<number> {
  return value(await deliverPendingEvents(dropping, confirmations, session, LIMIT, now));
}

/** The `event` frames that a session received, as records of fields. */
function frames(session: RecordingSession): Record<string, unknown>[] {
  return session.sent.map((frame) => frame as Record<string, unknown>);
}

/** The numbers of the events of the frames that a session received. */
function numbers(session: RecordingSession): number[] {
  return frames(session).map((frame) => frame.number as number);
}

/** The frame of the commit of the tests that a session received at an index. */
function commitFrame(number: number, epoch: number): Record<string, unknown> {
  return { type: "event", group_id: G1, number, kind: "commit", epoch, sender: "d1", payload: COMMIT };
}

/** The frame of the welcome of the tests that a session received. */
function welcomeFrame(number: number, epoch: number): Record<string, unknown> {
  return { type: "event", group_id: G1, number, kind: "welcome", epoch, sender: "d1", payload: WELCOME };
}

/** The pending events of a member, in the order of the event numbers. */
async function pendingOf(account: string, deviceId: string): Promise<PendingEvent[]> {
  const pending = await pendingEventsOf(records, account, deviceId);
  return pending.ok ? pending.value : [];
}

/** The identifiers of the records of the pending events of a member. */
async function queued(account: string, deviceId: string): Promise<string[]> {
  const pending = await pendingOf(account, deviceId);
  return pending.map((event) => `${event.account}/${event.deviceId}/${event.groupId}/${event.number}`);
}

/** The events of a group in the order of their numbers. */
async function eventsOf(groupId: string): Promise<GroupEvent[]> {
  return value(await openEventLog(records).of(groupId));
}

/** The receipt of a member for an event of the group `G1`. */
async function receipt(session: RecordingSession, number: number): Promise<void> {
  expect(await answer(session, { type: "receipt", group_id: G1, number })).toEqual({ type: "receipt", group_id: G1, number });
}

/** Gives the key package of a device of the account `a1` to device `d1`, through the take of the pool. */
async function take(deviceId: string): Promise<void> {
  const taken = await takeKeyPackage(pool, "a1", `kp-${deviceId}`, "d1");
  expect(taken.ok).toBe(true);
}
test("MSG-27: a member that joins later gets no event of an earlier message", async () => {
  // Two messages of the epoch 0, a commit that adds `d4` with a welcome, a message of the epoch 1 and a second commit.
  await take("d4");
  expect(await answer(d1, publish("r1", 0))).toMatchObject({ type: "published" });
  expect(await answer(d1, publish("r2", 0))).toMatchObject({ type: "published" });
  expect(await answer(d1, commit(G1, 0, [add("d4", WELCOME)]))).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  expect(await answer(d1, publish("r3", 1))).toMatchObject({ type: "published" });
  expect(await answer(d1, commit(G1, 1))).toEqual({ type: "commit_result", group_id: G1, epoch: 2 });
  expect((await eventsOf(G1)).map((event) => [event.number, event.kind, event.epoch])).toEqual([
    [1, "message", 0],
    [2, "message", 0],
    [3, "commit", 1],
    [4, "welcome", 1],
    [5, "message", 1],
    [6, "commit", 2],
  ]);

  // The queue of `d4` holds the welcome, the message of the epoch 1 and the second commit. It was never sent the events
  // 1, 2 and 3, which were accepted before it joined the group.
  expect(await queued("a1", "d4")).toEqual([`a1/d4/${G1}/4`, `a1/d4/${G1}/5`, `a1/d4/${G1}/6`]);
  expect(value(await confirmations.ready(G1, "d4", 4))).toBe(false);

  // The welcome is a barrier, and it is sent at once: the events that `d4` was never sent hold no barrier. The message
  // that follows it is no barrier. The second commit waits for the confirmations of the welcome and of that message.
  expect(await deliver(d4)).toBe(2);
  expect(numbers(d4)).toEqual([4, 5]);
  expect(frames(d4)[0]).toEqual(welcomeFrame(4, 1));
  expect(frames(d4)[1]).toMatchObject({ kind: "message", epoch: 1, message: MESSAGE });

  // The confirmation of the welcome alone does not open the second commit.
  await receipt(d4, 4);
  expect(await deliver(d4)).toBe(0);
  await receipt(d4, 5);
  expect(await deliver(d4)).toBe(1);
  expect(frames(d4)[2]).toEqual(commitFrame(6, 2));
  expect(numbers(d4)).toEqual([4, 5, 6]);
});

test("GRP-29: an unconfirmed message holds the commit", async () => {
  // A message and a commit in the device group.
  expect(await answer(d1, publish("r1", 0))).toMatchObject({ type: "published" });
  expect(await answer(d1, commit(G1, 0))).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });

  // `d2` receives the message, and the commit stays in the queue as long as the message is not confirmed.
  expect(await deliver(d2)).toBe(1);
  expect(numbers(d2)).toEqual([1]);
  expect(await deliver(d2)).toBe(0);
  expect(await queued("a1", "d2")).toEqual([`a1/d2/${G1}/1`, `a1/d2/${G1}/2`]);

  // 31 seconds later the message comes again, and the commit is still held.
  now = NOW + 31;
  expect(await deliver(d2)).toBe(1);
  expect(numbers(d2)).toEqual([1, 1]);
  expect(frames(d2).some((frame) => frame.kind === "commit")).toBe(false);

  // The receipt of `d1` for the message does not open the barrier of `d2`.
  await receipt(d1, 1);
  expect(await deliver(d2)).toBe(0);
  expect(await queued("a1", "d2")).toEqual([`a1/d2/${G1}/1`, `a1/d2/${G1}/2`]);

  // The receipt of `d2` removes the message from its queue, and the commit follows at once.
  await receipt(d2, 1);
  expect(await queued("a1", "d2")).toEqual([`a1/d2/${G1}/2`]);
  expect(await deliver(d2)).toBe(1);
  expect(frames(d2)[2]).toEqual(commitFrame(2, 1));
});
