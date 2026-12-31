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
import type { Outcome } from "../src/result.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { messageExpiry, openTopicStore, topicRoutes, type TopicSettings, type TopicStore } from "../src/messaging/topics.ts";
import {
  createTestEnv,
  TEST_DATA_KEY,
  TEST_OPERATOR_KEY_ID,
  TEST_OPERATOR_PRIVATE_KEY,
  type TestEnv,
} from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const TOPIC_URL = `${ORIGIN}/v1/accounts/a1/topics/alerts`;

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
let store: TopicStore;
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

  directory = mkdtempSync(join(tmpdir(), "tukyr-topics-"));
  dataDir = join(directory, "data");
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = opened(await openRecordStore(dataDir, dataKey));
  store = openTopicStore(records);
  router = createRouter();
  nonces = new Set<string>();
  // The routes take the check of the gateway: the token check that demands a proof of possession.
  topicRoutes(router, store, createBoundTokenCheck(check, clock), (request, body) =>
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

/** The settings of a topic in a store, or `null` if the store holds no settings for the topic. */
async function settingsOf(source: TopicStore, account: string, topic: string): Promise<TopicSettings | null> {
  const outcome = await source.get(account, topic);
  if (outcome.kind === "failure" && outcome.reason === "not_found") return null;
  if (outcome.kind !== "success") throw new Error("The topic store does not answer.");
  return outcome.value;
}

/** A topic store over a new record store of the same data directory, as a restart of the gateway opens it. */
async function restarted(): Promise<TopicStore> {
  return openTopicStore(opened(await openRecordStore(dataDir, dataKey)));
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
async function signedRequest(method: string, url: string, body: string): Promise<Request> {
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

/** The answer of the route for topic settings to a `PUT` request of an operator with the given body. */
async function putSettings(body: string): Promise<Response> {
  return router.handle(await signedRequest("PUT", TOPIC_URL, body));
}

test("MSG-20 MSG-21: topic settings need an operator credential", async () => {
  const answer = await putSettings('{"ttl_seconds":3600}');
  expect(answer.status).toBe(200);
  expect(await settingsOf(store, "a1", "alerts")).toEqual({ account: "a1", topic: "alerts", ttlSeconds: 3600 });

  // The settings are written before the answer, so a restart of the gateway keeps them.
  expect(await settingsOf(await restarted(), "a1", "alerts")).toEqual({ account: "a1", topic: "alerts", ttlSeconds: 3600 });

  const anonymous = await router.handle(new Request(TOPIC_URL, { method: "PUT", body: '{"ttl_seconds":3600}' }));
  expect(anonymous.status).toBe(401);

  // The connection token of the account is no operator credential.
  const member = await router.handle(
    new Request(TOPIC_URL, {
      method: "PUT",
      body: '{"ttl_seconds":60}',
      headers: { authorization: (await tokenRequest("PUT", TOPIC_URL, "a1")).headers.get("authorization") ?? "" },
    }),
  );
  expect(member.status).toBe(401);
  expect(await settingsOf(store, "a1", "alerts")).toEqual({ account: "a1", topic: "alerts", ttlSeconds: 3600 });
});

test("MSG-22: a lifetime above 7 days gets 400", async () => {
  const answer = await putSettings('{"ttl_seconds":604801}');
  expect(answer.status).toBe(400);
  expect(await answer.json()).toEqual({
    type: "about:blank",
    title: "Invalid lifetime",
    status: 400,
    detail: "The lifetime of a topic is at most 7 days.",
  });
  expect(await settingsOf(store, "a1", "alerts")).toBeNull();

  // 7 days is the largest lifetime, and a body without a whole number of seconds is no lifetime.
  expect((await putSettings('{"ttl_seconds":604800}')).status).toBe(200);
  expect((await putSettings('{"ttl_seconds":0}')).status).toBe(400);
  expect((await putSettings('{"ttl_seconds":"3600"}')).status).toBe(400);
  expect((await putSettings("{}")).status).toBe(400);
  expect((await putSettings("not json")).status).toBe(400);
  expect(await settingsOf(store, "a1", "alerts")).toEqual({ account: "a1", topic: "alerts", ttlSeconds: 604800 });
});

test("MSG-20: the account reads the settings of its topic", async () => {
  expect((await putSettings('{"ttl_seconds":3600}')).status).toBe(200);

  const answer = await router.handle(await tokenRequest("GET", TOPIC_URL, "a1"));
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ account: "a1", topic: "alerts", ttl_seconds: 3600 });

  // The request of an account reads no settings of another account, and a topic without settings has none.
  expect((await router.handle(await tokenRequest("GET", TOPIC_URL, "a2"))).status).toBe(401);
  expect((await router.handle(new Request(TOPIC_URL))).status).toBe(401);
  const missing = await router.handle(await tokenRequest("GET", `${ORIGIN}/v1/accounts/a1/topics/other`, "a1"));
  expect(missing.status).toBe(404);
  expect(await settingsOf(store, "a1", "other")).toBeNull();

  // The lifetime of a message is the lifetime of its topic, or the shorter time to live of the sender.
  const settings = { account: "a1", topic: "alerts", ttlSeconds: 3600 };
  expect(messageExpiry(settings, null, NOW)).toBe(NOW + 3600);
  expect(messageExpiry(settings, 60, NOW)).toBe(NOW + 60);
  expect(messageExpiry(settings, 7200, NOW)).toBe(NOW + 3600);
  expect(messageExpiry(null, null, NOW)).toBe(NOW + 86400);
  expect(messageExpiry(null, 60, NOW)).toBe(NOW + 60);

  // The expiry time is never before the time of the call.
  expect(messageExpiry(settings, 0, NOW)).toBe(NOW);
  expect(messageExpiry(settings, -60, NOW)).toBe(NOW);
  expect(messageExpiry(null, -1, NOW)).toBe(NOW);
  expect(messageExpiry({ account: "a1", topic: "alerts", ttlSeconds: -1 }, null, NOW)).toBe(NOW);
  expect(messageExpiry(settings, Number.NaN, NOW)).toBe(NOW);
  expect(messageExpiry(settings, Number.NEGATIVE_INFINITY, NOW)).toBe(NOW);
});
