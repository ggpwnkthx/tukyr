/**
 * The roles of a chat and the leave of an account.
 *
 * An admin changes the admins and the post policy of a chat with a
 * `chat_roles` frame, and each account leaves a chat with a `chat_leave`
 * frame (CHT-8, CHT-9, CHT-11, CHT-12). Both handlers take the turn of the
 * group of the chat, like a commit, so that two frames of one chat that
 * arrive at the same moment are handled one after the other: each of them
 * reads the record of the chat that the one before it wrote.
 *
 * ## The `chat_roles` frame
 *
 * The frame carries the keys `group_id`, `admins` and `post_policy`, and its
 * answer is a `chat_updated` frame with the same keys. The checks run in this
 * order, and the first one that fails gives the failure:
 *
 * | Check | Failure |
 * | --- | --- |
 * | the sender is no admin of the chat | `forbidden`: `Only an admin changes the roles of a chat.` |
 * | the list of the admins is empty | `conflict`: `A chat needs an admin.` |
 * | an admin is not an account of the chat, or the post policy is neither `everyone` nor `admins` | `bad_request`: `The roles of the chat are not valid.` |
 * | each admin left the chat | `conflict`: `A chat needs an admin.` |
 *
 * An account that left a chat is no admin, whatever the list of the admins
 * holds, so a change that would leave the chat without an admin is refused
 * as the empty list is.
 *
 * ## The `chat_leave` frame
 *
 * The frame carries the key `group_id`, and its answer is a `chat_updated`
 * frame with the admins that stay and the post policy of the chat. The
 * account of the session leaves the chat:
 *
 * - its account joins `left` in the record of the chat, and it stays in the
 *   accounts of the chat until a commit removes its leaves;
 * - the record of the group loses the account, so that the members of the
 *   account are out of the delivery: a message or a commit of the chat writes
 *   no pending event for them, and their sessions are no members of the
 *   group. The leaves stay in the members of the group until a commit removes
 *   them, so that the sync names them in the removals of a `group_sync` frame;
 * - the pending events of the chat of the members of the account are removed.
 *
 * The last admin of a chat cannot leave it while another account stays. When
 * no account stays, the chat is removed: the record of the group first, then
 * the record of the chat, then the pending events of the chat and its ratchet
 * trees.
 *
 * ## A stop between two writes
 *
 * The record of the group is written before the record of the chat, so that a
 * stop between the two writes leaves the account out of the group while the
 * chat does not hold it in `left` yet: the account gets no later event of the
 * chat, and it can send the frame again. A stop in the removal of a chat
 * leaves the record of a chat whose group is gone, which no code reads.
 */

import { withGroupLock, type GroupRecord, type GroupStore } from "../groups/groups.ts";
import { dropCopiesWhenLast } from "../groups/messages.ts";
import { logEvent } from "../logger.ts";
import { pendingEventOf } from "../messaging/queue.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { FrameHandler } from "../session/frames.ts";
import type { Session } from "../session/handshake.ts";
import type { RecordStore } from "../store/records.ts";
import type { ChatRecord, ChatStore } from "./chats.ts";
import { isChatAdmin } from "./members.ts";
import { removeTrees } from "./tree.ts";

/** The kind of the groups that have a record of a chat. */
const CHAT_KIND = "chat";

/** The kind of the record of a pending event in the record store. */
const PENDING_EVENT_KIND = "pending-event";

/** The post policies of a chat. */
const POST_POLICIES: ReadonlySet<string> = new Set(["everyone", "admins"]);

/**
 * Gives the `FrameTable` its handler of the type `chat_roles`.
 *
 * The handler reads the chat of the `group_id` of the frame, and a frame for
 * a group without a record of a chat gives the failure of the store. An
 * accepted frame writes the new admins and the new post policy in the record
 * of the chat and answers a `chat_updated` frame.
 */
export function chatRolesHandler(chats: ChatStore): FrameHandler {
  return (session: Session, frame: object): Promise<Outcome<object>> => {
    const fields = isRecord(frame) ? frame : {};
    const groupId = fields.group_id;
    if (typeof groupId !== "string" || groupId === "") return Promise.resolve(invalidRoles());
    return withGroupLock(groupId, async (): Promise<Outcome<object>> => {
      const found = await chats.read(groupId);
      if (!found.ok) return found;
      const chat = found.value;
      if (!isChatAdmin(chat, session.account)) return failure("forbidden", "Only an admin changes the roles of a chat.");

      const admins = fields.admins;
      if (Array.isArray(admins) && admins.length === 0) return needsAdmin();
      if (!isNameArray(admins) || typeof fields.post_policy !== "string" || !POST_POLICIES.has(fields.post_policy)) return invalidRoles();
      if (!admins.every((admin) => chat.accounts.includes(admin))) return invalidRoles();
      if (admins.every((admin) => chat.left.includes(admin))) return needsAdmin();

      const next: ChatRecord = { ...chat, admins: [...new Set(admins)], postPolicy: fields.post_policy };
      const saved = await chats.save(next);
      if (!saved.ok) return saved;
      return success(updated(chat.groupId, next.admins, next.postPolicy));
    });
  };
}

/**
 * Gives the `FrameTable` its handler of the type `chat_leave`.
 *
 * The handler reads the group of the `group_id` of the frame and the record
 * of its chat. A frame for a group that does not exist, or for a group of
 * another kind, gives `not_found`, and an account that is no account of the
 * chat gets `forbidden`. An account that is in `left` already left: its frame
 * is accepted and the removals that a stop left undone are done.
 *
 * `records` is the record store of the gateway: it holds the pending events
 * of the chat and the ratchet trees of a chat that is removed. The caller
 * holds the turn of the group while the handler removes pending events, so
 * it passes the record store itself and not the store that takes the turn of
 * the group again when a pending event is removed.
 */
export function chatLeaveHandler(chats: ChatStore, groups: GroupStore, records: RecordStore): FrameHandler {
  return (session: Session, frame: object): Promise<Outcome<object>> => {
    const fields = isRecord(frame) ? frame : {};
    const groupId = fields.group_id;
    if (typeof groupId !== "string" || groupId === "") {
      return Promise.resolve(failure("bad_request", "The chat_leave frame has no group identifier."));
    }
    return withGroupLock(groupId, async (): Promise<Outcome<object>> => {
      const group = await groups.read(groupId);
      if (!group.ok) return group;
      if (group.value.kind !== CHAT_KIND) return noChat();
      const found = await chats.read(groupId);
      if (!found.ok) return found;
      const chat = found.value;
      const account = session.account;
      if (!chat.accounts.includes(account)) return failure("forbidden", "The account is not a member of the chat.");

      // The accounts that stay are the accounts that did not leave, without the account of the session.
      const stays = chat.accounts.filter((other) => other !== account && !chat.left.includes(other));
      if (stays.length > 0 && isChatAdmin(chat, account) && !stays.some((other) => isChatAdmin(chat, other))) return needsAdmin();
      const left = chat.left.includes(account) ? chat.left : [...chat.left, account];

      if (stays.length > 0) {
        const saved = await groups.save({ ...group.value, accounts: stays });
        if (!saved.ok) return saved;
        const written = await chats.save({ ...chat, left });
        if (!written.ok) {
          await restore(groups, group.value);
          return written;
        }
      } else {
        const removed = await groups.remove(groupId);
        if (!removed.ok) return removed;
        const erased = await chats.remove(groupId);
        if (!erased.ok) {
          await restore(groups, group.value);
          return erased;
        }
      }

      // The account left the chat, whatever becomes of the records that are not the records of the chat. A failure of their removal is written to the log and changes no answer.
      const events = await removePendingEvents(records, account, groupId, stays.length === 0);
      if (!events.ok) logEvent("error", "chat_leave_events_not_removed", { groupId, reason: reasonOf(events) });
      if (stays.length === 0) {
        const trees = await removeTrees(records, groupId);
        if (!trees.ok) logEvent("error", "chat_leave_trees_not_removed", { groupId, reason: reasonOf(trees) });
      }
      return success(updated(groupId, chat.admins.filter((admin) => !left.includes(admin)), chat.postPolicy));
    });
  };
}

/**
 * Removes the pending events of a chat: those of the members of an account,
 * or every pending event of the chat when `wholeChat` is `true`.
 *
 * The copies of a message go when its last pending event is gone, and the
 * caller holds the turn of the group, as `dropCopiesWhenLast` asks for it.
 */
async function removePendingEvents(records: RecordStore, account: string, groupId: string, wholeChat: boolean): Promise<Outcome<void>> {
  const ids = await records.list(PENDING_EVENT_KIND);
  if (!ids.ok) return ids;
  for (const id of ids.value) {
    const parts = id.split("/");
    if (parts.length !== 4 || parts[2] !== groupId || (!wholeChat && parts[0] !== account)) continue;
    const event = await pendingEventOf(records, parts[0] ?? "", parts[1] ?? "", groupId, Number(parts[3]));
    const removed = await records.remove(PENDING_EVENT_KIND, id);
    if (!removed.ok) return removed;
    // A record that is not a pending event has no copies to drop.
    if (!event.ok) continue;
    const dropped = await dropCopiesWhenLast(records, event.value);
    if (!dropped.ok) return dropped;
  }
  return success(undefined);
}

/**
 * Writes the record of a group back as it was, after the write that came
 * after it failed.
 */
async function restore(groups: GroupStore, record: GroupRecord): Promise<void> {
  const restored = await groups.save(record);
  if (!restored.ok) logEvent("error", "chat_group_not_restored", { groupId: record.id, reason: reasonOf(restored) });
}

/** The `chat_updated` frame of a chat: its admins and its post policy. */
function updated(groupId: string, admins: string[], postPolicy: string): object {
  return { type: "chat_updated", group_id: groupId, admins, post_policy: postPolicy };
}

function needsAdmin(): Failure {
  return failure("conflict", "A chat needs an admin.");
}

function invalidRoles(): Failure {
  return failure("bad_request", "The roles of the chat are not valid.");
}

function noChat(): Failure {
  return failure("not_found", "There is no chat of this identifier.");
}

/** The reason of an outcome that is not a success. */
function reasonOf(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.reason : outcome.cause;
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
