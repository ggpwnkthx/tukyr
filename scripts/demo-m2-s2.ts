/**
 * The demonstration of the delivery of a message from one device to another.
 *
 * The script starts a test issuer and the gateway. Devices `d1` and `d2` of
 * the account `a1` register with a key package each, and the gateway holds
 * the device group of the account whose members are the two devices. Device
 * `d1` publishes a message to its own account on the topic `alerts` with an
 * HTTP `POST` request to `/v1/messages`. The gateway queues one pending event
 * for each member of the group, and the session of device `d2` receives the
 * event `1` of the group, which carries the application message of `d1`. The
 * script prints
 *
 * ```text
 * message published for topic alerts
 * event 1 delivered to d2
 * ```
 *
 * and a step that fails stops the script with an error before it prints the
 * line of that step.
 *
 * The application message is encrypted with a key of the group that the
 * script generates for the run and that only the two devices of the
 * demonstration hold. The gateway stores the text of the message as it is
 * and never opens it: the script decrypts the text of the event on the side
 * of the receiver, to show that the message that `d2` received is the message
 * that `d1` sent.
 *
 * The script reads nothing from the environment of the process, no credential
 * of a real issuer and no key package of a person: the issuer is the test
 * issuer of the tests on the loopback interface, the key pairs of the members
 * and the keys of the web push subscriptions are generated for the run, the
 * key packages are signed for the run, and the data directory is a temporary
 * directory that the script removes. The subscription names the host
 * `push.test` of the reserved domain `test`, which is no host of a person.
 *
 * The session of `d2` is opened in the process: the gateway accepts a session
 * only on an encrypted connection, and the demonstration calls the handshake
 * itself, so no frame of the session goes over the network.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import { systemClock, type Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { openConfirmationLog } from "../src/groups/events.ts";
import { openGroupStore } from "../src/groups/groups.ts";
import { keyPackageRoutes, openKeyPackagePool, serviceKeyPackages } from "../src/groups/keypackages.ts";
import { readiness } from "../src/http/answers.ts";
import { createRouter } from "../src/http/router.ts";
import { createServer, stopGateway, trackOpenSessions } from "../src/main.ts";
import { deliverPendingEvents } from "../src/messaging/delivery.ts";
import { openGrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import { publishRequestServices, publishRoutes, type PublishStores } from "../src/messaging/publish.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore } from "../src/messaging/topics.ts";
import { registerDevice } from "../src/push/devices.ts";
import type { Failure, Unknown } from "../src/result.ts";
import { acceptSession, attachSocket, authenticateSession, type SessionSocket } from "../src/session/handshake.ts";
import { createSessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { openRevocationStore } from "../src/store/revocations.ts";
import { createTestIssuer, type TestIssuer } from "../tests/fixtures/issuer.ts";

/** The account of the demonstration. */
const ACCOUNT = "a1";

/** The device that publishes the message. */
const SENDER = "d1";

/** The device that receives the message on its session. */
const RECEIVER = "d2";

/** The topic of the message. */
const TOPIC = "alerts";

/** The plain text that the sender encrypts for the group. */
const PLAIN_TEXT = "hello from d1";

/** The service at whose path the key packages are published. */
const SERVICE = "p1";

/** The host of the endpoint of the web push subscription of a device, a name of the reserved domain `test`. */
const ENDPOINT_HOST = "push.test";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The largest number of events without a receipt that are in flight on one session. */
const EVENTS_IN_FLIGHT = 32;

const encoder = new TextEncoder();

/** A device of the demonstration with its signature key and its connection token. */
interface Member {
  deviceId: string;
  privateKey: CryptoKey;
  /** The base64url of the raw Ed25519 public key of the device. */
  signatureKey: string;
  token: string;
}

/** Runs the demonstration. */
export async function runMessagingDemo(): Promise<void> {
  const clock = systemClock();
  const issuer = await createTestIssuer(clock);
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-"));
  const port = await freePort();

  const loaded = loadConfig({
    DATA_DIR: join(directory, "data"),
    PORT: String(port),
    OIDC_ISSUER: issuer.url,
    OIDC_AUDIENCE: "tukyr",
    OIDC_SCOPE: "tukyr",
    WEBPUSH_ENDPOINT_ALLOWLIST: ENDPOINT_HOST,
  });
  if (!loaded.ok) throw new Error(message(loaded));
  const config = loaded.value;

  const keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  if (!(await keys.refresh()).ok) throw new Error("The test issuer cannot be read.");

  const dataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const records = await openRecordStore(config.dataDir, dataKey);
  if (!records.ok) throw new Error(message(records));
  const devices = await openDeviceStore(records.value, dataKey);
  if (!devices.ok) throw new Error(message(devices));
  const revocations = await openRevocationStore(records.value);
  if (!revocations.ok) throw new Error(message(revocations));

  const registry = trackOpenSessions(createSessionRegistry());
  const router = createRouter();
  const check = createTokenCheck(config, keys, clock);
  const possession = createProofCheck(check, clock);
  registerDevice(router, devices.value, check, possession, config, records.value);
  const pool = openKeyPackagePool(records.value);
  serviceKeyPackages(router, pool, check);
  keyPackageRoutes(router, pool, check);

  const groups = openGroupStore(records.value);
  const stores: PublishStores = {
    policy: config.publishPolicy,
    devices: devices.value,
    groups,
    records: records.value,
    topics: openTopicStore(records.value),
    revocations: revocations.value,
    grants: openGrantStore(records.value),
    clock,
    idempotency: openIdempotencyStore(records.value),
    limiter: createRateLimiter(120, 60, clock),
    maxChars: MAX_CHARS,
  };
  publishRoutes(router, check, publishRequestServices(stores));

  const server = createServer(config, router, readiness);
  await server.listen(config.port);
  readiness.ready = true;
  const origin = `http://127.0.0.1:${config.port}`;

  try {
    const ready = await fetch(`${origin}/readyz`);
    if (ready.status !== 200) throw new Error("The gateway of the demonstration is not ready.");

    // Two devices of the account, each with its own key pair and its own connection token. Each device publishes
    // its key package, which it signs with its signature key, and registers with it.
    const sender = await member(issuer, ACCOUNT, SENDER);
    const receiver = await member(issuer, ACCOUNT, RECEIVER);
    for (const device of [sender, receiver]) {
      const published = await publishKeyPackage(origin, device);
      if (published.status !== 201) {
        throw new Error(`The key package of ${device.deviceId} was refused with status ${published.status}.`);
      }
      await register(origin, device, clock);
    }

    // The device group of the account, whose members are the two devices at the epoch 0.
    const groupId = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
    const created = await groups.create({
      id: groupId,
      kind: "device",
      accounts: [ACCOUNT],
      service: null,
      epoch: 0,
      members: [SENDER, RECEIVER],
      broken: false,
    });
    if (!created.ok) throw new Error(message(created));

    // The session of device `d2`, whose frames the script records.
    const frames: string[] = [];
    const connectUrl = `https://127.0.0.1:${config.port}/v1/connect`;
    const request = new Request(connectUrl, { headers: { upgrade: "websocket" } });
    const accepted = await acceptSession(request, config, clock);
    if (!accepted.ok) throw new Error(message(accepted));
    const session = accepted.value;
    attachSocket(session, recordingSocket(frames));
    const authenticated = await authenticateSession(
      session,
      {
        type: "authenticate",
        token: receiver.token,
        device_id: RECEIVER,
        proof: await signProof(receiver.privateKey, receiver.signatureKey, {
          htm: "GET",
          htu: connectUrl,
          iat: clock.now(),
          jti: crypto.randomUUID(),
          ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(receiver.token))),
        }),
      },
      config,
      keys,
      clock,
      devices.value,
    );
    if (!authenticated.ok) throw new Error(message(authenticated));
    registry.add(session);

    // Device `d1` encrypts a text with the key of the group and publishes it to its own account.
    const application = await encryptForGroup(PLAIN_TEXT);
    const response = await fetch(`${origin}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${sender.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        recipient: ACCOUNT,
        channel: "device",
        topic: TOPIC,
        message: application.text,
        idempotency_key: "demo-1",
      }),
    });
    if (response.status !== 202) {
      throw new Error(`The message was refused with status ${response.status}.`);
    }
    const answer = (await response.json()) as { message_id?: unknown; sequence?: unknown };
    if (answer.sequence !== 1 || typeof answer.message_id !== "string") {
      throw new Error("The answer of the gateway does not hold the identifier of the message and the sequence 1.");
    }
    console.log(`message published for topic ${TOPIC}`);

    // The gateway sends the pending events of `d2` on its session: the event 1 of the group is the message of `d1`.
    const sent = await deliverPendingEvents(records.value, openConfirmationLog(records.value), session, EVENTS_IN_FLIGHT, clock.now());
    if (!sent.ok) throw new Error(message(sent));
    const event = eventFrame(frames, 1);
    if (event === null) throw new Error("The session of d2 received no event 1.");
    if (event.kind !== "message" || event.sender !== SENDER || event.topic !== TOPIC || event.message_id !== answer.message_id) {
      throw new Error("The event 1 is not the message of d1 on the topic alerts.");
    }

    // The receiver opens the application message with the key of the group: it is the text that `d1` sent.
    if ((await decrypt(application.key, event.message)) !== PLAIN_TEXT) {
      throw new Error("The application message of the event 1 is not the message of d1.");
    }
    console.log(`event ${event.number} delivered to ${RECEIVER}`);
  } finally {
    const stopped = await stopGateway(server, registry);
    if (!stopped.ok) throw new Error(message(stopped));
    await issuer.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** A device of an account: an Ed25519 key pair and a connection token that binds the account to the key. */
async function member(issuer: TestIssuer, account: string, deviceId: string): Promise<Member> {
  const pair = await keyPair();
  const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof publicKey.x !== "string") throw new Error("The public key of the member has no member `x`.");
  const thumbprint = base64url(
    await crypto.subtle.digest("SHA-256", encoder.encode(`{"crv":"Ed25519","kty":"OKP","x":"${publicKey.x}"}`)),
  );
  const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: thumbprint } });
  return { deviceId, privateKey: pair.privateKey, signatureKey: publicKey.x, token };
}

/** Publishes the key package of a device, which the device signs with its signature key. */
async function publishKeyPackage(origin: string, device: Member): Promise<Response> {
  const body = {
    id: `kp-${device.deviceId}`,
    device_id: device.deviceId,
    protocol_version: "mls10",
    cipher_suite: "0x0001",
    leaf: { signature_key: device.signatureKey, credential: device.token },
  };
  // The signature covers the JSON text of the key package without its `signature` member.
  const signature = await crypto.subtle.sign("Ed25519", device.privateKey, encoder.encode(JSON.stringify(body)));
  return fetch(`${origin}/v1/services/${SERVICE}/key-packages`, {
    method: "POST",
    headers: { authorization: `Bearer ${device.token}`, "content-type": "application/json" },
    body: JSON.stringify({ ...body, signature: base64url(signature) }),
  });
}

/** Registers a client device with its key package and a web push subscription. */
async function register(origin: string, device: Member, clock: Clock): Promise<void> {
  const url = `${origin}/v1/devices`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `DPoP ${device.token}`,
      dpop: await signProof(device.privateKey, device.signatureKey, {
        htm: "POST",
        htu: url,
        iat: clock.now(),
        jti: crypto.randomUUID(),
        ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(device.token))),
      }),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      device_id: device.deviceId,
      platform: "webpush",
      token: await subscription(device.deviceId),
      key_packages: [`kp-${device.deviceId}`],
    }),
  });
  if (response.status !== 201) {
    throw new Error(`The registration of the device was refused with status ${response.status}.`);
  }
}

/** An Ed25519 key pair whose private key cannot be exported. */
async function keyPair(): Promise<CryptoKeyPair> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the demonstration is not a key pair.");
  return pair;
}

/**
 * The device token of a valid web push subscription: the JSON text of the
 * `endpoint` and the `keys` object. The `p256dh` key is the 65 byte public key
 * of a P-256 key pair of the run, and the `auth` secret is 16 random bytes.
 */
async function subscription(deviceId: string): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const p256dh = base64url(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = base64url(crypto.getRandomValues(new Uint8Array(16)).buffer);
  return JSON.stringify({ endpoint: `https://${ENDPOINT_HOST}/${deviceId}`, keys: { p256dh, auth } });
}

/** The socket of the session of the demonstration, which records the frames that the session sends. */
function recordingSocket(frames: string[]): SessionSocket {
  return {
    send(text: string): void {
      frames.push(text);
    },
    close(): void {
      // The code of a close is in the state of the session.
    },
  };
}

/** The keys of an `event` frame that the demonstration reads. */
interface EventFields {
  type: string;
  number: number;
  kind: string;
  sender: string;
  topic: string;
  message_id: string;
  message: string;
}

/** The `event` frame of the given number among the frames that a session received, or `null` when there is none. */
function eventFrame(frames: string[], number: number): EventFields | null {
  for (const text of frames) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const fields = parsed as Record<string, unknown>;
    if (fields.type !== "event" || fields.number !== number) continue;
    const { kind, sender, topic, message_id: messageId, message } = fields;
    if (typeof kind !== "string" || typeof sender !== "string" || typeof topic !== "string") return null;
    if (typeof messageId !== "string" || typeof message !== "string") return null;
    return { type: "event", number, kind, sender, topic, message_id: messageId, message };
  }
  return null;
}

/** Encrypts a text with a key of the group that only the devices of the demonstration hold. */
async function encryptForGroup(plain: string): Promise<{ text: string; key: CryptoKey }> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plain));
  return { text: Buffer.concat([Buffer.from(iv), Buffer.from(cipher)]).toString("base64url"), key };
}

/** Opens an application message with the key of the group, or gives the empty text when the key does not open it. */
async function decrypt(key: CryptoKey, text: string): Promise<string> {
  const bytes = new Uint8Array(Buffer.from(text, "base64url"));
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
    return Buffer.from(plain).toString("utf8");
  } catch {
    return "";
  }
}

/** A port of the loopback interface that no server listens on. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 204 }) });
  const port = probe.port;
  await probe.stop(true);
  if (typeof port !== "number") throw new Error("The demonstration found no free port.");
  return port;
}

/** The base64url of bytes. */
function base64url(bytes: ArrayBufferLike): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** A proof of possession of the member for a request to a URL. */
async function signProof(
  privateKey: CryptoKey,
  x: string,
  claims: { htm: string; htu: string; iat: number; jti: string; ath: string },
): Promise<string> {
  const header = encode({ typ: "dpop+jwt", alg: "EdDSA", jwk: { kty: "OKP", crv: "Ed25519", x } });
  const signingInput = `${header}.${encode(claims)}`;
  const signature = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(signingInput));
  return `${signingInput}.${base64url(signature)}`;
}

if (import.meta.main) {
  await runMessagingDemo();
}
