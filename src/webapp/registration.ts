/**
 * The registration of a notifier for the web app.
 *
 * The page of the web app registers a notifier for the account of its sign-in
 * session. It sends a `POST` request to `/v1/webapp/registration` with the
 * cookie `__Host-session` of the session, with the `Origin` header of the
 * gateway and with no connection token. The body is the JSON object
 * `{ "device_id": ..., "platform": "webpush", "token": ... }`, and `token` is
 * the web push subscription as the browser gives it: an object with the keys
 * `endpoint`, `expirationTime` and `keys` (WEB-34, WEB-35, WEB-36).
 *
 * The route reads the session of the cookie from `SigninSessions`. A request
 * without a valid session gets `401 Unauthorized` (WEB-18), and a request whose
 * `Origin` header is not the origin of the gateway gets `403 Forbidden`
 * (WEB-19). The origin of the gateway is the origin of the URL of the request:
 * the gateway serves the web app from its own origin. A request without an
 * `Origin` header is no request of another origin.
 *
 * The subscription of the body goes through `parseSubscription`, then through
 * `checkSubscription` against the allowlist of endpoints of the configuration,
 * and then through `checkEndpointBeforeSend`, which resolves the host of the
 * endpoint. A check that fails gives status 400 and writes nothing. The token
 * of the device is the value of `subscriptionToken`, so that the stored token
 * is the JSON text of the `endpoint` and the `keys` object and of an
 * `expirationTime` that the browser sends, whatever else the body holds
 * (PSH-30).
 *
 * The account of the registration is the account of the sign-in session, and
 * the route registers a notifier for that account only: the platform is
 * `webpush`, the kind is `notifier` and the record holds no key package. A new
 * device identifier of the account gets status 201 and a device identifier that
 * the account knows gets status 200 (WEB-20). The answer is the answer of
 * `deviceAnswer` of `src/push/devices.ts`: `{ "status", "kind", "device_id" }`.
 *
 * A device identifier names one device in the whole gateway. An identifier that
 * another account holds gets `409 Conflict` and writes nothing, as at
 * `/v1/devices`. The subscription belongs to one device of one account: a
 * device of another account whose token is the token of the registration is
 * removed from the `DeviceStore`, and `removePendingEventsOfDevice` removes its
 * pending events (PSH-34, PSH-9). The record of the new device is written
 * before the device of the other account is removed, so that a registration
 * that fails later leaves the device of the other account in its account.
 *
 * The registrations of one device identifier take their turn, so that two
 * requests for one identifier cannot both pass the check of the identifier.
 * The turn is the turn of this module alone: `src/push/devices.ts` keeps the
 * turn of the registrations of `/v1/devices` for itself and exports no
 * function that shares it, so a registration of this route and a registration
 * of `/v1/devices` for one identifier at the same moment are not ordered
 * against each other.
 *
 * The wiring of the gateway process MUST pass the record store and a lookup to
 * `webappRegistration`. They are the two parameters after `config`:
 *
 * - `records` is the `RecordStore` over which `devices` was opened. The route
 *   lists the records of the devices through it, so that it can refuse an
 *   identifier that another account holds, and it removes the pending events
 *   of a device of another account through it. A caller that passes no record
 *   store gets `503 Registration unavailable` for every registration: the
 *   route registers nothing without it, so that no wiring mistake skips the
 *   uniqueness check or the removal of the pending events. The four arguments
 *   of the card stay valid to call, and the route serves nothing until the
 *   record store is passed.
 * - `lookup` resolves the host of the endpoint. A caller that passes no lookup
 *   gets `systemDnsLookup` of `src/push/endpoint.ts`: the check of the
 *   addresses always runs, so a test and the demonstration of M3-S2-T07 pass a
 *   record store and a lookup of their own, which gives the addresses of their
 *   choice, and need no name server. A host that the lookup cannot resolve
 *   gets status 400.
 *
 * This module writes no subscription, no endpoint and no token to a log. It
 * keeps no state besides the turns of the device identifiers that are being
 * registered.
 */

import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { removePendingEventsOfDevice } from "../messaging/queue.ts";
import { deviceAnswer } from "../push/devices.ts";
import { checkEndpointBeforeSend, systemDnsLookup, type DnsLookup } from "../push/endpoint.ts";
import {
  checkSubscription,
  matchDeviceBySubscription,
  parseSubscription,
  subscriptionToken,
  type WebPushSubscription,
} from "../push/subscription.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { DeviceRecord, DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import type { SigninSessions } from "./signin.ts";

/** The path of the registration of a notifier of the web app. */
const REGISTRATION_PATH = "/v1/webapp/registration";

/** The name of the cookie of a sign-in session. */
const SESSION_COOKIE = "__Host-session";

/** The platform of a device whose token is a web push subscription. */
const WEBPUSH_PLATFORM = "webpush";

/** The kind of a device that holds no key package. */
const NOTIFIER = "notifier";

/** The kind of the record of a device in the record store. */
const DEVICE_RECORD_KIND = "device";

/**
 * The requests that wait for their turn, by device identifier.
 *
 * The value of an identifier is the promise that settles when the request
 * that holds the turn has finished. An identifier leaves the map when its
 * last request has finished, so the map holds only the identifiers that are
 * being registered.
 */
const turns = new Map<string, Promise<void>>();

/** The registration of a notifier, as the body of the request gives it. */
interface WebAppRegistration {
  deviceId: string;
  subscription: WebPushSubscription;
}

/**
 * Adds the route `POST /v1/webapp/registration` to the router.
 *
 * A request without a valid sign-in session gets status 401, and a request
 * whose `Origin` header is not the origin of the gateway gets status 403. A
 * body that is no registration, a subscription that fails a check and an
 * endpoint whose host resolves to an address that is not public get status
 * 400. A device identifier that another account holds gets status 409. A
 * record that cannot be read or written gets status 500, and a route without
 * a record store gets status 503.
 *
 * `records` is the record store over which `devices` was opened, and `lookup`
 * resolves the host of the endpoint of the subscription: the header comment of
 * this module tells what a caller that passes neither gets and why the wiring
 * of the gateway process passes both.
 */
export function webappRegistration(
  router: Router,
  sessions: SigninSessions,
  devices: DeviceStore,
  config: Config,
  records?: RecordStore,
  lookup: DnsLookup = systemDnsLookup,
): void {
  router.add("POST", REGISTRATION_PATH, async (request) => {
    const id = sessionId(request);
    const session = id === null ? null : sessions.get(id);
    if (session === null) {
      return problem(401, "Unauthorized", "The sign-in session is absent or not valid.");
    }

    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) {
      return problem(403, "Forbidden", "The origin of the request is not the origin of the gateway.");
    }

    if (records === undefined) {
      return problem(503, "Registration unavailable", "The gateway has no record store for the registration of the web app.");
    }

    const parsed = parseRegistration(await request.text());
    if (!parsed.ok) {
      return problem(400, "Bad Request", parsed.kind === "failure" ? parsed.message : parsed.cause);
    }
    const { deviceId, subscription } = parsed.value;

    // The subscription is checked before anything is written: a subscription
    // that fails a check gets status 400 and stores no device.
    const checked = checkSubscription(subscription, config.webpushEndpointAllowlist);
    if (!checked.ok) return problem(400, "Invalid subscription", detail(checked));
    const endpoint = await checkEndpointBeforeSend(subscription, config.webpushEndpointAllowlist, lookup);
    if (!endpoint.ok) return endpointProblem(endpoint);

    const token = subscriptionToken(subscription);
    const account = session.account;
    return inTurn(deviceId, () => registerNotifier(account, deviceId, token, devices, records));
  });
}

/**
 * Registers the notifier of an account, one registration of the identifier at a
 * time.
 *
 * The registration first looks for an account that already holds the device
 * identifier. A holder of another account refuses the registration with status
 * 409 before anything is written. Then the registration reads the record of
 * the device, writes the new record, and removes the devices of other accounts
 * that hold the token of the new record.
 */
async function registerNotifier(
  account: string,
  deviceId: string,
  token: string,
  devices: DeviceStore,
  records: RecordStore,
): Promise<Response> {
  const keys = await records.list(DEVICE_RECORD_KIND);
  // A store whose keys cannot be listed refuses the registration: it cannot
  // tell whether the identifier belongs to another account.
  if (!keys.ok) return problem(500, "Internal Server Error", "The records of the devices cannot be read.");
  if (keys.value.some((key) => isHeldByAnotherAccount(key, account, deviceId))) {
    return problem(409, "Conflict", "The device identifier belongs to another account.");
  }

  const key = deviceKey(account, deviceId);
  const known = await devices.read(key);
  if (!known.ok && !isMissing(known)) {
    return problem(500, "Internal Server Error", "The record of the device cannot be read.");
  }

  const record: DeviceRecord = {
    account,
    deviceId,
    platform: WEBPUSH_PLATFORM,
    kind: NOTIFIER,
    token,
    keyPackages: [],
  };
  const saved = await devices.save(record);
  if (!saved.ok) return problem(500, "Internal Server Error", "The record of the device cannot be written.");

  // One holder is removed at a time, until no device of another account holds
  // the token.
  for (;;) {
    const matched = await matchDeviceBySubscription(devices, token, account);
    if (!matched.ok) return problem(500, "Internal Server Error", "The devices of a token cannot be read.");
    const other = matched.value;
    if (other === null) break;
    const removed = await devices.remove(deviceKey(other.account, other.deviceId));
    if (!removed.ok) return problem(500, "Internal Server Error", "A device of another account cannot be removed.");
    const events = await removePendingEventsOfDevice(records, other.account, other.deviceId);
    if (!events.ok) {
      return problem(500, "Internal Server Error", "The pending events of a device of another account cannot be removed.");
    }
  }

  return deviceAnswer(known.ok ? 200 : 201, NOTIFIER, deviceId);
}

/**
 * Reads the registration from the text of the body.
 *
 * The device identifier is a string that is not empty and holds no `/`, the
 * platform is `webpush` and the token is the subscription as an object. The
 * subscription is read by `parseSubscription`, which keeps the `endpoint`, the
 * `expirationTime` and the `keys` of the object and leaves out every other
 * field. A body that is no JSON object, an identifier that is not valid and a
 * platform that is not `webpush` give a failure with the reason `invalid`.
 */
function parseRegistration(text: string): Outcome<WebAppRegistration> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid("The body of the registration is not JSON.");
  }
  if (!isRecord(parsed)) return invalid("The body of the registration is not a JSON object.");

  const { device_id: deviceId, platform, token } = parsed;
  if (typeof deviceId !== "string" || deviceId === "" || deviceId.includes("/")) {
    return invalid("The device identifier of the registration is not valid.");
  }
  if (platform !== WEBPUSH_PLATFORM) return invalid("The platform of the registration is not webpush.");
  if (!isRecord(token)) return invalid("The token of the registration is not a web push subscription.");

  const subscription = parseSubscription(JSON.stringify(token));
  if (!subscription.ok) return failure("invalid", detail(subscription));
  return success({ deviceId, subscription: subscription.value });
}

/**
 * Gives the problem of a registration whose endpoint check failed.
 *
 * A host that resolves to a private, loopback or link-local address, or to
 * something that is no IP address, gets status 400 with the title `Blocked
 * endpoint`. A lookup that cannot resolve the host gets status 400 as well,
 * with the title `Unresolved endpoint`: the check of the endpoint failed, and
 * the registration writes nothing.
 */
function endpointProblem(checked: Failure | Unknown): Response {
  if (checked.kind === "failure" && (checked.reason === "blocked" || checked.reason === "address")) {
    return problem(400, "Blocked endpoint", checked.message);
  }
  return problem(400, "Unresolved endpoint", "The host of the endpoint of the subscription cannot be resolved.");
}

/**
 * Runs a step after the steps that wait for the same device identifier.
 *
 * The step runs whether the step before it succeeded or failed, so a
 * registration that threw does not hold up the registrations behind it.
 *
 * The turn of an identifier is a promise that never rejects, so a step that
 * throws settles its turn at once for the steps behind it.
 */
async function inTurn<T>(deviceId: string, step: () => Promise<T>): Promise<T> {
  const before = turns.get(deviceId) ?? Promise.resolve();
  const result = before.then(step, step);
  const finished = result.then(
    () => undefined,
    () => undefined,
  );
  turns.set(deviceId, finished);
  try {
    return await result;
  } finally {
    // The identifier leaves the map when no request waits behind this one.
    if (turns.get(deviceId) === finished) turns.delete(deviceId);
  }
}

/**
 * The identifier of the session of the cookie `__Host-session` of a request, or `null`.
 *
 * A request without the header `Cookie`, without that cookie, or with an empty
 * value for it names no session. A browser sends several cookies in one header,
 * so every pair of the header is read.
 */
function sessionId(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (header === null) return null;
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator === -1 || pair.slice(0, separator).trim() !== SESSION_COOKIE) continue;
    const value = pair.slice(separator + 1).trim();
    return value === "" ? null : value;
  }
  return null;
}

/**
 * Tells whether the key of a record of a device is the key of the device
 * identifier in an account other than the given account.
 *
 * The key of a device is `<account>/<deviceId>`, and neither part holds the
 * character `/`. A key with another shape is not the key of a device.
 */
function isHeldByAnotherAccount(key: string, account: string, deviceId: string): boolean {
  const parts = key.split("/");
  return parts.length === 2 && parts[0] !== account && parts[1] === deviceId;
}

/** The key of the record of a device: the account, the character `/` and the device identifier. */
function deviceKey(account: string, deviceId: string): string {
  return `${account}/${deviceId}`;
}

/** Tells whether the outcome is the failure of a record that does not exist. */
function isMissing(outcome: Outcome<unknown>): boolean {
  return outcome.kind === "failure" && outcome.reason === "not_found";
}

function invalid(message: string): Failure {
  return failure("invalid", message);
}

/** The detail of the problem of an outcome that is not a success. */
function detail(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
