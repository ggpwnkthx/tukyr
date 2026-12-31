/**
 * The check of the connection token that demands the proof of possession.
 *
 * `createBoundTokenCheck` wraps a check of the connection token with the check
 * of the proof of possession of `src/auth/dpop.ts`, so that a route that takes
 * a `TokenCheck` refuses a request whose token is not accompanied by a valid
 * proof without a change of its own. The wrapper is the place of requirement
 * SES-22 for every route that accepts a connection token: a request with a
 * connection token and without a valid proof gets the failure of the proof
 * (`missing`, `malformed`, `type`, `algorithm`, `signature`, `claims` or
 * `replay`), and a route that answers 401 for a failed check answers 401.
 *
 * The wrapper asks the wrapped check first: a request whose connection token
 * is not valid gets the failure of that check, and no proof is read for it.
 * Then it reads the `DPoP` header of the same request and verifies the proof
 * with `verifyProof` against the claims of the token. The list of used `jti`
 * values belongs to the wrapper and lives in the memory of the process.
 *
 * A proof that passes every check is used: a second request with the same
 * `jti` is a replay. A route that calls its check twice for one request must
 * not turn its own request into a replay, so the wrapper keeps the result of
 * each `Request` in a `WeakMap`: the second call for the same `Request` gives
 * the result of the first call, whatever that result is. The entry goes when
 * the request is gone, and the wrapper keeps no token and no claim.
 */

import type { Clock } from "../clock.ts";
import { failure, success, type Outcome } from "../result.ts";
import { verifyProof } from "./dpop.ts";
import type { TokenCheck, TokenClaims } from "./tokens.ts";

/** The message of the failure of a request without a proof, as `createProofCheck` gives it. */
const MISSING_PROOF = "The request has no proof of possession.";

/**
 * Creates the check of the connection token that demands a proof of possession.
 *
 * The returned check verifies the token with `check` and then the `DPoP`
 * header of the same request. A request without the header, or with an empty
 * header, gives the failure `missing`. A proof that is not valid for the
 * request, for the token or for the key of the token gives the failure of
 * `verifyProof`. A request with a valid proof gives the claims of the token.
 */
export function createBoundTokenCheck(check: TokenCheck, clock: Clock): TokenCheck {
  const used = new Set<string>();
  const results = new WeakMap<Request, Promise<Outcome<TokenClaims>>>();

  return (request: Request): Promise<Outcome<TokenClaims>> => {
    const known = results.get(request);
    if (known !== undefined) return known;
    // The result is kept before it is awaited, so that two calls for one
    // request at the same moment share one verification of the proof.
    const outcome = verify(request);
    results.set(request, outcome);
    return outcome;
  };

  async function verify(request: Request): Promise<Outcome<TokenClaims>> {
    const claims = await check(request);
    if (!claims.ok) return claims;

    const proof = request.headers.get("dpop");
    if (proof === null || proof.trim() === "") return failure("missing", MISSING_PROOF);
    const verified = await verifyProof(proof, request, claims.value, clock, used);
    if (!verified.ok) return verified;
    return success(claims.value);
  }
}
