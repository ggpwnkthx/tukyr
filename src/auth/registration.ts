/**
 * The registration token: the token with which a device registers itself the
 * first time.
 *
 * The token exchange (`src/auth/exchange.ts`) mints a registration token for a
 * device that the account does not hold yet, so that the device can register
 * at `POST /v1/devices`, which demands a token and a proof of possession. A
 * registration token is a token of the key of the gateway, like the connection
 * token that the exchange mints, and it differs from a connection token in two
 * claims:
 *
 * - its scope is exactly `device_registration`, the scope of the registration
 *   alone, and never the configured scope of a connection token,
 * - it names the device of the registration in the claim `device_id`.
 *
 * `verifyToken` does not accept a registration token: the scope of the token
 * is not the configured scope, so a session and every route that checks a
 * connection token refuse it with the reason `scope`. `POST /v1/devices` is
 * the only route that accepts it, and it accepts a registration token of the
 * key of the gateway alone: a token of the token issuer is never a
 * registration token, whatever scope it claims.
 *
 * `createRegistrationChecks` gives the two checks of that route:
 *
 * - `token` accepts the token of a request whose header names the key of the
 *   gateway, if the token is a registration token: the type `at+jwt`, the
 *   algorithm `EdDSA`, the signature of that key, the issuer of that key, the
 *   configured audience, the lifetime of a token, the time of the clock, a
 *   scope that is exactly `device_registration`, a `cnf.jkt` and a
 *   `device_id` that names a device. Then it refuses a revoked account, as the
 *   check of a connection token does. A request whose token is not a
 *   registration token gets the failure that the caller passes.
 * - `proof` checks the proof of possession of the request against the claims
 *   of the registration token with `verifyProof`, as `createProofCheck` checks
 *   the proof of a connection token: a request without a valid proof of the
 *   key of the token is refused.
 *
 * The checks keep no token, no claim and no key after they give their result:
 * they write nothing to a log, and the only values they keep are the entries
 * of the used `jti` values, in the memory of the process. No message of a
 * failure names a claim, a key or a token.
 */

import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { RevocationStore } from "../store/revocations.ts";
import { proofFailure, verifyProof } from "./dpop.ts";
import type { IssuerKeys } from "./issuer.ts";
import { REGISTRATION_SCOPE, type GatewayKey } from "./minted.ts";
import { createRevokedCheck } from "./revoked.ts";
import { GATEWAY_ALGORITHM, TOKEN_TYPE, readSignedToken, requestToken, tokenHeader, type TokenClaims } from "./tokens.ts";

/** The claims of a registration token. */
export interface RegistrationClaims extends TokenClaims {
  /** The device that the registration token names. */
  deviceId: string;
}

/** The checks of a request that carries a registration token. */
export interface RegistrationChecks {
  /**
   * Checks the registration token of a request and gives its claims. `refused`
   * is the failure of the check of the connection token of the request: the
   * check gives it back if the request carries no registration token.
   */
  token(request: Request, refused: Failure | Unknown): Promise<Outcome<RegistrationClaims>>;
  /** Checks the proof of possession of a request against the claims of its registration token. */
  proof(request: Request, claims: RegistrationClaims): Promise<Outcome<void>>;
}

const MESSAGES = {
  missing: "The request has no registration token.",
  scope: "The scope of the registration token is not the scope of a registration.",
  unbound: "The registration token is not bound to a key.",
  device: "The registration token names no device.",
} as const;

/**
 * Creates the checks of a registration token.
 *
 * `keys` must hold the key of the gateway, the member `own` of `IssuerKeys`.
 * Without that key no token is a registration token, and `token` gives the
 * failure of the caller for every request.
 */
export function createRegistrationChecks(
  keys: IssuerKeys,
  config: Config,
  clock: Clock,
  revocations: RevocationStore,
): RegistrationChecks {
  const own = keys.own;
  const kid = own?.kid;
  const used = new Set<string>();
  const check =
    own === undefined
      ? null
      : createRevokedCheck(
          (request: Request): Promise<Outcome<RegistrationClaims>> => readRegistrationToken(requestToken(request), own, config, clock),
          revocations,
        );

  return {
    async token(request: Request, refused: Failure | Unknown): Promise<Outcome<RegistrationClaims>> {
      const token = requestToken(request);
      // The `kid` of the header is read before the signature of the token is
      // checked, as `verifyToken` reads it: a token that names another key is
      // no token of the gateway, whatever it claims.
      if (check === null || token === null || tokenHeader(token)?.kid !== kid) return refused;
      return check(request);
    },

    async proof(request: Request, claims: RegistrationClaims): Promise<Outcome<void>> {
      const proof = request.headers.get("dpop");
      if (proof === null || proof.trim() === "") return proofFailure("missing");
      const verified = await verifyProof(proof, request, claims, clock, used);
      if (!verified.ok) return verified;
      return success(undefined);
    },
  };
}

/**
 * Checks a registration token and gives its claims.
 *
 * The token is read with `readSignedToken` by the key of the gateway alone.
 * Then its scope must be exactly the scope of a registration, its `cnf` claim
 * must hold a `jkt`, and its `device_id` claim must name a device.
 */
async function readRegistrationToken(
  token: string | null,
  own: GatewayKey,
  config: Config,
  clock: Clock,
): Promise<Outcome<RegistrationClaims>> {
  if (token === null) return refused("missing");
  const read = await readSignedToken(
    token,
    {
      types: [TOKEN_TYPE],
      algorithms: [GATEWAY_ALGORITHM],
      issuer: own.issuer,
      audience: config.oidcAudience,
      scope: null,
      maxLifetimeSeconds: config.tokenMaxLifetimeSeconds,
    },
    async (): Promise<Outcome<CryptoKey[]>> => success([own.publicKey]),
    clock,
  );
  if (!read.ok) return read;

  const { payload, subject, audiences, scopes, expiresAt, notBefore } = read.value;
  // A token with the scope of a registration beside another scope is neither a
  // registration token nor a connection token.
  if (scopes.length !== 1 || scopes[0] !== REGISTRATION_SCOPE) return refused("scope");

  const confirmation = payload.cnf;
  const jkt = isRecord(confirmation) ? confirmation.jkt : undefined;
  if (typeof jkt !== "string" || jkt === "") return refused("unbound");

  const deviceId = payload.device_id;
  if (typeof deviceId !== "string" || deviceId === "" || deviceId.includes("/")) return refused("device");

  return success({
    subject,
    audience: audiences.find((entry) => entry === config.oidcAudience) ?? audiences[0] ?? "",
    scopes,
    expiresAt,
    notBefore,
    jkt,
    deviceId,
  });
}

/** The failure of a reason of `MESSAGES`. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
