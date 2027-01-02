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
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import { pendingEventsOf, type PendingEvent } from "../src/messaging/queue.ts";
import { publishRequestServices, publishRoutes, type PublishStores } from "../src/messaging/publish.ts";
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

/** The largest number of publish requests of one sender in one minute. */
const LIMIT = 120;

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

  directory = mkdtempSync(join(tmpdir(), "tukyr-ratelimit-"));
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
  return JSON.stringify({ recipient: "a1", channel: "device", topic: "alerts", message: MESSAGE, ...changes });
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

test("MSG-39: more than 120 requests in a minute get 429", async () => {
  const router = gateway();

  // The first 120 publish requests of the device `d1` in one minute are accepted.
  const sequences: number[] = [];
  for (let index = 0; index < LIMIT; index += 1) {
    sequences.push((await accepted(await publish(router, first, "a1", publishBody()))).sequence);
  }
  expect(sequences).toEqual(Array.from({ length: LIMIT }, (_, index) => index + 1));

  // The 121st request of the sender in the minute is refused.
  const refused = await publish(router, first, "a1", publishBody());
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({
    type: "about:blank",
    title: "Too many requests",
    status: 429,
    detail: "The sender exceeds 120 publish requests per minute.",
  });
  expect(refused.headers.get("retry-after")).toBe("1");

  // The refused request wrote no message and no pending event, and the keys of the sender are not in the data directory.
  expect(value(await records.list("message"))).toHaveLength(LIMIT);
  expect(await eventsOf("a1", "d1")).toHaveLength(LIMIT);
  expect(value(await records.list("idempotency-key"))).toEqual([]);

  // The limiter counts one sender and no other sender: another device of the account and a service are accepted.
  expect((await accepted(await publish(router, second, "a1", publishBody()))).sequence).toBe(LIMIT + 1);
  expect((await accepted(await publish(router, service, "p1", publishBody({ channel: "service" })))).sequence).toBe(1);

  // A service without a rule is limited too: its first 120 requests get 403 and the 121st gets 429.
  const withoutRule = gateway("[]");
  const body = publishBody({ channel: "service" });
  for (let index = 0; index < LIMIT; index += 1) {
    expect((await publish(withoutRule, service, "p1", body)).status).toBe(403);
  }
  const last = await publish(withoutRule, service, "p1", body);
  expect(last.status).toBe(429);
  expect(await last.json()).toEqual({
    type: "about:blank",
    title: "Too many requests",
    status: 429,
    detail: "The sender exceeds 120 publish requests per minute.",
  });

  // A minute later the requests of the sender are counted from an empty window.
  now = NOW + 60;
  expect((await accepted(await publish(router, first, "a1", publishBody()))).sequence).toBe(LIMIT + 2);

  // The limiter itself: a window of two requests, a refused request that is not counted, and a request of a whole window ago that is out.
  const unit = createRateLimiter(2, 60, clock);
  expect(unit.take("a1/d1", 0)).toEqual(success(1));
  expect(unit.take("a1/d1", 30)).toEqual(success(0));
  const limited = failure("rate_limited", "The sender exceeds 2 publish requests per 60 seconds.");
  expect(unit.take("a1/d1", 59)).toEqual(limited);
  expect(unit.take("a1/d1", 59)).toEqual(limited);
  expect(unit.take("a1/d2", 59)).toEqual(success(1));
  expect(unit.take("a1/d1", 60)).toEqual(success(0));
  expect(unit.take("a1/d1", 61)).toEqual(limited);
  expect(unit.take("", 61)).toEqual(failure("invalid", "The sender of a publish request must not be empty."));
});

test("MSG-46: a message from a service creates no grant", async () => {
  const router = gateway();

  // The service `p1` publishes a message to the account `a1` under a rule.
  const published = await accepted(await publish(router, service, "p1", publishBody({ channel: "service", idempotency_key: "k1" })));
  expect(published.sequence).toBe(1);

  // The grants of `a1` hold no entry for the service `p1`, whatever the grants of the account are.
  expect(value(await grants.list("a1"))).toEqual([]);
  expect(await grants.get("a1", "p1")).toEqual({
    kind: "failure",
    ok: false,
    reason: "not_found",
    message: "The account has no grant for this sender.",
  });
  expect(value(await grants.list("p1"))).toEqual([]);

  // A repeated key of the service gives the first message and creates no grant either.
  const again = await accepted(await publish(router, service, "p1", publishBody({ channel: "service", idempotency_key: "k1" })));
  expect(again.message_id).toBe(published.message_id);
  expect(value(await grants.list("a1"))).toEqual([]);

  // A reply from the device `d1` to the service `p1` without a rule and without a grant gets the status 403.
  const reply = await publish(gateway("[]"), first, "a1", publishBody({ recipient: "p1", channel: "service" }));
  expect(reply.status).toBe(403);
  expect(await reply.json()).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "No rule and no grant permit this service.",
  });
  expect(value(await grants.list("a1"))).toEqual([]);
  expect(await eventsOf("a1", "d1")).toHaveLength(1);
});
