/**
 * The delivery of the pending events of a member on its session.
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
 * when the member has confirmed every earlier event of the group (GRP-29). It
 * asks the `ConfirmationLog` with `ready` for the group, the member of the
 * session and the number of the barrier. A barrier that is not ready, and
 * every event of its group after it, stays in the queue; the events of the
 * other groups are sent. A message event is no barrier and needs no
 * confirmation.
 *
 * A barrier that is ready and that the delivery sent is not confirmed by the
 * delivery: the confirmation of an event is the receipt of the member, which
 * the card M2-S2-T04 adds. Until then every call of `deliverPendingEvents`
 * sends the pending events of the member again.
 *
 * ## The events in flight
 *
 * At most 32 events without a receipt are in flight on one session (MSG-33).
 * `limit` is the number of events that this call may send: the delivery sends
 * at most `limit` frames, and never more than 32 whatever `limit` is. The
 * next event stays in the queue. The delivery keeps no count of the events
 * that earlier calls sent, because a receipt is what ends the flight of an
 * event and this module holds no receipt.
 *
 * ## What the delivery reads and writes
 *
 * The delivery writes no record: the text of a message is in the frame that
 * the session sends and nowhere else. It reads the pending events of the
 * member of the session only, and it asks the confirmation log for that
 * member only, so the barrier of a member holds no event of another member.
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

import { openEventLog, type ConfirmationLog, type GroupEvent } from "../groups/events.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { Session } from "../session/handshake.ts";
import type { RecordStore } from "../store/records.ts";
import { pendingEventsOf, type PendingEvent } from "./queue.ts";

/** The largest number of events without a receipt that are in flight on one session (MSG-33). */
const MAX_EVENTS_IN_FLIGHT = 32;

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
 * The function reads the pending events of the account and the member of the
 * `session` with `pendingEventsOf`, sorts them by group and by event number,
 * and sends one `event` frame for each event whose group event the log holds.
 * The groups follow each other in the order of their identifiers.
 *
 * A commit or a welcome is sent only when `log.ready` tells that the member
 * confirmed every earlier event of its group. A barrier that is not ready
 * holds the events of its group that follow it, and no event of another
 * group. A pending event whose record is gone from the log of its group holds
 * the events of its group that follow it in the same way.
 *
 * The function sends at most `limit` frames, and never more than 32. It
 * sends no frame to a session that is not `open`, and it stops when the
 * session is no longer `open`. A `limit` that is not a whole number that is
 * not negative gives `failure("invalid", ...)`.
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
): Promise<Outcome<number>> {
  if (session.state !== "open") return success(0);
  const allowed = inFlightLimit(limit);
  if (!allowed.ok) return allowed;

  const pending = await pendingEventsOf(records, session.account, session.member);
  if (!pending.ok) {
    // A member without a pending event receives no frame.
    if (pending.kind === "failure" && pending.reason === "not_found") return success(0);
    return pending;
  }

  const events = [...pending.value].sort(byGroupAndNumber);
  const eventLog = openEventLog(records);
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
      const logged = byNumber.get(event.number);
      // The log holds no event for this pending event: it and the later events of the group stay in the queue.
      if (logged === undefined) break;
      if (BARRIER_KINDS.has(logged.kind)) {
        const ready = await log.ready(group, session.member, event.number);
        if (!ready.ok) return ready;
        // The member has not confirmed every earlier event of the group: the barrier and the later events of the group stay in the queue.
        if (!ready.value) break;
      }
      session.send(eventFrame(event, logged.kind, logged.epoch, logged.sender, logged.payload));
      sent += 1;
    }
  }
  return success(sent);
}

/** The number of frames that a call may send. */
function inFlightLimit(limit: number): Outcome<number> {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return failure("invalid", "The limit of the events in flight must be a whole number that is not negative.");
  }
  return success(Math.min(limit, MAX_EVENTS_IN_FLIGHT));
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
