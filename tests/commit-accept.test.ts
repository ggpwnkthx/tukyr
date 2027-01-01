import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { acceptCommit, checkCommit, commitHandler } from "../src/groups/commits.ts";
import { createGroup, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { success, type Outcome } from "../src/result.ts";
import { createFrameTable, readFrame, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY } from "./fixtures/env.ts";

/** The limits of the sessions of the tests: 64 KiB per frame, 1 MiB of unsent data. */
const limits = {
  maxSessionsPerAccount: 10,
  framesPerMinute: 120,
  maxFrameBytes: 65536,
  maxUnsentBytes: 1048576,
};

/** One rule of the publish policy of the tests. */
interface Rule {
  service: string;
  account: string;
  topics: string[];
}

/** The policy of the tests: the service `p1` may publish to the account `a1` on the topic `alerts`. */
const POLICY: Rule[] = [{ service: "p1", account: "a1", topics: ["alerts"] }];

/** The base64url of 32 bytes: the identifier of a group. */
function groupId(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

/** The device group of the account `a1`, whose only member is `d1`. */
const G1 = groupId(1);
/** The conversation group of the accounts `a1` and `a2`, whose only member is `d1`. */
const G2 = groupId(2);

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

/** The publish policy of the configuration for a list of rules. */
function policyOf(rules: Rule[]): PublishPolicy {
  const environment = createTestEnv({ PUBLISH_POLICY: JSON.stringify(rules) });
  const loaded = loadConfig(environment.env);
  environment.cleanup();
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  return loaded.value.publishPolicy;
}

/** The table of frames whose `create_group` and `commit` handlers bind the store, the policy and the pool. */
function tableFor(groups: GroupStore, pool: KeyPackagePool, policy: PublishPolicy): FrameTable {
  const table = createFrameTable();
  table.set("create_group", (session: Session, frame: object) => createGroup(groups, policy, session, frame));
  table.set("commit", commitHandler(groups, pool));
  return table;
}

/** A `create_group` frame. */
function createGroupFrame(fields: Record<string, unknown>): object {
  return { type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: G1, ...fields };
}

/** A `commit` frame of the group `G1` at the epoch `0`, whose sender is `d1` and which has no proposal. */
function commit(fields: Record<string, unknown> = {}): object {
  return { type: "commit", group_id: G1, epoch: 0, sender: "d1", proposals: [], payload: "Y29tbWl0", ...fields };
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
async function publish(pool: KeyPackagePool, id: string, account: string, deviceId: string): Promise<void> {
  const added = await pool.add(keyPackage(id, account, deviceId));
  if (!added.ok) throw new Error("The key package of the test cannot be stored.");
}

/** Gives a key package of an account to a device, through the take of the pool. */
async function take(pool: KeyPackagePool, account: string, id: string, deviceId: string): Promise<KeyPackage> {
  const taken = await takeKeyPackage(pool, account, id, deviceId);
  if (!taken.ok) throw new Error("The key package of the test cannot be taken.");
  return taken.value;
}

async function readKeyPackage(records: RecordStore, account: string, id: string): Promise<KeyPackage> {
  const stored = await records.read("key-package", `${account}/${id}`);
  if (!stored.ok) throw new Error("The key package of the test cannot be read.");
  const parsed: unknown = JSON.parse(stored.value);
  return parsed as KeyPackage;
}

/** The identifiers of the key packages of an account that the directory of the account answers. */
async function directoryIds(pool: KeyPackagePool, account: string): Promise<string[]> {
  const listed = await pool.available(account);
  if (!listed.ok) throw new Error("The directory of the test cannot be read.");
  return listed.value.map((item) => item.id);
}

/**
 * A store of the groups whose `save` waits for a signal of the test.
 *
 * The store shows when the handler of a commit reaches the write of the
 * record of the group, and it holds that write until `release` is called.
 */
function gatedStore(groups: GroupStore): { store: GroupStore; reached: Promise<void>; release(): void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrive: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const store: GroupStore = {
    create: (record: GroupRecord) => groups.create(record),
    read: (id: string) => groups.read(id),
    find: (key: string) => groups.find(key),
    remove: (id: string) => groups.remove(id),
    async save(record: GroupRecord): Promise<Outcome<void>> {
      arrive();
      await gate;
      return groups.save(record);
    },
  };
  return { store, reached, release };
}

let dataDir: string;
let records: RecordStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let table: FrameTable;
/** The session of device `d1` of the account `a1`, the creator of the group `G1`. */
let d1: RecordingSession;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tukyr-commit-accept-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(dataDir, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  table = tableFor(groups, pool, policyOf(POLICY));

  d1 = openSession("a1", "d1");

  const created = await answer(table, d1, createGroupFrame({}));
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test("GRP-7: an added key package has the state used", async () => {
  await publish(pool, "kp1", "a1", "d2");
  await publish(pool, "kp2", "a1", "d2");
  const taken = await take(pool, "a1", "kp1", "d1");
  expect(taken).toMatchObject({ id: "kp1", account: "a1", deviceId: "d2", state: "taken", taker: "d1" });
  expect(await directoryIds(pool, "a1")).toEqual(["kp2"]);

  // The commit of `d1` adds the key package `kp1` of device `d2` under the leaf `d2`.
  const frame = commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] });
  const accepted = await answer(table, d1, frame);
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });

  // The record of `kp1` has the state `used`, and the directory of the account no longer holds it.
  expect(await readKeyPackage(records, "a1", "kp1")).toEqual({ ...keyPackage("kp1", "a1", "d2"), state: "used", taker: "d1" });
  expect(await directoryIds(pool, "a1")).toEqual(["kp2"]);
  const listed = await pool.taken("a1", "d1");
  expect(listed.ok && listed.value).toEqual([]);
  expect(await readGroup(groups, G1)).toEqual({
    id: G1,
    kind: "device",
    accounts: ["a1"],
    service: null,
    epoch: 1,
    members: ["d1", "d2"],
    broken: false,
  });
  // The key package that no commit used is still in the directory.
  expect(await readKeyPackage(records, "a1", "kp2")).toMatchObject({ state: "available", taker: null });

  // A key package is used one time: a second commit that adds `kp1` is rejected, and the group stays at its epoch.
  const again = await answer(table, d1, commit({ epoch: 1, proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] }));
  expect(again).toEqual({ type: "commit_result", group_id: G1, epoch: 1, code: "forbidden" });
  expect(await readKeyPackage(records, "a1", "kp1")).toMatchObject({ state: "used", taker: "d1" });
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 1, members: ["d1", "d2"] });

  // `acceptCommit` refuses a key package that no member of the group has taken, and writes nothing.
  const checked = await checkCommit(groups, pool, d1, commit({ epoch: 1, proposals: [{ kind: "add", leaf: "d2", key_package: "kp2" }] }));
  expect(checked).toMatchObject({ ok: false, reason: "forbidden" });
  const refused = await acceptCommit(groups, pool, await readGroup(groups, G1), [{ kind: "add", leaf: "d2", keyPackage: "kp2" }]);
  expect(refused).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The key package is not in the taken list of the committer.",
  });
  expect(await readKeyPackage(records, "a1", "kp2")).toMatchObject({ state: "available", taker: null });
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 1, members: ["d1", "d2"] });

  // Two commits of two groups that add the same key package at the same moment: one group accepts it, and the other is rejected.
  const created = await answer(table, d1, createGroupFrame({ kind: "conversation", accounts: ["a1", "a2"], group_id: G2 }));
  expect(created).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  await publish(pool, "kp3", "a1", "d3");
  await take(pool, "a1", "kp3", "d1");
  const add = [{ kind: "add", leaf: "d3", keyPackage: "kp3" }];
  const [first, second] = await Promise.all([
    acceptCommit(groups, pool, await readGroup(groups, G1), add),
    acceptCommit(groups, pool, await readGroup(groups, G2), add),
  ]);
  expect([first, second].filter((outcome) => outcome.ok)).toHaveLength(1);
  expect([first, second].filter((outcome) => !outcome.ok)).toEqual([
    { kind: "failure", ok: false, reason: "forbidden", message: "The key package is not in the taken list of the committer." },
  ]);
  const device = await readGroup(groups, G1);
  const conversation = await readGroup(groups, G2);
  expect([device, conversation].filter((group) => group.members.includes("d3"))).toHaveLength(1);
  expect([device.epoch, conversation.epoch].sort()).toEqual([0, 2]);
  expect(await readKeyPackage(records, "a1", "kp3")).toMatchObject({ state: "used", taker: "d1" });
});

test("GRP-21 GRP-22: an accepted commit increases the epoch", async () => {
  // A valid commit from `d1` in a group at the epoch 0.
  const text = JSON.stringify(commit({}));
  const parsed = readFrame(d1, text, limits);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error("The frame of the test is not valid.");
  const frame = { type: parsed.value.type, ...parsed.value.fields };

  const accepted = await answer(table, d1, frame);
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  expect(Object.keys(accepted).sort()).toEqual(["epoch", "group_id", "type"]);
  expect(await readGroup(groups, G1)).toEqual({
    id: G1,
    kind: "device",
    accounts: ["a1"],
    service: null,
    epoch: 1,
    members: ["d1"],
    broken: false,
  });

  // The record of the group is written before the frame of the answer: the answer waits for the write of the record.
  await publish(pool, "kp1", "a1", "d2");
  await take(pool, "a1", "kp1", "d1");
  const gated = gatedStore(groups);
  const gatedTable = tableFor(gated.store, pool, policyOf(POLICY));
  const waiter = openSession("a1", "d1");
  const pending = answer(gatedTable, waiter, commit({ epoch: 1, proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] }));
  await gated.reached;
  expect(waiter.sent).toEqual([]);
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 1, members: ["d1"] });
  gated.release();
  expect(await pending).toEqual({ type: "commit_result", group_id: G1, epoch: 2 });
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 2, members: ["d1", "d2"] });

  // A remove proposal takes its leaf out of the members, and an update proposal changes nothing in the record.
  const removed = await answer(
    table,
    d1,
    commit({
      epoch: 2,
      proposals: [
        { kind: "remove", leaf: "d2", key_package: null },
        { kind: "update", leaf: "d1", key_package: null },
      ],
    }),
  );
  expect(removed).toEqual({ type: "commit_result", group_id: G1, epoch: 3 });
  expect(await readGroup(groups, G1)).toEqual({
    id: G1,
    kind: "device",
    accounts: ["a1"],
    service: null,
    epoch: 3,
    members: ["d1"],
    broken: false,
  });

  // The first valid commit of an epoch wins: of two commits for the epoch 3 that arrive at the same moment, one is accepted and the other reads the epoch that it wrote.
  const [one, other] = await Promise.all([
    answer(table, d1, commit({ epoch: 3 })),
    answer(table, d1, commit({ epoch: 3, payload: "b3RoZXI" })),
  ]);
  expect(one.code === undefined ? one : other).toEqual({ type: "commit_result", group_id: G1, epoch: 4 });
  expect(one.code === undefined ? other : one).toEqual({ type: "commit_result", group_id: G1, epoch: 4, code: "conflict" });
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 4, members: ["d1"] });

  // A commit for an epoch that is over is rejected, and the rejected commit changes nothing.
  const stale = await answer(table, d1, commit({ epoch: 3 }));
  expect(stale).toEqual({ type: "commit_result", group_id: G1, epoch: 4, code: "conflict" });
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 4, members: ["d1"] });

  // A commit for a group that does not exist is an `error` frame, and a malformed frame as well.
  const unknown = await answer(table, d1, commit({ group_id: groupId(9) }));
  expect(unknown).toMatchObject({ type: "error", code: "not_found" });
  const malformed = await answer(table, d1, commit({ epoch: "4" }));
  expect(malformed).toMatchObject({ type: "error", code: "protocol" });

  // `acceptCommit` gives the record that it wrote.
  const record = await readGroup(groups, G1);
  const applied = await acceptCommit(groups, pool, record, [{ kind: "update", leaf: "d1", keyPackage: null }]);
  expect(applied).toEqual(success({ ...record, epoch: 5 }));
  expect(await readGroup(groups, G1)).toEqual({ ...record, epoch: 5 });
});
