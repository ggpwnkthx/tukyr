import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createRevokedCheck } from "../src/auth/revoked.ts";
import { createTokenCheck, type TokenClaims } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { openGroupStore, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import { pendingEventsOf, type PendingEvent } from "../src/messaging/queue.ts";
import {
  checkPublishRequest,
  publishRequestServices,
  publishRoutes,
  publishSender,
  type MessageRecord,
  type PublishRequest,
} from "../src/messaging/publish.ts";
import { createRateLimiter } from "../src/messaging/ratelimit.ts";
import { openTopicStore, type TopicStore } from "../src/messaging/topics.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

/** The time of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The lifetime of a message on a topic without settings, in seconds. */
const DAY = 86_400;

const ORIGIN = "https://gateway.test";
const MESSAGES_URL = `${ORIGIN}/v1/messages`;

/** The base64url text of the application message of the tests. */
const MESSAGE = "bWVzc2FnZS1tYXJrZXItMQ";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The rule of the publish policy of the tests: the service `p1` publishes to the account `a1` on the topic `alerts`. */
const RULE = JSON.stringify([{ service: "p1", account: "a1", topics: ["alerts"] }]);

/** The identifier of the device group of the account `a1`, which holds `d1` and `d2`. */
const DEVICE_GROUP = Buffer.alloc(32, 1).toString("base64url");

/** The identifier of the service group of the account `a1` and the service `p1`, which holds `service:p1` and `d1`. */
const SERVICE_GROUP = Buffer.alloc(32, 2).toString("base64url");

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let clock: Clock;
let issuer: TestIssuer;
let keys: IssuerKeys;
let environments: TestEnv[];
let directory: string;
let records: RecordStore;
let devices: DeviceStore;
let groups: GroupStore;
let grants: GrantStore;
let topics: TopicStore;
let pool: KeyPackagePool;
let revocations: RevocationStore;
/** The signature key of the device `d1` of the account `a1`. */
let first: MemberKey;
/** The signature key of the device `d2` of the account `a1`. */
let second: MemberKey;
/** The signature key of the service `p1`, which is the device of no account. */
let service: MemberKey;
/** A signature key that is the key of no key package. */
let stranger: MemberKey;

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  keys = createIssuerKeys(issuer.url, fetch, clock, { alive: true, ready: false, issuerReadable: false });
  expect((await keys.refresh()).ok).toBe(true);
  environments = [];
  first = await createMemberKey();
  second = await createMemberKey();
  service = await createMemberKey();
  stranger = await createMemberKey();

  directory = mkdtempSync(join(tmpdir(), "tukyr-publish-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(join(directory, "data"), dataKey));
  devices = value(await openDeviceStore(records, dataKey));
  groups = openGroupStore(records);
  grants = openGrantStore(records);
  topics = openTopicStore(records);
  pool = openKeyPackagePool(records);
  revocations = value(await openRevocationStore(records));

  await register("a1", "d1", first, "kp1");
  await register("a1", "d2", second, "kp2");
  expect(
    (
      await groups.create({
        id: DEVICE_GROUP,
        kind: "device",
        accounts: ["a1"],
        service: null,
        epoch: 0,
        members: ["d1", "d2"],
        broken: false,
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await groups.create({
        id: SERVICE_GROUP,
        kind: "service",
        accounts: ["a1"],
        service: "p1",
        epoch: 2,
        members: ["service:p1", "d1"],
        broken: false,
      })
    ).ok,
  ).toBe(true);
});

afterEach(async () => {
  await issuer.close();
  for (const environment of environments) environment.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** Registers a client device of an account with one key package whose signature key is the given key. */
async function register(account: string, deviceId: string, key: MemberKey, packageId: string): Promise<void> {
  expect(
    (
      await devices.save({
        account,
        deviceId,
        platform: "webpush",
        kind: "client",
        token: `token-${account}-${deviceId}`,
        keyPackages: [packageId],
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await pool.add({
        id: packageId,
        account,
        deviceId,
        leaf: JSON.stringify({ signature_key: key.jwk.x }),
        signatureKey: key.jwk.x,
        state: "available",
        taker: null,
        mls: null,
      })
    ).ok,
  ).toBe(true);
}

/**
 * A router with the route of the publish request, the given rules of the
 * publish policy and the given store of the revocations.
 *
 * The check of the connection token is the check of the gateway: the token
 * check that demands a proof of possession and refuses a revoked account.
 */
function gateway(policy: string = RULE, store: RevocationStore = revocations): Router {
  const environment = createTestEnv({ OIDC_ISSUER: issuer.url, PUBLISH_POLICY: policy });
  environments.push(environment);
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  const config = loaded.value;
  const check = createRevokedCheck(createBoundTokenCheck(createTokenCheck(config, keys, clock), clock), store);
  const router = createRouter();
  publishRoutes(router, check, publishRequestServices({
    policy: config.publishPolicy,
    devices,
    groups,
    records,
    topics,
    revocations: store,
    grants,
    clock,
    idempotency: openIdempotencyStore(records),
    limiter: createRateLimiter(120, 60, clock),
    maxChars: MAX_CHARS,
  }));
  return router;
}

/** The claims of a connection token of the given account and key. */
function claimsOf(key: MemberKey, subject: string): TokenClaims {
  return { subject, audience: "tukyr", scopes: ["tukyr"], expiresAt: NOW + 3600, notBefore: NOW, jkt: key.thumbprint };
}

/** A request that carries the connection token of an account and a valid proof of possession. */
async function tokenRequest(
  key: MemberKey,
  account: string,
  body: string | null,
  method = "POST",
  url = MESSAGES_URL,
): Promise<Request> {
  const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
  const proof = await key.proof({ method, url, token }, clock);
  return new Request(url, {
    method,
    headers: { authorization: `Bearer ${token}`, dpop: proof, "content-type": "application/json" },
    body: method === "GET" ? null : body,
  });
}

/** The changes of the body of a publish request. */
interface Body {
  recipient?: string;
  channel?: string;
  topic?: string;
  message?: string;
  ttl_seconds?: number | null;
  display_text?: string | null;
  idempotency_key?: string | null;
}

/** The body of a publish request of the device `d1` to its own account, with the given changes. */
function publishBody(changes: Body = {}): string {
  return JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: MESSAGE, idempotency_key: "k1", ...changes });
}

/** The body of the answer of an accepted publish request. */
async function accepted(answer: Response): Promise<{ message_id: string; sequence: number }> {
  expect(answer.status).toBe(202);
  return (await answer.json()) as { message_id: string; sequence: number };
}

/** The pending events of a member. */
async function eventsOf(account: string, deviceId: string): Promise<PendingEvent[]> {
  const events = await pendingEventsOf(records, account, deviceId);
  return events.ok ? events.value : [];
}

/** The record of a message of a group. */
async function messageOf(groupId: string, messageId: string): Promise<MessageRecord> {
  return JSON.parse(value(await records.read("message", `${groupId}/${messageId}`))) as MessageRecord;
}

/** The status of the answer of the gateway to a publish request of the device `d1` with the given body. */
async function statusOf(router: Router, body: string, key: MemberKey = first, account = "a1"): Promise<number> {
  return (await router.handle(await tokenRequest(key, account, body))).status;
}

test("MSG-1 MSG-2: a publish request needs its path, method and token", async () => {
  const router = gateway();

  const wrongMethod = await router.handle(new Request(MESSAGES_URL, { method: "GET" }));
  expect(wrongMethod.status).toBe(405);
  expect(wrongMethod.headers.get("allow")).toBe("POST");
  expect((await router.handle(new Request(MESSAGES_URL, { method: "PUT", body: publishBody() }))).status).toBe(405);

  // The path of a publish request is `/v1/messages` and no other path.
  const wrongPath = await router.handle(await tokenRequest(first, "a1", publishBody(), "POST", `${ORIGIN}/v1/messages/extra`));
  expect(wrongPath.status).toBe(404);

  const anonymous = await router.handle(new Request(MESSAGES_URL, { method: "POST", body: publishBody() }));
  expect(anonymous.status).toBe(401);
  expect(await anonymous.json()).toEqual({
    type: "about:blank",
    title: "Unauthorized",
    status: 401,
    detail: "The connection token is absent or not valid.",
  });

  // A token that is not valid, and a valid token without its proof of possession.
  const forged = await router.handle(
    new Request(MESSAGES_URL, { method: "POST", headers: { authorization: "Bearer not.a.token" }, body: publishBody() }),
  );
  expect(forged.status).toBe(401);
  const token = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: first.thumbprint } });
  const noProof = await router.handle(
    new Request(MESSAGES_URL, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: publishBody() }),
  );
  expect(noProof.status).toBe(401);

  // A refused request writes no message and no pending event.
  expect(await eventsOf("a1", "d1")).toEqual([]);
  expect(value(await records.list("message"))).toEqual([]);
  expect(value(await records.list("group-event"))).toEqual([]);
});

test("MSG-3: a service without a rule gets 403", async () => {
  const body = publishBody({ channel: "service" });

  const empty = await gateway("[]").handle(await tokenRequest(service, "p1", body));
  expect(empty.status).toBe(403);
  expect(await empty.json()).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "No rule permits this service, account and topic.",
  });

  // A rule for another service, another account or another topic permits nothing.
  const otherService = JSON.stringify([{ service: "p2", account: "a1", topics: ["alerts"] }]);
  const otherAccount = JSON.stringify([{ service: "p1", account: "a2", topics: ["alerts"] }]);
  const otherTopic = JSON.stringify([{ service: "p1", account: "a1", topics: ["news"] }]);
  for (const rules of [otherService, otherAccount, otherTopic]) {
    expect(await statusOf(gateway(rules), body, service, "p1")).toBe(403);
  }

  // The token of the service names no device of its account, and a key that is the key of no key package names none either.
  expect(value(await publishSender(claimsOf(service, "p1"), devices, records))).toBe("service:p1");
  expect(value(await publishSender(claimsOf(stranger, "a1"), devices, records))).toBe("service:a1");
  expect(value(await publishSender(claimsOf(first, "a1"), devices, records))).toBe("d1");
  expect(await statusOf(gateway(), publishBody(), stranger, "a1")).toBe(403);
  expect(await eventsOf("a1", "d1")).toEqual([]);

  // The rule permits the service: the message is accepted. A rule that permits a service without a group gives 409.
  const permitted = await accepted(await gateway().handle(await tokenRequest(service, "p1", body)));
  expect(permitted.sequence).toBe(1);
  const withoutGroup = JSON.stringify([{ service: "p1", account: "a2", topics: ["*"] }]);
  expect(await statusOf(gateway(withoutGroup), publishBody({ channel: "service", recipient: "a2" }), service, "p1")).toBe(409);
});

test("MSG-4: an invalid recipient, topic or channel gets 400", async () => {
  const router = gateway();

  const room = await router.handle(await tokenRequest(first, "a1", publishBody({ channel: "room" })));
  expect(room.status).toBe(400);
  expect(await room.json()).toEqual({
    type: "about:blank",
    title: "Invalid request",
    status: 400,
    detail: "The recipient, the topic or the channel is not valid.",
  });
  expect(await statusOf(router, publishBody({ topic: "" }))).toBe(400);

  expect(await statusOf(router, publishBody({ topic: "Alerts!" }))).toBe(400);

  // A recipient is a name of 1 to 128 printable characters, a topic 1 to 128 characters from A-Z, a-z, 0-9, '.', '_' and '-'.
  expect(await statusOf(router, publishBody({ topic: "team alerts" }))).toBe(400);
  expect(await statusOf(router, publishBody({ topic: "team/alerts" }))).toBe(400);
  expect(await statusOf(router, publishBody({ recipient: "" }))).toBe(400);
  expect(await statusOf(router, publishBody({ recipient: "a/1" }))).toBe(400);
  expect(await statusOf(router, publishBody({ recipient: "a".repeat(129) }))).toBe(400);
  expect(await statusOf(router, publishBody({ topic: "a".repeat(129) }))).toBe(400);
  expect(await statusOf(router, publishBody({ topic: "alerts\n" }))).toBe(400);
  expect(await statusOf(router, publishBody({ channel: "Device" }))).toBe(400);
  expect(await statusOf(router, publishBody({ channel: "" }))).toBe(400);

  // A body that is not a publish request is not valid either.
  expect(await statusOf(router, "not json")).toBe(400);
  expect(await statusOf(router, "[]")).toBe(400);
  expect(await statusOf(router, JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts" }))).toBe(400);
  expect(await statusOf(router, JSON.stringify({ ...JSON.parse(publishBody()), message: 7 }))).toBe(400);
  expect(await statusOf(router, publishBody({ message: "" }))).toBe(400);
  expect(await statusOf(router, publishBody({ message: "not base64!" }))).toBe(400);
  expect(await statusOf(router, publishBody({ ttl_seconds: 1.5 }))).toBe(400);
  expect(await statusOf(router, JSON.stringify({ ...JSON.parse(publishBody()), ttl_seconds: "60" }))).toBe(400);
  expect(await statusOf(router, publishBody({ display_text: "a".repeat(129) }))).toBe(400);
  expect(await statusOf(router, publishBody({ idempotency_key: "a".repeat(129) }))).toBe(400);

  // A service whose rule permits the request gets 400 for an invalid channel too.
  expect(await statusOf(router, publishBody({ channel: "room" }), service, "p1")).toBe(400);

  // The check accepts 128 printable characters and a key that it does not know.
  const longest = await checkPublishRequest(
    new Request(MESSAGES_URL, {
      method: "POST",
      body: JSON.stringify({ ...JSON.parse(publishBody()), topic: "a".repeat(128), display_text: "a".repeat(128), extra: true }),
    }),
    claimsOf(first, "a1"),
    devices,
    groups,
  );
  expect(longest.ok).toBe(true);

  // A refused request writes no pending event, and a topic of the characters of the rule is accepted.
  expect(await statusOf(router, publishBody({ topic: "Team.alerts_1-x" }))).toBe(202);
  expect(await eventsOf("a1", "d1")).toHaveLength(1);
});

test("MSG-5 MSG-6: the answer carries the identifier and the sequence", async () => {
  const router = gateway();

  const firstAnswer = await router.handle(await tokenRequest(first, "a1", publishBody()));
  expect(firstAnswer.status).toBe(202);
  expect(firstAnswer.headers.get("content-type")).toBe("application/json");
  const body = (await firstAnswer.json()) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(["message_id", "sequence"]);
  expect(body.sequence).toBe(1);
  const messageId = body.message_id;
  expect(typeof messageId).toBe("string");
  if (typeof messageId !== "string") return;
  expect(messageId).toMatch(UUID_V7);
  // The first 48 bits of the identifier are the time of the acceptance in milliseconds.
  expect(Number.parseInt(messageId.replaceAll("-", "").slice(0, 12), 16)).toBe(NOW * 1000);

  // The next message of the topic gets the next number, and another topic of the group starts at 1. Every message of
  // this test has its own idempotency key: a repeated key gives the first message (M2-S2-T07).
  expect((await accepted(await router.handle(await tokenRequest(first, "a1", publishBody({ idempotency_key: "k2" }))))).sequence).toBe(2);
  const news = await accepted(
    await router.handle(await tokenRequest(first, "a1", publishBody({ topic: "news", idempotency_key: "k3" }))),
  );
  expect(news.sequence).toBe(1);

  // The record of the message holds the text of the application message and no key of the group.
  const record = await messageOf(DEVICE_GROUP, messageId);
  expect(Object.keys(record).sort()).toEqual([
    "channel",
    "expiresAt",
    "groupId",
    "id",
    "message",
    "recipient",
    "sender",
    "sequence",
    "topic",
  ]);
  expect(record).toEqual({
    id: messageId,
    sender: "d1",
    recipient: "a1",
    channel: "device",
    groupId: DEVICE_GROUP,
    topic: "alerts",
    sequence: 1,
    expiresAt: NOW + DAY,
    message: MESSAGE,
  });

  // One pending event is in the queue of each member of the group, in the order of the event numbers.
  for (const deviceId of ["d1", "d2"]) {
    const events = value(await pendingEventsOf(records, "a1", deviceId));
    expect(events.map((event) => [event.number, event.sequence, event.topic, event.messageId])).toEqual([
      [1, 1, "alerts", messageId],
      [2, 2, "alerts", expect.any(String)],
      [3, 1, "news", news.message_id],
    ]);
    expect(events[0]).toEqual({
      account: "a1",
      deviceId,
      groupId: DEVICE_GROUP,
      number: 1,
      messageId,
      topic: "alerts",
      sequence: 1,
      expiresAt: NOW + DAY,
    });
  }

  // The check gives the request of the body, and no request that it refused wrote a record.
  const checked = await checkPublishRequest(
    await tokenRequest(first, "a1", publishBody({ ttl_seconds: 60, display_text: "A message waits." })),
    claimsOf(first, "a1"),
    devices,
    groups,
  );
  expect(checked).toEqual({
    ok: true,
    kind: "success",
    value: {
      recipient: "a1",
      channel: "device",
      topic: "alerts",
      message: MESSAGE,
      ttlSeconds: 60,
      displayText: "A message waits.",
      idempotencyKey: "k1",
    } satisfies PublishRequest,
  });
  const withoutKeys = await checkPublishRequest(
    new Request(MESSAGES_URL, {
      method: "POST",
      body: JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: MESSAGE }),
    }),
    claimsOf(first, "a1"),
    devices,
    groups,
  );
  expect(withoutKeys.ok).toBe(true);
  if (!withoutKeys.ok) return;
  expect(withoutKeys.value).toEqual({
    recipient: "a1",
    channel: "device",
    topic: "alerts",
    message: MESSAGE,
    ttlSeconds: null,
    displayText: null,
    idempotencyKey: "",
  });

  // A service sends in its own group, with its member as the sender.
  const fromService = await accepted(await router.handle(await tokenRequest(service, "p1", publishBody({ channel: "service" }))));
  expect(fromService.sequence).toBe(1);
  expect((await messageOf(SERVICE_GROUP, fromService.message_id)).sender).toBe("service:p1");
  expect(value(await pendingEventsOf(records, "p1", "service:p1")).map((event) => event.number)).toEqual([1]);
  expect(value(await pendingEventsOf(records, "a1", "d1")).map((event) => event.groupId)).toEqual([
    DEVICE_GROUP,
    DEVICE_GROUP,
    DEVICE_GROUP,
    SERVICE_GROUP,
  ]);
  expect(await eventsOf("a1", "d2")).toHaveLength(3);
});

test("MSG-23: a topic without settings gives a lifetime of 24 hours", async () => {
  const router = gateway();

  const withoutSettings = await accepted(await router.handle(await tokenRequest(first, "a1", publishBody())));
  const event = value(await pendingEventsOf(records, "a1", "d1"))[0];
  expect(event?.expiresAt).toBe(NOW + 86_400);
  expect((await messageOf(DEVICE_GROUP, withoutSettings.message_id)).expiresAt).toBe(NOW + 86_400);

  // The settings of the topic of the recipient apply to the message. Every message of this test has its own
  // idempotency key: a repeated key gives the first message (M2-S2-T07).
  expect((await topics.set({ account: "a1", topic: "alerts", ttlSeconds: 3600 })).ok).toBe(true);
  const withSettings = await accepted(await router.handle(await tokenRequest(first, "a1", publishBody({ idempotency_key: "k2" }))));
  expect(value(await pendingEventsOf(records, "a1", "d1"))[1]?.expiresAt).toBe(NOW + 3600);
  expect((await messageOf(DEVICE_GROUP, withSettings.message_id)).expiresAt).toBe(NOW + 3600);

  // The settings of the topic of another account do not apply.
  expect((await topics.set({ account: "a2", topic: "alerts", ttlSeconds: 60 })).ok).toBe(true);
  await router.handle(await tokenRequest(first, "a1", publishBody({ idempotency_key: "k3" })));
  expect(value(await pendingEventsOf(records, "a1", "d1"))[2]?.expiresAt).toBe(NOW + 3600);
});

test("MSG-24: the shorter time to live wins", async () => {
  const router = gateway();

  // A topic without settings has a lifetime of 24 hours, and the time to live of the sender is shorter. Every message
  // of this test has its own idempotency key: a repeated key gives the first message (M2-S2-T07).
  const short = await accepted(await router.handle(await tokenRequest(first, "a1", publishBody({ ttl_seconds: 60 }))));
  expect(value(await pendingEventsOf(records, "a1", "d1"))[0]?.expiresAt).toBe(NOW + 60);
  expect((await messageOf(DEVICE_GROUP, short.message_id)).expiresAt).toBe(NOW + 60);

  // The lifetime of the topic is shorter than the time to live of the sender.
  expect((await topics.set({ account: "a1", topic: "alerts", ttlSeconds: 3600 })).ok).toBe(true);
  await router.handle(await tokenRequest(first, "a1", publishBody({ ttl_seconds: 7200, idempotency_key: "k2" })));
  expect(value(await pendingEventsOf(records, "a1", "d1"))[1]?.expiresAt).toBe(NOW + 3600);

  // The time to live of the sender is shorter than the lifetime of the topic.
  await router.handle(await tokenRequest(first, "a1", publishBody({ ttl_seconds: 60, idempotency_key: "k3" })));
  expect(value(await pendingEventsOf(records, "a1", "d1"))[2]?.expiresAt).toBe(NOW + 60);

  // Without a time to live, the lifetime of the topic is the lifetime of the message.
  await router.handle(await tokenRequest(first, "a1", publishBody({ ttl_seconds: null, idempotency_key: "k4" })));
  expect(value(await pendingEventsOf(records, "a1", "d1"))[3]?.expiresAt).toBe(NOW + 3600);
});

test("an application message above the limit gets 413", async () => {
  const router = gateway();

  // A message of the largest size is accepted, and its record holds the whole text.
  const atLimit = await accepted(await router.handle(await tokenRequest(first, "a1", publishBody({ message: "A".repeat(MAX_CHARS) }))));
  expect((await messageOf(DEVICE_GROUP, atLimit.message_id)).message).toHaveLength(MAX_CHARS);

  const events = value(await records.list("pending-event"));
  const messages = value(await records.list("message"));
  const groupEvents = value(await records.list("group-event"));
  const sequences = value(await records.list("topic-sequence"));
  expect(events).toHaveLength(2);

  // One character more is too large: the answer is 413 and nothing is written. Every message of this test has its own
  // idempotency key: a repeated key with another message gets 409 (M2-S2-T07).
  const tooLarge = await router.handle(
    await tokenRequest(first, "a1", publishBody({ message: "A".repeat(MAX_CHARS + 1), idempotency_key: "k2" })),
  );
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toEqual({
    type: "about:blank",
    title: "Content Too Large",
    status: 413,
    detail: "The application message is too large.",
  });
  expect(value(await records.list("pending-event"))).toEqual(events);
  expect(value(await records.list("message"))).toEqual(messages);
  expect(value(await records.list("group-event"))).toEqual(groupEvents);
  expect(value(await records.list("topic-sequence"))).toEqual(sequences);

  // The size of a message is the length of its base64url text, whatever its characters are.
  expect(await statusOf(router, publishBody({ message: `-${"_".repeat(MAX_CHARS - 1)}`, idempotency_key: "k3" }))).toBe(202);
  expect(await statusOf(router, publishBody({ message: `-${"_".repeat(MAX_CHARS)}`, idempotency_key: "k4" }))).toBe(413);
});

test("GTW-30: a message for a revoked account gets 403", async () => {
  const router = gateway();
  const body = publishBody({ channel: "service" });
  expect((await revocations.add("a1")).ok).toBe(true);

  // The service `p1` is not revoked, and the account of its recipient is.
  const refused = await router.handle(await tokenRequest(service, "p1", body));
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "The account of the recipient is revoked.",
  });
  expect(await eventsOf("a1", "d1")).toEqual([]);
  expect(value(await records.list("message"))).toEqual([]);
  expect(value(await records.list("group-event"))).toEqual([]);

  // The revocation is checked after the request and the policy, and before the group is looked for.
  expect(await statusOf(router, publishBody({ channel: "room" }), service, "p1")).toBe(400);
  expect(await statusOf(gateway("[]"), body, service, "p1")).toBe(403);
  const withoutGroup = JSON.stringify([{ service: "p1", account: "a2", topics: ["*"] }]);
  expect((await revocations.add("a2")).ok).toBe(true);
  const noGroup = await gateway(withoutGroup).handle(await tokenRequest(service, "p1", publishBody({ channel: "service", recipient: "a2" })));
  expect(noGroup.status).toBe(403);
  expect(((await noGroup.json()) as { detail: string }).detail).toBe("The account of the recipient is revoked.");
  expect((await revocations.remove("a2")).ok).toBe(true);
  expect(await statusOf(gateway(withoutGroup), publishBody({ channel: "service", recipient: "a2" }), service, "p1")).toBe(409);

  // The token of a revoked sender is refused by the check of the token.
  expect(await statusOf(router, publishBody())).toBe(401);

  // A store that cannot tell whether the recipient is revoked accepts nothing. The store answers for the
  // sender, so that the check of the token passes and the check of the recipient is the one that fails.
  const unreadable: RevocationStore = {
    add: async () => success(undefined),
    remove: async () => success(undefined),
    isRevoked: async (account: string) =>
      account === "a1" ? failure("unreadable", "The revocation of the account cannot be read.") : success(false),
  };
  expect(await statusOf(gateway(RULE, unreadable), body, service, "p1")).toBe(500);
  expect(await eventsOf("a1", "d1")).toEqual([]);
  expect(value(await records.list("message"))).toEqual([]);
  expect(value(await records.list("group-event"))).toEqual([]);

  // The account is accepted again after an operator removes the revocation.
  expect((await revocations.remove("a1")).ok).toBe(true);
  expect((await router.handle(await tokenRequest(service, "p1", body))).status).toBe(202);
  expect(await eventsOf("a1", "d1")).toHaveLength(1);
  expect(await eventsOf("p1", "service:p1")).toHaveLength(1);
});
