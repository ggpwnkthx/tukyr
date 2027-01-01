import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openEventLog, type EventLog, type GroupEvent } from "../src/groups/events.ts";
import { createGroup, markGroupBroken, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { publishHandler } from "../src/groups/messages.ts";
import { success } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY } from "./fixtures/env.ts";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of the application message of the tests, which is the base64url of the plain text `message-marker-1`. */
const MARKER = "bWVzc2FnZS1tYXJrZXItMQ";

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
