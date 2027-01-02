/**
 * The inbox of the client library, end to end over the real gateway of the
 * test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and two clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time, except for the ticks of the
 * timers of the runtime, which read that clock.
 *
 * The group of the tests is a conversation that the first client creates and
 * the second joins: the event 1 is the commit that adds the second client,
 * the event 2 is its welcome, and the event 3 is the first message.
 */

import { afterEach, expect, test } from "bun:test";
import { encodeContent } from "../src/client/content.ts";
import {
  entryOf,
  framesOf,
  isGroupKey,
  isMessageKey,
  startHarness,
  textsOf,
  textOf,
  value,
  waitFor,
  type Harness,
} from "./fixtures/client-messages.ts";

const running: Harness[] = [];

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.stop();
});

test("LIB-3: no receipt goes out before the state is stored", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const before = await entryOf(a2, group);
  const receipts = a2.connection.count("receipt");

  // The storage of the second client refuses the write of the entry of the event 3.
  a2.raw.failWrite(isGroupKey, "before");
  expect((await a1.outbox.send(group, h.text("first"))).ok).toBe(true);
  await waitFor(() => a2.raw.stops() === 1, "the refused write of the second client");

  expect(a2.connection.count("receipt")).toBe(receipts);
  expect(a2.events).toEqual([]);
  expect(await entryOf(a2, group)).toEqual(before);
  expect(a2.raw.keys().filter(isMessageKey)).toEqual([]);

  // The gateway sends the event again on the next session, and it arrives one time.
  a2.stop();
  a2.raw.heal();
  await a2.start();
  await waitFor(() => textsOf(a2.events).length === 1, "the message after the restart");
  expect(textsOf(a2.events)).toEqual(["first"]);
  await waitFor(() => a2.connection.count("receipt") >= 1, "the receipt after the restart");
  expect(a2.connection.count("receipt")).toBe(1);
  expect(framesOf(a2.connection, "receipt").map((frame) => frame.number)).toEqual([3]);
  expect(a2.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a1/m1`]);
  const after = await entryOf(a2, group);
  expect(after?.number).toBe(3);
  expect(after?.sequence).toBe(1);
  expect(after?.undelivered).toEqual([]);
});

test("LIB-15: a repeated event gives one message", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const receipts = a2.connection.count("receipt");

  // The receipt of the event 3 does not reach the gateway: it sends the event again on the next session.
  a2.connection.dropNext("receipt");
  expect((await a1.outbox.send(group, h.text("one time"))).ok).toBe(true);
  await waitFor(() => a2.connection.count("receipt") === receipts + 1, "the lost receipt of the second client");
  const firstRun = textsOf(a2.events);
  expect(firstRun).toEqual(["one time"]);

  // The second delivery of the event 3: its number is stored, so the inbox sends the receipt and nothing else.
  a2.stop();
  await a2.start();
  await waitFor(() => a2.connection.count("receipt") === 1, "the receipt of the second delivery");
  expect(framesOf(a2.connection, "receipt").map((frame) => frame.number)).toEqual([3]);
  expect([...firstRun, ...textsOf(a2.events)]).toEqual(["one time"]);
  expect((await entryOf(a2, group))?.number).toBe(3);
});

test("LIB-16: a message that does not decrypt does not stop the next one", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const receipts = a2.connection.count("receipt");

  // One byte of the first message changes on its way to the inbox of the second client.
  let changed = false;
  a2.connection.tamperEvent((frame) => {
    const message = textOf(frame, "message");
    if (changed || textOf(frame, "kind") !== "message" || message === null) return frame;
    changed = true;
    const at = Math.floor(message.length / 2);
    return { ...frame, message: message.slice(0, at) + (message.charAt(at) === "A" ? "B" : "A") + message.slice(at + 1) };
  });
  expect((await a1.outbox.send(group, h.text("changed"))).ok).toBe(true);
  await waitFor(() => a2.events.length === 1, "the report of the message that does not decrypt");
  expect((await a1.outbox.send(group, h.text("valid"))).ok).toBe(true);
  await waitFor(() => a2.events.length === 2, "the valid message");

  expect(a2.events.map((event) => event.kind)).toEqual(["undecryptable", "text"]);
  expect(textsOf(a2.events)).toEqual(["valid"]);
  expect(a2.events[0]?.messageId).toBeNull();
  expect(a2.events[0]?.sender).toBeNull();
  await waitFor(() => a2.connection.count("receipt") >= receipts + 2, "the receipts of the two messages");
  expect(a2.connection.count("receipt")).toBe(receipts + 2);
  const entry = await entryOf(a2, group);
  expect(entry?.number).toBe(4);
  expect(entry?.sequence).toBe(2);
  expect(a2.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a1/m2`]);
});

test("LIB-17: a gap is counted", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // The events 4 and 5, the messages with the sequence numbers 2 and 3, do not reach the inbox of the second client.
  a2.connection.keepEvent(4, 5);
  for (const text of ["one", "two", "three", "four"]) {
    expect((await a1.outbox.send(group, h.text(text))).ok).toBe(true);
  }
  await waitFor(() => a2.events.length === 2, "the messages with the sequence numbers 1 and 4");

  expect(a2.events.map((event) => event.missing)).toEqual([0, 2]);
  expect(textsOf(a2.events)).toEqual(["one", "four"]);
  const entry = await entryOf(a2, group);
  expect(entry?.sequence).toBe(4);
  expect(entry?.number).toBe(6);
  expect(value(await a2.inbox.state(group))?.epoch).toBe(1);

  // The member publishes on another topic of the group as well: the sequence numbers are those of each topic. The event 8,
  // the second message of the topic `alerts`, does not reach the inbox of the second client.
  await waitFor(async () => (await entryOf(a1, group))?.number === 6, "the events of the first client");
  const first = value(await a1.inbox.state(group));
  if (first === null) throw new Error("The first client holds no state of the group.");
  let state = first;
  const publish = async (topic: string, text: string): Promise<void> => {
    const encrypted = value(await a1.engine.encrypt(state, value(encodeContent(h.text(text)))));
    const sent = value(
      await a1.connection.send({
        type: "publish",
        request_id: crypto.randomUUID(),
        group_id: group,
        epoch: state.epoch,
        recipient: "a2",
        channel: "conversation",
        topic,
        message: encrypted.message,
        idempotency_key: crypto.randomUUID(),
      }),
    );
    expect(textOf(sent, "type")).toBe("published");
    state = encrypted.state;
  };
  a2.connection.keepEvent(8);
  await publish("alerts", "other one");
  await publish("alerts", "other two");
  await publish("alerts", "other three");
  await publish("chat", "five");
  await waitFor(() => a2.events.length === 5, "the messages of both topics");

  // The fifth message of the topic `chat` follows the fourth without a gap, and the third message of the topic `alerts` skips the second.
  expect(a2.events.map((event) => event.missing)).toEqual([0, 2, 0, 1, 0]);
  expect(textsOf(a2.events)).toEqual(["one", "four", "other one", "other three", "five"]);
  const after = await entryOf(a2, group);
  expect(after?.sequence).toBe(5);
  expect(after?.number).toBe(10);
});
