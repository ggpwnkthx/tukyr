/**
 * The web push subscription of a device.
 *
 * A web push subscription is the endpoint URL and the keys that a browser
 * gives for push notifications. A device of the platform `webpush` sends its
 * subscription as the token of its registration, and the gateway stores the
 * subscription as the device token of that device.
 *
 * This module holds the functions that read a subscription, check it, turn it
 * into a device token and find the device of another account that holds it:
 *
 * - `parseSubscription` reads the JSON text of a subscription.
 * - `checkSubscription` checks the endpoint, the scheme, the host and the keys.
 * - `subscriptionToken` gives the JSON text that the device token holds.
 * - `matchDeviceBySubscription` gives the device of another account whose
 *   token is the token of a registration.
 *
 * The token of a web push device holds no field besides the `endpoint`, the
 * `keys` object and the `expirationTime` of the subscription. The module
 * writes no subscription and no endpoint to a log.
 */

import { failure, success, type Outcome } from "../result.ts";
import type { DeviceRecord, DeviceStore } from "../store/devices.ts";

/**
 * A web push subscription.
 *
 * `expirationTime` is the time in milliseconds after which the push service
 * stops the subscription, or `null` for a subscription without one.
 */
export interface WebPushSubscription {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string };
}

/** The bytes of the `p256dh` public key of a subscription: an uncompressed P-256 point. */
const P256DH_BYTES = 65;

/** The fewest bytes of the `auth` secret of a subscription. */
const AUTH_BYTES = 16;

/** The base64url text of a key or of a secret, without padding. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The host of an IPv4 address in its dotted decimal form. */
const IPV4_HOST = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** The detail of the problem of a subscription that lacks one of its parts. */
const INCOMPLETE = "The subscription has no endpoint, no valid key or no valid secret.";

/**
 * Reads the JSON text of a web push subscription.
 *
 * A text that is not a JSON object gives
 * `failure("invalid", "The subscription is not a JSON object.")`. An object
 * whose `endpoint` is not a text, whose `keys` object holds no text `p256dh`
 * or no text `auth`, or whose `expirationTime` is neither a number nor `null`
 * gives `failure("invalid", "The subscription has no endpoint, no valid key or no valid secret.")`.
 *
 * The subscription keeps the fields `endpoint`, `expirationTime` and `keys`
 * only: a field that the browser sends besides them is left out. A key
 * `expirationTime` that the text does not hold gives `null`.
 */
export function parseSubscription(text: string): Outcome<WebPushSubscription> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return notAnObject();
  }
  if (!isRecord(parsed)) return notAnObject();

  const { endpoint, expirationTime, keys } = parsed;
  if (typeof endpoint !== "string") return incomplete();
  if (expirationTime !== undefined && expirationTime !== null && typeof expirationTime !== "number") {
    return incomplete();
  }
  if (!isRecord(keys)) return incomplete();
  const { p256dh, auth } = keys;
  if (typeof p256dh !== "string" || typeof auth !== "string") return incomplete();

  return success({
    endpoint,
    expirationTime: expirationTime ?? null,
    keys: { p256dh, auth },
  });
}

/**
 * Checks a web push subscription.
 *
 * The subscription needs an endpoint, a `p256dh` key of 65 bytes and an
 * `auth` secret of at least 16 bytes: a subscription without one of them gives
 * `failure("invalid", "The subscription has no endpoint, no valid key or no valid secret.")`.
 * The scheme of the endpoint must be `https`, otherwise the failure has the
 * reason `scheme`. The host of the endpoint must be a name of the allowlist
 * and not an IP address, otherwise the failure has the reason `host`.
 *
 * An entry of the allowlist is a host name or a pattern that starts with
 * `*.`: a pattern matches a host whose name ends with the name after the `*.`,
 * and it does not match that name itself. The comparison ignores the case of
 * the letters.
 *
 * The check does not resolve the host: the module of the endpoint resolves it.
 */
export function checkSubscription(subscription: WebPushSubscription, allowlist: string[]): Outcome<void> {
  const { endpoint, keys } = subscription;
  if (endpoint === "" || !hasBytes(keys.p256dh, P256DH_BYTES) || !hasAtLeastBytes(keys.auth, AUTH_BYTES)) {
    return incomplete();
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return failure("scheme", "The endpoint of the subscription is not an https address.");
  }
  if (url.protocol !== "https:") {
    return failure("scheme", "The endpoint of the subscription is not an https address.");
  }

  const host = url.hostname.toLowerCase();
  if (isIpAddress(host)) {
    return failure("host", "The host of the endpoint of the subscription is an IP address.");
  }
  if (!allowlist.some((entry) => hostMatches(host, entry))) {
    return failure("host", "The host of the endpoint of the subscription is not in the allowlist.");
  }
  return success(undefined);
}

/**
 * Gives the device token of a web push subscription: the JSON text of the
 * `endpoint` and the `keys` object.
 *
 * The token keeps the key `expirationTime` when the subscription carries an
 * expiration time, and it holds no other field. The keys of the token are
 * always the keys `endpoint`, `expirationTime` and `keys`, so that one
 * subscription always gives the same token.
 */
export function subscriptionToken(subscription: WebPushSubscription): string {
  const keys = { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth };
  const token =
    subscription.expirationTime === null
      ? { endpoint: subscription.endpoint, keys }
      : { endpoint: subscription.endpoint, expirationTime: subscription.expirationTime, keys };
  return JSON.stringify(token);
}

/**
 * Gives the device of another account whose token is the given token, or
 * `null` when no device of another account holds it.
 *
 * The devices of the account of the registration itself are not matched: a
 * registration replaces the token of its own device by the device identifier,
 * and a second device of one account may hold the same subscription.
 */
export async function matchDeviceBySubscription(
  store: DeviceStore,
  token: string,
  account: string,
): Promise<Outcome<DeviceRecord | null>> {
  const holders = await store.byToken(token);
  if (!holders.ok) return holders;
  return success(holders.value.find((holder) => holder.account !== account) ?? null);
}

function notAnObject(): Outcome<WebPushSubscription> {
  return failure("invalid", "The subscription is not a JSON object.");
}

function incomplete(): Outcome<never> {
  return failure("invalid", INCOMPLETE);
}

/** Tells whether a base64url text decodes to exactly the given number of bytes. */
function hasBytes(text: string, bytes: number): boolean {
  return BASE64URL.test(text) && Buffer.from(text, "base64url").length === bytes;
}

/** Tells whether a base64url text decodes to at least the given number of bytes. */
function hasAtLeastBytes(text: string, bytes: number): boolean {
  return BASE64URL.test(text) && Buffer.from(text, "base64url").length >= bytes;
}

/** Tells whether the host of an endpoint is an IP address: an IPv6 address in brackets or an IPv4 address. */
function isIpAddress(host: string): boolean {
  return (host.startsWith("[") && host.endsWith("]")) || IPV4_HOST.test(host);
}

/** Tells whether the host of an endpoint matches an entry of the allowlist. */
function hostMatches(host: string, entry: string): boolean {
  const pattern = entry.toLowerCase();
  if (!pattern.startsWith("*.")) return host === pattern;
  const suffix = pattern.slice(1);
  return host.endsWith(suffix) && host.length > suffix.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
