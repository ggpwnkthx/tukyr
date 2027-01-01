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
import { parseInviteLink, redemptionKey, sealAcceptance, type InviteLink } from "../src/client/invites.ts";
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

test("LIB-37: a message that the gateway accepted before the block is not given to the application", async () => {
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

test("LIB-36: unblock gives an accepted contact its grant again", async () => {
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
