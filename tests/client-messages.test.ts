/**
 * The faults that the inbox and the outbox of the client library must not
 * have, end to end over the real gateway of the test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time.
 *
 * The tests stop a client at each step between two writes of the library:
 * the storage of a client fails before or after a write lands, or its session
 * loses a frame or an answer. The client starts again over the same storage,
 * as an application that was stopped and started again.
 */

import { afterEach, expect, test } from "bun:test";
import { openGroupBook, type GroupEntry } from "../src/client/groups.ts";
import { toBase64Url } from "../src/client/keys.ts";
import { failure, success, unknown } from "../src/result.ts";
import {
  deferred,
  entryOf,
  framesOf,
  generationOf,
  isGroupKey,
  isMessageKey,
  isOutgoingKey,
  numberOf,
  startHarness,
  textsOf,
  textOf,
  value,
  waitFor,
  within,
  type Client,
  type Harness,
} from "./fixtures/client-messages.ts";

const running: Harness[] = [];

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.stop();
});

/** A step of the processing of an event at which the second client stops. */
interface EventCut {
  name: string;
  arm(client: Client): void;
  /** The number of receipts that the second client sends before it stops. */
  receipts: number;
  /** The number of times that the application of the second client gets the message before the stop. */
  before: number;
  /** The number of times that it gets the message after the restart. */
  after: number;
}

/** Makes the nth write whose name matches fail before it lands or after it lands. */
function nthWrite(client: Client, match: (key: string) => boolean, nth: number, mode: "before" | "after"): void {
  let seen = 0;
  client.raw.failWrite((key) => match(key) && ++seen === nth, mode);
}

/** The steps of the processing of a message event: the entry, the message, the call of the application, the mark of the delivery and the receipt. */
const eventCuts: EventCut[] = [
  { name: "before the entry is written", arm: (client) => client.raw.failWrite(isGroupKey, "before"), receipts: 0, before: 0, after: 1 },
  { name: "after the entry is written", arm: (client) => client.raw.failWrite(isGroupKey, "after"), receipts: 0, before: 0, after: 1 },
  { name: "before the message is written", arm: (client) => client.raw.failWrite(isMessageKey, "before"), receipts: 0, before: 0, after: 1 },
  { name: "after the message is written", arm: (client) => client.raw.failWrite(isMessageKey, "after"), receipts: 0, before: 0, after: 1 },
  { name: "before the mark of the delivery", arm: (client) => nthWrite(client, isGroupKey, 2, "before"), receipts: 0, before: 1, after: 1 },
  { name: "after the mark of the delivery", arm: (client) => nthWrite(client, isGroupKey, 2, "after"), receipts: 0, before: 1, after: 0 },
  { name: "before the receipt leaves", arm: (client) => client.connection.dropNext("receipt"), receipts: 1, before: 1, after: 0 },
];

/** A step of the sending of a message at which the first client stops. */
interface SendCut {
  name: string;
  arm(client: Client): void;
  /** The number of `publish` frames that the first client sends before it stops. */
  frames: number;
  /** Whether the gateway accepted the message before the stop. */
  sent: boolean;
  /** The generation of the key that the first client holds in its stored state at the stop. */
  stored: number;
}

/** The steps of the sending of a message: the entry with the advanced state, the record of the outbox, the frame, the answer and the record of the acceptance. */
const sendCuts: SendCut[] = [
  { name: "before the entry is written", arm: (client) => client.raw.failWrite(isGroupKey, "before"), frames: 0, sent: false, stored: 0 },
  { name: "after the entry is written", arm: (client) => client.raw.failWrite(isGroupKey, "after"), frames: 0, sent: false, stored: 1 },
  { name: "before the record is written", arm: (client) => client.raw.failWrite(isOutgoingKey, "before"), frames: 0, sent: false, stored: 1 },
  { name: "after the record is written", arm: (client) => client.raw.failWrite(isOutgoingKey, "after"), frames: 0, sent: false, stored: 1 },
  { name: "before the frame leaves", arm: (client) => client.connection.dropNext("publish"), frames: 0, sent: false, stored: 1 },
  { name: "before the answer arrives", arm: (client) => client.connection.loseAnswer("publish", true), frames: 1, sent: true, stored: 1 },
  { name: "before the record of the acceptance", arm: (client) => nthWrite(client, isOutgoingKey, 2, "before"), frames: 1, sent: true, stored: 1 },
  { name: "after the record of the acceptance", arm: (client) => nthWrite(client, isOutgoingKey, 2, "after"), frames: 1, sent: true, stored: 1 },
];

test("LIB-3 LIB-15: a stop at each step of an event gives the message", async () => {
  for (const cut of eventCuts) {
    const h = await startHarness();
    running.push(h);
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const group = await h.conversation(a1, a2);
    const receipts = a2.connection.count("receipt");

    cut.arm(a2);
    expect((await a1.outbox.send(group, h.text("once"))).ok).toBe(true);
    await waitFor(
      () => (cut.receipts === 0 ? a2.raw.stops() === 1 : a2.connection.count("receipt") === receipts + 1),
      `the step "${cut.name}"`,
    );
    expect(a2.connection.count("receipt") - receipts).toBe(cut.receipts);
    const before = textsOf(a2.events);
    expect(before).toHaveLength(cut.before);

    // The gateway sends the event again, because the receipt of the first delivery did not arrive.
    a2.stop();
    a2.raw.heal();
    await a2.start();
    await waitFor(() => a2.connection.count("receipt") === 1, `the receipt after the step "${cut.name}"`);
    const after = textsOf(a2.events);
    // A stop between the call of the application and the mark of the delivery gives the message twice: the library cannot tell whether the application got it.
    expect([...before, ...after]).toEqual(Array(cut.before + cut.after).fill("once"));
    const entry = await entryOf(a2, group);
    expect(entry?.number).toBe(3);
    expect(entry?.sequence).toBe(1);
    expect(entry?.undelivered).toEqual([]);
    expect(a2.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a1/m1`]);

    // The next message arrives.
    expect((await a1.outbox.send(group, h.text("next"))).ok).toBe(true);
    await waitFor(() => textsOf(a2.events).includes("next"), `the next message after the step "${cut.name}"`);
    expect(a2.events.map((event) => event.kind)).toEqual(Array(textsOf(a2.events).length).fill("text"));

    await h.stop();
    running.pop();
  }
});

test("LIB-14: a stop at each step of a send gives one message", async () => {
  for (const cut of sendCuts) {
    const h = await startHarness();
    running.push(h);
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const group = await h.conversation(a1, a2);
    const content = h.text("once");
    const receipts = a1.connection.count("receipt");

    cut.arm(a1);
    const outcome = await within(
      a1.outbox.send(group, content),
      `the send of the step "${cut.name}"`,
    );
    expect(outcome.ok).toBe(false);
    expect(a1.connection.countSent("publish")).toBe(cut.frames);
    if (cut.sent) {
      // The gateway accepted the frame: the other client got the message, and the inbox of the sender processed its own event.
      await waitFor(() => textsOf(a2.events).length === 1, `the message of the step "${cut.name}"`);
      await waitFor(() => a1.connection.count("receipt") === receipts + 1, `the receipt of the own message of the step "${cut.name}"`);
    }
    const accepted = a1.accepted.length;
    const stopped = await entryOf(a1, group);
    if (stopped?.state === null || stopped === null) throw new Error("The first client holds no state of the group.");
    // The advanced state is stored before the frame leaves, and it stays stored when the application stops.
    expect(generationOf(stopped.state)).toBe(cut.stored);

    a1.stop();
    a1.raw.heal();
    await a1.start();
    if (cut.name === "before the entry is written") {
      // Nothing was stored: the application sends the message again.
      expect((await a1.outbox.send(group, content)).ok).toBe(true);
    }
    await waitFor(() => textsOf(a2.events).length === 1, `the message after the step "${cut.name}"`);
    expect(textsOf(a2.events)).toEqual(["once"]);

    // The next message uses another generation of the key, and no state encrypted two messages.
    expect((await a1.outbox.send(group, h.text("next"))).ok).toBe(true);
    await waitFor(() => textsOf(a2.events).length === 2, `the next message after the step "${cut.name}"`);
    expect(textsOf(a2.events)).toEqual(["once", "next"]);
    expect(a2.events.map((event) => event.kind)).toEqual(["text", "text"]);
    const entry = await entryOf(a1, group);
    if (entry?.state === null || entry === null) throw new Error("The first client holds no state of the group.");
    // Two messages were encrypted, and each one used another generation of the key.
    expect(generationOf(entry.state)).toBe(2);
    // The message was accepted one time, or one more time when the stop fell between the call of the handler and the record.
    expect(accepted + a1.accepted.length).toBeGreaterThanOrEqual(1);

    await h.stop();
    running.pop();
  }
});

test("LIB-3: the turn of a group is its own", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  const group = await h.conversation(a1, a2);
  value(await a1.book.pin("a3", a3.identity.identityKey, "invited"));
  const listed = await h.available(a1, "a3");
  const first = listed[0];
  if (first === undefined) throw new Error("The third client has no key package.");
  const taken = await h.call(a1, "POST", `/v1/accounts/a3/key-packages/${first.id}/take`, { device_id: a1.deviceId });
  expect(taken.status).toBe(200);
  const answer: unknown = await taken.json();
  if (typeof answer !== "object" || answer === null) throw new Error("The take route gave no key package.");
  const added = JSON.stringify({ ...answer, account: "a3" });

  // A change that checks a member runs in the turn of the group: `checkMember` takes the turn of the storage inside the change.
  const checked = await within(
    a1.groups.update(group, async (entry) => {
      const state = entry?.state ?? null;
      if (entry === null || state === null) return failure("group", "The group is not known.");
      const changed = await a1.engine.change(state, [added], [], true);
      if (!changed.ok) return changed;
      return success({ entry, result: changed.value.state.accounts });
    }),
    "the change that checks a member",
  );
  expect(checked).toEqual(success(["a1", "a2", "a3"]));

  // Two changes of one group run one after the other, and the turn of the storage stays free while a change waits.
  const gate = deferred();
  const one = a1.groups.update(group, async (entry) => {
    await gate.promise;
    const number = entry?.number ?? -1;
    return success({ entry: entry === null ? null : { ...entry, number: number + 1 }, result: number });
  });
  const two = a1.groups.update(group, async (entry) => {
    const number = entry?.number ?? -1;
    return success({ entry: entry === null ? null : { ...entry, number: number + 1 }, result: number });
  });
  expect((await within(a1.book.read("a2"), "the contact while the change waits")).ok).toBe(true);
  gate.resolve();
  expect(await within(Promise.all([one, two]), "the two changes of one group")).toEqual([success(1), success(2)]);
  expect((await entryOf(a1, group))?.number).toBe(3);

  // The changes of two groups run beside each other.
  const other = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const entry: GroupEntry = {
    kind: "device",
    accounts: ["a1"],
    state: value(await a1.engine.create(other)),
    number: 0,
    sequence: null,
    pending: null,
    outgoing: [],
    undelivered: [],
    timer: null,
    stalled: false,
  };
  value(await a1.groups.update(other, () => Promise.resolve(success({ entry, result: undefined }))));
  const hold = deferred();
  let waiting = true;
  let beside = false;
  const held = a1.groups.update(group, async (current) => {
    await hold.promise;
    waiting = false;
    return success({ entry: current, result: undefined });
  });
  const free = a1.groups.update(other, async (current) => {
    beside = waiting;
    return success({ entry: current, result: undefined });
  });
  await within(free, "the change of the other group");
  expect(beside).toBe(true);
  hold.resolve();
  await within(held, "the change of the first group");

  // Two books over one storage share the turn of a group.
  const second = openGroupBook(a1.store);
  const again = deferred();
  const three = a1.groups.update(group, async (current) => {
    await again.promise;
    const number = current?.number ?? -1;
    return success({ entry: current === null ? null : { ...current, number: number + 1 }, result: number });
  });
  const four = second.update(group, async (current) => {
    const number = current?.number ?? -1;
    return success({ entry: current === null ? null : { ...current, number: number + 1 }, result: number });
  });
  again.resolve();
  expect(await within(Promise.all([three, four]), "the changes of two books")).toEqual([success(3), success(4)]);
  expect((await entryOf(a1, group))?.number).toBe(5);
});

test("LIB-3: an answer that waits for the own event does not hold the turn of the group", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // The answer of the gateway to the message waits for the receipt of the own message.
  const receipts = a1.connection.count("receipt");
  const release = deferred();
  a1.connection.holdAnswer("publish", release.promise);
  const sending = a1.outbox.send(group, h.text("own"));
  await waitFor(() => a1.connection.count("receipt") === receipts + 1, "the receipt of the own message while its answer waits");
  release.resolve();
  expect(await within(sending, "the answer of the publish")).toEqual(success(`${group}/a1/m1`));

  // The answer of the gateway to the commit of another conversation waits for the receipt of the own commit.
  const b1 = await h.client("b1", "e1");
  const b2 = await h.client("b2", "e2");
  const second = await h.group(b1, b2);
  const before = b1.connection.count("receipt");
  const released = deferred();
  b1.connection.holdAnswer("commit", released.promise);
  const committing = b1.outbox.commit(second, ["b2"], []);
  await waitFor(() => b1.connection.count("receipt") === before + 1, "the receipt of the own commit while its answer waits");
  released.resolve();
  const committed = await within(committing, "the answer of the commit");
  expect(committed.ok && committed.value.epoch).toBe(1);
  await waitFor(async () => (await entryOf(b2, second))?.state !== null, "the welcome of the second client");
});

test("LIB-3: the own commit adopts the pending state after a restart", async () => {
  const h = await startHarness();
  running.push(h);
  // The first client runs without an inbox, so that it does not process the event of its own commit before the restart.
  const a1 = await h.client("a1", "d1", { inbox: false });
  const a2 = await h.client("a2", "d2");
  const group = await h.group(a1, a2);

  // The gateway accepts the commit and its answer is lost: the application stops between the acceptance and the answer.
  a1.connection.loseAnswer("commit", true);
  expect(await a1.outbox.commit(group, ["a2"], [])).toEqual(unknown("The answer is lost."));
  const stopped = await entryOf(a1, group);
  expect(stopped?.state?.epoch).toBe(0);
  expect(stopped?.pending?.state.epoch).toBe(1);

  // After the restart the gateway delivers the own commit: the inbox takes the state of the pending commit.
  a1.stop();
  await a1.start();
  await waitFor(async () => {
    const entry = await entryOf(a1, group);
    return entry?.state?.epoch === 1 && entry.pending === null && entry.number === 1;
  }, "the state of the own commit after the restart");
  // The outbox sent the frame of the pending commit again, and the gateway refused it with `conflict`.
  expect(a1.connection.count("commit")).toBe(1);
  expect(a1.connection.count("receipt")).toBe(1);
  // The second client gets its welcome on its next session.
  a2.stop();
  await a2.start();
  await waitFor(async () => (await entryOf(a2, group))?.state !== null, "the welcome of the second client");

  // The group works: the next message of the second client arrives.
  expect((await a2.outbox.send(group, h.text("from a2"))).ok).toBe(true);
  await waitFor(() => textsOf(a1.events).includes("from a2"), "the message of the second client");
  expect(textsOf(a1.events)).toEqual(["from a2"]);
});

test("LIB-14: the same bytes go first and a conflict encrypts again", async () => {
  const h = await startHarness();
  running.push(h);

  // The answer of the gateway to a message is lost, and the other client moves the epoch of the group on.
  // The first client keeps the event of its own message from its inbox, so that the message stays in its outbox until the retry.
  const a1 = await h.client("a1", "d1", { keepEvent: [3] });
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  a1.connection.loseAnswer("publish", true);
  expect(await a1.outbox.send(group, h.text("once"))).toEqual(unknown("The answer is lost."));
  const lost = framesOf(a1.connection, "publish")[0];
  expect((await a2.outbox.commit(group, [], [])).ok).toBe(true);
  await waitFor(async () => (await entryOf(a2, group))?.state?.epoch === 2, "the epoch 2 of the second client");

  // After the next connection the outbox sends the same bytes with the same key, although the group is at the epoch 2.
  a1.stop();
  await a1.start({ keepEvent: [3] });
  await waitFor(() => a1.connection.count("publish") === 1, "the second frame of the first client");
  const again = framesOf(a1.connection, "publish")[0];
  expect(again?.message).toBe(lost?.message);
  expect(again?.idempotency_key).toBe(lost?.idempotency_key);
  expect(again?.epoch).toBe(1);
  // The gateway answers with the first message, and the outbox does not encrypt again.
  const published = a1.connection.answers.filter((answer) => textOf(answer, "type") === "published");
  expect(published).toHaveLength(1);
  expect(numberOf(published[0] ?? {}, "sequence")).toBe(1);
  expect(a1.accepted).toHaveLength(1);
  expect((await entryOf(a1, group))?.outgoing[0]?.epoch).toBe(1);
  await waitFor(() => textsOf(a2.events).length === 1, "the message of the second client");
  expect(textsOf(a2.events)).toEqual(["once"]);

  // The frame of a message never reaches the gateway, and the other client moves the epoch of the group on.
  const b1 = await h.client("b1", "e1");
  const b2 = await h.client("b2", "e2");
  const other = await h.conversation(b1, b2);
  b1.connection.dropNext("publish");
  expect(await b1.outbox.send(other, h.text("once"))).toEqual(unknown("The frame is lost."));
  const dropped = framesOf(b1.connection, "publish")[0];
  expect((await b2.outbox.commit(other, [], [])).ok).toBe(true);
  await waitFor(async () => (await entryOf(b1, other))?.state?.epoch === 2, "the commit of the second client in the inbox of the first");

  // After the next connection the same bytes get the code `conflict`: the outbox encrypts again on the epoch 2 with the same key.
  b1.stop();
  await b1.start();
  await waitFor(() => textsOf(b2.events).length === 1, "the message of the second client after the conflict");
  const frames = framesOf(b1.connection, "publish");
  expect(frames).toHaveLength(2);
  expect(frames[0]?.message).toBe(dropped?.message);
  expect(frames[0]?.idempotency_key).toBe(dropped?.idempotency_key);
  expect(frames[0]?.epoch).toBe(1);
  expect(frames[1]?.idempotency_key).toBe(dropped?.idempotency_key);
  expect(frames[1]?.epoch).toBe(2);
  expect(frames[1]?.message).not.toBe(dropped?.message);
  expect(b1.accepted).toHaveLength(1);
  expect(textsOf(b2.events)).toEqual(["once"]);
});

test("LIB-15: the sender comes from the group engine", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const content = h.text("from a1");

  // The frame of the message names the device of the receiver and another identifier of the message.
  let changed = false;
  a2.connection.tamperEvent((frame) => {
    if (changed || textOf(frame, "kind") !== "message") return frame;
    changed = true;
    return { ...frame, sender: "d2", message_id: "00000000-0000-7000-8000-000000000000" };
  });
  expect((await a1.outbox.send(group, content)).ok).toBe(true);
  await waitFor(() => a2.events.length === 1, "the message of the second client");
  expect(a2.events[0]).toEqual({
    kind: "text",
    groupId: group,
    messageId: `${group}/a1/${content.id}`,
    sender: "a1",
    content,
    missing: 0,
  });
  expect(a2.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a1/${content.id}`]);

  // The frame of the answer names the device of the receiver, which is the sender of the first message.
  let named = false;
  a1.connection.tamperEvent((frame) => {
    if (named || textOf(frame, "kind") !== "message") return frame;
    named = true;
    return { ...frame, sender: "d1", message_id: "00000000-0000-7000-8000-000000000001" };
  });
  expect((await a2.outbox.send(group, h.text("from a2"))).ok).toBe(true);
  await waitFor(() => textsOf(a1.events).includes("from a2"), "the answer of the first client");
  const answer = a1.events.find((event) => event.sender === "a2");
  expect(answer?.messageId).toBe(`${group}/a2/m2`);
  expect(a1.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a1/m1`, `message/${group}/a2/m2`]);

  // No line of a log holds the text of a message or a connection token.
  const token = value(await a1.tokens.current()).token;
  const logs = h.logs().join("\n");
  expect(logs).not.toContain("from a1");
  expect(logs).not.toContain("from a2");
  expect(logs).not.toContain(token);
});

/** A frame of a group that no client holds, which the inbox processes after the events that it got before it. */
function probe(): object {
  return {
    type: "event",
    group_id: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    number: 1,
    kind: "message",
    epoch: 0,
    sender: "d1",
    message: "AAAA",
    sequence: 1,
  };
}

/** The number of receipts that a client sent for a group. */
function receiptsOf(client: Client, groupId: string): number {
  return framesOf(client.connection, "receipt").filter((frame) => textOf(frame, "group_id") === groupId).length;
}

/** The number of `event` frames of a number that a client received. */
function receivedOf(client: Client, number: number): number {
  return client.connection.received.filter((frame) => numberOf(frame, "number") === number).length;
}

test("LIB-3: an event without a receipt holds back the later events of its group", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const receipts = receiptsOf(a2, group);

  // The write of the entry of the event 3 fails: the event ends without a receipt before its number was stored.
  a2.raw.failWrite(isGroupKey, "before");
  expect((await a1.outbox.send(group, h.text("first"))).ok).toBe(true);
  await waitFor(() => a2.raw.stops() === 1, "the refused write of the second client");
  // The storage fails again at the next attempt, which the event 4 starts: the event 3 stays held back.
  a2.raw.failWrite(isGroupKey, "before");

  // The event 4 arrives: it is not processed and gets no receipt.
  expect((await a1.outbox.send(group, h.text("second"))).ok).toBe(true);
  await waitFor(() => receivedOf(a2, 4) === 1, "the event 4 at the second client");
  await a2.inbox.handle(probe());
  expect(receiptsOf(a2, group)).toBe(receipts);
  expect(a2.events).toEqual([]);
  expect((await entryOf(a2, group))?.number).toBe(2);

  // After the restart the event 3 comes again: it is processed, and then the event 4.
  a2.stop();
  a2.raw.heal();
  await a2.start();
  await waitFor(() => textsOf(a2.events).length === 2, "the two messages after the restart");
  expect(textsOf(a2.events)).toEqual(["first", "second"]);
  expect((await entryOf(a2, group))?.number).toBe(4);
});

test("LIB-3: a welcome whose prepare fails holds back the later events of its group", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.group(a1, a2);
  let ready = false;
  a2.inbox.onJoin({
    prepare: () => Promise.resolve(ready ? success(undefined) : failure("refused", "The application is not ready.")),
    admit: () => Promise.resolve(true),
  });

  // The welcome gets no receipt: its prepare gives no success.
  expect((await a1.outbox.commit(group, ["a2"], [])).ok).toBe(true);
  await waitFor(() => receivedOf(a2, 2) === 1, "the welcome at the second client");
  await a2.inbox.handle(probe());
  expect(receiptsOf(a2, group)).toBe(0);

  // A later message of the group is not processed and gets no receipt.
  expect((await a1.outbox.send(group, h.text("later"))).ok).toBe(true);
  await waitFor(() => receivedOf(a2, 3) === 1, "the message at the second client");
  await a2.inbox.handle(probe());
  expect(receiptsOf(a2, group)).toBe(0);
  expect(a2.events).toEqual([]);
  expect(await entryOf(a2, group)).toBeNull();

  // After the restart the welcome comes again: it is joined, and then the message is processed.
  ready = true;
  a2.stop();
  await a2.start();
  await waitFor(() => textsOf(a2.events).includes("later"), "the message after the restart");
  await waitFor(() => receiptsOf(a2, group) >= 2, "the receipts after the restart");
  expect(receiptsOf(a2, group)).toBe(2);
});

test("LIB-16: a refused welcome, an unknown group and a malformed frame get a receipt", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.group(a1, a2);
  const stranger = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const other = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

  // An event of a group without an entry gets a receipt and is dropped.
  expect(await a2.inbox.handle({ ...probe(), group_id: stranger })).toEqual(success(undefined));
  expect(receiptsOf(a2, stranger)).toBe(1);
  expect(await entryOf(a2, stranger)).toBeNull();
  expect(a2.events).toEqual([]);

  // A frame that is malformed but names a valid group_id and number gets a receipt and is dropped.
  expect(await a2.inbox.handle({ type: "event", group_id: group, number: 7, kind: "message", epoch: 1, sender: "d1" })).toEqual(success(undefined));
  expect(receiptsOf(a2, group)).toBe(1);
  expect(await entryOf(a2, group)).toBeNull();
  expect(a2.events).toEqual([]);

  // A welcome of another group, whose identifier differs from the one of the event, gets a receipt and is dropped.
  const listed = (await h.available(a1, "a2"))[0];
  if (listed === undefined) throw new Error("The second client has no key package.");
  const taken = await h.call(a1, "POST", `/v1/accounts/a2/key-packages/${listed.id}/take`, { device_id: a1.deviceId });
  expect(taken.status).toBe(200);
  const answer: unknown = await taken.json();
  if (typeof answer !== "object" || answer === null) throw new Error("The take route gave no key package.");
  const made = value(await a1.engine.change(value(await a1.engine.create(other)), [JSON.stringify({ ...answer, account: "a2" })], [], true));
  expect(await a2.inbox.handle({ type: "event", group_id: group, number: 1, kind: "welcome", epoch: 1, sender: "d1", payload: made.welcome })).toEqual(
    success(undefined),
  );
  expect(receiptsOf(a2, group)).toBe(2);
  expect(await entryOf(a2, group)).toBeNull();

  // A welcome that join refuses gets commit_invalid and then the receipt, and nothing is stored.
  for (const key of a2.raw.keys().filter((name) => name.startsWith("mls/key-package/"))) await a2.raw.remove(key);
  const invalid = a2.connection.count("commit_invalid");
  expect((await a1.outbox.commit(group, ["a2"], [])).ok).toBe(true);
  await waitFor(() => receiptsOf(a2, group) === 3, "the receipt of the refused welcome");
  expect(a2.connection.count("commit_invalid")).toBe(invalid + 1);
  expect(await entryOf(a2, group)).toBeNull();
  expect(a2.events).toEqual([]);
});

test("LIB-3: the state of a commit is taken at its own event", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // The message of the second client is on its way to the inbox of the first client.
  const gate = deferred();
  a1.connection.holdEvent(3, gate.promise);
  expect((await a2.outbox.send(group, h.text("old epoch"))).ok).toBe(true);
  await waitFor(() => receivedOf(a1, 3) === 1, "the message at the first client");

  // The first client commits: the answer of the gateway comes before the inbox processes the message.
  const committing = a1.outbox.commit(group, [], []);
  await waitFor(() => a1.connection.count("commit") === 2, "the commit of the first client");
  await waitFor(
    () => a1.connection.answers.some((answer) => textOf(answer, "type") === "commit_result" && textOf(answer, "code") === null),
    "the answer of the gateway to the commit",
  );
  // This change of the group runs after everything that the outbox did with the answer of the gateway.
  await a1.groups.update(group, (entry) => Promise.resolve(success({ entry, result: undefined })));
  expect((await entryOf(a1, group))?.state?.epoch).toBe(1);

  // The inbox processes the message of the old epoch, and then the own commit takes the state of the pending commit.
  gate.resolve();
  const committed = await within(committing, "the commit of the first client");
  expect(committed.ok && committed.value.epoch).toBe(2);
  await waitFor(() => textsOf(a1.events).length === 1, "the message of the old epoch");
  expect(a1.events.map((event) => event.kind)).toEqual(["text"]);
  expect(textsOf(a1.events)).toEqual(["old epoch"]);
});

test("LIB-18: a refused commit is reported before its number is stored", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const before = await entryOf(a2, group);
  // The first client runs without an inbox from here on: it sends a frame that no outbox made.
  a1.stop();
  await a1.start({ inbox: false });

  // A commit of another group, which the gateway forwards without reading it.
  const foreign = value(await a1.engine.change(value(await a1.engine.create(toBase64Url(crypto.getRandomValues(new Uint8Array(32))))), [], [], true));
  // The storage of the second client refuses the next write of the entry of the group.
  a2.raw.failWrite(isGroupKey, "before");
  const answer = await a1.connection.send({ type: "commit", group_id: group, epoch: 1, sender: "d1", proposals: [], payload: foreign.commit });
  expect(textOf(answer.ok ? answer.value : {}, "type")).toBe("commit_result");
  await waitFor(() => receivedOf(a2, 3) === 1, "the commit at the second client");

  // The second client reports the commit before it stores anything, and the refused write is the one that follows the report.
  await waitFor(() => a2.connection.count("commit_invalid") === 1, "the report of the second client");
  expect(receiptsOf(a2, group)).toBe(1);
  expect(await entryOf(a2, group)).toEqual(before);

  // After the restart the commit comes again: it is reported, its number and the mark are stored, and the receipt leaves.
  a2.stop();
  a2.raw.heal();
  await a2.start();
  await waitFor(() => receiptsOf(a2, group) === 1, "the receipt after the restart");
  const entry = await entryOf(a2, group);
  expect(entry?.number).toBe(3);
  expect(entry?.stalled).toBe(true);
  expect(entry?.state?.epoch).toBe(1);
});

test("LIB-18: an applied commit clears the mark of a stalled group", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  value(
    await a2.groups.update(group, (entry) =>
      Promise.resolve(success({ entry: entry === null ? null : { ...entry, stalled: true }, result: undefined })),
    ),
  );
  expect((await entryOf(a2, group))?.stalled).toBe(true);

  // The commit of the first client is applied in the inbox of the second client.
  expect((await a1.outbox.commit(group, [], [])).ok).toBe(true);
  await waitFor(async () => (await entryOf(a2, group))?.state?.epoch === 2, "the commit in the inbox of the second client");
  expect((await entryOf(a2, group))?.stalled).toBe(false);
  expect((await entryOf(a2, group))?.number).toBe(3);
});

test("LIB-3: undelivered events go out when the connection opens", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // The message itself is not written: the event is stored in the undelivered events of the group.
  a2.raw.failWrite(isMessageKey, "before");
  expect((await a1.outbox.send(group, h.text("once"))).ok).toBe(true);
  await waitFor(() => a2.raw.stops() === 1, "the refused write of the message");
  expect(textsOf(a2.events)).toEqual([]);
  expect((await entryOf(a2, group))?.undelivered).toHaveLength(1);

  // After the restart the gateway sends the event again, and the test keeps it from the inbox.
  a2.stop();
  a2.raw.heal();
  await a2.start({ keepEvent: [3] });
  expect(textsOf(a2.events)).toEqual(["once"]);
  expect((await entryOf(a2, group))?.undelivered).toEqual([]);
  // The event that the test kept from the inbox gets no receipt.
  expect(receiptsOf(a2, group)).toBe(0);
});

test("LIB-16: a commit in an event of the kind message is not applied", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const sender = await entryOf(a1, group);
  if (sender?.state === null || sender === null) throw new Error("The first client has no state of the group.");
  const made = value(await a1.engine.change(sender.state, [], [], true));

  // The commit of the first client arrives in an event of the kind `message`.
  expect(
    await a2.inbox.handle({ type: "event", group_id: group, number: 3, kind: "message", epoch: 2, sender: "d1", message: made.commit, sequence: 1 }),
  ).toEqual(success(undefined));
  expect(a2.events.map((event) => event.kind)).toEqual(["undecryptable"]);
  expect(receiptsOf(a2, group)).toBe(2);
  const entry = await entryOf(a2, group);
  expect(entry?.state?.epoch).toBe(1);
  expect(entry?.number).toBe(3);
});

test("LIB-18: the accounts of an entry stay the accounts of its group", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // The first client removes the device of the second client.
  const removed = await a1.outbox.commit(group, [], ["d2"]);
  expect(removed.ok).toBe(true);
  const entry = await entryOf(a1, group);
  expect(entry?.accounts).toEqual(["a1", "a2"]);
  expect(entry?.state?.leaves).toEqual(["d1"]);

  // The recipient has no leaf in the state: nobody could read the message.
  const outcome = await a1.outbox.send(group, h.text("nobody"));
  expect(outcome.ok).toBe(false);
  expect(!outcome.ok && outcome.kind === "failure" && outcome.reason).toBe("group");
  expect(a1.connection.countSent("publish")).toBe(0);
  expect((await entryOf(a1, group))?.outgoing).toEqual([]);
});

test("LIB-3: a welcome for a group that the device holds does not replace the entry", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const before = await entryOf(a2, group);
  const receipts = receiptsOf(a2, group);

  // A second welcome for the same group, which another state of the first client made with another key package of the second client.
  const listed = (await h.available(a1, "a2"))[0];
  if (listed === undefined) throw new Error("The second client has no key package.");
  const taken = await h.call(a1, "POST", `/v1/accounts/a2/key-packages/${listed.id}/take`, { device_id: a1.deviceId });
  expect(taken.status).toBe(200);
  const answer: unknown = await taken.json();
  if (typeof answer !== "object" || answer === null) throw new Error("The take route gave no key package.");
  const made = value(await a1.engine.change(value(await a1.engine.create(group)), [JSON.stringify({ ...answer, account: "a2" })], [], true));

  // The entry of the second client stays as it is, and the event gets its receipt.
  expect(await a2.inbox.handle({ type: "event", group_id: group, number: 9, kind: "welcome", epoch: 2, sender: "d1", payload: made.welcome })).toEqual(
    success(undefined),
  );
  expect(await entryOf(a2, group)).toEqual(before);
  expect(receiptsOf(a2, group)).toBe(receipts + 1);
  expect(a2.events).toEqual([]);
});
