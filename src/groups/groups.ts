/**
 * The groups of the members and the store of the gateway.
 *
 * A group is the set of members that share one set of encryption keys, and
 * the gateway is its delivery service: it keeps the members, the epoch and the
 * broken flag of each group, and it holds no key of a group. One group is one
 * record of the `RecordStore` with the kind `group` and the identifier of the
 * group, which the creator chooses. The value of the record is the JSON text
 * of a `GroupRecord`.
 *
 * ## The key of a group
 *
 * The key of a group is its kind, its sorted accounts and its service, joined
 * by the character `/`. A group without a service has the empty string in its
 * place, so the key of the device group of the account `a1` is `device/a1/`,
 * the key of the conversation group of `a1` and `a2` is `conversation/a1/a2/`
 * and the key of the service group of `a1` and the service `p1` is
 * `service/a1/p1`. The key of a chat is the word `chat`, the character `/`
 * and the identifier of the group, so two chats never share a key and the
 * same accounts can share more than one chat (CHT-3). No part of a key holds
 * the character `/`.
 *
 * The store keeps no index of the keys: `find` reads every group of the store
 * at each call and gives the group of the key that is not broken. A group that
 * is broken is not in the answer, so a member creates a new group of the same
 * kind and accounts in its place (GRP-15, GRP-35).
 *
 * ## The `create_group` frame
 *
 * A member creates a group with a `create_group` frame of its session. The
 * frame carries these keys:
 *
 * | Key | Value |
 * | --- | --- |
 * | `kind` | `device`, `service`, `conversation` or `chat`. |
 * | `accounts` | The accounts of the group: one account, or two for a conversation. A chat starts with the account of its creator. |
 * | `service` | The service of a service group, and `null` for every other kind. |
 * | `group_id` | The base64url of the 32 bytes of the group identifier. |
 *
 * The creator is the member of the `Session`, and no field of the frame names
 * it. The checks of a frame run in this order, and the first one that fails
 * gives the failure:
 *
 * | Check | Failure |
 * | --- | --- |
 * | the kind is not `device`, `service`, `conversation` or `chat` | `bad_request` |
 * | the group identifier is not 32 bytes | `bad_request` |
 * | the accounts or the service do not fit the kind | `bad_request` |
 * | the kind does not permit the creator | `forbidden` |
 * | no rule of the publish policy permits the service and the account | `forbidden` |
 * | a group of the same key is not broken | `conflict` |
 *
 * The kind permits the client devices of its accounts. A service group
 * permits in addition the service itself, whose session has the member
 * `service:<account>`.
 *
 * A service group carries the messages of every topic, so the rule of the
 * publish policy that permits it must permit the service and the account on
 * the topic `*`.
 *
 * An accepted frame gives a `group_created` frame with the keys `group_id`
 * and `epoch`, and the record of the group holds the creator as its only
 * member at the epoch 0.
 *
 * ## The chat
 *
 * A chat is a group of the kind `chat` without a service, whose only account
 * is the account of its creator. It has a second record, the record of the
 * chat in `src/chats/chats.ts`, which holds the accounts, the admins, the post
 * policy, the accounts that left and the epochs of the chat. The record of
 * the chat is written before the record of the group. If the record of the
 * group is not written, the record of the chat is removed and the answer is
 * the failure of the write of the group. A stop between the two writes leaves
 * the record of a chat whose group does not exist: nothing reads the record
 * of a chat whose group record is missing or has another kind.
 *
 * The record of the group of a chat holds the accounts of the chat, so the
 * members of the group and their accounts are found as in every other group.
 *
 * ## The turn of a group
 *
 * `withGroupLock` runs the operations of one group that read its record and
 * then write the record or an event of it: the marking of a broken group, the
 * handler of a `commit_invalid` frame, the handler of a commit and the
 * handler of a `publish` frame. The operations of
 * a group take their turn, so that a commit that ends an epoch gets its number
 * after every message of that epoch that the gateway accepted, and so that a
 * commit cannot write its record over the flag of a group that was marked
 * broken while the commit ran. The turn of a group is also the place where a
 * commit that could not be written to its end is finished: `guardGroupTurns`
 * sets the function that runs before each operation of a group, and the
 * journal of the commits (`src/groups/journal.ts`) sets it.
 */

import type { ChatRecord, ChatStore } from "../chats/chats.ts";
import type { PublishPolicy } from "../config.ts";
import { logEvent } from "../logger.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { Session } from "../session/handshake.ts";
import type { RecordStore } from "../store/records.ts";

export interface GroupRecord {
  id: string;
  kind: string;
  accounts: string[];
  service: string | null;
  epoch: number;
  members: string[];
  broken: boolean;
}

export interface GroupStore {
  create(record: GroupRecord): Promise<Outcome<void>>;
  read(id: string): Promise<Outcome<GroupRecord>>;
  save(record: GroupRecord): Promise<Outcome<void>>;
  /** Removes the record of a group, and succeeds when there is none. */
  remove(id: string): Promise<Outcome<void>>;
  find(key: string): Promise<Outcome<GroupRecord>>;
}

/** The kind of the record of a group in the record store. */
const RECORD_KIND = "group";

/** The kinds of groups (Table 1 of the specification of groups) and the chat. */
const KINDS: ReadonlySet<string> = new Set(["device", "service", "conversation", "chat"]);

/** The kind of the groups that have a record of a chat. */
const CHAT_KIND = "chat";

/** The post policy of a new chat: every account of the chat may send messages. */
const FIRST_POST_POLICY = "everyone";

/** The bytes of the identifier of a group, which the creator chooses. */
const GROUP_ID_BYTES = 32;

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * The creations of groups that run at this moment, by the key of the group.
 * An entry exists while a creation of a group of that key runs.
 */
const creations = new Map<string, Promise<void>>();

/**
 * The operations of each group that run at this moment, by the identifier of
 * the group. An entry exists while an operation of that group runs.
 */
const operations = new Map<string, Promise<void>>();

/**
 * The function that each turn of a group runs before its operation, or `null`
 * while no store set one.
 */
let guard: ((id: string) => Promise<Outcome<void>>) | null = null;

/**
 * Opens the store of the groups over a record store.
 *
 * The store keeps no group in memory: every method reads the records of the
 * record store, so a restart of the gateway keeps the groups. It keeps no key
 * of a group and no index of the keys of the groups.
 *
 * `create` refuses a record that is not a group record and a group whose
 * identifier exists already. `save` replaces the record of a group that
 * exists, and it refuses a group that does not exist. `remove` takes the
 * record of a group out of the store, and it succeeds when there is no such
 * record. `find` gives the group of a key that is not broken.
 */
export function openGroupStore(records: RecordStore): GroupStore {
  return {
    async create(record: GroupRecord): Promise<Outcome<void>> {
      if (!isGroupRecord(record)) return invalidRecord();
      const existing = await records.read(RECORD_KIND, record.id);
      if (existing.ok) return failure("conflict", "A group of this identifier exists already.");
      if (existing.kind === "failure" && existing.reason !== "not_found") return existing;
      return records.write(RECORD_KIND, record.id, JSON.stringify(record));
    },

    async read(id: string): Promise<Outcome<GroupRecord>> {
      if (id === "") return noGroup();
      const record = await readGroup(records, id);
      if (!record.ok && record.kind === "failure" && record.reason === "not_found") return noGroup();
      return record;
    },

    async save(record: GroupRecord): Promise<Outcome<void>> {
      if (!isGroupRecord(record)) return invalidRecord();
      const existing = await records.read(RECORD_KIND, record.id);
      if (!existing.ok) {
        return existing.kind === "failure" && existing.reason === "not_found" ? noGroup() : existing;
      }
      return records.write(RECORD_KIND, record.id, JSON.stringify(record));
    },

    async remove(id: string): Promise<Outcome<void>> {
      if (id === "") return noGroup();
      return records.remove(RECORD_KIND, id);
    },

    async find(key: string): Promise<Outcome<GroupRecord>> {
      const ids = await records.list(RECORD_KIND);
      if (!ids.ok) return ids;
      for (const id of ids.value) {
        const record = await readGroup(records, id);
        // A record that is not a group record stops the read.
        if (!record.ok) return record;
        if (!record.value.broken && groupKey(record.value) === key) return record;
      }
      return failure("not_found", "There is no group of this kind and these accounts.");
    },
  };
}

/**
 * Creates a group from a `create_group` frame of a session.
 *
 * The creator is the member of the session. A frame whose kind, group
 * identifier, accounts or service are not valid gives a failure of the reason
 * `bad_request`, a creator that the kind does not permit gives `forbidden`, a
 * service group without a rule of the publish policy for its service and its
 * account gives `forbidden`, and a group of the same key that is not broken
 * gives `conflict`.
 *
 * An accepted frame gives the `group_created` frame of the new group, whose
 * epoch is 0 and whose only member is the creator.
 *
 * A chat is created only when `chats` is given: a handler without the store
 * of the chats knows three kinds.
 *
 * The creations of the groups of one key run one after the other: the second
 * creation of a key reads the store after the first one wrote its record. Two
 * frames that arrive at the same moment cannot both create a group of one key.
 */
export function createGroup(
  groups: GroupStore,
  policy: PublishPolicy,
  session: Session,
  frame: object,
  chats?: ChatStore,
): Promise<Outcome<object>> {
  const wanted = wantedGroup(policy, session, frame, chats);
  if (!wanted.ok) return Promise.resolve(wanted);
  return serialized(creations, wanted.value.key, () => createUnbrokenGroup(groups, chats, wanted.value));
}

/**
 * Sets the function that each turn of a group runs before its operation.
 *
 * The function is given the identifier of the group. A turn whose function
 * fails does not run its operation and gives the failure of the function: the
 * operation changes nothing and trusts nothing. The journal of the commits
 * (`src/groups/journal.ts`) sets the function that finishes a commit whose
 * writes could not be completed, so that no operation of a group runs between
 * such a commit and its end.
 */
export function guardGroupTurns(check: (id: string) => Promise<Outcome<void>>): void {
  guard = check;
}

/**
 * Runs an operation of one group, one operation of a group at a time.
 *
 * The entry of a group stays in the map while an operation of that group
 * runs, and a later operation waits for the operation before it. An operation
 * that ends with a failure does not keep the operations behind it from
 * running. The function that `guardGroupTurns` set runs first in each turn.
 *
 * The caller holds the turn of a group while it reads the record of the group
 * and writes it, or writes an event of it. It must not call this function
 * again for the same group before its operation is done.
 */
export function withGroupLock<T>(id: string, run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  return serialized(operations, id, async () => {
    if (guard !== null) {
      const ready = await guard(id);
      if (!ready.ok) return ready;
    }
    return run();
  });
}

/**
 * Tells whether the member of a session is a member of a group.
 *
 * The record of a group holds the bare names of its members: the device
 * identifier of a client device, or `service:<account>` for a service. A
 * device identifier is not secret, and another account can hold it after the
 * device was removed or taken over, so the name alone does not make the
 * session a member: the account of the session must fit the group as well.
 *
 * The session is a member only if the record holds its member and
 *
 * - the member is the device identifier of a client device: the accounts of
 *   the group hold the account of the session;
 * - the member is the service of the session, `service:<account>`: the
 *   service of the group is the account of the session.
 *
 * A session without an account or without a member is a member of no group.
 */
export function isGroupMember(record: GroupRecord, session: Session): boolean {
  if (!record.members.includes(session.member)) return false;
  if (session.member === `${SERVICE_MEMBER}${session.account}`) return record.service === session.account;
  return record.accounts.includes(session.account);
}

/**
 * Marks a group as broken and gives its record.
 *
 * A member can find that a commit that the gateway accepted is not valid, and
 * the gateway then accepts no commit and no application message for the group
 * (GRP-34). The record keeps the epoch and the members of the group, and a
 * group that is broken is not in the answer of `find`, so a member creates a
 * new group of the same kind and accounts in its place (GRP-35). A group that
 * is broken already is given as it is.
 *
 * The function takes the turn of the group, so that a commit which is accepted
 * at the same moment cannot write its record over the flag.
 *
 * When a `session` is given, the group is marked only if the member of the
 * session is a member of the group: the check and the marking are one step of
 * the turn of the group, so that a member that a commit removes while the
 * report is on its way cannot mark the group. A session that is not a member
 * gets `failure("forbidden", "The member of the session is not a member of
 * the group.")` and the group stays as it is.
 */
export function markGroupBroken(groups: GroupStore, id: string, session?: Session): Promise<Outcome<GroupRecord>> {
  return withGroupLock(id, async () => {
    const found = await groups.read(id);
    if (!found.ok) return found;
    if (session !== undefined && !isGroupMember(found.value, session)) {
      return failure("forbidden", "The member of the session is not a member of the group.");
    }
    if (found.value.broken) return found;

    const record: GroupRecord = { ...found.value, broken: true };
    const saved = await groups.save(record);
    if (!saved.ok) return saved;
    return success(record);
  });
}

/** The group that a frame asks for, after the checks that read no store. */
interface WantedGroup {
  /** The key of the group: its kind, its sorted accounts and its service. */
  key: string;
  /** The record of the group, which is not stored yet. */
  record: GroupRecord;
}

/** Reads the group of a frame and checks what the kind and the policy permit. */
function wantedGroup(policy: PublishPolicy, session: Session, frame: object, chats: ChatStore | undefined): Outcome<WantedGroup> {
  const fields = isRecord(frame) ? frame : {};

  const kind = fields.kind;
  if (typeof kind !== "string" || !KINDS.has(kind) || (kind === CHAT_KIND && chats === undefined)) {
    return failure("bad_request", "The kind of the group is not valid.");
  }

  const id = fields.group_id;
  if (typeof id !== "string" || !isGroupId(id)) {
    return failure("bad_request", "The group identifier is not 32 bytes.");
  }

  const accounts = fields.accounts;
  if (!isNameArray(accounts) || new Set(accounts).size !== accounts.length) {
    return failure("bad_request", "The accounts of the group are not valid.");
  }
  const service = fields.service ?? null;
  if (service !== null && (typeof service !== "string" || !isName(service))) {
    return failure("bad_request", "The service of the group is not valid.");
  }
  // A service group has one service, and a group of another kind has none.
  if ((kind === "service") !== (service !== null)) {
    return failure("bad_request", "The service of the group does not fit its kind.");
  }
  const account = accounts[0] ?? "";
  const accountsOfKind = kind === "conversation" ? 2 : 1;
  if (accounts.length !== accountsOfKind) {
    if (kind === CHAT_KIND) return failure("bad_request", "A chat starts with the account of its creator.");
    return failure("bad_request", "The accounts of the group do not fit its kind.");
  }

  if (!permitsCreator(session, kind, accounts, service)) {
    return failure("forbidden", "The kind of the group does not permit this creator.");
  }
  if (service !== null && !policy.permits(service, account, "*")) {
    return failure("forbidden", "No rule of the publish policy permits the service and the account.");
  }

  const sorted = [...accounts].sort();
  const record: GroupRecord = {
    id,
    kind,
    accounts: sorted,
    service,
    epoch: 0,
    members: [session.member],
    broken: false,
  };
  return success({ key: groupKey(record), record });
}

/**
 * Tells whether the kind of a group permits the member of a session as its
 * creator.
 *
 * A client device may create a group of each kind whose accounts hold its own
 * account. A service may create a service group of its own service. A session
 * without an account or without a member permits nothing.
 */
function permitsCreator(session: Session, kind: string, accounts: string[], service: string | null): boolean {
  if (!isName(session.account) || !isName(session.member)) return false;
  if (session.member === `${SERVICE_MEMBER}${session.account}`) {
    return kind === "service" && session.account === service;
  }
  return accounts.includes(session.account);
}

/** Creates the group of a frame whose checks passed, if no group of its key is unbroken. */
async function createUnbrokenGroup(groups: GroupStore, chats: ChatStore | undefined, wanted: WantedGroup): Promise<Outcome<object>> {
  const existing = await groups.find(wanted.key);
  if (existing.ok) return failure("conflict", "There is already a group of this kind and these accounts.");
  if (existing.kind === "failure" && existing.reason !== "not_found") return existing;

  if (wanted.record.kind === CHAT_KIND && chats !== undefined) return createChat(groups, chats, wanted.record);

  const created = await groups.create(wanted.record);
  if (!created.ok) return created;
  return success({ type: "group_created", group_id: wanted.record.id, epoch: 0 });
}

/**
 * Creates a chat: the record of the chat first, then the record of the group.
 *
 * The record of the chat holds the creator as its only account and its only
 * admin, no account that left, no epoch, no leaf to replace, no report and
 * the post policy `everyone`. If
 * the record of the group is not written, the record of the chat is removed
 * and the answer is the failure of the write of the group.
 */
async function createChat(groups: GroupStore, chats: ChatStore, record: GroupRecord): Promise<Outcome<object>> {
  // A group of the identifier that exists already keeps the record of its chat, if it has one.
  const taken = await groups.read(record.id);
  if (taken.ok) return failure("conflict", "A group of this identifier exists already.");
  if (taken.kind === "failure" && taken.reason !== "not_found") return taken;

  const creator = record.accounts[0] ?? "";
  const chat: ChatRecord = {
    groupId: record.id,
    accounts: [creator],
    admins: [creator],
    postPolicy: FIRST_POST_POLICY,
    left: [],
    epochs: [],
    replace: [],
    reported: [],
  };
  const saved = await chats.save(chat);
  if (!saved.ok) return saved;

  const created = await groups.create(record);
  if (!created.ok) {
    const removed = await chats.remove(chat.groupId);
    if (!removed.ok) logEvent("error", "chat_record_not_removed", { groupId: record.id, reason: reasonOf(removed) });
    return created;
  }
  return success({ type: "group_created", group_id: record.id, epoch: 0 });
}

/**
 * Runs the operations of one key of a map one after the other.
 *
 * The entry of a key stays in the map while an operation of that key runs,
 * and a later operation waits for the operation before it.
 */
function serialized<T>(locks: Map<string, Promise<void>>, key: string, run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const result = (locks.get(key) ?? Promise.resolve()).then(run);
  const done = result.then(settled, settled);
  locks.set(key, done);
  void done.then(() => {
    // A later operation has its own entry, which stays until that operation is done.
    if (locks.get(key) === done) locks.delete(key);
  });
  return result;
}

/** The value of a creation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/** The key of a group: its kind, its sorted accounts and its service, joined by the character `/`, or the identifier of a chat. */
function groupKey(record: { id: string; kind: string; accounts: string[]; service: string | null }): string {
  if (record.kind === CHAT_KIND) return `${CHAT_KIND}/${record.id}`;
  return [record.kind, ...[...record.accounts].sort(), record.service ?? ""].join("/");
}

/** Reads the group of an identifier of the store. */
async function readGroup(records: RecordStore, id: string): Promise<Outcome<GroupRecord>> {
  const read = await records.read(RECORD_KIND, id);
  if (!read.ok) return read;
  const record = parseGroup(read.value);
  if (record === null || record.id !== id) {
    return failure("corrupt", "A group record of the data directory is not a group record.");
  }
  return success(record);
}

function parseGroup(value: string): GroupRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return groupRecordOf(parsed);
}

/** The group record of a value that was read from a record, or `null` if the value is not a group record. */
export function groupRecordOf(parsed: unknown): GroupRecord | null {
  if (!isRecord(parsed)) return null;
  const { id, kind, accounts, service, epoch, members, broken } = parsed;
  if (typeof id !== "string" || typeof kind !== "string") return null;
  if (!isNameArray(accounts) || !isNameArray(members)) return null;
  if (service !== null && typeof service !== "string") return null;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) return null;
  if (typeof broken !== "boolean") return null;
  return { id, kind, accounts, service, epoch, members, broken };
}

/** Tells whether a record can be stored: its names are valid, its kind is known and its epoch is a whole number. */
export function isGroupRecord(record: GroupRecord): boolean {
  return (
    isName(record.id) &&
    KINDS.has(record.kind) &&
    isNameArray(record.accounts) &&
    record.accounts.length > 0 &&
    new Set(record.accounts).size === record.accounts.length &&
    (record.service === null || isName(record.service)) &&
    Number.isSafeInteger(record.epoch) &&
    record.epoch >= 0 &&
    isNameArray(record.members) &&
    typeof record.broken === "boolean"
  );
}

/** Tells whether a text is the base64url of exactly 32 bytes. */
function isGroupId(value: string): boolean {
  if (!BASE64URL.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === GROUP_ID_BYTES && bytes.toString("base64url") === value;
}

/** A name that is a whole segment of the key of a group. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isNameArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string" && isName(entry));
}

function invalidRecord(): Failure {
  return failure("invalid", "The record is not a group record.");
}

/** The reason of an outcome that is not a success. */
function reasonOf(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.reason : outcome.cause;
}

function noGroup(): Failure {
  return failure("not_found", "There is no group of this identifier.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
