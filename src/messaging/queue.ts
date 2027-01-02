/**
 * The queue of the pending events and the sequence numbers of the topics.
 *
 * ## The record of a pending event
 *
 * One pending event is one record of the `RecordStore` with the kind
 * `pending-event` and the identifier `<account>/<deviceId>/<groupId>/<number>`.
 * The value of the record is the JSON text of a `PendingEvent`. The record
 * holds the identifier of the message and no text of the message: the queue
 * keeps no copy of a message.
 *
 * A member is a client device or a service. The `deviceId` of the event of a
 * member is the name under which the record of the group holds the member: the
 * device identifier of a client device, or `service:<account>` for a service.
 * The `account` of the event is the account of the member: the account of the
 * token of a service, the one account of a group of one account, or the
 * account of the device record of the member in a group of two accounts.
 *
 * ## The events of a commit and of a welcome
 *
 * A commit and a welcome are group events as well, and the queue holds one
 * pending event of them for each member that must receive them. Such an event
 * has no message: its record holds the account, the member, the group, the
 * number of the event and the kind `commit` or `welcome`, and nothing else. It
 * has no message identifier, no topic and no sequence number, and it does not
 * expire, because losing a commit would shut a member out of the group:
 * `removeExpiredEvents` never removes it.
 *
 * `addPendingGroupEvent` writes such an event. Without a `member` it writes
 * one event for each member of the record, which is what a commit does, and
 * with a `member` it writes one event for that member only, which is what a
 * welcome does for the new member. `addPendingGroupEventOf` writes the event
 * of one member whose account is known, and `memberAccounts` gives the
 * account of each of the given members: the journal of a commit
 * (`src/groups/journal.ts`) reads the accounts before it writes anything and
 * writes the event of each member afterwards.
 *
 * `PendingEvent` keeps its shape for a commit and a welcome, so that a reader
 * of the queue reads the fields of every pending event in the same way: a
 * `PendingGroupEvent` is a `PendingEvent` with a `kind`, whose `messageId` and
 * `topic` are the empty text, whose `sequence` is 0 and whose `expiresAt` is
 * `Number.POSITIVE_INFINITY`. The record of such an event holds none of these
 * four values. `pendingEventsOf`, `pendingEventOf`, `removePendingEvent` and
 * `removePendingEventsOfDevice` treat it like any other pending event.
 *
 * ## The events of a member
 *
 * `pendingEventsOf` reads the events of one member in the order of the event
 * numbers of each group, and the groups follow each other in the order of
 * their identifiers. A member without an event gets the failure `not_found`.
 * An event stays in the queue until a receipt removes it, and a message event
 * stays until the message expires.
 *
 * ## The sequence numbers
 *
 * Each group and topic has its own sequence numbers, which start at 1. The
 * number that was given last is one record of the kind `topic-sequence` with
 * the identifier `<groupId>/<topic>`, and its value is the number as text. The
 * record of the number does not depend on the pending events, so a message
 * whose events are gone keeps its number and a later message gets the next
 * one. A gap in the numbers shows a message that the queue no longer holds.
 *
 * ## The removal of a pending event
 *
 * `removePendingEventsOfDevice` removes the pending events of one device,
 * `removeExpiredEvents` removes the events whose message expired, and
 * `removePendingEvent` removes the one event of a member, a group and a
 * number, which is what the receipt of the member removes. No other function
 * of this module removes a pending event.
 *
 * `pendingEventOf` reads the one event of a member, a group and a number, so
 * that a caller tells whether that event is in the queue without reading the
 * whole queue of the member.
 */

import type { GroupRecord } from "../groups/groups.ts";
import { failure, success, unknown, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface PendingEvent {
  account: string;
  deviceId: string;
  groupId: string;
  number: number;
  messageId: string;
  topic: string;
  sequence: number;
  expiresAt: number;
}

/**
 * A pending event of a commit or of a welcome.
 *
 * The event has no message: the `kind` is `commit` or `welcome`, the
 * `messageId` and the `topic` are the empty text, the `sequence` is 0 and the
 * `expiresAt` is `Number.POSITIVE_INFINITY`, because such an event does not
 * expire. The record of the event holds the account, the member, the group,
 * the number and the kind, and none of the four values of a message.
 */
export interface PendingGroupEvent extends PendingEvent {
  kind: "commit" | "welcome";
}

/** The event of a commit or of a welcome that enters the queue. */
export interface GroupEventToQueue {
  groupId: string;
  number: number;
  kind: "commit" | "welcome";
}

/** The kind of the record of a pending event in the record store. */
const RECORD_KIND = "pending-event";

/** The kind of the record that holds the sequence number that was given last to a group and a topic. */
const SEQUENCE_RECORD_KIND = "topic-sequence";

/** The kind of the record of a device in the record store, whose identifier is `<account>/<deviceId>`. */
const DEVICE_RECORD_KIND = "device";

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The kinds of the pending events that are no message. */
const GROUP_EVENT_KINDS: ReadonlySet<string> = new Set(["commit", "welcome"]);

/** The expiry time of a pending event that does not expire: a commit or a welcome. */
const NEVER = Number.POSITIVE_INFINITY;

/** The calls of `nextSequence` that run at this moment, by record store and by group and topic. */
const sequences = new WeakMap<RecordStore, Map<string, Promise<void>>>();

/**
 * Writes one pending event for each member of a group and gives the number of
 * written events.
 *
 * The events are those of the members that the `record` holds at the time of
 * the call: a member that joins the group later gets no event of this message.
 * The `account` and the `deviceId` of the `event` are not used, because each
 * written event carries the account and the name of its own member.
 *
 * A member that is a service gets the account of its name. A member that is a
 * client device gets the one account of a group of one account. In a group of
 * two accounts the device identifiers of the accounts are not told apart by
 * the record of the group, so the account of the member is the account of its
 * device record: a member whose device is not a device of an account of the
 * group, a device that was removed, gets no event.
 *
 * The events are written one after the other, and each one is in the record
 * store before the function answers. A write that fails ends the function
 * with the failure of the store: the events that were written before it stay
 * in the queue, and a later call with the same event writes them again.
 */
export async function addPendingEvent(
  records: RecordStore,
  record: GroupRecord,
  event: PendingEvent,
): Promise<Outcome<number>> {
  if (!isPendingEvent(event) || event.groupId !== record.id) return invalidEvent();

  const accounts = await memberAccounts(records, record, [...new Set(record.members)]);
  if (!accounts.ok) return accounts;

  let written = 0;
  for (const [member, account] of accounts.value) {
    const pending: PendingEvent = {
      account,
      deviceId: member,
      groupId: event.groupId,
      number: event.number,
      messageId: event.messageId,
      topic: event.topic,
      sequence: event.sequence,
      expiresAt: event.expiresAt,
    };
    const outcome = await records.write(RECORD_KIND, eventKey(pending.account, pending.deviceId, pending.groupId, pending.number), JSON.stringify(pending));
    if (!outcome.ok) return outcome;
    written += 1;
  }
  return success(written);
}

/**
 * Writes the pending event of a commit or of a welcome and gives the number of
 * written events.
 *
 * Without a `member`, the function writes one event for each member of the
 * `record`: the caller passes the record of the group as it was before the
 * commit, so that the committer and a member that the commit removes receive
 * the commit, and a member that the commit adds does not. With a `member`, it
 * writes one event for that member only, which is the welcome of a new member.
 * A `member` that is not a member of the record is written as well, because a
 * welcome goes to a member that the commit adds.
 *
 * The `event` is the group, the number and the kind of the group event. The
 * account of each written event is found as `addPendingEvent` finds it: a
 * member whose account cannot be found, a device that was removed from a group
 * of two accounts, gets no event.
 *
 * The events are written one after the other, and each one is in the record
 * store before the function answers. A write that fails ends the function
 * with the failure of the store: the events that were written before it stay
 * in the queue, and a later call with the same event writes them again. An
 * event of a group and a number that is in the queue is replaced by the call.
 */
export async function addPendingGroupEvent(
  records: RecordStore,
  record: GroupRecord,
  event: GroupEventToQueue,
  member?: string,
): Promise<Outcome<number>> {
  if (!isName(event.groupId) || event.groupId !== record.id || !isNumber(event.number) || !GROUP_EVENT_KINDS.has(event.kind)) {
    return invalidGroupEvent();
  }

  const accounts = await memberAccounts(records, record, member === undefined ? [...new Set(record.members)] : [member]);
  if (!accounts.ok) return accounts;

  let written = 0;
  for (const [name, account] of accounts.value) {
    const outcome = await addPendingGroupEventOf(records, account, name, event);
    if (!outcome.ok) return outcome;
    written += 1;
  }
  return success(written);
}

/**
 * Writes the pending event of a commit or of a welcome for one member and
 * gives the number of written events, which is 1.
 *
 * The `account` and the `member` are those of the member that gets the event.
 * An event of a group and a number that is in the queue of the member is
 * replaced by the call, as `addPendingGroupEvent` replaces it.
 */
export async function addPendingGroupEventOf(
  records: RecordStore,
  account: string,
  member: string,
  event: GroupEventToQueue,
): Promise<Outcome<number>> {
  if (!isName(account) || !isName(member) || !isName(event.groupId) || !isNumber(event.number) || !GROUP_EVENT_KINDS.has(event.kind)) {
    return invalidGroupEvent();
  }
  const pending = { account, deviceId: member, groupId: event.groupId, number: event.number, kind: event.kind };
  const outcome = await records.write(RECORD_KIND, eventKey(pending.account, pending.deviceId, pending.groupId, pending.number), JSON.stringify(pending));
  return outcome.ok ? success(1) : outcome;
}

/**
 * Gives the pending event of a commit or of a welcome as it is in the queue.
 *
 * The record of such an event holds the account, the member, the group, the
 * number and the kind, and the event in the queue has the shape of every
 * pending event: no message identifier, no topic, the sequence 0 and an
 * expiry time that is never reached.
 */
export function pendingGroupEvent(account: string, deviceId: string, groupId: string, number: number, kind: "commit" | "welcome"): PendingGroupEvent {
  return { account, deviceId, groupId, number, kind, messageId: "", topic: "", sequence: 0, expiresAt: NEVER };
}

/** Tells whether a pending event is the event of a commit or of a welcome. */
export function isPendingGroupEvent(event: PendingEvent): event is PendingGroupEvent {
  return "kind" in event && (event.kind === "commit" || event.kind === "welcome");
}

/**
 * Reads the account of each of the given members of a group, in the order of
 * the members.
 *
 * A member that is a service gets the account of its name. A member that is a
 * client device gets the one account of a group of one account. In a group of
 * two accounts the account of the member is the account of its device record,
 * and a member whose device is not a device of an account of the group is not
 * in the result. A chat is like a group of two accounts whatever the number
 * of its accounts: the record of the group of a chat holds the accounts that
 * did not leave it, and the leaf of an account that left is still a member
 * until a commit removes it, so the account of a leaf of a chat is always the
 * account of its device record. A member whose name is empty or holds the
 * character `/` gives `failure("invalid", ...)`.
 */
export async function memberAccounts(records: RecordStore, record: GroupRecord, members: string[]): Promise<Outcome<Map<string, string>>> {
  for (const member of members) {
    if (!isName(member)) return invalidMember();
  }

  let devices: Map<string, string> | null = null;
  const accounts = new Map<string, string>();
  for (const member of members) {
    let account: string | null;
    if (member.startsWith(SERVICE_MEMBER)) {
      const named = member.slice(SERVICE_MEMBER.length);
      account = isName(named) ? named : null;
    } else if (record.accounts.length === 1 && record.kind !== "chat") {
      account = record.accounts[0] ?? null;
    } else {
      if (devices === null) {
        const listed = await deviceAccounts(records, record.accounts);
        if (!listed.ok) return listed;
        devices = listed.value;
      }
      account = devices.get(member) ?? null;
    }
    if (account === null) continue;
    accounts.set(member, account);
  }
  return success(accounts);
}

/**
 * Gives the account of one member of a group, or `null` when the group holds
 * no account for the member.
 *
 * The account is found as `addPendingEvent` finds it: a service gets the
 * account of its name, a client device gets the one account of a group of one
 * account, and in a group of several accounts the account of the device of
 * the member. A member whose account cannot be found, a device that was
 * removed from a group of several accounts, gives `null`. A member whose name
 * is empty or holds the character `/` gives `failure("invalid", ...)`.
 *
 * The function reads the names of the records of the devices and no record of
 * a device, and it writes nothing.
 */
export async function accountOfMember(records: RecordStore, record: GroupRecord, member: string): Promise<Outcome<string | null>> {
  const accounts = await memberAccounts(records, record, [member]);
  if (!accounts.ok) return accounts;
  return success(accounts.value.get(member) ?? null);
}

/**
 * Lists the identifiers of the records of the pending events.
 *
 * A caller that reads the pending events of several members lists the queue
 * one time with this function and reads the events of each member with
 * `pendingEventsOfIds`, so that the members share one listing.
 */
export async function pendingEventIds(records: RecordStore): Promise<Outcome<string[]>> {
  return records.list(RECORD_KIND);
}

/**
 * Reads the pending events of one member in one group, in the order of the
 * event numbers, from the identifiers that `pendingEventIds` gave.
 *
 * Only the records of the member in the group are read. A record that went
 * between the listing and its read is no pending event of the member any
 * more. A record that cannot be read, that is not a pending event or whose
 * identifier is not the identifier of its event gives the failure of the
 * store or `corrupt`.
 */
export async function pendingEventsOfIds(
  records: RecordStore,
  ids: readonly string[],
  account: string,
  deviceId: string,
  groupId: string,
): Promise<Outcome<PendingEvent[]>> {
  const prefix = `${account}/${deviceId}/${groupId}/`;
  const events: PendingEvent[] = [];
  for (const id of ids) {
    if (!id.startsWith(prefix)) continue;
    const read = await records.read(RECORD_KIND, id);
    if (!read.ok) {
      // A receipt or the expiry removed the record after the listing.
      if (read.kind === "failure" && read.reason === "not_found") continue;
      return read;
    }
    const event = parsePendingEvent(read.value);
    if (event === null || eventKey(event.account, event.deviceId, event.groupId, event.number) !== id) return corruptEvent();
    events.push(event);
  }
  events.sort((first, second) => first.number - second.number);
  return success(events);
}

/**
 * Reads the pending events of one member in the order of the event numbers of
 * each group.
 *
 * The groups follow each other in the order of their identifiers. A member
 * without an event gets `failure("not_found", "There is no pending event of
 * this member.")`, and a member whose account or name is empty or holds the
 * character `/` has no record and gets that failure too.
 */
export async function pendingEventsOf(
  records: RecordStore,
  account: string,
  deviceId: string,
): Promise<Outcome<PendingEvent[]>> {
  const ids = await records.list(RECORD_KIND);
  if (!ids.ok) return ids;

  const prefix = `${account}/${deviceId}/`;
  const events: PendingEvent[] = [];
  for (const id of ids.value) {
    if (!id.startsWith(prefix)) continue;
    const read = await records.read(RECORD_KIND, id);
    if (!read.ok) {
      // A receipt or the expiry removed the record after the list.
      if (read.kind === "failure" && read.reason === "not_found") continue;
      return read;
    }
    const event = parsePendingEvent(read.value);
    if (event === null || eventKey(event.account, event.deviceId, event.groupId, event.number) !== id) {
      return corruptEvent();
    }
    events.push(event);
  }
  if (events.length === 0) return noPendingEvent();
  // The list of the store is in the order of the texts of the identifiers,
  // where the number 10 comes before the number 2.
  events.sort((first, second) => {
    if (first.groupId !== second.groupId) return first.groupId < second.groupId ? -1 : 1;
    return first.number - second.number;
  });
  return success(events);
}

/**
 * Reads the pending event of one member, one group and one number.
 *
 * The function reads the one record whose identifier is the account, the name
 * of the member, the group and the number. An event that is not in the queue
 * gives `failure("not_found", "There is no pending event of this member.")`.
 * A record that is not a pending event gives `failure("corrupt", ...)`, and a
 * failure of the store gives that failure. An account, a member or a group
 * that is empty or holds the character `/`, and a number that is not a whole
 * number that is not below 1, name no record and give
 * `failure("invalid", ...)`.
 *
 * The function writes nothing.
 */
export async function pendingEventOf(
  records: RecordStore,
  account: string,
  deviceId: string,
  groupId: string,
  number: number,
): Promise<Outcome<PendingEvent>> {
  if (!isName(account) || !isName(deviceId) || !isName(groupId) || !isNumber(number)) {
    return failure(
      "invalid",
      "A pending event needs an account, a member and a group that are not empty and hold no character /, and a number that is not below 1.",
    );
  }

  const id = eventKey(account, deviceId, groupId, number);
  const read = await records.read(RECORD_KIND, id);
  if (!read.ok) {
    if (read.kind === "failure" && read.reason === "not_found") return noPendingEvent();
    return read;
  }
  const event = parsePendingEvent(read.value);
  if (event === null || eventKey(event.account, event.deviceId, event.groupId, event.number) !== id) return corruptEvent();
  return success(event);
}

/**
 * Removes the pending event of one member, one group and one number.
 *
 * The function removes the record whose identifier is the account, the name
 * of the member, the group and the number, and it gives `true`. The record of
 * another member has another identifier, so no call removes the event of
 * another member.
 *
 * An event that is gone gives
 * `failure("not_found", "There is no pending event of this member.")`: the
 * record is not there, or another call removed it after the read. A record
 * that is not a pending event gives `failure("corrupt", ...)`, and a failure
 * of the store gives that failure. An account, a member or a group that is
 * empty or holds the character `/`, and a number that is not a whole number
 * that is not below 1, name no record and give `failure("invalid", ...)`.
 *
 * The function gives no `success(false)`: a call that removes nothing is a
 * failure. It writes nothing else: no record of the kind `alert-request` and
 * no text of a message.
 */
export async function removePendingEvent(
  records: RecordStore,
  account: string,
  deviceId: string,
  groupId: string,
  number: number,
): Promise<Outcome<boolean>> {
  const found = await pendingEventOf(records, account, deviceId, groupId, number);
  if (!found.ok) return found;

  const removed = await records.remove(RECORD_KIND, eventKey(account, deviceId, groupId, number));
  if (!removed.ok) {
    // A receipt or the expiry removed the record after the read.
    if (removed.kind === "failure" && removed.reason === "not_found") return noPendingEvent();
    return removed;
  }
  return success(true);
}

/**
 * Gives the next sequence number of a group and a topic and writes it.
 *
 * The numbers of a group and a topic start at 1. The number is in the record
 * store before the function answers, so a restart of the gateway keeps it.
 * The calls for one group and topic run one after the other, so that two
 * messages that are accepted at the same moment get two different numbers.
 */
export function nextSequence(records: RecordStore, groupId: string, topic: string): Promise<Outcome<number>> {
  if (!isName(groupId) || topic === "") return Promise.resolve(invalidSequence());
  return serialized(records, `${groupId}/${topic}`, () => takeNextSequence(records, groupId, topic));
}

/**
 * Removes every pending event of a device and gives the number of removed
 * records.
 *
 * A record of the kind that cannot be read, or that is not a pending event,
 * makes the result `unknown`: the function cannot tell whether the record
 * belongs to the device.
 */
export async function removePendingEventsOfDevice(
  records: RecordStore,
  account: string,
  deviceId: string,
): Promise<Outcome<number>> {
  const ids = await records.list(RECORD_KIND);
  if (!ids.ok) return ids;

  let removed = 0;
  for (const id of ids.value) {
    const read = await records.read(RECORD_KIND, id);
    if (!read.ok) {
      // Another call removed the record after the list.
      if (read.kind === "failure" && read.reason === "not_found") continue;
      return unknown("A record of the kind pending-event cannot be read.");
    }
    const event = parsePendingEvent(read.value);
    if (event === null) return unknown("A record of the kind pending-event is not a pending event.");
    if (event.account !== account || event.deviceId !== deviceId) continue;
    const outcome = await records.remove(RECORD_KIND, id);
    if (!outcome.ok) return outcome;
    removed += 1;
  }
  return success(removed);
}

/**
 * Removes every pending event whose message expired and gives the removed
 * events.
 *
 * An event is expired when its expiry time is before `now`: an event whose
 * expiry time is `now` is still in the queue. The removed events follow each
 * other in the order of the account, the member, the group and the event
 * number.
 *
 * A commit and a welcome do not expire: the function never removes the
 * pending event of a commit or of a welcome, whatever `now` is.
 *
 * The function writes no record besides the removals. It writes no record of
 * the kind `alert-request`, so an expired message asks for no push
 * notification (MSG-30).
 *
 * A record of the kind that cannot be read, or that is not a pending event,
 * makes the result `unknown`: the function cannot tell whether the record is
 * an expired event. A record that a receipt or another call removed after the
 * list is no longer an event of the queue. A removal that fails ends the
 * function with the failure of the store, and the events that were removed
 * before it stay removed.
 */
export async function removeExpiredEvents(records: RecordStore, now: number): Promise<Outcome<PendingEvent[]>> {
  if (!Number.isFinite(now)) return failure("invalid", "The time of the expiry check must be a number of seconds.");

  const ids = await records.list(RECORD_KIND);
  if (!ids.ok) return ids;

  const removed: PendingEvent[] = [];
  for (const id of ids.value) {
    const read = await records.read(RECORD_KIND, id);
    if (!read.ok) {
      // A receipt or another call removed the record after the list.
      if (read.kind === "failure" && read.reason === "not_found") continue;
      return unknown("A record of the kind pending-event cannot be read.");
    }
    const event = parsePendingEvent(read.value);
    if (event === null) return unknown("A record of the kind pending-event is not a pending event.");
    // A commit or a welcome does not expire: it leaves the queue with a receipt or with the removal of its member.
    if (isPendingGroupEvent(event) || event.expiresAt >= now) continue;
    const outcome = await records.remove(RECORD_KIND, id);
    if (!outcome.ok) return outcome;
    removed.push(event);
  }
  // The list of the store is in the order of the texts of the identifiers,
  // where the number 10 comes before the number 2.
  removed.sort((first, second) => {
    if (first.account !== second.account) return first.account < second.account ? -1 : 1;
    if (first.deviceId !== second.deviceId) return first.deviceId < second.deviceId ? -1 : 1;
    if (first.groupId !== second.groupId) return first.groupId < second.groupId ? -1 : 1;
    return first.number - second.number;
  });
  return success(removed);
}

/** Writes the next sequence number of a group and a topic. */
async function takeNextSequence(records: RecordStore, groupId: string, topic: string): Promise<Outcome<number>> {
  const id = `${groupId}/${topic}`;
  const read = await records.read(SEQUENCE_RECORD_KIND, id);
  let last = 0;
  if (!read.ok) {
    if (read.kind !== "failure" || read.reason !== "not_found") return read;
  } else {
    const number = parseNumber(read.value);
    if (number === null) return corruptSequence();
    last = number;
  }

  const next = last + 1;
  if (!isNumber(next)) return corruptSequence();
  const written = await records.write(SEQUENCE_RECORD_KIND, id, String(next));
  if (!written.ok) return written;
  return success(next);
}

/**
 * Reads the account of each device of the given accounts, by the identifiers
 * of the device records.
 */
async function deviceAccounts(records: RecordStore, accounts: string[]): Promise<Outcome<Map<string, string>>> {
  const keys = await records.list(DEVICE_RECORD_KIND);
  if (!keys.ok) return keys;

  const wanted = new Set(accounts);
  const devices = new Map<string, string>();
  for (const key of keys.value) {
    const cut = key.indexOf("/");
    if (cut <= 0 || cut === key.length - 1) continue;
    const account = key.slice(0, cut);
    const deviceId = key.slice(cut + 1);
    if (wanted.has(account)) devices.set(deviceId, account);
  }
  return success(devices);
}

/**
 * Runs the calls of one group and topic one after the other.
 *
 * The entry of a group and topic stays in the map while a call runs, and a
 * later call waits for the call before it. The map belongs to one record
 * store.
 */
function serialized<T>(records: RecordStore, key: string, run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const locks = sequences.get(records) ?? new Map<string, Promise<void>>();
  sequences.set(records, locks);
  const result = (locks.get(key) ?? Promise.resolve()).then(run);
  const done = result.then(settled, settled);
  locks.set(key, done);
  void done.then(() => {
    // A later call has its own entry, which stays until that call is done.
    if (locks.get(key) === done) locks.delete(key);
  });
  return result;
}

/** The value of a call that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/** The identifier of the record of a pending event: the account, the device, the group and the number. */
function eventKey(account: string, deviceId: string, groupId: string, number: number): string {
  return `${account}/${deviceId}/${groupId}/${number}`;
}

function parsePendingEvent(value: string): PendingEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { account, deviceId, groupId, number, kind } = parsed;
  if (typeof account !== "string" || typeof deviceId !== "string") return null;
  if (typeof groupId !== "string" || typeof number !== "number") return null;
  if (!isName(account) || !isName(deviceId)) return null;

  // A record without a kind is the record of a message event.
  if (kind === undefined) {
    const { messageId, topic, sequence, expiresAt } = parsed;
    if (typeof messageId !== "string" || typeof topic !== "string") return null;
    if (typeof sequence !== "number" || typeof expiresAt !== "number") return null;
    const event: PendingEvent = { account, deviceId, groupId, number, messageId, topic, sequence, expiresAt };
    return isPendingEvent(event) ? event : null;
  }

  // A record with the kind `commit` or `welcome` is the record of an event that has no message.
  if (kind !== "commit" && kind !== "welcome") return null;
  if (!isName(groupId) || !isNumber(number)) return null;
  return pendingGroupEvent(account, deviceId, groupId, number, kind);
}

/** Tells whether a value can be stored as a pending event. */
function isPendingEvent(event: PendingEvent): boolean {
  return (
    isName(event.groupId) &&
    isNumber(event.number) &&
    event.messageId !== "" &&
    event.topic !== "" &&
    isNumber(event.sequence) &&
    Number.isFinite(event.expiresAt)
  );
}

/** The number of a text that holds nothing but digits, or `null` if the text is not a number. */
function parseNumber(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return isNumber(number) ? number : null;
}

/** A name that is a whole segment of the identifier of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

/** Tells whether a value is the number of an event or a sequence number: a whole number that is not below 1. */
function isNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function noPendingEvent(): ReturnType<typeof failure> {
  return failure("not_found", "There is no pending event of this member.");
}

function invalidEvent(): ReturnType<typeof failure> {
  return failure(
    "invalid",
    "A pending event needs a group that is not empty and holds no character /, a number and a sequence number that are not below 1, a message identifier, a topic and an expiry time, and its group must be the group of the record.",
  );
}

function invalidGroupEvent(): ReturnType<typeof failure> {
  return failure(
    "invalid",
    "A pending event of a commit or of a welcome needs a group that is not empty and holds no character /, a number that is not below 1 and the kind commit or welcome, and its group must be the group of the record.",
  );
}

function invalidMember(): ReturnType<typeof failure> {
  return failure("invalid", "The name of a member of a group must not be empty and must not hold the character /.");
}

function invalidSequence(): ReturnType<typeof failure> {
  return failure("invalid", "A sequence number needs a group that is not empty and holds no character /, and a topic that is not empty.");
}

function corruptEvent(): ReturnType<typeof failure> {
  return failure("corrupt", "A pending event record of the data directory is not a pending event record.");
}

function corruptSequence(): ReturnType<typeof failure> {
  return failure("corrupt", "The record of the sequence number of a topic is not a number.");
}
