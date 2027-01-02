import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { checkCommit, commitHandler } from "../src/groups/commits.ts";
import { createGroup, isGroupMember, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { checkApplicationMessage, publishHandler } from "../src/groups/messages.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY } from "./fixtures/env.ts";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of an application message, which is the base64url of the plain text `message-marker-1`. */
const MARKER = "bWVzc2FnZS1tYXJrZXItMQ";

/** One rule of the publish policy of the tests. */
interface Rule {
  service: string;
  account: string;
  topics: string[];
}

/** The policy of the tests: the services `p1` and `p2` may each publish to the account `a1` on every topic. */
const POLICY: Rule[] = [
  { service: "p1", account: "a1", topics: ["*"] },
  { service: "p2", account: "a1", topics: ["*"] },
];

/** The base64url of 32 bytes: the identifier of a group. */
function groupId(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

/** The group `G1` of the tests. */
const G1 = groupId(1);
/** The group `G2` of the tests. */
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

/** The table of frames whose `create_group`, `commit` and `publish` handlers bind the store, the policy, the pool and the records. */
function tableFor(groups: GroupStore, pool: KeyPackagePool, records: RecordStore, policy: PublishPolicy): FrameTable {
  const table = createFrameTable();
  table.set("create_group", (session: Session, frame: object) => createGroup(groups, policy, session, frame));
  table.set("commit", commitHandler(groups, pool));
  table.set("publish", publishHandler(groups, records, MAX_CHARS));
  return table;
}

/** A `create_group` frame. */
function createGroupFrame(fields: Record<string, unknown>): object {
  return { type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: G1, ...fields };
}

/** A `commit` frame of the group `group` at the epoch `epoch`, whose sender is `sender` and which has no proposal. */
function commit(group: string, epoch: number, sender: string, fields: Record<string, unknown> = {}): object {
  return { type: "commit", group_id: group, epoch, sender, proposals: [], payload: "Y29tbWl0", ...fields };
}

/** A `publish` frame of the group `group` at the epoch `epoch`, whose message is the marker text. */
function publish(group: string, epoch: number, fields: Record<string, unknown> = {}): object {
  return { type: "publish", group_id: group, epoch, message: MARKER, ...fields };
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

/** The identifiers of the records of the application messages. */
async function messageIds(records: RecordStore): Promise<string[]> {
  const listed = await records.list("application-message");
  if (!listed.ok) throw new Error("The records of the test cannot be listed.");
  return listed.value;
}

/** The records of the groups, of the key packages and of the messages, to show that a refused frame changes none of them. */
async function snapshot(records: RecordStore): Promise<string[]> {
  const all: string[] = [];
  for (const kind of ["group", "key-package", "application-message"]) {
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

let directory: string;
let records: RecordStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let table: FrameTable;
/** The session of device `d1` of the account `a1`. */
let owner: RecordingSession;
/**
 * The session of the account `a2` whose member is the device identifier `d1`:
 * `a2` holds the identifier after the device left `a1`.
 */
let other: RecordingSession;
/** The session of the service `p1`, whose member is `service:p1`. */
let service: RecordingSession;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "tukyr-member-account-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(directory, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  table = tableFor(groups, pool, records, policyOf(POLICY));

  owner = openSession("a1", "d1");
  other = openSession("a2", "d1");
  service = openSession("p1", "service:p1");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test("GRP-24: a device identifier of another account is no member", async () => {
  // The device group of `a1`, whose only member is `d1`.
  const created = await answer(table, owner, createGroupFrame({}));
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
  const record = await readGroup(groups, G1);
  expect(record).toEqual({
    id: G1,
    kind: "device",
    accounts: ["a1"],
    service: null,
    epoch: 0,
    members: ["d1"],
    broken: false,
  });

  // The group still lists `d1`, and the session of `a2` carries the member `d1`: the account decides.
  expect(isGroupMember(record, owner)).toBe(true);
  expect(isGroupMember(record, other)).toBe(false);

  const before = await snapshot(records);

  // A commit of the session of `a2`, whose sender is the leaf `d1` that the group lists, is refused.
  expect(await checkCommit(groups, pool, other, commit(G1, 0, "d1"))).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The member of the session is not a member of the group.",
  });
  expect(await answer(table, other, commit(G1, 0, "d1"))).toEqual({
    type: "commit_result",
    group_id: G1,
    epoch: 0,
    code: "forbidden",
  });

  // An application message of the session of `a2` is refused the same way, and no message is stored.
  expect(await checkApplicationMessage(groups, other, publish(G1, 0), MAX_CHARS)).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The sender is not a member of the group.",
  });
  expect(await answer(table, other, publish(G1, 0))).toEqual({
    type: "error",
    code: "forbidden",
    message: "The sender is not a member of the group.",
  });
  expect(await messageIds(records)).toEqual([]);

  // The refused frames changed no record, and the session stays open.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G1)).toEqual(record);
  expect(other.state).toBe("open");
  expect(other.codes).toEqual([]);

  // The session of `d1` of the account `a1` passes both checks: its commit is accepted and its message is stored.
  expect(await checkCommit(groups, pool, owner, commit(G1, 0, "d1"))).toEqual({ kind: "success", ok: true, value: [] });
  expect(await checkApplicationMessage(groups, owner, publish(G1, 0), MAX_CHARS)).toEqual({
    kind: "success",
    ok: true,
    value: record,
  });
  expect(await answer(table, owner, commit(G1, 0, "d1"))).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  expect(await answer(table, owner, publish(G1, 1))).toMatchObject({ type: "published", group_id: G1, epoch: 1 });
  expect(await messageIds(records)).toHaveLength(1);
  expect(await readGroup(groups, G1)).toEqual({ ...record, epoch: 1 });
});

test("GRP-24: a service is a member only of its own service group", async () => {
  // The service group of the service `p1` for the account `a1`, created by `d1`.
  const created = await answer(
    table,
    owner,
    createGroupFrame({ kind: "service", accounts: ["a1"], service: "p1", group_id: G1 }),
  );
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });

  // A commit of `d1` adds the service itself under the leaf `service:p1`.
  await publishKeyPackage(pool, "kp-p1", "p1", "notifier-1");
  await take(pool, "p1", "kp-p1", "d1");
  const added = await answer(
    table,
    owner,
    commit(G1, 0, "d1", { proposals: [{ kind: "add", leaf: "service:p1", key_package: "kp-p1" }] }),
  );
  expect(added).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  const own = await readGroup(groups, G1);
  expect(own).toEqual({
    id: G1,
    kind: "service",
    accounts: ["a1"],
    service: "p1",
    epoch: 1,
    members: ["d1", "service:p1"],
    broken: false,
  });
  expect(isGroupMember(own, service)).toBe(true);

  // The service group of the service `p2` for the same account. The gateway adds no leaf of another service to it, so
  // the record is saved with the leaf `service:p1` to show that the leaf alone makes no member.
  const otherCreated = await answer(
    table,
    owner,
    createGroupFrame({ kind: "service", accounts: ["a1"], service: "p2", group_id: G2 }),
  );
  expect(otherCreated).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  const foreign = await readGroup(groups, G2);
  expect(foreign.members).toEqual(["d1"]);
  const saved = await groups.save({ ...foreign, members: ["d1", "service:p1"] });
  expect(saved.ok).toBe(true);
  const listed = await readGroup(groups, G2);
  expect(listed.members).toEqual(["d1", "service:p1"]);
  expect(isGroupMember(listed, service)).toBe(false);

  const before = await snapshot(records);

  // In the group of `p2`, the session of the service `p1` is refused for a commit and for an application message.
  expect(await checkCommit(groups, pool, service, commit(G2, 0, "service:p1"))).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The member of the session is not a member of the group.",
  });
  expect(await answer(table, service, commit(G2, 0, "service:p1"))).toEqual({
    type: "commit_result",
    group_id: G2,
    epoch: 0,
    code: "forbidden",
  });
  expect(await checkApplicationMessage(groups, service, publish(G2, 0), MAX_CHARS)).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The sender is not a member of the group.",
  });
  expect(await answer(table, service, publish(G2, 0))).toEqual({
    type: "error",
    code: "forbidden",
    message: "The sender is not a member of the group.",
  });
  expect(await messageIds(records)).toEqual([]);

  // The refused frames changed no record, and the session stays open.
  expect(await snapshot(records)).toEqual(before);
  expect(await readGroup(groups, G2)).toEqual(listed);
  expect(service.state).toBe("open");
  expect(service.codes).toEqual([]);

  // In the group of its own service, the session of `p1` passes both checks.
  expect(await checkCommit(groups, pool, service, commit(G1, 1, "service:p1"))).toEqual({
    kind: "success",
    ok: true,
    value: [],
  });
  expect(await checkApplicationMessage(groups, service, publish(G1, 1), MAX_CHARS)).toEqual({
    kind: "success",
    ok: true,
    value: own,
  });
  expect(await answer(table, service, commit(G1, 1, "service:p1"))).toEqual({
    type: "commit_result",
    group_id: G1,
    epoch: 2,
  });
  expect(await answer(table, service, publish(G1, 2))).toMatchObject({ type: "published", group_id: G1, epoch: 2 });
  expect(await messageIds(records)).toHaveLength(1);
  expect(await readGroup(groups, G1)).toEqual({ ...own, epoch: 2 });
});
