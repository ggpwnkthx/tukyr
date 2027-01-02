/**
 * The inbox of the client library, end to end over the real gateway of the
 * test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and two clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time, except for the ticks of the
 * timers of the runtime, which read that clock. The last test builds its
 * parts without a gateway.
 *
 * The group of the tests is a conversation that the first client creates and
 * the second joins: the event 1 is the commit that adds the second client,
 * the event 2 is its welcome, and the event 3 is the first message.
 */

import { afterEach, expect, test } from "bun:test";
import { openContactBook } from "../src/client/contacts.ts";
import { openGroupBook, type GroupBook, type GroupEntry } from "../src/client/groups.ts";
import { loadIdentity } from "../src/client/identity.ts";
import { openInbox, type ClientEvent } from "../src/client/inbox.ts";
import { toBase64Url } from "../src/client/keys.ts";
import { openGroupEngine } from "../src/client/mls.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import { success } from "../src/result.ts";
import {
  deferred,
  entryOf,
  faultStore,
  framesOf,
  isGroupKey,
  isMessageKey,
  manualClock,
  numberOf,
  startHarness,
  stubConnection,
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

test("LIB-3: the own events do not stop the inbox", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const receipts = a1.connection.count("receipt");

  // The gateway delivers a message and a commit to their sender as well.
  const sent = await a1.outbox.send(group, h.text("own message"));
  expect(sent.ok).toBe(true);
  const committed = await a1.outbox.commit(group, [], []);
  expect(committed.ok).toBe(true);
  expect(committed.ok && committed.value.epoch).toBe(2);
  await waitFor(() => a1.connection.count("receipt") === receipts + 2, "the receipts of the own events");
  expect(framesOf(a1.connection, "receipt").map((frame) => frame.number)).toEqual([1, 3, 4]);

  // The next message of the other client arrives.
  expect((await a2.outbox.send(group, h.text("from a2"))).ok).toBe(true);
  await waitFor(() => textsOf(a1.events).includes("from a2"), "the message of the second client");
  expect(textsOf(a1.events)).toEqual(["own message", "from a2"]);
  expect(a1.events.map((event) => event.sender)).toEqual(["a1", "a2"]);
  const entry = await entryOf(a1, group);
  expect(entry?.state?.epoch).toBe(2);
  expect(entry?.pending).toBeNull();
  expect(entry?.outgoing).toEqual([]);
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
});

test("LIB-3: an event that could not be stored is processed again after a short time", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const receipts = a2.connection.count("receipt");

  // The storage of the second client refuses the write of the entry of the event 3, and then of the event 4.
  a2.raw.failWrite(isGroupKey, "before");
  expect((await a1.outbox.send(group, h.text("first"))).ok).toBe(true);
  await waitFor(() => a2.raw.stops() === 1, "the refused write of the event 3");
  a2.raw.failWrite(isGroupKey, "before");
  expect((await a1.outbox.send(group, h.text("second"))).ok).toBe(true);
  await waitFor(() => a2.raw.stops() === 2, "the refused write of the event 3 again");
  expect(a2.connection.count("receipt")).toBe(receipts);
  expect(a2.events).toEqual([]);

  // The storage works again. 5 seconds of the clock later the event 3 is processed without the gateway: its receipt goes out, and the event 4 waits at the gateway for the next connection.
  a2.raw.heal();
  h.clock.advance(5);
  await waitFor(() => textsOf(a2.events).length === 1, "the message after the short time");
  expect(textsOf(a2.events)).toEqual(["first"]);
  await waitFor(() => a2.connection.count("receipt") === receipts + 1, "the receipt of the event 3");
  expect(framesOf(a2.connection, "receipt").map((frame) => frame.number)).toEqual([2, 3]);
  expect(a2.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a1/m1`]);
  expect((await entryOf(a2, group))?.number).toBe(3);
  const first = [...textsOf(a2.events)];

  // The next connection brings the event 4, which arrives one time.
  a2.stop();
  await a2.start();
  await waitFor(() => textsOf(a2.events).length === 1, "the message of the next connection");
  expect([...first, ...textsOf(a2.events)]).toEqual(["first", "second"]);
  await waitFor(() => framesOf(a2.connection, "receipt").some((frame) => frame.number === 4), "the receipt of the event 4");
  expect((await entryOf(a2, group))?.number).toBe(4);
  expect(a2.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a1/m1`, `message/${group}/a1/m2`]);
});

test("LIB-3: an event that could not be stored is processed again before the next event of its group", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);

  // The storage of the second client refuses the write of the entry of the event 3: the event is kept in memory.
  a2.raw.failWrite(isGroupKey, "before");
  expect((await a1.outbox.send(group, h.text("first"))).ok).toBe(true);
  await waitFor(() => a2.raw.stops() === 1, "the refused write of the event 3");
  expect(a2.events).toEqual([]);

  // The event 4 reaches the session and waits before the inbox, and the storage works again.
  const gate = deferred();
  a2.connection.holdEvent(4, gate.promise);
  expect((await a1.outbox.send(group, h.text("second"))).ok).toBe(true);
  await waitFor(() => a2.connection.received.some((frame) => numberOf(frame, "number") === 4), "the event 4 at the second client");
  a2.raw.heal();
  gate.resolve();

  // The event 3 is processed first, and then the event 4: each message arrives one time, in the order of the events.
  await waitFor(() => textsOf(a2.events).length === 2, "the two messages");
  expect(textsOf(a2.events)).toEqual(["first", "second"]);
  await waitFor(() => a2.connection.count("receipt") === 3, "the receipts of the events");
  expect(framesOf(a2.connection, "receipt").map((frame) => frame.number)).toEqual([2, 3, 4]);
  expect((await entryOf(a2, group))?.number).toBe(4);
});

test("LIB-3: an event that could not be stored is processed again when the connection opens", async () => {
  // A session that sends more than four counted frames in a minute is closed before the gateway reads the next one.
  const h = await startHarness({ SESSION_FRAMES_PER_MINUTE: "4" });
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await h.conversation(a1, a2);
  const receipts = a2.connection.count("receipt");

  // The storage of the second client refuses the write of the entry of the event 3.
  const gate = deferred();
  a2.connection.holdEvent(3, gate.promise);
  a2.raw.failWrite(isGroupKey, "before");
  expect((await a1.outbox.send(group, h.text("first"))).ok).toBe(true);
  await waitFor(() => a2.connection.received.some((frame) => numberOf(frame, "number") === 3), "the event 3 at the second client");
  gate.resolve();
  await waitFor(() => a2.raw.stops() === 1, "the refused write of the event 3");
  expect(a2.events).toEqual([]);

  // The gateway sends the event 3 again on the next connection, and that delivery is kept from the inbox.
  a2.connection.keepEvent(3);

  // The second client sends counted frames of a group that it makes for itself, until the gateway closes its session.
  const make = (): Promise<unknown> =>
    a2.connection.send({
      type: "create_group",
      kind: "device",
      accounts: ["a2"],
      service: null,
      group_id: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    });
  const made = await Promise.all([make(), make(), make(), make(), make()]);
  expect(made.filter((answer) => (answer as { ok: boolean }).ok)).toHaveLength(4);
  a2.raw.heal();

  // The library connects again after 1 second, and the inbox processes the event 3 that it kept before the events of the new session.
  h.clock.advance(1);
  await waitFor(() => textsOf(a2.events).length === 1, "the message after the new connection");
  expect(textsOf(a2.events)).toEqual(["first"]);
  await waitFor(() => a2.connection.count("receipt") === receipts + 1, "the receipt of the event 3");
  expect(framesOf(a2.connection, "receipt").map((frame) => frame.number)).toEqual([2, 3]);
  expect((await entryOf(a2, group))?.number).toBe(3);
});

test("LIB-3: the events that are kept in memory are bounded", async () => {
  // The parts of a client without a gateway, over a storage whose writes of a group fail while `failing` is true.
  const raw = faultStore();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The storage key of the test is not a secret key.");
  let failing = true;
  const storage: ClientStore = {
    ...raw,
    write(name: string, bytes: Uint8Array): Promise<void> {
      if (failing && isGroupKey(name)) return Promise.reject(new Error("The storage stopped."));
      return raw.write(name, bytes);
    },
  };
  const store = openSealedStore(storage, key);
  const identity = value(await loadIdentity(store, "a1", "d1"));
  const book = openContactBook(store);
  const engine = openGroupEngine(identity, book, store);
  const groups: GroupBook = openGroupBook(store);
  const clock = manualClock();
  const events: ClientEvent[] = [];
  const inbox = openInbox(
    stubConnection((frame) => success(frame)),
    identity,
    engine,
    groups,
    store,
    clock,
    (event) => {
      events.push(event);
    },
  );
  /** Makes a group that holds the own account alone. */
  const newGroup = async (): Promise<string> => {
    const groupId = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const entry: GroupEntry = {
      kind: "conversation",
      accounts: ["a1"],
      state: value(await engine.create(groupId)),
      number: 0,
      sequence: null,
      pending: null,
      outgoing: [],
      undelivered: [],
      timer: null,
      stalled: false,
    };
    value(await groups.update(groupId, () => Promise.resolve(success({ entry, result: undefined }))));
    return groupId;
  };

  // The event of 40 groups ends without a receipt before its number was stored.
  const ids: string[] = [];
  failing = false;
  for (let count = 0; count < 40; count += 1) ids.push(await newGroup());
  failing = true;
  const eventOf = (groupId: string): object => ({ type: "event", kind: "message", group_id: groupId, number: 1, epoch: 0, message: "AAAA", sequence: 1 });
  for (const id of ids) expect(await inbox.handle(eventOf(id))).toEqual({ kind: "unknown", ok: false, cause: "The storage did not complete the operation." });
  expect(events).toEqual([]);

  /** The number that each group stored, in the order of the events. */
  const numbers = async (): Promise<number[]> => {
    const stored: number[] = [];
    for (const id of ids) stored.push((value(await groups.read(id)))?.number ?? 0);
    return stored;
  };
  expect(await numbers()).toEqual(ids.map(() => 0));

  // The storage works again: the events of the first 32 groups are processed after 5 seconds of the clock. The 8 other groups are held by their number alone.
  failing = false;
  clock.advance(5);
  await waitFor(async () => (await numbers()).filter((number) => number === 1).length === 32, "the events that were kept in memory");
  expect(await numbers()).toEqual([...ids.slice(0, 32).map(() => 1), ...ids.slice(32).map(() => 0)]);
  expect(events).toHaveLength(32);

  // The events of the 8 other groups come again from the gateway, and are processed.
  for (const id of ids.slice(32)) expect((await inbox.handle(eventOf(id))).ok).toBe(true);
  expect(await numbers()).toEqual(ids.map(() => 1));
  expect(events).toHaveLength(40);
  inbox.close();
});
