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
 * module therefore starts its write before that record leaves, so that a stop
 * between the two writes never leaves an accepted message without an end time.
 * It knows the number of seconds at that moment because `openTimers` replaces
 * `send` of the outbox by a function that remembers the timer of each content
 * and then calls the `send` of the outbox. A message that was sent before the
 * application started again, or through another object, is not in that memory:
 * the handler then stores the time of the acceptance under
 * `timer-pending/<messageId>` at once, and the next sweep or the end of that
 * call reads the timer of the message and stores its end time. An acceptance
 * without a stored end time is no timer: the outbox sends the message again
 * after the next connection and calls the handler again.
 *
 * A second start of the timer of one message changes nothing: the first end
 * time that is stored stays.
 *
 * ## The deletion
 *
 * `sweep` deletes each message whose end time is reached. A deletion removes
 * the stored message `message/<messageId>` and the copies in `undelivered` and
 * in `outgoing` of the entry of the group, and it removes the record of the
 * outbox `outgoing/<messageId>`. The stored message and the copies of the
 * entry go in one change of the group, so that the inbox cannot store the
 * message again between the two writes.
 *
 * The outbox keeps a message in `outgoing` with its encrypted text until the
 * gateway answers, and it sends that text again after the next connection. A
 * deletion therefore spares the encrypted text of a message in `outgoing`
 * whose record is missing or is `sending`: it removes the text of the content
 * of that message, and the timer of the content, and nothing else. The message
 * then reaches its receiver if the gateway accepts it later, and its own event
 * gives the application the empty text that is left.
 *
 * The application is told before the end time is removed: a stop between the
 * two tells it again at the next sweep, and a report that was lost would tell
 * it never. The application must not call `sweep` or `set` from `deleted`.
 *
 * ## The timer of a conversation
 *
 * `set` sends a content of the kind `timer`, whose body is `{ seconds }`, and
 * stores the value in the entry of the group. It stores the value when the
 * outbox took the message, also when the answer of the gateway is not known
 * yet, and it stores nothing when the outbox refused the message.
 *
 * A received content of the kind `timer` stores its value in the entry of its
 * group as well. The inbox gives the event to the application with its sender;
 * this module finds the event in `undelivered` after each change of the entry,
 * and it reads the stored messages that it has not read yet at each sweep. A
 * body that names no valid timer changes nothing.
 *
 * ## The start and the next end time
 *
 * `openTimers` starts a sweep at once, and a sweep runs at each stored end
 * time, which a timer of the runtime checks against the clock. A caller that
 * wants the sweep of a start to be over before the first event of the session
 * waits for `sweep` before it opens the connection: an event that arrives
 * while that sweep runs may reach the application before the deletion.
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
}

/** The kind of the content that changes the timer of a conversation. */
const TIMER = "timer";

/** The prefix of the name under which the encrypted storage holds the end time of a message. */
const TIMER_PREFIX = "timer/";

/** The prefix of the name under which the encrypted storage holds the time of an acceptance whose timer is not stored yet. */
const PENDING_PREFIX = "timer-pending/";

/** The smallest timer of a message, in seconds. */
const MIN_TIMER = 5;

/** The largest timer of a message, in seconds: four weeks. */
const MAX_TIMER = 2_419_200;

/** The state of the record of a message that the gateway accepted. */
const SENT = "sent";

/** The milliseconds between two looks of the timer of the runtime. */
const TICK_MILLISECONDS = 100;

/** The seconds after which a sweep that failed is tried again. */
const RETRY_SECONDS = 60;

const MESSAGES = {
  message_id: "The message identifier is not valid.",
  timer: "The timer is not valid.",
  timer_record: "The stored timer is not valid.",
  fault: "The timers could not be swept.",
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
 * Opens the timers of a device.
 *
 * Every method reads the storage at each call, so a restart of the application
 * keeps the end times. The function replaces `send` of the `outbox` by a
 * function that remembers the timer of each content and then sends it.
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
  /** The stored messages whose content was read. */
  const seen = new Set<string>();
  /** The number of the last event of each group that was looked at. */
  const lastNumber = new Map<string, number>();
  /** The sweeps and the looks at the groups, one after the other. */
  let chain: Promise<unknown> = Promise.resolve();
  /** The next stored end time, or `null` when no message has one. */
  let nextAt: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  /** Runs an operation after the operations that were started before it. */
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = chain.then(operation);
    chain = result.then(settled, settled);
    return result;
  }

  // The timer of the runtime runs only while a message has an end time, and it reads the time of the clock alone.
  function startTimer(): void {
    timer ??= setInterval(tick, TICK_MILLISECONDS);
  }

  function stopTimer(): void {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  function tick(): void {
    if (nextAt === null || clock.now() < nextAt) return;
    nextAt = null;
    void sweep().catch(() => undefined);
  }

  /** Reads the stored end times again and sets the next one. */
  async function rearm(): Promise<void> {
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
    void enqueue(rearm).catch(() => undefined);
  }

  /** Stores the new timer of a conversation in the entry of its group. */
  function apply(groupId: string, content: Content): Promise<Outcome<void>> {
    const seconds = readSeconds(content.body);
    // A body that names no valid timer changes nothing.
    if (seconds === undefined) return Promise.resolve(success(undefined));
    return groups.update(groupId, (entry) =>
      Promise.resolve(
        success({
          entry: entry === null || entry.timer === seconds ? entry : { ...entry, timer: seconds },
          result: undefined,
        }),
      ),
    );
  }

  /** Reads the stored messages of a group that were not read yet, and applies the timers that they name, the oldest first. */
  async function scan(groupId: string): Promise<Outcome<void>> {
    const prefix = messageKey(`${groupId}/`);
    const names = await store.list(prefix);
    if (!names.ok) return names;
    const found: { sentAt: number; content: Content }[] = [];
    let first: Failure | Unknown | null = null;
    for (const name of names.value) {
      const messageId = name.slice(prefix.length);
      if (seen.has(messageId)) continue;
      seen.add(messageId);
      const stored = await store.read(name);
      if (!stored.ok) {
        first ??= stored;
        continue;
      }
      if (stored.value === null) continue;
      const message = readStored(stored.value);
      if (message === null || message.kind !== TIMER || message.content === null) continue;
      found.push({ sentAt: message.content.sentAt, content: message.content });
    }
    found.sort((one, two) => one.sentAt - two.sentAt);
    for (const item of found) {
      const applied = await apply(groupId, item.content);
      if (!applied.ok) first ??= applied;
    }
    return first ?? success(undefined);
  }

  /**
   * Looks at a group after a change of its entry, or at a sweep.
   *
   * The events that the inbox stored since the last look are in `undelivered`.
   * An event that is not there any more was given to the application already:
   * its stored message is read when no event is waiting for its delivery, and
   * at each sweep.
   */
  async function inspect(groupId: string, whole: boolean): Promise<Outcome<void>> {
    const found = await groups.read(groupId);
    if (!found.ok) return found;
    const entry = found.value;
    if (entry === null) return success(undefined);
    const advanced = lastNumber.get(groupId) !== entry.number;
    lastNumber.set(groupId, entry.number);

    let first: Failure | Unknown | null = null;
    if (advanced) {
      for (const event of entry.undelivered) {
        if (event.messageId !== null) seen.add(event.messageId);
        if (event.kind !== TIMER || event.content === null) continue;
        const applied = await apply(groupId, event.content);
        if (!applied.ok) first ??= applied;
      }
    }
    if (whole || (advanced && entry.undelivered.length === 0)) {
      const scanned = await scan(groupId);
      if (!scanned.ok) first ??= scanned;
    }
    return first ?? success(undefined);
  }

  /**
   * Reads the timer of a message from its copies and stores its end time, for
   * an acceptance that was marked.
   *
   * The turn of the storage makes the read and the write one step with the
   * calls of `started`: one message gets one end time.
   */
  function complete(messageId: string, at: number): Promise<Outcome<void>> {
    return inTurn(store, async () => {
      const groupId = groupOf(messageId);
      const stored = await store.read(timerKey(messageId));
      if (!stored.ok) return stored;
      if (stored.value === null) {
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
      const cleared = await store.remove(pendingKey(messageId));
      return cleared.ok ? success(undefined) : cleared;
    });
  }

  /** Stores the time of an acceptance whose timer is not known, and then the end time of the message. */
  function mark(messageId: string, at: number): Promise<void> {
    // The write starts here, before the outbox writes its record `sent`.
    return store.write(pendingKey(messageId), JSON.stringify({ at })).then(
      async (written) => {
        begun.delete(messageId);
        if (!written.ok) return;
        const completed = await complete(messageId, at);
        if (completed.ok) arm();
      },
      () => {
        begun.delete(messageId);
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
  async function remove(messageId: string): Promise<Outcome<void>> {
    const groupId = groupOf(messageId);
    const changed: Outcome<boolean | null> =
      groupId === null
        ? success(null)
        : await groups.update(groupId, async (entry): Promise<Outcome<{ entry: GroupEntry | null; result: boolean | null }>> => {
            if (entry === null) {
              const removed = await store.remove(messageKey(messageId));
              return removed.ok ? success({ entry, result: null }) : removed;
            }
            const copy = entry.outgoing.find((item) => item.messageId === messageId);
            let answer: boolean | null = null;
            if (copy !== undefined) {
              const record = await store.read(outgoingKey(messageId));
              if (!record.ok) return record;
              // Only the record of the outbox that names this very message tells that the gateway answered.
              answer = isSent(record.value, copy.key);
            }
            const removed = await store.remove(messageKey(messageId));
            if (!removed.ok) return removed;
            const undelivered = entry.undelivered.filter((item) => item.messageId !== messageId);
            const outgoing =
              copy === undefined
                ? entry.outgoing
                : answer
                  ? entry.outgoing.filter((item) => item !== copy)
                  : entry.outgoing.map((item) => (item === copy ? { ...item, content: withoutText(item.content) } : item));
            return success({ entry: { ...entry, undelivered, outgoing }, result: answer });
          });
    if (!changed.ok) return changed;

    const answer = changed.value;
    if (answer === true) {
      const record = await store.remove(outgoingKey(messageId));
      if (!record.ok) return record;
    }
    if (answer === false) {
      // The message that is left in `outgoing` starts no timer again.
      const key = cacheKey(messageId);
      if (key !== null) known.delete(key);
    }
    try {
      deleted(messageId);
    } catch {
      // An application that fails changes nothing.
    }
    // The end time goes last: a stop before this write deletes the copies again at the next sweep.
    const end = await store.remove(timerKey(messageId));
    return end.ok ? success(undefined) : end;
  }

  /** Deletes each message whose end time is reached, and applies the timers that arrived. */
  async function sweepOnce(): Promise<Outcome<string[]>> {
    let first: Failure | Unknown | null = null;
    const completed = await completePending();
    if (!completed.ok) first = completed;

    const names = await store.list(TIMER_PREFIX);
    if (!names.ok) return names;
    const now = clock.now();
    const identifiers: string[] = [];
    for (const name of names.value) {
      const messageId = name.slice(TIMER_PREFIX.length);
      const stored = await store.read(name);
      if (!stored.ok) {
        first ??= stored;
        continue;
      }
      if (stored.value === null) continue;
      const record = parseEnd(stored.value);
      if (record === null) {
        first ??= failure("timer_record", MESSAGES.timer_record);
        continue;
      }
      if (record.endsAt > now) continue;
      const removed = await remove(messageId);
      if (!removed.ok) {
        first ??= removed;
        continue;
      }
      identifiers.push(messageId);
    }

    const ids = await groups.list();
    if (!ids.ok) return ids;
    for (const id of ids.value) {
      const inspected = await inspect(id, true);
      if (!inspected.ok) first ??= inspected;
    }
    return first ?? success(identifiers);
  }

  /** Sweeps, and sets the next end time: the earliest one that is left, or a later try when the sweep failed. */
  async function runSweep(): Promise<Outcome<string[]>> {
    const outcome = await sweepOnce();
    if (outcome.ok) {
      await rearm();
      return outcome;
    }
    nextAt = clock.now() + RETRY_SECONDS;
    startTimer();
    return outcome;
  }

  /** Sweeps after each change of an entry: a timer that arrived is stored at once. */
  onGroupChange(groups, (groupId: string) => {
    void enqueue(() => inspect(groupId, false)).catch(() => undefined);
  });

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
    if (begun.has(messageId)) return;
    begun.add(messageId);
    const key = cacheKey(messageId);
    const seconds = key === null ? undefined : known.get(key);
    if (key !== null) known.delete(key);
    if (seconds !== undefined && (seconds === null || !isTimer(seconds))) {
      // The content of the message has no timer.
      begun.delete(messageId);
      return;
    }
    if (seconds === undefined) {
      void mark(messageId, at).catch(() => undefined);
      return;
    }
    // The write starts here, before the outbox writes its record `sent`.
    void store.write(timerKey(messageId), JSON.stringify({ endsAt: at + seconds })).then(
      (written) => {
        begun.delete(messageId);
        if (written.ok) arm();
        else void mark(messageId, at).catch(() => undefined);
      },
      () => {
        begun.delete(messageId);
      },
    );
  });

  function sweep(): Promise<Outcome<string[]>> {
    return enqueue(runSweep).catch(() => unknown(MESSAGES.fault));
  }

  const timers: Timers = {
    async set(groupId: string, seconds: number | null): Promise<Outcome<void>> {
      if (seconds !== null && !isTimer(seconds)) return failure("timer", MESSAGES.timer);
      const content: Content = {
        version: 1,
        kind: TIMER,
        id: crypto.randomUUID(),
        timer: seconds,
        sentAt: clock.now(),
        body: { seconds },
      };
      const sent = await outbox.send(groupId, content);
      // The outbox refused the message: the conversation keeps its timer.
      if (sent.kind === "failure") return sent;
      return groups.update(groupId, (entry) =>
        Promise.resolve(success({ entry: entry === null ? null : { ...entry, timer: seconds }, result: undefined })),
      );
    },

    async started(messageId: string, seconds: number): Promise<Outcome<void>> {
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

/** Whether the record of the outbox says that the gateway accepted the message with this idempotency key. */
function isSent(text: string | null, key: string): boolean {
  if (text === null) return false;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return isRecord(value) && value.key === key && value.state === SENT;
}

/** The timer that the body of a content of the kind `timer` names, or `undefined` if it names none that is valid. */
function readSeconds(body: object): number | null | undefined {
  if (!Object.hasOwn(body, "seconds")) return undefined;
  const value: unknown = (body as Record<string, unknown>).seconds;
  if (value === null) return null;
  return isTimer(value) ? value : undefined;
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
