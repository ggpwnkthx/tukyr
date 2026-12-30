import { afterEach, beforeEach, expect, test } from "bun:test";
import { verifyOperatorRequest } from "../src/auth/operator.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Failure, Outcome } from "../src/result.ts";
import {
  createTestEnv,
  TEST_OPERATOR_KEY_ID,
  TEST_OPERATOR_PRIVATE_KEY,
  TEST_OPERATOR_PUBLIC_KEY,
  type TestEnv,
} from "./fixtures/env.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REQUEST_URL = `${ORIGIN}/v1/accounts/a1/revocation`;
const BODY = '{"reason":"operator"}';

/** The components that the signature of an operator request covers. */
const COVERED = ["@method", "@target-uri", "@authority", "content-digest"];

/** The prefix of the PKCS#8 encoding of a raw Ed25519 private key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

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

/** An operator of the tests: a key pair that signs the signature base of a request. */
interface Operator {
  /** The base64url raw public key, as the configuration holds it. */
  publicKey: string;
  /** Signs a signature base and gives the base64 signature bytes. */
  sign(base: string): Promise<string>;
}

/** The operator of the fixture environment. */
async function fixtureOperator(): Promise<Operator> {
  const seed = Buffer.from(TEST_OPERATOR_PRIVATE_KEY, "base64url");
  const privateKey = await crypto.subtle.importKey("pkcs8", Buffer.concat([PKCS8_PREFIX, seed]), { name: "Ed25519" }, false, [
    "sign",
  ]);
  return { publicKey: TEST_OPERATOR_PUBLIC_KEY, sign: (base) => sign(privateKey, base) };
}

/** An operator whose key pair the test generates. */
async function generatedOperator(): Promise<Operator> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the test is not a key pair.");
  const publicKey = await crypto.subtle.exportKey("raw", pair.publicKey);
  return { publicKey: Buffer.from(publicKey).toString("base64url"), sign: (base) => sign(pair.privateKey, base) };
}

async function sign(privateKey: CryptoKey, base: string): Promise<string> {
  const signature = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(base));
  return base64(signature);
}

function base64(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64");
}

/** The text of a quoted string with its escape characters. */
function quoted(value: string): string {
  return value.replace(/[\\"]/g, "\\$&");
}

/** The properties of the request whose signature the test makes. */
interface SignOptions {
  method?: string;
  url?: string;
  body?: string;
  /** The time of creation, by default the time of the clock. */
  created?: number;
  nonce?: string;
  keyId?: string;
  label?: string;
  /** The covered components, by default the four that the gateway requires. */
  components?: string[];
  /** Header fields that the signature covers besides the four components. */
  fields?: Record<string, string>;
  /** The body whose digest the signature covers, if it is not the body of the request. */
  signedBody?: string;
  /** The operator that signs, by default the operator of the fixture environment. */
  operator?: Operator;
}

let clock: ManualClock;
let environment: TestEnv;
let config: Config;
let operator: Operator;
let nonces: number;

beforeEach(async () => {
  clock = manualClock();
  environment = createTestEnv();
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;
  operator = await fixtureOperator();
  nonces = 0;
});

afterEach(() => {
  environment.cleanup();
});

/** The configuration of a test whose operators are the given keys. */
function configWithKeys(keys: Record<string, string>): Config {
  const other = createTestEnv({ OPERATOR_KEYS: JSON.stringify(keys) });
  try {
    const loaded = loadConfig(other.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    return loaded.value;
  } finally {
    other.cleanup();
  }
}

/**
 * The headers of an operator request whose signature covers the request of
 * the options. The signature base is the one of RFC 9421 section 2.5.
 */
async function signRequest(options: SignOptions = {}): Promise<Record<string, string>> {
  const method = options.method ?? "POST";
  const url = options.url ?? REQUEST_URL;
  const body = options.body ?? BODY;
  const components = options.components ?? COVERED;
  const fields = options.fields ?? {};
  const created = options.created ?? clock.now();
  nonces += 1;
  const nonce = options.nonce ?? `n-${nonces}`;
  const keyId = options.keyId ?? TEST_OPERATOR_KEY_ID;
  const label = options.label ?? "sig1";
  const signer = options.operator ?? operator;

  const digest = `sha-256=:${base64(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(options.signedBody ?? body)),
  )}:`;
  const parameters = `;alg="ed25519";created=${created};keyid="${quoted(keyId)}";nonce="${quoted(nonce)}"`;
  const target = new URL(url);
  target.hash = "";
  const lines = components.map((component) => {
    switch (component) {
      case "@method":
        return `"@method": ${method}`;
      case "@target-uri":
        return `"@target-uri": ${target.href}`;
      case "@authority":
        return `"@authority": ${target.host}`;
      case "content-digest":
        return `"content-digest": ${digest}`;
      default: {
        const value = fields[component];
        if (value === undefined) throw new Error(`The test signs no component ${component}.`);
        return `"${component}": ${value}`;
      }
    }
  });
  lines.push(`"@signature-params": (${components.map((component) => `"${component}"`).join(" ")})${parameters}`);
  const signature = await signer.sign(lines.join("\n"));

  return {
    authorization: `Signature keyid="${quoted(keyId)}"`,
    "content-digest": digest,
    "signature-input": `${label}=(${components.map((component) => `"${component}"`).join(" ")})${parameters}`,
    signature: `${label}=:${signature}:`,
    ...fields,
  };
}

/** The properties of the request that the test checks, if they differ from the signed request. */
interface RequestOptions {
  method?: string;
  url?: string;
  body?: string;
}

/** Checks the operator credential of a request that carries the given headers. */
function check(
  headers: Record<string, string>,
  options: RequestOptions = {},
  used: Set<string> = new Set<string>(),
  settings: Config = config,
): Promise<Outcome<string>> {
  const body = options.body ?? BODY;
  const request = new Request(options.url ?? REQUEST_URL, { method: options.method ?? "POST", headers, body });
  return verifyOperatorRequest(request, body, settings, clock, used);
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

test("GTW-31: a signature that does not cover the request is refused", async () => {
  const used = new Set<string>();

  // A request whose signature covers the method, the target, the authority and the digest of its body
  // passes and gives the key identifier of the operator.
  const valid = await signRequest({ nonce: "n-1" });
  expect(expectValue(await check(valid, {}, used))).toBe(TEST_OPERATOR_KEY_ID);

  // A signature over another target: another account, another authority, and a query that the signature does not know.
  const otherAccount = await signRequest({ url: `${ORIGIN}/v1/accounts/a2/revocation`, nonce: "n-2" });
  const refused = expectFailure(await check(otherAccount, {}, used), "signature");
  expect(refused.message).toBe("The signature of the operator does not cover the request.");
  const otherAuthority = await signRequest({ url: `https://other.test/v1/accounts/a1/revocation`, nonce: "n-3" });
  expectFailure(await check(otherAuthority, {}, used), "signature");
  const withoutQuery = await signRequest({ nonce: "n-4" });
  expectFailure(await check(withoutQuery, { url: `${REQUEST_URL}?force=1` }, used), "signature");

  // A signature over another method.
  const otherMethod = await signRequest({ method: "DELETE", nonce: "n-5" });
  expectFailure(await check(otherMethod, {}, used), "signature");
  expectFailure(await check(otherMethod, { method: "DELETE", body: "" }, used), "signature");

  // A body that the signature does not cover: the body changed after the signature,
  // and a signature over the digest of another body with the digest of that other body.
  const otherBody = await signRequest({ nonce: "n-6" });
  expectFailure(await check(otherBody, { body: '{"reason":"attacker"}' }, used), "signature");
  const signedOtherBody = await signRequest({ body: '{"reason":"attacker"}', nonce: "n-7" });
  expectFailure(await check(signedOtherBody, {}, used), "signature");

  // A covered list without one of the four components, a list of one component, and an empty list.
  for (const missing of COVERED) {
    const components = COVERED.filter((component) => component !== missing);
    expectFailure(await check(await signRequest({ components, nonce: `n-${missing}` }), {}, used), "signature");
  }
  expectFailure(await check(await signRequest({ components: ["@method"], nonce: "n-8" }), {}, used), "signature");
  expectFailure(await check(await signRequest({ components: [], nonce: "n-9" }), {}, used), "malformed");

  // A request without the digest header, with a digest that is not the digest of the body, and with a digest of another algorithm.
  const { "content-digest": digest, ...withoutDigest } = valid;
  expect(digest).toStartWith("sha-256=:");
  expectFailure(await check(withoutDigest, {}, used), "signature");
  const changedDigest = { ...valid, "content-digest": `sha-256=:${base64(new Uint8Array(32).buffer)}:` };
  expectFailure(await check(changedDigest, {}, used), "signature");
  const otherDigest = { ...valid, "content-digest": "sha-512=:dGhpcyBpcyBub3QgYSBkaWdlc3Q=:" };
  expectFailure(await check(otherDigest, {}, used), "signature");

  // A signature that was changed, a signature that another key made for the key identifier of the operator,
  // and a signature whose parameters were changed after the signature.
  const bytes = Buffer.from(valid.signature ?? "", "base64");
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  expectFailure(await check({ ...valid, signature: `sig1=:${bytes.toString("base64")}:` }, {}, used), "signature");
  const other = await generatedOperator();
  const forged = await signRequest({ operator: other, nonce: "n-10" });
  expectFailure(await check(forged, {}, used), "signature");
  const changedNonce = { ...valid, "signature-input": valid["signature-input"]?.replace("n-1", "n-11") ?? "" };
  expectFailure(await check(changedNonce, {}, used), "signature");

  // A key identifier that the configuration does not hold, and a key identifier that names a member of the prototype.
  const unknownKey = await signRequest({ keyId: "test-operator-9", nonce: "n-12" });
  expectFailure(await check(unknownKey, {}, used), "key");
  const prototypeKey = await signRequest({ keyId: "toString", nonce: "n-13" });
  expectFailure(await check(prototypeKey, {}, used), "key");

  // An algorithm that is not `ed25519`.
  const otherAlgorithm = { ...valid, "signature-input": valid["signature-input"]?.replace("ed25519", "EdDSA") ?? "" };
  expectFailure(await check(otherAlgorithm, {}, used), "algorithm");

  // Headers that are not an operator credential of this gateway.
  const list = valid["signature-input"] ?? "";
  const parameters = list.slice(list.indexOf(";"));
  const malformed: Record<string, string>[] = [
    { ...valid, authorization: "Bearer token" },
    { ...valid, authorization: `Signature keyid=${TEST_OPERATOR_KEY_ID}` },
    { ...valid, authorization: "Signature" },
    { ...valid, authorization: 'Signature keyid="test-operator-9"' },
    { ...valid, authorization: "" },
    { ...valid, "signature-input": "sig1" },
    { ...valid, "signature-input": list.slice(0, -1) },
    { ...valid, "signature-input": list.replace('"@method"', "@method") },
    { ...valid, "signature-input": list.replace(/" "/g, '", "') },
    { ...valid, "signature-input": list.replace('"@method" ', '"@method""') },
    { ...valid, "signature-input": list.replace('"@method" "@target-uri"', '"@method" "@method"') },
    { ...valid, "signature-input": list.replace('"content-digest"', '"@query-param"') },
    { ...valid, "signature-input": `${list};expires=1700000060` },
    { ...valid, "signature-input": list.replace(";alg=", ";alg=;alg=") },
    { ...valid, "signature-input": list.replace("created=1700000000", "created=17e5") },
    { ...valid, "signature-input": list.replace("created=1700000000", "created=1700000000.5") },
    { ...valid, "signature-input": list.replace('keyid="test-operator-1"', 'keyid="test-operator-1') },
    { ...valid, "signature-input": list.replace(';nonce="n-1"', ";nonce=n-1") },
    { ...valid, "signature-input": list.replace(';nonce="n-1"', "") },
    { ...valid, "signature-input": list.replace(';nonce="n-1"', ';nonce=""') },
    { ...valid, "signature-input": `sig2=(${COVERED.map((component) => `"${component}"`).join(" ")})${parameters}` },
    { ...valid, "signature-input": `${list}, sig2=("@method")${parameters}` },
    { ...valid, "signature-input": list.replace('"content-digest"', '"Content-Digest"') },
    { ...valid, "signature-input": list.replace(";alg=", ";ALG=") },
    { ...valid, signature: "sig1=not-bytes" },
    { ...valid, signature: "sig1=:not base64:" },
    { ...valid, signature: "sig1=:AAAA" },
    { ...valid, signature: "" },
  ];
  for (const headers of malformed) {
    expectFailure(await check(headers, {}, used), "malformed");
  }

  // A request without the headers of the credential.
  const missing: Record<string, string>[] = [
    {},
    { authorization: valid.authorization ?? "" },
    { "signature-input": list, signature: valid.signature ?? "" },
    { "content-digest": digest ?? "" },
  ];
  for (const headers of missing) {
    const refusedMissing = expectFailure(await check(headers, {}, used), "missing");
    expect(refusedMissing.message).toBe("The request has no operator credential.");
  }

  // No refused request used its nonce.
  expect([...used]).toEqual([JSON.stringify([NOW, TEST_OPERATOR_KEY_ID, "n-1"])]);

  // A signature that covers the four components in another order, a header field besides them,
  // and a `Signature-Input` header whose whitespace is not the canonical one passes: the signature base is the same.
  const otherOrder = await signRequest({ components: ["content-digest", "@authority", "@target-uri", "@method"], nonce: "n-14" });
  expect(expectValue(await check(otherOrder, {}, used))).toBe(TEST_OPERATOR_KEY_ID);
  const withField = await signRequest({ components: [...COVERED, "x-request-id"], fields: { "x-request-id": "r-1" }, nonce: "n-15" });
  expect(expectValue(await check(withField, {}, used))).toBe(TEST_OPERATOR_KEY_ID);
  const { "x-request-id": field, ...withoutField } = withField;
  expect(field).toBe("r-1");
  expectFailure(await check(withoutField, {}, used), "signature");
  const spaced = await signRequest({ nonce: "n-16" });
  const spacedInput = { ...spaced, "signature-input": (spaced["signature-input"] ?? "").replace("(", "(  ").replace(/" "/g, '"   "') };
  expect(spacedInput["signature-input"]).toContain('"   "');
  expect(expectValue(await check(spacedInput, {}, used))).toBe(TEST_OPERATOR_KEY_ID);

  // A key identifier and a nonce with characters that a quoted string escapes.
  const quoted = 'operator "1"\\';
  const settings = configWithKeys({ [quoted]: TEST_OPERATOR_PUBLIC_KEY });
  const escaped = await signRequest({ keyId: quoted, nonce: 'n "17"\\', label: "sig.1" });
  expect(escaped.authorization).toBe('Signature keyid="operator \\"1\\"\\\\"');
  expect(expectValue(await check(escaped, {}, used, settings))).toBe(quoted);
  expect(used.size).toBe(5);
});

test("GTW-32: a stale signature or a used nonce is refused", async () => {
  const used = new Set<string>();

  // A signature of 61 seconds is stale, and a signature of 60 seconds passes.
  const old = await signRequest({ created: NOW - 61, nonce: "n-1" });
  const refused = expectFailure(await check(old, {}, used), "stale");
  expect(refused.message).toBe("The signature of the operator is not fresh.");
  expect(used.size).toBe(0);
  const edge = await signRequest({ created: NOW - 60, nonce: "n-2" });
  expect(expectValue(await check(edge, {}, used))).toBe(TEST_OPERATOR_KEY_ID);

  // A signature whose time of creation is in the future is stale.
  const future = await signRequest({ created: NOW + 1, nonce: "n-3" });
  expectFailure(await check(future, {}, used), "stale");
  const far = await signRequest({ created: NOW + 3600, nonce: "n-4" });
  expectFailure(await check(far, {}, used), "stale");

  // The request with the used nonce, and a new signature with the same nonce, are refused.
  expectFailure(await check(edge, {}, used), "stale");
  const repeated = await signRequest({ nonce: "n-2" });
  expectFailure(await check(repeated, {}, used), "stale");

  // Another nonce passes.
  const second = await signRequest({ nonce: "n-5" });
  expect(expectValue(await check(second, {}, used))).toBe(TEST_OPERATOR_KEY_ID);

  // The nonce is used until 60 seconds after its use: at 60 seconds it is used, at 61 seconds it is free.
  clock.advance(60);
  const atLimit = await signRequest({ created: NOW, nonce: "n-2" });
  expectFailure(await check(atLimit, {}, used), "stale");
  clock.advance(1);
  const after = await signRequest({ created: NOW + 1, nonce: "n-2" });
  expect(expectValue(await check(after, {}, used))).toBe(TEST_OPERATOR_KEY_ID);

  // The list of used nonces holds no entry that is older than 60 seconds.
  const list = new Set<string>();
  const one = await signRequest({ created: NOW + 1, nonce: "one" });
  expectValue(await check(one, {}, list));
  clock.advance(59);
  const two = await signRequest({ nonce: "two" });
  expectValue(await check(two, {}, list));
  expect([...list]).toEqual([
    JSON.stringify([NOW + 61, TEST_OPERATOR_KEY_ID, "one"]),
    JSON.stringify([NOW + 120, TEST_OPERATOR_KEY_ID, "two"]),
  ]);
  clock.advance(2);
  const three = await signRequest({ nonce: "three" });
  expectValue(await check(three, {}, list));
  expect([...list]).toEqual([
    JSON.stringify([NOW + 120, TEST_OPERATOR_KEY_ID, "two"]),
    JSON.stringify([NOW + 122, TEST_OPERATOR_KEY_ID, "three"]),
  ]);

  // A request that fails a check does not use its nonce.
  const invalid = await signRequest({ method: "DELETE", nonce: "four" });
  expectFailure(await check(invalid, {}, list), "signature");
  const again = await signRequest({ nonce: "four" });
  expectValue(await check(again, {}, list));

  // An entry that the check did not add is a used nonce and stays in the list.
  list.add("five");
  const added = await signRequest({ nonce: "five" });
  expectFailure(await check(added, {}, list), "stale");
  clock.advance(3600);
  const later = await signRequest({ nonce: "five" });
  expectFailure(await check(later, {}, list), "stale");

  // Two checks of the same request at the same moment: one passes, the other is stale.
  const same = await signRequest({ nonce: "six" });
  const results = await Promise.all([check(same, {}, list), check(same, {}, list)]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  for (const result of results.filter((entry) => !entry.ok)) {
    expectFailure(result, "stale");
  }

  // A nonce is used per key identifier: another operator may choose the same nonce.
  const other = await generatedOperator();
  const settings = configWithKeys({ [TEST_OPERATOR_KEY_ID]: TEST_OPERATOR_PUBLIC_KEY, "test-operator-2": other.publicKey });
  const own = new Set<string>();
  const mine = await signRequest({ nonce: "seven" });
  expect(expectValue(await check(mine, {}, own, settings))).toBe(TEST_OPERATOR_KEY_ID);
  const theirs = await signRequest({ keyId: "test-operator-2", operator: other, nonce: "seven" });
  expect(expectValue(await check(theirs, {}, own, settings))).toBe("test-operator-2");
  expectFailure(await check(theirs, {}, own, settings), "stale");
});
