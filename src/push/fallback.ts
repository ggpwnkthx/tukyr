/**
 * The push fallback of a message.
 *
 * A device without an open session cannot receive a message on a session, so
 * the gateway requests a push notification for the message. This module
 * requests both kinds of push notification and records every request:
 *
 * - `requestMessageAlerts` requests a message alert for every member of the
 *   group of a message that has no session (MSG-37) and for a member whose
 *   receipt is late (MSG-47). A member gets one message alert for the newest
 *   pending message of the topic of the message (PSH-20).
 * - `requestOfflineAlerts` requests an offline alert for every device of the
 *   recipient account that is not a member of the group (MSG-38, PSH-52).
 * - `createAlertPublisher` is the hook of the publish path: it reads the group
 *   of a new message and calls both functions.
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
 * the payload from the identifiers of a message only, and the application
 * message is in no field that they read.
 *
 * The options of a request hold the time to live as the whole seconds until
 * the expiry time of the message and never below 0, the urgency `high`, and
 * the topic of a message alert as the collapse identifier. An offline alert
 * has no collapse identifier.
 *
 * ## The record of a request
 *
 * One request is one record of the `RecordStore` with the kind `alert-request`
 * and the identifier `<account>/<deviceId>/<messageId>`. The record holds the
 * device, the alert, the message, the options and the result of the provider,
 * and it holds no device token. A request whose record exists is not sent a
 * second time, so one message gives one alert of each kind to one device, and
 * two calls for the same alert run one after the other.
 *
 * The result of a request is the `PushResult` of the adapter. An adapter that
 * gives a failure or an unknown, or that throws, gave no answer of a provider,
 * so the record holds the result `unknown` with no reason.
 *
 * ## The late receipt
 *
 * A member with an open session receives the message on its session and gets a
 * message alert only when its receipt is late: the receipt log of
 * `src/messaging/delivery.ts` holds a send for the newest pending message of
 * the member and no receipt, and 30 seconds passed since that send.
 *
 * The module starts no timer. A caller requests the alerts of a message again
 * when the receipt of one of its events is late, for example for every
 * identifier of `openReceiptLog(records).due(clock.now())`, and the record of
 * the request keeps the alert from being sent a second time.
 *
 * ## What the module reads and writes
 *
 * The module reads the devices of the accounts of the group, the pending
 * events of the members, the receipt log and its own records. It writes the
 * records of its requests and no other record. No record holds a device token.
 * The only line that the module writes to a log is the failure of a request
 * function, and that line holds identifiers and no device token. A failure of
 * a store ends a function with that failure, and the requests that were sent
 * before it stay recorded.
 */

import { systemClock, type Clock } from "../clock.ts";
import type { GroupRecord } from "../groups/groups.ts";
import { logEvent } from "../logger.ts";
import { openReceiptLog } from "../messaging/delivery.ts";
import type { MessageRecord } from "../messaging/publish.ts";
import { pendingEventsOf, type PendingEvent } from "../messaging/queue.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { SessionRegistry } from "../session/registry.ts";
import type { DeviceRecord, DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import type { RevocationStore } from "../store/revocations.ts";
import { checkDisplayText, messageAlertPayload, offlineAlertPayload, type PushPayload } from "./payload.ts";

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

/** The kind of the record of a request of a push notification in the record store. */
const ALERT_REQUEST_RECORD_KIND = "alert-request";

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The urgency of every alert, so that the provider delivers it at once. */
const URGENCY = "high";

/** The kind of an alert that names its message. */
const MESSAGE_ALERT = "message";

/** The kind of an alert that tells a device outside the group that a message waits. */
const OFFLINE_ALERT = "offline";

/** The result of a request whose adapter gave no answer of a provider. */
const NO_ANSWER: PushResult = Object.freeze({ result: "unknown", reason: null, status: null, retryAfter: null });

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
  topic: string | null;
  sequence: number | null;
  payload: PushPayload;
  options: PushOptions;
}

/** The requests of one alert that run at this moment, by record store and by identifier of the request. */
const running = new WeakMap<RecordStore, Map<string, Promise<void>>>();

/**
 * Requests a message alert for every member of the group of a message that
 * has no session and for every member whose receipt is late, and gives the
 * number of the requests that it sent through an adapter.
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
 * or that expired. A member with an open session gets an alert only when the
 * receipt of that newest message is late.
 *
 * A message whose group is not the `group` gives
 * `failure("invalid", "The message is not a message of the group.")`.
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
): Promise<Outcome<number>> {
  if (message.groupId !== group.id) return mismatch();

  const now = clock.now();
  const members = await memberDevices(devices, group);
  if (!members.ok) return members;

  const revoked = new Map<string, boolean>();
  let late: Set<string> | null = null;
  let requested = 0;
  for (const member of new Set(group.members)) {
    // A service holds no device and gets no push notification.
    if (member.startsWith(SERVICE_MEMBER)) continue;
    const device = members.value.get(member);
    if (device === undefined) continue;

    const accountRevoked = await isRevoked(revocations, revoked, device.account);
    if (!accountRevoked.ok) return accountRevoked;
    if (accountRevoked.value) continue;

    const newest = await newestPendingEvent(records, device.account, member, group.id, message.topic, now);
    if (!newest.ok) return newest;
    if (newest.value === null) continue;

    if (registry.ofDevice(device.account, member).length > 0) {
      if (late === null) {
        const due = await lateEvents(records, now);
        if (!due.ok) return due;
        late = due.value;
      }
      if (!late.has(eventId(device.account, member, group.id, newest.value.number))) continue;
    }

    // The record of a message holds no display text, so the display text of every message of this build is `null`:
    // the check accepts it, and the alert carries the generic text (PSH-22).
    const display = checkDisplayText(null);
    const displayText = display.ok ? display.value : null;

    const alert: Alert = {
      kind: MESSAGE_ALERT,
      device,
      groupId: group.id,
      messageId: newest.value.messageId,
      topic: newest.value.topic,
      sequence: newest.value.sequence,
      payload: messageAlertPayload(newest.value.messageId, newest.value.topic, newest.value.sequence, displayText),
      options: {
        ttlSeconds: secondsUntil(newest.value.expiresAt, now),
        urgency: URGENCY,
        topic: newest.value.topic,
      },
    };
    const sent = await requestAlert(records, adapters, alert, now);
    if (!sent.ok) return sent;
    if (sent.value) requested += 1;
  }
  return success(requested);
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
 * A device outside the group cannot receive the message on a session, so an
 * open session does not keep the offline alert from it (MSG-38). The registry
 * of the sessions is a parameter of this function for the symmetry with
 * `requestMessageAlerts`, and this function does not read it.
 *
 * The function takes no clock. It reads the clock of the process for the time
 * to live of an alert and for the time of its record.
 *
 * A message whose group is not the `group` gives
 * `failure("invalid", "The message is not a message of the group.")`.
 */
export async function requestOfflineAlerts(
  records: RecordStore,
  registry: SessionRegistry,
  devices: DeviceStore,
  adapters: Map<string, PushSender>,
  revocations: RevocationStore,
  message: MessageRecord,
  group: GroupRecord,
): Promise<Outcome<number>> {
  if (message.groupId !== group.id) return mismatch();

  const recipientRevoked = await revocations.isRevoked(message.recipient);
  if (!recipientRevoked.ok) return recipientRevoked;
  if (recipientRevoked.value) return success(0);

  const listed = await devices.list(message.recipient);
  if (!listed.ok) return listed;

  const members = new Set(group.members);
  const now = systemClock().now();
  let requested = 0;
  for (const device of listed.value) {
    if (members.has(device.deviceId)) continue;

    const alert: Alert = {
      kind: OFFLINE_ALERT,
      device,
      groupId: group.id,
      messageId: message.id,
      topic: null,
      sequence: null,
      payload: offlineAlertPayload(),
      options: {
        ttlSeconds: secondsUntil(message.expiresAt, now),
        urgency: URGENCY,
        topic: null,
      },
    };
    const sent = await requestAlert(records, adapters, alert, now);
    if (!sent.ok) return sent;
    if (sent.value) requested += 1;
  }
  return success(requested);
}

/**
 * Creates the hook that requests the alerts of a new message.
 *
 * The hook reads the group of the message with `readGroup`. A message whose
 * group cannot be read gets no alert, and so a message that has no group.
 * Then the hook calls `requestMessageAlerts` and `requestOfflineAlerts`, and it
 * returns after both returned, so that the records of the requests and their
 * results are in the record store when the hook returns.
 *
 * The hook gives no result and never rejects: a failure of a request function,
 * and a store or a function that throws, are written to the log with
 * `logEvent`. The alerts that were requested before a failure stay recorded.
 */
export function createAlertPublisher(
  records: RecordStore,
  registry: SessionRegistry,
  devices: DeviceStore,
  adapters: Map<string, PushSender>,
  revocations: RevocationStore,
  clock: Clock,
  readGroup: (id: string) => Promise<Outcome<GroupRecord>>,
): (message: MessageRecord) => Promise<void> {
  return async (message: MessageRecord): Promise<void> => {
    try {
      const group = await readGroup(message.groupId);
      if (!group.ok) return;

      const messageAlerts = await requestMessageAlerts(records, registry, devices, adapters, revocations, clock, message, group.value);
      const offlineAlerts = await requestOfflineAlerts(records, registry, devices, adapters, revocations, message, group.value);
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
 * Sends one alert through the adapter of the platform of its device and
 * records the request with its result.
 *
 * The function gives `true` when it sent the alert through an adapter, and
 * `false` when the device gets no push notification or when the record of the
 * request exists already.
 */
async function requestAlert(
  records: RecordStore,
  adapters: Map<string, PushSender>,
  alert: Alert,
  requestedAt: number,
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

    const result = await send(adapter, device, alert.payload, alert.options);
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
 * Reads the newest pending message of a member in a group and on a topic: the
 * pending event whose sequence number is the greatest.
 *
 * A message that expired before `now` is not a message that waits, so it is
 * not the newest message. A member without such event gives `null`.
 */
async function newestPendingEvent(
  records: RecordStore,
  account: string,
  member: string,
  groupId: string,
  topic: string,
  now: number,
): Promise<Outcome<PendingEvent | null>> {
  const pending = await pendingEventsOf(records, account, member);
  if (!pending.ok) {
    if (pending.kind === "failure" && pending.reason === "not_found") return success(null);
    return pending;
  }

  let newest: PendingEvent | null = null;
  for (const event of pending.value) {
    if (event.groupId !== groupId || event.topic !== topic) continue;
    if (event.expiresAt < now) continue;
    if (newest === null || event.sequence > newest.sequence) newest = event;
  }
  return success(newest);
}

/** The identifiers of the pending events whose receipt is late at a time. */
async function lateEvents(records: RecordStore, now: number): Promise<Outcome<Set<string>>> {
  const due = await openReceiptLog(records).due(now);
  if (!due.ok) return due;
  return success(new Set(due.value));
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
