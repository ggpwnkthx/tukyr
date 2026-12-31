import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupRecord } from "../src/groups/groups.ts";
import { addPendingEvent, pendingEventsOf } from "../src/messaging/queue.ts";
import type { PushOptions, PushResult, PushSender } from "../src/push/fallback.ts";
import { messageAlertPayload, type PushPayload } from "../src/push/payload.ts";
import {
  classifyAnswer,
  createRetryPlan,
  sendWithRetries,
  withRetries,
  type ResultStores,
} from "../src/push/results.ts";
import { success, unknown, type Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY } from "./fixtures/env.ts";

/** The time of the start of the tests, in seconds. */
const NOW = 1_700_000_000;

/** The lifetime of the messages of the tests, in seconds. */
const LIFETIME = 86_400;

/** The identifier of the device group of the account `a1`. */
const GROUP_ID = "g1";

/** The data directory of a test. */
let dir: string;
/** The record store of the data directory. */
let records: RecordStore;
/** The store of the devices over the record store. */
let devices: DeviceStore;
/** The stores that the removal of a device reads and writes. */
let stores: ResultStores;
/** The time of the replaceable clock of the tests, in seconds. */
let now: number;
/** The seconds that the waits of the tests asked for, in order. */
let sleeps: number[];

/** The payload of the message alert of the tests. */
const PAYLOAD: PushPayload = messageAlertPayload("m1", "alerts", 1, null);

/** The options of the message alert of the tests. */
const OPTIONS: PushOptions = { ttlSeconds: LIFETIME, urgency: "high", topic: "alerts" };

/** One request that a test push service received. */
interface PushRequest {
  at: number;
  device: DeviceRecord;
  payload: PushPayload;
  options: PushOptions;
}

/** The answer that a test push service gives to one request: a status without an answer is a request that gets no answer. */
interface Answer {
  status: number | null;
  retryAfter: number | null;
}

/** A test push service: it records each request and answers with the statuses that the test chose. */
interface TestPushService {
  requests: PushRequest[];
  sender: PushSender;
}

/** The waits of one push notification whose retries do not start before the test lets them. */
interface Runner {
  /** The functions that end the waits of the notification, in order. */
  gates: (() => void)[];
  /** The seconds that the notification asked for, in order. */
  asked: number[];
}

/** A runner without a wait. */
function runner(): Runner {
  return { gates: [], asked: [] };
}

/** The wait of a runner: it records the seconds and returns when the test ends that wait. */
function waiting(target: Runner): (seconds: number) => Promise<void> {
  return (seconds: number): Promise<void> => {
    target.asked.push(seconds);
    return new Promise<void>((resolve) => {
      target.gates.push(resolve);
    });
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tukyr-push-results-"));
  const dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = value(await openRecordStore(dir, dataKey));
  devices = value(await openDeviceStore(records, dataKey));
  stores = { devices, records };
  now = NOW;
  sleeps = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The reason of an outcome that failed. */
function reasonOf<T>(outcome: Outcome<T>): string {
  if (outcome.kind !== "failure") throw new Error("The outcome of the test is not a failure.");
  return outcome.reason;
}

/**
 * A test push service that answers with the given answers, one for each
 * request, and with the last answer again for every request behind them.
 */
function testPushService(answers: Answer[]): TestPushService {
  const requests: PushRequest[] = [];
  const sender: PushSender = {
    async send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> {
      requests.push({ at: now, device, payload, options });
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      if (answer === undefined || answer.status === null) return unknown("The test push service sends no answer.");
      return success(classifyAnswer(answer.status, answer.retryAfter));
    },
  };
  return { requests, sender };
}

/** The wait of the tests: it records the seconds and moves the replaceable clock. */
async function sleep(seconds: number): Promise<void> {
  sleeps.push(seconds);
  now += seconds;
}

/** Lets every promise that is ready run, and every timer that is due. */
async function tick(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** The times of the requests of a test push service, in seconds since the start of the test. */
function timesOf(service: TestPushService): number[] {
  return service.requests.map((request) => request.at - NOW);
}

/** The times of the requests that a test push service received from an index of its requests, in seconds since the first of them. */
function timesSince(service: TestPushService, from: number): number[] {
  const requests = service.requests.slice(from);
  const start = requests[0]?.at ?? NOW;
  return requests.map((request) => request.at - start);
}

/**
 * A valid web push subscription: an `https` endpoint on a host of the
 * allowlist, a `p256dh` key of 65 bytes and an `auth` secret of 16 bytes.
 */
function subscription(endpoint: string): string {
  return JSON.stringify({
    endpoint,
    expirationTime: null,
    keys: {
      p256dh: TEST_VAPID_PUBLIC_KEY,
      auth: Buffer.alloc(16, 9).toString("base64url"),
    },
  });
}

/** A valid client device: the platform `webpush`, a valid web push subscription and one key package. */
function clientDevice(account: string, deviceId: string, endpoint = `https://push.test/${deviceId}`): DeviceRecord {
  return {
    account,
    deviceId,
    platform: "webpush",
    kind: "client",
    token: subscription(endpoint),
    keyPackages: [`kp-${deviceId}`],
  };
}

/** Saves a device in the device store. */
async function save(record: DeviceRecord): Promise<void> {
  expect((await devices.save(record)).ok).toBe(true);
}

/** Queues one pending event of a device of the account `a1` in the group `g1`. */
async function queueEvent(deviceId: string, number: number): Promise<void> {
  const group: GroupRecord = { id: GROUP_ID, kind: "device", accounts: ["a1"], service: null, epoch: 0, members: [deviceId], broken: false };
  const queued = await addPendingEvent(records, group, {
    account: "a1",
    deviceId,
    groupId: GROUP_ID,
    number,
    messageId: `m${number}`,
    topic: "alerts",
    sequence: number,
    expiresAt: NOW + LIFETIME,
  });
  expect(queued.ok).toBe(true);
}

/** The device identifiers that the device store holds for the account `a1`. */
async function deviceIds(): Promise<string[]> {
  return value(await devices.list("a1")).map((device) => device.deviceId);
}

/** The number of the pending events of a device of the account `a1`. */
async function pendingCount(deviceId: string): Promise<number> {
  const pending = await pendingEventsOf(records, "a1", deviceId);
  return pending.ok ? pending.value.length : 0;
}

test("PSH-24: each answer gives its result and its reason", () => {
  expect(classifyAnswer(201, null)).toEqual({ result: "sent", reason: null, status: 201, retryAfter: null });
  expect(classifyAnswer(410, null)).toEqual({ result: "rejected", reason: "unregistered", status: 410, retryAfter: null });
  expect(classifyAnswer(429, 5)).toEqual({ result: "rejected", reason: "rate_limited", status: 429, retryAfter: 5 });
  expect(classifyAnswer(403, null)).toEqual({ result: "rejected", reason: "rejected", status: 403, retryAfter: null });
  expect(classifyAnswer(503, null)).toEqual({ result: "rejected", reason: "error", status: 503, retryAfter: null });
  expect(classifyAnswer(301, null)).toEqual({ result: "rejected", reason: "rejected", status: 301, retryAfter: null });

  // The other rows of table 2 of the push specification.
  expect(classifyAnswer(null, null)).toEqual({ result: "unknown", reason: null, status: null, retryAfter: null });
  expect(classifyAnswer(null, 5)).toEqual({ result: "unknown", reason: null, status: null, retryAfter: null });
  for (const status of [200, 299]) {
    expect(classifyAnswer(status, null)).toEqual({ result: "sent", reason: null, status, retryAfter: null });
  }
  expect(classifyAnswer(404, null)).toEqual({ result: "rejected", reason: "unregistered", status: 404, retryAfter: null });
  for (const status of [400, 401, 405, 413, 100, 199, 300, 600]) {
    expect(classifyAnswer(status, null)).toEqual({ result: "rejected", reason: "rejected", status, retryAfter: null });
  }
  for (const status of [500, 599]) {
    expect(classifyAnswer(status, null)).toEqual({ result: "rejected", reason: "error", status, retryAfter: null });
  }
});

test("PSH-25: the reason unregistered removes the device", async () => {
  const device = clientDevice("a1", "d1");
  await save(device);
  await save(clientDevice("a1", "d2"));
  await queueEvent("d1", 1);
  await queueEvent("d2", 1);
  const service = testPushService([{ status: 410, retryAfter: null }]);

  const outcome = await sendWithRetries(service.sender, device, PAYLOAD, OPTIONS, createRetryPlan(), sleep, stores);

  expect(outcome).toEqual(success({ result: "rejected", reason: "unregistered", status: 410, retryAfter: null }));
  // The answer ends the push notification: no retry, and no wait.
  expect(service.requests).toHaveLength(1);
  expect(sleeps).toEqual([]);

  // The device store holds no device `d1`, and the queue holds no pending event of `d1`.
  expect(reasonOf(await devices.read("a1/d1"))).toBe("not_found");
  expect(await deviceIds()).toEqual(["d2"]);
  expect(reasonOf(await pendingEventsOf(records, "a1", "d1"))).toBe("not_found");
  expect(await pendingCount("d1")).toBe(0);

  // The other device and its pending event stay.
  expect(value(await devices.read("a1/d2")).deviceId).toBe("d2");
  expect(await pendingCount("d2")).toBe(1);
});

test("PSH-25: a device that registered again with another token stays", async () => {
  const device = clientDevice("a1", "d1", "https://push.test/e1");
  await save(device);
  await queueEvent("d1", 1);
  // The first answer is an error, and the device registers again with another token while the push notification waits.
  const service = testPushService([{ status: 503, retryAfter: null }, { status: 410, retryAfter: null }]);
  const registering = async (seconds: number): Promise<void> => {
    await sleep(seconds);
    if (sleeps.length === 1) await save(clientDevice("a1", "d1", "https://push.test/e2"));
  };

  const outcome = await sendWithRetries(service.sender, device, PAYLOAD, OPTIONS, createRetryPlan(), registering, stores);

  expect(outcome).toEqual(success({ result: "rejected", reason: "unregistered", status: 410, retryAfter: null }));
  expect(timesOf(service)).toEqual([0, 1]);
  // The device that registered again with another token stays, and its pending event stays.
  expect(value(await devices.read("a1/d1")).token).toBe(subscription("https://push.test/e2"));
  expect(await pendingCount("d1")).toBe(1);

  // A device that registered again with the token that the provider does not know any more is removed.
  const same = clientDevice("a1", "d1", "https://push.test/e2");
  await save(same);
  const again = testPushService([{ status: 404, retryAfter: null }]);
  const removed = await sendWithRetries(again.sender, same, PAYLOAD, OPTIONS, createRetryPlan(), sleep, stores);

  expect(removed).toEqual(success({ result: "rejected", reason: "unregistered", status: 404, retryAfter: null }));
  expect(reasonOf(await devices.read("a1/d1"))).toBe("not_found");
  expect(await pendingCount("d1")).toBe(0);

  // A device whose record is gone already has nothing to remove.
  const last = testPushService([{ status: 410, retryAfter: null }]);
  const nothing = await sendWithRetries(last.sender, same, PAYLOAD, OPTIONS, createRetryPlan(), sleep, stores);

  expect(nothing).toEqual(success({ result: "rejected", reason: "unregistered", status: 410, retryAfter: null }));
  expect(await deviceIds()).toEqual([]);
});

test("PSH-26: the reason rejected stops the retries", async () => {
  const device = clientDevice("a1", "d1");
  await save(device);
  await queueEvent("d1", 1);
  const service = testPushService([{ status: 403, retryAfter: null }]);
  const plan = createRetryPlan();

  const outcome = await sendWithRetries(service.sender, device, PAYLOAD, OPTIONS, plan, sleep, stores);

  expect(outcome).toEqual(success({ result: "rejected", reason: "rejected", status: 403, retryAfter: null }));
  expect(service.requests).toHaveLength(1);
  expect(sleeps).toEqual([]);
  expect(plan.attempt).toBe(0);

  // 60 seconds later the test push service has received no second request.
  now += 60;
  await tick();
  expect(service.requests).toHaveLength(1);

  // The device stays registered, and its pending event stays.
  expect(value(await devices.read("a1/d1")).deviceId).toBe("d1");
  expect(await pendingCount("d1")).toBe(1);

  // Every status that gives the reason `rejected` stops the retries.
  for (const status of [400, 401, 405, 413, 301]) {
    const other = testPushService([{ status, retryAfter: null }]);
    const stopped = await sendWithRetries(other.sender, device, PAYLOAD, OPTIONS, createRetryPlan(), sleep, stores);
    expect(stopped).toEqual(success({ result: "rejected", reason: "rejected", status, retryAfter: null }));
    expect(other.requests).toHaveLength(1);
  }
  expect(sleeps).toEqual([]);
});

test("PSH-27 PSH-28: the retries come after 1, 2, 4, 8 and 16 seconds", async () => {
  const device = clientDevice("a1", "d1");
  await save(device);
  const service = testPushService([{ status: 503, retryAfter: null }]);
  const plan = createRetryPlan();
  const attempts: number[] = [];
  const counting = async (seconds: number): Promise<void> => {
    attempts.push(plan.attempt);
    await sleep(seconds);
  };

  const outcome = await sendWithRetries(service.sender, device, PAYLOAD, OPTIONS, plan, counting, stores);

  // The first request, and one request after each of the five delays.
  expect(timesOf(service)).toEqual([0, 1, 3, 7, 15, 31]);
  expect(sleeps).toEqual([1, 2, 4, 8, 16]);
  expect(outcome).toEqual(success({ result: "rejected", reason: "error", status: 503, retryAfter: null }));

  // The plan keeps the number of the retry, and it has no sixth retry.
  expect(attempts).toEqual([1, 2, 3, 4, 5]);
  expect(plan.attempt).toBe(0);
  now += 60;
  await tick();
  expect(service.requests).toHaveLength(6);

  // A second push notification starts again at the first delay.
  const wrapper = withRetries(service.sender, sleep, stores);
  const secondFrom = service.requests.length;
  await wrapper.send(device, PAYLOAD, OPTIONS);
  expect(timesSince(service, secondFrom)).toEqual([0, 1, 3, 7, 15, 31]);
  const thirdFrom = service.requests.length;
  await wrapper.send(device, PAYLOAD, OPTIONS);
  expect(timesSince(service, thirdFrom)).toEqual([0, 1, 3, 7, 15, 31]);
  expect(service.requests).toHaveLength(18);
  expect(sleeps).toEqual([1, 2, 4, 8, 16, 1, 2, 4, 8, 16, 1, 2, 4, 8, 16]);

  // A request without an answer gives the result `unknown` and is retried, and the retries of one push
  // notification do not delay another one: both notifications wait at the same time, although they share one plan.
  const silent = testPushService([{ status: null, retryAfter: null }]);
  const one = runner();
  const two = runner();
  const first = sendWithRetries(silent.sender, device, PAYLOAD, OPTIONS, plan, waiting(one), stores);
  const second = sendWithRetries(silent.sender, clientDevice("a1", "d2"), PAYLOAD, OPTIONS, plan, waiting(two), stores);
  await tick();

  // Both notifications sent their first request and wait for their first retry: neither waits for the other.
  expect(silent.requests.map((request) => request.device.deviceId)).toEqual(["d1", "d2"]);
  expect(one.gates).toHaveLength(1);
  expect(two.gates).toHaveLength(1);
  while (one.gates.length + two.gates.length > 0) {
    // One wait of each notification ends at the same time.
    one.gates.shift()?.();
    two.gates.shift()?.();
    await tick();
  }

  const noAnswer = success({ result: "unknown", reason: null, status: null, retryAfter: null });
  expect(await first).toEqual(noAnswer);
  expect(await second).toEqual(noAnswer);
  expect(silent.requests).toHaveLength(12);
  // Each notification waited for the five delays of the plan, although both notifications share one plan.
  expect(one.asked).toEqual([1, 2, 4, 8, 16]);
  expect(two.asked).toEqual([1, 2, 4, 8, 16]);

  // A sender that throws gave no answer: the push notification is retried, and the next answer ends it.
  let thrown = 0;
  const throwing: PushSender = {
    async send(): Promise<Outcome<PushResult>> {
      thrown += 1;
      if (thrown === 1) throw new Error("The sender threw.");
      return success(classifyAnswer(201, null));
    },
  };
  const recovered = await sendWithRetries(throwing, device, PAYLOAD, OPTIONS, createRetryPlan(), sleep, stores);

  expect(recovered).toEqual(success({ result: "sent", reason: null, status: 201, retryAfter: null }));
  expect(thrown).toBe(2);
});

test("PSH-29: the reason rate_limited waits for the header", async () => {
  const device = clientDevice("a1", "d1");
  await save(device);
  const service = testPushService([
    { status: 429, retryAfter: 5 },
    { status: 201, retryAfter: null },
  ]);

  const outcome = await sendWithRetries(service.sender, device, PAYLOAD, OPTIONS, createRetryPlan(), sleep, stores);

  // The next request comes after the 5 seconds of the header, and not after the first delay of the plan.
  expect(timesOf(service)).toEqual([0, 5]);
  expect(sleeps).toEqual([5]);
  expect(outcome).toEqual(success({ result: "sent", reason: null, status: 201, retryAfter: null }));

  // A rate-limited answer without a header waits for the delays of the plan, and it stops after the fifth retry.
  sleeps = [];
  const always = testPushService([{ status: 429, retryAfter: null }]);
  const stopped = await sendWithRetries(always.sender, device, PAYLOAD, OPTIONS, createRetryPlan(), sleep, stores);

  expect(sleeps).toEqual([1, 2, 4, 8, 16]);
  expect(timesSince(always, 0)).toEqual([0, 1, 3, 7, 15, 31]);
  expect(stopped).toEqual(success({ result: "rejected", reason: "rate_limited", status: 429, retryAfter: null }));
});

test("MSG-30: no retry after the expiry of the message", async () => {
  const device = clientDevice("a1", "d1");
  await save(device);
  const service = testPushService([{ status: 503, retryAfter: null }]);
  const options: PushOptions = { ttlSeconds: 10, urgency: "high", topic: "alerts" };
  const plan = createRetryPlan();

  const outcome = await sendWithRetries(service.sender, device, PAYLOAD, options, plan, sleep, stores);

  // The next wait of 8 seconds would pass the expiry at 10 seconds: the function waits no longer and sends no request.
  expect(timesOf(service)).toEqual([0, 1, 3, 7]);
  expect(sleeps).toEqual([1, 2, 4]);
  expect(outcome).toEqual(success({ result: "rejected", reason: "error", status: 503, retryAfter: null }));
  expect(plan.attempt).toBe(0);

  // 60 seconds later the test push service has received no further request.
  now += 60;
  await tick();
  expect(service.requests).toHaveLength(4);

  // The first attempt is always sent: a message that expires at once gets one request and no wait.
  sleeps = [];
  const atOnce = testPushService([{ status: 503, retryAfter: null }]);
  const first = await sendWithRetries(atOnce.sender, device, PAYLOAD, { ...options, ttlSeconds: 0 }, createRetryPlan(), sleep, stores);

  expect(atOnce.requests).toHaveLength(1);
  expect(sleeps).toEqual([]);
  expect(first).toEqual(success({ result: "rejected", reason: "error", status: 503, retryAfter: null }));
});

test("a Retry-After beyond the expiry ends the retries", async () => {
  const device = clientDevice("a1", "d1");
  await save(device);
  const options: PushOptions = { ttlSeconds: 10, urgency: "high", topic: "alerts" };

  // A day, and a value above 2147483 seconds, for which a timer fires at once.
  for (const retryAfter of [86_400, 2_147_484]) {
    const service = testPushService([{ status: 429, retryAfter }]);
    let called = 0;
    const counting = async (seconds: number): Promise<void> => {
      called += 1;
      await sleep(seconds);
    };

    const outcome = await sendWithRetries(service.sender, device, PAYLOAD, options, createRetryPlan(), counting, stores);

    // The wait is not made, and the function gives the last answer.
    expect(called).toBe(0);
    expect(sleeps).toEqual([]);
    expect(service.requests).toHaveLength(1);
    expect(outcome).toEqual(success({ result: "rejected", reason: "rate_limited", status: 429, retryAfter }));
  }
});

test("each retry carries the seconds that are left", async () => {
  const device = clientDevice("a1", "d1");
  await save(device);
  const service = testPushService([{ status: 503, retryAfter: null }]);
  const options: PushOptions = { ttlSeconds: 10, urgency: "high", topic: "alerts" };

  const outcome = await sendWithRetries(service.sender, device, PAYLOAD, options, createRetryPlan(), sleep, stores);

  // The first request carries the 10 seconds of the caller, and each retry the 10 seconds less the waits so far.
  expect(service.requests.map((request) => request.options.ttlSeconds)).toEqual([10, 9, 7, 3]);
  // The other options are the options of the caller.
  for (const request of service.requests) {
    expect(request.options.urgency).toBe("high");
    expect(request.options.topic).toBe("alerts");
  }
  // The object of the caller is not changed.
  expect(options).toEqual({ ttlSeconds: 10, urgency: "high", topic: "alerts" });
  expect(outcome).toEqual(success({ result: "rejected", reason: "error", status: 503, retryAfter: null }));

  // A retry after a `Retry-After` of 2 seconds carries the seconds that are left as well.
  const limited = testPushService([
    { status: 429, retryAfter: 2 },
    { status: 201, retryAfter: null },
  ]);
  const sent = await sendWithRetries(limited.sender, device, PAYLOAD, options, createRetryPlan(), sleep, stores);

  expect(limited.requests.map((request) => request.options.ttlSeconds)).toEqual([10, 8]);
  expect(sent).toEqual(success({ result: "sent", reason: null, status: 201, retryAfter: null }));
});
