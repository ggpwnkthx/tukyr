import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createRevokedCheck } from "../src/auth/revoked.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { openGroupStore, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { messageDigest, openIdempotencyStore } from "../src/messaging/idempotency.ts";
import { pendingEventsOf, type PendingEvent } from "../src/messaging/queue.ts";
import {
  acceptCheckedPublishRequest,
  publishRequestServices,
  publishRoutes,
  type PublishRequest,
  type PublishStores,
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

/** The hour that a key is kept, in seconds. */
const HOUR = 3600;

/** The largest number of publish requests of one sender in one minute. */
const LIMIT = 120;

const ORIGIN = "https://gateway.test";
const MESSAGES_URL = `${ORIGIN}/v1/messages`;

/** The base64url text of the application message of the tests. */
const MESSAGE = "bWVzc2FnZS1tYXJrZXItMQ";

/** The base64url text of another application message. */
const OTHER_MESSAGE = "bWVzc2FnZS1tYXJrZXItMg";

/** The largest number of characters of the text of an application message: 36 KiB of bytes in base64url. */
const MAX_CHARS = 49152;

/** The rule of the publish policy of the tests: the service `p1` publishes to the account `a1` on the topic `alerts`. */
const RULE = JSON.stringify([{ service: "p1", account: "a1", topics: ["alerts"] }]);

/** The identifier of the device group of the account `a1`, which holds `d1` and `d2`. */
const DEVICE_GROUP = Buffer.alloc(32, 1).toString("base64url");

/** The identifier of the service group of the account `a1` and the service `p1`, which holds `service:p1` and `d1`. */
const SERVICE_GROUP = Buffer.alloc(32, 2).toString("base64url");

/** The time of the clock of the tests, which a test moves. */
let now = NOW;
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

beforeEach(async () => {
  now = NOW;
  clock = { now: () => now };
  issuer = await createTestIssuer(clock);
  keys = createIssuerKeys(issuer.url, fetch, clock, { alive: true, ready: false, issuerReadable: false });
  expect((await keys.refresh()).ok).toBe(true);
  environments = [];
  first = await createMemberKey();
  second = await createMemberKey();
  service = await createMemberKey();

  directory = mkdtempSync(join(tmpdir(), "tukyr-idempotency-"));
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

/** The publish policy of the given rules. */
function policyOf(rules: string): PublishPolicy {
  const environment = createTestEnv({ OIDC_ISSUER: issuer.url, PUBLISH_POLICY: rules });
  environments.push(environment);
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  return loaded.value.publishPolicy;
}

/**
 * The stores of the publish request, with a new store of idempotency keys and
 * a new limiter of 120 publish requests per minute for each call.
 */
function stores(policy: PublishPolicy = policyOf(RULE)): PublishStores {
  return {
    policy,
    devices,
    groups,
    records,
    topics,
    revocations,
    grants,
    clock,
    idempotency: openIdempotencyStore(records),
    limiter: createRateLimiter(LIMIT, 60, clock),
    maxChars: MAX_CHARS,
  };
}

/**
 * A router with the route of the publish request, the given rules of the
 * publish policy, a store of the idempotency keys and a limiter of 120
 * publish requests per minute. The check of the connection token is the check
 * of the gateway: the token check that demands a proof of possession and
 * refuses a revoked account.
 */
function gateway(policy: string = RULE): Router {
  const environment = createTestEnv({ OIDC_ISSUER: issuer.url, PUBLISH_POLICY: policy });
  environments.push(environment);
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  const config = loaded.value;
  const check = createRevokedCheck(createBoundTokenCheck(createTokenCheck(config, keys, clock), clock), revocations);
  const router = createRouter();
  publishRoutes(router, check, publishRequestServices(stores(config.publishPolicy)));
  return router;
}

/** A request that carries the connection token of an account and a valid proof of possession. */
async function tokenRequest(key: MemberKey, account: string, body: string): Promise<Request> {
  const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: key.thumbprint } });
  const proof = await key.proof({ method: "POST", url: MESSAGES_URL, token }, clock);
  return new Request(MESSAGES_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, dpop: proof, "content-type": "application/json" },
    body,
  });
}

/** The changes of the body of a publish request. */
interface Body {
  recipient?: string;
  channel?: string;
  topic?: string;
  message?: string;
  idempotency_key?: string | null;
}

/** The body of a publish request of a device to its own account, with the given changes. */
function publishBody(changes: Body = {}): string {
  return JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: MESSAGE, idempotency_key: "k1", ...changes });
}

/** The answer of the gateway to a publish request of the given key and account. */
async function publish(router: Router, key: MemberKey, account: string, body: string): Promise<Response> {
  return router.handle(await tokenRequest(key, account, body));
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

/** The identifiers of the records of the messages. */
async function messageIds(): Promise<string[]> {
  return value(await records.list("message"));
}

/** The record of an idempotency key, as its text holds it. */
function keyRecord(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

test("MSG-17: a repeated key gives the first identifier", async () => {
  const router = gateway();

  const firstAnswer = await accepted(await publish(router, first, "a1", publishBody()));
  expect(firstAnswer.sequence).toBe(1);
  const again = await accepted(await publish(router, first, "a1", publishBody()));
  expect(again.message_id).toBe(firstAnswer.message_id);
  expect(again.sequence).toBe(firstAnswer.sequence);

  // The repeated request created no message and no pending event.
  expect(await messageIds()).toEqual([`${DEVICE_GROUP}/${firstAnswer.message_id}`]);
  expect(await eventsOf("a1", "d1")).toHaveLength(1);
  expect(await eventsOf("a1", "d2")).toHaveLength(1);

  // The record of the key holds the digest of the application message and no text of a message.
  const record = value(await stores().idempotency.find("a1/d1", "k1"));
  expect(record).not.toContain(MESSAGE);
  expect(record).not.toContain(OTHER_MESSAGE);
  expect(keyRecord(record)).toEqual({
    sender: "a1/d1",
    key: "k1",
    digest: await messageDigest(MESSAGE),
    messageId: firstAnswer.message_id,
    sequence: 1,
    at: NOW,
  });

  // A request that a sender repeats while the gateway still accepts the first one gets the first identifier too.
  const [one, other] = await Promise.all([
    publish(router, first, "a1", publishBody({ idempotency_key: "k2" })),
    publish(router, first, "a1", publishBody({ idempotency_key: "k2" })),
  ]);
  const repeated = await accepted(one);
  expect((await accepted(other)).message_id).toBe(repeated.message_id);
  expect(await messageIds()).toHaveLength(2);
  expect(await eventsOf("a1", "d1")).toHaveLength(2);

  // A request without a key is a new message every time, and the key of another sender is another key.
  const withoutKey = await accepted(await publish(router, first, "a1", publishBody({ idempotency_key: null })));
  const withoutKeyAgain = await accepted(await publish(router, first, "a1", publishBody({ idempotency_key: null })));
  expect(withoutKeyAgain.message_id).not.toBe(withoutKey.message_id);
  expect(withoutKeyAgain.sequence).toBe(4);
  const fromOther = await accepted(await publish(router, second, "a1", publishBody({ message: OTHER_MESSAGE })));
  expect(fromOther.message_id).not.toBe(firstAnswer.message_id);
  expect(fromOther.sequence).toBe(5);
  expect(await messageIds()).toHaveLength(5);
});

test("MSG-18: a repeated key with another message gets 409", async () => {
  const router = gateway();

  const firstAnswer = await accepted(await publish(router, first, "a1", publishBody()));
  const conflict = await publish(router, first, "a1", publishBody({ message: OTHER_MESSAGE }));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({
    type: "about:blank",
    title: "Conflict",
    status: 409,
    detail: "The idempotency key belongs to another message.",
  });

  // The refused request wrote no message and no pending event.
  expect(await messageIds()).toEqual([`${DEVICE_GROUP}/${firstAnswer.message_id}`]);
  expect(await eventsOf("a1", "d1")).toHaveLength(1);

  // The key still belongs to the first message.
  const again = await accepted(await publish(router, first, "a1", publishBody()));
  expect(again.message_id).toBe(firstAnswer.message_id);

  // A request that is refused leaves no key: the key belongs to no message, and the next request with it is a new message.
  expect(value(await records.list("idempotency-key"))).toEqual([`${encodeURIComponent("a1/d1")}/k1`]);
  const forbidden = await publish(
    gateway("[]"),
    first,
    "a1",
    publishBody({ channel: "service", recipient: "p1", idempotency_key: "k2" }),
  );
  expect(forbidden.status).toBe(403);
  const permitted = await accepted(await publish(router, first, "a1", publishBody({ idempotency_key: "k2" })));
  expect(permitted.sequence).toBe(2);
  expect(value(await records.list("idempotency-key"))).toEqual([`${encodeURIComponent("a1/d1")}/k1`, `${encodeURIComponent("a1/d1")}/k2`]);
});

test("MSG-19: a key is kept for one hour", async () => {
  const router = gateway();

  const keys = stores().idempotency;
  const firstAnswer = await accepted(await publish(router, first, "a1", publishBody()));

  // One second before the end of the hour the key still gives the first message.
  now = NOW + HOUR - 1;
  expect((await accepted(await publish(router, first, "a1", publishBody()))).message_id).toBe(firstAnswer.message_id);
  expect(value(await keys.sweep(now))).toBe(0);

  // The store removes the key 3600 seconds after its first use.
  now = NOW + HOUR;
  expect(value(await keys.sweep(now))).toBe(1);
  expect(await keys.find("a1/d1", "k1")).toEqual({
    kind: "failure",
    ok: false,
    reason: "not_found",
    message: "The sender has no record of this idempotency key.",
  });

  // The request with the key `k1` after the hour is a new message, and the record of the key is the record of its new first use.
  const secondAnswer = await accepted(await publish(router, first, "a1", publishBody()));
  expect(secondAnswer.message_id).not.toBe(firstAnswer.message_id);
  expect(secondAnswer.sequence).toBe(2);
  expect(keyRecord(value(await keys.find("a1/d1", "k1")))).toEqual({
    sender: "a1/d1",
    key: "k1",
    digest: await messageDigest(MESSAGE),
    messageId: secondAnswer.message_id,
    sequence: 2,
    at: NOW + HOUR,
  });
  expect(await messageIds()).toHaveLength(2);

  // A sweep keeps the key of another sender whose hour is not over.
  const other = await accepted(await publish(router, second, "a1", publishBody()));
  expect(value(await keys.sweep(now))).toBe(0);
  expect(keyRecord(value(await keys.find("a1/d2", "k1"))).messageId).toBe(other.message_id);

  // An hour later the route removes the keys whose hour is over, of every sender, and keeps the key of the new message.
  now = NOW + 2 * HOUR;
  const third = await accepted(await publish(router, first, "a1", publishBody({ idempotency_key: "k2" })));
  expect(third.sequence).toBe(4);
  expect(value(await records.list("idempotency-key"))).toEqual([`${encodeURIComponent("a1/d1")}/k2`]);
  expect((await keys.find("a1/d1", "k1")).ok).toBe(false);
  expect((await keys.find("a1/d2", "k1")).ok).toBe(false);
});

test("MSG-17: a repeated key gives the first sequence after the message is gone", async () => {
  const router = gateway();

  const firstAnswer = await accepted(await publish(router, first, "a1", publishBody()));
  expect(firstAnswer.sequence).toBe(1);

  // The record of the message is gone, as it is after the last receipt of its pending events.
  expect((await records.remove("message", `${DEVICE_GROUP}/${firstAnswer.message_id}`)).ok).toBe(true);
  expect(await messageIds()).toEqual([]);

  // The repeated key gives the identifier and the sequence number of the first message, and creates no message.
  const again = await accepted(await publish(router, first, "a1", publishBody()));
  expect(again.message_id).toBe(firstAnswer.message_id);
  expect(again.sequence).toBe(firstAnswer.sequence);
  expect(await messageIds()).toEqual([]);
  expect(await eventsOf("a1", "d1")).toHaveLength(1);
});

test("M2-S2-T07: the shared function takes a checked request, a member and its account", async () => {
  const request: PublishRequest = {
    recipient: "a1",
    channel: "device",
    topic: "alerts",
    message: MESSAGE,
    ttlSeconds: null,
    displayText: null,
    idempotencyKey: "k1",
  };
  const shared = stores();

  // The function reads no request over HTTP: it accepts the message of a member and keeps its key.
  const accepted = await acceptCheckedPublishRequest(request, "d1", "a1", shared);
  expect(accepted).toEqual(success({ messageId: expect.any(String), sequence: 1 }));
  const messageId = accepted.ok ? accepted.value.messageId : "";
  expect(await messageIds()).toEqual([`${DEVICE_GROUP}/${messageId}`]);

  // A repeated key gives the first message, and a key of another application message is a conflict.
  expect(await acceptCheckedPublishRequest(request, "d1", "a1", shared)).toEqual(success({ messageId, sequence: 1 }));
  expect(await acceptCheckedPublishRequest({ ...request, message: OTHER_MESSAGE }, "d1", "a1", shared)).toEqual(
    failure("conflict", "The idempotency key belongs to another message."),
  );

  // The failure of a check has the reason of the code of table 4 of the messaging specification.
  expect(await acceptCheckedPublishRequest({ ...request, idempotencyKey: "" }, "d1", "a2", shared)).toEqual(
    failure("forbidden", "A device message goes only to its own account."),
  );
  expect(await acceptCheckedPublishRequest({ ...request, channel: "service", idempotencyKey: "" }, "service:p2", "p2", shared)).toEqual(
    failure("forbidden", "No rule permits this service, account and topic."),
  );
  expect(
    await acceptCheckedPublishRequest(
      { ...request, idempotencyKey: "", message: "A".repeat(MAX_CHARS + 1) },
      "d1",
      "a1",
      shared,
    ),
  ).toEqual(failure("too_large", "The application message is too large."));
  expect(await acceptCheckedPublishRequest({ ...request, idempotencyKey: "" }, "d1", "a1", shared)).toEqual(
    success({ messageId: expect.any(String), sequence: 2 }),
  );

  // A key of another member is another key, and a key that cannot be kept after the acceptance does not change the outcome.
  const other = await acceptCheckedPublishRequest({ ...request, message: OTHER_MESSAGE }, "d2", "a1", shared);
  expect(other).toEqual(success({ messageId: expect.any(String), sequence: 3 }));
  const failing: PublishStores = {
    ...shared,
    idempotency: { ...shared.idempotency, save: async () => failure("unwritable", "The record cannot be written.") },
  };
  expect(
    await acceptCheckedPublishRequest({ ...request, message: OTHER_MESSAGE, idempotencyKey: "k2" }, "d1", "a1", failing),
  ).toEqual(success({ messageId: expect.any(String), sequence: 4 }));
  expect(await messageIds()).toHaveLength(4);
});
