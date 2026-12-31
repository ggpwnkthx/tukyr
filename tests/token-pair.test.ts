import { afterEach, beforeEach, expect, test } from "bun:test";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createGatewayKey } from "../src/auth/minted.ts";
import { verifyTokenPair, type ExchangeIssuerKeys, type TokenPair } from "../src/auth/pair.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config, type ExchangeIssuer } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { failure, type Failure, type Outcome } from "../src/result.ts";
import { createAuthentikIssuer, createBoundKey, type AuthentikIssuer, type BoundKey } from "./fixtures/authentik.ts";
import { createTestEnv } from "./fixtures/env.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const SUBJECT = "a1";
const LIFETIME_SECONDS = 300;
const KEY_ID = "authentik-key-1";

/** A clock that only a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

function manualClock(): ManualClock {
  let now = NOW;
  return {
    now(): number {
      return now;
    },
    advance(seconds: number): void {
      now += seconds;
    },
  };
}

let clock: ManualClock;
let authentik: AuthentikIssuer;
let foreign: AuthentikIssuer;
let keys: IssuerKeys;
let foreignKeys: IssuerKeys;
let config: Config;
let issuers: ExchangeIssuerKeys[];
let bound: BoundKey;
let member: MemberKey;

/** The configuration of the test, with the given settings. */
function configWith(overrides: Record<string, string | undefined> = {}): Config {
  const environment = createTestEnv({
    OIDC_ISSUER: authentik.url,
    OIDC_ALGORITHMS: "RS256",
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["JWT"] }]),
    ...overrides,
  });
  try {
    const loaded = loadConfig(environment.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    return loaded.value;
  } finally {
    environment.cleanup();
  }
}

/** The only entry of the token exchange of a configuration. */
function entryOf(settings: Config): ExchangeIssuer {
  const entry = settings.tokenExchangeIssuers[0];
  if (entry === undefined) throw new Error("The configuration of the test has no issuer of the exchange.");
  return entry;
}

beforeEach(async () => {
  clock = manualClock();
  authentik = await createAuthentikIssuer(clock);
  foreign = await createAuthentikIssuer(clock);
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(authentik.url, fetch, clock, readiness);
  foreignKeys = createIssuerKeys(foreign.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);
  expect((await foreignKeys.refresh()).ok).toBe(true);
  config = configWith();
  issuers = [{ entry: entryOf(config), keys }];
  bound = await createBoundKey();
  member = await createMemberKey();
});

afterEach(async () => {
  await authentik.close();
  await foreign.close();
});

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The header of a token, read without a check of its signature. */
function headerOf(token: string): Record<string, unknown> {
  const value: unknown = JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8"));
  if (!isRecord(value)) throw new Error("The token of the test has no header.");
  return value;
}

/** The claims of a token, read without a check of its signature. */
function claimsOf(token: string): Record<string, unknown> {
  const value: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  if (!isRecord(value)) throw new Error("The token of the test has no claims.");
  return value;
}

/** A token whose signature differs from the signature of the token. */
function withChangedSignature(token: string): string {
  const parts = token.split(".");
  const signature = Buffer.from(parts[2] ?? "", "base64url");
  const last = signature.length - 1;
  signature[last] = (signature[last] ?? 0) ^ 0xff;
  return [parts[0], parts[1], signature.toString("base64url")].join(".");
}

/** The check of a pair with the issuers and the configuration of the test. */
function verify(
  accessToken: string,
  idToken: string,
  list: readonly ExchangeIssuerKeys[] = issuers,
  settings: Config = config,
): Promise<Outcome<TokenPair>> {
  return verifyTokenPair(accessToken, idToken, list, settings, clock);
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectPair(outcome: Outcome<TokenPair>): TokenPair {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("a pair of the refresh grant is accepted", async () => {
  const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh");

  // The two tokens are the tokens of authentik: the types of their headers, their claims and their `cnf`.
  expect(headerOf(pair.accessToken)).toEqual({ typ: "JWT", alg: "RS256", kid: KEY_ID });
  expect(headerOf(pair.idToken)).toEqual({ typ: "dpop+id_token", alg: "RS256", kid: KEY_ID });
  const access = claimsOf(pair.accessToken);
  const id = claimsOf(pair.idToken);
  expect(Object.keys(access)).toEqual([
    "iss",
    "sub",
    "aud",
    "azp",
    "scope",
    "exp",
    "iat",
    "auth_time",
    "acr",
    "jti",
    "uid",
  ]);
  expect(Object.keys(id)).toEqual([
    "iss",
    "sub",
    "aud",
    "azp",
    "exp",
    "iat",
    "auth_time",
    "acr",
    "jti",
    "uid",
    "cnf",
  ]);
  expect(access.iss).toBe(authentik.url);
  expect(access.sub).toBe(SUBJECT);
  expect(access.aud).toBe("tukyr");
  expect(access.azp).toBe("tukyr");
  expect(access.scope).toBe("openid profile tukyr");
  expect(access.exp).toBe(NOW + LIFETIME_SECONDS);
  expect(access.iat).toBe(NOW);
  expect(access.auth_time).toBe(NOW);
  expect(typeof access.acr).toBe("string");
  expect(typeof access.jti).toBe("string");
  expect(typeof access.uid).toBe("string");
  expect(id.jti).toBe(access.jti);
  expect(id.sub).toBe(access.sub);
  expect(id.cnf).toEqual({ jwk: bound.jwk });

  expect(expectPair(await verify(pair.accessToken, pair.idToken))).toEqual({
    account: SUBJECT,
    issuer: authentik.url,
    boundJkt: bound.thumbprint,
    expiresAt: NOW + LIFETIME_SECONDS,
    nonce: null,
  });
});

test("a pair of the code grant carries its nonce, a pair of the device code grant does not", async () => {
  const code = await authentik.pair(SUBJECT, bound.jwk, "code");
  const nonce = claimsOf(code.idToken).nonce;
  expect(typeof nonce).toBe("string");
  if (typeof nonce !== "string") throw new Error("The nonce of the test is not a string.");
  expect(claimsOf(code.accessToken).nonce).toBe(nonce);
  expect(expectPair(await verify(code.accessToken, code.idToken)).nonce).toBe(nonce);

  const device = await authentik.pair(SUBJECT, bound.jwk, "device_code");
  expect(claimsOf(device.idToken).nonce).toBeUndefined();
  expect(claimsOf(device.accessToken).nonce).toBeUndefined();
  expect(expectPair(await verify(device.accessToken, device.idToken)).nonce).toBeNull();

  // The nonce of the pair is the nonce of the ID token, and it is `null` for a nonce that is not a string.
  const other = await authentik.pair(SUBJECT, bound.jwk, "code", { id: { claims: { nonce: "nonce-2" } } });
  expect(expectPair(await verify(other.accessToken, other.idToken)).nonce).toBe("nonce-2");
  for (const value of [undefined, null, 7, ["nonce-2"]]) {
    const changed = await authentik.pair(SUBJECT, bound.jwk, "code", { id: { claims: { nonce: value } } });
    expect(expectPair(await verify(changed.accessToken, changed.idToken)).nonce).toBeNull();
  }
});

test("a pair expires when its first token expires", async () => {
  const same = await authentik.pair(SUBJECT, bound.jwk, "refresh");
  expect(expectPair(await verify(same.accessToken, same.idToken)).expiresAt).toBe(NOW + LIFETIME_SECONDS);

  const accessFirst = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { exp: NOW + 100 } } });
  expect(expectPair(await verify(accessFirst.accessToken, accessFirst.idToken)).expiresAt).toBe(NOW + 100);

  const idFirst = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { exp: NOW + 200 } } });
  expect(expectPair(await verify(idFirst.accessToken, idFirst.idToken)).expiresAt).toBe(NOW + 200);

  // The pair is refused at the expiry of its first token.
  clock.advance(200);
  expectFailure(await verify(idFirst.accessToken, idFirst.idToken), "id_token_expired");
  expectFailure(await verify(accessFirst.accessToken, accessFirst.idToken), "access_token_expired");
});

test("the access token is checked against the entry of its issuer", async () => {
  const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh");

  // The type of the header is in the allowlist of the entry: `JWT` for authentik.
  for (const typ of ["at+jwt", "logout+jwt", "dpop+id_token", undefined]) {
    const changed = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { header: { typ } } });
    expectFailure(await verify(changed.accessToken, changed.idToken), "access_token_type");
  }
  // The ID token is not an access token.
  expectFailure(await verify(pair.idToken, pair.idToken), "access_token_type");
  // An entry whose allowlist holds `at+jwt` and `JWT` accepts both.
  const both = configWith({
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr", token_types: ["at+jwt", "JWT"] }]),
  });
  const standard = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { header: { typ: "at+jwt" } } });
  expectPair(await verify(standard.accessToken, standard.idToken, [{ entry: entryOf(both), keys }], both));
  // An entry that names no types accepts `at+jwt` alone.
  const defaultTypes = configWith({
    TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: authentik.url, audience: "tukyr" }]),
  });
  expect(entryOf(defaultTypes).tokenTypes).toEqual(["at+jwt"]);
  const list = [{ entry: entryOf(defaultTypes), keys }];
  expectPair(await verify(standard.accessToken, standard.idToken, list, defaultTypes));
  expectFailure(await verify(pair.accessToken, pair.idToken, list, defaultTypes), "access_token_type");

  // The algorithm of the header is one of the configured algorithms.
  for (const alg of ["RS512", "PS256", "none", undefined]) {
    const changed = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { header: { alg } } });
    expectFailure(await verify(changed.accessToken, changed.idToken), "access_token_algorithm");
  }

  // The signature is valid for a key of the issuer.
  expectFailure(await verify(withChangedSignature(pair.accessToken), pair.idToken), "access_token_signature");
  const unknownKey = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { header: { kid: "other-key" } } });
  expectFailure(await verify(unknownKey.accessToken, unknownKey.idToken), "access_token_signature");
  const noKey = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { header: { kid: undefined } } });
  expectFailure(await verify(noKey.accessToken, noKey.idToken), "access_token_signature");

  // The audience, the scope, the lifetime and the time of the clock.
  const audience = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { aud: "other" } } });
  expectFailure(await verify(audience.accessToken, audience.idToken), "access_token_audience");
  const scope = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { scope: "openid profile" } } });
  expectFailure(await verify(scope.accessToken, scope.idToken), "access_token_scope");
  const noScope = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { scope: undefined } } });
  expectFailure(await verify(noScope.accessToken, noScope.idToken), "access_token_scope");
  const long = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { exp: NOW + 3601 } } });
  expectFailure(await verify(long.accessToken, long.idToken), "access_token_lifetime");
  const early = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { iat: NOW + 1 } } });
  expectFailure(await verify(early.accessToken, early.idToken), "access_token_not_yet_valid");
  const old = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { iat: NOW - LIFETIME_SECONDS - 1 } } });
  expectFailure(await verify(old.accessToken, old.idToken), "access_token_expired");

  // The form of the token.
  const parts = pair.accessToken.split(".");
  const malformed = [
    "",
    "not-a-token",
    `${parts[0]}.${parts[1]}`,
    `${parts[0]}.${parts[1]}.${parts[2]}.${parts[2]}`,
    `${parts[0]}.${encode("not json")}.${parts[2]}`,
    `${encode("not json")}.${parts[1]}.${parts[2]}`,
    `${parts[0]}.${encode([1, 2])}.${parts[2]}`,
    `${parts[0]}.${encode({ ...claimsOf(pair.accessToken), iss: 7 })}.${parts[2]}`,
  ];
  for (const token of malformed) {
    expectFailure(await verify(token, pair.idToken), "access_token_malformed");
  }
  const critical = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { header: { crit: ["exp"] } } });
  expectFailure(await verify(critical.accessToken, critical.idToken), "access_token_malformed");
});

test("an issuer that is not an entry of the exchange is refused without a request to it", async () => {
  // The pair of an issuer that is not an entry.
  const pair = await foreign.pair(SUBJECT, bound.jwk, "refresh");
  const requests: string[] = [];
  const recordingFetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push(String(input));
      return fetch(input, init);
    },
    { preconnect: fetch.preconnect },
  );
  const counting = createIssuerKeys(authentik.url, recordingFetch, clock, { alive: true, ready: false, issuerReadable: false });
  const list = [{ entry: entryOf(config), keys: counting }];
  expectFailure(await verify(pair.accessToken, pair.idToken, list), "access_token_issuer");
  expect(requests).toEqual([]);

  // A token that claims an issuer that is not an entry, whatever key signed it.
  const claimed = await authentik.pair(SUBJECT, bound.jwk, "refresh", { access: { claims: { iss: "https://other.example" } } });
  expectFailure(await verify(claimed.accessToken, claimed.idToken, list), "access_token_issuer");
  expect(requests).toEqual([]);

  // An exchange without an issuer accepts no pair.
  expectFailure(await verify(pair.accessToken, pair.idToken, []), "access_token_issuer");

  // The issuer is compared as it is written: an entry whose issuer lacks the trailing slash is another issuer.
  const withoutSlash = { ...entryOf(config), issuer: authentik.url.slice(0, -1) };
  const ownPair = await authentik.pair(SUBJECT, bound.jwk, "refresh");
  expectFailure(await verify(ownPair.accessToken, ownPair.idToken, [{ entry: withoutSlash, keys }]), "access_token_issuer");
  expect(requests).toEqual([]);

  // The keys are asked for by the key identifier of each token of a pair of an entry, and of no other token.
  const asked: string[] = [];
  const recording: IssuerKeys = {
    keys: async (kid: string): Promise<Outcome<CryptoKey[]>> => {
      asked.push(kid);
      return keys.keys(kid);
    },
    refresh: () => keys.refresh(),
    sweep: () => keys.sweep(),
    readable: () => keys.readable(),
  };
  const own = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { header: { kid: "authentik-key-2" } } });
  expectFailure(await verify(own.accessToken, own.idToken, [{ entry: entryOf(config), keys: recording }]), "id_token_signature");
  expect(asked).toEqual([KEY_ID, "authentik-key-2"]);
});

test("the ID token is checked against the entry of the access token", async () => {
  const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh");

  // The type of the header is `dpop+id_token`.
  for (const typ of ["JWT", "logout+jwt", "at+jwt", undefined]) {
    const changed = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { header: { typ } } });
    expectFailure(await verify(changed.accessToken, changed.idToken), "id_token_type");
  }
  // The access token is not an ID token.
  expectFailure(await verify(pair.accessToken, pair.accessToken), "id_token_type");

  // The ID token is a token of the issuer of the access token.
  const other = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { iss: "https://other.example" } } });
  expectFailure(await verify(other.accessToken, other.idToken), "id_token_issuer");
  // The ID token of another issuer: its issuer is not the issuer of the entry, and its key is not a key of the entry.
  const foreignPair = await foreign.pair(SUBJECT, bound.jwk, "refresh");
  expectFailure(await verify(pair.accessToken, foreignPair.idToken), "id_token_signature");

  // The algorithm, the signature, the audience, the lifetime and the time of the clock.
  const algorithm = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { header: { alg: "RS512" } } });
  expectFailure(await verify(algorithm.accessToken, algorithm.idToken), "id_token_algorithm");
  expectFailure(await verify(pair.accessToken, withChangedSignature(pair.idToken)), "id_token_signature");
  const audience = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { aud: "other" } } });
  expectFailure(await verify(audience.accessToken, audience.idToken), "id_token_audience");
  const long = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { exp: NOW + 3601 } } });
  expectFailure(await verify(long.accessToken, long.idToken), "id_token_lifetime");
  const early = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { iat: NOW + 1 } } });
  expectFailure(await verify(early.accessToken, early.idToken), "id_token_not_yet_valid");
  const old = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { iat: NOW - LIFETIME_SECONDS - 1 } } });
  const refused = expectFailure(await verify(old.accessToken, old.idToken), "id_token_expired");
  expect(refused.message).toBe("The ID token has expired.");

  // The form of the token.
  const parts = pair.idToken.split(".");
  for (const token of ["", "not-a-token", `${parts[0]}.${parts[1]}`, `${parts[0]}.${parts[1]}.${parts[2]}.${parts[2]}`]) {
    expectFailure(await verify(pair.accessToken, token), "id_token_malformed");
  }
  // The claims of the ID token are read only after its signature is checked: a changed payload fails the signature first.
  const changed = `${parts[0]}.${encode({ ...claimsOf(pair.idToken), sub: "a2" })}.${parts[2]}`;
  expectFailure(await verify(pair.accessToken, changed), "id_token_signature");
  const noSubject = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { sub: undefined } } });
  expectFailure(await verify(noSubject.accessToken, noSubject.idToken), "id_token_malformed");
  const critical = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { header: { crit: ["exp"] } } });
  expectFailure(await verify(critical.accessToken, critical.idToken), "id_token_malformed");

  // The ID token needs no scope.
  const scoped = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { scope: "openid" } } });
  expectPair(await verify(scoped.accessToken, scoped.idToken));
});

test("a pair of the second entry is accepted when its access token names that entry", async () => {
  const list: ExchangeIssuerKeys[] = [
    { entry: entryOf(config), keys },
    { entry: { issuer: foreign.url, audience: "tukyr", tokenTypes: ["JWT"] }, keys: foreignKeys },
  ];
  const own = await authentik.pair(SUBJECT, bound.jwk, "refresh");
  const other = await foreign.pair("a2", bound.jwk, "refresh");

  expect(expectPair(await verify(own.accessToken, own.idToken, list)).issuer).toBe(authentik.url);
  expect(expectPair(await verify(other.accessToken, other.idToken, list))).toEqual({
    account: "a2",
    issuer: foreign.url,
    boundJkt: bound.thumbprint,
    expiresAt: NOW + LIFETIME_SECONDS,
    nonce: null,
  });

  // The ID token is checked against the entry of the access token, whatever issuer the ID token names: the
  // ID token of the other issuer is signed by a key that the entry of the access token does not have.
  expectFailure(await verify(own.accessToken, other.idToken, list), "id_token_signature");
  expectFailure(await verify(other.accessToken, own.idToken, list), "id_token_signature");
});

test("the ID token must be bound to a key that the gateway accepts", async () => {
  // A `cnf` claim without a key.
  for (const cnf of [undefined, null, "jkt", [], {}, { kid: "key-1" }]) {
    const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { cnf } } });
    const refused = expectFailure(await verify(pair.accessToken, pair.idToken), "unbound");
    expect(refused.message).toBe("The ID token is not bound to a key.");
  }

  // A key that the gateway does not accept.
  const x = bound.jwk.x ?? "";
  const y = bound.jwk.y ?? "";
  const keysOfOtherKinds: unknown[] = [
    { kty: "OKP", crv: "Ed25519", x: member.thumbprint },
    { kty: "oct", k: "c2VjcmV0" },
    { kty: "AKP", alg: "ML-DSA-44", pub: x },
    { kty: "EC", crv: "P-256", x, y, d: x },
    { kty: "EC", crv: "P-256", x },
    { kty: "EC", crv: "P-256", x: `${x}AA`, y },
    { kty: "RSA", e: "AQAB" },
    "key",
    7,
  ];
  // A member that is present must be a key.
  const nullMembers = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { cnf: { jkt: null } } } });
  expectFailure(await verify(nullMembers.accessToken, nullMembers.idToken), "binding_key");
  for (const jwk of keysOfOtherKinds) {
    const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { cnf: { jwk } } } });
    const refused = expectFailure(await verify(pair.accessToken, pair.idToken), "binding_key");
    expect(refused.message).toBe("The key of the ID token is not a key that the gateway accepts.");
  }
  // A `jkt` that is not the thumbprint of a key, and a `jkt` of another key than the `jwk`.
  const other = await createBoundKey();
  for (const jkt of ["", "abc", bound.thumbprint.slice(0, -1), `${bound.thumbprint}=`, 7, null, other.thumbprint]) {
    const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { cnf: { jwk: bound.jwk, jkt } } } });
    expectFailure(await verify(pair.accessToken, pair.idToken), "binding_key");
  }
  // A `jkt` alone is the binding: the pair is bound to the key that it names.
  const jktOnly = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { cnf: { jkt: other.thumbprint } } } });
  expect(expectPair(await verify(jktOnly.accessToken, jktOnly.idToken)).boundJkt).toBe(other.thumbprint);

  // A `jkt` alone, and a `jkt` with the `jwk` of the same key.
  const thumbprintOnly = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { cnf: { jkt: bound.thumbprint } } } });
  expect(expectPair(await verify(thumbprintOnly.accessToken, thumbprintOnly.idToken)).boundJkt).toBe(bound.thumbprint);
  const both = await authentik.pair(SUBJECT, bound.jwk, "refresh", {
    id: { claims: { cnf: { jwk: bound.jwk, jkt: bound.thumbprint } } },
  });
  expect(expectPair(await verify(both.accessToken, both.idToken)).boundJkt).toBe(bound.thumbprint);

  // The other members of the key are not part of the thumbprint.
  const extended = await authentik.pair(SUBJECT, { ...bound.jwk, kid: "key-1", use: "sig", alg: "ES256" }, "refresh");
  expect(expectPair(await verify(extended.accessToken, extended.idToken)).boundJkt).toBe(bound.thumbprint);

  // An RSA key is a key that the gateway accepts.
  const rsa = await createBoundKey({ kty: "RSA" });
  const pair = await authentik.pair(SUBJECT, rsa.jwk, "refresh");
  expect(expectPair(await verify(pair.accessToken, pair.idToken)).boundJkt).toBe(rsa.thumbprint);
});

test("the two tokens must be one pair", async () => {
  // The `jti` is absent, empty, not a string, or different.
  const withoutJti = await authentik.pair(SUBJECT, bound.jwk, "refresh", {
    access: { claims: { jti: undefined } },
    id: { claims: { jti: undefined } },
  });
  const refused = expectFailure(await verify(withoutJti.accessToken, withoutJti.idToken), "pairing");
  expect(refused.message).toBe("The access token and the ID token are not a pair.");

  const pairs: { accessToken: string; idToken: string }[] = [];
  for (const changes of [
    { access: { claims: { jti: undefined } } },
    { id: { claims: { jti: undefined } } },
    { access: { claims: { jti: "" } } },
    { id: { claims: { jti: "" } } },
    { access: { claims: { jti: 7 } } },
    { id: { claims: { jti: null } } },
    { access: { claims: { jti: "other" } } },
    { id: { claims: { jti: "other" } } },
  ]) {
    pairs.push(await authentik.pair(SUBJECT, bound.jwk, "refresh", changes));
  }
  for (const pair of pairs) {
    expectFailure(await verify(pair.accessToken, pair.idToken), "pairing");
  }

  // The subject of both tokens is the same.
  const otherSubject = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { sub: "a2" } } });
  const subject = expectFailure(await verify(otherSubject.accessToken, otherSubject.idToken), "subject");
  expect(subject.message).toBe("The subject of the access token and the subject of the ID token differ.");
  const emptySubject = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { sub: "" } } });
  expectFailure(await verify(emptySubject.accessToken, emptySubject.idToken), "id_token_malformed");
});

test("the pair is checked in its order and refuses it at the first failure", async () => {
  // The access token comes first: a pair whose two tokens are not valid gives the failure of the access token.
  const both = await authentik.pair(SUBJECT, bound.jwk, "refresh", {
    access: { header: { typ: "at+jwt" } },
    id: { header: { typ: "JWT" }, claims: { cnf: undefined, jti: "other", sub: "a2" } },
  });
  expectFailure(await verify(both.accessToken, both.idToken), "access_token_type");

  // Then the ID token, before its `cnf`.
  const id = await authentik.pair(SUBJECT, bound.jwk, "refresh", {
    id: { header: { typ: "JWT" }, claims: { cnf: undefined, jti: "other", sub: "a2" } },
  });
  expectFailure(await verify(id.accessToken, id.idToken), "id_token_type");

  // Then the `cnf`, before the `jti`.
  const unbound = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { cnf: undefined, jti: "other", sub: "a2" } } });
  expectFailure(await verify(unbound.accessToken, unbound.idToken), "unbound");

  // Then the `jti`, before the subject.
  const unpaired = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { claims: { jti: "other", sub: "a2" } } });
  expectFailure(await verify(unpaired.accessToken, unpaired.idToken), "pairing");

  // A pair that passes every check is the pair of its ID token and of its access token.
  const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh");
  expectPair(await verify(pair.accessToken, pair.idToken));
});

test("the keys of an issuer that cannot be read give the failure unreadable", async () => {
  const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh");
  const unreadable = (): Failure => failure("unreadable", "The metadata of the token issuer cannot be read.");
  const failing: IssuerKeys = {
    keys: async (): Promise<Outcome<CryptoKey[]>> => unreadable(),
    refresh: async (): Promise<Outcome<void>> => unreadable(),
    sweep: async (): Promise<void> => undefined,
    readable: (): boolean => false,
  };
  const list = [{ entry: entryOf(config), keys: failing }];

  // The access token is refused, and its reason is not behind the name of the token.
  const refused = expectFailure(await verify(pair.accessToken, pair.idToken, list), "unreadable");
  expect(refused.message).toBe("The metadata of the token issuer cannot be read.");

  // The ID token is refused with the same reason when the keys fail for it alone.
  const idKey = await authentik.pair(SUBJECT, bound.jwk, "refresh", { id: { header: { kid: "authentik-key-2" } } });
  const forIdOnly: IssuerKeys = {
    ...failing,
    keys: (kid: string): Promise<Outcome<CryptoKey[]>> => (kid === KEY_ID ? keys.keys(kid) : Promise.resolve(unreadable())),
  };
  expectFailure(await verify(idKey.accessToken, idKey.idToken, [{ entry: entryOf(config), keys: forIdOnly }]), "unreadable");

  // An issuer whose metadata cannot be read at all: an issuer that answers 404 to every document.
  const silent = createIssuerKeys("http://127.0.0.1:1/application/o/tukyr/", fetch, clock, { alive: true, ready: false, issuerReadable: false });
  expectFailure(await verify(pair.accessToken, pair.idToken, [{ entry: entryOf(config), keys: silent }]), "unreadable");
});

test("the key of the gateway is not a key of the exchange", async () => {
  // A token of the key of the gateway, with the issuer of the entry and a type of the entry.
  const gateway = await createGatewayKey(authentik.url);
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const header = { typ: "JWT", alg: "EdDSA", kid: gateway.kid };
  const claims = {
    iss: authentik.url,
    sub: SUBJECT,
    aud: "tukyr",
    scope: "openid profile tukyr",
    iat: NOW,
    exp: NOW + LIFETIME_SECONDS,
    jti: "gateway-1",
  };
  const signingInput = `${encode(header)}.${encode(claims)}`;
  const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(signingInput));
  const token = `${signingInput}.${Buffer.from(signature).toString("base64url")}`;

  // The keys of the issuer hold the key of the gateway, and the algorithms of the configuration hold `EdDSA`.
  const withOwn: IssuerKeys = {
    ...keys,
    own: { kid: gateway.kid, issuer: authentik.url, publicKey: pair.publicKey, mint: gateway.mint },
  };
  const settings = configWith({ OIDC_ALGORITHMS: "RS256,EdDSA" });
  expectFailure(await verify(token, token, [{ entry: entryOf(settings), keys: withOwn }], settings), "access_token_signature");
  // The same token with a type of the entry that is not the type of a connection token.
  const connection = await gateway.mint(
    { subject: SUBJECT, audience: "tukyr", scope: "tukyr", jkt: bound.thumbprint, expiresAt: NOW + LIFETIME_SECONDS },
    clock,
  );
  if (!connection.ok) throw new Error("The connection token of the test was not minted.");
  const pairOfConnection = await authentik.pair(SUBJECT, bound.jwk, "refresh");
  expectFailure(await verify(connection.value, pairOfConnection.idToken, [{ entry: entryOf(settings), keys: withOwn }], settings), "access_token_type");
  expectFailure(await verify(pairOfConnection.accessToken, connection.value, [{ entry: entryOf(settings), keys: withOwn }], settings), "id_token_type");
});

test("no failure message names a value of a token", async () => {
  const pair = await authentik.pair(SUBJECT, bound.jwk, "refresh");
  const jti = claimsOf(pair.accessToken).jti;
  const refused = async (changes: {
    access?: { header?: Record<string, unknown>; claims?: Record<string, unknown> };
    id?: { header?: Record<string, unknown>; claims?: Record<string, unknown> };
  }): Promise<Failure> => {
    const changed = await authentik.pair(SUBJECT, bound.jwk, "refresh", changes);
    const outcome = await verify(changed.accessToken, changed.idToken);
    expect(outcome.ok).toBe(false);
    if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
    return outcome;
  };
  const failures: Failure[] = [
    expectFailure(await verify("not-a-token", pair.idToken), "access_token_malformed"),
    expectFailure(await verify(pair.idToken, pair.idToken), "access_token_type"),
    expectFailure(await verify(pair.accessToken, pair.accessToken), "id_token_type"),
    await refused({ access: { claims: { iss: "https://other.example" } } }),
    await refused({ access: { claims: { aud: "other" } } }),
    await refused({ id: { claims: { cnf: undefined } } }),
    await refused({ id: { claims: { cnf: { jwk: { kty: "OKP", crv: "Ed25519", x: member.thumbprint } } } } }),
    await refused({ access: { claims: { jti: "other-jti" } } }),
    await refused({ id: { claims: { sub: "a2" } } }),
  ];
  expect(failures.map((entry) => entry.reason)).toEqual([
    "access_token_malformed",
    "access_token_type",
    "id_token_type",
    "access_token_issuer",
    "access_token_audience",
    "unbound",
    "binding_key",
    "pairing",
    "subject",
  ]);
  for (const entry of failures) {
    expect(entry.message.startsWith("The ")).toBe(true);
    for (const value of [SUBJECT, "a2", String(jti), "other-jti", authentik.url, pair.accessToken, pair.idToken, bound.thumbprint]) {
      expect(entry.message.includes(value)).toBe(false);
    }
  }
});
