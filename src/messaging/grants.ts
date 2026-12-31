/**
 * The grants of the accounts.
 *
 * A grant is the permission that lets a sender send messages to an account.
 * One grant is one record of the `RecordStore` with the kind `grant`. The
 * identifier of the record is the account and the sender, each written with
 * `encodeURIComponent` and separated by a `/`, so that no pair of names can
 * name the record of another pair. The record is a JSON object with the keys
 * `account`, `sender` and `state`, and `get` checks the record against the
 * pair it was asked for.
 *
 * `grantRoutes` answers `PUT` and `DELETE` on the path
 * `/v1/accounts/{account}/grants/{sender}` and `GET` on the path
 * `/v1/accounts/{account}/grants`. A request needs the connection token of
 * the account of the path or an operator credential. The routes hold no state
 * of their own.
 */

import type { verifyOperatorRequest } from "../auth/operator.ts";
import type { TokenCheck } from "../auth/tokens.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface GrantStore {
  set(account: string, sender: string, state: string): Promise<Outcome<void>>;
  get(account: string, sender: string): Promise<Outcome<string>>;
  list(account: string): Promise<Outcome<string[]>>;
  remove(account: string, sender: string): Promise<Outcome<void>>;
}

/** The kind of the record of a grant in the record store. */
const RECORD_KIND = "grant";

/** The state of a grant that an account sets with a `PUT` request. */
const GRANTED = "granted";

/** The states of a grant (table 1 of the messaging specification). */
const STATES = new Set(["granted", "replied", "revoked"]);

/** The path of one grant of an account. */
const GRANT_PATH = "/v1/accounts/{account}/grants/{sender}";

/** The path of the grants of an account. */
const GRANTS_PATH = "/v1/accounts/{account}/grants";

/**
 * The check of the operator credential that the routes call.
 *
 * The routes take the type of `verifyOperatorRequest`, which also needs the
 * configuration, the clock and the list of used nonces. The routes hold none
 * of the three, so the caller passes the check bound to them, for example
 * `(request, body) => verifyOperatorRequest(request, body, config, clock, nonces)`.
 */
type OperatorCheck = (request: Request, body: string) => Promise<Outcome<string>>;

/** One grant, as its record holds it. */
interface GrantRecord {
  account: string;
  sender: string;
  state: string;
}

/** The identifier of the record of a grant. */
function recordId(account: string, sender: string): string {
  return `${encodeURIComponent(account)}/${encodeURIComponent(sender)}`;
}

/** The sender of the identifier of a record of a grant, or `null` if the identifier is not such an identifier. */
function recordSender(id: string, account: string): string | null {
  const prefix = `${encodeURIComponent(account)}/`;
  if (!id.startsWith(prefix)) return null;
  try {
    const sender = decodeURIComponent(id.slice(prefix.length));
    return sender === "" ? null : sender;
  } catch {
    return null;
  }
}

/** The grant of the text of a record, or `null` if the text is not such a record. */
function parseGrant(value: string): GrantRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { account, sender, state } = parsed as Record<string, unknown>;
  if (typeof account !== "string" || typeof sender !== "string" || typeof state !== "string") return null;
  if (account === "" || sender === "" || !STATES.has(state)) return null;
  return { account, sender, state };
}

function invalidNames(): Failure {
  return failure("invalid", "The account and the sender of a grant must not be empty.");
}

/**
 * Opens the store of the grants over a record store.
 *
 * A grant is written before `set` answers, so a restart of the gateway keeps
 * it. `get` gives the failure `not_found` if the account has no grant for the
 * sender, `list` gives the senders of the grants of one account in the order
 * of their names, and `remove` succeeds if the account has no grant for the
 * sender.
 */
export function openGrantStore(records: RecordStore): GrantStore {
  return {
    async set(account: string, sender: string, state: string): Promise<Outcome<void>> {
      if (account === "" || sender === "") return invalidNames();
      if (!STATES.has(state)) return failure("invalid", "The state of a grant is granted, replied or revoked.");
      return records.write(RECORD_KIND, recordId(account, sender), JSON.stringify({ account, sender, state }));
    },

    async get(account: string, sender: string): Promise<Outcome<string>> {
      if (account === "" || sender === "") return invalidNames();
      const read = await records.read(RECORD_KIND, recordId(account, sender));
      if (!read.ok) {
        if (read.kind === "failure" && read.reason === "not_found") {
          return failure("not_found", "The account has no grant for this sender.");
        }
        return read;
      }
      const grant = parseGrant(read.value);
      if (grant === null || grant.account !== account || grant.sender !== sender) {
        return failure("corrupt", "A grant record of the data directory is not a grant record.");
      }
      return success(grant.state);
    },

    async list(account: string): Promise<Outcome<string[]>> {
      if (account === "") return invalidNames();
      const ids = await records.list(RECORD_KIND);
      if (!ids.ok) return ids;
      const senders: string[] = [];
      for (const id of ids.value) {
        const sender = recordSender(id, account);
        if (sender !== null) senders.push(sender);
      }
      senders.sort();
      return success(senders);
    },

    async remove(account: string, sender: string): Promise<Outcome<void>> {
      if (account === "" || sender === "") return invalidNames();
      return records.remove(RECORD_KIND, recordId(account, sender));
    },
  };
}

/**
 * Adds the routes of the grants of an account to a router.
 *
 * `PUT /v1/accounts/{account}/grants/{sender}` sets the state `granted` and
 * answers with status 200, `DELETE` of the same path removes the grant and
 * answers with status 204, and `GET /v1/accounts/{account}/grants` answers
 * with status 200 and the object `{"account", "grants": [{"sender", "state"}]}`.
 *
 * A request whose connection token is not a valid token of the account of the
 * path, and whose operator credential is not valid, gets status 401 and
 * changes no grant. The credential is checked before the store is asked, so a
 * request without a credential reads no grant.
 *
 * `operator` is the check of the operator credential bound to its
 * configuration, its clock and its list of used nonces.
 */
export function grantRoutes(
  router: Router,
  store: GrantStore,
  check: TokenCheck,
  operator: typeof verifyOperatorRequest,
): void {
  const verify = operatorCheck(operator);

  /** Tells whether the request carries the connection token of the account or a valid operator credential. */
  const authorized = async (request: Request, account: string): Promise<boolean> => {
    const claims = await check(request);
    if (claims.ok) return claims.value.subject === account;
    // The body is read only for the digest of the operator credential.
    return (await verify(request, await request.text())).ok;
  };

  router.add("PUT", GRANT_PATH, async (request, params) => {
    const account = params.account ?? "";
    const sender = params.sender ?? "";
    if (!(await authorized(request, account))) return unauthorized();
    const written = await store.set(account, sender, GRANTED);
    if (!written.ok) return storeFailure(written, "The grant cannot be written.");
    return json(200, { account, sender, state: GRANTED });
  });

  router.add("DELETE", GRANT_PATH, async (request, params) => {
    const account = params.account ?? "";
    const sender = params.sender ?? "";
    if (!(await authorized(request, account))) return unauthorized();
    const removed = await store.remove(account, sender);
    if (!removed.ok) return storeFailure(removed, "The grant cannot be removed.");
    return new Response(null, { status: 204 });
  });

  router.add("GET", GRANTS_PATH, async (request, params) => {
    const account = params.account ?? "";
    if (!(await authorized(request, account))) return unauthorized();
    const senders = await store.list(account);
    if (!senders.ok) return storeFailure(senders, "The grants of the account cannot be read.");
    const grants: { sender: string; state: string }[] = [];
    for (const sender of senders.value) {
      const state = await store.get(account, sender);
      // A grant that another request removed after the list is no grant of the account.
      if (!state.ok && state.kind === "failure" && state.reason === "not_found") continue;
      if (!state.ok) return storeFailure(state, "The grants of the account cannot be read.");
      grants.push({ sender, state: state.value });
    }
    return json(200, { account, grants });
  });
}

/** The answer to a grant request without a valid credential of the account. */
function unauthorized(): Response {
  return problem(401, "Unauthorized", "The credential of the account is absent or not valid.");
}

/** The answer to a request whose store operation failed. */
function storeFailure(outcome: Outcome<unknown>, detail: string): Response {
  if (outcome.kind === "failure" && outcome.reason === "invalid") {
    return problem(400, "Bad Request", outcome.message);
  }
  return problem(500, "Internal Server Error", detail);
}

/**
 * Gives the check of the operator credential that the routes call.
 *
 * A function that takes more than the request and the body would get no
 * configuration, so the routes refuse it when they are added to the router.
 */
function operatorCheck(operator: typeof verifyOperatorRequest): OperatorCheck {
  if (operator.length > 2) {
    throw new Error(
      "The operator check of the grant routes takes the request and the body, bound to its configuration, its clock and its list of nonces.",
    );
  }
  return operator as OperatorCheck;
}

/** An answer with a JSON object. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
