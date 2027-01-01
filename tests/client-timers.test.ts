/**
 * The disappearing messages of the client library, end to end over the real
 * gateway of the test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and two clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time, except for the ticks of the timer
 * of the runtime, which read that clock.
 *
 * A client of these tests is a client of that fixture whose `start` builds
 * the timers beside the inbox and the outbox, and builds every part over a
 * copy of the storage of the run before it: the parts of a stopped run keep
 * their own storage, as a stopped application keeps nothing in memory. The
 * storage of a client can stop for good at a write or at a removal, which is
 * a stop of the application between two writes.
 *
 * The group of the tests is a conversation that the first client creates and
 * the second joins: the event 1 is the commit that adds the second client,
 * the event 2 is its welcome, and the event 3 is the first message.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { openConnection } from "../src/client/connection.ts";
import { openContactBook } from "../src/client/contacts.ts";
import type { Content } from "../src/client/content.ts";
import { messageKey, openGroupBook } from "../src/client/groups.ts";
import { loadIdentity } from "../src/client/identity.ts";
import { openInbox, type ClientEvent } from "../src/client/inbox.ts";
import { openGroupEngine } from "../src/client/mls.ts";
import { openOutbox } from "../src/client/outbox.ts";
import { openSealedStore } from "../src/client/store.ts";
import { openTimers, type Timers } from "../src/client/timers.ts";
import { failure, success } from "../src/result.ts";
import {
  ALLOWED_ORIGIN,
  deferred,
  entryOf,
  faultStore,
  framesOf,
  isMessageKey,
  startHarness,
  stubConnection,
  textsOf,
  textOf,
  tick,
  value,
  waitFor,
  within,
  wrapConnection,
  type Client,
  type ClientOptions,
  type FaultStore,
  type Harness,
} from "./fixtures/client-messages.ts";

/** A client of a test, with its timers and the messages that they deleted. */
interface Timed extends Client {
  timers: Timers;
  /** The identifiers of the messages that the timers deleted, in the order of the deletions. */
  deleted: string[];
  /** Makes the storage stop for good at the next write or removal whose name matches. */
  stopAt(match: (key: string) => boolean, mode: "before" | "after"): void;
  /** Makes the storage refuse the next write of a name, and work again at the write after it. */
  refuseWrite(key: string): void;
}

const running: Harness[] = [];
const started: Timed[] = [];

afterEach(async () => {
  for (const client of started.splice(0)) client.stop();
  for (const harness of running.splice(0)) await harness.stop();
});

/** A client of the harness whose runs build the timers, over a copy of the storage of the run before. */
async function timed(h: Harness, account: string, deviceId: string): Promise<Timed> {
  // The client of the fixture registers the device at the gateway and gives the identity, the storage key and the tokens.
  const base = await h.client(account, deviceId, { inbox: false });
  base.stop();
  let raw = await copyOf(base.raw);
  let armed: { match: (key: string) => boolean; mode: "before" | "after" } | null = null;
  let stopped = false;
  let open = false;
  const refused = new Set<string>();

  /** The storage of a run, which stops for good at the write or the removal that is armed. */
  function storage(source: FaultStore): FaultStore {
    return {
      ...source,
      async write(key: string, bytes: Uint8Array): Promise<void> {
        if (stopped) throw new Error("The storage stopped.");
        if (refused.delete(key)) throw new Error("The storage refused the write.");
        if (armed !== null && armed.mode === "before" && armed.match(key)) {
          stopped = true;
          armed = null;
          throw new Error("The storage stopped before the write.");
        }
        await source.write(key, bytes);
        if (armed !== null && armed.match(key)) {
          stopped = true;
          armed = null;
        }
      },
      async remove(key: string): Promise<void> {
        if (stopped) throw new Error("The storage stopped.");
        if (armed !== null && armed.mode === "before" && armed.match(key)) {
          stopped = true;
          armed = null;
          throw new Error("The storage stopped before the removal.");
        }
        await source.remove(key);
        if (armed !== null && armed.match(key)) {
          stopped = true;
          armed = null;
        }
      },
    };
  }

  const client = {
    ...base,
    deleted: [] as string[],

    stopAt(match: (key: string) => boolean, mode: "before" | "after"): void {
      armed = { match, mode };
    },

    refuseWrite(key: string): void {
      refused.add(key);
    },

    stop(): void {
      if (!open) return;
      open = false;
      // The application closes its client: the timers and the inbox end with it.
      client.timers.close();
      client.inbox.close();
      client.connection.close();
    },

    async start(run: ClientOptions = {}): Promise<void> {
      client.stop();
      // The storage of the run before it is frozen: the parts of that run keep it and change nothing of this one.
      raw = await copyOf(raw);
      stopped = false;
      armed = null;
      refused.clear();

      const store = openSealedStore(storage(raw), base.key);
      const identity = value(await loadIdentity(store, account, deviceId));
      const book = openContactBook(store);
      const engine = openGroupEngine(identity, book, store);
      const groups = openGroupBook(store);
      const real = openConnection(base.tokens, identity, h.clock, () => {
        return new WebSocket(`ws://127.0.0.1:${h.gateway.port}/v1/connect`, { headers: { origin: ALLOWED_ORIGIN } });
      });
      const connection = wrapConnection(real);
      connection.keepEvent(...(run.keepEvent ?? []));
      const events: ClientEvent[] = [];
      const deleted: string[] = [];
      const hasInbox = run.inbox !== false;
      // A run without an inbox takes no frame and no event of the gateway.
      const inbox = openInbox(
        hasInbox ? connection : stubConnection(() => failure("no_session", "The run has no inbox.")),
        identity,
        engine,
        groups,
        store,
        h.clock,
        (event) => {
          events.push(event);
        },
      );
      const outbox = openOutbox(connection, base.tokens, identity, engine, groups, book, store, h.clock);
      const timers = openTimers(outbox, groups, store, h.clock, (messageId) => {
        deleted.push(messageId);
      });
      open = true;
      Object.assign(client, { identity, raw: storage(raw), store, book, engine, groups, connection, inbox, outbox, timers, events, deleted, hasInbox });
      // The sweep of the start is over before the session is open: no event of `undelivered` goes out before it.
      await timers.sweep();
      const opened = new Promise<void>((resolve) => {
        real.onOpen(async () => {
          resolve();
        });
      });
      await within(opened, `the session of ${account}/${deviceId}`);
    },
  } as Timed;

  await client.start();
  started.push(client);
  return client;
}

/** A storage of the memory that holds a copy of the values of another one. */
async function copyOf(source: FaultStore): Promise<FaultStore> {
  const copy = faultStore();
  for (const key of source.keys()) {
    const bytes = await source.read(key);
    if (bytes !== null) await copy.write(key, new Uint8Array(bytes));
  }
  return copy;
}

/** The names of the values of the storage of a client that hold a text. */
async function copiesOf(client: Timed, text: string): Promise<string[]> {
  const names = value(await client.store.list(""));
  const found: string[] = [];
  for (const name of names) {
    const stored = await client.store.read(name);
    if (stored.ok && stored.value !== null && stored.value.includes(text)) found.push(name);
  }
  return found;
}

/** The state of the record of the outbox of a message, or `null` when the storage holds no record. */
async function stateOf(client: Timed, messageId: string): Promise<string | null> {
  const stored = value(await client.store.read(`outgoing/${messageId}`));
  if (stored === null) return null;
  const record: unknown = JSON.parse(stored);
  if (typeof record !== "object" || record === null || !("state" in record) || typeof record.state !== "string") return null;
  return record.state;
}

/** A content of the kind `text` with a new identifier and a timer. */
function timedText(h: Harness, text: string, timer: number | null): Content {
  return { ...h.text(text), timer };
}

test("LIB-30: the timer of the sender starts at the acceptance", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  // The gateway accepts the first message at 100: its timer of 60 seconds ends at 160.
  const first = timedText(h, "first secret", 60);
  const firstId = `${group}/a1/${first.id}`;
  expect((await a1.outbox.send(group, first)).ok).toBe(true);
  await waitFor(() => a1.connection.count("receipt") === 2, "the receipt of the own event of the first message");

  h.clock.advance(59);
  expect(await a1.timers.sweep()).toEqual(success([]));
  expect(await copiesOf(a1, "first secret")).toEqual([`message/${firstId}`]);
  expect(a1.deleted).toEqual([]);

  h.clock.advance(1);
  expect(await a1.timers.sweep()).toEqual(success([firstId]));
  expect(await copiesOf(a1, "first secret")).toEqual([]);
  expect(a1.raw.keys()).not.toContain(`timer/${firstId}`);
  expect(a1.deleted).toEqual([firstId]);
  // The second client does not show the message: it has no timer.
  expect(await copiesOf(a2, "first secret")).toEqual([`message/${firstId}`]);

  // The second message: the storage stops at the record `sent` of the outbox, the write that follows the end time.
  const second = timedText(h, "second secret", 60);
  const secondId = `${group}/a1/${second.id}`;
  // Its own event stays away from the inbox, so that the message stays in `outgoing`.
  a1.connection.keepEvent(4);
  const gate = deferred();
  a1.connection.holdAnswer("publish", gate.promise);
  const sending = a1.outbox.send(group, second);
  await waitFor(() => a1.connection.count("publish") === 2, "the frame of the second message");
  const frame = framesOf(a1.connection, "publish")[1];
  a1.stopAt((key) => key === `outgoing/${secondId}`, "before");
  gate.resolve();
  expect(await within(sending, "the answer of the second message")).toEqual({
    kind: "unknown",
    ok: false,
    cause: "The storage did not complete the operation.",
  });

  // The timer started: the text that is still in `outgoing` has its end time, although the outbox has no answer.
  expect((await entryOf(a1, group))?.outgoing.map((item) => item.messageId)).toEqual([secondId]);
  expect(value(await a1.store.read(`timer/${secondId}`))).toBe('{"endsAt":220}');
  expect(await copiesOf(a1, "second secret")).toEqual([`group/${group}`]);

  // The first client starts again 500 seconds later. The sweep of the start removes the text and keeps the encrypted message.
  a1.stop();
  h.clock.advance(500);
  await a1.start({ inbox: false });
  const kept = await entryOf(a1, group);
  expect(kept?.outgoing).toHaveLength(1);
  expect(kept?.outgoing[0]?.message).toBe(textOf(frame ?? {}, "message") ?? undefined);
  expect(kept?.outgoing[0]?.content.body).toEqual({ text: "" });
  expect(await copiesOf(a1, "second secret")).toEqual([]);
  expect(a1.raw.keys().filter((key) => key.startsWith("timer/"))).toEqual([]);
  expect(a1.deleted).toEqual([secondId]);

  // The outbox sends the encrypted message again, and the second client gets the text one time.
  await waitFor(() => a1.connection.count("publish") === 1, "the second attempt of the second message");
  await waitFor(() => textsOf(a2.events).length === 2, "the two messages of the second client");
  expect(textsOf(a2.events)).toEqual(["first secret", "second secret"]);

  // The own event comes with the next session: the inbox takes it for a message that it knows, and no text comes back.
  a1.stop();
  await a1.start();
  await waitFor(() => a1.connection.count("receipt") === 1, "the receipt of the own event");
  expect(a1.events).toEqual([]);
  expect(await copiesOf(a1, "second secret")).toEqual([]);
  expect(a1.raw.keys()).not.toContain(messageKey(secondId));
  expect((await entryOf(a1, group))?.outgoing).toEqual([]);
  expect(a1.raw.keys().filter((key) => key.startsWith("timer"))).toEqual([]);
  expect(a1.deleted).toEqual([]);
});

test("LIB-31: the timer of a receiver starts when the message is shown", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  const content = timedText(h, "shown", 60);
  const messageId = `${group}/a1/${content.id}`;
  expect((await a1.outbox.send(group, content)).ok).toBe(true);
  await waitFor(() => textsOf(a2.events).length === 1 && a2.connection.count("receipt") === 2, "the message of the second client");

  // The application of the second client does not show the message yet: 120 seconds later it is still there.
  h.clock.advance(120);
  expect(await a2.timers.sweep()).toEqual(success([]));
  expect(await copiesOf(a2, "shown")).toEqual([`message/${messageId}`]);
  expect(a2.deleted).toEqual([]);

  // A timer that is not valid starts nothing.
  expect(await a2.timers.started(messageId, 4)).toEqual({
    kind: "failure",
    ok: false,
    reason: "timer",
    message: "The timer is not valid.",
  });

  // The application shows the message: it is gone 60 seconds later.
  expect(await a2.timers.started(messageId, 60)).toEqual(success(undefined));
  h.clock.advance(59);
  expect(await a2.timers.sweep()).toEqual(success([]));
  expect(await copiesOf(a2, "shown")).toEqual([`message/${messageId}`]);

  // A second call changes nothing.
  expect(await a2.timers.started(messageId, 600)).toEqual(success(undefined));
  h.clock.advance(1);
  expect(await a2.timers.sweep()).toEqual(success([messageId]));
  expect(await copiesOf(a2, "shown")).toEqual([]);
  expect(a2.raw.keys()).not.toContain(`timer/${messageId}`);
  expect(a2.deleted).toEqual([messageId]);
});

test("LIB-32: an ended timer deletes at the start", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  const content = timedText(h, "kept", 60);
  const messageId = `${group}/a1/${content.id}`;
  expect((await a1.outbox.send(group, content)).ok).toBe(true);
  await waitFor(() => textsOf(a2.events).length === 1 && a2.connection.count("receipt") === 2, "the message of the second client");
  expect(await a2.timers.started(messageId, 60)).toEqual(success(undefined));
  expect(await copiesOf(a2, "kept")).toEqual([`message/${messageId}`]);

  // Both clients stop for 500 seconds.
  a1.stop();
  a2.stop();
  h.clock.advance(500);

  // The second client starts again: the sweep of the start deletes the message before the first event.
  await a2.start({ inbox: false });
  expect(a2.raw.keys().filter(isMessageKey)).toEqual([]);
  expect(await copiesOf(a2, "kept")).toEqual([]);
  expect(a2.deleted).toEqual([messageId]);

  // The first event after the start arrives.
  await a1.start();
  a2.stop();
  await a2.start();
  expect((await a1.outbox.send(group, timedText(h, "after the start", null))).ok).toBe(true);
  await waitFor(() => textsOf(a2.events).length === 1, "the message after the start");
  expect(textsOf(a2.events)).toEqual(["after the start"]);
  expect(a2.deleted).toEqual([]);
});

test("LIB-33: a change of the timer names its account", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  // A timer that is not valid changes nothing.
  expect(await a1.timers.set(group, 4)).toEqual({
    kind: "failure",
    ok: false,
    reason: "timer",
    message: "The timer is not valid.",
  });
  expect(a1.connection.count("publish")).toBe(0);
  expect((await entryOf(a1, group))?.timer).toBeNull();

  // The first client sets the timer of 60 seconds.
  expect(await a1.timers.set(group, 60)).toEqual(success(undefined));
  await waitFor(() => a2.events.some((event) => event.kind === "timer"), "the timer of the first client");
  const received = a2.events.find((event) => event.kind === "timer");
  expect(received?.sender).toBe("a1");
  expect(received?.groupId).toBe(group);
  expect(received?.content?.timer).toBe(60);
  expect(received?.content?.body).toEqual({ seconds: 60 });
  await waitFor(async () => (await entryOf(a2, group))?.timer === 60, "the timer of the entry of the second client");
  await waitFor(async () => (await entryOf(a1, group))?.timer === 60, "the timer of the entry of the first client");

  // The second client turns the timer off.
  expect(await a2.timers.set(group, null)).toEqual(success(undefined));
  await waitFor(() => a1.events.some((event) => event.kind === "timer" && event.sender === "a2"), "the timer of the second client");
  const sent = a1.events.find((event) => event.kind === "timer" && event.sender === "a2");
  expect(sent?.sender).toBe("a2");
  expect(sent?.content?.timer).toBeNull();
  expect(sent?.content?.body).toEqual({ seconds: null });
  await waitFor(async () => (await entryOf(a1, group))?.timer === null, "the timer of the entry of the first client");
  await waitFor(async () => (await entryOf(a2, group))?.timer === null, "the timer of the entry of the second client");
});

test("LIB-33: an old timer does not come back after a restart", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  // The first client turns the timer off and then on again. The message of the 60 seconds deletes itself 60 seconds later, the message of the off stays.
  expect(await a1.timers.set(group, null)).toEqual(success(undefined));
  expect(await a1.timers.set(group, 60)).toEqual(success(undefined));
  await waitFor(() => a1.connection.count("receipt") === 3, "the receipts of the two timer messages");
  expect((await entryOf(a1, group))?.timer).toBe(60);
  h.clock.advance(61);
  expect((await a1.timers.sweep()).ok).toBe(true);
  a1.stop();
  await a1.start();
  expect((await a1.timers.sweep()).ok).toBe(true);
  // The timer of the entry is the one of the last event, not the one of the oldest message that is left.
  expect((await entryOf(a1, group))?.timer).toBe(60);

  // The second client sends a timer that claims a time far in the future, and the first client sets 60 seconds after it.
  const claim: Content = { version: 1, kind: "timer", id: "claim", timer: null, sentAt: h.clock.now() + 10_000_000, body: { seconds: null } };
  expect((await a2.outbox.send(group, claim)).ok).toBe(true);
  expect(await a1.timers.set(group, 60)).toEqual(success(undefined));
  await waitFor(
    async () => a1.events.some((event) => event.kind === "timer" && event.sender === "a2") && (await entryOf(a1, group))?.timer === 60,
    "the timer messages",
  );
  a1.stop();
  await a1.start();
  expect((await a1.timers.sweep()).ok).toBe(true);
  // The order of the events of the gateway decides, not the time that a sender claims.
  expect((await entryOf(a1, group))?.timer).toBe(60);
  expect((await entryOf(a2, group))?.timer).toBe(60);
});

test("LIB-34: a deletion is reported one time", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  // The first message: the sweep at 160 reports it, and the sweep after it reports nothing.
  const first = timedText(h, "once", 60);
  const firstId = `${group}/a1/${first.id}`;
  expect((await a1.outbox.send(group, first)).ok).toBe(true);
  await waitFor(() => a1.connection.count("receipt") === 2, "the receipt of the own event of the first message");
  h.clock.advance(60);
  expect(await a1.timers.sweep()).toEqual(success([firstId]));
  expect(await a1.timers.sweep()).toEqual(success([]));
  expect(a1.deleted).toEqual([firstId]);

  // The second message: its own event stays away from the inbox, so that the message stays in `outgoing`.
  const second = timedText(h, "twice", 60);
  const secondId = `${group}/a1/${second.id}`;
  a1.connection.keepEvent(4);
  expect((await a1.outbox.send(group, second)).ok).toBe(true);
  // The device holds the text three times: in `outgoing`, in `undelivered` and as the stored message.
  const event: ClientEvent = { kind: "text", groupId: group, messageId: secondId, sender: "a1", content: second, missing: 0 };
  value(await a1.store.write(messageKey(secondId), JSON.stringify(event)));
  value(
    await a1.groups.update(group, (entry) =>
      Promise.resolve(success({ entry: entry === null ? null : { ...entry, undelivered: [event] }, result: undefined })),
    ),
  );
  expect(await copiesOf(a1, "twice")).toEqual([`group/${group}`, `message/${secondId}`]);

  // The storage stops right after the stored message is removed, before the entry is written.
  a1.stopAt((key) => key === messageKey(secondId), "after");
  h.clock.advance(60);
  expect(await a1.timers.sweep()).toEqual({
    kind: "unknown",
    ok: false,
    cause: "The storage did not complete the operation.",
  });
  expect(a1.deleted).toEqual([firstId]);
  expect(value(await a1.store.read(`timer/${secondId}`))).toBe('{"endsAt":220}');

  // After the start the sweep deletes the copies of the entry, reports the message and removes its end time.
  a1.stop();
  await a1.start({ inbox: false });
  expect(await copiesOf(a1, "twice")).toEqual([]);
  const entry = await entryOf(a1, group);
  // The encrypted message stays in `outgoing` for the own event, without its text.
  expect(entry?.outgoing.map((item) => item.messageId)).toEqual([secondId]);
  expect(entry?.outgoing[0]?.content.body).toEqual({ text: "" });
  expect(entry?.undelivered).toEqual([]);
  expect(a1.raw.keys()).not.toContain(messageKey(secondId));
  expect(a1.raw.keys()).not.toContain(`timer/${secondId}`);
  expect(a1.deleted).toEqual([secondId]);

  // The next sweep reports nothing.
  expect(await a1.timers.sweep()).toEqual(success([]));
  expect(a1.deleted).toEqual([secondId]);
});

test("LIB-34: the own event of a deleted message brings no text back", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  // The own event of the message stays away from the inbox: the text stays in `outgoing`.
  const content = timedText(h, "ghost", 60);
  const messageId = `${group}/a1/${content.id}`;
  a1.connection.keepEvent(3);
  expect((await a1.outbox.send(group, content)).ok).toBe(true);

  // 60 seconds later the sweep deletes the text.
  h.clock.advance(60);
  expect(await a1.timers.sweep()).toEqual(success([messageId]));
  expect(await copiesOf(a1, "ghost")).toEqual([]);
  expect(a1.raw.keys()).not.toContain(messageKey(messageId));
  expect(a1.deleted).toEqual([messageId]);

  // The own event comes with the next session: it is no message any more.
  a1.stop();
  await a1.start();
  await waitFor(() => a1.connection.count("receipt") === 1, "the receipt of the own event");
  expect(a1.events).toEqual([]);
  expect(await copiesOf(a1, "ghost")).toEqual([]);
  expect(a1.raw.keys()).not.toContain(messageKey(messageId));
  const entry = await entryOf(a1, group);
  expect(entry?.number).toBe(3);
  expect(entry?.outgoing).toEqual([]);
  expect(entry?.undelivered).toEqual([]);
  // No mark of the deletion is left.
  expect(a1.raw.keys().filter((key) => key.startsWith("timer"))).toEqual([]);
  expect(a1.deleted).toEqual([]);

  // The receiver has the text one time.
  expect(textsOf(a2.events)).toEqual(["ghost"]);
});

test("LIB-30: no sweep runs after close", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  const content = timedText(h, "closed", 60);
  const messageId = `${group}/a1/${content.id}`;
  // The timer of the runtime of the timers starts with the end time of the message.
  const intervals = spyOn(globalThis, "setInterval");
  expect((await a1.outbox.send(group, content)).ok).toBe(true);
  await waitFor(() => intervals.mock.calls.length >= 1, "the timer of the runtime of the timers");
  const timer = intervals.mock.results[0]?.value;
  intervals.mockRestore();
  await waitFor(() => a1.connection.count("receipt") === 2, "the receipt of the own event of the message");
  expect(await copiesOf(a1, "closed")).toEqual([`message/${messageId}`]);

  // The application closes the timers: their timer of the runtime ends with them.
  const cleared = spyOn(globalThis, "clearInterval");
  a1.timers.close();
  expect(timer).toBeDefined();
  expect(cleared.mock.calls.some((call) => call[0] === timer)).toBe(true);
  cleared.mockRestore();

  // Nothing is swept any more, whatever the clock says.
  h.clock.advance(60);
  await tick();
  expect(await a1.timers.sweep()).toEqual(success([]));
  expect(await copiesOf(a1, "closed")).toEqual([`message/${messageId}`]);
  expect(a1.deleted).toEqual([]);

  // A second close changes nothing, and closed timers start no timer.
  a1.timers.close();
  const other = `${group}/a1/none`;
  expect(await a1.timers.started(other, 60)).toEqual({
    kind: "failure",
    ok: false,
    reason: "closed",
    message: "The timers are closed.",
  });
  expect(value(await a1.store.read(`timer/${other}`))).toBeNull();
  expect(value(await a1.store.read(`timer/${messageId}`))).toBe('{"endsAt":160}');
});

test("LIB-34: a timer record that cannot be read goes with its message", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  // The stored end time of the first message is no end time any more.
  const damaged = timedText(h, "damaged", null);
  const damagedId = `${group}/a1/${damaged.id}`;
  expect((await a1.outbox.send(group, damaged)).ok).toBe(true);
  await waitFor(() => a1.connection.count("receipt") === 2, "the receipt of the own event of the first message");
  value(await a1.store.write(`timer/${damagedId}`, "not a timer"));

  // The second message has an end time like any other.
  const other = timedText(h, "other", 60);
  const otherId = `${group}/a1/${other.id}`;
  expect((await a1.outbox.send(group, other)).ok).toBe(true);
  await waitFor(() => a1.connection.count("receipt") === 3, "the receipt of the own event of the second message");

  // The sweep deletes both, and it is no failure.
  h.clock.advance(60);
  expect(await a1.timers.sweep()).toEqual(success([damagedId, otherId]));
  expect(await copiesOf(a1, "damaged")).toEqual([]);
  expect(await copiesOf(a1, "other")).toEqual([]);
  expect(a1.raw.keys().filter((key) => key.startsWith("timer"))).toEqual([]);
  expect(a1.deleted).toEqual([damagedId, otherId]);

  // The sweeps go on at the next end time: the timer of the runtime sweeps 5 seconds after `started`.
  const third = timedText(h, "third", null);
  const thirdId = `${group}/a1/${third.id}`;
  expect((await a1.outbox.send(group, third)).ok).toBe(true);
  await waitFor(() => a1.connection.count("receipt") === 4, "the receipt of the own event of the third message");
  expect(await a1.timers.started(thirdId, 5)).toEqual(success(undefined));
  h.clock.advance(5);
  await waitFor(() => a1.deleted.length === 3, "the sweep of the timer of the runtime");
  expect(a1.deleted).toEqual([damagedId, otherId, thirdId]);
  expect(await copiesOf(a1, "third")).toEqual([]);
});

test("LIB-30: no record sent without the end time of its message", async () => {
  const h = await startHarness();
  running.push(h);
  h.clock.advance(100 - h.clock.now());
  const a1 = await timed(h, "a1", "d1");
  const a2 = await timed(h, "a2", "d2");
  const group = await h.conversation(a1, a2);

  // The own event of the message stays away from the inbox, so that the message stays in `outgoing`.
  const content = timedText(h, "never stored", 60);
  const messageId = `${group}/a1/${content.id}`;
  a1.connection.keepEvent(3);

  // The storage refuses the write of the end time at the acceptance, and then the write of the mark that takes its place. It works again for the record `sent` of the outbox.
  a1.refuseWrite(`timer/${messageId}`);
  a1.refuseWrite(`timer-pending/${messageId}`);
  expect(await a1.outbox.send(group, content)).toEqual({
    kind: "unknown",
    ok: false,
    cause: "The end time of the message could not be stored.",
  });

  // The outbox got no success: its record is `sending`, the message is still in `outgoing`, and no end time and no mark are stored.
  expect(await stateOf(a1, messageId)).toBe("sending");
  expect((await entryOf(a1, group))?.outgoing.map((item) => item.messageId)).toEqual([messageId]);
  expect(a1.raw.keys()).not.toContain(`timer/${messageId}`);
  expect(a1.raw.keys()).not.toContain(`timer-pending/${messageId}`);
  expect(await copiesOf(a1, "never stored")).toEqual([`group/${group}`]);
  expect(a1.deleted).toEqual([]);

  // The next connection sends the message again 20 seconds later: the gateway gives the same acceptance, the timer starts at that moment, and the record is `sent`.
  a1.stop();
  h.clock.advance(20);
  await a1.start();
  await waitFor(() => a1.connection.count("publish") === 1, "the second attempt of the message");
  await waitFor(() => a1.raw.keys().includes(`timer/${messageId}`), "the end time of the message");
  expect(value(await a1.store.read(`timer/${messageId}`))).toBe('{"endsAt":180}');
  expect(await stateOf(a1, messageId)).toBe("sent");
  expect(a1.raw.keys()).not.toContain(`timer-pending/${messageId}`);

  // The second client gets the text one time, and the timer of the sender deletes it.
  await waitFor(() => textsOf(a2.events).length === 1, "the message of the second client");
  expect(textsOf(a2.events)).toEqual(["never stored"]);
  h.clock.advance(60);
  expect(await a1.timers.sweep()).toEqual(success([messageId]));
  expect(await copiesOf(a1, "never stored")).toEqual([]);
  expect(a1.deleted).toEqual([messageId]);
});
