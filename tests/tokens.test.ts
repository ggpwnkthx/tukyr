import { afterEach, beforeEach, expect, test } from "bun:test";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck, verifyToken } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, tokenAnswerHeaders } from "../src/http/router.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;
const REQUEST_URL = "https://gateway.test/v1/devices";
const THUMBPRINT = "c2h0dW1wcmludC1vZi10aGUta2V5LW9mLXRoZS1tZW1iZXI";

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
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
});

/** The claims of a valid token of account `a1`. */
function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: THUMBPRINT }, ...overrides };
}

/** A request that carries a connection token in its `Authorization` header. */
function requestWith(token: string, scheme = "Bearer"): Request {
  return new Request(REQUEST_URL, { headers: { authorization: `${scheme} ${token}` } });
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

/** The header of a token, with the given changes. */
function withHeader(token: string, changes: Record<string, unknown>): string {
  const parts = token.split(".");
  const header: unknown = JSON.parse(Buffer.from(parts[0] ?? "", "base64url").toString("utf8"));
  if (typeof header !== "object" || header === null) throw new Error("The header of the token is not an object.");
  const changed = { ...header, ...changes };
  return [encode(changed), ...parts.slice(1)].join(".");
}

/** A token whose signature differs from the signature of the token. */
function withChangedSignature(token: string): string {
  const parts = token.split(".");
  const signature = Buffer.from(parts[2] ?? "", "base64url");
  const last = signature.length - 1;
  signature[last] = (signature[last] ?? 0) ^ 0xff;
  return [parts[0], parts[1], signature.toString("base64url")].join(".");
}

test("SES-8: a malformed token is refused", async () => {
  const token = await issuer.token(validClaims());
  const [header, payload, signature] = token.split(".");

  const twoParts = expectFailure(await verifyToken(`${header}.${payload}`, config, keys, clock), "malformed");
  expect(twoParts.message).toBe("The connection token is not a JSON Web Token.");

  // A token that is not three base64url parts, or whose parts are not JSON objects.
  const malformed = [
    "",
    "not-a-token",
    `${header}.${payload}.${signature}.${signature}`,
    `${header}.${payload}.`,
    `.${payload}.${signature}`,
    `${header}.${payload}.${signature}!`,
    `${header}.${payload}.${signature}=`,
    `${encode("not json")}.${payload}.${signature}`,
  ];
  for (const value of malformed) {
    expectFailure(await verifyToken(value, config, keys, clock), "malformed");
  }

  // A payload that is not a JSON object is refused, and it is read only after
  // the signature is checked: a changed payload fails the signature first.
  for (const value of [`${header}.${encode("not json")}.${signature}`, `${header}.${encode([1, 2])}.${signature}`]) {
    expectFailure(await verifyToken(value, config, keys, clock), "signature");
  }

  // An expired token, and a token that is not yet valid.
  const expired = await issuer.token(validClaims({ iat: NOW - 3600, exp: NOW }));
  expectFailure(await verifyToken(expired, config, keys, clock), "expired");
  const early = await issuer.token(validClaims({ nbf: NOW + 1 }));
  expectFailure(await verifyToken(early, config, keys, clock), "not_yet_valid");

  // The token is valid until its last second.
  clock.advance(3599);
  expectClaims(await verifyToken(token, config, keys, clock));
  clock.advance(1);
  expectFailure(await verifyToken(token, config, keys, clock), "expired");

  // The check of a request reads the token of the `Authorization` header.
  const check = createTokenCheck(config, keys, clock);
  const missing = expectFailure(await check(new Request(REQUEST_URL)), "missing");
  expect(missing.message).toBe("The request has no connection token.");
  expectFailure(await check(new Request(REQUEST_URL, { headers: { authorization: "Basic dXNlcjpwYXNz" } })), "missing");

  const issued = clock.now();
  const fresh = await issuer.token(validClaims());
  expect(expectClaims(await check(requestWith(fresh)))).toEqual({
    subject: "a1",
    audience: "tukyr",
    scopes: ["tukyr"],
    expiresAt: issued + 3600,
    notBefore: issued,
    jkt: THUMBPRINT,
  });
  expect(expectClaims(await check(requestWith(fresh, "DPoP"))).subject).toBe("a1");
  expect(expectClaims(await check(requestWith(fresh, ""))).subject).toBe("a1");
});

test("SES-9: a wrong signature or issuer is refused", async () => {
  const otherIssuer = expectFailure(
    await verifyToken(await issuer.token(validClaims({ iss: "https://other.example" })), config, keys, clock),
    "issuer",
  );
  expect(otherIssuer.message).toBe("The issuer of the connection token is not the configured issuer.");

  const changed = withChangedSignature(await issuer.token(validClaims()));
  const wrong = expectFailure(await verifyToken(changed, config, keys, clock), "signature");
  expect(wrong.message).toBe("The signature of the connection token is not valid.");

  // A token that the key of another test issuer signed, and a token of an unknown key identifier.
  const other = await createTestIssuer(clock);
  try {
    expectFailure(await verifyToken(await other.token(validClaims()), config, keys, clock), "signature");
  } finally {
    await other.close();
  }
  const unknownKey = withHeader(await issuer.token(validClaims()), { kid: "other-key" });
  expectFailure(await verifyToken(unknownKey, config, keys, clock), "signature");
  const noKey = withHeader(await issuer.token(validClaims()), { kid: undefined });
  expectFailure(await verifyToken(noKey, config, keys, clock), "signature");

  // The test issuer signs no token that names an issuer outside the reserved domains.
  await expect(issuer.token(validClaims({ iss: "https://issuer.example.com" }))).rejects.toThrow("real issuer");

  // The audience, the algorithm and the type.
  expectFailure(await verifyToken(await issuer.token(validClaims({ aud: "other" })), config, keys, clock), "audience");
  expectFailure(await verifyToken(await issuer.token(validClaims({ aud: ["other"] })), config, keys, clock), "audience");
  const token = await issuer.token(validClaims({ aud: ["other", "tukyr"] }));
  expect(expectClaims(await verifyToken(token, config, keys, clock)).audience).toBe("tukyr");

  for (const alg of ["none", "HS256", "RS256", "ES384"]) {
    const otherAlgorithm = withHeader(await issuer.token(validClaims()), { alg });
    expectFailure(await verifyToken(otherAlgorithm, config, keys, clock), "algorithm");
  }
  const otherType = withHeader(await issuer.token(validClaims()), { typ: "JWT" });
  expectFailure(await verifyToken(otherType, config, keys, clock), "type");
  const noType = withHeader(await issuer.token(validClaims()), { typ: undefined });
  expectFailure(await verifyToken(noType, config, keys, clock), "type");

  // A token that a permitted algorithm names is refused when the issuer cannot be read.
  const unreadable: IssuerKeys = {
    keys: async () => ({ kind: "failure", ok: false, reason: "unreadable", message: "The metadata of the token issuer cannot be read." }),
    refresh: async () => ({ kind: "failure", ok: false, reason: "unreadable", message: "The metadata of the token issuer cannot be read." }),
    sweep: async () => undefined,
    readable: () => false,
  };
  expectFailure(await verifyToken(await issuer.token(validClaims()), config, unreadable, clock), "unreadable");
});

test("SES-10: a token without the configured scope is refused", async () => {
  const refused = expectFailure(
    await verifyToken(await issuer.token(validClaims({ scope: "other" })), config, keys, clock),
    "scope",
  );
  expect(refused.message).toBe("The scope of the connection token does not contain the configured scope.");

  for (const scope of [undefined, "", "other.scope", ["other"], 7]) {
    expectFailure(await verifyToken(await issuer.token(validClaims({ scope })), config, keys, clock), "scope");
  }

  // The scope of a token is a string of words or a list of strings.
  const words = await issuer.token(validClaims({ scope: "openid other tukyr" }));
  expect(expectClaims(await verifyToken(words, config, keys, clock)).scopes).toEqual(["openid", "other", "tukyr"]);
  const list = await issuer.token(validClaims({ scope: ["other", "tukyr"] }));
  expect(expectClaims(await verifyToken(list, config, keys, clock)).scopes).toEqual(["other", "tukyr"]);
});

test("SES-11: a token with a long lifetime is refused", async () => {
  const long = await issuer.token(validClaims({ iat: NOW, exp: NOW + 3601 }));
  const refused = expectFailure(await verifyToken(long, config, keys, clock), "lifetime");
  expect(refused.message).toBe("The lifetime of the connection token is longer than the configured maximum.");

  const atLimit = await issuer.token(validClaims({ iat: NOW, exp: NOW + 3600 }));
  expect(expectClaims(await verifyToken(atLimit, config, keys, clock)).expiresAt).toBe(NOW + 3600);

  // The maximum is the setting of the configuration.
  const shorter = { ...config, tokenMaxLifetimeSeconds: 600 };
  const tooLong = await issuer.token(validClaims({ iat: NOW, exp: NOW + 601 }));
  expectFailure(await verifyToken(tooLong, shorter, keys, clock), "lifetime");
  const short = await issuer.token(validClaims({ iat: NOW, exp: NOW + 600 }));
  expectClaims(await verifyToken(short, shorter, keys, clock));
});

test("SES-12: a token without a cnf claim is refused", async () => {
  const without = await issuer.token(validClaims({ cnf: undefined }));
  const refused = expectFailure(await verifyToken(without, config, keys, clock), "unbound");
  expect(refused.message).toBe("The connection token is not bound to a key.");

  for (const cnf of [{}, { jkt: "" }, { jkt: 7 }, { "x5t#S256": THUMBPRINT }, "jkt", [THUMBPRINT], null]) {
    expectFailure(await verifyToken(await issuer.token(validClaims({ cnf })), config, keys, clock), "unbound");
  }

  const bound = await issuer.token(validClaims({ cnf: { jkt: THUMBPRINT, "x5t#S256": "other" } }));
  expect(expectClaims(await verifyToken(bound, config, keys, clock)).jkt).toBe(THUMBPRINT);
});

test("SES-13: without an issuer every token is refused", async () => {
  const without = createTestEnv({ OIDC_ISSUER: undefined });
  try {
    const loaded = loadConfig(without.env);
    if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
    const unconfigured = loaded.value;
    expect(unconfigured.oidcIssuer).toBe("");

    // The keys of no issuer are read for a token of a gateway without an issuer.
    const unread: IssuerKeys = {
      keys: async () => {
        throw new Error("The keys of an issuer are read.");
      },
      refresh: async () => {
        throw new Error("The keys of an issuer are read.");
      },
      sweep: async () => undefined,
      readable: () => false,
    };

    const token = await issuer.token(validClaims());
    const refused = expectFailure(await verifyToken(token, unconfigured, unread, clock), "no_issuer");
    expect(refused.message).toBe("The gateway has no token issuer.");
    expectFailure(await verifyToken("not-a-token", unconfigured, unread, clock), "no_issuer");

    const check = createTokenCheck(unconfigured, unread, clock);
    expectFailure(await check(requestWith(token)), "no_issuer");
  } finally {
    without.cleanup();
  }
});

test("GTW-38: an answer to a token request has no-store", async () => {
  expect(tokenAnswerHeaders(new Request(REQUEST_URL, { headers: { authorization: "Bearer token" } }))).toEqual({
    "cache-control": "no-store",
  });
  expect(tokenAnswerHeaders(new Request(REQUEST_URL))).toEqual({});

  // The router adds the header to every answer to a request that carries the header.
  const router = createRouter();
  router.add("POST", "/v1/devices", async () => new Response(null, { status: 201 }));
  router.add("GET", "/v1/devices", async () => new Response(null, { status: 429 }));
  const authorized = { authorization: "Bearer token" };

  const created = await router.handle(new Request(REQUEST_URL, { method: "POST", headers: authorized }));
  expect(created.status).toBe(201);
  expect(created.headers.get("cache-control")).toBe("no-store");

  const limited = await router.handle(new Request(REQUEST_URL, { headers: authorized }));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("1");
  expect(limited.headers.get("cache-control")).toBe("no-store");

  const unknown = await router.handle(new Request("https://gateway.test/v1/unknown", { headers: authorized }));
  expect(unknown.status).toBe(404);
  expect(unknown.headers.get("cache-control")).toBe("no-store");

  const anonymous = await router.handle(new Request(REQUEST_URL, { method: "POST" }));
  expect(anonymous.status).toBe(201);
  expect(anonymous.headers.get("cache-control")).toBeNull();
});
