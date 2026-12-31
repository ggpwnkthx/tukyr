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
 * `/v1/devices`, unless the registration takes the device over: when the
 * token of the registration is exactly the stored token of the holder, the
 * record of the holder and its pending events are removed and the notifier is
 * registered for the new account with status 201. The rule is
 * `resolveHeldIdentifier` of `src/push/devices.ts`, which both registration
 * routes call, so that a browser that keeps its device identifier in local
 * storage can register its subscription under a second account.
 *
 * The route registers a notifier and never a client device. An identifier that
 * the account of the session holds as a client device gets `409 Conflict` with
 * the detail `The device identifier belongs to a client device.` and nothing
 * is written, because a notifier would replace the client device and lose its
 * key packages. A notifier of the account is replaced as before, with status
 * 200.
 *
 * The subscription belongs to one device of one account: a device of another
 * account whose token is the token of the registration is removed from the
 * `DeviceStore`, and `removePendingEventsOfDevice` removes its pending events
 * (PSH-34, PSH-9). The record of the new device is written before the device
 * of the other account is removed, so that a registration that fails later
 * leaves the device of the other account in its account.
 *
 * The registrations of one device identifier take their turn, so that two
 * requests for one identifier cannot both pass the check of the identifier.
 * The turn is `inTurn` of `src/push/turns.ts`, which the registrations and the
 * removals of `/v1/devices` call as well, so a registration of this route and
 * a registration of `/v1/devices` for one identifier at the same moment are
 * ordered against each other.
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
 * `registry` is the registry of the open sessions, the last parameter of
 * `webappRegistration`. The wiring of the gateway process MUST pass it: a
 * registration that takes a device over closes the open sessions of the
 * removed device with `closeSessionsOfDevice` when it gets the registry. A
 * caller that passes no registry registers notifiers as before and closes no
 * session, which leaves the sessions of a device that a takeover removed
 * open.
 *
 * This module writes no subscription, no endpoint and no token to a log. It
 * keeps no state of its own: the turns of the device identifiers belong to
 * `src/push/turns.ts`.
 */

import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { removePendingEventsOfDevice } from "../messaging/queue.ts";
import { deviceAnswer, heldIdentifierProblem, resolveHeldIdentifier } from "../push/devices.ts";
import { checkEndpointBeforeSend, systemDnsLookup, type DnsLookup } from "../push/endpoint.ts";
import { inTurn } from "../push/turns.ts";
import {
  checkSubscription,
  matchDeviceBySubscription,
  parseSubscription,
  subscriptionToken,
  type WebPushSubscription,
} from "../push/subscription.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { SessionRegistry } from "../session/registry.ts";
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

/** The kind of a device that holds key packages. */
const CLIENT = "client";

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
 * 400. A device identifier that another account holds gets status 409, unless
 * the registration takes the device over, and a device identifier that the
 * account holds as a client device gets status 409. A record that cannot be
 * read or written gets status 500, and a route without a record store gets
 * status 503.
 *
 * `records` is the record store over which `devices` was opened, and `lookup`
 * resolves the host of the endpoint of the subscription: the header comment of
 * this module tells what a caller that passes neither gets and why the wiring
 * of the gateway process passes both.
 *
 * `registry` is the registry of the open sessions. The wiring of the gateway
 * process must pass it: a registration that takes a device over closes the
 * open sessions of the removed device when it gets the registry, and a caller
 * without a registry closes no session.
 */
export function webappRegistration(
  router: Router,
  sessions: SigninSessions,
  devices: DeviceStore,
  config: Config,
  records?: RecordStore,
  lookup: DnsLookup = systemDnsLookup,
  registry?: SessionRegistry,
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
    return inTurn(deviceId, () => registerNotifier(account, deviceId, token, devices, records, registry));
  });
}

/**
 * Registers the notifier of an account, one registration of the identifier at a
 * time.
 *
 * The registration first reads the record of the device of its own account: a
 * client device of the account refuses the registration with status 409 before
 * anything is written, because a notifier would replace it and lose its key
 * packages. Then it settles the device identifier with
 * `resolveHeldIdentifier`: a holder of another account refuses the
 * registration with status 409 before anything is written, unless the
 * registration takes the device over. Then it writes the new record and
 * removes the devices of other accounts that hold the token of the new record.
 * A registration that took a device over answers with status 201.
 */
async function registerNotifier(
  account: string,
  deviceId: string,
  token: string,
  devices: DeviceStore,
  records: RecordStore,
  registry: SessionRegistry | undefined,
): Promise<Response> {
  const key = deviceKey(account, deviceId);
  const known = await devices.read(key);
  if (!known.ok && !isMissing(known)) {
    return problem(500, "Internal Server Error", "The record of the device cannot be read.");
  }
  if (known.ok && known.value.kind === CLIENT) {
    return problem(409, "Conflict", "The device identifier belongs to a client device.");
  }

  const held = await resolveHeldIdentifier(devices, records, registry, account, deviceId, token);
  if (!held.ok) return heldIdentifierProblem(held);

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

  return deviceAnswer(held.value === "taken" || !known.ok ? 201 : 200, NOTIFIER, deviceId);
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
