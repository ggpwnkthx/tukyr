/**
 * The registration of a device.
 *
 * A client registers its device with a `POST` request to `/v1/devices`. The
 * request carries the connection token in the `Authorization` header and a
 * proof of possession in the `DPoP` header. Its body is a JSON object with the
 * keys `device_id`, `platform` and `token`, and a client device also sends the
 * key `key_packages`.
 *
 * A device that the account does not hold yet has no connection token: it
 * registers with a registration token, which the token exchange mints for the
 * device it names (`src/auth/registration.ts`). This route is the only route
 * that accepts a registration token, and a registration token is good for the
 * device it names alone: a registration whose device identifier is not the
 * `device_id` of the token gets status 403 before anything is written, so that
 * it cannot take a device of another account over either. The removal of a
 * device takes a connection token alone.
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
 * registered to another account gets status 409 and writes nothing, unless it
 * takes the device over: a registration that carries a token whose value is
 * exactly the stored token of the holder gets the device of the holder. The
 * gateway removes the record of the holder and the pending events of the
 * holder, and then registers the device for the new account with status 201
 * (PSH-34). The token shows that the registration comes from the installation
 * whose device the holder was, as a browser keeps its device identifier in
 * local storage when a second person signs in on the same phone. A tokenless
 * registration never takes a device over, and a registration whose token is
 * not the token of the holder gets status 409 and writes nothing. The check
 * comes before every write, and it holds for every platform, the platform
 * `none` included.
 *
 * `resolveHeldIdentifier` is that rule, and `POST /v1/webapp/registration`
 * calls it as well, so that both registration routes treat a held identifier
 * in the same way. A takeover removes the holder before the record of the new
 * account is written, so a registration that fails after the removal leaves
 * the identifier unregistered. A store whose keys cannot be listed, or whose
 * record of a holder cannot be read, gets status 500 and writes nothing: the
 * gateway cannot tell whether the registration takes the device over.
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
 * The module writes no device token to a log. It keeps no state of its own:
 * the registrations and the removals of one device identifier take their turn
 * through `inTurn` of `src/push/turns.ts`, which both registration routes
 * share. Two requests of two accounts for one identifier cannot both pass the
 * check, whatever route they use, and a registration cannot write the record
 * of a device that a removal has just removed.
 * The checks of a web push subscription belong to the subscription module,
 * and the check of the addresses of its endpoint belongs to the endpoint
 * module.
 *
 * `registry` is the registry of the open sessions, the last parameter of
 * `registerDevice`. The wiring of the gateway process MUST pass it: a
 * registration that takes a device over, and a registration that removes a
 * device of another account with the same token, close the open sessions of
 * the removed device with `closeSessionsOfDevice` when they get the registry.
 * A caller that passes no registry registers devices as before and closes no
 * session, which leaves the sessions of a removed device open.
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
import type { RegistrationChecks } from "../auth/registration.ts";
import type { TokenCheck } from "../auth/tokens.ts";
import type { Config } from "../config.ts";
import { parseMls } from "../groups/keypackages.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { removePendingEventsOfDevice } from "../messaging/queue.ts";
import { checkEndpointBeforeSend, type DnsLookup } from "./endpoint.ts";
import { inTurn } from "./turns.ts";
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
 * Adds the route `POST /v1/devices` to the router.
 *
 * A request without a valid connection token or without a valid proof of
 * possession gets status 401. A body whose device identifier, platform or
 * token is not valid, a platform without a configured adapter and a web push
 * subscription that fails a check get status 400. A device identifier that is
 * registered to another account gets status 409, unless the registration
 * takes the device over. A record that cannot be read or written gets status
 * 500.
 *
 * `lookup` resolves the host of the endpoint of a web push subscription. The
 * wiring of the gateway process must pass `systemDnsLookup` of
 * `src/push/endpoint.ts`: a caller without a lookup registers a web push
 * device without the check of the addresses of its host, and a host whose
 * addresses cannot be resolved gets status 500. A test passes a lookup that
 * gives the addresses of its choice.
 *
 * `registry` is the registry of the open sessions. The wiring of the gateway
 * process must pass it: a registration that takes a device over or removes a
 * device of another account with the same token closes the open sessions of
 * the removed device when it gets the registry, and a caller without a
 * registry closes no session. The header comment of this module tells why.
 *
 * `registrationChecks` holds the checks of a registration token. A caller
 * without them takes a connection token alone, as before. With them, a request
 * whose token is no connection token is checked as a registration token: the
 * device identifier of the registration must be the `device_id` of the token,
 * or the request gets status 403 and nothing is written.
 */
export function registerDevice(
  router: Router,
  store: DeviceStore,
  check: TokenCheck,
  proof: ProofCheck,
  config: Config,
  records: RecordStore,
  lookup?: DnsLookup,
  registry?: SessionRegistry,
  registrationChecks?: RegistrationChecks,
): void {
  router.add("POST", "/v1/devices", async (request) => {
    // The connection token of the request is checked as before. A request that
    // has none may carry a registration token, which names its device.
    const connection = await check(request);
    let account: string;
    let named: string | null = null;
    if (connection.ok) {
      const possession = await proof(request);
      if (!possession.ok) return problem(401, "Unauthorized", "The request has no valid proof of possession.");
      account = connection.value.subject;
    } else {
      if (registrationChecks === undefined) return problem(401, "Unauthorized", "The request has no valid connection token.");
      const claims = await registrationChecks.token(request, connection);
      if (!claims.ok) return problem(401, "Unauthorized", "The request has no valid connection token.");
      const possession = await registrationChecks.proof(request, claims.value);
      if (!possession.ok) return problem(401, "Unauthorized", "The request has no valid proof of possession.");
      account = claims.value.subject;
      named = claims.value.deviceId;
    }

    const parsed = parseRegistration(await request.text());
    if (parsed.kind !== "success") {
      return problem(400, "Bad Request", parsed.kind === "failure" ? parsed.message : parsed.cause);
    }
    const registration = parsed.value;

    // A registration token is good for the device it names alone. The check
    // comes before the first write, so a registration of another device takes
    // no device over.
    if (named !== null && registration.deviceId !== named) {
      return problem(403, "Forbidden", "The device identifier of the registration is not the device of the registration token.");
    }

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

    // The registrations of one device identifier take their turn, whatever
    // route they use, so that two requests of two accounts for one identifier
    // cannot both pass the check.
    return inTurn(registration.deviceId, () =>
      registerKnownDevice(account, registration, token, store, records, registry),
    );
  });
}

/**
 * Registers a device for an account, one registration of the identifier at a
 * time.
 *
 * The registration first settles the device identifier with
 * `resolveHeldIdentifier`: a holder of another account refuses the
 * registration with status 409 before anything is written, unless the
 * registration takes the device over. Then the registration reads the record
 * of the device, writes the new record, and removes the devices of other
 * accounts that hold the token of the new record. A registration that took a
 * device over answers with status 201.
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
  registry: SessionRegistry | undefined,
): Promise<Response> {
  const held = await resolveHeldIdentifier(store, records, registry, account, registration.deviceId, token);
  if (!held.ok) return heldIdentifierProblem(held);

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
      // The device is gone, so its sessions end with it.
      if (registry !== undefined) closeSessionsOfDevice(registry, holder.account, holder.deviceId);
    }
  }

  return deviceAnswer(held.value === "taken" || !known.ok ? 201 : 200, record.kind, record.deviceId);
}

/**
 * The state of a device identifier for a registration, after the check of the
 * accounts that hold it.
 *
 * - `free`: no other account holds the identifier.
 * - `taken`: another account held the identifier, the registration carried the
 *   token of the holder, and the holder was removed with its pending events.
 */
export type HeldIdentifier = "free" | "taken";

/**
 * Settles a device identifier that another account may hold.
 *
 * The function is the one rule for a held identifier, and both registration
 * routes call it inside the turn of the identifier. It writes nothing unless
 * it takes the device over.
 *
 * - No other account holds the identifier: `success("free")`.
 * - Another account holds the identifier and the registration carries a token
 *   whose value is exactly the stored token of every holder: the record and
 *   the pending events of each holder are removed, the open sessions of the
 *   holder are closed when `registry` is given, and the function gives
 *   `success("taken")`. The caller registers the device for its account with
 *   status 201.
 * - Another account holds the identifier and the registration carries no
 *   token, or a token that is not the stored token of a holder: nothing is
 *   written and the function gives
 *   `failure("conflict", "The device identifier belongs to another account.")`.
 * - The records cannot be read, or a holder cannot be removed: the function
 *   gives a failure of the reason `unreadable`, and `heldIdentifierProblem`
 *   answers it with status 500.
 *
 * `token` is the token of the registration, or the token that the checks of a
 * web push subscription gave.
 */
export async function resolveHeldIdentifier(
  store: DeviceStore,
  records: RecordStore,
  registry: SessionRegistry | undefined,
  account: string,
  deviceId: string,
  token: string | null,
): Promise<Outcome<HeldIdentifier>> {
  const keys = await records.list(DEVICE_RECORD_KIND);
  // A store whose keys cannot be listed refuses the registration: it cannot
  // tell whether the identifier belongs to another account.
  if (!keys.ok) return failure("unreadable", "The records of the devices cannot be read.");
  const holderKeys = keys.value.filter((key) => isHeldByAnotherAccount(key, account, deviceId));
  if (holderKeys.length === 0) return success("free");
  // A tokenless registration never takes a device over.
  if (token === null) return conflict();

  // Every holder is read before anything is written, so that a registration
  // that takes no device over leaves every holder in its account.
  const holders: DeviceRecord[] = [];
  for (const key of holderKeys) {
    const holder = await store.read(key);
    if (!holder.ok) {
      // The record left the store after the list: no account holds it any more.
      if (isMissing(holder)) continue;
      return failure("unreadable", "The record of the device cannot be read.");
    }
    if (holder.value.token !== token) return conflict();
    holders.push(holder.value);
  }

  for (const holder of holders) {
    const removed = await store.remove(deviceKey(holder.account, holder.deviceId));
    if (!removed.ok) return failure("unreadable", "A device of another account cannot be removed.");
    const events = await removePendingEventsOfDevice(records, holder.account, holder.deviceId);
    if (!events.ok) {
      return failure("unreadable", "The pending events of a device of another account cannot be removed.");
    }
    if (registry !== undefined) closeSessionsOfDevice(registry, holder.account, holder.deviceId);
  }
  return success("taken");
}

/**
 * Gives the problem of a registration whose device identifier another account
 * holds and that does not take the device over, or whose records cannot be
 * read: status 409 for a conflict, and status 500 for everything else.
 */
export function heldIdentifierProblem(outcome: Failure | Unknown): Response {
  if (outcome.kind === "failure" && outcome.reason === "conflict") {
    return problem(409, "Conflict", outcome.message);
  }
  return problem(500, "Internal Server Error", detail(outcome));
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
 * identifier on both registration routes, so that a registration that waits
 * behind it cannot write the record of the device after the removal answered.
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
 * packages are a list whose entries are strings that are not empty or objects
 * with exactly the member `mls`, or the body has no key `key_packages`. An
 * empty list is a registration without key packages.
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
    if (!Array.isArray(keyPackages)) return invalidKeyPackages();
    const entries: string[] = [];
    for (const entry of keyPackages as unknown[]) {
      const text = keyPackageEntry(entry);
      if (!text.ok) return text;
      entries.push(text.value);
    }
    // A tokenless device holds no key: it is a notifier of the platform `none`.
    if (platform === TOKENLESS_PLATFORM && entries.length > 0) {
      return invalid("A device of the platform none sends no key package.");
    }
    packages = entries;
  }

  return success({ deviceId, platform, token: deviceToken, keyPackages: packages });
}

/**
 * Reads an entry of `key_packages` of a registration.
 *
 * An entry is a string that is not empty, as before, or an object with
 * exactly the member `mls`. The member `mls` is read with `parseMls` of
 * `src/groups/keypackages.ts`, the parser of the key packages, so a
 * registration accepts the member that a key package carries and no other
 * text. The record of a device keeps its key packages as strings: an object
 * entry is kept as the JSON text `{"mls":"…"}`, which holds the protocol part
 * of the key package.
 */
function keyPackageEntry(entry: unknown): Outcome<string> {
  if (typeof entry === "string") return entry === "" ? invalidKeyPackages() : success(entry);
  if (!isRecord(entry) || !hasExactMembers(entry, ["mls"])) return invalidKeyPackages();
  const mls = parseMls(entry.mls);
  if (!mls.ok) return invalid(detail(mls));
  return success(JSON.stringify({ mls: mls.value }));
}

/** The refusal of a registration whose key packages are not a list of entries that are valid. */
function invalidKeyPackages(): Failure {
  return invalid("The key packages of the registration are not valid.");
}

function hasExactMembers(value: Record<string, unknown>, members: string[]): boolean {
  return Object.keys(value).length === members.length && members.every((member) => Object.hasOwn(value, member));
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

/** The refusal of a registration that does not take the device of another account over. */
function conflict(): Failure {
  return failure("conflict", "The device identifier belongs to another account.");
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
