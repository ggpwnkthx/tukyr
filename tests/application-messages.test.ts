import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { createGroup, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, takeKeyPackage, type KeyPackage, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { checkApplicationMessage, publishHandler, storeApplicationMessage } from "../src/groups/messages.ts";
import { createFrameTable, type FrameTable } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY } from "./fixtures/env.ts";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The base64url text of an application message, which is the base64url of the plain text `message-marker-1`. */
const MARKER = "bWVzc2FnZS1tYXJrZXItMQ";

/** The plain text that the marker text encodes. */
const PLAIN_MARKER = "message-marker-1";

/** The base64url of 32 bytes: the identifier of a group. */
function groupId(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

/** The device group of the account `a1`, whose only member is `d1`. */
const G1 = groupId(1);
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

/** The table of frames whose `create_group`, `commit` and `publish` handlers bind the store, the pool and the records. */
function tableFor(groups: GroupStore, pool: KeyPackagePool, records: RecordStore): FrameTable {
  const table = createFrameTable();
  const rules = policy();
  table.set("create_group", (session: Session, frame: object) => createGroup(groups, rules, session, frame));
  table.set("commit", commitHandler(groups, pool));
  table.set("publish", publishHandler(groups, records, MAX_CHARS));
  return table;
}

/** A `create_group` frame. */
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

/** The identifiers of the records of the application messages. */
async function messageIds(records: RecordStore): Promise<string[]> {
  const listed = await records.list("application-message");
  if (!listed.ok) throw new Error("The records of the test cannot be listed.");
  return listed.value;
}

async function readMessage(records: RecordStore, id: string): Promise<string> {
  const stored = await records.read("application-message", id);
  if (!stored.ok) throw new Error("The record of the message of the test cannot be read.");
  return stored.value;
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

/** The data key of the configuration, as a key that opens. */
async function dataKeyOfConfiguration(): Promise<CryptoKey> {
  const environment = createTestEnv();
  const loaded = loadConfig(environment.env);
  environment.cleanup();
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  return crypto.subtle.importKey("raw", Buffer.from(loaded.value.dataKey, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * Tells whether a key opens the bytes of a stored message as AES-GCM text.
 *
 * The bytes are tried as a 12 byte nonce followed by the text, and as a text
 * behind a nonce of zero bytes, so that a stored message whose bytes are a
 * nonce and a text does not pass for a message that the key cannot open.
 */
async function opens(key: CryptoKey, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const attempts: [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>][] = [
    [bytes.slice(0, 12), bytes.slice(12)],
    [new Uint8Array(12), bytes],
  ];
  for (const [iv, text] of attempts) {
    try {
      await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, text);
      return true;
    } catch {
      // This key does not open these bytes.
    }
  }
  return false;
}

/** The test client: it encrypts a text with a key of the group that only it holds. */
async function encryptForGroup(plain: string): Promise<{ text: string; key: CryptoKey }> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain));
  return { text: Buffer.concat([Buffer.from(iv), Buffer.from(cipher)]).toString("base64url"), key };
}

let dataDir: string;
let records: RecordStore;
let groups: GroupStore;
let pool: KeyPackagePool;
let table: FrameTable;
/** The session of device `d1` of the account `a1`, the creator of the group `G1` and its only member. */
let d1: RecordingSession;
/** The session of device `d2` of the account `a1`, which is not a member of the group. */
let d2: RecordingSession;
/** The session of device `d2` of the account `a2`. */
let other: RecordingSession;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tukyr-application-messages-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const opened = await openRecordStore(join(dataDir, "data"), dataKey);
  if (!opened.ok) throw new Error("The record store of the test cannot be opened.");
  records = opened.value;
  groups = openGroupStore(records);
  pool = openKeyPackagePool(records);
  table = tableFor(groups, pool, records);

  d1 = openSession("a1", "d1");
  d2 = openSession("a1", "d2");
  other = openSession("a2", "d2");

  const created = await answer(table, d1, createGroupFrame({}));
  expect(created).toEqual({ type: "group_created", group_id: G1, epoch: 0 });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test("GRP-23: a message of another epoch gets conflict", async () => {
  // A commit of `d1` takes the group to the epoch 1.
  const accepted = await answer(table, d1, commit({}));
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  expect(await readGroup(groups, G1)).toMatchObject({ epoch: 1, members: ["d1"] });

  // A `publish` frame with an application message of the epoch 0 gives an `error` frame with the code `conflict`.
  const refused = await answer(table, d1, publish({ epoch: 0 }));
  expect(refused).toEqual({
    type: "error",
    code: "conflict",
    message: "The epoch of the message is not the epoch of the group.",
  });
  expect(await checkApplicationMessage(groups, d1, publish({ epoch: 0 }), MAX_CHARS)).toEqual({
    kind: "failure",
    ok: false,
    reason: "conflict",
    message: "The epoch of the message is not the epoch of the group.",
  });
  expect(await messageIds(records)).toEqual([]);

  // An epoch after the epoch of the group is refused the same way, and the session stays open.
  const later = await answer(table, d1, publish({ epoch: 2 }));
  expect(later).toMatchObject({ type: "error", code: "conflict" });
  expect(d1.state).toBe("open");
  expect(d1.codes).toEqual([]);

  // The epoch of the group passes, and the check gives the record of the group.
  expect(await checkApplicationMessage(groups, d1, publish({ epoch: 1 }), MAX_CHARS)).toEqual({
    kind: "success",
    ok: true,
    value: await readGroup(groups, G1),
  });
  const stored = await answer(table, d1, publish({ epoch: 1 }));
  expect(stored).toMatchObject({ type: "published", group_id: G1, epoch: 1 });
  expect(await messageIds(records)).toHaveLength(1);

  // A message for a group that does not exist gives the failure of the store.
  const unknown = await answer(table, d1, publish({ group_id: UNKNOWN }));
  expect(unknown).toMatchObject({ type: "error", code: "not_found" });
});

test("GRP-24 MSG-12: a message of a sender outside the group gets forbidden", async () => {
  // A `publish` frame for the device group of `a1` from the session of device `d2` of the account `a2`.
  const refused = await answer(table, other, publish({}));
  expect(refused).toEqual({
    type: "error",
    code: "forbidden",
    message: "The sender is not a member of the group.",
  });
  expect(await checkApplicationMessage(groups, other, publish({}), MAX_CHARS)).toEqual({
    kind: "failure",
    ok: false,
    reason: "forbidden",
    message: "The sender is not a member of the group.",
  });
  expect(await messageIds(records)).toEqual([]);
  expect(other.state).toBe("open");

  // The session of the account `a2` that carries the identifier `d1` of the member of `a1` is no member either: the account decides.
  expect(await answer(table, openSession("a2", "d1"), publish({}))).toMatchObject({ type: "error", code: "forbidden" });
  // The device of the account of the group that is not a member is refused the same way, whatever its account is.
  expect(await answer(table, d2, publish({}))).toMatchObject({ type: "error", code: "forbidden" });
  expect(await answer(table, d2, publish({ sender: "d1" }))).toMatchObject({ type: "error", code: "forbidden" });
  expect(await messageIds(records)).toEqual([]);

  // The member of the group sends a message.
  const stored = await answer(table, d1, publish({}));
  expect(stored).toMatchObject({ type: "published", group_id: G1, epoch: 0 });
  expect(await messageIds(records)).toHaveLength(1);

  // A commit adds device `d2` to the group, and its session may then send a message.
  const added = await pool.add(keyPackage("kp1", "a1", "d2"));
  expect(added.ok).toBe(true);
  const taken = await takeKeyPackage(pool, "a1", "kp1", "d1");
  expect(taken.ok).toBe(true);
  const accepted = await answer(table, d1, commit({ proposals: [{ kind: "add", leaf: "d2", key_package: "kp1" }] }));
  expect(accepted).toEqual({ type: "commit_result", group_id: G1, epoch: 1 });
  expect(await answer(table, d2, publish({ epoch: 1 }))).toMatchObject({ type: "published", group_id: G1, epoch: 1 });
  expect(await messageIds(records)).toHaveLength(2);
});

test("GRP-25: the stored message equals the message of the frame", async () => {
  // The frame carries keys that the gateway does not read: none of them is stored with the message.
  const frame = publish({
    request_id: "r1",
    topic: "alerts",
    display_text: "marker-display",
    sender: "d9",
    ttl_seconds: 60,
  });
  const stored = await answer(table, d1, frame);
  expect(stored.type).toBe("published");
  expect(stored.group_id).toBe(G1);
  expect(stored.epoch).toBe(0);
  expect(typeof stored.message_id).toBe("string");
  expect(Object.keys(stored).sort()).toEqual(["epoch", "group_id", "message_id", "type"]);

  // The record of the kind `application-message` holds the text of the message and no other byte of the frame.
  expect(await messageIds(records)).toEqual([`${G1}/${String(stored.message_id)}`]);
  const text = await readMessage(records, `${G1}/${String(stored.message_id)}`);
  expect(text).toBe(MARKER);
  expect(text).toBe("bWVzc2FnZS1tYXJrZXItMQ");
  expect(Buffer.from(text, "utf8").equals(Buffer.from(MARKER, "utf8"))).toBe(true);
  for (const other of ["publish", G1, "r1", "alerts", "marker-display", "d9", "60", "published"]) {
    expect(text.includes(other)).toBe(false);
  }

  // The size of a message is the length of its text: the longest text is stored as it is, and a longer one is rejected.
  const longest = "A".repeat(MAX_CHARS);
  const accepted = await answer(table, d1, publish({ message: longest }));
  expect(accepted).toMatchObject({ type: "published", group_id: G1, epoch: 0 });
  expect(await readMessage(records, `${G1}/${String(accepted.message_id)}`)).toBe(longest);
  const tooLarge = await answer(table, d1, publish({ message: "A".repeat(MAX_CHARS + 1) }));
  expect(tooLarge).toEqual({ type: "error", code: "too_large", message: "The application message is too large." });
  expect(await messageIds(records)).toHaveLength(2);
  expect(await checkApplicationMessage(groups, d1, publish({ message: "A".repeat(MAX_CHARS + 1) }), MAX_CHARS)).toMatchObject({
    ok: false,
    reason: "too_large",
  });

  // A frame whose keys are not the keys of a `publish` frame is malformed: it is rejected, and no record is written for it.
  for (const fields of [
    { message: "not base64url!" },
    { message: "" },
    { message: "YQ==" },
    { message: "YQ=" },
    { message: "YQ " },
    { message: 5 },
    { message: undefined },
    { epoch: "0" },
    { epoch: 1.5 },
    { epoch: -1 },
    { group_id: "" },
    { group_id: 1 },
  ]) {
    const malformed = await answer(table, d1, { type: "publish", group_id: G1, epoch: 0, message: MARKER, ...fields });
    expect(malformed).toEqual({ type: "error", code: "bad_request", message: "The publish frame is not valid." });
  }
  expect(await answer(table, d1, { type: "publish" })).toEqual({
    type: "error",
    code: "bad_request",
    message: "The publish frame is not valid.",
  });
  expect(await messageIds(records)).toHaveLength(2);

  // The store writes the text under the identifier of the group and of the message, and it refuses a name that is not a segment of a key.
  const written = await storeApplicationMessage(records, G1, "m1", MARKER);
  expect(written).toEqual({ kind: "success", ok: true, value: undefined });
  expect(await readMessage(records, `${G1}/m1`)).toBe(MARKER);
  for (const [group, id] of [
    ["", "m1"],
    [G1, ""],
    ["a/b", "m1"],
    [G1, "a/b"],
  ] as const) {
    expect(await storeApplicationMessage(records, group, id, MARKER)).toMatchObject({ ok: false, reason: "invalid" });
  }
});

test("GRP-26: the gateway cannot decrypt the message", async () => {
  const dataKey = await dataKeyOfConfiguration();

  // The marker text is the application message of the frame.
  expect(Buffer.from(MARKER, "base64url").toString("utf8")).toBe(PLAIN_MARKER);
  const stored = await answer(table, d1, publish({}));
  expect(stored.type).toBe("published");
  const text = await readMessage(records, `${G1}/${String(stored.message_id)}`);
  expect(text).toBe(MARKER);

  // A decryption of the stored text with the data key of the configuration fails.
  expect(await opens(dataKey, new Uint8Array(Buffer.from(text, "base64url")))).toBe(false);

  // The answer of the gateway holds no plain text of the message, and the record of the message holds the base64url text only.
  expect(JSON.stringify(stored)).not.toContain(PLAIN_MARKER);
  expect(JSON.stringify(d1.sent)).not.toContain(PLAIN_MARKER);
  expect(text).not.toContain(PLAIN_MARKER);
  expect(d1.codes).toEqual([]);

  // The test client encrypts a text with a key of the group that only it holds, and publishes the text.
  const client = await encryptForGroup(PLAIN_MARKER);
  const encrypted = await answer(table, d1, publish({ message: client.text }));
  expect(encrypted.type).toBe("published");
  const cipher = await readMessage(records, `${G1}/${String(encrypted.message_id)}`);
  expect(cipher).toBe(client.text);
  const bytes = new Uint8Array(Buffer.from(cipher, "base64url"));

  // The data key of the configuration does not open the message, and the answer and the record hold no plain text of it.
  expect(await opens(dataKey, bytes)).toBe(false);
  expect(JSON.stringify(encrypted)).not.toContain(PLAIN_MARKER);
  expect(cipher).not.toContain(PLAIN_MARKER);

  // The key of the group opens it: the message is the encrypted text, and the gateway holds no key of the group.
  const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, client.key, bytes.subarray(12));
  expect(Buffer.from(opened).toString("utf8")).toBe(PLAIN_MARKER);
});
