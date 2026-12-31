/**
 * The redemption of an invite and the decision about it.
 *
 * An account redeems an invite of another account one time with its
 * redemption key and its acceptance. The gateway then holds the invite in the
 * state `waiting` and sets the grant of the redeemer for the creator, so that
 * the creator can answer. The creator decides with `accepted` or `declined`:
 * `accepted` sets the grant of the creator for the redeemer, and `declined`
 * puts the grant of the redeemer for the creator back to its earlier state.
 *
 * ## The redemption key
 *
 * The gateway holds the hash of a redemption key and never the key. The hash
 * is the base64url of the SHA-256 hash of the UTF-8 bytes of the text of the
 * key, which is the canonical base64url text of 32 bytes. A key of another
 * form is a wrong key, like a key whose hash is not the stored hash, and both
 * are compared with the stored hash in constant time.
 *
 * ## The order of the checks of a redemption
 *
 * A redemption is checked in this order: the rate limit of the account, the
 * existence of the invite, the account of the invite, the hash of the key and
 * the state of the invite. An unknown invite and an expired invite give the
 * same answer. Only the answer to an accepted redemption names the creator of
 * the invite: no refusal tells it.
 *
 * ## The earlier state of the grant
 *
 * The record of a redeemed invite keeps the state that the grant of the
 * redeemer for the creator had before the redemption: `absent`, `granted`,
 * `replied` or `revoked`. When another invite of the same creator and the same
 * redeemer is waiting at that moment, the new invite keeps the earlier state
 * of that invite, so that every waiting invite of the two accounts carries the
 * state that the grant had before the first of them. If the grant is absent or
 * revoked although such an invite waits, the redeemer blocked the creator
 * after that redemption and permits again with this one: every waiting invite
 * of the same creator and the same redeemer then carries `absent` or
 * `revoked`.
 *
 * A decline puts the grant of the redeemer for the creator back to that state,
 * and removes the grant if the state is `absent`. It does so only when no
 * other invite of the same creator and the same redeemer is waiting, and only
 * when the grant is still in the state `granted`: an absent, revoked or
 * replied grant was changed after the redemption, and it stays as it is. While
 * another invite of the same creator and the same redeemer waits, no grant
 * changes, so that the last decline of the two accounts gives the earlier
 * state, in whatever order the declines arrive.
 *
 * An acceptance sets the grant of the creator for the redeemer, and makes the
 * earlier state of every other waiting invite between the two accounts,
 * whichever of them is the creator, `granted`: the contact is confirmed, and
 * no later decline takes its grants away, also after the record of the
 * accepted invite is gone.
 *
 * ## The locks
 *
 * A redemption and a decision run under the lock of the invite and then under
 * the lock of the two accounts of the invite. The lock of the invite makes
 * two redemptions of one invite run one after the other, and the lock of the
 * two accounts makes the redemptions and the decisions of the invites between
 * them run one after the other, because these invites share one grant. No
 * lock of an invite is taken while a lock of two accounts is held, so the two
 * kinds of lock never wait for each other.
 *
 * ## The grants and the state of the invite
 *
 * A redemption writes the other waiting invites that it marks and then its
 * grant before it saves the invite. A write that fails puts back what the
 * redemption wrote and gives status 500, so that the invite stays in its
 * earlier state. An acceptance
 * writes the other waiting invites and then its grant before it saves the
 * state of the invite, and puts back what it wrote when a write fails. A
 * decline saves the invite last: when that write fails, the invite stays
 * waiting and a second decision gives the right result. When the invite is
 * gone at that last save, because a DELETE removed it or its expiry came, the
 * answer is 404 and the grant is as it was before the decline: neither a
 * removal nor an expiry changes a grant.
 */

import { timingSafeEqual } from "node:crypto";
import type { TokenCheck } from "../auth/tokens.ts";
import type { Clock } from "../clock.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import type { GrantStore } from "../messaging/grants.ts";
import { createRateLimiter } from "../messaging/ratelimit.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { InviteRecord, InviteStore } from "./invites.ts";

/** The largest number of redemption requests of one account in the window. */
const REDEMPTIONS_PER_MINUTE = 10;

/** The seconds of the window of the limit of the redemption requests. */
const WINDOW_SECONDS = 60;

/** The largest number of characters of an acceptance. */
const MAX_ACCEPTANCE_CHARACTERS = 4096;

/** The seconds that an invite stays after a redemption, at the least: 7 days. */
const KEEP_SECONDS = 604800;

/** The number of times that a request reads an invite whose accounts changed while it waited for the lock of the pair. */
const LOCK_ATTEMPTS = 3;

/** The state of an invite that waits for a redemption. */
const OPEN = "open";

/** The state of an invite whose redemption the creator has not decided about. */
const WAITING = "waiting";

/** The state of an invite whose redemption the creator accepted. */
const ACCEPTED = "accepted";

/** The state of an invite whose redemption the creator declined. */
const DECLINED = "declined";

/** The state of a grant that lets a sender send messages to an account. */
const GRANTED = "granted";

/** The earlier state of a grant that did not exist. */
const ABSENT = "absent";

/** The state of a grant whose permission the account took away. */
const REVOKED = "revoked";

/** The bytes of a redemption key. */
const KEY_BYTES = 32;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The answer of an operation that runs under the locks of an invite and of its two accounts. */
type Attempt<T> = { again: true } | { again: false; value: T };

/**
 * Adds the routes of the redemptions of the invites to a router:
 * `POST /v1/invites/{invite}/redemption` and
 * `PUT /v1/invites/{invite}/decision`.
 *
 * The body of a redemption is `{"key", "acceptance"}`, and the body of a
 * decision is `{"decision"}` with the value `accepted` or `declined`. The
 * answer to a redemption with status 200 holds the invite with the members
 * `id`, `account`, `state`, `expires_at`, `redeemer` and `acceptance`, and the
 * answer to a decision with status 200 holds the same members without
 * `account`. A refusal is a problem document that names no account.
 *
 * A request without a valid connection token gets status 401 and changes no
 * invite and no grant. The token is checked before the store is asked, so a
 * request without a token reads no invite.
 *
 * `check` checks the connection token of the caller of each request, which is
 * a bound check when the gateway wires one.
 */
export function redemptionRoutes(
  router: Router,
  store: InviteStore,
  grants: GrantStore,
  check: TokenCheck,
  clock: Clock,
): void {
  const limiter = createRateLimiter(REDEMPTIONS_PER_MINUTE, WINDOW_SECONDS, clock);
  const inviteLocks = new Map<string, Promise<void>>();
  const pairLocks = new Map<string, Promise<void>>();

  /** The answer to a request for an invite that cannot be read. */
  const unreadable = (outcome: Failure | Unknown): Response =>
    outcome.kind === "failure" && outcome.reason === "not_found"
      ? notFound()
      : problem(500, "Internal Server Error", "The gateway could not read the invite.");

  router.add("POST", "/v1/invites/{invite}/redemption", async (request: Request, params: Record<string, string>): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return unauthorized();
    const redeemer = caller.value.subject;

    // The rate limit is the first check. Every request that passes it is
    // counted, whatever its answer is.
    if (!limiter.take(redeemer, clock.now()).ok) {
      return problem(429, "Too Many Requests", "The account exceeds 10 redemptions per minute.");
    }
    const body = await readRedemption(request);
    if (body === null) return problem(400, "Invalid redemption", "The body of the request is not a redemption.");

    const id = params.invite ?? "";
    return underLocks(inviteLocks, pairLocks, store, id, () => redeemer, unreadable, (invite) =>
      redeem(invite, redeemer, body.key, body.acceptance),
    );
  });

  router.add("PUT", "/v1/invites/{invite}/decision", async (request: Request, params: Record<string, string>): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return unauthorized();
    const creator = caller.value.subject;

    const id = params.invite ?? "";
    return underLocks(inviteLocks, pairLocks, store, id, (invite) => invite.redeemer, unreadable, async (invite) => {
      if (invite.account !== creator) return notFound();
      const decision = await readDecision(request);
      if (decision === null) return problem(400, "Invalid decision", "The decision is not accepted or declined.");
      return decide(invite, creator, decision);
    });
  });

  /** Redeems an invite for an account, under the locks of the invite and of the two accounts. */
  async function redeem(invite: InviteRecord, redeemer: string, key: string, acceptance: string): Promise<Response> {
    const creator = invite.account;
    if (creator === redeemer) return problem(400, "Invalid redemption", "The invite belongs to this account.");
    if (!isRedemptionKey(key) || !(await hashMatches(invite.keyHash, key))) {
      return problem(403, "Forbidden", "The redemption key is not valid.");
    }
    if (invite.state !== OPEN) return problem(409, "Conflict", "The invite is used.");

    const before = await readGrant(grants, redeemer, creator);
    if (before === null) return problem(500, "Internal Server Error", "The gateway could not read the grant.");
    const found = await earlierState(creator, redeemer, invite.id, before);
    if (found === null) return problem(500, "Internal Server Error", "The gateway could not read the invites of the account.");
    const { earlier, others } = found;

    // The other waiting invites of the two accounts carry the same earlier state: the ones that do not have it
    // yet are written before the grant.
    const marked: InviteRecord[] = [];
    if (others.length > 0 && (!before.ok || before.value === REVOKED)) {
      for (const other of others) {
        if (other.grantBefore === earlier) continue;
        const saved = await store.save({ ...other, grantBefore: earlier });
        if (!saved.ok) {
          await putBackInvites(marked);
          return problem(500, "Internal Server Error", "The gateway could not store the redemption.");
        }
        marked.push(other);
      }
    }
    const written = await grants.set(redeemer, creator, GRANTED);
    if (!written.ok) {
      await putBackInvites(marked);
      return problem(500, "Internal Server Error", "The gateway could not write the grant.");
    }

    const waiting: InviteRecord = {
      ...invite,
      state: WAITING,
      redeemer,
      acceptance,
      grantBefore: earlier,
      // The invite stays at least seven days after its redemption, so that the creator has time to decide.
      expiresAt: Math.max(invite.expiresAt, clock.now() + KEEP_SECONDS),
    };
    const saved = await store.save(waiting);
    if (!saved.ok) {
      // The invite stays as it was, so the grant that this redemption wrote and the other invites that it marked
      // go back.
      await putBack(grants, redeemer, creator, before);
      await putBackInvites(marked);
      if (saved.kind === "failure" && saved.reason === "not_found") return notFound();
      return problem(500, "Internal Server Error", "The gateway could not store the redemption.");
    }
    return Response.json({ ...entry(waiting), account: creator });
  }

  /**
   * The earlier state of the grant of the redeemer for the creator that the record of a redemption keeps, and the
   * other waiting invites of the same creator and the same redeemer that must carry it too.
   * Gives `null` if the invites of the creator cannot be read.
   *
   * The earlier state is the state of the grant before the redemption. When
   * another invite of the same creator and the same redeemer is waiting, it is
   * the earlier state of that invite: the redemptions share one grant, and the
   * state that a decline must give back is the state before the first of them.
   * If the grant is absent or revoked although that invite waits, the redeemer
   * blocked the creator after that redemption and permits again with this one:
   * the earlier state of every waiting invite of the two accounts is then
   * `absent` or `revoked`.
   */
  async function earlierState(
    creator: string,
    redeemer: string,
    self: string,
    before: Outcome<string>,
  ): Promise<{ earlier: string; others: InviteRecord[] } | null> {
    const listed = await store.list(creator);
    if (!listed.ok) return null;
    const others = listed.value.filter(
      (record) => record.id !== self && record.state === WAITING && record.redeemer === redeemer,
    );
    const first = others[0];
    if (first === undefined) return { earlier: before.ok ? before.value : ABSENT, others };
    if (!before.ok) return { earlier: ABSENT, others };
    if (before.value === REVOKED) return { earlier: REVOKED, others };
    return { earlier: first.grantBefore ?? ABSENT, others };
  }

  /** Decides about the redemption of an invite, under the locks of the invite and of the two accounts. */
  async function decide(invite: InviteRecord, creator: string, decision: typeof ACCEPTED | typeof DECLINED): Promise<Response> {
    const redeemer = invite.redeemer;
    if (invite.state !== WAITING || redeemer === null) {
      return problem(409, "Conflict", "The invite waits for no decision.");
    }

    if (decision === ACCEPTED) {
      const others = await waitingBetween(creator, redeemer, invite.id);
      if (!others.ok) return problem(500, "Internal Server Error", "The gateway could not read the invites of the accounts.");
      // The contact is confirmed: every other waiting invite between the two accounts carries `granted` as its
      // earlier state, so that no later decline takes the grants of the contact away.
      const marked: InviteRecord[] = [];
      for (const other of others.value) {
        if (other.grantBefore === GRANTED) continue;
        const saved = await store.save({ ...other, grantBefore: GRANTED });
        if (!saved.ok) {
          await putBackInvites(marked);
          return problem(500, "Internal Server Error", "The gateway could not store the decision.");
        }
        marked.push(other);
      }
      const before = await readGrant(grants, creator, redeemer);
      if (before === null) {
        await putBackInvites(marked);
        return problem(500, "Internal Server Error", "The gateway could not read the grant.");
      }
      const written = await grants.set(creator, redeemer, GRANTED);
      if (!written.ok) {
        await putBackInvites(marked);
        return problem(500, "Internal Server Error", "The gateway could not write the grant.");
      }
      const saved = await store.save({ ...invite, state: ACCEPTED });
      if (!saved.ok) {
        // The invite waits for a decision as it did, so what this decision wrote goes back.
        await putBack(grants, creator, redeemer, before);
        await putBackInvites(marked);
        if (saved.kind === "failure" && saved.reason === "not_found") return notFound();
        return problem(500, "Internal Server Error", "The gateway could not store the decision.");
      }
    } else {
      const others = await waitingOf(creator, redeemer, invite.id);
      if (!others.ok) return problem(500, "Internal Server Error", "The gateway could not read the invites of the accounts.");
      // Other invites of the same creator and the same redeemer wait for their decision: no grant changes.
      // The state of the grant before the decline, when the decline changed it.
      let taken: string | null = null;
      if (others.value.length === 0) {
        const earlier = invite.grantBefore ?? ABSENT;
        const current = await readGrant(grants, redeemer, creator);
        if (current === null) return problem(500, "Internal Server Error", "The gateway could not read the grant.");
        // Only a grant in the state `granted` goes back to its earlier state: an absent, revoked or replied grant
        // was changed after the redemption, and it stays as it is.
        if (current.ok && current.value === GRANTED) {
          const restored =
            earlier === ABSENT ? await grants.remove(redeemer, creator) : await grants.set(redeemer, creator, earlier);
          if (!restored.ok) return problem(500, "Internal Server Error", "The gateway could not restore the grant.");
          taken = current.value;
        }
      }
      const saved = await store.save({ ...invite, state: DECLINED });
      if (!saved.ok) {
        if (saved.kind === "failure" && saved.reason === "not_found") {
          // A DELETE or the expiry removed the invite while the creator decided. Neither changes a grant, so the
          // grant that this decline took goes back as it was before the decline.
          if (taken !== null) {
            const back = await grants.set(redeemer, creator, taken);
            if (!back.ok) return problem(500, "Internal Server Error", "The gateway could not restore the grant.");
          }
          return notFound();
        }
        return problem(500, "Internal Server Error", "The gateway could not store the decision.");
      }
    }
    return Response.json(entry({ ...invite, state: decision }));
  }

  /** The other waiting invites of the same creator and the same redeemer. */
  async function waitingOf(creator: string, redeemer: string, self: string): Promise<Outcome<InviteRecord[]>> {
    const listed = await store.list(creator);
    if (!listed.ok) return listed;
    return success(
      listed.value.filter((record) => record.id !== self && record.state === WAITING && record.redeemer === redeemer),
    );
  }

  /**
   * The other waiting invites between two accounts, whichever of them is the creator.
   *
   * An invite belongs to the two accounts when one of them is its creator and
   * the other one is its redeemer.
   */
  async function waitingBetween(account: string, other: string, self: string): Promise<Outcome<InviteRecord[]>> {
    const found: InviteRecord[] = [];
    for (const owner of [account, other]) {
      const listed = await store.list(owner);
      if (!listed.ok) return listed;
      for (const record of listed.value) {
        if (record.id === self || record.state !== WAITING) continue;
        if (record.redeemer !== (owner === account ? other : account)) continue;
        found.push(record);
      }
    }
    return success(found);
  }

  /** Puts the invites that a decision marked back as they were before it marked them. */
  async function putBackInvites(marked: InviteRecord[]): Promise<void> {
    for (const record of marked) await store.save(record);
  }
}

/** The answer to a request without a valid connection token. */
function unauthorized(): Response {
  return problem(401, "Unauthorized", "The connection token is absent or not valid.");
}

/** The answer to a request for an invite that does not exist. */
function notFound(): Response {
  return problem(404, "Not Found", "There is no such invite.");
}

/** The entry of an invite in the answer to a decision. */
function entry(record: InviteRecord): {
  id: string;
  state: string;
  expires_at: number;
  redeemer: string | null;
  acceptance: string | null;
} {
  return {
    id: record.id,
    state: record.state,
    expires_at: record.expiresAt,
    redeemer: record.redeemer,
    acceptance: record.acceptance,
  };
}

/**
 * Runs an operation on an invite under the lock of the invite and the lock of the two accounts of the invite.
 *
 * The lock of the invite is taken first. The invite is read once to learn its
 * two accounts, then the lock of the pair is taken and the invite is read
 * again, so that the operation sees the invite as it is under both locks. An
 * invite without a second account, an invite that no account redeemed, needs
 * the lock of the invite alone.
 *
 * `partner` gives the second account of an invite beside its creator, or
 * `null` if it has none. When the identifier names an invite of other
 * accounts between the two reads, because it was removed and created again in
 * the meantime, the lock of the pair is not the lock of this invite: the
 * operation starts again. `unreadable` gives the answer when the invite
 * cannot be read.
 */
async function underLocks<T>(
  invites: Map<string, Promise<void>>,
  pairs: Map<string, Promise<void>>,
  store: InviteStore,
  id: string,
  partner: (invite: InviteRecord) => string | null,
  unreadable: (outcome: Failure | Unknown) => T,
  run: (invite: InviteRecord) => Promise<T>,
): Promise<T> {
  return serialized(invites, id, async () => {
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
      const first = await store.read(id);
      if (!first.ok) return unreadable(first);
      const other = partner(first.value);
      if (other === null) return run(first.value);
      const creator = first.value.account;
      const outcome = await serialized(pairs, pairKey(creator, other), async (): Promise<Attempt<T>> => {
        const found = await store.read(id);
        if (!found.ok) return { again: false, value: unreadable(found) };
        if (found.value.account !== creator || partner(found.value) !== other) return { again: true };
        return { again: false, value: await run(found.value) };
      });
      if (!outcome.again) return outcome.value;
    }
    return unreadable(failure("changed", "The invite changed while it was read."));
  });
}

/** The key of the lock of two accounts, which is the same for the two orders of the accounts. */
function pairKey(first: string, second: string): string {
  return JSON.stringify(first <= second ? [first, second] : [second, first]);
}

/** Reads the key and the acceptance of the body of a redemption, or `null` if the body is not one. */
async function readRedemption(request: Request): Promise<{ key: string; acceptance: string } | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !hasExactMembers(parsed, ["key", "acceptance"])) return null;
  const { key, acceptance } = parsed;
  if (typeof key !== "string" || typeof acceptance !== "string") return null;
  if (acceptance.length > MAX_ACCEPTANCE_CHARACTERS) return null;
  return { key, acceptance };
}

/** Reads the decision of the body of a request, or `null` if the body is not one. */
async function readDecision(request: Request): Promise<typeof ACCEPTED | typeof DECLINED | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !hasExactMembers(parsed, ["decision"])) return null;
  const decision = parsed.decision;
  return decision === ACCEPTED || decision === DECLINED ? decision : null;
}

/** Tells whether a text is the canonical base64url of 32 bytes, the form of a redemption key. */
function isRedemptionKey(value: string): boolean {
  if (value.length !== 43 || !BASE64URL.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === KEY_BYTES && decoded.toString("base64url") === value;
}

/**
 * Tells whether the stored hash is the hash of a redemption key.
 *
 * The hash of the key is the SHA-256 hash of the UTF-8 bytes of its text. The
 * two hashes are compared with `timingSafeEqual`, which takes the same time
 * for every pair of hashes of the same length.
 */
async function hashMatches(keyHash: string, key: string): Promise<boolean> {
  const stored = Buffer.from(keyHash, "base64url");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return stored.length === digest.length && timingSafeEqual(stored, digest);
}

/**
 * Reads the grant of an account for a sender before a write.
 *
 * Gives the state of the grant, the failure `not_found` if the account has no
 * grant for the sender, or `null` if the grant cannot be read.
 */
async function readGrant(grants: GrantStore, account: string, sender: string): Promise<Outcome<string> | null> {
  const before = await grants.get(account, sender);
  if (before.ok || (before.kind === "failure" && before.reason === "not_found")) return before;
  return null;
}

/** Puts the grant of an account for a sender back as it was before a write that must not stay. */
async function putBack(grants: GrantStore, account: string, sender: string, before: Outcome<string>): Promise<void> {
  if (before.ok) {
    await grants.set(account, sender, before.value);
  } else {
    await grants.remove(account, sender);
  }
}

function hasExactMembers(value: Record<string, unknown>, members: string[]): boolean {
  return Object.keys(value).length === members.length && members.every((member) => Object.hasOwn(value, member));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runs the operations of one key one after the other.
 *
 * The entry of a key stays in the map while an operation of that key runs,
 * and a later operation waits for the operation before it. An operation that
 * ends with a failure does not keep the operations behind it from running.
 */
function serialized<T>(map: Map<string, Promise<void>>, key: string, run: () => Promise<T>): Promise<T> {
  const result = (map.get(key) ?? Promise.resolve()).then(run);
  const done = result.then(settled, settled);
  map.set(key, done);
  void done.then(() => {
    // A later operation has its own entry, which stays until that operation is done.
    if (map.get(key) === done) map.delete(key);
  });
  return result;
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}
