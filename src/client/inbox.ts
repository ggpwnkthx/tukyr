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
 * written is in `undelivered` and reaches the application at the next start,
 * before the first event, even when the gateway sends no event again. A stop
 * between the call of `emit` and the mark of its delivery gives the
 * application that event a second time at the next start: the library cannot
 * tell whether the application got it.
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
 * ## A commit
 *
 * `process` gets a rule that accepts only leaves of the accounts of the
 * group. A commit that `process` refuses is not applied: the inbox stores the
 * number of the event, sends a `commit_invalid` frame and then the receipt.
 * An `unknown` result of `process` gets no receipt.
 *
 * ## A welcome
 *
 * For a welcome the inbox calls `prepare` of the `JoinRule`, then `join`,
 * then `admit`. It writes the entry and then calls `joined`. A `prepare` that
 * gives no success gets no receipt, and an `admit` that gives `false` stores
 * no entry and gets the receipt. Without a rule the inbox joins every welcome
 * whose members the group engine accepts.
 *
 * The inbox holds no state of a group beside the entry of `GroupBook`, and it
 * keeps no event in memory. It uses only the text codec of a browser, it
 * writes nothing to a log, and no failure names a key, a token or a text of a
 * message.
 */

import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { Connection } from "./connection.ts";
import { decodeContent, type Content } from "./content.ts";
import { messageKey, type GroupBook, type GroupEntry } from "./groups.ts";
import type { Identity } from "./identity.ts";
import type { CommitRule, GroupCrypto, GroupEngine, GroupState } from "./mls.ts";
import type { SealedStore } from "./store.ts";

/** The rule that decides whether the device joins a group. */
export interface JoinRule {
  /** Runs before the join, for example to read the message requests. A result that is not a success gets no receipt. */
  prepare(): Promise<Outcome<void>>;
  /** Decides whether the device joins the group of these accounts. */
  admit(accounts: string[]): Promise<boolean>;
}

/** An event that the inbox gives to the application. */
export interface ClientEvent {
  /** The kind of the event: the kind of the content, `undecryptable` or `invalid_content`. */
  kind: string;
  /** The identifier of the group of the event. */
  groupId: string;
  /** The identifier of the message, or `null` for an event that is no message. */
  messageId: string | null;
  /** The account of the sender, or `null` when it is not known. */
  sender: string | null;
  /** The content of the message, or `null` for an event that is no message. */
  content: Content | null;
  /** The number of messages of the group that the sequence numbers skipped before this message. */
  missing: number;
}

/** The inbox of one client device. */
export interface Inbox {
  /** Processes one `event` frame of the gateway. */
  handle(frame: object): Promise<Outcome<void>>;
  /** The state of a group, or `null` when the device holds no state of the group. */
  state(groupId: string): Promise<Outcome<GroupState | null>>;
  /** Gives the inbox the rule that decides whether the device joins a group. A later rule replaces an earlier one. */
  onJoin(rule: JoinRule): void;
}

/** The type of the frames that the inbox handles. */
const EVENT_TYPE = "event";

/** The kinds of the events of a group. */
const KINDS: readonly string[] = ["message", "commit", "welcome"];

/** The largest number of characters of the identifier of a group. */
const GROUP_ID_MAX_CHARACTERS = 255;

/** The kind of an event whose message decrypted to a text that is no content. */
const INVALID_CONTENT = "invalid_content";

/** The kind of an event whose message does not decrypt. */
const UNDECRYPTABLE = "undecryptable";

const MESSAGES = {
  event: "The event frame is not valid.",
  group: "The group is not known.",
  group_id: "The group identifier of the state is not the one of the event.",
  emit: "The application could not take the event.",
  fault: "The event could not be processed.",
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
}

/** What the inbox does after it stored the entry of an event. */
type Action = { kind: "receipt" } | { kind: "message"; event: ClientEvent } | { kind: "invalid" } | { kind: "joined" };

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
 */
export function openInbox(
  connection: Connection,
  identity: Identity,
  engine: GroupEngine & GroupCrypto,
  groups: GroupBook,
  store: SealedStore,
  emit: (event: ClientEvent) => void,
): Inbox {
  let joinRule: JoinRule | null = null;
  let started = false;
  let chain: Promise<unknown> = Promise.resolve();

  /** Gives an event to the application. An application that throws gets no mark of delivery. */
  function deliver(event: ClientEvent): Outcome<void> {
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
    for (const event of entry.undelivered) {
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
  async function receipt(event: EventFrame): Promise<Outcome<void>> {
    const answer = await connection.send({ type: "receipt", group_id: event.groupId, number: event.number });
    return answer.ok ? success(undefined) : answer;
  }

  /** Processes one event whose keys are read. */
  async function process(event: EventFrame): Promise<Outcome<void>> {
    if (!started) {
      started = true;
      const flushed = await flushAll();
      if (!flushed.ok) return flushed;
    }
    if (event.kind !== "welcome") {
      // An event that was stored already comes again when its receipt did not arrive: what it left in `undelivered` goes out first.
      const found = await groups.read(event.groupId);
      if (!found.ok) return found;
      const entry = found.value;
      if (entry !== null && event.number <= entry.number) {
        const flushed = await flush(event.groupId);
        if (!flushed.ok) return flushed;
      }
    }

    const handled = await groups.update(event.groupId, (entry) => apply(event, entry));
    if (!handled.ok) return handled;
    const action = handled.value;

    if (action.kind === "message") {
      const clientEvent = action.event;
      if (clientEvent.messageId !== null) {
        const written = await store.write(messageKey(clientEvent.messageId), JSON.stringify(clientEvent));
        if (!written.ok) return written;
      }
      if (!deliver(clientEvent).ok) return unknown(MESSAGES.emit);
      const marked = await markDelivered(event.groupId, clientEvent);
      if (!marked.ok) return marked;
    }
    if (action.kind === "joined") {
      const joined = await engine.joined(event.payload ?? "");
      if (!joined.ok) return joined;
    }
    if (action.kind === "invalid") {
      const reported = await connection.send({ type: "commit_invalid", group_id: event.groupId });
      if (!reported.ok) return reported;
    }
    return receipt(event);
  }

  /** The rule of a group: only leaves of the accounts of the group enter the group or leave it. */
  function ruleOf(entry: GroupEntry): CommitRule {
    const accounts = new Set(entry.accounts);
    return (change) =>
      accounts.has(change.committer) && change.added.every((account) => accounts.has(account)) && change.removed.every((account) => accounts.has(account));
  }

  /** Processes a message event in the turn of the group. */
  async function applyMessage(event: EventFrame, entry: GroupEntry, state: GroupState): Promise<Outcome<Change>> {
    const missing = gap(entry.sequence, event.sequence);
    const own = entry.outgoing.find((item) => item.message === event.message);
    let next = state;
    let outgoing = entry.outgoing;
    let client: ClientEvent | null = null;

    if (own !== undefined) {
      // A message of this device: the outbox encrypted it and stored its content.
      outgoing = entry.outgoing.filter((item) => item !== own);
      client = { kind: own.content.kind, groupId: event.groupId, messageId: own.messageId, sender: identity.account, content: own.content, missing };
    } else {
      const processed = await engine.process(state, event.message ?? "", ruleOf(entry));
      if (!processed.ok) {
        // A storage that cannot tell whether it worked gets no receipt.
        if (processed.kind === "unknown") return processed;
        client = { kind: UNDECRYPTABLE, groupId: event.groupId, messageId: null, sender: null, content: null, missing };
      } else {
        next = processed.value.state;
        const sender = processed.value.sender;
        const decoded = processed.value.content === null ? null : decodeContent(processed.value.content);
        if (decoded !== null && decoded.ok) {
          const content = decoded.value;
          client = {
            kind: content.kind,
            groupId: event.groupId,
            messageId: `${event.groupId}/${sender}/${content.id}`,
            sender,
            content,
            missing,
          };
        } else {
          client = { kind: INVALID_CONTENT, groupId: event.groupId, messageId: null, sender, content: null, missing };
        }
      }
    }

    const messageId = client?.messageId ?? null;
    if (messageId !== null) {
      const stored = await store.read(messageKey(messageId));
      if (!stored.ok) return stored;
      if (stored.value !== null || entry.undelivered.some((item) => item.messageId === messageId)) client = null;
    }
    const undelivered = client === null ? entry.undelivered : [...entry.undelivered, client];

    const result: Action = client === null ? { kind: "receipt" } : { kind: "message", event: client };
    return changed({ ...entry, state: next, number: event.number, sequence: event.sequence ?? entry.sequence, outgoing, undelivered }, result);
  }

  /** Processes a commit event in the turn of the group. */
  async function applyCommit(event: EventFrame, entry: GroupEntry, state: GroupState): Promise<Outcome<Change>> {
    const pending = entry.pending;
    if (pending !== null && pending.commit === event.payload) {
      const next = pending.state;
      return changed({ ...entry, state: next, accounts: next.accounts, number: event.number, pending: null }, { kind: "receipt" });
    }
    // The events of a group arrive in the order of their numbers: a commit whose epoch is not larger than the epoch of the state was applied already.
    if (event.epoch <= state.epoch) {
      return changed({ ...entry, number: event.number }, { kind: "receipt" });
    }
    const processed = event.payload === null ? null : await engine.process(state, event.payload, ruleOf(entry));
    if (processed === null || !processed.ok) {
      if (processed !== null && processed.kind === "unknown") return processed;
      return changed({ ...entry, number: event.number }, { kind: "invalid" });
    }
    if (processed.value.content !== null) {
      return changed({ ...entry, number: event.number }, { kind: "invalid" });
    }
    const next = processed.value.state;
    return changed({ ...entry, state: next, accounts: next.accounts, number: event.number }, { kind: "receipt" });
  }

  /** Processes a welcome in the turn of the group. */
  async function applyWelcome(event: EventFrame, entry: GroupEntry | null): Promise<Outcome<Change>> {
    const payload = event.payload ?? "";
    if (entry !== null && event.number <= entry.number) return changed(entry, { kind: "joined" });

    const rule: JoinRule = joinRule ?? { prepare: () => Promise.resolve(success(undefined)), admit: () => Promise.resolve(true) };
    const prepared = await rule.prepare();
    if (!prepared.ok) return prepared;
    const joined = await engine.join(payload, null);
    if (!joined.ok) return joined;
    const state = joined.value;
    if (state.groupId !== event.groupId) return failure("group_id", MESSAGES.group_id);
    if (!(await rule.admit(state.accounts))) return changed(entry, { kind: "receipt" });

    const next: GroupEntry = {
      kind: kindOf(state.accounts),
      accounts: state.accounts,
      state,
      number: event.number,
      sequence: null,
      pending: null,
      outgoing: [],
      undelivered: [],
      timer: null,
    };
    return changed(next, { kind: "joined" });
  }

  /** Processes an event in the turn of the group: it gives the new entry and what the inbox does next. */
  function apply(event: EventFrame, entry: GroupEntry | null): Promise<Outcome<Change>> {
    if (event.kind === "welcome") return applyWelcome(event, entry);
    const state = entry?.state ?? null;
    if (entry === null || state === null) return Promise.resolve(failure("group", MESSAGES.group));
    if (event.number <= entry.number) return Promise.resolve(changed(entry, { kind: "receipt" }));
    return event.kind === "commit" ? applyCommit(event, entry, state) : applyMessage(event, entry, state);
  }

  const inbox: Inbox = {
    handle(frame: object): Promise<Outcome<void>> {
      const read = readEvent(frame);
      const result = chain
        .then(() => (read.ok ? process(read.value) : Promise.resolve(read)))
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
  };

  connection.onFrame(EVENT_TYPE, async (frame: object) => {
    await inbox.handle(frame);
  });
  return inbox;
}

/** The entry that the inbox stores for an event, with what it does next. */
function changed(entry: GroupEntry | null, result: Action): Outcome<Change> {
  return success({ entry, result });
}

/** The number of messages that the sequence numbers skipped before a message. */
function gap(sequence: number | null, next: number | null): number {
  if (sequence === null || next === null || next <= sequence + 1) return 0;
  return next - sequence - 1;
}

/** The kind of a group that the device joined: the gateway names no kind in the event of a welcome. */
function kindOf(accounts: string[]): string {
  if (accounts.length === 1) return "device";
  return accounts.length === 2 ? "conversation" : "chat";
}

/** Reads the keys of an `event` frame. */
function readEvent(frame: object): Outcome<EventFrame> {
  if (own(frame, "type") !== EVENT_TYPE) return refused();
  const groupId = own(frame, "group_id");
  const number = own(frame, "number");
  const kind = own(frame, "kind");
  const epoch = own(frame, "epoch");
  if (!isGroupId(groupId) || !isWhole(number) || number < 1 || typeof kind !== "string" || !KINDS.includes(kind)) return refused();
  if (!isWhole(epoch)) return refused();

  if (kind === "message") {
    const message = own(frame, "message");
    const sequence = own(frame, "sequence");
    if (typeof message !== "string" || message === "") return refused();
    if (sequence !== null && !isWhole(sequence)) return refused();
    return success({ groupId, number, kind, epoch, message, payload: null, sequence });
  }
  const payload = own(frame, "payload");
  // A commit or a welcome without a text cannot be processed: the gateway sends no receipt for it.
  if (typeof payload !== "string" || payload === "") return refused();
  return success({ groupId, number, kind, epoch, message: null, payload, sequence: null });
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

/** The failure of an event frame that is not valid. */
function refused(): Failure {
  return failure("event", MESSAGES.event);
}
