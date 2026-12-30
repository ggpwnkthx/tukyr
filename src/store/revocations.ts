/**
 * The revocations of accounts.
 *
 * One revocation is one record of the `RecordStore` with the kind `revocation`
 * and the account as its identifier. The record holds the account, so that a
 * record whose text is not a revocation is found and not taken for one.
 *
 * The revocation store is the only source of the check of a revoked account.
 * Every route that accepts a request for an account and every session asks it
 * with `isRevoked` before it acts. `isRevoked` gives a failure if it cannot
 * tell whether the account is revoked, and a caller that guards an account
 * refuses it on a failure.
 *
 * `revocationRoutes` answers `POST` and `DELETE` on the path
 * `/v1/accounts/{account}/revocation`. A request without a valid operator
 * credential gets status 401, and the answer to a valid request has status
 * 204. The router answers every other method of the path with status 405 and
 * every other path with status 404. The list of used nonces of the operator
 * credentials lives in the memory of the routes.
 */

import { verifyOperatorRequest } from "../auth/operator.ts";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Handler, Router } from "../http/router.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { RecordStore } from "./records.ts";

export interface RevocationStore {
  add(account: string): Promise<Outcome<void>>;
  remove(account: string): Promise<Outcome<void>>;
  isRevoked(account: string): Promise<Outcome<boolean>>;
}

/** The kind of the record of a revocation in the record store. */
const RECORD_KIND = "revocation";

/** The path of the revocation of an account. */
const REVOCATION_PATH = "/v1/accounts/{account}/revocation";

/**
 * Opens the store of the revocations over a record store.
 *
 * The store is not opened if the records of the kind cannot be listed, so that
 * a data directory that cannot be read is found at the start.
 */
export async function openRevocationStore(records: RecordStore): Promise<Outcome<RevocationStore>> {
  const listed = await records.list(RECORD_KIND);
  if (!listed.ok) return listed;

  const store: RevocationStore = {
    async add(account: string): Promise<Outcome<void>> {
      if (account === "") return invalidAccount();
      // A second revocation of the same account writes the same record.
      return records.write(RECORD_KIND, account, JSON.stringify({ account }));
    },

    async remove(account: string): Promise<Outcome<void>> {
      if (account === "") return invalidAccount();
      // The removal of an account that is not revoked succeeds.
      return records.remove(RECORD_KIND, account);
    },

    async isRevoked(account: string): Promise<Outcome<boolean>> {
      if (account === "") return invalidAccount();
      const read = await records.read(RECORD_KIND, account);
      if (!read.ok) {
        if (read.kind === "failure" && read.reason === "not_found") return success(false);
        return read;
      }
      if (recordAccount(read.value) !== account) {
        return failure("corrupt", "A revocation record of the data directory is not a revocation record.");
      }
      return success(true);
    },
  };
  return success(store);
}

/**
 * Adds the routes of the revocation of an account to a router.
 *
 * The operator credential of each request is checked with
 * `verifyOperatorRequest` before the store changes.
 */
export function revocationRoutes(router: Router, store: RevocationStore, config: Config, clock: Clock): void {
  const nonces = new Set<string>();

  const route = (change: (account: string) => Promise<Outcome<void>>): Handler => {
    return async (request: Request, params: Record<string, string>): Promise<Response> => {
      const body = await request.text();
      const verified = await verifyOperatorRequest(request, body, config, clock, nonces);
      if (!verified.ok) return problem(401, "Unauthorized", "The request has no valid operator credential.");
      const outcome = await change(params.account ?? "");
      if (outcome.ok) return new Response(null, { status: 204 });
      if (outcome.kind === "failure" && outcome.reason === "invalid") {
        return problem(400, "Bad Request", outcome.message);
      }
      return problem(500, "Internal Server Error", "The revocation of the account cannot be changed.");
    };
  };

  router.add("POST", REVOCATION_PATH, route((account) => store.add(account)));
  router.add("DELETE", REVOCATION_PATH, route((account) => store.remove(account)));
}

function invalidAccount(): ReturnType<typeof failure> {
  return failure("invalid", "The account of a revocation must not be empty.");
}

/** The account of the text of a revocation record, or `null` if the text is not such a record. */
function recordAccount(value: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { account } = parsed as Record<string, unknown>;
  return typeof account === "string" && account !== "" ? account : null;
}
