/**
 * The demonstration of the push notifications of the gateway.
 *
 * The script starts a test push service on the local machine, sends a message
 * alert for the device `d1` and an offline alert for the notifier `n1` through
 * the adapter of Web Push, and prints
 *
 * ```text
 * message alert sent for topic alerts
 * offline alert sent for notifier n1
 * ```
 *
 * The test push service records each request, decrypts its body with the keys
 * of the subscription of the device as a browser does, and answers with status
 * 201. The script prints a line only after the service decrypted the request
 * that the line names, and a step that fails stops the script with an error
 * before it prints the line of that step.
 *
 * The script reads nothing from the environment of the process and it uses no
 * subscription of a person and no key of a person: the VAPID key pair and the
 * key pairs of the subscriptions are generated for the run, the endpoint of a
 * subscription names the host `push.test` of the reserved domain `test`, and
 * the data directory is a temporary directory that the script removes. The
 * lookup of the demonstration resolves that host to a public address, and the
 * `fetchFn` of the adapter sends every request to the test push service, so
 * that no request leaves the local machine.
 */

import { createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import type { DnsLookup } from "../src/push/endpoint.ts";
import { messageAlertPayload, offlineAlertPayload } from "../src/push/payload.ts";
import { subscriptionToken, type WebPushSubscription } from "../src/push/subscription.ts";
import { createWebPushAdapter } from "../src/push/webpush.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
import type { DeviceRecord } from "../src/store/devices.ts";

/** The account of the demonstration. */
const ACCOUNT = "a1";

/** The device that receives the message alert. */
const MEMBER = "d1";

/** The notifier that receives the offline alert. */
const NOTIFIER = "n1";

/** The topic of the message of the demonstration. */
const TOPIC = "alerts";

/** The host of the endpoint of the subscriptions, a name of the reserved domain `test`. */
const ENDPOINT_HOST = "push.test";

/** A public address of the documentation range of RFC 5737, which the demonstration resolves the host to. */
const PUBLIC_ADDRESS = "203.0.113.5";

/** The time to live of the alerts of the demonstration, in seconds. */
const TTL_SECONDS = 3600;

/** The keys of the subscription of a device, which receive its push notifications. */
interface Receiver {
  subscription: WebPushSubscription;
  privateKey: CryptoKey;
  publicKey: Buffer;
  auth: Buffer;
}

/** A device of the demonstration with the keys of its subscription. */
interface DemoDevice {
  record: DeviceRecord;
  receiver: Receiver;
}

/** One request that the test push service received. */
interface PushRequest {
  path: string;
  authorization: string | null;
  body: Buffer;
  /** The JSON object of the decrypted body, or `null` when the body could not be decrypted. */
  payload: Record<string, unknown> | null;
}

/** The test push service of the demonstration. */
interface TestPushService {
  url: string;
  requests: PushRequest[];
  close(): Promise<void>;
}

/** Runs the demonstration. */
export async function runPushDemo(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-m3-s1-"));
  const member = await createDevice(MEMBER, "client");
  const notifier = await createDevice(NOTIFIER, "notifier");
  const service = createTestPushService([member, notifier]);
  try {
    const vapid = await createVapidKeys(directory);
    const loaded = loadConfig({
      DATA_DIR: join(directory, "data"),
      VAPID_SUBJECT: "mailto:ops@tukyr.test",
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY_FILE: vapid.privateKeyFile,
      WEBPUSH_ENDPOINT_ALLOWLIST: ENDPOINT_HOST,
    });
    if (!loaded.ok) throw new Error(message(loaded));

    const lookup: DnsLookup = async (host) =>
      host === ENDPOINT_HOST
        ? success([PUBLIC_ADDRESS])
        : failure("not_found", "The host of the endpoint cannot be resolved.");
    const fetchFn = ((input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      fetch(`${service.url}${new URL(String(input)).pathname}`, init)) as unknown as typeof fetch;
    const adapter = createWebPushAdapter(loaded.value, fetchFn, systemClock(), lookup);

    // The message alert of the message `m1` on the topic `alerts`, for the device `d1` that has no session.
    const messageAlert = await adapter.send(
      member.record,
      messageAlertPayload("m1", TOPIC, 1, "Tukyr demonstration"),
      { ttlSeconds: TTL_SECONDS, urgency: "high", topic: TOPIC },
    );
    const sent = check(messageAlert);
    if (sent.result !== "sent") throw new Error(`The message alert got the result ${sent.result}.`);
    checkRequest(service.requests[0], member, { text: "Tukyr demonstration", message_id: "m1", topic: TOPIC, sequence: 1 });
    console.log(`message alert sent for topic ${TOPIC}`);

    // The offline alert for the notifier `n1`, which is no member of the group of the message.
    const offlineAlert = await adapter.send(notifier.record, offlineAlertPayload(), {
      ttlSeconds: TTL_SECONDS,
      urgency: "high",
      topic: null,
    });
    const delivered = check(offlineAlert);
    if (delivered.result !== "sent") throw new Error(`The offline alert got the result ${delivered.result}.`);
    checkRequest(service.requests[1], notifier, { text: "You have a new message." });
    console.log(`offline alert sent for notifier ${NOTIFIER}`);
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** The value of a result that succeeded. */
function check<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(message(outcome));
  return outcome.value;
}

/**
 * Checks the request that the test push service received for a device: the
 * service decrypted its body with the keys of the subscription, and the
 * gateway signed it with its VAPID key.
 */
function checkRequest(
  request: PushRequest | undefined,
  device: DemoDevice,
  payload: Record<string, unknown>,
): void {
  if (request === undefined) throw new Error(`The test push service received no request for ${device.record.deviceId}.`);
  if (request.path !== `/${device.record.deviceId}`) {
    throw new Error(`The test push service received the request for ${request.path}.`);
  }
  if (request.authorization === null || !request.authorization.startsWith("vapid t=")) {
    throw new Error("The request carries no VAPID header.");
  }
  if (request.payload === null) throw new Error(`The test push service cannot decrypt the request for ${device.record.deviceId}.`);
  if (JSON.stringify(request.payload) !== JSON.stringify(payload)) {
    throw new Error(`The test push service read another payload for ${device.record.deviceId}.`);
  }
}

/** Creates a device of the demonstration with a subscription whose keys are generated for the run. */
async function createDevice(deviceId: string, kind: "client" | "notifier"): Promise<DemoDevice> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  if (!("privateKey" in pair)) throw new Error("The key of the demonstration is not a key pair.");
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
  const subscription: WebPushSubscription = {
    endpoint: `https://${ENDPOINT_HOST}/${deviceId}`,
    expirationTime: null,
    keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
  };
  return {
    record: {
      account: ACCOUNT,
      deviceId,
      platform: "webpush",
      kind,
      token: subscriptionToken(subscription),
      keyPackages: kind === "client" ? [`kp-${deviceId}`] : [],
    },
    receiver: { subscription, privateKey: pair.privateKey, publicKey, auth },
  };
}

/** Creates the VAPID key pair of the run and writes its private key into a file of mode `0600`. */
async function createVapidKeys(directory: string): Promise<{ publicKey: string; privateKeyFile: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The VAPID key of the demonstration is not a key pair.");
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (typeof jwk.d !== "string") throw new Error("The VAPID key of the demonstration has no private key.");

  const privateKeyFile = join(directory, "vapid.key");
  await writeFile(privateKeyFile, `${jwk.d}\n`, { mode: 0o600 });
  await chmod(privateKeyFile, 0o600);
  return { publicKey, privateKeyFile };
}

/**
 * Starts a test push service on the loopback interface.
 *
 * The service records each request and decrypts its body with the keys of the
 * subscription of the device whose path the request carries, as a browser
 * does. It answers with status 201.
 */
function createTestPushService(devices: DemoDevice[]): TestPushService {
  const service: TestPushService = {
    url: "",
    requests: [],
    async close(): Promise<void> {
      await server.stop(true);
    },
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      const body = Buffer.from(await request.arrayBuffer());
      const device = devices.find((entry) => `/${entry.record.deviceId}` === path);
      let payload: Record<string, unknown> | null = null;
      if (device !== undefined) {
        try {
          payload = JSON.parse((await decrypt(body, device.receiver)).toString("utf8")) as Record<string, unknown>;
        } catch {
          // The body is no payload for the keys of the subscription: the request keeps `null`.
        }
      }
      service.requests.push({ path, authorization: request.headers.get("authorization"), body, payload });
      return new Response(null, { status: 201 });
    },
  });
  service.url = server.url.origin;
  return service;
}

/**
 * Decrypts the body of a request with the keys of a subscription: the
 * `aes128gcm` encoding of RFC 8291.
 */
async function decrypt(body: Buffer, receiver: Receiver): Promise<Buffer> {
  const salt = body.subarray(0, 16);
  const keyIdLength = body[20] ?? 0;
  const serverPublic = body.subarray(21, 21 + keyIdLength);
  const cipher = body.subarray(21 + keyIdLength);

  const serverKey = await crypto.subtle.importKey("raw", new Uint8Array(serverPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = Buffer.from(await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, receiver.privateKey, 256));

  // The input keying material of RFC 8291: HKDF-Expand of the key of the `auth` secret.
  const key = createHmac("sha256", receiver.auth).update(shared).digest();
  const info = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), receiver.publicKey, serverPublic, Buffer.from([1])]);
  const input = createHmac("sha256", key).update(info).digest();

  const contentKey = Buffer.from(hkdfSync("sha256", input, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", input, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
  const decipher = createDecipheriv("aes-128-gcm", contentKey, nonce);
  decipher.setAuthTag(cipher.subarray(-16));
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]);
  // The last byte of the plain text is the delimiter `0x02` of the last record.
  if (plain[plain.length - 1] !== 2) throw new Error("The body has no delimiter of the last record.");
  return plain.subarray(0, -1);
}

if (import.meta.main) {
  await runPushDemo();
}
