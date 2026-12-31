/**
 * The Web Push request (PSH-41 to PSH-47).
 *
 * The tests drive `createWebPushAdapter` with a test push service on the local
 * machine, a replaceable clock and a lookup that gives the addresses of the
 * test, so that no test needs a name server, a real provider or a browser.
 *
 * The endpoint of the subscription names the host `push.test` of the reserved
 * domain `test`. The `fetchFn` of the adapter sends every request to the test
 * push service instead, and it keeps the path, the headers, the body and the
 * signal of the request.
 *
 * The test push service records each request and answers with the status that
 * the test chooses, or it accepts the request and sends no answer. It can also
 * answer with a body that breaks off after its first piece, or with a body
 * that never ends: the status of an answer counts as soon as it is there, and
 * the adapter reads no body.
 *
 * The tests decrypt the recorded body with the keys of the subscription. The
 * decryption uses the HKDF and the AES-GCM of `node:crypto`, so that it does
 * not repeat the derivation of the adapter, and it reads the example of
 * RFC 8291 as the standard body of the encoding.
 */

import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { DnsLookup } from "../src/push/endpoint.ts";
import type { PushOptions, PushResult, PushSender } from "../src/push/fallback.ts";
import { messageAlertPayload, offlineAlertPayload, type PushPayload } from "../src/push/payload.ts";
import { subscriptionToken, type WebPushSubscription } from "../src/push/subscription.ts";
import { createWebPushAdapter, encryptPayload } from "../src/push/webpush.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import type { DeviceRecord } from "../src/store/devices.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";

/** The time of the replaceable clock of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The host of the endpoint of the tests, a name of the reserved domain `test`. */
const HOST = "push.test";

/** The endpoint of the subscription of the tests. */
const ENDPOINT = `https://${HOST}/e1`;

/** A public address of the documentation range of RFC 5737, which the tests resolve the host to. */
const PUBLIC_ADDRESS = "203.0.113.5";

/** The `auth` secret of the subscription of the tests: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a);

/** The seconds for which the VAPID header of a request is valid. */
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

/** The payload of a message alert with a display text. */
const PAYLOAD = messageAlertPayload("m1", "alerts", 1, "display-marker-5");

/** The result of a request that the test push service accepted. */
const SENT = success({ result: "sent", reason: null, status: 201, retryAfter: null });

/** The result of a request that got no answer of a provider. */
const NO_ANSWER = success({ result: "unknown", reason: null, status: null, retryAfter: null });

/** The keys of the subscription of the tests, which receive the push notifications. */
interface Receiver {
  subscription: WebPushSubscription;
  privateKey: CryptoKey;
  publicKey: Buffer;
  auth: Buffer;
}

/** One request that the test push service received. */
interface PushRequest {
  method: string;
  path: string;
  /** The headers of the request, by their lower case names. */
  headers: Record<string, string>;
  body: Buffer;
}

/** A test push service on the local machine: it records each request and answers with the status of the test. */
interface TestPushService {
  url: string;
  requests: PushRequest[];
  /** The status of the next answers. */
  status: number;
  /** The `Retry-After` header of the next answers, or `null` for no header. */
  retryAfter: string | null;
  /** The `Location` header of the next answers, or `null` for no header. */
  location: string | null;
  /** A silent service accepts the request and sends no answer. */
  silent: boolean;
  /** The body of the next answers: no body, a body that breaks off after its first piece, or a body that never ends. */
  answerBody: "none" | "broken" | "endless";
  /** Tells whether the adapter released the body of an answer before its end. */
  released: boolean;
  /** Resolves when the service has recorded one more request. */
  waitForRequest(): Promise<void>;
  close(): Promise<void>;
}

/** The base64url text of a number of bytes. */
function keyOfBytes(bytes: number): string {
  return Buffer.alloc(bytes, 7).toString("base64url");
}

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The record of a request of the test push service. */
function requestAt(index: number): PushRequest {
  const request = service.requests[index];
  if (request === undefined) throw new Error(`The test push service received no request ${index}.`);
  return request;
}

/** Creates the keys of the subscription of the tests: a P-256 key pair and the `auth` secret. */
async function createReceiver(): Promise<Receiver> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = Buffer.from(AUTH_SECRET);
  return {
    subscription: {
      endpoint: ENDPOINT,
      expirationTime: null,
      keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
    },
    privateKey: pair.privateKey,
    publicKey,
    auth,
  };
}

/** The receiver of the example of section 5 of RFC 8291: its public key, its private key and its `auth` secret. */
async function exampleReceiver(): Promise<Receiver> {
  const publicKey = Buffer.from(
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "base64url",
  );
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
      x: publicKey.subarray(1, 33).toString("base64url"),
      y: publicKey.subarray(33, 65).toString("base64url"),
    },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const auth = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
  return {
    subscription: { endpoint: ENDPOINT, expirationTime: null, keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") } },
    privateKey,
    publicKey,
    auth,
  };
}

/** Starts a test push service on the loopback interface. */
function createTestPushService(): TestPushService {
  const waiting: (() => void)[] = [];
  const service: TestPushService = {
    url: "",
    requests: [],
    status: 201,
    retryAfter: null,
    location: null,
    silent: false,
    answerBody: "none",
    released: false,
    waitForRequest(): Promise<void> {
      return new Promise<void>((resolve) => waiting.push(resolve));
    },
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
        headers: Object.fromEntries(request.headers.entries()),
        body: Buffer.from(await request.arrayBuffer()),
      });
      for (const resolve of waiting.splice(0)) resolve();
      // A silent service accepts the request and sends no answer.
      if (service.silent) return new Promise<Response>(() => {});
      const headers = new Headers();
      if (service.retryAfter !== null) headers.set("retry-after", service.retryAfter);
      if (service.location !== null) headers.set("location", service.location);

      if (service.answerBody === "broken") {
        // The body breaks off: the service sends one piece and then destroys the connection.
        let pieces = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const connection = (request as Request & { socket?: { destroy(): void } }).socket;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
              pieces += 1;
              if (pieces > 1) return;
              controller.enqueue(Buffer.from("piece"));
              timer = setTimeout(() => connection?.destroy(), 100);
            },
            cancel(): void {
              clearTimeout(timer);
              service.released = true;
            },
          }),
          { status: service.status, headers },
        );
      }
      if (service.answerBody === "endless") {
        // The body never ends: the service sends one byte every half second.
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
              await new Promise<void>((resolve) => setTimeout(resolve, 500));
              try {
                controller.enqueue(Buffer.from("x"));
              } catch {
                // The adapter released the body while the service waited for the next piece.
              }
            },
            cancel(): void {
              service.released = true;
            },
          }),
          { status: service.status, headers },
        );
      }
      return new Response(null, { status: service.status, headers });
    },
  });
  service.url = server.url.origin;
  return service;
}

/** The `fetchFn` of the adapter: it sends every request to the test push service and keeps the path of the endpoint. */
function routeTo(target: TestPushService): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    fetch(`${target.url}${new URL(String(input)).pathname}`, init)) as unknown as typeof fetch;
}

/** A valid device of the account `a1` whose token is the subscription of the tests. */
function device(deviceId: string, kind: "client" | "notifier"): DeviceRecord {
  return {
    account: "a1",
    deviceId,
    platform: "webpush",
    kind,
    token: subscriptionToken(receiver.subscription),
    keyPackages: kind === "client" ? [`kp-${deviceId}`] : [],
  };
}

/** The options of a message alert, as the fallback gives them to the adapter. */
function options(topic: string | null, ttlSeconds = 60): PushOptions {
  return { ttlSeconds, urgency: "high", topic };
}

/**
 * Decrypts the body of a request with the keys of the subscription, as the
 * client of the device does: the `aes128gcm` encoding of RFC 8291.
 */
async function decrypt(body: Buffer, keys: Receiver = receiver): Promise<Buffer> {
  const salt = body.subarray(0, 16);
  const keyIdLength = body[20] ?? 0;
  const serverPublic = body.subarray(21, 21 + keyIdLength);
  const cipher = body.subarray(21 + keyIdLength);

  const serverKey = await crypto.subtle.importKey("raw", new Uint8Array(serverPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = Buffer.from(await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, keys.privateKey, 256));

  // The input keying material of RFC 8291: HKDF-Expand of the key of the `auth` secret.
  const key = createHmac("sha256", keys.auth).update(shared).digest();
  const info = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    keys.publicKey,
    serverPublic,
    Buffer.from([1]),
  ]);
  const input = createHmac("sha256", key).update(info).digest();

  const contentKey = Buffer.from(hkdfSync("sha256", input, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", input, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
  const decipher = createDecipheriv("aes-128-gcm", contentKey, nonce);
  decipher.setAuthTag(cipher.subarray(-16));
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]);
  // The last byte of the plain text is the delimiter `0x02` of the last record.
  expect(plain[plain.length - 1]).toBe(2);
  return plain.subarray(0, -1);
}

/** The JSON object of the decrypted body of a request. */
async function payloadOf(body: Buffer): Promise<Record<string, unknown>> {
  return JSON.parse((await decrypt(body)).toString("utf8")) as Record<string, unknown>;
}

/**
 * Checks the VAPID header of a request against the public key of the gateway
 * and gives the claims of its token.
 */
async function claimsOf(header: string | undefined): Promise<Record<string, unknown>> {
  const parts = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header ?? "");
  if (parts === null) throw new Error("The request has no VAPID header.");
  const tokenHeader = parts[1] ?? "";
  const tokenClaims = parts[2] ?? "";
  const signature = parts[3] ?? "";
  const publicKey = parts[4] ?? "";

  expect(publicKey).toBe(config.vapidPublicKey);
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(publicKey, "base64url"),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const verified = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    Buffer.from(signature, "base64url"),
    new TextEncoder().encode(`${tokenHeader}.${tokenClaims}`),
  );
  expect(verified).toBe(true);
  expect(JSON.parse(Buffer.from(tokenHeader, "base64url").toString("utf8"))).toEqual({ typ: "JWT", alg: "ES256" });
  return JSON.parse(Buffer.from(tokenClaims, "base64url").toString("utf8")) as Record<string, unknown>;
}

/** Lets the event loop run until a condition holds, and tells whether it holds within two seconds. */
async function until(condition: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt += 1) await Bun.sleep(5);
  return condition();
}

let clock: Clock;
let environment: TestEnv;
let config: Config;
let receiver: Receiver;
let service: TestPushService;
let adapter: PushSender;

/** The addresses that the lookup of the tests gives for the host `push.test`. */
let addresses: string[];

/** The lookup of the tests: it gives the addresses that the test chooses, and no test needs a name server. */
const lookup: DnsLookup = async (host) => {
  if (host !== HOST) return failure("not_found", "The host of the endpoint cannot be resolved.");
  return success([...addresses]);
};

beforeEach(async () => {
  clock = { now: () => NOW };
  environment = createTestEnv();
  config = value(loadConfig(environment.env));
  receiver = await createReceiver();
  service = createTestPushService();
  addresses = [PUBLIC_ADDRESS];
  adapter = createWebPushAdapter(config, routeTo(service), clock, lookup);
});

afterEach(async () => {
  jest.useRealTimers();
  await service.close();
  environment.cleanup();
});

test("PSH-41: the test push service decrypts the payload", async () => {
  // The decryption of the tests reads the example of section 5 of RFC 8291 with the keys of its receiver.
  const example = Buffer.from(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    "base64url",
  );
  expect((await decrypt(example, await exampleReceiver())).toString("utf8")).toBe("When I grow up, I want to be a watermelon");

  // The wire form of a payload comes from its `toJSON`, which the adapter keeps by stringifying the payload itself:
  // a copy that spreads the payload carries the key `messageId` instead of the key `message_id`.
  expect(JSON.stringify({ ...PAYLOAD })).toContain('"messageId"');

  // One call of the adapter sends one request and retries nothing itself, so that every attempt of a push
  // notification runs the check of the endpoint again.
  const send = async (): Promise<Outcome<PushResult>> => {
    const before = service.requests.length;
    const outcome = await adapter.send(device("d1", "client"), PAYLOAD, options("alerts"));
    expect(service.requests.length).toBe(before + 1);
    return outcome;
  };

  expect(await send()).toEqual(SENT);
  const request = requestAt(0);
  expect(request.method).toBe("POST");
  expect(request.path).toBe("/e1");
  expect(request.headers["content-encoding"]).toBe("aes128gcm");
  expect(request.headers["content-type"]).toBe("application/octet-stream");

  // The body is the `aes128gcm` encoding of RFC 8291: a salt of 16 bytes, the record size 4096 and a key identifier of 65 bytes.
  expect(request.body.readUInt32BE(16)).toBe(4096);
  expect(request.body[20]).toBe(65);
  expect(request.body.length).toBe(16 + 4 + 1 + 65 + Buffer.byteLength(JSON.stringify(PAYLOAD)) + 1 + 16);

  // The test push service decrypts the recorded body with the keys of the subscription and reads the text.
  expect(await payloadOf(request.body)).toEqual({
    text: "display-marker-5",
    message_id: "m1",
    topic: "alerts",
    sequence: 1,
  });

  // The request is signed with the VAPID key pair of the gateway. The token is valid for 12 hours, and its audience
  // is the origin of the endpoint.
  const claims = await claimsOf(request.headers.authorization);
  expect(claims).toEqual({
    aud: "https://push.test",
    exp: NOW + VAPID_LIFETIME_SECONDS,
    sub: "mailto:ops@tukyr.test",
  });
  expect(Number(claims.exp) - NOW).toBeLessThanOrEqual(24 * 60 * 60);

  // Every request carries its own salt and its own ephemeral key, so two requests of one payload differ.
  expect(await send()).toEqual(SENT);
  expect(requestAt(1).body.equals(request.body)).toBe(false);
  expect(await payloadOf(requestAt(1).body)).toEqual(await payloadOf(request.body));

  // The answer of the provider gives the result and the reason of table 2 of the push specification.
  service.status = 429;
  service.retryAfter = "5";
  expect(await send()).toEqual(success({ result: "rejected", reason: "rate_limited", status: 429, retryAfter: 5 }));
  // The `Retry-After` header is read as a date as well: the seconds from the time of the clock until the date.
  service.retryAfter = new Date((NOW + 20) * 1000).toUTCString();
  expect(await send()).toEqual(success({ result: "rejected", reason: "rate_limited", status: 429, retryAfter: 20 }));
  service.retryAfter = new Date((NOW - 20) * 1000).toUTCString();
  expect(await send()).toEqual(success({ result: "rejected", reason: "rate_limited", status: 429, retryAfter: 0 }));
  // A header that is neither a number of seconds nor a date is no `Retry-After`.
  service.retryAfter = "soon";
  expect(await send()).toEqual(success({ result: "rejected", reason: "rate_limited", status: 429, retryAfter: null }));
  service.status = 503;
  service.retryAfter = null;
  expect(await send()).toEqual(success({ result: "rejected", reason: "error", status: 503, retryAfter: null }));
  service.status = 410;
  expect(await send()).toEqual(success({ result: "rejected", reason: "unregistered", status: 410, retryAfter: null }));

  // A redirect is an answer like every other status, and the adapter sends no second request to the location.
  service.status = 301;
  service.location = "/other";
  expect(await send()).toEqual(success({ result: "rejected", reason: "rejected", status: 301, retryAfter: null }));
  const attempts = service.requests.length;
  expect(attempts).toBe(9);
  expect(service.requests.every((entry) => entry.path === "/e1")).toBe(true);

  // The endpoint is checked again before each attempt: a host that resolves to a private address gets no request.
  addresses = ["127.0.0.1"];
  expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts"))).toEqual(NO_ANSWER);
  expect(service.requests).toHaveLength(attempts);

  // A device whose token is no subscription gets the result `unknown` as well, without a request and without an
  // error: a token that is no JSON subscription, a subscription without an endpoint and a subscription whose
  // endpoint is no `https` address.
  addresses = [PUBLIC_ADDRESS];
  for (const token of [
    null,
    "not a subscription",
    '{"endpoint": 5}',
    subscriptionToken({ ...receiver.subscription, endpoint: `http://${HOST}/e1` }),
  ]) {
    const other: DeviceRecord = { ...device("d1", "client"), token };
    expect(await adapter.send(other, PAYLOAD, options("alerts"))).toEqual(NO_ANSWER);
  }
  expect(service.requests).toHaveLength(attempts);
});

test("PSH-42: the payload before the encryption is at most 3993 bytes", async () => {
  // A message with a display text of 128 characters on a topic of 64 characters.
  const payload = messageAlertPayload("m1", "t".repeat(64), 1, "d".repeat(128));
  const plain = Buffer.from(JSON.stringify(payload), "utf8");
  expect(plain.length).toBeLessThanOrEqual(3993);

  const encrypted = await encryptPayload(payload, receiver.subscription);
  expect(encrypted.ok).toBe(true);
  expect(await decrypt(Buffer.from(value(encrypted)))).toEqual(plain);
  expect(await adapter.send(device("d1", "client"), payload, options(payload.topic))).toEqual(SENT);
  expect(await decrypt(requestAt(0).body)).toEqual(plain);

  // The size is counted in bytes before the encryption. A payload of exactly 3993 bytes is encrypted, and one byte
  // more is refused and sends no request. The text is set on the payload itself, so that the wire form of the
  // payload stays the form of the payload module.
  const sized = (text: string): PushPayload => {
    const payload = messageAlertPayload("m1", "t".repeat(64), 1, "x".repeat(128));
    payload.text = text;
    return payload;
  };
  const overhead = Buffer.byteLength(JSON.stringify(sized("")), "utf8");
  const largest = sized("x".repeat(3993 - overhead));
  expect(Buffer.byteLength(JSON.stringify(largest), "utf8")).toBe(3993);
  const encryptedLargest = await encryptPayload(largest, receiver.subscription);
  expect(encryptedLargest.ok).toBe(true);
  expect(await payloadOf(Buffer.from(value(encryptedLargest)))).toEqual({
    text: largest.text,
    message_id: "m1",
    topic: "t".repeat(64),
    sequence: 1,
  });

  const refused = failure("too_large", "The payload is larger than 3993 bytes.");
  const tooLarge = sized("x".repeat(3994 - overhead));
  expect(Buffer.byteLength(JSON.stringify(tooLarge), "utf8")).toBe(3994);
  expect(await encryptPayload(tooLarge, receiver.subscription)).toEqual(refused);
  expect(await adapter.send(device("d1", "client"), tooLarge, options(tooLarge.topic))).toEqual(refused);
  expect(service.requests).toHaveLength(1);

  // A text whose characters take two bytes each is counted with its bytes.
  const wide = sized("é".repeat(3993 - overhead));
  expect(Buffer.byteLength(JSON.stringify(wide), "utf8")).toBeGreaterThan(3993);
  expect(await encryptPayload(wide, receiver.subscription)).toEqual(refused);

  // Keys that are no `p256dh` key of 65 bytes and no `auth` secret of 16 bytes encrypt nothing.
  const invalid = failure("invalid", "The keys of the subscription are not valid.");
  for (const keys of [
    { p256dh: keyOfBytes(64), auth: receiver.subscription.keys.auth },
    { p256dh: receiver.subscription.keys.p256dh, auth: keyOfBytes(15) },
    { p256dh: "not base64url!", auth: receiver.subscription.keys.auth },
  ]) {
    expect(await encryptPayload(payload, { ...receiver.subscription, keys })).toEqual(invalid);
  }
});

test("PSH-43: the TTL header is the seconds until the expiry", async () => {
  // A message with the time to live of 60 seconds.
  expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts", 60))).toEqual(SENT);
  expect(["60", "59"]).toContain(requestAt(0).headers.ttl ?? "");

  // The header is whole seconds, and it is never below 0.
  for (const [ttlSeconds, expected] of [
    [0, "0"],
    [59.9, "59"],
    [-5, "0"],
    [86_400, "86400"],
  ] as const) {
    expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts", ttlSeconds))).toEqual(SENT);
    expect(requestAt(service.requests.length - 1).headers.ttl).toBe(expected);
  }
});

test("PSH-44: the Urgency header is high", async () => {
  expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts"))).toEqual(SENT);
  expect(requestAt(0).headers.urgency).toBe("high");

  // An offline alert for a notifier carries it as well, whatever urgency the options name.
  const offline = offlineAlertPayload();
  expect(await adapter.send(device("n1", "notifier"), offline, { ttlSeconds: 60, urgency: "low", topic: null })).toEqual(SENT);
  expect(requestAt(1).headers.urgency).toBe("high");
  expect(await payloadOf(requestAt(1).body)).toEqual({ text: "You have a new message." });
});

test("PSH-45: a request without an answer ends after 10 seconds", async () => {
  jest.useFakeTimers();
  try {
    // The test push service accepts the request and sends no answer.
    service.silent = true;
    let settled = false;
    const pending = adapter
      .send(device("d1", "client"), PAYLOAD, options("alerts"))
      .then((outcome) => {
        settled = true;
        return outcome;
      });
    await service.waitForRequest();

    // The request is still on its way after 9.999 seconds, and it ends after 10 seconds with the result `unknown`.
    jest.advanceTimersByTime(9_999);
    expect(settled).toBe(false);
    jest.advanceTimersByTime(1);
    expect(await pending).toEqual(NO_ANSWER);
    expect(service.requests).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }

  // A service that answers ends the request at once.
  service.silent = false;
  expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts"))).toEqual(SENT);

});

test("201 with a body that breaks off is sent", async () => {
  // The test push service answers with status 201, sends one piece of the body and then destroys the connection.
  service.answerBody = "broken";

  // The status counts as soon as it is there: the adapter releases the body and never reads it, so the broken body
  // does not turn the answer into a request without an answer.
  expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts"))).toEqual(SENT);
  expect(service.requests).toHaveLength(1);
  expect(await until(() => service.released)).toBe(true);
});

test("201 with a body that never ends is sent at once", async () => {
  // The test push service answers with status 201 and a body that sends one byte every half second and never ends.
  service.answerBody = "endless";
  const started = Date.now();

  // The adapter waits for the answer and not for the body: the result is there with the first byte of the body, long
  // before the body ends, and the body is released.
  expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts"))).toEqual(SENT);
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(service.requests).toHaveLength(1);
  expect(await until(() => service.released)).toBe(true);
});

test("PSH-46: the Topic header is the topic", async () => {
  // A message on the topic `alerts`.
  expect(await adapter.send(device("d1", "client"), PAYLOAD, options("alerts"))).toEqual(SENT);
  expect(requestAt(0).headers.topic).toBe("alerts");

  // Every topic of `[A-Za-z0-9_-]{1,32}` is a collapse identifier, and the longest one has 32 characters.
  for (const topic of ["a", "Team_Alerts-2026", "0".repeat(32)]) {
    const payload = messageAlertPayload("m1", topic, 1, null);
    expect(await adapter.send(device("d1", "client"), payload, options(topic))).toEqual(SENT);
    expect(requestAt(service.requests.length - 1).headers.topic).toBe(topic);
  }
});

test("PSH-47: a topic that does not fit gives no Topic header", async () => {
  // A message on the topic `team.alerts`.
  const payload = messageAlertPayload("m1", "team.alerts", 1, null);
  expect(await adapter.send(device("d1", "client"), payload, options("team.alerts"))).toEqual(SENT);
  expect(requestAt(0).headers.topic).toBeUndefined();
  expect(await payloadOf(requestAt(0).body)).toEqual({
    text: "You have a new message.",
    message_id: "m1",
    topic: "team.alerts",
    sequence: 1,
  });

  // A topic of 33 characters, an empty topic, a topic with a space and a topic outside the ASCII range fit as little.
  for (const topic of ["0".repeat(33), "", "team alerts", "équipe", "team/alerts", "team:alerts"]) {
    const other = messageAlertPayload("m1", topic, 1, null);
    expect(await adapter.send(device("d1", "client"), other, options(topic))).toEqual(SENT);
    expect(requestAt(service.requests.length - 1).headers.topic).toBeUndefined();
  }

  // An offline alert has no topic and no `Topic` header.
  expect(await adapter.send(device("n1", "notifier"), offlineAlertPayload(), options(null))).toEqual(SENT);
  const offline = requestAt(service.requests.length - 1);
  expect(offline.headers.topic).toBeUndefined();
  expect(await payloadOf(offline.body)).toEqual({ text: "You have a new message." });
});
