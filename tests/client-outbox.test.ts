/**
 * The outbox of the client library, end to end over the real gateway of the
 * test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and two clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time: the test that needs the timer of
 * the outbox moves the clock and waits for the tick of that timer.
 *
 * The group of the tests is a conversation that the first client creates and
 * the second joins: the event 1 is the commit that adds the second client,
 * the event 2 is its welcome, and the event 3 is the first message.
 */

import { afterEach, expect, test } from "bun:test";
import { openOutbox } from "../src/client/outbox.ts";
import { failure, success, unknown } from "../src/result.ts";
import {
  entryOf,
  framesOf,
  generationOf,
  isGroupKey,
  localClient,
  localGroup,
  ORIGIN,
  otherIdentityKey,
  startHarness,
  stubConnection,
  stubTokens,
  textsOf,
  textOf,
  tick,
  value,
  waitFor,
  within,
  type Harness,
} from "./fixtures/client-messages.ts";

const running: Harness[] = [];

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.stop();
});

test("LIB-12 LIB-13: the frame has the topic chat and no display text", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  expect((await a1.outbox.send(group, h.text("hello"))).ok).toBe(true);
  const frames = framesOf(a1.connection, "publish");
  expect(frames).toHaveLength(1);
  expect(frames[0]?.topic).toBe("chat");
  expect(Object.hasOwn(frames[0] ?? {}, "display_text")).toBe(false);
  expect(frames[0]?.channel).toBe("conversation");
  expect(frames[0]?.recipient).toBe("a2");
  expect(frames[0]?.group_id).toBe(group);
  expect(frames[0]?.epoch).toBe(1);
});

test("LIB-14: no state encrypts two messages", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const before = await entryOf(a1, group);

  // The storage of the first client stops right after the write of the advanced state: the frame of the first message never leaves.
  a1.raw.failWrite(isGroupKey, "after");
  const first = await a1.outbox.send(group, h.text("first"));
  expect(first).toEqual({ kind: "unknown", ok: false, cause: "The storage did not complete the operation." });
  expect(a1.connection.count("publish")).toBe(0);
  const stopped = await entryOf(a1, group);
  if (before?.state === null || before === null || stopped?.state === null || stopped === null) {
    throw new Error("The first client holds no state of the group.");
  }
  expect(generationOf(stopped.state)).toBe(generationOf(before.state) + 1);
  expect(stopped.outgoing).toHaveLength(1);

  // After the restart the outbox sends the bytes that are stored, and the next message uses another generation of the key.
  a1.stop();
  a1.raw.heal();
  await a1.start();
  expect((await a1.outbox.send(group, h.text("second"))).ok).toBe(true);
  await waitFor(() => textsOf(a2.events).length === 2, "the two messages of the second client");
  expect(textsOf(a2.events)).toEqual(["first", "second"]);
  expect(a2.events.map((event) => event.kind)).toEqual(["text", "text"]);
  const frames = framesOf(a1.connection, "publish");
  expect(frames).toHaveLength(2);
  expect(frames[0]?.message).not.toBe(frames[1]?.message);
  expect(frames[0]?.epoch).toBe(1);
  expect(frames[1]?.epoch).toBe(1);

  // The second message used the generation that follows the generation of the first one.
  const sender = await entryOf(a1, group);
  if (sender?.state === null || sender === null) throw new Error("The first client holds no state of the group.");
  expect(generationOf(sender.state)).toBe(generationOf(before.state) + 2);

  // A control: two messages that one state encrypts use one generation of the key two times.
  const one = value(await a1.engine.encrypt(sender.state, "one"));
  const two = value(await a1.engine.encrypt(sender.state, "two"));
  expect(generationOf(one.state)).toBe(generationOf(sender.state) + 1);
  expect(generationOf(two.state)).toBe(generationOf(one.state));
});

test("LIB-14: a retry uses the same idempotency key", async () => {
  const h = await startHarness();
  running.push(h);
  // The first client keeps the event of its own message from its inbox, so that the message stays in its outbox until the retry.
  const a1 = await h.client("a1", "d1", { keepEvent: [3] });
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const content = h.text("one message");

  // The frame of the first attempt reaches the gateway, and its answer is lost.
  a1.connection.loseAnswer("publish", true);
  const first = await a1.outbox.send(group, content);
  expect(first).toEqual({ kind: "unknown", ok: false, cause: "The answer is lost." });
  const lost = framesOf(a1.connection, "publish");
  expect(lost).toHaveLength(1);
  await waitFor(() => textsOf(a2.events).length === 1, "the message of the first attempt");

  // After the next connection the outbox sends the same bytes with the same key again.
  a1.stop();
  await a1.start({ keepEvent: [3] });
  await waitFor(() => textsOf(a2.events).length === 1, "the message of the second client");
  const again = framesOf(a1.connection, "publish");
  expect(again).toHaveLength(1);
  expect(again[0]?.idempotency_key).toBe(lost[0]?.idempotency_key);
  expect(again[0]?.message).toBe(lost[0]?.message);
  expect(again[0]?.epoch).toBe(lost[0]?.epoch);

  expect(textsOf(a2.events)).toEqual(["one message"]);
  expect(a2.events[0]?.messageId).toBe(`${group}/a1/${content.id}`);
  expect(a1.accepted).toEqual([{ messageId: `${group}/a1/${content.id}`, at: h.clock.now() }]);
});

test("LIB-18: two commits at one epoch both succeed", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // Both clients make a commit at the epoch 1. The gateway accepts one of them, and the other waits for it and tries again.
  const [first, second] = await Promise.all([a1.outbox.commit(group, [], []), a2.outbox.commit(group, [], [])]);
  expect(first.ok).toBe(true);
  expect(second.ok).toBe(true);
  // The client whose commit the gateway accepted first holds the state of the epoch 2, and the other one the state of the epoch 3.
  expect(first.ok && second.ok && [first.value.epoch, second.value.epoch].sort()).toEqual([2, 3]);
  await waitFor(async () => {
    const one = await entryOf(a1, group);
    const two = await entryOf(a2, group);
    return one?.state?.epoch === 3 && one.number >= 4 && two?.state?.epoch === 3 && two.number >= 4;
  }, "the states of both clients at the epoch 3");
  const entry = await entryOf(a1, group);
  expect(entry?.state?.epoch).toBe(3);
  expect(entry?.pending).toBeNull();
  // The client whose commit the gateway refused sent its second commit at the epoch 2, and the other one sent none at that epoch.
  const loser = first.ok && first.value.epoch === 3 ? a1 : a2;
  const winner = loser === a1 ? a2 : a1;
  expect(framesOf(loser.connection, "commit").filter((frame) => frame.epoch === 2)).toHaveLength(1);
  expect(framesOf(winner.connection, "commit").filter((frame) => frame.epoch === 2)).toHaveLength(0);

  // A text goes through in each direction afterwards.
  expect((await a1.outbox.send(group, h.text("from a1"))).ok).toBe(true);
  await waitFor(() => textsOf(a2.events).includes("from a1"), "the text of the first client");
  expect((await a2.outbox.send(group, h.text("from a2"))).ok).toBe(true);
  await waitFor(() => textsOf(a1.events).includes("from a2"), "the text of the second client");
  // The gateway delivers a message to its sender as well.
  expect(textsOf(a2.events)).toEqual(["from a1", "from a2"]);
  expect(textsOf(a1.events)).toEqual(["from a1", "from a2"]);
});

test("LIB-18: the attempts end", async () => {
  const h = await startHarness();
  running.push(h);

  // A client whose session refuses every commit with the code `conflict`.
  const client = await localClient("a1", "d1");
  const { identity, book, engine, groups, store } = client;
  const group = await localGroup(client, "conversation", ["a1", "a2"]);
  const connection = stubConnection((frame) =>
    textOf(frame, "type") === "commit"
      ? success({ type: "commit_result", group_id: group, epoch: 0, code: "conflict" })
      : failure("unexpected", "The stub session answers no such frame."),
  );
  const outbox = openOutbox(connection, stubTokens(h.clock), identity, engine, groups, book, store, h.clock);

  // The outbox waits 30 seconds of its clock for the newer commit after each `conflict`: the test moves the clock until the next attempt leaves.
  const pending = outbox.commit(group, [], []);
  await waitFor(() => connection.count("commit") === 1, "the first commit");
  for (let attempt = 2; attempt <= 6; attempt += 1) {
    await waitFor(async () => {
      h.clock.advance(30);
      await tick();
      return connection.count("commit") >= attempt;
    }, `the commit ${attempt}`);
  }
  expect(await within(pending, "the end of the attempts")).toEqual({
    kind: "failure",
    ok: false,
    reason: "conflict",
    message: "The group changes too often.",
  });
  expect(connection.count("commit")).toBe(6);
  expect(value(await groups.read(group))?.pending).toBeNull();
});

test("IDN-35: no message goes to a changed contact", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // The second account presents another identity key than the pinned key of the first client.
  const presented = await otherIdentityKey();
  expect((await a1.book.present("a2", presented)).ok).toBe(true);
  const frames = a1.connection.frames.length;
  const outcome = await a1.outbox.send(group, h.text("secret"));
  expect(outcome).toEqual({ kind: "failure", ok: false, reason: "changed_key", message: "The identity key of the contact changed." });
  expect(a1.connection.frames.length - frames).toBe(0);
  expect(JSON.stringify(outcome)).not.toContain(presented);
  expect((await entryOf(a1, group))?.outgoing).toEqual([]);
});

test("LIB-9: the key packages are filled again", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const path = "/v1/services/client/key-packages";
  expect(h.requests("POST", path)).toBe(10);
  expect(await h.available(a1, "a1")).toHaveLength(5);

  // The second client takes three of the five key packages of the first.
  for (const item of (await h.available(a2, "a1")).slice(0, 3)) {
    const response = await h.call(a2, "POST", `/v1/accounts/a1/key-packages/${item.id}/take`, { device_id: a2.deviceId });
    expect(response.status).toBe(200);
  }
  expect(await h.available(a1, "a1")).toHaveLength(2);

  // After the next connection the outbox publishes three key packages.
  const published = h.requests("POST", path);
  a1.stop();
  await a1.start();
  expect(h.requests("POST", path) - published).toBe(3);
  expect(await h.available(a1, "a1")).toHaveLength(5);
});

test("M5-S2-T09: close ends the request of a key package and settles the commit", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.group(a1, a2);

  // The directory of the key packages of the second account does not answer.
  const real = globalThis.fetch;
  const path = `${ORIGIN}/v1/accounts/a2/key-packages`;
  let reached = false;
  let ended = false;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== path) return real(input, init);
    reached = true;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        ended = true;
        reject(new Error("The request of the test is ended."));
      });
    });
  }) as typeof fetch;
  try {
    const adding = a1.outbox.commit(group, ["a2"], []);
    await waitFor(() => reached, "the directory of the key packages of the second account");

    // The outbox is closed while the request is under way: the request is ended and the commit settles at once.
    a1.outbox.close();
    expect(await within(adding, "the commit")).toEqual(unknown("The outbox is closed."));
    expect(ended).toBe(true);

    // No commit was planned, and a later call sends no request and no frame.
    expect((await entryOf(a1, group))?.pending).toBeNull();
    const requests = h.requests("GET", "/v1/accounts/a2/key-packages");
    const frames = a1.connection.frames.length;
    expect(await a1.outbox.commit(group, ["a2"], [])).toEqual(unknown("The outbox is closed."));
    expect(await a1.outbox.probe(group)).toEqual(unknown("The outbox is closed."));
    await a1.outbox.resume();
    expect(h.requests("GET", "/v1/accounts/a2/key-packages")).toBe(requests);
    expect(a1.connection.frames.length).toBe(frames);
  } finally {
    globalThis.fetch = real;
  }
});
