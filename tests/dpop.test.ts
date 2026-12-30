import { afterEach, beforeEach, expect, test } from "bun:test";
import { createProofCheck, verifyProof } from "../src/auth/dpop.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck, verifyToken, type TokenClaims } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REQUEST_URL = `${ORIGIN}/v1/devices`;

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
  /** Signs a proof of possession with the key. The header is the default header with the given changes. */
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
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
    async sign(claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
      const signingInput = `${encode({ typ: "dpop+jwt", alg: "EdDSA", jwk, ...header })}.${encode(claims)}`;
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
let member: MemberKey;
let other: MemberKey;
let token: string;
let tokenClaims: TokenClaims;
let proofs: number;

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

  member = await memberKey();
  other = await memberKey();
  token = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  tokenClaims = expectClaims(await verifyToken(token, config, keys, clock));
  proofs = 0;
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
});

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

/** The claims of a valid proof for the request of the test, with the given changes. */
async function proofClaims(overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  proofs += 1;
  return {
    htm: "POST",
    htu: REQUEST_URL,
    iat: clock.now(),
    jti: `proof-${proofs}`,
    ath: await hash(token),
    ...overrides,
  };
}

/** A request that carries the connection token of the test and a proof in its `DPoP` header. */
function requestWith(proof: string | null, options: { url?: string; method?: string } = {}): Request {
  const headers: Record<string, string> = { authorization: `DPoP ${token}` };
  if (proof !== null) headers.dpop = proof;
  return new Request(options.url ?? REQUEST_URL, { method: options.method ?? "POST", headers });
}

/** The failure of a proof for the request of the test. */
async function refuse(proof: string, used: Set<string>, reason: string, claims: TokenClaims = tokenClaims): Promise<Failure> {
  return expectFailure(await verifyProof(proof, requestWith(proof), claims, clock, used), reason);
}

/** A proof whose signature differs from the signature of the proof. */
function withChangedSignature(proof: string): string {
  const parts = proof.split(".");
  const signature = Buffer.from(parts[2] ?? "", "base64url");
  const last = signature.length - 1;
  signature[last] = (signature[last] ?? 0) ^ 0xff;
  return [parts[0], parts[1], signature.toString("base64url")].join(".");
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

test("SES-19: a proof of another key is refused", async () => {
  const used = new Set<string>();

  // A proof that the key of the `cnf.jkt` claim signed passes.
  const valid = await member.sign(await proofClaims());
  expect(expectClaims(await verifyProof(valid, requestWith(valid), tokenClaims, clock, used)).jti).toBe("proof-1");

  // A proof that another key signed: its header names the other key.
  const otherKey = await other.sign(await proofClaims());
  const refusedOther = await refuse(otherKey, used, "signature");
  expect(refusedOther.message).toBe("The proof of possession is not valid.");

  // A proof whose header names the key of the member, but which the other key signed.
  const forged = await other.sign(await proofClaims(), { jwk: member.jwk });
  await refuse(forged, used, "signature");

  // A proof whose signature was changed, and a proof for a token that is bound to another key.
  const changed = withChangedSignature(await member.sign(await proofClaims()));
  await refuse(changed, used, "signature");
  const unbound = await member.sign(await proofClaims());
  await refuse(unbound, used, "signature", { ...tokenClaims, jkt: other.thumbprint });

  // A header that carries no key, or a key that is not an Ed25519 public key.
  const headers: Record<string, unknown>[] = [
    { jwk: undefined },
    { jwk: null },
    { jwk: {} },
    { jwk: { kty: "EC", crv: "P-256", x: member.jwk.x, y: member.jwk.x } },
    { jwk: { ...member.jwk, crv: "Ed448" } },
    { jwk: { ...member.jwk, x: `${member.jwk.x}AA` } },
    { jwk: { ...member.jwk, x: member.jwk.x.replace(/.$/, "!") } },
    { jwk: { ...member.jwk, x: "" } },
  ];
  for (const header of headers) {
    await refuse(await member.sign(await proofClaims(), header), used, "signature");
  }

  // The type, the algorithm and the form of the proof.
  const types: Record<string, unknown>[] = [{ typ: "JWT" }, { typ: undefined }, { typ: "at+jwt" }];
  for (const header of types) {
    await refuse(await member.sign(await proofClaims(), header), used, "type");
  }
  const algorithms: Record<string, unknown>[] = [{ alg: "none" }, { alg: "ES256" }, { alg: undefined }];
  for (const header of algorithms) {
    await refuse(await member.sign(await proofClaims(), header), used, "algorithm");
  }
  const signed = await member.sign(await proofClaims());
  const [header, payload, signature] = signed.split(".");
  const malformed = [
    "",
    "not-a-proof",
    `${header}.${payload}`,
    `${header}.${payload}.${signature}.${signature}`,
    `${header}.${payload}.`,
    `${header}.${payload}.${signature}=`,
    `${encode("not json")}.${payload}.${signature}`,
  ];
  for (const proof of malformed) {
    await refuse(proof, used, "malformed");
  }

  // No refused proof added its `jti` to the list of used values.
  expect([...used]).toEqual([`${NOW}:proof-1`]);

  // A key that carries other members has the thumbprint of its required members.
  const extended = await member.sign(await proofClaims(), {
    jwk: { ...member.jwk, use: "sig", alg: "EdDSA", key_ops: ["verify"], ext: false },
  });
  expectClaims(await verifyProof(extended, requestWith(extended), tokenClaims, clock, used));
  expect(used.size).toBe(2);
});

test("SES-20: a proof for another method or target is refused", async () => {
  const used = new Set<string>();

  // A proof whose claims match the request passes and gives its claims.
  const valid = await member.sign(await proofClaims());
  expect(expectClaims(await verifyProof(valid, requestWith(valid), tokenClaims, clock, used))).toEqual({
    htm: "POST",
    htu: REQUEST_URL,
    iat: NOW,
    jti: "proof-1",
    ath: await hash(token),
  });

  // A proof with `htm` `GET` for a `POST` request.
  const otherMethod = await member.sign(await proofClaims({ htm: "GET" }));
  const refused = await refuse(otherMethod, used, "claims");
  expect(refused.message).toBe("The proof of possession does not match the request.");

  // The method of the request is the method of the proof.
  const get = await member.sign(await proofClaims({ htm: "GET" }));
  const getRequest = requestWith(get, { method: "GET" });
  expect(expectClaims(await verifyProof(get, getRequest, tokenClaims, clock, used)).htm).toBe("GET");

  // A wrong `htu`: another path, another origin, a URL with a query and a relative URL.
  const targets = [`${ORIGIN}/v1/other`, "https://other.test/v1/devices", `${REQUEST_URL}?page=2`, "/v1/devices", ""];
  for (const htu of targets) {
    await refuse(await member.sign(await proofClaims({ htu })), used, "claims");
  }

  // The `htu` of a request that carries a query is the URL of the request without its query.
  const withQuery = await member.sign(await proofClaims());
  const query = requestWith(withQuery, { url: `${REQUEST_URL}?page=2#top` });
  expect(expectClaims(await verifyProof(withQuery, query, tokenClaims, clock, used)).htu).toBe(REQUEST_URL);

  // An `iat` of 61 seconds, an `iat` in the future, and an `iat` that is not a whole number of seconds.
  for (const iat of [NOW - 61, NOW + 1, NOW - 3600, "1700000000", NOW + 0.5, null]) {
    await refuse(await member.sign(await proofClaims({ iat })), used, "claims");
  }
  // A proof of 60 seconds is valid.
  const edge = await member.sign(await proofClaims({ iat: NOW - 60 }));
  expect(expectClaims(await verifyProof(edge, requestWith(edge), tokenClaims, clock, used)).iat).toBe(NOW - 60);

  // A wrong `ath`: the hash of another token, the hash of the token with its scheme, and the token itself.
  const otherToken = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  for (const ath of [await hash(otherToken), await hash(`DPoP ${token}`), token, ""]) {
    await refuse(await member.sign(await proofClaims({ ath })), used, "claims");
  }

  // A claim that is absent, and a `jti` that is empty.
  for (const claim of ["htm", "htu", "iat", "jti", "ath"]) {
    await refuse(await member.sign(await proofClaims({ [claim]: undefined })), used, "claims");
  }
  await refuse(await member.sign(await proofClaims({ jti: "" })), used, "claims");

  // A payload that is not a JSON object is read only after the signature is checked:
  // a changed payload fails the signature first.
  const parts = valid.split(".");
  for (const payloadPart of [encode("not json"), encode([1, 2]), ""]) {
    await refuse([parts[0], payloadPart, parts[2]].join("."), used, "signature");
  }

  // A request whose `Authorization` header carries no token has no `ath` to match.
  const withoutToken = new Request(REQUEST_URL, { method: "POST", headers: { dpop: valid } });
  expectFailure(await verifyProof(valid, withoutToken, tokenClaims, clock, used), "claims");
});

test("SES-21: a repeated proof is refused", async () => {
  const check = createProofCheck(createTokenCheck(config, keys, clock), clock);

  const first = await member.sign(await proofClaims());
  expect((await check(requestWith(first))).ok).toBe(true);

  // The same proof, and a new proof with the same `jti`, 30 seconds later.
  clock.advance(30);
  const refused = expectFailure(await check(requestWith(first)), "replay");
  expect(refused.message).toBe("The proof of possession was used before.");
  const repeated = await member.sign(await proofClaims({ jti: "proof-1" }));
  expectFailure(await check(requestWith(repeated)), "replay");

  // Another `jti` passes.
  const second = await member.sign(await proofClaims());
  expect((await check(requestWith(second))).ok).toBe(true);

  // The `jti` is used until 60 seconds after its use: at 60 seconds it is a replay, at 61 seconds it is free.
  clock.advance(30);
  const atLimit = await member.sign(await proofClaims({ jti: "proof-1" }));
  expectFailure(await check(requestWith(atLimit)), "replay");
  clock.advance(1);
  const after = await member.sign(await proofClaims({ jti: "proof-1" }));
  expect((await check(requestWith(after))).ok).toBe(true);

  // The list of used `jti` values holds no entry that is older than 60 seconds.
  const used = new Set<string>();
  const one = await member.sign(await proofClaims({ jti: "one" }));
  expectClaims(await verifyProof(one, requestWith(one), tokenClaims, clock, used));
  clock.advance(59);
  const two = await member.sign(await proofClaims({ jti: "two" }));
  expectClaims(await verifyProof(two, requestWith(two), tokenClaims, clock, used));
  expect([...used]).toEqual([`${NOW + 61}:one`, `${NOW + 120}:two`]);
  clock.advance(2);
  const three = await member.sign(await proofClaims({ jti: "three" }));
  expectClaims(await verifyProof(three, requestWith(three), tokenClaims, clock, used));
  expect([...used]).toEqual([`${NOW + 120}:two`, `${NOW + 122}:three`]);

  // A proof that fails a check does not use its `jti`.
  const invalid = await member.sign(await proofClaims({ htm: "GET", jti: "four" }));
  await refuse(invalid, used, "claims");
  const again = await member.sign(await proofClaims({ jti: "four" }));
  expectClaims(await verifyProof(again, requestWith(again), tokenClaims, clock, used));

  // Two checks of the same proof at the same moment: one passes, the other is a replay.
  const same = await member.sign(await proofClaims());
  const results = await Promise.all([
    verifyProof(same, requestWith(same), tokenClaims, clock, used),
    verifyProof(same, requestWith(same), tokenClaims, clock, used),
  ]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  for (const result of results.filter((entry) => !entry.ok)) {
    expectFailure(result, "replay");
  }
});

test("SES-22: a request without a proof is refused", async () => {
  const check = createProofCheck(createTokenCheck(config, keys, clock), clock);

  // A request with a valid connection token and without a `DPoP` header.
  const refused = expectFailure(await check(requestWith(null)), "missing");
  expect(refused.message).toBe("The request has no proof of possession.");

  // An empty header is no proof.
  const empty = new Request(REQUEST_URL, { method: "POST", headers: { authorization: `DPoP ${token}`, DPoP: "" } });
  expectFailure(await check(empty), "missing");

  // The check of the token is not run for a request without a proof.
  const unread = createProofCheck(async () => {
    throw new Error("The connection token is checked.");
  }, clock);
  expectFailure(await unread(requestWith(null)), "missing");

  // A request with a valid token and a valid proof passes, whatever the case of the header name
  // and whatever the scheme of the `Authorization` header.
  const valid = await member.sign(await proofClaims());
  const accepted = await check(requestWith(valid));
  expect(accepted.ok).toBe(true);
  if (accepted.kind !== "success") throw new Error("The result is not a success.");
  expect(accepted.value).toBeUndefined();
  const lower = await member.sign(await proofClaims());
  const lowerRequest = new Request(REQUEST_URL, { method: "POST", headers: { authorization: `Bearer ${token}`, dpop: lower } });
  expect((await check(lowerRequest)).ok).toBe(true);
  const bare = await member.sign(await proofClaims());
  const bareRequest = new Request(REQUEST_URL, { method: "POST", headers: { authorization: token, DPoP: bare } });
  expect((await check(bareRequest)).ok).toBe(true);

  // A request with a proof and without a valid connection token gives the failure of the token check.
  const withoutToken = new Request(REQUEST_URL, { method: "POST", headers: { dpop: valid } });
  const tokenFailure = expectFailure(await check(withoutToken), "missing");
  expect(tokenFailure.message).toBe("The request has no connection token.");
  const otherScheme = new Request(REQUEST_URL, { method: "POST", headers: { authorization: "Basic dXNlcg", dpop: valid } });
  expectFailure(await check(otherScheme), "missing");
  const noIssuer = createTestEnv({ OIDC_ISSUER: undefined });
  try {
    const loaded = loadConfig(noIssuer.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    const unconfigured = createProofCheck(createTokenCheck(loaded.value, keys, clock), clock);
    expectFailure(await unconfigured(requestWith(valid)), "no_issuer");
  } finally {
    noIssuer.cleanup();
  }

  // A proof of another key, and a proof that was used before, are refused by the check.
  const otherKey = await other.sign(await proofClaims());
  expectFailure(await check(requestWith(otherKey)), "signature");
  expectFailure(await check(requestWith(valid)), "replay");
});
