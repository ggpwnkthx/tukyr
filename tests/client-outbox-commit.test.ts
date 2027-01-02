/**
 * The rules of `commit` of the outbox and the retries of a message that the
 * gateway limits, refuses or does not answer.
 *
 * The tests of the rules of `commit` run over the real gateway of the test
 * process with clients that open real sessions (see
 * `tests/fixtures/client-messages.ts`). The tests of the retries use a session
 * that answers what the test tells it to, because the gateway limits 120
 * publish requests in a minute and refuses no message of a group that is not
 * broken. The clock is a clock that the test moves, and no test waits for a
 * real time: a test that needs the timer of the outbox moves the clock and
 * waits for the tick of that timer.
 */

import { expect, test } from "bun:test";
import type { Content } from "../src/client/content.ts";
import type { GroupEntry } from "../src/client/groups.ts";
import type { Identity } from "../src/client/identity.ts";
import { toBase64Url } from "../src/client/keys.ts";
import { openOutbox, type Outbox } from "../src/client/outbox.ts";
import { failure, success, unknown, type Outcome } from "../src/result.ts";
import {
  defaultCredentialTypes,
  encode,
  generateKeyPackageWithKey,
  getCiphersuiteImpl,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
  type MlsKeyPackage,
} from "ts-mls";
import {
  deferred,
  entryOf,
  framesOf,
  isOutgoingKey,
  localClient,
  localGroup,
  manualClock,
  NOW,
  startHarness,
  stubConnection,
  stubTokens,
  textsOf,
  textOf,
  tick,
  value,
  waitFor,
  within,
  type Client,
  type FaultConnection,
  type Harness,
  type ManualClock,
} from "./fixtures/client-messages.ts";

/** The name of the cipher suite 1 of RFC 9420. */
const CIPHER_SUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519";

const encoder = new TextEncoder();

/**
 * The protocol part of a key package of a device, with a credential that the
 * test chooses and with a lifetime that ended when `expired` is true.
 */
async function keyPackageOf(identity: Identity, credential: string, expired: boolean): Promise<string> {
  const cipherSuite = await getCiphersuiteImpl(CIPHER_SUITE);
  const [publicKey, signKey] = await Promise.all([
    crypto.subtle.exportKey("raw", identity.signatureKeys.publicKey),
    crypto.subtle.exportKey("pkcs8", identity.signatureKeys.privateKey),
  ]);
  const made = await generateKeyPackageWithKey({
    credential: { credentialType: defaultCredentialTypes.basic, identity: encoder.encode(credential) },
    capabilities: {
      versions: [protocolVersions.mls10],
      ciphersuites: [cipherSuite.id],
      extensions: [],
      proposals: [],
      credentials: [defaultCredentialTypes.basic],
    },
    extensions: [],
    lifetime: expired ? { notBefore: 0n, notAfter: 1n } : { notBefore: 0n, notAfter: 4_102_444_800n },
    signatureKeyPair: { publicKey: new Uint8Array(publicKey), signKey: new Uint8Array(signKey) },
    cipherSuite,
  });
  const message: MlsKeyPackage = { wireformat: wireformats.mls_key_package, keyPackage: made.publicPackage, version: protocolVersions.mls10 };
  return toBase64Url(encode(mlsMessageEncoder, message));
}

/** The proposals of the last commit that a client sent. */
function proposalsOf(client: Client): Record<string, unknown>[] {
  const frame = framesOf(client.connection, "commit").at(-1);
  const proposals: unknown = frame?.proposals;
  if (!Array.isArray(proposals)) throw new Error("The commit of the test has no proposals.");
  return proposals.map((proposal: unknown) => {
    if (typeof proposal !== "object" || proposal === null) throw new Error("A proposal of the commit is no object.");
    return proposal as Record<string, unknown>;
  });
}

/** Takes key packages of a device of an account for a client that adds no one. */
async function takeFor(h: Harness, taker: Client, account: string, count: number, deviceId: string): Promise<void> {
  const listed = (await h.available(taker, account)).filter((item) => item.device_id === deviceId);
  for (const item of listed.slice(0, count)) {
    const response = await h.call(taker, "POST", `/v1/accounts/${account}/key-packages/${item.id}/take`, { device_id: taker.deviceId });
    expect(response.status).toBe(200);
  }
}

/** A client without a session of the gateway, whose session answers what the test tells it to. */
async function stubOutbox(
  clock: ManualClock,
  answer: (frame: object) => Outcome<object>,
): Promise<{ group: string; connection: FaultConnection; outbox: Outbox; read: () => Promise<number>; entry: () => Promise<GroupEntry | null> }> {
  const client = await localClient("a1", "d1");
  const group = await localGroup(client, "device", ["a1"]);
  const connection = stubConnection(answer);
  const outbox = openOutbox(connection, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  return {
    group,
    connection,
    outbox,
    read: async () => value(await client.groups.read(group))?.outgoing.length ?? 0,
    entry: async () => value(await client.groups.read(group)),
  };
}

/** The answer of a session that accepts a message. */
function published(frame: object): Outcome<object> {
  return success({ type: "published", request_id: textOf(frame, "request_id"), message_id: "message-of-the-stub", sequence: 1 });
}

/** The answer of a session that refuses a message with a code. */
function refused(frame: object, code: string): Outcome<object> {
  return success({ type: "error", request_id: textOf(frame, "request_id"), code, status: 400, message: "The stub session refuses the message." });
}

/** A content of the kind `text`. */
function content(clock: ManualClock): Content {
  return { version: 1, kind: "text", id: "m1", timer: null, sentAt: clock.now(), body: { text: "one message" } };
}

test("IDN-35: a false device listed before the real one is left out", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    // A second device of the account of the second client, whose certificate names another identity key than the pinned key.
    // The identifier of its key package starts with a character that no random identifier has, so that the directory lists it first.
    const falseDevice = await h.client("a2", "d9");
    const a3 = await h.client("a3", "d3");
    await takeFor(h, a3, "a2", 1, "d9");
    await h.publish(falseDevice, "!false-1");
    const group = await h.group(a1, a2);

    // The directory lists the false device before the real one.
    const listed = await h.available(a1, "a2");
    expect(listed[0]?.device_id).toBe("d9");
    expect(listed.map((item) => item.device_id)).toContain("d2");

    // The commit adds the real device and not the false one.
    const committed = await a1.outbox.commit(group, ["a2"], []);
    expect(committed.ok).toBe(true);
    expect(committed.ok && committed.value.leaves).toEqual(["d1", "d2"]);
    expect(proposalsOf(a1)).toHaveLength(1);
    expect(proposalsOf(a1)[0]?.leaf).toBe("d2");
    expect(proposalsOf(a1)[0]?.account).toBe("a2");
    await waitFor(async () => (await entryOf(a2, group))?.state !== null, "the welcome of the second client");

    // The key of the false device was presented, and the contact of the second account is `changed`.
    expect(value(await a1.book.read("a2"))?.state).toBe("changed");
  } finally {
    await h.stop();
  }
});

test("IDN-35: an expired key package is replaced by another one of the same device", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const a3 = await h.client("a3", "d3");
    const group = await h.group(a1, a2);
    // The second client holds one key package whose lifetime ended, and one that is valid.
    await takeFor(h, a3, "a2", 4, "d2");
    const expired = await keyPackageOf(a2.identity, a2.identity.certificate, true);
    await h.publish(a2, "!expired-1", expired);

    // The first key package of the device is the expired one: the outbox takes another one of the same device.
    const committed = await a1.outbox.commit(group, ["a2"], []);
    expect(committed.ok).toBe(true);
    expect(proposalsOf(a1)).toHaveLength(1);
    expect(proposalsOf(a1)[0]?.leaf).toBe("d2");
    expect(proposalsOf(a1)[0]?.key_package).not.toBe("!expired-1");
    expect(h.requests("POST", "/v1/accounts/a2/key-packages/!expired-1/take")).toBe(1);
    await waitFor(async () => (await entryOf(a2, group))?.state !== null, "the welcome of the second client");

    // In a second conversation the four key packages of the device that the directory lists first are expired: the outbox tries three of them, sends no commit and gives the refusal.
    const b1 = await h.client("b1", "e1");
    const b2 = await h.client("b2", "e2");
    const second = await h.group(b1, b2);
    await takeFor(h, a3, "b2", 4, "e2");
    const ended = await keyPackageOf(b2.identity, b2.identity.certificate, true);
    for (const id of ["!expired-1", "!expired-2", "!expired-3", "!expired-4"]) await h.publish(b2, id, ended);
    expect(await b1.outbox.commit(second, ["b2"], [])).toEqual({
      kind: "failure",
      ok: false,
      reason: "key_package",
      message: "The key package has no protocol part.",
    });
    expect(framesOf(b1.connection, "commit")).toHaveLength(0);
    expect(h.requests("POST", "/v1/accounts/b2/key-packages/!expired-1/take")).toBe(1);
    expect(h.requests("POST", "/v1/accounts/b2/key-packages/!expired-2/take")).toBe(1);
    expect(h.requests("POST", "/v1/accounts/b2/key-packages/!expired-3/take")).toBe(1);
    expect(h.requests("POST", "/v1/accounts/b2/key-packages/!expired-4/take")).toBe(0);
  } finally {
    await h.stop();
  }
});

test("IDN-35: an account without a device that passes the check gets no commit", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const group = await h.group(a1, a2);
    // The third account is no contact of the first client, and the key package of the fourth account holds a connection token instead of a device certificate.
    const a3 = await h.client("a3", "d3");
    const a4 = await h.client("a4", "d4");
    await takeFor(h, a3, "a4", 2, "d4");
    const token = value(await a4.tokens.current()).token;
    const withToken = await keyPackageOf(a4.identity, token, false);
    await h.publish(a4, "!token-1", withToken);
    await h.publish(a4, "!token-2", withToken);

    // No device is left for an account: no commit frame leaves, and the outbox gives the first refusal, in the order of the accounts.
    expect(await a1.outbox.commit(group, ["a4", "a3"], [])).toEqual({
      kind: "failure",
      ok: false,
      reason: "certificate",
      message: "The device certificate is not valid.",
    });
    expect(await a1.outbox.commit(group, ["a3", "a4"], [])).toEqual({
      kind: "failure",
      ok: false,
      reason: "unknown_member",
      message: "The account is not a contact.",
    });
    expect(framesOf(a1.connection, "commit")).toHaveLength(0);
  } finally {
    await h.stop();
  }
});

test("LIB-18: an account whose devices are members already gets no commit", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const group = await h.conversation(a1, a2);
    const frames = a1.connection.count("commit");

    // The only device of the second account is a member already, and nothing is removed.
    const same = await a1.outbox.commit(group, ["a2"], []);
    expect(same.ok).toBe(true);
    expect(same.ok && same.value.epoch).toBe(1);
    expect(a1.connection.count("commit")).toBe(frames);

    // An account is no leaf: only a device identifier is removed.
    expect(await a1.outbox.commit(group, [], ["a2"])).toEqual({
      kind: "failure",
      ok: false,
      reason: "unknown_leaf",
      message: "The leaf is not a member of the group.",
    });
    expect(a1.connection.count("commit")).toBe(frames);

    // The removal of the device of the second client is a commit.
    const removed = await a1.outbox.commit(group, [], ["d2"]);
    expect(removed.ok).toBe(true);
    expect(removed.ok && removed.value.leaves).toEqual(["d1"]);
    expect(removed.ok && removed.value.epoch).toBe(2);
    expect(proposalsOf(a1)).toEqual([{ kind: "remove", leaf: "d2", key_package: null }]);
    // The second client is no member of the group: its state holds the leaf of the first client alone.
    await waitFor(async () => {
      const entry = await entryOf(a2, group);
      return entry?.state?.leaves.length === 1 && entry.number === 3;
    }, "the removal in the inbox of the second client");
    expect((await entryOf(a2, group))?.state?.leaves).toEqual(["d1"]);
  } finally {
    await h.stop();
  }
});

test("LIB-18: a commit that lost a race sends its key packages again", async () => {
  const h = await startHarness();
  try {
    // The first client keeps its storage to itself: no session of the gateway opens over it, so that no `resume` sends its pending commit.
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const client = await localClient("a1", "d1");
    value(await client.book.pin("a2", a2.identity.identityKey, "invited"));
    const group = await localGroup(client, "conversation", ["a1", "a2"]);
    const taken = (await h.available(a1, "a2"))[0];
    if (taken === undefined) throw new Error("The second client has no key package.");
    const takePath = `/v1/accounts/a2/key-packages/${taken.id}/take`;

    // The session of the first client refuses its first commit with the code `conflict` and accepts the second one.
    let attempts = 0;
    const connection = stubConnection((frame) => {
      if (textOf(frame, "type") !== "commit") return failure("unexpected", "The stub session answers no such frame.");
      attempts += 1;
      return attempts === 1
        ? success({ type: "commit_result", group_id: group, epoch: 0, code: "conflict" })
        : success({ type: "commit_result", group_id: group, epoch: 1 });
    });
    const outbox = openOutbox(connection, a1.tokens, client.identity, client.engine, client.groups, client.book, client.store, h.clock);

    const pending = outbox.commit(group, ["a2"], []);
    await waitFor(() => connection.count("commit") === 1, "the first commit");
    await waitFor(async () => {
      h.clock.advance(30);
      await tick();
      return connection.count("commit") === 2;
    }, "the second commit after the wait of 30 seconds");

    // No event of the accepted commit comes: after 30 seconds the call gives `unknown`, and the pending commit stays.
    let done = false;
    void pending.then(() => {
      done = true;
    });
    for (let count = 0; count < 4 && !done; count += 1) {
      h.clock.advance(30);
      await tick();
    }
    const committed = await within(pending, "the accepted commit");
    expect(committed).toEqual(unknown("The event of the accepted commit did not arrive."));
    const entry = value(await client.groups.read(group));
    expect(entry?.pending?.epoch).toBe(0);
    expect(entry?.pending?.state.epoch).toBe(1);
    expect(entry?.state?.epoch).toBe(0);
    // The key package was taken one time for the two attempts, and the second commit names it again.
    expect(h.requests("POST", takePath)).toBe(1);
    const frames = framesOf(connection, "commit");
    expect(frames).toHaveLength(2);
    const proposals = frames.map((frame) => frame.proposals);
    expect(proposals[0]).toHaveLength(1);
    expect(proposals[1]).toHaveLength(1);
    expect(proposals[1]).toEqual([{ kind: "add", leaf: "d2", key_package: taken.id, account: "a2", welcome: expect.any(String) }]);
    expect(frames[0]?.epoch).toBe(0);
    expect(frames[1]?.epoch).toBe(0);
  } finally {
    await h.stop();
  }
});

test("LIB-9: the key packages are filled again after a taken key package", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const a3 = await h.client("a3", "d3");
    const group = await h.group(a1, a2);
    const path = "/v1/services/client/key-packages";

    // The third client takes three of the five key packages of the first client, whose session stays open.
    await takeFor(h, a3, "a1", 3, "d1");
    expect(await h.available(a1, "a1")).toHaveLength(2);
    const published = h.requests("POST", path);

    // The first client takes a key package of the second account, and fills its own key packages up beside the commit.
    expect((await a1.outbox.commit(group, ["a2"], [])).ok).toBe(true);
    await waitFor(async () => (await h.available(a1, "a1")).length === 5, "the key packages of the first client");
    expect(h.requests("POST", path) - published).toBe(3);
  } finally {
    await h.stop();
  }
});

test("LIB-14: a message that the gateway limits is sent again after 60 seconds", async () => {
  const clock = manualClock();
  let limited = true;
  const { group, connection, outbox, read } = await stubOutbox(clock, (frame) =>
    textOf(frame, "type") !== "publish" ? failure("unexpected", "The stub session answers no such frame.") : limited ? refused(frame, "rate_limited") : published(frame),
  );
  const accepted: { messageId: string; at: number }[] = [];
  outbox.onAccepted((messageId, at) => {
    accepted.push({ messageId, at });
  });

  expect(await outbox.send(group, content(clock))).toEqual({
    kind: "unknown",
    ok: false,
    cause: "The gateway did not accept the message yet.",
  });
  expect(connection.count("publish")).toBe(1);
  // The outbox deletes no message in the state `sending`.
  expect(await read()).toBe(1);

  clock.advance(59);
  await tick();
  expect(connection.count("publish")).toBe(1);
  limited = false;
  clock.advance(1);
  await waitFor(() => accepted.length === 1, "the acceptance of the second attempt after 60 seconds");
  expect(connection.count("publish")).toBe(2);
  const frames = framesOf(connection, "publish");
  expect(frames[1]?.idempotency_key).toBe(frames[0]?.idempotency_key);
  expect(frames[1]?.message).toBe(frames[0]?.message);
  expect(accepted).toEqual([{ messageId: `${group}/a1/m1`, at: NOW + 60 }]);
});

test("LIB-14: a message without an answer stays in the outbox until the next connection", async () => {
  const clock = manualClock();
  let open = false;
  const { group, connection, outbox, read } = await stubOutbox(clock, (frame) =>
    textOf(frame, "type") !== "publish" ? failure("unexpected", "The stub session answers no such frame.") : open ? published(frame) : unknown("The session is not open."),
  );
  const accepted: string[] = [];
  outbox.onAccepted((messageId) => {
    accepted.push(messageId);
  });

  expect(await outbox.send(group, content(clock))).toEqual(unknown("The session is not open."));
  expect(connection.count("publish")).toBe(1);
  expect(await read()).toBe(1);
  expect(accepted).toEqual([]);

  // The next connection sends the same bytes with the same key again.
  open = true;
  await outbox.resume();
  expect(connection.count("publish")).toBe(2);
  const frames = framesOf(connection, "publish");
  expect(frames[1]?.idempotency_key).toBe(frames[0]?.idempotency_key);
  expect(frames[1]?.message).toBe(frames[0]?.message);
  expect(accepted).toEqual([`${group}/a1/m1`]);
  // A later connection sends nothing again.
  await outbox.resume();
  expect(connection.count("publish")).toBe(2);
});

test("LIB-14: a message that the gateway refuses is failed", async () => {
  const clock = manualClock();
  const { group, connection, outbox, read } = await stubOutbox(clock, (frame) =>
    textOf(frame, "type") !== "publish" ? failure("unexpected", "The stub session answers no such frame.") : refused(frame, "forbidden"),
  );
  const accepted: string[] = [];
  outbox.onAccepted((messageId) => {
    accepted.push(messageId);
  });

  expect(await outbox.send(group, content(clock))).toEqual({
    kind: "failure",
    ok: false,
    reason: "refused",
    message: "The gateway refused the message.",
  });
  expect(await read()).toBe(0);
  expect(accepted).toEqual([]);
  await outbox.resume();
  expect(connection.count("publish")).toBe(1);
});

test("LIB-14: the outbox keeps no record of a message that it deleted", async () => {
  const clock = manualClock();
  const client = await localClient("a1", "d1");
  const group = await localGroup(client, "device", ["a1"]);
  const connection = stubConnection((frame) =>
    textOf(frame, "type") !== "publish" ? failure("unexpected", "The stub session answers no such frame.") : refused(frame, "forbidden"),
  );
  const outbox = openOutbox(connection, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  expect((await outbox.send(group, content(clock))).ok).toBe(false);
  expect(client.raw.keys().filter(isOutgoingKey)).toEqual([]);
});

test("LIB-18: a pending commit is sent again and is never replaced", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const group = await h.group(a1, a2);

    // The gateway accepts the commit and its answer is lost; the event of the commit waits in front of the inbox.
    const gate = deferred();
    a1.connection.holdEvent(1, gate.promise);
    a1.connection.loseAnswer("commit", true);
    expect(await a1.outbox.commit(group, ["a2"], [])).toEqual(unknown("The answer is lost."));
    expect((await entryOf(a1, group))?.pending?.epoch).toBe(0);

    // A second call plans no new commit: it sends the frame of the pending commit again.
    const second = a1.outbox.commit(group, [], []);
    await waitFor(() => a1.connection.count("commit") === 2, "the frame of the pending commit again");
    const frames = framesOf(a1.connection, "commit");
    expect(frames[1]?.payload).toBe(frames[0]?.payload);
    expect(frames[1]?.epoch).toBe(0);
    expect(frames[1]?.proposals).toEqual(frames[0]?.proposals);

    // The gateway refuses the frame again with `conflict`; the own event takes the state of the pending commit.
    gate.resolve();
    const committed = await within(second, "the second call");
    expect(committed.ok && committed.value.epoch).toBe(1);
    const entry = await entryOf(a1, group);
    expect(entry?.pending).toBeNull();
    expect(entry?.state?.epoch).toBe(1);
    expect(a1.connection.count("commit_invalid")).toBe(0);
  } finally {
    await h.stop();
  }
});

test("LIB-18: a newer commit of another member clears the pending commit", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const group = await h.conversation(a1, a2);

    // The commit frame of the first client does not reach the gateway: its answer is not known.
    a1.connection.dropNext("commit");
    expect(await a1.outbox.commit(group, [], [])).toEqual(unknown("The frame is lost."));
    expect((await entryOf(a1, group))?.pending).not.toBeNull();

    // The second client commits at the epoch 1.
    const committed = await a2.outbox.commit(group, [], []);
    expect(committed.ok && committed.value.epoch).toBe(2);
    await waitFor(async () => (await entryOf(a1, group))?.state?.epoch === 2, "the commit of the second client in the inbox of the first client");

    // The inbox of the first client cleared the pending commit, and the next commit is planned at the epoch 2.
    expect((await entryOf(a1, group))?.pending).toBeNull();
    const again = await a1.outbox.commit(group, [], []);
    expect(again.ok && again.value.epoch).toBe(3);
    expect(framesOf(a1.connection, "commit").at(-1)?.epoch).toBe(2);
  } finally {
    await h.stop();
  }
});

test("LIB-18: a conflict without a newer commit marks the group stalled", async () => {
  const clock = manualClock();
  let conflict = true;
  const { group, connection, outbox, read, entry } = await stubOutbox(clock, (frame) =>
    textOf(frame, "type") !== "publish"
      ? failure("unexpected", "The stub session answers no such frame.")
      : conflict
        ? refused(frame, "conflict")
        : published(frame),
  );
  const accepted: string[] = [];
  outbox.onAccepted((messageId) => {
    accepted.push(messageId);
  });

  const sending = outbox.send(group, content(clock));
  await waitFor(() => connection.count("publish") === 1, "the frame of the message");
  // No newer commit arrives within 30 seconds: the group is marked, and the message stays in the outbox.
  clock.advance(30);
  await tick();
  expect(await within(sending, "the message")).toEqual(unknown("The gateway refused the message for its epoch."));
  expect((await entry())?.stalled).toBe(true);
  expect(await read()).toBe(1);
  expect(connection.count("publish")).toBe(1);

  // The message is tried again after 60 seconds, without a new connection.
  conflict = false;
  clock.advance(59);
  await tick();
  expect(connection.count("publish")).toBe(1);
  clock.advance(1);
  await waitFor(() => accepted.length === 1, "the message after 60 seconds");
  expect(accepted).toEqual([`${group}/a1/m1`]);
});

test("LIB-14: a message that becomes failed is reported", async () => {
  const clock = manualClock();
  let open = false;
  const { group, outbox } = await stubOutbox(clock, (frame) => {
    if (textOf(frame, "type") !== "publish") return failure("unexpected", "The stub session answers no such frame.");
    return open ? refused(frame, "forbidden") : unknown("The session is not open.");
  });
  const failed: string[] = [];
  outbox.onFailed((messageId) => {
    failed.push(messageId);
  });

  // The gateway refuses the message while it is sent.
  open = true;
  expect((await outbox.send(group, content(clock))).ok).toBe(false);
  expect(failed).toEqual([`${group}/a1/m1`]);

  // A second message stays in the outbox, and the gateway refuses it at the next start.
  open = false;
  expect(await outbox.send(group, { ...content(clock), id: "m2" })).toEqual(unknown("The session is not open."));
  expect(failed).toEqual([`${group}/a1/m1`]);
  open = true;
  await outbox.resume();
  expect(failed).toEqual([`${group}/a1/m1`, `${group}/a1/m2`]);
  await outbox.resume();
  expect(failed).toEqual([`${group}/a1/m1`, `${group}/a1/m2`]);
});

test("LIB-14: a message in the outgoing messages is sent once", async () => {
  const clock = manualClock();
  const { group, connection, outbox } = await stubOutbox(clock, () => unknown("The session is not open."));
  expect(await outbox.send(group, content(clock))).toEqual(unknown("The session is not open."));
  expect(await outbox.send(group, content(clock))).toEqual({
    kind: "failure",
    ok: false,
    reason: "duplicate",
    message: "The message was sent already.",
  });
  expect(connection.count("publish")).toBe(1);
});

test("LIB-14: a message that was sent already is refused", async () => {
  const h = await startHarness();
  try {
    const a1 = await h.client("a1", "d1");
    const a2 = await h.client("a2", "d2");
    const group = await h.conversation(a1, a2);
    const content = h.text("once");
    expect(await a1.outbox.send(group, content)).toEqual(success(`${group}/a1/m1`));

    // The inbox stored the own message: it is not in the outgoing messages any more.
    await waitFor(async () => (await entryOf(a1, group))?.outgoing.length === 0, "the own event of the first client");
    const frames = a1.connection.countSent("publish");
    const state = (await entryOf(a1, group))?.state;
    expect(await a1.outbox.send(group, content)).toEqual({
      kind: "failure",
      ok: false,
      reason: "duplicate",
      message: "The message was sent already.",
    });
    expect(a1.connection.countSent("publish")).toBe(frames);
    expect((await entryOf(a1, group))?.state?.bytes).toBe(state?.bytes);
    await waitFor(() => textsOf(a2.events).length === 1, "the message at the second client");
    expect(textsOf(a2.events)).toEqual(["once"]);
  } finally {
    await h.stop();
  }
});

test("M5-S2-T09: close settles each open call with unknown and starts nothing after it", async () => {
  const clock = manualClock();
  const client = await localClient("a1", "d1");
  const group = await localGroup(client, "device", ["a1"]);
  const connection = stubConnection((frame) => {
    const type = textOf(frame, "type");
    if (type === "publish") return published(frame);
    if (type === "commit") return success({ type: "commit_result", group_id: group, epoch: 0 });
    return failure("unexpected", "The stub session answers no such frame.");
  });
  const outbox = openOutbox(connection, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  const accepted: string[] = [];
  const failed: string[] = [];
  outbox.onAccepted((messageId) => {
    accepted.push(messageId);
  });
  outbox.onFailed((messageId) => {
    failed.push(messageId);
  });

  // A message whose answer is on its way, a commit that the gateway accepted and whose event does not come, and
  // a probe that waits for the turn of that commit.
  const gate = deferred();
  connection.holdAnswer("publish", gate.promise);
  const sending = outbox.send(group, content(clock));
  const committing = outbox.commit(group, [], []);
  const probing = outbox.probe(group);
  await waitFor(() => connection.count("publish") === 1 && connection.count("commit") === 1, "the frames of the message and of the commit");

  // Each open call settles with unknown at once.
  outbox.close();
  const closed = unknown("The outbox is closed.");
  expect(await within(sending, "the message")).toEqual(closed);
  expect(await within(committing, "the commit")).toEqual(closed);
  expect(await within(probing, "the probe")).toEqual(closed);

  // The answer of the message comes after the close: no handler is called, and the message and the pending
  // commit stay stored as they are.
  gate.resolve();
  await tick();
  expect(accepted).toEqual([]);
  expect(failed).toEqual([]);
  const stored = value(await client.groups.read(group));
  expect(stored?.outgoing.map((item) => item.messageId)).toEqual([`${group}/a1/m1`]);
  expect(stored?.pending).not.toBeNull();
  expect(client.raw.keys().filter(isOutgoingKey)).toEqual([`outgoing/${group}/a1/m1`]);

  // A later call gives unknown, sends no frame, writes nothing and calls no handler; the clock moves and a
  // second close does nothing.
  const frames = connection.frames.length;
  outbox.close();
  expect(await outbox.send(group, { ...content(clock), id: "m2" })).toEqual(closed);
  expect(await outbox.commit(group, [], [])).toEqual(closed);
  expect(await outbox.probe(group)).toEqual(closed);
  await outbox.resume();
  clock.advance(120);
  await tick();
  expect(connection.frames.length).toBe(frames);
  expect(accepted).toEqual([]);
  expect(failed).toEqual([]);
  expect(value(await client.groups.read(group))?.outgoing).toHaveLength(1);

  // The next start sends the message that waited, one time, and the frame of the pending commit again.
  const next = stubConnection((frame) =>
    textOf(frame, "type") === "publish" ? published(frame) : success({ type: "commit_result", group_id: group, epoch: 0 }),
  );
  const again = openOutbox(next, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  const acceptedAgain: string[] = [];
  again.onAccepted((messageId) => {
    acceptedAgain.push(messageId);
  });
  await again.resume();
  expect(next.count("publish")).toBe(1);
  expect(next.count("commit")).toBe(1);
  expect(framesOf(next, "commit")[0]?.payload).toBe(framesOf(connection, "commit")[0]?.payload);
  expect(acceptedAgain).toEqual([`${group}/a1/m1`]);
  again.close();
});

test("M5-S2-T09: a message that waited for its retry at close is sent once by the next start", async () => {
  const clock = manualClock();
  let limited = true;
  const client = await localClient("a1", "d1");
  const group = await localGroup(client, "device", ["a1"]);
  const answer = (frame: object): Outcome<object> =>
    textOf(frame, "type") !== "publish"
      ? failure("unexpected", "The stub session answers no such frame.")
      : limited
        ? refused(frame, "rate_limited")
        : published(frame);
  const connection = stubConnection(answer);
  const outbox = openOutbox(connection, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  const accepted: string[] = [];
  outbox.onAccepted((messageId) => {
    accepted.push(messageId);
  });

  expect(await outbox.send(group, content(clock))).toEqual({
    kind: "unknown",
    ok: false,
    cause: "The gateway did not accept the message yet.",
  });
  expect(connection.count("publish")).toBe(1);

  // The outbox is closed while the retry is open: the retry is gone, and the message stays stored with its record.
  outbox.close();
  clock.advance(60);
  await tick();
  expect(connection.count("publish")).toBe(1);
  expect(accepted).toEqual([]);
  expect(value(await client.groups.read(group))?.outgoing).toHaveLength(1);
  expect(client.raw.keys().filter(isOutgoingKey)).toEqual([`outgoing/${group}/a1/m1`]);

  // The next start sends it with the same bytes and the same key, one time.
  limited = false;
  const next = stubConnection(answer);
  const again = openOutbox(next, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  const acceptedAgain: string[] = [];
  again.onAccepted((messageId) => {
    acceptedAgain.push(messageId);
  });
  await again.resume();
  expect(next.count("publish")).toBe(1);
  expect(framesOf(next, "publish")[0]?.idempotency_key).toBe(framesOf(connection, "publish")[0]?.idempotency_key);
  expect(framesOf(next, "publish")[0]?.message).toBe(framesOf(connection, "publish")[0]?.message);
  expect(acceptedAgain).toEqual([`${group}/a1/m1`]);
  await again.resume();
  expect(next.count("publish")).toBe(1);
  again.close();
});

test("M5-S2-T09: a refusal that comes after close fails no message", async () => {
  const clock = manualClock();
  const client = await localClient("a1", "d1");
  const group = await localGroup(client, "device", ["a1"]);
  const connection = stubConnection((frame) =>
    textOf(frame, "type") !== "publish" ? failure("unexpected", "The stub session answers no such frame.") : refused(frame, "forbidden"),
  );
  const outbox = openOutbox(connection, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  const failed: string[] = [];
  outbox.onFailed((messageId) => {
    failed.push(messageId);
  });

  // The gateway refuses the message after the outbox is closed: the refusal is not known, the message stays
  // stored, and no handler is called.
  const gate = deferred();
  connection.holdAnswer("publish", gate.promise);
  const sending = outbox.send(group, content(clock));
  await waitFor(() => connection.count("publish") === 1, "the frame of the message");
  outbox.close();
  gate.resolve();
  expect(await within(sending, "the message")).toEqual(unknown("The outbox is closed."));
  await tick();
  expect(failed).toEqual([]);
  expect(value(await client.groups.read(group))?.outgoing).toHaveLength(1);
  expect(client.raw.keys().filter(isOutgoingKey)).toEqual([`outgoing/${group}/a1/m1`]);

  // The next start sends it again, and the gateway refuses it again: then it fails, one time.
  const next = stubConnection((frame) =>
    textOf(frame, "type") !== "publish" ? failure("unexpected", "The stub session answers no such frame.") : refused(frame, "forbidden"),
  );
  const again = openOutbox(next, stubTokens(clock), client.identity, client.engine, client.groups, client.book, client.store, clock);
  const failedAgain: string[] = [];
  again.onFailed((messageId) => {
    failedAgain.push(messageId);
  });
  await again.resume();
  expect(next.count("publish")).toBe(1);
  expect(failedAgain).toEqual([`${group}/a1/m1`]);
  expect(value(await client.groups.read(group))?.outgoing).toEqual([]);
  again.close();
});
