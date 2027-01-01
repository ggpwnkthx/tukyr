/**
 * The chats of the client library: the chats of 1 to 100 accounts, whose
 * members, roles, post policy and name each client checks itself.
 *
 * ## What the library knows of a chat
 *
 * The gateway holds no key of a chat and never sees its name. The library
 * keeps one value for each chat under `chat/<groupId>`, which holds
 *
 * - the state of the chat: its name, its admins and its post policy, as an
 *   admin sent them in encrypted content, or `null` while no state arrived;
 * - the account whose commit added this device, which is the only account
 *   whose first state is taken;
 * - `left`: the accounts that the gateway named as having left the chat and
 *   whose leaves are still in the group;
 * - `gone`: the leaves that the gateway named as pending removals and that
 *   are still in the group;
 * - whether the person accepted the chat.
 *
 * The inbox gives the library its `ChatRule`, so that the inbox asks the
 * chats about each welcome, each commit and each message of a chat. The
 * chats give the application the events of a chat through the inbox: a
 * message request, each state and each applied commit, a refused commit or
 * welcome and a ratchet tree that does not fit its welcome.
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
 * such a commit or such a welcome. A state of the chat is taken only from an
 * admin of the state that the library holds, and the first state only from
 * the account that added the device. The library adds no member on a claim
 * of the gateway: a device enters a chat through `members.add` of an admin,
 * whose commit the group engine checks against the contact book.
 *
 * `left` and `gone` are claims of the gateway, which no client can verify: a
 * member that leaves sends no commit. A false claim can make a member remove
 * the leaves of an account that did not leave, when that member sends its
 * next message. The library takes that risk only for the accounts of `left`,
 * which the gateway does not deliver to any more: a pending removal of an
 * account that stayed is left to an admin, who removes the leaf of a
 * replaced device together with the new device of the account in
 * `members.add`.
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
 * and no tree is stored any more. The chats run no timer of the runtime.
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
import type { Content } from "./content.ts";
import type { Conversations } from "./conversations.ts";
import { chatTreeKey, type GroupBook, type GroupEntry } from "./groups.ts";
import type { Identity } from "./identity.ts";
import type { ChatRule, ChatWelcome, ClientEvent, Inbox } from "./inbox.ts";
import { toBase64Url } from "./keys.ts";
import type { CommitRule, GroupCrypto, GroupEngine, GroupState, NewMember } from "./mls.ts";
import type { Outbox, Replacement } from "./outbox.ts";
import type { SealedStore } from "./store.ts";
import { timerOf } from "./timers.ts";
import { gatewayOrigin, type ConnectionTokens } from "./token.ts";

/** The members of the chats of one client device. */
export interface ChatMembers {
  /** Adds the devices of an account to a chat that this account is an admin of, and sends the state of the chat in the new epoch. */
  add(groupId: string, account: string): Promise<Outcome<void>>;
  /** Removes the leaves of an account: an admin removes each account, and a member the accounts that left the chat. */
  remove(groupId: string, account: string): Promise<Outcome<void>>;
  /** Accepts the message request of a chat, or declines it and leaves the chat. */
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
  /** Sends a text to a chat, after the commit that removes the leaves of the accounts that left it. */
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
  /** The state that an admin sent, or `null` while no state arrived. */
  state: ChatState | null;
  /** The account whose commit added this device, or `null` for the creator of the chat. */
  adder: string | null;
  /** The accounts that the gateway named as having left the chat and whose leaves are still in the group. */
  left: string[];
  /** The leaves that the gateway named as pending removals and that are still in the group. */
  gone: string[];
  /** Whether the person accepted the chat. */
  accepted: boolean;
}

/** The kind of the entry of a chat. */
const CHAT = "chat";

/** The kind of the content that carries the state of a chat. */
const CHAT_STATE = "chat_state";

/** The kind of the content of a text. */
const TEXT = "text";

/** The kind of the event that tells the application about the state of a chat. */
const CHAT_STATE_EVENT = "chat_state";

/** The post policy of a chat whose state is not known yet. */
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

const MESSAGES = {
  chat: "The chat is not known.",
  group_id: "The group identifier is not valid.",
  chat_state: "The state of the chat is not valid.",
  forbidden: "Only an admin changes the members of a chat.",
  account: "The account is not valid.",
  not_accepted: "The chat is not accepted.",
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

  /** The admins of a chat whose state is not known yet: the account that added the device. */
  function adminsOf(chat: StoredChat): string[] {
    if (chat.state !== null) return chat.state.admins;
    return chat.adder === null ? [] : [chat.adder];
  }

  /** The event that tells the application about the state of a chat. */
  function snapshot(groupId: string, sender: string | null, chat: StoredChat, accounts: string[]): ClientEvent {
    const state = chat.state;
    const content: Content = {
      version: 1,
      kind: CHAT_STATE,
      id: crypto.randomUUID(),
      timer: null,
      sentAt: clock.now(),
      body: {
        groupId,
        name: state?.name ?? "",
        admins: state?.admins ?? [],
        postPolicy: state?.postPolicy ?? EVERYONE,
        members: accounts,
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
   */
  async function forget(groupId: string): Promise<Outcome<void>> {
    const chat = await store.remove(chatKey(groupId));
    if (!chat.ok) return chat;
    const removed = await groups.update(groupId, () => Promise.resolve(success({ entry: null, result: undefined })));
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
      const chat: StoredChat = { state: null, adder: welcome.committer, left: [], gone: [], accepted: false };
      const written = await store.write(chatKey(welcome.groupId), JSON.stringify(chat));
      return written.ok ? success(welcome.committer) : written;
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
      const state = chat?.state ?? null;
      const admins = state === null ? (chat === null || chat.adder === null ? [] : [chat.adder]) : state.admins;
      const present: ChatState = {
        groupId,
        name: state?.name ?? "",
        admins,
        postPolicy: state?.postPolicy ?? EVERYONE,
        accepted: chat?.accepted ?? false,
      };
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
      // The first state of a chat comes from the account whose commit added the device.
      if (chat.state === null && sender !== chat.adder) return failure("forbidden", MESSAGES.forbidden);
      const applied = applyChatState(chat.state, sender, next);
      if (!applied.ok) return applied;
      const updated: StoredChat = { ...chat, state: applied.value };
      const written = await store.write(chatKey(groupId), JSON.stringify(updated));
      if (!written.ok) return written;
      return success(snapshot(groupId, sender, updated, state.accounts));
    },

    async changed(groupId: string, committer: string, state: GroupState): Promise<Outcome<ClientEvent | null>> {
      const stored = await readChat(groupId);
      if (!stored.ok) return stored;
      const chat = stored.value;
      if (chat === null) return success(null);
      // An account without a leaf left the chat, and a leaf that is gone is no pending removal.
      const left = chat.left.filter((account) => state.accounts.includes(account));
      const gone = chat.gone.filter((leaf) => state.leaves.includes(leaf));
      let updated = chat;
      if (left.length !== chat.left.length || gone.length !== chat.gone.length) {
        updated = { ...chat, left, gone };
        const written = await store.write(chatKey(groupId), JSON.stringify(updated));
        if (!written.ok) return written;
      }
      return success(snapshot(groupId, committer === "" ? null : committer, updated, state.accounts));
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
        if (!Array.isArray(claimed)) return;
        // The frame is a claim of the gateway: only a leaf of the state is a removal, and its account is the
        // account of the state. The value is written in the turn of the group, like the values of the events.
        await groups.update(groupId, async (entry) => {
          const state = entry?.state ?? null;
          if (entry === null || state === null || entry.kind !== CHAT) return success({ entry, result: undefined });
          const stored = await readChat(groupId);
          if (!stored.ok || stored.value === null) return success({ entry, result: undefined });
          const chat = stored.value;
          const leaves = claimed.filter((leaf): leaf is string => typeof leaf === "string" && state.leaves.includes(leaf));
          if (leaves.length === 0) return success({ entry, result: undefined });
          const owners = leaves.map((leaf) => ownerOf(state, leaf)).filter((account): account is string => account !== null);
          const updated: StoredChat = { ...chat, left: [...new Set([...chat.left, ...owners])], gone: [...new Set([...chat.gone, ...leaves])] };
          const written = await store.write(chatKey(groupId), JSON.stringify(updated));
          return written.ok ? success({ entry, result: undefined }) : written;
        });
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
          if (!adminsOf(chat).includes(me)) return failure("forbidden", MESSAGES.forbidden);
          // A leaf of the account that the gateway named as a pending removal goes with a new device of the account.
          const replace: Replacement[] = chat.gone.flatMap((leaf) => (ownerOf(state, leaf) === account ? [{ account, leaf }] : []));
          const committed = await outbox.commit(groupId, [account], [], replace);
          if (!committed.ok) return committed;
          // The new member reads the tree of the new epoch, and the state of the chat goes out in that epoch.
          const stored = await putTree(groupId, committed.value.epoch);
          if (!stored.ok) return stored;
          if (chat.state === null) return success(undefined);
          return sendState(groupId, chat.state);
        });
      },

      remove(groupId: string, account: string): Promise<Outcome<void>> {
        if (closed) return Promise.resolve(unknown(MESSAGES.closed));
        return inChatTurn(groupId, async () => {
          const found = await chatOf(groupId);
          if (!found.ok) return found;
          const { state, chat } = found.value;
          if (account === "") return failure("account", MESSAGES.account);
          if (!adminsOf(chat).includes(me) && !chat.left.includes(account)) return failure("forbidden", MESSAGES.forbidden);
          const leaves = state.leaves.filter((_, index) => state.accounts[index] === account);
          if (leaves.length === 0) return success(undefined);
          const committed = await outbox.commit(groupId, [], leaves);
          return committed.ok ? success(undefined) : committed;
        });
      },

      decide(groupId: string, accept: boolean): Promise<Outcome<void>> {
        if (closed) return Promise.resolve(unknown(MESSAGES.closed));
        return inChatTurn(groupId, async () => {
          if (!isGroupId(groupId)) return failure("group_id", MESSAGES.group_id);
          if (accept) {
            // The value is written in the turn of the group, so that no state of an event is written over it.
            const decided = await groups.update(groupId, async (entry) => {
              const stored = await readChat(groupId);
              if (!stored.ok) return stored;
              const chat = stored.value;
              if (chat === null) return failure("chat", MESSAGES.chat);
              if (chat.accepted) return success({ entry, result: undefined });
              const updated: StoredChat = { ...chat, accepted: true, state: chat.state === null ? null : { ...chat.state, accepted: true } };
              const written = await store.write(chatKey(groupId), JSON.stringify(updated));
              return written.ok ? success({ entry, result: undefined }) : written;
            });
            if (!decided.ok) return decided;
            // The messages that waited for the decision go to the application.
            return inbox.flush(groupId);
          }
          const answer = await sendFrame({ type: "chat_leave", group_id: groupId });
          if (!answer.ok) return answer;
          if (textOf(answer.value, "type") !== "chat_updated") return unknown(MESSAGES.bad_answer);
          return forget(groupId);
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
        adder: null,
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
        if (chat.state === null) return failure("chat_state", MESSAGES.chat_state);
        const applied = applyChatState(chat.state, me, { ...next, groupId, accepted: chat.accepted });
        if (!applied.ok) return applied;
        // The gateway learns the roles and the post policy, and never the name of the chat.
        const answer = await sendFrame({ type: "chat_roles", group_id: groupId, admins: applied.value.admins, post_policy: applied.value.postPolicy });
        if (!answer.ok) return answer;
        if (textOf(answer.value, "type") !== "chat_updated") return unknown(MESSAGES.bad_answer);
        return sendState(groupId, applied.value);
      });
    },

    send(groupId: string, text: string): Promise<Outcome<string>> {
      if (closed) return Promise.resolve(unknown(MESSAGES.closed));
      return inChatTurn(groupId, async () => {
        const found = await chatOf(groupId);
        if (!found.ok) return found;
        const { state, chat } = found.value;
        if (!chat.accepted) return failure("not_accepted", MESSAGES.not_accepted);
        // The leaves of the accounts that left the chat go before the message. A pending removal of an account
        // that stayed is left to an admin, whatever the role of this account is.
        const leaves = chat.gone.filter((leaf) => {
          const owner = ownerOf(state, leaf);
          return owner !== null && chat.left.includes(owner);
        });
        if (leaves.length > 0) {
          const committed = await outbox.commit(groupId, [], leaves);
          if (!committed.ok) return committed;
        }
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
  const { state, adder, left, gone, accepted } = value;
  if (adder !== null && typeof adder !== "string") return null;
  if (!isTexts(left) || !isTexts(gone) || typeof accepted !== "boolean") return null;
  const read = state === null ? null : parseState(state, groupId);
  if (state !== null && read === null) return null;
  return { state: read, adder, left, gone, accepted };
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
