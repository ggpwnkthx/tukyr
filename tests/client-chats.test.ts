/**
 * The chats of the client library, end to end over the real gateway of the
 * test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time.
 *
 * A client of these tests is a client of the fixture with its conversations
 * and its chats. A member that reads its ratchet tree before the admin stored
 * it at the gateway gets it 5 seconds of the clock later: a test that waits
 * for a state moves the clock when the state is not there yet.
 */

import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openChats, type Chats } from "../src/client/chats.ts";
import { openConversations, type Conversations, type Invitations } from "../src/client/conversations.ts";
import type { Contact } from "../src/client/contacts.ts";
import type { Content } from "../src/client/content.ts";
import type { ClientEvent } from "../src/client/inbox.ts";
import { success, type Outcome } from "../src/result.ts";
import { deferred, entryOf, secondDeviceIdentity, startHarness, textOf, value, waitFor, type Client, type Harness } from "./fixtures/client-messages.ts";

/** The name of a chat, which only the members of the chat may read. */
const MARKER = "chat-name-marker";

/** The name of a state of a chat that a member sends, which no application may read. */
const FORGED = "forged-name-marker";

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

/** Opens the session of a client of a test again, with its conversations and its chats. */
async function reopen(harness: Harness, client: Client): Promise<void> {
  await client.start({ beforeOpen: (c) => register(harness, c) });
}

/** The body of the content of an event, for a test that reads a body that is not there yet. */
const NO_BODY: ClientEvent = { kind: "", groupId: "", messageId: null, sender: null, content: null, missing: 0 };

/** The chats of a client of a test. */
function chatsOf(client: Client): Chats {
  const app = apps.get(client);
  if (app === undefined) throw new Error("The client has no chats.");
  return app.chats;
}

/** The conversations of a client of a test. */
function conversationsOf(client: Client): Conversations & Invitations {
  const app = apps.get(client);
  if (app === undefined) throw new Error("The client has no conversations.");
  return app.conversations;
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

/** Adds a member to a chat and waits until the application of the member received the message request. */
async function add(harness: Harness, admin: Client, member: Client, chat: string): Promise<void> {
  value(await chatsOf(admin).members.add(chat, member.account));
  await until(harness, () => eventsOf(member, "chat_request").length === 1, `the message request of ${member.account}`);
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

/**
 * Waits for a state.
 *
 * An event that the inbox keeps for a later attempt is processed again 5 seconds of the clock after its last
 * attempt: the clock moves when the state is not there yet, and the test waits for the state and never for a time.
 */
async function until(harness: Harness, condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await probe(condition, 1000)) return;
    harness.clock.advance(5);
  }
  await waitFor(condition, what);
}

/** The events of a kind that the application of a client received. */
function eventsOf(client: Client, kind: string): ClientEvent[] {
  return client.events.filter((event) => event.kind === kind);
}

/** The body of the content of an event. */
function bodyOf(event: ClientEvent): Record<string, unknown> {
  const body: unknown = event.content?.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("The event has no body.");
  return body as Record<string, unknown>;
}

/** The texts of the events of the kind `text` that the application of a client received. */
function textsOf(client: Client): string[] {
  return eventsOf(client, "text").map((event) => {
    const text = bodyOf(event).text;
    if (typeof text !== "string") throw new Error("The event has no text.");
    return text;
  });
}

/** The contact of an account in the book of a client. */
async function contactOf(client: Client, account: string): Promise<Contact | null> {
  return value(await client.book.read(account));
}

/** The accounts that a client holds for having left a chat. */
async function leftOf(client: Client, chat: string): Promise<string[]> {
  const stored = value(await client.store.read(`chat/${chat}`));
  if (stored === null) return [];
  const parsed: unknown = JSON.parse(stored);
  if (typeof parsed !== "object" || parsed === null || !("left" in parsed) || !Array.isArray(parsed.left)) return [];
  return parsed.left.filter((account): account is string => typeof account === "string");
}

/** The names of the keys of the storage of a client that start with a prefix. */
function keysOf(client: Client, prefix: string): string[] {
  return client.raw.keys().filter((key) => key.startsWith(prefix));
}

/** The types of the frames that a client gave to `send` for a group, without the receipts of the events that it received. */
function framesTo(client: Client, groupId: string): (string | null)[] {
  return client.connection.frames
    .filter((frame) => textOf(frame, "group_id") === groupId && textOf(frame, "type") !== "receipt")
    .map((frame) => textOf(frame, "type"));
}

/** The texts of the files of the data directory of a gateway. */
function filesOf(harness: Harness): string[] {
  const texts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else texts.push(readFileSync(path, "utf8"));
    }
  };
  walk(join(harness.dir, "data"));
  return texts;
}

/** The file of the ratchet tree of an epoch, of which a test holds one for its only chat. */
function treeOf(harness: Harness, epoch: number): { path: string; bytes: Buffer } {
  const dir = join(harness.dir, "data", "ratchet-tree");
  const name = readdirSync(dir).find((entry) => entry.endsWith(`%2F${epoch}`));
  if (name === undefined) throw new Error("The gateway holds no ratchet tree of this epoch.");
  const path = join(dir, name);
  return { path, bytes: Buffer.from(readFileSync(path, "utf8"), "base64url") };
}

test("CHT-19: a changed tree stops the join", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  await know(harness, a1, a2);
  const chat = value(await chatsOf(a1).create("a chat"));

  // The welcome of the first member that the admin adds is the event 2 of the group. It is held until the
  // admin stored the ratchet tree at the gateway.
  const release = deferred();
  a2.connection.holdEvent(2, release.promise);
  value(await chatsOf(a1).members.add(chat, "a2"));
  // One byte of the stored tree is changed, and the member reads it.
  const tree = treeOf(harness, 1);
  const changed = Buffer.from(tree.bytes);
  changed[Math.floor(changed.length / 2)] = (changed[Math.floor(changed.length / 2)] ?? 0) ^ 1;
  writeFileSync(tree.path, changed.toString("base64url"));
  release.resolve();

  await waitFor(() => eventsOf(a2, "chat_tree").length === 1, "the report of a tree that does not fit");
  expect(eventsOf(a2, "chat_tree")[0]?.reason).toBe("tree");
  expect(eventsOf(a2, "chat_request")).toEqual([]);
  expect(await entryOf(a2, chat)).toBeNull();
  expect(keysOf(a2, "message/")).toEqual([]);

  // The event is kept for a later attempt: the tree is put back, and 5 seconds of the clock later the member joins.
  writeFileSync(tree.path, tree.bytes.toString("base64url"));
  harness.clock.advance(5);
  await until(harness, () => eventsOf(a2, "chat_request").length === 1, "the message request of the member");
  expect(eventsOf(a2, "chat_tree")).toHaveLength(1);
  expect(await entryOf(a2, chat)).not.toBeNull();

  // The last account of a chat adds a member again. The tree of its commit holds one leaf, whose parent hash is empty.
  const a3 = await client(harness, "a3");
  const a4 = await client(harness, "a4");
  await know(harness, a1, a3);
  await know(harness, a1, a4);
  const alone = value(await chatsOf(a1).create("a chat of one account"));
  await add(harness, a1, a3, alone);
  await add(harness, a1, a4, alone);
  value(await chatsOf(a3).members.decide(alone, false));
  value(await chatsOf(a4).members.decide(alone, false));
  await until(harness, async () => (await leftOf(a1, alone)).length === 2, "the two accounts that left");
  value(await chatsOf(a1).send(alone, "alone"));
  expect(value(await a1.inbox.state(alone))?.accounts).toEqual(["a1"]);
  value(await chatsOf(a1).members.add(alone, "a3"));

  await until(harness, () => eventsOf(a3, "chat_request").length === 2, "the second message request of the member");
  expect(eventsOf(a3, "chat_request").map((event) => event.sender)).toEqual(["a1", "a1"]);
  expect(eventsOf(a3, "chat_tree")).toEqual([]);
});

test("CHT-22 CHT-23: the name reaches only the members", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create(MARKER));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);

  // The application of the new member receives the name and the roles, in the new epoch.
  await until(harness, () => eventsOf(a3, "chat_state").length === 1, "the state of the chat");
  const state = eventsOf(a3, "chat_state")[0];
  expect(state?.sender).toBe("a1");
  expect(bodyOf(state ?? NO_BODY)).toEqual({
    groupId: chat,
    name: MARKER,
    admins: ["a1"],
    postPolicy: "everyone",
    members: ["a1", "a2", "a3"],
    left: [],
    accepted: false,
  });
  expect(value(await a3.store.read(`chat/${chat}`))).toContain(MARKER);

  // No frame of a client and no file of the gateway holds the name.
  for (const member of [a1, a2, a3]) expect(JSON.stringify(member.connection.frames)).not.toContain(MARKER);
  expect(filesOf(harness).filter((text) => text.includes(MARKER))).toEqual([]);
  expect(harness.logs().join("\n")).not.toContain(MARKER);
});

test("CHT-24 CHT-25: a chat is a message request", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  await know(harness, a1, a2);
  const chat = value(await chatsOf(a1).create("a request"));
  await add(harness, a1, a2, chat);

  expect(eventsOf(a2, "chat_request").map((event) => [event.groupId, event.sender])).toEqual([[chat, "a1"]]);

  // The messages of the chat wait for the decision.
  value(await chatsOf(a1).send(chat, "before the decision"));
  await until(harness, () => keysOf(a2, `message/${chat}/`).length === 2, "the stored messages of the chat");
  expect(textsOf(a2)).toEqual([]);

  value(await chatsOf(a2).members.decide(chat, false));
  expect(a2.connection.countSent("chat_leave")).toBe(1);
  expect(keysOf(a2, `message/${chat}/`)).toEqual([]);
  expect(keysOf(a2, `group/${chat}`)).toEqual([]);
  expect(keysOf(a2, `chat/${chat}`)).toEqual([]);
  expect(await entryOf(a2, chat)).toBeNull();
});

test("CHT-26: an admin introduces a member", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  const a4 = await client(harness, "a4");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);

  // The admin a1, whom a2 knows, added a3: a2 holds a3 as introduced, and a3 holds a2 as introduced.
  await until(harness, async () => (await contactOf(a2, "a3")) !== null, "the contact of the new member");
  expect((await contactOf(a2, "a3"))?.state).toBe("introduced");
  expect((await contactOf(a3, "a2"))?.state).toBe("introduced");

  // The account a4, which a2 does not know, adds a2 to a chat of its own: a2 refuses the commit.
  value(await a4.book.pin("a2", a2.identity.identityKey, "invited"));
  const granted = await harness.call(a2, "PUT", `/v1/accounts/a2/grants/a4`);
  expect(granted.status).toBe(200);
  const other = value(await chatsOf(a4).create("another chat"));
  expect((await chatsOf(a4).members.add(other, "a2")).ok).toBe(true);

  await until(harness, () => eventsOf(a2, "chat_broken").length === 1, "the report of the refused commit");
  expect(eventsOf(a2, "chat_broken").map((event) => [event.groupId, event.reason])).toEqual([[other, "unknown_member"]]);
  expect(await entryOf(a2, other)).toBeNull();
  expect(keysOf(a2, `message/${other}/`)).toEqual([]);
  expect(await contactOf(a2, "a4")).toBeNull();
});

test("CHT-27: a pending removal comes before the message", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));

  // a3 leaves the chat: its leaf is a pending removal for the members that stay.
  value(await chatsOf(a3).members.decide(chat, false));
  await until(harness, async () => (await leftOf(a2, chat)).includes("a3"), "the pending removal of the account that left");

  value(await chatsOf(a2).send(chat, "after the leave"));
  expect(framesTo(a2, chat)).toEqual(["commit", "publish"]);
  await until(harness, () => textsOf(a1).length === 1, "the text of the member that stayed");
  expect(textsOf(a1)).toEqual(["after the leave"]);
  // The account that left holds no message of the chat.
  expect(keysOf(a3, `message/${chat}/`)).toEqual([]);

  /**
   * Runs `call` for the winner and for the loser of a race, as two members that act at the same moment after an account left.
   *
   * The winner waits for the answer of its commit, and the event of that commit is held at the connection of the loser: the loser reads the
   * members of the chat before the commit of the winner, and the gateway refuses its own commit. The event is released when the loser sent
   * its commit, so that it processes the commit of the winner and looks at the leaves again.
   */
  const race = async (winner: Client, loser: Client, call: (client: Client) => Promise<Outcome<unknown>>): Promise<void> => {
    const answer = deferred();
    const release = deferred();
    const commitsOfWinner = winner.connection.countSent("commit");
    const commitsOfLoser = loser.connection.countSent("commit");
    const entry = await entryOf(loser, chat);
    winner.connection.holdAnswer("commit", answer.promise);
    loser.connection.holdEvent((entry?.number ?? 0) + 1, release.promise);
    const winning = call(winner);
    await waitFor(() => winner.connection.countSent("commit") > commitsOfWinner, "the commit of the winner");
    const losing = call(loser);
    await waitFor(() => loser.connection.countSent("commit") > commitsOfLoser, "the commit of the loser");
    release.resolve();
    answer.resolve();
    value(await winning);
    value(await losing);
  };

  // a4 leaves the chat, and a1 and a2 send a message at the same moment: both commit the removal of the leaf of a4. The gateway takes the
  // commit of a1, and a2 sends its message after it processed that commit.
  const a4 = await client(harness, "a4");
  await know(harness, a1, a4);
  await add(harness, a1, a4, chat);
  value(await chatsOf(a4).members.decide(chat, true));
  value(await chatsOf(a4).members.decide(chat, false));
  await until(
    harness,
    async () => (await leftOf(a1, chat)).includes("a4") && (await leftOf(a2, chat)).includes("a4"),
    "the leave of the second account",
  );
  await race(a1, a2, (member) => chatsOf(member).send(chat, member === a1 ? "from the admin" : "from the member"));
  // Each member receives the message of the other one, beside the messages of its own.
  await until(harness, () => textsOf(a1).length === 3 && textsOf(a2).length === 3, "the texts of the two members");
  expect(textsOf(a1)).toContain("from the member");
  expect(textsOf(a2)).toContain("from the admin");

  // a5 leaves the chat, and the member a2 and the admin a1 remove its account at the same moment: the admin loses the race.
  const a5 = await client(harness, "a5");
  await know(harness, a1, a5);
  await add(harness, a1, a5, chat);
  value(await chatsOf(a5).members.decide(chat, true));
  value(await chatsOf(a5).members.decide(chat, false));
  await until(
    harness,
    async () => (await leftOf(a1, chat)).includes("a5") && (await leftOf(a2, chat)).includes("a5"),
    "the leave of the third account",
  );
  await race(a2, a1, (member) => chatsOf(member).members.remove(chat, "a5"));
  for (const member of [a1, a2]) expect(member.connection.count("commit_invalid")).toBe(0);

  // The member a2 sends the content that says that it leaves, without the frame that tells the gateway: the clients hold a2 for an account
  // that left, and the gateway holds it for a member.
  const a6 = await client(harness, "a6");
  await know(harness, a1, a6);
  await add(harness, a1, a6, chat);
  value(await chatsOf(a6).members.decide(chat, true));
  const said: Content = { version: 1, kind: "chat_leave", id: "said", timer: null, sentAt: harness.clock.now(), body: {} };
  expect((await a2.outbox.send(chat, said)).ok).toBe(true);
  await until(harness, async () => (await leftOf(a6, chat)).includes("a2"), "the account that said that it left");

  // a2 holds itself for an account that left as well: it sends a text, which the member receives, and it gets no right from its own content.
  await until(harness, async () => (await leftOf(a2, chat)).includes("a2"), "the account that said it left for itself");
  expect(await leftOf(a2, chat)).toEqual(["a2"]);
  value(await chatsOf(a2).send(chat, "from the account that said it left"));
  // The member a6 sends a message: the gateway refuses the removal of the leaf of a2, which did not leave there, and the message goes out without it.
  value(await chatsOf(a6).send(chat, "beside the account that said it left"));
  await until(
    harness,
    () => textsOf(a1).includes("beside the account that said it left") && textsOf(a6).includes("from the account that said it left"),
    "the texts of the two members",
  );
  // The leaf of a2 stays pending for the next attempt, and a member that asks for its removal gets the refusal of the gateway.
  expect(await leftOf(a6, chat)).toContain("a2");
  const removal = await chatsOf(a6).members.remove(chat, "a2");
  if (removal.ok || removal.kind !== "failure") throw new Error("The removal of the account that did not leave is no failure.");
  expect(removal.reason).toBe("forbidden");

  // The admin a1 sends the same content: every client holds a chat whose only admin left. Its members still read and send, and the admin
  // gets no right from it.
  const a7 = await client(harness, "a7");
  await know(harness, a1, a7);
  expect((await a1.outbox.send(chat, { ...said, id: "said-admin" })).ok).toBe(true);
  await until(
    harness,
    async () => (await leftOf(a6, chat)).includes("a1") && (await leftOf(a1, chat)).includes("a1"),
    "the admin that said that it left",
  );
  value(await chatsOf(a6).send(chat, "beside the admin that said it left"));
  await until(harness, () => textsOf(a1).includes("beside the admin that said it left"), "the text beside the admin that said it left");
  // The admin that said it left adds no account any more.
  const added = await chatsOf(a1).members.add(chat, "a7");
  if (added.ok || added.kind !== "failure") throw new Error("The account that said it left adds an account.");
  expect(added.reason).toBe("forbidden");
  // A commit that a1 sends without its rule is refused by the member, which names the account.
  const state = { groupId: chat, name: "a chat", admins: ["a1"], postPolicy: "everyone", accepted: true };
  value(await a1.outbox.commit(chat, ["a7"], [], [], () => Promise.resolve(success(state))));
  await until(harness, () => eventsOf(a6, "chat_broken").length === 1, "the report of the commit of the admin that said it left");
  expect(eventsOf(a6, "chat_broken").map((event) => [event.sender, event.reason])).toEqual([["a1", "commit_refused"]]);
});

test("LIB-25: a blocked account is silent in a chat", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));

  value(await conversationsOf(a1).block("a2"));
  const receipts = a1.connection.count("receipt");
  value(await chatsOf(a2).send(chat, "from the blocked account"));

  // The third account receives the message, and the application of the account that blocked receives nothing.
  await until(harness, () => textsOf(a3).length === 1, "the text of the third account");
  expect(textsOf(a3)).toEqual(["from the blocked account"]);
  expect(textsOf(a1)).toEqual([]);
  // The frames of the account that blocked are the frames of a message that it received: the receipt, and no report.
  await until(harness, () => a1.connection.count("receipt") > receipts, "the receipt of the message");
  expect(framesTo(a1, chat)).not.toContain("commit_invalid");
});

test("CHT-29 CHT-30 CHT-31: a member that was not connected follows a leave", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  const a4 = await client(harness, "a4");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  await know(harness, a1, a4);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);
  await add(harness, a1, a4, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));
  value(await chatsOf(a4).members.decide(chat, true));
  // a4 got the welcome and the state of the chat.
  await until(harness, () => a4.connection.count("receipt") === 2, "the events of the chat");

  // The session of a4 is closed: a3 leaves the chat, and a2 sends a message, whose commit removes the leaf of a3.
  a4.stop();
  value(await chatsOf(a3).members.decide(chat, false));
  // a2 reads the message of the leave, which the gateway delivers with its next delivery.
  await until(harness, async () => (await leftOf(a2, chat)).includes("a3"), "the leave of the account");
  value(await chatsOf(a2).send(chat, "after the leave"));
  await until(harness, () => textsOf(a1).length === 1, "the text of the member that stayed");
  expect(framesTo(a2, chat)).toEqual(["commit", "publish"]);

  // a4 opens its session again. No frame of the gateway names a3 for it: the message of the leave comes first, and the commit after it.
  await reopen(harness, a4);
  await until(harness, () => textsOf(a4).length === 1, "the text of the member that was not connected");
  expect(textsOf(a4)).toEqual(["after the leave"]);
  // The application learns about the leave from the state of the chat, which names the account that left until the commit
  // removed its leaf, and the leave is no message of the chat.
  expect(eventsOf(a4, "chat_state").map((event) => bodyOf(event).left)).toEqual([["a3"], []]);
  expect(await leftOf(a4, chat)).toEqual([]);
  expect(eventsOf(a4, "chat_leave")).toEqual([]);
  // The account that left holds no message of the chat, and no member refused the commit.
  expect(keysOf(a3, `message/${chat}/`)).toEqual([]);
  for (const member of [a1, a2, a4]) expect(member.connection.count("commit_invalid")).toBe(0);
});

test("CHT-32: a new member knows the chat state at once", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  const a5 = await client(harness, "a5");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  await know(harness, a1, a5);
  const chat = value(await chatsOf(a1).create(MARKER));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));

  // a2 is the second admin of the chat.
  value(await chatsOf(a1).update({ groupId: chat, name: MARKER, admins: ["a1", "a2"], postPolicy: "everyone", accepted: true }));
  await until(
    harness,
    () =>
      eventsOf(a2, "chat_state").some((event) => {
        const admins: unknown = bodyOf(event).admins;
        return Array.isArray(admins) && admins.length === 2;
      }),
    "the second admin",
  );

  // a1 adds a5, and the state of the chat that it sends after its commit is lost: the welcome of the commit holds the name.
  a1.connection.dropNext("publish");
  const added = await chatsOf(a1).members.add(chat, "a5");
  expect(added.ok).toBe(false);
  await until(harness, () => eventsOf(a5, "chat_request").length === 1, "the message request of the new member");
  expect(value(await a5.store.read(`chat/${chat}`))).toContain(MARKER);
  expect(eventsOf(a5, "chat_state")).toEqual([]);

  // The member a3 sends a state of the chat, which only an admin may change. No event of an application carries it, and the state that is stored stays.
  const receiptsOfA1 = a1.connection.count("receipt");
  const receiptsOfA5 = a5.connection.count("receipt");
  const forged: Content = {
    version: 1,
    kind: "chat_state",
    id: "forged",
    timer: null,
    sentAt: harness.clock.now(),
    body: { groupId: chat, name: FORGED, admins: ["a3"], postPolicy: "everyone" },
  };
  expect((await a3.outbox.send(chat, forged)).ok).toBe(true);
  await until(
    harness,
    () => a1.connection.count("receipt") > receiptsOfA1 && a5.connection.count("receipt") > receiptsOfA5,
    "the receipts of the state that was refused",
  );
  for (const member of [a1, a5]) {
    expect(member.events.filter((event) => JSON.stringify(event).includes(FORGED))).toEqual([]);
    expect(keysOf(member, `message/${chat}/a3/`)).toEqual([]);
    expect(value(await member.store.read(`chat/${chat}`))).not.toContain(FORGED);
  }

  // The second admin removes a3: a5 applies the commit, and its state of the chat names the two admins and the name.
  value(await chatsOf(a2).members.remove(chat, "a3"));
  await until(harness, () => eventsOf(a5, "chat_state").length === 1, "the state of the chat after the commit");
  const state = eventsOf(a5, "chat_state")[0];
  expect(state?.sender).toBe("a2");
  expect(bodyOf(state ?? NO_BODY)).toEqual({
    groupId: chat,
    name: MARKER,
    admins: ["a1", "a2"],
    postPolicy: "everyone",
    members: ["a1", "a2", "a5"],
    left: [],
    accepted: false,
  });
  expect(eventsOf(a5, "chat_broken")).toEqual([]);
  expect(a5.connection.count("commit_invalid")).toBe(0);
});

test("CHT-33: an admin replaces the leaf of a replaced device", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));

  // a2 sends a message before the replacement.
  value(await chatsOf(a2).send(chat, "before the replacement"));
  await until(harness, () => textsOf(a1).length === 1, "the text before the replacement");

  // a3 replaces its device: the new device holds the identity key of the account, and the old device is removed at the gateway.
  const next = await harness.client("a3", "a3-d2", { identity: await secondDeviceIdentity(a3), beforeOpen: (c) => register(harness, c) });
  value(await next.book.pin("a1", a1.identity.identityKey, "invited"));
  a3.stop();
  const removed = await harness.call(a3, "DELETE", `/v1/devices/${a3.deviceId}`);
  expect(removed.status).toBe(200);

  // The admin commits the replacement by itself: the new device joins the chat.
  await until(harness, () => eventsOf(next, "chat_request").length === 1, "the message request of the new device");
  value(await chatsOf(next).members.decide(chat, true));

  // a2 sends a message after the replacement: the new device receives it, and it received nothing before it.
  value(await chatsOf(a2).send(chat, "after the replacement"));
  await until(harness, () => textsOf(next).length === 1, "the text after the replacement");
  expect(textsOf(next)).toEqual(["after the replacement"]);
  // A replaced device is no account that left: a2 sent its two messages, and no commit of a2 removed a leaf.
  expect(await leftOf(a2, chat)).toEqual([]);
  expect(framesTo(a2, chat)).not.toContain("commit");
  for (const member of [a1, a2, next]) expect(member.connection.count("commit_invalid")).toBe(0);
});

test("CHT-40: the committer of a refused commit is named", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));
  // a3 leaves the chat: its leaf is still in the group, and a member may remove it.
  value(await chatsOf(a3).members.decide(chat, false));
  await until(harness, async () => (await leftOf(a2, chat)).includes("a3"), "the leave of a3");

  // The member a2 sends a commit whose payload removes the leaf of the admin a1, and whose frame names the leaf of a3, which left.
  // The gateway accepts the frame, and the clients refuse the commit.
  a2.connection.tamperEvent((frame) => {
    if (textOf(frame, "kind") !== "commit") return frame;
    const payload = textOf(frame, "payload") ?? "";
    const at = Math.floor(payload.length / 2);
    return { ...frame, payload: payload.slice(0, at) + (payload.charAt(at) === "A" ? "B" : "A") + payload.slice(at + 1) };
  });
  const state = value(await a2.inbox.state(chat));
  if (state === null) throw new Error("The member holds no state of the chat.");
  const made = value(await a2.engine.change(state, [], [a1.deviceId], false));
  const sent = value(
    await a2.connection.send({
      type: "commit",
      group_id: chat,
      epoch: state.epoch,
      sender: a2.deviceId,
      proposals: [{ kind: "remove", leaf: a3.deviceId, key_package: null, account: "a3" }],
      payload: made.commit,
    }),
  );
  expect(textOf(sent, "type")).toBe("commit_result");

  // The application of a1 is told that the commit of a2 was refused, and it names a2.
  await until(harness, () => eventsOf(a1, "chat_broken").length === 1, "the report of the refused commit");
  expect(eventsOf(a1, "chat_broken").map((event) => [event.groupId, event.sender, event.reason])).toEqual([[chat, "a2", "commit_refused"]]);
  // The payload that a2 reads is changed on its way: no account is named for a commit that does not decrypt.
  await until(harness, () => eventsOf(a2, "chat_broken").length === 1, "the report of the commit that does not decrypt");
  expect(eventsOf(a2, "chat_broken").map((event) => [event.sender, event.reason])).toEqual([[null, "decrypt"]]);
});

test("CHT-38: a removed account comes back", async () => {
  const harness = await start();
  const a1 = await client(harness, "a1");
  const a2 = await client(harness, "a2");
  const a3 = await client(harness, "a3");
  await know(harness, a1, a2);
  await know(harness, a1, a3);
  const chat = value(await chatsOf(a1).create("a chat"));
  await add(harness, a1, a2, chat);
  await add(harness, a1, a3, chat);
  value(await chatsOf(a2).members.decide(chat, true));
  value(await chatsOf(a3).members.decide(chat, true));
  value(await chatsOf(a1).send(chat, "before the removal"));
  await until(harness, () => textsOf(a3).length === 1, "the text before the removal");
  // The application of a3 stored the state of the chat that a1 sent after it added a3, and the text.
  const stored = keysOf(a3, `message/${chat}/`).length;
  expect(stored).toBe(2);

  // A message of a3 is lost on its way to the gateway: it is still unsent when the admin removes a3.
  a3.connection.dropNext("publish");
  expect((await chatsOf(a3).send(chat, "lost")).ok).toBe(false);

  // The admin removes a3: the application of a3 is told, and the chat is over for a3.
  value(await chatsOf(a1).members.remove(chat, "a3"));
  await until(harness, () => eventsOf(a3, "chat_removed").length === 1, "the removal of the account");
  expect(eventsOf(a3, "chat_removed").map((event) => [event.groupId, event.sender])).toEqual([[chat, "a1"]]);
  const calls = [
    chatsOf(a3).send(chat, "after the removal"),
    chatsOf(a3).members.add(chat, "a2"),
    chatsOf(a3).members.remove(chat, "a2"),
    chatsOf(a3).members.decide(chat, true),
  ];
  for (const call of calls) {
    const outcome = await call;
    if (outcome.ok || outcome.kind !== "failure") throw new Error("The call of the removed account is no failure.");
    expect(outcome.reason).toBe("removed");
  }
  // The message that a3 could not send is failed, and the text that the application stored is still there.
  expect((await entryOf(a3, chat))?.outgoing).toEqual([]);
  expect(keysOf(a3, `outgoing/${chat}/`)).toEqual([]);
  expect(keysOf(a3, `message/${chat}/`)).toHaveLength(stored);
  expect(textsOf(a3)).toEqual(["before the removal"]);

  // The person clears the chat from the list: the library deletes what it holds of the chat, and no frame goes out.
  value(await chatsOf(a3).members.decide(chat, false));
  expect(a3.connection.count("chat_leave")).toBe(0);
  expect(keysOf(a3, `message/${chat}/`)).toEqual([]);
  expect(keysOf(a3, `chat/${chat}`)).toEqual([]);
  expect(keysOf(a3, `outgoing/${chat}/`)).toEqual([]);

  // A welcome that the gateway repeats does not bring the account back.
  const welcome = a3.connection.received.find((frame) => textOf(frame, "kind") === "welcome");
  if (welcome === undefined) throw new Error("The member received no welcome.");
  await a3.connection.inject("event", welcome);
  expect(eventsOf(a3, "chat_request")).toHaveLength(1);
  expect(keysOf(a3, `chat/${chat}`)).toEqual([]);
  expect((await entryOf(a3, chat))?.removed).toBe(true);

  // The admin adds a3 again: a new message request, which waits for the decision of the person.
  value(await chatsOf(a1).members.add(chat, "a3"));
  await until(harness, () => eventsOf(a3, "chat_request").length === 2, "the second message request of the account");
  expect(eventsOf(a3, "chat_request").map((event) => event.sender)).toEqual(["a1", "a1"]);
  value(await chatsOf(a1).send(chat, "after the return"));
  await until(harness, () => keysOf(a3, `message/${chat}/`).length === 2, "the message that waits for the decision");
  // The application received the first text before the person cleared the chat; the second one waits for the decision.
  expect(textsOf(a3)).toEqual(["before the removal"]);
  value(await chatsOf(a3).members.decide(chat, true));
  await until(harness, () => textsOf(a3).length === 2, "the text after the return");
  expect(textsOf(a3)).toEqual(["before the removal", "after the return"]);

  // An account that left by itself holds no chat any more: a welcome is a new message request for it as well.
  const a4 = await client(harness, "a4");
  await know(harness, a1, a4);
  await add(harness, a1, a4, chat);
  value(await chatsOf(a4).members.decide(chat, false));
  await until(harness, async () => (await leftOf(a1, chat)).includes("a4"), "the leave of the account that left");
  value(await chatsOf(a1).members.add(chat, "a4"));
  await until(harness, () => eventsOf(a4, "chat_request").length === 2, "the second message request of the account that left");
});
