import { beforeEach, expect, test } from "bun:test";
import { readSignedToken, type SignedTokenRules } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { failure, success, type Failure, type Outcome } from "../src/result.ts";

const NOW = 1_700_000_000;
const ISSUER = "https://issuer.test";
const KEY_ID = "test-key-1";
const LIFETIME_SECONDS = 3600;

/** A key pair of a token issuer that a test signs tokens with. */
interface Signer {
  /** The public key, which the function `keysOf` gives for the identifier `KEY_ID`. */
  key: CryptoKey;
  /** Signs a token with the given header and payload. */
  sign(header: Record<string, unknown>, payload: unknown): Promise<string>;
}

async function signer(): Promise<Signer> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  return {
    key: pair.publicKey,
    async sign(header: Record<string, unknown>, payload: unknown): Promise<string> {
      const signingInput = `${encode(header)}.${encode(payload)}`;
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(signingInput));
      return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
    },
  };
}

let clock: Clock;
let issuer: Signer;
let keysOf: (kid: string) => Promise<Outcome<CryptoKey[]>>;

beforeEach(async () => {
  clock = { now: (): number => NOW };
  issuer = await signer();
  keysOf = async (kid: string): Promise<Outcome<CryptoKey[]>> => (kid === KEY_ID ? success([issuer.key]) : success([]));
});

/** The rules of a token of the issuer, with the given changes. */
function rules(overrides: Partial<SignedTokenRules> = {}): SignedTokenRules {
  return {
    types: ["JWT"],
    algorithms: ["ES256"],
    issuer: ISSUER,
    audience: "tukyr",
    scope: null,
    maxLifetimeSeconds: LIFETIME_SECONDS,
    ...overrides,
  };
}

/** The header of a token of the issuer, with the given changes. */
function header(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { typ: "JWT", alg: "ES256", kid: KEY_ID, ...overrides };
}

/** The payload of a valid token of the issuer, with the given changes. A change of `undefined` removes a claim. */
function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { iss: ISSUER, sub: "a1", aud: "tukyr", scope: "tukyr", iat: NOW, nbf: NOW, exp: NOW + LIFETIME_SECONDS, ...overrides };
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectValue<T>(outcome: Outcome<T>): T {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

test("readSignedToken reads a token of the issuer with the rules of the exchange", async () => {
  // An access token of the issuer: another type than a connection token, and no `cnf` claim.
  const token = await issuer.sign(header(), payload({ jti: "token-1", uid: "u1" }));
  const read = expectValue(await readSignedToken(token, rules(), keysOf, clock));
  expect(read.header).toEqual({ typ: "JWT", alg: "ES256", kid: KEY_ID });
  expect(read.payload.jti).toBe("token-1");
  expect(read.payload.uid).toBe("u1");
  expect(read.subject).toBe("a1");
  expect(read.audiences).toEqual(["tukyr"]);
  expect(read.scopes).toEqual(["tukyr"]);
  expect(read.issuedAt).toBe(NOW);
  expect(read.expiresAt).toBe(NOW + LIFETIME_SECONDS);
  expect(read.notBefore).toBe(NOW);

  // The scopes of a token of another `scope` claim, and the audiences of a list.
  const scoped = await issuer.sign(header(), payload({ aud: ["other", "tukyr"], scope: "openid profile" }));
  const withScopes = expectValue(await readSignedToken(scoped, rules(), keysOf, clock));
  expect(withScopes.scopes).toEqual(["openid", "profile"]);
  expect(withScopes.audiences).toEqual(["other", "tukyr"]);

  // A token without `nbf` is valid from its `iat`.
  const noNotBefore = await issuer.sign(header(), payload({ nbf: undefined }));
  expect(expectValue(await readSignedToken(noNotBefore, rules(), keysOf, clock)).notBefore).toBe(NOW);

  // The key is asked for by the identifier of the header of the token.
  const asked: string[] = [];
  const asking = async (kid: string): Promise<Outcome<CryptoKey[]>> => {
    asked.push(kid);
    return keysOf(kid);
  };
  expectValue(await readSignedToken(token, rules(), asking, clock));
  expect(asked).toEqual([KEY_ID]);
});

test("readSignedToken refuses a token that does not match its rules", async () => {
  // The type and the algorithm.
  expectFailure(await readSignedToken(await issuer.sign(header({ typ: "at+jwt" }), payload()), rules(), keysOf, clock), "type");
  expectFailure(await readSignedToken(await issuer.sign(header({ typ: undefined }), payload()), rules(), keysOf, clock), "type");
  expectFailure(await readSignedToken(await issuer.sign(header(), payload()), rules({ types: [] }), keysOf, clock), "type");
  expectFailure(await readSignedToken(await issuer.sign(header(), payload()), rules({ types: ["at+jwt", "dpop+id_token"] }), keysOf, clock), "type");
  expectFailure(await readSignedToken(await issuer.sign(header(), payload()), rules({ algorithms: ["EdDSA"] }), keysOf, clock), "algorithm");
  expectFailure(await readSignedToken(await issuer.sign(header({ alg: "none" }), payload()), rules(), keysOf, clock), "algorithm");

  // The scope: a rule of `null` skips the check of the scope alone.
  for (const scope of [undefined, "", 7, ["other"]]) {
    const token = await issuer.sign(header(), payload({ scope }));
    const read = expectValue(await readSignedToken(token, rules(), keysOf, clock));
    expect(read.scopes).toEqual(Array.isArray(scope) ? ["other"] : []);
  }
  const withoutScope = await issuer.sign(header(), payload({ scope: undefined }));
  expectFailure(await readSignedToken(withoutScope, rules({ scope: "tukyr" }), keysOf, clock), "scope");
  expectFailure(await readSignedToken(await issuer.sign(header(), payload()), rules({ scope: "other" }), keysOf, clock), "scope");

  // The issuer, the audience, the lifetime and the time of the clock.
  const token = await issuer.sign(header(), payload());
  expectFailure(await readSignedToken(token, rules({ issuer: "https://other.example" }), keysOf, clock), "issuer");
  expectFailure(await readSignedToken(token, rules({ audience: "other" }), keysOf, clock), "audience");
  expectFailure(await readSignedToken(token, rules({ maxLifetimeSeconds: LIFETIME_SECONDS - 1 }), keysOf, clock), "lifetime");
  expectFailure(await readSignedToken(token, rules(), keysOf, { now: (): number => NOW - 1 }), "not_yet_valid");
  expectFailure(await readSignedToken(token, rules(), keysOf, { now: (): number => NOW + LIFETIME_SECONDS }), "expired");

  // The form of the token and of its payload.
  const parts = token.split(".");
  expectFailure(await readSignedToken(`${parts[0]}.${parts[1]}`, rules(), keysOf, clock), "malformed");
  expectFailure(await readSignedToken(await issuer.sign(header({ crit: ["exp"] }), payload()), rules(), keysOf, clock), "malformed");
  expectFailure(await readSignedToken(await issuer.sign(header(), "not json"), rules(), keysOf, clock), "malformed");
  expectFailure(await readSignedToken(await issuer.sign(header(), [1, 2]), rules(), keysOf, clock), "malformed");
  expectFailure(await readSignedToken(await issuer.sign(header(), payload({ sub: undefined })), rules(), keysOf, clock), "malformed");
  expectFailure(await readSignedToken(await issuer.sign(header(), payload({ iat: NOW + 0.5 })), rules(), keysOf, clock), "malformed");

  // A token whose signature was changed, and a token of a key that the keys do not have.
  const changed = `${parts[0]}.${parts[1]}.${encode("other")}`;
  expectFailure(await readSignedToken(changed, rules(), keysOf, clock), "signature");
  expectFailure(await readSignedToken(token, rules(), async () => success([]), clock), "signature");

  // The failure of the keys is the result of the read.
  const unreadable = failure("unreadable", "The metadata of the token issuer cannot be read.");
  expect(await readSignedToken(token, rules(), async () => unreadable, clock)).toBe(unreadable);
});

test("readSignedToken checks the claims in the order of the check of connection tokens", async () => {
  // The type comes before the algorithm, and the algorithm before the signature.
  const wrongClaims = payload({ iss: "https://other.example", aud: "other", scope: "other", exp: NOW + 2 * LIFETIME_SECONDS });
  const otherType = await issuer.sign(header({ typ: "at+jwt", alg: "none", kid: undefined }), wrongClaims);
  expectFailure(await readSignedToken(otherType, rules(), keysOf, clock), "type");
  const otherAlgorithm = await issuer.sign(header({ alg: "none", kid: undefined }), wrongClaims);
  expectFailure(await readSignedToken(otherAlgorithm, rules(), keysOf, clock), "algorithm");

  // The signature comes before every claim of the payload.
  const valid = await issuer.sign(header(), payload());
  const parts = valid.split(".");
  const changed = `${parts[0]}.${encode(wrongClaims)}.${parts[2]}`;
  expectFailure(await readSignedToken(changed, rules(), keysOf, clock), "signature");

  // Then the issuer, the audience, the scope, the lifetime and the time of the clock.
  const wrongIssuer = await issuer.sign(header(), wrongClaims);
  expectFailure(await readSignedToken(wrongIssuer, rules(), keysOf, clock), "issuer");
  const wrongAudience = await issuer.sign(header(), payload({ aud: "other", scope: "other", exp: NOW + 2 * LIFETIME_SECONDS }));
  expectFailure(await readSignedToken(wrongAudience, rules(), keysOf, clock), "audience");
  const wrongScope = await issuer.sign(header(), payload({ scope: "other", exp: NOW + 2 * LIFETIME_SECONDS }));
  expectFailure(await readSignedToken(wrongScope, rules({ scope: "tukyr" }), keysOf, clock), "scope");
  const long = await issuer.sign(header(), payload({ exp: NOW + 2 * LIFETIME_SECONDS }));
  expectFailure(await readSignedToken(long, rules(), keysOf, clock), "lifetime");
});
