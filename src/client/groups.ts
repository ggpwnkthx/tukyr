/**
 * The groups of one client device: one stored value for each group, and a
 * turn of its own for each group.
 *
 * ## The stored value of a group
 *
 * The name of the value is `group/` and the identifier of the group, and its
 * text is the JSON of a `GroupEntry`. Only `GroupBook` writes that value. The
 * inbox, the outbox and every other part of the library change a group
 * through `update`, which reads the entry, hands it to a change and writes
 * the entry that the change gives back. A change that gives `null` back
 * removes the group. A change that gives the entry it got back, unchanged,
 * writes nothing.
 *
 * A value that is no entry of its group gives the failure `group`: nothing of
 * a stored value is trusted because it was stored. An entry that was stored
 * before the member `stalled` existed counts as one without the mark.
 *
 * Two members of an entry belong together:
 *
 * - `pending` is a commit that the outbox made and whose answer is not known
 *   yet. It keeps the frame of the commit: its epoch and its proposals beside
 *   its text and the state after it, so that the outbox can send the same
 *   frame again. Only the inbox takes the state of a pending commit, when the
 *   event of that commit arrives.
 * - `stalled` says that the group is broken: the inbox refused a commit, or
 *   the outbox got a `conflict` and no newer commit came within 30 seconds.
 *   The gateway tells nobody that a group is broken, so the mark lets the
 *   caller start a new conversation. Every commit that is applied clears it.
 *   A chat that is stalled is not broken: its device cannot follow it, and a
 *   welcome for a later epoch brings it back. A commit that replaced the leaf
 *   of the device sets the mark of a chat.
 * - `removed` says that a commit which the rule accepted left the own account
 *   without a leaf: the group is over for this device, and a welcome of a chat
 *   for a later epoch is a new invitation. An entry that was stored before the
 *   mark existed counts as one without it.
 *
 * `sequence` is the number of the last message of the group that the inbox
 * processed, whatever its topic, and `sequences` holds the number that the
 * messages of each topic reached. An entry that was stored before `sequences`
 * existed holds no such number: its `sequence` then counts for the topic of
 * the next message.
 *
 * The kind of an entry is `chat` for a chat. The accounts of such an entry
 * follow the accounts of its state, and the ratchet tree that the outbox made
 * for a welcome of the chat is stored under `chat-tree/<groupId>/<epoch>`
 * until the chats stored it at the gateway.
 *
 * ## The turn of a group
 *
 * `update` runs the changes of one group one after the other, each one after
 * the change before it ended, so that two changes never decide on the same
 * entry. The turn belongs to `GroupBook` alone: it is kept for each storage
 * and each group and does not use `inTurn` of `store.ts`. An operation of the
 * group engine checks a member with `checkMember` of `contacts.ts` inside a
 * change, and `checkMember` takes the turn of the storage; a group turn that
 * waited for that turn would wait for itself.
 *
 * The other way round is a rule for the caller: a change must not wait for an
 * answer of the gateway or for an event while it runs, because the inbox needs
 * the turn of the group to process the event that it waits for. A caller must
 * not hold the turn of `inTurn` of the storage while it calls `update` either.
 *
 * `onGroupChange` tells a caller when an entry was written, after the turn of
 * the group ended. It is the only way to wait for a state of a group without
 * holding its turn.
 *
 * The module uses only the text codec of a browser. It writes nothing to a
 * log, and no failure names a value, a key or a text of a message.
 */

import { failure, success, unknown, type Failure, type Outcome } from "../result.ts";
import { decodeContent, type Content } from "./content.ts";
import type { ClientEvent } from "./inbox.ts";
import type { GroupState } from "./mls.ts";
import type { SealedStore } from "./store.ts";

/** The state of one group on one device, with what the library keeps beside it. */
export interface GroupEntry {
  /** The kind of the group: `device`, `service`, `conversation` or `chat`. */
  kind: string;
  /** The accounts of the group. */
  accounts: string[];
  /** The state of the group, or `null` for an entry that has none yet. */
  state: GroupState | null;
  /** The number of the last event of the group that the inbox processed. */
  number: number;
  /** The sequence number of the last message of the group that the inbox processed, whatever its topic, or `null`. */
  sequence: number | null;
  /**
   * The sequence number that the messages of each topic of the group reached, or nothing for an entry that was stored before
   * the numbers were kept for each topic: its `sequence` then counts for the topic of the next message.
   */
  sequences?: Record<string, number>;
  /** The commit that the outbox made and whose answer is not known yet, or `null`. */
  pending: PendingCommit | null;
  /** The messages that the outbox encrypted and that the gateway did not send back yet. */
  outgoing: OutgoingMessage[];
  /** The events that the inbox stored and did not give to the application yet. */
  undelivered: ClientEvent[];
  /** The timer of the conversation in seconds, or `null` for no timer. */
  timer: number | null;
  /** Whether the group is broken: a commit was refused, or a `conflict` brought no newer commit within 30 seconds. */
  stalled: boolean;
  /**
   * Whether a commit that the rule accepted left the own account without a leaf: the group is over for this device, and a welcome of a
   * chat for a later epoch is a new invitation. An entry that was stored before the mark existed has none.
   */
  removed?: boolean;
}

/** A commit that was made and whose answer is not known yet. */
export interface PendingCommit {
  /** The text of the commit, which the gateway forwards without reading it. */
  commit: string;
  /** The state of the group after the commit. */
  state: GroupState;
  /** The epoch of the group that the commit was made for. */
  epoch: number;
  /** The proposals of the commit, as the frame of the commit carries them. */
  proposals: object[];
}

/** A message that the outbox encrypted for a group. */
export interface OutgoingMessage {
  /** The identifier of the message: the group, the account of the sender and the identifier of the content. */
  messageId: string;
  /** The idempotency key of the message, which every attempt to send it carries. */
  key: string;
  /** The epoch of the group that the message was encrypted for. */
  epoch: number;
  /** The text of the encrypted message. */
  message: string;
  /** The content of the message. */
  content: Content;
}

/** The groups of one client device. */
export interface GroupBook {
  /** The entry of a group, or `null` when the device holds no entry of the group. */
  read(groupId: string): Promise<Outcome<GroupEntry | null>>;
  /** The identifiers of the groups of the device. */
  list(): Promise<Outcome<string[]>>;
  /** Changes the entry of a group in the turn of the group and gives the result of the change. */
  update<T>(groupId: string, change: GroupChange<T>): Promise<Outcome<T>>;
}

/** The change of the entry of a group: it gives the new entry, or `null` to remove the group, and its result. */
export type GroupChange<T> = (entry: GroupEntry | null) => Promise<Outcome<{ entry: GroupEntry | null; result: T }>>;

/** The function that is called after an entry of a group was written. */
export type GroupListener = (groupId: string) => void;

/** The prefix of the name under which the encrypted storage holds the entry of a group. */
const STORAGE_PREFIX = "group/";

/** The prefix of the name under which the encrypted storage holds a message. */
const MESSAGE_PREFIX = "message/";

/** The prefix of the name under which the encrypted storage holds what the outbox knows of a message. */
const OUTGOING_PREFIX = "outgoing/";

/** The prefix of the name under which the encrypted storage holds the ratchet tree of a welcome of a chat. */
const TREE_PREFIX = "chat-tree/";

/** The largest number of characters of the identifier of a group. */
const GROUP_ID_MAX_CHARACTERS = 255;

const MESSAGES = {
  group_id: "The group identifier is not valid.",
  group: "The stored group is not valid.",
  change: "The change of the group could not be completed.",
} as const;

/** The listeners of each book. */
const listeners = new WeakMap<GroupBook, Set<GroupListener>>();

/** The turn of each group: the last change that was started, by storage and by group. */
const turns = new WeakMap<SealedStore, Map<string, Promise<void>>>();

/** The name under which the encrypted storage holds a message. */
export function messageKey(messageId: string): string {
  return `${MESSAGE_PREFIX}${messageId}`;
}

/** The name under which the encrypted storage holds what the outbox knows of a message. */
export function outgoingKey(messageId: string): string {
  return `${OUTGOING_PREFIX}${messageId}`;
}

/** The name under which the encrypted storage holds the ratchet tree of the epoch of a welcome of a chat. */
export function chatTreeKey(groupId: string, epoch: number): string {
  return `${TREE_PREFIX}${groupId}/${epoch}`;
}

/**
 * Opens the groups of a device on the encrypted storage of the library.
 *
 * Every method reads the storage at each call, so a restart of the application
 * keeps the groups.
 */
export function openGroupBook(store: SealedStore): GroupBook {
  const book: GroupBook = {
    read(groupId: string): Promise<Outcome<GroupEntry | null>> {
      if (!isGroupId(groupId)) return Promise.resolve(refused("group_id"));
      return load(store, groupId);
    },

    async list(): Promise<Outcome<string[]>> {
      const names = await store.list(STORAGE_PREFIX);
      if (!names.ok) return names;
      return success(names.value.map((name) => name.slice(STORAGE_PREFIX.length)));
    },

    update<T>(groupId: string, change: GroupChange<T>): Promise<Outcome<T>> {
      if (!isGroupId(groupId)) return Promise.resolve(refused("group_id"));
      const result = inGroupTurn(store, groupId, () => run(store, groupId, change));
      return result.then((outcome) => {
        if (outcome.ok && outcome.value.wrote) notify(book, groupId);
        return outcome.ok ? success(outcome.value.result) : outcome;
      });
    },
  };
  return book;
}

/**
 * Calls a listener after each entry that `groups` writes, outside of the turn
 * of the group.
 *
 * The listener runs after the change that wrote the entry ended and before
 * the next change of the group starts. It must not wait for a change of the
 * group: it is called from the turn of that group. The function that this
 * call gives back removes the listener.
 */
export function onGroupChange(groups: GroupBook, listener: GroupListener): () => void {
  const ofBook = listeners.get(groups) ?? new Set<GroupListener>();
  ofBook.add(listener);
  listeners.set(groups, ofBook);
  return () => {
    ofBook.delete(listener);
  };
}

/** Reads the entry of a group. */
async function load(store: SealedStore, groupId: string): Promise<Outcome<GroupEntry | null>> {
  const stored = await store.read(`${STORAGE_PREFIX}${groupId}`);
  if (!stored.ok) return stored;
  if (stored.value === null) return success(null);
  const entry = parseEntry(stored.value, groupId);
  return entry === null ? refused("group") : success(entry);
}

/** What one change of a group wrote. */
interface Run<T> {
  result: T;
  wrote: boolean;
}

/** Reads the entry of a group, hands it to a change and writes the entry that the change gives back. */
async function run<T>(store: SealedStore, groupId: string, change: GroupChange<T>): Promise<Outcome<Run<T>>> {
  const key = `${STORAGE_PREFIX}${groupId}`;
  const stored = await store.read(key);
  if (!stored.ok) return stored;
  const entry = stored.value === null ? null : parseEntry(stored.value, groupId);
  if (stored.value !== null && entry === null) return refused("group");

  let changed: Outcome<{ entry: GroupEntry | null; result: T }>;
  try {
    changed = await change(entry);
  } catch {
    // A change that throws tells nothing about what it did: the entry stays as it was read.
    return unknown(MESSAGES.change);
  }
  if (!changed.ok) return changed;

  const next = changed.value.entry;
  if (next === null) {
    if (stored.value === null) return success({ result: changed.value.result, wrote: false });
    const removed = await store.remove(key);
    if (!removed.ok) return removed;
    return success({ result: changed.value.result, wrote: true });
  }
  let text: string;
  try {
    text = JSON.stringify(next);
  } catch {
    // A value that no encoder takes is no entry that this book can store.
    return unknown(MESSAGES.change);
  }
  if (text === stored.value) return success({ result: changed.value.result, wrote: false });
  const written = await store.write(key, text);
  if (!written.ok) return written;
  return success({ result: changed.value.result, wrote: true });
}

/** Runs an operation on a group after the operations that were started before it on the same storage and group. */
function inGroupTurn<T>(store: SealedStore, groupId: string, operation: () => Promise<T>): Promise<T> {
  let ofStore = turns.get(store);
  if (ofStore === undefined) {
    ofStore = new Map<string, Promise<void>>();
    turns.set(store, ofStore);
  }
  const previous = ofStore.get(groupId) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(settled, settled);
  ofStore.set(groupId, tail);
  void tail.then(() => {
    // A later operation has its own entry, which stays until that operation is done.
    if (ofStore.get(groupId) === tail) ofStore.delete(groupId);
  });
  return result;
}

/** Calls the listeners of a book for a group. A listener that throws changes nothing. */
function notify(book: GroupBook, groupId: string): void {
  const ofBook = listeners.get(book);
  if (ofBook === undefined) return;
  for (const listener of [...ofBook]) {
    try {
      listener(groupId);
    } catch {
      // A listener that fails tells no other listener.
    }
  }
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/** The failure of a reason of `MESSAGES`, which every fault of that reason gives. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}

/** Whether a text is an identifier of a group that the library stores. */
function isGroupId(value: string): boolean {
  return value !== "" && value.length <= GROUP_ID_MAX_CHARACTERS && !value.includes("/");
}

/** The entry that a stored text holds for its group, or `null` if the text is no such entry. */
function parseEntry(text: string, groupId: string): GroupEntry | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { kind, accounts, state, number, sequence, pending, outgoing, undelivered, timer, stalled, removed, sequences } = value;
  if (!isText(kind) || !isTexts(accounts) || !isWhole(number)) return null;
  if (stalled !== undefined && typeof stalled !== "boolean") return null;
  if (removed !== undefined && typeof removed !== "boolean") return null;
  if (sequence !== null && !isWhole(sequence)) return null;
  let readSequences: Record<string, number> | undefined;
  if (sequences !== undefined) {
    if (!isRecord(sequences)) return null;
    readSequences = {};
    for (const [topic, last] of Object.entries(sequences)) {
      if (!isWhole(last)) return null;
      readSequences[topic] = last;
    }
  }
  if (timer !== null && !isWhole(timer)) return null;
  if (!Array.isArray(outgoing) || !Array.isArray(undelivered)) return null;

  const readState = state === null ? null : parseState(state, groupId);
  if (state !== null && readState === null) return null;
  const readPending = pending === null ? null : parsePending(pending, groupId);
  if (pending !== null && readPending === null) return null;

  const readOutgoing: OutgoingMessage[] = [];
  for (const item of outgoing) {
    const message = parseOutgoing(item);
    if (message === null) return null;
    readOutgoing.push(message);
  }
  const readEvents: ClientEvent[] = [];
  for (const item of undelivered) {
    const event = parseEvent(item);
    if (event === null) return null;
    readEvents.push(event);
  }

  return {
    kind,
    accounts,
    state: readState,
    number,
    sequence,
    sequences: readSequences,
    pending: readPending,
    outgoing: readOutgoing,
    undelivered: readEvents,
    timer,
    stalled: stalled === true,
    removed: removed === true,
  };
}

/** The state of a group that a stored value holds, or `null` if it holds no state of this group. */
function parseState(value: unknown, groupId: string): GroupState | null {
  if (!isRecord(value)) return null;
  const { groupId: id, epoch, bytes, accounts, leaves } = value;
  if (id !== groupId || !isWhole(epoch) || !isText(bytes) || !isTexts(accounts) || !isTexts(leaves)) return null;
  return { groupId: id, epoch, bytes, accounts, leaves };
}

/** The pending commit that a stored value holds, or `null` if it holds none that is valid. */
function parsePending(value: unknown, groupId: string): PendingCommit | null {
  if (!isRecord(value)) return null;
  const { commit, state, epoch, proposals } = value;
  if (!isText(commit) || !isWhole(epoch) || !Array.isArray(proposals)) return null;
  const readProposals: object[] = [];
  for (const proposal of proposals) {
    if (!isRecord(proposal)) return null;
    readProposals.push(proposal);
  }
  const readState = parseState(state, groupId);
  return readState === null ? null : { commit, state: readState, epoch, proposals: readProposals };
}

/** The outgoing message that a stored value holds, or `null` if it holds none that is valid. */
function parseOutgoing(value: unknown): OutgoingMessage | null {
  if (!isRecord(value)) return null;
  const { messageId, key, epoch, message, content } = value;
  if (!isText(messageId) || !isText(key) || !isWhole(epoch) || !isText(message)) return null;
  const readContent = parseContent(content);
  return readContent === null ? null : { messageId, key, epoch, message, content: readContent };
}

/** The event that a stored value holds, or `null` if it holds none that is valid. */
function parseEvent(value: unknown): ClientEvent | null {
  if (!isRecord(value)) return null;
  const { kind, groupId, messageId, sender, content, missing } = value;
  if (!isText(kind) || !isText(groupId) || !isOptionalText(messageId) || !isOptionalText(sender) || !isWhole(missing)) {
    return null;
  }
  if (content === null) return { kind, groupId, messageId, sender, content: null, missing };
  const readContent = parseContent(content);
  return readContent === null ? null : { kind, groupId, messageId, sender, content: readContent, missing };
}

/** The content that a stored value holds, read by the module of the content, or `null` if it holds none that is valid. */
function parseContent(value: unknown): Content | null {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    return null;
  }
  const decoded = decodeContent(text);
  return decoded.ok ? decoded.value : null;
}

/** Whether a value is an object that is neither `null` nor an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a value is a text. */
function isText(value: unknown): value is string {
  return typeof value === "string";
}

/** Whether a value is a text or `null`. */
function isOptionalText(value: unknown): value is string | null {
  return value === null || isText(value);
}

/** Whether a value is a list of texts. */
function isTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

/** Whether a value is a whole number that is not negative. */
function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
