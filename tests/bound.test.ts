import { afterEach, beforeEach, expect, test } from "bun:test";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { verifyOperatorRequest } from "../src/auth/operator.ts";
import { createRevokedCheck } from "../src/auth/revoked.ts";
import { createTokenCheck, type TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { keyPackageRoutes, openKeyPackagePool, serviceKeyPackages } from "../src/groups/keypackages.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { grantRoutes, openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { openTopicStore, topicRoutes, type TopicStore } from "../src/messaging/topics.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { openRecordStore } from "../src/store/records.ts";
import { openRevocationStore, type RevocationStore } from "../src/store/revocations.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, hashToken, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const ORIGIN = "https://gateway.test";
const PUBLISH_URL = `${ORIGIN}/v1/services/p1/key-packages`;
const DIRECTORY_URL = `${ORIGIN}/v1/accounts/a1/key-packages`;
const TAKE_URL = `${ORIGIN}/v1/accounts/a1/key-packages/kp1/take`;
const GRANT_URL = `${ORIGIN}/v1/accounts/a1/grants/a2`;
const GRANTS_URL = `${ORIGIN}/v1/accounts/a1/grants`;
const TOPIC_URL = `${ORIGIN}/v1/accounts/a1/topics/alerts`;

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
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let member: MemberKey;
let other: MemberKey;
let token: string;
let revocations: RevocationStore;
let dataKey: CryptoKey;
let plain: TokenCheck;
let bound: TokenCheck;
let router: Router;
let grants: GrantStore;
let topics: TopicStore;

beforeEach(async () => {
  clock = manualClock();
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;
  keys = createIssuerKeys(issuer.url, fetch, clock, { alive: true, ready: false, issuerReadable: false });
  expect((await keys.refresh()).ok).toBe(true);

  member = await createMemberKey();
  other = await createMemberKey();
  token = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });

  dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = opened(await openRecordStore(config.dataDir, dataKey));
  revocations = opened(await openRevocationStore(records));
  grants = openGrantStore(records);
  topics = openTopicStore(records);
  const pool = openKeyPackagePool(records);

  // The wiring of the gateway: the bound check around the revocation-aware check of the token.
  plain = createRevokedCheck(createTokenCheck(config, keys, clock), revocations);
  bound = createBoundTokenCheck(plain, clock);
  const nonces = new Set<string>();
  const operator = (request: Request, body: string) => verifyOperatorRequest(request, body, config, clock, nonces);
  router = createRouter();
  serviceKeyPackages(router, pool, bound, plain);
  keyPackageRoutes(router, pool, bound);
  grantRoutes(router, grants, bound, operator);
  topicRoutes(router, topics, bound, operator);
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
});

function opened<T>(outcome: Outcome<T>): T {
  if (outcome.kind !== "success") throw new Error("The store of the test cannot be opened.");
  return outcome.value;
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

/** A request with the connection token of the member and, unless `proof` is `null`, a proof of possession. */
function requestWith(method: string, url: string, proof: string | null, body?: unknown): Request {
  const headers: Record<string, string> = { authorization: `DPoP ${token}` };
  if (proof !== null) headers.dpop = proof;
  return new Request(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/** A valid proof of possession of the member for a request, with the given changes to its claims. */
function proofFor(method: string, url: string, changes: Record<string, unknown> = {}): Promise<string> {
  return member.proof({ method, url, token }, clock, changes);
}

/** The body of a key package of the member, whose leaf carries the connection token as its credential. */
async function keyPackage(id: string): Promise<Record<string, unknown>> {
  const body = {
    id,
    device_id: "d1",
    protocol_version: "mls10",
    cipher_suite: "0x0001",
    leaf: { signature_key: member.jwk.x, credential: token },
  };
  return { ...body, signature: await member.signBytes(new TextEncoder().encode(JSON.stringify(body))) };
}

test("SES-22: a request with a token and no proof is refused", async () => {
  // The bound check itself: a valid connection token without a `DPoP` header is refused.
  const bare = requestWith("POST", PUBLISH_URL, null);
  const missing = expectFailure(await bound(bare), "missing");
  expect(missing.message).toBe("The request has no proof of possession.");
  const empty = new Request(PUBLISH_URL, { method: "POST", headers: { authorization: `DPoP ${token}`, DPoP: "" } });
  expectFailure(await bound(empty), "missing");

  // A valid proof passes and gives the claims of the token.
  const request = requestWith("POST", PUBLISH_URL, await proofFor("POST", PUBLISH_URL));
  const claims = await bound(request);
  expect(claims.ok).toBe(true);
  if (claims.kind !== "success") throw new Error("The result is not a success.");
  expect(claims.value.subject).toBe("a1");
  expect(claims.value.jkt).toBe(member.thumbprint);

  // The check of one request twice gives the same result: the second call is no replay of its own proof.
  expect(await bound(request)).toEqual(claims);
  const twice = await Promise.all([bound(request), bound(request)]);
  expect(twice).toEqual([claims, claims]);

  // A proof that is not valid gives the failure of the proof.
  const claimsOfToken = claims.value;
  for (const [proof, reason] of [
    [await other.sign({ htm: "POST", htu: PUBLISH_URL, iat: NOW, jti: crypto.randomUUID(), ath: await hashToken(token) }), "signature"],
    [await proofFor("POST", PUBLISH_URL, { htm: "GET" }), "claims"],
    [await proofFor("POST", PUBLISH_URL, { htu: `${PUBLISH_URL}?page=2` }), "claims"],
    [await proofFor("POST", PUBLISH_URL, { ath: await hashToken("other") }), "claims"],
    ["not-a-proof", "malformed"],
  ] as const) {
    expectFailure(await bound(requestWith("POST", PUBLISH_URL, proof)), reason);
  }

  // A request whose connection token is not valid gives the failure of the token, whatever its proof.
  const withoutToken = new Request(PUBLISH_URL, { method: "POST", headers: { dpop: await proofFor("POST", PUBLISH_URL) } });
  const absent = expectFailure(await bound(withoutToken), "missing");
  expect(absent.message).toBe("The request has no connection token.");
  expect((await plain(requestWith("POST", PUBLISH_URL, await proofFor("POST", PUBLISH_URL)))).ok).toBe(true);
  expect(claimsOfToken.subject).toBe("a1");

  // The route of the key packages: a publish request, a read of the directory and a take without a proof get 401.
  const packageBody = await keyPackage("kp1");
  expect((await router.handle(requestWith("POST", PUBLISH_URL, null, packageBody))).status).toBe(401);
  expect((await router.handle(requestWith("GET", DIRECTORY_URL, null))).status).toBe(401);
  expect((await router.handle(requestWith("POST", TAKE_URL, null, { device_id: "d1" }))).status).toBe(401);
  expect((await router.handle(requestWith("POST", PUBLISH_URL, await proofFor("POST", PUBLISH_URL), packageBody))).status).toBe(201);
  expect((await router.handle(requestWith("GET", DIRECTORY_URL, await proofFor("GET", DIRECTORY_URL)))).status).toBe(200);
  expect((await router.handle(requestWith("POST", TAKE_URL, await proofFor("POST", TAKE_URL), { device_id: "d1" }))).status).toBe(200);

  // The routes of the grants: a request without a proof gets 401 and changes no grant.
  expect((await router.handle(requestWith("PUT", GRANT_URL, null))).status).toBe(401);
  expect((await router.handle(requestWith("GET", GRANTS_URL, null))).status).toBe(401);
  expect((await router.handle(requestWith("DELETE", GRANT_URL, null))).status).toBe(401);
  expect(opened(await grants.list("a1"))).toEqual([]);
  expect((await router.handle(requestWith("PUT", GRANT_URL, await proofFor("PUT", GRANT_URL)))).status).toBe(200);
  expect(opened(await grants.get("a1", "a2"))).toBe("granted");

  // The routes of the topics: a request without a proof gets 401 and reads no settings.
  expect(opened(await topics.set({ account: "a1", topic: "alerts", ttlSeconds: 3600 }))).toBeUndefined();
  expect((await router.handle(requestWith("GET", TOPIC_URL, null))).status).toBe(401);
  const answer = await router.handle(requestWith("GET", TOPIC_URL, await proofFor("GET", TOPIC_URL)));
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ account: "a1", topic: "alerts", ttl_seconds: 3600 });

  // A revoked account is refused by the wrapped check, with a valid proof as well.
  expect((await revocations.add("a1")).ok).toBe(true);
  expectFailure(await bound(requestWith("POST", PUBLISH_URL, await proofFor("POST", PUBLISH_URL))), "revoked");
  expect((await router.handle(requestWith("GET", TOPIC_URL, await proofFor("GET", TOPIC_URL)))).status).toBe(401);
});

test("SES-21: a repeated proof is refused on a route", async () => {
  // The same proof on two requests of a grant route: the second request gets 401.
  const grant = await proofFor("PUT", GRANT_URL);
  expect((await router.handle(requestWith("PUT", GRANT_URL, grant))).status).toBe(200);
  const repeated = await router.handle(requestWith("PUT", GRANT_URL, grant));
  expect(repeated.status).toBe(401);
  expect((await repeated.json()) as { status: number }).toMatchObject({ status: 401 });

  // A new proof with the same `jti` 30 seconds later is a replay as well, and another `jti` passes.
  clock.advance(30);
  const jti = crypto.randomUUID();
  expect((await router.handle(requestWith("PUT", GRANT_URL, await proofFor("PUT", GRANT_URL, { jti })))).status).toBe(200);
  expect((await router.handle(requestWith("PUT", GRANT_URL, await proofFor("PUT", GRANT_URL, { jti })))).status).toBe(401);
  expect((await router.handle(requestWith("PUT", GRANT_URL, await proofFor("PUT", GRANT_URL)))).status).toBe(200);

  // The same proof on two requests of the route of the key packages: the second request gets 401.
  const publish = await proofFor("POST", PUBLISH_URL);
  expect((await router.handle(requestWith("POST", PUBLISH_URL, publish, await keyPackage("kp1")))).status).toBe(201);
  expect((await router.handle(requestWith("POST", PUBLISH_URL, publish, await keyPackage("kp2")))).status).toBe(401);
  expect((await router.handle(requestWith("POST", PUBLISH_URL, await proofFor("POST", PUBLISH_URL), await keyPackage("kp2")))).status).toBe(201);

  // The `jti` is used until 60 seconds after its use: 60 seconds after the use it is a replay, 61 seconds after it is free.
  clock.advance(60);
  expect((await router.handle(requestWith("PUT", GRANT_URL, await proofFor("PUT", GRANT_URL, { jti })))).status).toBe(401);
  clock.advance(1);
  expect((await router.handle(requestWith("PUT", GRANT_URL, await proofFor("PUT", GRANT_URL, { jti })))).status).toBe(200);
});

test("SES-22: a key package whose credential has no proof is accepted", async () => {
  // The credential of the leaf is a token as a document: the plain check verifies it, and the key package is accepted.
  const accepted = await router.handle(requestWith("POST", PUBLISH_URL, await proofFor("POST", PUBLISH_URL), await keyPackage("kp1")));
  expect(accepted.status).toBe(201);

  const directory = await router.handle(requestWith("GET", DIRECTORY_URL, await proofFor("GET", DIRECTORY_URL)));
  expect(directory.status).toBe(200);
  const entries = (await directory.json()) as { id: string; leaf: string }[];
  expect(entries.map((entry) => entry.id)).toEqual(["kp1"]);
  // The record of the key package holds no connection token.
  expect(JSON.stringify(entries)).not.toContain(token);

  // A route that takes the credential with the bound check refuses it: the synthetic request of the credential has no proof.
  const withoutPlainCheck = createRouter();
  const records = opened(await openRecordStore(config.dataDir, dataKey));
  serviceKeyPackages(withoutPlainCheck, openKeyPackagePool(records), createBoundTokenCheck(plain, clock));
  const refused = await withoutPlainCheck.handle(
    requestWith("POST", PUBLISH_URL, await proofFor("POST", PUBLISH_URL), await keyPackage("kp2")),
  );
  expect(refused.status).toBe(403);
  expect((await refused.json()) as { title: string }).toMatchObject({ title: "Unbound credential" });
});
