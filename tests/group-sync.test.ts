/**
 * The pending changes of the groups and the report of a commit that is not
 * valid: `src/groups/sync.ts`.
 *
 * Every test opens the stores of a data directory of its own, creates its
 * groups with the table of frames and reads what the sync sent to the open
 * sessions of a registry. The frames that the table of frames answers are
 * given back by `answer` and are not added to the frames of a session, so that
 * `sent` of a session holds the `group_sync` frames only.
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openEventLog, type EventLog } from "../src/groups/events.ts";
import { createGroup, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { publishHandler } from "../src/groups/messages.ts";
import {
  commitInvalidHandler,
  createGroupSync,
  pendingChanges,
  syncingDevices,
  syncingRouter,
  type GroupSync,
  type PendingStores,
} from "../src/groups/sync.ts";
import { createRouter } from "../src/http/router.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { createSessionRegistry, type SessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of the application message of the tests. */
const MARKER = "bWVzc2FnZS1tYXJrZXItMQ";

/** The base64url text of the commit of the tests, which the gateway forwards without reading it. */
const COMMIT = "Y29tbWl0";

/** The base64url text of the welcome of the tests, which the gateway forwards without reading it. */
const WELCOME = "d2VsY29tZQ";

/** The base64url of 32 bytes: the identifier of a group. */
function groupId(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

/** The device group of the account `a1`, whose only member is `d1`. */
const G1 = groupId(1);
/** The conversation group of the accounts `a1` and `a2`. */
const G2 = groupId(2);
/** The service group of the account `a1` and the service `p1`. */
const G3 = groupId(3);
/** The group that takes the place of a broken group. */
const G4 = groupId(4);
/** An identifier that no group of the tests has. */
const UNKNOWN = groupId(9);

/** The publish policy of the tests: the service `p1` may publish to the account `a1` on every topic. */
const POLICY: PublishPolicy = {
  permits: (service, account, topic) => service === "p1" && account === "a1" && topic === "*",
  names: (service) => service === "p1",
};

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

let dataDir: string;
let records: RecordStore;
let devices: DeviceStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let log: EventLog;
let registry: SessionRegistry;
let sync: GroupSync;
let stores: PendingStores;
let table: FrameTable;
let logged: ReturnType<typeof spyOn<Console, "log">>;
/** The session of device `d1` of the account `a1`, the creator of the group `G1` and its only member. */
let d1: RecordingSession;
/** The session of device `d2` of the account `a1`. */
let d2: RecordingSession;
/** The session of device `d3` of the account `a2`. */
let d3: RecordingSession;
/** The session of the account `a2` whose device identifier is `d1`: the identifier of a member, in an account outside the group. */
let stranger: RecordingSession;
/** The session of the service `p1`. */
let service: RecordingSession;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tukyr-group-sync-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(dataDir, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  const deviceStore = await openDeviceStore(records, dataKey);
  if (!deviceStore.ok) throw new Error("The device store of the test cannot be opened.");
  devices = deviceStore.value;
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  log = openEventLog(records);
  registry = createSessionRegistry();
  stores = { devices, pool };
  sync = createGroupSync({ groups, records, devices, pool, registry });
  table = tableFor(groups);
  logged = spyOn(console, "log").mockImplementation(() => undefined);

  d1 = openSession("a1", "d1");
  d2 = openSession("a1", "d2");
  d3 = openSession("a2", "d3");
  stranger = openSession("a2", "d1");
  service = openSession("p1", "service:p1");
  for (const session of [d1, d2, d3, stranger, service]) registry.add(session);

  await registerClient("a1", "d1", ["kp-d1"]);
  expect(await answer(table, d1, createGroupFrame({}))).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
});

afterEach(() => {
  logged.mockRestore();
  rmSync(dataDir, { recursive: true, force: true });
});

/** The table of frames whose `create_group`, `commit`, `publish` and `commit_invalid` handlers bind the stores. */
function tableFor(groupStore: GroupStore): FrameTable {
  const frames = createFrameTable();
  frames.set("create_group", (session: Session, frame: object) => createGroup(groupStore, POLICY, session, frame));
  frames.set("commit", commitHandler(groupStore, pool, log, records));
  frames.set("publish", publishHandler(groupStore, records, MAX_CHARS, log));
  frames.set("commit_invalid", commitInvalidHandler(groupStore));
  return frames;
}

/** The answer of the gateway to a frame that a session sent. */
async function answer(frames: FrameTable, session: RecordingSession, frame: object): Promise<Record<string, unknown>> {
  const outcome = await frames.handle(session, frame);
  if (!outcome.ok) throw new Error("The table of frames gave no frame.");
  return outcome.value as Record<string, unknown>;
}

/** A `create_group` frame of a device group of the account `a1`. */
function createGroupFrame(fields: Record<string, unknown>): object {
  return { type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: G1, ...fields };
}

/** A `commit` frame of the group `G1`, whose sender is `d1` and which has no proposal. */
function commit(fields: Record<string, unknown> = {}): object {
  return { type: "commit", group_id: G1, epoch: 0, sender: "d1", proposals: [], payload: COMMIT, ...fields };
}

/** A `publish` frame of the group `G1` at the epoch `0`. */
function publish(fields: Record<string, unknown> = {}): object {
  return { type: "publish", group_id: G1, epoch: 0, message: MARKER, ...fields };
}

/** A `commit_invalid` frame of a group. */
function invalid(groupId: string): object {
  return { type: "commit_invalid", group_id: groupId };
}

async function readGroup(groupStore: GroupStore, id: string): Promise<GroupRecord> {
  const record = await groupStore.read(id);
  if (!record.ok) throw new Error("The group of the test cannot be read.");
  return record.value;
}

/** A key package of a device in the state `available`, without a taker. */
function keyPackage(id: string, account: string, deviceId: string): KeyPackage {
  const signatureKey = Buffer.alloc(32, id.length).toString("base64url");
  return {
    id,
    account,
    deviceId,
    leaf: JSON.stringify({ signature_key: signatureKey }),
    signatureKey,
    state: "available",
    taker: null,
    mls: null,
  };
}

/** Puts a key package of a device in the pool, in the state `available`. */
async function publishKeyPackage(id: string, account: string, deviceId: string): Promise<void> {
  const added = await pool.add(keyPackage(id, account, deviceId));
  if (!added.ok) throw new Error("The key package of the test cannot be stored.");
}

/** Stores the record of a device. */
async function saveDevice(account: string, deviceId: string, kind: string, keyPackages: string[]): Promise<void> {
  const saved = await devices.save({
    account,
    deviceId,
    platform: "webpush",
    kind,
    token: `token-${account}-${deviceId}`,
    keyPackages,
  });
  if (!saved.ok) throw new Error("The device of the test cannot be stored.");
}

/** Registers a client device of an account, with a key package in the pool for each identifier of `packageIds`. */
async function registerClient(account: string, deviceId: string, packageIds: string[] = []): Promise<void> {
  await saveDevice(account, deviceId, "client", packageIds);
  for (const id of packageIds) await publishKeyPackage(id, account, deviceId);
}

/** Registers a notifier of an account, which holds no key package of its own. */
async function registerNotifier(account: string, deviceId: string): Promise<void> {
  await saveDevice(account, deviceId, "notifier", []);
}

/** Removes the record of a device, as the removal of a device does. */
async function removeDevice(account: string, deviceId: string): Promise<void> {
  const removed = await devices.remove(`${account}/${deviceId}`);
  if (!removed.ok) throw new Error("The device of the test cannot be removed.");
  // The sessions of a removed device end with it.
  for (const session of registry.ofDevice(account, deviceId)) registry.remove(session);
}

/** Gives a key package of an account to a device, through the take of the pool. */
async function take(account: string, id: string, deviceId: string): Promise<void> {
  const taken = await takeKeyPackage(pool, account, id, deviceId);
  if (!taken.ok) throw new Error("The key package of the test cannot be taken.");
}

/** The `group_sync` frames of one group that a session received. */
function framesOf(session: RecordingSession, groupId: string): object[] {
  return session.sent.filter((frame) => (frame as { group_id?: string }).group_id === groupId);
}

/** The `group_sync` frames that a session received, in the order of the identifiers of their groups. */
function sortedFrames(session: RecordingSession): object[] {
  return [...session.sent].sort((first, second) => {
    const left = (first as { group_id: string }).group_id;
    const right = (second as { group_id: string }).group_id;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** The identifiers of the key packages of an account that are in the state `available`. */
async function availableIds(account: string): Promise<string[]> {
  const available = await pool.available(account);
  if (!available.ok) throw new Error("The key packages of the test cannot be read.");
  return available.value.map((item) => item.id);
}

/** The lines that the modules wrote to the log of the gateway. */
function logLines(): Record<string, unknown>[] {
  return logged.mock.calls.map((args: unknown[]) => JSON.parse(args.map(String).join(" ")) as Record<string, unknown>);
}

/** The devices of an account. */
async function devicesOf(account: string): Promise<DeviceRecord[]> {
  const listed = await devices.list(account);
  if (!listed.ok) throw new Error("The devices of the test cannot be read.");
  return listed.value;
}

/**
 * A store of the groups whose `save` waits for a signal of the test, and that
 * counts the reads of a group.
 */
function gatedStore(groupStore: GroupStore): { store: GroupStore; reads: number; reached: Promise<void>; release(): void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrive: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const counted = { reads: 0 };
  const store: GroupStore = {
    create: (record: GroupRecord) => groupStore.create(record),
    async read(id: string): Promise<Outcome<GroupRecord>> {
      counted.reads += 1;
      return groupStore.read(id);
    },
    find: (key: string) => groupStore.find(key),
    remove: (id: string) => groupStore.remove(id),
    async save(record: GroupRecord): Promise<Outcome<void>> {
      arrive();
      await gate;
      return groupStore.save(record);
    },
  };
  return {
    store,
    get reads(): number {
      return counted.reads;
    },
    reached,
    release,
  };
}

test("GRP-31: the pending members of a group are sent to its members", async () => {
  // The device group of `a1` has `d1` as its only member: the key package of a member is available, and a member is no pending member.
  let record = await readGroup(groups, G1);
  expect(await pendingChanges(stores, record)).toEqual(success({ additions: [], removals: [] }));
  await sync.sendPending();
  expect(d1.sent).toEqual([]);

  // Device `d2` registers with two available key packages: it is one pending member.
  await registerClient("a1", "d2", ["kp-2a", "kp-2b"]);
  record = await readGroup(groups, G1);
  expect(await pendingChanges(stores, record)).toEqual(success({ additions: [{ account: "a1", device_id: "d2" }], removals: [] }));

  // No other device is a pending member of the device group of `a1`: a device of another account, two notifiers
  // of the account, one of which has a key package in the pool, a key package of a device that is not
  // registered, a client device without a key package in the pool and the member itself.
  await registerClient("a2", "d3", ["kp-3"]);
  await registerNotifier("a1", "n1");
  await registerNotifier("a1", "n2");
  await publishKeyPackage("kp-n2", "a1", "n2");
  await publishKeyPackage("kp-ghost", "a1", "ghost");
  await registerClient("a1", "d4");
  expect(await pendingChanges(stores, record)).toEqual(success({ additions: [{ account: "a1", device_id: "d2" }], removals: [] }));

  // The frame goes to the open sessions of the members. `d2` is no member, and the session of `a2` that carries
  // the identifier of `d1` is no member either.
  await sync.sendPending();
  expect(d1.sent).toEqual([{ type: "group_sync", group_id: G1, epoch: 0, additions: [{ account: "a1", device_id: "d2" }], removals: [] }]);
  expect(d2.sent).toEqual([]);
  expect(stranger.sent).toEqual([]);
  expect(d3.sent).toEqual([]);

  // A conversation group of `a1` and `a2` permits the client devices of both accounts, and not the notifiers.
  expect(await answer(table, d1, createGroupFrame({ kind: "conversation", accounts: ["a1", "a2"], group_id: G2 }))).toEqual({
    type: "group_created",
    group_id: G2,
    epoch: 0,
  });
  const pair = await readGroup(groups, G2);
  expect(await pendingChanges(stores, pair)).toEqual(
    success({ additions: [{ account: "a1", device_id: "d2" }, { account: "a2", device_id: "d3" }], removals: [] }),
  );

  // A session that opens receives the pending changes of its groups, and of no other group.
  const second = openSession("a1", "d1");
  await sync.sendPendingTo(second);
  expect(sortedFrames(second)).toEqual([
    { type: "group_sync", group_id: G1, epoch: 0, additions: [{ account: "a1", device_id: "d2" }], removals: [] },
    { type: "group_sync", group_id: G2, epoch: 0, additions: [{ account: "a1", device_id: "d2" }, { account: "a2", device_id: "d3" }], removals: [] },
  ]);
  const outside = openSession("a2", "d9");
  await sync.sendPendingTo(outside);
  expect(outside.sent).toEqual([]);
  expect(d1.sent).toHaveLength(1);

  // A commit adds `d2` to the device group: the gateway names the new member, although it is no pending member.
  await take("a1", "kp-2a", "d1");
  const adding = commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp-2a", account: "a1", welcome: WELCOME }] });
  const accepted = await answer(table, d1, adding);
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  record = await readGroup(groups, G1);
  expect(record.members).toEqual(["d1", "d2"]);
  expect(await pendingChanges(stores, record)).toEqual(success({ additions: [], removals: [] }));
  d1.sent.length = 0;
  await sync.afterCommit(adding, accepted);
  const named = { type: "group_sync", group_id: G1, epoch: 1, additions: [{ account: "a1", device_id: "d2" }], removals: [] };
  expect(d1.sent).toEqual([named]);
  expect(d2.sent).toEqual([named]);
  expect(stranger.sent).toEqual([]);

  // A commit that changes no member, and a commit that the gateway rejected, send nothing.
  const update = commit({ epoch: 1, proposals: [{ kind: "update", leaf: "d1", key_package: null }] });
  await sync.afterCommit(update, await answer(table, d1, update));
  const refused = commit({ epoch: 0 });
  expect(await answer(table, d1, refused)).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  await sync.afterCommit(refused, { type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  expect(d1.sent).toEqual([named]);
  expect(d2.sent).toEqual([named]);

  // The routes that change the devices and the key packages send the pending changes after an answer that
  // succeeded: `d5` registers, and it is a pending member of both groups.
  const router = syncingRouter(createRouter(), sync);
  router.add("POST", "/v1/devices", async () => new Response(null, { status: 201 }));
  router.add("DELETE", "/v1/devices/{device_id}", async () => new Response(null, { status: 200 }));
  router.add("POST", "/v1/services/{service}/key-packages", async () => new Response(null, { status: 409 }));
  router.add("GET", "/v1/accounts/{account}/key-packages", async () => Response.json([]));
  await registerClient("a1", "d5", ["kp-5"]);
  expect((await router.handle(new Request("https://gateway.test/v1/devices", { method: "POST" }))).status).toBe(201);
  expect(d1.sent).toEqual([
    named,
    { type: "group_sync", group_id: G1, epoch: 2, additions: [{ account: "a1", device_id: "d5" }], removals: [] },
    { type: "group_sync", group_id: G2, epoch: 0, additions: [{ account: "a1", device_id: "d2" }, { account: "a1", device_id: "d5" }, { account: "a2", device_id: "d3" }], removals: [] },
  ]);

  // An answer that changed nothing sends nothing, and the route of the directory is no route that changes a store.
  expect((await router.handle(new Request("https://gateway.test/v1/services/p1/key-packages", { method: "POST" }))).status).toBe(409);
  expect((await router.handle(new Request("https://gateway.test/v1/accounts/a1/key-packages"))).status).toBe(200);
  expect(d1.sent).toHaveLength(3);

  // A failure while sending never fails the request that caused it: the record store cannot list the groups, and
  // a session cannot be sent its frame. The failures are written to the log, and the answer of the route is 201.
  const unreadable: RecordStore = {
    read: (kind, id) => records.read(kind, id),
    write: (kind, id, value) => records.write(kind, id, value),
    remove: (kind, id) => records.remove(kind, id),
    list: (kind) => (kind === "group" ? Promise.resolve(failure("unreadable", "The records of the kind cannot be listed.")) : records.list(kind)),
  };
  const failing = createGroupSync({ groups, records: unreadable, devices, pool, registry });
  const failingRouter = syncingRouter(createRouter(), failing);
  failingRouter.add("POST", "/v1/devices", async () => new Response(null, { status: 201 }));
  expect((await failingRouter.handle(new Request("https://gateway.test/v1/devices", { method: "POST" }))).status).toBe(201);

  const throwing: RecordingSession = { ...openSession("a1", "d1"), send: () => { throw new Error("The socket is gone."); } };
  registry.add(throwing);
  await sync.sendPending();
  const lines = logLines();
  expect(lines.map((line) => line.event)).toEqual(["group_sync_failed", "group_sync_failed", "group_sync_failed"]);
  expect(lines[0]).toMatchObject({ level: "error", groupId: null, reason: "unreadable" });
  expect(lines[1]).toMatchObject({ level: "error", groupId: G1, reason: "The socket is gone." });
  expect(lines[2]).toMatchObject({ level: "error", groupId: G2, reason: "The socket is gone." });
  // The sessions that can be sent their frame received it.
  expect(d1.sent).toHaveLength(5);
  expect(d2.sent).toHaveLength(3);
});

test("GRP-32: the sync frame carries no key package", async () => {
  await registerClient("a1", "d2", ["kp-2"]);
  const record = await readGroup(groups, G1);
  const pending = await pendingChanges(stores, record);
  expect(pending).toEqual(success({ additions: [{ account: "a1", device_id: "d2" }], removals: [] }));
  await sync.sendPending();
  expect(d1.sent).toHaveLength(1);
  const frame = d1.sent[0];
  if (frame === undefined) throw new Error("The session of d1 received no frame.");
  const text = JSON.stringify(frame);

  // The text of the frame holds the type, the group, the epoch, the account and the device identifier of the
  // pending member, and nothing else.
  expect(text).toBe(`{"type":"group_sync","group_id":"${G1}","epoch":0,"additions":[{"account":"a1","device_id":"d2"}],"removals":[]}`);
  expect(Object.keys(frame).sort()).toEqual(["additions", "epoch", "group_id", "removals", "type"]);

  // The text of the frame holds no key package and no value of the key package of `d2`.
  const item = keyPackage("kp-2", "a1", "d2");
  const stored = await records.read("key-package", "a1/kp-2");
  if (!stored.ok) throw new Error("The record of the key package of the test cannot be read.");
  for (const value of ["kp-2", "key_package", "key-package", "signature_key", "leaf", item.signatureKey, item.leaf, stored.value]) {
    expect(text.includes(value)).toBe(false);
  }

  // The key package is still in the pool, and the frame of the gateway is the same for every member of the group.
  expect(await availableIds("a1")).toEqual(["kp-2", "kp-d1"]);
  const other = openSession("a1", "d1");
  await sync.sendPendingTo(other);
  expect(JSON.stringify(other.sent[0])).toBe(text);

  // The frame holds copies: a later change of the pending changes does not change a frame that was sent.
  pending.ok && pending.value.additions.push({ account: "a1", device_id: "d3" });
  expect(JSON.stringify(frame)).toBe(text);
});

test("GRP-33: the sync frame names the leaf of a device that is gone", async () => {
  // `d2` is a member of the device group of `a1`, `d3` is a member of the conversation group of `a1` and `a2`,
  // and `d1` and the service `p1` are the members of the service group of `a1` and `p1`.
  await registerClient("a1", "d2", ["kp-2"]);
  await registerClient("a2", "d3", ["kp-3"]);
  await take("a1", "kp-2", "d1");
  await take("a2", "kp-3", "d1");
  expect(await answer(table, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp-2", account: "a1" }] }))).toEqual({
    type: "commit_result",
    group_id: G1,
    epoch: 1,
  });
  expect(await answer(table, d1, createGroupFrame({ kind: "conversation", accounts: ["a1", "a2"], group_id: G2 }))).toMatchObject({ epoch: 0 });
  expect(
    await answer(table, d1, commit({ group_id: G2, proposals: [{ kind: "add", leaf: "d3", key_package: "kp-3", account: "a2" }] })),
  ).toEqual({ type: "commit_result", group_id: G2, epoch: 1 });
  expect(await answer(table, d1, { type: "create_group", kind: "service", accounts: ["a1"], service: "p1", group_id: G3 })).toEqual({
    type: "group_created",
    group_id: G3,
    epoch: 0,
  });
  await publishKeyPackage("kp-p1", "p1", "service:p1");
  await take("p1", "kp-p1", "d1");
  const adding = {
    type: "commit",
    group_id: G3,
    epoch: 0,
    sender: "d1",
    proposals: [{ kind: "add", leaf: "service:p1", key_package: "kp-p1", account: "p1" }],
    payload: COMMIT,
  };
  const accepted = await answer(table, d1, adding);
  expect(accepted).toEqual({ type: "commit_result", group_id: G3, epoch: 1 });

  // The commit added the service to the group: the frame names the new member, whose account is the name of
  // the service and whose `device_id` is its leaf, for every member of the group.
  await sync.afterCommit(adding, accepted);
  const named = { type: "group_sync", group_id: G3, epoch: 1, additions: [{ account: "p1", device_id: "service:p1" }], removals: [] };
  expect(service.sent).toEqual([named]);
  expect(d1.sent).toEqual([named]);
  expect(stranger.sent).toEqual([]);
  service.sent.length = 0;
  d1.sent.length = 0;

  // Every device is registered, and the service of a service group is no device: nothing is pending.
  const deviceGroup = await readGroup(groups, G1);
  const conversation = await readGroup(groups, G2);
  const serviceGroup = await readGroup(groups, G3);
  expect([deviceGroup.members, conversation.members, serviceGroup.members]).toEqual([["d1", "d2"], ["d1", "d3"], ["d1", "service:p1"]]);
  for (const group of [deviceGroup, conversation, serviceGroup]) {
    expect(await pendingChanges(stores, group)).toEqual(success({ additions: [], removals: [] }));
  }
  await sync.sendPending();
  expect([d1.sent, d2.sent, d3.sent, service.sent, stranger.sent]).toEqual([[], [], [], [], []]);

  // The retries of the push notifications remove the record of `d2`, whose provider does not know it any more:
  // the removal sends the frame of its group, which names its leaf in the removals.
  const retries = syncingDevices(devices, sync);
  expect(await retries.remove("a1/d2")).toEqual(success(undefined));
  expect(await pendingChanges(stores, await readGroup(groups, G1))).toEqual(success({ additions: [], removals: ["d2"] }));
  const gone = { type: "group_sync", group_id: G1, epoch: 1, additions: [], removals: ["d2"] };
  expect(framesOf(d1, G1)).toEqual([gone]);
  // The retries end no session: the session of `d2` is open and a member of the record, so it is told as well.
  expect(d2.sent).toEqual([gone]);
  for (const session of registry.ofDevice("a1", "d2")) registry.remove(session);
  // A removal that failed sends nothing.
  const unremovable = syncingDevices(
    { ...devices, remove: () => Promise.resolve(failure("unremovable", "The record of the device cannot be removed.")) },
    sync,
  );
  expect(await unremovable.remove("a1/d2")).toEqual(failure("unremovable", "The record of the device cannot be removed."));
  expect(framesOf(d1, G1)).toHaveLength(1);

  // Another account takes `d2` over: the device group of `a1` still names the leaf of `d2`.
  await registerClient("a2", "d2");
  expect(await pendingChanges(stores, await readGroup(groups, G1))).toEqual(success({ additions: [], removals: ["d2"] }));

  // An account outside the conversation group takes `d3` over: the conversation group names the leaf of `d3`,
  // and the session of the new holder, which carries the identifier of a member, gets no frame.
  await removeDevice("a2", "d3");
  await registerClient("a3", "d3");
  const holder = openSession("a3", "d3");
  registry.add(holder);
  expect(await pendingChanges(stores, await readGroup(groups, G2))).toEqual(success({ additions: [], removals: ["d3"] }));
  d1.sent.length = 0;
  await sync.sendPending();
  expect(d1.sent).toEqual([
    { type: "group_sync", group_id: G1, epoch: 1, additions: [], removals: ["d2"] },
    { type: "group_sync", group_id: G2, epoch: 1, additions: [], removals: ["d3"] },
  ]);
  expect(holder.sent).toEqual([]);
  expect(d3.sent).toEqual([]);
  expect(service.sent).toEqual([]);

  // A commit removes the leaf of `d2` from the device group: the leaf is no pending removal, and a commit that
  // removes a member sends a frame only when its group has a pending change.
  const removing = commit({ epoch: 1, proposals: [{ kind: "remove", leaf: "d2", key_package: null }] });
  const removed = await answer(table, d1, removing);
  expect(removed).toEqual({ type: "commit_result", group_id: G1, epoch: 2 });
  expect((await readGroup(groups, G1)).members).toEqual(["d1"]);
  expect(await pendingChanges(stores, await readGroup(groups, G1))).toEqual(success({ additions: [], removals: [] }));
  d1.sent.length = 0;
  await sync.afterCommit(removing, removed);
  expect(d1.sent).toEqual([]);

  // The identifier of `d1` belongs to a notifier now: the device holds no key, and its leaf is a pending removal
  // of every group of which it is a member.
  await registerNotifier("a1", "d1");
  expect(await pendingChanges(stores, await readGroup(groups, G1))).toEqual(success({ additions: [], removals: ["d1"] }));
  expect(await pendingChanges(stores, await readGroup(groups, G2))).toEqual(success({ additions: [], removals: ["d1", "d3"] }));
  expect(await pendingChanges(stores, await readGroup(groups, G3))).toEqual(success({ additions: [], removals: ["d1"] }));
  await sync.sendPending();
  expect(framesOf(service, G3)).toEqual([{ type: "group_sync", group_id: G3, epoch: 1, additions: [], removals: ["d1"] }]);
  expect(framesOf(d1, G3)).toEqual([{ type: "group_sync", group_id: G3, epoch: 1, additions: [], removals: ["d1"] }]);
});

test("GRP-34: a member reports a commit that is not valid, and the group is broken", async () => {
  // A commit takes the group to the epoch 1.
  expect(await answer(table, d1, commit({}))).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });

  // A session that is not a member of the group cannot break it: `d2` of `a1` is no member, the session of `a2`
  // that carries the identifier of `d1` is no member either, and neither is the service `p1`.
  const forbidden = { type: "error", code: "forbidden", message: "The member of the session is not a member of the group." };
  expect(await answer(table, d2, invalid(G1))).toEqual(forbidden);
  expect(await answer(table, stranger, invalid(G1))).toEqual(forbidden);
  expect(await answer(table, service, invalid(G1))).toEqual(forbidden);
  expect(await readGroup(groups, G1)).toEqual({ id: G1, kind: "device", accounts: ["a1"], service: null, epoch: 1, members: ["d1"], broken: false });

  // A group that does not exist and a frame without a group identifier are refused.
  expect(await answer(table, d1, invalid(UNKNOWN))).toEqual({ type: "error", code: "not_found", message: "There is no group of this identifier." });
  for (const frame of [{ type: "commit_invalid" }, { type: "commit_invalid", group_id: 7 }, { type: "commit_invalid", group_id: "" }]) {
    expect(await answer(table, d1, frame)).toEqual({ type: "error", code: "bad_request", message: "The commit_invalid frame has no group identifier." });
  }

  // A member reports while another commit is accepted: the report takes the turn of the group, so that the
  // commit cannot write its record over the flag. The group is broken at the epoch that the commit wrote.
  const gated = gatedStore(groups);
  const pending = answer(tableFor(gated.store), d1, commit({ epoch: 1 }));
  await gated.reached;
  const reads = gated.reads;
  const reporting = answer(tableFor(gated.store), d1, invalid(G1));
  expect(gated.reads).toBe(reads);
  gated.release();
  expect(await pending).toEqual({ type: "commit_result", group_id: G1, epoch: 2 });
  const broken = { type: "commit_result", group_id: G1, epoch: 2, code: "conflict" };
  expect(await reporting).toEqual(broken);
  const record = { id: G1, kind: "device", accounts: ["a1"], service: null, epoch: 2, members: ["d1"], broken: true };
  expect(await readGroup(groups, G1)).toEqual(record);
  const stored = await records.read("group", G1);
  if (!stored.ok) throw new Error("The record of the group of the test cannot be read.");
  expect(JSON.parse(stored.value)).toEqual(record);
  // A second report of a member of the broken group is the same answer.
  expect(await answer(table, d1, invalid(G1))).toEqual(broken);

  // The members learn that the group is broken from their own frames: a commit gets the code `conflict`, and a
  // `publish` frame gets an `error` frame with the code `conflict`.
  expect(await answer(table, d1, commit({ epoch: 2 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  expect(await answer(table, d2, commit({ epoch: 2 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  expect(await answer(table, d1, publish({ epoch: 2 }))).toEqual({ type: "error", code: "conflict", message: "The group is broken." });
  expect(await readGroup(groups, G1)).toEqual(record);

  // A broken group gets no `group_sync` frame, although `d2` is a pending member of it.
  await registerClient("a1", "d2", ["kp-2"]);
  expect(await pendingChanges(stores, record)).toEqual(success({ additions: [{ account: "a1", device_id: "d2" }], removals: [] }));
  await sync.sendPending();
  expect(d1.sent).toEqual([]);

  // A `create_group` frame for the same kind and accounts creates a new group in its place (GRP-35).
  expect(await answer(table, d1, createGroupFrame({ group_id: G4 }))).toEqual({ type: "group_created", group_id: G4, epoch: 0 });
  expect(await readGroup(groups, G4)).toEqual({ id: G4, kind: "device", accounts: ["a1"], service: null, epoch: 0, members: ["d1"], broken: false });
  expect(await readGroup(groups, G1)).toEqual(record);
  await sync.sendPending();
  expect(d1.sent).toEqual([{ type: "group_sync", group_id: G4, epoch: 0, additions: [{ account: "a1", device_id: "d2" }], removals: [] }]);
  expect(await answer(table, d1, commit({ epoch: 2 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });

  // A member that a commit removes cannot break the group: the check of the member and the marking are one step
  // of the turn of the group, so the report waits for the commit and reads the record that the commit wrote.
  const removal = gatedStore(groups);
  const removing = answer(tableFor(removal.store), d1, commit({ group_id: G4, proposals: [{ kind: "remove", leaf: "d1", key_package: null }] }));
  await removal.reached;
  const late = answer(tableFor(removal.store), d1, invalid(G4));
  removal.release();
  expect(await removing).toEqual({ type: "commit_result", group_id: G4, epoch: 1 });
  expect(await late).toEqual(forbidden);
  expect(await readGroup(groups, G4)).toEqual({ id: G4, kind: "device", accounts: ["a1"], service: null, epoch: 1, members: [], broken: false });

  // The service of a service group is a member as well: it can report a commit of its group, and a device of
  // the account cannot.
  expect(await answer(table, service, { type: "create_group", kind: "service", accounts: ["a1"], service: "p1", group_id: G3 })).toEqual({
    type: "group_created",
    group_id: G3,
    epoch: 0,
  });
  expect(await answer(table, d1, invalid(G3))).toEqual(forbidden);
  expect(await answer(table, service, invalid(G3))).toEqual({ type: "commit_result", group_id: G3, epoch: 0, code: "conflict" });
  expect(await readGroup(groups, G3)).toEqual({ id: G3, kind: "service", accounts: ["a1"], service: "p1", epoch: 0, members: ["service:p1"], broken: true });
  expect(logLines()).toEqual([]);
});
