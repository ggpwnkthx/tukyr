/**
 * The message requests, the conversations and the blocks of the client
 * library, end to end over the real gateway of the test process.
 *
 * Every test starts a gateway on a port of the loopback interface with a
 * temporary data directory and clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The clock is a clock that the test
 * moves, and no test waits for a real time.
 */

import { afterEach, expect, test } from "bun:test";
import { openConversations, type Conversations, type Invitations, type MessageRequest } from "../src/client/conversations.ts";
import type { Contact } from "../src/client/contacts.ts";
import type { ClientEvent } from "../src/client/inbox.ts";
import { parseInviteLink, redemptionKey, sealAcceptance, type InviteLink } from "../src/client/invites.ts";
import { failure, success, unknown, type Failure, type Outcome } from "../src/result.ts";
import {
  deferred,
  entryOf,
  framesOf,
  isGroupKey,
  isMessageKey,
  numberOf,
  ORIGIN,
  otherIdentityKey,
  secondDeviceIdentity,
  startHarness,
  textsOf,
  textOf,
  tick,
  value,
  waitFor,
  within,
  type Client,
  type Harness,
} from "./fixtures/client-messages.ts";

const running: Harness[] = [];

/** The replacements of `fetch` that the tests installed. */
const wrappers: (() => void)[] = [];

afterEach(async () => {
  for (const restore of wrappers.splice(0)) restore();
  for (const harness of running.splice(0)) await harness.stop();
});

/**
 * Replaces `fetch` until the function that is given back is called: `change` sees the URL and the method of
 * each request and may answer it itself, or let the request go to the gateway and change nothing.
 */
function withFetch(change: (url: string, method: string, request: () => Promise<Response>) => Promise<Response | null> | null): () => void {
  const real = globalThis.fetch;
  const wrapped = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const own = change(url, method, () => real(input, init));
    const answer = own instanceof Promise ? await own : own;
    return answer ?? real(input, init);
  }) as typeof fetch;
  globalThis.fetch = wrapped;
  const restore = (): void => {
    globalThis.fetch = real;
  };
  wrappers.push(restore);
  return restore;
}

/** The conversations and the invitations of a client over the parts of its run. */
function conversationsOf(client: Client): Conversations & Invitations {
  return openConversations(
    client.connection,
    client.tokens,
    client.identity,
    client.engine,
    client.groups,
    client.book,
    client.inbox,
    client.outbox,
    client.store,
  );
}

/** The failure of a result that is not a success. */
function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error(`The result is not a failure: ${outcome.kind}.`);
  expect(outcome.reason).toBe(reason);
  return outcome;
}

/** The only message request of a list. */
function only(requests: MessageRequest[]): MessageRequest {
  const request = requests[0];
  if (requests.length !== 1 || request === undefined) throw new Error("The list holds no single message request.");
  return request;
}

/** The contact of an account, which the book of a client must hold. */
async function contactOf(client: Client, account: string): Promise<Contact> {
  const contact = value(await client.book.read(account));
  if (contact === null) throw new Error("The account is no contact.");
  return contact;
}

/** The parts of an invite link. */
function linkOf(text: string): InviteLink {
  return value(parseInviteLink(text));
}

/** An invite link whose part after the character `#` is changed. */
function changeLink(text: string, change: (fragment: Record<string, unknown>) => Record<string, unknown>): string {
  const parts = text.split("#");
  const base = parts[0];
  const fragment = parts[1];
  if (base === undefined || fragment === undefined) throw new Error("The link has no fragment.");
  const parsed: unknown = JSON.parse(Buffer.from(fragment, "base64url").toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("The fragment is no object.");
  return `${base}#${Buffer.from(JSON.stringify(change({ ...parsed })), "utf8").toString("base64url")}`;
}

/** The state of an invite of an account at the gateway. */
async function stateOf(harness: Harness, client: Client, inviteId: string): Promise<string> {
  const answer = await harness.call(client, "GET", "/v1/invites");
  expect(answer.status).toBe(200);
  const listed: unknown = await answer.json();
  if (!Array.isArray(listed)) throw new Error("The list of the invites is no list.");
  const entry = listed.find((item: unknown) => typeof item === "object" && item !== null && "id" in item && item.id === inviteId);
  if (typeof entry !== "object" || entry === null || !("state" in entry) || typeof entry.state !== "string") {
    throw new Error("The gateway holds no such invite.");
  }
  return entry.state;
}

/** The senders of the grants of an account at the gateway. */
async function grantsOf(harness: Harness, client: Client): Promise<string[]> {
  const answer = await harness.call(client, "GET", `/v1/accounts/${client.account}/grants`);
  expect(answer.status).toBe(200);
  const body: unknown = await answer.json();
  if (typeof body !== "object" || body === null || !("grants" in body) || !Array.isArray(body.grants)) {
    throw new Error("The answer of the gateway holds no grants.");
  }
  return body.grants.map((grant: unknown) => {
    if (typeof grant !== "object" || grant === null || !("sender" in grant) || typeof grant.sender !== "string") {
      throw new Error("A grant of the answer names no sender.");
    }
    return grant.sender;
  });
}

/** The number of frames that a client sent to a group, without the receipts of the events that it received. */
function framesTo(client: Client, groupId: string): number {
  const types = ["create_group", "commit", "commit_invalid", "publish"];
  return client.connection.frames.filter((frame) => types.includes(textOf(frame, "type") ?? "") && textOf(frame, "group_id") === groupId)
    .length;
}

/**
 * Waits until a client holds the state of a group and has sent the receipt of
 * the event that gave it: the receipt leaves after the application got the
 * event.
 */
async function joined(client: Client, group: string, receipts = 1): Promise<void> {
  await waitFor(async () => {
    const entry = await entryOf(client, group);
    return entry !== null && entry.state !== null && client.connection.count("receipt") >= receipts;
  }, `the state of the group of ${client.account} and its receipt`);
}

/** The number that the next event of a group gets, which follows the events that the clients received. */
function nextNumber(...clients: Client[]): number {
  let last = 0;
  for (const client of clients) {
    for (const frame of client.connection.received) {
      const number = numberOf(frame, "number");
      if (number !== null && number > last) last = number;
    }
  }
  return last + 1;
}

/** Whether a client holds the state of a group. */
async function hasState(client: Client, group: string): Promise<boolean> {
  const entry = await entryOf(client, group);
  return entry !== null && entry.state !== null;
}

/** Marks the entry of a group of a client as stalled. */
async function markStalled(client: Client, group: string): Promise<void> {
  value(
    await client.groups.update(group, (entry) =>
      Promise.resolve(success({ entry: entry === null ? null : { ...entry, stalled: true }, result: undefined })),
    ),
  );
}

/** The event of a text that the application of a client received. */
function eventOf(client: Client, text: string): ClientEvent | undefined {
  return client.events.find((event) => {
    if (event.kind !== "text" || event.content === null) return false;
    const body: unknown = event.content.body;
    return typeof body === "object" && body !== null && "text" in body && body.text === text;
  });
}

/**
 * The timeouts that the client library started and did not clear. Only a
 * timeout whose stack names `src/client` is one of the library.
 */
function trackTimeouts(): { live(): number; restore(): void } {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => {
    const timer = realSet(handler, milliseconds, ...args);
    if (new Error().stack?.includes("src/client") ?? false) live.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer?: unknown): void => {
    live.delete(timer);
    realClear(timer as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
  return {
    live: () => live.size,
    restore(): void {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    },
  };
}

/** The only identifier of a list of groups. */
function onlyGroup(ids: string[]): string {
  const id = ids[0];
  if (ids.length !== 1 || id === undefined) throw new Error("The client holds no single group.");
  return id;
}

/**
 * The conversation of two clients through the library: the first client
 * invites, the second client redeems, the first client accepts, and the
 * second client joins the group of the welcome.
 */
async function connect(first: Client, second: Client): Promise<string> {
  const c1 = conversationsOf(first);
  const c2 = conversationsOf(second);
  const link = value(await c1.invite());
  value(await c2.redeem(link));
  const request = only(value(await c1.requests()));
  expect(request.account).toBe(second.account);
  value(await c1.decide(request.inviteId, true));
  const group = value(await c1.open(second.account));
  await joined(first, group);
  await joined(second, group);
  return group;
}

test("LIB-19 LIB-21: nothing goes out before the decision", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  const link = value(await c1.invite());
  value(await c2.redeem(link));
  expect(await stateOf(h, a1, linkOf(link).id)).toBe("waiting");

  // The redemption waits for the decision of the person: it is a message request and nothing else.
  expect(only(value(await c1.requests())).account).toBe("a2");
  const refused = expectFailure(await c1.open("a2"), "not_accepted");
  expect(refused.message).toBe("The contact did not accept a message request.");
  expectFailure(await c2.open("a1"), "not_accepted");

  // No group is created and no message is sent, by either side.
  expect(a1.connection.count("create_group")).toBe(0);
  expect(a1.connection.count("publish")).toBe(0);
  expect(a2.connection.count("create_group")).toBe(0);
  expect(a2.connection.count("publish")).toBe(0);
  expect(await a1.book.read("a2")).toEqual({ kind: "success", ok: true, value: null });
  expect(await a2.book.read("a1")).toEqual({ kind: "success", ok: true, value: null });
  expect(await grantsOf(h, a1)).toEqual([]);

  // The person declines: the redemption is over, and its link leaves the storage of the redeemer.
  value(await c1.decide(linkOf(link).id, false));
  expect(await stateOf(h, a1, linkOf(link).id)).toBe("declined");
  value(await c2.refresh());
  expect(a2.raw.keys().filter((key) => key.startsWith("redemption/"))).toEqual([]);
  expect(await grantsOf(h, a1)).toEqual([]);
});

test("LIB-20: a valid redemption is a message request", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The redemption of the first invite is one message request for `a2`.
  const first = value(await c1.invite());
  value(await c2.redeem(first));
  const requests = value(await c1.requests());
  expect(requests).toEqual([{ inviteId: linkOf(first).id, account: "a2" }]);
  value(await c1.decide(linkOf(first).id, false));

  // The second invite is redeemed with an acceptance that was sealed with the secret of the first invite:
  // the gateway stores it, and the library cannot open it with the link of the second invite.
  const second = value(await c1.invite());
  const answer = await h.call(a2, "POST", `/v1/invites/${linkOf(second).id}/redemption`, {
    key: await redemptionKey(linkOf(second)),
    acceptance: await sealAcceptance(linkOf(first), a2.identity),
  });
  expect(answer.status).toBe(200);
  expect(await stateOf(h, a1, linkOf(second).id)).toBe("waiting");
  expect(value(await c1.requests())).toEqual([]);
  expect(await a1.book.read("a2")).toEqual({ kind: "success", ok: true, value: null });
});

test("LIB-22: a device without a valid certificate is not added", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const commits = a1.connection.count("commit");
  const otherCommits = a2.connection.count("commit");

  // A second device of `a2` registers with an identity key of its own, which is not the pinned key of `a2`.
  // The gateway tells the members of the conversation that the device is pending.
  const d9 = await h.client("a2", "d9");
  expect(d9.identity.identityKey).not.toBe(a2.identity.identityKey);
  await waitFor(async () => {
    const contact = await a1.book.read("a2");
    return contact.ok && contact.value !== null && contact.value.state === "changed";
  }, "the check of the pending device of a2");

  // The device is refused: no commit is sent, and the group holds the two members that it held.
  expect(a1.connection.count("commit")).toBe(commits);
  expect(a2.connection.count("commit")).toBe(otherCommits);
  const entry = await entryOf(a1, group);
  expect(entry?.state?.leaves).toEqual(["d1", "d2"]);
  expect(entry?.state?.accounts).toEqual(["a1", "a2"]);
  const contact = await contactOf(a1, "a2");
  expect(contact.identityKey).toBe(a2.identity.identityKey);
  expect(contact.presentedKey).toBe(d9.identity.identityKey);
});

test("LIB-23: a broken conversation starts again", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c2 = conversationsOf(a2);

  // The second client receives a commit that it cannot process: it reports the commit, and its entry is stalled.
  a2.connection.tamperEvent((frame) => (textOf(frame, "kind") === "commit" ? { ...frame, payload: "AAAA" } : frame));
  expect((await a1.outbox.commit(group, [], [])).ok).toBe(true);
  await waitFor(async () => (await entryOf(a2, group))?.stalled === true, "the stalled entry of the second client");
  expect(a2.connection.count("commit_invalid")).toBe(1);
  a2.connection.tamperEvent((frame) => frame);

  // A new conversation with the same contact: the gateway holds the first group as broken.
  const again = value(await c2.open("a1"));
  expect(again).not.toBe(group);
  await waitFor(async () => {
    const entry = await entryOf(a1, again);
    return entry !== null && entry.state !== null;
  }, "the welcome of the new conversation");

  value(await a2.outbox.send(again, h.text("again")));
  await waitFor(() => textsOf(a1.events).includes("again"), "the text of the new conversation");
});

test("LIB-24 LIB-27: a block removes the grant without a notice", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  const before = framesTo(a1, group);
  expect(before).toBe(2);

  value(await c1.block("a2"));
  expect(await c1.blocked("a2")).toBe(true);
  expect(await c1.blocked("a1")).toBe(false);
  expect(await conversationsOf(a2).blocked("a2")).toBe(false);
  expect(await grantsOf(h, a1)).toEqual([]);

  // The first client sends nothing to the group, and the second client is told nothing.
  expect(framesTo(a1, group)).toBe(before);
  expect(textsOf(a2.events)).toEqual([]);
  expectFailure(await c1.open("a2"), "blocked");
  expect(framesTo(a1, group)).toBe(before);

  // A message of the blocked account is refused by the gateway.
  const sent = await a2.outbox.send(group, h.text("after the block"));
  expect(sent.ok).toBe(false);
  const answer = a2.connection.answers[a2.connection.answers.length - 1];
  if (answer === undefined) throw new Error("The gateway gave no answer to the message of a2.");
  expect(textOf(answer, "type")).toBe("error");
  expect(textOf(answer, "code")).toBe("forbidden");
  expect(textsOf(a1.events)).toEqual([]);
  expect(framesTo(a1, group)).toBe(before);
});

test("IDN-40: a changed link pins nothing", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  let c2 = conversationsOf(a2);

  // A link of `a3` that names `a2`: the gateway names the creator `a3`, so the link is not valid.
  const foreign = changeLink(value(await conversationsOf(a3).invite()), (fragment) => ({ ...fragment, account: "a2" }));
  const refused = expectFailure(await c2.redeem(foreign), "link");
  expect(refused.message).toBe("The invite link is not valid.");
  expect(a2.raw.keys().filter((key) => key.startsWith("redemption/"))).toEqual([]);
  value(await c2.refresh());
  expect(await a2.book.read("a3")).toEqual({ kind: "success", ok: true, value: null });

  // A link of `a1` whose identity key was replaced on its way. The contact `a1` is pinned through an
  // accepted invite before it.
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  c2 = conversationsOf(a2);
  const pinned = await contactOf(a2, "a1");
  expect(pinned.identityKey).toBe(a1.identity.identityKey);
  const original = value(await c1.invite());
  const changedLink = linkOf(original);
  const other = await otherIdentityKey();
  const replaced = changeLink(original, (fragment) => ({ ...fragment, identity_key: other }));
  expect(linkOf(replaced).identityKey).toBe(other);
  expect(changedLink.identityKey).toBe(a1.identity.identityKey);
  value(await c2.redeem(replaced));
  expect(await stateOf(h, a1, changedLink.id)).toBe("waiting");

  // The creator cannot open the acceptance of the changed link, so it never accepts the redemption, and the
  // redeemer pins nothing while the redemption waits.
  expect(value(await c1.requests())).toEqual([]);
  expectFailure(await c1.decide(changedLink.id, true), "acceptance");
  expect(await stateOf(h, a1, changedLink.id)).toBe("waiting");
  value(await c2.refresh());
  value(await c2.refresh());
  expect(await contactOf(a2, "a1")).toEqual(pinned);
  expect(a2.raw.keys().filter((key) => key.startsWith("redemption/"))).toEqual([`redemption/${changedLink.id}`]);

  // `a1` gets a second device with a new identity key and accepts a new redemption of `a2`. The redeemer
  // reports the changed key, keeps the link and pins nothing.
  const reported = await a1.connection.send({ type: "commit_invalid", group_id: group });
  expect(reported.ok).toBe(true);
  const lost = await h.client("a1", "d1b");
  const c1b = conversationsOf(lost);
  const second = value(await c1b.invite());
  value(await c2.redeem(second));
  value(await c1b.decide(only(value(await c1b.requests())).inviteId, true));
  await waitFor(async () => {
    const contact = await a2.book.read("a1");
    return contact.ok && contact.value !== null && contact.value.state === "changed";
  }, "the presented key of the second device of a1");
  const failure = expectFailure(await c2.refresh(), "changed_key");
  expect(failure.message).toBe("The identity key of the contact changed.");
  expect((await contactOf(a2, "a1")).identityKey).toBe(a1.identity.identityKey);
  expect(a2.raw.keys()).toContain(`redemption/${linkOf(second).id}`);

  // The person decides: the key of the new link replaces the pinned key, and the link is no longer kept.
  value(await a2.book.pin("a1", lost.identity.identityKey, "replaced"));
  value(await c2.refresh());
  expect((await contactOf(a2, "a1")).identityKey).toBe(lost.identity.identityKey);
  expect(a2.raw.keys()).not.toContain(`redemption/${linkOf(second).id}`);
  expect(a2.raw.keys()).toContain(`redemption/${changedLink.id}`);
});

test("LIB-19: both sides open at one moment", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  let c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The person accepts while the device of `a1` has no session: the decision reaches the gateway, and no
  // conversation is created. The redeemer reads the decision.
  const link = value(await c1.invite());
  value(await c2.redeem(link));
  const request = only(value(await c1.requests()));
  a1.stop();
  const decided = await c1.decide(request.inviteId, true);
  expect(decided.ok).toBe(false);
  // The entry of the conversation is stored, and its frame could not be sent.
  expect(value(await a1.groups.list())).toHaveLength(1);
  expect(value(await a2.groups.list())).toEqual([]);
  value(await c2.refresh());
  expect((await contactOf(a2, "a1")).identityKey).toBe(a1.identity.identityKey);
  await a1.start();
  c1 = conversationsOf(a1);

  // Both sides open at one moment: one creates the group, the other waits for its welcome.
  const [first, second] = await Promise.all([c1.open("a2"), c2.open("a1")]);
  const group = value(first);
  expect(value(second)).toBe(group);
  // The entry whose creation lost to the group of the other side is removed.
  expect(value(await a1.groups.list())).toEqual([group]);
  expect(value(await a2.groups.list())).toEqual([group]);
  // The leaves are in the order of the creator of the group and of the member that it added.
  expect([...(await entryOf(a1, group))?.state?.accounts ?? []].sort()).toEqual(["a1", "a2"]);
  expect([...(await entryOf(a2, group))?.state?.accounts ?? []].sort()).toEqual(["a1", "a2"]);

  // A text arrives in each direction.
  value(await a1.outbox.send(group, h.text("from a1")));
  await waitFor(() => textsOf(a2.events).includes("from a1"), "the text of a1");
  value(await a2.outbox.send(group, h.text("from a2")));
  await waitFor(() => textsOf(a1.events).includes("from a2"), "the text of a2");
  // The gateway delivers a message to its sender as well, in the order of the events of the group.
  await waitFor(
    () => textsOf(a1.events).includes("from a1") && textsOf(a2.events).includes("from a2"),
    "the texts of the senders",
  );
  expect(textsOf(a1.events)).toEqual(["from a1", "from a2"]);
  expect(textsOf(a2.events)).toEqual(["from a1", "from a2"]);
});

test("LIB-26: a blocked account cannot redeem", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  value(await c1.block("a2"));
  const link = value(await c1.invite());
  value(await c2.redeem(link));
  expect(await stateOf(h, a1, linkOf(link).id)).toBe("waiting");

  // The redemption of the blocked account is declined, and it is no message request.
  expect(value(await c1.requests())).toEqual([]);
  expect(await stateOf(h, a1, linkOf(link).id)).toBe("declined");
  value(await c1.refresh());
  expect(await stateOf(h, a1, linkOf(link).id)).toBe("declined");
  expect(await a1.book.read("a2")).toEqual({ kind: "success", ok: true, value: null });
  expect(await grantsOf(h, a1)).toEqual([]);
  expectFailure(await c1.open("a2"), "blocked");
  expect(a1.connection.count("create_group")).toBe(0);

  // The redeemer reads the decision, and its link leaves the storage.
  value(await c2.refresh());
  expect(a2.raw.keys().filter((key) => key.startsWith("redemption/"))).toEqual([]);
  expect(await a2.book.read("a1")).toEqual({ kind: "success", ok: true, value: null });
});

test("M5-S2-T07: a conversation is found again after a lost answer or a stop", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  const a4 = await h.client("a4", "d4");
  const a5 = await h.client("a5", "d5");
  const a6 = await h.client("a6", "d6");
  const a7 = await h.client("a7", "d7");
  const a8 = await h.client("a8", "d8");

  /** Two clients of the test, with their conversations and a way to let the first accept a redemption of the second. */
  async function pair(first: Client, second: Client) {
    let c1 = conversationsOf(first);
    const c2 = conversationsOf(second);
    const decide = async (arm: () => void): Promise<Outcome<void>> => {
      const link = value(await c1.invite());
      value(await c2.redeem(link));
      const request = only(value(await c1.requests()));
      arm();
      return c1.decide(request.inviteId, true);
    };
    const restart = async (): Promise<void> => {
      first.stop();
      first.raw.heal();
      await first.start();
      c1 = conversationsOf(first);
    };
    return {
      decide,
      restart,
      open: (): Promise<Outcome<string>> => c1.open(second.account),
      other: (): Promise<Outcome<string>> => c2.open(first.account),
    };
  }

  // The answer of create_group is lost: the gateway holds the group, and the entry of a1 has no proof of its creation.
  const first = await pair(a1, a2);
  const lost = await first.decide(() => a1.connection.loseAnswer("create_group", true));
  expect(lost.ok).toBe(false);
  expect(a1.connection.countSent("create_group")).toBe(1);
  const group = onlyGroup(value(await a1.groups.list()));
  await first.restart();
  // The next open sends create_group again with the same identifier, and the commit proves that the gateway holds it.
  expect(value(await within(first.open(), "the conversation after the lost answer"))).toBe(group);
  await joined(a1, group);
  await joined(a2, group);
  expect(value(await first.other())).toBe(group);
  value(await a1.outbox.send(group, h.text("after the lost answer")));
  await waitFor(() => textsOf(a2.events).includes("after the lost answer"), "the text after the lost answer");

  // A stop between the entry and the frame: the entry is stored, the frame never left, and the next open creates the group of the entry.
  const second = await pair(a3, a4);
  const stopped = await second.decide(() => a3.raw.failWrite(isGroupKey, "before"));
  expect(stopped.ok).toBe(false);
  expect(a3.connection.count("create_group")).toBe(0);
  expect(value(await a3.groups.list())).toEqual([]);
  await second.restart();
  const created = value(await within(second.open(), "the conversation after the stop"));
  await joined(a3, created);
  await joined(a4, created);
  value(await a3.outbox.send(created, h.text("after the stop")));
  await waitFor(() => textsOf(a4.events).includes("after the stop"), "the text after the stop");

  // A stop between the creation and the first commit: the next open sends the pending commit again.
  const third = await pair(a5, a6);
  const dropped = await third.decide(() => a5.connection.dropNext("commit"));
  expect(dropped.ok).toBe(false);
  const pending = onlyGroup(value(await a5.groups.list()));
  await third.restart();
  expect(value(await within(third.open(), "the conversation after the lost commit"))).toBe(pending);
  await joined(a5, pending);
  await joined(a6, pending);
  value(await a5.outbox.send(pending, h.text("after the lost commit")));
  await waitFor(() => textsOf(a6.events).includes("after the lost commit"), "the text after the lost commit");

  // The frame of a7 is lost, and a8 creates the conversation and adds a7, whose welcome is held back. The creation
  // of a7 lost to the group of a8: its entry is removed, and open waits for the welcome of that group.
  const fourth = await pair(a7, a8);
  const unknown = await fourth.decide(() => a7.connection.dropNext("create_group"));
  expect(unknown.ok).toBe(false);
  const beaten = onlyGroup(value(await a7.groups.list()));
  const gate = deferred();
  a7.connection.holdEvent(1, gate.promise);
  a7.connection.holdEvent(2, gate.promise);
  const other = value(await fourth.other());
  await waitFor(
    () => a7.connection.received.some((frame) => textOf(frame, "group_id") === other && textOf(frame, "kind") === "welcome"),
    "the welcome of a7",
  );
  const opening = fourth.open();
  await waitFor(async () => !value(await a7.groups.list()).includes(beaten), "the removal of the entry that lost");
  gate.resolve();
  expect(value(await within(opening, "the conversation of the other side"))).toBe(other);
  await joined(a7, other);
  expect(value(await a7.groups.list())).toEqual([other]);
  value(await a7.outbox.send(other, h.text("after the lost creation")));
  await waitFor(() => textsOf(a8.events).includes("after the lost creation"), "the text after the lost creation");
});

test("M5-S2-T07: a stalled conversation opens again and its texts move", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  let c1 = conversationsOf(a1);

  // The mark is a suspicion: the group is intact, and open gives its identifier at once.
  await markStalled(a1, group);
  expect(value(await within(c1.open("a2"), "the intact conversation"))).toBe(group);
  expect((await entryOf(a1, group))?.stalled).toBe(false);
  expect(value(await a1.groups.list())).toEqual([group]);

  // The group is broken, and two texts of a1 are still in its outgoing messages.
  const one = h.text("kept one");
  const two = h.text("kept two");
  a1.connection.dropNext("publish");
  expect((await a1.outbox.send(group, one)).ok).toBe(false);
  a1.connection.dropNext("publish");
  expect((await a1.outbox.send(group, two)).ok).toBe(false);
  expect((await entryOf(a1, group))?.outgoing.map((item) => item.messageId)).toEqual([
    `${group}/a1/${one.id}`,
    `${group}/a1/${two.id}`,
  ]);
  const reported = await a1.connection.send({ type: "commit_invalid", group_id: group });
  expect(reported.ok).toBe(true);
  await markStalled(a1, group);

  // The move of the texts is interrupted after its first text: the write that takes it out of the old group fails.
  a1.raw.failWrite((key) => key === `group/${group}`, "before");
  const moved = await c1.open("a2");
  expect(moved.ok).toBe(false);
  expect((await entryOf(a1, group))?.outgoing.map((item) => item.messageId)).toEqual([
    `${group}/a1/${one.id}`,
    `${group}/a1/${two.id}`,
  ]);
  a1.stop();
  a1.raw.heal();
  // The conversations open before the session, as the client library opens its parts, and finish the move.
  const starting = a1.start();
  c1 = conversationsOf(a1);
  await within(starting, "the session of a1");

  // Each text arrives one time, with the content id that it had.
  const next = value(await c1.open("a2"));
  expect(next).not.toBe(group);
  await joined(a1, next);
  await waitFor(
    () => ["kept one", "kept two"].every((text) => textsOf(a2.events).includes(text)),
    "the texts of the old conversation",
  );
  expect(textsOf(a2.events).filter((text) => text === "kept one")).toHaveLength(1);
  expect(textsOf(a2.events).filter((text) => text === "kept two")).toHaveLength(1);
  expect(eventOf(a2, "kept one")?.messageId).toBe(`${next}/a1/${one.id}`);
  expect(eventOf(a2, "kept two")?.messageId).toBe(`${next}/a1/${two.id}`);
  expect((await entryOf(a1, group))?.outgoing).toEqual([]);
  expect(a1.raw.keys().filter((key) => key.startsWith(`outgoing/${group}/`))).toEqual([]);
  expect(value(await c1.open("a2"))).toBe(next);

  // A second group that breaks starts a third conversation.
  await markStalled(a1, next);
  const reportedAgain = await a1.connection.send({ type: "commit_invalid", group_id: next });
  expect(reportedAgain.ok).toBe(true);
  const third = value(await c1.open("a2"));
  expect(third).not.toBe(next);
  await joined(a1, third);
  await joined(a2, third);
  value(await a1.outbox.send(third, h.text("in the third conversation")));
  await waitFor(() => textsOf(a2.events).includes("in the third conversation"), "the text of the third conversation");
});

test("M5-S2-T07: a new invite link survives a refresh", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The answer of the list of the invites of a refresh is held back.
  const gate = deferred();
  let reached = false;
  const restore = withFetch(async (url, method, request) => {
    if (method !== "GET" || url !== `${ORIGIN}/v1/invites`) return null;
    reached = true;
    const answer = await request();
    await gate.promise;
    return answer;
  });
  try {
    const refreshing = c1.refresh();
    await waitFor(() => reached, "the list of the invites of the refresh");
    const link = value(await c1.invite());
    gate.resolve();
    value(await refreshing);

    // The link that the person just got is stored, and its redemption is a message request.
    expect(a1.raw.keys()).toContain(`invite/${linkOf(link).id}`);
    value(await c2.redeem(link));
    expect(only(value(await c1.requests())).account).toBe("a2");
  } finally {
    gate.resolve();
    restore();
  }
});

test("M5-S2-T07: a definite failure of a refresh does not hold a welcome back", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  const c1 = conversationsOf(a1);
  let c2 = conversationsOf(a2);

  // a2 redeemed an invite of a3, which waits for the decision of a3.
  const foreign = value(await conversationsOf(a3).invite());
  value(await c2.redeem(foreign));
  const path = `${ORIGIN}/v1/invites/${linkOf(foreign).id}/redemption`;
  let fault: "refused" | "unknown" | null = "refused";
  let attempts = 0;
  const restore = withFetch((url, method) => {
    if (fault === null || method !== "GET" || url !== path) return null;
    attempts += 1;
    if (fault === "refused") return Promise.resolve(new Response(null, { status: 403 }));
    return Promise.reject(new Error("The request of the test fails."));
  });
  try {
    // a1 invites a2 and accepts: the welcome of a2 is not held back by the definite failure about the redemption of a3.
    const link = value(await c1.invite());
    value(await c2.redeem(link));
    value(await c1.decide(only(value(await c1.requests())).inviteId, true));
    const group = value(await c1.open("a2"));
    await joined(a2, group);
    expect(expectFailure(await c2.refresh(), "refused").message).toBe("The gateway refused the request.");
    expect((await contactOf(a2, "a1")).identityKey).toBe(a1.identity.identityKey);

    // A reason that passes holds the welcome of another conversation back until the redemption can be read.
    const a4 = await h.client("a4", "d4");
    const c4 = conversationsOf(a4);
    const second = value(await c4.invite());
    value(await c2.redeem(second));
    const receipts = a2.connection.count("receipt");
    fault = "unknown";
    attempts = 0;
    value(await c4.decide(only(value(await c4.requests())).inviteId, true));
    const again = value(await c4.open("a2"));
    await waitFor(() => attempts > 0, "the request of the welcome for the redemption of a3");
    expect(await entryOf(a2, again)).toEqual(null);
    expect(a2.connection.count("receipt")).toBe(receipts);
    fault = null;
    a2.stop();
    await a2.start();
    c2 = conversationsOf(a2);
    await joined(a2, again);
    expect((await c2.refresh()).ok).toBe(true);
  } finally {
    restore();
  }
});

test("M5-S2-T07: a refresh keeps a link whose redemption is under way", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The request of the redemption is held. The gateway takes the read of the refresh first, which it answers with
  // `not_found`, and the request of the redemption right after it; the answer of the read reaches the client last.
  const link = value(await c1.invite());
  const id = linkOf(link).id;
  const path = `${ORIGIN}/v1/invites/${id}/redemption`;
  const gate = deferred();
  const posted = deferred();
  let held = false;
  let read = 0;
  const restore = withFetch(async (url, method, request) => {
    if (url !== path) return null;
    if (method === "POST") {
      held = true;
      await gate.promise;
      const answer = await request();
      posted.resolve();
      return answer;
    }
    if (method === "GET" && read === 0) {
      read += 1;
      const answer = await request();
      gate.resolve();
      await posted.promise;
      return answer;
    }
    return null;
  });
  try {
    const redeeming = c2.redeem(link);
    await waitFor(() => held, "the request of the redemption");
    const refreshing = c2.refresh();
    await waitFor(() => read > 0, "the read of the redemption");
    value(await within(redeeming, "the redemption"));
    value(await within(refreshing, "the refresh"));

    // The link is stored: the request that was under way decided, and the refresh sent no second request.
    expect(a2.raw.keys()).toContain(`redemption/${id}`);
    expect(await stateOf(h, a1, id)).toBe("waiting");
    expect(h.requests("POST", `/v1/invites/${id}/redemption`)).toBe(1);
    expect(h.requests("GET", `/v1/invites/${id}/redemption`)).toBe(1);
  } finally {
    gate.resolve();
    posted.resolve();
    restore();
  }

  // The creator accepts, and the redeemer joins the conversation of the welcome.
  value(await c1.decide(only(value(await c1.requests())).inviteId, true));
  const group = value(await c1.open("a2"));
  await joined(a1, group);
  await joined(a2, group);
  expect(value(await c2.open("a1"))).toBe(group);
  expect((await contactOf(a2, "a1")).identityKey).toBe(a1.identity.identityKey);
  expect(a2.raw.keys()).not.toContain(`redemption/${id}`);

  // The read of a refresh starts and ends while the request of a redemption is held: its answer comes first.
  const second = value(await c1.invite());
  const secondId = linkOf(second).id;
  const secondPath = `${ORIGIN}/v1/invites/${secondId}/redemption`;
  const heldAgain = deferred();
  let waiting = false;
  const restoreAgain = withFetch(async (url, method, request) => {
    if (url !== secondPath || method !== "POST") return null;
    waiting = true;
    await heldAgain.promise;
    return request();
  });
  try {
    const redeeming = c2.redeem(second);
    await waitFor(() => waiting, "the request of the second redemption");
    value(await within(c2.refresh(), "the second refresh"));
    heldAgain.resolve();
    value(await within(redeeming, "the second redemption"));

    expect(a2.raw.keys()).toContain(`redemption/${secondId}`);
    expect(await stateOf(h, a1, secondId)).toBe("waiting");
    expect(only(value(await c1.requests())).inviteId).toBe(secondId);
  } finally {
    heldAgain.resolve();
    restoreAgain();
  }
});

test("M5-S2-T07: a link whose request never arrived is sent again by the next refresh", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);
  const c3 = conversationsOf(a3);

  // The request of the redemption never reaches the gateway: the application stopped between the link and the request.
  const link = value(await c1.invite());
  const id = linkOf(link).id;
  const path = `${ORIGIN}/v1/invites/${id}/redemption`;
  let lost = true;
  const restore = withFetch((url, method) => {
    if (!lost || url !== path || method !== "POST") return null;
    lost = false;
    return Promise.reject(new Error("The request of the test is lost."));
  });
  try {
    const outcome = await c2.redeem(link);
    expect(outcome.ok).toBe(false);
    expect(outcome.kind).toBe("unknown");
    expect(a2.raw.keys()).toContain(`redemption/${id}`);
    expect(await stateOf(h, a1, id)).toBe("open");

    // The link is stored, so the next refresh sends its acceptance again.
    value(await c2.refresh());
    expect(await stateOf(h, a1, id)).toBe("waiting");
    expect(a2.raw.keys()).toContain(`redemption/${id}`);
    expect(only(value(await c1.requests())).account).toBe("a2");
  } finally {
    restore();
  }

  // A link whose invite is gone is removed by the refresh that sends it again: no link stays without a redemption.
  const gone = value(await c1.invite());
  const goneId = linkOf(gone).id;
  const gonePath = `${ORIGIN}/v1/invites/${goneId}/redemption`;
  let lostAgain = true;
  const restoreAgain = withFetch((url, method) => {
    if (!lostAgain || url !== gonePath || method !== "POST") return null;
    lostAgain = false;
    return Promise.reject(new Error("The request of the test is lost."));
  });
  try {
    expect((await c2.redeem(gone)).ok).toBe(false);
    expect(await h.call(a1, "DELETE", `/v1/invites/${goneId}`)).toMatchObject({ status: 204 });
    expectFailure(await c2.refresh(), "not_found");
    expect(a2.raw.keys()).not.toContain(`redemption/${goneId}`);
  } finally {
    restoreAgain();
  }

  // The link of an invite that is open is sent again as well, whoever created it.
  const foreign = value(await c3.invite());
  const foreignId = linkOf(foreign).id;
  const foreignPath = `${ORIGIN}/v1/invites/${foreignId}/redemption`;
  let lostForeign = true;
  const restoreForeign = withFetch((url, method) => {
    if (!lostForeign || url !== foreignPath || method !== "POST") return null;
    lostForeign = false;
    return Promise.reject(new Error("The request of the test is lost."));
  });
  try {
    expect((await c2.redeem(foreign)).ok).toBe(false);
    expect(await stateOf(h, a3, foreignId)).toBe("open");
    value(await c2.refresh());
    expect(await stateOf(h, a3, foreignId)).toBe("waiting");
    expect(only(value(await c3.requests())).account).toBe("a2");
    expect(a2.raw.keys()).toContain(`redemption/${foreignId}`);
  } finally {
    restoreForeign();
  }
});

test("M5-S2-T07: two stalled sides that open at one moment end in one conversation", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The group is broken at the gateway. Both sides hold it as stalled, and each side has a text that waits in it.
  expect((await a1.connection.send({ type: "commit_invalid", group_id: group })).ok).toBe(true);
  await markStalled(a1, group);
  await markStalled(a2, group);
  a1.connection.dropNext("publish");
  expect((await a1.outbox.send(group, h.text("waiting from a1"))).ok).toBe(false);
  a2.connection.dropNext("publish");
  expect((await a2.outbox.send(group, h.text("waiting from a2"))).ok).toBe(false);
  const failed: string[] = [];
  a1.outbox.onFailed((messageId) => failed.push(messageId));
  a2.outbox.onFailed((messageId) => failed.push(messageId));

  // Both sides open at one moment: one creates the conversation, the other waits for its welcome.
  const [first, second] = await Promise.all([
    within(c1.open("a2"), "the conversation of a1"),
    within(c2.open("a1"), "the conversation of a2"),
  ]);
  const next = value(first);
  expect(next).not.toBe(group);
  expect(value(second)).toBe(next);

  // Each waiting text arrives one time.
  await waitFor(
    () => textsOf(a2.events).includes("waiting from a1") && textsOf(a1.events).includes("waiting from a2"),
    "the texts of the old conversation",
  );
  await waitFor(() => a1.accepted.length === 1 && a2.accepted.length === 1, "the acceptances of the texts");
  expect(textsOf(a2.events).filter((text) => text === "waiting from a1")).toHaveLength(1);
  expect(textsOf(a1.events).filter((text) => text === "waiting from a2")).toHaveLength(1);
  expect(a1.accepted.map((item) => item.messageId.split("/")[0])).toEqual([next]);
  expect(a2.accepted.map((item) => item.messageId.split("/")[0])).toEqual([next]);

  // No text went to the broken group after the two opens began, and no text failed.
  expect(framesOf(a1.connection, "publish").filter((frame) => frame.group_id === group)).toHaveLength(1);
  expect(framesOf(a2.connection, "publish").filter((frame) => frame.group_id === group)).toHaveLength(1);
  expect(failed).toEqual([]);

  // Both sides stay in the new conversation, and a text arrives in each direction.
  expect(value(await c1.open("a2"))).toBe(next);
  expect(value(await c2.open("a1"))).toBe(next);
  value(await a1.outbox.send(next, h.text("from a1")));
  value(await a2.outbox.send(next, h.text("from a2")));
  await waitFor(
    () => textsOf(a2.events).includes("from a1") && textsOf(a1.events).includes("from a2"),
    "the texts of the new conversation",
  );
});

test("M5-S2-T07: two sides whose mark is a suspicion keep the intact conversation", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The group is intact, and both sides hold it as stalled: each side gets `conflict` for its new group, and one
  // commit without proposals proves to the old group that it is unbroken.
  await markStalled(a1, group);
  await markStalled(a2, group);
  const [first, second] = await Promise.all([
    within(c1.open("a2"), "the conversation of a1"),
    within(c2.open("a1"), "the conversation of a2"),
  ]);
  expect(value(first)).toBe(group);
  expect(value(second)).toBe(group);
  expect((await entryOf(a1, group))?.stalled).toBe(false);
  expect((await entryOf(a2, group))?.stalled).toBe(false);
  expect(value(await a1.groups.list())).toEqual([group]);
  expect(value(await a2.groups.list())).toEqual([group]);

  value(await a1.outbox.send(group, h.text("from a1")));
  await waitFor(() => textsOf(a2.events).includes("from a1"), "the text of a1");
  value(await a2.outbox.send(group, h.text("from a2")));
  await waitFor(() => textsOf(a1.events).includes("from a2"), "the text of a2");
});

test("M5-S2-T07: a text that the gateway accepted in the old conversation is not sent again", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);

  // The gateway accepts a text of a1, whose own event is kept from the inbox of a1: the text is still in the
  // outgoing messages of the old conversation, and its record says that the gateway accepted it.
  const number = nextNumber(a1, a2);
  a1.connection.keepEvent(number);
  const accepted = h.text("accepted in the old conversation");
  value(await a1.outbox.send(group, accepted));
  await waitFor(() => textsOf(a2.events).includes("accepted in the old conversation"), "the text in the old conversation");
  await waitFor(
    () => a1.connection.received.some((frame) => numberOf(frame, "number") === number && textOf(frame, "kind") === "message"),
    "the own event of the text at a1",
  );
  expect((await entryOf(a1, group))?.outgoing.map((item) => item.messageId)).toEqual([`${group}/a1/${accepted.id}`]);

  // The old conversation is broken, and a new one takes its place.
  expect((await a1.connection.send({ type: "commit_invalid", group_id: group })).ok).toBe(true);
  await markStalled(a1, group);
  const next = value(await c1.open("a2"));
  expect(next).not.toBe(group);
  await joined(a1, next);
  await joined(a2, next);

  // A text of the new conversation arrives after everything that was sent in it.
  value(await a1.outbox.send(next, h.text("in the new conversation")));
  await waitFor(() => textsOf(a2.events).includes("in the new conversation"), "the text of the new conversation");
  expect(textsOf(a2.events)).toEqual(["accepted in the old conversation", "in the new conversation"]);
  expect(eventOf(a2, "accepted in the old conversation")?.messageId).toBe(`${group}/a1/${accepted.id}`);

  // The accepted text stays in the old conversation with its record: no copy went into the new one.
  expect((await entryOf(a1, group))?.outgoing.map((item) => item.messageId)).toEqual([`${group}/a1/${accepted.id}`]);
  expect((await entryOf(a1, next))?.outgoing.some((item) => item.content.id === accepted.id)).toBe(false);
  expect(a1.raw.keys()).toContain(`outgoing/${group}/a1/${accepted.id}`);
  expect(a1.accepted.map((item) => item.messageId)).toEqual([`${group}/a1/${accepted.id}`, `${next}/a1/m2`]);
  expect(value(await c1.open("a2"))).toBe(next);
});

test("LIB-24: a message that the gateway accepted before the block is not given to the application", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);

  // A text and a change of the timer of a2 are accepted by the gateway before the block, and the first of their
  // events is kept at a1 until the block is stored: the second waits behind it.
  const first = nextNumber(a1, a2);
  const gate = deferred();
  a1.connection.holdEvent(first, gate.promise);
  const text = h.text("before the block");
  const timer = { version: 1, kind: "timer", id: "timer-of-a2", timer: 60, sentAt: h.clock.now(), body: { seconds: 60 } } as const;
  value(await a2.outbox.send(group, text));
  value(await a2.outbox.send(group, timer));
  await waitFor(() => a2.accepted.length === 2, "the two acceptances of a2");
  await waitFor(() => a1.connection.received.some((frame) => numberOf(frame, "number") === first), "the first event at a1");
  const receipts = a1.connection.count("receipt");
  const before = await entryOf(a1, group);

  value(await c1.block("a2"));
  gate.resolve();
  await waitFor(() => a1.connection.count("receipt") >= receipts + 2, "the receipts of the two events");

  // Both events advanced the state of the group, and neither is stored, given to the application or changes a timer.
  const entry = await entryOf(a1, group);
  expect(entry?.number).toBe(first + 1);
  expect(entry?.sequence).toBe(2);
  expect(entry?.state?.epoch).toBe(before?.state?.epoch);
  expect(entry?.timer).toBe(null);
  expect(entry?.undelivered).toEqual([]);
  expect(a1.events).toEqual([]);
  expect(a1.raw.keys().filter(isMessageKey)).toEqual([]);

  // After the unblock a message of a2 arrives again in the same conversation.
  value(await c1.unblock("a2"));
  value(await a2.outbox.send(group, h.text("after the unblock")));
  await waitFor(() => textsOf(a1.events).includes("after the unblock"), "the text after the unblock");
  expect(textsOf(a1.events)).toEqual(["after the unblock"]);
});

test("LIB-24: an event of a blocked account that a dishonest gateway delivers is not given to the application", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);

  // The event of a text of a2 is kept from the inbox of a1.
  const number = nextNumber(a1, a2);
  a1.connection.keepEvent(number);
  value(await a2.outbox.send(group, h.text("kept by the gateway")));
  await waitFor(() => a1.connection.received.some((frame) => numberOf(frame, "number") === number), "the event at a1");
  const frame = a1.connection.received.find((item) => numberOf(item, "number") === number);
  if (frame === undefined) throw new Error("The first client received no such event.");

  // The gateway delivers that event after the block, as the next event of the group.
  value(await c1.block("a2"));
  const receipts = a1.connection.count("receipt");
  await a1.connection.inject("event", { ...frame, number: number + 1 });
  expect(a1.connection.count("receipt")).toBe(receipts + 1);

  const entry = await entryOf(a1, group);
  expect(entry?.number).toBe(number + 1);
  expect(entry?.undelivered).toEqual([]);
  expect(a1.events).toEqual([]);
  expect(a1.raw.keys().filter(isMessageKey)).toEqual([]);
});

test("LIB-24: an event of a blocked account that is still undelivered is dropped", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  let c1 = conversationsOf(a1);

  // The application of a1 cannot take the event of a text of a2: the message is stored, and its event stays in
  // `undelivered` without a receipt.
  a1.stop();
  await a1.start({
    beforeOpen: (client) => {
      c1 = conversationsOf(client);
    },
    failEmit: (event) => event.kind === "text",
  });
  const text = h.text("left undelivered");
  value(await a2.outbox.send(group, text));
  await waitFor(async () => (await entryOf(a1, group))?.undelivered.length === 1, "the event in the undelivered events");
  expect(a1.events).toEqual([]);
  expect(a1.raw.keys().filter(isMessageKey)).toEqual([`message/${group}/a2/${text.id}`]);

  // The block comes, and the session opens again: the events that are still undelivered go out before the next
  // event, and the event of the blocked account is dropped with its stored copy.
  value(await c1.block("a2"));
  a1.stop();
  await a1.start({
    beforeOpen: (client) => {
      c1 = conversationsOf(client);
    },
  });
  await waitFor(() => a1.connection.count("receipt") >= 1, "the receipt of the event that came again");
  expect(a1.events).toEqual([]);
  expect(a1.raw.keys().filter(isMessageKey)).toEqual([]);
  expect((await entryOf(a1, group))?.undelivered).toEqual([]);
  expect((await entryOf(a1, group))?.number).toBe(nextNumber(a1, a2) - 1);
});

test("M5-S2-T07: a removal alone in a group_sync is ignored", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  const commits = a1.connection.count("commit");

  // A gateway that is not honest claims that the device of a2 left the conversation.
  await a1.connection.inject("group_sync", { type: "group_sync", group_id: group, epoch: 1, additions: [], removals: ["d2"] });
  await tick();
  expect(a1.connection.count("commit")).toBe(commits);
  expect((await entryOf(a1, group))?.state?.leaves).toEqual(["d1", "d2"]);
  expect((await entryOf(a2, group))?.state?.leaves).toEqual(["d1", "d2"]);

  // The conversation is still the one of both accounts: a text of a1 reaches a2.
  value(await a1.outbox.send(group, h.text("still there")));
  await waitFor(() => textsOf(a2.events).includes("still there"), "the text of a1");
  expect(value(await c1.open("a2"))).toBe(group);

  // The real gateway makes the same claim after the removal of the device of a2.
  const removal = await h.call(a2, "DELETE", "/v1/devices/d2");
  expect(removal.status).toBe(200);
  await waitFor(
    () => a1.connection.incoming.some((frame) => textOf(frame, "type") === "group_sync" && textOf(frame, "group_id") === group),
    "the pending changes of the group",
  );
  await tick();
  expect(a1.connection.count("commit")).toBe(commits);
  expect((await entryOf(a1, group))?.state?.leaves).toEqual(["d1", "d2"]);
  expect((await entryOf(a1, group))?.state?.accounts).toEqual(["a1", "a2"]);
  expect(value(await c1.open("a2"))).toBe(group);
});

test("M5-S2-T07: a replacement whose new device has no key package leaves the old device in the group", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  const commits = a1.connection.count("commit");

  // The gateway claims that a device of a2 that has no key package takes the place of d2.
  await a1.connection.inject("group_sync", {
    type: "group_sync",
    group_id: group,
    epoch: 1,
    additions: [{ account: "a2", device_id: "d9" }],
    removals: ["d2"],
  });
  await tick();
  expect(a1.connection.count("commit")).toBe(commits);
  expect((await entryOf(a1, group))?.state?.leaves).toEqual(["d1", "d2"]);
  expect((await contactOf(a1, "a2")).state).toBe("invited");

  // The conversation is still the one of both accounts.
  value(await a2.outbox.send(group, h.text("still there")));
  await waitFor(() => textsOf(a1.events).includes("still there"), "the text of a2");
  expect(value(await c1.open("a2"))).toBe(group);
});

test("M5-S2-T07: a removal is followed as the replacement of a device", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  let c1 = conversationsOf(a1);

  // A second device of a2 with the identity key of a2 takes the place of d2 while a1 has no session.
  a1.stop();
  const d9 = await h.client("a2", "d9", { identity: await secondDeviceIdentity(a2) });
  expect(d9.identity.identityKey).toBe(a2.identity.identityKey);
  value(await d9.book.pin("a1", a1.identity.identityKey, "invited"));
  const removal = await h.call(a2, "DELETE", "/v1/devices/d2");
  expect(removal.status).toBe(200);

  // The session of a1 opens again: one frame names the addition of d9 and the removal of d2, and one commit does both.
  await a1.start({
    beforeOpen: (client) => {
      c1 = conversationsOf(client);
    },
  });
  await waitFor(async () => (await entryOf(a1, group))?.state?.leaves.join(",") === "d1,d9", "the replacement of the device");
  expect(a1.connection.count("commit")).toBe(1);
  expect(a1.connection.countSent("commit")).toBe(1);
  await waitFor(async () => hasState(d9, group), "the welcome of the second device");
  expect((await entryOf(d9, group))?.state?.leaves).toEqual(["d1", "d9"]);
  expect((await contactOf(a1, "a2")).state).toBe("invited");

  // The second device writes in the conversation.
  value(await d9.outbox.send(group, h.text("from the second device")));
  await waitFor(() => textsOf(a1.events).includes("from the second device"), "the text of the second device");
  value(await a1.outbox.send(group, h.text("to the second device")));
  await waitFor(() => textsOf(d9.events).includes("to the second device"), "the text of a1");
  expect(value(await c1.open("a2"))).toBe(group);
});

test("M5-S2-T07: a replacement with another identity key waits for the person", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  let c1 = conversationsOf(a1);

  // A second device of a2 with an identity key of its own takes the place of d2 while a1 has no session.
  a1.stop();
  const d9 = await h.client("a2", "d9");
  expect(d9.identity.identityKey).not.toBe(a2.identity.identityKey);
  value(await d9.book.pin("a1", a1.identity.identityKey, "invited"));
  const removal = await h.call(a2, "DELETE", "/v1/devices/d2");
  expect(removal.status).toBe(200);

  // The engine refuses the new device: no commit leaves, d2 stays in the group, and the new key is presented.
  await a1.start({
    beforeOpen: (client) => {
      c1 = conversationsOf(client);
    },
  });
  await waitFor(async () => (await contactOf(a1, "a2")).state === "changed", "the presented key of the second device");
  await tick();
  expect(a1.connection.count("commit")).toBe(0);
  expect((await entryOf(a1, group))?.state?.leaves).toEqual(["d1", "d2"]);
  const contact = await contactOf(a1, "a2");
  expect(contact.identityKey).toBe(a2.identity.identityKey);
  expect(contact.presentedKey).toBe(d9.identity.identityKey);

  // The person accepts the new key: the next frame of the pending changes replaces the device.
  value(await a1.book.verify("a2", d9.identity.identityKey));
  expect((await contactOf(a1, "a2")).identityKey).toBe(d9.identity.identityKey);
  await h.publish(d9, "kp-of-d9-for-the-replacement");
  await waitFor(async () => (await entryOf(a1, group))?.state?.leaves.join(",") === "d1,d9", "the replacement of the device");
  expect(a1.connection.count("commit")).toBe(1);
  await waitFor(async () => hasState(d9, group), "the welcome of the second device");
  value(await d9.outbox.send(group, h.text("from the second device")));
  await waitFor(() => textsOf(a1.events).includes("from the second device"), "the text of the second device");
});

test("LIB-24: unblock gives an accepted contact its grant again", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  expect(value(await c1.blocks())).toEqual([]);

  value(await c1.block("a2"));
  expect(await c1.blocked("a2")).toBe(true);
  expect(value(await c1.blocks())).toEqual(["a2"]);
  expect(await grantsOf(h, a1)).toEqual([]);
  expectFailure(await c1.open("a2"), "blocked");
  expect((await a2.outbox.send(group, h.text("while blocked"))).ok).toBe(false);

  // The grant is set again, and only then the block is removed.
  value(await c1.unblock("a2"));
  expect(await c1.blocked("a2")).toBe(false);
  expect(value(await c1.blocks())).toEqual([]);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);

  // Both write again in the same conversation.
  expect(value(await c1.open("a2"))).toBe(group);
  value(await a2.outbox.send(group, h.text("from a2 again")));
  value(await a1.outbox.send(group, h.text("from a1 again")));
  await waitFor(
    () => textsOf(a1.events).includes("from a2 again") && textsOf(a2.events).includes("from a1 again"),
    "the texts after the unblock",
  );

  // An account that is no accepted contact gets no grant, and an account that is not blocked is left as it is.
  value(await c1.block("a3"));
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  value(await c1.unblock("a3"));
  expect(await c1.blocked("a3")).toBe(false);
  value(await c1.unblock("a2"));
  value(await c1.unblock("a3"));
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  expect(value(await c1.blocks())).toEqual([]);
  expectFailure(await c1.block(""), "account");
  expectFailure(await c1.block("a1"), "account");
  expectFailure(await c1.unblock(""), "account");
  expectFailure(await c1.unblock("a1"), "account");
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
});

test("LIB-24: a grant that fails keeps the block", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  await connect(a1, a2);
  const c1 = conversationsOf(a1);
  value(await c1.block("a2"));

  // The gateway does not answer the request that sets the grant.
  let failing = true;
  const restore = withFetch((url, method) => {
    if (!failing || method !== "PUT" || url !== `${ORIGIN}/v1/accounts/a1/grants/a2`) return null;
    return Promise.resolve(new Response(null, { status: 503 }));
  });
  try {
    const outcome = await c1.unblock("a2");
    expect(outcome.ok).toBe(false);
    expect(outcome.kind).toBe("unknown");
    expect(await c1.blocked("a2")).toBe(true);
    expect(value(await c1.blocks())).toEqual(["a2"]);
    expect(await grantsOf(h, a1)).toEqual([]);
    expectFailure(await c1.open("a2"), "blocked");
  } finally {
    restore();
  }

  // A refusal of the gateway keeps the block as well.
  const refused = withFetch((url, method) => {
    if (method !== "PUT" || url !== `${ORIGIN}/v1/accounts/a1/grants/a2`) return null;
    return Promise.resolve(new Response(null, { status: 403 }));
  });
  try {
    expectFailure(await c1.unblock("a2"), "refused");
    expect(await c1.blocked("a2")).toBe(true);
    expect(await grantsOf(h, a1)).toEqual([]);
  } finally {
    refused();
  }

  // The next call sets the grant and removes the block.
  value(await c1.unblock("a2"));
  expect(await c1.blocked("a2")).toBe(false);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
});

test("LIB-24: block and unblock of one account run one after the other", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  await connect(a1, a2);
  const c1 = conversationsOf(a1);

  // The removal of the grant is held: the unblock that starts at that moment waits for it.
  const gate = deferred();
  let held = false;
  const restore = withFetch(async (url, method, request) => {
    if (held || method !== "DELETE" || url !== `${ORIGIN}/v1/accounts/a1/grants/a2`) return null;
    held = true;
    await gate.promise;
    return request();
  });
  try {
    const blocking = c1.block("a2");
    await waitFor(() => held, "the removal of the grant");
    const unblocking = c1.unblock("a2");
    gate.resolve();
    value(await blocking);
    value(await unblocking);

    // The block came first and the unblock second: the account is not blocked, and it has its grant.
    expect(await c1.blocked("a2")).toBe(false);
    expect(await grantsOf(h, a1)).toEqual(["a2"]);
  } finally {
    gate.resolve();
    restore();
  }

  // The other order: the unblock finds no block, and the block that follows removes the grant.
  await Promise.all([c1.unblock("a2"), c1.block("a2")]);
  expect(await c1.blocked("a2")).toBe(true);
  expect(value(await c1.blocks())).toEqual(["a2"]);
  expect(await grantsOf(h, a1)).toEqual([]);
});

test("LIB-24: the removal of the grants after a connection leaves an unblocked account alone", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  await connect(a1, a2);
  await connect(a1, a3);
  let c1 = conversationsOf(a1);
  value(await c1.block("a2"));
  value(await c1.block("a3"));
  expect(await grantsOf(h, a1)).toEqual([]);

  // The session of a1 opens again: the removal of the grants of the blocked accounts is held at the first account.
  const gate = deferred();
  const removed = deferred();
  let held = false;
  const restore = withFetch(async (url, method, request) => {
    if (held || method !== "DELETE" || !url.startsWith(`${ORIGIN}/v1/accounts/a1/grants/`)) return null;
    held = true;
    await gate.promise;
    const answer = await request();
    removed.resolve();
    return answer;
  });
  try {
    a1.stop();
    await a1.start({
      beforeOpen: (client) => {
        c1 = conversationsOf(client);
      },
    });
    await waitFor(() => held, "the removal of the grants");

    // The second account is unblocked while the removal waits: its grant is set again, and the list of the blocked
    // accounts that the removal read is no longer true for it.
    value(await c1.unblock("a3"));
    expect(await grantsOf(h, a1)).toEqual(["a3"]);
    gate.resolve();
    await removed.promise;
    await tick();
    expect(await grantsOf(h, a1)).toEqual(["a3"]);
    expect(value(await c1.blocks())).toEqual(["a2"]);
  } finally {
    gate.resolve();
    restore();
  }
});

test("M5-S2-T07: only a code that the gateway documents is the reason of a failure", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);

  // a1 holds the intact conversation as stalled: each call of `open` asks the gateway for a new group, which it
  // refuses because the old one is unbroken.
  await markStalled(a1, group);

  // A gateway that is not honest answers the creation of a group with a code of its own.
  a1.connection.tamperAnswer("create_group", () => ({ type: "error", code: "corrupt", message: "The group record is not a group record." }));
  expectFailure(await c1.open("a2"), "refused");
  expect(value(await a1.groups.list())).toEqual([group]);
  a1.connection.tamperAnswer("create_group", () => ({ type: "error", code: "internal", message: "The gateway failed." }));
  expectFailure(await c1.open("a2"), "refused");
  // A code that the gateway documents is the reason.
  a1.connection.tamperAnswer("create_group", () => ({ type: "error", code: "forbidden", message: "The kind of the group does not permit this creator." }));
  expectFailure(await c1.open("a2"), "forbidden");
  expect(value(await c1.open("a2"))).toBe(group);

  // The same for the answer to a commit.
  a1.connection.tamperAnswer("commit", (answer) => ({ ...answer, code: "protocol" }));
  expectFailure(await a1.outbox.commit(group, [], []), "refused");
  a1.connection.tamperAnswer("commit", () => ({ type: "error" }));
  expectFailure(await a1.outbox.commit(group, [], []), "refused");
  a1.connection.tamperAnswer("commit", (answer) => ({ ...answer, code: "forbidden" }));
  expectFailure(await a1.outbox.commit(group, [], []), "forbidden");
  a1.connection.tamperAnswer("commit", (answer) => ({ ...answer, code: "too_large" }));
  expectFailure(await a1.outbox.commit(group, [], []), "too_large");

  // A message that the gateway refuses gives `refused`, whatever code it names.
  a1.connection.tamperAnswer("publish", () => ({ type: "error", code: "corrupt", status: 500 }));
  expectFailure(await a1.outbox.send(group, h.text("refused")), "refused");
  expect((await entryOf(a1, group))?.outgoing).toEqual([]);
});

test("M5-S2-T09: close ends the wait for a welcome and settles each open call with unknown", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  let c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The person accepts while the device of a1 has no session: the decision reaches the gateway, and no
  // conversation is created.
  const link = value(await c1.invite());
  value(await c2.redeem(link));
  const request = only(value(await c1.requests()));
  a1.stop();
  expect((await c1.decide(request.inviteId, true)).ok).toBe(false);
  value(await c2.refresh());
  await a1.start();
  c1 = conversationsOf(a1);

  // a1 creates the conversation and adds a2, whose events are held: the gateway holds one unbroken group of
  // the two accounts.
  const gate = deferred();
  a2.connection.holdEvent(1, gate.promise);
  a2.connection.holdEvent(2, gate.promise);
  const group = value(await within(c1.open("a2"), "the conversation of a1"));
  expect(a1.connection.count("commit")).toBe(1);

  // a2 asks for the conversation: the gateway refuses its group, and both calls of `open` wait for the welcome
  // of the group of a1.
  const timeouts = trackTimeouts();
  try {
    const first = c2.open("a1");
    const second = c2.open("a1");
    await waitFor(() => a2.connection.count("create_group") === 1, "the group that a2 asks for");
    expect(timeouts.live()).toBe(1);

    // The conversations are closed: the wait ends at once, each open call settles with unknown, and the timeout
    // of the wait is gone.
    c2.close();
    const closed = unknown("The conversations are closed.");
    expect(await within(first, "the first call")).toEqual(closed);
    expect(await within(second, "the second call")).toEqual(closed);
    expect(timeouts.live()).toBe(0);

    // A later call gives unknown and starts no request and no frame; a second close does nothing.
    const frames = a2.connection.frames.length;
    const invites = h.requests("GET", "/v1/invites") + h.requests("POST", "/v1/invites");
    c2.close();
    expect(await c2.open("a1")).toEqual(closed);
    expect(await c2.invite()).toEqual(closed);
    expect(await c2.refresh()).toEqual(closed);
    expect(await c2.requests()).toEqual(closed);
    expect(await c2.block("a1")).toEqual(closed);
    expect(await c2.unblock("a1")).toEqual(closed);
    expect(a2.connection.frames.length).toBe(frames);
    expect(h.requests("GET", "/v1/invites") + h.requests("POST", "/v1/invites")).toBe(invites);

    // The reads of the storage are left as they are.
    expect(value(await c2.blocks())).toEqual([]);
    expect(await c2.blocked("a1")).toBe(false);

    // The events come after the close: the welcome is not opened, and the conversation of a1 is still the one
    // of a2.
    gate.resolve();
    await tick();
    expect(a2.connection.received.map((frame) => frame.kind)).toEqual(["welcome"]);
    expect(a2.connection.count("receipt")).toBe(0);
    expect(await entryOf(a2, group)).toBeNull();
    expect(h.requests("GET", "/v1/invites") + h.requests("POST", "/v1/invites")).toBe(invites);
    expect(value(await c1.open("a2"))).toBe(group);
  } finally {
    gate.resolve();
    timeouts.restore();
  }
});

test("M5-S2-T09: close ends the request that is under way and starts no request, commit or group_sync work", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  const link = value(await conversationsOf(a3).invite());

  // The removal of the grant of a2 does not answer.
  const real = globalThis.fetch;
  const path = `${ORIGIN}/v1/accounts/a1/grants/a2`;
  let reached = false;
  let ended = false;
  let started = 0;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${ORIGIN}/`)) return real(input, init);
    started += 1;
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
    const blocking = c1.block("a2");
    await waitFor(() => reached, "the removal of the grant of a2");

    // The conversations are closed while the request is under way: the request is ended, and the block ends
    // with an answer that is not known.
    c1.close();
    expect(await within(blocking, "the block")).toEqual(unknown("The gateway did not answer the request."));
    expect(ended).toBe(true);

    // The mark of the block stays stored: the next connection removes the grant again.
    expect(await c1.blocked("a2")).toBe(true);
    expect(value(await c1.blocks())).toEqual(["a2"]);

    // A later call gives unknown and starts no request.
    const closed = unknown("The conversations are closed.");
    const requests = started;
    const frames = a1.connection.frames.length;
    expect(await c1.open("a2")).toEqual(closed);
    expect(await c1.invite()).toEqual(closed);
    expect(await c1.redeem(link)).toEqual(closed);
    expect(await c1.refresh()).toEqual(closed);
    expect(await c1.requests()).toEqual(closed);
    expect(await c1.decide(linkOf(link).id, true)).toEqual(closed);
    expect(await c1.block("a2")).toEqual(closed);
    expect(await c1.unblock("a2")).toEqual(closed);
    expect(started).toBe(requests);

    // A second device of a2 registers: the gateway tells the conversation that it is pending, and a frame of a
    // gateway that is not honest says the same. No commit and no request starts.
    const d9 = await h.client("a2", "d9", { identity: await secondDeviceIdentity(a2) });
    expect(d9.identity.identityKey).toBe(a2.identity.identityKey);
    const registered = started;
    await a1.connection.inject("group_sync", {
      type: "group_sync",
      group_id: group,
      epoch: 1,
      additions: [{ account: "a2", device_id: "d9" }],
      removals: [],
    });
    await waitFor(
      () => a1.connection.incoming.some((frame) => textOf(frame, "type") === "group_sync" && textOf(frame, "group_id") === group),
      "the pending changes of the group",
    );
    await tick();
    expect(a1.connection.frames.length).toBe(frames);
    expect(started).toBe(registered);
    expect((await entryOf(a1, group))?.state?.leaves).toEqual(["d1", "d2"]);
  } finally {
    globalThis.fetch = real;
  }
});

test("M5-S2-T09: the link of a blocked account is removed instead of being sent again", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  /** The request of the redemption of a link never reaches the gateway: the link stays stored. */
  async function lostRequest(link: string): Promise<() => void> {
    const path = `${ORIGIN}/v1/invites/${linkOf(link).id}/redemption`;
    let lost = true;
    return withFetch((url, method) => {
      if (!lost || url !== path || method !== "POST") return null;
      lost = false;
      return Promise.reject(new Error("The request of the test is lost."));
    });
  }

  // The link of a1 is stored, and a2 blocks a1: the block removes the link, and a refresh sends nothing again.
  const link = value(await c1.invite());
  const id = linkOf(link).id;
  const restore = await lostRequest(link);
  try {
    expect((await c2.redeem(link)).ok).toBe(false);
    expect(a2.raw.keys()).toContain(`redemption/${id}`);
    expect(await stateOf(h, a1, id)).toBe("open");

    value(await c2.block("a1"));
    expect(a2.raw.keys()).not.toContain(`redemption/${id}`);
    expect(await grantsOf(h, a2)).toEqual([]);
    value(await c2.refresh());
    expect(await stateOf(h, a1, id)).toBe("open");
    expect(h.requests("POST", `/v1/invites/${id}/redemption`)).toBe(0);
    expect(await grantsOf(h, a2)).toEqual([]);
  } finally {
    restore();
  }

  // A block that another device of the person made: the refresh removes the link instead of sending it again.
  value(await c2.unblock("a1"));
  const second = value(await c1.invite());
  const secondId = linkOf(second).id;
  const restoreAgain = await lostRequest(second);
  try {
    expect((await c2.redeem(second)).ok).toBe(false);
    expect(a2.raw.keys()).toContain(`redemption/${secondId}`);
    // The mark of the block, as the block of another device of a2 stored it.
    value(await a2.store.write("block/a1", "1"));

    value(await c2.refresh());
    expect(a2.raw.keys()).not.toContain(`redemption/${secondId}`);
    expect(await stateOf(h, a1, secondId)).toBe("open");
    expect(h.requests("POST", `/v1/invites/${secondId}/redemption`)).toBe(0);

    // The blocked account has no grant at the gateway, and its redemption is no message request.
    expect(await grantsOf(h, a2)).toEqual([]);
    expect(value(await c1.requests())).toEqual([]);
  } finally {
    restoreAgain();
  }
});

test("M5-S2-T09: redeem refuses the link of a blocked account, and a block during a redeem wins", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);
  const blocked = failure("blocked", "The account is blocked.");

  // A link of a1, and a block of a1: the link is refused before it is stored, and nothing is sent.
  const link = value(await c1.invite());
  const id = linkOf(link).id;
  value(await c2.block("a1"));
  expect(await c2.redeem(link)).toEqual(blocked);
  expect(a2.raw.keys()).not.toContain(`redemption/${id}`);
  expect(h.requests("POST", `/v1/invites/${id}/redemption`)).toBe(0);
  expect(await stateOf(h, a1, id)).toBe("open");
  expect(await grantsOf(h, a2)).toEqual([]);

  // The person unblocks the account and redeems the link: then the redemption is a message request.
  value(await c2.unblock("a1"));
  value(await c2.redeem(link));
  expect(await stateOf(h, a1, id)).toBe("waiting");
  value(await c1.decide(id, false));
  value(await c2.refresh());

  // The request of a redemption is held before it reaches the gateway, and the block of a1 comes while it
  // waits: the block removes the grant that the request set, and the link of the account.
  const second = value(await c1.invite());
  const secondId = linkOf(second).id;
  const secondPath = `${ORIGIN}/v1/invites/${secondId}/redemption`;
  const gate = deferred();
  let held = false;
  const restore = withFetch(async (url, method, request) => {
    if (url !== secondPath || method !== "POST") return null;
    held = true;
    await gate.promise;
    return request();
  });
  try {
    const redeeming = c2.redeem(second);
    await waitFor(() => held, "the request of the redemption");
    const blocking = c2.block("a1");
    gate.resolve();
    value(await within(redeeming, "the redemption"));
    value(await within(blocking, "the block"));

    expect(await stateOf(h, a1, secondId)).toBe("waiting");
    expect(await grantsOf(h, a2)).toEqual([]);
    expect(a2.raw.keys()).not.toContain(`redemption/${secondId}`);
    expect(await c2.blocked("a1")).toBe(true);
  } finally {
    gate.resolve();
    restore();
  }

  // The block holds the turn of a1 when a redeem starts: the link is stored, and then removed without a request.
  const third = value(await c1.invite());
  const thirdId = linkOf(third).id;
  const mark = deferred();
  let waiting = false;
  const store = a2.store;
  const slow = {
    ...store,
    async write(key: string, value: string): Promise<Outcome<void>> {
      if (key === "block/a1") {
        waiting = true;
        await mark.promise;
      }
      return store.write(key, value);
    },
  };
  const c3 = openConversations(a2.connection, a2.tokens, a2.identity, a2.engine, a2.groups, a2.book, a2.inbox, a2.outbox, slow);
  value(await c2.unblock("a1"));
  const blocking = c3.block("a1");
  await waitFor(() => waiting, "the mark of the block");
  const redeeming = c3.redeem(third);
  await waitFor(() => a2.raw.keys().includes(`redemption/${thirdId}`), "the stored link of a1");
  mark.resolve();
  expect(await within(redeeming, "the redemption")).toEqual(blocked);
  value(await within(blocking, "the block"));
  expect(h.requests("POST", `/v1/invites/${thirdId}/redemption`)).toBe(0);
  expect(a2.raw.keys()).not.toContain(`redemption/${thirdId}`);
  expect(await stateOf(h, a1, thirdId)).toBe("open");
  expect(await grantsOf(h, a2)).toEqual([]);

  // The account of a link is a claim: the link says a9, the gateway names the blocked a1. The link is refused,
  // and the grant that the redemption gave to a1 is removed.
  const fourth = value(await c1.invite());
  const fourthId = linkOf(fourth).id;
  const foreign = changeLink(fourth, (fragment) => ({ ...fragment, account: "a9" }));
  expect(linkOf(foreign).account).toBe("a9");
  expectFailure(await c2.redeem(foreign), "link");
  expect(a2.raw.keys()).not.toContain(`redemption/${fourthId}`);
  expect(await stateOf(h, a1, fourthId)).toBe("waiting");
  expect(await grantsOf(h, a2)).toEqual([]);
});
