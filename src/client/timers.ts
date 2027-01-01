/**
 * The disappearing messages of the client library: a message whose timer ended
 * leaves no copy of its text on the device, and the application is told once
 * for each message that it deletes.
 *
 * ## The end time of a message
 *
 * A timer belongs to a message, and its end time is one stored value,
 * `timer/<messageId>`, which holds the seconds since the Unix epoch at which
 * the message goes. The end time is the first thing that is written when the
 * timer starts, and the last thing that is removed when the message goes:
 * a stop between two writes leaves either the text with its end time, or
 * neither.
 *
 * The timer of a sent message starts when the gateway accepts it. The outbox
 * calls the handlers of `onAccepted` inside the turn of the group, and writes
 * its record `sent` right after the last handler returned. The handler of this
 * module therefore starts its write before that record leaves, and
 * `openTimers` replaces `write` of the storage by a function that lets a
 * record `sent` wait until the end time of its message is stored: two writes
 * that start one after the other are encrypted at the same moment and can
 * land in the other order. A stop between the two writes leaves then the text
 * with its end time, or a message that the outbox sends again.
 * It knows the number of seconds at that moment because `openTimers` replaces
 * `send` of the outbox by a function that remembers the timer of each content
 * and then calls the `send` of the outbox. A message that was sent before the
 * application started again, or through another object, is not in that memory:
 * the handler then stores the time of the acceptance under
 * `timer-pending/<messageId>` at once, and the end of that call reads the
 * timer of the message and stores its end time. An acceptance without a stored
 * end time is no timer: the outbox sends the message again after the next
 * connection and calls the handler again.
 *
 * A record `sent` is written only when the end time of its message or the
 * mark of its acceptance is stored. When the storage refuses both writes, the
 * record `sent` is not written and the outbox gets
 * `unknown("The end time of the message could not be stored.")`: it keeps the
 * message `sending`, sends it again after the next connection, and the
 * gateway gives the same acceptance again, which calls the handler again. A
 * message that the outbox marked `sent` would never get its end time, and its
 * text would stay on the device for ever.
 *
 * A second start of the timer of one message changes nothing: the first end
 * time that is stored stays.
 *
 * ## The deletion
 *
 * `sweep` deletes each message whose end time is reached, and each message
 * whose record `timer/<messageId>` cannot be read: a record that is no end
 * time is no reason to keep a text. A deletion removes the stored message
 * `message/<messageId>` and the copies in `undelivered` and in `outgoing` of
 * the entry of the group, in one change of the group, so that the inbox
 * cannot store the message again between the two writes.
 *
 * The sweep of the start deletes the events of `undelivered` that the run
 * before it left. After the start, a sweep leaves a message whose event is in
 * `undelivered`: the inbox is giving that event to the application at this
 * moment, and it stores the message after the change of the entry. The
 * message goes at the next sweep, which the timer of the runtime starts at
 * once, when the inbox stored it under `message/<messageId>`.
 *
 * The text of a sent message is in `outgoing` from the acceptance until the
 * gateway delivers the own event, and under `message/<messageId>` after it.
 * The outbox keeps a message in `outgoing` with its encrypted text until it
 * has an answer, and it sends that text again after the next connection. A
 * deletion therefore spares the encrypted text of a message in `outgoing`: it
 * removes the text of the content of that message, and the timer of the
 * content. The message then reaches its receiver if the gateway accepts it
 * later.
 *
 * The own event of a message that was deleted in `outgoing` must not bring a
 * text back. Such a deletion writes a mark under `timer-gone/<messageId>`,
 * which holds no text. The inbox finds the copy without text in `outgoing`,
 * takes the event for a message that it knows, stores nothing, gives nothing
 * to the application and removes the mark. A mark whose message is in no
 * `outgoing` any more is removed at the next sweep: the outbox removed the
 * message, or the inbox took its event.
 *
 * The application is told before the end time is removed: a stop between the
 * two tells it again at the next sweep, and a report that was lost would tell
 * it never. The application must not call `sweep` or `set` from `deleted`.
 *
 * ## The timer of a conversation
 *
 * `set` sends a content of the kind `timer`, whose body is `{ seconds }`: a
 * whole number of 5 to 2419200, or `null` for no timer. `set` stores nothing
 * itself. The inbox stores the value in the entry of the group in the same
 * change as the number of the event, for a message of the other member and
 * for an own message: each timer takes effect once, in the order of the events
 * of the gateway, and never again after a restart. Both members end with the
 * value of the last event when they set the timer at the same moment.
 *
 * Nothing in this module puts the timer of the conversation into an ordinary
 * message: `timerOf` gives the application the timer that a text goes out
 * with, which is the timer of `GroupEntry` when no change of it is still in
 * the outgoing messages of the entry.
 *
 * ## The order of the start
 *
 * The sweep of the start must be over before the events of `undelivered` go
 * out: the inbox gives them to the application in its `onOpen` handler and at
 * its first event. `client.ts` starts the parts in this order:
 *
 * 1. the storage, the identity, the contacts, the tokens, the group engine and
 *    the group book;
 * 2. the inbox and the outbox, over a connection that is not open yet, so
 *    that their handlers are registered before the session opens;
 * 3. the timers, and then `await timers.sweep()`;
 * 4. the session: `openConnection` calls `connect` in its first tick, so the
 *    connection of step 2 keeps the handlers of `onFrame` and `onOpen` and
 *    the frames of `send` until the connection of `openConnection` exists.
 *
 * `openTimers` starts that sweep at once as well. An application that does not
 * wait deletes the ended messages at the start, but an event that arrives
 * during the sweep may reach the application before its deletion.
 *
 * ## The end
 *
 * `close` ends the timers: no timer of the runtime runs any more, nothing is
 * swept, and `set` and `started` give the failure `closed`.
 *
 * The module uses only interfaces that a browser and the Bun runtime both
 * have. It writes nothing to a log, and no failure names a value, a key or a
 * text of a message.
 */

import type { Clock } from "../clock.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import { decodeContent, type Content } from "./content.ts";
import { messageKey, onGroupChange, outgoingKey, type GroupBook, type GroupEntry } from "./groups.ts";
import type { Outbox } from "./outbox.ts";
import { inTurn, type SealedStore } from "./store.ts";

/** The disappearing messages of one client device. */
export interface Timers {
  /** Sets the timer of a conversation in seconds, or `null` for no timer, and tells the other member. */
  set(groupId: string, seconds: number | null): Promise<Outcome<void>>;
  /** Starts the timer of a message that the application shows. A second call changes nothing. */
  started(messageId: string, seconds: number): Promise<Outcome<void>>;
  /** Deletes each message whose end time is reached and gives the identifiers of the messages that it deleted. */
  sweep(): Promise<Outcome<string[]>>;
  /** Ends the timers: no timer of the runtime runs any more and nothing is swept. */
  close(): void;
}

/** The kind of the content that changes the timer of a conversation. */
const TIMER = "timer";

/** The prefix of the name under which the encrypted storage holds the end time of a message. */
const TIMER_PREFIX = "timer/";

/** The prefix of the name under which the encrypted storage holds the time of an acceptance whose timer is not stored yet. */
const PENDING_PREFIX = "timer-pending/";

/** The prefix of the name under which the encrypted storage holds the mark of a deleted message whose own event is still to come. */
const GONE_PREFIX = "timer-gone/";

/** The text of the mark of a deleted message. */
const GONE = "gone";

/** The smallest timer of a message, in seconds. */
const MIN_TIMER = 5;

/** The largest timer of a message, in seconds: four weeks. */
const MAX_TIMER = 2_419_200;

/** The milliseconds between two looks of the timer of the runtime. */
const TICK_MILLISECONDS = 100;

/** The seconds after which a sweep that failed is tried again. */
const RETRY_SECONDS = 60;

const MESSAGES = {
  message_id: "The message identifier is not valid.",
  timer: "The timer is not valid.",
  closed: "The timers are closed.",
  fault: "The timers could not be swept.",
  landing: "The end time of the message could not be stored.",
} as const;

/** The end time of a message. */
interface EndRecord {
  endsAt: number;
}

/** The time at which the gateway accepted a message whose timer is not stored yet. */
interface PendingRecord {
  at: number;
}

/** The kind and the content of a stored message. */
interface StoredMessage {
  kind: string;
  content: Content | null;
}

/**
 * What a deletion did: it left a copy without text in `outgoing`, the message
 * was in no `outgoing`, or the message waits for the next sweep because its
 * event is in `undelivered`.
 */
type Removal = "copy" | "none" | "wait";

/**
 * The name under which the encrypted storage holds the mark of a message that
 * the timers deleted before its own event came.
 *
 * The inbox sends the receipt of that event, stores nothing, gives nothing to
 * the application and removes the mark.
 */
export function goneKey(messageId: string): string {
  return `${GONE_PREFIX}${messageId}`;
}

/**
 * The timer that the body of a content of the kind `timer` names, or
 * `undefined` if it names none that is valid.
 *
 * The body is `{ seconds }`: a whole number of 5 to 2419200, or `null` for no
 * timer. The body comes from another device, so nothing of it is trusted.
 */
export function readTimerBody(body: object): number | null | undefined {
  if (!Object.hasOwn(body, "seconds")) return undefined;
  const value: unknown = (body as Record<string, unknown>).seconds;
  if (value === null) return null;
  return isTimer(value) ? value : undefined;
}

/**
 * The timer that a text of a group goes out with.
 *
 * A change of the timer is a message of the kind `timer`, and the entry of
 * the group gets the new value only with the own event of that message. The
 * newest change that is still in the outgoing messages of the entry is
 * therefore the timer of the group, and the timer of the entry is it only
 * when the entry holds no such message.
 */
export function timerOf(entry: GroupEntry | null): number | null {
  if (entry === null) return null;
  for (let index = entry.outgoing.length - 1; index >= 0; index -= 1) {
    const content = entry.outgoing[index]?.content;
    if (content === undefined || content.kind !== TIMER) continue;
    const seconds = readTimerBody(content.body);
    // A body that names no timer that is valid changes nothing, like the event of that message.
    if (seconds !== undefined) return seconds;
  }
  return entry.timer;
}

/**
 * Opens the timers of a device.
 *
 * Every method reads the storage at each call, so a restart of the application
 * keeps the end times. The function replaces `send` of the `outbox` by a
 * function that remembers the timer of each content and then sends it, and
 * `write` of the `store` by a function that lets a record `sent` of the outbox
 * wait for the end time of its message.
 */
export function openTimers(
  outbox: Outbox,
  groups: GroupBook,
  store: SealedStore,
  clock: Clock,
  deleted: (messageId: string) => void,
): Timers {
  /** The timer of each content that the outbox was asked to send, by its group and its identifier. */
  const known = new Map<string, number | null>();
  /** The acceptances whose end time is being stored. */
  const begun = new Set<string>();
  /** The messages whose mark is stored, as far as this run knows. */
  const gone = new Set<string>();
  /** The operation that stores the end time of each acceptance, which the record `sent` of the outbox waits for. */
  const landings = new Map<string, Promise<Outcome<void>>>();
  /** Whether the next sweep is the sweep of the start. */
  let atStart = true;
  /** The sweeps and the looks at the marks, one after the other. */
  let chain: Promise<unknown> = Promise.resolve();
  /** The next stored end time, or `null` when no message has one. */
  let nextAt: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  /** Runs an operation after the operations that were started before it. */
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = chain.then(operation);
    chain = result.then(settled, settled);
    return result;
  }

  // The timer of the runtime runs only while a message has an end time, and it reads the time of the clock alone.
  function startTimer(): void {
    if (closed) return;
    timer ??= setInterval(tick, TICK_MILLISECONDS);
  }

  function stopTimer(): void {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  function tick(): void {
    if (closed || nextAt === null || clock.now() < nextAt) return;
    nextAt = null;
    void sweep().catch(() => undefined);
  }

  /** Reads the stored end times again and sets the next one. */
  async function rearm(): Promise<void> {
    if (closed) {
      stopTimer();
      return;
    }
    let earliest: number | null = null;
    const names = await store.list(TIMER_PREFIX);
    if (names.ok) {
      for (const name of names.value) {
        const stored = await store.read(name);
        if (!stored.ok) continue;
        const record = parseEnd(stored.value);
        if (record === null) continue;
        earliest = earliest === null ? record.endsAt : Math.min(earliest, record.endsAt);
      }
      nextAt = earliest;
      if (earliest === null) stopTimer();
      else startTimer();
      return;
    }
    nextAt = clock.now() + RETRY_SECONDS;
    startTimer();
  }

  /** Sets the next end time after a write of an end time. */
  function arm(): void {
    if (closed) return;
    void enqueue(rearm).catch(() => undefined);
  }

  /**
   * Removes the marks of the messages that are in no `outgoing` any more: the
   * outbox removed such a message, or the inbox took its event.
   */
  async function reconcile(): Promise<void> {
    const names = await store.list(GONE_PREFIX);
    if (!names.ok) return;
    const entries = new Map<string, GroupEntry | null>();
    for (const name of names.value) {
      const messageId = name.slice(GONE_PREFIX.length);
      const groupId = groupOf(messageId);
      let entry: GroupEntry | null = null;
      if (groupId !== null) {
        if (!entries.has(groupId)) {
          const found = await groups.read(groupId);
          // A group that cannot be read tells nothing: the mark stays until the next look.
          if (!found.ok) {
            gone.add(messageId);
            continue;
          }
          entries.set(groupId, found.value);
        }
        entry = entries.get(groupId) ?? null;
      }
      if (entry !== null && entry.outgoing.some((item) => item.messageId === messageId)) {
        gone.add(messageId);
        continue;
      }
      gone.delete(messageId);
      await store.remove(name);
    }
  }

  /** Reads the timer of a message from its copies and stores its end time, for an acceptance that was marked. */
  function complete(messageId: string, at: number): Promise<Outcome<void>> {
    // The turn of the storage makes the read and the write one step with the calls of `started`: one message gets one end time.
    return inTurn(store, async () => {
      const groupId = groupOf(messageId);
      const stored = await store.read(timerKey(messageId));
      if (!stored.ok) return stored;
      if (stored.value === null) {
        const marked = await store.read(goneKey(messageId));
        if (!marked.ok) return marked;
        // A message that the timers deleted starts no timer again.
        if (marked.value === null) {
          const found = groupId === null ? success<GroupEntry | null>(null) : await groups.read(groupId);
          if (!found.ok) return found;
          const entry = found.value;
          const outgoing = entry?.outgoing.find((item) => item.messageId === messageId);
          const event = entry?.undelivered.find((item) => item.messageId === messageId);
          let content: Content | null = outgoing?.content ?? event?.content ?? null;
          if (content === null) {
            const message = await store.read(messageKey(messageId));
            if (!message.ok) return message;
            content = message.value === null ? null : readStored(message.value)?.content ?? null;
          }
          const seconds = content?.timer ?? null;
          if (seconds !== null && isTimer(seconds)) {
            const written = await store.write(timerKey(messageId), JSON.stringify({ endsAt: at + seconds }));
            if (!written.ok) return written;
          }
        }
      }
      const cleared = await store.remove(pendingKey(messageId));
      return cleared.ok ? success(undefined) : cleared;
    });
  }

  /**
   * Stores the time of an acceptance whose timer is not known, and then the end time of the message.
   *
   * The result is the result of the mark: the record `sent` of the outbox waits for it.
   */
  function mark(messageId: string, at: number): Promise<Outcome<void>> {
    // The write starts here, before the outbox writes its record `sent`, which waits for it.
    return store.write(pendingKey(messageId), JSON.stringify({ at })).then(
      (written) => {
        begun.delete(messageId);
        if (!written.ok) return written;
        void complete(messageId, at).then(
          (completed) => {
            if (completed.ok) arm();
          },
          () => undefined,
        );
        return written;
      },
      () => {
        begun.delete(messageId);
        return unknown(MESSAGES.landing);
      },
    );
  }

  /**
   * Stores the end time of a message that the gateway accepted.
   *
   * The result is the result of the write of the end time, or of the mark that takes its place: the record `sent` of the outbox waits for it.
   */
  function start(messageId: string, at: number, seconds: number): Promise<Outcome<void>> {
    // The write starts here, before the outbox writes its record `sent`, which waits for it.
    return store.write(timerKey(messageId), JSON.stringify({ endsAt: at + seconds })).then(
      async (written) => {
        begun.delete(messageId);
        if (written.ok) {
          arm();
          return written;
        }
        // The end time is not stored: the time of the acceptance is, and the next sweep stores the end time.
        return store.write(pendingKey(messageId), JSON.stringify({ at }));
      },
      () => {
        begun.delete(messageId);
        return unknown(MESSAGES.landing);
      },
    );
  }

  /** Stores the end time of each marked acceptance. */
  async function completePending(): Promise<Outcome<void>> {
    const names = await store.list(PENDING_PREFIX);
    if (!names.ok) return names;
    for (const name of names.value) {
      const stored = await store.read(name);
      if (!stored.ok) return stored;
      if (stored.value === null) continue;
      const record = parsePending(stored.value);
      if (record === null) {
        // A mark that cannot be read is no mark.
        const removed = await store.remove(name);
        if (!removed.ok) return removed;
        continue;
      }
      const completed = await complete(name.slice(PENDING_PREFIX.length), record.at);
      if (!completed.ok) return completed;
    }
    return success(undefined);
  }

  /** Deletes every copy of the text of a message whose end time is reached. */
  async function remove(messageId: string): Promise<Outcome<Removal>> {
    if (closed) return unknown(MESSAGES.closed);
    const groupId = groupOf(messageId);
    const changed: Outcome<Removal> =
      groupId === null
        ? success("none")
        : await groups.update(groupId, async (entry): Promise<Outcome<{ entry: GroupEntry | null; result: Removal }>> => {
            if (closed) return success({ entry, result: "wait" });
            if (entry === null) {
              const removed = await store.remove(messageKey(messageId));
              return removed.ok ? success({ entry, result: "none" }) : removed;
            }
            const copy = entry.outgoing.find((item) => item.messageId === messageId);
            // After the start, an event in `undelivered` is one that the inbox is giving to the application at this moment.
            if (copy === undefined && !atStart && entry.undelivered.some((item) => item.messageId === messageId)) {
              return success({ entry, result: "wait" });
            }
            if (copy !== undefined) {
              // The own event of the message is still to come: it must not bring a text back.
              const marked = await store.write(goneKey(messageId), GONE);
              if (!marked.ok) return marked;
            }
            const removed = await store.remove(messageKey(messageId));
            if (!removed.ok) return removed;
            const undelivered = entry.undelivered.filter((item) => item.messageId !== messageId);
            const outgoing =
              copy === undefined ? entry.outgoing : entry.outgoing.map((item) => (item === copy ? { ...item, content: withoutText(item.content) } : item));
            return success({ entry: { ...entry, undelivered, outgoing }, result: copy === undefined ? "none" : "copy" });
          });
    if (!changed.ok) return changed;
    if (changed.value === "wait") return changed;
    if (closed) return unknown(MESSAGES.closed);

    if (changed.value === "copy") {
      gone.add(messageId);
      // The message that is left in `outgoing` starts no timer again.
      const key = cacheKey(messageId);
      if (key !== null && known.has(key)) known.set(key, null);
    }
    try {
      deleted(messageId);
    } catch {
      // An application that fails changes nothing.
    }
    // The end time goes last: a stop before this write deletes the copies again at the next sweep.
    const end = await store.remove(timerKey(messageId));
    return end.ok ? success(changed.value) : end;
  }

  /** Deletes each message whose end time is reached or whose record is no end time. */
  async function sweepOnce(): Promise<Outcome<string[]>> {
    let first: Failure | Unknown | null = null;
    const completed = await completePending();
    if (!completed.ok) first = completed;

    const names = await store.list(TIMER_PREFIX);
    if (!names.ok) return names;
    const now = clock.now();
    const identifiers: string[] = [];
    for (const name of names.value) {
      if (closed) break;
      const messageId = name.slice(TIMER_PREFIX.length);
      const stored = await store.read(name);
      if (stored.ok) {
        if (stored.value === null) continue;
        const record = parseEnd(stored.value);
        if (record !== null && record.endsAt > now) continue;
      } else if (stored.kind === "unknown") {
        // The storage cannot tell whether the record is there: nothing is deleted on a guess.
        first ??= stored;
        continue;
      }
      // A record that cannot be read is no end time: the message goes with it.
      const removed = await remove(messageId);
      if (!removed.ok) {
        if (closed) break;
        first ??= removed;
        continue;
      }
      if (removed.value !== "wait") identifiers.push(messageId);
    }
    return first ?? success(identifiers);
  }

  /** Sweeps, removes the marks that are left, and sets the next end time. */
  async function runSweep(): Promise<Outcome<string[]>> {
    const outcome = await sweepOnce();
    atStart = false;
    await reconcile();
    if (outcome.ok) {
      await rearm();
      return outcome;
    }
    if (closed) return success([]);
    nextAt = clock.now() + RETRY_SECONDS;
    startTimer();
    return outcome;
  }

  /** Looks at the marks after a change of an entry: a mark of a message that is gone goes at once. */
  onGroupChange(groups, () => {
    if (closed || gone.size === 0) return;
    void enqueue(reconcile).catch(() => undefined);
  });

  // Two writes that start one after the other are encrypted at the same moment and can land in the other order: a record `sent` waits for the end time of its message, and it is not written at all when that end time could not be stored.
  const write = store.write.bind(store);
  store.write = (key: string, value: string): Promise<Outcome<void>> => {
    const messageId = key.startsWith(outgoingKey("")) ? sentMessage(key, value) : null;
    const landing = messageId === null ? undefined : landings.get(messageId);
    if (landing === undefined) return write(key, value);
    return landing.then((landed) => (landed.ok ? write(key, value) : unknown(MESSAGES.landing)));
  };

  const send = outbox.send.bind(outbox);
  outbox.send = (groupId: string, content: Content): Promise<Outcome<string>> => {
    const key = `${groupId}/${content.id}`;
    known.set(key, content.timer);
    const sent = send(groupId, content);
    void sent.then(
      (outcome) => {
        // A message that the outbox refused will never be accepted.
        if (outcome.kind === "failure") known.delete(key);
      },
      () => undefined,
    );
    return sent;
  };

  outbox.onAccepted((messageId: string, at: number) => {
    if (closed || begun.has(messageId)) return;
    begun.add(messageId);
    const key = cacheKey(messageId);
    const seconds = key === null ? undefined : known.get(key);
    if (key !== null) known.delete(key);
    if (seconds !== undefined && (seconds === null || !isTimer(seconds))) {
      // The content of the message has no timer.
      begun.delete(messageId);
      return;
    }
    const landing = (seconds === undefined ? mark(messageId, at) : start(messageId, at, seconds)).then((landed) => {
      if (landings.get(messageId) === landing) landings.delete(messageId);
      return landed;
    });
    landings.set(messageId, landing);
  });

  function sweep(): Promise<Outcome<string[]>> {
    if (closed) return Promise.resolve(success([]));
    return enqueue(runSweep).catch(() => unknown(MESSAGES.fault));
  }

  const timers: Timers = {
    async set(groupId: string, seconds: number | null): Promise<Outcome<void>> {
      if (closed) return failure("closed", MESSAGES.closed);
      if (seconds !== null && !isTimer(seconds)) return failure("timer", MESSAGES.timer);
      const content: Content = {
        version: 1,
        kind: TIMER,
        id: crypto.randomUUID(),
        timer: seconds,
        sentAt: clock.now(),
        body: { seconds },
      };
      // The entry of the group gets the new timer with the own event of this message.
      const sent = await outbox.send(groupId, content);
      return sent.ok ? success(undefined) : sent;
    },

    async started(messageId: string, seconds: number): Promise<Outcome<void>> {
      if (closed) return failure("closed", MESSAGES.closed);
      if (messageId === "") return failure("message_id", MESSAGES.message_id);
      if (!isTimer(seconds)) return failure("timer", MESSAGES.timer);
      // The turn of the storage makes the read and the write one step: two calls at one moment store one end time.
      const written = await inTurn(store, async () => {
        const stored = await store.read(timerKey(messageId));
        if (!stored.ok) return stored;
        if (stored.value !== null) return success(undefined);
        return store.write(timerKey(messageId), JSON.stringify({ endsAt: clock.now() + seconds }));
      });
      if (!written.ok) return written;
      arm();
      return success(undefined);
    },

    sweep,

    close(): void {
      closed = true;
      stopTimer();
      known.clear();
      gone.clear();
    },
  };

  // The messages whose timer ended while the application was stopped go before the first event.
  void sweep().catch(() => undefined);
  return timers;
}

/** The name under which the encrypted storage holds the end time of a message. */
function timerKey(messageId: string): string {
  return `${TIMER_PREFIX}${messageId}`;
}

/** The name under which the encrypted storage holds the time of an acceptance whose timer is not stored yet. */
function pendingKey(messageId: string): string {
  return `${PENDING_PREFIX}${messageId}`;
}

/** The group of a message, which is the first part of its identifier, or `null` when the identifier names no group. */
function groupOf(messageId: string): string | null {
  const slash = messageId.indexOf("/");
  return slash > 0 ? messageId.slice(0, slash) : null;
}

/** The group and the identifier of the content of a message, which `known` holds, or `null` for an identifier of another form. */
function cacheKey(messageId: string): string | null {
  const first = messageId.indexOf("/");
  const last = messageId.lastIndexOf("/");
  if (first <= 0 || last <= first + 1) return null;
  return `${messageId.slice(0, first)}/${messageId.slice(last + 1)}`;
}

/** The identifier of the message whose record `sent` a key and a value hold, or `null` for another value. */
function sentMessage(key: string, value: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return isRecord(parsed) && parsed.state === "sent" ? key.slice(outgoingKey("").length) : null;
}

/** The content of a message that stays in `outgoing` for its encrypted text: without its text and without a timer. */
function withoutText(content: Content): Content {
  if (content.kind !== "text") return { ...content, timer: null };
  return { ...content, timer: null, body: { text: "" } };
}

/** The end time that a stored text holds, or `null` if it holds none that is valid. */
function parseEnd(text: string | null): EndRecord | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !isWhole(value.endsAt)) return null;
  return { endsAt: value.endsAt };
}

/** The time of an acceptance that a stored text holds, or `null` if it holds none that is valid. */
function parsePending(text: string): PendingRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !isWhole(value.at)) return null;
  return { at: value.at };
}

/** The kind and the content of a stored message, or `null` if the text is no stored message. */
function readStored(text: string): StoredMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  if (value.content === null || value.content === undefined) return { kind: value.kind, content: null };
  let encoded: string;
  try {
    encoded = JSON.stringify(value.content);
  } catch {
    return null;
  }
  const content = decodeContent(encoded);
  return content.ok ? { kind: value.kind, content: content.value } : null;
}

/** Whether a value is a timer: a whole number of 5 to 2419200 seconds. */
function isTimer(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_TIMER && value <= MAX_TIMER;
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
