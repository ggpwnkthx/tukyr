/**
 * The blocks of the accounts.
 *
 * A block is the mark with which an account stops the push notifications for
 * the events of a sender. A block changes nothing else: the events of the
 * sender wait for the devices of the account as before, and the sender gets
 * the same answers as a sender without a block (MSG-50, MSG-51).
 *
 * One block is one record of the `RecordStore` with the kind `block`. The
 * identifier of the record is the account and the sender, each written with
 * `encodeURIComponent` and separated by a `/`, so that no pair of names can
 * name the record of another pair. The record is a JSON object with the keys
 * `account` and `sender`, and `has` checks the record against the pair it was
 * asked for.
 *
 * `blockRoutes` answers `PUT` and `DELETE` on the path
 * `/v1/accounts/{account}/blocks/{sender}`. A request needs the connection
 * token of the account of the path or an operator credential. The routes hold
 * no state of their own, they read no grant and they write no line to a log.
 */

import type { verifyOperatorRequest } from "../auth/operator.ts";
import type { TokenCheck } from "../auth/tokens.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface BlockStore {
  set(account: string, sender: string): Promise<Outcome<void>>;
  remove(account: string, sender: string): Promise<Outcome<void>>;
  has(account: string, sender: string): Promise<Outcome<boolean>>;
  /** Tells whether the account blocked any sender. */
  hasAny(account: string): Promise<Outcome<boolean>>;
}

/** The kind of the record of a block in the record store. */
const RECORD_KIND = "block";

/** The path of one block of an account. */
const BLOCK_PATH = "/v1/accounts/{account}/blocks/{sender}";

/**
 * The check of the operator credential that the routes call.
 *
 * The routes take the type of `verifyOperatorRequest`, which also needs the
 * configuration, the clock and the list of used nonces. The routes hold none
 * of the three, so the caller passes the check bound to them, for example
 * `(request, body) => verifyOperatorRequest(request, body, config, clock, nonces)`.
 */
type OperatorCheck = (request: Request, body: string) => Promise<Outcome<string>>;

/** One block, as its record holds it. */
interface BlockRecord {
  account: string;
  sender: string;
}

/** The identifier of the record of a block. */
function recordId(account: string, sender: string): string {
  return `${encodeURIComponent(account)}/${encodeURIComponent(sender)}`;
}

/** The block of the text of a record, or `null` if the text is not such a record. */
function parseBlock(value: string): BlockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { account, sender } = parsed as Record<string, unknown>;
  if (typeof account !== "string" || typeof sender !== "string") return null;
  if (account === "" || sender === "") return null;
  return { account, sender };
}

function invalidNames(): Failure {
  return failure("invalid", "The account and the sender of a block must not be empty.");
}

/**
 * Opens the store of the blocks over a record store.
 *
 * A block is written before `set` answers, so a restart of the gateway keeps
 * it. `has` tells whether the account blocked the sender, `remove` succeeds if
 * the account did not block the sender, and a record that is not the record of
 * the block of that pair gives the failure `corrupt`. `hasAny` tells whether
 * the account blocked any sender: it reads the records of the blocks of the
 * account, and a record that is not the record of a block of that account
 * gives the failure `corrupt`.
 */
export function openBlockStore(records: RecordStore): BlockStore {
  return {
    async set(account: string, sender: string): Promise<Outcome<void>> {
      if (account === "" || sender === "") return invalidNames();
      return records.write(RECORD_KIND, recordId(account, sender), JSON.stringify({ account, sender }));
    },

    async remove(account: string, sender: string): Promise<Outcome<void>> {
      if (account === "" || sender === "") return invalidNames();
      return records.remove(RECORD_KIND, recordId(account, sender));
    },

    async has(account: string, sender: string): Promise<Outcome<boolean>> {
      if (account === "" || sender === "") return invalidNames();
      const read = await records.read(RECORD_KIND, recordId(account, sender));
      if (!read.ok) {
        if (read.kind === "failure" && read.reason === "not_found") return success(false);
        return read;
      }
      const block = parseBlock(read.value);
      if (block === null || block.account !== account || block.sender !== sender) {
        return failure("corrupt", "A block record of the data directory is not a block record.");
      }
      return success(true);
    },

    async hasAny(account: string): Promise<Outcome<boolean>> {
      if (account === "") return invalidNames();
      const listed = await records.list(RECORD_KIND);
      if (!listed.ok) return listed;
      // The identifier of a block is the account and the sender, each written with `encodeURIComponent`: the encoded account holds no `/`, so the prefix names the blocks of that account and no record of another account.
      const prefix = `${encodeURIComponent(account)}/`;
      for (const id of listed.value) {
        if (!id.startsWith(prefix)) continue;
        const read = await records.read(RECORD_KIND, id);
        if (!read.ok) {
          // A block that went between the list and the read is no block.
          if (read.kind === "failure" && read.reason === "not_found") continue;
          return read;
        }
        const block = parseBlock(read.value);
        if (block === null || block.account !== account) {
          return failure("corrupt", "A block record of the data directory is not a block record.");
        }
        return success(true);
      }
      return success(false);
    },
  };
}

/**
 * Adds the routes of the blocks of an account to a router.
 *
 * `PUT /v1/accounts/{account}/blocks/{sender}` sets the block and answers with
 * status 200 and the object `{"account", "sender"}`, and `DELETE` of the same
 * path removes the block and answers with status 204.
 *
 * A request whose connection token is not a valid token of the account of the
 * path, and whose operator credential is not valid, gets status 401 and
 * changes no block. The credential is checked before the store is asked, so a
 * request without a credential reads no block.
 *
 * `operator` is the check of the operator credential bound to its
 * configuration, its clock and its list of used nonces.
 */
export function blockRoutes(
  router: Router,
  store: BlockStore,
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

  router.add("PUT", BLOCK_PATH, async (request, params) => {
    const account = params.account ?? "";
    const sender = params.sender ?? "";
    if (!(await authorized(request, account))) return unauthorized();
    const written = await store.set(account, sender);
    if (!written.ok) return storeFailure(written, "The block cannot be written.");
    return json(200, { account, sender });
  });

  router.add("DELETE", BLOCK_PATH, async (request, params) => {
    const account = params.account ?? "";
    const sender = params.sender ?? "";
    if (!(await authorized(request, account))) return unauthorized();
    const removed = await store.remove(account, sender);
    if (!removed.ok) return storeFailure(removed, "The block cannot be removed.");
    return new Response(null, { status: 204 });
  });
}

/** The answer to a block request without a valid credential of the account. */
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
      "The operator check of the block routes takes the request and the body, bound to its configuration, its clock and its list of nonces.",
    );
  }
  return operator as OperatorCheck;
}

/** An answer with a JSON object. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
