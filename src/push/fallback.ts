/**
 * The push fallback of a message.
 *
 * A device without an open session cannot receive a message on a session, so
 * the gateway requests a push notification for the message. This module
 * requests both kinds of push notification and records every request:
 *
 * - `requestMessageAlerts` requests a message alert for every member of the
 *   group of a message that has no session (MSG-37) and for a member with a
 *   session whose receipt is late (MSG-47). A member gets one message alert
 *   for the newest pending message of the topic of the message (PSH-20).
 * - `requestOfflineAlerts` requests an offline alert for every device of the
 *   recipient account that is not a member of the group (MSG-38, PSH-52).
 * - `requestLateAlerts` is a function of the periodic work: it reads the
 *   events whose receipt is late from the receipt log and requests the
 *   message alerts of their messages (MSG-47).
 * - `removeStaleAlertRequests` is the other function of the periodic work: it
 *   removes the records of the requests whose message expired or is gone.
 * - `createAlertPublisher` is the hook of the publish path: it reads the group
 *   of a new message and calls both request functions.
 *
 * ## The adapters
 *
 * A push notification goes through the adapter of the platform of the device
 * and through no other adapter (PSH-17): `adapters` maps a platform to its
 * `PushSender`. A device without a device token gets no push notification
 * (PSH-14), and a device whose platform has no adapter in the map gets none,
 * because the gateway sends none for a platform that it does not serve.
 *
 * A message alert carries the message identifier, the topic, the sequence
 * number and the display text of its message, and an offline alert carries the
 * generic text and names no message, no topic and no sequence number. No
 * payload carries an application message: the functions of this module build
 * the payload from the identifiers of a message and its display text only,
 * and the application message is in no field that they read.
 *
 * The options of a request hold the time to live as the whole seconds until
 * the expiry time of the message and never below 0, the urgency `high`, and
 * the topic of a message alert as the collapse identifier. An offline alert
 * has no collapse identifier.
 *
 * ## The display text
 *
 * The display text of an alert is the display text of the message that the
 * alert names (PSH-18), and it is read from the record of the kind `message`
 * of that message. The alert of a call names the newest pending message of
 * its topic, which is not always the message of the call, so the text is
 * never taken from the `message` argument of a request function.
 *
 * A message whose sender gave no display text has no display text in its
 * record, and a record that was written before the display text was kept has
 * none either: the alert of such a message carries the generic text (PSH-22).
 * The record of a request holds no display text, so the text goes when the
 * record of the message goes.
 *
 * ## The message that an alert names
 *
 * An alert is requested only for a message that waits: the record of the kind
 * `message` of the message is in the record store and the message did not
 * expire. That is read again in the turn of the request, right before the
 * alert is sent, so that an expired message gets no push notification
 * (MSG-30), that a message whose last pending event is gone gets none, and
 * that the removal of the record of a request by `removeStaleAlertRequests`
 * can never lead to a second alert for the same message.
 *
 * ## The record of a request
 *
 * One request is one record of the `RecordStore` with the kind `alert-request`
 * and the identifier `<account>/<deviceId>/<messageId>`. The record holds the
 * device, the alert, the message, the options and the result of the provider,
 * and it holds no device token and no display text. A request whose record
 * exists is not sent a second time, so one message gives one alert of each
 * kind to one device, and two calls for the same alert run one after the
 * other.
 *
 * The result of a request is the `PushResult` of the adapter. An adapter that
 * gives a failure or an unknown, or that throws, gave no answer of a provider,
 * so the record holds the result `unknown` with no reason.
 *
 * A record goes when the message of the request expired or is gone.
 * `removeStaleAlertRequests` removes those records and gives the number of
 * the records that it removed; `requestLateAlerts` removes none, so that the
 * periodic work calls both functions.
 *
 * ## The late receipt
 *
 * A member without a session has no receipt that can be late: it gets its
 * message alert at once, whatever the sessions of the other members of its
 * group are.
 *
 * A member with an open session receives the message on its session and gets
 * a message alert only when a receipt is late: the receipt log of
 * `src/messaging/delivery.ts` holds a send for a pending message of the member
 * and no receipt, and 30 seconds passed since the first send of that message.
 *
 * The lateness of the newest pending message alone is not enough. When
 * messages arrive more often than every 30 seconds to a session that hangs,
 * the newest message is never late, and no alert would ever be sent. So a
 * member with a session gets its alert for the newest pending message of the
 * group and the topic as soon as any pending message of that group and topic
 * is late.
 *
 * The receipt log counts the 30 seconds of the alert from the first send of
 * an event, which a later send does not change: an event that the delivery
 * sent again is still late. The alert does not depend on the order of the
 * periodic work: a delivery that runs before `requestLateAlerts` or before
 * the alert of a new message does not take the lateness of an event away.
 *
 * The module starts no timer. The periodic work calls `requestLateAlerts`,
 * which reads the late events of the receipt log and requests one alert for
 * each device, group and topic that has a late message. A late event that is
 * not a message, an expired message, a member that is no longer a member of
 * its group and a revoked account get no alert.
 *
 * ## The devices side by side
 *
 * The devices of one call are served side by side: a push service that does
 * not answer, with its retries of 31 seconds, delays no alert of another
 * device. A failure of one device, or a store that throws for one device,
 * stops no other device: the function serves every device and then gives the
 * first failure, or the number of the alerts that it sent through an adapter.
 * A failure that every device shares, such as the list of the devices or the
 * answer of the store of the revocations, ends the function before it sends
 * anything.
 *
 * ## The block of a sender
 *
 * An account that blocked the account of a sender gets no push notification
 * for a message of that sender (MSG-50). The block is read from the optional
 * `blocks` store of the request functions, for the account of the device and
 * for the account of the sender of the message that the alert names, in the
 * turn of the request and before the alert is sent. A blocked message gets no
 * record of a request, and its event waits for the device as before.
 *
 * The account of the sender is the account that the record of the message
 * keeps. A record that was written before the account was kept has none: the
 * account is then the account of the member that the record names, which
 * `accountOfMember` of `src/messaging/queue.ts` finds as it finds the account
 * of a pending event.
 *
 * A sender whose account is not known, because the record of the message does
 * not keep it and the member is no member of the group any more, gets no push
 * notification at a device whose account blocked any sender. A device whose
 * account blocked no sender gets the alert of such a message as before. A
 * store that cannot tell whether the sender is blocked, or whether the account
 * of the device blocked any sender, sends no push notification for the
 * message.
 *
 * The block changes nothing else: the request functions read no other record
 * and give no other answer because of a block.
 *
 * ## The limits
 *
 * Two limits of the configuration reach the fallback: the seconds after the
 * last send of an event at which its receipt is late, and the characters of a
 * display text. They are the optional `limits` of the request functions, which
 * default to the 30 seconds and 128 characters of the specifications.
 *
 * ## What the module reads and writes
 *
 * The module reads the devices of the accounts of the group, the pending
 * events of the members, the events of the group, the receipt log, the records
 * of the messages and its own records. It writes the records of its requests
 * and no other record. No record holds a device token. The only line that the
 * module writes to a log is the failure of a request function, and that line
 * holds identifiers and no device token.
 */

import { systemClock, type Clock } from "../clock.ts";
import { DEFAULT_EVENT_RESEND_SECONDS, DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS } from "../config.ts";
import { openEventLog } from "../groups/events.ts";
import type { GroupRecord } from "../groups/groups.ts";
import { logEvent } from "../logger.ts";
import type { BlockStore } from "../messaging/blocks.ts";
import { openReceiptLog } from "../messaging/delivery.ts";
import type { MessageRecord } from "../messaging/publish.ts";
import { accountOfMember, pendingEventIds, pendingEventOf, pendingEventsOf, pendingEventsOfIds, type PendingEvent } from "../messaging/queue.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { SessionRegistry } from "../session/registry.ts";
import type { DeviceRecord, DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import type { RevocationStore } from "../store/revocations.ts";
import { messageAlertPayload, offlineAlertPayload, type PushPayload } from "./payload.ts";

/** The options of one request of a push notification. */
export interface PushOptions {
  ttlSeconds: number;
  urgency: string;
  topic: string | null;
}

/** The result of a provider for one push notification. */
export interface PushResult {
  result: string;
  reason: string | null;
  status: number | null;
  retryAfter: number | null;
}

/** The adapter that sends the push notifications of one platform. */
export interface PushSender {
  send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>>;
}

/**
 * The limits of the configuration that the fallback reads.
 *
 * A request function that gets no limits takes the numbers of the
 * specifications.
 */
export interface AlertLimits {
  /** The seconds after the last send of an event in which its receipt must arrive (MSG-47). */
  resendSeconds: number;
  /** The characters of a display text (PSH-21). */
  maxDisplayTextCharacters: number;
}

/** The limits of the specification: 30 seconds for a receipt and 128 characters. */
export const DEFAULT_ALERT_LIMITS: AlertLimits = Object.freeze({
  resendSeconds: DEFAULT_EVENT_RESEND_SECONDS,
  maxDisplayTextCharacters: DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS,
});

/** The kind of the record of a request of a push notification in the record store. */
const ALERT_REQUEST_RECORD_KIND = "alert-request";

/** The kind of the record of a message in the record store, whose identifier is `<groupId>/<messageId>`. */
const MESSAGE_RECORD_KIND = "message";

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The urgency of every alert, so that the provider delivers it at once. */
const URGENCY = "high";

/** The kind of an alert that names its message. */
const MESSAGE_ALERT = "message";

/** The kind of an alert that tells a device outside the group that a message waits. */
const OFFLINE_ALERT = "offline";

/** The kind of a group event that is a message. */
const MESSAGE_EVENT = "message";

/** The result of a request whose adapter gave no answer of a provider. */
const NO_ANSWER: PushResult = Object.freeze({ result: "unknown", reason: null, status: null, retryAfter: null });

/** The cause of an unknown outcome: a store or a function threw while one device was served. */
const THREW = "A store or a function threw while an alert was requested.";

/** The record of one request of a push notification. */
interface AlertRequest {
  account: string;
  deviceId: string;
  platform: string;
  alert: string;
  groupId: string;
  messageId: string;
  topic: string | null;
  sequence: number | null;
  requestedAt: number;
  ttlSeconds: number;
  urgency: string;
  collapse: string | null;
  result: string;
  reason: string | null;
  status: number | null;
  retryAfter: number | null;
}

/** One alert that a function asks for, before it is sent. */
interface Alert {
  kind: string;
  device: DeviceRecord;
  groupId: string;
  messageId: string;
  /** The topic of a message alert, and `null` for an offline alert. */
  topic: string | null;
  /** The sequence number of a message alert, and `null` for an offline alert. */
  sequence: number | null;
  options: PushOptions;
}

/** A member of a group that is a client device of an account of the group. */
interface Served {
  member: string;
  device: DeviceRecord;
}

/** What the fallback reads of the record of a message: its display text, its expiry time and its sender. */
interface StoredMessage {
  displayText: string | null;
  expiresAt: number;
  /** The member that sent the message. */
  sender: string;
  /** The account of the sender, and `null` for a record that was written before the account was kept. */
  senderAccount: string | null;
}

/** What one call of `requestLateAlerts` reads once for each group and for each account. */
interface LateCall {
  records: RecordStore;
  devices: DeviceStore;
  adapters: Map<string, PushSender>;
  revocations: RevocationStore;
  readGroup: (id: string) => Promise<Outcome<GroupRecord>>;
  now: number;
  /** The numbers of the events of a group that are messages. */
  numbers: Map<string, Promise<Outcome<Set<number>>>>;
  /** The record of a group, or `null` when the store holds no group of that identifier. */
  groups: Map<string, Promise<Outcome<GroupRecord | null>>>;
  /** The devices of the accounts of a group that are members of the group, by the names of the members. */
  members: Map<string, Promise<Outcome<Map<string, DeviceRecord>>>>;
  revoked: Map<string, Promise<Outcome<boolean>>>;
  /** The devices, groups and topics for which the call requested an alert. */
  served: Set<string>;
  /** The limits of the call. */
  limits: AlertLimits;
  /** The blocks of the accounts, or `undefined` when the call reads no block. */
  blocks: BlockStore | undefined;
}

/** The requests of one alert that run at this moment, by record store and by identifier of the request. */
const running = new WeakMap<RecordStore, Map<string, Promise<void>>>();

/**
 * Requests a message alert for every member of the group of a message that
 * has no session and for every member with a session whose receipt is late,
 * and gives the number of the requests that it sent through an adapter.
 *
 * A member is a client device of an account of the group. A member whose
 * device is not a device of an account of the group any more, a device without
 * a device token, a device whose platform has no adapter and a device of a
 * revoked account get no alert. A store of the revocations that cannot tell
 * whether an account is revoked gives its failure: the function sends nothing
 * for an account that it cannot tell.
 *
 * A member gets one alert for the newest pending message of the topic of the
 * `message` in the group, and no alert for a message that is not in its queue
 * or that expired. The newest pending message is the pending event of a
 * message of the group and the topic whose sequence number is the greatest;
 * a pending event of a commit or a welcome is not a message and is never the
 * newest message. The alert carries the display text of that message, which
 * is read from the record of the message and not from the `message` argument.
 *
 * A member with an open session gets an alert only when a receipt is late:
 * when any pending message of that member in the group and on the topic is
 * late, which the receipt log tells 30 seconds after the first send of that
 * message. The alert then names the newest pending message of the group and
 * the topic, whatever message is late.
 *
 * The members are served side by side. A failure of one member stops no
 * other member: the function serves every member and then gives the first
 * failure, or the number of the alerts that it sent through an adapter.
 *
 * A message whose group is not the `group` gives
 * `failure("invalid", "The message is not a message of the group.")`.
 *
 * The `limits` are the seconds of a late receipt and the characters of a
 * display text, which default to 30 seconds and 128 characters. The `blocks`
 * are the blocks of the accounts, which default to no block.
 */
export async function requestMessageAlerts(
  records: RecordStore,
  registry: SessionRegistry,
  devices: DeviceStore,
  adapters: Map<string, PushSender>,
  revocations: RevocationStore,
  clock: Clock,
  message: MessageRecord,
  group: GroupRecord,
  limits: AlertLimits = DEFAULT_ALERT_LIMITS,
  blocks?: BlockStore,
): Promise<Outcome<number>> {
  if (message.groupId !== group.id) return mismatch();

  const now = clock.now();
  const members = await memberDevices(devices, group);
  if (!members.ok) return members;

  const served: Served[] = [];
  for (const member of new Set(group.members)) {
    // A service holds no device and gets no push notification.
    if (member.startsWith(SERVICE_MEMBER)) continue;
    const device = members.value.get(member);
    if (device === undefined) continue;
    served.push({ member, device });
  }
  if (served.length === 0) return success(0);

  // A device of a revoked account gets no push notification (PSH-23).
  const revoked = new Map<string, boolean>();
  const allowed: Served[] = [];
  for (const entry of served) {
    // A device without a token and a device whose platform has no adapter get no alert: the queue of such a member is not read.
    if (entry.device.token === null || !adapters.has(entry.device.platform)) continue;
    const accountRevoked = await isRevoked(revocations, revoked, entry.device.account);
    if (!accountRevoked.ok) return accountRevoked;
    if (!accountRevoked.value) allowed.push(entry);
  }
  if (allowed.length === 0) return success(0);

  const numbers = await messageNumbers(records, group.id);
  if (!numbers.ok) return numbers;

  // The receipt log is read once, and only when a member has an open session.
  let late: Set<string> | null = null;
  if (allowed.some(({ member, device }) => registry.ofDevice(device.account, member).length > 0)) {
    const due = await lateEvents(records, now, limits.resendSeconds);
    if (!due.ok) return due;
    late = due.value;
  }

  // The queue is listed one time for all the members.
  const ids = await pendingEventIds(records);
  if (!ids.ok) return ids;

  const outcomes = await Promise.all(
    allowed.map((entry) => {
      // Only a member with an open session receives the messages on its session. A member without a session has no receipt that
      // can be late, so it gets its alert at once whatever the sessions of the other members are.
      const open = registry.ofDevice(entry.device.account, entry.member).length > 0;
      return messageAlert(records, adapters, entry, group, message.topic, numbers.value, open ? late : null, now, limits, blocks, ids.value);
    }),
  );
  return settle(outcomes);
}

/**
 * Requests an offline alert for every device of the recipient account of a
 * message that is not a member of the group of the message, and gives the
 * number of the requests that it sent through an adapter.
 *
 * A member of the group gets no offline alert (PSH-52), and a device without a
 * device token, a device whose platform has no adapter and a device of a
 * revoked account get none. A store of the revocations that cannot tell whether
 * the recipient is revoked gives its failure.
 *
 * A message of a chat has no recipient and gets no offline alert.
 *
 * A device outside the group cannot receive the message on a session, so an
 * open session does not keep the offline alert from it (MSG-38). The registry
 * of the sessions is a parameter of this function for the symmetry with
 * `requestMessageAlerts`, and this function does not read it.
 *
 * The function takes the clock of the gateway as an optional last parameter
 * and reads it for the time to live of an alert and for the time of its
 * record. Without that parameter it reads the clock of the process.
 *
 * An alert is requested only for a message that waits: the record of the
 * message is in the record store and the message did not expire. So a message
 * whose last pending event is gone, or whose record was removed by
 * `removeStaleAlertRequests`, gets no second offline alert.
 *
 * The devices are served side by side. A failure of one device stops no other
 * device: the function serves every device and then gives the first failure,
 * or the number of the alerts that it sent through an adapter.
 *
 * A message whose group is not the `group` gives
 * `failure("invalid", "The message is not a message of the group.")`.
 *
 * The `limits` are the seconds of a late receipt and the characters of a
 * display text, which default to 30 seconds and 128 characters. The `blocks`
 * are the blocks of the accounts, which default to no block.
 */
export async function requestOfflineAlerts(
  records: RecordStore,
  registry: SessionRegistry,
  devices: DeviceStore,
  adapters: Map<string, PushSender>,
  revocations: RevocationStore,
  message: MessageRecord,
  group: GroupRecord,
  clock?: Clock,
  limits: AlertLimits = DEFAULT_ALERT_LIMITS,
  blocks?: BlockStore,
): Promise<Outcome<number>> {
  if (message.groupId !== group.id) return mismatch();
  // A message of a chat has no recipient: no device of a recipient is outside the group of the message.
  if (message.recipient === "") return success(0);

  const recipientRevoked = await revocations.isRevoked(message.recipient);
  if (!recipientRevoked.ok) return recipientRevoked;
  if (recipientRevoked.value) return success(0);

  const listed = await devices.list(message.recipient);
  if (!listed.ok) return listed;

  const members = new Set(group.members);
  const now = (clock ?? systemClock()).now();
  const outside = listed.value.filter((device) => !members.has(device.deviceId));
  const outcomes = await Promise.all(outside.map((device) => offlineAlert(records, adapters, device, message, group, now, limits, blocks)));
  return settle(outcomes);
}

/**
 * Requests the message alerts of the events whose receipt is late, and gives
 * the number of the requests that it sent through an adapter.
 *
 * The function reads the identifiers of the late events from
 * `openReceiptLog(records).late(clock.now())` and requests one alert for each
 * device, group and topic that has a late message. The alert names the newest
 * pending message of that device, group and topic, whatever message of them
 * is late, and it carries the display text of that message.
 *
 * A late event gets no alert when it is not a message, which is a commit or a
 * welcome, when its message expired, when its member is a service, when its
 * member is not a member of the group any more or is not a device of an
 * account of the group any more, and when its account is revoked. A device
 * without a device token and a device whose platform has no adapter get no
 * alert. A group that the store does not hold any more gets no alert.
 *
 * The function does not read the registry of the sessions: an event whose
 * receipt is late gets its alert whatever the sessions of its member are. It
 * takes the clock of the gateway and a function that reads the record of a
 * group, like `createAlertPublisher`.
 *
 * The receipt log counts the 30 seconds from the first send of an event,
 * which a later send does not change: an event that the delivery sent again
 * is still late, so the periodic work may call this function and the delivery
 * in any order.
 *
 * The function removes no record of a request: the periodic work calls
 * `removeStaleAlertRequests` for that.
 *
 * The late events are served side by side. A failure of one late event stops
 * no other: the function serves every late event and then gives the first
 * failure, or the number of the alerts that it sent through an adapter. A
 * failure of the receipt log ends the function before it sends anything.
 *
 * The `limits` are the seconds of a late receipt and the characters of a
 * display text, which default to 30 seconds and 128 characters. The `blocks`
 * are the blocks of the accounts, which default to no block.
 */
export async function requestLateAlerts(
  records: RecordStore,
  devices: DeviceStore,
  adapters: Map<string, PushSender>,
  revocations: RevocationStore,
  clock: Clock,
  readGroup: (id: string) => Promise<Outcome<GroupRecord>>,
  limits: AlertLimits = DEFAULT_ALERT_LIMITS,
  blocks?: BlockStore,
): Promise<Outcome<number>> {
  const now = clock.now();
  const late = await openReceiptLog(records, limits.resendSeconds).late(now);
  if (!late.ok) return late;

  const call: LateCall = {
    records,
    devices,
    adapters,
    revocations,
    readGroup,
    now,
    numbers: new Map(),
    groups: new Map(),
    members: new Map(),
    revoked: new Map(),
    served: new Set(),
    limits,
    blocks,
  };
  const outcomes = await Promise.all(late.value.map((id) => lateAlert(call, id)));
  return settle(outcomes);
}

/**
 * Removes the records of the alert requests whose message expired or is gone,
 * and gives the number of the records that it removed.
 *
 * A record of a request goes when the record of the kind `message` of the
 * message of the request is not in the record store any more, or when that
 * message expired before the time of the clock. The record of a request whose
 * message still waits stays.
 *
 * A record that is removed can never lead to a second alert for its message:
 * a request function sends an alert only when the record of the message is
 * in the record store and the message did not expire, and it reads that again
 * in the turn of its request, which the removal of a record shares.
 *
 * The records are checked side by side. A record that cannot be read, or that
 * is not the record of a request, and a store that fails stop no other
 * record: the function checks every record and then gives the first failure,
 * or the number of the records that it removed. The records that were removed
 * before a failure stay removed.
 */
export async function removeStaleAlertRequests(records: RecordStore, clock: Clock): Promise<Outcome<number>> {
  const now = clock.now();
  const ids = await records.list(ALERT_REQUEST_RECORD_KIND);
  if (!ids.ok) return ids;

  const outcomes = await Promise.all(ids.value.map((id) => oneAtATime(records, id, () => removeStaleAlertRequest(records, id, now))));
  let removed = 0;
  let failed: Failure | Unknown | null = null;
  for (const outcome of outcomes) {
    if (outcome.ok) {
      if (outcome.value) removed += 1;
    } else if (failed === null) {
      failed = outcome;
    }
  }
  return failed === null ? success(removed) : failed;
}

/**
 * Creates the hook that requests the alerts of a new message.
 *
 * The hook reads the group of the message with `readGroup`. A message whose
 * group cannot be read gets no alert, and so a message that has no group.
 * Then the hook calls `requestMessageAlerts` and `requestOfflineAlerts` side
 * by side, and it returns after both returned, so that the records of the
 * requests and their results are in the record store when the hook returns.
 *
 * The hook gives no result and never rejects: a failure of a request function,
 * and a store or a function that throws, are written to the log with
 * `logEvent`. The alerts that were requested before a failure stay recorded.
 *
 * The `limits` are the seconds of a late receipt and the characters of a
 * display text, which default to 30 seconds and 128 characters. The `blocks`
 * are the blocks of the accounts, which default to no block.
 */
export function createAlertPublisher(
  records: RecordStore,
  registry: SessionRegistry,
  devices: DeviceStore,
  adapters: Map<string, PushSender>,
  revocations: RevocationStore,
  clock: Clock,
  readGroup: (id: string) => Promise<Outcome<GroupRecord>>,
  limits: AlertLimits = DEFAULT_ALERT_LIMITS,
  blocks?: BlockStore,
): (message: MessageRecord) => Promise<void> {
  return async (message: MessageRecord): Promise<void> => {
    try {
      const group = await readGroup(message.groupId);
      if (!group.ok) return;

      const [messageAlerts, offlineAlerts] = await Promise.all([
        requestMessageAlerts(records, registry, devices, adapters, revocations, clock, message, group.value, limits, blocks),
        requestOfflineAlerts(records, registry, devices, adapters, revocations, message, group.value, clock, limits, blocks),
      ]);
      report(message, MESSAGE_ALERT, messageAlerts);
      report(message, OFFLINE_ALERT, offlineAlerts);
    } catch {
      // A store or a function that throws cannot tell whether it requested an alert. The hook of the publish path never rejects.
      logEvent("error", "alert_request_failed", {
        messageId: message.id,
        groupId: message.groupId,
        reason: "unknown",
        detail: "The request of the alerts of the message threw.",
      });
    }
  };
}

/**
 * Requests the message alert of one member of a group on one topic.
 *
 * The alert names the newest pending message of the member in the group and
 * on the topic. A member with an open session, whose late events are the
 * `late` set, gets the alert only when a pending message of the group and the
 * topic is late. The `late` set is `null` for a member without a session,
 * which gets the alert at once. The pending events of the member are read
 * from the `ids` of the queue that the caller listed for all the members.
 */
async function messageAlert(
  records: RecordStore,
  adapters: Map<string, PushSender>,
  { member, device }: Served,
  group: GroupRecord,
  topic: string,
  numbers: Set<number>,
  late: Set<string> | null,
  now: number,
  limits: AlertLimits,
  blocks: BlockStore | undefined,
  ids: readonly string[],
): Promise<Outcome<boolean>> {
  try {
    const waiting = await waitingEvents(records, device.account, member, group.id, topic, now, ids);
    if (!waiting.ok) return waiting;

    const newest = newestMessage(waiting.value, numbers);
    if (newest === null) return success(false);
    if (late !== null && !waiting.value.some((event) => numbers.has(event.number) && late.has(eventId(device.account, member, group.id, event.number)))) {
      // The receipts of the member are not late: it receives the messages on its session.
      return success(false);
    }

    const alert: Alert = {
      kind: MESSAGE_ALERT,
      device,
      groupId: group.id,
      messageId: newest.messageId,
      topic: newest.topic,
      sequence: newest.sequence,
      options: {
        ttlSeconds: secondsUntil(newest.expiresAt, now),
        urgency: URGENCY,
        topic: newest.topic,
      },
    };
    return await requestAlert(records, adapters, alert, now, limits.maxDisplayTextCharacters, blocks, group);
  } catch {
    return unknown(THREW);
  }
}

/** Requests the offline alert of one device of the recipient account that is not a member of the group. */
async function offlineAlert(
  records: RecordStore,
  adapters: Map<string, PushSender>,
  device: DeviceRecord,
  message: MessageRecord,
  group: GroupRecord,
  now: number,
  limits: AlertLimits,
  blocks: BlockStore | undefined,
): Promise<Outcome<boolean>> {
  try {
    const alert: Alert = {
      kind: OFFLINE_ALERT,
      device,
      groupId: group.id,
      messageId: message.id,
      topic: null,
      sequence: null,
      options: {
        ttlSeconds: secondsUntil(message.expiresAt, now),
        urgency: URGENCY,
        topic: null,
      },
    };
    return await requestAlert(records, adapters, alert, now, limits.maxDisplayTextCharacters, blocks, group);
  } catch {
    return unknown(THREW);
  }
}

/**
 * Requests the message alert of one late event of the receipt log.
 *
 * The identifier of a late event is the account, the name of the member, the
 * group and the number of its pending event. The alert is requested once for
 * each device, group and topic of the call.
 */
async function lateAlert(call: LateCall, id: string): Promise<Outcome<boolean>> {
  try {
    const parts = id.split("/");
    const account = parts[0];
    const member = parts[1];
    const groupId = parts[2];
    const number = parts[3];
    if (parts.length !== 4 || account === undefined || member === undefined || groupId === undefined || number === undefined) return success(false);
    if (!/^\d+$/.test(number) || member.startsWith(SERVICE_MEMBER)) return success(false);

    const { records, devices, adapters, revocations, readGroup, now, limits, blocks } = call;
    const pending = await pendingEventOf(records, account, member, groupId, Number(number));
    if (!pending.ok) {
      // A receipt, the expiry or the removal of the device took the event out of the queue after the receipt log listed it.
      if (pending.kind === "failure" && (pending.reason === "not_found" || pending.reason === "invalid")) return success(false);
      return pending;
    }
    // An expired message asks for no alert (MSG-30).
    if (pending.value.expiresAt < now) return success(false);

    const numbers = await once(call.numbers, groupId, () => messageNumbers(records, groupId));
    if (!numbers.ok) return numbers;
    // A late commit or welcome is not a message and gets no alert.
    if (!numbers.value.has(pending.value.number)) return success(false);

    const key = `${account}/${member}/${groupId}/${pending.value.topic}`;
    if (call.served.has(key)) return success(false);
    call.served.add(key);

    const group = await once(call.groups, groupId, () => readGroupOrNull(readGroup, groupId));
    if (!group.ok) return group;
    const record = group.value;
    if (record === null) return success(false);

    const members = await once(call.members, groupId, () => memberDevices(devices, record));
    if (!members.ok) return members;
    const device = members.value.get(member);
    if (device === undefined || device.account !== account) return success(false);

    const revoked = await once(call.revoked, account, () => revocations.isRevoked(account));
    if (!revoked.ok) return revoked;
    if (revoked.value) return success(false);

    const waiting = await waitingEvents(records, account, member, groupId, pending.value.topic, now);
    if (!waiting.ok) return waiting;
    const newest = newestMessage(waiting.value, numbers.value);
    if (newest === null) return success(false);

    const alert: Alert = {
      kind: MESSAGE_ALERT,
      device,
      groupId,
      messageId: newest.messageId,
      topic: newest.topic,
      sequence: newest.sequence,
      options: {
        ttlSeconds: secondsUntil(newest.expiresAt, now),
        urgency: URGENCY,
        topic: newest.topic,
      },
    };
    return await requestAlert(records, adapters, alert, now, limits.maxDisplayTextCharacters, blocks, record);
  } catch {
    return unknown(THREW);
  }
}

/**
 * Sends one alert through the adapter of the platform of its device and
 * records the request with its result.
 *
 * The function gives `true` when it sent the alert through an adapter, and
 * `false` when the device gets no push notification, when the record of the
 * request exists already, and when the message of the alert is gone or
 * expired.
 *
 * The record of the message is read in the turn of the request, after the
 * record of the request was found absent: the payload is built from the
 * display text of that record, and an alert for a message that is gone or
 * expired is not sent. `removeStaleAlertRequests` removes the record of a
 * request in the same turn, so a record that it removed can never lead to a
 * second alert.
 *
 * The payload takes a display text of at most `maxDisplayTextCharacters`
 * characters.
 *
 * An account that blocked the account of the sender of the message gets no
 * push notification for it (MSG-50): the `blocks` store is asked in the turn
 * of the request, after the record of the message was read, and a blocked
 * message leaves no record of a request. The account of the sender is the
 * account that the record of the message keeps, so that the block holds when
 * the sender is no member of the group any more. A record that does not keep
 * it is a record of a message that was written before the account was kept:
 * the account is found in the records of the group, and when it is not found
 * the device gets no push notification if its account blocked any sender. A
 * store that gives no success sends no push notification for the message and
 * gives its failure.
 */
async function requestAlert(
  records: RecordStore,
  adapters: Map<string, PushSender>,
  alert: Alert,
  requestedAt: number,
  maxDisplayTextCharacters: number,
  blocks: BlockStore | undefined,
  group: GroupRecord,
): Promise<Outcome<boolean>> {
  const { device } = alert;
  // A device without a token gets no push notification (PSH-14).
  if (device.token === null) return success(false);
  const adapter = adapters.get(device.platform);
  if (adapter === undefined) return success(false);

  const id = `${device.account}/${device.deviceId}/${alert.messageId}`;
  return oneAtATime(records, id, async () => {
    const known = await records.read(ALERT_REQUEST_RECORD_KIND, id);
    if (known.ok) return success(false);
    if (known.kind !== "failure" || known.reason !== "not_found") return known;

    const stored = await readStoredMessage(records, alert.groupId, alert.messageId);
    if (!stored.ok) return stored;
    // The message is gone or expired: nothing waits, and the request gets no record.
    if (stored.value === null || stored.value.expiresAt < requestedAt) return success(false);

    if (blocks !== undefined) {
      // The account of the sender is the account that the record of the message keeps. A record without it is a record
      // of a message that was written before the account was kept, and the account of its sender is found in the
      // records of the group: a sender that is no member of the group any more has no account that is known.
      let sender = stored.value.senderAccount;
      if (sender === null) {
        const found = await accountOfMember(records, group, stored.value.sender);
        if (!found.ok) return found;
        sender = found.value;
      }
      if (sender !== null) {
        const blocked = await blocks.has(device.account, sender);
        if (!blocked.ok) return blocked;
        if (blocked.value) return success(false);
      } else {
        // The account of the sender is not known: a device whose account blocked any sender gets no push notification for the message.
        const blockedAny = await blocks.hasAny(device.account);
        if (!blockedAny.ok) return blockedAny;
        if (blockedAny.value) return success(false);
      }
    }

    const result = await send(adapter, device, payloadOf(alert, stored.value.displayText, maxDisplayTextCharacters), alert.options);
    const request: AlertRequest = {
      account: device.account,
      deviceId: device.deviceId,
      platform: device.platform,
      alert: alert.kind,
      groupId: alert.groupId,
      messageId: alert.messageId,
      topic: alert.topic,
      sequence: alert.sequence,
      requestedAt,
      ttlSeconds: alert.options.ttlSeconds,
      urgency: alert.options.urgency,
      collapse: alert.options.topic,
      result: result.result,
      reason: result.reason,
      status: result.status,
      retryAfter: result.retryAfter,
    };
    const written = await records.write(ALERT_REQUEST_RECORD_KIND, id, JSON.stringify(request));
    if (!written.ok) return written;
    return success(true);
  });
}

/**
 * Removes the record of one request when the message of the request expired
 * or is gone, and tells whether it removed the record.
 */
async function removeStaleAlertRequest(records: RecordStore, id: string, now: number): Promise<Outcome<boolean>> {
  try {
    const read = await records.read(ALERT_REQUEST_RECORD_KIND, id);
    if (!read.ok) {
      // Another call removed the record after the list.
      if (read.kind === "failure" && read.reason === "not_found") return success(false);
      return read;
    }
    const request = parseAlertRequest(read.value);
    if (request === null) return corruptRequest();

    const stored = await readStoredMessage(records, request.groupId, request.messageId);
    if (!stored.ok) return stored;
    if (stored.value !== null && stored.value.expiresAt >= now) return success(false);

    const removed = await records.remove(ALERT_REQUEST_RECORD_KIND, id);
    if (!removed.ok) return removed;
    return success(true);
  } catch {
    return unknown(THREW);
  }
}

/** Sends one alert and gives the result of the provider, or the result `unknown` when the adapter gives no answer. */
async function send(
  adapter: PushSender,
  device: DeviceRecord,
  payload: PushPayload,
  options: PushOptions,
): Promise<PushResult> {
  try {
    const outcome = await adapter.send(device, payload, options);
    return outcome.ok ? outcome.value : NO_ANSWER;
  } catch {
    // An adapter that throws cannot tell whether the provider got the request.
    return NO_ANSWER;
  }
}

/** The payload of an alert: a message alert with the display text of its message, or an offline alert. */
function payloadOf(alert: Alert, displayText: string | null, maxDisplayTextCharacters: number): PushPayload {
  if (alert.topic === null || alert.sequence === null) return offlineAlertPayload();
  return messageAlertPayload(alert.messageId, alert.topic, alert.sequence, displayText, maxDisplayTextCharacters);
}

/**
 * Reads the display text and the expiry time of the record of a message, and
 * gives `null` when the record store holds no record of the message.
 */
async function readStoredMessage(records: RecordStore, groupId: string, messageId: string): Promise<Outcome<StoredMessage | null>> {
  const read = await records.read(MESSAGE_RECORD_KIND, `${groupId}/${messageId}`);
  if (!read.ok) {
    if (read.kind === "failure" && read.reason === "not_found") return success(null);
    return read;
  }
  const stored = parseStoredMessage(read.value);
  return stored === null ? corruptMessage() : success(stored);
}

/** Reads the devices of the accounts of a group that are members of the group, by the names of the members. */
async function memberDevices(devices: DeviceStore, group: GroupRecord): Promise<Outcome<Map<string, DeviceRecord>>> {
  const wanted = new Set(group.members);
  const members = new Map<string, DeviceRecord>();
  for (const account of group.accounts) {
    const listed = await devices.list(account);
    if (!listed.ok) return listed;
    for (const device of listed.value) {
      if (wanted.has(device.deviceId)) members.set(device.deviceId, device);
    }
  }
  return success(members);
}

/** Tells whether an account is revoked, and remembers the answer of the store for the accounts that it asked before. */
async function isRevoked(
  revocations: RevocationStore,
  known: Map<string, boolean>,
  account: string,
): Promise<Outcome<boolean>> {
  const answer = known.get(account);
  if (answer !== undefined) return success(answer);
  const outcome = await revocations.isRevoked(account);
  if (outcome.ok) known.set(account, outcome.value);
  return outcome;
}

/**
 * Reads the pending events of a member in a group and on a topic whose
 * message did not expire before `now`, in the order of the queue.
 *
 * A message that expired before `now` is not a message that waits. A member
 * without such event gives an empty list. With the `ids` of the queue that
 * `pendingEventIds` gave, only the records of the member in the group are
 * read; without them the function lists the queue and reads the records of
 * the member in every group.
 */
async function waitingEvents(
  records: RecordStore,
  account: string,
  member: string,
  groupId: string,
  topic: string,
  now: number,
  ids?: readonly string[],
): Promise<Outcome<PendingEvent[]>> {
  const pending = ids === undefined ? await pendingEventsOf(records, account, member) : await pendingEventsOfIds(records, ids, account, member, groupId);
  if (!pending.ok) {
    if (pending.kind === "failure" && pending.reason === "not_found") return success([]);
    return pending;
  }
  return success(pending.value.filter((event) => event.groupId === groupId && event.topic === topic && event.expiresAt >= now));
}

/**
 * The newest message of a list of pending events: the event of a message,
 * whose number is in `numbers`, whose sequence number is the greatest.
 */
function newestMessage(events: PendingEvent[], numbers: Set<number>): PendingEvent | null {
  let newest: PendingEvent | null = null;
  for (const event of events) {
    if (!numbers.has(event.number)) continue;
    if (newest === null || event.sequence > newest.sequence) newest = event;
  }
  return newest;
}

/** The numbers of the events of a group that are messages. */
async function messageNumbers(records: RecordStore, groupId: string): Promise<Outcome<Set<number>>> {
  const listed = await openEventLog(records).of(groupId);
  if (!listed.ok) return listed;
  const numbers = new Set<number>();
  for (const event of listed.value) {
    if (event.kind === MESSAGE_EVENT) numbers.add(event.number);
  }
  return success(numbers);
}

/** The identifiers of the pending events whose receipt is late at a time, after `resendSeconds` without a receipt. */
async function lateEvents(records: RecordStore, now: number, resendSeconds: number): Promise<Outcome<Set<string>>> {
  const late = await openReceiptLog(records, resendSeconds).late(now);
  if (!late.ok) return late;
  return success(new Set(late.value));
}

/** Reads the record of a group, and gives `null` when the store holds no group of that identifier. */
async function readGroupOrNull(
  readGroup: (id: string) => Promise<Outcome<GroupRecord>>,
  groupId: string,
): Promise<Outcome<GroupRecord | null>> {
  const read = await readGroup(groupId);
  if (!read.ok) return read.kind === "failure" && read.reason === "not_found" ? success(null) : read;
  return read;
}

/** The answer of a read that a call does once for each key, whatever the number of the late events that name the key. */
function once<T>(answers: Map<string, Promise<Outcome<T>>>, key: string, read: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const known = answers.get(key);
  if (known !== undefined) return known;
  const answer = read();
  answers.set(key, answer);
  return answer;
}

/** The number of the alerts that were sent through an adapter, or the first failure of the devices that were served. */
function settle(outcomes: Outcome<boolean>[]): Outcome<number> {
  let requested = 0;
  let failed: Failure | Unknown | null = null;
  for (const outcome of outcomes) {
    if (outcome.ok) {
      if (outcome.value) requested += 1;
    } else if (failed === null) {
      failed = outcome;
    }
  }
  return failed === null ? success(requested) : failed;
}

/** The identifier of a pending event in the receipt log. */
function eventId(account: string, member: string, groupId: string, number: number): string {
  return `${account}/${member}/${groupId}/${number}`;
}

/** The whole seconds from a time until an expiry time, and never below 0. */
function secondsUntil(expiresAt: number, now: number): number {
  return Math.max(0, Math.floor(expiresAt - now));
}

/** Writes the failure of a request function to the log. */
function report(message: MessageRecord, alert: string, outcome: Outcome<number>): void {
  if (outcome.ok) return;
  const fields: Record<string, unknown> = { alert, messageId: message.id, groupId: message.groupId };
  if (outcome.kind === "failure") {
    fields.reason = outcome.reason;
    fields.detail = outcome.message;
  } else {
    fields.reason = "unknown";
    fields.detail = outcome.cause;
  }
  logEvent("error", "alert_request_failed", fields);
}

/**
 * Runs the steps of one request of an alert one after the other.
 *
 * The entry of a request stays in the map while a step of that request runs,
 * and a later step waits for the step before it. The steps of two requests run
 * at the same time. A step that ends with a failure does not keep the steps
 * behind it from running.
 */
function oneAtATime<T>(records: RecordStore, id: string, step: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const steps = running.get(records) ?? new Map<string, Promise<void>>();
  running.set(records, steps);
  const result = (steps.get(id) ?? Promise.resolve()).then(step);
  const done = result.then(settled, settled);
  steps.set(id, done);
  void done.then(() => {
    // A later step has its own entry, which stays until that step is done.
    if (steps.get(id) === done) steps.delete(id);
  });
  return result;
}

/** The value of a step that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/** The failure of a message that is not a message of the group that a caller gave. */
function mismatch(): ReturnType<typeof failure> {
  return failure("invalid", "The message is not a message of the group.");
}

/** The failure of a record of the kind `message` that is not the record of a message. */
function corruptMessage(): ReturnType<typeof failure> {
  return failure("corrupt", "A record of the kind message of the data directory is not the record of a message.");
}

/** The failure of a record of the kind `alert-request` that is not the record of a request. */
function corruptRequest(): ReturnType<typeof failure> {
  return failure("corrupt", "A record of the kind alert-request of the data directory is not the record of a request.");
}

/** The group and the message of a record of a request, or `null` if the record is not the record of a request. */
function parseAlertRequest(value: string): { groupId: string; messageId: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { groupId, messageId } = parsed;
  if (typeof groupId !== "string" || typeof messageId !== "string") return null;
  return isName(groupId) && isName(messageId) ? { groupId, messageId } : null;
}

/** The display text, the expiry time and the sender of a record of a message, or `null` if the record is not the record of a message. */
function parseStoredMessage(value: string): StoredMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { displayText, expiresAt, sender, senderAccount } = parsed;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  if (typeof sender !== "string" || sender === "") return null;
  if (displayText !== undefined && displayText !== null && typeof displayText !== "string") return null;
  if (senderAccount !== undefined && (typeof senderAccount !== "string" || !isName(senderAccount))) return null;
  // A record without the key, which is a record of a message of today or of a message whose sender gave no display text.
  return { displayText: typeof displayText === "string" ? displayText : null, expiresAt, sender, senderAccount: typeof senderAccount === "string" ? senderAccount : null };
}

/** A name that is a whole segment of the identifier of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
