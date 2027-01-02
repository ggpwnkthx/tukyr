/**
 * The recovery of a chat whose device cannot follow a commit, end to end over
 * the real gateway of the test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time.
 *
 * A client of these tests is a client of the fixture with its conversations
 * and its chats. A member that reads its ratchet tree before the admin stored
 * it at the gateway gets it 5 seconds of the clock later: a test that waits
 * for a state moves the clock when the state is not there yet, after each
 * frame that a client sent has its answer.
 */

import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openChatStore } from "../src/chats/chats.ts";
import { openChats, type Chats } from "../src/client/chats.ts";
import type { Content } from "../src/client/content.ts";
import { openConversations, type Conversations, type Invitations } from "../src/client/conversations.ts";
import type { ClientEvent } from "../src/client/inbox.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openEventLog } from "../src/groups/events.ts";
import { openGroupStore, type GroupStore } from "../src/groups/groups.ts";
import { openKeyPackagePool } from "../src/groups/keypackages.ts";
import { openGrantStore } from "../src/messaging/grants.ts";
import type { FrameHandler } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";
import { openDeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";
import { entryOf, localClient, startHarness, textOf, value, waitFor, type Client, type Harness } from "./fixtures/client-messages.ts";

/** The chats and the conversations of each client of a test. */
const apps = new Map<Client, { chats: Chats; conversations: Conversations & Invitations }>();

/** The gateways of the tests. */
const running: Harness[] = [];

afterEach(async () => {
  for (const app of apps.values()) {
    app.chats.close();
    app.conversations.close();
  }
  apps.clear();
  for (const harness of running.splice(0)) await harness.stop();
});

/** Starts a gateway for a test. */
async function start(): Promise<Harness> {
  const harness = await startHarness();
  running.push(harness);
  return harness;
}

/** Gives a run of a client its conversations and its chats. */
function register(harness: Harness, client: Client): void {
  const conversations = openConversations(client.connection, client.tokens, client.identity, client.engine, client.groups, client.book, client.inbox, client.outbox, client.store);
  const chats = openChats(client.tokens, client.book, client.inbox, client.outbox, conversations, client.store, {
    connection: client.connection,
    identity: client.identity,
    engine: client.engine,
    groups: client.groups,
    clock: harness.clock,
  });
  apps.set(client, { chats, conversations });
}

/** A client of a test: a device of an account with its conversations and its chats. */
async function client(harness: Harness, account: string): Promise<Client> {
  return harness.client(account, `${account}-d1`, { beforeOpen: (c) => register(harness, c) });
}

/** The chats of a client of a test. */
function chatsOf(client: Client): Chats {
  const app = apps.get(client);
  if (app === undefined) throw new Error("The client has no chats.");
  return app.chats;
}

/** Lets two clients know each other: each pins the identity key of the other, and each grants the other the right to write. */
async function know(harness: Harness, first: Client, second: Client): Promise<void> {
  value(await first.book.pin(second.account, second.identity.identityKey, "invited"));
  value(await second.book.pin(first.account, first.identity.identityKey, "invited"));
  for (const [who, sender] of [[first, second.account], [second, first.account]] as const) {
    const answer = await harness.call(who, "PUT", `/v1/accounts/${who.account}/grants/${sender}`);
    expect(answer.status).toBe(200);
  }
}

/** Whether a state is there within the milliseconds that a frame takes. */
async function probe(condition: () => boolean | Promise<boolean>, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(5);
  }
}

/** Waits until each frame that a client sent has its answer. */
async function settled(clients: Client[]): Promise<void> {
  for (const client of clients) {
    await waitFor(() => client.connection.unanswered() === 0, `the answers of the frames of ${client.account}`);
  }
}

/** Opens the session of a client of a test again, with its conversations and its chats. */
async function reopen(harness: Harness, client: Client): Promise<void> {
  client.stop();
  await client.start({ beforeOpen: (c) => register(harness, c) });
}

/**
 * Waits for a state.
 *
 * An event that the inbox keeps for a later attempt is processed again 5 seconds of the clock after its last
 * attempt: the clock moves when the state is not there yet, and the test waits for the state and never for a time.
 */
async function until(harness: Harness, clients: Client[], condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await probe(condition, 1000)) return;
    await settled(clients);
    harness.clock.advance(5);
  }
  await waitFor(condition, what);
}

/** Adds a member to a chat and waits until the application of the member received the message request. */
async function add(harness: Harness, clients: Client[], admin: Client, member: Client, chat: string): Promise<void> {
  value(await chatsOf(admin).members.add(chat, member.account));
  await until(harness, clients, () => eventsOf(member, "chat_request").length === 1, `the message request of ${member.account}`);
}

/** The events of a kind that the application of a client received. */
function eventsOf(client: Client, kind: string): ClientEvent[] {
  return client.events.filter((event) => event.kind === kind);
}

/** The texts of the events of the kind `text` that the application of a client received. */
function textsOf(client: Client): string[] {
  return eventsOf(client, "text").map((event) => {
    const body: unknown = event.content?.body;
    if (typeof body !== "object" || body === null || !("text" in body) || typeof body.text !== "string") {
      throw new Error("The event has no text.");
    }
    return body.text;
  });
}

/** The names of the keys of the storage of a client that start with a prefix. */
function keysOf(client: Client, prefix: string): string[] {
  return client.raw.keys().filter((key) => key.startsWith(prefix));
}

/** The leaves to replace that the record of a chat of the gateway holds. */
function replaceOf(harness: Harness, chat: string): string[] {
  // The record store writes the file of a record below the directory of its kind, and escapes each byte of the identifier that is no letter in lower case, digit, `_` or `-`.
  const name = chat.replace(/[^a-z0-9_-]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  const parsed: unknown = JSON.parse(readFileSync(join(harness.dir, "data", "chat", name), "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("replace" in parsed) || !Array.isArray(parsed.replace)) return [];
  return parsed.replace.filter((leaf): leaf is string => typeof leaf === "string");
}

/** The state of a group of a client, or the empty text when it holds none. */
async function bytesOf(client: Client, chat: string): Promise<string> {
  const entry = await entryOf(client, chat);
  return entry?.state?.bytes ?? "";
}

/** Whether an admin and a member hold the epoch of a chat, the commit of the admin is done and the member is not stalled. */
async function joined(admin: Client, member: Client, chat: string, epoch: number): Promise<boolean> {
  const one = await entryOf(admin, chat);
  const other = await entryOf(member, chat);
  return (
    one !== null &&
    other !== null &&
    one.pending === null &&
    !other.stalled &&
    one.state !== null &&
    other.state !== null &&
    one.state.epoch === epoch &&
    other.state.epoch === epoch
  );
}

/** Whether a client holds the epoch of a chat, is not stalled and waits for no commit of its own. */
async function holds(client: Client, chat: string, epoch: number): Promise<boolean> {
  const entry = await entryOf(client, chat);
  return entry !== null && entry.pending === null && !entry.stalled && entry.state !== null && entry.state.epoch === epoch;
}

/** The session of a client for a handler that a test calls beside the gateway. */
function sessionOf(client: Client): Session {
  return {
    id: `session-${client.account}-${client.deviceId}`,
    state: "open",
    account: client.account,
    member: client.deviceId,
    send: () => undefined,
    close: () => undefined,
  };
}

/**
 * The handler of a `commit` frame over the records of the gateway of a test, whose write of the record of the group does
 * not happen: the process stops in that write, so that neither the key packages nor the record of the chat are written back.
 */
async function stoppingAtGroupWrite(harness: Harness): Promise<FrameHandler> {
  const dataKey = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(TEST_DATA_KEY, "base64url")), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const records = value(await openRecordStore(join(harness.dir, "data"), dataKey));
  const devices = value(await openDeviceStore(records, dataKey));
  const groups = openGroupStore(records);
  const stopping: GroupStore = {
    create: (record) => groups.create(record),
    read: (id) => groups.read(id),
    save: () => {
      throw new Error("The gateway stops before the record of the group is written.");
    },
    remove: (id) => groups.remove(id),
    find: (key) => groups.find(key),
  };
  return commitHandler(stopping, openKeyPackagePool(records), openEventLog(records), records, {
    chats: openChatStore(records),
    grants: openGrantStore(records),
    devices,
  });
}

/** The content that sets the timer of a chat. */
function timer(seconds: number): Content {
  return { version: 1, kind: "timer", id: crypto.randomUUID(), timer: null, sentAt: 0, body: { seconds } };
}

test("CHT-34: a report of one device does not stop a chat", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  const all = [a1, a2, a3];
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, all, a1, a2, chat);
  await add(harness, all, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));
  const commits = a1.connection.count("commit");

  // a2 reports a commit that it cannot process. The chat is not broken: the gateway remembers the leaf of a2, and the admin replaces it.
  const reported = await a2.connection.send({ type: "commit_invalid", group_id: chat });
  expect(reported.ok).toBe(true);
  expect(reported.ok && reported.value).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });
  expect(replaceOf(harness, chat)).toEqual(["a2-d1"]);
  await until(harness, all, () => joined(a1, a2, chat, 3), "the commit of the admin and the new welcome of a2");
  expect(a1.connection.count("commit")).toBe(commits + 1);

  // Two more reports in the time of the limit change nothing and cost the admin no commit.
  for (let report = 0; report < 2; report += 1) {
    const again = await a2.connection.send({ type: "commit_invalid", group_id: chat });
    expect(again.ok).toBe(true);
    expect(again.ok && again.value).toEqual({ type: "commit_result", group_id: chat, epoch: 3 });
  }
  expect(replaceOf(harness, chat)).toEqual([]);
  expect(a1.connection.count("commit")).toBe(commits + 1);

  // a1 and a3 exchange two messages, and a2 receives them again.
  value(await chatsOf(a1).send(chat, "from a1"));
  await until(harness, all, () => textsOf(a3).length === 1 && textsOf(a2).length === 1, "the message of a1");
  value(await chatsOf(a3).send(chat, "from a3"));
  await until(harness, all, () => textsOf(a1).length === 2 && textsOf(a2).length === 2, "the message of a3");
  expect(textsOf(a1)).toEqual(["from a1", "from a3"]);
  expect(textsOf(a3)).toEqual(["from a1", "from a3"]);
  expect(textsOf(a2)).toEqual(["from a1", "from a3"]);
  expect(a1.connection.count("commit")).toBe(commits + 1);

  // A member that is no admin makes a commit that removes the leaf of the admin and adds a key package of a stranger whose device has the name
  // of that leaf. The frame reaches the client of the admin without the gateway: the client refuses it, and the stranger is no member.
  const stranger = await localClient("a4", a1.deviceId);
  value(await a3.book.pin("a4", stranger.identity.identityKey, "invited"));
  const state = (await entryOf(a3, chat))?.state;
  if (state === null || state === undefined) throw new Error("The member holds no state of the chat.");
  const made = value(await stranger.engine.keyPackage());
  const forged = value(await a3.engine.change(state, [JSON.stringify({ ...made, account: "a4" })], [a1.deviceId], false));
  const number = ((await entryOf(a1, chat))?.number ?? 0) + 1;
  await a1.connection.inject("event", {
    type: "event",
    group_id: chat,
    number,
    kind: "commit",
    epoch: 4,
    sender: a3.deviceId,
    payload: forged.commit,
  });
  await until(harness, all, () => eventsOf(a1, "chat_broken").length === 1, "the refusal of the admin");
  expect(eventsOf(a1, "chat_broken")[0]?.reason).toBe("commit_refused");
  expect((await entryOf(a1, chat))?.state?.accounts).toEqual(["a1", "a2", "a3"]);

  // The admin reported the commit that it refused, and the leaf of every admin is a leaf to replace: a member replaces it. The admin joins again
  // with the welcome of that member and keeps the state of the chat.
  await until(
    harness,
    all,
    async () => (await holds(a1, chat, 4)) && (await holds(a2, chat, 4)) && (await holds(a3, chat, 4)),
    "the commit of a member and the new welcome of the admin",
  );
  expect(a1.connection.count("commit_invalid")).toBe(1);
  expect(replaceOf(harness, chat)).toEqual([]);
  expect(value(await a1.store.read(`chat/${chat}`))).toContain('"admins":["a1"]');
  expect((await entryOf(a1, chat))?.state?.accounts).toEqual(["a1", "a2", "a3"]);

  // The chat goes on: the admin sends a message that each member receives.
  value(await chatsOf(a1).send(chat, "after the forgery"));
  await until(harness, all, () => textsOf(a2).length === 3 && textsOf(a3).length === 3, "the message after the forgery");
  expect(textsOf(a1)).toEqual(["from a1", "from a3", "after the forgery"]);
});

test("CHT-35 CHT-36: a stalled device joins again", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  const all = [a1, a2, a3];
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, all, a1, a2, chat);
  await add(harness, all, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));

  // a2 stores a message and the timer of the chat.
  value(await chatsOf(a1).send(chat, "before the stall"));
  value(await a1.outbox.send(chat, timer(3600)));
  await until(harness, all, async () => textsOf(a2).length === 1 && (await entryOf(a2, chat))?.timer === 3600, "the message and the timer of a2");
  const stored = keysOf(a2, `message/${chat}/`);

  // The commit of a1 reaches a2 changed: a2 cannot process it, reports it and is stalled.
  let changed = true;
  a2.connection.tamperEvent((frame) => {
    if (!changed || textOf(frame, "kind") !== "commit") return frame;
    changed = false;
    const payload = textOf(frame, "payload") ?? "";
    return { ...frame, payload: `${payload.startsWith("A") ? "B" : "A"}${payload.slice(1)}` };
  });
  const commits = a1.connection.count("commit");
  value(await a1.outbox.commit(chat, [], []));
  await until(
    harness,
    all,
    async () => a2.connection.count("commit_invalid") === 1 && (await entryOf(a2, chat))?.stalled === true,
    "the report of the stalled device",
  );
  a2.connection.tamperEvent((frame) => frame);
  expect(replaceOf(harness, chat)).toEqual(["a2-d1"]);

  // The admin replaces the leaf of a2: a2 cannot process that commit either, and it joins again with the welcome of the commit.
  await until(harness, all, () => joined(a1, a2, chat, 4), "the commit of the admin and the new welcome of a2");
  expect(a1.connection.count("commit")).toBe(commits + 2);
  // The second report, of the commit that replaced the leaf, cost the admin no commit.
  expect(a2.connection.count("commit_invalid")).toBe(2);
  expect(replaceOf(harness, chat)).toEqual([]);
  // The decision of the person, the stored messages and the timer are kept.
  expect(value(await a2.store.read(`chat/${chat}`))).toContain('"accepted":true');
  for (const key of stored) expect(keysOf(a2, `message/${chat}/`)).toContain(key);
  expect((await entryOf(a2, chat))?.timer).toBe(3600);

  // The gateway repeats that welcome: a device that is not stalled keeps its state.
  const welcomes = a2.connection.received.filter((frame) => textOf(frame, "kind") === "welcome");
  const welcome = welcomes[welcomes.length - 1];
  if (welcome === undefined) throw new Error("The device that joined again received no welcome.");
  const before = [await bytesOf(a2, chat), await bytesOf(a3, chat)];
  await a2.connection.inject("event", welcome);
  await a3.connection.inject("event", welcome);
  expect([await bytesOf(a2, chat), await bytesOf(a3, chat)]).toEqual(before);

  // a2 receives the message that the admin sends after the commit, and its message request is not asked again.
  value(await chatsOf(a1).send(chat, "after the join"));
  await until(harness, all, () => textsOf(a2).length === 2 && textsOf(a3).length === 2, "the message after the join");
  expect(textsOf(a2)).toEqual(["before the stall", "after the join"]);
  expect(eventsOf(a2, "chat_request")).toHaveLength(1);

  // The admin is the device that cannot follow: its commit reaches it changed, and it reports that commit.
  let refused = true;
  a1.connection.tamperEvent((frame) => {
    if (!refused || textOf(frame, "kind") !== "commit") return frame;
    refused = false;
    const payload = textOf(frame, "payload") ?? "";
    return { ...frame, payload: `${payload.startsWith("A") ? "B" : "A"}${payload.slice(1)}` };
  });
  value(await a1.outbox.commit(chat, [], []));
  await until(
    harness,
    all,
    async () => a1.connection.count("commit_invalid") === 1 && (await entryOf(a1, chat))?.stalled === true,
    "the report of the stalled admin",
  );
  a1.connection.tamperEvent((frame) => frame);
  expect(replaceOf(harness, chat)).toEqual(["a1-d1"]);

  // The leaf of every admin is a leaf to replace: a member replaces it, and the admin joins again with the welcome of that member. Several
  // members try, and one commit is accepted.
  await until(
    harness,
    all,
    async () => (await holds(a1, chat, 6)) && (await holds(a2, chat, 6)) && (await holds(a3, chat, 6)),
    "the commit of a member and the new welcome of the admin",
  );
  // The admin could not process the commit that replaced its leaf either, and that report cost no commit.
  expect(a1.connection.count("commit_invalid")).toBe(2);
  expect(replaceOf(harness, chat)).toEqual([]);
  // The welcome of a member carries no state of an admin: the admin keeps the state of the chat and sends a message that the members receive.
  expect(value(await a1.store.read(`chat/${chat}`))).toContain('"admins":["a1"]');
  value(await chatsOf(a1).send(chat, "after the member"));
  await until(harness, all, () => textsOf(a2).length === 3 && textsOf(a3).length === 3, "the message after the member");
  expect(textsOf(a1)).toEqual(["before the stall", "after the join", "after the member"]);
});

test("CHT-34: a stop keeps the leaf to replace", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  const all = [a1, a2, a3];
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, all, a1, a2, chat);
  await add(harness, all, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));

  // a2 reports a commit that it cannot process, and the admin replaces its leaf. The frame of the commit does not reach the gateway, and the admin loses its session.
  const commits = a1.connection.count("commit");
  a1.connection.dropNext("commit");
  const reported = await a2.connection.send({ type: "commit_invalid", group_id: chat });
  expect(reported.ok).toBe(true);
  expect(reported.ok && reported.value).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });
  await waitFor(() => a1.connection.count("commit") === commits + 1, "the commit of the admin that replaces the leaf");
  const sent = a1.connection.frames.filter((candidate) => textOf(candidate, "type") === "commit").at(-1);
  if (sent === undefined) throw new Error("The admin sent no commit.");
  const frame: unknown = JSON.parse(JSON.stringify(sent));
  if (typeof frame !== "object" || frame === null) throw new Error("The frame of the commit is not an object.");
  a1.stop();

  // The gateway stops in the write of the record of the group, after the record of the chat was written. The chat is at its epoch, and the leaf of a2 is a leaf to replace.
  const stopped = await stoppingAtGroupWrite(harness);
  const outcome = stopped(sessionOf(a1), frame);
  await outcome.then(
    () => {
      throw new Error("The handler wrote the record of the group.");
    },
    () => undefined,
  );
  expect(replaceOf(harness, chat)).toEqual(["a2-d1"]);
  expect(await holds(a3, chat, 2)).toBe(true);

  // The gateway over the same records: the admin opens its session again and sends its commit again. The key package of the stopped commit is used, and the leaf is still a leaf to replace: a key package that a2 publishes makes the admin replace the leaf.
  await reopen(harness, a1);
  await waitFor(async () => {
    const entry = await entryOf(a1, chat);
    return entry !== null && (entry.pending === null || entry.state?.epoch === 3);
  }, "the answer to the commit that the admin sent again");
  await harness.publish(a2, "kp-after-the-stop");
  await until(harness, all, () => joined(a1, a2, chat, 3), "the new commit of the admin and the new welcome of a2");
  expect(replaceOf(harness, chat)).toEqual([]);

  // The chat goes on: the message of the admin reaches a2 and a3.
  value(await chatsOf(a1).send(chat, "after the stop"));
  await until(harness, all, () => textsOf(a2).length === 1 && textsOf(a3).length === 1, "the message after the stop");
  expect(textsOf(a1)).toEqual(["after the stop"]);
});
