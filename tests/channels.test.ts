import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type PublishPolicy } from "../src/config.ts";
import { markGroupBroken, openGroupStore, type GroupRecord, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool, type KeyPackagePool } from "../src/groups/keypackages.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openIdempotencyStore } from "../src/messaging/idempotency.ts";
import {
  acceptPublishRequest,
  checkChannel,
  markReplied,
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

const ORIGIN = "https://gateway.test";
const MESSAGES_URL = `${ORIGIN}/v1/messages`;

/** The base64url text of the application message of the tests. */
const MESSAGE = "bWVzc2FnZS1tYXJrZXItMQ";

/** The largest number of characters of the text of an application message. */
const MAX_CHARS = 49152;

/**
 * The rules of the publish policy of the tests: the service `p1` publishes to
 * the account `a1` on the topic `alerts` and to the account `a9` on every
 * topic.
 */
const RULES = JSON.stringify([
  { service: "p1", account: "a1", topics: ["alerts"] },
  { service: "p1", account: "a9", topics: ["*"] },
]);

/** The rules of a policy that permits nothing. */
const NO_RULES = "[]";

/** The identifier of the device group of the account `a1`, which holds `d1` and `d2`. */
const DEVICE_GROUP_A1 = Buffer.alloc(32, 1).toString("base64url");

/** The identifier of the device group of the account `a2`, which holds `d3`. */
const DEVICE_GROUP_A2 = Buffer.alloc(32, 2).toString("base64url");

/** The identifier of the conversation group of `a1` and `a2`, which holds `d1` and `d3`. */
const CONVERSATION_GROUP = Buffer.alloc(32, 3).toString("base64url");

/** The identifier of the service group of the account `a1` and the service `p1`, which holds `service:p1` and `d1`. */
const SERVICE_GROUP = Buffer.alloc(32, 4).toString("base64url");

/** The identifier of the service group of the account `a9` and the service `p1`, which holds `service:p1`. */
const SERVICE_GROUP_A9 = Buffer.alloc(32, 5).toString("base64url");

/** The accounts of the tests: `a9` has no device, and `a3` and `a4` are accounts of grants only. */
const ACCOUNTS = ["a1", "a2", "a3", "a4", "a9"];

/** The kinds of the records that a message writes. */
const MESSAGE_RECORDS = ["pending-event", "message", "group-event", "topic-sequence"];

let clock: Clock;
let issuer: TestIssuer;
let keys: IssuerKeys;
let environments: TestEnv[];
let directory: string;
let records: RecordStore;
let devices: DeviceStore;
let groups: GroupStore;
let topics: TopicStore;
let grants: GrantStore;
let pool: KeyPackagePool;
let revocations: RevocationStore;
let policy: PublishPolicy;
/** The signature key of the device `d1` of the account `a1`. */
let first: MemberKey;
/** The signature key of the device `d2` of the account `a1`. */
let second: MemberKey;
/** The signature key of the device `d3` of the account `a2`. */
let third: MemberKey;
/** The signature key of the service `p1`, which is the device of no account. */
let service: MemberKey;

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  keys = createIssuerKeys(issuer.url, fetch, clock, { alive: true, ready: false, issuerReadable: false });
  expect((await keys.refresh()).ok).toBe(true);
  environments = [];
  first = await createMemberKey();
  second = await createMemberKey();
  third = await createMemberKey();
  service = await createMemberKey();

  directory = mkdtempSync(join(tmpdir(), "tukyr-channels-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(join(directory, "data"), dataKey));
  devices = value(await openDeviceStore(records, dataKey));
  groups = openGroupStore(records);
  topics = openTopicStore(records);
  grants = openGrantStore(records);
  pool = openKeyPackagePool(records);
  revocations = value(await openRevocationStore(records));
  policy = policyOf(RULES);

  await register("a1", "d1", first, "kp1");
  await register("a1", "d2", second, "kp2");
  await register("a2", "d3", third, "kp3");
  await createGroup({ id: DEVICE_GROUP_A1, kind: "device", accounts: ["a1"], service: null, members: ["d1", "d2"] });
  await createGroup({ id: DEVICE_GROUP_A2, kind: "device", accounts: ["a2"], service: null, members: ["d3"] });
  await createGroup({ id: CONVERSATION_GROUP, kind: "conversation", accounts: ["a1", "a2"], service: null, members: ["d1", "d3"] });
  await createGroup({ id: SERVICE_GROUP, kind: "service", accounts: ["a1"], service: "p1", members: ["service:p1", "d1"] });
  await createGroup({ id: SERVICE_GROUP_A9, kind: "service", accounts: ["a9"], service: "p1", members: ["service:p1"] });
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

/** Creates an unbroken group of the given kind, accounts, service and members at the epoch 0. */
async function createGroup(group: Omit<GroupRecord, "epoch" | "broken">): Promise<void> {
  expect((await groups.create({ ...group, epoch: 0, broken: false })).ok).toBe(true);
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
 * A router with the route of the publish request, the given rules of the
 * publish policy and the given store of the revocations. The check of the
 * connection token demands a proof of possession, as the check of the gateway
 * does.
 */
function gateway(rules: string = RULES, store: RevocationStore = revocations): Router {
  const environment = createTestEnv({ OIDC_ISSUER: issuer.url, PUBLISH_POLICY: rules });
  environments.push(environment);
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  const config = loaded.value;
  const check = createBoundTokenCheck(createTokenCheck(config, keys, clock), clock);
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

/** The stores that `acceptPublishRequest` reads in the tests. */
function stores(): PublishStores {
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
    limiter: createRateLimiter(120, 60, clock),
    maxChars: MAX_CHARS,
  };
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

/** The body of a publish request with the given recipient, channel and changes. */
function publishBody(recipient: string, channel: string, changes: { topic?: string; message?: string } = {}): string {
  return JSON.stringify({ recipient, channel, topic: "alerts", message: MESSAGE, idempotency_key: "k1", ...changes });
}

/** The answer of the gateway to a publish request of the given key and account. */
async function publish(router: Router, key: MemberKey, account: string, body: string): Promise<Response> {
  return router.handle(await tokenRequest(key, account, body));
}

/** The status of the answer of the gateway to a publish request of the given key and account. */
async function statusOf(router: Router, key: MemberKey, account: string, body: string): Promise<number> {
  return (await publish(router, key, account, body)).status;
}

/** The problem document of an answer. */
async function problemOf(answer: Response): Promise<Record<string, unknown>> {
  return (await answer.json()) as Record<string, unknown>;
}

/** The publish request of a recipient, a channel and a topic, for the calls of `checkChannel`. */
function requestOf(recipient: string, channel: string, topic = "alerts"): PublishRequest {
  return { recipient, channel, topic, message: MESSAGE, ttlSeconds: null, displayText: null, idempotencyKey: "k1" };
}

/** The state of the grant of an account for a sender, or `null` if the account has no grant for the sender. */
async function stateOf(account: string, sender: string): Promise<string | null> {
  const state = await grants.get(account, sender);
  if (state.kind === "failure" && state.reason === "not_found") return null;
  if (state.kind !== "success") throw new Error("The grant store does not answer.");
  return state.value;
}

/** The grants of every account of the tests, as the text `account/sender=state`. */
async function grantsOf(): Promise<string[]> {
  const all: string[] = [];
  for (const account of ACCOUNTS) {
    for (const sender of value(await grants.list(account))) {
      all.push(`${account}/${sender}=${await stateOf(account, sender)}`);
    }
  }
  return all;
}

/** The identifiers of every record that a message writes. */
async function recordsOf(): Promise<string[]> {
  const all: string[] = [];
  for (const kind of MESSAGE_RECORDS) {
    for (const id of value(await records.list(kind))) all.push(`${kind}/${id}`);
  }
  return all;
}

test("MSG-7: a recipient without a device gets 404", async () => {
  const router = gateway();
  const body = publishBody("a9", "service");

  // The service `p1` sends to the account `a9`, whose group holds the service and which has no device.
  const answer = await publish(router, service, "p1", body);
  expect(answer.status).toBe(404);
  expect(await problemOf(answer)).toEqual({
    type: "about:blank",
    title: "Not Found",
    status: 404,
    detail: "The recipient has no registered device.",
  });
  expect(await checkChannel(requestOf("a9", "service"), "service:p1", grants, policy, groups, devices)).toEqual({
    ok: false,
    kind: "failure",
    reason: "not_found",
    message: "The recipient has no registered device.",
  });
  expect(await grantsOf()).toEqual([]);
  expect(await recordsOf()).toEqual([]);

  // A client device sends to the account `a2`, which has no device any more.
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  expect((await devices.remove("a2/d3")).ok).toBe(true);
  const refused = await publish(router, first, "a1", publishBody("a2", "conversation"));
  expect(refused.status).toBe(404);
  expect(((await problemOf(refused)) as { detail: string }).detail).toBe("The recipient has no registered device.");
  expect(await grantsOf()).toEqual(["a2/a1=granted"]);
  expect(await recordsOf()).toEqual([]);

  // The account `a9` registers a device: the same message of the service is accepted.
  expect((await devices.save({ account: "a9", deviceId: "n9", platform: "none", kind: "notifier", token: null, keyPackages: [] })).ok).toBe(true);
  expect(await statusOf(router, service, "p1", body)).toBe(202);
  expect(value(await checkChannel(requestOf("a9", "service"), "service:p1", grants, policy, groups, devices))).toBe(SERVICE_GROUP_A9);
});

test("MSG-8 MSG-9: a service and a device message use their channel", async () => {
  const router = gateway();
  expect(await recordsOf()).toEqual([]);

  // A service sends only on the channel `service`: a rule permits the service, and the channel is refused.
  for (const channel of ["device", "conversation"]) {
    const answer = await publish(router, service, "p1", publishBody("a1", channel));
    expect(answer.status).toBe(403);
    expect(await problemOf(answer)).toEqual({
      type: "about:blank",
      title: "Forbidden",
      status: 403,
      detail: "A service sends only on the channel service.",
    });
  }
  // Without a rule the check of the policy answers first, and the status is 403 as well.
  const withoutRule = await publish(gateway(NO_RULES), service, "p1", publishBody("a1", "device"));
  expect(withoutRule.status).toBe(403);
  expect(((await problemOf(withoutRule)) as { detail: string }).detail).toBe("No rule permits this service, account and topic.");
  expect(await checkChannel(requestOf("a1", "device"), "service:p1", grants, policy, groups, devices)).toEqual({
    ok: false,
    kind: "failure",
    reason: "forbidden",
    message: "A service sends only on the channel service.",
  });
  expect(await recordsOf()).toEqual([]);
  expect(await statusOf(router, service, "p1", publishBody("a1", "service"))).toBe(202);
  const written = await recordsOf();

  // A device message on the channel `device` goes only to the account of the sender.
  const foreign = await publish(router, first, "a1", publishBody("a2", "device"));
  expect(foreign.status).toBe(403);
  expect(await problemOf(foreign)).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "A device message goes only to its own account.",
  });
  expect(await statusOf(router, second, "a1", publishBody("a2", "device"))).toBe(403);
  expect(await statusOf(router, third, "a2", publishBody("a1", "device"))).toBe(403);
  expect(await recordsOf()).toEqual(written);

  // The device `d1` sends to its own account `a1`, and the device `d3` to its own account `a2`.
  expect(await statusOf(router, first, "a1", publishBody("a1", "device"))).toBe(202);
  expect(await statusOf(router, third, "a2", publishBody("a2", "device"))).toBe(202);
  expect(value(await checkChannel(requestOf("a1", "device"), "a1/d1", grants, policy, groups, devices))).toBe(DEVICE_GROUP_A1);

  // A sender names its account: a bare device identifier names no account, and the stores cannot tell which account owns it.
  const bare = await checkChannel(requestOf("a1", "device"), "d1", grants, policy, groups, devices);
  expect(bare.ok).toBe(false);
  expect(bare.kind === "failure" ? bare.reason : "").toBe("invalid");

  // The rejected messages created no grant, and wrote no record of the queue.
  expect(await grantsOf()).toEqual([]);
});

test("MSG-10: a conversation message needs a grant", async () => {
  const router = gateway();
  const body = publishBody("a2", "conversation");

  // The account `a2` has no grant for the account `a1`.
  const refused = await publish(router, first, "a1", body);
  expect(refused.status).toBe(403);
  expect(await problemOf(refused)).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "The recipient has no grant for this sender.",
  });

  // A grant for another sender, a grant of another account and a revoked grant permit nothing.
  expect((await grants.set("a2", "a3", "granted")).ok).toBe(true);
  expect((await grants.set("a1", "a2", "granted")).ok).toBe(true);
  expect((await grants.set("a2", "a1", "revoked")).ok).toBe(true);
  expect(await statusOf(router, first, "a1", body)).toBe(403);
  expect(await statusOf(router, second, "a1", body)).toBe(403);

  // The check creates no grant of its own, and a rejected message writes no record of the queue.
  expect(await grantsOf()).toEqual(["a1/a2=granted", "a2/a1=revoked", "a2/a3=granted"]);
  expect(await recordsOf()).toEqual([]);
  expect(await checkChannel(requestOf("a2", "conversation"), "a1/d1", grants, policy, groups, devices)).toEqual({
    ok: false,
    kind: "failure",
    reason: "forbidden",
    message: "The recipient has no grant for this sender.",
  });

  // The account `a2` grants the account `a1`: the message is accepted.
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  expect(await statusOf(router, first, "a1", body)).toBe(202);
  expect(await statusOf(router, first, "a1", publishBody("a2", "conversation", { topic: "news" }))).toBe(202);

  // A grant in the state `replied` permits a message as well.
  expect((await grants.set("a2", "a1", "replied")).ok).toBe(true);
  expect(await statusOf(router, first, "a1", body)).toBe(202);
});

test("MSG-11 MSG-12: the group and the member are checked", async () => {
  const router = gateway();
  const body = publishBody("a2", "conversation");
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  expect((await grants.set("a9", "a1", "granted")).ok).toBe(true);

  // There is no group of the accounts `a1` and `a9`: the group is looked for before the device of the recipient.
  const withoutGroup = await publish(router, first, "a1", publishBody("a9", "conversation"));
  expect(withoutGroup.status).toBe(409);
  expect(await problemOf(withoutGroup)).toEqual({
    type: "about:blank",
    title: "Conflict",
    status: 409,
    detail: "There is no group for this channel, sender and recipient.",
  });
  expect(await checkChannel(requestOf("a9", "conversation"), "a1/d1", grants, policy, groups, devices)).toEqual({
    ok: false,
    kind: "failure",
    reason: "conflict",
    message: "There is no group for this channel, sender and recipient.",
  });

  // The group of `a1` and `a2` is unbroken and holds `d1`: its message is accepted.
  expect(await statusOf(router, first, "a1", body)).toBe(202);
  expect(value(await checkChannel(requestOf("a2", "conversation"), "a1/d1", grants, policy, groups, devices))).toBe(CONVERSATION_GROUP);
  const written = await recordsOf();
  expect(written).toHaveLength(5);

  // The device `d2` of the account `a1` is not a member of the group of the conversation.
  const stranger = await publish(router, second, "a1", body);
  expect(stranger.status).toBe(403);
  expect(await problemOf(stranger)).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "The sender is not a member of the group.",
  });
  expect(await checkChannel(requestOf("a2", "conversation"), "a1/d2", grants, policy, groups, devices)).toEqual({
    ok: false,
    kind: "failure",
    reason: "forbidden",
    message: "The sender is not a member of the group.",
  });

  // A service that is not a member of the group of its message is refused as well.
  const otherGroup = Buffer.alloc(32, 6).toString("base64url");
  await createGroup({ id: otherGroup, kind: "service", accounts: ["a2"], service: "p1", members: ["d3"] });
  const rules = JSON.stringify([...JSON.parse(RULES), { service: "p1", account: "a2", topics: ["*"] }]);
  const refused = await publish(gateway(rules), service, "p1", publishBody("a2", "service"));
  expect(refused.status).toBe(403);
  expect(((await problemOf(refused)) as { detail: string }).detail).toBe("The sender is not a member of the group.");

  // A group that is broken is no group of its key: the device `d3` of the account `a2` has a grant of `a1` and no group.
  expect((await grants.set("a1", "a2", "granted")).ok).toBe(true);
  expect((await markGroupBroken(groups, CONVERSATION_GROUP)).ok).toBe(true);
  expect(await statusOf(router, first, "a1", body)).toBe(409);
  expect(await statusOf(router, third, "a2", publishBody("a1", "conversation"))).toBe(409);

  // The rejected messages changed no grant, and wrote no record of the queue.
  expect(await grantsOf()).toEqual(["a1/a2=granted", "a2/a1=replied", "a9/a1=granted"]);
  expect(await recordsOf()).toEqual(written);
});

test("MSG-16: an accepted message sets the grant to replied", async () => {
  const router = gateway();
  const body = publishBody("a2", "conversation");
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  expect((await grants.set("a2", "a3", "granted")).ok).toBe(true);

  // A rejected message changes no grant: the device `d2` is not a member of the group of the conversation.
  expect(await statusOf(router, second, "a1", body)).toBe(403);
  expect(await stateOf("a2", "a1")).toBe("granted");
  expect(await recordsOf()).toEqual([]);

  // The message of the account `a1` to the account `a2` is accepted, and the grant of `a1` in the store of `a2` is `replied`.
  expect(await statusOf(router, first, "a1", body)).toBe(202);
  expect(await stateOf("a2", "a1")).toBe("replied");
  expect(await stateOf("a1", "a2")).toBe("replied");
  expect(await grantsOf()).toEqual(["a1/a2=replied", "a2/a1=replied", "a2/a3=granted"]);

  // A message to the own account and a message to a service change no grant, and a message of a service creates none.
  expect(await statusOf(router, first, "a1", publishBody("a1", "device"))).toBe(202);
  expect(await statusOf(router, first, "a1", publishBody("p1", "service"))).toBe(202);
  expect(await statusOf(router, service, "p1", publishBody("a1", "service"))).toBe(202);
  expect(await grantsOf()).toEqual(["a1/a2=replied", "a2/a1=replied", "a2/a3=granted"]);

  // A revoked grant is not changed by the acceptance of a message, and a grant that the recipient removed is not created again.
  expect((await grants.set("a1", "a2", "revoked")).ok).toBe(true);
  expect((await grants.remove("a2", "a1")).ok).toBe(true);
  expect((await grants.set("a2", "a1", "revoked")).ok).toBe(true);
  expect(await statusOf(router, first, "a1", body)).toBe(403);
  expect(await grantsOf()).toEqual(["a1/a2=revoked", "a2/a1=revoked", "a2/a3=granted"]);

  // `markReplied` creates no grant for the sender in the store of the recipient, and takes no permission away.
  expect((await markReplied(grants, "a2", "a4")).ok).toBe(true);
  expect((await markReplied(grants, "a2", "a3")).ok).toBe(true);
  expect((await markReplied(grants, "a2", "a1")).ok).toBe(true);
  expect((await markReplied(grants, "a2", "service:p1")).ok).toBe(true);
  expect((await markReplied(grants, "a1", "a1/d1")).ok).toBe(true);
  expect(await stateOf("a2", "a4")).toBeNull();
  expect(await grantsOf()).toEqual(["a1/a2=revoked", "a2/a1=revoked", "a2/a3=replied", "a3/a2=replied", "a4/a2=replied"]);
});

test("MSG-45: a reply to a service needs a rule or a grant", async () => {
  const body = publishBody("p1", "service");

  // No rule and no grant permit the service `p1`.
  const refused = await publish(gateway(NO_RULES), first, "a1", body);
  expect(refused.status).toBe(403);
  expect(await problemOf(refused)).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "No rule and no grant permit this service.",
  });

  // A rule for another account or another topic permits nothing, and a revoked grant permits nothing.
  const otherAccount = JSON.stringify([{ service: "p1", account: "a2", topics: ["alerts"] }]);
  const otherTopic = JSON.stringify([{ service: "p1", account: "a1", topics: ["news"] }]);
  expect(await statusOf(gateway(otherAccount), first, "a1", body)).toBe(403);
  expect(await statusOf(gateway(otherTopic), first, "a1", body)).toBe(403);
  expect((await grants.set("a1", "p1", "revoked")).ok).toBe(true);
  expect(await statusOf(gateway(NO_RULES), first, "a1", body)).toBe(403);

  // The check creates no grant of its own, and a rejected message writes no record of the queue.
  expect(await grantsOf()).toEqual(["a1/p1=revoked"]);
  expect(await recordsOf()).toEqual([]);
  expect(await checkChannel(requestOf("p1", "service"), "a1/d1", grants, policyOf(NO_RULES), groups, devices)).toEqual({
    ok: false,
    kind: "failure",
    reason: "forbidden",
    message: "No rule and no grant permit this service.",
  });

  // A rule of the publish policy permits the service.
  expect(await statusOf(gateway(), first, "a1", body)).toBe(202);

  // A grant of the account `a1` for the service `p1` permits the reply as well.
  expect((await grants.set("a1", "p1", "granted")).ok).toBe(true);
  expect(await statusOf(gateway(NO_RULES), first, "a1", body)).toBe(202);

  // The grant of another account for the service permits nothing.
  expect((await grants.set("a2", "p1", "granted")).ok).toBe(true);
  expect(await statusOf(gateway(NO_RULES), third, "a2", body)).toBe(409);
});

test("an account can answer an account that wrote to it", async () => {
  const router = gateway();
  const toA2 = publishBody("a2", "conversation");
  const toA1 = publishBody("a1", "conversation");
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);

  // A rejected message opens no way back: the device `d2` is not a member of the group of the conversation.
  expect(await statusOf(router, second, "a1", toA2)).toBe(403);
  expect(await grantsOf()).toEqual(["a2/a1=granted"]);

  // The account `a1` writes to the account `a2` with its grant: the grant of `a1` in the store of `a2` is `replied`,
  // and the grant of `a2` in the store of `a1` is `replied` as well, although `a1` holds no other grant.
  expect(await statusOf(router, first, "a1", toA2)).toBe(202);
  expect(await grantsOf()).toEqual(["a1/a2=replied", "a2/a1=replied"]);

  // The account `a2` answers without any other grant.
  expect(await statusOf(router, third, "a2", toA1)).toBe(202);
  expect(await grantsOf()).toEqual(["a1/a2=replied", "a2/a1=replied"]);

  // The account `a1` revokes the grant of `a2`: the answer of `a2` is refused, and a message of `a1` does not change the revocation.
  expect((await grants.set("a1", "a2", "revoked")).ok).toBe(true);
  expect(await statusOf(router, third, "a2", toA1)).toBe(403);
  expect(await statusOf(router, first, "a1", toA2)).toBe(202);
  expect(await grantsOf()).toEqual(["a1/a2=revoked", "a2/a1=replied"]);
  expect(await statusOf(router, third, "a2", toA1)).toBe(403);

  // A service gets no way back: the message of the service `p1` to the account `a1` creates no grant.
  expect(await statusOf(router, service, "p1", publishBody("a1", "service"))).toBe(202);
  expect(await grantsOf()).toEqual(["a1/a2=revoked", "a2/a1=replied"]);
});

test("a sender that leaves the group before the acceptance gets 403", async () => {
  const request = requestOf("a2", "conversation");
  const notMember = { ok: false, kind: "failure", reason: "forbidden", message: "The sender is not a member of the group." } as const;
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);

  // The check of the channel reads the group before the messages of the group take their turn, and the device `d1` is a member.
  expect(value(await checkChannel(request, "a1/d1", grants, policy, groups, devices))).toBe(CONVERSATION_GROUP);

  // A commit removes the device `d1` from the group before the acceptance.
  const group = value(await groups.read(CONVERSATION_GROUP));
  expect((await groups.save({ ...group, members: ["d3"] })).ok).toBe(true);

  // The acceptance reads the group again inside the turn: the sender is no member, and nothing is written.
  expect(await acceptPublishRequest(request, "d1", "a1", stores())).toEqual(notMember);
  expect(await recordsOf()).toEqual([]);
  expect(await grantsOf()).toEqual(["a2/a1=granted"]);

  // The device `d2` of the account `a1` was no member of the group before the commit either.
  expect(await acceptPublishRequest(request, "d2", "a1", stores())).toEqual(notMember);
  expect(await recordsOf()).toEqual([]);
  expect(await grantsOf()).toEqual(["a2/a1=granted"]);

  // The member `d3` of the group is accepted, and the one pending event of the message is in its queue.
  const accepted = await acceptPublishRequest(requestOf("a1", "conversation"), "d3", "a2", stores());
  expect(accepted.ok).toBe(true);
  expect(await recordsOf()).toHaveLength(4);
});

test("GTW-30: a revoked recipient without a device gets 403", async () => {
  const router = gateway();
  expect((await revocations.add("a9")).ok).toBe(true);
  expect((await revocations.add("a2")).ok).toBe(true);

  // The account `a9` has no device and its group holds the service `p1`: the revocation is answered before the device is looked for.
  const answer = await publish(router, service, "p1", publishBody("a9", "service"));
  expect(answer.status).toBe(403);
  expect(await problemOf(answer)).toEqual({
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    detail: "The account of the recipient is revoked.",
  });
  expect(await checkChannel(requestOf("a9", "service"), "service:p1", grants, policy, groups, devices, revocations)).toEqual({
    ok: false,
    kind: "failure",
    reason: "revoked",
    message: "The account of the recipient is revoked.",
  });

  // The device of the account `a2` is removed, and the grant of `a1` is set: the revocation is answered before the device.
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  expect((await devices.remove("a2/d3")).ok).toBe(true);
  const revoked = await publish(router, first, "a1", publishBody("a2", "conversation"));
  expect(revoked.status).toBe(403);
  expect(((await problemOf(revoked)) as { detail: string }).detail).toBe("The account of the recipient is revoked.");
  expect(await recordsOf()).toEqual([]);
  expect(await grantsOf()).toEqual(["a2/a1=granted"]);

  // A store that cannot tell whether the recipient is revoked accepts nothing.
  const unreadable: RevocationStore = {
    add: async () => success(undefined),
    remove: async () => success(undefined),
    isRevoked: async () => failure("unreadable", "The revocation of the account cannot be read."),
  };
  expect(await statusOf(gateway(RULES, unreadable), service, "p1", publishBody("a9", "service"))).toBe(500);
  expect(await checkChannel(requestOf("a9", "service"), "service:p1", grants, policy, groups, devices, unreadable)).toEqual({
    ok: false,
    kind: "failure",
    reason: "unreadable",
    message: "The revocation of the account cannot be read.",
  });
  expect(await recordsOf()).toEqual([]);

  // An operator removes the revocations: the recipients without a device get 404.
  expect((await revocations.remove("a9")).ok).toBe(true);
  expect((await revocations.remove("a2")).ok).toBe(true);
  expect(await statusOf(router, service, "p1", publishBody("a9", "service"))).toBe(404);
  expect(await statusOf(router, first, "a1", publishBody("a2", "conversation"))).toBe(404);
  expect(await recordsOf()).toEqual([]);
});
