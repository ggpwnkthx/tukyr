/**
 * The delivery of the pending events of a member on its session, the receipts
 * of the member and the second send of an event.
 *
 * A member receives the pending events of its groups on its open session, in
 * the order of the event numbers of each group (MSG-31, GRP-28). The queue
 * holds one pending event for each event of a group, and the log of the group
 * events holds the kind, the epoch, the sender and the text of each event. The
 * delivery reads the pending events of the member of the session with
 * `pendingEventsOf`, reads the events of their groups in the log, and sends
 * one `event` frame for each pending event.
 *
 * ## The frame of an event
 *
 * `eventFrame` builds the `event` frame of a pending event with the keys of
 * table 3 of the specification of messaging. Every frame carries the keys
 * `type`, `group_id`, `number`, `kind`, `epoch` and `sender`. A message event
 * carries in addition `message_id`, `topic`, `sequence`, `message` and
 * `expires_at`, and no key `payload`. A commit or a welcome carries in
 * addition `payload`, and none of the keys of a message event. The `message`
 * of a message event and the `payload` of a commit or a welcome are the text
 * that the log holds for the event, which is `null` when the log holds none.
 *
 * ## The barrier
 *
 * A commit or a welcome is a barrier: the delivery sends it to a member only
 * when the member has confirmed every earlier event of the group that it still
 * has to confirm (GRP-29). An earlier event that the member still has to
 * confirm is an earlier event that is still pending for that member: an event
 * that was never sent to it, because the member joined the group later, and an
 * event whose message expired and left the queue hold no barrier. The delivery
 * asks the `ConfirmationLog` with `confirmed` for the group, the member of the
 * session and the number of each earlier event that is still in the queue of
 * the member. A barrier that is not ready, and every event of its group after
 * it, stays in the queue; the events of the other groups are sent. A message
 * event is no barrier and needs no confirmation.
 *
 * The rule is in the delivery and not in `ready` of the `ConfirmationLog`,
 * which stays what it is: `ready` tells whether the member confirmed every
 * event that the log of the group holds below a number, and the log cannot
 * tell which of those events the member was ever sent.
 *
 * The delivery does not confirm an event: the confirmation of an event is the
 * receipt of the member, which `receiptHandler` records.
 *
 * ## The events in flight
 *
 * At most 32 events without a receipt are in flight on one session (MSG-33).
 * `limit` is the number of events that a call may send: a call sends at most
 * `limit` frames, and never more than the `maxEventsInFlight` of its `limits`
 * whatever `limit` is. The next event stays in the queue. The `limits` are the
 * settings `MAX_EVENTS_IN_FLIGHT` and `EVENT_RESEND_SECONDS` of the
 * configuration, which default to 32 events and 30 seconds.
 *
 * ## The receipts
 *
 * `openReceiptLog` gives the log of the sends and the receipts of the pending
 * events over a record store, and `receiptHandler` gives the `FrameTable` its
 * handler of the type `receipt`. A `receipt` frame carries the keys `group_id`
 * and `number`, and a frame without both keys gets an `error` frame with the
 * code `bad_request` (MSG-34). The receipt of a member removes the pending
 * event of that member and no event of another member (MSG-35), and it
 * records the confirmation of the event in the `ConfirmationLog`, so that a
 * barrier of the member can pass.
 *
 * The handler first looks whether the member of the session has the pending
 * event of the group and the number of the frame. A receipt for an event that
 * is not in the queue of the member is accepted and writes nothing: a receipt
 * frame is not counted by the limit of frames of a session, so a member that
 * sends receipts for events that were never sent must not fill the data
 * directory with records.
 *
 * The log holds one entry for each event that waits in the queue, and `due`
 * and `late` remove the entry of every event that is gone, so the log holds no
 * entry of an event that a receipt, the expiry or the removal of a device
 * took out of the queue. An expired event is not due, and it asks for no alert
 * (MSG-30).
 *
 * An entry holds the time of the last send of its event, which `due` reads
 * (MSG-36), and the time of its first send, which `late` reads (MSG-47). A
 * later send changes the last send only, so an event that was sent again is
 * still late for the alert, whatever the order of the periodic work is.
 *
 * ## The time of the delivery and the second send of an event
 *
 * `deliverPendingEvents` takes the time of the call `now` as an optional
 * fifth argument, in seconds.
 *
 * Without `now` the delivery has no clock and no memory of what it sent: it
 * keeps no count of the events that earlier calls sent, and every call sends
 * the pending events of the member again. That is the delivery of the card
 * M2-S2-T03.
 *
 * With `now` the delivery reads and writes the receipt log of the record
 * store, so that a member receives an event again only when it must:
 *
 * - the first call for a session sends every pending event of the member, as
 *   far as the limit allows. The events that an earlier session sent are not
 *   in flight on a new session, and the member receives them on its next
 *   session;
 * - a later call for that session sends an event that was not sent before,
 *   and sends an event again when 30 seconds passed since its last send
 *   without a receipt (MSG-36). An event whose last send is less than 30
 *   seconds old is in flight and is not sent again;
 * - at most 32 events without a receipt are in flight: an event that was not
 *   sent before stays in the queue, with the events of its group that follow
 *   it, while 32 sent events wait for their receipt.
 *
 * A call reads the pending events of the member with `pendingEventsOf` and
 * then the entry of each of them in the receipt log, so an event that a
 * receipt or the expiry removed is not sent again. The frame of a second send
 * is the frame of the first send: the event keeps its number.
 *
 * ## What the delivery reads and writes
 *
 * The delivery writes no record besides the entries of the receipt log, which
 * hold the times of the sends and the time of a receipt and nothing else: the
 * text of a message is in the frame that the session sends and nowhere else.
 * It reads the pending events of the member of the session only, and it asks
 * the confirmation log for that member only, so the barrier of a member holds
 * no event of another member.
 *
 * A session that is not `open` receives no frame: a session in the state
 * `waiting` has no member, and a closed session receives nothing (GRP-30). A
 * member without a pending event receives no frame. Both cases give the
 * number 0.
 *
 * A pending event whose record is gone from the log of its group is not sent,
 * and no later event of that group is sent, so that a member never receives
 * an event of a group after an event of that group that it did not receive.
 * The events stay in the queue until a receipt or the expiry removes them.
 */

import type { Clock } from "../clock.ts";
import { DEFAULT_EVENT_RESEND_SECONDS, DEFAULT_MAX_EVENTS_IN_FLIGHT } from "../config.ts";
import { openEventLog, type ConfirmationLog, type GroupEvent } from "../groups/events.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { FrameHandler } from "../session/frames.ts";
import type { Session } from "../session/handshake.ts";
import type { RecordStore } from "../store/records.ts";
import { pendingEventOf, pendingEventsOf, removePendingEvent, type PendingEvent } from "./queue.ts";

/**
 * The limits of the delivery of the pending events of a session.
 *
 * Both numbers are settings of the configuration: a call that passes no
 * limits gets the numbers of the specifications.
 */
export interface DeliveryLimits {
  /** The largest number of events without a receipt that are in flight on one session (MSG-33). */
  maxEventsInFlight: number;
  /** The seconds after the last send of an event in which its receipt must arrive (MSG-36). */
  resendSeconds: number;
}

/** The limits of the specification: 32 events in flight and 30 seconds for a receipt. */
export const DEFAULT_DELIVERY_LIMITS: DeliveryLimits = Object.freeze({
  maxEventsInFlight: DEFAULT_MAX_EVENTS_IN_FLIGHT,
  resendSeconds: DEFAULT_EVENT_RESEND_SECONDS,
});

/** The kind of the record of the send and the receipt of a pending event in the record store. */
const RECEIPT_RECORD_KIND = "event-receipt";

/** The sessions whose first tracked call has succeeded. */
const served = new WeakSet<Session>();

/**
 * The entry of the receipt log of one pending event.
 *
 * `sentAt` is the time of the last send of the event, `firstSentAt` the time
 * of its first send, which a later send does not change, and `receiptAt` the
 * time of its first receipt. A time that the log does not hold is `null`: the
 * log holds no send for an event that was delivered without it, and no
 * receipt for an event whose receipt did not arrive.
 */
interface ReceiptEntry {
  sentAt: number | null;
  firstSentAt: number | null;
  receiptAt: number | null;
}

/** The log of the sends and of the receipt of every pending event. */
export interface ReceiptLog {
  sent(eventId: string, at: number): Promise<Outcome<void>>;
  receipt(eventId: string, at: number): Promise<Outcome<void>>;
  due(now: number): Promise<Outcome<string[]>>;
  late(now: number): Promise<Outcome<string[]>>;
}

/** The kinds of the events that are a barrier (section 4.6 of the specification of groups). */
const BARRIER_KINDS: ReadonlySet<string> = new Set(["commit", "welcome"]);

/**
 * Builds the `event` frame of a pending event.
 *
 * The frame carries the keys of table 3 of the specification of messaging for
 * the `kind` of the event: the keys of a message event for the kind `message`,
 * and the keys of a commit or welcome event for the kind `commit` or
 * `welcome`. The `message` of a message event and the `payload` of a commit
 * or a welcome are the `payload` argument, which is `null` when the log holds
 * no text for the event. A kind that is none of the three is not a kind of
 * table 3, and its frame carries the `payload` key.
 *
 * The function writes nothing and keeps nothing: the frame holds the values
 * of its arguments.
 */
export function eventFrame(event: PendingEvent, kind: string, epoch: number, sender: string, payload: string | null): object {
  const frame = { type: "event", group_id: event.groupId, number: event.number, kind, epoch, sender };
  if (kind === "message") {
    return {
      ...frame,
      message_id: event.messageId,
      topic: event.topic,
      sequence: event.sequence,
      message: payload,
      expires_at: event.expiresAt,
    };
  }
  return { ...frame, payload };
}

/**
 * Sends the pending events of the member of a session on that session and
 * gives the number of sent frames.
 *
 * The `limits` are the limits of the delivery: 32 events in flight and 30
 * seconds for a receipt when the caller passes none.
 *
 * The function reads the pending events of the account and the member of the
 * `session` with `pendingEventsOf`, sorts them by group and by event number,
 * and sends one `event` frame for each event whose group event the log holds.
 * The groups follow each other in the order of their identifiers.
 *
 * A commit or a welcome is sent only when the member confirmed every earlier
 * event of its group that is still pending for it: the delivery asks
 * `log.confirmed` for each earlier event of the group in the queue of the
 * member. An earlier event that is not in the queue of the member, because the
 * member was never sent it or because its message expired, does not hold the
 * barrier. A barrier that is not ready holds the events of its group that
 * follow it, and no event of another group. A pending event whose record is
 * gone from the log of its group holds the events of its group that follow it
 * in the same way.
 *
 * The function sends at most `limit` frames, and never more than the
 * `maxEventsInFlight` of `limits`. It
 * sends no frame to a session that is not `open`, and it stops when the
 * session is no longer `open`. A `limit` that is not a whole number that is
 * not negative gives `failure("invalid", ...)`.
 *
 * Without `now` every call sends the pending events of the member again.
 * With `now`, the time of the call in seconds, the delivery records every
 * send in the receipt log of `records`: the first call for the session sends
 * every pending event, and a later call sends an event that was not sent
 * before and an event whose receipt is late, which is an event whose last
 * send is 30 seconds old or more. An event that is sent again keeps its
 * number. An event that was not sent before stays in the queue, with the
 * events of its group that follow it, while 32 sent events of the member wait
 * for their receipt. A `now` that is not a number of seconds gives
 * `failure("invalid", ...)`.
 *
 * A member without a pending event gives the number 0. A failure of the
 * store ends the function with that failure, and the frames that were sent
 * before it stay sent.
 */
export async function deliverPendingEvents(
  records: RecordStore,
  log: ConfirmationLog,
  session: Session,
  limit: number,
  now?: number,
  limits: DeliveryLimits = DEFAULT_DELIVERY_LIMITS,
): Promise<Outcome<number>> {
  if (session.state !== "open") return success(0);
  const allowed = inFlightLimit(limit, limits.maxEventsInFlight);
  if (!allowed.ok) return allowed;
  if (now !== undefined && !Number.isFinite(now)) {
    return failure("invalid", "The time of the delivery must be a number of seconds.");
  }

  const pending = await pendingEventsOf(records, session.account, session.member);
  if (!pending.ok) {
    // A member without a pending event receives no frame.
    if (pending.kind === "failure" && pending.reason === "not_found") return success(0);
    return pending;
  }

  const events = [...pending.value].sort(byGroupAndNumber);
  const eventLog = openEventLog(records);
  // Without a time the delivery remembers nothing. The first call for a session sends every event as well.
  const tracked = now !== undefined && served.has(session);
  const entries = tracked ? await readEntries(records, events) : null;
  if (entries !== null && !entries.ok) return entries;
  const logged = entries === null ? null : entries.value;
  let inFlight = 0;
  if (logged !== null) {
    for (const event of events) {
      const entry = logged.get(eventKey(event));
      if (entry !== undefined && isInFlight(entry)) inFlight += 1;
    }
  }

  let sent = 0;
  for (const group of groupsOf(events)) {
    if (sent >= allowed.value || session.state !== "open") break;
    const listed = await eventLog.of(group);
    if (!listed.ok) return listed;
    const byNumber = new Map<number, GroupEvent>();
    for (const event of listed.value) byNumber.set(event.number, event);

    for (const event of events) {
      if (event.groupId !== group) continue;
      if (sent >= allowed.value || session.state !== "open") break;
      const record = byNumber.get(event.number);
      // The log holds no event for this pending event: it and the later events of the group stay in the queue.
      if (record === undefined) break;
      if (BARRIER_KINDS.has(record.kind)) {
        const ready = await barrierReady(log, session.member, event, events);
        if (!ready.ok) return ready;
        // The member has not confirmed every earlier event of the group that it still has to confirm: the barrier and the later events of the group stay in the queue.
        if (!ready.value) break;
      }
      if (logged !== null && now !== undefined) {
        const entry = logged.get(eventKey(event));
        if (entry !== undefined) {
          // The receipt of the member is in the log: the event stays in the queue until the expiry removes it.
          if (entry.receiptAt !== null) continue;
          // The receipt is not late: the event is in flight and is not sent again.
          if (!isDue(entry, now, limits.resendSeconds)) continue;
        } else {
          // The events without a receipt are in flight: this event and the later events of the group stay in the queue.
          if (inFlight >= limits.maxEventsInFlight) break;
          inFlight += 1;
        }
      }
      session.send(eventFrame(event, record.kind, record.epoch, record.sender, record.payload));
      sent += 1;
      if (now !== undefined) {
        const recorded = await openReceiptLog(records, limits.resendSeconds).sent(eventKey(event), now);
        if (!recorded.ok) return recorded;
      }
    }
  }
  if (now !== undefined) served.add(session);
  return success(sent);
}

/**
 * Tells whether the member of a session may receive a barrier, which is a
 * commit or a welcome.
 *
 * The member may receive the barrier when it confirmed every earlier event of
 * the group that is still pending for it: each event of the group whose number
 * is below the number of the barrier and that is in `events`, the pending
 * events of the member, is asked of the `ConfirmationLog` with `confirmed`. An
 * earlier event that is not in the queue of the member, because the member was
 * never sent it or because its message expired, holds nothing.
 */
async function barrierReady(log: ConfirmationLog, member: string, barrier: PendingEvent, events: PendingEvent[]): Promise<Outcome<boolean>> {
  for (const earlier of events) {
    if (earlier.groupId !== barrier.groupId) continue;
    if (earlier.number >= barrier.number) break;
    const confirmed = await log.confirmed(barrier.groupId, member, earlier.number);
    if (!confirmed.ok) return confirmed;
    if (!confirmed.value) return success(false);
  }
  return success(true);
}

/**
 * Opens the log of the sends and the receipts of the pending events over a
 * record store.
 *
 * One entry is one record of the kind `event-receipt` whose identifier is the
 * identifier of the event, and whose value is the JSON text of a
 * `ReceiptEntry`. The identifier of an event is the account, the name of the
 * member, the group and the number of its pending event, as the identifier of
 * the record of the pending event. The log keeps no entry in memory: a
 * restart of the gateway keeps the times of the sends and of the receipts.
 *
 * `sent` records the time of the last send of an event and keeps the time of
 * its first send. `receipt` records the time of its first receipt and keeps
 * the times of the sends. `due` gives the identifiers of the events whose
 * receipt is late for a second send: the event is still in the queue, the log
 * holds a send and no receipt for it, and `resendSeconds` passed since the
 * last send (MSG-36). `late` gives the identifiers of the events whose receipt is
 * late for an alert: the event is still in the queue and did not expire, the
 * log holds a send and no receipt for it, and `resendSeconds` passed
 * since the first send (MSG-47). An event whose receipt arrived is never due or
 * late again. `resendSeconds` is the setting `EVENT_RESEND_SECONDS` of the
 * configuration, which defaults to 30 seconds.
 *
 * The record of an entry holds the time of the first send only when it is not
 * the time of the last send: a record without it, which is the record of an
 * event that was sent once and the record of an event that was written before
 * the first send was kept, counts its last send as its first send.
 *
 * `due` and `late` list an entry only when the pending event of the entry is
 * still in the queue, and they remove the entry of every event that is gone:
 * an event whose receipt removed it, an expired event and the events of a
 * device that was removed. The log then holds no entry of an event that no
 * longer waits, and an expired event is not due (MSG-30).
 *
 * An identifier that is empty and a time that is not a number of seconds give
 * `failure("invalid", ...)`, and a record that is not an entry gives
 * `failure("corrupt", ...)`. A pending event record that is not a pending
 * event gives `failure("corrupt", ...)` as well.
 */
export function openReceiptLog(
  records: RecordStore,
  resendSeconds: number = DEFAULT_EVENT_RESEND_SECONDS,
): ReceiptLog {
  return {
    async sent(eventId: string, at: number): Promise<Outcome<void>> {
      const valid = checkTime(eventId, at);
      if (!valid.ok) return valid;
      const entry = await readEntry(records, eventId);
      if (!entry.ok) return entry;
      const firstSentAt = entry.value?.firstSentAt ?? at;
      return writeEntry(records, eventId, { sentAt: at, firstSentAt, receiptAt: entry.value?.receiptAt ?? null });
    },

    async receipt(eventId: string, at: number): Promise<Outcome<void>> {
      const valid = checkTime(eventId, at);
      if (!valid.ok) return valid;
      const entry = await readEntry(records, eventId);
      if (!entry.ok) return entry;
      const sentAt = entry.value?.sentAt ?? null;
      return writeEntry(records, eventId, {
        sentAt,
        firstSentAt: entry.value?.firstSentAt ?? sentAt,
        receiptAt: entry.value?.receiptAt ?? at,
      });
    },

    due(now: number): Promise<Outcome<string[]>> {
      return listed(records, now, (entry) => isDue(entry, now, resendSeconds));
    },

    late(now: number): Promise<Outcome<string[]>> {
      return listed(records, now, (entry, event) => isLate(entry, now, resendSeconds) && event.expiresAt >= now);
    },
  };
}

/**
 * Gives the identifiers of the entries of the receipt log that `names` lists
 * at a time, and removes the entry of every event that is gone from the
 * queue.
 */
async function listed(
  records: RecordStore,
  now: number,
  names: (entry: ReceiptEntry, event: PendingEvent) => boolean,
): Promise<Outcome<string[]>> {
  if (!Number.isFinite(now)) return failure("invalid", "The time of the receipt check must be a number of seconds.");
  const ids = await records.list(RECEIPT_RECORD_KIND);
  if (!ids.ok) return ids;

  const found: string[] = [];
  for (const id of ids.value) {
    const entry = await readEntry(records, id);
    if (!entry.ok) return entry;
    // Another call removed the entry after the list.
    if (entry.value === null) continue;
    const waiting = await pendingEventOfId(records, id);
    if (!waiting.ok) {
      if (!isAbsent(waiting)) return waiting;
      // The event is gone: its entry goes with it.
      const removed = await records.remove(RECEIPT_RECORD_KIND, id);
      if (!removed.ok && !(removed.kind === "failure" && removed.reason === "not_found")) return removed;
      continue;
    }
    if (names(entry.value, waiting.value)) found.push(id);
  }
  return success(found);
}

/**
 * Gives the `FrameTable` its handler of the type `receipt`.
 *
 * The handler binds the record store, the log of the confirmations and the
 * clock of the gateway. A `receipt` frame needs the key `group_id` with the
 * identifier of a group and the key `number` with the number of an event;
 * a frame without both keys gives `failure("bad_request", ...)`, which the
 * table turns into an `error` frame with the code `bad_request`, and it
 * records nothing (MSG-34).
 *
 * The handler first reads the pending event of the member of the session, the
 * group and the number with `pendingEventOf`. A receipt for an event that the
 * member does not have in its queue is accepted and writes nothing: the event
 * was never sent to that member, the expiry removed it or an earlier receipt
 * removed it. A receipt frame is not counted by the limit of frames of a
 * session, so such a receipt must not write a record.
 *
 * The receipt of an event that is in the queue of the member is recorded in
 * this order:
 *
 * 1. the confirmation of the event in `log`, so that a barrier of the member
 *    can pass;
 * 2. the time of the receipt in the receipt log;
 * 3. the removal of the pending event of the member with `removePendingEvent`
 *    (MSG-35). The record of another member has another identifier, so a
 *    receipt removes no event of another member.
 *
 * An event that the expiry or another call removed after the first read is
 * accepted as well, and its confirmation and its receipt stay recorded.
 * The table sends no frame itself, and its caller sends the frame of a
 * success. The answer of an accepted receipt is the frame
 * `{ type: "receipt", group_id, number }`: the specification names no answer
 * to a receipt, and a caller that answers a receipt with silence can leave
 * that frame out. A failure of the store gives the failure.
 */
export function receiptHandler(records: RecordStore, log: ConfirmationLog, clock: Clock): FrameHandler {
  const receipts = openReceiptLog(records);
  return async (session: Session, frame: object): Promise<Outcome<object>> => {
    const groupId = own(frame, "group_id");
    const number = own(frame, "number");
    if (typeof groupId !== "string" || !isName(groupId) || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
      return failure("bad_request", "A receipt frame needs the key group_id with the identifier of a group and the key number with the number of an event.");
    }

    const pending = await pendingEventOf(records, session.account, session.member, groupId, number);
    if (!pending.ok) {
      // The member has no such event in its queue: the receipt is accepted and nothing is written.
      if (isAbsent(pending)) return success({ type: "receipt", group_id: groupId, number });
      return pending;
    }

    const confirmed = await log.confirm(groupId, session.member, number);
    if (!confirmed.ok) return confirmed;
    const recorded = await receipts.receipt(eventId(session.account, session.member, groupId, number), clock.now());
    if (!recorded.ok) return recorded;
    const removed = await removePendingEvent(records, session.account, session.member, groupId, number);
    // The event is gone: the expiry or an earlier receipt removed it, and there is nothing to remove.
    if (!removed.ok && !(removed.kind === "failure" && removed.reason === "not_found")) return removed;
    return success({ type: "receipt", group_id: groupId, number });
  };
}

/** The number of frames that a call may send: its own limit, and never more than the events that may be in flight. */
function inFlightLimit(limit: number, maxEventsInFlight: number): Outcome<number> {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return failure("invalid", "The limit of the events in flight must be a whole number that is not negative.");
  }
  return success(Math.min(limit, maxEventsInFlight));
}

/** Orders the events by group and by event number. */
function byGroupAndNumber(first: PendingEvent, second: PendingEvent): number {
  if (first.groupId !== second.groupId) return first.groupId < second.groupId ? -1 : 1;
  return first.number - second.number;
}

/** The identifiers of the groups of the sorted events, each one time and in the order of the events. */
function groupsOf(events: PendingEvent[]): string[] {
  const groups: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.groupId)) continue;
    seen.add(event.groupId);
    groups.push(event.groupId);
  }
  return groups;
}

/** Reads the entry of the receipt log of every given pending event. */
async function readEntries(records: RecordStore, events: PendingEvent[]): Promise<Outcome<Map<string, ReceiptEntry>>> {
  const entries = new Map<string, ReceiptEntry>();
  for (const event of events) {
    const id = eventKey(event);
    const entry = await readEntry(records, id);
    if (!entry.ok) return entry;
    if (entry.value !== null) entries.set(id, entry.value);
  }
  return success(entries);
}

/**
 * Tells whether an event of the receipt log is no longer in the queue.
 *
 * The event is absent when its identifier names no pending event: the
 * identifier is not the identifier of a pending event, or the record of the
 * pending event is gone.
 */
async function pendingEventOfId(records: RecordStore, id: string): Promise<Outcome<PendingEvent>> {
  const parts = id.split("/");
  const account = parts[0] ?? "";
  const member = parts[1] ?? "";
  const group = parts[2] ?? "";
  const number = parts[3] ?? "";
  if (parts.length !== 4 || !/^\d+$/.test(number)) return absentEvent();
  return pendingEventOf(records, account, member, group, Number(number));
}

/** Tells whether the outcome of a read of a pending event says that the event is not in the queue. */
function isAbsent(outcome: Outcome<PendingEvent>): boolean {
  return outcome.kind === "failure" && (outcome.reason === "not_found" || outcome.reason === "invalid");
}

/** The failure of a pending event that is not in the queue. */
function absentEvent(): ReturnType<typeof failure> {
  return failure("not_found", "There is no pending event of this member.");
}

/** Reads the entry of the receipt log of an event, or `null` when the log holds none. */
async function readEntry(records: RecordStore, eventId: string): Promise<Outcome<ReceiptEntry | null>> {
  const read = await records.read(RECEIPT_RECORD_KIND, eventId);
  if (!read.ok) {
    if (read.kind === "failure" && read.reason === "not_found") return success(null);
    return read;
  }
  const entry = parseEntry(read.value);
  return entry === null ? corruptEntry() : success(entry);
}

/**
 * Writes the entry of the receipt log of an event.
 *
 * The record holds the time of the first send only when it is not the time
 * of the last send.
 */
function writeEntry(records: RecordStore, eventId: string, entry: ReceiptEntry): Promise<Outcome<void>> {
  const { sentAt, firstSentAt, receiptAt } = entry;
  const text = firstSentAt === sentAt ? { sentAt, receiptAt } : { sentAt, firstSentAt, receiptAt };
  return records.write(RECEIPT_RECORD_KIND, eventId, JSON.stringify(text));
}

/** Checks the identifier of an event and a time of the receipt log. */
function checkTime(eventId: string, at: number): Outcome<void> {
  if (eventId === "" || !Number.isFinite(at)) {
    return failure("invalid", "The receipt log needs the identifier of an event that is not empty and a time that is a number of seconds.");
  }
  return success(undefined);
}

/** Tells whether a member was sent an event for which it sent no receipt. */
function isInFlight(entry: ReceiptEntry): boolean {
  return entry.sentAt !== null && entry.receiptAt === null;
}

/** Tells whether the receipt of an event is late for a second send at a time: `resendSeconds` passed since its last send (MSG-36). */
function isDue(entry: ReceiptEntry, now: number, resendSeconds: number): boolean {
  return entry.sentAt !== null && entry.receiptAt === null && now - entry.sentAt >= resendSeconds;
}

/** Tells whether the receipt of an event is late for an alert at a time: `resendSeconds` passed since its first send (MSG-47). */
function isLate(entry: ReceiptEntry, now: number, resendSeconds: number): boolean {
  return entry.firstSentAt !== null && entry.receiptAt === null && now - entry.firstSentAt >= resendSeconds;
}

/** The entry of a record of the receipt log, or `null` if the record is not an entry. */
function parseEntry(value: string): ReceiptEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { sentAt, receiptAt } = parsed;
  if (sentAt !== null && (typeof sentAt !== "number" || !Number.isFinite(sentAt))) return null;
  if (receiptAt !== null && (typeof receiptAt !== "number" || !Number.isFinite(receiptAt))) return null;
  // A record without the time of the first send counts its last send as its first send.
  const first = Object.hasOwn(parsed, "firstSentAt") ? parsed.firstSentAt : sentAt;
  if (first !== null && (typeof first !== "number" || !Number.isFinite(first))) return null;
  return { sentAt, firstSentAt: first, receiptAt };
}

/** The identifier of an event in the receipt log: the identifier of the record of its pending event. */
function eventId(account: string, member: string, groupId: string, number: number): string {
  return `${account}/${member}/${groupId}/${number}`;
}

/** The identifier of a pending event in the receipt log. */
function eventKey(event: PendingEvent): string {
  return eventId(event.account, event.deviceId, event.groupId, event.number);
}

/** The own property of a frame, or `undefined` if the frame has no such property. */
function own(frame: object, key: string): unknown {
  return Object.hasOwn(frame, key) ? (frame as Record<string, unknown>)[key] : undefined;
}

/** A name that is a whole segment of the identifier of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function corruptEntry(): ReturnType<typeof failure> {
  return failure("corrupt", "A record of the kind event-receipt of the data directory is not the record of a send and a receipt.");
}
