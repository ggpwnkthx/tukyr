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
import { parseInviteLink, type InviteLink } from "../src/client/invites.ts";
import type { Failure, Outcome } from "../src/result.ts";
import {
  deferred,
  entryOf,
  isMessageKey,
  numberOf,
  otherIdentityKey,
  secondDeviceIdentity,
  startHarness,
  textsOf,
  textOf,
  tick,
  value,
  waitFor,
  type Client,
  type Harness,
} from "./fixtures/client-messages.ts";

const running: Harness[] = [];

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.stop();
});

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

/** Waits for one more receipt of a client than the number of its receipts at the call. */
function receiptAfter(client: Client): () => Promise<void> {
  const count = client.connection.count("receipt");
  return () => waitFor(() => client.connection.count("receipt") > count, `the receipt ${count + 1} of ${client.account}`);
}

/** The types of the frames that a client gave to its session, in the order of the calls. */
function typesOf(client: Client): (string | null)[] {
  return client.connection.frames.map((frame) => textOf(frame, "type"));
}

/**
 * The exchange of two clients that a block must not change: a message and a
 * commit of the second client, a commit that neither client can process, a
 * conversation that the second client starts again, a pending device of the
 * second client, and a last message. With `withBlock` the first client blocks
 * the second one after the gateway accepted the first message and before the
 * first client gets it, and it unblocks the second one before the last
 * message.
 *
 * The function gives the types of the frames that the first client sent and
 * the texts that its application received, each in the order of the calls.
 * Each step waits for the state that its frames leave.
 */
async function exchange(h: Harness, first: Client, second: Client, withBlock: boolean): Promise<{ types: (string | null)[]; texts: string[] }> {
  let c1 = conversationsOf(first);
  const c2 = conversationsOf(second);
  const group = await connect(first, second);

  // A message that the gateway accepts before the block and that the first client gets after it.
  let receipt = receiptAfter(first);
  const number = nextNumber(first, second);
  const gate = deferred();
  first.connection.holdEvent(number, gate.promise);
  value(await second.outbox.send(group, h.text("one")));
  await waitFor(() => second.accepted.length === 1, "the acceptance of the first message");
  await waitFor(() => first.connection.received.some((frame) => numberOf(frame, "number") === number), "the first message at the first client");
  if (withBlock) {
    const frames = first.connection.frames.length;
    value(await c1.block(second.account));
    // The block sends no frame: the blocked account gets no notice of it.
    expect(first.connection.frames.length).toBe(frames);
  }
  gate.resolve();
  await receipt();

  // A commit of the second client.
  receipt = receiptAfter(first);
  value(await second.outbox.commit(group, [], []));
  await receipt();

  // A commit of the second client that neither client can process: each one reports the commit, and each entry is
  // stalled. The call of the outbox of the second client waits for an event that its own inbox refused, and it
  // ends when that outbox closes below.
  const refuseCommit = (frame: object): object => (textOf(frame, "kind") === "commit" ? { ...frame, payload: "AAAA" } : frame);
  first.connection.tamperEvent(refuseCommit);
  second.connection.tamperEvent(refuseCommit);
  const committed = second.outbox.commit(group, [], []);
  await waitFor(async () => {
    const entryOfFirst = await entryOf(first, group);
    const entryOfSecond = await entryOf(second, group);
    return entryOfFirst?.stalled === true && entryOfSecond?.stalled === true;
  }, "the stalled entries of both clients");
  expect(first.connection.count("commit_invalid")).toBe(1);
  first.connection.tamperEvent((frame) => frame);
  second.connection.tamperEvent((frame) => frame);

  // The second client starts the conversation again: the first client joins it by the welcome, and it gets a message of it.
  receipt = receiptAfter(first);
  const again = value(await c2.open(first.account));
  expect(again).not.toBe(group);
  await waitFor(async () => hasState(first, again), "the welcome of the new conversation");
  await receipt();
  receipt = receiptAfter(first);
  value(await second.outbox.send(again, h.text("two")));
  await receipt();

  // The second client sets the timer: it takes effect with a block too, or the next messages of the first client would show the block.
  receipt = receiptAfter(first);
  value(await second.outbox.send(again, { ...h.text(""), kind: "timer", timer: 3600, body: { seconds: 3600 } }));
  await receipt();
  expect((await entryOf(first, again))?.timer).toBe(3600);
  if (withBlock) {
    // The application got nothing of the blocked account, and no message of it is stored.
    expect(first.events).toEqual([]);
    expect(first.raw.keys().filter(isMessageKey)).toEqual([]);
  }

  // A second device of the second client, with the identity key of its account, takes the place of its first
  // device. No session of a member is open while the devices change, so that the first client gets one frame
  // of the pending changes when its session opens again. The new device knows the identity key of the first
  // client, as a device of the person of the second client knows the keys of its contacts.
  const types = typesOf(first);
  const seen = textsOf(first.events);
  const identity = await secondDeviceIdentity(second);
  first.stop();
  second.stop();
  second.outbox.close();
  await committed;
  const other = await h.client(second.account, `${second.deviceId}b`, { identity });
  value(await other.book.pin(first.account, first.identity.identityKey, "invited"));
  await waitFor(async () => {
    const available = await h.available(other, second.account);
    return available.filter((item) => item.device_id === other.deviceId).length === 5;
  }, "the key packages of the second device");
  const removed = await h.call(second, "DELETE", `/v1/devices/${second.deviceId}`);
  expect(removed.status).toBe(200);
  await first.start({
    beforeOpen: (client) => {
      c1 = conversationsOf(client);
    },
  });
  await waitFor(async () => {
    const entry = await entryOf(first, again);
    return entry?.state?.leaves.includes(other.deviceId) === true && (await hasState(other, again));
  }, "the commit that adds the second device");

  // The unblock, and a last message of the new device in the conversation that the second client started
  // during the block.
  value(await c1.unblock(second.account));
  value(await other.outbox.send(again, h.text("three")));
  await waitFor(() => textsOf(first.events).includes("three"), "the text after the unblock");
  expect(value(await c1.open(second.account))).toBe(again);
  return { types: [...types, ...typesOf(first)], texts: [...seen, ...textsOf(first.events)] };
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

test("LIB-24 LIB-36: a block is at the gateway until the unblock", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const a3 = await h.client("a3", "d3");
  const group = await connect(a1, a2);
  const c1 = conversationsOf(a1);
  const path = "/v1/accounts/a1/blocks/a2";
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  expect(value(await c1.blocks())).toEqual([]);

  // The block is at the gateway, and it changes no grant.
  value(await c1.block("a2"));
  expect(h.requests("PUT", path)).toBe(1);
  expect(h.requests("DELETE", path)).toBe(0);
  expect(await c1.blocked("a2")).toBe(true);
  expect(await c1.blocked("a1")).toBe(false);
  expect(await conversationsOf(a2).blocked("a2")).toBe(false);
  expect(value(await c1.blocks())).toEqual(["a2"]);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);

  // A message of the blocked account gets the answer of a message without a block. The first client sends
  // nothing to the group and tells the second client nothing.
  const before = framesTo(a1, group);
  expect(before).toBe(2);
  const receipt = receiptAfter(a1);
  value(await a2.outbox.send(group, h.text("while blocked")));
  expect(a2.connection.answers.filter((answer) => textOf(answer, "type") === "published")).toHaveLength(1);
  expect(a2.connection.answers.some((answer) => textOf(answer, "type") === "error")).toBe(false);
  await receipt();
  expect(framesTo(a1, group)).toBe(before);
  // The second client is told nothing: its application gets its own message and no notice of the block.
  expect(textsOf(a2.events)).toEqual(["while blocked"]);
  expectFailure(await c1.open("a2"), "blocked");
  expect(framesTo(a1, group)).toBe(before);

  // The unblock removes the block at the gateway, and a new message of the second client arrives in the same
  // conversation.
  value(await c1.unblock("a2"));
  expect(h.requests("DELETE", path)).toBe(1);
  expect(await c1.blocked("a2")).toBe(false);
  expect(value(await c1.blocks())).toEqual([]);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  expect(value(await c1.open("a2"))).toBe(group);
  value(await a2.outbox.send(group, h.text("after the unblock")));
  await waitFor(() => textsOf(a1.events).includes("after the unblock"), "the text after the unblock");
  expect(textsOf(a1.events)).toEqual(["after the unblock"]);

  // An account that is no accepted contact gets no grant, an account that is not blocked is left as it is,
  // and neither the own account nor no account can be blocked.
  value(await c1.block("a3"));
  expect(h.requests("PUT", "/v1/accounts/a1/blocks/a3")).toBe(1);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  value(await c1.unblock("a3"));
  value(await c1.unblock("a2"));
  value(await c1.unblock("a3"));
  expect(h.requests("DELETE", path)).toBe(1);
  expect(h.requests("DELETE", "/v1/accounts/a1/blocks/a3")).toBe(1);
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
  expect(value(await c1.blocks())).toEqual([]);
  expectFailure(await c1.block(""), "account");
  expectFailure(await c1.block("a1"), "account");
  expectFailure(await c1.unblock(""), "account");
  expectFailure(await c1.unblock("a1"), "account");
  expect(await grantsOf(h, a1)).toEqual(["a2"]);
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

test("LIB-26: the redemption of a blocked account stays open", async () => {
  const h = await startHarness();
  running.push(h);
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");
  const c1 = conversationsOf(a1);
  const c2 = conversationsOf(a2);

  // The blocked account redeems a new invite: the redemption waits at the gateway, and it is no message request.
  value(await c1.block("a2"));
  const link = value(await c1.invite());
  const inviteId = linkOf(link).id;
  value(await c2.redeem(link));
  expect(await stateOf(h, a1, inviteId)).toBe("waiting");
  expect(value(await c1.requests())).toEqual([]);
  value(await c1.refresh());
  expect(await stateOf(h, a1, inviteId)).toBe("waiting");
  expect(value(await c1.requests())).toEqual([]);
  expect(await a1.book.read("a2")).toEqual({ kind: "success", ok: true, value: null });

  // An account that was no accepted contact gets no right: no grant, no conversation, no decision of the
  // library, and the first client redeems no link of it. The redeemer is told nothing.
  expect(await grantsOf(h, a1)).toEqual([]);
  expectFailure(await c1.open("a2"), "blocked");
  expectFailure(await c1.decide(inviteId, true), "blocked");
  expect(await stateOf(h, a1, inviteId)).toBe("waiting");
  expect(a1.connection.count("create_group")).toBe(0);
  const other = value(await c2.invite());
  const otherId = linkOf(other).id;
  expectFailure(await c1.redeem(other), "blocked");
  expect(h.requests("POST", `/v1/invites/${otherId}/redemption`)).toBe(0);
  expect(a1.raw.keys().filter((key) => key.startsWith("redemption/"))).toEqual([]);
  expect(await grantsOf(h, a1)).toEqual([]);
  value(await c2.refresh());
  expect(a2.raw.keys().filter((key) => key.startsWith("redemption/"))).toEqual([`redemption/${inviteId}`]);
  expect(await a2.book.read("a1")).toEqual({ kind: "success", ok: true, value: null });

  // The person unblocks the account: the redemption is a message request, and it can be decided.
  value(await c1.unblock("a2"));
  const request = only(value(await c1.requests()));
  expect(request.inviteId).toBe(inviteId);
  expect(request.account).toBe("a2");
  value(await c1.decide(inviteId, false));
  expect(await stateOf(h, a1, inviteId)).toBe("declined");
  value(await c2.refresh());
  expect(a2.raw.keys().filter((key) => key.startsWith("redemption/"))).toEqual([]);
});

test("LIB-27 LIB-37 LIB-42: a blocked account sees no difference", async () => {
  const h = await startHarness();
  running.push(h);
  const b1 = await h.client("b1", "e1");
  const b2 = await h.client("b2", "e2");
  const a1 = await h.client("a1", "d1");
  const a2 = await h.client("a2", "d2");

  // The same exchange without and with a block: the first client sends the same frames, and only its
  // application gets nothing of the second client until the unblock.
  const without = await exchange(h, b1, b2, false);
  const blocked = await exchange(h, a1, a2, true);
  expect(without.types).toEqual([
    "create_group",
    "commit",
    "receipt",
    "receipt",
    "receipt",
    "commit_invalid",
    "receipt",
    "receipt",
    "receipt",
    "receipt",
    "commit",
    "receipt",
    "receipt",
  ]);
  expect(blocked.types).toEqual(without.types);
  expect(without.texts).toEqual(["one", "two", "three"]);
  expect(blocked.texts).toEqual(["three"]);
});

test("LIB-40: a device is removed only in a commit that adds its replacement", async () => {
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

  // A second device of an account with the identity key of that account takes the place of its first device
  // while the other side has no session.
  const b1 = await h.client("b1", "e1");
  const b2 = await h.client("b2", "e2");
  const second = await connect(b1, b2);
  let c2 = conversationsOf(b1);
  b1.stop();
  const e9 = await h.client("b2", "e9", { identity: await secondDeviceIdentity(b2) });
  expect(e9.identity.identityKey).toBe(b2.identity.identityKey);
  value(await e9.book.pin("b1", b1.identity.identityKey, "invited"));
  const replaced = await h.call(b2, "DELETE", "/v1/devices/e2");
  expect(replaced.status).toBe(200);

  // The session of the other side opens again: one frame names the addition of e9 and the removal of e2, and
  // one commit does both.
  await b1.start({
    beforeOpen: (client) => {
      c2 = conversationsOf(client);
    },
  });
  await waitFor(async () => (await entryOf(b1, second))?.state?.leaves.join(",") === "e1,e9", "the replacement of the device");
  expect(b1.connection.count("commit")).toBe(1);
  expect(b1.connection.countSent("commit")).toBe(1);
  await waitFor(async () => hasState(e9, second), "the welcome of the second device");
  expect((await entryOf(e9, second))?.state?.leaves).toEqual(["e1", "e9"]);
  expect((await contactOf(b1, "b2")).state).toBe("invited");

  // The second device writes in the conversation.
  value(await e9.outbox.send(second, h.text("from the second device")));
  await waitFor(() => textsOf(b1.events).includes("from the second device"), "the text of the second device");
  value(await b1.outbox.send(second, h.text("to the second device")));
  await waitFor(() => textsOf(e9.events).includes("to the second device"), "the text of the first device");
  expect(value(await c2.open("b2"))).toBe(second);
});

