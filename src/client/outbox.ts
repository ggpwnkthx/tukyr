/**
 * The outbox of the client library: it sends messages and commits, and it
 * retries both without ever giving a receiver two messages or a group two
 * commits of one epoch.
 *
 * ## A message
 *
 * `send` encrypts the content in the turn of the group, stores the advanced
 * state together with the `OutgoingMessage`, and sends the `publish` frame
 * only after that write. Two messages are never encrypted from one state: the
 * state that the first one advanced is stored before its frame leaves, also
 * when the application stops between the write and the frame.
 *
 * The frame carries the topic `chat`, the identifier of the group, the epoch
 * of the message, the recipient and the channel of the group, the idempotency
 * key of the message and no display text. The recipient and the channel
 * follow from the accounts of the entry, which are the accounts that the
 * group was made for. A recipient that has no leaf in the state gives
 * `failure("group", ...)`: nobody could read the message.
 *
 * A message whose identifier is in the outgoing messages of the group or is
 * stored already gives `failure("duplicate", "The message was sent
 * already.")`, and nothing is encrypted.
 *
 * The outbox keeps what it knows of a message under `outgoing/<messageId>`,
 * a record with the idempotency key of the message, its state and the time of
 * its next attempt. The states are those of table 1 of the specification of
 * the client library:
 *
 * | State | Meaning |
 * | --- | --- |
 * | `sending` | The outbox keeps the message and has no answer. |
 * | `sent` | The gateway accepted the message. |
 * | `failed` | The gateway refused the message. The outbox deletes it and its record, and calls the handlers of `onFailed` once. |
 *
 * The record is written after the entry, and deleted before a message leaves
 * `outgoing` for another reason than the inbox taking it over. A record of a
 * message in the state `sending` whose message is in no group any more is
 * therefore a message that the gateway delivered to its sender: the inbox
 * took it over, and the outbox marks it `sent` at its next `resume`. That is
 * the case when the answer of the gateway was lost and the event of the own
 * message reached the inbox first. The outbox deletes no message in the state
 * `sending`.
 *
 * ## The answers of the gateway
 *
 * | Answer | What the outbox does |
 * | --- | --- |
 * | `published` | It marks the message `sent` and calls the handlers of `onAccepted` with the time of the acceptance. |
 * | `unknown` | It keeps the message `sending`. `resume`, which runs after each connection, sends the same bytes with the same key again. |
 * | `conflict` | It waits for the newer commit, encrypts the content again on the new epoch with the same key, stores the advanced state and sends the new bytes. When no newer commit comes within 30 seconds, it marks the group `stalled`, keeps the message `sending` and tries it again after 60 seconds, as after `rate_limited`. |
 * | `rate_limited` | It keeps the message `sending` and tries again after 60 seconds. |
 * | another code | It sets the state `failed` and gives `failure("refused", "The gateway refused the message.")`. |
 *
 * A repeated idempotency key with the same message gets the first answer of
 * the gateway, whatever the epoch of the group is now. The outbox sends the
 * same bytes first and encrypts again only after a `conflict`.
 *
 * `fail(groupId)` sets each message of a group that is still in `outgoing` to
 * `failed`, without a frame: the caller knows that the group takes no message
 * any more, because the account was removed from the chat. The record goes
 * and the handlers of `onFailed` are called as for a message that the gateway
 * refused, so that no message of a chat that is over waits for an answer that
 * cannot come.
 *
 * A member of the group that is a contact in the state `changed` stops
 * `send` before it encrypts: `failure("changed_key", "The identity key of the
 * contact changed.")`, and no frame leaves.
 *
 * `send` and `commit` wait for the answer of the gateway and for an event
 * outside of the turn of the group, because the inbox needs that turn to
 * process the event.
 *
 * Every wait for a change of a group ends when 30 seconds of the clock passed
 * or when 30 seconds of the time of the runtime passed, whichever comes
 * first: a clock that stands still holds no call of the outbox open for ever,
 * and a call that waits for an event that can never come ends with its result.
 *
 * ## A commit
 *
 * `commit(groupId, add, remove)` makes one commit of the group and gives the
 * state of the group after it. The rules of its arguments are these:
 *
 * - `add` names accounts. For each account the outbox reads the directory
 *   `GET /v1/accounts/{account}/key-packages` of the gateway and takes one
 *   available key package for each device of the account that is not a member
 *   of the group yet, because a person can have more than one device. With
 *   `devices` it takes a key package only for the devices of that list: a key
 *   package of a device that the caller does not name stays in the pool. A
 *   device of `devices` that is a member of the group is added again when
 *   `replace` names its leaf.
 * - The list comes from the gateway, so a false device in it must not block
 *   the real one. The outbox gives the taken key packages to `change` of
 *   `GroupEngine`, which checks each member. A key package that `change`
 *   refuses with `certificate`, `leaf_key`, `unknown_member`, `changed_key`,
 *   `other_account` or `key_package` is left out, and the commit goes on with
 *   the other devices. A refusal with `key_package` may be an expired key
 *   package: the outbox takes another one of the same device, at most three
 *   key packages for one device.
 * - If no device is left for an account of `add`, the outbox sends no commit
 *   frame and gives the first refusal.
 * - If an account of `add` has only devices that are members already, and
 *   nothing is removed, the outbox sends no commit and gives the present
 *   state as a success.
 * - With both lists empty the outbox sends a commit without proposals, which
 *   renews the keys of the committer.
 * - `remove` names device identifiers, as `GroupState.leaves` holds them, and
 *   nothing else. A caller that removes an account finds its leaves with
 *   `GroupState.accounts` and `GroupState.leaves`, which are parallel.
 * - A key package that was taken and not used is lost. The outbox takes key
 *   packages once for a call of `commit` and sends the same key packages with
 *   every further attempt of that call.
 *
 * The outbox stores `pending`, the frame of the commit and the state after
 * it, in the turn of the group, and sends the `commit` frame after that
 * write. While a pending commit exists the outbox plans no new commit: a
 * further call of `commit` and `resume` send the frame of the pending commit
 * again, and `resume` leaves it to the call of `commit` that runs for the
 * group at that moment. The state of a pending commit is taken by the inbox alone, at the
 * event of the own commit, which arrives in order, after the messages of the
 * epoch before it. After an accepted `commit_result` the outbox waits for
 * that event, at most 30 seconds, and gives `unknown` when it does not come:
 * the pending commit stays.
 *
 * A `commit_result` with the code `conflict` for a commit that was sent again
 * does not clear the pending commit: the outbox waits for the event of that
 * epoch. If it is the own event, the state of the pending commit is taken; if
 * it is the commit of another member, the inbox clears the pending commit and
 * the outbox plans anew. The first `conflict` for a new commit ends that
 * attempt: the outbox waits for the newer commit, at most 30 seconds, and
 * tries again on the new state. After five more attempts it gives
 * `failure("conflict", "The group changes too often.")`. When no newer commit
 * comes within that time, the outbox marks the group `stalled`.
 *
 * ## A replacement
 *
 * `commit(groupId, add, remove, replace)` removes a leaf of `replace` only
 * when the commit adds a device of the account of that leaf, and a leaf that
 * names no leaf of that account is left out. A device that `change` refuses,
 * an account whose devices are members already and an account without an
 * available key package therefore leave the leaf in the group: the outbox
 * never removes a leaf alone, whatever the gateway claims about the members
 * of the group. A call whose additions and removals come to nothing sends no
 * commit and gives the state of the group as a success.
 *
 * The device that the commit adds for a leaf of `replace` may be the device
 * of that leaf: a device that could not process a commit of a chat comes again
 * with a new key package and the same device identifier, and `devices` names
 * it. The key package of a device that is a member of the group is taken only
 * when `devices` names the device and `replace` names its leaf. The commit
 * then adds the key package and removes the leaf, and its welcome is for the
 * device of the leaf.
 *
 * ## A chat
 *
 * A message of a chat goes to the chat: its frame carries the channel `chat`
 * and the identifier of the group, and no recipient.
 *
 * A commit of a chat that adds a member carries no ratchet tree in its
 * welcome, because the tree of a chat with 100 accounts can be larger than
 * one frame. The outbox stores that tree under `chat-tree/<groupId>/<epoch>`
 * before the frame of the commit leaves, and the chats store it at the
 * gateway. A commit that adds nothing makes no welcome and stores no tree.
 *
 * Each remove proposal of a commit of a chat names the account of its leaf,
 * which the outbox reads from the state of the group: the gateway does not
 * know the owner of a leaf whose device was replaced. The proposals of a
 * group of another kind are unchanged.
 *
 * The welcome of a commit that adds a device of a chat carries the state of
 * the chat. The caller of `commit` reads it with its last argument, which runs
 * in the turn of the group, and the outbox gives it to `change` of
 * `GroupEngine`. A commit that would add a device of a chat is not made when
 * the caller gives no state.
 *
 * ## One attempt
 *
 * `probe(groupId)` sends one commit without proposals and gives the state
 * after it. The first `conflict` ends it: it waits for no newer commit and
 * plans no further commit. The gateway accepts a commit only for a group
 * that it holds and that is unbroken, so a success proves both, and a
 * `conflict` tells that the group is broken or that the gateway holds a
 * newer commit.
 *
 * ## The codes of the gateway
 *
 * The code of a `commit_result` or `error` frame is the reason of the failure
 * of `commit` and `probe` when it is one of the seven codes of table 4 of the
 * specification of messaging, which are the codes that the gateway documents
 * for an `error` frame. Every other code, and an answer without a code, gives
 * the reason `refused`. A `publish` frame gives `refused` for every code but
 * `conflict` and `rate_limited`.
 *
 * ## The key packages of the device
 *
 * After each connection and after each key package that it took, the outbox
 * reads the directory of its own account. If the gateway holds fewer than 3
 * available key packages of the device, it publishes key packages of
 * `GroupEngine` until the gateway holds 5.
 *
 * ## The end
 *
 * `close` ends the outbox. Its timer of the runtime stops, the waits and the
 * retries are cleared, the request of a key package that is under way is
 * ended, and each call of `send`, `commit` and `probe` that is open settles
 * with `unknown("The outbox is closed.")` at once, whatever it waits for. A
 * later call of `send`, `commit` or `probe` gives that result without a
 * frame, a request or a write, and `resume` does nothing. No handler of
 * `onAccepted` or `onFailed` is called after `close`. A second `close` does
 * nothing.
 *
 * A message that is stored stays stored as it is, with its record, and a
 * pending commit stays: the next start sends the message again with the same
 * bytes and the same idempotency key, and the frame of the commit again. The
 * outbox writes nothing after `close`: an answer that came while it is closed
 * is no failure of a message, which is sent again and answered again.
 *
 * The outbox uses only interfaces that a browser and the Bun runtime both
 * have. It writes nothing to a log, and no failure names a token, a key or a
 * text of a message.
 */

import type { Clock } from "../clock.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { ChatState } from "./chatstate.ts";
import type { Connection } from "./connection.ts";
import type { ContactBook } from "./contacts.ts";
import { decodeContent, encodeContent, type Content } from "./content.ts";
import { chatTreeKey, messageKey, onGroupChange, outgoingKey, type GroupBook, type GroupChange, type GroupEntry, type OutgoingMessage, type PendingCommit } from "./groups.ts";
import type { Identity } from "./identity.ts";
import { toBase64Url } from "./keys.ts";
import type { GroupCrypto, GroupEngine, GroupState } from "./mls.ts";
import type { SealedStore } from "./store.ts";
import { gatewayOrigin, type ConnectionTokens } from "./token.ts";

/** The outbox of one client device. */
export interface Outbox {
  /** Calls a handler with the identifier of each message that the gateway accepted and the time of the acceptance. */
  onAccepted(handler: (messageId: string, at: number) => void): void;
  /** Calls a handler once with the identifier of each message that becomes failed. */
  onFailed(handler: (messageId: string) => void): void;
  /** Sends a message to a group and gives the identifier of the message. */
  send(groupId: string, content: Content): Promise<Outcome<string>>;
  /**
   * Makes one commit that adds the devices of the accounts of `add` and removes the leaves of `remove`.
   *
   * A leaf of `replace` is removed only when the commit adds a device of the account of that leaf.
   *
   * `chat` reads the state of a chat for the welcome of a commit that adds a device of a chat. It runs in the turn of the group and reads the storage. A commit that would add a device of a chat is not made when it gives `null`.
   *
   * `devices` names the only devices of the accounts of `add` that the commit may add. Without it the commit adds each device of those accounts that is no member of the group yet. With it, a device of the list that is a member of the group is added again when `replace` names its leaf.
   */
  commit(
    groupId: string,
    add: string[],
    remove: string[],
    replace?: Replacement[],
    chat?: () => Promise<Outcome<ChatState | null>>,
    devices?: string[],
  ): Promise<Outcome<GroupState>>;
  /** Sends one commit without proposals and gives the state after it; the first `conflict` ends it. */
  probe(groupId: string): Promise<Outcome<GroupState>>;
  /** Sets each message of a group that is still in `outgoing` to `failed`, without a frame: the group takes no message any more. */
  fail(groupId: string): Promise<void>;
  /** Sends each message in the state `sending` again, after a connection. */
  resume(): Promise<void>;
  /** Ends the outbox: its timer of the runtime stops, each open call settles with `unknown`, and nothing is sent, requested or written any more. */
  close(): void;
}

/** A leaf that a commit removes only when the commit adds a device of the same account. */
export interface Replacement {
  /** The account of the leaf. */
  account: string;
  /** The device identifier of the leaf, as `GroupState.leaves` holds it. */
  leaf: string;
}

/** The topic of every message of the library. */
const TOPIC = "chat";

/** The kind of the entry of a chat. */
const CHAT = "chat";

/** The state of a message that the outbox keeps and has no answer for. */
const SENDING = "sending";

/** The state of a message that the gateway accepted. */
const SENT = "sent";

/** The seconds after which a message that the gateway limited is sent again. */
const RATE_LIMIT_SECONDS = 60;

/** The seconds that the outbox waits for the newer commit after a `conflict`. */
const CONFLICT_WAIT_SECONDS = 30;

/** The number of attempts that follow the first commit of a call. */
const MAX_ATTEMPTS = 5;

/** The largest number of key packages that the outbox tries for one device. */
const MAX_KEY_PACKAGE_TRIES = 3;

/** The number of available key packages that the gateway holds after the outbox filled them up. */
const KEY_PACKAGE_TARGET = 5;

/** The number of available key packages of the device below which the outbox publishes key packages. */
const KEY_PACKAGE_MINIMUM = 3;

/**
 * The service at whose path the key packages are published.
 *
 * The gateway binds no rule to the segment `{service}` of the path (see
 * `src/groups/keypackages.ts`).
 */
const KEY_PACKAGE_SERVICE = "client";

/** The milliseconds between two ticks of the timer of the runtime. */
const TICK_MILLISECONDS = 100;

/** The milliseconds after which a request without an answer is a network fault. */
const REQUEST_MILLISECONDS = 20_000;

/** The number of random bytes of an idempotency key. */
const KEY_BYTES = 16;

/** The reasons of `change` that refuse one key package and no other part of the change. */
const REFUSALS: ReadonlySet<string> = new Set(["certificate", "leaf_key", "unknown_member", "changed_key", "other_account", "key_package"]);

/** The codes of table 4 of the specification of messaging: the codes that the gateway documents for an `error` frame. */
const DOCUMENTED_CODES: ReadonlySet<string> = new Set([
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "too_large",
  "rate_limited",
]);

/**
 * The reason of a failure for the code of an answer of the gateway.
 *
 * A code that the gateway documents is the reason; every other code, and an
 * answer without a code, gives `refused`.
 */
export function frameReason(code: string | null): string {
  return code !== null && DOCUMENTED_CODES.has(code) ? code : "refused";
}

/** Whether the record that is stored for a message says that the gateway accepted it. */
export function isSentRecord(text: string | null): boolean {
  const record = parseRecord(text);
  return record !== null && record.state === SENT;
}

const MESSAGES = {
  group: "The group is not known.",
  channel: "The group has no recipient.",
  recipient: "The recipient is no member of the group.",
  duplicate: "The message was sent already.",
  changed_key: "The identity key of the contact changed.",
  refused: "The gateway refused the message.",
  conflict: "The group changes too often.",
  no_key_package: "The account has no available key package.",
  origin: "The origin of the gateway is not known.",
  proof: "The proofs of the request cannot be signed.",
  no_answer: "The gateway did not answer the request.",
  bad_answer: "The answer of the gateway is not valid.",
  http_refused: "The gateway refused the request.",
  http_not_found: "The gateway found no such key package.",
  http_conflict: "The key package is not available.",
  http_limited: "The gateway limits the requests.",
  http_request: "The gateway did not accept the request.",
  limited: "The gateway did not accept the message yet.",
  epoch: "The gateway refused the message for its epoch.",
  answer: "The answer of the gateway is not known.",
  fault: "The message could not be sent.",
  commit_fault: "The commit could not be made.",
  chat_state: "The state of the chat is not known.",
  commit_refused: "The gateway refused the commit.",
  commit_accepted: "The event of the accepted commit did not arrive.",
  commit_conflict: "The event of the commit after the conflict did not arrive.",
  closed: "The outbox is closed.",
} as const;

const encoder = new TextEncoder();

/** What the outbox keeps of a message beside the group. */
interface OutgoingRecord {
  key: string;
  state: string;
  nextAt: number;
}

/** The record of a message, or `null` when the storage holds no valid record. */
function parseRecord(text: string | null): OutgoingRecord | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { key, state, nextAt } = value;
  if (typeof key !== "string" || (state !== SENDING && state !== SENT) || !isWhole(nextAt)) return null;
  return { key, state, nextAt };
}

/** A key package that the outbox took for a device of an account of `add`. */
interface Held {
  account: string;
  deviceId: string;
  /** The identifier of the key package at the gateway. */
  id: string;
  /** The JSON of the answer of the take route with the account, which `change` reads. */
  entry: string;
  /** The identifiers of the key packages that the outbox tried for the device. */
  tried: string[];
}

/** What a call of `commit` found in the turn of the group. */
type Plan =
  | { kind: "none"; state: GroupState }
  | { kind: "refused"; failure: Failure }
  | { kind: "commit"; pending: PendingCommit };

/** An entry of the directory of the key packages of an account. */
interface DirectoryEntry {
  id: string;
  deviceId: string;
}

/** A wait for a change of a group that ends when the change comes or when the clock or the time of the runtime passes its deadline. */
interface Waiter {
  groupId: string;
  due: () => Promise<boolean>;
  /** The time of the clock after which the wait ends. */
  deadline: number;
  /** The time of the runtime after which the wait ends, whatever the clock shows. */
  until: number;
  resolve: (ready: boolean) => void;
  /** The check that runs at this moment: the checks of one wait never overlap. */
  running: Promise<void>;
}

/**
 * Opens the outbox of a device.
 *
 * The outbox sends each message in the state `sending` again after each
 * connection of the `connection`, and it fills the key packages of the device
 * up after each connection and after each key package that it took.
 */
export function openOutbox(
  connection: Connection,
  tokens: ConnectionTokens,
  identity: Identity,
  engine: GroupEngine & GroupCrypto,
  groups: GroupBook,
  book: ContactBook,
  store: SealedStore,
  clock: Clock,
): Outbox {
  const origin = gatewayOrigin(tokens);
  const handlers: ((messageId: string, at: number) => void)[] = [];
  const failedHandlers: ((messageId: string) => void)[] = [];
  /** The delivery of each message that runs at this moment, by the identifier of the message. */
  const deliveries = new Map<string, Promise<Outcome<string>>>();
  /** The time at which each message that the gateway limited is sent again. */
  const retries = new Map<string, { groupId: string; at: number }>();
  const waiters = new Set<Waiter>();
  /** The call of `commit` that runs for each group, one call of a group at a time. */
  const commitTurns = new Map<string, Promise<unknown>>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let refilling: Promise<void> | null = null;
  /** Whether `close` was called. */
  let closed = false;
  /** Ends the requests that are under way. */
  const ending = new AbortController();
  /** Gives the calls that are open the result that they settle with at `close`. */
  let settle: (outcome: Unknown) => void = () => undefined;
  const ended = new Promise<Unknown>((resolve) => {
    settle = resolve;
  });

  /**
   * Runs a call of the application.
   *
   * A closed outbox gives `unknown` at once. A call that is open when the
   * outbox is closed settles with `unknown` at once, whatever it waits for;
   * the operation that ran for it ends at its next step, which is a step that
   * a closed outbox does not take.
   */
  function call<T>(operation: () => Promise<Outcome<T>>, fault: string): Promise<Outcome<T>> {
    if (closed) return Promise.resolve(unknown(MESSAGES.closed));
    return Promise.race([operation().catch(() => unknown(fault)), ended]);
  }

  /** Sends a frame to the gateway. A closed outbox sends no frame. */
  function sendFrame(frame: object): Promise<Outcome<object>> {
    if (closed) return Promise.resolve(unknown(MESSAGES.closed));
    return connection.send(frame);
  }

  /**
   * Changes the entry of a group in its turn.
   *
   * A closed outbox writes no entry: the change is not started, and a change
   * that was closed while it ran writes nothing.
   */
  function update<T>(groupId: string, change: GroupChange<T>): Promise<Outcome<T>> {
    if (closed) return Promise.resolve(unknown(MESSAGES.closed));
    return groups.update(groupId, async (entry) => {
      if (closed) return unknown(MESSAGES.closed);
      const changed = await change(entry);
      return closed ? unknown(MESSAGES.closed) : changed;
    });
  }

  // The timer of the runtime runs only while a wait or a retry is due, and it reads the time of the clock alone.
  function startTimer(): void {
    if (closed) return;
    timer ??= setInterval(tick, TICK_MILLISECONDS);
  }

  function stopTimerIfIdle(): void {
    if (waiters.size > 0 || retries.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  function tick(): void {
    if (closed) return;
    const now = clock.now();
    for (const waiter of [...waiters]) {
      if (now >= waiter.deadline || Date.now() >= waiter.until) finish(waiter, false);
      else void check(waiter);
    }
    for (const [messageId, retry] of [...retries]) {
      if (now < retry.at) continue;
      retries.delete(messageId);
      void startDelivery(retry.groupId, messageId);
    }
    stopTimerIfIdle();
  }

  function finish(waiter: Waiter, ready: boolean): void {
    if (!waiters.delete(waiter)) return;
    waiter.resolve(ready);
    stopTimerIfIdle();
  }

  function check(waiter: Waiter): Promise<void> {
    // The checks of one wait run one after the other: the first one that sees the wait is due decides.
    const run = waiter.running.then(async () => {
      if (!waiters.has(waiter)) return;
      let ready = false;
      try {
        ready = await waiter.due();
      } catch {
        // A check that fails is a check that is not ready.
        ready = false;
      }
      if (ready) finish(waiter, true);
    });
    waiter.running = run.catch(() => undefined);
    return run;
  }

  /**
   * Waits for a change of a group that makes `due` true, at most `seconds` of the clock or of the time of the runtime, whichever passes first. A closed outbox waits for nothing.
   */
  function waitFor(groupId: string, due: () => Promise<boolean>, seconds: number): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        groupId,
        due,
        deadline: clock.now() + seconds,
        until: Date.now() + seconds * 1000,
        resolve,
        running: Promise.resolve(),
      };
      waiters.add(waiter);
      startTimer();
      void check(waiter);
    });
  }

  const stopListening = onGroupChange(groups, (groupId: string) => {
    for (const waiter of [...waiters]) {
      if (waiter.groupId === groupId) void check(waiter);
    }
  });

  /** Sends a request to the gateway with the connection token of the device and a proof of possession. */
  async function request(method: string, path: string, body?: object): Promise<Outcome<string>> {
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
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
    if (status === 401 || status === 403) return failure("refused", MESSAGES.http_refused);
    if (status === 404) return failure("not_found", MESSAGES.http_not_found);
    if (status === 409) return failure("conflict", MESSAGES.http_conflict);
    if (status === 429) return failure("rate_limited", MESSAGES.http_limited);
    if (status >= 400 && status < 500) return failure("bad_request", MESSAGES.http_request);
    return unknown(MESSAGES.no_answer);
  }

  /** The JSON of the text of an answer of the gateway. */
  function json(text: string): Outcome<unknown> {
    try {
      return success(JSON.parse(text));
    } catch {
      return unknown(MESSAGES.bad_answer);
    }
  }

  /** The key packages of an account that are available at the gateway. */
  async function directory(account: string): Promise<Outcome<DirectoryEntry[]>> {
    const response = await request("GET", `/v1/accounts/${encodeURIComponent(account)}/key-packages`);
    if (!response.ok) return response;
    const value = json(response.value);
    if (!value.ok) return value;
    if (!Array.isArray(value.value)) return unknown(MESSAGES.bad_answer);
    const entries: DirectoryEntry[] = [];
    for (const item of value.value) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.device_id !== "string") return unknown(MESSAGES.bad_answer);
      entries.push({ id: item.id, deviceId: item.device_id });
    }
    return success(entries);
  }

  /** Takes a key package of an account for this device. */
  async function take(account: string, id: string): Promise<Outcome<Held>> {
    const path = `/v1/accounts/${encodeURIComponent(account)}/key-packages/${encodeURIComponent(id)}/take`;
    const response = await request("POST", path, { device_id: identity.deviceId });
    if (!response.ok) return response;
    const value = json(response.value);
    if (!value.ok) return value;
    if (!isRecord(value.value) || typeof value.value.id !== "string" || typeof value.value.device_id !== "string") {
      return unknown(MESSAGES.bad_answer);
    }
    const entry = JSON.stringify({ ...value.value, account });
    void refill();
    return success({ account, deviceId: value.value.device_id, id: value.value.id, entry, tried: [id] });
  }

  /** Takes another key package of the device of a key package that `change` refused. */
  async function another(candidate: Held): Promise<Outcome<Held | null>> {
    const listed = await directory(candidate.account);
    if (!listed.ok) return listed;
    const next = listed.value.find((item) => item.deviceId === candidate.deviceId && !candidate.tried.includes(item.id));
    if (next === undefined) return success(null);
    const taken = await take(candidate.account, next.id);
    if (!taken.ok) {
      // Another member took it between the list and the take.
      if (taken.kind === "failure" && taken.reason === "conflict") return success(null);
      return taken;
    }
    return success({ ...taken.value, tried: [...candidate.tried, next.id] });
  }

  /**
   * Takes one key package for each device of the accounts of `add` that is not a member of the group yet.
   *
   * With `only`, a key package is taken for the devices of that list and for no other device.
   */
  async function takeFor(state: GroupState, add: string[], only: string[] | null): Promise<Outcome<Held[]>> {
    const held: Held[] = [];
    for (const account of new Set(add)) {
      const listed = await directory(account);
      if (!listed.ok) return listed;
      const devices: string[] = [];
      for (const item of listed.value) {
        // A device that is a member of the group adds nothing, unless `only` names it: a leaf to replace comes again with a new key package.
        if (state.leaves.includes(item.deviceId) && (only === null || !only.includes(item.deviceId))) continue;
        if (devices.includes(item.deviceId)) continue;
        if (only !== null && !only.includes(item.deviceId)) continue;
        devices.push(item.deviceId);
      }
      // An account whose devices are members already adds nothing.
      if (devices.length === 0 && state.accounts.includes(account)) continue;

      let taken = 0;
      for (const deviceId of devices) {
        for (const item of listed.value) {
          if (item.deviceId !== deviceId) continue;
          const result = await take(account, item.id);
          if (result.ok) {
            held.push(result.value);
            taken += 1;
            break;
          }
          // Another member took the key package between the list and the take: the next one of the device takes its place.
          if (!(result.kind === "failure" && result.reason === "conflict")) return result;
        }
      }
      if (taken === 0 && !state.accounts.includes(account)) return failure("key_package", MESSAGES.no_key_package);
    }
    return success(held);
  }

  /** Publishes one key package of the device at the gateway. */
  async function publishKeyPackage(): Promise<Outcome<void>> {
    const made = await engine.keyPackage();
    if (!made.ok) return made;
    if (!isRecord(made.value) || !isRecord(made.value.leaf) || typeof made.value.leaf.signature_key !== "string") {
      return unknown(MESSAGES.bad_answer);
    }
    const current = await tokens.current();
    if (!current.ok) return current;
    // The members keep the order of the signature of a key package: the credential follows the signature key in the leaf.
    const body = { ...made.value, leaf: { signature_key: made.value.leaf.signature_key, credential: current.value.token } };
    const signature = await identity.sign(encoder.encode(JSON.stringify(body)));
    const response = await request("POST", `/v1/services/${KEY_PACKAGE_SERVICE}/key-packages`, { ...body, signature });
    return response.ok ? success(undefined) : response;
  }

  /** Publishes key packages until the gateway holds 5 of the device, if it holds fewer than 3. */
  async function runRefill(): Promise<void> {
    const listed = await directory(identity.account);
    if (!listed.ok) return;
    const available = listed.value.filter((item) => item.deviceId === identity.deviceId).length;
    if (available >= KEY_PACKAGE_MINIMUM) return;
    for (let count = available; count < KEY_PACKAGE_TARGET; count += 1) {
      const published = await publishKeyPackage();
      if (!published.ok) return;
    }
  }

  /** Fills the key packages of the device up. Two calls at one moment share one run, and a closed outbox fills nothing up. */
  function refill(): Promise<void> {
    if (closed) return Promise.resolve();
    refilling ??= runRefill()
      .catch(() => undefined)
      .then(() => {
        refilling = null;
      });
    return refilling;
  }

  /**
   * Marks a message `sent` and calls the handlers of `onAccepted`.
   *
   * The turn of the group makes the check of the record, the calls of the
   * handlers and the write of the new record one step, so that one message
   * gives one call of each handler. The handlers run before the record is
   * written: a stop between the two lets the next connection call them again,
   * and a call that was lost would start no timer of the sender.
   *
   * A closed outbox calls no handler and writes no record. A close that comes
   * after the calls of the handlers lets the write of the record end: the
   * record then says what the handlers were told.
   */
  async function accept(groupId: string, messageId: string): Promise<Outcome<string>> {
    const marked = await groups.update(groupId, async (entry) => {
      if (closed) return unknown(MESSAGES.closed);
      const message = entry?.outgoing.find((item) => item.messageId === messageId);
      const stored = await store.read(outgoingKey(messageId));
      if (!stored.ok) return stored;
      if (closed) return unknown(MESSAGES.closed);
      const record = parseRecord(stored.value);
      const key = message?.key ?? record?.key ?? null;
      if (key === null || (record !== null && record.key === key && record.state === SENT)) {
        return success({ entry, result: false });
      }
      const at = clock.now();
      for (const handler of handlers) {
        try {
          handler(messageId, at);
        } catch {
          // A handler that fails stops no other handler and changes no state of the message.
        }
      }
      const written = await store.write(outgoingKey(messageId), JSON.stringify({ key, state: SENT, nextAt: 0 }));
      return written.ok ? success({ entry, result: true }) : written;
    });
    return marked.ok ? success(messageId) : marked;
  }

  /** Sets the state of a message to `failed`: its record goes first, so that a record without a message is never a message that was sent. */
  async function fail(groupId: string, messageId: string): Promise<Outcome<string>> {
    if (closed) return unknown(MESSAGES.closed);
    const removed = await store.remove(outgoingKey(messageId));
    if (!removed.ok) return removed;
    const updated = await update(groupId, (entry) =>
      Promise.resolve(
        success({
          entry: entry === null ? null : { ...entry, outgoing: entry.outgoing.filter((item) => item.messageId !== messageId) },
          result: entry !== null && entry.outgoing.some((item) => item.messageId === messageId),
        }),
      ),
    );
    if (!updated.ok) return updated;
    // The message is failed from here on: one call of each handler. A closed outbox calls none.
    if (updated.value && !closed) {
      for (const handler of failedHandlers) {
        try {
          handler(messageId);
        } catch {
          // A handler that fails stops no other handler and changes no state of the message.
        }
      }
    }
    return failure("refused", MESSAGES.refused);
  }

  /** Keeps a message `sending` and sends it again after 60 seconds, and marks the group `stalled` when the message waits for a newer commit. */
  async function limit(groupId: string, messageId: string, stalled: boolean): Promise<Outcome<string>> {
    const at = clock.now() + RATE_LIMIT_SECONDS;
    const limited = await update(groupId, async (entry) => {
      const message = entry?.outgoing.find((item) => item.messageId === messageId);
      if (entry === null || message === undefined) return success({ entry, result: false });
      const written = await store.write(outgoingKey(messageId), JSON.stringify({ key: message.key, state: SENDING, nextAt: at }));
      if (!written.ok) return written;
      return success({ entry: stalled ? { ...entry, stalled: true } : entry, result: true });
    });
    if (!limited.ok) return limited;
    if (!limited.value) return accept(groupId, messageId);
    if (closed) return unknown(MESSAGES.closed);
    retries.set(messageId, { groupId, at });
    startTimer();
    return unknown(stalled ? MESSAGES.epoch : MESSAGES.limited);
  }

  /** Whether the state of a group moved beyond an epoch, or the message is in no group any more. */
  async function moved(groupId: string, messageId: string, epoch: number): Promise<boolean> {
    const found = await groups.read(groupId);
    if (!found.ok) return false;
    const entry = found.value;
    if (entry === null) return true;
    if (!entry.outgoing.some((item) => item.messageId === messageId)) return true;
    return entry.state !== null && entry.state.epoch > epoch;
  }

  /** Encrypts the content of a message again on the new epoch, with the key and the identifier it has. */
  async function encryptAgain(entry: GroupEntry | null, messageId: string): Promise<Outcome<{ entry: GroupEntry | null; result: string }>> {
    const state = entry?.state ?? null;
    if (entry === null || state === null) return success({ entry, result: "same" });
    const current = entry.outgoing.find((item) => item.messageId === messageId);
    if (current === undefined) return success({ entry, result: "gone" });
    if (state.epoch <= current.epoch) return success({ entry, result: "same" });
    const encoded = encodeContent(current.content);
    if (!encoded.ok) return encoded;
    const encrypted = await engine.encrypt(state, encoded.value);
    if (!encrypted.ok) return encrypted;
    const outgoing = entry.outgoing.map((item) =>
      item === current ? { ...item, epoch: state.epoch, message: encrypted.value.message } : item,
    );
    return success({ entry: { ...entry, state: encrypted.value.state, outgoing }, result: "encrypted" });
  }

  /** Sends the bytes that are stored for a message, again and again, until the gateway answers or the outbox keeps the message `sending`. */
  async function deliver(groupId: string, messageId: string): Promise<Outcome<string>> {
    for (;;) {
      const found = await groups.read(groupId);
      if (!found.ok) return found;
      const entry = found.value;
      const message = entry?.outgoing.find((item) => item.messageId === messageId);
      // The inbox took the own event of the message: the gateway accepted it.
      if (entry === null || message === undefined) return accept(groupId, messageId);
      const state = entry.state;
      const target = state === null ? null : targetOf(entry, identity.account);
      if (state === null || target === null) return failure("group", state === null ? MESSAGES.group : MESSAGES.channel);
      // The message stays `sending`: the next connection tries it again, when the recipient has a leaf in the state.
      if (target.recipient !== null && !state.accounts.includes(target.recipient)) return failure("group", MESSAGES.recipient);

      const answer = await sendFrame({
        type: "publish",
        request_id: crypto.randomUUID(),
        group_id: groupId,
        epoch: message.epoch,
        ...(target.recipient === null ? {} : { recipient: target.recipient }),
        channel: target.channel,
        topic: TOPIC,
        message: message.message,
        idempotency_key: message.key,
      });
      if (!answer.ok) return answer;
      const type = textOf(answer.value, "type");
      if (type === "published") return accept(groupId, messageId);
      if (type !== "error") return unknown(MESSAGES.answer);
      const code = textOf(answer.value, "code");

      if (code === "conflict") {
        await waitFor(groupId, () => moved(groupId, messageId, message.epoch), CONFLICT_WAIT_SECONDS);
        const again = await update(groupId, (current) => encryptAgain(current, messageId));
        if (!again.ok) return again;
        if (again.value === "gone") return accept(groupId, messageId);
        // No newer commit came within 30 seconds: the group is marked, and the message is tried again after 60 seconds.
        if (again.value === "same") return limit(groupId, messageId, true);
        continue;
      }
      if (code === "rate_limited") return limit(groupId, messageId, false);
      return fail(groupId, messageId);
    }
  }

  /** Starts the delivery of a message, or gives the delivery that runs for it. A closed outbox starts none. */
  function startDelivery(groupId: string, messageId: string): Promise<Outcome<string>> {
    const running = deliveries.get(messageId);
    if (running !== undefined) return running;
    if (closed) return Promise.resolve(unknown(MESSAGES.closed));
    const done = call(() => deliver(groupId, messageId), MESSAGES.fault).then((outcome) => {
      deliveries.delete(messageId);
      return outcome;
    });
    deliveries.set(messageId, done);
    return done;
  }

  /** Encrypts a content for a group in the turn of the group, and stores the advanced state with the message. */
  async function prepare(
    groupId: string,
    entry: GroupEntry | null,
    content: Content,
  ): Promise<Outcome<{ entry: GroupEntry | null; result: { messageId: string; key: string } }>> {
    const state = entry?.state ?? null;
    if (entry === null || state === null) return failure("group", MESSAGES.group);
    const target = targetOf(entry, identity.account);
    if (target === null) return failure("group", MESSAGES.channel);
    // Nobody could read the message: the recipient has no leaf in the state.
    if (target.recipient !== null && !state.accounts.includes(target.recipient)) return failure("group", MESSAGES.recipient);
    const encoded = encodeContent(content);
    if (!encoded.ok) return encoded;
    const checked = decodeContent(encoded.value);
    if (!checked.ok) return checked;
    // A message that was sent already is not encrypted a second time.
    const messageId = `${groupId}/${identity.account}/${checked.value.id}`;
    if (entry.outgoing.some((item) => item.messageId === messageId)) return failure("duplicate", MESSAGES.duplicate);
    const stored = await store.read(messageKey(messageId));
    if (!stored.ok) return stored;
    if (stored.value !== null) return failure("duplicate", MESSAGES.duplicate);
    for (const account of state.accounts) {
      if (account === identity.account) continue;
      const contact = await book.read(account);
      if (!contact.ok) return contact;
      if (contact.value !== null && contact.value.state === "changed") return failure("changed_key", MESSAGES.changed_key);
    }
    const encrypted = await engine.encrypt(state, encoded.value);
    if (!encrypted.ok) return encrypted;
    const outgoing: OutgoingMessage = {
      messageId,
      key: toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES))),
      epoch: state.epoch,
      message: encrypted.value.message,
      content: checked.value,
    };
    return success({ entry: { ...entry, state: encrypted.value.state, outgoing: [...entry.outgoing, outgoing] }, result: { messageId: outgoing.messageId, key: outgoing.key } });
  }

  /** Makes the commit of a call in the turn of the group: it finds the key packages that `change` accepts and stores `pending`. */
  async function plan(
    entry: GroupEntry | null,
    held: Held[],
    remove: string[],
    named: boolean,
    replace: Replacement[],
    readChat: () => Promise<Outcome<ChatState | null>>,
  ): Promise<Outcome<{ entry: GroupEntry | null; result: Plan }>> {
    const state = entry?.state ?? null;
    if (entry === null || state === null) return failure("group", MESSAGES.group);
    const accounts = [...new Set(held.map((item) => item.account))];
    const chat = entry.kind === CHAT;
    // A device that is a member of the group stays in the commit only when its leaf is replaced.
    let remaining = held.filter(
      (item) => !state.leaves.includes(item.deviceId) || replace.some((leaf) => leaf.leaf === item.deviceId && leaf.account === item.account),
    );
    if (named && remaining.length === 0 && remove.length === 0) return success({ entry, result: { kind: "none", state } });

    // The welcome of a commit that adds a device of a chat carries the state of the chat, which is read in the turn of the group.
    let mark: ChatState | null = null;
    if (chat && remaining.length > 0) {
      const read = await readChat();
      if (!read.ok) return read;
      if (read.value === null) return failure("chat_state", MESSAGES.chat_state);
      mark = read.value;
    }

    let firstRefusal: Failure | null = null;
    const refused = new Set<string>();
    for (;;) {
      // The leaves of `replace` go with the devices that are still in the commit: a leaf whose account gets no device stays.
      const removals = removalsOf(state, remaining, remove, replace);
      const changed = await engine.change(state, remaining.map((item) => item.entry), removals, !chat, mark);
      if (changed.ok) {
        // The tree of a welcome of a chat is stored before the frame of the commit leaves: the new member reads it
        // from the gateway, and a stop between the two leaves the tree for the next start.
        if (chat && changed.value.welcome !== null) {
          const written = await store.write(chatTreeKey(state.groupId, changed.value.state.epoch), changed.value.tree);
          if (!written.ok) return written;
        }
        const pending: PendingCommit = {
          commit: changed.value.commit,
          state: changed.value.state,
          epoch: state.epoch,
          proposals: proposalsOf(remaining, changed.value.welcome, removals, chat ? (leaf) => ownerOf(state, leaf) : null),
        };
        return success({ entry: { ...entry, pending }, result: { kind: "commit", pending } });
      }
      if (changed.kind !== "failure" || !REFUSALS.has(changed.reason)) return changed;

      // The set is refused as a whole: each key package alone tells which device is left out.
      const good: Held[] = [];
      for (const candidate of remaining) {
        const alone = await engine.change(state, [candidate.entry], removals, !chat, mark);
        if (alone.ok) {
          good.push(candidate);
          continue;
        }
        if (alone.kind !== "failure" || !REFUSALS.has(alone.reason)) return alone;
        firstRefusal ??= alone;
        refused.add(candidate.account);
        if (alone.reason === "key_package" && candidate.tried.length < MAX_KEY_PACKAGE_TRIES) {
          const next = await another(candidate);
          if (!next.ok) return next;
          if (next.value !== null) good.push(next.value);
        }
      }
      if (good.length === remaining.length && good.every((item, index) => item === remaining[index])) return changed;
      remaining = good;
      if (firstRefusal !== null && accounts.some((account) => refused.has(account) && !remaining.some((item) => item.account === account))) {
        return success({ entry, result: { kind: "refused", failure: firstRefusal } });
      }
    }
  }

  /** The state of a group, or the failure `group` when it holds none. */
  async function stateOf(groupId: string): Promise<Outcome<GroupState>> {
    const found = await groups.read(groupId);
    if (!found.ok) return found;
    const state = found.value?.state ?? null;
    return state === null ? failure("group", MESSAGES.group) : success(state);
  }

  /** The frame of a pending commit, which is sent again as it is. */
  function frameOf(groupId: string, pending: PendingCommit): object {
    return {
      type: "commit",
      group_id: groupId,
      epoch: pending.epoch,
      sender: identity.deviceId,
      proposals: pending.proposals,
      payload: pending.commit,
    };
  }

  /** Clears the pending commit, when it is still the commit that is named. */
  function clearPending(groupId: string, commit: string): Promise<Outcome<void>> {
    return update(groupId, (entry) =>
      Promise.resolve(
        success({
          entry: entry !== null && entry.pending?.commit === commit ? { ...entry, pending: null } : entry,
          result: undefined,
        }),
      ),
    );
  }

  /** Marks a group `stalled`: a `conflict` brought no newer commit within 30 seconds. */
  function markStalled(groupId: string): Promise<Outcome<void>> {
    return update(groupId, (entry) =>
      Promise.resolve(success({ entry: entry === null ? null : { ...entry, stalled: true }, result: undefined })),
    );
  }

  /**
   * Waits for the event of a pending commit, at most 30 seconds of the clock.
   *
   * The inbox clears a pending commit in two ways: the own event takes its state, or a newer commit of another member ends it.
   */
  async function waitForPending(groupId: string, pending: PendingCommit): Promise<"own" | "other" | null> {
    let verdict: "own" | "other" | null = null;
    const due = async (): Promise<boolean> => {
      const found = await groups.read(groupId);
      if (!found.ok) return false;
      const entry = found.value;
      if (entry === null || entry.pending !== null) return false;
      verdict ??= entry.state?.bytes === pending.state.bytes ? "own" : "other";
      return true;
    };
    await waitFor(groupId, due, CONFLICT_WAIT_SECONDS);
    return verdict;
  }

  /** Sends the frame of a pending commit again, without waiting for the event of that epoch. */
  async function resendPending(groupId: string, pending: PendingCommit): Promise<void> {
    const answer = await sendFrame(frameOf(groupId, pending));
    if (!answer.ok) return;
    const type = textOf(answer.value, "type");
    const code = textOf(answer.value, "code");
    // The own event takes the state, and after a `conflict` the event of that epoch decides.
    if (type === "commit_result" && (code === null || code === "conflict")) return;
    if (type !== "commit_result" && type !== "error") return;
    // The gateway refused this very frame: it was not accepted before.
    await clearPending(groupId, pending.commit);
  }

  /**
   * Makes one commit of a group: it takes key packages, stores `pending` and sends the frame outside of the turn of the group.
   *
   * `attempts` is the number of further commits that a `conflict` may cost: the first `conflict` beyond it ends the call.
   */
  async function commitGroup(
    groupId: string,
    add: string[],
    remove: string[],
    replace: Replacement[],
    attempts: number,
    readChat: () => Promise<Outcome<ChatState | null>>,
    only: string[] | null,
  ): Promise<Outcome<GroupState>> {
    let held: Held[] | null = null;
    let conflicts = 0;
    for (;;) {
      if (closed) return unknown(MESSAGES.closed);
      const found = await groups.read(groupId);
      if (!found.ok) return found;
      const entry = found.value;
      const state = entry?.state ?? null;
      if (entry === null || state === null) return failure("group", MESSAGES.group);
      const pending = entry.pending;

      if (pending !== null) {
        // A commit whose answer is not known is sent again as it is, and no new commit is planned.
        const answer = await sendFrame(frameOf(groupId, pending));
        if (!answer.ok) return answer;
        const type = textOf(answer.value, "type");
        const code = textOf(answer.value, "code");
        if (type === "commit_result" && code === null) {
          // The gateway accepted this frame: the own event takes the state.
          const verdict = await waitForPending(groupId, pending);
          if (closed) return unknown(MESSAGES.closed);
          return verdict === null ? unknown(MESSAGES.commit_accepted) : stateOf(groupId);
        }
        if (code === "conflict") {
          // The frame is in doubt until the event of that epoch comes: the own event, or the commit of another member.
          const verdict = await waitForPending(groupId, pending);
          if (closed) return unknown(MESSAGES.closed);
          if (verdict === "own") return stateOf(groupId);
          if (verdict === null) {
            const marked = await markStalled(groupId);
            if (!marked.ok) return marked;
            return unknown(MESSAGES.commit_conflict);
          }
          conflicts += 1;
          if (conflicts > attempts) return failure("conflict", MESSAGES.conflict);
          continue;
        }
        if (type !== "commit_result" && type !== "error") return unknown(MESSAGES.answer);
        // The gateway refused this very frame: it was not accepted before.
        const cleared = await clearPending(groupId, pending.commit);
        if (!cleared.ok) return cleared;
        return failure(frameReason(code), MESSAGES.commit_refused);
      }

      if (held === null) {
        const taken = await takeFor(state, add, only);
        if (!taken.ok) return taken;
        held = taken.value;
      }
      const planned = await update(groupId, (current) => plan(current, held ?? [], remove, add.length > 0 || replace.length > 0, replace, readChat));
      if (!planned.ok) return planned;
      const next = planned.value;
      if (next.kind === "none") return success(next.state);
      if (next.kind === "refused") return next.failure;
      const made = next.pending;

      const answer = await sendFrame(frameOf(groupId, made));
      if (!answer.ok) return answer;
      const type = textOf(answer.value, "type");
      const code = textOf(answer.value, "code");
      if (type === "commit_result" && code === null) {
        // The gateway accepted the commit: the own event takes the state, after the messages of the epoch before it.
        const verdict = await waitForPending(groupId, made);
        if (closed) return unknown(MESSAGES.closed);
        return verdict === null ? unknown(MESSAGES.commit_accepted) : stateOf(groupId);
      }
      if (code !== "conflict") {
        if (type !== "commit_result" && type !== "error") return unknown(MESSAGES.answer);
        const cleared = await clearPending(groupId, made.commit);
        if (!cleared.ok) return cleared;
        return failure(frameReason(code), MESSAGES.commit_refused);
      }

      // The gateway refused the commit: it is not in doubt any more, and a newer commit moves the group on.
      const cleared = await clearPending(groupId, made.commit);
      if (!cleared.ok) return cleared;
      conflicts += 1;
      if (conflicts > attempts) return failure("conflict", MESSAGES.conflict);
      const ready = await waitFor(groupId, () => newer(groupId, made.epoch), CONFLICT_WAIT_SECONDS);
      if (!ready) {
        const marked = await markStalled(groupId);
        if (!marked.ok) return marked;
      }
    }
  }

  /** Whether the state of a group moved beyond an epoch. */
  async function newer(groupId: string, epoch: number): Promise<boolean> {
    const found = await groups.read(groupId);
    if (!found.ok) return false;
    const state = found.value?.state ?? null;
    return state !== null && state.epoch > epoch;
  }

  /** Runs a call of `commit` or `probe` for a group after the calls that were started before it for that group. */
  function inCommitTurn<T>(groupId: string, operation: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
    const previous = commitTurns.get(groupId) ?? Promise.resolve();
    const result = previous.then(operation).catch(() => unknown(MESSAGES.commit_fault));
    const tail = result.then(settled, settled);
    commitTurns.set(groupId, tail);
    void tail.then(() => {
      // A later call has its own entry, which stays until that call is done.
      if (commitTurns.get(groupId) === tail) commitTurns.delete(groupId);
    });
    return result;
  }

  /** Sends each message in the state `sending` again, with the bytes and the key that are stored for it. */
  async function resume(): Promise<void> {
    if (closed) return;
    try {
      const ids = await groups.list();
      if (!ids.ok) return;
      const messages = new Map<string, { groupId: string; message: OutgoingMessage }>();
      const commits: Promise<unknown>[] = [];
      for (const id of ids.value) {
        if (closed) return;
        const found = await groups.read(id);
        if (!found.ok || found.value === null) continue;
        for (const message of found.value.outgoing) messages.set(message.messageId, { groupId: id, message });
        // A commit whose answer is not known is sent again as it is, unless a call of `commit` for the group is running and sends it.
        if (found.value.pending !== null && !commitTurns.has(id)) commits.push(resendPending(id, found.value.pending));
      }
      const names = await store.list(outgoingKey(""));
      if (!names.ok) return;
      const now = clock.now();
      const attempts: Promise<unknown>[] = [];
      const known = new Set<string>();
      for (const name of names.value) {
        if (closed) return;
        const messageId = name.slice(outgoingKey("").length);
        const stored = await store.read(name);
        if (!stored.ok) continue;
        const record = parseRecord(stored.value);
        if (record === null) continue;
        const held = messages.get(messageId);
        if (held === undefined) {
          // A record of a message that is in no group: the inbox took the own event of a message that the gateway accepted.
          if (record.state === SENDING) attempts.push(accept(groupIdOf(messageId), messageId));
          else await store.remove(name);
          continue;
        }
        if (record.key !== held.message.key) continue;
        known.add(messageId);
        if (record.state === SENT) continue;
        if (record.nextAt > now) {
          retries.set(messageId, { groupId: held.groupId, at: record.nextAt });
          startTimer();
          continue;
        }
        attempts.push(startDelivery(held.groupId, messageId));
      }
      // A message whose record was not written yet, between the two writes of a new message, is `sending` as well.
      for (const [messageId, held] of messages) {
        if (closed) return;
        if (!known.has(messageId)) attempts.push(startDelivery(held.groupId, messageId));
      }
      await Promise.all([...attempts, ...commits]);
    } catch {
      // A resume that fails leaves every message as it is.
    }
  }

  const outbox: Outbox = {
    onAccepted(handler: (messageId: string, at: number) => void): void {
      handlers.push(handler);
    },

    onFailed(handler: (messageId: string) => void): void {
      failedHandlers.push(handler);
    },

    send(groupId: string, content: Content): Promise<Outcome<string>> {
      return call(async () => {
        const prepared = await update(groupId, (entry) => prepare(groupId, entry, content));
        if (!prepared.ok) return prepared;
        const { messageId, key } = prepared.value;
        if (closed) return unknown(MESSAGES.closed);
        // The record follows the entry: a record of a message that is in no group is a message that the gateway sent back.
        const recorded = await store.write(outgoingKey(messageId), JSON.stringify({ key, state: SENDING, nextAt: 0 }));
        if (!recorded.ok) return recorded;
        return startDelivery(groupId, messageId);
      }, MESSAGES.fault);
    },

    commit(
      groupId: string,
      add: string[],
      remove: string[],
      replace: Replacement[] = [],
      readChat: () => Promise<Outcome<ChatState | null>> = () => Promise.resolve(success(null)),
      only: string[] | null = null,
    ): Promise<Outcome<GroupState>> {
      return call(() => inCommitTurn(groupId, () => commitGroup(groupId, add, remove, replace, MAX_ATTEMPTS, readChat, only)), MESSAGES.commit_fault);
    },

    probe(groupId: string): Promise<Outcome<GroupState>> {
      return call(
        () => inCommitTurn(groupId, () => commitGroup(groupId, [], [], [], 0, () => Promise.resolve(success(null)), null)),
        MESSAGES.commit_fault,
      );
    },

    async fail(groupId: string): Promise<void> {
      if (closed) return;
      const found = await groups.read(groupId);
      if (!found.ok || found.value === null) return;
      // A delivery that is under way ends with the answer of the gateway, which refuses the message of an account that is no member.
      for (const message of [...found.value.outgoing]) await fail(groupId, message.messageId);
    },

    resume(): Promise<void> {
      if (closed) return Promise.resolve();
      return Promise.race([resume(), ended]).then(() => undefined);
    },

    close(): void {
      if (closed) return;
      closed = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      for (const waiter of [...waiters]) finish(waiter, false);
      retries.clear();
      stopListening();
      ending.abort();
      settle(unknown(MESSAGES.closed));
    },
  };

  connection.onOpen(async () => {
    await Promise.all([resume(), refill()]);
  });
  return outbox;
}

/** The recipient and the channel of a message of a group, or `null` when the group has no recipient for this device. A chat has no recipient. */
function targetOf(entry: GroupEntry, account: string): { channel: string; recipient: string | null } | null {
  if (entry.kind === "device") return { channel: "device", recipient: account };
  if (entry.kind === CHAT) return { channel: CHAT, recipient: null };
  if (entry.kind !== "conversation" && entry.kind !== "service") return null;
  // The accounts that the group was made for: they stay when a commit removed a member.
  const others = entry.accounts.filter((name) => name !== account);
  const recipient = others[0];
  return others.length === 1 && recipient !== undefined ? { channel: entry.kind, recipient } : null;
}

/**
 * The leaves that a commit removes: the leaves of `remove`, and the leaves of `replace` whose account gets a device in the commit.
 *
 * A leaf of `replace` that is no leaf of its account is left out, like a leaf whose account gets no device.
 */
function removalsOf(state: GroupState, remaining: Held[], remove: string[], replace: Replacement[]): string[] {
  const leaves = [...remove];
  for (const item of replace) {
    const index = state.leaves.indexOf(item.leaf);
    if (index === -1 || state.accounts[index] !== item.account) continue;
    if (!remaining.some((held) => held.account === item.account) || leaves.includes(item.leaf)) continue;
    leaves.push(item.leaf);
  }
  return leaves;
}

/** The account of a leaf in a state, or `null` if the state holds no such leaf. */
function ownerOf(state: GroupState, leaf: string): string | null {
  const index = state.leaves.indexOf(leaf);
  return index === -1 ? null : (state.accounts[index] ?? null);
}

/**
 * The proposals of a commit: one add for each taken key package, then one remove for each leaf.
 *
 * With `owner`, each remove proposal names the account of its leaf.
 */
function proposalsOf(held: Held[], welcome: string | null, remove: string[], owner: ((leaf: string) => string | null) | null): object[] {
  const proposals: object[] = held.map((item) => {
    const proposal: Record<string, unknown> = { kind: "add", leaf: item.deviceId, key_package: item.id, account: item.account };
    if (welcome !== null) proposal.welcome = welcome;
    return proposal;
  });
  for (const leaf of remove) {
    const account = owner === null ? null : owner(leaf);
    proposals.push(account === null ? { kind: "remove", leaf, key_package: null } : { kind: "remove", leaf, key_package: null, account });
  }
  return proposals;
}

/** The group of a message, which is the first part of its identifier. */
function groupIdOf(messageId: string): string {
  const slash = messageId.indexOf("/");
  return slash === -1 ? messageId : messageId.slice(0, slash);
}

/** The own field of a frame that is a text, or `null`. */
function textOf(frame: object, name: string): string | null {
  if (!Object.hasOwn(frame, name)) return null;
  const value: unknown = (frame as Record<string, unknown>)[name];
  return typeof value === "string" ? value : null;
}

/** Whether a value is an object that is neither `null` nor an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a value is a whole number that is not negative. */
function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}
