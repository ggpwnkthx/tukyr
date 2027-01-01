import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openConfirmationLog, openEventLog, type EventLog, type GroupEvent } from "../src/groups/events.ts";
import { createGroup, markGroupBroken, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { publishHandler } from "../src/groups/messages.ts";
import { success } from "../src/result.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY } from "./fixtures/env.ts";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of the application message of the test. */
const MARKER = "bWVzc2FnZS1tYXJrZXItMQ";

/** The base64url text of a second application message, of device `d2`. */
const SECOND = Buffer.from("message-2", "utf8").toString("base64url");

/** The text of the commit of the test, which the gateway forwards without reading it. */
const COMMIT = "Y29tbWl0";

/** The base64url of 32 bytes: the identifier of the device group of the account `a1`. */
const G1 = Buffer.alloc(32, 1).toString("base64url");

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

async function readKeyPackage(records: RecordStore, account: string, id: string): Promise<KeyPackage> {
  const stored = await records.read("key-package", `${account}/${id}`);
  if (!stored.ok) throw new Error("The record of the key package of the test cannot be read.");
  const parsed: unknown = JSON.parse(stored.value);
  return parsed as KeyPackage;
}

/** Opens a record store of the data directory of the test. */
async function openStore(dataDir: string, dataKey: CryptoKey): Promise<RecordStore> {
  const opened = await openRecordStore(join(dataDir, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  return opened.value;
}

let dataDir: string;
let dataKey: CryptoKey;
let records: RecordStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let log: EventLog;
let table: FrameTable;
/** The session of device `d1` of the account `a1`, the creator of the group and its first member. */
let d1: RecordingSession;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tukyr-restart-"));
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = await openStore(dataDir, dataKey);
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  log = openEventLog(records);
  table = tableFor(groups, pool, records, log);

  d1 = openSession("a1", "d1");

  const created = await answer(
    table,
    d1,
    { type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: G1 },
  );
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test("GTW-17 GTW-18: a restart keeps the epoch and the members", async () => {
  // A commit adds a member, and one message follows it.
  const added = await pool.add(keyPackage("kp1", "a1", "d2"));
  if (!added.ok) throw new Error("The key package of the test cannot be stored.");
  const taken = await takeKeyPackage(pool, "a1", "kp1", "d1");
  if (!taken.ok) throw new Error("The key package of the test cannot be taken.");
  const accepted = await answer(table, d1, {
    type: "commit",
    group_id: G1,
    epoch: 0,
    sender: "d1",
    proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }],
    payload: COMMIT,
  });
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  const published = await answer(table, d1, { type: "publish", group_id: G1, epoch: 1, message: MARKER });
  expect(published).toMatchObject({ type: "published", group_id: G1, epoch: 1 });
  const confirmations = openConfirmationLog(records);
  expect(await confirmations.confirm(G1, "d1", 1)).toEqual(success(undefined));

  // A second store on the same directory reads the epoch 1 and 2 members.
  const second = await openStore(dataDir, dataKey);
  const secondGroups = openGroupStore(second);
  expect(await readGroup(secondGroups, G1)).toEqual({
    id: G1,
    kind: "device",
    accounts: ["a1"],
    service: null,
    epoch: 1,
    members: ["d1", "d2"],
    broken: false,
  });
  const found = await secondGroups.find("device/a1/");
  expect(found.ok && found.value.id).toBe(G1);

  // The pool of the second store holds no available key package: the commit used `kp1`.
  const secondPool = openKeyPackagePool(second);
  const available = await secondPool.available("a1");
  expect(available.ok && available.value).toEqual([]);
  expect(await readKeyPackage(second, "a1", "kp1")).toEqual({ ...keyPackage("kp1", "a1", "d2"), state: "used", taker: "d1" });
  const stored = await second.read("application-message", `${G1}/${String(published.message_id)}`);
  expect(stored.ok && stored.value).toBe(MARKER);

  // The event log keeps the numbers of the group: the events are 1 and 2, and the next event is 3.
  const secondLog = openEventLog(second);
  expect(await eventsOf(secondLog, G1)).toEqual([
    { groupId: G1, number: 1, kind: "commit", epoch: 1, sender: "d1", payload: COMMIT },
    { groupId: G1, number: 2, kind: "message", epoch: 1, sender: "d1", payload: MARKER },
  ]);
  expect(await secondLog.append(G1, "message", 1, "d2", SECOND)).toEqual(
    success({ groupId: G1, number: 3, kind: "message", epoch: 1, sender: "d2", payload: SECOND }),
  );
  expect((await eventsOf(log, G1)).map((event) => event.number)).toEqual([1, 2, 3]);

  // The confirmation of the first store is in the second store.
  const secondConfirmations = openConfirmationLog(second);
  expect(await secondConfirmations.ready(G1, "d1", 2)).toEqual(success(true));
  expect(await secondConfirmations.ready(G1, "d1", 3)).toEqual(success(false));
  expect(await secondConfirmations.ready(G1, "d2", 2)).toEqual(success(false));

  // The flag of a broken group is kept as well, and a group that is broken is not found.
  expect(await markGroupBroken(secondGroups, G1)).toMatchObject({ ok: true });
  const third = await openStore(dataDir, dataKey);
  const thirdGroups = openGroupStore(third);
  expect(await readGroup(thirdGroups, G1)).toMatchObject({ epoch: 1, members: ["d1", "d2"], broken: true });
  expect(await thirdGroups.find("device/a1/")).toMatchObject({ ok: false, reason: "not_found" });
});
