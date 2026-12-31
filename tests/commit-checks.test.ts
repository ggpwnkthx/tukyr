import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { checkCommit, type CommitProposal } from "../src/groups/commits.ts";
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

/** The publish policy of the configuration for a list of rules. */
function policyOf(rules: Rule[]): PublishPolicy {
  const environment = createTestEnv({ PUBLISH_POLICY: JSON.stringify(rules) });
  const loaded = loadConfig(environment.env);
  environment.cleanup();
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  return loaded.value.publishPolicy;
}

/**
 * The `commit` handler of the table: it binds the store of the groups and
 * the pool of the key packages.
 *
 * A commit for a known group gets a `commit_result` frame: the code of the
 * check that failed, or no code when every check passed. This card accepts
 * no commit, so the frame of a valid commit carries the epoch of the group
 * and the record stays as it was. A commit for an unknown group and a
 * malformed frame give a failure, which the table turns into an `error`
 * frame.
 */
async function commitFrame(
  groups: GroupStore,
  pool: KeyPackagePool,
  session: Session,
  frame: object,
): Promise<Outcome<object>> {
  const fields: Record<string, unknown> = isRecord(frame) ? frame : {};
  const known = await groups.read(typeof fields.group_id === "string" ? fields.group_id : "");
  if (!known.ok) return known;

  const checked = await checkCommit(groups, pool, session, frame);
  if (checked.kind === "unknown") return checked;
  const result = { type: "commit_result", group_id: known.value.id, epoch: known.value.epoch };
  if (checked.ok) return success(result);
  // A malformed frame gets an `error` frame, whatever its group is.
  if (checked.reason === "protocol") return checked;
  return success({ ...result, code: checked.reason });
}

/** The table of frames whose `create_group` and `commit` handlers bind the store, the policy and the pool. */
function tableFor(groups: GroupStore, pool: KeyPackagePool, policy: PublishPolicy): FrameTable {
  const table = createFrameTable();
  table.set("create_group", (session: Session, frame: object) => createGroup(groups, policy, session, frame));
  table.set("commit", (session: Session, frame: object) => commitFrame(groups, pool, session, frame));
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

/** The proposals of a commit that passed every check. */
async function proposalsOf(
  groups: GroupStore,
  pool: KeyPackagePool,
  session: Session,
  frame: object,
): Promise<CommitProposal[]> {
  const checked = await checkCommit(groups, pool, session, frame);
  if (!checked.ok) throw new Error(`The commit of the test is not valid: ${checked.kind}`);
  return checked.value;
}

/** The records of the groups and of the key packages, to show that a rejected commit changes none of them. */
async function snapshot(records: RecordStore): Promise<string[]> {
  const all: string[] = [];
  for (const kind of ["group", "key-package"]) {
    const ids = await records.list(kind);
    if (!ids.ok) throw new Error("The records of the test cannot be listed.");
    for (const id of ids.value) {
      const record = await records.read(kind, id);
      if (!record.ok) throw new Error("The records of the test cannot be read.");
      all.push(`${kind}/${id}=${record.value}`);
    }
  }
  return all.sort();
}

async function readGroup(groups: GroupStore, id: string): Promise<GroupRecord> {
  const record = await groups.read(id);
  if (!record.ok) throw new Error("The group of the test cannot be read.");
  return record.value;
}

/** Replaces a part of the record of the group `G1`, as an accepted commit of M2-S1-T05 would. */
async function setGroup(groups: GroupStore, changes: Partial<GroupRecord>): Promise<void> {
  const record = await readGroup(groups, G1);
  const saved = await groups.save({ ...record, ...changes });
  if (!saved.ok) throw new Error("The group of the test cannot be saved.");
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

/** The identifiers of the key packages that a device has taken. */
async function takenIds(pool: KeyPackagePool, account: string, deviceId: string): Promise<string[]> {
  const listed = await pool.taken(account, deviceId);
  if (!listed.ok) throw new Error("The taken list of the test cannot be read.");
  return listed.value.map((item) => item.id);
}

async function readKeyPackage(records: RecordStore, account: string, id: string): Promise<KeyPackage> {
  const stored = await records.read("key-package", `${account}/${id}`);
  if (!stored.ok) throw new Error("The key package of the test cannot be read.");
  const parsed: unknown = JSON.parse(stored.value);
  return parsed as KeyPackage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

let directory: string;
let records: RecordStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let table: FrameTable;
/** The session of device `d1` of the account `a1`, the creator of the group `G1`. */
let d1: RecordingSession;
/** The session of device `d2` of the account `a1`. */
let d2: RecordingSession;
/** The session of device `d3` of the account `a1`. */
let d3: RecordingSession;
/** The session of device `d4` of the account `a2`. */
let d4: RecordingSession;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "tukyr-commit-checks-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(directory, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  table = tableFor(groups, pool, policyOf(POLICY));

  d1 = openSession("a1", "d1");
  d2 = openSession("a1", "d2");
  d3 = openSession("a1", "d3");
  d4 = openSession("a2", "d4");

  const created = await answer(table, d1, createGroupFrame({}));
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test("GRP-6: an add proposal is checked against the actual taken list", async () => {
  await publish(pool, "kp1", "a1", "d2");
  await publish(pool, "kp2", "a1", "d2");
  const taken = await take(pool, "a1", "kp1", "d1");
  expect(taken).toMatchObject({ id: "kp1", account: "a1", deviceId: "d2", state: "taken", taker: "d1" });
  expect(await takenIds(pool, "a1", "d1")).toEqual(["kp1"]);

  const before = await snapshot(records);

  // The key package `kp2` is in the pool, but the taken list of `d1` does not hold it.
  const refused = await answer(table, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp2" }] }));
  expect(refused).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
  expect(await checkCommit(groups, pool, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp2" }] }))).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The key package is not in the taken list of the committer.",
  });

  // A key package that the pool does not hold at all, and a key package that names an account whose list is empty, are refused the same way.
  for (const proposal of [
    { kind: "add", leaf: "d2", key_package: "kp9" },
    { kind: "add", leaf: "d2", key_package: "kp1", account: "a2" },
  ]) {
    const other = await answer(table, d1, commit({ proposals: [proposal] }));
    expect(other).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
  }

  // The key package of the taken list passes the check, and the proposals keep the order of the frame.
  const proposals = await proposalsOf(
    groups,
    pool,
    d1,
    commit({
      proposals: [
        { kind: "update", leaf: "d1", key_package: null },
        { kind: "add", leaf: "d2", key_package: "kp1" },
        { kind: "remove", leaf: "d1", key_package: null },
      ],
    }),
  );
  expect(proposals).toEqual([
    { kind: "update", leaf: "d1", keyPackage: null },
    { kind: "add", leaf: "d2", keyPackage: "kp1" },
    { kind: "remove", leaf: "d1", keyPackage: null },
  ]);

  // This card writes nothing: the group is at its epoch with its only member, `kp1` is taken by `d1` and `kp2` is available.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G1)).toEqual({
    id: G1,
    kind: "device",
    accounts: ["a1"],
    service: null,
    epoch: 0,
    members: ["d1"],
    broken: false,
  });
  expect(await readKeyPackage(records, "a1", "kp1")).toMatchObject({ state: "taken", taker: "d1" });
  expect(await readKeyPackage(records, "a1", "kp2")).toMatchObject({ state: "available", taker: null });
});

test("GRP-6: the check reads the list at the time of the commit", async () => {
  await publish(pool, "kp1", "a1", "d2");
  await publish(pool, "kp2", "a1", "d2");

  // `d1` takes `kp1`, and a commit that adds it passes the check while the list of `d1` holds it.
  await take(pool, "a1", "kp1", "d1");
  const frame = commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] });
  expect(await proposalsOf(groups, pool, d1, frame)).toEqual([{ kind: "add", leaf: "d2", keyPackage: "kp1" }]);

  // Device `d2` takes `kp2`: the list of `d1` is read again at the next commit, and it does not hold `kp2`.
  const taken = await take(pool, "a1", "kp2", "d2");
  expect(taken).toMatchObject({ id: "kp2", state: "taken", taker: "d2" });
  expect(await takenIds(pool, "a1", "d1")).toEqual(["kp1"]);
  expect(await takenIds(pool, "a1", "d2")).toEqual(["kp2"]);

  const before = await snapshot(records);
  const refused = await answer(table, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp2" }] }));
  expect(refused).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });

  // A pool that was opened over the same records keeps no copy of an earlier list: it gives the same answers.
  const reopened = openKeyPackagePool(records);
  expect(await proposalsOf(groups, reopened, d1, frame)).toEqual([{ kind: "add", leaf: "d2", keyPackage: "kp1" }]);
  expect(await checkCommit(groups, reopened, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp2" }] }))).toMatchObject({
    ok: false,
    reason: "forbidden",
    message: "The key package is not in the taken list of the committer.",
  });

  // The rejected commit changed no key package and no record of the group.
  expect(await snapshot(records)).toEqual(before);
  expect(await readKeyPackage(records, "a1", "kp2")).toMatchObject({ state: "taken", taker: "d2" });
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 0, members: ["d1"] });
});

test("GRP-6: an add proposal names the device of its key package", async () => {
  await publish(pool, "kp1", "a1", "d2");
  const taken = await take(pool, "a1", "kp1", "d1");
  expect(taken).toMatchObject({ id: "kp1", account: "a1", deviceId: "d2", state: "taken", taker: "d1" });
  const before = await snapshot(records);

  const refusal = {
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The leaf of the add proposal is not the device of the key package.",
  } as const;

  // The key package of device `d2` cannot enter the group under the leaf of another member.
  for (const leaf of ["d1", "d3", "leaf-9", "service:p1"]) {
    const frame = commit({ proposals: [{ kind: "add", leaf, key_package: "kp1" }] });
    expect(await answer(table, d1, frame)).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
    expect(await checkCommit(groups, pool, d1, frame)).toEqual(refusal);
  }

  // The leaf of the device of the key package passes.
  expect(
    await proposalsOf(groups, pool, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] })),
  ).toEqual([{ kind: "add", leaf: "d2", keyPackage: "kp1" }]);

  // The refused commits changed no record of the group and no key package.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 0, members: ["d1"] });
  expect(await readKeyPackage(records, "a1", "kp1")).toMatchObject({ state: "taken", taker: "d1" });

  // A service group permits the key package of its service under the leaf of the service, and only under that leaf.
  const serviceTable = tableFor(groups, pool, policyOf([{ service: "p1", account: "a1", topics: ["*"] }]));
  const created = await answer(
    serviceTable,
    d1,
    createGroupFrame({ kind: "service", accounts: ["a1"], service: "p1", group_id: G2 }),
  );
  expect(created).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  await publish(pool, "kp-p1", "p1", "notifier-1");
  await take(pool, "p1", "kp-p1", "d1");
  const serviceBefore = await snapshot(records);

  const serviceCommit = (proposal: Record<string, unknown>): object => ({
    ...commit({ proposals: [proposal] }),
    group_id: G2,
  });

  // The leaf of a device is refused for the key package of the service.
  for (const proposal of [
    { kind: "add", leaf: "notifier-1", key_package: "kp-p1" },
    { kind: "add", leaf: "notifier-1", key_package: "kp-p1", account: "p1" },
    { kind: "add", leaf: "d1", key_package: "kp-p1" },
  ]) {
    expect(await answer(serviceTable, d1, serviceCommit(proposal))).toEqual({
      type: "commit_result",
      group_id: G2,
      epoch: 0,
      code: "forbidden",
    });
    expect(await checkCommit(groups, pool, d1, serviceCommit(proposal))).toEqual(refusal);
  }

  // The leaf of the service passes, whether the proposal names the account of the key package or not.
  for (const proposal of [
    { kind: "add", leaf: "service:p1", key_package: "kp-p1" },
    { kind: "add", leaf: "service:p1", key_package: "kp-p1", account: "p1" },
  ]) {
    expect(await proposalsOf(groups, pool, d1, serviceCommit(proposal))).toEqual([
      { kind: "add", leaf: "service:p1", keyPackage: "kp-p1" },
    ]);
  }

  // The key package of a device of the account cannot enter the service group under the leaf of the service.
  const device = serviceCommit({ kind: "add", leaf: "service:p1", key_package: "kp1" });
  expect(await answer(serviceTable, d1, device)).toEqual({ type: "commit_result", group_id: G2, epoch: 0, code: "forbidden" });
  expect(await checkCommit(groups, pool, d1, device)).toEqual(refusal);

  // The refused commits changed no record of the group and no key package.
  expect(await snapshot(records)).toEqual(serviceBefore);
  expect(await readGroup(groups, G2)).toMatchObject({ epoch: 0, members: ["d1"] });

  // The device group of `a1` does not permit the key package of the service at all.
  const inDevice = commit({ proposals: [{ kind: "add", leaf: "service:p1", key_package: "kp-p1", account: "p1" }] });
  expect(await answer(table, d1, inDevice)).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
  expect(await checkCommit(groups, pool, d1, inDevice)).toMatchObject({
    reason: "forbidden",
    message: "The kind of the group does not permit this member.",
  });
});

test("GRP-17: a commit of another epoch gets conflict", async () => {
  // The group is at the epoch 1, as an accepted commit of M2-S1-T05 leaves it.
  await setGroup(groups, { epoch: 1 });

  // The frame arrives as the text of a session, and the gateway reads its type and its fields.
  const text = JSON.stringify(commit({ epoch: 0 }));
  const parsed = readFrame(d1, text, limits);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error("The frame of the test is not valid.");
  const frame = { type: parsed.value.type, ...parsed.value.fields };

  const before = await snapshot(records);
  const refused = await answer(table, d1, frame);
  expect(refused).toEqual({ type: "commit_result", group_id: G1, epoch: 1, code: "conflict" });
  expect(Object.keys(refused).sort()).toEqual(["code", "epoch", "group_id", "type"]);
  expect(await checkCommit(groups, pool, d1, frame)).toEqual({
    kind: "failure",
    ok: false,
    reason: "conflict",
    message: "The epoch of the commit is not the epoch of the group.",
  });

  // An epoch after the epoch of the group is refused the same way, and the epoch of the group passes.
  expect(await answer(table, d1, commit({ epoch: 2 }))).toEqual({ type: "commit_result", group_id: G1, epoch: 1, code: "conflict" });
  expect(await proposalsOf(groups, pool, d1, commit({ epoch: 1 }))).toEqual([]);

  // The epoch of the group stays, and no record changed.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 1, members: ["d1"] });

  // A commit for a group that does not exist is not a `commit_result` frame: it is an `error` frame.
  const unknown = await answer(table, d1, commit({ group_id: UNKNOWN }));
  expect(unknown).toMatchObject({ type: "error", code: "not_found" });
});

test("GRP-18: a commit of another sender gets forbidden", async () => {
  // The group holds `d1` and `d3`, as a commit that added `d3` leaves it.
  await setGroup(groups, { members: ["d1", "d3"] });
  const before = await snapshot(records);

  // The sender is the leaf of another member of the group.
  const refused = await answer(table, d1, commit({ sender: "d3" }));
  expect(refused).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
  expect(await checkCommit(groups, pool, d1, commit({ sender: "d3" }))).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The sender of the commit is not the member of the session.",
  });

  // A session whose member is not a member of the group cannot commit for it, whatever its sender is.
  for (const [session, sender] of [
    [d2, "d2"],
    [d4, "d4"],
    [d2, "d1"],
  ] as const) {
    const outside = await answer(table, session, commit({ sender }));
    expect(outside).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
  }

  // The leaf of the member of the session passes the check.
  expect(await proposalsOf(groups, pool, d3, commit({ sender: "d3" }))).toEqual([]);

  // The members and the epoch of the group stay.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 0, members: ["d1", "d3"] });
});

test("GRP-19: an add proposal that the kind does not permit is rejected", async () => {
  // `d1` of the account `a1` has taken the key package of device `d4` of the account `a2`.
  await publish(pool, "kp2", "a2", "d4");
  const taken = await take(pool, "a2", "kp2", "d1");
  expect(taken).toMatchObject({ id: "kp2", account: "a2", deviceId: "d4", state: "taken", taker: "d1" });
  expect(await takenIds(pool, "a2", "d1")).toEqual(["kp2"]);

  const before = await snapshot(records);

  // The device group of `a1` permits the client devices of `a1` only.
  const frame = commit({ proposals: [{ kind: "add", leaf: "d4", key_package: "kp2", account: "a2" }] });
  const refused = await answer(table, d1, frame);
  expect(refused).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
  expect(await checkCommit(groups, pool, d1, frame)).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The kind of the group does not permit this member.",
  });

  // A proposal that does not name its account is checked against the lists of the accounts of the group, which hold no key package of `a2`.
  const unnamed = commit({ proposals: [{ kind: "add", leaf: "d4", key_package: "kp2" }] });
  expect(await answer(table, d1, unnamed)).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "forbidden" });
  expect(await checkCommit(groups, pool, d1, unnamed)).toMatchObject({
    reason: "forbidden",
    message: "The key package is not in the taken list of the committer.",
  });

  // The rejected commit changed no record of the group and no key package.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 0, members: ["d1"] });
  expect(await readKeyPackage(records, "a2", "kp2")).toMatchObject({ state: "taken", taker: "d1" });

  // The conversation group of `a1` and `a2` permits the device of `a2`.
  const created = await answer(
    table,
    d1,
    createGroupFrame({ kind: "conversation", accounts: ["a1", "a2"], group_id: G2 }),
  );
  expect(created).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  expect(await proposalsOf(groups, pool, d1, { ...frame, group_id: G2 })).toEqual([
    { kind: "add", leaf: "d4", keyPackage: "kp2" },
  ]);
});

test("GRP-20: a remove proposal of a leaf outside the group is rejected", async () => {
  // The group holds `d1` and `d3`, as a commit that added `d3` leaves it.
  await setGroup(groups, { members: ["d1", "d3"] });
  const before = await snapshot(records);

  const frame = commit({ proposals: [{ kind: "remove", leaf: "leaf-9", key_package: null }] });
  const refused = await answer(table, d1, frame);
  expect(refused).toEqual({ type: "commit_result", group_id: G1, epoch: 0, code: "bad_request" });
  expect(await checkCommit(groups, pool, d1, frame)).toEqual({
    kind: "failure",
    ok: false,
    reason: "bad_request",
    message: "The leaf is not a member of the group.",
  });

  // The leaf of a member passes the check, and the proposals keep the order of the frame.
  expect(
    await proposalsOf(
      groups,
      pool,
      d1,
      commit({
        proposals: [
          { kind: "remove", leaf: "d3", key_package: null },
          { kind: "remove", leaf: "d1", key_package: null },
        ],
      }),
    ),
  ).toEqual([
    { kind: "remove", leaf: "d3", keyPackage: null },
    { kind: "remove", leaf: "d1", keyPackage: null },
  ]);

  // The rejected commit changed no record: the group still holds its two members at its epoch.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 0, members: ["d1", "d3"] });

  // A frame that is not a `commit` frame is malformed, and it gets an `error` frame.
  for (const fields of [
    { proposals: "none" },
    { proposals: [{ kind: "remove", leaf: "d3" }] },
    { proposals: [{ kind: "remove", leaf: "d3", key_package: "kp1" }] },
    { proposals: [{ kind: "add", leaf: "d2", key_package: null }] },
    { proposals: [{ kind: "replace", leaf: "d3", key_package: null }] },
    { proposals: [{ kind: "remove", leaf: "", key_package: null }] },
    { epoch: "0" },
    { epoch: -1 },
    { sender: 5 },
    { payload: undefined },
  ]) {
    const malformed = await answer(table, d1, commit(fields));
    expect(malformed).toMatchObject({ type: "error", code: "protocol" });
  }
  // A frame whose `group_id` is not a text names no group: it gets an `error` frame as well.
  expect(await answer(table, d1, commit({ group_id: 1 }))).toMatchObject({ type: "error", code: "not_found" });
  expect(await snapshot(records)).toEqual(before);
});
