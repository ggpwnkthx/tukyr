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
 */

import { failure, success, type Outcome } from "../result.ts";
import type { FrameHandler } from "../session/frames.ts";
import type { Session } from "../session/handshake.ts";
import type { RecordStore } from "../store/records.ts";
import type { EventLog } from "./events.ts";
import { isGroupMember, withGroupLock, type GroupRecord, type GroupStore } from "./groups.ts";

/** The kind of the record of an application message in the record store. */
const RECORD_KIND = "application-message";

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
