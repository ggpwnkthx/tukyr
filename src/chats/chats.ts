/**
 * The chats of the accounts and the store of the gateway.
 *
 * A chat is a group of the client devices of 1 to 100 accounts. Beside the
 * record of the group the gateway keeps one record of the chat: its accounts,
 * its admins, its post policy, the accounts that left it, the epochs whose
 * ratchet tree a new member still needs and the leaves that a member reported
 * as unable to follow a commit. One chat is one record of the `RecordStore`
 * with the kind `chat` and the identifier of the group, and the value of the
 * record is the JSON text of a `ChatRecord`.
 *
 * The record of a chat holds no key of the group and no name of the chat: the
 * gateway sees the accounts, the roles and the post policy only.
 *
 * ## The leaves to replace
 *
 * A device that cannot process a commit of a chat sends a `commit_invalid`
 * frame, and the chat goes on for the other members (CHT-34): the leaf of the
 * device becomes a leaf to replace, which `src/groups/sync.ts` names in the
 * removals of a `group_sync` frame until a commit removes it. A report never
 * marks the chat as broken.
 *
 * `reported` holds one entry for each leaf that reported a commit as invalid:
 * the time at which the gateway recorded its last report and whether the leaf
 * reported again since then. A leaf is recorded one time in the time of a
 * report: a report that comes before that time has passed is remembered, and
 * the leaf is named again when the time has passed. Both lists are in the
 * record, so a restart of the gateway keeps them.
 *
 * ## The two records of a chat
 *
 * The record of the chat is written before the record of the group, and it is
 * removed when the record of the group is not written. A stop between the two
 * writes leaves the record of a chat whose group does not exist. No code of
 * the gateway reads the record of a chat unless the record of its group
 * exists and has the kind `chat`, so a later start uses no record of a chat
 * without its group, and a creation of the chat that comes later writes the
 * record again.
 *
 * ## The store
 *
 * The store keeps no chat in memory: every method reads the records of the
 * record store, so a restart of the gateway keeps the chats. `save` writes
 * the record of a chat, whether it exists or not, and refuses a record that
 * is not a chat record. `read` gives the failure `not_found` if there is no
 * record of the identifier, and `remove` succeeds if there is none.
 */

import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface ChatRecord {
  groupId: string;
  accounts: string[];
  admins: string[];
  postPolicy: string;
  left: string[];
  epochs: { epoch: number; committer: string }[];
  /** The leaves to replace: the members that reported a commit as invalid. A commit that removes a leaf takes it out. */
  replace: string[];
  /**
   * The leaves that reported a commit as invalid: the time at which the
   * gateway recorded the last report of the leaf, and whether the leaf
   * reported again since then.
   */
  reported: { leaf: string; at: number; again: boolean }[];
}

export interface ChatStore {
  read(groupId: string): Promise<Outcome<ChatRecord>>;
  save(record: ChatRecord): Promise<Outcome<void>>;
  remove(groupId: string): Promise<Outcome<void>>;
}

/** The kind of the record of a chat in the record store. */
const RECORD_KIND = "chat";

/** The post policies of a chat. */
const POST_POLICIES: ReadonlySet<string> = new Set(["everyone", "admins"]);

/**
 * Opens the store of the chats over a record store.
 *
 * A chat record is valid if its identifier, its accounts, its admins, the
 * accounts that left, the committers of its epochs and the leaves to replace
 * are names, if its accounts are not empty and hold no name twice, if each
 * admin is one of its accounts, if its post policy is `everyone` or `admins`,
 * if each epoch is a whole number that is not negative, if each time of a
 * report is a whole number that is not negative and if each report says
 * whether it was remembered. A record of the data directory that is not a
 * chat record gives the failure `corrupt`.
 *
 * A record that was written before the leaves to replace were kept names no
 * leaf to replace and no report.
 */
export function openChatStore(records: RecordStore): ChatStore {
  return {
    async read(groupId: string): Promise<Outcome<ChatRecord>> {
      if (!isName(groupId)) return noChat();
      const read = await records.read(RECORD_KIND, groupId);
      if (!read.ok) {
        if (read.kind === "failure" && read.reason === "not_found") return noChat();
        return read;
      }
      const record = parseChat(read.value);
      if (record === null || record.groupId !== groupId) return corruptRecord();
      return success(record);
    },

    async save(record: ChatRecord): Promise<Outcome<void>> {
      if (!isChatRecord(record)) return invalidRecord();
      return records.write(RECORD_KIND, record.groupId, JSON.stringify(record));
    },

    async remove(groupId: string): Promise<Outcome<void>> {
      if (!isName(groupId)) return noChat();
      return records.remove(RECORD_KIND, groupId);
    },
  };
}

/** The chat record of the text of a record, or `null` if the text is not such a record. */
function parseChat(value: string): ChatRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return chatRecordOf(parsed);
}

/** The chat record of a value that was read from a record, or `null` if the value is not such a record. */
export function chatRecordOf(parsed: unknown): ChatRecord | null {
  if (!isRecord(parsed)) return null;
  const { groupId, accounts, admins, postPolicy, left, epochs, replace, reported } = parsed;
  if (typeof groupId !== "string" || typeof postPolicy !== "string") return null;
  if (!isNameArray(accounts) || !isNameArray(admins) || !isNameArray(left) || !Array.isArray(epochs)) return null;
  if (replace !== undefined && !isNameArray(replace)) return null;
  const read: { epoch: number; committer: string }[] = [];
  for (const entry of epochs) {
    if (!isRecord(entry)) return null;
    const { epoch, committer: account } = entry;
    if (typeof epoch !== "number" || typeof account !== "string") return null;
    read.push({ epoch, committer: account });
  }
  const times: { leaf: string; at: number; again: boolean }[] = [];
  if (reported !== undefined) {
    if (!Array.isArray(reported)) return null;
    for (const entry of reported) {
      if (!isRecord(entry)) return null;
      const { leaf, at, again } = entry;
      if (typeof leaf !== "string" || typeof at !== "number" || (again !== undefined && typeof again !== "boolean")) return null;
      times.push({ leaf, at, again: again === true });
    }
  }
  const record: ChatRecord = {
    groupId,
    accounts,
    admins,
    postPolicy,
    left,
    epochs: read,
    replace: replace ?? [],
    reported: times,
  };
  return isChatRecord(record) ? record : null;
}

/** Tells whether a record can be stored: its names are valid and its parts fit each other. */
export function isChatRecord(record: ChatRecord): boolean {
  return (
    isName(record.groupId) &&
    isNameArray(record.accounts) &&
    record.accounts.length > 0 &&
    new Set(record.accounts).size === record.accounts.length &&
    isNameArray(record.admins) &&
    new Set(record.admins).size === record.admins.length &&
    record.admins.every((admin) => record.accounts.includes(admin)) &&
    POST_POLICIES.has(record.postPolicy) &&
    isNameArray(record.left) &&
    new Set(record.left).size === record.left.length &&
    record.epochs.every((entry) => Number.isSafeInteger(entry.epoch) && entry.epoch >= 0 && isName(entry.committer)) &&
    isNameArray(record.replace) &&
    new Set(record.replace).size === record.replace.length &&
    record.reported.every((entry) => isName(entry.leaf) && Number.isSafeInteger(entry.at) && entry.at >= 0 && typeof entry.again === "boolean")
  );
}

/** A name that is a whole segment of the key of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isNameArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string" && isName(entry));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function noChat(): Failure {
  return failure("not_found", "There is no chat of this identifier.");
}

function corruptRecord(): Failure {
  return failure("corrupt", "A chat record of the data directory is not a chat record.");
}

function invalidRecord(): Failure {
  return failure("invalid", "The record is not a chat record.");
}
