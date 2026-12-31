/**
 * The demonstration of the web app: a notifier registers, a message is
 * published and the alerts of the message are sent.
 *
 * The script runs the gateway in its own process, without a port of its own:
 * the requests of the page and the publish request go to the router of the
 * gateway, and the requests of the adapter of Web Push go to a test push
 * service on the loopback interface. It prints
 *
 * ```text
 * notifier n1 registered
 * message published for topic alerts
 * message alert sent for topic alerts
 * offline alert sent for notifier n1
 * ```
 *
 * The four lines are the steps of the demonstration:
 *
 * 1. The page of the web app subscribes to push and registers the notifier
 *    `n1` for the account `a1` of its sign-in session. The page is the real
 *    `subscribeAndRegister` of `src/webapp/public/app.js`, and the gateway is
 *    the real route `webappRegistration` with the real router, the real
 *    sign-in sessions and the real store of the devices.
 * 2. The service `p1` publishes a message to the account `a1` on the topic
 *    `alerts` with an HTTP `POST` request to `/v1/messages`. The gateway
 *    accepts it with the real `publishRoutes`.
 * 3. The device `d1` is a member of the group of the message and has no
 *    session, so the push fallback requests a message alert for it. The
 *    adapter of Web Push encrypts the payload with the keys of the
 *    subscription of `d1`, and the test push service decrypts it.
 * 4. The notifier `n1` is no member of the group of the message, so the push
 *    fallback requests an offline alert for it. The offline alert carries the
 *    generic text and names no message.
 *
 * A line is printed only after the step that it names succeeded, and a step
 * that fails stops the script with an error before it prints the line of that
 * step.
 *
 * The script reads nothing from the environment of the process, and it uses
 * no token, no subscription and no key of a person: the token issuer is the
 * test issuer of the tests on the loopback interface, the VAPID key pair and
 * the key pairs of the subscriptions are generated for the run, the endpoint
 * of a subscription names the host `push.test` of the reserved domain `test`,
 * and the data directory is a temporary directory that the script removes.
 * The lookup of the demonstration resolves that host to a public address, and
 * the `fetchFn` of the adapter sends every request to the test push service,
 * so that no request leaves the local machine.
 */

import { createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import { systemClock, type Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { openGroupStore } from "../src/groups/groups.ts";
import { readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { openGrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import { publishRequestServices, publishRoutes, type PublishStores } from "../src/messaging/publish.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore } from "../src/messaging/topics.ts";
import type { DnsLookup } from "../src/push/endpoint.ts";
import { createAlertPublisher, type PushSender } from "../src/push/fallback.ts";
import { subscriptionToken, type WebPushSubscription } from "../src/push/subscription.ts";
import { createWebPushAdapter } from "../src/push/webpush.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../src/result.ts";
import { createSessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceRecord } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore } from "../src/store/revocations.ts";
import { webappRegistration } from "../src/webapp/registration.ts";
import { openSigninSessions } from "../src/webapp/signin.ts";
import { createTestIssuer, type TestIssuer } from "../tests/fixtures/issuer.ts";

/** The origin of the gateway of the demonstration. */
const ORIGIN = "https://gateway.test";

/** The account of the demonstration. */
const ACCOUNT = "a1";

/** The service that publishes the message. */
const SERVICE = "p1";

/** The device that receives the message alert: a member of the group of the message without a session. */
const MEMBER = "d1";

/** The notifier that receives the offline alert: a device of the account outside the group of the message. */
const NOTIFIER = "n1";

/** The topic of the message of the demonstration. */
const TOPIC = "alerts";

/** The audience and the scope of the connection tokens of the demonstration. */
const AUDIENCE = "tukyr";
const SCOPE = "tukyr";

/** The identifier of the sign-in session of the page, and its cookie. */
const SESSION_ID = "session-of-the-demo";
const SESSION_COOKIE = `__Host-session=${SESSION_ID}`;

/** The seconds for which the sign-in session of the page is valid. */
const SESSION_SECONDS = 3600;

/** The host of the endpoint of the subscriptions, a name of the reserved domain `test`. */
const ENDPOINT_HOST = "push.test";

/** A public address of the documentation range of RFC 5737, which the demonstration resolves the host to. */
const PUBLIC_ADDRESS = "203.0.113.5";

/** The base64url text of the application message of the demonstration, which the gateway cannot read. */
const APPLICATION_MESSAGE = Buffer.from("application-message-of-the-demo", "utf8").toString("base64url");

/** The text of an alert for a message without a display text (PSH-22). */
const GENERIC_TEXT = "You have a new message.";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The number of publish requests that a sender may send in a minute. */
const PUBLISH_LIMIT = 120;
const PUBLISH_WINDOW_SECONDS = 60;

/** The milliseconds that the demonstration waits for a request of the test push service and for its record. */
const WAIT_MS = 10_000;

/** The kind of the record of a request of a push notification. */
const ALERT_RECORD_KIND = "alert-request";

const encoder = new TextEncoder();

/** What the page asks of a browser for its subscription: the `BrowserLike` of `src/webapp/public/app.js`. */
interface BrowserLike {
  permission(): Promise<string>;
  subscribe(options: object): Promise<object | null>;
  getSubscription(): Promise<object | null>;
  unsubscribe(): Promise<boolean>;
}

/** The functions that `src/webapp/public/app.js` gives to the demonstration. */
interface PageModule {
  subscribeAndRegister(
    browser: BrowserLike,
    storage: Storage,
    vapidKey: string,
    fetchFn: typeof fetch,
  ): Promise<Outcome<number>>;
}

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
  urgency: string | null;
  topic: string | null;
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

/** The record of one request of a push notification, as the gateway wrote it. */
interface AlertRecord {
  alert: string;
  deviceId: string;
  result: string;
  status: number | null;
}

/** Runs the demonstration. */
export async function runWebAppDemo(): Promise<void> {
  const clock = systemClock();
  const issuer = await createTestIssuer(clock);
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-m3-s2-"));
  const member = await createDevice(MEMBER, "client");
  const notifier = await createDevice(NOTIFIER, "notifier");
  const service = createTestPushService([member, notifier]);
  try {
    const vapid = await createVapidKeys(directory);
    const loaded = loadConfig({
      DATA_DIR: join(directory, "data"),
      OIDC_ISSUER: issuer.url,
      OIDC_AUDIENCE: AUDIENCE,
      OIDC_SCOPE: SCOPE,
      PUBLISH_POLICY: JSON.stringify([{ service: SERVICE, account: ACCOUNT, topics: [TOPIC] }]),
      VAPID_SUBJECT: "mailto:ops@tukyr.test",
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY_FILE: vapid.privateKeyFile,
      WEBPUSH_ENDPOINT_ALLOWLIST: ENDPOINT_HOST,
    });
    if (!loaded.ok) throw new Error(message(loaded));
    const config = loaded.value;

    const keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
    if (!(await keys.refresh()).ok) throw new Error("The test issuer cannot be read.");

    const dataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const records = check(await openRecordStore(config.dataDir, dataKey));
    const devices = check(await openDeviceStore(records, dataKey));
    const revocations = check(await openRevocationStore(records));
    const groups = openGroupStore(records);
    const registry = createSessionRegistry();

    // The host of the endpoints resolves to a public address, and every request of the adapter goes to the test push service.
    const lookup: DnsLookup = async (host) =>
      host === ENDPOINT_HOST
        ? success([PUBLIC_ADDRESS])
        : failure("not_found", "The host of the endpoint cannot be resolved.");
    const pushFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      fetch(`${service.url}${new URL(String(input)).pathname}`, init)) as unknown as typeof fetch;
    const adapters = new Map<string, PushSender>([["webpush", createWebPushAdapter(config, pushFetch, clock, lookup)]]);

    // The gateway: the route of the registration of the web app and the route of the publish request.
    const router = createRouter();
    const sessions = openSigninSessions(clock);
    webappRegistration(router, sessions, devices, config, records, lookup, registry);
    const stores: PublishStores = {
      policy: config.publishPolicy,
      devices,
      groups,
      records,
      topics: openTopicStore(records),
      revocations,
      grants: openGrantStore(records),
      clock,
      idempotency: openIdempotencyStore(records),
      limiter: createRateLimiter(PUBLISH_LIMIT, PUBLISH_WINDOW_SECONDS, clock),
      maxChars: MAX_CHARS,
    };
    const alerts = createAlertPublisher(records, registry, devices, adapters, revocations, clock, (id) => groups.read(id));
    publishRoutes(router, createTokenCheck(config, keys, clock), publishRequestServices(stores, alerts));

    // The device `d1` of the account `a1` and the group of the service `p1` and the account `a1`, whose members are
    // the service and the device `d1`. The notifier `n1` is no member of the group.
    check(await devices.save(member.record));
    check(
      await groups.create({
        id: base64url(crypto.getRandomValues(new Uint8Array(32)).buffer),
        kind: "service",
        accounts: [ACCOUNT],
        service: SERVICE,
        epoch: 0,
        members: [`service:${SERVICE}`, MEMBER],
        broken: false,
      }),
    );

    // The sign-in session of the page. Its connection token stays in the memory of the gateway: the page never receives it.
    sessions.add({
      id: SESSION_ID,
      account: ACCOUNT,
      token: await connectionToken(issuer, ACCOUNT, clock),
      expiresAt: clock.now() + SESSION_SECONDS,
    });

    // The page subscribes to push with the VAPID public key of the gateway and registers the notifier `n1`.
    const page = await loadPage();
    const registered = await page.subscribeAndRegister(
      pageBrowser(notifier.receiver.subscription, config.vapidPublicKey),
      pageStorage(NOTIFIER),
      config.vapidPublicKey,
      pageFetch(router),
    );
    if (!registered.ok) throw new Error(`The registration of the notifier got no answer: ${message(registered)}.`);
    if (registered.value !== 200 && registered.value !== 201) {
      throw new Error(`The gateway refused the registration of the notifier with status ${registered.value}.`);
    }
    const notifierRecord = check(await devices.read(`${ACCOUNT}/${NOTIFIER}`));
    if (notifierRecord.kind !== "notifier" || notifierRecord.token !== subscriptionToken(notifier.receiver.subscription)) {
      throw new Error(`The gateway holds no notifier ${NOTIFIER} with the subscription of the page.`);
    }
    console.log(`notifier ${NOTIFIER} registered`);

    // The service `p1` publishes a message to the account `a1` on the topic `alerts`.
    const answer = await router.handle(
      new Request(`${ORIGIN}/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await connectionToken(issuer, SERVICE, clock)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          recipient: ACCOUNT,
          channel: "service",
          topic: TOPIC,
          message: APPLICATION_MESSAGE,
          idempotency_key: "demo-m3-s2-1",
        }),
      }),
    );
    if (answer.status !== 202) throw new Error(`The message was refused with status ${answer.status}.`);
    const published: unknown = await answer.json();
    if (!isRecord(published) || typeof published.message_id !== "string" || published.sequence !== 1) {
      throw new Error("The answer of the gateway does not hold the identifier of the message and the sequence 1.");
    }
    const messageId = published.message_id;
    console.log(`message published for topic ${TOPIC}`);

    // The route answers without waiting for the alerts: the script waits for the requests of the test push service
    // and for the records of the gateway, which tell that the provider answered.
    const messageAlert = await waitFor(() => requestFor(service, MEMBER), `the message alert for ${MEMBER}`);
    checkRequest(messageAlert, MEMBER, {
      text: GENERIC_TEXT,
      message_id: messageId,
      topic: TOPIC,
      sequence: 1,
    });
    if (messageAlert.topic !== TOPIC) throw new Error("The message alert carries no Topic header of the topic alerts.");
    await waitForAlert(records, `${ACCOUNT}/${MEMBER}/${messageId}`, "message", MEMBER);
    console.log(`message alert sent for topic ${TOPIC}`);

    const offlineAlert = await waitFor(() => requestFor(service, NOTIFIER), `the offline alert for ${NOTIFIER}`);
    checkRequest(offlineAlert, NOTIFIER, { text: GENERIC_TEXT });
    if (offlineAlert.topic !== null) throw new Error("The offline alert carries a Topic header.");
    await waitForAlert(records, `${ACCOUNT}/${NOTIFIER}/${messageId}`, "offline", NOTIFIER);
    console.log(`offline alert sent for notifier ${NOTIFIER}`);
  } finally {
    await service.close();
    await issuer.close();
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

/** Tells whether a value is a JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The base64url of bytes. */
function base64url(bytes: ArrayBufferLike): string {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * Loads the script of the page.
 *
 * The script is JavaScript, and the strict type check of the repository reads
 * no JavaScript file. The script declares the type of its function, and the
 * script gives it.
 */
async function loadPage(): Promise<PageModule> {
  const module: unknown = await import(new URL("../src/webapp/public/app.js", import.meta.url).href);
  if (typeof module !== "object" || module === null || typeof (module as Record<string, unknown>).subscribeAndRegister !== "function") {
    throw new Error("The script of the page gives no subscribeAndRegister.");
  }
  return module as PageModule;
}

/**
 * The browser of the page of the demonstration.
 *
 * The permission is `granted`, and the browser gives the subscription of the
 * notifier. It refuses a subscription whose options are not the options of
 * the page: `userVisibleOnly` true and the VAPID public key of the gateway.
 */
function pageBrowser(subscription: WebPushSubscription, vapidKey: string): BrowserLike {
  return {
    permission: async () => "granted",
    subscribe: async (options) => {
      const { userVisibleOnly, applicationServerKey } = options as { userVisibleOnly?: unknown; applicationServerKey?: unknown };
      const key = applicationServerKey instanceof Uint8Array ? Buffer.from(applicationServerKey).toString("base64url") : null;
      if (userVisibleOnly !== true || key !== vapidKey) {
        throw new Error("The page did not subscribe with the VAPID public key of the gateway.");
      }
      return { ...subscription };
    },
    getSubscription: async () => ({ ...subscription }),
    unsubscribe: async () => true,
  };
}

/** The local storage of the page, which holds the device identifier of the notifier. */
function pageStorage(deviceId: string): Storage {
  const items = new Map<string, string>([["device_id", deviceId]]);
  return {
    get length(): number {
      return items.size;
    },
    clear(): void {
      items.clear();
    },
    getItem(key: string): string | null {
      return items.get(key) ?? null;
    },
    key(index: number): string | null {
      return [...items.keys()][index] ?? null;
    },
    removeItem(key: string): void {
      items.delete(key);
    },
    setItem(key: string, value: string): void {
      items.set(key, value);
    },
  };
}

/**
 * The `fetch` of the page: it sends a request of the page to the router of
 * the gateway, as a browser sends it to the origin of the gateway, with the
 * cookie of the sign-in session and the `Origin` header of the gateway.
 */
function pageFetch(router: Router): typeof fetch {
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const address = input instanceof Request ? input.url : String(input);
    const request = new Request(new URL(address, ORIGIN).href, init);
    const headers = new Headers(request.headers);
    headers.set("cookie", SESSION_COOKIE);
    headers.set("origin", ORIGIN);
    return router.handle(new Request(request.url, { method: request.method, headers, body: await request.text() }));
  };
  // The runtime declares `preconnect` beside `fetch`, so a function alone is no `typeof fetch`.
  return fetchFn as typeof fetch;
}

/**
 * A connection token of the test issuer for a subject, bound to a key of the
 * run. The token is generated for the demonstration and is no token of a
 * person.
 */
async function connectionToken(issuer: TestIssuer, subject: string, clock: Clock): Promise<string> {
  const jkt = base64url(await crypto.subtle.digest("SHA-256", encoder.encode(`key-of-${subject}-${clock.now()}`)));
  return issuer.token({ sub: subject, aud: AUDIENCE, scope: SCOPE, cnf: { jkt } });
}

/** Waits for a value of the demonstration, and gives it. */
async function waitFor<T>(read: () => T | null | Promise<T | null>, what: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() >= deadline) throw new Error(`The demonstration waited ${WAIT_MS} ms for ${what}.`);
    await Bun.sleep(10);
  }
}

/** The request that the test push service received for a device, or `null` when it received none. */
function requestFor(service: TestPushService, deviceId: string): PushRequest | null {
  return service.requests.find((request) => request.path === `/${deviceId}`) ?? null;
}

/**
 * Waits for the record of one alert of the gateway and checks it: the alert
 * is of the given kind, it went to the given device, and the provider
 * answered with status 201, which the gateway records as `sent`.
 */
async function waitForAlert(records: RecordStore, id: string, alert: string, deviceId: string): Promise<void> {
  const record = await waitFor(
    async (): Promise<AlertRecord | null> => {
      const read = await records.read(ALERT_RECORD_KIND, id);
      if (!read.ok) return null;
      const parsed: unknown = JSON.parse(read.value);
      return isRecord(parsed) ? (parsed as unknown as AlertRecord) : null;
    },
    `the record of the ${alert} alert for ${deviceId}`,
  );
  if (record.alert !== alert || record.deviceId !== deviceId || record.result !== "sent" || record.status !== 201) {
    throw new Error(`The gateway recorded the ${alert} alert for ${deviceId} as ${record.result} with status ${record.status}.`);
  }
}

/**
 * Checks the request that the test push service received for a device: the
 * service decrypted its body with the keys of the subscription, and the
 * gateway signed it with its VAPID key. The payload carries no application
 * message (PSH-19).
 */
function checkRequest(request: PushRequest, deviceId: string, payload: Record<string, unknown>): void {
  if (request.authorization === null || !request.authorization.startsWith("vapid t=")) {
    throw new Error("The request carries no VAPID header.");
  }
  if (request.urgency !== "high") throw new Error("The request carries no Urgency header high.");
  if (request.payload === null) throw new Error(`The test push service cannot decrypt the request for ${deviceId}.`);
  if (JSON.stringify(request.payload) !== JSON.stringify(payload)) {
    throw new Error(`The test push service read another payload for ${deviceId}.`);
  }
  if (JSON.stringify(request.payload).includes(APPLICATION_MESSAGE)) {
    throw new Error(`The payload of the request for ${deviceId} carries the application message.`);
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
          const plain: unknown = JSON.parse((await decrypt(body, device.receiver)).toString("utf8"));
          payload = isRecord(plain) ? plain : null;
        } catch {
          // The body is no payload for the keys of the subscription: the request keeps `null`.
        }
      }
      service.requests.push({
        path,
        authorization: request.headers.get("authorization"),
        urgency: request.headers.get("urgency"),
        topic: request.headers.get("topic"),
        body,
        payload,
      });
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
  await runWebAppDemo();
}
