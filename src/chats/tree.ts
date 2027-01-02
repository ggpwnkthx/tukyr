/**
 * The ratchet trees of the chats, over HTTP.
 *
 * A new member of a chat needs the ratchet tree of the chat, and the tree of
 * a chat with 100 accounts can be larger than one frame of a session. The
 * committer of an epoch stores the tree of that epoch with a `PUT` request,
 * and a member reads it with a `GET` request. The gateway holds no key of a
 * group: it stores the bytes of a tree and gives them back, and it never
 * decodes them (CHT-16, CHT-17, CHT-18, CHT-28).
 *
 * ## The routes
 *
 * `treeRoutes` adds the routes `PUT` and `GET` on `/v1/groups/{group}/tree`
 * to a router. The body of a request is the binary tree, and the header
 * `Epoch` names the epoch that the tree belongs to. The routes answer in this
 * order, and the first check that fails gives its status:
 *
 * | Check | Status |
 * | --- | --- |
 * | the connection token is absent or not valid | 401 |
 * | the header `Epoch` holds no number of an epoch | 400 |
 * | the body is larger than 262144 bytes | 413 |
 * | there is no chat of the identifier, or the caller is no account of the chat | 404 |
 * | `PUT`: the chat does not hold the epoch with the account of the caller | 403 |
 * | `GET`: the chat holds no tree of the epoch | 404 |
 * | `PUT`: the tree is stored | 204 |
 * | `GET`: the tree is given | 200 |
 *
 * A `PUT` of a tree of 262145 bytes gets the status 413 and the message of
 * the limit of the tree. The router reads no body above 262145 bytes: a
 * larger body gets status 413 from the router, which does not read it.
 *
 * ## The trees that the gateway keeps
 *
 * One tree is one record of the `RecordStore` with the kind `ratchet-tree`
 * and the identifier `<groupId>/<epoch>`. The value of the record is the
 * base64url text of the bytes of the tree: the gateway stores the bytes
 * without reading them.
 *
 * The record of a chat holds in `epochs` the epochs whose tree a new member
 * still needs, each with the account whose commit made the epoch. A commit
 * that carries a welcome adds its epoch, so an entry is the epoch of a
 * welcome. At each request for a chat, the routes first remove each entry
 * whose epoch has no pending welcome event any more: the tree of such an
 * epoch goes first, and the entry of the chat goes after it, so that a stop
 * between the two writes leaves an entry without a tree, which reads as a
 * tree that is not there and is removed by the next request.
 *
 * A request takes the turn of its group, like a commit, so that it reads the
 * chat and the pending events after the commit that made its epoch wrote
 * them, and never between the two.
 */

import type { TokenCheck } from "../auth/tokens.ts";
import { openEventLog } from "../groups/events.ts";
import { withGroupLock, type GroupStore } from "../groups/groups.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { isPendingGroupEvent, pendingEventOf } from "../messaging/queue.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";
import type { ChatRecord, ChatStore } from "./chats.ts";

/** The largest ratchet tree that the gateway stores, in bytes (CHT-16). */
const MAX_TREE_BYTES = 262144;

/** The path of the ratchet tree of a chat. */
const TREE_PATH = "/v1/groups/{group}/tree";

/** The kind of the record of a ratchet tree in the record store. */
const TREE_KIND = "ratchet-tree";

/** The kind of the record of a pending event in the record store. */
const PENDING_EVENT_KIND = "pending-event";

/** The kind of the groups that have a record of a chat. */
const CHAT_KIND = "chat";

/** The kind of the group events that a new member needs with the tree of its epoch. */
const WELCOME_KIND = "welcome";

/** The characters of a base64url text: letters, digits, `_` and `-`, without padding. */
const BASE64URL = /^[A-Za-z0-9_-]*$/;

/** The digits of a number of an epoch. */
const DIGITS = /^\d+$/;

/** The body of a request that stores a tree. */
type TreeBody = { bytes: Uint8Array } | "too_large" | "unreadable";

/**
 * Adds the routes of the ratchet trees of the chats to a router.
 *
 * `check` is the check of the connection token that demands a proof of
 * possession. `records` is the record store of the gateway, which holds the
 * trees and the pending events of the welcomes.
 */
export function treeRoutes(router: Router, chats: ChatStore, groups: GroupStore, records: RecordStore, check: TokenCheck): void {
  /**
   * Stores the tree of an epoch of a chat.
   *
   * The caller must be the account whose commit made the epoch, which the
   * record of the chat holds in `epochs` with the epoch of the header. The
   * body is read before the turn of the group, and a body above the limit is
   * refused without a read of the chat.
   */
  async function store(request: Request, params: Record<string, string>): Promise<Response> {
    const caller = await check(request);
    if (!caller.ok) return problem(401, "Unauthorized", "The connection token is absent or not valid.");
    const epoch = epochOf(request);
    if (epoch === null) return problem(400, "Bad Request", "The header Epoch must hold the number of the epoch of the ratchet tree.");
    const body = await readBody(request);
    if (body === "too_large") return problem(413, "Content Too Large", `The ratchet tree is larger than ${MAX_TREE_BYTES} bytes.`);
    if (body === "unreadable") return problem(400, "Bad Request", "The body of the request cannot be read.");

    const groupId = params.group ?? "";
    const answered = await withGroupLock(groupId, async (): Promise<Outcome<Response>> => {
      const chat = await chatOf(chats, groups, groupId);
      if (!chat.ok) return chat;
      if (!isAccount(chat.value, caller.value.subject)) return success(noTree());

      const kept = await prune(records, chats, chat.value);
      if (!kept.ok) return kept;
      const entry = kept.value.epochs.find((candidate) => candidate.epoch === epoch);
      if (entry === undefined || entry.committer !== caller.value.subject) {
        return success(problem(403, "Forbidden", "Only the committer stores the ratchet tree."));
      }

      const written = await records.write(TREE_KIND, treeKey(groupId, epoch), encode(body.bytes));
      if (!written.ok) return written;
      return success(new Response(null, { status: 204 }));
    });
    return answerOf(answered);
  }

  /**
   * Gives the tree of an epoch of a chat to an account of the chat.
   *
   * An epoch that the record of the chat does not hold in `epochs`, and an
   * epoch whose tree was never stored, have no tree.
   */
  async function read(request: Request, params: Record<string, string>): Promise<Response> {
    const caller = await check(request);
    if (!caller.ok) return problem(401, "Unauthorized", "The connection token is absent or not valid.");
    const epoch = epochOf(request);
    if (epoch === null) return problem(400, "Bad Request", "The header Epoch must hold the number of the epoch of the ratchet tree.");

    const groupId = params.group ?? "";
    const answered = await withGroupLock(groupId, async (): Promise<Outcome<Response>> => {
      const chat = await chatOf(chats, groups, groupId);
      if (!chat.ok) return chat;
      if (!isAccount(chat.value, caller.value.subject)) return success(noTree());

      const kept = await prune(records, chats, chat.value);
      if (!kept.ok) return kept;
      if (!kept.value.epochs.some((entry) => entry.epoch === epoch)) return success(noTree());

      const stored = await records.read(TREE_KIND, treeKey(groupId, epoch));
      if (!stored.ok) {
        if (stored.kind === "failure" && stored.reason === "not_found") return success(noTree());
        return stored;
      }
      const bytes = decode(stored.value);
      if (bytes === null) return failure("corrupt", "The record of the ratchet tree is not a ratchet tree.");
      return success(new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream", epoch: String(epoch) } }));
    });
    return answerOf(answered);
  }

  router.add("PUT", TREE_PATH, store, MAX_TREE_BYTES + 1);
  router.add("GET", TREE_PATH, read);
}

/**
 * Removes the ratchet trees of a chat, when the chat is removed.
 *
 * The function removes every record of the kind `ratchet-tree` whose
 * identifier starts with the identifier of the chat and a `/`. It succeeds
 * when the chat has no tree.
 */
export async function removeTrees(records: RecordStore, groupId: string): Promise<Outcome<void>> {
  const ids = await records.list(TREE_KIND);
  if (!ids.ok) return ids;
  for (const id of ids.value) {
    if (!id.startsWith(`${groupId}/`)) continue;
    const removed = await records.remove(TREE_KIND, id);
    if (!removed.ok) return removed;
  }
  return success(undefined);
}

/**
 * Reads the record of the chat of a group, or gives the failure of the store.
 *
 * A group that does not exist and a group of another kind have no chat.
 */
async function chatOf(chats: ChatStore, groups: GroupStore, groupId: string): Promise<Outcome<ChatRecord>> {
  const group = await groups.read(groupId);
  if (!group.ok) return group;
  if (group.value.kind !== CHAT_KIND) return failure("not_found", "There is no chat of this identifier.");
  return chats.read(groupId);
}

/** Tells whether an account is an account of a chat that did not leave it. */
function isAccount(chat: ChatRecord, account: string): boolean {
  return chat.accounts.includes(account) && !chat.left.includes(account);
}

/**
 * Removes the entries of a chat whose epoch has no pending welcome event, and
 * gives the record of the chat as it is after the removals.
 *
 * An epoch is the epoch of a welcome when the log of the group events holds a
 * welcome of that epoch whose number is the number of a pending event of the
 * chat. The numbers of the welcomes of the chat are taken from the log first:
 * only a pending event of the chat whose number is one of them can be such a
 * welcome, so only those are read. The tree of a removed entry is removed
 * before the entry is written out of the record of the chat.
 *
 * The caller holds the turn of the group.
 */
async function prune(records: RecordStore, chats: ChatStore, chat: ChatRecord): Promise<Outcome<ChatRecord>> {
  if (chat.epochs.length === 0) return success(chat);

  const logged = await openEventLog(records).of(chat.groupId);
  if (!logged.ok) return logged;
  const welcomeNumbers = new Set<number>();
  for (const event of logged.value) {
    if (event.kind === WELCOME_KIND) welcomeNumbers.add(event.number);
  }

  const ids = await records.list(PENDING_EVENT_KIND);
  if (!ids.ok) return ids;
  const numbers = new Set<number>();
  for (const id of ids.value) {
    const parts = id.split("/");
    if (parts.length !== 4 || parts[2] !== chat.groupId) continue;
    // The number of the event is the last part of the identifier of its record.
    const number = Number(parts[3]);
    if (!welcomeNumbers.has(number)) continue;
    const event = await pendingEventOf(records, parts[0] ?? "", parts[1] ?? "", chat.groupId, number);
    if (!event.ok) {
      // A receipt or the expiry removed the event after the list, and an identifier that names no event is no event of the chat.
      if (event.kind === "failure" && (event.reason === "not_found" || event.reason === "invalid")) continue;
      return event;
    }
    if (isPendingGroupEvent(event.value) && event.value.kind === WELCOME_KIND) numbers.add(event.value.number);
  }

  const welcomed = new Set<number>();
  for (const event of logged.value) {
    if (event.kind === WELCOME_KIND && numbers.has(event.number)) welcomed.add(event.epoch);
  }

  const gone = chat.epochs.filter((entry) => !welcomed.has(entry.epoch));
  if (gone.length === 0) return success(chat);
  for (const entry of gone) {
    const removed = await records.remove(TREE_KIND, treeKey(chat.groupId, entry.epoch));
    if (!removed.ok) return removed;
  }
  const next: ChatRecord = { ...chat, epochs: chat.epochs.filter((entry) => welcomed.has(entry.epoch)) };
  const saved = await chats.save(next);
  if (!saved.ok) return saved;
  return success(next);
}

/** The number of the epoch in the header `Epoch`, or `null` if the header holds no such number. */
function epochOf(request: Request): number | null {
  const value = request.headers.get("epoch");
  if (value === null || value.length > 16 || !DIGITS.test(value)) return null;
  const epoch = Number(value);
  return Number.isSafeInteger(epoch) ? epoch : null;
}

/**
 * Reads the body of a request up to the largest tree.
 *
 * The function keeps no chunk beyond the limit: a body that is larger than
 * the limit is cancelled at the byte over the limit. A body that cannot be
 * read is `unreadable`, and a body that is larger than the limit is
 * `too_large`.
 */
async function readBody(request: Request): Promise<TreeBody> {
  const body = request.body;
  if (body === null) return { bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_TREE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return "too_large";
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return "unreadable";
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

/** The identifier of the record of the tree of an epoch of a chat. */
function treeKey(groupId: string, epoch: number): string {
  return `${groupId}/${epoch}`;
}

/** The text of the record of a tree: the base64url of its bytes. */
function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The bytes of the text of the record of a tree, or `null` if the text is not the base64url of bytes. */
function decode(text: string): Uint8Array | null {
  if (!BASE64URL.test(text)) return null;
  return new Uint8Array(Buffer.from(text, "base64url"));
}

/** The answer to a request for a chat, a tree or an epoch that is not there. */
function noTree(): Response {
  return problem(404, "Not Found", "There is no such ratchet tree.");
}

/**
 * The answer of a request whose turn of the group ended.
 *
 * A chat that is not there and a tree that is not there read the same, so
 * that a caller outside a chat learns nothing of it. A failure of a store
 * gives status 500 without the reason of the store.
 */
function answerOf(answered: Outcome<Response>): Response {
  if (answered.ok) return answered.value;
  if (answered.kind === "failure" && answered.reason === "not_found") return noTree();
  return problem(500, "Internal Server Error", "The gateway could not answer the request.");
}
