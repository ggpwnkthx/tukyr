/**
 * The registration of a device.
 *
 * A client registers its device with a `POST` request to `/v1/devices`. The
 * request carries the connection token in the `Authorization` header and a
 * proof of possession in the `DPoP` header. Its body is a JSON object with the
 * keys `device_id`, `platform` and `token`, and a client device also sends the
 * key `key_packages`.
 *
 * The account of a registration is the subject of the connection token. A
 * registration with a new device identifier creates the device and answers
 * with status 201, and a registration with a device identifier that the
 * account knows replaces the record of the device and answers with status 200.
 *
 * A device identifier names one device in the whole gateway: a session names
 * its member by the bare device identifier and a group lists its members by
 * the same identifier, so a device identifier that two accounts share would
 * name two devices (PSH-33). A registration whose device identifier is already
 * registered to another account gets status 409 and writes nothing. The check
 * comes before every write and before the step that removes the devices of
 * other accounts, and it holds for every platform, the platform `none`
 * included.
 *
 * A device token belongs to one device of one account: a registration whose
 * token is the token of a device of another account removes that device and
 * its pending events. The record of the new device is written before the
 * device of the other account is removed, so that a failed registration leaves
 * the device of the other account in its account.
 *
 * A tokenless device is a device of the platform `none`, and it sends no
 * token. Its record comes from `tokenlessRecord`, which holds no device token,
 * so its registration looks for no holder of a token: it removes no device of
 * another account and it replaces no device token of another device. The
 * platform `none` needs no adapter, and the registration reads no allowlist of
 * endpoints for it, because a tokenless device has no endpoint.
 *
 * A removal is a `DELETE` request to `/v1/devices/{device_id}` and it takes
 * the record, the sessions and the pending events of the device. `removeDevice`
 * adds that route, the only route of the gateway whose purpose is the removal
 * of a device. A removal names the device of the account of its connection
 * token: a device of another account is unknown to it.
 *
 * A device of the platform `webpush` sends a web push subscription as its
 * token. The registration parses the subscription, checks it against the
 * allowlist of endpoints of the configuration and stores the token that the
 * subscription module gives. A subscription that fails a check gets status
 * 400 and writes nothing.
 *
 * The module writes no device token to a log. It keeps one piece of state of
 * its own: the registrations and the removals of one device identifier take
 * their turn, so that two requests of two accounts for one identifier cannot
 * both pass the check, and so that a registration cannot write the record of
 * a device that a removal has just removed.
 * The checks of a web push subscription belong to the subscription module,
 * and the check of the addresses of its endpoint belongs to the endpoint
 * module.
 *
 * The registration of a web push device resolves the host of the endpoint
 * through the `lookup` argument of `registerDevice`, and it refuses a host
 * that resolves to a private, loopback or link-local address (PSH-38). The
 * wiring of the gateway process MUST pass `systemDnsLookup` of
 * `src/push/endpoint.ts` as that argument: a caller that passes no lookup
 * skips the check of the addresses, which keeps the registrations of the
 * tests of the other cards independent of a name server, and such a caller
 * gets no protection against a host that resolves to an address of the
 * private network. The adapter of Web Push needs the same lookup, so that the
 * check runs again before each send (PSH-39).
 */

import type { ProofCheck } from "../auth/dpop.ts";
import type { TokenCheck } from "../auth/tokens.ts";
import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { removePendingEventsOfDevice } from "../messaging/queue.ts";
import { checkEndpointBeforeSend, type DnsLookup } from "./endpoint.ts";
import {
  checkSubscription,
  matchDeviceBySubscription,
  parseSubscription,
  subscriptionToken,
} from "./subscription.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import { closeSessionsOfDevice, type SessionRegistry } from "../session/registry.ts";
import type { DeviceRecord, DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";

/** The registration of a device, as the body of the request gives it. */
export interface DeviceRegistration {
  deviceId: string;
  platform: string;
  token: string | null;
  keyPackages: string[];
}

/** The platforms of a device. */
const PLATFORMS = new Set(["apns", "fcm", "webpush", "none"]);

/** The platform of a device that sends no token and needs no adapter. */
const TOKENLESS_PLATFORM = "none";

/** The platform of a device whose token is a web push subscription. */
const WEBPUSH_PLATFORM = "webpush";

/** The kind of a device that holds key packages. */
const CLIENT = "client";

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
 * being registered or removed.
 */
const turns = new Map<string, Promise<void>>();

/**
 * Adds the route `POST /v1/devices` to the router.
 *
 * A request without a valid connection token or without a valid proof of
 * possession gets status 401. A body whose device identifier, platform or
 * token is not valid, a platform without a configured adapter and a web push
 * subscription that fails a check get status 400. A device identifier that is
 * registered to another account gets status 409. A record that cannot be read
 * or written gets status 500.
 *
 * `lookup` resolves the host of the endpoint of a web push subscription. The
 * wiring of the gateway process must pass `systemDnsLookup` of
 * `src/push/endpoint.ts`: a caller without a lookup registers a web push
 * device without the check of the addresses of its host, and a host whose
 * addresses cannot be resolved gets status 500. A test passes a lookup that
 * gives the addresses of its choice.
 */
export function registerDevice(
  router: Router,
  store: DeviceStore,
  check: TokenCheck,
  proof: ProofCheck,
  config: Config,
  records: RecordStore,
  lookup?: DnsLookup,
): void {
  router.add("POST", "/v1/devices", async (request) => {
    const claims = await check(request);
    if (!claims.ok) return problem(401, "Unauthorized", "The request has no valid connection token.");
    const possession = await proof(request);
    if (!possession.ok) return problem(401, "Unauthorized", "The request has no valid proof of possession.");

    const parsed = parseRegistration(await request.text());
    if (parsed.kind !== "success") {
      return problem(400, "Bad Request", parsed.kind === "failure" ? parsed.message : parsed.cause);
    }
    const registration = parsed.value;

    // A tokenless device receives no push notification, so its platform needs
    // no adapter.
    if (registration.platform !== TOKENLESS_PLATFORM && !config.pushAdapters.includes(registration.platform)) {
      return problem(400, "Bad Request", "The platform of the device has no configured adapter.");
    }

    // A web push device is checked and gets its token before anything is
    // written: the registration of such a device stores the token that the
    // subscription module gives, and a subscription that fails a check gets
    // status 400.
    let token = registration.token;
    if (registration.platform === WEBPUSH_PLATFORM) {
      if (token === null) {
        return problem(400, "Invalid subscription", "The registration of a web push device has no token.");
      }
      const subscription = parseSubscription(token);
      if (!subscription.ok) return problem(400, "Invalid subscription", detail(subscription));
      const checked = checkSubscription(subscription.value, config.webpushEndpointAllowlist);
      if (!checked.ok) return problem(400, "Invalid subscription", detail(checked));
      // The whole check runs again with the addresses of the host. A caller
      // without a lookup registers the device without this last step.
      if (lookup !== undefined) {
        const endpoint = await checkEndpointBeforeSend(subscription.value, config.webpushEndpointAllowlist, lookup);
        if (!endpoint.ok) return endpointProblem(endpoint);
      }
      token = subscriptionToken(subscription.value);
    }

    const account = claims.value.subject;
    // The registrations of one device identifier take their turn, so that two
    // requests of two accounts for one identifier cannot both pass the check.
    return inTurn(registration.deviceId, () => registerKnownDevice(account, registration, token, store, records));
  });
}

/**
 * Registers a device for an account, one registration of the identifier at a
 * time.
 *
 * The registration first looks for an account that already holds the device
 * identifier. A holder of another account refuses the registration with status
 * 409 before anything is written. Then the registration reads the record of
 * the device, writes the new record, and removes the devices of other accounts
 * that hold the token of the new record.
 *
 * The token is the token of the registration, or the token that the checks of
 * a web push subscription gave.
 */
async function registerKnownDevice(
  account: string,
  registration: DeviceRegistration,
  token: string | null,
  store: DeviceStore,
  records: RecordStore,
): Promise<Response> {
  const keys = await records.list(DEVICE_RECORD_KIND);
  // A store whose keys cannot be listed refuses the registration: it cannot
  // tell whether the identifier belongs to another account.
  if (!keys.ok) return problem(500, "Internal Server Error", "The records of the devices cannot be read.");
  if (keys.value.some((key) => isHeldByAnotherAccount(key, account, registration.deviceId))) {
    return problem(409, "Conflict", "The device identifier belongs to another account.");
  }

  const key = deviceKey(account, registration.deviceId);
  const known = await store.read(key);
  if (!known.ok && !isMissing(known)) {
    return problem(500, "Internal Server Error", "The record of the device cannot be read.");
  }

  // A device of the platform `none` gets the record that holds no token,
  // whatever the body of the request carried.
  const record: DeviceRecord =
    registration.platform === TOKENLESS_PLATFORM
      ? tokenlessRecord(account, registration.deviceId)
      : {
          account,
          deviceId: registration.deviceId,
          platform: registration.platform,
          kind: registration.keyPackages.length > 0 ? CLIENT : NOTIFIER,
          token,
          keyPackages: registration.keyPackages,
        };
  const saved = await store.save(record);
  if (!saved.ok) return problem(500, "Internal Server Error", "The record of the device cannot be written.");

  // Only a record that holds a token can take a token from a device of
  // another account. A tokenless record is never looked up by a token.
  if (record.token !== null) {
    // The token of a web push device is a subscription, which the subscription
    // module matches; the token of another platform is matched by the store.
    // One holder is removed at a time, until no device of another account
    // holds the token.
    for (;;) {
      const matched =
        record.platform === WEBPUSH_PLATFORM
          ? await matchDeviceBySubscription(store, record.token, account)
          : await firstHolderOfOtherAccount(store, record.token, account);
      if (!matched.ok) return problem(500, "Internal Server Error", "The devices of a token cannot be read.");
      const holder = matched.value;
      if (holder === null) break;
      const removed = await store.remove(deviceKey(holder.account, holder.deviceId));
      if (!removed.ok) return problem(500, "Internal Server Error", "A device of another account cannot be removed.");
      const events = await removePendingEventsOfDevice(records, holder.account, holder.deviceId);
      if (!events.ok) {
        return problem(500, "Internal Server Error", "The pending events of a device of another account cannot be removed.");
      }
    }
  }

  return deviceAnswer(known.ok ? 200 : 201, record.kind, record.deviceId);
}

/**
 * Gives the problem of a registration whose endpoint check failed.
 *
 * A host that resolves to a private, loopback or link-local address, or to
 * something that is no IP address, gets status 400 with the title `Blocked
 * endpoint`. A lookup that cannot resolve the host gets status 500: the
 * gateway cannot tell whether the host is safe, and the registration writes
 * nothing.
 */
function endpointProblem(checked: Failure | Unknown): Response {
  if (checked.kind === "failure" && (checked.reason === "blocked" || checked.reason === "address")) {
    return problem(400, "Blocked endpoint", checked.message);
  }
  return problem(500, "Internal Server Error", "The host of the endpoint of the subscription cannot be resolved.");
}

/**
 * Gives the first device of another account that holds the token, or `null`
 * when no device of another account holds it.
 */
async function firstHolderOfOtherAccount(
  store: DeviceStore,
  token: string,
  account: string,
): Promise<Outcome<DeviceRecord | null>> {
  const holders = await store.byToken(token);
  if (!holders.ok) return holders;
  return success(holders.value.find((holder) => holder.account !== account) ?? null);
}

/**
 * Adds the route `DELETE /v1/devices/{device_id}` to the router.
 *
 * The request carries the connection token in the `Authorization` header and a
 * proof of possession in the `DPoP` header. A request without a valid
 * connection token or without a valid proof of possession gets status 401. A
 * device that the account of the token does not hold gets status 404. A record
 * that cannot be read or removed, and pending events that cannot be removed,
 * get status 500.
 *
 * The removal first removes the record of the device, then closes the open
 * sessions of the device with `closeSessionsOfDevice` and removes the pending
 * events of the device with `removePendingEventsOfDevice`. The sessions are
 * closed before the answer leaves the route. The answer is status 200 with an
 * empty body.
 *
 * The removal takes its turn with the registrations of the same device
 * identifier, so that a registration that waits behind it cannot write the
 * record of the device after the removal answered.
 */
export function removeDevice(
  router: Router,
  store: DeviceStore,
  check: TokenCheck,
  proof: ProofCheck,
  registry: SessionRegistry,
  records: RecordStore,
): void {
  router.add("DELETE", "/v1/devices/{device_id}", async (request, params) => {
    const claims = await check(request);
    if (!claims.ok) return problem(401, "Unauthorized", "The request has no valid connection token.");
    const possession = await proof(request);
    if (!possession.ok) return problem(401, "Unauthorized", "The request has no valid proof of possession.");

    const deviceId = params.device_id ?? "";
    return inTurn(deviceId, () => removeKnownDevice(claims.value.subject, deviceId, store, registry, records));
  });
}

/**
 * Removes a device of an account, one request of the identifier at a time.
 *
 * The account is the subject of the connection token, so the key of the record
 * names a device of that account only. A device identifier that holds the
 * character `/` names no device, whatever its encoding in the path.
 */
async function removeKnownDevice(
  account: string,
  deviceId: string,
  store: DeviceStore,
  registry: SessionRegistry,
  records: RecordStore,
): Promise<Response> {
  if (deviceId === "" || deviceId.includes("/")) {
    return problem(404, "Not Found", "The account has no device with this identifier.");
  }

  const key = deviceKey(account, deviceId);
  const known = await store.read(key);
  if (!known.ok) {
    if (isMissing(known)) return problem(404, "Not Found", "The account has no device with this identifier.");
    return problem(500, "Internal Server Error", "The record of the device cannot be read.");
  }

  const removed = await store.remove(key);
  if (!removed.ok) return problem(500, "Internal Server Error", "The record of the device cannot be removed.");

  closeSessionsOfDevice(registry, account, deviceId);
  const events = await removePendingEventsOfDevice(records, account, deviceId);
  if (!events.ok) {
    return problem(500, "Internal Server Error", "The pending events of the device cannot be removed.");
  }

  return new Response(null, { status: 200 });
}

/**
 * The record of a tokenless device of an account.
 *
 * The record has the platform `none`, the kind `notifier`, no device token
 * and no key package. The record is frozen: its `token` is `null` and no
 * caller can fill a device token into it afterwards, so a tokenless device
 * stays a device that no token matches and that no push notification reaches.
 */
export function tokenlessRecord(account: string, deviceId: string): DeviceRecord {
  return Object.freeze<DeviceRecord>({
    account,
    deviceId,
    platform: TOKENLESS_PLATFORM,
    kind: NOTIFIER,
    token: null,
    keyPackages: [],
  });
}

/**
 * The answer of a registration: the status, the kind and the device
 * identifier as one JSON object, with the status as the status of the answer.
 */
export function deviceAnswer(status: number, kind: string, deviceId: string): Response {
  return new Response(JSON.stringify({ status, kind, device_id: deviceId }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Reads the registration from the text of the body.
 *
 * The device identifier is a string that is not empty and holds no `/`, the
 * platform is one of `apns`, `fcm`, `webpush` and `none`, and the token is a
 * string that is not empty. A device of the platform `none` sends no token and
 * no key package, and a device of another platform sends a token. The key
 * packages are a list of strings that are not empty, or the body has no key
 * `key_packages`. An empty list is a registration without key packages.
 */
function parseRegistration(text: string): Outcome<DeviceRegistration> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid("The body of the registration is not JSON.");
  }
  if (!isRecord(parsed)) return invalid("The body of the registration is not a JSON object.");

  const { device_id: deviceId, platform, token, key_packages: keyPackages } = parsed;
  if (typeof deviceId !== "string" || deviceId === "" || deviceId.includes("/")) {
    return invalid("The device identifier of the registration is not valid.");
  }
  if (typeof platform !== "string" || !PLATFORMS.has(platform)) {
    return invalid("The platform of the registration is not valid.");
  }

  let deviceToken: string | null;
  if (platform === TOKENLESS_PLATFORM) {
    if (token !== undefined && token !== null) return invalid("A device of the platform none sends no token.");
    deviceToken = null;
  } else {
    if (typeof token !== "string" || token === "") return invalid("The token of the registration is not valid.");
    deviceToken = token;
  }

  let packages: string[] = [];
  if (keyPackages !== undefined && keyPackages !== null) {
    if (!isStringArray(keyPackages) || keyPackages.some((entry) => entry === "")) {
      return invalid("The key packages of the registration are not valid.");
    }
    // A tokenless device holds no key: it is a notifier of the platform `none`.
    if (platform === TOKENLESS_PLATFORM && keyPackages.length > 0) {
      return invalid("A device of the platform none sends no key package.");
    }
    packages = [...keyPackages];
  }

  return success({ deviceId, platform, token: deviceToken, keyPackages: packages });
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

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}
