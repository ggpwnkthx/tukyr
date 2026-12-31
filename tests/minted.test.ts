import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createGatewayKey, type GatewayKey, type MintedClaims } from "../src/auth/minted.ts";
import { createTokenCheck, verifyToken } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const GATEWAY_ISSUER = "https://gateway.test";
const REQUEST_URL = "https://gateway.test/v1/devices";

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

/** The signature key of a member: an Ed25519 key pair that the test generates. */
interface MemberKey {
  /** The public key, as the header of a proof carries it. */
  jwk: { kty: "OKP"; crv: "Ed25519"; x: string };
  /** The thumbprint of the public key, which the `cnf` claim of a connection token names. */
  thumbprint: string;
  /** Signs a proof of possession with the key. */
  sign(claims: Record<string, unknown>): Promise<string>;
}

async function memberKey(): Promise<MemberKey> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof exported.x !== "string") throw new Error("The public key of the test has no member `x`.");
  const jwk = { kty: "OKP", crv: "Ed25519", x: exported.x } as const;
  // The thumbprint of RFC 7638: the required members in lexicographic order, without whitespace.
  const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${jwk.x}"}`;
  const thumbprint = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));

  return {
    jwk,
    thumbprint,
    async sign(claims: Record<string, unknown>): Promise<string> {
      const signingInput = `${encode({ typ: "dpop+jwt", alg: "EdDSA", jwk })}.${encode(claims)}`;
      const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(signingInput));
      return `${signingInput}.${base64url(signature)}`;
    },
  };
}

/**
 * A key pair that a test puts in the place of the key of the gateway.
 *
 * The private key of a gateway key cannot leave its module, and `mint` signs
 * no other claims than the claims of a connection token. A test that needs a
 * token of the gateway key with other claims signs it with this key and gives
 * the key to the check as the member `own` of the issuer keys.
 */
interface StandInKey {
  kid: string;
  publicKey: CryptoKey;
  sign(header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string>;
}

async function standInKey(): Promise<StandInKey> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  return {
    kid: "stand-in-key",
    publicKey: pair.publicKey,
    async sign(header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
      const signingInput = `${encode(header)}.${encode(payload)}`;
      const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(signingInput));
      return `${signingInput}.${base64url(signature)}`;
    },
  };
}

let clock: ManualClock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let gateway: GatewayKey;
let own: IssuerKeys;
let member: MemberKey;

beforeEach(async () => {
  clock = manualClock();
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);

  gateway = await createGatewayKey(GATEWAY_ISSUER);
  own = { ...keys, own: gateway };
  member = await memberKey();
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
});

/** The claims of a valid connection token of the gateway for account `a1`. */
function validClaims(overrides: Partial<MintedClaims> = {}): MintedClaims {
  return { subject: "a1", audience: "tukyr", scope: "tukyr", jkt: member.thumbprint, expiresAt: NOW + 600, ...overrides };
}

/** The claims of a valid token of the test issuer for account `a1`. */
function issuerClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint }, ...overrides };
}

/** The payload of a connection token that the key of the gateway signed, with the given claims. */
function gatewayPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: GATEWAY_ISSUER,
    aud: "tukyr",
    sub: "a1",
    scope: "tukyr",
    iat: NOW,
    nbf: NOW,
    exp: NOW + 600,
    jti: "stand-in-token",
    cnf: { jkt: member.thumbprint },
    ...overrides,
  };
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectClaims<T>(outcome: Outcome<T>): T {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function base64url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of the SHA-256 hash of a connection token: the `ath` claim of a proof. */
async function hash(value: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** The JSON object of a part of a token. */
function partOf(token: string, index: number): Record<string, unknown> {
  const part = token.split(".")[index];
  if (part === undefined) throw new Error("The token has no such part.");
  const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!isRecord(value)) throw new Error("The part is not an object.");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A token whose header is the header of the token with the given changes. */
function withHeader(token: string, changes: Record<string, unknown>): string {
  const parts = token.split(".");
  return [encode({ ...partOf(token, 0), ...changes }), ...parts.slice(1)].join(".");
}

/** A token whose payload is the payload of the token with the given changes. */
function withPayload(token: string, changes: Record<string, unknown>): string {
  const parts = token.split(".");
  return [parts[0], encode({ ...partOf(token, 1), ...changes }), parts[2]].join(".");
}

test("the gateway mints a connection token that the check of connection tokens accepts", async () => {
  const token = expectClaims(await gateway.mint(validClaims(), clock));

  // The header and the claims of the token are the ones of a connection token of the gateway.
  expect(partOf(token, 0)).toEqual({ typ: "at+jwt", alg: "EdDSA", kid: gateway.kid });
  const payload = partOf(token, 1);
  expect(payload).toEqual({
    iss: GATEWAY_ISSUER,
    aud: "tukyr",
    sub: "a1",
    scope: "tukyr",
    iat: NOW,
    nbf: NOW,
    exp: NOW + 600,
    jti: payload.jti,
    cnf: { jkt: member.thumbprint },
  });
  expect(typeof payload.jti).toBe("string");
  expect(String(payload.jti).length).toBeGreaterThan(0);

  // The check accepts the token, although `OIDC_ALGORITHMS` of the configuration does not permit `EdDSA`.
  expect(config.oidcAlgorithms).toEqual(["ES256"]);
  expect(expectClaims(await verifyToken(token, config, own, clock))).toEqual({
    subject: "a1",
    audience: "tukyr",
    scopes: ["tukyr"],
    expiresAt: NOW + 600,
    notBefore: NOW,
    jkt: member.thumbprint,
  });

  // The check of a request reads the token of the `Authorization` header.
  const check = createTokenCheck(config, own, clock);
  const request = new Request(REQUEST_URL, { headers: { authorization: `DPoP ${token}` } });
  expect(expectClaims(await check(request)).subject).toBe("a1");

  // Every token has its own identifier, and a token of a scope of several words keeps its words.
  const other = expectClaims(await gateway.mint(validClaims({ scope: "openid tukyr" }), clock));
  expect(partOf(other, 1).jti).not.toBe(payload.jti);
  expect(expectClaims(await verifyToken(other, config, own, clock)).scopes).toEqual(["openid", "tukyr"]);

  // The token is valid until its last second.
  clock.advance(599);
  expectClaims(await verifyToken(token, config, own, clock));
  clock.advance(1);
  expectFailure(await verifyToken(token, config, own, clock), "expired");
});

test("every creation of a key of the gateway gives a new key", async () => {
  const second = await createGatewayKey(GATEWAY_ISSUER);
  expect(second.kid).not.toBe(gateway.kid);
  expect(second.issuer).toBe(GATEWAY_ISSUER);
  for (const key of [gateway, second]) {
    expect(key.kid).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    // The public key is an Ed25519 public key, and it holds no private member.
    const jwk = await crypto.subtle.exportKey("jwk", key.publicKey);
    expect(jwk.kty).toBe("OKP");
    expect(jwk.crv).toBe("Ed25519");
    expect(jwk).not.toHaveProperty("d");
  }

  // The client of the keys of an issuer has no key of the gateway of its own.
  expect(keys.own).toBeUndefined();
});

test("the private key of the gateway is not extractable (GTW-67)", async () => {
  // The key pair that `createGatewayKey` generates is the only place where its private key can be read, because the module gives no accessor to it.
  const generateKey = spyOn(crypto.subtle, "generateKey");
  try {
    const created = await createGatewayKey(GATEWAY_ISSUER);

    // The key pair is generated for signing and verifying, and its private key cannot be exported.
    expect(generateKey).toHaveBeenCalledTimes(1);
    expect(generateKey).toHaveBeenCalledWith("Ed25519", false, ["sign", "verify"]);
    const result = generateKey.mock.results[0];
    if (result === undefined || result.type !== "return") throw new Error("The key of the gateway was not generated.");
    const pair = await result.value;
    if (!("privateKey" in pair)) throw new Error("The key of the gateway is not a key pair.");
    expect(pair.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("jwk", pair.privateKey)).rejects.toThrow();

    // The key of the gateway gives the public key of the pair and no other key.
    const keys = Object.values(created).filter((value): value is CryptoKey => value instanceof CryptoKey);
    expect(keys.map((key) => key.type)).toEqual(["public"]);
    expect(keys[0]).toBe(pair.publicKey);
  } finally {
    generateKey.mockRestore();
  }
});

test("minting refuses an empty claim and an expiry that is not later than now", async () => {
  for (const claim of ["subject", "audience", "scope", "jkt"] as const) {
    const failure = expectFailure(await gateway.mint(validClaims({ [claim]: "" }), clock), claim);
    expect(failure.message).not.toContain(member.thumbprint);
  }

  expectFailure(await gateway.mint(validClaims({ expiresAt: NOW }), clock), "expiry");
  expectFailure(await gateway.mint(validClaims({ expiresAt: NOW - 1 }), clock), "expiry");
  expectClaims(await gateway.mint(validClaims({ expiresAt: NOW + 1 }), clock));

  // A claim that is not a string is refused like an empty claim.
  const missing = { ...validClaims(), subject: undefined } as unknown as MintedClaims;
  expectFailure(await gateway.mint(missing, clock), "subject");
});

test("a token of a second key of the gateway is refused, as after a restart", async () => {
  const token = expectClaims(await gateway.mint(validClaims(), clock));
  const second = await createGatewayKey(GATEWAY_ISSUER);

  // The key of the second creation has another identifier, so the token goes the way of the keys of
  // the issuer, which did not sign it. `OIDC_ALGORITHMS` does not permit `EdDSA`, so the check of the
  // algorithm refuses the token; with `EdDSA` permitted, the signature of the unknown key is refused.
  expectFailure(await verifyToken(token, config, { ...keys, own: second }, clock), "algorithm");
  const permitted: Config = { ...config, oidcAlgorithms: ["ES256", "EdDSA"] };
  expectFailure(await verifyToken(token, permitted, { ...keys, own: second }, clock), "signature");

  // A token of the issuer is still read with the keys of the issuer, whatever key the gateway has.
  const fromIssuer = await issuer.token(issuerClaims());
  expect(expectClaims(await verifyToken(fromIssuer, config, own, clock)).subject).toBe("a1");
  expect(expectClaims(await verifyToken(fromIssuer, config, { ...keys, own: second }, clock)).subject).toBe("a1");
});

test("a token with changed claims is refused", async () => {
  const token = expectClaims(await gateway.mint(validClaims(), clock));

  // The payload is read only after the signature is checked.
  expectFailure(await verifyToken(withPayload(token, { sub: "a2" }), config, own, clock), "signature");
  expectFailure(await verifyToken(withPayload(token, { scope: "other tukyr" }), config, own, clock), "signature");
  expectFailure(await verifyToken(withPayload(token, { exp: NOW + 900 }), config, own, clock), "signature");
  // A token that names another key is read with the keys of the issuer, where `EdDSA` is not permitted.
  expectFailure(await verifyToken(withHeader(token, { kid: "other-key" }), config, own, clock), "algorithm");
});

test("an expired token of the gateway is refused", async () => {
  const token = expectClaims(await gateway.mint(validClaims({ expiresAt: NOW + 1 }), clock));
  expectClaims(await verifyToken(token, config, own, clock));
  clock.advance(1);
  expectFailure(await verifyToken(token, config, own, clock), "expired");
});

test("a token of the gateway with a wrong audience or a wrong scope is refused", async () => {
  const audience = expectFailure(await verifyToken(expectClaims(await gateway.mint(validClaims({ audience: "other" }), clock)), config, own, clock), "audience");
  expect(audience.message).toBe("The audience of the connection token is not the configured audience.");

  const scope = expectFailure(await verifyToken(expectClaims(await gateway.mint(validClaims({ scope: "other" }), clock)), config, own, clock), "scope");
  expect(scope.message).toBe("The scope of the connection token does not contain the configured scope.");
});

test("a token of the gateway with a long lifetime is refused", async () => {
  const long = expectClaims(await gateway.mint(validClaims({ expiresAt: NOW + 3601 }), clock));
  expectFailure(await verifyToken(long, config, own, clock), "lifetime");

  const atLimit = expectClaims(await gateway.mint(validClaims({ expiresAt: NOW + 3600 }), clock));
  expect(expectClaims(await verifyToken(atLimit, config, own, clock)).expiresAt).toBe(NOW + 3600);
});

test("a token of the issuer that claims the issuer of the gateway is refused", async () => {
  const token = await issuer.token(issuerClaims({ iss: GATEWAY_ISSUER }));
  expectFailure(await verifyToken(token, config, own, clock), "issuer");

  // The key of the gateway is not used for a token of the identifier of the issuer.
  const other = await issuer.token(issuerClaims({ sub: "a2" }));
  expect(expectClaims(await verifyToken(other, config, own, clock)).subject).toBe("a2");
});

test("a token of the gateway that claims the issuer of the token issuer is refused", async () => {
  const standIn = await standInKey();
  const asGateway: IssuerKeys = { ...keys, own: { ...gateway, kid: standIn.kid, publicKey: standIn.publicKey } };
  const header = { typ: "at+jwt", alg: "EdDSA", kid: standIn.kid };

  const refused = expectFailure(
    await verifyToken(await standIn.sign(header, gatewayPayload({ iss: issuer.url })), config, asGateway, clock),
    "issuer",
  );
  expect(refused.message).toBe("The issuer of the connection token is not the configured issuer.");

  // The same token with the issuer of the gateway is accepted.
  expectClaims(await verifyToken(await standIn.sign(header, gatewayPayload()), config, asGateway, clock));
});

test("a token of another algorithm or another type is refused", async () => {
  const token = expectClaims(await gateway.mint(validClaims(), clock));

  // A changed algorithm of the header is refused before the signature is read.
  for (const alg of ["none", "HS256", "RS256", "ES256", "ES384"]) {
    expectFailure(await verifyToken(withHeader(token, { alg }), config, own, clock), "algorithm");
  }

  // A token of the issuer that names the key of the gateway is refused, whatever `OIDC_ALGORITHMS` permits.
  const fromIssuer = await issuer.token(issuerClaims());
  expectFailure(await verifyToken(withHeader(fromIssuer, { kid: gateway.kid }), config, own, clock), "algorithm");
  const permitted: Config = { ...config, oidcAlgorithms: ["ES256", "EdDSA"] };
  expectFailure(await verifyToken(withHeader(fromIssuer, { kid: gateway.kid }), permitted, own, clock), "algorithm");

  // A token that a symmetric key signs with the public key of the gateway as its secret.
  const publicJwk = await crypto.subtle.exportKey("jwk", gateway.publicKey);
  const secret = await crypto.subtle.importKey("raw", new TextEncoder().encode(JSON.stringify(publicJwk)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = `${encode({ typ: "at+jwt", alg: "HS256", kid: gateway.kid })}.${encode(gatewayPayload())}`;
  const signature = base64url(await crypto.subtle.sign("HMAC", secret, new TextEncoder().encode(input)));
  expectFailure(await verifyToken(`${input}.${signature}`, config, own, clock), "algorithm");

  // A token of another type that names the key of the gateway is no connection token.
  const standIn = await standInKey();
  const asGateway: IssuerKeys = { ...keys, own: { ...gateway, kid: standIn.kid, publicKey: standIn.publicKey } };
  for (const typ of ["JWT", "dpop+id_token", "dpop+jwt", undefined]) {
    const header = { typ, alg: "EdDSA", kid: standIn.kid };
    expectFailure(await verifyToken(await standIn.sign(header, gatewayPayload()), config, asGateway, clock), "type");
  }

  // An Ed25519 signature is refused for a header that names another algorithm.
  const wrongName = { typ: "at+jwt", alg: "ES256", kid: standIn.kid };
  expectFailure(await verifyToken(await standIn.sign(wrongName, gatewayPayload()), config, asGateway, clock), "algorithm");
});

test("a token of the gateway without a cnf claim is refused", async () => {
  const standIn = await standInKey();
  const asGateway: IssuerKeys = { ...keys, own: { ...gateway, kid: standIn.kid, publicKey: standIn.publicKey } };
  const header = { typ: "at+jwt", alg: "EdDSA", kid: standIn.kid };

  for (const cnf of [undefined, {}, { jkt: "" }, { jkt: 7 }, "jkt", null]) {
    expectFailure(await verifyToken(await standIn.sign(header, gatewayPayload({ cnf })), config, asGateway, clock), "unbound");
  }
});

test("without a token issuer a token of the gateway is refused", async () => {
  const without = createTestEnv({ OIDC_ISSUER: undefined });
  try {
    const loaded = loadConfig(without.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    const token = expectClaims(await gateway.mint(validClaims(), clock));
    expectFailure(await verifyToken(token, loaded.value, own, clock), "no_issuer");
  } finally {
    without.cleanup();
  }
});

test("a token of the gateway is bound to the key of the member", async () => {
  const token = expectClaims(await gateway.mint(validClaims(), clock));
  const check = createBoundTokenCheck(createTokenCheck(config, own, clock), clock);
  const request = (proof: string): Request =>
    new Request(REQUEST_URL, { headers: { authorization: `DPoP ${token}`, dpop: proof } });
  const claims = async (jti: string): Promise<Record<string, unknown>> => ({
    htm: "GET",
    htu: REQUEST_URL,
    iat: NOW,
    jti,
    ath: await hash(token),
  });

  // A proof of another key does not match the `jkt` of the token.
  const other = await memberKey();
  expectFailure(await check(request(await other.sign(await claims("proof-other")))), "signature");
  expectFailure(await check(new Request(REQUEST_URL, { headers: { authorization: `DPoP ${token}` } })), "missing");

  expect(expectClaims(await check(request(await member.sign(await claims("proof-1"))))).subject).toBe("a1");
});
