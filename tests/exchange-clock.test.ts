/**
 * The check of the access token of an exchange request.
 *
 * The tests of this file run the route `POST /v1/token` over the real keys
 * of an issuer that imitates authentik and the real key of the gateway. The
 * exchange reads the clock when it checks the token pair, and it reads the
 * clock again when it mints its token. A clock can tick between the two
 * reads, so that a pair that was valid at its check has expired when the
 * gateway mints: the last case of the test uses a clock whose every read is
 * one second later than the read before it. The pair and its proofs are made
 * at the time of the first read. A pair whose tokens expire three seconds
 * later is valid at its check, which reads the clock once for each token of
 * the pair, and it has expired when the route reads the clock for the last
 * time.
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
  type TokenChanges,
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

/** A token whose signature differs from the signature of the token. */
function withChangedSignature(token: string): string {
  const parts = token.split(".");
  const signature = Buffer.from(parts[2] ?? "", "base64url");
  const last = signature.length - 1;
  signature[last] = (signature[last] ?? 0) ^ 0xff;
  return [parts[0], parts[1], signature.toString("base64url")].join(".");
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
async function exchange(pair: AuthentikPair, clock: Clock, issuers: ExchangeIssuerKeys[] = [{ entry, keys }]): Promise<Response> {
  const router: Router = createRouter(config.httpBodyLimitBytes);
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
      body: JSON.stringify({ id_token: pair.idToken, binding_proof: bindingProof, device_id: DEVICE }),
    }),
  );
}

test("GTW-50 GTW-51: an access token that is not valid for the exchange, and a pair that expires while the gateway handles the request, are refused with 401 Invalid access token", async () => {
  const foreign = await createAuthentikIssuer(fixed);
  try {
    const foreignKeys = createIssuerKeys(foreign.url, fetch, fixed, { alive: true, ready: false, issuerReadable: false });
    expect((await foreignKeys.refresh()).ok).toBe(true);
    const issuers: ExchangeIssuerKeys[] = [
      { entry, keys },
      { entry: { issuer: foreign.url, audience: "tukyr", tokenTypes: ["JWT"] }, keys: foreignKeys },
    ];

    const pair = await authentik.pair(ACCOUNT, bound.jwk, "refresh");
    const minted = await own.mint({ subject: ACCOUNT, audience: "tukyr", scope: "tukyr", jkt: member.thumbprint, expiresAt: NOW + 300 }, fixed);
    if (!minted.ok) throw new Error("The connection token of the test was not minted.");
    const changed = (access: TokenChanges): Promise<AuthentikPair> =>
      authentik.pair(ACCOUNT, bound.jwk, "refresh", { access });
    const cases: { name: string; tokens: AuthentikPair }[] = [
      { name: "an issuer that is not listed", tokens: await authentik.pair(ACCOUNT, bound.jwk, "refresh", { access: { claims: { iss: "https://unlisted.test" } } }) },
      { name: "a signature that is not valid", tokens: { accessToken: withChangedSignature(pair.accessToken), idToken: pair.idToken } },
      { name: "a type that the issuer does not list", tokens: await changed({ header: { typ: "at+jwt" } }) },
      { name: "the type of the ID token", tokens: await changed({ header: { typ: "dpop+id_token" } }) },
      { name: "an algorithm that the configuration does not permit", tokens: await changed({ header: { alg: "RS512" } }) },
      { name: "an audience that is not the audience of the issuer", tokens: await changed({ claims: { aud: "other" } }) },
      { name: "a scope without the scope of the gateway", tokens: await changed({ claims: { scope: "openid profile" } }) },
      { name: "a lifetime that is longer than the maximum", tokens: await changed({ claims: { exp: NOW + 3601 } }) },
      { name: "a token that is not yet valid", tokens: await changed({ claims: { iat: NOW + 60, exp: NOW + 360 } }) },
      { name: "a token that expired", tokens: await changed({ claims: { exp: NOW - 1 } }) },
      { name: "a token without an expiry", tokens: await changed({ claims: { exp: undefined } }) },
      { name: "a token without an issue time", tokens: await changed({ claims: { iat: undefined } }) },
      { name: "a token without an account", tokens: await changed({ claims: { sub: undefined } }) },
      { name: "a critical header that the gateway does not know", tokens: await changed({ header: { crit: ["b64"] } }) },
      { name: "an ID token in the place of the access token", tokens: { accessToken: pair.idToken, idToken: pair.accessToken } },
      { name: "a connection token of the gateway", tokens: { accessToken: minted.value, idToken: pair.idToken } },
    ];
    for (const item of cases) {
      const response = await exchange(item.tokens, fixed, issuers);
      expect(response.status, item.name).toBe(401);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(await response.json(), item.name).toMatchObject({ type: "about:blank", title: "Invalid access token", status: 401 });
    }

    // The access token is checked against the listed issuer of its `iss` claim: a pair of the second listed issuer is exchanged.
    const second = await foreign.pair(ACCOUNT, bound.jwk, "refresh");
    expect((await exchange(second, fixed, issuers)).status).toBe(200);

    // A pair that is valid at its check and expires while the gateway handles the request is refused like an expired access token.
    const clock = tickingClock();
    const expiring = await pairExpiring(EXPIRED_AT_MINTING_SECONDS);
    const response = await exchange(expiring, clock);
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Invalid access token",
      status: 401,
      detail: "The token pair has expired.",
    });
  } finally {
    await foreign.close();
  }
});
