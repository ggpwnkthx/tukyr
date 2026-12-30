import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { problem } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { failure, type Failure, type Outcome } from "../src/result.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { openRevocationStore, revocationRoutes, type RevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, TEST_OPERATOR_KEY_ID, TEST_OPERATOR_PRIVATE_KEY, type TestEnv } from "./fixtures/env.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const REVOCATION_URL = `${ORIGIN}/v1/accounts/a1/revocation`;

/** The `Content-Digest` header of a request without a body. */
const EMPTY_DIGEST = "sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:";

/** The prefix of the PKCS#8 encoding of a raw Ed25519 private key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

let clock: Clock;
let environment: TestEnv;
let config: Config;
let directory: string;
let dataDir: string;
let dataKey: CryptoKey;
let records: RecordStore;
let store: RevocationStore;
let router: Router;
let nonces: number;
let operatorKey: CryptoKey;

beforeEach(async () => {
  clock = { now: () => NOW };
  environment = createTestEnv();
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;

  directory = mkdtempSync(join(tmpdir(), "tukyr-revocations-"));
  dataDir = join(directory, "data");
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = openStore(await openRecordStore(dataDir, dataKey));
  store = openStore(await openRevocationStore(records));
  router = createRouter();
  revocationRoutes(router, store, config, clock);
  nonces = 0;

  const seed = Buffer.from(TEST_OPERATOR_PRIVATE_KEY, "base64url");
  operatorKey = await crypto.subtle.importKey("pkcs8", Buffer.concat([PKCS8_PREFIX, seed]), { name: "Ed25519" }, false, [
    "sign",
  ]);
});

afterEach(() => {
  environment.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

function openStore<T>(outcome: Outcome<T>): T {
  if (outcome.kind !== "success") throw new Error("The store of the test cannot be opened.");
  return outcome.value;
}

/** The properties of a signed revocation request that differ from a valid one. */
interface SignedOptions {
  nonce?: string;
  created?: number;
  /** The target that the signature covers, if it is not the target of the request. */
  signedUrl?: string;
  /** The method that the signature covers, if it is not the method of the request. */
  signedMethod?: string;
}

/**
 * A revocation request that the operator of the fixture environment signs.
 *
 * The signature covers the method, the target URI, the authority and the
 * digest of the empty body, as RFC 9421 section 2.5 describes it.
 */
async function signedRequest(method: string, url: string, options: SignedOptions = {}): Promise<Request> {
  nonces += 1;
  const created = options.created ?? NOW;
  const nonce = options.nonce ?? `n-${nonces}`;
  const parameters = `;alg="ed25519";created=${created};keyid="${TEST_OPERATOR_KEY_ID}";nonce="${nonce}"`;
  const target = new URL(options.signedUrl ?? url);
  const base = [
    `"@method": ${options.signedMethod ?? method}`,
    `"@target-uri": ${target.href}`,
    `"@authority": ${target.host}`,
    `"content-digest": ${EMPTY_DIGEST}`,
    `"@signature-params": ("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
  ].join("\n");
  const signature = await crypto.subtle.sign("Ed25519", operatorKey, new TextEncoder().encode(base));
  const headers = {
    authorization: `Signature keyid="${TEST_OPERATOR_KEY_ID}"`,
    "content-digest": EMPTY_DIGEST,
    "signature-input": `sig1=("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
    signature: `sig1=:${Buffer.from(signature).toString("base64")}:`,
  };
  return new Request(url, { method, headers, body: method === "GET" ? undefined : "" });
}

/** The answer of the store to the question whether an account is revoked. */
async function revoked(account: string, source: RevocationStore = store): Promise<boolean> {
  const outcome = await source.isRevoked(account);
  if (outcome.kind !== "success") throw new Error("The revocation store does not answer.");
  return outcome.value;
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

test("GTW-27: a revocation is accepted only at its path and method", async () => {
  // A method that the path does not support gives 405, with or without an operator credential.
  for (const method of ["GET", "PUT", "PATCH"]) {
    const answer = await router.handle(new Request(REVOCATION_URL, { method }));
    expect(answer.status).toBe(405);
    expect(answer.headers.get("allow")).toBe("POST, DELETE");
    expect(answer.headers.get("content-type")).toBe("application/problem+json");
    const signed = await router.handle(await signedRequest(method, REVOCATION_URL));
    expect(signed.status).toBe(405);
  }

  // A path that the gateway does not have gives 404, with or without an operator credential.
  const paths = [
    "/v1/revocation",
    "/v1/accounts/a1/revocations",
    "/v1/accounts/a1",
    "/v1/accounts//revocation",
    "/v1/accounts/a1/revocation/",
    "/v1/accounts/a1/revocation/1",
    "/v2/accounts/a1/revocation",
  ];
  for (const path of paths) {
    const url = `${ORIGIN}${path}`;
    for (const method of ["POST", "DELETE"]) {
      const answer = await router.handle(new Request(url, { method }));
      expect(answer.status).toBe(404);
      const signed = await router.handle(await signedRequest(method, url));
      expect(signed.status).toBe(404);
    }
  }

  // The methods and the paths that were refused changed nothing.
  expect(await revoked("a1")).toBe(false);
  expect(await records.list("revocation")).toEqual({ kind: "success", ok: true, value: [] });
});

test("GTW-28: a revocation without an operator credential gives 401", async () => {
  const valid = await signedRequest("POST", REVOCATION_URL);
  const headers = new Headers(valid.headers);
  const without = (name: string): Request =>
    new Request(REVOCATION_URL, { method: "POST", headers: headersWithout(headers, name), body: "" });

  // A request without the headers of the credential, and a request without one of them.
  const refused: Request[] = [
    new Request(REVOCATION_URL, { method: "POST" }),
    new Request(REVOCATION_URL, { method: "POST", body: "" }),
    without("authorization"),
    without("signature-input"),
    without("signature"),
    without("content-digest"),
  ];
  for (const request of refused) {
    const answer = await router.handle(request);
    expect(answer.status).toBe(401);
    expect(answer.headers.get("content-type")).toBe("application/problem+json");
    const document = (await answer.json()) as Record<string, unknown>;
    expect(Object.keys(document).sort()).toEqual(["detail", "status", "title", "type"]);
    expect(document.status).toBe(401);
  }

  // A connection token instead of the operator credential.
  const token = new Request(REVOCATION_URL, { method: "POST", headers: { authorization: "Bearer token" }, body: "" });
  expect((await router.handle(token)).status).toBe(401);

  // A signature over another target and over another method, and a signature that is 61 seconds old.
  const otherTarget = await signedRequest("POST", REVOCATION_URL, { signedUrl: `${ORIGIN}/v1/accounts/a2/revocation` });
  expect((await router.handle(otherTarget)).status).toBe(401);
  const otherMethod = await signedRequest("POST", REVOCATION_URL, { signedMethod: "DELETE" });
  expect((await router.handle(otherMethod)).status).toBe(401);
  const stale = await signedRequest("POST", REVOCATION_URL, { created: NOW - 61 });
  expect((await router.handle(stale)).status).toBe(401);

  // A removal without an operator credential.
  expect((await router.handle(new Request(REVOCATION_URL, { method: "DELETE" }))).status).toBe(401);

  // No refused request revoked an account.
  expect(await revoked("a1")).toBe(false);
  expect(await revoked("a2")).toBe(false);

  // A request with a valid operator credential passes.
  const accepted = await router.handle(valid);
  expect(accepted.status).toBe(204);
  expect(accepted.headers.get("cache-control")).toBe("no-store");
  expect(await revoked("a1")).toBe(true);

  // The request whose nonce was used, and a new signature with the same nonce, are refused.
  const replay = new Request(REVOCATION_URL, { method: "POST", headers: valid.headers, body: "" });
  expect((await router.handle(replay)).status).toBe(401);
  const repeated = await signedRequest("POST", REVOCATION_URL, { nonce: "n-1" });
  expect((await router.handle(repeated)).status).toBe(401);
  expect(await revoked("a2")).toBe(false);
});

/** The headers of a request without the header of the given name. */
function headersWithout(headers: Headers, name: string): Headers {
  const copy = new Headers(headers);
  copy.delete(name);
  return copy;
}

test("GTW-29: a revocation stays until an operator removes it", async () => {
  // The operator revokes the account: the store holds a record of the kind `revocation` with the account as its identifier.
  const revokedAnswer = await router.handle(await signedRequest("POST", REVOCATION_URL));
  expect(revokedAnswer.status).toBe(204);
  expect(await revoked("a1")).toBe(true);
  const record = await records.read("revocation", "a1");
  expect(record).toEqual({ kind: "success", ok: true, value: '{"account":"a1"}' });
  expect(await records.list("revocation")).toEqual({ kind: "success", ok: true, value: ["a1"] });

  // A second revocation of the same account changes nothing.
  expect((await router.handle(await signedRequest("POST", REVOCATION_URL))).status).toBe(204);
  expect(await records.list("revocation")).toEqual({ kind: "success", ok: true, value: ["a1"] });

  // The revocation of another account does not change it.
  expect((await router.handle(await signedRequest("POST", `${ORIGIN}/v1/accounts/a2/revocation`))).status).toBe(204);
  expect(await revoked("a1")).toBe(true);
  expect(await revoked("a2")).toBe(true);

  // The revocation stays after a restart: another store opens the same data directory.
  const restarted = openStore(await openRevocationStore(openStore(await openRecordStore(dataDir, dataKey))));
  expect(await revoked("a1", restarted)).toBe(true);
  expect(await revoked("a2", restarted)).toBe(true);

  // The operator removes the revocation of `a1` and the revocation of `a2`.
  for (const account of ["a1", "a2"]) {
    const removed = await router.handle(await signedRequest("DELETE", `${ORIGIN}/v1/accounts/${account}/revocation`));
    expect(removed.status).toBe(204);
    expect(await revoked(account)).toBe(false);
    const missing = await records.read("revocation", account);
    expectFailure(missing, "not_found");
  }

  // The removal of an account that is not revoked succeeds, and nothing comes back after a restart.
  expect((await router.handle(await signedRequest("DELETE", REVOCATION_URL))).status).toBe(204);
  expect(await records.list("revocation")).toEqual({ kind: "success", ok: true, value: [] });
  expect(await revoked("a1", restarted)).toBe(false);
});

test("GTW-30: a revoked account is refused everywhere", async () => {
  expect((await router.handle(await signedRequest("POST", REVOCATION_URL))).status).toBe(204);
  expect(await revoked("a1")).toBe(true);
  expect(await revoked("a2")).toBe(false);

  // The routes of the other cards do not exist in this sprint. A route of this test stands in for them:
  // it asks the same store, and it refuses the request for a revoked account.
  router.add("POST", "/v1/devices/{account}", async (_request, params) => {
    const answer = await store.isRevoked(params.account ?? "");
    if (!answer.ok) return problem(500, "Internal Server Error", "The account cannot be checked.");
    return answer.value
      ? problem(403, "Forbidden", "The account is revoked.")
      : new Response(null, { status: 201 });
  });
  const register = (account: string): Promise<Response> =>
    router.handle(new Request(`${ORIGIN}/v1/devices/${account}`, { method: "POST" }));
  expect((await register("a1")).status).toBe(403);
  expect((await register("a2")).status).toBe(201);

  // The revocation of `a2` through the route refuses `a2` at once.
  expect((await router.handle(await signedRequest("POST", `${ORIGIN}/v1/accounts/a2/revocation`))).status).toBe(204);
  expect((await register("a2")).status).toBe(403);

  // The removal of the revocation of `a1` permits `a1` again.
  expect((await router.handle(await signedRequest("DELETE", REVOCATION_URL))).status).toBe(204);
  expect((await register("a1")).status).toBe(201);

  // The store is the only source of the check: it tells what the data directory holds.
  await records.write("revocation", "a3", "not a revocation");
  await records.write("revocation", "a4", '{"account":"a5"}');
  await records.write("revocation", "a6", '{"account":""}');
  for (const account of ["a3", "a4", "a6"]) {
    const corrupt = expectFailure(await store.isRevoked(account), "corrupt");
    expect(corrupt.message).toBe("A revocation record of the data directory is not a revocation record.");
  }
  expect(await revoked("a5")).toBe(false);

  // A record that cannot be read is a failure and not the answer that the account is not revoked.
  const unreadable: RecordStore = {
    read: async () => failure("unreadable", "The record cannot be read."),
    write: records.write,
    remove: records.remove,
    list: records.list,
  };
  const broken = openStore(await openRevocationStore(unreadable));
  expectFailure(await broken.isRevoked("a1"), "unreadable");

  // An account that is not revoked is not revoked in the store, without a record.
  const empty = openStore(await openRevocationStore({ ...records, read: async () => failure("not_found", "x") }));
  expect(await revoked("a1", empty)).toBe(false);

  // An empty account is no account, and a store whose records cannot be listed is not opened.
  expectFailure(await store.add(""), "invalid");
  expectFailure(await store.remove(""), "invalid");
  expectFailure(await store.isRevoked(""), "invalid");
  const unlistable: RecordStore = { ...records, list: async () => failure("unreadable", "The records cannot be listed.") };
  expectFailure(await openRevocationStore(unlistable), "unreadable");
});
