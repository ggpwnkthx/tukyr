import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { groupSyncFrame, openConfirmationLog, openEventLog, type EventLog, type GroupEvent } from "../src/groups/events.ts";
import { createGroup, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { publishHandler } from "../src/groups/messages.ts";
import { success } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY } from "./fixtures/env.ts";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of the first application message of the tests. */
const FIRST = Buffer.from("message-1", "utf8").toString("base64url");

/** The base64url text of the second application message of the tests. */
const SECOND = Buffer.from("message-2", "utf8").toString("base64url");

/** The text of the commit of the tests, which the gateway forwards without reading it. */
const COMMIT = "Y29tbWl0";

/** The base64url of 32 bytes: the identifier of a group. */
function groupId(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

/** The device group of the account `a1`, whose only member is `d1`. */
const G1 = groupId(1);
/** The conversation group of the accounts `a1` and `a2`, whose only member is `d1`. */
const G2 = groupId(2);
/** An identifier that no group of the tests has. */
const UNKNOWN = groupId(9);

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

/** The publish policy of the configuration. */
function policy(): PublishPolicy {
  const environment = createTestEnv();
  const loaded = loadConfig(environment.env);
  environment.cleanup();
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  return loaded.value.publishPolicy;
}

/** The table of frames whose `create_group`, `commit` and `publish` handlers bind the store, the pool, the records and the log. */
function tableFor(groups: GroupStore, pool: KeyPackagePool, records: RecordStore, log: EventLog): FrameTable {
  const table = createFrameTable();
  const rules = policy();
  table.set("create_group", (session: Session, frame: object) => createGroup(groups, rules, session, frame));
  table.set("commit", commitHandler(groups, pool, log));
  table.set("publish", publishHandler(groups, records, MAX_CHARS, log));
  return table;
}

/** A `create_group` frame of a device group of the account `a1`. */
function createGroupFrame(fields: Record<string, unknown>): object {
  return { type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: G1, ...fields };
}

/** A `commit` frame of the group `G1`, whose sender is `d1` and which has no proposal. */
function commit(fields: Record<string, unknown> = {}): object {
  return { type: "commit", group_id: G1, epoch: 0, sender: "d1", proposals: [], payload: COMMIT, ...fields };
}

/** A `publish` frame of the group `G1` at the epoch `0`, whose message is the first message of the tests. */
function publish(fields: Record<string, unknown> = {}): object {
  return { type: "publish", group_id: G1, epoch: 0, message: FIRST, ...fields };
}

/**
 * The answer of the gateway to a frame that a session sent.
 *
 * The table gives the frame of the answer, and the caller of the table sends
 * it to the session, as the wiring of a session does.
 */
async function answer(table: FrameTable, session: RecordingSession, frame: object): Promise<Record<string, unknown>> {
  const outcome = await table.handle(session, frame);
  if (!outcome.ok) throw new Error("The table of frames gave no frame.");
  session.sent.push(outcome.value);
  return outcome.value as Record<string, unknown>;
}

async function readGroup(groups: GroupStore, id: string): Promise<GroupRecord> {
  const record = await groups.read(id);
  if (!record.ok) throw new Error("The group of the test cannot be read.");
  return record.value;
}

/** The events of a group in the order of their numbers. */
async function eventsOf(log: EventLog, group: string): Promise<GroupEvent[]> {
  const events = await log.of(group);
  if (!events.ok) throw new Error("The events of the test cannot be read.");
  return events.value;
}

/** The identifiers of the records of a kind. */
async function ids(records: RecordStore, kind: string): Promise<string[]> {
  const listed = await records.list(kind);
  if (!listed.ok) throw new Error("The records of the test cannot be listed.");
  return listed.value;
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

/** Registers a client device of an account with one key package. */
async function register(devices: DeviceStore, pool: KeyPackagePool, account: string, deviceId: string, packageId: string): Promise<void> {
  const saved = await devices.save({
    account,
    deviceId,
    platform: "webpush",
    kind: "client",
    token: `token-${account}-${deviceId}`,
    keyPackages: [packageId],
  });
  if (!saved.ok) throw new Error("The device of the test cannot be stored.");
  const added = await pool.add(keyPackage(packageId, account, deviceId));
  if (!added.ok) throw new Error("The key package of the test cannot be stored.");
}

/** Gives a key package of an account to a device, through the take of the pool. */
async function take(pool: KeyPackagePool, account: string, id: string, deviceId: string): Promise<void> {
  const taken = await takeKeyPackage(pool, account, id, deviceId);
  if (!taken.ok) throw new Error("The key package of the test cannot be taken.");
}

/**
 * The pending members of a group: the devices of its accounts that have an
 * available key package and are not members of the group.
 */
async function pendingAdditions(pool: KeyPackagePool, record: GroupRecord): Promise<string[]> {
  const accounts = record.service === null ? record.accounts : [...record.accounts, record.service];
  const additions: string[] = [];
  for (const account of accounts) {
    const available = await pool.available(account);
    if (!available.ok) throw new Error("The key packages of the test cannot be read.");
    for (const item of available.value) {
      if (!record.members.includes(item.deviceId) && !additions.includes(item.deviceId)) additions.push(item.deviceId);
    }
  }
  return additions;
}

/**
 * The pending removals of a group: the client devices that are members of
 * the group and are no longer registered.
 */
async function pendingRemovals(devices: DeviceStore, record: GroupRecord): Promise<string[]> {
  const registered = new Set<string>();
  for (const account of record.accounts) {
    const listed = await devices.list(account);
    if (!listed.ok) throw new Error("The devices of the test cannot be read.");
    for (const device of listed.value) registered.add(device.deviceId);
  }
  return record.members.filter((member) => !member.startsWith("service:") && !registered.has(member));
}

let dataDir: string;
let records: RecordStore;
let devices: DeviceStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let log: EventLog;
let table: FrameTable;
/** The session of device `d1` of the account `a1`, the creator of the group `G1` and its only member. */
let d1: RecordingSession;
/** The session of device `d2` of the account `a1`, which is not a member of the group. */
let d2: RecordingSession;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tukyr-group-events-"));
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
  table = tableFor(groups, pool, records, log);

  d1 = openSession("a1", "d1");
  d2 = openSession("a1", "d2");

  const created = await answer(table, d1, createGroupFrame({}));
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test("GRP-27: the events of a group get numbers in the order of acceptance", async () => {
  // Two application messages and one commit in one group get the numbers 1, 2 and 3 in the order of acceptance.
  const first = await answer(table, d1, publish({ message: FIRST }));
  const second = await answer(table, d1, publish({ message: SECOND }));
  const third = await answer(table, d1, commit({}));
  expect(first).toMatchObject({ type: "published", group_id: G1, epoch: 0 });
  expect(second).toMatchObject({ type: "published", group_id: G1, epoch: 0 });
  expect(third).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  expect(await eventsOf(log, G1)).toEqual([
    { groupId: G1, number: 1, kind: "message", epoch: 0, sender: "d1", payload: FIRST },
    { groupId: G1, number: 2, kind: "message", epoch: 0, sender: "d1", payload: SECOND },
    { groupId: G1, number: 3, kind: "commit", epoch: 1, sender: "d1", payload: COMMIT },
  ]);

  // One event is one record of the kind `group-event` with the identifier `<group>/<number>`.
  expect(await ids(records, "group-event")).toEqual([`${G1}/1`, `${G1}/2`, `${G1}/3`]);
  const stored = await records.read("group-event", `${G1}/3`);
  if (!stored.ok) throw new Error("The record of the event of the test cannot be read.");
  expect(JSON.parse(stored.value)).toEqual({ groupId: G1, number: 3, kind: "commit", epoch: 1, sender: "d1", payload: COMMIT });

  // The numbers of another group start at 1, and a group without an event has no event.
  const created = await answer(table, d1, createGroupFrame({ kind: "conversation", accounts: ["a1", "a2"], group_id: G2 }));
  expect(created).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  expect(await answer(table, d1, publish({ group_id: G2 }))).toMatchObject({ type: "published", group_id: G2, epoch: 0 });
  expect(await eventsOf(log, G2)).toEqual([{ groupId: G2, number: 1, kind: "message", epoch: 0, sender: "d1", payload: FIRST }]);
  expect(await eventsOf(log, G1)).toHaveLength(3);
  expect(await eventsOf(log, UNKNOWN)).toEqual([]);

  // The events of a group are read in the order of the numbers, and not in the order of the texts of the identifiers.
  for (let index = 0; index < 10; index += 1) {
    expect(await log.append(G2, "message", 0, "d1", `m${index}`)).toMatchObject({ ok: true });
  }
  expect((await eventsOf(log, G2)).map((event) => event.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

  // Events that are accepted at the same moment get different numbers.
  const appended = await Promise.all([1, 2, 3, 4, 5].map((index) => log.append(G1, "message", 1, "d1", `p${index}`)));
  expect(appended.map((outcome) => (outcome.ok ? outcome.value.number : 0))).toEqual([4, 5, 6, 7, 8]);

  // A message of an epoch and the commit that ends the epoch, sent at the same moment: the message is numbered before the commit.
  const message = answer(table, d1, publish({ epoch: 1, message: SECOND }));
  const committed = answer(table, d1, commit({ epoch: 1 }));
  expect(await message).toMatchObject({ type: "published", epoch: 1 });
  expect(await committed).toEqual({ type: "commit_result", group_id: G1, epoch: 2 });
  expect((await eventsOf(log, G1)).slice(-2)).toEqual([
    { groupId: G1, number: 9, kind: "message", epoch: 1, sender: "d1", payload: SECOND },
    { groupId: G1, number: 10, kind: "commit", epoch: 2, sender: "d1", payload: COMMIT },
  ]);

  // A commit is a barrier: a member is ready for it when it confirmed every earlier event of the group.
  const confirmations = openConfirmationLog(records);
  expect(await confirmations.ready(G1, "d1", 1)).toEqual(success(true));
  expect(await confirmations.ready(G1, "d1", 10)).toEqual(success(false));
  expect(await confirmations.confirm(G1, "d1", 9)).toEqual(success(undefined));
  expect(await confirmations.ready(G1, "d1", 10)).toEqual(success(false));
  for (let number = 1; number <= 8; number += 1) {
    expect(await confirmations.confirm(G1, "d1", number)).toEqual(success(undefined));
  }
  expect(await confirmations.ready(G1, "d1", 10)).toEqual(success(true));
  // The barrier itself is not confirmed, and another member confirmed nothing.
  expect(await confirmations.ready(G1, "d1", 11)).toEqual(success(false));
  expect(await confirmations.ready(G1, "d2", 10)).toEqual(success(false));
  expect(await confirmations.confirm(G1, "d1", 10)).toEqual(success(undefined));
  expect(await confirmations.ready(G1, "d1", 11)).toEqual(success(true));

  // One confirmation is one record of the kind `group-confirmation` with the identifier `<group>/<member>/<number>`.
  const confirmed = Array.from({ length: 10 }, (_, index) => `${G1}/d1/${index + 1}`).sort();
  expect(await ids(records, "group-confirmation")).toEqual(confirmed);
  const record = await records.read("group-confirmation", `${G1}/d1/10`);
  if (!record.ok) throw new Error("The record of the confirmation of the test cannot be read.");
  expect(record.value).toBe("10");

  // An event or a confirmation whose names, kind, epoch or number are not valid is refused, and nothing is written for it.
  for (const outcome of [
    await log.append("", "message", 0, "d1", FIRST),
    await log.append("a/b", "message", 0, "d1", FIRST),
    await log.append(G1, "note", 0, "d1", FIRST),
    await log.append(G1, "message", -1, "d1", FIRST),
    await log.append(G1, "message", 1.5, "d1", FIRST),
    await log.append(G1, "message", 0, "", FIRST),
    await log.append(G1, "message", 0, "a/b", FIRST),
    await log.of(""),
    await confirmations.confirm(G1, "d1", 0),
    await confirmations.confirm(G1, "", 1),
    await confirmations.confirm(G1, "a/b", 1),
    await confirmations.ready(G1, "d1", 0),
    await confirmations.ready("", "d1", 1),
  ]) {
    expect(outcome).toMatchObject({ ok: false, reason: "invalid" });
  }
  const written = [
    ...Array.from({ length: 10 }, (_, index) => `${G1}/${index + 1}`),
    ...Array.from({ length: 11 }, (_, index) => `${G2}/${index + 1}`),
  ].sort();
  expect(await ids(records, "group-event")).toEqual(written);
  expect(await eventsOf(log, G1)).toHaveLength(10);
  expect(await eventsOf(log, G2)).toHaveLength(11);

  // A welcome is an event of a group as well.
  expect(await log.append(G1, "welcome", 2, "d1", "d2")).toEqual(
    success({ groupId: G1, number: 11, kind: "welcome", epoch: 2, sender: "d1", payload: "d2" }),
  );
});

test("GRP-31: the sync frame names the pending members", async () => {
  // The device group of `a1` has `d1` as its only member, and no device is pending.
  let record = await readGroup(groups, G1);
  expect(await pendingAdditions(pool, record)).toEqual([]);
  expect(groupSyncFrame(record, [], [])).toEqual({ type: "group_sync", group_id: G1, epoch: 0, additions: [], removals: [] });

  // After the registration of device `d2` with a key package, the frame names `d2` in its additions and carries the epoch of the group.
  await register(devices, pool, "a1", "d2", "kp1");
  record = await readGroup(groups, G1);
  const additions = await pendingAdditions(pool, record);
  expect(additions).toEqual(["d2"]);
  const frame = groupSyncFrame(record, additions, []);
  expect(frame).toEqual({ type: "group_sync", group_id: G1, epoch: 0, additions: ["d2"], removals: [] });
  expect(Object.keys(frame).sort()).toEqual(["additions", "epoch", "group_id", "removals", "type"]);

  // The frame holds copies of the lists: a later change of a list does not change the frame.
  additions.push("d3");
  expect(frame).toEqual({ type: "group_sync", group_id: G1, epoch: 0, additions: ["d2"], removals: [] });

  // A device of another account is a pending member of a group that permits it only.
  await register(devices, pool, "a2", "d3", "kp2");
  expect(await pendingAdditions(pool, record)).toEqual(["d2"]);
  const conversation = await answer(table, d1, createGroupFrame({ kind: "conversation", accounts: ["a1", "a2"], group_id: G2 }));
  expect(conversation).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  const pair = await readGroup(groups, G2);
  expect(await pendingAdditions(pool, pair)).toEqual(["d2", "d3"]);
  expect(groupSyncFrame(pair, await pendingAdditions(pool, pair), [])).toEqual({
    type: "group_sync",
    group_id: G2,
    epoch: 0,
    additions: ["d2", "d3"],
    removals: [],
  });

  // A commit adds `d2` to the group: the epoch of the frame is the epoch of the group, and `d2` is a member, not a pending member.
  await take(pool, "a1", "kp1", "d1");
  const accepted = await answer(table, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] }));
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  record = await readGroup(groups, G1);
  expect(record.members).toEqual(["d1", "d2"]);
  expect(await pendingAdditions(pool, record)).toEqual([]);
  expect(groupSyncFrame(record, await pendingAdditions(pool, record), [])).toEqual({
    type: "group_sync",
    group_id: G1,
    epoch: 1,
    additions: [],
    removals: [],
  });
});

test("GRP-32: the sync frame carries no key package", async () => {
  await register(devices, pool, "a1", "d2", "kp1");
  const record = await readGroup(groups, G1);
  const frame = groupSyncFrame(record, await pendingAdditions(pool, record), []);
  const text = JSON.stringify(frame);

  // The text of the frame holds the type, the group, the epoch and the name of the pending device, and nothing else.
  expect(text).toBe(`{"type":"group_sync","group_id":"${G1}","epoch":0,"additions":["d2"],"removals":[]}`);
  expect(Object.keys(frame).sort()).toEqual(["additions", "epoch", "group_id", "removals", "type"]);

  // The text of the frame holds no key package and no value of the key package of `d2`.
  const item = keyPackage("kp1", "a1", "d2");
  const stored = await records.read("key-package", "a1/kp1");
  if (!stored.ok) throw new Error("The record of the key package of the test cannot be read.");
  for (const value of ["kp1", "key_package", "key-package", "signature_key", "leaf", item.signatureKey, item.leaf, stored.value]) {
    expect(text.includes(value)).toBe(false);
  }

  // The key package is still in the pool, and the frame of the gateway is the same for every member of the group.
  const available = await pool.available("a1");
  expect(available.ok && available.value.map((entry) => entry.id)).toEqual(["kp1"]);
  expect(JSON.stringify(groupSyncFrame(record, await pendingAdditions(pool, record), []))).toBe(text);
});

test("GRP-33: the sync frame names the leaf of a removed device", async () => {
  // A commit adds device `d2` to the group: its leaf is the name under which the record holds it.
  await register(devices, pool, "a1", "d1", "kp0");
  await register(devices, pool, "a1", "d2", "kp1");
  await take(pool, "a1", "kp1", "d1");
  const accepted = await answer(table, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] }));
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });

  // `d2` is a member, and nothing is pending.
  let record = await readGroup(groups, G1);
  expect(record.members).toEqual(["d1", "d2"]);
  expect(await pendingAdditions(pool, record)).toEqual([]);
  expect(await pendingRemovals(devices, record)).toEqual([]);
  expect(groupSyncFrame(record, await pendingAdditions(pool, record), await pendingRemovals(devices, record))).toEqual({
    type: "group_sync",
    group_id: G1,
    epoch: 1,
    additions: [],
    removals: [],
  });

  // After the removal of device `d2`, the frame names the leaf of `d2` in its removals.
  expect(await devices.remove("a1/d2")).toEqual(success(undefined));
  record = await readGroup(groups, G1);
  expect(record.members).toEqual(["d1", "d2"]);
  expect(await pendingRemovals(devices, record)).toEqual(["d2"]);
  expect(groupSyncFrame(record, await pendingAdditions(pool, record), await pendingRemovals(devices, record))).toEqual({
    type: "group_sync",
    group_id: G1,
    epoch: 1,
    additions: [],
    removals: ["d2"],
  });

  // A commit removes the leaf of `d2` from the group: the epoch is 2 and nothing is pending any more.
  const removed = await answer(table, d1, commit({ epoch: 1, proposals: [{ kind: "remove", leaf: "d2", key_package: null }] }));
  expect(removed).toEqual({ type: "commit_result", group_id: G1, epoch: 2 });
  record = await readGroup(groups, G1);
  expect(record.members).toEqual(["d1"]);
  expect(await pendingRemovals(devices, record)).toEqual([]);
  expect(groupSyncFrame(record, [], await pendingRemovals(devices, record))).toEqual({
    type: "group_sync",
    group_id: G1,
    epoch: 2,
    additions: [],
    removals: [],
  });
  expect(d2.state).toBe("open");
});
