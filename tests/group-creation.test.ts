import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { createGroup, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { createRouter } from "../src/http/router.ts";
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

const ORIGIN = "https://gateway.test";

/** One rule of the publish policy of the tests. */
interface Rule {
  service: string;
  account: string;
  topics: string[];
}

/** The policy of the tests: the service `p1` may publish to the account `a1` on the topic `alerts`. */
const POLICY: Rule[] = [{ service: "p1", account: "a1", topics: ["alerts"] }];

/** The base64url of 32 bytes: the identifier of a group. */
function groupId(byte: number, bytes = 32): string {
  return Buffer.alloc(bytes, byte).toString("base64url");
}

const G1 = groupId(1);
const G2 = groupId(2);
const G3 = groupId(3);
const G4 = groupId(4);
const G5 = groupId(5);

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

/** The session of the service itself, which the handshake binds to the member `service:<account>`. */
function serviceSession(service: string): RecordingSession {
  return openSession(service, `service:${service}`);
}

/** The publish policy of the configuration for a list of rules. */
function policyOf(rules: Rule[]): PublishPolicy {
  const environment = createTestEnv({ PUBLISH_POLICY: JSON.stringify(rules) });
  const loaded = loadConfig(environment.env);
  environment.cleanup();
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  return loaded.value.publishPolicy;
}

/** The table of frames whose `create_group` handler binds the store and the policy. */
function tableFor(groups: GroupStore, policy: PublishPolicy): FrameTable {
  const table = createFrameTable();
  table.set("create_group", (session: Session, frame: object) => createGroup(groups, policy, session, frame));
  return table;
}

/** A `create_group` frame. */
function createGroupFrame(fields: Record<string, unknown>): object {
  return { type: "create_group", kind: "device", accounts: ["a1"], service: null, group_id: G1, ...fields };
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

/** The code of an `error` frame. */
function errorCode(frame: Record<string, unknown>): unknown {
  expect(frame.type).toBe("error");
  return frame.code;
}

async function groupIds(records: RecordStore): Promise<string[]> {
  const ids = await records.list("group");
  if (!ids.ok) throw new Error("The groups of the test cannot be listed.");
  return ids.value;
}

async function readGroup(groups: GroupStore, id: string): Promise<GroupRecord> {
  const record = await groups.read(id);
  if (!record.ok) throw new Error("The group of the test cannot be read.");
  return record.value;
}

let directory: string;
let records: RecordStore;
let groups: GroupStore;
let policy: PublishPolicy;
let table: FrameTable;
let d1: RecordingSession;
let d2: RecordingSession;
let d3: RecordingSession;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "tukyr-group-creation-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(directory, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  groups = openGroupStore(records);
  policy = policyOf(POLICY);
  table = tableFor(groups, policy);

  d1 = openSession("a1", "d1");
  d2 = openSession("a2", "d2");
  d3 = openSession("a1", "d3");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test("GRP-11 GRP-12: a group is created from a frame of a session", async () => {
  // The frame arrives as the text of a session, and the gateway reads its type and its fields.
  const text = JSON.stringify(createGroupFrame({ member: "d9", account: "a2" }));
  const parsed = readFrame(d1, text, limits);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error("The frame of the test is not valid.");
  const frame = { type: parsed.value.type, ...parsed.value.fields };

  const created = await answer(table, d1, frame);
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
  expect(d1.sent).toEqual([{ type: "group_created", group_id: G1, epoch: 0 }]);
  expect(d1.codes).toEqual([]);

  // The record holds the creator of the session as its only member at the epoch 0, and no field of the frame names it.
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
  expect(record.members).toHaveLength(1);

  // The group is one record of the store, and the store finds it by its key.
  const stored = await records.read("group", G1);
  expect(stored.ok).toBe(true);
  if (!stored.ok) throw new Error("The record of the group cannot be read.");
  expect(JSON.parse(stored.value)).toEqual(record);
  const found = await groups.find("device/a1/");
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error("The group cannot be found.");
  expect(found.value.id).toBe(G1);
  expect(await groups.find("device/a2/")).toMatchObject({ ok: false, reason: "not_found" });
});

test("GRP-11: a group is created only from a frame of a session", async () => {
  const router = createRouter();
  const response = await router.handle(
    new Request(`${ORIGIN}/v1/groups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(createGroupFrame({})),
    }),
  );
  expect(response.status).toBe(404);
  expect(await groupIds(records)).toEqual([]);

  // The frame of a session is the only way: a table without the type `create_group` creates no group.
  const empty = createFrameTable();
  const outcome = await empty.handle(d1, createGroupFrame({}));
  expect(outcome).toMatchObject({ ok: false, reason: "bad_request" });
  expect(await groupIds(records)).toEqual([]);
});

test("GRP-13: an unknown kind gets bad_request", async () => {
  const refused = await answer(table, d1, createGroupFrame({ kind: "room" }));
  expect(errorCode(refused)).toBe("bad_request");
  expect(await groupIds(records)).toEqual([]);

  for (const kind of ["Device", "device ", "device\n", "", 5, null, ["device"], undefined]) {
    const other = await answer(table, d1, createGroupFrame({ kind }));
    expect(errorCode(other)).toBe("bad_request");
  }
  expect(await groupIds(records)).toEqual([]);
  expect(d1.codes).toEqual([]);
});

test("GRP-14: a creator that the kind does not permit gets forbidden", async () => {
  // The policy has a rule for the service `p1` and the account `a1` only: a service group of `a2` is not permitted.
  const fromAccount = await answer(
    table,
    d2,
    createGroupFrame({ kind: "service", accounts: ["a2"], service: "p1", group_id: G1 }),
  );
  expect(errorCode(fromAccount)).toBe("forbidden");

  // The service itself has no rule for the account `a2` either.
  const fromService = await answer(
    table,
    serviceSession("p1"),
    createGroupFrame({ kind: "service", accounts: ["a2"], service: "p1", group_id: G1 }),
  );
  expect(errorCode(fromService)).toBe("forbidden");

  // A device group of another account, a conversation without the account of the creator and a device group of a service.
  expect(errorCode(await answer(table, d1, createGroupFrame({ accounts: ["a2"], group_id: G1 })))).toBe("forbidden");
  expect(errorCode(await answer(table, d2, createGroupFrame({ kind: "conversation", accounts: ["a1", "a3"], group_id: G1 })))).toBe(
    "forbidden",
  );
  expect(errorCode(await answer(table, serviceSession("p1"), createGroupFrame({ accounts: ["p1"], group_id: G1 })))).toBe(
    "forbidden",
  );
  expect(await groupIds(records)).toEqual([]);

  // A service group whose service the policy does not name is not permitted either.
  const otherService = await answer(
    table,
    d1,
    createGroupFrame({ kind: "service", accounts: ["a1"], service: "p2", group_id: G1 }),
  );
  expect(errorCode(otherService)).toBe("forbidden");

  // A rule for the service and the account on every topic permits the service group of the account and of the service.
  const permitting = tableFor(groups, policyOf([{ service: "p1", account: "a1", topics: ["*"] }]));
  const byDevice = await answer(
    permitting,
    d1,
    createGroupFrame({ kind: "service", accounts: ["a1"], service: "p1", group_id: G1 }),
  );
  expect(byDevice).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
  expect((await readGroup(groups, G1)).members).toEqual(["d1"]);

  const byService = await answer(
    tableFor(groups, policyOf([{ service: "p1", account: "a2", topics: ["*"] }])),
    serviceSession("p1"),
    createGroupFrame({ kind: "service", accounts: ["a2"], service: "p1", group_id: G2 }),
  );
  expect(byService).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  expect((await readGroup(groups, G2)).members).toEqual(["service:p1"]);
  expect((await readGroup(groups, G2)).service).toBe("p1");
});

test("GRP-15: a second unbroken group of the same key gets conflict", async () => {
  const first = await answer(table, d1, createGroupFrame({ group_id: G1 }));
  expect(first).toEqual({ type: "group_created", group_id: G1, epoch: 0 });

  // A second group of the same kind and accounts is refused, from the same session and from another device of the account.
  const second = await answer(table, d1, createGroupFrame({ group_id: G2 }));
  expect(errorCode(second)).toBe("conflict");
  const fromOther = await answer(table, d3, createGroupFrame({ group_id: G2 }));
  expect(errorCode(fromOther)).toBe("conflict");
  expect(await groupIds(records)).toEqual([G1]);
  expect(await groups.read(G2)).toMatchObject({ ok: false, reason: "not_found" });

  // A group of another key is not in conflict, and the order of the accounts of a conversation is not a part of its key.
  const conversation = await answer(
    table,
    d1,
    createGroupFrame({ kind: "conversation", accounts: ["a2", "a1"], group_id: G2 }),
  );
  expect(conversation).toEqual({ type: "group_created", group_id: G2, epoch: 0 });
  expect((await readGroup(groups, G2)).accounts).toEqual(["a1", "a2"]);
  const again = await answer(
    table,
    d2,
    createGroupFrame({ kind: "conversation", accounts: ["a1", "a2"], group_id: G3 }),
  );
  expect(errorCode(again)).toBe("conflict");
  expect(await groupIds(records)).toEqual([G1, G2]);

  // Two frames that arrive at the same moment create one group of the key, and not two.
  const serviceTable = tableFor(groups, policyOf([{ service: "p1", account: "a1", topics: ["*"] }]));
  const outcomes = await Promise.all(
    [G3, G4].map((group_id) =>
      answer(serviceTable, d1, createGroupFrame({ kind: "service", accounts: ["a1"], service: "p1", group_id })),
    ),
  );
  expect(outcomes.filter((frame) => frame.type === "group_created")).toHaveLength(1);
  expect(outcomes.filter((frame) => frame.type === "error" && frame.code === "conflict")).toHaveLength(1);
  expect(await groupIds(records)).toHaveLength(3);

  // A group that is broken is no longer a group of its key: a new group of the same kind and accounts takes its place.
  const broken = await groups.save({ ...(await readGroup(groups, G1)), broken: true });
  expect(broken.ok).toBe(true);
  const replacement = await answer(table, d1, createGroupFrame({ group_id: G5 }));
  expect(replacement).toEqual({ type: "group_created", group_id: G5, epoch: 0 });
  expect(await readGroup(groups, G5)).toMatchObject({ epoch: 0, members: ["d1"], broken: false });
  const found = await groups.find("device/a1/");
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error("The group cannot be found.");
  expect(found.value.id).toBe(G5);
});

test("GRP-16: the answer carries the identifier and the epoch", async () => {
  // A group identifier of 16 bytes is not valid.
  const short = await answer(table, d1, createGroupFrame({ group_id: groupId(1, 16) }));
  expect(errorCode(short)).toBe("bad_request");
  expect(await groupIds(records)).toEqual([]);

  // An identifier of another length, an identifier that is not base64url in its canonical form and an identifier of another type are not valid either.
  for (const group_id of [
    groupId(1, 31),
    groupId(1, 33),
    groupId(1, 0),
    `${G1}=`,
    `${G1.slice(0, -1)}`,
    "g".repeat(64),
    1,
    null,
    undefined,
  ]) {
    const other = await answer(table, d1, createGroupFrame({ group_id }));
    expect(errorCode(other)).toBe("bad_request");
  }
  expect(await groupIds(records)).toEqual([]);

  const created = await answer(table, d1, createGroupFrame({ group_id: G1 }));
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
  expect(Object.keys(created).sort()).toEqual(["epoch", "group_id", "type"]);
  expect(created.group_id).toBe(G1);
  expect(created.epoch).toBe(0);
  expect(Buffer.from(String(created.group_id), "base64url")).toHaveLength(32);
  expect(await readGroup(groups, G1)).toMatchObject({ id: G1, epoch: 0 });
});
