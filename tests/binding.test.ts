import { createHash } from "node:crypto";
import { beforeEach, expect, test } from "bun:test";
import { isJwkThumbprint, jwkThumbprint, verifyBindingProof } from "../src/auth/binding.ts";
import { verifyProof } from "../src/auth/dpop.ts";
import type { Clock } from "../src/clock.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { createBoundKey, type BindingTarget, type BoundKey } from "./fixtures/authentik.ts";
import { createMemberKey, hashToken, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REQUEST_URL = `${ORIGIN}/v1/token`;
const ACCESS_TOKEN = "access-token-1";

/** The public members of the RSA key of the example of RFC 7638 section 3.1. */
const RFC_7638_KEY = {
  kty: "RSA",
  n: "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw",
  e: "AQAB",
};

/** The thumbprint of the key of the example of RFC 7638 section 3.1. */
const RFC_7638_THUMBPRINT = "NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs";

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
let member: MemberKey;
let key: BoundKey;
let other: BoundKey;
let used: Set<string>;

beforeEach(async () => {
  clock = manualClock();
  member = await createMemberKey();
  key = await createBoundKey();
  other = await createBoundKey();
  used = new Set<string>();
});

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** The base64url of the SHA-256 hash of a text, computed without the module under test. */
function sha256(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

/** The base64url text of `length` bytes whose first byte is not zero. */
function bytes(length: number, first = 0x80): string {
  const value = crypto.getRandomValues(new Uint8Array(length));
  value[0] = first;
  return Buffer.from(value).toString("base64url");
}

/** The request that a binding proof of the test is for. */
function target(overrides: Partial<BindingTarget> = {}): BindingTarget {
  return { method: "POST", url: REQUEST_URL, token: ACCESS_TOKEN, signatureJkt: member.thumbprint, ...overrides };
}

/** A request that carries the access token of the test and a proof in its `DPoP` header. */
function requestWith(
  proof: string | null,
  options: { url?: string; method?: string; token?: string | null } = {},
): Request {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? ACCESS_TOKEN : options.token;
  if (token !== null) headers.authorization = `DPoP ${token}`;
  if (proof !== null) headers.dpop = proof;
  return new Request(options.url ?? REQUEST_URL, { method: options.method ?? "POST", headers });
}

/** The failure of a proof for the request of the test. */
async function refuse(
  proof: string,
  reason: string,
  options: { url?: string; method?: string; token?: string | null } = {},
  boundJkt: string = key.thumbprint,
): Promise<Failure> {
  return expectFailure(await verifyBindingProof(proof, requestWith(proof, options), boundJkt, clock, used), reason);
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

function expectValue<T>(outcome: Outcome<T>): T {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("jwkThumbprint gives the thumbprint of RFC 7638 of a public key", async () => {
  // The example of RFC 7638 section 3.1.
  expect(expectValue(await jwkThumbprint(RFC_7638_KEY))).toBe(RFC_7638_THUMBPRINT);

  // A key of each curve, and an RSA key.
  const keys: BoundKey[] = [
    await createBoundKey(),
    await createBoundKey({ crv: "P-384" }),
    await createBoundKey({ crv: "P-521" }),
    await createBoundKey({ kty: "RSA" }),
  ];
  for (const bound of keys) {
    const thumbprint = expectValue(await jwkThumbprint(bound.jwk));
    expect(thumbprint).toBe(bound.thumbprint);
    expect(thumbprint).toBe(sha256(JSON.stringify(bound.jwk)));
    expect(isJwkThumbprint(thumbprint)).toBe(true);
    // The members are in lexicographic order in the JSON of the thumbprint.
    expect(Object.keys(bound.jwk)).toEqual([...Object.keys(bound.jwk)].sort());
  }
  expect(Object.keys(keys[0]?.jwk ?? {})).toEqual(["crv", "kty", "x", "y"]);
  expect(Object.keys(keys[3]?.jwk ?? {})).toEqual(["e", "kty", "n"]);

  // The other members of a key are not part of the thumbprint.
  const extended = { ...key.jwk, kid: "key-1", use: "sig", alg: "ES256", key_ops: ["verify"], ext: true };
  expect(expectValue(await jwkThumbprint(extended))).toBe(key.thumbprint);

  // A coordinate of P-521 has 66 bytes, and its first byte may be zero.
  const padded = { kty: "EC", crv: "P-521", x: bytes(66, 0x00), y: bytes(66, 0x01) };
  expect(expectValue(await jwkThumbprint(padded))).toBe(
    sha256(JSON.stringify({ crv: "P-521", kty: "EC", x: padded.x, y: padded.y })),
  );

  // The modulus of an RSA key may have 2048 to 8192 bits.
  const smallest = { kty: "RSA", n: bytes(256), e: "AQAB" };
  const largest = { kty: "RSA", n: bytes(1024), e: "AQAB" };
  expect(expectValue(await jwkThumbprint(smallest))).toBe(sha256(JSON.stringify({ e: "AQAB", kty: "RSA", n: smallest.n })));
  expect(expectValue(await jwkThumbprint(largest))).toBe(sha256(JSON.stringify({ e: "AQAB", kty: "RSA", n: largest.n })));
});

test("jwkThumbprint refuses a key that the gateway does not accept", async () => {
  const x = key.jwk.x ?? "";
  const y = key.jwk.y ?? "";
  const short = (value: string | undefined): string => Buffer.from(Buffer.from(value ?? "", "base64url").subarray(1)).toString("base64url");
  const keys: unknown[] = [
    // No key, and a key of another type than EC and RSA.
    undefined,
    null,
    "EC",
    7,
    [],
    {},
    { kty: "OKP", crv: "Ed25519", x: member.jwk.x },
    { kty: "OKP", crv: "Ed25519", x: member.jwk.x, priv: member.jwk.x },
    { kty: "OKP", crv: "X25519", x: member.jwk.x },
    { kty: "AKP", alg: "ML-DSA-44", pub: bytes(1312) },
    { kty: "AKP", alg: "ML-DSA-44", pub: bytes(1312), priv: bytes(32) },
    { kty: "oct", k: bytes(32) },
    { kty: "EC", crv: "P-256", x, y, k: bytes(32) },

    // An EC key without a required member, and a curve that the gateway does not accept.
    { kty: "EC", x, y },
    { kty: "EC", crv: "P-256", y },
    { kty: "EC", crv: "P-256", x },
    { kty: "EC", crv: "P-256", x, y: null },
    { kty: "EC", crv: "P-256", x: 7, y },
    { kty: "EC", crv: "p-256", x, y },
    { kty: "EC", crv: "P-224", x: bytes(28), y: bytes(28) },
    { kty: "EC", crv: "secp256k1", x, y },
    { kty: "EC", crv: "P-384", x, y },

    // A member of an EC key that is not canonical.
    { kty: "EC", crv: "P-256", x: short(x), y },
    { kty: "EC", crv: "P-256", x, y: `${y}AA` },
    { kty: "EC", crv: "P-256", x: `${x}=`, y },
    { kty: "EC", crv: "P-256", x: `${x.slice(0, -1)}+`, y },
    { kty: "EC", crv: "P-256", x: `${x} `, y },
    { kty: "EC", crv: "P-256", x: "", y },
    { kty: "EC", crv: "P-521", x: bytes(65), y: bytes(66, 0x01) },
    // A coordinate of P-521 whose first byte is larger than 1 holds bits above the size of the curve.
    { kty: "EC", crv: "P-521", x: bytes(66, 0x02), y: bytes(66, 0x01) },
    { kty: "EC", crv: "P-521", x: bytes(66, 0x01), y: bytes(66, 0x80) },
    // The last character of the text of 32 bytes holds two bits that are not used.
    { kty: "EC", crv: "P-256", x: `${x.slice(0, -1)}B`, y },

    // An RSA key without a required member, and a member that is not canonical.
    { kty: "RSA", e: "AQAB" },
    { kty: "RSA", n: bytes(256) },
    { kty: "RSA", n: bytes(256), e: 65537 },
    { kty: "RSA", n: bytes(256), e: "" },
    { kty: "RSA", n: bytes(256), e: "AQAB=" },
    { kty: "RSA", n: `${bytes(256)}=`, e: "AQAB" },
    { kty: "RSA", n: bytes(257, 0x00), e: "AQAB" },
    // The exponent is 1, even, or has a leading zero byte.
    { kty: "RSA", n: bytes(256), e: "AQ" },
    { kty: "RSA", n: bytes(256), e: "AQAC" },
    { kty: "RSA", n: bytes(256), e: "AAEAAQ" },

    // A modulus of fewer than 2048 bits or of more than 8192 bits.
    { kty: "RSA", n: bytes(255), e: "AQAB" },
    { kty: "RSA", n: bytes(128), e: "AQAB" },
    { kty: "RSA", n: bytes(1025), e: "AQAB" },
  ];
  for (const candidate of keys) {
    expectFailure(await jwkThumbprint(candidate), "binding_key");
  }

  // A private member, whatever the key is.
  for (const memberName of ["d", "p", "q", "dp", "dq", "qi", "priv", "k"]) {
    expectFailure(await jwkThumbprint({ ...key.jwk, [memberName]: bytes(32) }), "binding_key");
    expectFailure(await jwkThumbprint({ ...RFC_7638_KEY, [memberName]: bytes(32) }), "binding_key");
  }

  // The key of the example of RFC 7638 with its private members is not a public key.
  const refused = expectFailure(
    await jwkThumbprint({ ...RFC_7638_KEY, d: bytes(256), p: bytes(128), q: bytes(128), dp: bytes(128), dq: bytes(128), qi: bytes(128) }),
    "binding_key",
  );
  expect(refused.message).toBe("The key is not a public key that the gateway accepts.");
});

test("a binding proof of the bound key passes", async () => {
  // A key of each curve with the algorithm of its curve, and an RSA key with each of its algorithms.
  const proofs: [BoundKey, string][] = [
    [await createBoundKey(), "ES256"],
    [await createBoundKey({ crv: "P-384" }), "ES384"],
    [await createBoundKey({ crv: "P-521" }), "ES512"],
    [await createBoundKey({ kty: "RSA", algorithm: "RS256" }), "RS256"],
    [await createBoundKey({ kty: "RSA", algorithm: "RS384" }), "RS384"],
    [await createBoundKey({ kty: "RSA", algorithm: "RS512" }), "RS512"],
    [await createBoundKey({ kty: "RSA", algorithm: "PS256" }), "PS256"],
    [await createBoundKey({ kty: "RSA", algorithm: "PS384" }), "PS384"],
    [await createBoundKey({ kty: "RSA", algorithm: "PS512" }), "PS512"],
  ];
  for (const [bound, algorithm] of proofs) {
    const proof = await bound.proof(target(), clock, { header: { alg: algorithm } });
    const result = expectValue(await verifyBindingProof(proof, requestWith(proof), bound.thumbprint, clock, used));
    expect(result).toEqual({ signatureJkt: member.thumbprint });
  }
  // Every proof that passed used its `jti`.
  expect(used.size).toBe(proofs.length);

  // The header of a proof carries the key, and the other members of the key are not part of the thumbprint.
  const extended = await key.proof(target(), clock, {
    header: { jwk: { ...key.jwk, kid: "key-1", use: "sig", alg: "ES256", key_ops: ["verify"] } },
  });
  expectValue(await verifyBindingProof(extended, requestWith(extended), key.thumbprint, clock, used));

  // The `htu` of a request that carries a query is the URL of the request without its query.
  const withQuery = await key.proof(target({ url: `${REQUEST_URL}?page=2` }), clock);
  expectValue(await verifyBindingProof(withQuery, requestWith(withQuery, { url: `${REQUEST_URL}?page=2#top` }), key.thumbprint, clock, used));
});

test("the algorithm of a binding proof must fit its key", async () => {
  const keys: BoundKey[] = [
    await createBoundKey(),
    await createBoundKey({ crv: "P-384" }),
    await createBoundKey({ crv: "P-521" }),
    await createBoundKey({ kty: "RSA", algorithm: "RS256" }),
    await createBoundKey({ kty: "RSA", algorithm: "PS256" }),
  ];
  const fits: Record<string, string[]> = {
    ES256: ["P-256"],
    ES384: ["P-384"],
    ES512: ["P-521"],
    RS256: ["RSA"],
    RS384: ["RSA"],
    RS512: ["RSA"],
    PS256: ["RSA"],
    PS384: ["RSA"],
    PS512: ["RSA"],
  };
  for (const bound of keys) {
    const kind = bound.jwk.kty === "RSA" ? "RSA" : (bound.jwk.crv ?? "");
    for (const [algorithm, kinds] of Object.entries(fits)) {
      const proof = await bound.proof(target(), clock, { header: { alg: algorithm } });
      if (!kinds.includes(kind)) {
        const refused = await refuse(proof, "algorithm", {}, bound.thumbprint);
        expect(refused.message).toBe("The algorithm of the proof of possession is not permitted.");
      } else if (algorithm === bound.algorithm) {
        expectValue(await verifyBindingProof(proof, requestWith(proof), bound.thumbprint, clock, used));
      } else {
        // The algorithm fits the RSA key, so the proof is read to its signature, which the key made with its own algorithm.
        await refuse(proof, "signature", {}, bound.thumbprint);
      }
    }
  }
  // A proof whose algorithm does not fit its key is not a used proof: only the proofs that passed used their `jti`.
  expect(used.size).toBe(keys.length);
});

test("a binding proof of another key than the bound key is refused", async () => {
  // A proof that the bound key signed passes.
  const valid = await key.proof(target(), clock);
  expectValue(await verifyBindingProof(valid, requestWith(valid), key.thumbprint, clock, used));

  // A proof that another key signed: its header names the other key.
  const otherKey = await other.proof(target(), clock);
  const refused = await refuse(otherKey, "signature");
  expect(refused.message).toBe("The proof of possession is not valid.");

  // A proof whose header names the bound key, but which the other key signed.
  const forged = await other.proof(target(), clock, { header: { jwk: key.jwk } });
  await refuse(forged, "signature");

  // A proof whose signature was changed, and a proof for a token pair that is bound to another key.
  await refuse(withChangedSignature(await key.proof(target(), clock)), "signature");
  await refuse(await key.proof(target(), clock), "signature", {}, other.thumbprint);

  // The key of the header is not a public key that the gateway accepts.
  const x = key.jwk.x ?? "";
  const y = key.jwk.y ?? "";
  const headers: Record<string, unknown>[] = [
    { jwk: undefined },
    { jwk: null },
    { jwk: {} },
    { jwk: "key" },
    { jwk: { kty: "OKP", crv: "Ed25519", x: member.jwk.x } },
    { jwk: { kty: "EC", crv: "P-256", x, y, d: bytes(32) } },
    { jwk: { kty: "EC", crv: "P-256", x } },
    { jwk: { kty: "EC", crv: "P-256", x: `${x}AA`, y } },
  ];
  for (const header of headers) {
    await refuse(await key.proof(target(), clock, { header }), "signature");
  }

  // No refused proof added its `jti` to the list of used values.
  expect([...used]).toHaveLength(1);
});

test("the form, the type and the algorithm of a binding proof are checked", async () => {
  const valid = await key.proof(target(), clock);
  const [header, payload, signature] = valid.split(".");

  // The form of the proof and of its header.
  const malformed = [
    "",
    "not-a-proof",
    `${header}.${payload}`,
    `${header}.${payload}.${signature}.${signature}`,
    `${header}.${payload}.`,
    `${header}.${payload}.${signature}=`,
    `${encode("not json")}.${payload}.${signature}`,
    encode([1, 2]),
  ];
  for (const proof of malformed) {
    await refuse(proof, "malformed");
  }
  await refuse(await key.proof(target(), clock, { header: { crit: ["exp"] } }), "malformed");

  // The type of the header.
  for (const typ of ["JWT", "at+jwt", "dpop+id_token", undefined]) {
    await refuse(await key.proof(target(), clock, { header: { typ } }), "type");
  }

  // The algorithm of the header: a key of the proof of possession of a member is not a key of a binding.
  for (const alg of ["none", "EdDSA", "ES999", "HS256", "", undefined]) {
    await refuse(await key.proof(target(), clock, { header: { alg } }), "algorithm");
  }

  // The payload is read only after the signature is checked: a changed payload fails the signature first.
  for (const payloadPart of [encode({ ...JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")), htm: "GET" }), encode("not json"), encode([1, 2]), ""]) {
    await refuse([header, payloadPart, signature].join("."), "signature");
  }

  // No refused proof added its `jti` to the list of used values.
  expect(used.size).toBe(0);
});

test("the claims of a binding proof must match the request", async () => {
  // A proof whose claims match the request passes.
  const valid = await key.proof(target(), clock);
  expect(expectValue(await verifyBindingProof(valid, requestWith(valid), key.thumbprint, clock, used))).toEqual({
    signatureJkt: member.thumbprint,
  });

  // A wrong method, and a wrong target: another path, another origin, a URL with a query and a relative URL.
  const method = await key.proof(target({ method: "GET" }), clock);
  const refused = await refuse(method, "claims");
  expect(refused.message).toBe("The proof of possession does not match the request.");
  for (const htu of [`${ORIGIN}/v1/other`, "https://other.test/v1/token", `${REQUEST_URL}?page=2`, "/v1/token", ""]) {
    await refuse(await key.proof(target(), clock, { claims: { htu } }), "claims");
  }

  // An `iat` of 61 seconds, an `iat` in the future, and an `iat` that is not a whole number of seconds.
  for (const iat of [NOW - 61, NOW + 1, NOW - 3600, "1700000000", NOW + 0.5, null]) {
    await refuse(await key.proof(target(), clock, { claims: { iat } }), "claims");
  }
  // A proof of 60 seconds is valid.
  const edge = await key.proof(target(), clock, { claims: { iat: NOW - 60 } });
  expectValue(await verifyBindingProof(edge, requestWith(edge), key.thumbprint, clock, used));

  // A wrong `ath`: the hash of another access token, the hash of the token with its scheme, and the token itself.
  const otherToken = "access-token-2";
  for (const ath of [await hashToken(otherToken), await hashToken(`DPoP ${ACCESS_TOKEN}`), ACCESS_TOKEN, ""]) {
    await refuse(await key.proof(target({ token: otherToken }), clock, { claims: { ath } }), "claims");
  }
  // A request whose `Authorization` header carries no token has no `ath` to match.
  await refuse(await key.proof(target(), clock), "claims", { token: null });
  await refuse(await key.proof(target(), clock), "claims", { token: `Basic ${ACCESS_TOKEN}` });

  // A claim that is absent, and a `jti` that is empty.
  for (const claim of ["htm", "htu", "iat", "jti", "ath", "signature_jkt"]) {
    await refuse(await key.proof(target(), clock, { claims: { [claim]: undefined } }), "claims");
  }
  await refuse(await key.proof(target(), clock, { claims: { jti: "" } }), "claims");

  // The `signature_jkt` is the thumbprint of a key: 43 characters of base64url in their canonical form.
  const wrong: unknown[] = [
    member.thumbprint.slice(0, -1),
    `${member.thumbprint}A`,
    `${member.thumbprint}=`,
    `${member.thumbprint.slice(0, -1)}+`,
    `${member.thumbprint.slice(0, -1)}B`,
    7,
    null,
    [member.thumbprint],
  ];
  for (const signatureJkt of wrong) {
    await refuse(await key.proof(target(), clock, { claims: { signature_jkt: signatureJkt } }), "claims");
  }

  // No refused proof added its `jti` to the list of used values: the two proofs that passed used theirs.
  expect(used.size).toBe(2);
});

test("a repeated binding proof is refused", async () => {
  const first = await key.proof(target(), clock, { claims: { jti: "proof-1" } });
  expectValue(await verifyBindingProof(first, requestWith(first), key.thumbprint, clock, used));
  expect([...used]).toEqual([`${NOW}:proof-1`]);

  // The same proof, and a new proof with the same `jti`, 30 seconds later.
  clock.advance(30);
  const refused = await refuse(first, "replay");
  expect(refused.message).toBe("The proof of possession was used before.");
  await refuse(await key.proof(target(), clock, { claims: { jti: "proof-1" } }), "replay");

  // The `jti` is used until 60 seconds after its use: at 60 seconds it is a replay, at 61 seconds it is free.
  clock.advance(30);
  await refuse(await key.proof(target(), clock, { claims: { jti: "proof-1" } }), "replay");
  clock.advance(1);
  const after = await key.proof(target(), clock, { claims: { jti: "proof-1" } });
  expectValue(await verifyBindingProof(after, requestWith(after), key.thumbprint, clock, used));

  // A proof that fails a check does not use its `jti`.
  await refuse(await key.proof(target(), clock, { claims: { htm: "GET", jti: "proof-2" } }), "claims");
  const again = await key.proof(target(), clock, { claims: { jti: "proof-2" } });
  expectValue(await verifyBindingProof(again, requestWith(again), key.thumbprint, clock, used));

  // The list of used `jti` values holds no entry that is older than 60 seconds.
  clock.advance(61);
  const next = await key.proof(target(), clock, { claims: { jti: "proof-3" } });
  expectValue(await verifyBindingProof(next, requestWith(next), key.thumbprint, clock, used));
  expect([...used]).toEqual([`${NOW + 122}:proof-3`]);

  // Two checks of the same proof at the same moment: one passes, the other is a replay.
  const same = await key.proof(target(), clock);
  const results = await Promise.all([
    verifyBindingProof(same, requestWith(same), key.thumbprint, clock, used),
    verifyBindingProof(same, requestWith(same), key.thumbprint, clock, used),
  ]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  for (const result of results.filter((entry) => !entry.ok)) {
    expectFailure(result, "replay");
  }
});

test("a binding proof and a proof of possession share the list of used jti values", async () => {
  // The proof of possession of a member and the binding proof are two proofs of one request.
  // A `jti` that one of them used is a replay for the other one when both use the same list.
  const claims = { htm: "POST", htu: REQUEST_URL, iat: NOW, jti: "proof-1", ath: await hashToken(ACCESS_TOKEN) };
  const possession = await member.sign(claims);
  const tokenClaims = { subject: "a1", audience: "tukyr", scopes: [], expiresAt: NOW + 60, notBefore: NOW, jkt: member.thumbprint };
  expectValue(await verifyProof(possession, requestWith(possession), tokenClaims, clock, used));
  const binding = await key.proof(target(), clock, { claims: { jti: "proof-1" } });
  await refuse(binding, "replay");

  // With a list of its own, the binding proof passes.
  const own = new Set<string>();
  expectValue(await verifyBindingProof(binding, requestWith(binding), key.thumbprint, clock, own));
  expect([...own]).toEqual([`${NOW}:proof-1`]);
});
