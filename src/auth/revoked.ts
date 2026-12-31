/**
 * The check of the connection token of a revoked account.
 *
 * `createRevokedCheck` wraps a check of the connection token with the store of
 * the revocations, so that a route that takes a `TokenCheck` refuses the
 * account of a revoked connection token without a change of its own. The
 * wrapper is the place of requirement GTW-30 for every route that accepts a
 * request for an account: a session, a device registration or a message.
 *
 * The wrapper asks the store only after the wrapped check succeeded, so that
 * no subject of an unchecked token reaches the store. It reads the subject of
 * the claims of that check, and it accepts the account only if the store says
 * that the account is not revoked.
 */

import { failure, type Outcome } from "../result.ts";
import type { RevocationStore } from "../store/revocations.ts";
import type { TokenCheck, TokenClaims } from "./tokens.ts";

/**
 * Creates the check of the connection token that refuses a revoked account.
 *
 * The returned check gives the outcome of the wrapped check if that check did
 * not succeed, so a failure and an unknown outcome pass through unchanged.
 * After a success it asks the store whether the subject of the claims is
 * revoked:
 *
 * - a revoked account gives the failure `revoked`,
 * - a failure or an unknown outcome of the store passes through, so that an
 *   account is never accepted when the store cannot tell whether it is
 *   revoked,
 * - an account that is not revoked gives the claims of the wrapped check.
 *
 * The wrapper keeps no token, no claim and no state of its own.
 */
export function createRevokedCheck<T extends TokenClaims>(
  check: (request: Request) => Promise<Outcome<T>>,
  revocations: RevocationStore,
): (request: Request) => Promise<Outcome<T>> {
  return async (request: Request): Promise<Outcome<T>> => {
    const claims = await check(request);
    if (!claims.ok) return claims;

    const revoked = await revocations.isRevoked(claims.value.subject);
    if (!revoked.ok) return revoked;
    if (revoked.value) return failure("revoked", "The account of the connection token is revoked.");
    return claims;
  };
}
