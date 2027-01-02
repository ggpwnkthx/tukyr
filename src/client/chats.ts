/**
 * The chats of the client library: the chats of 1 to 100 accounts, whose
 * members, roles, post policy and name each client checks itself.
 *
 * ## What the library knows of a chat
 *
 * The gateway holds no key of a chat and never sees its name. The library
 * keeps one value for each chat under `chat/<groupId>`, which holds
 *
 * - the state of the chat: its name, its admins and its post policy. The
 *   creator of a chat writes it, a new member takes it from the welcome of
 *   the commit that added the device, and a later state is one that an admin
 *   of the state that the library holds sent in encrypted content;
 * - `left`: the accounts that said in encrypted content that they left the
 *   chat and whose leaves are still in the group;
 * - `gone`: the leaves that the gateway named as pending removals and that
 *   are still in the group;
 * - whether the person accepted the chat.
 *
 * The inbox gives the library its `ChatRule`, so that the inbox asks the
 * chats about each welcome, each commit and each message of a chat. The
 * chats give the application the events of a chat through the inbox: a
 * message request, each state, each applied commit and each leave, a refused
 * commit or welcome and a ratchet tree that does not fit its welcome.
 *
 * ## What the gateway can and cannot do
 *
 * A chat to which another account adds the person is a message request. Its
 * messages are stored and wait until the person accepts the chat; a declined
 * chat is left with a `chat_leave` frame and deleted from the storage.
 *
 * The gateway is not trusted. A welcome is joined only if the group engine
 * reads it as the welcome of a chat, if the ratchet tree of its epoch fits
 * it, and if the account whose commit made it is a contact with the pinned
 * key. A member that no contact knows is pinned as `introduced` only through
 * such a commit or such a welcome. The state of a chat is taken from the
 * welcome that the account whose commit added the device signed, and then
 * only from an admin of the state that the library holds. The library adds no
 * member on a claim of the gateway: a device enters a chat through
 * `members.add` of an admin, whose commit the group engine checks against
 * the contact book.
 *
 * ## Leaving a chat
 *
 * A member that leaves a chat sends a `chat_leave` frame with an application
 * message of the group, whose content says that the account of the sender
 * leaves. The gateway queues that message for the accounts that stay before
 * it applies the leave, so that each member reads it in the order of the
 * events, before the commit that removes the leaf.
 *
 * `left` is no claim of the gateway: an account is in `left` only when this
 * device read the content of that account, which the group engine decrypted
 * and whose sender it checked by its leaf. Only then may a member that is no
 * admin remove the leaves of the account, and `send` removes no other leaf.
 * The gateway may refuse the removal of a leaf of an account that it does not
 * hold for an account that left: a member that is no admin sends its message
 * without that removal, and the leaf stays pending for the next attempt.
 * A commit that adds the account again takes it out of `left`. The
 * application learns about a leave from the event of the kind `chat_state`.
 * `members.add` of an account that left removes its leaves with one commit
 * before the commit that adds the account: the gateway takes no commit that
 * removes a leaf and adds it again.
 *
 * An account that left is no admin, whatever a state names: the library takes
 * it out of the admins of the state that it holds, and a later state of an
 * admin that still names it is kept without it. An account that is added
 * again is an admin only when a later state of an admin names it. A chat
 * whose admins all left is kept as well: it has no admin, and its members
 * still read and send. A welcome or a state that names no admin is refused.
 *
 * The gateway refuses the frame when the epoch of the chat moved on, and
 * changes nothing. The call then lets the inbox process the events that say
 * so, encrypts the content for the new epoch and sends the frame again, at
 * most five times. A device without a usable state sends the frame without a
 * message: the gateway applies the leave, and only an admin removes the
 * leaf.
 *
 * ## A replaced device
 *
 * A `group_sync` frame that names a new device of an account of the chat and
 * the old leaf of that account makes an admin commit the replacement: one
 * commit that adds the devices that the frame names for the account and
 * removes the old leaf. A leaf that is gone already is left alone, and so is
 * the leaf of an account that left.
 * The commit is not waited for in the step that takes the frame, because its
 * event needs the turn of the group. The admin stores the ratchet tree of
 * the welcome at the gateway when the commit is done.
 *
 * The frame may name the leaf itself in its additions: the device of that
 * leaf could not process a commit of the chat, and it comes again with a new
 * key package and the same device identifier (CHT-34). The admin then commits
 * a replacement that adds a key package of that device and removes the leaf,
 * and the welcome of the commit brings the device back.
 *
 * The gateway names the leaf itself in the additions of the frame of a member
 * that is no admin when the leaf of every admin is one that reported a commit
 * as invalid, because nobody else can replace it then. Such a member replaces
 * that leaf and no other leaf. The frame is a claim of the gateway, which no
 * client can verify: the gateway permits the commit of a member only while
 * the leaf of every admin is a leaf to replace.
 *
 * ## A device that could not follow
 *
 * A device whose chat is stalled takes the welcome of a commit that added it
 * again, and only a welcome for a later epoch than its state. The decision of
 * the person about the chat, the messages that are stored and the timer of
 * the conversation stay as they are, and no message request is announced. The
 * state of the chat in the welcome is the state of an admin of the state that
 * the device holds; a committer that is no admin of that state leaves the
 * state of the device as it is.
 *
 * ## A removed account
 *
 * A commit that leaves the account of the device without a leaf removes the
 * account from the chat. The inbox tells the application with an event of the
 * kind `chat_removed`, which names the account of the committer, and the
 * library takes the chat as over: `send`, `update` and each call of `members`
 * give the failure `removed`, the texts that the application stored stay as
 * they are, and the messages that the device could not send fail.
 * `members.decide(groupId, false)` deletes the chat from the library without a
 * frame. Its entry stays without what it held beside its state, whose epoch
 * tells a welcome for a later epoch from a welcome that the gateway repeats.
 * A welcome for a later epoch is a new invitation: the chat is a message
 * request again, and the person decides about it.
 *
 * ## The ratchet tree
 *
 * The welcome of a chat carries no ratchet tree. The committer stores the
 * tree of the new epoch at the gateway, and the new member reads it there.
 * The outbox stores each tree under `chat-tree/<groupId>/<epoch>` before the
 * frame of its commit leaves; the chats store it at the gateway and remove
 * it then, and they try each stored tree again after each connection.
 *
 * ## What is stored
 *
 * | Name | Value |
 * | --- | --- |
 * | `chat/<groupId>` | what the library knows of a chat |
 * | `chat-tree/<groupId>/<epoch>` | the ratchet tree of a welcome that is not at the gateway yet |
 *
 * ## The end
 *
 * `close` ends the chats: each call that is open ends with its request or
 * with the part that it waits for, a later call gives
 * `unknown("The chats are closed.")` without a frame and without a request,
 * and no tree is stored any more. The chats run a timer of the runtime only
 * while a call waits for the next events of a chat.
 *
 * The module uses only interfaces that a browser and the Bun runtime both
 * have. It writes nothing to a log, and no failure names a token, a key, a
 * name of a chat or a text of a message.
 */

import type { Clock } from "../clock.ts";
import { failure, success, unknown, type Outcome } from "../result.ts";
import { applyChatState, chatCommitRule, type ChatState } from "./chatstate.ts";
import type { Connection } from "./connection.ts";
import type { ContactBook } from "./contacts.ts";
import { encodeContent, type Content } from "./content.ts";
import type { Conversations } from "./conversations.ts";
import { chatTreeKey, onGroupChange, type GroupBook, type GroupEntry } from "./groups.ts";
import type { Identity } from "./identity.ts";
import type { ChatRule, ChatWelcome, ClientEvent, Inbox } from "./inbox.ts";
import { toBase64Url } from "./keys.ts";
import { chatStateData, type CommitRule, type GroupCrypto, type GroupEngine, type GroupState, type NewMember, type ReplacedLeaf } from "./mls.ts";
import { frameReason, type Outbox, type Replacement } from "./outbox.ts";
import type { SealedStore } from "./store.ts";
import { timerOf } from "./timers.ts";
import { gatewayOrigin, type ConnectionTokens } from "./token.ts";

/** The members of the chats of one client device. */
export interface ChatMembers {
  /** Adds the devices of an account to a chat that this account is an admin of, and sends the state of the chat in the new epoch. */
  add(groupId: string, account: string): Promise<Outcome<void>>;
  /** Removes the leaves of an account: an admin removes each account, and a member the accounts that left the chat. A device does not remove its own leaf. */
  remove(groupId: string, account: string): Promise<Outcome<void>>;
  /** Accepts the message request of a chat, or declines it and leaves the chat. A chat whose account was removed is deleted from the library, without a frame. */
  decide(groupId: string, accept: boolean): Promise<Outcome<void>>;
}

/** The chats of one client device. */
export interface Chats {
  /** The members of the chats. */
  members: ChatMembers;
  /** Creates a chat with this account as its only account and admin, and gives its identifier. */
  create(name: string): Promise<Outcome<string>>;
  /** Changes the name, the admins and the post policy of a chat that this account is an admin of. */
  update(next: ChatState): Promise<Outcome<void>>;
  /** Sends a text to a chat, after the commit that removes the leaves of the accounts that left it. A member sends its text without a removal that the gateway refuses. */
  send(groupId: string, text: string): Promise<Outcome<string>>;
  /** Ends the chats: no frame, no request and no tree is sent any more. */
  close(): void;
}

/**
 * The parts of the library that the chats use beside the six parts of their signature.
 *
 * The card M6-S1-T07 names six parts. A chat is created, stored and joined
 * with the session, the identity, the group engine, the group book and the
 * clock, which none of the six parts gives.
 */
export interface ChatParts {
  /** The session of the device. */
  connection: Connection;
  /** The identity of the device. */
  identity: Identity;
  /** The group engine. */
  engine: GroupEngine & GroupCrypto;
  /** The groups of the device. */
  groups: GroupBook;
  /** The clock of the library. */
  clock: Clock;
}

/** What the library knows of a chat. */
interface StoredChat {
  /** The state of the chat, which is never absent: the creator writes it and a welcome carries it. */
  state: ChatState;
  /** The accounts that said in encrypted content that they left the chat and whose leaves are still in the group. */
  left: string[];
  /** The leaves that the gateway named as pending removals and that are still in the group. */
  gone: string[];
  /** Whether the person accepted the chat. */
  accepted: boolean;
}

/** What the turn of a group gives back for a `group_sync` frame: the accounts, the devices and the leaves of a replacement, or `null`. */
interface Replace {
  accounts: string[];
  devices: string[];
  leaves: Replacement[];
}

/** The kind of the entry of a chat. */
const CHAT = "chat";

/** The kind of the content that carries the state of a chat. */
const CHAT_STATE = "chat_state";

/** The kind of the content that says that the account of its sender leaves a chat. */
const CHAT_LEAVE = "chat_leave";

/** The kind of the content of a text. */
const TEXT = "text";

/** The kind of the event that tells the application about the state of a chat. */
const CHAT_STATE_EVENT = "chat_state";

/** The post policy of a new chat, and of a chat whose record the storage does not hold. */
const EVERYONE = "everyone";

/** The state of a contact whose key a member of a chat gave. */
const INTRODUCED = "introduced";

/** The prefix of the name under which the encrypted storage holds what the library knows of a chat. */
const CHAT_PREFIX = "chat/";

/** The prefix of the name under which the encrypted storage holds the ratchet tree of a welcome of a chat. */
const TREE_PREFIX = "chat-tree/";

/** The number of bytes of the identifier of a chat. */
const GROUP_ID_BYTES = 32;

/** The largest number of characters of the identifier of a group. */
const GROUP_ID_MAX_CHARACTERS = 255;

/** The largest number of characters of the name of a chat. */
const NAME_MAX_CHARACTERS = 256;

/** The milliseconds after which a request without an answer is a network fault. */
const REQUEST_MILLISECONDS = 20_000;

/** The number of frames that a leave sends when the epoch of the chat moves on. */
const LEAVE_ATTEMPTS = 5;

/** The number of commits that follow the first commit of a call when another member removed a leaf at the same moment. */
const REMOVAL_ATTEMPTS = 5;

/** The seconds that a leave waits for the events of a newer commit after the gateway refused its frame. */
const WAIT_SECONDS = 30;

/** The milliseconds between two looks at the clock and at the state of a group while a leave waits. */
const TICK_MILLISECONDS = 100;

const MESSAGES = {
  chat: "The chat is not known.",
  group_id: "The group identifier is not valid.",
  chat_state: "The state of the chat is not valid.",
  too_large: "The state of the chat is too large.",
  epoch: "The gateway refused the leave for the epoch of the chat.",
  refused: "The gateway refused the leave.",
  roles: "The gateway refused the roles of the chat.",
  forbidden: "Only an admin changes the members of a chat.",
  account: "The account is not valid.",
  not_accepted: "The chat is not accepted.",
  removed: "The account is no longer a member of the chat.",
  origin: "The origin of the gateway is not known.",
  proof: "The proof of the request cannot be signed.",
  no_answer: "The gateway did not answer the request.",
  unauthorized: "The gateway does not accept the token.",
  forbidden_request: "The gateway refused the request.",
  not_found: "The gateway found no such ratchet tree.",
  rate_limited: "The gateway limits the requests.",
  bad_request: "The gateway did not accept the request.",
  bad_answer: "The answer of the gateway is not valid.",
  fault: "The chat could not be changed.",
  closed: "The chats are closed.",
} as const;

/**
 * Opens the chats of a device on the encrypted storage of the library.
 *
 * The function gives the inbox its `ChatRule` and takes the trees that are
 * stored for a welcome of a chat to the gateway after each connection of the
 * `connection`.
 */
export function openChats(
  tokens: ConnectionTokens,
  book: ContactBook,
  inbox: Inbox,
  outbox: Outbox,
  conversations: Conversations,
  store: SealedStore,
  parts: ChatParts,
): Chats {
  const origin = gatewayOrigin(tokens);
  const { connection, identity, engine, groups, clock } = parts;
  const me = identity.account;
  /** The call that runs for each chat, one call of a chat at a time. */
  const turns = new Map<string, Promise<unknown>>();
  /** Whether `close` was called. */
  let closed = false;
  /** Ends the request that is under way. */
  const ending = new AbortController();
  /** The ends of the waits for the next events of a chat. */
  const waiting = new Set<(ready: boolean) => void>();

  /** Sends a frame to the gateway. Closed chats send no frame. */
  function sendFrame(frame: object): Promise<Outcome<object>> {
    if (closed) return Promise.resolve(unknown(MESSAGES.closed));
    return connection.send(frame);
  }

  /**
   * Sends a request for a ratchet tree to the gateway with the connection token of the device and a proof of possession.
   *
   * The header `Epoch` names the epoch of the tree, and the body of a `PUT` is the text of the tree.
   */
  async function request(method: string, path: string, epoch: number, tree?: string): Promise<Outcome<string>> {
    if (origin === null) return failure("origin", MESSAGES.origin);
    if (closed) return unknown(MESSAGES.closed);
    const current = await tokens.current();
    if (!current.ok) return current;
    const url = `${origin}${path}`;
    const token = current.value.token;
    let proof: string;
    try {
      proof = await tokens.proof(method, url, token);
    } catch {
      return failure("proof", MESSAGES.proof);
    }
    if (closed) return unknown(MESSAGES.closed);
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), REQUEST_MILLISECONDS);
    const end = (): void => controller.abort();
    ending.signal.addEventListener("abort", end, { once: true });
    let status: number;
    let text: string;
    try {
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          dpop: proof,
          epoch: String(epoch),
          ...(tree === undefined ? {} : { "content-type": "application/octet-stream" }),
        },
        ...(tree === undefined ? {} : { body: tree }),
        signal: controller.signal,
      });
      status = response.status;
      text = await response.text();
    } catch {
      // The request was ended, or it failed: no answer came.
      return unknown(MESSAGES.no_answer);
    } finally {
      clearTimeout(deadline);
      ending.signal.removeEventListener("abort", end);
    }
    if (status >= 200 && status < 300) return success(text);
    if (status === 401) return failure("unauthorized", MESSAGES.unauthorized);
    if (status === 403) return failure("forbidden", MESSAGES.forbidden_request);
    if (status === 404) return failure("not_found", MESSAGES.not_found);
    if (status === 429) return failure("rate_limited", MESSAGES.rate_limited);
    if (status >= 400 && status < 500) return failure("bad_request", MESSAGES.bad_request);
    return unknown(MESSAGES.no_answer);
  }

  /** What the library knows of a chat, or `null` when the storage holds no valid value of it. */
  async function readChat(groupId: string): Promise<Outcome<StoredChat | null>> {
    const stored = await store.read(chatKey(groupId));
    if (!stored.ok) return stored;
    return success(stored.value === null ? null : parseChat(stored.value, groupId));
  }

  /** The state of a chat, which the outbox reads in the turn of the group for the welcome of a commit that adds a device. */
  async function storedState(groupId: string): Promise<Outcome<ChatState | null>> {
    const stored = await readChat(groupId);
    if (!stored.ok) return stored;
    return success(stored.value?.state ?? null);
  }

  /**
   * Waits until the state of a group moved beyond an epoch, at most `seconds` of the clock or of the time of the runtime, whichever passes first.
   *
   * The wait ends at once when the inbox wrote a newer state, and `close` ends it. It takes no turn of a group: the step that
   * listens for a change runs in the turn of the group that wrote the entry and reads the entry without waiting for another change.
   */
  function movedBeyond(groupId: string, epoch: number, seconds: number): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const deadline = clock.now() + seconds;
      const until = Date.now() + seconds * 1000;
      let done = false;
      let timer: ReturnType<typeof setInterval> | null = null;
      const end = (ready: boolean): void => {
        if (done) return;
        done = true;
        if (timer !== null) clearInterval(timer);
        waiting.delete(end);
        stop();
        resolve(ready);
      };
      const check = async (): Promise<void> => {
        if (done) return;
        const found = await groups.read(groupId);
        const ready = found.ok && found.value !== null && found.value.state !== null && found.value.state.epoch > epoch;
        if (ready || clock.now() >= deadline || Date.now() >= until) end(ready);
      };
      const stop = onGroupChange(groups, (changed) => {
        if (changed === groupId) void check();
      });
      waiting.add(end);
      timer = setInterval(() => void check(), TICK_MILLISECONDS);
      void check();
    });
  }

  /** The event that tells the application about the state of a chat. */
  function snapshot(groupId: string, sender: string | null, chat: StoredChat, accounts: string[]): ClientEvent {
    const content: Content = {
      version: 1,
      kind: CHAT_STATE,
      id: crypto.randomUUID(),
      timer: null,
      sentAt: clock.now(),
      body: {
        groupId,
        name: chat.state.name,
        admins: chat.state.admins,
        postPolicy: chat.state.postPolicy,
        members: accounts,
        left: chat.left,
        accepted: chat.accepted,
      },
    };
    return { kind: CHAT_STATE_EVENT, groupId, messageId: null, sender, content, missing: 0 };
  }

  /** Sends the state of a chat as encrypted content. */
  async function sendState(groupId: string, state: ChatState): Promise<Outcome<void>> {
    const content: Content = {
      version: 1,
      kind: CHAT_STATE,
      id: crypto.randomUUID(),
      timer: null,
      sentAt: clock.now(),
      body: { groupId, name: state.name, admins: state.admins, postPolicy: state.postPolicy },
    };
    const sent = await outbox.send(groupId, content);
    return sent.ok ? success(undefined) : sent;
  }

  /**
   * Stores at the gateway the ratchet tree of the epoch of a welcome of a chat, if the storage holds it.
   *
   * A tree that the gateway refuses for good is of no use: it is removed. A tree whose request gave no answer stays
   * for the next connection.
   */
  async function putTree(groupId: string, epoch: number): Promise<Outcome<void>> {
    const name = chatTreeKey(groupId, epoch);
    const tree = await store.read(name);
    if (!tree.ok) return tree;
    if (tree.value === null) return success(undefined);
    const answer = await request("PUT", `/v1/groups/${encodeURIComponent(groupId)}/tree`, epoch, tree.value);
    if (!answer.ok) {
      if (answer.kind === "failure" && (answer.reason === "forbidden" || answer.reason === "bad_request")) return store.remove(name);
      return answer;
    }
    return store.remove(name);
  }

  /** Stores at the gateway each tree that a commit left behind. */
  async function storeTrees(): Promise<void> {
    const names = await store.list(TREE_PREFIX);
    if (!names.ok) return;
    for (const name of names.value) {
      if (closed) return;
      const parts = name.slice(TREE_PREFIX.length).split("/");
      const groupId = parts[0];
      const epoch = Number(parts[1]);
      if (parts.length !== 2 || groupId === undefined || !isGroupId(groupId) || !Number.isSafeInteger(epoch)) continue;
      await putTree(groupId, epoch);
    }
  }

  /** The entry, the state and the stored value of a chat that the device holds. */
  async function chatOf(groupId: string): Promise<Outcome<{ state: GroupState; chat: StoredChat }>> {
    if (!isGroupId(groupId)) return failure("group_id", MESSAGES.group_id);
    const found = await groups.read(groupId);
    if (!found.ok) return found;
    const entry = found.value;
    const state = entry?.state ?? null;
    if (entry === null || state === null || entry.kind !== CHAT) return failure("chat", MESSAGES.chat);
    if (entry.removed === true) return failure("removed", MESSAGES.removed);
    const stored = await readChat(groupId);
    if (!stored.ok) return stored;
    if (stored.value === null) return failure("chat", MESSAGES.chat);
    return success({ state, chat: stored.value });
  }

  /**
   * Removes a chat from the storage: its entry, its messages, its records and what the library knows of it.
   *
   * What the library knows of the chat goes first, so that no message of an event that is under way reaches the
   * application. The entry goes next, and the messages after the inbox is done with the events that were under
   * way: an event that stored its message before the entry was removed is over when the inbox is idle, and an
   * event of a group that the device does not hold stores nothing.
   *
   * `keep` is the entry that stays in place of the removed one. The entry of a chat whose account was removed
   * stays without what it held beside its state: the epoch of that state tells a welcome for a later epoch, which
   * is a new invitation, from a welcome that the gateway repeats.
   */
  async function forget(groupId: string, keep: GroupEntry | null = null): Promise<Outcome<void>> {
    const chat = await store.remove(chatKey(groupId));
    if (!chat.ok) return chat;
    const removed = await groups.update(groupId, () => Promise.resolve(success({ entry: keep, result: undefined })));
    if (!removed.ok) return removed;
    const idle = await inbox.flush(groupId);
    if (!idle.ok) return idle;
    for (const prefix of [`message/${groupId}/`, `outgoing/${groupId}/`, `${TREE_PREFIX}${groupId}/`]) {
      const names = await store.list(prefix);
      if (!names.ok) return names;
      for (const name of names.value) {
        const gone = await store.remove(name);
        if (!gone.ok) return gone;
      }
    }
    return success(undefined);
  }

  /** Runs a call for a chat after the calls that were started before it for that chat. */
  function inChatTurn<T>(groupId: string, operation: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
    const previous = turns.get(groupId) ?? Promise.resolve();
    const result = previous.then(operation).catch(() => unknown(MESSAGES.fault));
    const tail = result.then(settled, settled);
    turns.set(groupId, tail);
    void tail.then(() => {
      // A later call has its own entry, which stays until that call is done.
      if (turns.get(groupId) === tail) turns.delete(groupId);
    });
    return result;
  }

  /**
   * Encrypts the content of a leave in the turn of the group and stores the state that the encryption advanced.
   *
   * `null` means that the device holds no state of a chat that the engine can use: the leave then goes without a message.
   */
  async function sealLeave(
    entry: GroupEntry | null,
    encoded: string,
  ): Promise<Outcome<{ entry: GroupEntry | null; result: { epoch: number; message: string } | null }>> {
    const state = entry?.state ?? null;
    if (entry === null || state === null || entry.kind !== CHAT) return success({ entry, result: null });
    const encrypted = await engine.encrypt(state, encoded);
    if (!encrypted.ok) {
      // A state that the engine cannot use is no usable state.
      if (encrypted.kind === "failure" && (encrypted.reason === "removed" || encrypted.reason === "state")) {
        return success({ entry, result: null });
      }
      return encrypted;
    }
    return success({ entry: { ...entry, state: encrypted.value.state }, result: { epoch: state.epoch, message: encrypted.value.message } });
  }

  /** What becomes of a chat after the answer of the gateway to a `chat_leave` frame: it is forgotten, or the answer is a failure. */
  function left(groupId: string, answer: Outcome<object>): Promise<Outcome<void>> | Outcome<void> {
    if (!answer.ok) return answer;
    const type = textOf(answer.value, "type");
    if (type === "chat_updated") return forget(groupId);
    return type === "error" ? failure(frameReason(textOf(answer.value, "code")), MESSAGES.refused) : unknown(MESSAGES.bad_answer);
  }

  /**
   * Commits the removal of the leaves that `leavesOf` names in a chat.
   *
   * Two members may remove the same leaf at the same moment: the gateway takes one of the two commits, and the other one then names a leaf
   * that is gone. The call reads the leaves of the chat again and commits again without the leaves that are done, at most five times after
   * the first commit, as the outbox bounds its own attempts. The leaf of this device is never one of them.
   */
  async function removeLeaves(groupId: string, leavesOf: (state: GroupState, chat: StoredChat) => string[]): Promise<Outcome<void>> {
    for (let attempt = 1; ; attempt += 1) {
      const found = await chatOf(groupId);
      if (!found.ok) return found;
      // A device does not remove its own leaf: the group engine refuses a commit that does.
      const leaves = leavesOf(found.value.state, found.value.chat).filter((leaf) => leaf !== identity.deviceId);
      if (leaves.length === 0) return success(undefined);
      const committed = await outbox.commit(groupId, [], leaves);
      if (committed.ok) return success(undefined);
      if (committed.kind !== "failure" || committed.reason !== "unknown_leaf" || attempt > REMOVAL_ATTEMPTS) return committed;
    }
  }

  /**
   * Leaves a chat with a `chat_leave` frame.
   *
   * A device that holds a usable state of the chat encrypts the content that says that its account leaves, and stores the state
   * that the encryption advanced before the frame leaves. The gateway queues that content for the accounts that stay, and
   * refuses the frame when the epoch of the chat moved on: the events that say so are processed, and the content is encrypted
   * for the new epoch and sent again, at most five times in all. A device without a usable state sends the frame without a
   * message.
   */
  async function leave(groupId: string): Promise<Outcome<void>> {
    const found = await groups.read(groupId);
    if (!found.ok) return found;
    const entry = found.value;
    if (entry !== null && entry.state !== null && entry.kind === CHAT) {
      const content: Content = { version: 1, kind: CHAT_LEAVE, id: crypto.randomUUID(), timer: null, sentAt: clock.now(), body: {} };
      const encoded = encodeContent(content);
      if (!encoded.ok) return encoded;
      for (let attempt = 1; ; attempt += 1) {
        const made = await groups.update(groupId, (current) => sealLeave(current, encoded.value));
        if (!made.ok) return made;
        if (made.value === null) break;
        const answer = await sendFrame({ type: "chat_leave", group_id: groupId, epoch: made.value.epoch, message: made.value.message });
        if (!answer.ok) return answer;
        const type = textOf(answer.value, "type");
        if (type === "chat_updated") return forget(groupId);
        if (type !== "error") return unknown(MESSAGES.bad_answer);
        if (textOf(answer.value, "code") !== "conflict") return failure(frameReason(textOf(answer.value, "code")), MESSAGES.refused);
        if (attempt >= LEAVE_ATTEMPTS) return failure("conflict", MESSAGES.epoch);
        // The epoch of the chat moved on: the events that say so are processed, and the content is encrypted again.
        const idle = await inbox.flush(groupId);
        if (!idle.ok) return idle;
        if (!(await movedBeyond(groupId, made.value.epoch, WAIT_SECONDS))) return failure("conflict", MESSAGES.epoch);
      }
    }
    return left(groupId, await sendFrame({ type: "chat_leave", group_id: groupId }));
  }

  const rule: ChatRule = {
    async tree(groupId: string, epoch: number): Promise<Outcome<string | null>> {
      const answer = await request("GET", `/v1/groups/${encodeURIComponent(groupId)}/tree`, epoch);
      if (!answer.ok) {
        if (answer.kind === "failure" && answer.reason === "not_found") return success(null);
        return answer;
      }
      return success(answer.value);
    },

    async admit(welcome: ChatWelcome): Promise<Outcome<string | null>> {
      if (closed) return unknown(MESSAGES.closed);
      // A chat to which a blocked account adds the person is not reported.
      if (await conversations.blocked(welcome.committer)) return success(null);
      // The state of the chat comes with the welcome: a new member knows the name and the roles at once.
      const chat: StoredChat = { state: { ...welcome.state, accepted: false }, left: [], gone: [], accepted: false };
      const written = await store.write(chatKey(welcome.groupId), JSON.stringify(chat));
      return written.ok ? success(welcome.committer) : written;
    },

    async rejoin(welcome: ChatWelcome): Promise<Outcome<void>> {
      if (closed) return unknown(MESSAGES.closed);
      const stored = await readChat(welcome.groupId);
      if (!stored.ok) return stored;
      const chat = stored.value;
      if (chat === null) return failure("chat", MESSAGES.chat);
      // The person decided about the chat already. An account that left and a leaf that was a pending removal stay so while they are in the group.
      const left = chat.left.filter((account) => welcome.accounts.includes(account));
      // The state of the welcome is the state of an admin of the state that the device holds. A committer that is no admin of that state
      // leaves it as it is: the device could not read the states that came in between. An account that left is no admin of the state that is taken.
      const applied = applyChatState(chat.state, welcome.committer, { ...welcome.state, accepted: chat.accepted }, left);
      const updated: StoredChat = {
        state: applied.ok ? applied.value : chat.state,
        left,
        gone: chat.gone.filter((leaf) => welcome.leaves.includes(leaf) && leaf !== identity.deviceId),
        accepted: chat.accepted,
      };
      const written = await store.write(chatKey(welcome.groupId), JSON.stringify(updated));
      return written.ok ? success(undefined) : written;
    },

    async introduce(members: NewMember[]): Promise<Outcome<void>> {
      if (closed) return unknown(MESSAGES.closed);
      for (const member of members) {
        const pinned = await book.pin(member.account, member.identityKey, INTRODUCED);
        if (!pinned.ok) return pinned;
      }
      return success(undefined);
    },

    async commit(groupId: string): Promise<Outcome<CommitRule>> {
      const stored = await readChat(groupId);
      if (!stored.ok) return stored;
      const chat = stored.value;
      const present: ChatState = chat?.state ?? { groupId, name: "", admins: [], postPolicy: EVERYONE, accepted: false };
      return success(chatCommitRule(present, chat?.left ?? []));
    },

    async state(groupId: string, sender: string, body: object): Promise<Outcome<ClientEvent | null>> {
      if (closed) return unknown(MESSAGES.closed);
      const found = await groups.read(groupId);
      if (!found.ok) return found;
      const state = found.value?.state ?? null;
      if (state === null) return success(null);
      const stored = await readChat(groupId);
      if (!stored.ok) return stored;
      const chat = stored.value;
      if (chat === null) return success(null);
      const next = readState(body, groupId, chat.accepted);
      if (next === null) return failure("chat_state", MESSAGES.chat_state);
      const applied = applyChatState(chat.state, sender, next, chat.left);
      if (!applied.ok) return applied;
      const updated: StoredChat = { ...chat, state: applied.value };
      const written = await store.write(chatKey(groupId), JSON.stringify(updated));
      if (!written.ok) return written;
      return success(snapshot(groupId, sender, updated, state.accounts));
    },

    async changed(
      groupId: string,
      committer: string,
      before: GroupState,
      after: GroupState,
      replaced: ReplacedLeaf[],
    ): Promise<Outcome<ClientEvent | null>> {
      const stored = await readChat(groupId);
      if (!stored.ok) return stored;
      const chat = stored.value;
      if (chat === null) return success(null);
      // An account without a leaf left the chat, an account that the commit adds again is no account that left, and a leaf that is gone or
      // that the commit replaced is no pending removal. A leaf is replaced for its account: the device identifier alone names no device.
      const left = chat.left.filter((account) => after.accounts.includes(account) && !gained(before, after, account));
      const gone = chat.gone.filter(
        (leaf) => after.leaves.includes(leaf) && !replaced.some((item) => item.leaf === leaf && item.account === ownerOf(after, leaf)),
      );
      let updated = chat;
      if (left.length !== chat.left.length || gone.length !== chat.gone.length) {
        updated = { ...chat, left, gone };
        const written = await store.write(chatKey(groupId), JSON.stringify(updated));
        if (!written.ok) return written;
      }
      return success(snapshot(groupId, committer === "" ? null : committer, updated, after.accounts));
    },

    async leave(groupId: string, sender: string): Promise<Outcome<ClientEvent | null>> {
      if (closed) return unknown(MESSAGES.closed);
      const found = await groups.read(groupId);
      if (!found.ok) return found;
      const state = found.value?.state ?? null;
      if (state === null) return success(null);
      const stored = await readChat(groupId);
      if (!stored.ok) return stored;
      const chat = stored.value;
      if (chat === null) return success(null);
      // The sender is the account of the leaf that signed the content: an account can only say that it left itself.
      if (chat.left.includes(sender)) return success(null);
      // The account that leaves is no admin any more, whatever the state that the library holds names.
      const admins = chat.state.admins.filter((admin) => admin !== sender);
      const updated: StoredChat = { ...chat, state: { ...chat.state, admins }, left: [...chat.left, sender] };
      const written = await store.write(chatKey(groupId), JSON.stringify(updated));
      if (!written.ok) return written;
      return success(snapshot(groupId, sender, updated, state.accounts));
    },

    async removed(groupId: string): Promise<void> {
      if (closed) return;
      await outbox.fail(groupId);
    },

    async show(groupId: string): Promise<boolean> {
      const stored = await readChat(groupId);
      return stored.ok && stored.value !== null && stored.value.accepted;
    },

    async sync(frame: object): Promise<void> {
      if (closed) return;
      try {
        const groupId = textOf(frame, "group_id");
        if (groupId === null || !isGroupId(groupId)) return;
        const claimed = own(frame, "removals");
        const added = own(frame, "additions");
        if (!Array.isArray(claimed) || !Array.isArray(added)) return;
        const additions: { account: string; deviceId: string }[] = [];
        for (const item of added) {
          if (!isRecord(item)) continue;
          const account = own(item, "account");
          const deviceId = own(item, "device_id");
          if (typeof account === "string" && typeof deviceId === "string") additions.push({ account, deviceId });
        }
        // The frame is a claim of the gateway: only a leaf of the state is a removal, and its account is the account of the state. The value is written in the turn of the group, like the values of the events.
        const found = await groups.update(groupId, async (entry) => {
          const state = entry?.state ?? null;
          if (entry === null || state === null || entry.kind !== CHAT) return success({ entry, result: null });
          const stored = await readChat(groupId);
          if (!stored.ok || stored.value === null) return success({ entry, result: null });
          const chat = stored.value;
          const leaves = claimed.filter((leaf): leaf is string => typeof leaf === "string" && state.leaves.includes(leaf));
          if (leaves.length === 0) return success({ entry, result: null });
          const gone = [...new Set([...chat.gone, ...leaves])];
          let updated = chat;
          if (gone.length !== chat.gone.length) {
            updated = { ...chat, gone };
            const written = await store.write(chatKey(groupId), JSON.stringify(updated));
            if (!written.ok) return written;
          }
          // An admin replaces the leaf of an account whose new device the frame names. The leaf of an account that left is not replaced: it goes with the next message of a member.
          // A device whose chat is stalled commits nothing: it cannot follow the chat. A member that is no admin replaces a leaf that the frame
          // names in its additions only when the leaf of every admin is a pending removal, which is what the gateway says with that name.
          const replace: Replacement[] = [];
          const devices: string[] = [];
          const admin = updated.state.admins.includes(me);
          const alone =
            !admin &&
            state.leaves.every((leaf, index) => !updated.state.admins.includes(state.accounts[index] ?? "") || updated.gone.includes(leaf));
          if (!entry.stalled && entry.removed !== true && (admin || alone)) {
            for (const leaf of leaves) {
              const account = ownerOf(state, leaf);
              if (account === null || updated.left.includes(account) || replace.some((item) => item.leaf === leaf)) continue;
              // A device does not replace its own leaf.
              if (leaf === identity.deviceId) continue;
              // The commit adds the devices that the frame names for the account, and no other device of the account.
              const named = additions.filter((item) => item.account === account && !state.leaves.includes(item.deviceId)).map((item) => item.deviceId);
              // The frame names the leaf itself: the device of the leaf comes again with a new key package.
              const again = named.length === 0 && additions.some((item) => item.account === account && item.deviceId === leaf);
              if (named.length === 0 && !again) continue;
              if (!admin && !again) continue;
              replace.push({ account, leaf });
              for (const deviceId of named) if (!devices.includes(deviceId)) devices.push(deviceId);
              if (again) devices.push(leaf);
            }
          }
          const result: Replace | null =
            replace.length === 0 ? null : { accounts: [...new Set(replace.map((item) => item.account))], devices, leaves: replace };
          return success({ entry, result });
        });
        if (!found.ok || found.value === null) return;
        // The commit is not waited for here: its event needs the turn of the group, which this step holds no more. A commit that is refused changes nothing, and the gateway sends the pending changes again.
        void outbox
          .commit(groupId, found.value.accounts, [], found.value.leaves, () => storedState(groupId), found.value.devices)
          .then(async (committed) => {
            // The new device reads the tree of the new epoch at the gateway, like the device of an account that `members.add` adds.
            if (committed.ok) await putTree(groupId, committed.value.epoch);
          })
          .catch(() => undefined);
      } catch {
        // A frame that the device cannot follow changes nothing. The gateway sends the pending changes again.
      }
    },
  };

  const chats: Chats = {
    members: {
      add(groupId: string, account: string): Promise<Outcome<void>> {
        if (closed) return Promise.resolve(unknown(MESSAGES.closed));
        return inChatTurn(groupId, async () => {
          const found = await chatOf(groupId);
          if (!found.ok) return found;
          const { state, chat } = found.value;
          if (account === "" || account === me) return failure("account", MESSAGES.account);
          if (!chat.state.admins.includes(me)) return failure("forbidden", MESSAGES.forbidden);
          // The state of the chat goes into the welcome of the commit: a state that no frame can carry is refused before a key package is taken.
          if (chatStateData(chat.state) === null) return failure("too_large", MESSAGES.too_large);
          // An account that left the chat comes back only when its leaves are gone from the group: a commit removes them before the commit that adds the account.
          if (chat.left.includes(account)) {
            const removed = await removeLeaves(groupId, (current) => current.leaves.filter((_, index) => current.accounts[index] === account));
            if (!removed.ok) return removed;
          }
          // A leaf of the account that the gateway named as a pending removal goes with a new device of the account.
          const replace: Replacement[] = chat.gone.flatMap((leaf) => (ownerOf(state, leaf) === account ? [{ account, leaf }] : []));
          const committed = await outbox.commit(groupId, [account], [], replace, () => storedState(groupId));
          if (!committed.ok) return committed;
          // The new member reads the tree of the new epoch, and the state of the chat goes out in that epoch.
          const stored = await putTree(groupId, committed.value.epoch);
          if (!stored.ok) return stored;
          const latest = await storedState(groupId);
          if (!latest.ok) return latest;
          return latest.value === null ? success(undefined) : sendState(groupId, latest.value);
        });
      },

      remove(groupId: string, account: string): Promise<Outcome<void>> {
        if (closed) return Promise.resolve(unknown(MESSAGES.closed));
        return inChatTurn(groupId, async () => {
          const found = await chatOf(groupId);
          if (!found.ok) return found;
          const { chat } = found.value;
          if (account === "" || account === me) return failure("account", MESSAGES.account);
          if (!chat.state.admins.includes(me) && !chat.left.includes(account)) return failure("forbidden", MESSAGES.forbidden);
          return removeLeaves(groupId, (state) => state.leaves.filter((_, index) => state.accounts[index] === account));
        });
      },

      decide(groupId: string, accept: boolean): Promise<Outcome<void>> {
        if (closed) return Promise.resolve(unknown(MESSAGES.closed));
        return inChatTurn(groupId, async () => {
          if (!isGroupId(groupId)) return failure("group_id", MESSAGES.group_id);
          if (accept) {
            // The value is written in the turn of the group, so that no state of an event is written over it.
            const decided = await groups.update(groupId, async (entry) => {
              if (entry?.removed === true) return failure("removed", MESSAGES.removed);
              const stored = await readChat(groupId);
              if (!stored.ok) return stored;
              const chat = stored.value;
              if (chat === null) return failure("chat", MESSAGES.chat);
              if (chat.accepted) return success({ entry, result: undefined });
              const updated: StoredChat = { ...chat, accepted: true, state: { ...chat.state, accepted: true } };
              const written = await store.write(chatKey(groupId), JSON.stringify(updated));
              return written.ok ? success({ entry, result: undefined }) : written;
            });
            if (!decided.ok) return decided;
            // The messages that waited for the decision go to the application.
            return inbox.flush(groupId);
          }
          // A chat whose account was removed takes no frame: the person clears it from the library.
          const found = await groups.read(groupId);
          if (!found.ok) return found;
          const entry = found.value;
          if (entry === null || entry.removed !== true) return leave(groupId);
          const trace: GroupEntry = { ...entry, accounts: [], sequence: null, sequences: {}, pending: null, outgoing: [], undelivered: [], timer: null };
          return forget(groupId, { ...trace, stalled: false, removed: true });
        });
      },
    },

    async create(name: string): Promise<Outcome<string>> {
      if (closed) return unknown(MESSAGES.closed);
      if (typeof name !== "string" || name.length === 0 || name.length > NAME_MAX_CHARACTERS) {
        return failure("chat_state", MESSAGES.chat_state);
      }
      const groupId = toBase64Url(crypto.getRandomValues(new Uint8Array(GROUP_ID_BYTES)));
      const state = await engine.create(groupId);
      if (!state.ok) return state;
      const entry: GroupEntry = {
        kind: CHAT,
        accounts: [me],
        state: state.value,
        number: 0,
        sequence: null,
        pending: null,
        outgoing: [],
        undelivered: [],
        timer: null,
        stalled: false,
      };
      const chat: StoredChat = {
        state: { groupId, name, admins: [me], postPolicy: EVERYONE, accepted: true },
        left: [],
        gone: [],
        accepted: true,
      };
      // The entry and the value of the chat are stored before the frame leaves: a stop between the two leaves an
      // entry that the next start takes up.
      const written = await store.write(chatKey(groupId), JSON.stringify(chat));
      if (!written.ok) return written;
      const stored = await groups.update(groupId, () => Promise.resolve(success({ entry, result: undefined })));
      if (!stored.ok) {
        await store.remove(chatKey(groupId));
        return stored;
      }
      const answer = await sendFrame({ type: "create_group", kind: CHAT, accounts: [me], service: null, group_id: groupId });
      if (!answer.ok) {
        await forget(groupId);
        return answer;
      }
      if (textOf(answer.value, "type") !== "group_created" || textOf(answer.value, "group_id") !== groupId) {
        await forget(groupId);
        return unknown(MESSAGES.bad_answer);
      }
      return success(groupId);
    },

    update(next: ChatState): Promise<Outcome<void>> {
      if (closed) return Promise.resolve(unknown(MESSAGES.closed));
      const groupId = next.groupId;
      return inChatTurn(groupId, async () => {
        const found = await chatOf(groupId);
        if (!found.ok) return found;
        const { chat } = found.value;
        const applied = applyChatState(chat.state, me, { ...next, groupId, accepted: chat.accepted }, chat.left);
        if (!applied.ok) return applied;
        // The state of the chat goes into the welcome of each commit that adds a device: a state that no frame can carry is refused.
        if (chatStateData(applied.value) === null) return failure("too_large", MESSAGES.too_large);
        // The gateway learns the roles and the post policy, and never the name of the chat.
        const answer = await sendFrame({ type: "chat_roles", group_id: groupId, admins: applied.value.admins, post_policy: applied.value.postPolicy });
        if (!answer.ok) return answer;
        const type = textOf(answer.value, "type");
        if (type === "error") return failure(frameReason(textOf(answer.value, "code")), MESSAGES.roles);
        if (type !== "chat_updated") return unknown(MESSAGES.bad_answer);
        return sendState(groupId, applied.value);
      });
    },

    send(groupId: string, text: string): Promise<Outcome<string>> {
      if (closed) return Promise.resolve(unknown(MESSAGES.closed));
      return inChatTurn(groupId, async () => {
        const found = await chatOf(groupId);
        if (!found.ok) return found;
        const { chat } = found.value;
        if (!chat.accepted) return failure("not_accepted", MESSAGES.not_accepted);
        // The leaves of the accounts that left the chat go before the message. No claim of the gateway removes a leaf:
        // an account is in `left` only when this device read the content that says so.
        const cleared = await removeLeaves(groupId, (state, current) =>
          state.leaves.filter((_, index) => current.left.includes(state.accounts[index] ?? "")),
        );
        // A member that is no admin sends its message without a removal that the gateway refuses, because the account did not leave there
        // or because the member may not remove it. The leaf stays pending for the next attempt. Each other refusal ends the call.
        if (!cleared.ok && !(cleared.kind === "failure" && cleared.reason === "forbidden" && !chat.state.admins.includes(me))) return cleared;
        const current = await groups.read(groupId);
        if (!current.ok) return current;
        const content: Content = { version: 1, kind: TEXT, id: crypto.randomUUID(), timer: timerOf(current.value), sentAt: clock.now(), body: { text } };
        return outbox.send(groupId, content);
      });
    },

    close(): void {
      if (closed) return;
      closed = true;
      ending.abort();
      for (const end of [...waiting]) end(false);
    },
  };

  inbox.onChat(rule);
  connection.onOpen(() => {
    void storeTrees().catch(() => undefined);
    return Promise.resolve();
  });
  return chats;
}

/** The name under which the encrypted storage holds what the library knows of a chat. */
function chatKey(groupId: string): string {
  return `${CHAT_PREFIX}${groupId}`;
}

/** The account of a leaf in a state, or `null` if the state holds no such leaf. */
function ownerOf(state: GroupState, leaf: string): string | null {
  const index = state.leaves.indexOf(leaf);
  return index === -1 ? null : (state.accounts[index] ?? null);
}

/** Whether the commit that moved a state from `before` to `after` gave a leaf to the account. */
function gained(before: GroupState, after: GroupState, account: string): boolean {
  const beforeCount = before.accounts.filter((name) => name === account).length;
  const afterCount = after.accounts.filter((name) => name === account).length;
  if (afterCount > beforeCount) return true;
  return after.leaves.some((leaf, index) => after.accounts[index] === account && !before.leaves.includes(leaf));
}

/** The state of a chat that the body of a content names, or `null` if the body names none. */
function readState(body: object, groupId: string, accepted: boolean): ChatState | null {
  const name = own(body, "name");
  const admins = own(body, "admins");
  const postPolicy = own(body, "postPolicy");
  if (typeof name !== "string" || !isTexts(admins) || typeof postPolicy !== "string") return null;
  return { groupId, name, admins, postPolicy, accepted };
}

/** What a stored text holds for a chat, or `null` if the text is no such value. */
function parseChat(text: string, groupId: string): StoredChat | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { state, left, gone, accepted } = value;
  if (!isTexts(left) || !isTexts(gone) || typeof accepted !== "boolean") return null;
  const read = parseState(state, groupId);
  if (read === null) return null;
  // An account that left the chat is no admin of the state that is read, whatever a value that was stored earlier names. A chat whose admins
  // all left is read as well: it has no admin, and its members still read and send.
  const admins = read.admins.filter((admin) => !left.includes(admin));
  return { state: { ...read, admins }, left, gone, accepted };
}

/** The state of a chat that a stored text holds, or `null` if it holds no such state. */
function parseState(value: unknown, groupId: string): ChatState | null {
  if (!isRecord(value)) return null;
  const { groupId: id, name, admins, postPolicy, accepted } = value;
  if (id !== groupId || typeof name !== "string" || !isTexts(admins) || typeof postPolicy !== "string" || typeof accepted !== "boolean") {
    return null;
  }
  return { groupId: id, name, admins, postPolicy, accepted };
}

/** The own field of a frame or of a body, or `undefined`. */
function own(frame: object, name: string): unknown {
  return Object.hasOwn(frame, name) ? (frame as Record<string, unknown>)[name] : undefined;
}

/** The own field of a frame that is a text, or `null`. */
function textOf(frame: object, name: string): string | null {
  const value = own(frame, name);
  return typeof value === "string" ? value : null;
}

/** Whether a value is an object that is neither `null` nor an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a value is a list of texts. */
function isTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

/** Whether a text is an identifier of a group that the library stores. */
function isGroupId(value: string): boolean {
  return value !== "" && value.length <= GROUP_ID_MAX_CHARACTERS && !value.includes("/");
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}
