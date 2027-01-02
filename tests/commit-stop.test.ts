/**
 * A stop of the gateway at each write of a commit, end to end over the real
 * gateway of the test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time, except for the ticks of the
 * timers of the runtime, which read that clock.
 *
 * The commit of the first test is handled by the handler of the real modules
 * over the records of the data directory of the gateway, in a worker
 * (`tests/fixtures/stopping-commit.ts`): its record store stops for ever at
 * the nth write or removal, as a process that is killed holds nothing. No
 * gateway listens while it runs. A new gateway is then started over the same
 * data directory, and the clients open their sessions again.
 *
 * A client of a conversation is a client of the fixture, and a client of a
 * chat is a client of the fixture with its chats. A member that reads its
 * ratchet tree before the admin stored it at the gateway gets it 5 seconds of
 * the clock later: a test that waits for a state moves the clock when the
 * state is not there yet, after each frame that a client sent has its answer.
 */

import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openChatStore } from "../src/chats/chats.ts";
import { openChats, type Chats } from "../src/client/chats.ts";
import { openConversations, type Conversations, type Invitations } from "../src/client/conversations.ts";
import type { ClientEvent } from "../src/client/inbox.ts";
import { openEventLog, type GroupEvent } from "../src/groups/events.ts";
import { openGroupStore } from "../src/groups/groups.ts";
import { openRecordStore } from "../src/store/records.ts";
import { TEST_DATA_KEY } from "./fixtures/env.ts";
import {
  entryOf,
  numberOf,
  startHarness,
  textOf,
  value,
  waitFor,
  type Client,
  type Harness,
  type HarnessOptions,
} from "./fixtures/client-messages.ts";
import type { StopReport } from "./fixtures/stopping-commit.ts";

/** The milliseconds after which a test that waits for a state gives up. */
const TEST_MS = 120_000;

/** The largest number of writes and removals of a commit that a test stops at. */
const MOST_WRITES = 15;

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
async function start(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await startHarness({}, options);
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

/** A client of a test: a device of an account. */
function client(harness: Harness, account: string): Promise<Client> {
  return harness.client(account, `${account}-d1`);
}

/** The chats of a client of a test. */
function chatsOf(client: Client): Chats {
  const app = apps.get(client);
  if (app === undefined) throw new Error("The client has no chats.");
  return app.chats;
}

/** Opens the session of a client of a test again, with its chats when the test needs them. */
async function reopen(harness: Harness, client: Client, chats = false): Promise<void> {
  client.stop();
  const previous = apps.get(client);
  if (previous !== undefined) {
    previous.chats.close();
    previous.conversations.close();
    apps.delete(client);
  }
  await client.start(chats ? { beforeOpen: (c) => register(harness, c) } : {});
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

/** Whether a client holds the epoch of a group, is not stalled and waits for no commit of its own. */
async function holds(client: Client, groupId: string, epoch: number): Promise<boolean> {
  const entry = await entryOf(client, groupId);
  return entry !== null && entry.pending === null && !entry.stalled && entry.state !== null && entry.state.epoch === epoch;
}

/** The last frame of a client of the type `commit`. */
function commitFrameOf(client: Client): Record<string, unknown> {
  const frame = client.connection.frames.filter((candidate) => textOf(candidate, "type") === "commit").at(-1);
  if (frame === undefined) throw new Error("The client sent no commit.");
  return frame as Record<string, unknown>;
}

/** The last answer of a client to a frame of the type `commit`. */
function commitAnswerOf(client: Client): Record<string, unknown> | undefined {
  return client.connection.answers.filter((answer) => textOf(answer, "type") === "commit_result").at(-1) as Record<string, unknown> | undefined;
}

/** The `event` frames of a kind and an epoch that the session of a client received. */
function eventsOf(client: Client, groupId: string, kind: string, epoch: number): Record<string, unknown>[] {
  return client.connection.received.filter(
    (frame) => textOf(frame, "group_id") === groupId && textOf(frame, "kind") === kind && numberOf(frame, "epoch") === epoch,
  );
}

/**
 * Opens the sessions of two clients of a test again and ends the sessions of
 * the other clients: the gateway of a restart is a new process for a client,
 * whose session of the one before is gone.
 */
async function sessionsOf(harness: Harness, people: Client[], first: Client, second: Client, chats: boolean): Promise<void> {
  for (const client of people) {
    if (client !== first && client !== second) client.stop();
  }
  await reopen(harness, first, chats);
  await reopen(harness, second, chats);
}

/**
 * Handles the commit of a frame in a worker whose record store stops for ever
 * at the nth write or removal, while no gateway listens.
 */
function stopCommit(harness: Harness, stopAt: number, client: Client, frame: object): Promise<StopReport> {
  const worker = new Worker(new URL("./fixtures/stopping-commit.ts", import.meta.url).href);
  return new Promise<StopReport>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<StopReport>): void => {
      resolve(event.data);
      void worker.terminate();
    };
    worker.onerror = (event: ErrorEvent): void => {
      reject(new Error(`The worker of the commit failed: ${event.message}`));
      void worker.terminate();
    };
    worker.postMessage({ dir: harness.dir, stopAt, frame, account: client.account, member: client.deviceId });
  });
}

/** The key package that the add proposal of a commit adds, with its account. */
function addedKeyPackage(frame: Record<string, unknown>): { id: string; account: string } {
  const proposals = frame.proposals;
  if (!Array.isArray(proposals)) throw new Error("The commit of the test has no proposals.");
  for (const entry of proposals) {
    if (!isRecord(entry) || entry.kind !== "add") continue;
    if (typeof entry.key_package !== "string" || typeof entry.account !== "string") throw new Error("The add proposal of the test names no key package.");
    return { id: entry.key_package, account: entry.account };
  }
  throw new Error("The commit of the test adds no member.");
}

/** The records of the data directory that a commit of a group changes. */
interface Stored {
  epoch: number;
  members: string[];
  events: GroupEvent[];
  /** The pending events of the group, as `account/member/number/kind`. */
  pending: string[];
  journal: boolean;
  /** The state of the key package that the commit adds. */
  keyPackage: string;
  /** The accounts of the record of the chat, or `null` for a group without one. */
  chat: string[] | null;
}

/** Reads the records of the data directory that the commit of a frame changes. */
async function stored(harness: Harness, groupId: string, frame: Record<string, unknown>): Promise<Stored> {
  const dataKey = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(TEST_DATA_KEY, "base64url")), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const records = value(await openRecordStore(join(harness.dir, "data"), dataKey));
  const group = value(await openGroupStore(records).read(groupId));
  const events = value(await openEventLog(records).of(groupId));

  const pending: string[] = [];
  for (const id of value(await records.list("pending-event"))) {
    const parts = id.split("/");
    if (parts.length !== 4 || parts[2] !== groupId) continue;
    const parsed: unknown = JSON.parse(value(await records.read("pending-event", id)));
    if (!isRecord(parsed) || typeof parsed.kind !== "string") throw new Error("A pending event of the test is not a pending event.");
    pending.push(`${parts[0]}/${parts[1]}/${parts[3]}/${parsed.kind}`);
  }

  const added = addedKeyPackage(frame);
  const item: unknown = JSON.parse(value(await records.read("key-package", `${added.account}/${added.id}`)));
  if (!isRecord(item) || typeof item.state !== "string") throw new Error("The key package of the test is not a key package.");

  const chat = await openChatStore(records).read(groupId);
  if (!chat.ok && !(chat.kind === "failure" && chat.reason === "not_found")) throw new Error("The record of the chat of the test cannot be read.");
  return {
    epoch: group.epoch,
    members: group.members,
    events,
    pending,
    journal: (await records.read("commit-journal", groupId)).ok,
    keyPackage: item.state,
    chat: chat.ok ? chat.value.accounts : null,
  };
}

/** Checks the records of a commit that is complete: one commit event, one welcome, one pending event of each, and no journal. */
function expectComplete(state: Stored, committer: Client, member: Client, frame: Record<string, unknown>): void {
  expect(state.epoch).toBe(1);
  expect(state.members).toEqual([committer.deviceId, member.deviceId]);
  expect(state.journal).toBe(false);
  expect(state.keyPackage).toBe("used");

  const commits = state.events.filter((event) => event.kind === "commit");
  const welcomes = state.events.filter((event) => event.kind === "welcome");
  expect(commits).toHaveLength(1);
  expect(welcomes).toHaveLength(1);
  const commit = commits[0];
  const welcome = welcomes[0];
  if (commit === undefined || welcome === undefined) throw new Error("The commit of the test has no event.");
  expect(commit).toMatchObject({ epoch: 1, sender: committer.deviceId, payload: frame.payload });
  expect(welcome).toMatchObject({ epoch: 1, sender: committer.deviceId });
  // No number is used twice, and the commit comes before its welcome.
  expect(new Set(state.events.map((event) => event.number)).size).toBe(state.events.length);
  expect(welcome.number).toBeGreaterThan(commit.number);
  expect([...state.pending].sort()).toEqual(
    [`${committer.account}/${committer.deviceId}/${commit.number}/commit`, `${member.account}/${member.deviceId}/${welcome.number}/welcome`].sort(),
  );
}

/** Checks the records of a commit that changed nothing. */
function expectUnchanged(state: Stored, committer: Client): void {
  expect(state.epoch).toBe(0);
  expect(state.members).toEqual([committer.deviceId]);
  expect(state.journal).toBe(false);
  expect(state.keyPackage).toBe("taken");
  expect(state.events).toEqual([]);
  expect(state.pending).toEqual([]);
}

/** Checks what the sessions of the members received of the commit: the committer its event one time, the new member its welcome one time. */
function expectReceived(committer: Client, member: Client, groupId: string): void {
  const commits = eventsOf(committer, groupId, "commit", 1);
  const welcomes = eventsOf(member, groupId, "welcome", 1);
  expect(commits).toHaveLength(1);
  expect(welcomes).toHaveLength(1);
  expect(eventsOf(member, groupId, "commit", 1)).toHaveLength(0);
  expect(eventsOf(committer, groupId, "welcome", 1)).toHaveLength(0);
  expect(numberOf(commits[0] ?? {}, "number")).not.toBe(numberOf(welcomes[0] ?? {}, "number"));
  for (const client of [committer, member]) {
    const numbers = client.connection.received.filter((frame) => textOf(frame, "group_id") === groupId).map((frame) => numberOf(frame, "number"));
    expect(new Set(numbers).size).toBe(numbers.length);
  }
}

/**
 * Stops the gateway, handles the commit of a frame while no gateway listens,
 * starts a new gateway over the same data directory and checks the records
 * that it finds: the commit is complete, or nothing was changed.
 */
async function restartAfter(
  harness: Harness,
  clients: Client[],
  committer: Client,
  groupId: string,
  frame: Record<string, unknown>,
  stopAt: number,
): Promise<"stopped" | "done"> {
  for (const client of clients) client.stop();
  const reports: StopReport[] = [];
  await harness.restart(async () => {
    reports.push(await stopCommit(harness, stopAt, committer, frame));
  });
  const report = reports[0];
  if (report === undefined || report.state === "failed") throw new Error("The commit was not handled while the gateway was stopped.");

  const state = await stored(harness, groupId, frame);
  if (report.state === "done") {
    // Nothing stopped the handler: it is the run after the last write of the commit.
    expect(report.count).toBe(stopAt - 1);
    expectComplete(state, committer, clients.find((client) => client !== committer) ?? committer, frame);
  } else if (state.epoch === 0) {
    expectUnchanged(state, committer);
    // Only the numbers of the events and the journal are written before the first change of the commit.
    expect(["group-event-number", "commit-journal"]).toContain(report.kind);
  } else {
    expectComplete(state, committer, clients.find((client) => client !== committer) ?? committer, frame);
  }
  return report.state;
}

/**
 * Adds one member to a conversation with a commit whose handler stops at the
 * write or removal of its number, and checks the commit after the restart and
 * the next commit of the conversation.
 */
async function addToConversation(harness: Harness, people: Client[], committer: Client, member: Client, stopAt: number): Promise<"stopped" | "done"> {
  await sessionsOf(harness, people, committer, member, false);
  const groupId = await harness.group(committer, member);
  // The frame of the commit does not reach the gateway: a worker handles it over the records of the gateway.
  committer.connection.dropNext("commit");
  const lost = await committer.outbox.commit(groupId, [member.account], []);
  expect(lost.ok).toBe(false);
  const frame = commitFrameOf(committer);
  const report = await restartAfter(harness, [committer, member], committer, groupId, frame, stopAt);

  // The committer sends its commit again: the gateway accepted it before the stop, or accepts it now.
  await reopen(harness, committer);
  await reopen(harness, member);
  const again = await committer.outbox.commit(groupId, [member.account], []);
  expect(again.ok).toBe(true);
  await until(
    harness,
    [committer, member],
    async () => (await holds(committer, groupId, 1)) && (await holds(member, groupId, 1)),
    `the commit that adds ${member.account} to the conversation`,
  );
  expectReceived(committer, member, groupId);

  // The next commit gets the next epoch.
  const next = await committer.outbox.commit(groupId, [], []);
  expect(next.ok).toBe(true);
  expect(commitAnswerOf(committer)).toEqual({ type: "commit_result", group_id: groupId, epoch: 2 });
  return report;
}

/**
 * Adds one member to a chat with a commit whose handler stops at the write or
 * removal of its number, and checks the commit after the restart and the next
 * commit of the chat.
 */
async function addToChat(harness: Harness, people: Client[], admin: Client, member: Client, stopAt: number): Promise<"stopped" | "done"> {
  await sessionsOf(harness, people, admin, member, true);
  const chat = value(await chatsOf(admin).create("a chat"));
  const granted = await harness.call(member, "PUT", `/v1/accounts/${member.account}/grants/${admin.account}`);
  expect(granted.status).toBe(200);
  // The frame of the commit does not reach the gateway: a worker handles it over the records of the gateway.
  admin.connection.dropNext("commit");
  const lost = await chatsOf(admin).members.add(chat, member.account);
  expect(lost.ok).toBe(false);
  const frame = commitFrameOf(admin);
  const report = await restartAfter(harness, [admin, member], admin, chat, frame, stopAt);
  const accounts = await stored(harness, chat, frame);
  expect(accounts.chat).toEqual(report === "done" || accounts.epoch === 1 ? [admin.account, member.account] : [admin.account]);

  // The admin sends its commit again: the gateway accepted it before the stop, or accepts it now.
  await reopen(harness, admin, true);
  await reopen(harness, member, true);
  const again = await chatsOf(admin).members.add(chat, member.account);
  expect(again.ok).toBe(true);
  await until(
    harness,
    [admin, member],
    async () => (await holds(admin, chat, 1)) && (await holds(member, chat, 1)),
    `the commit that adds ${member.account} to the chat`,
  );
  expectReceived(admin, member, chat);

  // The next commit gets the next epoch.
  const next = await admin.outbox.commit(chat, [], []);
  expect(next.ok).toBe(true);
  expect(commitAnswerOf(admin)).toEqual({ type: "commit_result", group_id: chat, epoch: 2 });
  return report;
}

/**
 * Runs the commit of a test for each write and removal of the handler, from
 * the first one, until the handler ends without a stop: that run is the one
 * after the last write.
 */
async function eachWrite(add: (stopAt: number) => Promise<"stopped" | "done">): Promise<number> {
  for (let stopAt = 1; stopAt <= MOST_WRITES; stopAt += 1) {
    if ((await add(stopAt)) === "done") return stopAt;
  }
  throw new Error("The handler of the commit never ended.");
}

test(
  "GRP-36 GRP-37: a stop after each write of a commit",
  async () => {
    const harness = await start();
    const people: Client[] = [];
    for (const account of ["a1", "a2", "a3", "a4", "a5", "a6"]) people.push(await client(harness, account));

    // A conversation of each pair of accounts: the commit of the test adds the second client of the pair.
    const pairs: [Client, Client][] = [];
    for (let first = 0; first < people.length; first += 1) {
      for (let second = first + 1; second < people.length; second += 1) {
        const committer = people[first];
        const member = people[second];
        if (committer !== undefined && member !== undefined) pairs.push([committer, member]);
      }
    }
    const conversations = await eachWrite(async (stopAt) => {
      const pair = pairs[stopAt - 1];
      if (pair === undefined) throw new Error("The test has no pair of accounts left.");
      return addToConversation(harness, people, pair[0], pair[1], stopAt);
    });

    // A new chat for each commit: the commit of the test adds the second account.
    const admin = people[0] ?? fail();
    const member = people[1] ?? fail();
    const chats = await eachWrite((stopAt) => addToChat(harness, people, admin, member, stopAt));

    // The handler of a commit that adds one member writes the numbers, the journal, the records, the key package, two pending events and two events, and removes the journal.
    expect(conversations).toBe(10);
    expect(chats).toBe(11);
  },
  TEST_MS,
);

test(
  "GTW-85: a stop signal waits for a frame",
  async () => {
    // The gateway holds each `commit` frame at the gate, so that the stop begins while the frame is under way.
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => undefined;
    const begun = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const harness = await start({
      frameGate: async (type: string): Promise<void> => {
        if (type !== "commit") return;
        reached();
        await gate;
      },
    });
    const a1 = await client(harness, "a1");
    const a2 = await client(harness, "a2");
    const groupId = await harness.group(a1, a2);
    // The other member has no session: it gets the event of the commit after the restart.
    a2.stop();

    // a1 sends the commit that adds a2, and the stop signal comes while the gateway handles the frame.
    const committed = a1.outbox.commit(groupId, [a2.account], []);
    await begun;
    let stopped = false;
    const stopping = harness.gateway.stop().then(() => {
      stopped = true;
    });
    await expect(fetch(`${harness.base}/healthz`)).rejects.toThrow();
    expect(stopped).toBe(false);

    // The frame is finished with its delivery to a1, and the stop ends.
    release();
    expect((await committed).ok).toBe(true);
    await stopping;
    const frame = commitFrameOf(a1);
    const state = await stored(harness, groupId, frame);
    expect(state.epoch).toBe(1);
    expect(state.members).toEqual([a1.deviceId, a2.deviceId]);
    expect(state.journal).toBe(false);
    expect(await holds(a1, groupId, 1)).toBe(true);
    expect(eventsOf(a1, groupId, "commit", 1)).toHaveLength(1);

    // After the restart the other member gets the event of the commit, and holds the epoch of the group.
    await harness.restart();
    await reopen(harness, a2);
    await until(harness, [a2], () => holds(a2, groupId, 1), "the welcome of the other member");
    expect(eventsOf(a2, groupId, "welcome", 1)).toHaveLength(1);
  },
  TEST_MS,
);

/** Fails a test that names no client. */
function fail(): never {
  throw new Error("The test has no client of this account.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
