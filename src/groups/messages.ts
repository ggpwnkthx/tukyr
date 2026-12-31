/**
 * The application messages of the members and the records of the gateway.
 *
 * An application message is the encrypted message that a member sends in a
 * group. The member encrypts it with the keys of the current epoch, and the
 * other members decrypt it with the same keys. The gateway holds no key of a
 * group: it checks the group, the epoch, the sender and the size of a message,
 * and it stores the text of the message as it is. This module holds no key of
 * a group, and it decrypts no message.
 *
 * ## The `publish` frame
 *
 * A member sends an application message in a `publish` frame of its session.
 * The frame carries these keys:
 *
 * | Key | Value |
 * | --- | --- |
 * | `group_id` | The identifier of the group. |
 * | `epoch` | The epoch of the group that the message was encrypted for. |
 * | `message` | The base64url text of the application message. |
 *
 * The sender of the message is the member of the `Session`, and no field of
 * the frame names it. A key of the frame that this table does not name is not
 * read, and no key of the frame is stored with the message.
 *
 * ## The checks
 *
 * The checks of `checkApplicationMessage` run in this order, and the first
 * one that fails gives the failure:
 *
 * | Check | Failure |
 * | --- | --- |
 * | the frame is not a `publish` frame | `bad_request` |
 * | there is no group of the identifier | the failure of the store, `not_found` |
 * | the group is broken | `conflict` |
 * | the epoch of the message is not the epoch of the group | `conflict` |
 * | the member of the session is not a member of the group | `forbidden` |
 * | the text of the message is longer than `maxChars` characters | `too_large` |
 *
 * A frame whose keys are not valid is malformed: `group_id` must be a text
 * that is not empty, `epoch` a whole number that is not negative, and
 * `message` a text of the characters of base64url. The gateway does not
 * decode the text of a message, so it checks its characters and not the
 * bytes behind them. The size of a message is the length of its base64url
 * text, so 49152 characters are 36 KiB of bytes.
 *
 * ## The record of a message
 *
 * `storeApplicationMessage` writes one record of the `RecordStore` with the
 * kind `application-message` and the identifier `<group_id>/<message_id>`. The
 * value of the record is the text of the message and nothing else: the
 * gateway keeps the bytes of a message as the member sent them.
 *
 * ## The handler of the `publish` frame
 *
 * `publishHandler` gives the `FrameTable` its handler of the type `publish`.
 * The handler binds the store of the groups, the record store and, when the
 * caller gives it, the log of the group events. It checks the message of the
 * frame with `checkApplicationMessage`, stores it with
 * `storeApplicationMessage` under an identifier that the gateway chooses,
 * and answers a `published` frame with the keys `group_id`, `epoch` and
 * `message_id`. A message that fails a check is not stored, and the failure
 * becomes an `error` frame.
 *
 * This handler is the one of the card M2-S1-T05: it reads a frame that
 * carries the keys `group_id`, `epoch` and `message`, and it queues no
 * pending event for the message. The handler of the type `publish` that the
 * gateway wires is `publishFrameHandler` of `src/messaging/publish.ts`
 * (M2-S2-T08): it reads the keys of a publish request and stores the message
 * with `storeApplicationMessage` before it queues one pending event for each
 * member.
 *
 * `publishHandler` must not be wired beside `publishFrameHandler`, because
 * each would append its own event: one message would get two event numbers.
 * A wiring binds `publishFrameHandler` alone.
 *
 * An accepted message is an event of its group: when the handler has a log,
 * it appends a `message` event with the epoch of the group, the member of the
 * session as sender and the text of the message as payload. The record of the
 * message is written before the event, and a log that cannot write the event
 * gives the failure of the store, while the record of the message is removed
 * again: a message that has no number is not accepted. A handler without a
 * log stores a message that no member receives, so the wiring of the gateway
 * binds the log.
 *
 * The messages of one group take the turn of the group (`withGroupLock` of
 * `src/groups/groups.ts`), together with the commits of the group: a message
 * of an epoch gets its number before the commit that ends the epoch, so that
 * a member processes the events of an epoch before it processes the commit
 * that ends it.
 *
 * ## The copy of a message
 *
 * `removeApplicationMessage` removes the record of one application message.
 * `dropCopiesWhenLast` removes the copies of a message whose last pending
 * event is gone, and `droppingMessageCopies` gives a record store that calls
 * it when a pending event is removed: the data directory keeps no copy of a
 * message after its last pending event is gone (GTW-19). The gateway passes
 * that store to the code that takes a pending event out of the queue: the
 * handler of a `receipt` frame, the removal of the expired events and the
 * removal of the events of a device. `acceptInGroup` of
 * `src/messaging/publish.ts` calls `dropCopiesWhenLast` for a message that
 * gets no pending event at all.
 *
 * A message has up to three records that hold its text: the record of the
 * kind `application-message` of this module, the record of the kind `message`
 * of `src/messaging/publish.ts` and the record of the kind `group-event` of
 * the log of the group events, whose payload is the text of the message. The
 * store removes the three of them. It removes no record of an idempotency
 * key, of a confirmation, of a receipt or of an alert: none of them holds a
 * text of a message.
 *
 * A commit and a welcome hold their text in one record only, the record of
 * the kind `group-event` of the log of the group events. `dropCopiesWhenLast`
 * removes that record when the last pending event of the commit or of the
 * welcome is gone, as it removes the copies of a message: the payload of a
 * commit or of a welcome leaves the data directory with its last pending
 * event. The record of the number that was given last to an event of the
 * group stays, because the next event of the group must not take a number
 * that was given.
 */

import { pendingEventOf, type PendingEvent } from "../messaging/queue.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { FrameHandler } from "../session/frames.ts";
import type { Session } from "../session/handshake.ts";
import type { RecordStore } from "../store/records.ts";
import type { EventLog } from "./events.ts";
import { isGroupMember, withGroupLock, type GroupRecord, type GroupStore } from "./groups.ts";

/** The kind of the record of an application message in the record store. */
const RECORD_KIND = "application-message";

/** The kind of the record of a pending event in the record store. */
const PENDING_EVENT_KIND = "pending-event";

/** The kind of the record of a message of a publish request in the record store. */
const MESSAGE_RECORD_KIND = "message";

/** The kind of the record of a group event in the record store. */
const GROUP_EVENT_KIND = "group-event";

/** The characters of a base64url text: letters, digits, `_` and `-`, without padding. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Checks an application message against its group.
 *
 * The function reads the group of the frame from `groups` and gives its
 * record when the message passes every check: the frame is a `publish` frame,
 * the group exists and is not broken, the epoch of the message is the epoch
 * of the group, the member of the session is a member of the group, and the
 * text of the message is at most `maxChars` characters long. A message for a
 * group that is broken gives `failure("conflict", "The group is broken.")`,
 * whatever its epoch is. The function writes no record, and it reads no byte
 * of the content of the message.
 */
export async function checkApplicationMessage(
  groups: GroupStore,
  session: Session,
  frame: object,
  maxChars: number,
): Promise<Outcome<GroupRecord>> {
  const fields = isRecord(frame) ? frame : {};
  const groupId = fields.group_id;
  const epoch = fields.epoch;
  const message = fields.message;
  if (typeof groupId !== "string" || groupId === "") return malformed();
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) return malformed();
  if (typeof message !== "string" || !BASE64URL.test(message)) return malformed();

  const found = await groups.read(groupId);
  if (!found.ok) return found;
  const record = found.value;

  if (record.broken) return brokenGroup();
  if (epoch !== record.epoch) {
    return failure("conflict", "The epoch of the message is not the epoch of the group.");
  }
  if (!isGroupMember(record, session)) {
    return failure("forbidden", "The sender is not a member of the group.");
  }
  if (message.length > maxChars) {
    return failure("too_large", "The application message is too large.");
  }
  return success(record);
}

/**
 * Stores the text of an application message as one record of the record store.
 *
 * The record has the kind `application-message` and the identifier
 * `<groupId>/<messageId>`, and its value is the text of the message as it is.
 * A record of the same identifier is replaced, so that a message that a sender
 * repeats is stored one time.
 */
export async function storeApplicationMessage(
  records: RecordStore,
  groupId: string,
  messageId: string,
  message: string,
): Promise<Outcome<void>> {
  if (!isName(groupId) || !isName(messageId)) {
    return failure("invalid", "The group identifier and the message identifier of a message must not be empty and must not hold the character /.");
  }
  return records.write(RECORD_KIND, `${groupId}/${messageId}`, message);
}

/**
 * Removes the record of one application message.
 *
 * The record has the kind `application-message` and the identifier
 * `<groupId>/<messageId>`. A record that is not there is removed as well: the
 * function succeeds when no record of the identifier exists. A group
 * identifier or a message identifier that is empty or holds the character `/`
 * names no record and gives `failure("invalid", ...)`.
 */
export async function removeApplicationMessage(
  records: RecordStore,
  groupId: string,
  messageId: string,
): Promise<Outcome<void>> {
  if (!isName(groupId) || !isName(messageId)) {
    return failure("invalid", "The group identifier and the message identifier of a message must not be empty and must not hold the character /.");
  }
  return records.remove(RECORD_KIND, `${groupId}/${messageId}`);
}

/**
 * Gives a record store that drops the copies of a message when the last
 * pending event of that message leaves the queue.
 *
 * The store does what the given store does, and its `remove` does one thing
 * more for a record of the kind `pending-event`: it reads the pending event,
 * removes it, and then calls `dropCopiesWhenLast` for it.
 *
 * The check and the removals run in the turn of the group
 * (`withGroupLock`), so that they cannot fall between the writes of the
 * pending events of a message that is being accepted. A caller must not
 * remove a pending event through this store while it holds the turn of the
 * same group.
 *
 * `remove` gives the outcome of the removal of the pending event, and a
 * failure of the check or of the removal of a copy is the failure of the
 * call: the pending event is gone and a copy of its message is still in the
 * data directory. A pending event whose record is not there, or is not a
 * pending event, removes no copy. A commit or a welcome removes the record
 * of its event when no pending event of it is left, and a record of an event
 * that is none of the three kinds removes nothing.
 */
export function droppingMessageCopies(records: RecordStore): RecordStore {
  return {
    read(kind: string, id: string): Promise<Outcome<string>> {
      return records.read(kind, id);
    },

    write(kind: string, id: string, value: string): Promise<Outcome<void>> {
      return records.write(kind, id, value);
    },

    list(kind: string): Promise<Outcome<string[]>> {
      return records.list(kind);
    },

    async remove(kind: string, id: string): Promise<Outcome<void>> {
      if (kind !== PENDING_EVENT_KIND) return records.remove(kind, id);
      const event = await pendingEventOfId(records, id);
      const removed = await records.remove(kind, id);
      if (!removed.ok || !event.ok) return removed;
      return withGroupLock(event.value.groupId, () => dropCopiesWhenLast(records, event.value));
    },
  };
}

/**
 * Removes the copies of the message of a pending event when no pending event
 * of that message is in the queue any more.
 *
 * The pending events of one message share the group and the number of its
 * event, because the identifier of a pending event is the account, the
 * member, the group and the number. The function compares the identifiers of
 * the queue with the group and the number of the event, and it reads no
 * pending event.
 *
 * When no pending event of the group and the number is left, it calls
 * `removeApplicationMessage` for the message and removes the record of the
 * kind `message` and the record of the kind `group-event` of the event. The
 * event of a commit or of a welcome has no message: the function removes the
 * record of the kind `group-event` of that event, which holds its payload. A
 * record of an event that is none of the three kinds removes nothing, and so
 * an event whose record of the group events is gone.
 *
 * The caller holds the turn of the group (`withGroupLock`) while it calls
 * the function, so that the check cannot fall between the writes of the
 * pending events of a message that is being accepted. The function itself
 * takes no turn.
 */
export async function dropCopiesWhenLast(records: RecordStore, event: PendingEvent): Promise<Outcome<void>> {
  const listed = await records.list(PENDING_EVENT_KIND);
  if (!listed.ok) return listed;
  const number = String(event.number);
  for (const id of listed.value) {
    const parts = id.split("/");
    if (parts.length === 4 && parts[2] === event.groupId && parts[3] === number) return success(undefined);
  }

  // The log of the group events holds the text of the message: without its record there is nothing to remove.
  const logged = await records.read(GROUP_EVENT_KIND, `${event.groupId}/${event.number}`);
  if (!logged.ok) {
    if (logged.kind === "failure" && logged.reason === "not_found") return success(undefined);
    return logged;
  }
  const kind = eventKind(logged.value);
  if (kind === null) return success(undefined);
  // A commit or a welcome holds its payload in the record of its event, and nowhere else.
  if (kind !== "message") return records.remove(GROUP_EVENT_KIND, `${event.groupId}/${event.number}`);

  const application = await removeApplicationMessage(records, event.groupId, event.messageId);
  if (!application.ok) return application;
  const message = await records.remove(MESSAGE_RECORD_KIND, `${event.groupId}/${event.messageId}`);
  if (!message.ok) return message;
  return records.remove(GROUP_EVENT_KIND, `${event.groupId}/${event.number}`);
}

/**
 * Reads the pending event of the identifier of its record, or a failure when
 * the identifier names no pending event. It reads the record that is about to
 * be removed, and no other record of the queue.
 */
function pendingEventOfId(records: RecordStore, id: string): Promise<Outcome<PendingEvent>> {
  const parts = id.split("/");
  const account = parts[0] ?? "";
  const member = parts[1] ?? "";
  const group = parts[2] ?? "";
  const number = parts[3] ?? "";
  if (parts.length !== 4 || !/^\d+$/.test(number)) {
    return Promise.resolve(failure("invalid", "The identifier of a pending event is the account, the member, the group and the number."));
  }
  return pendingEventOf(records, account, member, group, Number(number));
}

/** The kind of the event of the text of a record of the kind `group-event`, or `null` if the text is not the record of an event. */
function eventKind(value: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.kind !== "string") return null;
  return parsed.kind === "message" || parsed.kind === "commit" || parsed.kind === "welcome" ? parsed.kind : null;
}

/**
 * Gives the `FrameTable` its handler of the type `publish`.
 *
 * The handler binds the store of the groups, the record store and, when the
 * caller gives it, the log of the group events, and `maxChars` is the largest
 * number of characters of the text of a message. The message of a frame that
 * passes every check is stored under an identifier that the gateway chooses,
 * and the answer is a `published` frame with the keys `group_id`, `epoch` and
 * `message_id`. The answer carries no part of the message. A frame that fails
 * a check stores nothing and gives the failure, which the table turns into an
 * `error` frame.
 *
 * The messages of one group take the turn of the group, so that a message
 * that passed the check of its epoch is numbered before a commit that ends
 * that epoch.
 */
export function publishHandler(groups: GroupStore, records: RecordStore, maxChars: number, log?: EventLog): FrameHandler {
  return (session: Session, frame: object): Promise<Outcome<object>> => {
    const fields = isRecord(frame) ? frame : {};
    const groupId = typeof fields.group_id === "string" ? fields.group_id : "";
    return withGroupLock(groupId, async () => {
      const checked = await checkApplicationMessage(groups, session, frame, maxChars);
      if (!checked.ok) return checked;

      const message = messageOf(frame);
      if (message === null) return malformed();
      const messageId = crypto.randomUUID();
      const stored = await storeApplicationMessage(records, checked.value.id, messageId, message);
      if (!stored.ok) return stored;

      if (log !== undefined) {
        const event = await log.append(checked.value.id, "message", checked.value.epoch, session.member, message);
        if (!event.ok) {
          // The message has no number, so it is not accepted: its record goes.
          await records.remove(RECORD_KIND, `${checked.value.id}/${messageId}`);
          return event;
        }
      }
      return success({ type: "published", group_id: checked.value.id, epoch: checked.value.epoch, message_id: messageId });
    });
  };
}

/** The text of the message of a frame that passed the checks, or `null` if the frame has none. */
function messageOf(frame: object): string | null {
  if (!isRecord(frame)) return null;
  const message = frame.message;
  return typeof message === "string" ? message : null;
}

/** A name that is a whole segment of the key of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function malformed(): ReturnType<typeof failure> {
  return failure("bad_request", "The publish frame is not valid.");
}

function brokenGroup(): ReturnType<typeof failure> {
  return failure("conflict", "The group is broken.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
