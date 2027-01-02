/**
 * The inbox of the client library: it processes each event of a group one
 * time and in order, and the receipt of an event is the last step of that
 * event.
 *
 * ## The steps of an event
 *
 * The gateway delivers the events of a group in the order of their numbers,
 * on the session of the device. For each `event` frame the inbox
 *
 * 1. processes the event in the turn of the group: it decrypts the message or
 *    applies the commit, and it writes the entry with the new state, the
 *    number of the event and the event in `undelivered`;
 * 2. writes the message itself under `message/<messageId>`;
 * 3. gives the event to the application with `emit`;
 * 4. takes the event out of `undelivered`, which is the mark of its delivery;
 * 5. sends the `receipt` frame of the group and the number.
 *
 * A write that does not succeed ends the event before the receipt: the
 * gateway sends the event again, and the inbox processes it again. An event
 * whose number is not larger than the number of the entry was processed
 * already: the inbox sends its receipt and does nothing else, after it gave
 * the events of that group that are still in `undelivered` to the application.
 *
 * A stop between two steps loses no message: the event whose entry was
 * written is in `undelivered` and reaches the application at the next start
 * and whenever the connection opens, before the next event, even when the
 * gateway sends no event again. A stop between the call of `emit` and the
 * mark of its delivery gives the application that event a second time at the
 * next start: the library cannot tell whether the application got it.
 *
 * ## The rule of a message
 *
 * `onEvent` gives the inbox an `EventRule`. The inbox asks the rule about the
 * sender of each message of another account: the sender of a message that
 * the group engine decrypted is the account of the checked certificate of
 * the leaf that signed it, and an event in `undelivered` keeps the sender of
 * its message. A message of the own account and an event without a sender
 * need no rule. Without a rule every message reaches the application.
 *
 * A message whose sender the rule refuses is processed like every other
 * message: its state and its number advance and it gets its receipt. It is
 * not stored under `message/<messageId>`, it is not put into `undelivered`
 * and it is not given to the application, whatever its kind. Only a timer
 * that it sets takes effect, because the next messages of this account would
 * otherwise show the other members that the sender is refused. The rule is asked again before the message is
 * stored and given to the application, and before each event of
 * `undelivered` leaves it: a rule that refuses the sender by then, because
 * the application blocked the account in the meantime, takes the event out
 * of `undelivered` and removes its stored copy.
 *
 * A message of a chat that the person did not accept yet is stored like
 * every other message and gets its receipt, and it waits in `undelivered`:
 * the chat rule is asked before a message of a chat is given to the
 * application, and `flush` gives the messages of a group that are waiting
 * when the person accepted the chat.
 *
 * The content of the kind `chat_leave` says that the account of its sender
 * leaves the chat. It is no message: the inbox does not store it and does not
 * give it to the application as a message, and it tells the chat rule about it
 * whatever the rule of the messages says about the sender. The application
 * learns about the leave from the event that the chat rule gives. The content
 * of this device is the same: the device takes its own account as left, so
 * that it keeps no right that the other clients deny it.
 *
 * A content of the kind `chat_state` that the chat rule refuses is no message
 * either: the inbox does not store it and does not give it to the application,
 * so that no event carries a state that the library did not take.
 *
 * A commit is applied whatever its sender: it carries no text for the
 * application, and a group that skipped a commit could not read its later
 * messages.
 *
 * The rule is called in the turn of the group of a message and outside of
 * that turn for the other calls. It must not take the turn of the storage or
 * the turn of a group: it reads a value of the storage and nothing else. A
 * rule that throws ends the event without a receipt, like a write that does
 * not succeed.
 *
 * ## An event without a receipt holds its group back
 *
 * An event that ends without a receipt before its number was stored would be
 * lost if a later event of its group were processed: the later event stores a
 * larger number, and the first event, when it comes again, counts as one that
 * was processed. So the inbox keeps the group and the number of such an event
 * in memory and processes no later event of that group, and sends no receipt
 * for it, until that number succeeded. This holds for a welcome whose
 * `prepare` gave no success as well.
 *
 * A welcome of a chat whose ratchet tree is not at the gateway yet, or whose
 * tree does not fit the welcome, is such an event as well: the inbox reads
 * the tree before it takes the turn of the new group, and it tells the
 * application once about a tree that does not fit, with an event of the kind
 * `chat_tree`.
 *
 * A storage that fails for a moment would freeze the conversation of that
 * event until the next start, and the gateway may drop the event in the
 * meantime. The inbox therefore keeps the frame of the event in memory, one
 * frame for each group, and processes it again
 *
 * - before the next event of its group,
 * - when the connection opens again,
 * - 5 seconds of the clock after its last attempt.
 *
 * A later event of the group is never kept: it gets no receipt, and the
 * gateway sends it again after the next connection. A retry that succeeds
 * releases the group at once; a retry that fails keeps the frame and waits
 * for the next one. The frames are bounded: the inbox keeps the frames of 32
 * groups at most. A group beyond that number is held by its number alone,
 * like a group whose event was never kept, until the gateway sends its events
 * again.
 *
 * ## Events that end with a receipt and nothing else
 *
 * The gateway sends at most 32 events without a receipt, so an event that
 * never gets one lets a hostile contact silence a device. These events get
 * their receipt and change nothing:
 *
 * - a welcome that `join` refuses: the inbox sends `commit_invalid` before
 *   the receipt, and stores nothing; a welcome of a chat that is refused
 *   tells the application with an event of the kind `chat_broken`;
 * - a welcome whose `admit` gives `false`: the receipt only;
 * - a welcome whose state names another group than the event, and a welcome
 *   for a group whose entry has a state and that is not stalled: the entry
 *   stays as it is;
 * - a message whose sender the `EventRule` refuses: the state, the number and
 *   the sequence number advance, and nothing is stored or given;
 * - an event of a group that the device does not hold, unless an earlier
 *   event of that group holds it back;
 * - a frame that is malformed but names a valid `group_id` and `number`.
 *
 * A result that is `unknown` gets no receipt.
 *
 * ## The sender of a message
 *
 * The sender of a message is the account of the checked certificate of the
 * leaf that signed it, which `process` of `GroupCrypto` gives. No account
 * comes from the frame. The identifier of a message is the identifier of the
 * group, the account of the sender and the identifier of the content, and a
 * message whose identifier is stored already is given to the application one
 * time only.
 *
 * ## The sequence numbers of a topic
 *
 * The gateway numbers the messages of each group and topic apart. The inbox
 * keeps in the entry of a group the number that the messages of each topic
 * reached, and `missing` of an event is the number of messages that the
 * numbers of the topic of that event skipped before it. An entry that was
 * stored before the numbers were kept for each topic holds one number, which
 * counts for the topic of the next message.
 *
 * The gateway delivers a message and a commit to their sender as well. A
 * message whose text is the text of a message in `outgoing` is a message of
 * this device: its content is the content of that message, and it needs no
 * decryption. A commit whose text is `pending.commit` is the commit of this
 * device: the inbox takes `pending.state`. A commit whose epoch is not larger
 * than the epoch of the state was applied already, and is not processed
 * again.
 *
 * The inbox reads no sender of a frame: the sender of a commit is not needed
 * to tell a commit that was applied already, and the sender of a message
 * comes from the group engine.
 *
 * ## The timer of a conversation
 *
 * A message whose content is of the kind `timer` sets the timer of the entry
 * in the same change as the number of the event, for a message of another
 * member and for an own message. Each timer takes effect once, in the order of
 * the events, and both members end with the value of the last event. The body
 * of the content names the timer; a body that names none that is valid changes
 * nothing.
 *
 * ## A message that the timers deleted
 *
 * The timers delete the text of an own message whose event is still to come,
 * and they leave a mark under `goneKey` of the message. The inbox finds the
 * message in `outgoing` without its text, takes the event for a message that
 * it knows, and removes the mark in the same change: it stores nothing and
 * gives nothing to the application.
 *
 * ## A commit
 *
 * `process` gets a rule that accepts only leaves of the accounts of the
 * group. A commit that `process` refuses is not applied. The inbox leaves the
 * entry unchanged, sends a `commit_invalid` frame, stores then the number of
 * the event and the mark `stalled`, and sends the receipt: a stop between two
 * of these steps never reports the same commit as refused without storing its
 * number. An `unknown` result of `process` gets no receipt.
 *
 * A commit of a chat gets the rule of the chat rule, and the leaves that it
 * adds for accounts that are no contacts are given to that rule before the
 * members are checked. A commit of a chat that is refused tells the
 * application with an event of the kind `chat_broken`, which names the reason
 * of the refusal. The event names the account of the committer when the group
 * engine called the rule for that commit, which it does only for a commit
 * whose signature it checked with the key of the leaf of a member. The sender
 * is `null` for every other refusal: no account is named without that proof.
 *
 * The state of a pending commit is taken here and nowhere else: at the event
 * of that commit, which arrives in order, after the messages of the epoch
 * before it. A commit of another member that is newer than a pending commit
 * clears the pending commit, which lost the race. Every applied commit
 * clears the mark `stalled`, and a commit of a chat that replaced the leaf of
 * this device sets it: the device is removed from the group, it holds no key
 * of the new epoch and cannot follow the chat until a welcome brings it back.
 *
 * ## A removed account
 *
 * A commit of a chat that the rule accepted and that leaves the own account
 * without a leaf removes the account from the chat, whatever the account of
 * the committer is. The inbox stores the entry with the mark `removed`,
 * tells the application with an event of the kind `chat_removed` that names
 * the account of the committer, and asks the chat rule to fail the messages
 * of the device that are still unsent. The pending commit is cleared. The
 * texts that the application stored stay as they are, and the events that
 * wait in `undelivered` still reach the application.
 *
 * The chat is over for this device: it sends no message and no commit for
 * that chat, and a later event of the chat gets its receipt and nothing else.
 * A commit that only replaced the leaf of the device leaves the account in
 * the chat and sets the mark `stalled` as before.
 *
 * A commit in an event of the kind `message` is refused: the rule of
 * `process` there accepts no commit.
 *
 * The accounts of an entry stay the accounts that the group was made for: a
 * commit changes no account of a group of the kind `device`, `service` or
 * `conversation`. The rule of a commit and the recipient of a message use
 * these accounts.
 *
 * ## A welcome
 *
 * For a welcome the inbox calls `prepare` of the `JoinRule`, then `join`,
 * then `admit`. It writes the entry and then calls `joined`. A `prepare` that
 * gives no success gets no receipt, and an `admit` that gives `false` stores
 * no entry and gets the receipt. Without a rule the inbox joins every welcome
 * whose members the group engine accepts. The kind of a joined group follows
 * from the number of its accounts, counted without repetition.
 *
 * `onChat` gives the inbox a `ChatRule` beside the rule of the conversations.
 * A welcome that the group engine reads as the welcome of a chat never passes
 * the rule of the conversations: the inbox reads the ratchet tree of its
 * epoch from the chat rule before it takes the turn of the new group, joins
 * it with `joinChat`, and asks the chat rule, which stores what the chat is
 * before the entry is written. The welcome carries the state of the chat,
 * which the chat rule stores with the chat. A tree that is absent holds the
 * event back like a `prepare` that gives no success. An entry of a conversation stays a
 * conversation whatever its state holds.
 *
 * A welcome for a group that the device holds never replaces its entry. A
 * stalled chat is the exception: its device could not process a commit, or a
 * commit replaced its leaf, and a welcome for a later epoch brings it back
 * (CHT-35). The inbox reads the tree of that welcome like the tree of a new
 * chat, joins it with `joinChat` and tells the chat rule with `rejoin`. The
 * entry keeps what the device holds beside its state: the kind of the group,
 * the messages that are still to come back from the gateway, the events that
 * wait for the application and the timer of the conversation. The pending
 * commit of the old epoch is cleared, the mark `stalled` is taken off, and no
 * message request is announced. A welcome for the epoch of the state or for
 * an earlier epoch changes nothing, so that a gateway cannot put a device
 * back into an old state by repeating a welcome.
 *
 * A chat whose account was removed is a second exception: a welcome for a
 * later epoch is a new invitation. The inbox joins it like the welcome of a
 * new chat, asks the chat rule with `admit`, which stores the state of the
 * welcome, and writes a new entry. The application gets a message request,
 * the messages of the chat wait for the decision of the person, and a welcome
 * for the epoch of the removed state or for an earlier epoch changes nothing.
 *
 * ## The events of a chat
 *
 * The inbox gives the application these events of a chat, each with the
 * identifier of the group of the chat:
 *
 * | Kind | When |
 * | --- | --- |
 * | `chat_request` | The device joined a chat that another account added it to. The sender is that account. |
 * | `chat_state` | A state of the chat, a commit or the leave of an account was applied. The content is a content of the kind `chat_state` with the name, the admins, the post policy, the accounts, the accounts that left and whose leaves are still in the chat, and whether the person accepted the chat. |
 * | `chat_broken` | A commit or a welcome of the chat was refused. The `reason` is the reason of the refusal, and the `sender` is the account of the committer of a commit that the group engine authenticated, or `null`. |
 * | `chat_removed` | A commit that the rule accepted left the own account without a leaf. The sender is the account of the committer. |
 * | `chat_tree` | The ratchet tree of a welcome did not fit it. |
 *
 * The inbox takes the `group_sync` frames of the gateway. It gives each one
 * to the steps of `onSync` and to the chat rule, one after the other.
 *
 * The inbox holds no state of a group beside the entry of `GroupBook`, and it
 * keeps in memory only the events that are held back, for a short time. It
 * uses only the text codec of a browser, it writes nothing to a log, and no
 * failure names a key, a token or a text of a message.
 */

import type { Clock } from "../clock.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { ChatState } from "./chatstate.ts";
import type { Connection } from "./connection.ts";
import { decodeContent, type Content } from "./content.ts";
import { messageKey, type GroupBook, type GroupEntry } from "./groups.ts";
import type { Identity } from "./identity.ts";
import type { CommitRule, GroupCrypto, GroupEngine, GroupState, NewMember, ReplacedLeaf } from "./mls.ts";
import type { SealedStore } from "./store.ts";
import { goneKey, readTimerBody } from "./timers.ts";

/** The rule that decides whether the device joins a group. */
export interface JoinRule {
  /** Runs before the join, for example to read the message requests. A result that is not a success gets no receipt. */
  prepare(): Promise<Outcome<void>>;
  /** Decides whether the device joins the group of these accounts. */
  admit(accounts: string[]): Promise<boolean>;
}

/** What a welcome of a chat tells the chat rule before the device joins the chat. */
export interface ChatWelcome {
  /** The identifier of the group of the chat. */
  groupId: string;
  /** The account whose commit made the welcome. */
  committer: string;
  /** The accounts of the leaves of the chat. */
  accounts: string[];
  /** The device identifiers of the leaves of the chat. */
  leaves: string[];
  /** The state of the chat that the welcome carries. */
  state: ChatState;
}

/**
 * The rule of the chats of the inbox.
 *
 * The inbox calls a step of this rule in the turn of the group of a chat, or
 * outside of any turn for `tree`, `sync` and `show`. A step that is called in
 * the turn of a group reads the storage and stores what the event needs, and
 * it waits for no request of the gateway and for no event.
 */
export interface ChatRule {
  /** Reads the ratchet tree of an epoch from the gateway. A tree that is not there gives `null`. */
  tree(groupId: string, epoch: number): Promise<Outcome<string | null>>;
  /** Decides whether the device joins a chat, stores the chat and names the account that the message request names. `null` refuses the welcome. */
  admit(welcome: ChatWelcome): Promise<Outcome<string | null>>;
  /** Takes up the welcome of a chat that the device holds and could not follow: the chat keeps the decision of the person. */
  rejoin(welcome: ChatWelcome): Promise<Outcome<void>>;
  /** Pins the identity keys of the members that a welcome or a commit brings into a chat and that are no contacts. */
  introduce(members: NewMember[]): Promise<Outcome<void>>;
  /** The rule of the commits of a chat. */
  commit(groupId: string): Promise<Outcome<CommitRule>>;
  /** Applies a state of the chat that an account sent, and gives the event that tells the application. */
  state(groupId: string, sender: string, body: object): Promise<Outcome<ClientEvent | null>>;
  /** Takes up a commit that was applied, whose state was `before` and is `after` and which replaced the leaves of `replaced`, and gives the event that tells the application. */
  changed(groupId: string, committer: string, before: GroupState, after: GroupState, replaced: ReplacedLeaf[]): Promise<Outcome<ClientEvent | null>>;
  /** Takes up the content that says that an account leaves the chat, and gives the event that tells the application. */
  leave(groupId: string, sender: string): Promise<Outcome<ClientEvent | null>>;
  /**
   * Takes up a chat that a commit left without the own account: the messages of the device that are still unsent fail.
   *
   * The inbox calls this step after it stored the entry of the chat and told the application, outside of the turn of the group.
   */
  removed(groupId: string): Promise<void>;
  /** Whether the messages of a chat reach the application. */
  show(groupId: string): Promise<boolean>;
  /** Takes a `group_sync` frame of the gateway. */
  sync(frame: object): Promise<void>;
}

/**
 * The rule that decides whether a message of another account reaches the application.
 *
 * The rule reads a value of the storage and nothing else: it must not take
 * the turn of the storage or the turn of a group.
 */
export interface EventRule {
  /** Decides whether a message whose sender is this account is stored and given to the application. */
  admit(sender: string): Promise<boolean>;
}

/** An event that the inbox gives to the application. */
export interface ClientEvent {
  /** The kind of the event: the kind of the content, `undecryptable`, `invalid_content`, or the kind of an event of a chat. */
  kind: string;
  /** The identifier of the group of the event. */
  groupId: string;
  /** The identifier of the message, or `null` for an event that is no message. */
  messageId: string | null;
  /** The account of the sender, or `null` when it is not known. */
  sender: string | null;
  /** The content of the message, or `null` for an event that is no message. */
  content: Content | null;
  /** The number of messages of the topic of this message that the sequence numbers skipped before it. */
  missing: number;
  /** The reason of the refusal, for an event that reports one. */
  reason?: string;
}

/** The inbox of one client device. */
export interface Inbox {
  /** Processes one `event` frame of the gateway. */
  handle(frame: object): Promise<Outcome<void>>;
  /** The state of a group, or `null` when the device holds no state of the group. */
  state(groupId: string): Promise<Outcome<GroupState | null>>;
  /** Gives the inbox the rule that decides whether the device joins a group. A later rule replaces an earlier one. */
  onJoin(rule: JoinRule): void;
  /** Gives the inbox the rule that decides which messages reach the application. A later rule replaces an earlier one. */
  onEvent(rule: EventRule): void;
  /** Gives the inbox the rule of the chats. A later rule replaces an earlier one. */
  onChat(rule: ChatRule): void;
  /** Gives the inbox a step that takes each `group_sync` frame of the gateway. The steps run in the order of their calls. */
  onSync(step: (frame: object) => Promise<void>): void;
  /** Gives the events of a group that are still in `undelivered` to the application, after the calls of `handle` that started before it. */
  flush(groupId: string): Promise<Outcome<void>>;
  /** Ends the inbox: no event is processed any more, and no timer of the runtime runs. */
  close(): void;
}

/** The type of the frames that the inbox handles. */
const EVENT_TYPE = "event";

/** The type of the frame that tells the pending changes of a group. */
const SYNC_TYPE = "group_sync";

/** The kinds of the events of a group. */
const KINDS: readonly string[] = ["message", "commit", "welcome"];

/** The largest number of characters of the identifier of a group. */
const GROUP_ID_MAX_CHARACTERS = 255;

/** The kind of an event whose message decrypted to a text that is no content. */
const INVALID_CONTENT = "invalid_content";

/** The kind of an event whose message does not decrypt. */
const UNDECRYPTABLE = "undecryptable";

/** The kind of the content that changes the timer of a conversation. */
const TIMER = "timer";

/** The kind of the entry of a chat. */
const CHAT = "chat";

/** The kind of the content that carries the state of a chat. */
const CHAT_STATE = "chat_state";

/** The kind of the content that says that the account of its sender leaves a chat. */
const CHAT_LEAVE = "chat_leave";

/** The kind of the event that tells the application about a chat that another account added the device to. */
const CHAT_REQUEST = "chat_request";

/** The kind of the event that tells the application that a commit or a welcome of a chat was refused. */
const CHAT_BROKEN = "chat_broken";

/** The kind of the event that tells the application that the ratchet tree of a welcome did not fit it. */
const CHAT_TREE = "chat_tree";

/** The kind of the event that tells the application that a commit left its account without a leaf in the chat. */
const CHAT_REMOVED = "chat_removed";

/** The seconds of the clock after which an event that is held back is processed again. */
const RETRY_SECONDS = 5;

/** The largest number of groups whose event the inbox keeps in memory. */
const MAX_HELD = 32;

/** The milliseconds between two looks at the clock while an event is held back. */
const TICK_MILLISECONDS = 100;

const MESSAGES = {
  event: "The event frame is not valid.",
  held: "An earlier event of the group is not processed yet.",
  emit: "The application could not take the event.",
  fault: "The event could not be processed.",
  closed: "The inbox is closed.",
  tree_wait: "The ratchet tree of the chat is not there yet.",
  tree: "The ratchet tree does not fit the welcome message.",
} as const;

/** An `event` frame after its keys are read. */
interface EventFrame {
  groupId: string;
  number: number;
  kind: string;
  epoch: number;
  /** The text of the message of a message event, and `null` for every other event. */
  message: string | null;
  /** The text of a commit or of a welcome, and `null` for a message event. */
  payload: string | null;
  /** The sequence number of a message event, and `null` for every other event. */
  sequence: number | null;
  /** The topic of a message event, and `null` for every other event and for a message event whose frame names no topic. */
  topic: string | null;
}

/** What the inbox does after it stored the entry of an event. */
type Action =
  /** The event of a chat that the application is told about, or `null`. */
  | { kind: "receipt"; notice: ClientEvent | null }
  | { kind: "message"; event: ClientEvent; notice: ClientEvent | null }
  /** `commit_invalid`, and then the number and the mark `stalled` when `keep` is true. The reason of a chat, or `null`, and the account of the committer of a commit that the group engine authenticated, or `null`. */
  | { kind: "invalid"; keep: boolean; reason: string | null; sender: string | null }
  /** The account that the message request of a chat names, or `null` for a group of another kind. */
  | { kind: "joined"; adder: string | null }
  /** A welcome of a chat whose ratchet tree does not fit it. */
  | { kind: "tree" }
  /** The account of the device was removed from a chat by the commit of this account. */
  | { kind: "removed"; committer: string };

/** An `event` frame as the inbox reads it. */
type Read = { kind: "event"; event: EventFrame } | { kind: "malformed"; groupId: string | null; number: number | null };

/** An event that ended without a receipt before its number was stored, which the inbox keeps in memory. */
interface Kept {
  /** The event. */
  event: EventFrame;
  /** The time of the last attempt to process it. */
  at: number;
}

/** The entry that a change gives back, with what the inbox does next. */
interface Change {
  entry: GroupEntry | null;
  result: Action;
}

/**
 * Opens the inbox of a device.
 *
 * The inbox takes the frames of the type `event` of the `connection` and
 * processes them one after the other. A call of `handle` runs after the calls
 * before it ended, so the events reach the application in the order of their
 * numbers. The application must not call `handle` from `emit`.
 *
 * An event that ends without a receipt before its number was stored is kept
 * in memory and processed again before the next event of its group, when the
 * connection opens and 5 seconds of the `clock` after its last attempt.
 */
export function openInbox(
  connection: Connection,
  identity: Identity,
  engine: GroupEngine & GroupCrypto,
  groups: GroupBook,
  store: SealedStore,
  clock: Clock,
  emit: (event: ClientEvent) => void,
): Inbox {
  let joinRule: JoinRule | null = null;
  let eventRule: EventRule | null = null;
  let chatRule: ChatRule | null = null;
  /** The chats whose ratchet tree did not fit the welcome, which the application was told about. */
  const reported = new Set<string>();
  /** The steps that take the `group_sync` frames of the gateway, beside the chat rule. */
  const syncSteps: ((frame: object) => Promise<void>)[] = [];
  let started = false;
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();
  /** For each group, the number of the event that ended without a receipt before its number was stored. */
  const heldBack = new Map<string, number>();
  /** For each group whose event is kept in memory, that event and the time of its last attempt. */
  const kept = new Map<string, Kept>();
  /** Whether a retry of the events that are due is waiting or running. */
  let retrying = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  /** Whether a message of this sender may be stored and given to the application. */
  async function admits(sender: string | null): Promise<boolean> {
    if (eventRule === null || sender === null || sender === identity.account) return true;
    return eventRule.admit(sender);
  }

  /** Whether the messages of this group reach the application: a chat that the person did not accept waits. */
  async function shows(chat: boolean, groupId: string): Promise<boolean> {
    const chats = chatRule;
    if (!chat || chats === null) return true;
    return chats.show(groupId);
  }

  /** The rule of the chats of this group, or `null` for a group of another kind. */
  function chatsOf(entry: GroupEntry | null): ChatRule | null {
    return entry !== null && entry.kind === CHAT ? chatRule : null;
  }

  /** Gives an event of a chat to the application. An application that cannot take it is told nothing, and the event goes on. */
  function announce(event: ClientEvent): void {
    if (closed) return;
    try {
      emit(event);
    } catch {
      // The next event of the chat tells the state again.
    }
  }

  /** Whether an event comes after the event of its group that ended without a receipt before its number was stored. */
  function isHeldBack(groupId: string, number: number): boolean {
    const held = heldBack.get(groupId);
    return held !== undefined && number > held;
  }

  /** Gives an event to the application. An application that throws gets no mark of delivery. */
  function deliver(event: ClientEvent): Outcome<void> {
    if (closed) return unknown(MESSAGES.closed);
    try {
      emit(event);
    } catch {
      return unknown(MESSAGES.emit);
    }
    return success(undefined);
  }

  /** Takes an event out of `undelivered`, which marks it as delivered. */
  function markDelivered(groupId: string, event: ClientEvent): Promise<Outcome<void>> {
    const text = JSON.stringify(event);
    return groups.update(groupId, (entry) => {
      if (entry === null) return Promise.resolve(success({ entry, result: undefined }));
      const index = entry.undelivered.findIndex((item) => JSON.stringify(item) === text);
      if (index === -1) return Promise.resolve(success({ entry, result: undefined }));
      const undelivered = entry.undelivered.filter((_, at) => at !== index);
      return Promise.resolve(success({ entry: { ...entry, undelivered }, result: undefined }));
    });
  }

  /** Gives each event of a group that is still in `undelivered` to the application and marks it. */
  async function flush(groupId: string): Promise<Outcome<void>> {
    const found = await groups.read(groupId);
    if (!found.ok) return found;
    const entry = found.value;
    if (entry === null) return success(undefined);
    const chat = chatsOf(entry) !== null;
    for (const event of entry.undelivered) {
      if (!(await admits(event.sender))) {
        // The rule refuses the event now: its stored copy goes, the application gets nothing and the event is no longer undelivered.
        if (event.messageId !== null) {
          const removed = await store.remove(messageKey(event.messageId));
          if (!removed.ok) return removed;
        }
        const dropped = await markDelivered(groupId, event);
        if (!dropped.ok) return dropped;
        continue;
      }
      // A message of a chat that the person did not accept yet stays in `undelivered`.
      if (!(await shows(chat, groupId))) continue;
      if (closed) return success(undefined);
      if (event.messageId !== null) {
        const stored = await store.read(messageKey(event.messageId));
        if (!stored.ok) return stored;
        if (stored.value === null) {
          const written = await store.write(messageKey(event.messageId), JSON.stringify(event));
          if (!written.ok) return written;
        }
      }
      if (!deliver(event).ok) continue;
      const marked = await markDelivered(groupId, event);
      if (!marked.ok) return marked;
    }
    return success(undefined);
  }

  /** Gives the events of every group that are still in `undelivered` to the application, before the first event of a start. */
  async function flushAll(): Promise<Outcome<void>> {
    const ids = await groups.list();
    if (!ids.ok) return ids;
    let first: Failure | Unknown | null = null;
    for (const id of ids.value) {
      const flushed = await flush(id);
      if (!flushed.ok) first ??= flushed;
    }
    return first ?? success(undefined);
  }

  /** Sends the receipt of an event, the last step of the event. */
  async function receipt(groupId: string, number: number): Promise<Outcome<void>> {
    const answer = await connection.send({ type: "receipt", group_id: groupId, number });
    return answer.ok ? success(undefined) : answer;
  }

  /**
   * Ends an event whose processing gave a result that is not a success.
   *
   * When the number of the event was not stored, no later event of its group is processed until this number succeeded: the event is held back, and it is kept in memory when the inbox has room for it.
   */
  async function settle(event: EventFrame, outcome: Outcome<void>): Promise<Outcome<void>> {
    if (outcome.ok) {
      const number = heldBack.get(event.groupId);
      if (number !== undefined && event.number >= number) release(event.groupId);
      return outcome;
    }
    const found = await groups.read(event.groupId);
    const stored = found.ok && found.value !== null && found.value.number >= event.number;
    if (!stored) hold(event);
    return outcome;
  }

  /** Keeps an event whose number was not stored: no later event of its group is processed until it succeeded. */
  function hold(event: EventFrame): void {
    if (closed) return;
    const number = heldBack.get(event.groupId);
    // An earlier event of the group is held already, and it goes first.
    if (number !== undefined && number < event.number) return;
    heldBack.set(event.groupId, event.number);
    // The frame of a group that is held already is the same event, and a group beyond the limit is held by its number alone.
    if (kept.has(event.groupId) || kept.size < MAX_HELD) {
      kept.set(event.groupId, { event, at: clock.now() });
      timer ??= setInterval(tick, TICK_MILLISECONDS);
    }
  }

  /** Releases a group whose held event succeeded. */
  function release(groupId: string): void {
    heldBack.delete(groupId);
    kept.delete(groupId);
    if (kept.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  /** Processes the event of a group again that is kept in memory. */
  async function again(groupId: string): Promise<Outcome<void>> {
    const event = kept.get(groupId);
    if (event === undefined || closed) return success(undefined);
    return settle(event.event, await run(event.event));
  }

  /** Processes each event again that was kept in memory, 5 seconds of the clock after its last attempt. */
  function tick(): void {
    if (closed || retrying) return;
    const now = clock.now();
    const due = [...kept].filter(([, event]) => now - event.at >= RETRY_SECONDS).map(([groupId]) => groupId);
    if (due.length === 0) return;
    retrying = true;
    const next = chain
      .then(async () => {
        for (const groupId of due) {
          if (closed) return;
          await again(groupId);
        }
      })
      .then(settled, settled)
      .then(() => {
        retrying = false;
      });
    chain = next;
  }

  /** Processes one frame, in the order of the frames that the inbox got. */
  async function process(read: Read): Promise<Outcome<void>> {
    if (read.kind === "malformed") {
      // A frame that names a valid group and number gets its receipt, so that it cannot fill the window of the events without a receipt.
      if (read.groupId === null || read.number === null) return failure("event", MESSAGES.event);
      if (isHeldBack(read.groupId, read.number)) return failure("held", MESSAGES.held);
      return receipt(read.groupId, read.number);
    }
    const event = read.event;
    if (isHeldBack(event.groupId, event.number)) {
      // The event of the group that ended without a receipt goes first: it is processed again before this one.
      await again(event.groupId);
      if (isHeldBack(event.groupId, event.number)) return failure("held", MESSAGES.held);
    }
    return settle(event, await run(event));
  }

  /** Processes one event whose keys are read. */
  async function run(event: EventFrame): Promise<Outcome<void>> {
    if (!started) {
      started = true;
      const flushed = await flushAll();
      if (!flushed.ok) return flushed;
    }
    // A welcome of a chat is read before the turn of its group: its ratchet tree comes from the gateway.
    let chat: { tree: string } | null = null;
    let isChat = false;
    if (event.kind === "welcome") {
      const chats = chatRule;
      if (chats !== null) {
        const found = await groups.read(event.groupId);
        if (!found.ok) return found;
        const entry = found.value;
        const held = entry?.state ?? null;
        // A welcome for a group that the device holds is not read again, unless the device cannot follow the chat: a stalled chat reads the
        // welcome of a later epoch, and so does a chat whose account was removed, for which that welcome is a new invitation.
        if (held === null || (entry !== null && entry.kind === CHAT && (entry.stalled || entry.removed === true))) {
          const read = await engine.readWelcome(event.payload ?? "");
          if (read.ok && read.value.chat && (held === null || read.value.epoch > held.epoch)) {
            const tree = await chats.tree(event.groupId, read.value.epoch);
            if (!tree.ok) return tree;
            if (tree.value === null) return unknown(MESSAGES.tree_wait);
            chat = { tree: tree.value };
          }
        }
      }
    } else {
      // An event that was stored already comes again when its receipt did not arrive: what it left in `undelivered` goes out first.
      const found = await groups.read(event.groupId);
      if (!found.ok) return found;
      const entry = found.value;
      isChat = chatsOf(entry) !== null;
      if (entry !== null && event.number <= entry.number) {
        const flushed = await flush(event.groupId);
        if (!flushed.ok) return flushed;
      }
    }

    const handled = await groups.update(event.groupId, (entry) => apply(event, entry, chat));
    if (!handled.ok) return handled;
    const action = handled.value;

    if (action.kind === "tree") {
      if (!reported.has(event.groupId)) {
        reported.add(event.groupId);
        announce({ kind: CHAT_TREE, groupId: event.groupId, messageId: null, sender: null, content: null, missing: 0, reason: "tree" });
      }
      return failure("tree", MESSAGES.tree);
    }
    if (action.kind === "message") {
      const clientEvent = action.event;
      if (!(await admits(clientEvent.sender))) {
        // The rule refuses the event since it was processed in the turn of the group: it leaves `undelivered` and gets its receipt.
        const marked = await markDelivered(event.groupId, clientEvent);
        if (!marked.ok) return marked;
        return receipt(event.groupId, event.number);
      }
      if (closed) return unknown(MESSAGES.closed);
      if (clientEvent.messageId !== null) {
        const written = await store.write(messageKey(clientEvent.messageId), JSON.stringify(clientEvent));
        if (!written.ok) return written;
      }
      if (action.notice !== null) announce(action.notice);
      // The message of a chat that the person did not accept yet stays in `undelivered` and gets its receipt.
      if (!(await shows(isChat, event.groupId))) return receipt(event.groupId, event.number);
      if (!deliver(clientEvent).ok) return unknown(MESSAGES.emit);
      const marked = await markDelivered(event.groupId, clientEvent);
      if (!marked.ok) return marked;
    }
    if (action.kind === "receipt" && action.notice !== null) announce(action.notice);
    if (action.kind === "removed") {
      // The entry is stored: the application is told, and the messages of the device that are still unsent fail.
      announce({ kind: CHAT_REMOVED, groupId: event.groupId, messageId: null, sender: action.committer, content: null, missing: 0 });
      const chats = chatRule;
      if (chats !== null) await chats.removed(event.groupId);
    }
    if (action.kind === "joined") {
      const joined = await engine.joined(event.payload ?? "");
      if (!joined.ok) return joined;
      reported.delete(event.groupId);
      if (action.adder !== null) {
        announce({ kind: CHAT_REQUEST, groupId: event.groupId, messageId: null, sender: action.adder, content: null, missing: 0 });
      }
    }
    if (action.kind === "invalid") {
      if (action.reason !== null) {
        announce({ kind: CHAT_BROKEN, groupId: event.groupId, messageId: null, sender: action.sender, content: null, missing: 0, reason: action.reason });
      }
      // The entry stays unchanged until the gateway got the report.
      const answer = await connection.send({ type: "commit_invalid", group_id: event.groupId });
      if (!answer.ok) return answer;
      if (action.keep) {
        const marked = await groups.update(event.groupId, (entry) => {
          if (entry === null) return Promise.resolve(success({ entry, result: undefined }));
          const pending = entry.pending !== null && event.epoch > entry.pending.epoch ? null : entry.pending;
          return Promise.resolve(success({ entry: { ...entry, number: event.number, pending, stalled: true }, result: undefined }));
        });
        if (!marked.ok) return marked;
      }
    }
    return receipt(event.groupId, event.number);
  }

  /** The rule of a group: only leaves of the accounts of the group enter the group or leave it. */
  function ruleOf(entry: GroupEntry): CommitRule {
    const accounts = new Set(entry.accounts);
    return (change) =>
      accounts.has(change.committer) && change.added.every((account) => accounts.has(account)) && change.removed.every((account) => accounts.has(account));
  }

  /** Processes a message event in the turn of the group. */
  async function applyMessage(event: EventFrame, entry: GroupEntry, state: GroupState): Promise<Outcome<Change>> {
    const topic = event.topic ?? "";
    const missing = gap(lastSequence(entry, topic), event.sequence);
    const own = entry.outgoing.find((item) => item.message === event.message);
    const chats = chatsOf(entry);
    let next = state;
    let outgoing = entry.outgoing;
    let client: ClientEvent | null = null;
    /** The event of a chat that the application is told about, or `null`. */
    let notice: ClientEvent | null = null;
    // The timer that a message of a refused sender sets.
    let silent: number | null | undefined;

    if (own !== undefined) {
      // A message of this device: the outbox encrypted it and stored its content.
      outgoing = entry.outgoing.filter((item) => item !== own);
      client = { kind: own.content.kind, groupId: event.groupId, messageId: own.messageId, sender: identity.account, content: own.content, missing };
      if (chats !== null && own.content.kind === CHAT_STATE) {
        const applied = await chats.state(event.groupId, identity.account, own.content.body);
        // A state that the chat rule refuses changes nothing, and it is no message: no application gets it. A storage that cannot tell holds the event back.
        if (applied.ok) {
          notice = applied.value;
        } else if (applied.kind === "unknown") {
          return applied;
        } else {
          client = null;
        }
      }
      if (chats !== null && own.content.kind === CHAT_LEAVE) {
        // The content that says that the account of this device leaves the chat is no message, whoever sends it: the chat rule is told,
        // and this device takes its own account as left like every other client. A storage that cannot tell holds the event back.
        const left = await chats.leave(event.groupId, identity.account);
        if (!left.ok) {
          if (left.kind === "unknown") return left;
        } else {
          notice = left.value;
          client = null;
        }
      }
    } else {
      // No commit is applied in an event of the kind `message`.
      const processed = await engine.process(state, event.message ?? "", () => false);
      if (!processed.ok) {
        // A storage that cannot tell whether it worked gets no receipt.
        if (processed.kind === "unknown") return processed;
        client = { kind: UNDECRYPTABLE, groupId: event.groupId, messageId: null, sender: null, content: null, missing };
      } else {
        next = processed.value.state;
        const sender = processed.value.sender;
        const decoded = processed.value.content === null ? null : decodeContent(processed.value.content);
        // A message whose sender the rule refuses advances the state and gets its receipt, and the application gets nothing. Its
        // timer takes effect: the messages of this person would otherwise show the other members that the sender is refused.
        if (chats !== null && decoded !== null && decoded.ok && decoded.value.kind === CHAT_LEAVE) {
          // The content that says that its sender leaves the chat is no message: it is not stored, and the application gets
          // it as no message. It counts whatever the rule of the messages says about the sender, and the chat rule tells the application.
          const left = await chats.leave(event.groupId, sender);
          if (!left.ok) {
            // A storage that cannot tell whether it worked holds the event back.
            if (left.kind === "unknown") return left;
          } else {
            notice = left.value;
          }
        } else if (!(await admits(sender))) {
          if (decoded !== null && decoded.ok && decoded.value.kind === TIMER) silent = readTimerBody(decoded.value.body);
        } else {
          if (decoded !== null && decoded.ok) {
            const content = decoded.value;
            const message: ClientEvent = {
              kind: content.kind,
              groupId: event.groupId,
              messageId: `${event.groupId}/${sender}/${content.id}`,
              sender,
              content,
              missing,
            };
            let refused = false;
            if (chats !== null && content.kind === CHAT_STATE) {
              const applied = await chats.state(event.groupId, sender, content.body);
              // A state that the chat rule refuses changes nothing, and it is no message: it is not stored and no application gets it.
              // A storage that cannot tell holds the event back.
              if (applied.ok) notice = applied.value;
              else if (applied.kind === "unknown") return applied;
              else refused = true;
            }
            if (!refused) client = message;
          } else {
            client = { kind: INVALID_CONTENT, groupId: event.groupId, messageId: null, sender, content: null, missing };
          }
        }
      }
    }

    const messageId = client?.messageId ?? null;
    if (messageId !== null) {
      const stored = await store.read(messageKey(messageId));
      if (!stored.ok) return stored;
      if (stored.value !== null || entry.undelivered.some((item) => item.messageId === messageId)) {
        client = null;
      } else {
        const gone = await store.read(goneKey(messageId));
        if (!gone.ok) return gone;
        if (gone.value !== null) {
          // The timers deleted the message before this event came: it is no message any more, and its mark goes with the event.
          const cleared = await store.remove(goneKey(messageId));
          if (!cleared.ok) return cleared;
          client = null;
        }
      }
    }
    const undelivered = client === null ? entry.undelivered : [...entry.undelivered, client];

    const result: Action = client === null ? { kind: "receipt", notice } : { kind: "message", event: client, notice };
    // The timer of the conversation changes with the event that says so, in the same write as the number of the event.
    const timer = client?.content?.kind === TIMER ? readTimerBody(client.content.body) : silent;
    const timed = timer === undefined ? {} : { timer };
    // The numbers of the topic are kept apart: the next message of this topic follows this one.
    const sequences = event.sequence === null ? entry.sequences : { ...entry.sequences, [topic]: event.sequence };
    return changed({ ...entry, state: next, number: event.number, sequence: event.sequence ?? entry.sequence, sequences, outgoing, undelivered, ...timed }, result);
  }

  /** Processes a commit event in the turn of the group. */
  async function applyCommit(event: EventFrame, entry: GroupEntry, state: GroupState): Promise<Outcome<Change>> {
    const pending = entry.pending;
    if (pending !== null && pending.commit === event.payload) {
      // The commit of this device: the state that the outbox made for it, after the messages of the epoch before it.
      const next = pending.state;
      let own: ClientEvent | null = null;
      const ownChats = chatsOf(entry);
      if (ownChats !== null) {
        const taken = await ownChats.changed(event.groupId, identity.account, state, next, replacedOf(pending.proposals));
        if (!taken.ok) return taken;
        own = taken.value;
      }
      return changed({ ...entry, state: next, accounts: accountsOf(entry, next), number: event.number, pending: null, stalled: false }, { kind: "receipt", notice: own });
    }
    // The events of a group arrive in the order of their numbers: a commit whose epoch is not larger than the epoch of the state was applied already.
    if (event.epoch <= state.epoch) {
      return changed({ ...entry, number: event.number }, { kind: "receipt", notice: null });
    }
    // A commit of another member that is newer than the pending commit: the pending commit lost the race and is cleared.
    const lost = pending !== null && event.epoch > pending.epoch;
    const rest = pending === null || !lost ? entry.pending : null;
    // A commit of a chat gets the rule of the chat, and its new members are given to the chat rule.
    const chats = chatsOf(entry);
    let rule: CommitRule = ruleOf(entry);
    if (chats !== null) {
      const read = await chats.commit(event.groupId);
      if (!read.ok) return read;
      rule = read.value;
    }
    // The group engine calls the rule for a commit whose signature it checked with the key of the leaf of a member: the account that the
    // rule sees is the account of the committer, and the report of a commit that the rule refuses names it.
    let committer: string | null = null;
    const watched: CommitRule = (change) => {
      committer = change.committer;
      return rule(change);
    };
    const processed =
      event.payload === null
        ? null
        : await engine.process(state, event.payload, watched, chats === null ? undefined : (members) => chats.introduce(members));
    if (processed === null || !processed.ok) {
      if (processed !== null && processed.kind === "unknown") return processed;
      // The entry stays unchanged until the report is sent.
      const reason = chats === null ? null : processed === null ? "decrypt" : processed.reason;
      return changed(entry, { kind: "invalid", keep: true, reason, sender: committer });
    }
    if (processed.value.content !== null) {
      return changed(entry, { kind: "invalid", keep: true, reason: chats === null ? null : "commit_refused", sender: null });
    }
    const next = processed.value.state;
    // A commit that leaves the own account without a leaf removes the account from the chat: the chat is over for this device, and a welcome
    // for a later epoch is a new invitation. A commit that removed the leaf of the device and added a leaf of another account with the same
    // device identifier left the account in the chat.
    if (chats !== null && !next.accounts.includes(identity.account)) {
      const over = { ...entry, state: next, accounts: accountsOf(entry, next), number: event.number, pending: rest, stalled: false, removed: true };
      return changed(over, { kind: "removed", committer: processed.value.sender });
    }
    let notice: ClientEvent | null = null;
    // A commit that replaced the leaf of this device removes it from the group: the chat is stalled until a welcome brings it back. A commit
    // that removes the leaf and adds a leaf of another account with the same device identifier replaces nothing: the account is removed.
    const stalled =
      chats !== null && processed.value.replaced.some((item) => item.leaf === identity.deviceId && item.account === identity.account);
    if (chats !== null) {
      const taken = await chats.changed(event.groupId, processed.value.sender, state, next, processed.value.replaced);
      if (!taken.ok) return taken;
      notice = taken.value;
    }
    return changed({ ...entry, state: next, accounts: accountsOf(entry, next), number: event.number, pending: rest, stalled }, { kind: "receipt", notice });
  }

  /**
   * Processes a welcome in the turn of the group.
   *
   * `chat` holds the ratchet tree of a welcome of a chat, which was read before the turn.
   */
  async function applyWelcome(event: EventFrame, entry: GroupEntry | null, chat: { tree: string } | null): Promise<Outcome<Change>> {
    const payload = event.payload ?? "";
    const chats = chatRule;
    // A welcome for a group that the device holds never replaces the entry: a second group with the same identifier would take the place of
    // the conversation. A stalled chat is the exception, and only with the tree of a welcome that was read for it. A chat whose account was
    // removed is no chat of this device: a welcome for a later epoch is a new invitation.
    const again = entry !== null && entry.state !== null && entry.kind === CHAT && (entry.stalled || entry.removed === true);
    if (entry !== null && entry.state !== null && !(again && chat !== null && chats !== null)) {
      return changed(entry, { kind: "joined", adder: null });
    }

    if (chat !== null && chats !== null) {
      const joined = await engine.joinChat(payload, chat.tree, (members) => chats.introduce(members));
      if (!joined.ok) {
        // A storage that cannot tell whether it worked gets no receipt, and a tree that does not fit keeps the event for a later attempt.
        if (joined.kind === "unknown") return joined;
        if (joined.kind === "failure" && joined.reason === "tree") return changed(entry, { kind: "tree" });
        return changed(entry, { kind: "invalid", keep: false, reason: joined.reason, sender: null });
      }
      const { state, committer, chat: marked } = joined.value;
      if (state.groupId !== event.groupId) return changed(entry, { kind: "receipt", notice: null });
      const before = entry?.state ?? null;
      // Only a welcome for a later epoch joins a chat again, so that a gateway cannot put a device back into an old state by repeating a welcome.
      if (before !== null && state.epoch <= before.epoch) return changed(entry, { kind: "joined", adder: null });
      if (before !== null && entry !== null && entry.removed !== true) {
        // The device joins its chat again, and the entry keeps what it holds beside its state.
        const rejoined = await chats.rejoin({ groupId: event.groupId, committer, accounts: state.accounts, leaves: state.leaves, state: marked });
        // A storage that cannot tell whether it worked gets no receipt, and a welcome that the chat rule refuses is reported.
        if (!rejoined.ok) {
          if (rejoined.kind === "unknown") return rejoined;
          return changed(entry, { kind: "invalid", keep: false, reason: rejoined.reason, sender: null });
        }
        return changed({ ...entry, state, accounts: accountsOf(entry, state), number: event.number, pending: null, stalled: false }, { kind: "joined", adder: null });
      }
      // The chat rule stores what the chat is before the entry is written.
      const admitted = await chats.admit({ groupId: event.groupId, committer, accounts: state.accounts, leaves: state.leaves, state: marked });
      if (!admitted.ok) return admitted;
      if (admitted.value === null) return changed(entry, { kind: "receipt", notice: null });
      return changed(entryOf(state, CHAT, event.number), { kind: "joined", adder: admitted.value });
    }

    const rule: JoinRule = joinRule ?? { prepare: () => Promise.resolve(success(undefined)), admit: () => Promise.resolve(true) };
    const prepared = await rule.prepare();
    if (!prepared.ok) return prepared;
    const joined = await engine.join(payload, null);
    if (!joined.ok) {
      // A storage that cannot tell whether it worked gets no receipt; a welcome that is refused gets `commit_invalid` and the receipt, and nothing is stored.
      if (joined.kind === "unknown") return joined;
      return changed(entry, { kind: "invalid", keep: false, reason: null, sender: null });
    }
    const state = joined.value;
    if (state.groupId !== event.groupId) return changed(entry, { kind: "receipt", notice: null });
    if (!(await rule.admit(state.accounts))) return changed(entry, { kind: "receipt", notice: null });
    return changed(entryOf(state, kindOf(state.accounts), event.number), { kind: "joined", adder: null });
  }

  /** Processes an event in the turn of the group: it gives the new entry and what the inbox does next. */
  function apply(event: EventFrame, entry: GroupEntry | null, chat: { tree: string } | null): Promise<Outcome<Change>> {
    if (event.kind === "welcome") return applyWelcome(event, entry, chat);
    const state = entry?.state ?? null;
    // An event of a group that the device does not hold is dropped with its receipt.
    if (entry === null || state === null) return Promise.resolve(changed(entry, { kind: "receipt", notice: null }));
    if (event.number <= entry.number) return Promise.resolve(changed(entry, { kind: "receipt", notice: null }));
    // A chat whose account was removed takes no event after the commit that removed it: the device holds no key of the later epochs.
    if (entry.removed === true) return Promise.resolve(changed(entry, { kind: "receipt", notice: null }));
    return event.kind === "commit" ? applyCommit(event, entry, state) : applyMessage(event, entry, state);
  }

  const inbox: Inbox = {
    handle(frame: object): Promise<Outcome<void>> {
      const result = chain
        .then(() => (closed ? unknown(MESSAGES.closed) : process(readEvent(frame))))
        .catch(() => unknown(MESSAGES.fault));
      chain = result.then(settled, settled);
      return result;
    },

    async state(groupId: string): Promise<Outcome<GroupState | null>> {
      const found = await groups.read(groupId);
      if (!found.ok) return found;
      return success(found.value?.state ?? null);
    },

    onJoin(rule: JoinRule): void {
      joinRule = rule;
    },

    onEvent(rule: EventRule): void {
      eventRule = rule;
    },

    onChat(rule: ChatRule): void {
      chatRule = rule;
    },

    onSync(step: (frame: object) => Promise<void>): void {
      syncSteps.push(step);
    },

    flush(groupId: string): Promise<Outcome<void>> {
      const result = chain
        .then(() => (closed ? unknown(MESSAGES.closed) : flush(groupId)))
        .catch(() => unknown(MESSAGES.fault));
      chain = result.then(settled, settled);
      return result;
    },

    close(): void {
      closed = true;
      chatRule = null;
      reported.clear();
      kept.clear();
      heldBack.clear();
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
  };

  connection.onFrame(EVENT_TYPE, async (frame: object) => {
    await inbox.handle(frame);
  });
  // A `group_sync` frame is a claim of the gateway: each step takes what it may follow, and a step that fails
  // tells no other step. The gateway sends the pending changes again.
  connection.onFrame(SYNC_TYPE, async (frame: object) => {
    const steps = [...syncSteps];
    const chats = chatRule;
    if (chats !== null) steps.push((next: object) => chats.sync(next));
    for (const step of steps) {
      if (closed) return;
      try {
        await step(frame);
      } catch {
        // The next frame of the gateway tells the pending changes again.
      }
    }
  });
  // The events that are still in `undelivered` go out when the connection opens, before the next event, and then the events that are held back are processed again.
  connection.onOpen(() => {
    const next = chain
      .then(async () => {
        if (closed) return;
        await flushAll();
        for (const groupId of [...kept.keys()]) {
          if (closed) return;
          await again(groupId);
        }
      })
      .then(settled, settled);
    chain = next;
    return next;
  });
  return inbox;
}

/** The entry of a group that the device joined by a welcome. */
function entryOf(state: GroupState, kind: string, number: number): GroupEntry {
  return {
    kind,
    accounts: state.accounts,
    state,
    number,
    sequence: null,
    sequences: {},
    pending: null,
    outgoing: [],
    undelivered: [],
    timer: null,
    stalled: false,
    removed: false,
  };
}

/** The entry that the inbox stores for an event, with what it does next. */
function changed(entry: GroupEntry | null, result: Action): Outcome<Change> {
  return success({ entry, result });
}

/**
 * The leaves that the proposals of a commit remove and add again.
 *
 * A leaf is replaced when a proposal adds it and a proposal removes it with the same account: a device identifier alone names no device, because
 * its owner chooses it. A proposal that names no account is neither an addition nor a removal of a leaf of an account.
 */
function replacedOf(proposals: readonly object[]): ReplacedLeaf[] {
  const added = new Map<string, string>();
  const removed = new Map<string, string>();
  for (const proposal of proposals) {
    const leaf = own(proposal, "leaf");
    const account = own(proposal, "account");
    if (typeof leaf !== "string" || typeof account !== "string") continue;
    const kind = own(proposal, "kind");
    if (kind === "add") added.set(leaf, account);
    else if (kind === "remove") removed.set(leaf, account);
  }
  const replaced: ReplacedLeaf[] = [];
  for (const [leaf, account] of added) {
    if (removed.get(leaf) === account) replaced.push({ leaf, account });
  }
  return replaced;
}

/** The sequence number that the messages of a topic of a group reached, or `null` when the inbox processed no message of that topic yet. */
function lastSequence(entry: GroupEntry, topic: string): number | null {
  // An entry that was stored before the numbers were kept for each topic holds one number, which counts for the topic of the next message.
  if (entry.sequences === undefined) return entry.sequence;
  return entry.sequences[topic] ?? null;
}

/** The number of messages that the sequence numbers skipped before a message. */
function gap(sequence: number | null, next: number | null): number {
  if (sequence === null || next === null || next <= sequence + 1) return 0;
  return next - sequence - 1;
}

/** The accounts of an entry after a commit: the accounts that the group was made for stay. */
function accountsOf(entry: GroupEntry, state: GroupState): string[] {
  const made = entry.kind === "device" || entry.kind === "service" || entry.kind === "conversation";
  return made ? entry.accounts : state.accounts;
}

/** The kind of a group that the device joined: the gateway names no kind in the event of a welcome. */
function kindOf(accounts: string[]): string {
  const count = new Set(accounts).size;
  if (count === 1) return "device";
  return count === 2 ? "conversation" : "chat";
}

/** Reads the keys of an `event` frame. */
function readEvent(frame: object): Read {
  const groupId = own(frame, "group_id");
  const number = own(frame, "number");
  const malformed: Read = {
    kind: "malformed",
    groupId: isGroupId(groupId) ? groupId : null,
    number: isWhole(number) && number >= 1 ? number : null,
  };
  if (own(frame, "type") !== EVENT_TYPE) return malformed;
  const kind = own(frame, "kind");
  const epoch = own(frame, "epoch");
  if (!isGroupId(groupId) || !isWhole(number) || number < 1 || typeof kind !== "string" || !KINDS.includes(kind)) return malformed;
  if (!isWhole(epoch)) return malformed;

  if (kind === "message") {
    const message = own(frame, "message");
    const sequence = own(frame, "sequence");
    if (typeof message !== "string" || message === "") return malformed;
    if (sequence !== null && !isWhole(sequence)) return malformed;
    const topic = own(frame, "topic");
    return { kind: "event", event: { groupId, number, kind, epoch, message, payload: null, sequence, topic: typeof topic === "string" ? topic : null } };
  }
  const payload = own(frame, "payload");
  if (typeof payload !== "string" || payload === "") return malformed;
  return { kind: "event", event: { groupId, number, kind, epoch, message: null, payload, sequence: null, topic: null } };
}

/** The own field of a frame. */
function own(frame: object, name: string): unknown {
  return Object.hasOwn(frame, name) ? (frame as Record<string, unknown>)[name] : undefined;
}

/** Whether a value is a text that is an identifier of a group. */
function isGroupId(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= GROUP_ID_MAX_CHARACTERS && !value.includes("/");
}

/** Whether a value is a whole number that is not negative. */
function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}
