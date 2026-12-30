/**
 * The checks of the host of a web push endpoint.
 *
 * A web push endpoint comes from the client, and the gateway sends a request
 * to it. The subscription module checks the shape of the subscription, the
 * scheme of the endpoint and the host of the endpoint against the allowlist.
 * This module adds the last part of the check: the host of the endpoint is
 * resolved, and no address to which it resolves may be an address of a range
 * that is not public. A host can resolve to another address after the
 * registration of a device, so the gateway runs the whole check again before
 * each send.
 *
 * The resolution goes through a `DnsLookup`, a function that a caller passes
 * and that a test replaces with the addresses of its choice. The module starts
 * no name server query of its own, it reads no file and it reads no setting of
 * the environment.
 *
 * The wiring of the gateway process MUST pass `systemDnsLookup` of this
 * module as the lookup of the registration of a device (`registerDevice` of
 * `src/push/devices.ts`) and as the lookup of the adapter of Web Push
 * (`createWebPushAdapter` of `src/push/webpush.ts`): the check of the
 * addresses runs only when a caller passes a lookup, and the adapter has to
 * run `checkEndpointBeforeSend` before each attempt of a push notification.
 *
 * The module writes no endpoint and no address to a log.
 */

import { lookup as resolveHost } from "node:dns/promises";
import { failure, success, unknown, type Outcome } from "../result.ts";
import { checkSubscription, type WebPushSubscription } from "./subscription.ts";

/**
 * The function that gives the addresses of a host.
 *
 * The outcome is the outcome of the resolution: a success with the addresses
 * of the host, a failure when the host has no address, or an unknown when the
 * resolver cannot tell.
 */
export type DnsLookup = (host: string) => Promise<Outcome<string[]>>;

/** The detail of the problem of an endpoint whose host resolves to an address that is not public. */
const BLOCKED = "The endpoint resolves to a private, loopback or link-local address.";

/** The detail of the problem of an endpoint whose host resolves to something that is no IP address. */
const NOT_AN_ADDRESS = "The endpoint resolves to an address that is not an IP address.";

/** The detail of the problem of an endpoint whose host resolves to no address at all. */
const NO_ADDRESS = "The endpoint resolves to no address.";

/** The errors of the resolver that tell that the host has no address. */
const ABSENT_HOST = new Set(["ENOTFOUND", "ENODATA", "EAI_NONAME", "EAI_NODATA"]);

/**
 * Resolves the host of the endpoint of a subscription.
 *
 * The function asks the `DnsLookup` for the addresses of the host of the
 * endpoint and gives the outcome of the lookup as it is: the addresses, or the
 * failure or the unknown of the lookup.
 *
 * An endpoint that is no address at all gives
 * `failure("scheme", "The endpoint of the subscription is not an https address.")`,
 * the failure of the subscription module for such an endpoint. The lookup gets
 * the host name without the brackets of an IPv6 address.
 */
export async function resolveEndpoint(
  subscription: WebPushSubscription,
  lookup: DnsLookup,
): Promise<Outcome<string[]>> {
  let url: URL;
  try {
    url = new URL(subscription.endpoint);
  } catch {
    return failure("scheme", "The endpoint of the subscription is not an https address.");
  }
  const host = url.hostname;
  const name = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return lookup(name);
}

/**
 * Checks the endpoint of a subscription before the gateway sends a request to it.
 *
 * The function runs the whole check: `checkSubscription` checks the shape of
 * the subscription, the scheme of the endpoint and the host against the
 * allowlist, and then `resolveEndpoint` resolves the host. An address of a
 * range that is not public gives
 * `failure("blocked", "The endpoint resolves to a private, loopback or link-local address.")`,
 * and an answer of the lookup that is no IP address gives
 * `failure("address", "The endpoint resolves to an address that is not an IP address.")`,
 * because the gateway cannot tell that such an address is public.
 *
 * A failure or an unknown of the lookup is the outcome of the check: the
 * gateway sends no request to a host whose addresses it does not know. A
 * lookup that gives no address at all fails the check as well, with
 * `failure("address", "The endpoint resolves to no address.")`: a host
 * without an address is no destination for a request, and the gateway cannot
 * tell which address a later request to that host would reach.
 *
 * The function checks the endpoint as it is given. It reads no address that an
 * earlier check has resolved, because the host can resolve to another address
 * since then.
 */
export async function checkEndpointBeforeSend(
  subscription: WebPushSubscription,
  allowlist: string[],
  lookup: DnsLookup,
): Promise<Outcome<void>> {
  const checked = checkSubscription(subscription, allowlist);
  if (!checked.ok) return checked;

  const addresses = await resolveEndpoint(subscription, lookup);
  if (!addresses.ok) return addresses;
  if (addresses.value.length === 0) return failure("address", NO_ADDRESS);

  let unreadable = false;
  for (const address of addresses.value) {
    const kind = addressKind(address);
    if (kind === "blocked") return failure("blocked", BLOCKED);
    if (kind === "unknown") unreadable = true;
  }
  if (unreadable) return failure("address", NOT_AN_ADDRESS);
  return success(undefined);
}

/**
 * The lookup of the process: the addresses that the resolver of the system
 * gives for a host.
 *
 * The resolver of the system is the resolver that the connection to the
 * endpoint uses as well, so the check sees the addresses to which a request
 * would go. A host that has no address gives `failure("not_found", ...)`, and
 * a resolver that cannot answer gives an unknown whose cause names the error
 * of the resolver.
 *
 * A caller passes this lookup to the registration of a device and to the
 * adapter of Web Push; a test passes a lookup of its own.
 */
export async function systemDnsLookup(host: string): Promise<Outcome<string[]>> {
  try {
    const entries = await resolveHost(host, { all: true, verbatim: true });
    return success(entries.map((entry) => entry.address));
  } catch (error) {
    const code = errorCode(error);
    if (ABSENT_HOST.has(code)) return failure("not_found", "The host of the endpoint cannot be resolved.");
    return unknown(`The host of the endpoint cannot be resolved: ${code}.`);
  }
}

/** The kinds of an address for the check: public, blocked, or no IP address at all. */
type AddressKind = "public" | "blocked" | "unknown";

/** Tells to which kind an address of a lookup belongs. */
function addressKind(address: string): AddressKind {
  const ipv4 = ipv4Number(address);
  if (ipv4 !== null) return isBlockedIpv4(ipv4) ? "blocked" : "public";

  const groups = ipv6Groups(address);
  if (groups === null) return "unknown";
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const firstSevenZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0;

  // The loopback address `::1` and the unspecified address `::`.
  if (firstSevenZero && (g7 === 1 || g7 === 0)) return "blocked";
  // The link-local addresses `fe80::/10` and the unique local addresses `fc00::/7`.
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xfe00) === 0xfc00) return "blocked";
  // The multicast addresses `ff00::/8`.
  if ((g0 & 0xff00) === 0xff00) return "blocked";

  // An IPv6 address that carries an IPv4 address reaches that IPv4 address,
  // so the check looks at the address that it carries.
  const carried = carriedIpv4(groups);
  if (carried !== null) return isBlockedIpv4(carried) ? "blocked" : "public";
  return "public";
}

/**
 * Gives the IPv4 address that an IPv6 address carries, or `null` when it
 * carries none.
 *
 * The prefixes that carry an IPv4 address are the IPv4-mapped addresses
 * `::ffff:0:0/96`, the IPv4-compatible addresses `::/96`, the well-known
 * prefix of NAT64 `64:ff9b::/96` with its local prefix `64:ff9b:1::/48`, and
 * the addresses of 6to4 `2002::/16`.
 */
function carriedIpv4(groups: number[]): number | null {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  const last = g6 * 0x10000 + g7;

  if (firstFiveZero && g5 === 0xffff) return last;
  if (firstFiveZero && g5 === 0) return last;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return last;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return last;
  if (g0 === 0x2002) return g1 * 0x10000 + g2;
  return null;
}

/**
 * Tells whether an IPv4 address belongs to a range that is not public.
 *
 * The ranges are:
 *
 * - the private ranges of RFC 1918, the loopback range and the link-local
 *   range, which the specification names;
 * - `0.0.0.0/8`, because a connection to an address of that range reaches the
 *   local host on Linux;
 * - the shared address space of CGNAT `100.64.0.0/10`, the protocol
 *   assignments `192.0.0.0/24` and the benchmarking range `198.18.0.0/15`,
 *   which are no addresses of the public internet;
 * - the multicast range `224.0.0.0/4` and the reserved range `240.0.0.0/4`
 *   with the broadcast address `255.255.255.255`, which belong to no host.
 *
 * A range is the value of its first address, divided by the size of the range.
 */
function isBlockedIpv4(value: number): boolean {
  return (
    Math.floor(value / 0x1000000) === 0 || // 0.0.0.0/8
    Math.floor(value / 0x1000000) === 10 || // 10.0.0.0/8
    Math.floor(value / 0x400000) === 0x191 || // 100.64.0.0/10
    Math.floor(value / 0x1000000) === 127 || // 127.0.0.0/8
    Math.floor(value / 0x10000) === 0xa9fe || // 169.254.0.0/16
    Math.floor(value / 0x100000) === 0xac1 || // 172.16.0.0/12
    Math.floor(value / 0x100) === 0xc00000 || // 192.0.0.0/24
    Math.floor(value / 0x10000) === 0xc0a8 || // 192.168.0.0/16
    Math.floor(value / 0x20000) === 0x6309 || // 198.18.0.0/15
    Math.floor(value / 0x10000000) === 0xe || // 224.0.0.0/4
    Math.floor(value / 0x10000000) === 0xf // 240.0.0.0/4
  );
}

/** One part of a dotted decimal IPv4 address: a number from 0 to 255 without a leading zero. */
const IPV4_PART = /^(0|[1-9]\d{0,2})$/;

/** One group of an IPv6 address: one to four hexadecimal digits. */
const IPV6_GROUP = /^[0-9a-f]{1,4}$/;

/**
 * Gives the number of an IPv4 address in its dotted decimal form, or `null`
 * when the text is no IPv4 address.
 */
function ipv4Number(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!IPV4_PART.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/**
 * Gives the eight groups of an IPv6 address, or `null` when the text is no
 * IPv6 address.
 *
 * The function reads the forms of RFC 4291: the eight groups, the abbreviation
 * `::` for groups of zeros, and an IPv4 address in place of the last two
 * groups. A text with a zone identifier is no address for this check.
 */
function ipv6Groups(address: string): number[] | null {
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null;

  const left = parseGroups(halves[0] ?? "");
  const right = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];
  if (left === null || right === null) return null;

  if (halves.length === 1) return left.length === 8 ? left : null;
  const zeros = 8 - left.length - right.length;
  // The abbreviation `::` stands for at least one group of zeros.
  if (zeros < 1) return null;
  return [...left, ...new Array<number>(zeros).fill(0), ...right];
}

/** Gives the groups of one side of an IPv6 address, or `null` when a part of the side is no group. */
function parseGroups(text: string): number[] | null {
  if (text === "") return [];
  const parts = text.split(":");
  const groups: number[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    const last = index === parts.length - 1;
    if (last && part.includes(".")) {
      const carried = ipv4Number(part);
      if (carried === null) return null;
      groups.push(Math.floor(carried / 0x10000), carried % 0x10000);
    } else {
      if (!IPV6_GROUP.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
  }
  return groups;
}

/** Gives the code of an error of the resolver, or `unknown` when the error carries none. */
function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return "unknown";
}
