/**
 * The results of a provider and the retries of a push notification.
 *
 * A provider answers a request of a push notification with a status, or it
 * sends no answer. This module gives each answer its result and its reason
 * (PSH-24) and sends a push notification again when the answer allows it:
 *
 * - `classifyAnswer` maps the status of an answer to a `PushResult` as table 2
 *   of the push specification gives it.
 * - `createRetryPlan` gives the plan of the retries of one push notification:
 *   the delays 1, 2, 4, 8 and 16 seconds, or the delays that its caller gives.
 * - `sendWithRetries` sends one push notification through a `PushSender` and
 *   retries it, and it removes the device whose provider answers with the
 *   reason `unregistered` (PSH-25).
 * - `withRetries` wraps a `PushSender` into a `PushSender` that sends with
 *   retries, so that the gateway puts the adapter of a platform into the map
 *   of the adapters of `src/push/fallback.ts`.
 *
 * ## The result of an answer
 *
 * The result of a push notification is `sent`, `rejected` or `unknown`, and a
 * rejected answer has a reason: `unregistered`, `rate_limited`, `rejected` or
 * `error`. An answer without a status is an answer that never came, and its
 * result is `unknown` with no reason.
 *
 * ## The retries
 *
 * The gateway tries again when the result is `unknown` or the reason is
 * `error`, after 1, 2, 4, 8 and 16 seconds (PSH-27), and it stops after the
 * fifth retry (PSH-28). A rate-limited answer waits for the seconds of its
 * `Retry-After` header instead of the delay of the plan (PSH-29) and counts
 * toward the five retries. An answer 429 without that header, or with a value
 * that is not a number of seconds that is not below 0, waits for the delay of
 * the plan. The reason `rejected` ends the retries at once (PSH-26), and so
 * does every other result that this module does not know.
 *
 * The retries end as well when the message is expired (MSG-30): the first
 * attempt is always sent, and a later attempt is sent only when the seconds
 * that the waits asked for so far and the next wait together stay below
 * `options.ttlSeconds`, the seconds until the message expires at the first
 * attempt. A wait that would reach or pass that value is not made, and the
 * function gives the last answer. A retry that would come after a
 * `Retry-After` of a day is neither waited for nor sent.
 *
 * Each attempt after the first gets a copy of the options whose `ttlSeconds`
 * is `options.ttlSeconds` less the seconds that the waits asked for, so that
 * the `TTL` header of a retry holds the seconds that are left (PSH-43). The
 * object of the caller is not changed.
 *
 * `sendWithRetries` calls the sender once for each attempt, so the sender runs
 * its check of the endpoint again before each request. A sender that gives a
 * failure or an unknown, or that throws, gave no answer of a provider: the
 * attempt has the result `unknown` with no reason and is retried.
 *
 * The function awaits every wait and every request: it returns when the push
 * notification has its final result, and it starts no timer of its own. The
 * `sleep` of the caller waits, so the retries of one push notification delay
 * no other push notification. The function keeps no state between two calls
 * and counts the retries of each call on its own, so two push notifications
 * that run at the same time do not delay each other even when they share one
 * plan. The plan keeps the number of the retry that was started last, and the
 * number is 0 again when the function returns: a second push notification
 * starts again at the first delay, whatever plan it gets.
 *
 * ## The removal of a device
 *
 * The reason `unregistered` removes the registration of the device and its
 * pending events. The retries of a push notification can last more than 31
 * seconds, and the device can register again with another token in that time,
 * so the removal reads the record of the device first and removes the device
 * only when the stored record still holds the token that this push
 * notification used. A device that registered again with another token stays,
 * and its pending events stay. A device that registered again with the same
 * token is removed, because the provider does not know that token any more.
 *
 * The read and the removal run in the turn of the device identifier
 * (`inTurn` of `src/push/turns.ts`), which the registration routes use as
 * well, so a registration cannot write the record of the device between the
 * read and the removal. The removal takes the record of the device first and
 * then its pending events, as the route `DELETE /v1/devices/{device_id}`
 * does. A device whose record is gone already has nothing to remove.
 *
 * A store that fails, or that cannot tell whether it removed the device, ends
 * the function with that outcome, and the function writes one line to the log
 * with the account, the device identifier and the reason of the failure. The
 * line holds no device token, and the module writes no other line.
 *
 * ## The deviation from the task card
 *
 * The task card M3-S1-T03 gives `sendWithRetries` six parameters and no
 * store, although its step 6 and its test PSH-25 require the function to
 * remove the device from the `DeviceStore` and to call
 * `removePendingEventsOfDevice`. The seventh parameter `stores` of this
 * module closes that gap: the six parameters of the card keep their order and
 * their names, and `stores` is required. The decision was taken with the
 * orchestrator of the build, and no other card of the sprint names
 * `sendWithRetries`.
 */

import { DEFAULT_PUSH_RETRY_DELAYS_SECONDS } from "../config.ts";
import { logEvent } from "../logger.ts";
import { removePendingEventsOfDevice } from "../messaging/queue.ts";
import { success, type Outcome } from "../result.ts";
import type { DeviceRecord, DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import type { PushOptions, PushResult, PushSender } from "./fallback.ts";
import type { PushPayload } from "./payload.ts";
import { inTurn } from "./turns.ts";

/** The result of an attempt whose sender gave no answer of a provider. */
const NO_ANSWER: PushResult = Object.freeze({ result: "unknown", reason: null, status: null, retryAfter: null });

/** The stores that the removal of a device reads and writes. */
export interface ResultStores {
  devices: DeviceStore;
  records: RecordStore;
}

/** The plan of the retries of one push notification. */
export interface RetryPlan {
  /** The delays between the attempts, in seconds. */
  delays: number[];
  /** The number of the retry that was started last, and 0 while no retry is on its way. */
  attempt: number;
}

/**
 * Gives the result and the reason of an answer of a provider.
 *
 * A status from 200 to 299 gives the result `sent`. The statuses 404 and 410
 * give `rejected` with the reason `unregistered`, the status 429 gives
 * `rate_limited`, the statuses 400, 401, 403, 405 and 413 give `rejected`,
 * and a status from 500 to 599 gives `error`. Every other status gives
 * `rejected` with the reason `rejected`.
 *
 * A request without an answer, `status` `null`, gives the result `unknown`
 * with no reason, no status and no `Retry-After`. The `retryAfter` of an
 * answer is kept as it is given.
 */
export function classifyAnswer(status: number | null, retryAfter: number | null): PushResult {
  if (status === null) return { result: "unknown", reason: null, status: null, retryAfter: null };
  const reason = reasonOf(status);
  return { result: reason === null ? "sent" : "rejected", reason, status, retryAfter };
}

/**
 * Creates the plan of the retries of one push notification.
 *
 * The delays are `delays` seconds: the setting `PUSH_RETRY_DELAYS_SECONDS` of
 * the configuration, which defaults to 1, 2, 4, 8 and 16 seconds. The number
 * of the delays is the number of the retries.
 */
export function createRetryPlan(delays: readonly number[] = DEFAULT_PUSH_RETRY_DELAYS_SECONDS): RetryPlan {
  return { delays: [...delays], attempt: 0 };
}

/**
 * Sends one push notification through a sender and retries it, and gives the
 * final result of the provider.
 *
 * The function sends one request and tries again when the result is `unknown`
 * or the reason is `error`, after the delays of the `plan`. It stops after
 * the last delay of the plan, so after the fifth retry of a plan that
 * `createRetryPlan` gave. A rate-limited answer waits for the seconds of its
 * `Retry-After` header. The reason `rejected` ends the retries after the
 * first answer.
 *
 * The retries end when the next wait would reach or pass `options.ttlSeconds`:
 * the function waits no longer and sends no further request, and it gives the
 * last answer. The first attempt is always sent. Every attempt after the first
 * gets a copy of `options` whose `ttlSeconds` is `options.ttlSeconds` less the
 * seconds that the waits asked for, and `options` itself is not changed.
 *
 * The reason `unregistered` removes the device from `stores.devices` and its
 * pending events from `stores.records`, when the stored record still holds
 * the token of `device`. A store that fails ends the function with that
 * failure, and the function writes one line to the log.
 *
 * The `sleep` waits for the given seconds. The function returns when the push
 * notification has its final result, and it rejects when `sleep` rejects.
 */
export async function sendWithRetries(
  sender: PushSender,
  device: DeviceRecord,
  payload: PushPayload,
  options: PushOptions,
  plan: RetryPlan,
  sleep: (seconds: number) => Promise<void>,
  stores: ResultStores,
): Promise<Outcome<PushResult>> {
  const delays = [...plan.delays];
  let retries = 0;
  // The seconds that the waits of this push notification asked for, and the options of the next request.
  let waited = 0;
  let next = options;
  try {
    for (;;) {
      // The sender checks the endpoint again before each request, so every attempt runs that check.
      const answer = await sendOnce(sender, device, payload, next);

      const retryable = answer.result === "unknown" || answer.reason === "error" || answer.reason === "rate_limited";
      if (!retryable) {
        if (answer.result === "rejected" && answer.reason === "unregistered") {
          return removeUnregisteredDevice(device, answer, stores);
        }
        return success(answer);
      }

      const delay = delays[retries];
      if (delay === undefined) return success(answer);
      // The message is expired when the next wait is over: the function gives the last answer without a wait and without a request (MSG-30).
      const wait = waitOf(answer, delay);
      if (waited + wait >= options.ttlSeconds) return success(answer);
      retries += 1;
      plan.attempt = retries;
      await sleep(wait);
      waited += wait;
      // A copy of the options of the caller: the request carries the seconds that are left (PSH-43).
      next = { ...options, ttlSeconds: options.ttlSeconds - waited };
    }
  } finally {
    // A second push notification starts again at the first delay.
    plan.attempt = 0;
  }
}

/**
 * Wraps a sender into a sender that sends with retries.
 *
 * Every push notification gets a new plan from `createRetryPlan`, so each one
 * starts at the first delay. The result of a push notification is the outcome
 * of `sendWithRetries`. The delays of the plan are `delays` seconds, which
 * default to 1, 2, 4, 8 and 16 seconds.
 */
export function withRetries(
  sender: PushSender,
  sleep: (seconds: number) => Promise<void>,
  stores: ResultStores,
  delays: readonly number[] = DEFAULT_PUSH_RETRY_DELAYS_SECONDS,
): PushSender {
  return {
    send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> {
      return sendWithRetries(sender, device, payload, options, createRetryPlan(delays), sleep, stores);
    },
  };
}

/** The reason of a status of a provider, or `null` for a status that says that the provider accepted the request. */
function reasonOf(status: number): string | null {
  if (status >= 200 && status <= 299) return null;
  if (status === 404 || status === 410) return "unregistered";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "error";
  // The statuses 400, 401, 403, 405 and 413 and every other status.
  return "rejected";
}

/** The seconds that an attempt waits before the next one. */
function waitOf(answer: PushResult, delay: number): number {
  if (answer.reason !== "rate_limited") return delay;
  const retryAfter = answer.retryAfter;
  if (retryAfter === null || !Number.isFinite(retryAfter) || retryAfter < 0) return delay;
  return retryAfter;
}

/** Sends one request and gives the result of the provider, or the result `unknown` when the sender gives no answer. */
async function sendOnce(
  sender: PushSender,
  device: DeviceRecord,
  payload: PushPayload,
  options: PushOptions,
): Promise<PushResult> {
  try {
    const outcome = await sender.send(device, payload, options);
    return outcome.ok ? outcome.value : NO_ANSWER;
  } catch {
    // A sender that throws cannot tell whether the provider got the request.
    return NO_ANSWER;
  }
}

/**
 * Removes the device whose provider answered with the reason `unregistered`,
 * when the stored record still holds the token of the push notification, and
 * gives the result of the provider.
 */
async function removeUnregisteredDevice(
  device: DeviceRecord,
  answer: PushResult,
  stores: ResultStores,
): Promise<Outcome<PushResult>> {
  const outcome = await inTurn(device.deviceId, () => removeDeviceWithToken(device, stores));
  if (!outcome.ok) {
    // The line holds the account and the device identifier, and no device token.
    const fields: Record<string, unknown> = { account: device.account, deviceId: device.deviceId };
    if (outcome.kind === "failure") {
      fields.reason = outcome.reason;
      fields.detail = outcome.message;
    } else {
      fields.reason = "unknown";
      fields.detail = outcome.cause;
    }
    logEvent("error", "push_device_removal_failed", fields);
    return outcome;
  }
  return success(answer);
}

/** Removes the record of the device and its pending events, when the record still holds the token of the push notification. */
async function removeDeviceWithToken(device: DeviceRecord, stores: ResultStores): Promise<Outcome<void>> {
  const key = `${device.account}/${device.deviceId}`;
  const stored = await stores.devices.read(key);
  if (!stored.ok) {
    // A device whose record is gone has nothing to remove: another removal took it while this push notification was on its way.
    if (stored.kind === "failure" && stored.reason === "not_found") return success(undefined);
    return stored;
  }
  // The device registered again with another token: the provider does not know that token, and the device stays.
  if (stored.value.token !== device.token) return success(undefined);

  const removed = await stores.devices.remove(key);
  if (!removed.ok) return removed;
  const events = await removePendingEventsOfDevice(stores.records, device.account, device.deviceId);
  if (!events.ok) return events;
  return success(undefined);
}
