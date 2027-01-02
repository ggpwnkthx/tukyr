/**
 * The invites of the accounts.
 *
 * An invite is the record at the gateway that one other account can redeem
 * one time. One invite is one record of the `RecordStore` with the kind
 * `invite` and the identifier of the invite. The record holds the hash of the
 * redemption key, the state of the invite, its expiry and, after a
 * redemption, the redeemer and the acceptance. It holds no redemption key and
 * no invite secret.
 *
 * ## The states of an invite
 *
 * | State | Meaning |
 * | --- | --- |
 * | `open` | The invite waits for a redemption. |
 * | `waiting` | An account redeemed the invite, and the creator has not decided. |
 * | `accepted` | The creator accepted the redemption. |
 * | `declined` | The creator declined the redemption. |
 *
 * An expired invite has no record: a read of an expired record removes it and
 * gives the failure `not_found`, so an expired invite and an invite that never
 * existed are the same to every caller.
 *
 * ## The index of the invites of an account
 *
 * The list of the invites of an account reads the records of that account
 * only. The store keeps an index in memory from each account to the
 * identifiers of its invites, and the reverse index from each identifier to
 * its account.
 *
 * The index is built once, at the first list, from the records: each record
 * is read under the lock of its invite, and an expired record is removed as
 * it is by any other read. A record that is corrupt belongs to no account, so
 * it enters no list and no list fails because of it. A build that fails is
 * not kept, and the next list builds the index again. The index is therefore
 * right after a restart, because it is made from the records, and after a
 * failed write, because an identifier enters the index only after its record
 * was written.
 *
 * After the build, each create, save and removal, and each removal of an
 * expired record, changes the index under the lock of the invite and right
 * after the record changed. The build reads a record under the same lock, so
 * the index and the records change in the same order, and no identifier is
 * lost, whatever requests run while the index is built. A list still checks
 * the account of each record that it reads, so an identifier that the index
 * holds too long costs one read of a record and nothing else.
 *
 * ## The routes
 *
 * `inviteRoutes` answers `POST` and `GET` on the path `/v1/invites`, `DELETE`
 * on the path `/v1/invites/{invite}` and `GET` on the path
 * `/v1/invites/{invite}/redemption`. A request needs the connection token of
 * the account of the invite. The routes hold no state of their own
 * besides the lock that makes the creations of one account run one after the
 * other, so that an account cannot pass the limit of open invites with
 * requests that arrive at the same moment.
 */

import type { TokenCheck } from "../auth/tokens.ts";
import type { Clock } from "../clock.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface InviteRecord {
  id: string;
  account: string;
  keyHash: string;
  state: string;
  expiresAt: number;
  redeemer: string | null;
  acceptance: string | null;
  /**
   * The state of the grant of the redeemer for the creator before the
   * redemption: `absent`, `granted`, `replied` or `revoked`.
   *
   * The member belongs to a record that a redemption wrote, so that a decline
   * puts that grant back to its earlier state. A record without the member is
   * a record that no redemption wrote.
   */
  grantBefore?: string;
}

export interface InviteStore {
  create(record: InviteRecord): Promise<Outcome<void>>;
  read(id: string): Promise<Outcome<InviteRecord>>;
  save(record: InviteRecord): Promise<Outcome<void>>;
  remove(id: string): Promise<Outcome<void>>;
  list(account: string): Promise<Outcome<InviteRecord[]>>;
}

/** The kind of the record of an invite in the record store. */
const RECORD_KIND = "invite";

/** The states of an invite (table 1 of the specification of identity). */
const STATES = new Set(["open", "waiting", "accepted", "declined"]);

/** The states of the grant of the redeemer for the creator that a record may keep. */
const GRANT_STATES = new Set(["absent", "granted", "replied", "revoked"]);

/** The state of an invite that waits for a redemption. */
const OPEN = "open";

/** The bytes of the identifier of an invite. */
const ID_BYTES = 16;

/** The bytes of the hash of a redemption key. */
const KEY_HASH_BYTES = 32;

/** The expiry of an invite whose request names none: 7 days. */
const DEFAULT_EXPIRY_SECONDS = 604800;

/** The shortest expiry of an invite: one minute. */
const MIN_EXPIRY_SECONDS = 60;

/** The longest expiry of an invite: 30 days. */
const MAX_EXPIRY_SECONDS = 2592000;

/** The largest number of open invites of an account. */
const MAX_OPEN_INVITES = 20;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The members of the body of a request that creates an invite. */
const BODY_MEMBERS = ["id", "key_hash", "expires_in"];

/**
 * The operations of each invite that run at this moment, by the identifier of
 * the invite: its writes, the removal of its expired record and its part of
 * the build of the index. An entry exists while an operation of that invite
 * runs.
 */
const locks = new Map<string, Promise<void>>();

/**
 * Opens the store of the invites over a record store.
 *
 * The store keeps no invite in memory besides the index of the header: every
 * method reads the records of the store, so a restart of the gateway keeps
 * the invites. An expired record is removed when it is read, by `read`, by
 * `list` and by the build of the index.
 *
 * `create` gives the failure `conflict` if the invite exists, and `save` the
 * failure `not_found` if it does not exist any more: the writes of one invite
 * run one after the other, and each one looks at the record again before it
 * writes. A request that removed an invite while another request was about to
 * write it therefore leaves no record behind. A read looks at the record
 * without the lock, and takes the lock only to remove an expired record.
 */
export function openInviteStore(records: RecordStore, clock: Clock): InviteStore {
  /** The identifiers of the invites of each account. */
  const index = new Map<string, Set<string>>();
  /** The account of each invite. */
  const owners = new Map<string, string>();
  /** The build of the index, while one runs. */
  let building: Promise<Outcome<void>> | null = null;

  return {
    create(record: InviteRecord): Promise<Outcome<void>> {
      if (!isInvite(record)) return Promise.resolve(invalid());
      return serialized(locks, record.id, async () => {
        const existing = await readLocked(record.id);
        if (existing.ok) return failure("conflict", "The invite exists.");
        if (!(existing.kind === "failure" && existing.reason === "not_found")) return existing;
        const written = await records.write(RECORD_KIND, record.id, JSON.stringify(record));
        if (written.ok) remember(record);
        return written;
      });
    },

    read(id: string): Promise<Outcome<InviteRecord>> {
      return readInvite(id);
    },

    save(record: InviteRecord): Promise<Outcome<void>> {
      if (!isInvite(record)) return Promise.resolve(invalid());
      return serialized(locks, record.id, async () => {
        const existing = await readLocked(record.id);
        if (!existing.ok) return existing;
        const written = await records.write(RECORD_KIND, record.id, JSON.stringify(record));
        if (written.ok) remember(record);
        return written;
      });
    },

    remove(id: string): Promise<Outcome<void>> {
      return serialized(locks, id, async () => {
        const removed = await records.remove(RECORD_KIND, id);
        if (removed.ok) forget(id);
        return removed;
      });
    },

    async list(account: string): Promise<Outcome<InviteRecord[]>> {
      const ready = await indexReady();
      if (!ready.ok) return ready;
      const invites: InviteRecord[] = [];
      for (const id of [...(index.get(account) ?? [])].sort()) {
        const read = await readInvite(id);
        // An invite that another request removed after the list is no invite of the account.
        if (!read.ok) {
          if (read.kind === "failure" && read.reason === "not_found") continue;
          return read;
        }
        if (read.value.account === account) invites.push(read.value);
      }
      return success(invites);
    },
  };

  /** Puts an invite into the index. */
  function remember(record: InviteRecord): void {
    forget(record.id);
    owners.set(record.id, record.account);
    const ids = index.get(record.account);
    if (ids === undefined) {
      index.set(record.account, new Set([record.id]));
    } else {
      ids.add(record.id);
    }
  }

  /** Takes an invite out of the index. */
  function forget(id: string): void {
    const account = owners.get(id);
    if (account === undefined) return;
    owners.delete(id);
    const ids = index.get(account);
    if (ids === undefined) return;
    ids.delete(id);
    if (ids.size === 0) index.delete(account);
  }

  /** The index, built from the records at the first list. */
  function indexReady(): Promise<Outcome<void>> {
    building ??= build().then((outcome) => {
      // A build that failed is not kept: the next list builds the index again.
      if (!outcome.ok) building = null;
      return outcome;
    });
    return building;
  }

  /**
   * Builds the index from the records.
   *
   * Each record is read under the lock of its invite, so that the index and
   * the records change in the same order while the index is built.
   */
  async function build(): Promise<Outcome<void>> {
    const ids = await records.list(RECORD_KIND);
    if (!ids.ok) return ids;
    for (const id of ids.value) {
      const found = await serialized(locks, id, async () => {
        const read = await readLocked(id);
        // The record enters the index under the lock of its invite, before a later write of that invite can change it.
        if (read.ok) remember(read.value);
        return read;
      });
      // A record that is gone or corrupt belongs to no account. A record that cannot be read stops the build.
      if (!found.ok && !(found.kind === "failure" && (found.reason === "not_found" || found.reason === "corrupt"))) {
        return found;
      }
    }
    return success(undefined);
  }

  /**
   * Reads the invite of an identifier from the store.
   *
   * A record whose expiry has come counts as absent and is removed. The removal
   * runs under the lock of the invite and reads the record again under that
   * lock: a create, a save or a removal of the same identifier waits for the
   * lock, so the removal finds either the expired record or no record, and it
   * never deletes an invite that was created after the read. A record that is
   * no longer expired under the lock is such a new invite, and the read gives
   * it.
   */
  async function readInvite(id: string): Promise<Outcome<InviteRecord>> {
    const found = await readRecord(id);
    if (!found.ok || found.value.expiresAt > clock.now()) return found;
    return serialized(locks, id, () => readLocked(id));
  }

  /**
   * Reads the invite of an identifier while the caller holds the lock of the
   * invite.
   *
   * A record whose expiry has come is removed and counts as absent. A removal
   * that fails leaves the record to the next read, which tries again.
   */
  async function readLocked(id: string): Promise<Outcome<InviteRecord>> {
    const found = await readRecord(id);
    if (!found.ok) return found;
    if (found.value.expiresAt <= clock.now()) {
      const removed = await records.remove(RECORD_KIND, id);
      if (removed.ok) forget(id);
      return absent();
    }
    return found;
  }

  /** Reads the record of an invite, which is a failure if the record is absent or is not an invite record. */
  async function readRecord(id: string): Promise<Outcome<InviteRecord>> {
    const read = await records.read(RECORD_KIND, id);
    if (!read.ok) {
      if (read.kind === "failure" && read.reason === "not_found") return absent();
      return read;
    }
    const record = parseInvite(read.value);
    if (record === null || record.id !== id) {
      return failure("corrupt", "An invite record of the data directory is not an invite record.");
    }
    return success(record);
  }
}

/**
 * Adds the routes of the invites of an account to a router.
 *
 * `POST /v1/invites` creates an invite with the body `{"id", "key_hash"}` and
 * the optional member `expires_in`, which is the number of seconds until the
 * expiry of the invite. The identifier is the base64url of 16 bytes and the
 * hash is the base64url of 32 bytes. The answer has status 201 and the members
 * `id`, `state` and `expires_at`.
 *
 * `GET /v1/invites` answers the invites of the account with status 200, each
 * with the members `id`, `state`, `expires_at`, `redeemer` and `acceptance`.
 *
 * `DELETE /v1/invites/{invite}` removes an invite of the account and answers
 * with status 204. An invite of another account and an invite that does not
 * exist are the same to the caller: status 404.
 *
 * `GET /v1/invites/{invite}/redemption` gives the account that redeemed the
 * invite the members `id`, `account`, which is the creator of the invite,
 * `state` and `expires_at`. It answers status 404 to every other account, the
 * creator included, and for an invite that nobody redeemed.
 *
 * A request without a valid connection token gets status 401 and changes no
 * invite. The token is checked before the store is asked, so a request without
 * a token reads no invite.
 *
 * `check` checks the connection token of the caller of each request, which is
 * a bound check when the gateway wires one.
 */
export function inviteRoutes(router: Router, store: InviteStore, check: TokenCheck, clock: Clock): void {
  const creations = new Map<string, Promise<void>>();

  router.add("POST", "/v1/invites", async (request: Request): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return unauthorized();
    const account = caller.value.subject;

    const body = await readBody(request);
    if (body === null) return problem(400, "Invalid invite", "The body of the request is not an invite.");
    const { id, key_hash: keyHash, expires_in: expiresIn } = body;
    if (typeof id !== "string" || !isBase64Url(id, ID_BYTES)) {
      return problem(400, "Invalid invite", "The identifier of the invite is not valid.");
    }
    if (typeof keyHash !== "string" || !isBase64Url(keyHash, KEY_HASH_BYTES)) {
      return problem(400, "Invalid invite", "The hash of the redemption key is not valid.");
    }
    if (expiresIn !== undefined && !isExpiry(expiresIn)) {
      return problem(400, "Invalid invite", "The expiry of the invite is not valid.");
    }
    const expiresAt = clock.now() + (expiresIn ?? DEFAULT_EXPIRY_SECONDS);

    // The count and the creation run under one lock of the account, so that two
    // requests at the same moment cannot both pass the limit of open invites.
    return serialized(creations, account, async () => {
      const invites = await store.list(account);
      if (!invites.ok) return problem(500, "Internal Server Error", "The gateway could not read the invites of the account.");
      const open = invites.value.filter((invite) => invite.state === OPEN).length;
      if (open >= MAX_OPEN_INVITES) {
        return problem(429, "Too many invites", `The account has ${MAX_OPEN_INVITES} open invites.`);
      }
      const created = await store.create({
        id,
        account,
        keyHash,
        state: OPEN,
        expiresAt,
        redeemer: null,
        acceptance: null,
      });
      if (!created.ok) {
        if (created.kind === "failure" && created.reason === "conflict") {
          return problem(409, "Conflict", "The invite exists.");
        }
        return problem(500, "Internal Server Error", "The gateway could not store the invite.");
      }
      return Response.json({ id, state: OPEN, expires_at: expiresAt }, { status: 201 });
    });
  });

  router.add("GET", "/v1/invites", async (request: Request): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return unauthorized();

    const invites = await store.list(caller.value.subject);
    if (!invites.ok) return problem(500, "Internal Server Error", "The gateway could not read the invites of the account.");
    return Response.json(invites.value.map(entry));
  });

  router.add("DELETE", "/v1/invites/{invite}", async (request: Request, params: Record<string, string>): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return unauthorized();

    const id = params.invite ?? "";
    const found = await store.read(id);
    if (!found.ok) {
      if (found.kind === "failure" && found.reason === "not_found") return notFound();
      return problem(500, "Internal Server Error", "The gateway could not read the invite.");
    }
    if (found.value.account !== caller.value.subject) return notFound();

    const removed = await store.remove(id);
    if (!removed.ok) return problem(500, "Internal Server Error", "The gateway could not remove the invite.");
    return new Response(null, { status: 204 });
  });

  router.add("GET", "/v1/invites/{invite}/redemption", async (request: Request, params: Record<string, string>): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return unauthorized();

    const id = params.invite ?? "";
    const found = await store.read(id);
    if (!found.ok) {
      if (found.kind === "failure" && found.reason === "not_found") return notFound();
      return problem(500, "Internal Server Error", "The gateway could not read the invite.");
    }
    // Only the account that redeemed the invite reads its redemption. An open invite has no redeemer, and the creator
    // and every other account get the same 404 as for an invite that does not exist.
    const redeemer = found.value.redeemer;
    if (redeemer === null || redeemer !== caller.value.subject) return notFound();
    return Response.json({
      id: found.value.id,
      account: found.value.account,
      state: found.value.state,
      expires_at: found.value.expiresAt,
    });
  });
}

/** The answer to a request without a valid connection token. */
function unauthorized(): Response {
  return problem(401, "Unauthorized", "The connection token is absent or not valid.");
}

/** The answer to a request for an invite that the account does not have. */
function notFound(): Response {
  return problem(404, "Not Found", "There is no such invite.");
}

/** The entry of an invite in an answer: no hash of a key and no member of the record besides these. */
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

/** Reads the body of a request that creates an invite, or `null` if the body is not one. */
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const keys = Object.keys(parsed);
  if (!keys.every((key) => BODY_MEMBERS.includes(key))) return null;
  if (!Object.hasOwn(parsed, "id") || !Object.hasOwn(parsed, "key_hash")) return null;
  return parsed;
}

/** Tells whether a value is a whole number of seconds that the expiry of an invite may be. */
function isExpiry(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_EXPIRY_SECONDS &&
    value <= MAX_EXPIRY_SECONDS
  );
}

/** Tells whether a text is the base64url of the given number of bytes, in its canonical form. */
function isBase64Url(value: string, bytes: number): boolean {
  if (!BASE64URL.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === bytes && decoded.toString("base64url") === value;
}

/** The failure of an invite that does not exist. */
function absent(): Outcome<InviteRecord> {
  return failure("not_found", "The invite does not exist.");
}

function invalid(): Outcome<void> {
  return failure("invalid", "The record of an invite is not valid.");
}

/** The invite of the text of a record, or `null` if the text is not such a record. */
function parseInvite(value: string): InviteRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { id, account, keyHash, state, expiresAt, redeemer, acceptance, grantBefore } = parsed;
  if (typeof id !== "string" || typeof account !== "string" || typeof keyHash !== "string") return null;
  if (typeof state !== "string" || typeof expiresAt !== "number") return null;
  if (redeemer !== null && typeof redeemer !== "string") return null;
  if (acceptance !== null && typeof acceptance !== "string") return null;
  if (grantBefore !== undefined && (typeof grantBefore !== "string" || !GRANT_STATES.has(grantBefore))) return null;
  const record: InviteRecord = { id, account, keyHash, state, expiresAt, redeemer, acceptance };
  if (grantBefore !== undefined) record.grantBefore = grantBefore;
  return isInvite(record) ? record : null;
}

/** Tells whether a record can be stored: its identifier, its account, its hash, its state, its expiry and its earlier grant are valid. */
function isInvite(record: InviteRecord): boolean {
  return (
    isBase64Url(record.id, ID_BYTES) &&
    record.account !== "" &&
    isBase64Url(record.keyHash, KEY_HASH_BYTES) &&
    STATES.has(record.state) &&
    Number.isSafeInteger(record.expiresAt) &&
    (record.grantBefore === undefined || GRANT_STATES.has(record.grantBefore))
  );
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
