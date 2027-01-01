import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { acceptCommit, checkCommit, commitHandler } from "../src/groups/commits.ts";
import { openEventLog, type EventLog, type GroupEvent } from "../src/groups/events.ts";
import { createGroup, markGroupBroken, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { checkApplicationMessage, publishHandler } from "../src/groups/messages.ts";
import { success, type Failure, type Outcome } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY } from "./fixtures/env.ts";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of the application message of the tests, which is the base64url of the plain text `message-marker-1`. */
const MARKER = "bWVzc2FnZS1tYXJrZXItMQ";

/** The failure of a commit or a message for a group that is broken. */
const BROKEN: Failure = { kind: "failure", ok: false, reason: "conflict", message: "The group is broken." };

/** The base64url of 32 bytes: the identifier of a group. */
function groupId(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

/** The device group of the account `a1`, whose only member is `d1`. */
const G1 = groupId(1);
/** The group that takes the place of the broken group. */
const G2 = groupId(2);
/** A third identifier, for a group that must not be created. */
const G3 = groupId(3);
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
  return { type: "commit", group_id: G1, epoch: 0, sender: "d1", proposals: [], payload: "Y29tbWl0", ...fields };
}

/** A `publish` frame of the group `G1` at the epoch `0`, whose message is the marker text. */
function publish(fields: Record<string, unknown> = {}): object {
  return { type: "publish", group_id: G1, epoch: 0, message: MARKER, ...fields };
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

/** Puts a key package of a device in the pool. */
async function publishKeyPackage(pool: KeyPackagePool, id: string, account: string, deviceId: string): Promise<void> {
  const added = await pool.add(keyPackage(id, account, deviceId));
  if (!added.ok) throw new Error("The key package of the test cannot be stored.");
}

/** Gives a key package of an account to a device, through the take of the pool. */
async function take(pool: KeyPackagePool, account: string, id: string, deviceId: string): Promise<void> {
  const taken = await takeKeyPackage(pool, account, id, deviceId);
  if (!taken.ok) throw new Error("The key package of the test cannot be taken.");
}

async function readKeyPackage(records: RecordStore, account: string, id: string): Promise<KeyPackage> {
  const stored = await records.read("key-package", `${account}/${id}`);
  if (!stored.ok) throw new Error("The record of the key package of the test cannot be read.");
  const parsed: unknown = JSON.parse(stored.value);
  return parsed as KeyPackage;
}

/**
 * A store of the groups whose `save` waits for a signal of the test, and
 * that counts the reads of a group.
 *
 * The store shows when the handler of a commit reaches the write of the
 * record of the group, and it holds that write until `release` is called.
 */
function gatedStore(groups: GroupStore): { store: GroupStore; reads: number; reached: Promise<void>; release(): void } {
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
    create: (record: GroupRecord) => groups.create(record),
    async read(id: string): Promise<Outcome<GroupRecord>> {
      counted.reads += 1;
      return groups.read(id);
    },
    find: (key: string) => groups.find(key),
    remove: (id: string) => groups.remove(id),
    async save(record: GroupRecord): Promise<Outcome<void>> {
      arrive();
      await gate;
      return groups.save(record);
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

let dataDir: string;
let records: RecordStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let log: EventLog;
let table: FrameTable;
/** The session of device `d1` of the account `a1`, the creator of the group `G1` and its only member. */
let d1: RecordingSession;
/** The session of device `d2` of the account `a1`, which is not a member of the group. */
let d2: RecordingSession;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tukyr-broken-group-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(dataDir, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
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

test("GRP-34: a broken group accepts no commit and no message", async () => {
  // A commit takes the group to the epoch 1, and a message follows it.
  const accepted = await answer(table, d1, commit({}));
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  const published = await answer(table, d1, publish({ epoch: 1 }));
  expect(published).toMatchObject({ type: "published", group_id: G1, epoch: 1 });
  expect(await eventsOf(log, G1)).toEqual([
    { groupId: G1, number: 1, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" },
    { groupId: G1, number: 2, kind: "message", epoch: 1, sender: "d1", payload: MARKER },
  ]);

  // A member finds that the commit is not valid, and the group is marked as broken while another commit is accepted.
  const gated = gatedStore(groups);
  const pending = answer(tableFor(gated.store, pool, records, log), d1, commit({ epoch: 1 }));
  await gated.reached;
  const reads = gated.reads;
  const marking = markGroupBroken(gated.store, G1);
  // The marking waits for the commit: it reads no record while the commit holds the group.
  expect(gated.reads).toBe(reads);
  gated.release();
  expect(await pending).toEqual({ type: "commit_result", group_id: G1, epoch: 2 });
  const marked = await marking;
  const broken = await readGroup(groups, G1);
  expect(broken).toEqual({ id: G1, kind: "device", accounts: ["a1"], service: null, epoch: 2, members: ["d1"], broken: true });
  // The marking read the record that the commit wrote: the group is broken at the epoch 2.
  expect(marked).toEqual(success(broken));

  // The flag is in the record of the store, and the record keeps the epoch and the members.
  const stored = await records.read("group", G1);
  if (!stored.ok) throw new Error("The record of the group of the test cannot be read.");
  expect(JSON.parse(stored.value)).toEqual(broken);
  expect(await markGroupBroken(groups, G1)).toEqual(success(broken));
  expect(await markGroupBroken(groups, UNKNOWN)).toMatchObject({ ok: false, reason: "not_found" });

  // A commit gives the code `conflict`: the answer carries the epoch of the group and the code.
  expect(await answer(table, d1, commit({ epoch: 2 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  expect(await answer(table, d1, commit({ epoch: 0 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  expect(await checkCommit(groups, pool, d1, commit({ epoch: 2 }))).toEqual(BROKEN);
  expect(await acceptCommit(groups, pool, broken, [])).toEqual(BROKEN);
  expect(await readGroup(groups, G1)).toEqual(broken);

  // A `publish` frame gives an `error` frame with the code `conflict`, and no message is stored.
  expect(await answer(table, d1, publish({ epoch: 2 }))).toEqual({ type: "error", code: "conflict", message: "The group is broken." });
  expect(await checkApplicationMessage(groups, d1, publish({ epoch: 2 }), MAX_CHARS)).toEqual(BROKEN);
  expect(await ids(records, "application-message")).toEqual([`${G1}/${String(published.message_id)}`]);
  // The refused commit and the refused message are no events of the group.
  expect(await eventsOf(log, G1)).toEqual([
    { groupId: G1, number: 1, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" },
    { groupId: G1, number: 2, kind: "message", epoch: 1, sender: "d1", payload: MARKER },
    { groupId: G1, number: 3, kind: "commit", epoch: 2, sender: "d1", payload: "Y29tbWl0" },
  ]);
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);

  // A commit that adds a key package does not use it.
  await publishKeyPackage(pool, "kp1", "a1", "d2");
  await take(pool, "a1", "kp1", "d1");
  const refused = await answer(table, d1, commit({ epoch: 2, proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] }));
  expect(refused).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  expect(await readKeyPackage(records, "a1", "kp1")).toEqual({ ...keyPackage("kp1", "a1", "d2"), state: "taken", taker: "d1" });
  expect(await readGroup(groups, G1)).toEqual(broken);

  // A session that is not a member of the group gets the same answers.
  expect(await answer(table, d2, commit({ epoch: 2 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 2, code: "conflict" });
  expect(await answer(table, d2, publish({ epoch: 2 }))).toEqual({ type: "error", code: "conflict", message: "The group is broken." });
});

test("GRP-35: a broken group can be replaced", async () => {
  const accepted = await answer(table, d1, commit({}));
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  expect(await markGroupBroken(groups, G1)).toEqual(success({ ...(await readGroup(groups, G1)), broken: true }));

  // A `create_group` frame for the same kind and accounts gives a `group_created` frame with the epoch 0.
  const created = await answer(table, d1, createGroupFrame({ group_id: G2 }));
  expect(created).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  expect(await readGroup(groups, G2)).toEqual({
    id: G2,
    kind: "device",
    accounts: ["a1"],
    service: null,
    epoch: 0,
    members: ["d1"],
    broken: false,
  });

  // `find` reads only a group that is not broken: it gives the new group.
  const found = await groups.find("device/a1/");
  expect(found.ok && found.value.id).toBe(G2);
  const broken = await readGroup(groups, G1);
  expect(broken).toEqual({ id: G1, kind: "device", accounts: ["a1"], service: null, epoch: 1, members: ["d1"], broken: true });

  // The identifier of a broken group is taken, and a second unbroken group of the same kind and accounts gets `conflict`.
  expect(await answer(table, d1, createGroupFrame({ group_id: G1 }))).toMatchObject({ type: "error", code: "conflict" });
  expect(await answer(table, d1, createGroupFrame({ group_id: G3 }))).toMatchObject({ type: "error", code: "conflict" });
  expect(await answer(table, d2, createGroupFrame({ group_id: G3 }))).toMatchObject({ type: "error", code: "conflict" });
  expect(await ids(records, "group")).toEqual([G1, G2]);

  // The new group takes a commit and a message, whose events start at 1.
  const next = await answer(table, d1, commit({ group_id: G2 }));
  expect(next).toEqual({ type: "commit_result", group_id: G2, epoch: 1 });
  expect(await answer(table, d1, publish({ group_id: G2, epoch: 1 }))).toMatchObject({ type: "published", group_id: G2, epoch: 1 });
  expect(await eventsOf(log, G2)).toEqual([
    { groupId: G2, number: 1, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" },
    { groupId: G2, number: 2, kind: "message", epoch: 1, sender: "d1", payload: MARKER },
  ]);

  // The broken group still accepts no commit and no message.
  expect(await answer(table, d1, commit({ epoch: 1 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 1, code: "conflict" });
  expect(await answer(table, d1, publish({ epoch: 1 }))).toEqual({ type: "error", code: "conflict", message: "The group is broken." });
  expect(await eventsOf(log, G1)).toEqual([{ groupId: G1, number: 1, kind: "commit", epoch: 1, sender: "d1", payload: "Y29tbWl0" }]);
});
