/**
 * The order of the group events, the confirmations of the members and the
 * frame that tells a member the pending changes of its group.
 *
 * A group event is a commit, a welcome or an application message. The gateway
 * gives each event of a group a number in the order of acceptance, and it
 * sends the events of a group to each member in the order of the numbers. It
 * holds no key of a group: an event keeps the text that the member sent, and
 * this module reads no byte of that text and keeps no key of a group.
 *
 * ## The record of an event
 *
 * One event is one record of the `RecordStore` with the kind `group-event`
 * and the identifier `<group>/<number>`. The value of the record is the JSON
 * text of a `GroupEvent`. The numbers of a group start at 1.
 *
 * The number that was given last is one record of the kind
 * `group-event-number` with the identifier of the group, and its value is the
 * number as text. The gateway keeps a message only until its last pending
 * event is gone (section 4.8 of the specification of groups), so the records
 * of the events can go, and the next number of a group must not depend on
 * them. The record of the number is written before the event: when a write
 * fails or the process stops between the two records, a number that no event
 * holds stays free, and a later event never takes the number of an event that
 * exists. A group whose record of the number is gone starts again at 1.
 *
 * The appends of one group run one after the other, so that two events that
 * are accepted at the same moment get two different numbers. The numbers of a
 * group are in the records of the data directory, so a restart of the gateway
 * keeps them. The reservations of the numbers of one group run one after the
 * other as well, and a reservation takes its numbers in the turn of the group
 * (`withGroupLock` of `src/groups/groups.ts`), like every append: no event of
 * the group takes a number between a reservation and the events that are
 * written for it.
 *
 * ## The confirmation of an event
 *
 * A commit or a welcome is a barrier: the gateway sends it to a member only
 * when the member has confirmed every earlier event of the group. One
 * confirmation is one record of the `RecordStore` with the kind
 * `group-confirmation` and the identifier `<group>/<member>/<number>`, whose
 * value is the number as text. `confirm` records a number that a member
 * confirmed, `confirmed` tells whether the member confirmed the event of one
 * number, and `ready` tells whether the member confirmed every event of
 * the group whose number is below the number of the barrier.
 *
 * The log keeps no copy of an event and reads no event: a confirmation is a
 * number that a member gave, and an event whose record is gone is no longer an
 * event of the group, so it holds no barrier. The log cannot tell which events
 * a member was sent: a member that joined a group after an event has not
 * confirmed it and does not confirm it later, so a caller asks `ready` for the
 * events that the member received, or `confirmed` for each of them.
 *
 * ## The `group_sync` frame
 *
 * `groupSyncFrame` builds the frame that tells a member the pending changes of
 * its group. The frame has the keys `group_id`, `epoch`, `additions` and
 * `removals`, and it carries no key package: a member takes the key package of
 * a pending member from the directory of its account.
 *
 * An addition is an object with the keys `account` and `device_id`, as section
 * 4.7 of the specification of groups says. A caller that passes the device
 * identifier of a pending member as a text gets that text in the frame, which
 * is the shape this function had at first. A removal is the leaf of a pending
 * removal. The specification names the number of a leaf, and the gateway holds
 * no ratchet tree: it knows a leaf by the name under which the record of the
 * group holds the member, the device identifier of a client device or
 * `service:<account>` for a service, and that name is what the frame carries.
 */

import { failure, success, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";
import type { GroupRecord } from "./groups.ts";

export interface GroupEvent {
  groupId: string;
  number: number;
  kind: string;
  epoch: number;
  sender: string;
  payload: string;
}

export interface EventLog {
  append(group: string, kind: string, epoch: number, sender: string, payload: string): Promise<Outcome<GroupEvent>>;
  /**
   * Reserves the next `count` numbers of a group and gives the first of them.
   *
   * The record of the number that was given last holds the last of the reserved numbers before the function
   * answers, so that no later event of the group takes a reserved number, whatever becomes of the events that
   * the numbers are reserved for. A number that no event holds stays free.
   */
  reserve(group: string, count: number): Promise<Outcome<number>>;
  /** Writes an event that holds a number of its group, without reading the number that was given last. */
  put(event: GroupEvent): Promise<Outcome<void>>;
  /** Tells whether the log holds the event of a number of a group. */
  holds(group: string, number: number): Promise<Outcome<boolean>>;
  of(group: string): Promise<Outcome<GroupEvent[]>>;
}

export interface ConfirmationLog {
  confirm(group: string, member: string, number: number): Promise<Outcome<void>>;
  confirmed(group: string, member: string, number: number): Promise<Outcome<boolean>>;
  ready(group: string, member: string, number: number): Promise<Outcome<boolean>>;
}

/** The kind of the record of a group event in the record store. */
const EVENT_RECORD_KIND = "group-event";

/** The kind of the record that holds the number that was given last to an event of a group. */
const NUMBER_RECORD_KIND = "group-event-number";

/** The kind of the record of the confirmation of an event by a member. */
const CONFIRMATION_RECORD_KIND = "group-confirmation";

/** The kinds of a group event (Table 3 of the specification of messaging). */
const EVENT_KINDS: ReadonlySet<string> = new Set(["message", "commit", "welcome"]);

/** The appends that run at this moment, by record store and by group. */
const appends = new WeakMap<RecordStore, Map<string, Promise<void>>>();

/**
 * Opens the log of the group events over a record store.
 *
 * The log keeps no event in memory: every method reads the records of the
 * record store, so a restart of the gateway keeps the events and the numbers
 * of the groups. It keeps no key of a group.
 *
 * `append` gives the next number of the group and writes the event. `of`
 * reads the events of a group in the order of their numbers and gives an
 * empty list for a group without an event. `holds` tells whether the record
 * of one event is there. `reserve` gives the next numbers
 * of a group to a caller that writes the events itself, as the journal of a
 * commit does (`src/groups/journal.ts`): it writes the record of the number
 * and no event, and the caller writes each event later with `put`, which
 * keeps the number of the event it is given. A reserved number whose event
 * is never written stays free, and no later event takes it.
 */
export function openEventLog(records: RecordStore): EventLog {
  return {
    append(group: string, kind: string, epoch: number, sender: string, payload: string): Promise<Outcome<GroupEvent>> {
      if (!isName(group) || !EVENT_KINDS.has(kind) || !isEpoch(epoch) || !isName(sender) || typeof payload !== "string") {
        return Promise.resolve(invalidEvent());
      }
      return serialized(records, group, () => appendEvent(records, group, kind, epoch, sender, payload));
    },

    reserve(group: string, count: number): Promise<Outcome<number>> {
      if (!isName(group) || !Number.isSafeInteger(count) || count < 1) return Promise.resolve(invalidReservation());
      return serialized(records, group, () => reserveNumbers(records, group, count));
    },

    put(event: GroupEvent): Promise<Outcome<void>> {
      if (!isEvent(event)) return Promise.resolve(invalidEvent());
      return records.write(EVENT_RECORD_KIND, eventKey(event.groupId, event.number), JSON.stringify(event));
    },

    async holds(group: string, number: number): Promise<Outcome<boolean>> {
      if (!isName(group) || !isNumber(number)) return invalidName();
      const record = await records.read(EVENT_RECORD_KIND, eventKey(group, number));
      if (record.ok) return success(true);
      if (record.kind === "failure" && record.reason === "not_found") return success(false);
      return record;
    },

    of(group: string): Promise<Outcome<GroupEvent[]>> {
      if (!isName(group)) return Promise.resolve(invalidName());
      return eventsOf(records, group);
    },
  };
}

/**
 * Opens the log of the confirmations of the members over a record store.
 *
 * The log keeps no confirmation in memory: every method reads the records of
 * the record store, so a restart of the gateway keeps the confirmations.
 *
 * `confirm` records the number that a member confirmed. `confirmed` tells
 * whether the member confirmed the event of the given number: it is `false`
 * for an event that the member did not confirm, whatever the reason is, and it
 * reads no event of the group. `ready` tells whether the member confirmed
 * every event of the group whose number is below the given number: it is
 * `true` for the number 1 and for a group without an earlier event, and it
 * does not depend on the event of the number itself.
 */
export function openConfirmationLog(records: RecordStore): ConfirmationLog {
  return {
    confirm(group: string, member: string, number: number): Promise<Outcome<void>> {
      if (!isName(group) || !isName(member) || !isNumber(number)) return Promise.resolve(invalidConfirmation());
      return records.write(CONFIRMATION_RECORD_KIND, confirmationKey(group, member, number), String(number));
    },

    async confirmed(group: string, member: string, number: number): Promise<Outcome<boolean>> {
      if (!isName(group) || !isName(member) || !isNumber(number)) return invalidConfirmation();
      const record = await records.read(CONFIRMATION_RECORD_KIND, confirmationKey(group, member, number));
      if (record.ok) return success(true);
      if (record.kind === "failure" && record.reason === "not_found") return success(false);
      return record;
    },

    async ready(group: string, member: string, number: number): Promise<Outcome<boolean>> {
      if (!isName(group) || !isName(member) || !isNumber(number)) return invalidConfirmation();
      const events = await eventsOf(records, group);
      if (!events.ok) return events;
      for (const event of events.value) {
        if (event.number >= number) break;
        const confirmed = await records.read(CONFIRMATION_RECORD_KIND, confirmationKey(group, member, event.number));
        if (confirmed.ok) continue;
        if (confirmed.kind === "failure" && confirmed.reason === "not_found") return success(false);
        return confirmed;
      }
      return success(true);
    },
  };
}

/** A pending member of a group in a `group_sync` frame: its account and its device identifier. */
export interface SyncAddition {
  account: string;
  device_id: string;
}

/**
 * Builds the `group_sync` frame of a group.
 *
 * The frame carries the identifier of the group, its epoch, the pending
 * members in `additions` and the leaves of the pending removals in `removals`.
 * An addition is an object with the keys `account` and `device_id`, or the
 * device identifier of the pending member when the caller passes a text. It
 * carries no key package, and the lists are copies of the arguments: an object
 * of the additions is copied as well, so that a later change of an argument
 * does not change the frame.
 */
export function groupSyncFrame(
  record: GroupRecord,
  additions: readonly (string | SyncAddition)[],
  removals: readonly string[],
): object {
  return {
    type: "group_sync",
    group_id: record.id,
    epoch: record.epoch,
    additions: additions.map((addition) => (typeof addition === "string" ? addition : { account: addition.account, device_id: addition.device_id })),
    removals: [...removals],
  };
}

/** Writes the event that takes the next number of its group. */
async function appendEvent(
  records: RecordStore,
  group: string,
  kind: string,
  epoch: number,
  sender: string,
  payload: string,
): Promise<Outcome<GroupEvent>> {
  const reserved = await reserveNumbers(records, group, 1);
  if (!reserved.ok) return reserved;

  const event: GroupEvent = { groupId: group, number: reserved.value, kind, epoch, sender, payload };
  const written = await records.write(EVENT_RECORD_KIND, eventKey(group, event.number), JSON.stringify(event));
  if (!written.ok) return written;
  return success(event);
}

/**
 * Writes the record of the number that was given last to an event of a group, so that it holds the next `count`
 * numbers, and gives the first of them.
 *
 * The record is written before any event is, as it always was: a number that no event holds stays free, and a
 * later event never takes the number of an event that exists.
 */
async function reserveNumbers(records: RecordStore, group: string, count: number): Promise<Outcome<number>> {
  const last = await lastNumber(records, group);
  if (!last.ok) return last;

  const number = last.value + 1;
  const end = last.value + count;
  if (!isNumber(end)) return corruptNumber();
  const counted = await records.write(NUMBER_RECORD_KIND, group, String(end));
  if (!counted.ok) return counted;
  return success(number);
}

/** Reads the number that was given last to an event of a group: 0 for a group without an event. */
async function lastNumber(records: RecordStore, group: string): Promise<Outcome<number>> {
  const read = await records.read(NUMBER_RECORD_KIND, group);
  if (!read.ok) {
    return read.kind === "failure" && read.reason === "not_found" ? success(0) : read;
  }
  const number = parseNumber(read.value);
  return number === null ? corruptNumber() : success(number);
}

/** Reads the events of a group in the order of their numbers. */
async function eventsOf(records: RecordStore, group: string): Promise<Outcome<GroupEvent[]>> {
  const ids = await records.list(EVENT_RECORD_KIND);
  if (!ids.ok) return ids;

  const events: GroupEvent[] = [];
  for (const id of ids.value) {
    if (!id.startsWith(`${group}/`)) continue;
    const read = await records.read(EVENT_RECORD_KIND, id);
    if (!read.ok) {
      // The record went between the list and the read.
      if (read.kind === "failure" && read.reason === "not_found") continue;
      return read;
    }
    const event = parseEvent(read.value);
    if (event === null || eventKey(event.groupId, event.number) !== id) return corruptEvent();
    events.push(event);
  }
  // The list of the store is in the order of the texts of the identifiers,
  // where the number 10 comes before the number 2.
  events.sort((first, second) => first.number - second.number);
  return success(events);
}

/**
 * Runs the appends of one group one after the other.
 *
 * The entry of a group stays in the map while an append of that group runs,
 * and a later append waits for the append before it. The map belongs to one
 * record store, so two logs of one store give one number to each event.
 */
function serialized<T>(records: RecordStore, group: string, run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const locks = appends.get(records) ?? new Map<string, Promise<void>>();
  appends.set(records, locks);
  const result = (locks.get(group) ?? Promise.resolve()).then(run);
  const done = result.then(settled, settled);
  locks.set(group, done);
  void done.then(() => {
    // A later append has its own entry, which stays until that append is done.
    if (locks.get(group) === done) locks.delete(group);
  });
  return result;
}

/** The value of an append that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/** The key of the record of an event: the group, the character `/` and the number. */
function eventKey(group: string, number: number): string {
  return `${group}/${number}`;
}

/** The key of the record of a confirmation: the group, the member and the number. */
function confirmationKey(group: string, member: string, number: number): string {
  return `${group}/${member}/${number}`;
}

/** The event of the text of a record, or `null` if the text is not the record of an event. */
function parseEvent(value: string): GroupEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return readEvent(parsed);
}

/** The event of a value that was read from a record, or `null` if the value is not an event. */
export function readEvent(parsed: unknown): GroupEvent | null {
  if (!isRecord(parsed)) return null;
  const { groupId, number, kind, epoch, sender, payload } = parsed;
  if (typeof groupId !== "string" || !isName(groupId)) return null;
  if (typeof number !== "number" || !isNumber(number)) return null;
  if (typeof kind !== "string" || !EVENT_KINDS.has(kind)) return null;
  if (typeof epoch !== "number" || !isEpoch(epoch)) return null;
  if (typeof sender !== "string" || !isName(sender)) return null;
  if (typeof payload !== "string") return null;
  return { groupId, number, kind, epoch, sender, payload };
}

/** Tells whether a value can be stored as an event. */
function isEvent(event: GroupEvent): boolean {
  return readEvent({ ...event }) !== null;
}

/** The number of a text that holds nothing but digits, or `null` if the text is not a number. */
function parseNumber(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return isNumber(number) ? number : null;
}

/** A name that is a whole segment of the key of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

/** Tells whether a value is the epoch of an event: a whole number that is not negative. */
function isEpoch(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Tells whether a value is the number of an event: a whole number that is not below 1. */
function isNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function invalidEvent(): ReturnType<typeof failure> {
  return failure(
    "invalid",
    "A group event needs a group and a sender that are not empty and hold no character /, a kind that is message, commit or welcome, an epoch that is not negative and a text.",
  );
}

function invalidReservation(): ReturnType<typeof failure> {
  return failure("invalid", "A reservation needs a group that is not empty and holds no character /, and a number of numbers that is not below 1.");
}

function invalidName(): ReturnType<typeof failure> {
  return failure("invalid", "The identifier of a group must not be empty and must not hold the character /.");
}

function invalidConfirmation(): ReturnType<typeof failure> {
  return failure(
    "invalid",
    "A confirmation needs a group and a member that are not empty and hold no character /, and a number that is not below 1.",
  );
}

function corruptEvent(): ReturnType<typeof failure> {
  return failure("corrupt", "A group event record of the data directory is not a group event record.");
}

function corruptNumber(): ReturnType<typeof failure> {
  return failure("corrupt", "The record of the number of a group is not a number.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
