/**
 * The checks of a web push endpoint (PSH-38, PSH-39, PSH-40).
 *
 * The registration of a web push device resolves the host of its endpoint
 * through a lookup that the test replaces, so no test needs a name server.
 *
 * The gateway of this branch has no send path yet: the fallback that requests
 * the alerts, the retries and the adapter of Web Push are other cards. The
 * tests of the check before a send therefore drive the function of this card
 * through a small stand-in of the sender, which does what the adapter of
 * M3-S1-T06 will do: it runs `checkEndpointBeforeSend` before each attempt,
 * sends no request when the check fails, and records the result `unknown`. The
 * test push service records each request and answers with the status that the
 * test chooses.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { registerDevice } from "../src/push/devices.ts";
import { checkEndpointBeforeSend, resolveEndpoint, type DnsLookup } from "../src/push/endpoint.ts";
import { offlineAlertPayload } from "../src/push/payload.ts";
import { parseSubscription, subscriptionToken, type WebPushSubscription } from "../src/push/subscription.ts";
import { failure, success, unknown, type Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REGISTRATION_URL = `${ORIGIN}/v1/devices`;

/** The host of the endpoint of the tests. */
const HOST = "push.test";

/** The endpoint of the tests: an `https` address on the host `push.test`. */
const ENDPOINT = `https://${HOST}/e1`;

/** A public address of the documentation range of RFC 5737, which the tests resolve the host to. */
const PUBLIC_ADDRESS = "203.0.113.5";

/** The detail of the problem of a blocked endpoint. */
const BLOCKED = "The endpoint resolves to a private, loopback or link-local address.";

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The `p256dh` key of a valid web push subscription: the 65 byte public key of the test VAPID key pair. */
const P256DH_KEY = TEST_VAPID_PUBLIC_KEY;

/** A valid web push subscription: an `https` endpoint on a host of the allowlist and valid keys. */
function validSubscription(endpoint: string = ENDPOINT): WebPushSubscription {
  return { endpoint, expirationTime: null, keys: { p256dh: P256DH_KEY, auth: AUTH_SECRET } };
}

/** A valid client device: the platform `webpush`, a subscription and one key package. */
function clientDevice(deviceId: string, subscription: unknown): Record<string, unknown> {
  return {
    device_id: deviceId,
    platform: "webpush",
    token: JSON.stringify(subscription),
    key_packages: ["key-package-1"],
  };
}

/** The signature key of a member: an Ed25519 key pair that the test generates. */
interface MemberKey {
  /** The thumbprint of the public key, which the `cnf` claim of a connection token names. */
  thumbprint: string;
  /** Signs a proof of possession with the key. */
  sign(claims: Record<string, unknown>): Promise<string>;
}

async function memberKey(): Promise<MemberKey> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof exported.x !== "string") throw new Error("The public key of the test has no member `x`.");
  const jwk = { kty: "OKP", crv: "Ed25519", x: exported.x } as const;
  // The thumbprint of RFC 7638: the required members in lexicographic order, without whitespace.
  const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${jwk.x}"}`;
  const thumbprint = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));

  return {
    thumbprint,
    async sign(claims: Record<string, unknown>): Promise<string> {
      const signingInput = `${encode({ typ: "dpop+jwt", alg: "EdDSA", jwk })}.${encode(claims)}`;
      const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(signingInput));
      return `${signingInput}.${base64url(signature)}`;
    },
  };
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function base64url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of the SHA-256 hash of a connection token: the `ath` claim of a proof. */
async function hash(value: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** A gateway whose only route is the registration of a device. */
interface Gateway {
  config: Config;
  router: Router;
  devices: DeviceStore;
  records: RecordStore;
}

/** A member of the tests: its signature key and its connection token. */
interface Member {
  key: MemberKey;
  token: string;
}

/** The request that a test push service received. */
interface PushRequest {
  method: string;
  path: string;
  body: string;
}

/** A test push service on the local machine: it records each request and answers with the status of the test. */
interface TestPushService {
  url: string;
  requests: PushRequest[];
  /** The status of the next answers. */
  status: number;
  close(): Promise<void>;
}

async function createTestPushService(): Promise<TestPushService> {
  const service: TestPushService = {
    url: "",
    requests: [],
    status: 201,
    async close(): Promise<void> {
      await server.stop(true);
    },
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request: Request): Promise<Response> {
      service.requests.push({
        method: request.method,
        path: new URL(request.url).pathname,
        body: await request.text(),
      });
      return new Response(null, { status: service.status });
    },
  });
  service.url = server.url.origin;
  return service;
}

/** The result of one attempt of a push notification, as the gateway records it. */
interface AttemptResult {
  deviceId: string;
  result: string;
  reason: string | null;
  status: number | null;
}

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let members: Map<string, Member>;
let proofs: number;
let directories: string[];

/** The addresses that the lookup of the tests gives for the host `push.test`. */
let addresses: string[];

/** The hosts that the lookup of the tests was asked for. */
let asked: string[];

/** The lookup of the tests: it gives the addresses that the test chooses, and no test needs a name server. */
const lookup: DnsLookup = async (host) => {
  asked.push(host);
  if (host !== HOST) return failure("not_found", "The host of the endpoint cannot be resolved.");
  return success([...addresses]);
};

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  config = value(loadConfig(environment.env));
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);

  members = new Map();
  for (const account of ["a1", "a2"]) {
    const key = await memberKey();
    const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
    members.set(account, { key, token });
  }
  proofs = 0;
  directories = [];
  addresses = [PUBLIC_ADDRESS];
  asked = [];
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/** A new data directory for a gateway of the tests. */
function dataDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-endpoint-"));
  directories.push(directory);
  return directory;
}

/**
 * Starts a gateway over a data directory, with the real checks of the token
 * and of the proof and with the lookup of the tests.
 *
 * The allowlist of the configuration is the allowlist of the tests unless the
 * argument names another one. A gateway over the data directory of an earlier
 * gateway is the restart of the gateway with another configuration.
 */
async function createGateway(directory: string, allowlist?: string): Promise<Gateway> {
  const gatewayConfig =
    allowlist === undefined
      ? config
      : value(loadConfig({ ...environment.env, WEBPUSH_ENDPOINT_ALLOWLIST: allowlist }));
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = value(await openRecordStore(directory, dataKey));
  const devices = value(await openDeviceStore(records, dataKey));
  const router = createRouter();
  const check = createTokenCheck(gatewayConfig, keys, clock);
  registerDevice(router, devices, check, createProofCheck(check, clock), gatewayConfig, records, lookup);
  return { config: gatewayConfig, router, devices, records };
}

/** A registration with the connection token of the account and a valid proof of possession. */
async function registrationRequest(account: string, body: unknown): Promise<Request> {
  const member = members.get(account);
  if (member === undefined) throw new Error(`The test has no member of the account ${account}.`);
  proofs += 1;
  const proof = await member.key.sign({
    htm: "POST",
    htu: REGISTRATION_URL,
    iat: clock.now(),
    jti: `proof-${proofs}`,
    ath: await hash(member.token),
  });
  return new Request(REGISTRATION_URL, {
    method: "POST",
    headers: { authorization: `DPoP ${member.token}`, dpop: proof, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Registers a device for an account and gives the answer of the gateway. */
async function register(gateway: Gateway, account: string, body: unknown): Promise<Response> {
  return gateway.router.handle(await registrationRequest(account, body));
}

/** The device identifiers of the devices of an account. */
async function deviceIds(gateway: Gateway, account: string): Promise<string[]> {
  return value(await gateway.devices.list(account)).map((entry) => entry.deviceId);
}

/**
 * One attempt of a push notification for a device: the check of the endpoint,
 * then the request.
 *
 * The function stands in for the adapter of Web Push. The request goes to the
 * test push service, whatever the host of the endpoint, because the endpoint
 * of a test names the host `push.test`, which no request reaches. A failed
 * check sends no request and gives the result `unknown`.
 */
async function attempt(gateway: Gateway, device: DeviceRecord, service: TestPushService): Promise<AttemptResult> {
  const parsed = device.token === null ? null : parseSubscription(device.token);
  if (parsed === null || !parsed.ok) {
    return { deviceId: device.deviceId, result: "unknown", reason: null, status: null };
  }
  const subscription = parsed.value;
  const checked = await checkEndpointBeforeSend(subscription, gateway.config.webpushEndpointAllowlist, lookup);
  if (!checked.ok) return { deviceId: device.deviceId, result: "unknown", reason: null, status: null };

  const answer = await fetch(`${service.url}${new URL(subscription.endpoint).pathname}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: JSON.stringify(offlineAlertPayload()),
  });
  const sent = answer.status >= 200 && answer.status < 300;
  return {
    deviceId: device.deviceId,
    result: sent ? "sent" : "rejected",
    reason: sent ? null : "error",
    status: answer.status,
  };
}

/** A publish to an account: one attempt for every device of the account. */
async function publish(gateway: Gateway, account: string, service: TestPushService): Promise<AttemptResult[]> {
  const devices = value(await gateway.devices.list(account));
  const results: AttemptResult[] = [];
  for (const device of devices) results.push(await attempt(gateway, device, service));
  return results;
}

test("PSH-38: a private address gets 400", async () => {
  const gateway = await createGateway(dataDirectory());

  // The host of the endpoint resolves to the loopback address.
  addresses = ["127.0.0.1"];
  const answer = await register(gateway, "a1", clientDevice("d1", validSubscription()));
  expect(answer.status).toBe(400);
  expect(answer.headers.get("content-type")).toBe("application/problem+json");
  expect(await answer.json()).toEqual({
    type: "about:blank",
    title: "Blocked endpoint",
    status: 400,
    detail: BLOCKED,
  });

  // The lookup was asked for the host of the endpoint, and the registration wrote nothing.
  expect(asked).toEqual([HOST]);
  expect(await deviceIds(gateway, "a1")).toEqual([]);

  // One address of a private range is enough, whatever the other addresses are.
  for (const address of [
    "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.1.1", "127.1.2.3", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::",
    "0.0.0.0", "100.64.0.1", "192.0.0.1", "198.18.0.1", "224.0.0.1", "240.0.0.1", "255.255.255.255", "::", "ff02::1", "::ffff:100.64.0.1",
  ]) {
    addresses = [PUBLIC_ADDRESS, address];
    const refused = await register(gateway, "a1", clientDevice("d1", validSubscription()));
    expect(refused.status).toBe(400);
    expect((await refused.json() as { title: string }).title).toBe("Blocked endpoint");
  }
  expect(await deviceIds(gateway, "a1")).toEqual([]);

  // A host that resolves to public addresses is registered.
  addresses = [PUBLIC_ADDRESS, "8.8.8.8", "2606:4700:4700::1111", "2001:db8::1"];
  const accepted = await register(gateway, "a1", clientDevice("d1", validSubscription()));
  expect(accepted.status).toBe(201);
  expect(value(await gateway.devices.read("a1/d1")).token).toBe(subscriptionToken(validSubscription()));

  // The checks of the module give the same answers as the registration.
  const allowlist = config.webpushEndpointAllowlist;
  for (const address of [
    "10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.0.0", "192.168.0.0", "192.168.255.255", "127.0.0.1", "127.255.255.255", "169.254.0.0", "169.254.255.255", "::1", "fe80::", "febf::1", "fc00::", "fdff::1", "::ffff:192.168.0.1", "::127.0.0.1", "0:0:0:0:0:ffff:a9fe:1",
    // The first and the last address of every range that is not public.
    "0.0.0.0", "0.255.255.255", // 0.0.0.0/8
    "100.64.0.0", "100.127.255.255", // 100.64.0.0/10
    "192.0.0.0", "192.0.0.255", // 192.0.0.0/24
    "198.18.0.0", "198.19.255.255", // 198.18.0.0/15
    "224.0.0.0", "239.255.255.255", // 224.0.0.0/4
    "240.0.0.0", "255.255.255.255", // 240.0.0.0/4
    "::", "::0.0.0.0", // the unspecified address
    "ff00::", "ff02::1", "ffff::1", // ff00::/8
    // The same ranges carried in an IPv6 address.
    "::ffff:0.0.0.0", "::ffff:100.64.0.1", "::ffff:192.0.0.1", "::ffff:198.18.0.1", "::ffff:224.0.0.1", "::ffff:240.0.0.1", "::ffff:255.255.255.255",
    "::100.64.0.1", "64:ff9b::6440:1", "64:ff9b:1::6440:1", "2002:6440:1::", "2002:c000:1::", "2002:c612:1::", "2002:e000:1::", "2002:f000:1::", "2002:ffff:ffff::",
  ]) {
    addresses = [address];
    const checked = await checkEndpointBeforeSend(validSubscription(), allowlist, lookup);
    expect(checked.ok).toBe(false);
    if (checked.kind !== "failure") throw new Error("The result is not a failure.");
    expect(checked.reason).toBe("blocked");
    expect(checked.message).toBe(BLOCKED);
  }
  for (const address of [
    "9.255.255.255", "11.0.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0", "126.255.255.255", "128.0.0.0", "169.253.255.255", "169.255.0.0", "203.0.113.5", "8.8.8.8", "2606:4700:4700::1111", "2001:db8::1", "::ffff:203.0.113.5", "fe7f::1", "fbff::1",
    // The addresses beside the ranges that are not public.
    "1.0.0.0", "100.63.255.255", "100.128.0.0", "192.0.1.0", "198.17.255.255", "198.20.0.0", "223.255.255.255", "feff::1",
    "::ffff:100.128.0.1", "64:ff9b::cb00:7105", "2002:cb00:7105::",
  ]) {
    addresses = [address];
    expect((await checkEndpointBeforeSend(validSubscription(), allowlist, lookup)).ok).toBe(true);
  }

  // An answer of the lookup that is no IP address is refused as well.
  for (const address of ["push.test", "1.2.3.4.5", "010.0.0.1", "256.1.1.1", "10.0.0", "::ffff:999.0.0.1", "fe80::1%eth0", "1:2:3:4:5:6:7:8:9", "2001:db8::1::2"]) {
    addresses = [address];
    const unreadable = await checkEndpointBeforeSend(validSubscription(), allowlist, lookup);
    expect(unreadable.ok).toBe(false);
    if (unreadable.kind !== "failure") throw new Error("The result is not a failure.");
    expect(unreadable.reason).toBe("address");
    expect(unreadable.message).toBe("The endpoint resolves to an address that is not an IP address.");
  }
  addresses = ["127.0.0.1"];
  expect((await register(gateway, "a1", clientDevice("d2", validSubscription()))).status).toBe(400);
  addresses = ["push.test"];
  expect((await register(gateway, "a1", clientDevice("d2", validSubscription()))).status).toBe(400);

  // A lookup that gives no address at all is refused as well.
  addresses = [];
  const empty = await register(gateway, "a1", clientDevice("d2", validSubscription()));
  expect(empty.status).toBe(400);
  expect(await empty.json()).toEqual({
    type: "about:blank",
    title: "Blocked endpoint",
    status: 400,
    detail: "The endpoint resolves to no address.",
  });
  expect(await deviceIds(gateway, "a1")).toEqual(["d1"]);

  // The host is checked against the allowlist and its scheme before it is resolved.
  asked = [];
  addresses = [PUBLIC_ADDRESS];
  expect((await checkEndpointBeforeSend(validSubscription("http://push.test/e1"), allowlist, lookup)).ok).toBe(false);
  expect((await checkEndpointBeforeSend(validSubscription("https://other.test/e1"), allowlist, lookup)).ok).toBe(false);
  expect((await checkEndpointBeforeSend(validSubscription("https://192.0.2.1/e1"), allowlist, lookup)).ok).toBe(false);
  expect(asked).toEqual([]);

  // The resolution gives the addresses of the lookup, and the outcome of a lookup that cannot answer.
  const recording: DnsLookup = async (host) => {
    asked.push(host);
    return success([PUBLIC_ADDRESS]);
  };
  expect(value(await resolveEndpoint(validSubscription(), recording))).toEqual([PUBLIC_ADDRESS]);
  // The lookup gets the host of the endpoint, without its port and without the brackets of an IPv6 address.
  expect(value(await resolveEndpoint({ ...validSubscription(), endpoint: "https://[2001:db8::1]:8443/e1" }, recording))).toEqual([PUBLIC_ADDRESS]);
  expect(asked).toEqual([HOST, "2001:db8::1"]);
  const failing: DnsLookup = async () => failure("not_found", "The host of the endpoint cannot be resolved.");
  const unknownLookup: DnsLookup = async () => unknown("The resolver does not answer.");
  expect(await resolveEndpoint(validSubscription(), failing)).toEqual(failure("not_found", "The host of the endpoint cannot be resolved."));
  expect(await checkEndpointBeforeSend(validSubscription(), allowlist, failing)).toEqual(failure("not_found", "The host of the endpoint cannot be resolved."));
  expect(await checkEndpointBeforeSend(validSubscription(), allowlist, unknownLookup)).toEqual(unknown("The resolver does not answer."));
  const noAddress: DnsLookup = async () => success([]);
  expect(await checkEndpointBeforeSend(validSubscription(), allowlist, noAddress)).toEqual(failure("address", "The endpoint resolves to no address."));
  expect(await resolveEndpoint({ ...validSubscription(), endpoint: "push.test/e1" }, lookup)).toEqual(failure("scheme", "The endpoint of the subscription is not an https address."));

  // A registration whose host is in the allowlist and cannot be resolved writes nothing and gets status 500.
  const unresolved = await createGateway(dataDirectory());
  const unresolvable = await register(unresolved, "a1", clientDevice("d1", validSubscription("https://web.push.apple.com/e1")));
  expect(unresolvable.status).toBe(500);
  expect((await unresolvable.json() as { detail: string }).detail).toBe("The host of the endpoint of the subscription cannot be resolved.");
  expect(await deviceIds(unresolved, "a1")).toEqual([]);
});

test("PSH-39: the check runs again before each send", async () => {
  const directory = dataDirectory();
  const service = await createTestPushService();
  try {
    const gateway = await createGateway(directory);
    expect((await register(gateway, "a1", clientDevice("d1", validSubscription()))).status).toBe(201);

    // The host resolves to a public address and the allowlist of the gateway names it: the request goes out.
    const first = await publish(gateway, "a1", service);
    expect(first).toEqual([{ deviceId: "d1", result: "sent", reason: null, status: 201 }]);
    expect(service.requests.length).toBe(1);
    expect(service.requests[0]?.path).toBe("/e1");
    expect(JSON.parse(service.requests[0]?.body ?? "{}")).toEqual({ text: "You have a new message." });

    // The gateway starts again over the same data directory with an allowlist without the host `push.test`.
    const restarted = await createGateway(directory, "other.test, *.push.apple.com");
    expect(restarted.config.webpushEndpointAllowlist).toEqual(["other.test", "*.push.apple.com"]);
    expect(await deviceIds(restarted, "a1")).toEqual(["d1"]);

    // A publish to the account sends no request to the test push service.
    const second = await publish(restarted, "a1", service);
    expect(second).toEqual([{ deviceId: "d1", result: "unknown", reason: null, status: null }]);
    expect(service.requests.length).toBe(1);

    // A retry runs the check again: the first attempt reaches the service, the host resolves to the loopback
    // address before the second attempt, and the second attempt sends no request.
    service.status = 503;
    const third = await attempt(gateway, value(await gateway.devices.read("a1/d1")), service);
    expect(third).toEqual({ deviceId: "d1", result: "rejected", reason: "error", status: 503 });
    expect(service.requests.length).toBe(2);
    addresses = ["127.0.0.1"];
    const fourth = await attempt(gateway, value(await gateway.devices.read("a1/d1")), service);
    expect(fourth).toEqual({ deviceId: "d1", result: "unknown", reason: null, status: null });
    expect(service.requests.length).toBe(2);
  } finally {
    await service.close();
  }
});

test("PSH-40: a failed check records unknown", async () => {
  const gateway = await createGateway(dataDirectory());
  const service = await createTestPushService();
  try {
    expect((await register(gateway, "a1", clientDevice("d1", validSubscription()))).status).toBe(201);

    // The host of the registered device resolves to a private address now.
    addresses = ["192.168.1.1"];
    const results = await publish(gateway, "a1", service);

    // The gateway records the result `unknown`, and it sends no request.
    expect(results).toEqual([{ deviceId: "d1", result: "unknown", reason: null, status: null }]);
    expect(service.requests).toEqual([]);

    // The device stays registered, with its subscription.
    const registered = value(await gateway.devices.read("a1/d1"));
    expect(registered.platform).toBe("webpush");
    expect(registered.token).toBe(subscriptionToken(validSubscription()));

    // The endpoint can resolve to a public address again: the next publish reaches the test push service.
    addresses = [PUBLIC_ADDRESS];
    expect(await publish(gateway, "a1", service)).toEqual([{ deviceId: "d1", result: "sent", reason: null, status: 201 }]);
    expect(service.requests.length).toBe(1);
  } finally {
    await service.close();
  }
});
