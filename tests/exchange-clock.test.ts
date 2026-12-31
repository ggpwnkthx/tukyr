/**
 * The clock that ticks during a request of the token exchange.
 *
 * The exchange reads the clock when it checks the token pair, and it reads
 * the clock again when it mints its token. A clock can tick between the two
 * reads, so that a pair that was valid at its check has expired when the
 * gateway mints: the exchange reads the clock once for the expiry of the
 * minted token, for the `expires_in` of its answer and for the minting.
 *
 * The tests of this file run the route `POST /v1/token` over the real keys
 * of an issuer that imitates authentik and the real key of the gateway, with
 * a clock whose every read is one second later than the read before it. The
 * pair and its proofs are made at the time of the first read. A pair whose
 * tokens expire three seconds later is valid at its check, which reads the
 * clock once for each token of the pair, and it has expired when the route
 * reads the clock for the last time.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { tokenExchangeRoute } from "../src/auth/exchange.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createGatewayKey, type GatewayKey } from "../src/auth/minted.ts";
import type { ExchangeIssuerKeys } from "../src/auth/pair.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config, type ExchangeIssuer } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { failure, success, type Outcome } from "../src/result.ts";
import type { DeviceRecord, DeviceStore } from "../src/store/devices.ts";
import type { RevocationStore } from "../src/store/revocations.ts";
import {
  createAuthentikIssuer,
  createBoundKey,
  type AuthentikIssuer,
  type AuthentikPair,
  type BoundKey,
} from "./fixtures/authentik.ts";
import { createTestEnv } from "./fixtures/env.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

/** The time of the first read of the clock. */
const NOW = 1_700_000_000;

/** The origin at which the route of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The URL of the token exchange. */
const EXCHANGE_URL = `${ORIGIN}/v1/token`;

/** The account of the pair, which holds the client device `d1`. */
const ACCOUNT = "a1";

/** The device of the account. */
const DEVICE = "d1";

/** The seconds after which the tokens of a pair expire when the pair must have expired at the minting. */
const EXPIRED_AT_MINTING_SECONDS = 3;

/** The two kinds of token that the exchange mints. */
const PURPOSES = [
  { name: "connection token", registration: false },
  { name: "registration token", registration: true },
] as const;

/** A clock whose every read is one second later than the read before it. */
interface TickingClock extends Clock {
  /** The number of reads since the clock was made. */
  reads(): number;
}

function tickingClock(): TickingClock {
  let reads = 0;
  return {
    now(): number {
      reads += 1;
      return NOW + reads - 1;
    },
    reads(): number {
      return reads;
    },
  };
}

/** The clock of the pair and of the proofs: it does not tick. */
const fixed: Clock = { now: (): number => NOW };

/** The JSON object of a value that must be one. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The value is not a JSON object.");
  return value as Record<string, unknown>;
}

/** The claims of a token, read without a check of its signature. */
function claimsOf(token: string): Record<string, unknown> {
  return record(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")));
}

/** The store of one client device of the account, which every read of another key does not find. */
const devices: DeviceStore = {
  save: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
  read: (key: string): Promise<Outcome<DeviceRecord>> =>
    Promise.resolve(
      key === `${ACCOUNT}/${DEVICE}`
        ? success({ account: ACCOUNT, deviceId: DEVICE, platform: "webpush", kind: "client", token: null, keyPackages: ["kp-d1"] })
        : failure("not_found", "The device is not registered."),
    ),
  remove: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
  list: (): Promise<Outcome<DeviceRecord[]>> => Promise.resolve(success([])),
  byToken: (): Promise<Outcome<DeviceRecord[]>> => Promise.resolve(success([])),
};

/** The store of the revocations: no account is revoked. */
const revocations: RevocationStore = {
  add: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
  remove: (): Promise<Outcome<void>> => Promise.resolve(success(undefined)),
  isRevoked: (): Promise<Outcome<boolean>> => Promise.resolve(success(false)),
};

let authentik: AuthentikIssuer;
let keys: IssuerKeys;
let config: Config;
let entry: ExchangeIssuer;
let own: GatewayKey;
let bound: BoundKey;
let member: MemberKey;

beforeEach(async () => {
  authentik = await createAuthentikIssuer(fixed);
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(authentik.url, fetch, fixed, readiness);
  expect((await keys.refresh()).ok).toBe(true);

  const environment = createTestEnv({
    OIDC_ISSUER: authentik.url,
    OIDC_ALGORITHMS: "RS256",
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["JWT"] }]),
  });
  try {
    const loaded = loadConfig(environment.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    config = loaded.value;
  } finally {
    environment.cleanup();
  }
  const listed = config.tokenExchangeIssuers[0];
  if (listed === undefined) throw new Error("The configuration of the test lists no issuer of the exchange.");
  entry = listed;

  own = await createGatewayKey(ORIGIN);
  bound = await createBoundKey();
  member = await createMemberKey();
});

afterEach(async () => {
  await authentik.close();
});

/** A pair of the account whose two tokens expire after the given number of seconds. */
function pairExpiring(seconds: number): Promise<AuthentikPair> {
  const claims = { exp: NOW + seconds };
  return authentik.pair(ACCOUNT, bound.jwk, "refresh", { access: { claims }, id: { claims } });
}

/** The exchange request of the pair, with fresh proofs, for the device of the account. */
async function exchange(pair: AuthentikPair, registration: boolean, clock: TickingClock): Promise<Response> {
  const router: Router = createRouter(config.httpBodyLimitBytes);
  const issuers: ExchangeIssuerKeys[] = [{ entry, keys }];
  tokenExchangeRoute(router, { config, clock, issuers, own, devices, revocations });
  const target = { method: "POST", url: EXCHANGE_URL, token: pair.accessToken };
  const bindingProof = await bound.proof({ ...target, signatureJkt: member.thumbprint }, fixed);
  const signatureProof = await member.proof(target, fixed);
  return router.handle(
    new Request(EXCHANGE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `DPoP ${pair.accessToken}`,
        dpop: signatureProof,
      },
      body: JSON.stringify({
        id_token: pair.idToken,
        binding_proof: bindingProof,
        device_id: DEVICE,
        ...(registration ? { purpose: "device_registration" } : {}),
      }),
    }),
  );
}

for (const { name, registration } of PURPOSES) {
  test(`a pair that expires between its check and the minting is refused with 401 Invalid access token for a ${name}`, async () => {
    const clock = tickingClock();
    const pair = await pairExpiring(EXPIRED_AT_MINTING_SECONDS);

    const response = await exchange(pair, registration, clock);

    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Invalid access token",
      status: 401,
      detail: "The token pair has expired.",
    });
  });

  test(`a ${name} of a pair that is valid at the minting takes its expiry, its times and its expires_in from one read of the clock`, async () => {
    const clock = tickingClock();
    const pair = await pairExpiring(300);

    const response = await exchange(pair, registration, clock);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = record(await response.json());
    const token = String(body.access_token);
    const claims = claimsOf(token);
    // The last read of the clock is the time of the minting, and the clock
    // ticked several times between the check of the pair and that read.
    const mintedAt = NOW + clock.reads() - 1;
    expect(clock.reads()).toBeGreaterThan(EXPIRED_AT_MINTING_SECONDS);
    expect(claims.iat).toBe(mintedAt);
    expect(claims.nbf).toBe(mintedAt);
    // The expiry of the token, its `iat` and the `expires_in` of the answer
    // are those of that one read: no tick of the clock fell between them.
    expect(claims.exp).toBe(registration ? mintedAt + 60 : NOW + 300);
    expect(body.expires_in).toBe(Number(claims.exp) - mintedAt);
  });
}
