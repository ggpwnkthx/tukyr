/**
 * The journal of the commits: the complete result of a commit, written
 * before the commit changes a record, and applied to its end after a stop.
 *
 * ## Why a commit needs a journal
 *
 * A commit changes more than one record of the data directory: the record of
 * its group, the record of its chat, the state of the key packages that it
 * adds, the events of the commit and of its welcomes, and the pending event of
 * each member that must receive them. The process can end between two of
 * these writes. Without a journal, a stop after the record of the group and
 * before its events leaves the group at its new epoch while no member knows
 * the commit: every later commit and every later message gets `conflict`, and
 * the group cannot go on (section 4.11 of the specification of groups).
 *
 * ## The record of a journal
 *
 * One journal is one record of the `RecordStore` with the kind
 * `commit-journal` and the identifier of the group, so a group has at most
 * one journal. Its value is the JSON text of a `CommitJournal`:
 *
 * | Key | Value |
 * | --- | --- |
 * | `group` | The record of the group as the commit leaves it: the new epoch and the new members. |
 * | `chat` | The record of the chat as the commit leaves it, and `null` for a group of another kind. |
 * | `keyPackages` | The key packages that the commit adds, each in the state `used`. |
 * | `events` | The events of the commit: the commit first, then one welcome for each add proposal that carries one, in the order of the proposals. Each event has its number and the members that get a pending event of it. |
 *
 * The handler of a commit (`src/groups/commits.ts`) writes the journal after
 * every check and before the first change, and then applies it. The numbers
 * of the events are reserved before the journal is written, so that a commit
 * has one set of numbers however often its journal is applied. A number that
 * no event holds stays free.
 *
 * The journal holds the text of a commit and the text of its welcomes, like
 * the records of the events do. No part of it is written to the log of the
 * gateway, and it is removed as soon as it is applied, so that the data
 * directory keeps no copy of it.
 *
 * ## The application of a journal
 *
 * `applyCommitJournal` is the one function that applies a journal, in the
 * handler and after a restart. It writes, in this order:
 *
 * 1. the record of the group;
 * 2. the record of the chat;
 * 3. the state of each key package;
 * 4. for each event, the pending event of each member that gets it, and then
 *    the record of the event;
 * 5. the removal of the journal.
 *
 * Each of these writes gives the same state when it runs again. The record of
 * the group, the record of the chat and the state of a key package are
 * replaced by the same values. A pending event is written again only when it
 * is not in the queue, and the record of an event is written after the
 * pending events of its members, so that the record of an event never exists
 * without the pending events that wait for it.
 *
 * A member that got an event and confirmed it before the journal is applied
 * again must not get it a second time, and the record of an event whose last
 * pending event is gone must not come back (GTW-19). The record of an event
 * whose pending events were all written is there as long as one of them is in
 * the queue: a member that confirmed its event took the pending event out of
 * the queue and left a confirmation behind. So the application of an event
 * reads the record of the event first:
 *
 * - the record of the event is there: every member that gets the event has
 *   its pending event, or a receipt or the removal of its device took it out
 *   of the queue. Nothing is written for the event.
 * - the record of the event is gone and a member confirmed the event: the
 *   event was delivered and its record went with its last pending event.
 *   Nothing is written for the event.
 * - the record of the event is gone and no member confirmed it: the pending
 *   events that are not in the queue are written, and then the record of the
 *   event. An event that no member waits for gets no record, as a message
 *   that gets no pending event keeps no copy.
 *
 * ## A journal that stays
 *
 * A write of the application can fail while the process goes on, for example
 * when the disk is full. The commit is accepted then, and its journal stays:
 * `applyCommitJournal` remembers the group and its stores, and
 * `guardGroupTurns` of `src/groups/groups.ts` makes the next turn of the
 * group apply the journal before its operation, whatever the operation is. A
 * turn whose journal cannot be applied does not run its operation: nothing
 * is changed and nothing is trusted for a group whose commit is not finished.
 *
 * `applyCommitJournals` applies every journal that a stop left, before the
 * gateway listens (`src/gateway.ts`), so that no session, request, delivery
 * or periodic work sees a group whose commit is not finished. A journal that
 * cannot be applied does not stop the start: it stays, and the next turn of its
 * group applies it before anything else. A journal whose record is not a
 * journal is not applied and does not stop the start: it is written to
 * the log of the gateway without its content, and it stays in the data
 * directory. The group is then as the records of the data directory leave
 * it: nothing was changed if the journal was damaged before the first write
 * of its application, and the next commit of the group writes its own journal
 * over it; the group is at its new epoch without its events if the journal was
 * damaged after the record of the group was written, and it cannot go on, as
 * a group whose commit was lost before the journal existed.
 */

import { chatRecordOf, type ChatRecord, type ChatStore } from "../chats/chats.ts";
import { logEvent } from "../logger.ts";
import { addPendingGroupEventOf, pendingEventOf } from "../messaging/queue.ts";
import { failure, success, unknown as unknownOutcome, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { RecordStore } from "../store/records.ts";
import { openConfirmationLog, openEventLog, readEvent, type GroupEvent } from "./events.ts";
import { groupRecordOf, guardGroupTurns, type GroupRecord, type GroupStore } from "./groups.ts";
import type { KeyPackage, KeyPackagePool } from "./keypackages.ts";

/** A member that gets a pending event of an event of a journal: its account and its name in the record of the group. */
export interface JournalReceiver {
  account: string;
  member: string;
}

/** An event of a journal: the event with its number, and the members that get a pending event of it. */
export interface JournalEvent {
  event: GroupEvent;
  receivers: JournalReceiver[];
}

/** The complete result of a commit, as the record of its journal holds it. */
export interface CommitJournal {
  group: GroupRecord;
  chat: ChatRecord | null;
  keyPackages: KeyPackage[];
  events: JournalEvent[];
}

/** The stores that the application of a journal writes. */
export interface CommitJournalStores {
  records: RecordStore;
  groups: GroupStore;
  pool: KeyPackagePool;
  chats: ChatStore;
}

/** The kind of the record of a journal in the record store. */
const JOURNAL_KIND = "commit-journal";

/** The kinds of the events of a commit. */
const JOURNAL_EVENT_KINDS: ReadonlySet<string> = new Set(["commit", "welcome"]);

/**
 * The groups whose journal could not be applied to its end, with the stores
 * that write them. An entry exists from the failed application until the
 * journal is applied.
 */
const left = new Map<string, CommitJournalStores>();

/** Whether the turns of the groups apply the journals that stayed. */
let watching = false;

/**
 * Writes the journal of a commit.
 *
 * The function gives the failure of the store when the journal cannot be
 * written: the commit is then refused, and no record of the commit was
 * changed. A journal that is not a journal is refused as well, so that a
 * journal that is written can be applied.
 */
export async function writeCommitJournal(stores: CommitJournalStores, journal: CommitJournal): Promise<Outcome<void>> {
  watchTurns();
  if (!isJournal(journal, journal.group.id)) return invalidJournal();
  return stores.records.write(JOURNAL_KIND, journal.group.id, JSON.stringify(journal));
}

/**
 * Applies a journal and gives the outcome of its last write that failed.
 *
 * A failure is not a failure of the commit, which is accepted as soon as its
 * journal is written: the journal stays, and the next turn of the group
 * applies it (see the header of this module).
 */
export async function applyCommitJournal(stores: CommitJournalStores, journal: CommitJournal): Promise<Outcome<void>> {
  const groupId = journal.group.id;
  let applied: Outcome<void>;
  try {
    applied = await apply(stores, journal);
  } catch (error) {
    left.set(groupId, stores);
    throw error;
  }
  if (applied.ok) {
    left.delete(groupId);
    return applied;
  }
  leave(stores, groupId, applied);
  return applied;
}

/** Notes that the journal of a group is not applied, so that the next turn of the group applies it. */
function leave(stores: CommitJournalStores, groupId: string, outcome: Failure | Unknown): void {
  left.set(groupId, stores);
  logEvent("error", "commit_journal_left", { groupId, reason: reasonOf(outcome) });
}

/**
 * Applies every journal that is in the data directory, in the order of the
 * identifiers of the groups.
 *
 * The function runs at the start of the gateway. Only a list of the journals
 * that cannot be read is a failure of the start. A journal that cannot be read
 * or applied concerns one group: it is written to the log, it stays in the data
 * directory, and the next turn of its group applies it before anything else, as
 * after a write that failed in a running gateway. The other groups go on. A
 * record that is not a journal is written to the log and left as it is, and a
 * journal whose group is gone is removed: nothing is left to finish for it.
 */
export async function applyCommitJournals(stores: CommitJournalStores): Promise<Outcome<void>> {
  watchTurns();
  const ids = await stores.records.list(JOURNAL_KIND);
  if (!ids.ok) return unfinished("The journals of the commits cannot be listed.", ids);

  for (const id of ids.value) {
    const read = await readCommitJournal(stores.records, id);
    if (!read.ok) {
      leave(stores, id, read);
      continue;
    }
    if (read.value === null) continue;

    const group = await stores.groups.read(id);
    if (!group.ok) {
      const ended = isAbsent(group) ? await stores.records.remove(JOURNAL_KIND, id) : group;
      if (!ended.ok) leave(stores, id, ended);
      continue;
    }
    await applyCommitJournal(stores, read.value);
  }
  return success(undefined);
}

/** The failure of the start of the gateway: the step that failed, then the failure of the store. */
function unfinished(step: string, outcome: Failure | Unknown): Failure | Unknown {
  return outcome.kind === "failure" ? failure(outcome.reason, `${step} ${outcome.message}`) : unknownOutcome(`${step} ${outcome.cause}`);
}

/**
 * Makes each turn of a group apply the journal that stayed in it.
 *
 * The function of `guardGroupTurns` reads the journal of the group from the
 * stores that left it, so that a journal is applied by the stores that own
 * its records, whatever the stores of the operation of the turn are.
 */
function watchTurns(): void {
  if (watching) return;
  watching = true;
  guardGroupTurns(async (id: string): Promise<Outcome<void>> => {
    const stores = left.get(id);
    if (stores === undefined) return success(undefined);
    const read = await readCommitJournal(stores.records, id);
    if (!read.ok) {
      // The journal is not there any more: another turn or the start of a gateway applied it.
      if (isAbsent(read)) {
        left.delete(id);
        return success(undefined);
      }
      return read;
    }
    if (read.value === null) {
      left.delete(id);
      return success(undefined);
    }
    return applyCommitJournal(stores, read.value);
  });
}

/** Applies a journal: the writes of the header of this module, each of which gives the same state when it runs again. */
async function apply(stores: CommitJournalStores, journal: CommitJournal): Promise<Outcome<void>> {
  const saved = await stores.groups.save(journal.group);
  if (!saved.ok) return saved;

  if (journal.chat !== null) {
    const settled = await stores.chats.save(journal.chat);
    if (!settled.ok) return settled;
  }

  for (const item of journal.keyPackages) {
    const marked = await stores.pool.setState({ ...item, state: "used" });
    // A key package that is gone is marked already: the removal of its device took it with the pending events of the device.
    if (!marked.ok && !isAbsent(marked)) return marked;
  }

  const log = openEventLog(stores.records);
  const confirmations = openConfirmationLog(stores.records);
  for (const { event, receivers } of journal.events) {
    if (event.kind !== "commit" && event.kind !== "welcome") return invalidJournal();
    const logged = await log.holds(event.groupId, event.number);
    if (!logged.ok) return logged;
    if (logged.value) continue;

    // An event that no member waits for keeps no copy.
    if (receivers.length === 0) continue;
    let confirmed = false;
    for (const receiver of receivers) {
      const known = await confirmations.confirmed(event.groupId, receiver.member, event.number);
      if (!known.ok) return known;
      if (known.value) {
        confirmed = true;
        break;
      }
    }
    // The event was delivered and its record went with its last pending event (GTW-19).
    if (confirmed) continue;

    for (const receiver of receivers) {
      const pending = await pendingEventOf(stores.records, receiver.account, receiver.member, event.groupId, event.number);
      if (pending.ok) continue;
      if (!isAbsent(pending)) return pending;
      const added = await addPendingGroupEventOf(stores.records, receiver.account, receiver.member, {
        groupId: event.groupId,
        number: event.number,
        kind: event.kind,
      });
      if (!added.ok) return added;
    }
    const written = await log.put(event);
    if (!written.ok) return written;
  }

  return stores.records.remove(JOURNAL_KIND, journal.group.id);
}

/**
 * Reads the journal of a group.
 *
 * A record that is not there gives the failure `not_found` of the store. A
 * record that is not a journal is written to the log of the gateway, without
 * its content, and gives `success(null)`: it is not applied.
 */
async function readCommitJournal(records: RecordStore, id: string): Promise<Outcome<CommitJournal | null>> {
  const read = await records.read(JOURNAL_KIND, id);
  if (!read.ok) return read;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.value);
  } catch {
    parsed = null;
  }
  if (!isJournal(parsed, id)) {
    logEvent("error", "commit_journal_corrupt", { groupId: id });
    return success(null);
  }
  return success(parsed);
}

/**
 * Tells whether a value is the journal of the group `id`.
 *
 * The check is the check of every store of the gateway: each record of the
 * journal is a record of its kind, each event is an event of the group, no
 * number is used twice, and each receiver is a member with its account.
 */
function isJournal(value: unknown, id: string): value is CommitJournal {
  if (!isRecord(value)) return false;
  const group = groupRecordOf(value.group);
  if (group === null || group.id !== id) return false;
  if (value.chat !== null) {
    const chat = chatRecordOf(value.chat);
    if (chat === null || chat.groupId !== id) return false;
  }
  if (!Array.isArray(value.keyPackages) || !value.keyPackages.every(isKeyPackage)) return false;
  if (!Array.isArray(value.events)) return false;

  const numbers = new Set<number>();
  for (const entry of value.events) {
    if (!isRecord(entry) || !Array.isArray(entry.receivers)) return false;
    const event = readEvent(entry.event);
    if (event === null || event.groupId !== id || !JOURNAL_EVENT_KINDS.has(event.kind)) return false;
    if (numbers.has(event.number)) return false;
    numbers.add(event.number);
    for (const receiver of entry.receivers) {
      if (!isRecord(receiver) || typeof receiver.account !== "string" || typeof receiver.member !== "string") return false;
      if (!isName(receiver.account) || !isName(receiver.member)) return false;
    }
  }
  return true;
}

/** Tells whether a value is a key package: the store of the pool checks its names and its state before it writes it. */
function isKeyPackage(value: unknown): value is KeyPackage {
  if (!isRecord(value)) return false;
  const { id, account, deviceId, leaf, signatureKey, state, taker, mls } = value;
  return (
    typeof id === "string" &&
    typeof account === "string" &&
    typeof deviceId === "string" &&
    typeof leaf === "string" &&
    typeof signatureKey === "string" &&
    typeof state === "string" &&
    (taker === null || typeof taker === "string") &&
    (mls === null || typeof mls === "string")
  );
}

/** Whether an outcome is the failure of a record that is not there. */
function isAbsent(outcome: Failure | Unknown): boolean {
  return outcome.kind === "failure" && outcome.reason === "not_found";
}

/** The reason of an outcome that is not a success. */
function reasonOf(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.reason : outcome.cause;
}

function invalidJournal(): Failure {
  return failure("invalid", "The journal of a commit is not a journal of a commit.");
}

/** A name that is a whole segment of the key of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
