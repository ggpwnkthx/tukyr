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
 * The module writes no device token to a log and keeps no state of its own.
 * The checks of a web push subscription belong to the subscription module.
 */

import type { ProofCheck } from "../auth/dpop.ts";
import type { TokenCheck } from "../auth/tokens.ts";
import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { removePendingEventsOfDevice } from "../messaging/queue.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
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

/** The kind of a device that holds key packages. */
const CLIENT = "client";

/** The kind of a device that holds no key package. */
const NOTIFIER = "notifier";

/**
 * Adds the route `POST /v1/devices` to the router.
 *
 * A request without a valid connection token or without a valid proof of
 * possession gets status 401. A body whose device identifier, platform or
 * token is not valid, and a platform without a configured adapter, get status
 * 400. A record that cannot be read or written gets status 500.
 */
export function registerDevice(
  router: Router,
  store: DeviceStore,
  check: TokenCheck,
  proof: ProofCheck,
  config: Config,
  records: RecordStore,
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

    const account = claims.value.subject;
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
            token: registration.token,
            keyPackages: registration.keyPackages,
          };
    const saved = await store.save(record);
    if (!saved.ok) return problem(500, "Internal Server Error", "The record of the device cannot be written.");

    // Only a record that holds a token can take a token from a device of
    // another account. A tokenless record is never looked up by a token.
    if (record.token !== null) {
      const holders = await store.byToken(record.token);
      if (!holders.ok) return problem(500, "Internal Server Error", "The devices of a token cannot be read.");
      for (const holder of holders.value) {
        if (holder.account === account) continue;
        const removed = await store.remove(deviceKey(holder.account, holder.deviceId));
        if (!removed.ok) return problem(500, "Internal Server Error", "A device of another account cannot be removed.");
        const events = await removePendingEventsOfDevice(records, holder.account, holder.deviceId);
        if (!events.ok) {
          return problem(500, "Internal Server Error", "The pending events of a device of another account cannot be removed.");
        }
      }
    }

    return deviceAnswer(known.ok ? 200 : 201, record.kind, record.deviceId);
  });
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}
