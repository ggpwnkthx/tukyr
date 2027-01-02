import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { verifyOperatorRequest } from "../src/auth/operator.ts";
import { createTokenCheck, type TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { grantRoutes, openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import type { Outcome } from "../src/result.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import {
  createTestEnv,
  TEST_DATA_KEY,
  TEST_OPERATOR_KEY_ID,
  TEST_OPERATOR_PRIVATE_KEY,
  type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const GRANT_URL = `${ORIGIN}/v1/accounts/a1/grants/a2`;
const GRANTS_URL = `${ORIGIN}/v1/accounts/a1/grants`;

/** The prefix of the PKCS#8 encoding of a raw Ed25519 private key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let check: TokenCheck;
let directory: string;
let dataDir: string;
let dataKey: CryptoKey;
let records: RecordStore;
let store: GrantStore;
let router: Router;
let nonces: Set<string>;
let signed: number;
let operatorKey: CryptoKey;
let member: MemberKey;

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;
  keys = createIssuerKeys(issuer.url, fetch, clock, { alive: true, ready: false, issuerReadable: false });
  expect((await keys.refresh()).ok).toBe(true);
  check = createTokenCheck(config, keys, clock);
  member = await createMemberKey();

  directory = mkdtempSync(join(tmpdir(), "tukyr-grants-"));
  dataDir = join(directory, "data");
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = opened(await openRecordStore(dataDir, dataKey));
  store = openGrantStore(records);
  router = createRouter();
  nonces = new Set<string>();
  // The routes take the check of the gateway: the token check that demands a proof of possession.
  grantRoutes(router, store, createBoundTokenCheck(check, clock), (request, body) =>
    verifyOperatorRequest(request, body, config, clock, nonces),
  );
  signed = 0;

  const seed = Buffer.from(TEST_OPERATOR_PRIVATE_KEY, "base64url");
  operatorKey = await crypto.subtle.importKey("pkcs8", Buffer.concat([PKCS8_PREFIX, seed]), { name: "Ed25519" }, false, [
    "sign",
  ]);
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

function opened<T>(outcome: Outcome<T>): T {
  if (outcome.kind !== "success") throw new Error("The store of the test cannot be opened.");
  return outcome.value;
}

/** The state of a grant in a store, or `null` if the store holds no grant for the sender. */
async function stateOf(source: GrantStore, account: string, sender: string): Promise<string | null> {
  const outcome = await source.get(account, sender);
  if (outcome.kind === "failure" && outcome.reason === "not_found") return null;
  if (outcome.kind !== "success") throw new Error("The grant store does not answer.");
  return outcome.value;
}

/** The grants of an account in a store. */
async function grantsOf(source: GrantStore, account: string): Promise<{ sender: string; state: string }[]> {
  const listed = await source.list(account);
  if (listed.kind !== "success") throw new Error("The grant store does not answer.");
  const grants: { sender: string; state: string }[] = [];
  for (const sender of listed.value) {
    const state = await stateOf(source, account, sender);
    if (state !== null) grants.push({ sender, state });
  }
  return grants;
}

/** A grant store over a new record store of the same data directory, as a restart of the gateway opens it. */
async function restarted(): Promise<GrantStore> {
  return openGrantStore(opened(await openRecordStore(dataDir, dataKey)));
}

/** A request that carries the connection token of an account and a valid proof of possession. */
async function tokenRequest(method: string, url: string, account: string): Promise<Request> {
  const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  const proof = await member.proof({ method, url, token }, clock);
  return new Request(url, { method, headers: { authorization: `Bearer ${token}`, dpop: proof } });
}

/**
 * A request that the operator of the fixture environment signs.
 *
 * The signature covers the method, the target URI, the authority and the
 * digest of the body, as RFC 9421 section 2.5 describes it.
 */
async function signedRequest(method: string, url: string, body = ""): Promise<Request> {
  signed += 1;
  const parameters = `;alg="ed25519";created=${NOW};keyid="${TEST_OPERATOR_KEY_ID}";nonce="n-${signed}"`;
  const digest = `sha-256=:${Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))).toString("base64")}:`;
  const target = new URL(url);
  const base = [
    `"@method": ${method}`,
    `"@target-uri": ${target.href}`,
    `"@authority": ${target.host}`,
    `"content-digest": ${digest}`,
    `"@signature-params": ("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
  ].join("\n");
  const signature = await crypto.subtle.sign("Ed25519", operatorKey, new TextEncoder().encode(base));
  return new Request(url, {
    method,
    headers: {
      authorization: `Signature keyid="${TEST_OPERATOR_KEY_ID}"`,
      "content-digest": digest,
      "signature-input": `sig1=("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
      signature: `sig1=:${Buffer.from(signature).toString("base64")}:`,
    },
    body,
  });
}

test("MSG-13: a grant is set and removed at its path", async () => {
  const put = await router.handle(await tokenRequest("PUT", GRANT_URL, "a1"));
  expect(put.status).toBe(200);
  expect(await stateOf(store, "a1", "a2")).toBe("granted");

  // The grant is written before the answer, so a restart of the gateway keeps it.
  expect(await stateOf(await restarted(), "a1", "a2")).toBe("granted");

  const removed = await router.handle(await tokenRequest("DELETE", GRANT_URL, "a1"));
  expect(removed.status).toBe(204);
  expect(await stateOf(store, "a1", "a2")).toBeNull();
  expect(await stateOf(await restarted(), "a1", "a2")).toBeNull();
});

test("MSG-14: a grant request without a credential gets 401", async () => {
  const anonymous = await router.handle(new Request(GRANT_URL, { method: "PUT" }));
  expect(anonymous.status).toBe(401);
  expect(await stateOf(store, "a1", "a2")).toBeNull();

  // The connection token of another account is no credential of the account of the path.
  const other = await router.handle(await tokenRequest("PUT", GRANT_URL, "a2"));
  expect(other.status).toBe(401);
  expect(await stateOf(store, "a1", "a2")).toBeNull();

  const list = await router.handle(new Request(GRANTS_URL));
  expect(list.status).toBe(401);

  // An operator credential is the other credential of a grant request.
  const operator = await router.handle(await signedRequest("PUT", GRANT_URL));
  expect(operator.status).toBe(200);
  expect(await stateOf(store, "a1", "a2")).toBe("granted");

  // Nobody else removes the grant.
  expect((await router.handle(new Request(GRANT_URL, { method: "DELETE" }))).status).toBe(401);
  expect((await router.handle(await tokenRequest("DELETE", GRANT_URL, "a2"))).status).toBe(401);
  expect(await stateOf(store, "a1", "a2")).toBe("granted");
});

test("MSG-15: the account reads its grants", async () => {
  expect((await router.handle(await tokenRequest("PUT", GRANT_URL, "a1"))).status).toBe(200);
  // The grant of another account for a third sender, and the grant of `a1` for a sender with a slash in its name.
  expect((await store.set("a2", "a1", "granted")).ok).toBe(true);
  expect((await store.set("a1", "a3/x", "replied")).ok).toBe(true);

  const answer = await router.handle(await tokenRequest("GET", GRANTS_URL, "a1"));
  expect(answer.status).toBe(200);
  const body = (await answer.json()) as { account: string; grants: { sender: string; state: string }[] };
  expect(body.account).toBe("a1");
  expect(body.grants).toEqual([
    { sender: "a2", state: "granted" },
    { sender: "a3/x", state: "replied" },
  ]);

  // The request of an account reads no grant of another account.
  const foreign = await router.handle(await tokenRequest("GET", GRANTS_URL, "a2"));
  expect(foreign.status).toBe(401);
  expect(await grantsOf(store, "a2")).toEqual([{ sender: "a1", state: "granted" }]);
  expect(await grantsOf(await restarted(), "a1")).toEqual([
    { sender: "a2", state: "granted" },
    { sender: "a3/x", state: "replied" },
  ]);
});
