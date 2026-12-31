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
 * same answer.
 *
 * ## The earlier state of the grant
 *
 * The record of a redeemed invite keeps the state that the grant of the
 * redeemer for the creator had before the redemption: `absent`, `granted`,
 * `replied` or `revoked`. A decline puts the grant back to that state, and
 * removes the grant if the state is `absent`.
 *
 * ## The lock of an invite
 *
 * The check and the write of a redemption, and the check and the write of a
 * decision, run under one lock of the invite. Two redemptions that arrive at
 * the same moment therefore run one after the other, and the second one finds
 * the invite used.
 *
 * ## The grants and the state of the invite
 *
 * A grant is written before the invite is saved. A grant that cannot be
 * written leaves the invite in its earlier state and gives status 500. An
 * invite that cannot be saved after its grant was written puts that grant
 * back as it was.
 */

import { timingSafeEqual } from "node:crypto";
import type { TokenCheck } from "../auth/tokens.ts";
import type { Clock } from "../clock.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import type { GrantStore } from "../messaging/grants.ts";
import { createRateLimiter } from "../messaging/ratelimit.ts";
import type { Outcome } from "../result.ts";
import type { InviteRecord, InviteStore } from "./invites.ts";

/** The largest number of redemption requests of one account in the window. */
const REDEMPTIONS_PER_MINUTE = 10;

/** The seconds of the window of the limit of the redemption requests. */
const WINDOW_SECONDS = 60;

/** The largest number of characters of an acceptance. */
const MAX_ACCEPTANCE_CHARACTERS = 4096;

/** The state of an invite that waits for a redemption. */
const OPEN = "open";

/** The state of an invite whose redemption the creator has not decided about. */
const WAITING = "waiting";

/** The state of a grant that lets a sender send messages to an account. */
const GRANTED = "granted";

/** The earlier state of a grant that did not exist. */
const ABSENT = "absent";

/** The bytes of a redemption key. */
const KEY_BYTES = 32;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Adds the routes of the redemptions of the invites to a router:
 * `POST /v1/invites/{invite}/redemption` and
 * `PUT /v1/invites/{invite}/decision`.
 *
 * The body of a redemption is `{"key", "acceptance"}`, and the body of a
 * decision is `{"decision"}` with the value `accepted` or `declined`. Each
 * answer with status 200 holds the invite with the members `id`, `state`,
 * `expires_at`, `redeemer` and `acceptance`.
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
  const locks = new Map<string, Promise<void>>();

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
    return serialized(locks, id, () => redeem(id, redeemer, body.key, body.acceptance));
  });

  router.add("PUT", "/v1/invites/{invite}/decision", async (request: Request, params: Record<string, string>): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return unauthorized();

    const id = params.invite ?? "";
    return serialized(locks, id, () => decide(id, caller.value.subject, request));
  });

  /** Redeems an invite for an account, under the lock of the invite. */
  async function redeem(id: string, redeemer: string, key: string, acceptance: string): Promise<Response> {
    const found = await store.read(id);
    if (!found.ok) {
      if (found.kind === "failure" && found.reason === "not_found") return notFound();
      return problem(500, "Internal Server Error", "The gateway could not read the invite.");
    }
    const invite = found.value;
    if (invite.account === redeemer) return problem(400, "Invalid redemption", "The invite belongs to this account.");
    if (!isRedemptionKey(key) || !(await hashMatches(invite.keyHash, key))) {
      return problem(403, "Forbidden", "The redemption key is not valid.");
    }
    if (invite.state !== OPEN) return problem(409, "Conflict", "The invite is used.");

    const before = await readGrant(grants, redeemer, invite.account);
    if (before === null) return problem(500, "Internal Server Error", "The gateway could not read the grant.");
    const written = await grants.set(redeemer, invite.account, GRANTED);
    if (!written.ok) return problem(500, "Internal Server Error", "The gateway could not write the grant.");

    const waiting: InviteRecord = { ...invite, state: WAITING, redeemer, acceptance, grantBefore: before.ok ? before.value : ABSENT };
    const saved = await store.save(waiting);
    if (!saved.ok) {
      // The invite stays as it was, so the grant that this redemption wrote goes back.
      await putBack(grants, redeemer, invite.account, before);
      if (saved.kind === "failure" && saved.reason === "not_found") return notFound();
      return problem(500, "Internal Server Error", "The gateway could not store the redemption.");
    }
    return Response.json(entry(waiting));
  }

  /** Decides about the redemption of an invite, under the lock of the invite. */
  async function decide(id: string, creator: string, request: Request): Promise<Response> {
    const found = await store.read(id);
    if (!found.ok) {
      if (found.kind === "failure" && found.reason === "not_found") return notFound();
      return problem(500, "Internal Server Error", "The gateway could not read the invite.");
    }
    const invite = found.value;
    if (invite.account !== creator) return notFound();

    const decision = await readDecision(request);
    if (decision === null) return problem(400, "Invalid decision", "The decision is not accepted or declined.");
    const redeemer = invite.redeemer;
    if (invite.state !== WAITING || redeemer === null) {
      return problem(409, "Conflict", "The invite waits for no decision.");
    }

    if (decision === "accepted") {
      const before = await readGrant(grants, creator, redeemer);
      if (before === null) return problem(500, "Internal Server Error", "The gateway could not read the grant.");
      const written = await grants.set(creator, redeemer, GRANTED);
      if (!written.ok) return problem(500, "Internal Server Error", "The gateway could not write the grant.");
      const saved = await store.save({ ...invite, state: decision });
      if (!saved.ok) {
        // The invite waits for a decision as it did, so the grant that this decision wrote goes back.
        await putBack(grants, creator, redeemer, before);
        if (saved.kind === "failure" && saved.reason === "not_found") return notFound();
        return problem(500, "Internal Server Error", "The gateway could not store the decision.");
      }
    } else {
      // The grant of the redeemer for the creator goes back to its earlier state.
      const earlier = invite.grantBefore ?? ABSENT;
      const restored =
        earlier === ABSENT ? await grants.remove(redeemer, creator) : await grants.set(redeemer, creator, earlier);
      if (!restored.ok) return problem(500, "Internal Server Error", "The gateway could not restore the grant.");
      const saved = await store.save({ ...invite, state: decision });
      if (!saved.ok) {
        if (saved.kind === "failure" && saved.reason === "not_found") return notFound();
        return problem(500, "Internal Server Error", "The gateway could not store the decision.");
      }
    }
    return Response.json(entry({ ...invite, state: decision }));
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

/** The entry of an invite in an answer. */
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
async function readDecision(request: Request): Promise<"accepted" | "declined" | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !hasExactMembers(parsed, ["decision"])) return null;
  const decision = parsed.decision;
  return decision === "accepted" || decision === "declined" ? decision : null;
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
