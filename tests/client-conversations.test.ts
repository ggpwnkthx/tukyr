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
import { success, type Failure, type Outcome } from "../src/result.ts";
import {
  deferred,
  entryOf,
  isGroupKey,
  ORIGIN,
  otherIdentityKey,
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
