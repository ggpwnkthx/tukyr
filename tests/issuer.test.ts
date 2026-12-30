import { afterEach, expect, test } from "bun:test";
import type { webcrypto } from "node:crypto";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import type { Clock } from "../src/clock.ts";
import type { Readiness } from "../src/http/answers.ts";
import type { Failure, Outcome } from "../src/result.ts";

const AUTHORIZATION_SERVER = "/.well-known/oauth-authorization-server";
const OPENID_CONFIGURATION = "/.well-known/openid-configuration";
const KEYS = "/keys.json";

/** A clock that only a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

function manualClock(): ManualClock {
  let now = 1_700_000_000;
  return {
    now(): number {
      return now;
    },
    advance(seconds: number): void {
      now += seconds;
    },
  };
}

/** A test issuer that records the path of every request. */
interface TestIssuer {
  /** The address of the issuer, without a trailing slash. */
  url: string;
  requests: string[];
  /** Answers a path with a JSON document. */
  serve(path: string, document: unknown): void;
  /** Answers a path with status 404. */
  absent(path: string): void;
  /** Answers no request, like an address that does not answer. */
  close(): void;
}

const servers: Bun.Server<unknown>[] = [];

function createTestIssuer(): TestIssuer {
  const requests: string[] = [];
  const routes = new Map<string, () => Response>();
  const server = Bun.serve({
    port: 0,
    fetch(request: Request): Response {
      const path = new URL(request.url).pathname;
      requests.push(path);
      const route = routes.get(path);
      return route === undefined ? new Response(null, { status: 404 }) : route();
    },
  });
  servers.push(server);

  return {
    url: server.url.origin,
    requests,
    serve(path: string, document: unknown): void {
      routes.set(path, () => Response.json(document));
    },
    absent(path: string): void {
      routes.set(path, () => new Response(null, { status: 404 }));
    },
    close(): void {
      server.stop(true);
    },
  };
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A key pair of the test issuer: an ES256 key with its identifier. */
interface TestKey {
  kid: string;
  jwk: webcrypto.JsonWebKey & { kid: string };
  privateKey: CryptoKey;
}

async function createTestKey(kid: string): Promise<TestKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = { ...publicJwk, kid, alg: "ES256", use: "sig" };
  return { kid, jwk, privateKey: pair.privateKey };
}

const DATA = new TextEncoder().encode("header.payload");

/** Tells whether the key verifies a signature that the private key of the pair made. */
async function verifies(key: CryptoKey, testKey: TestKey): Promise<boolean> {
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, testKey.privateKey, DATA);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, DATA);
}

function createKeys(issuer: TestIssuer, clock: Clock): { keys: IssuerKeys; readiness: Readiness } {
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  return { keys: createIssuerKeys(issuer.url, fetch, clock, readiness), readiness };
}

function count(requests: string[], path: string): number {
  return requests.filter((request) => request === path).length;
}

function expectFailure<T>(outcome: Outcome<T>): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  return outcome;
}

test("SES-14: the JWKS address comes from the authorization server metadata", async () => {
  const issuer = createTestIssuer();
  const key = await createTestKey("key-1");
  issuer.serve(AUTHORIZATION_SERVER, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(KEYS, { keys: [key.jwk] });
  const { keys, readiness } = createKeys(issuer, manualClock());

  expect((await keys.refresh()).ok).toBe(true);
  expect(issuer.requests).toEqual([AUTHORIZATION_SERVER, KEYS]);

  const found = await keys.keys(key.kid);
  expect(found.ok).toBe(true);
  if (!found.ok) return;
  expect(found.value).toHaveLength(1);
  const publicKey = found.value[0];
  expect(publicKey).toBeDefined();
  if (publicKey === undefined) return;
  expect(await verifies(publicKey, key)).toBe(true);

  expect(keys.readable()).toBe(true);
  expect(readiness.issuerReadable).toBe(true);
  // The key is known, so the client reads nothing more.
  expect(issuer.requests).toHaveLength(2);
});

test("SES-15: the OpenID Connect document is the fallback", async () => {
  const issuer = createTestIssuer();
  const key = await createTestKey("key-1");
  issuer.absent(AUTHORIZATION_SERVER);
  issuer.serve(OPENID_CONFIGURATION, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(KEYS, { keys: [key.jwk] });
  const { keys, readiness } = createKeys(issuer, manualClock());

  expect((await keys.refresh()).ok).toBe(true);
  expect(issuer.requests).toEqual([AUTHORIZATION_SERVER, OPENID_CONFIGURATION, KEYS]);

  const found = await keys.keys(key.kid);
  expect(found.ok).toBe(true);
  if (!found.ok) return;
  const publicKey = found.value[0];
  expect(publicKey).toBeDefined();
  if (publicKey === undefined) return;
  expect(await verifies(publicKey, key)).toBe(true);
  expect(keys.readable()).toBe(true);
  expect(readiness.issuerReadable).toBe(true);
});

test("SES-16: the keys are read again after an hour", async () => {
  const issuer = createTestIssuer();
  const key = await createTestKey("key-1");
  issuer.serve(AUTHORIZATION_SERVER, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(KEYS, { keys: [key.jwk] });
  const clock = manualClock();
  const { keys, readiness } = createKeys(issuer, clock);

  expect((await keys.refresh()).ok).toBe(true);
  expect(count(issuer.requests, KEYS)).toBe(1);

  clock.advance(3599);
  await keys.sweep();
  expect(count(issuer.requests, KEYS)).toBe(1);

  clock.advance(1);
  await keys.sweep();
  expect(count(issuer.requests, KEYS)).toBe(2);

  const found = await keys.keys(key.kid);
  expect(found.ok).toBe(true);
  if (!found.ok) return;
  expect(found.value).toHaveLength(1);
  expect(keys.readable()).toBe(true);
  expect(readiness.issuerReadable).toBe(true);
});

test("SES-17: an unknown key identifier reads the keys again", async () => {
  const issuer = createTestIssuer();
  const first = await createTestKey("key-1");
  const second = await createTestKey("key-2");
  issuer.serve(AUTHORIZATION_SERVER, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(KEYS, { keys: [first.jwk] });
  const clock = manualClock();
  const { keys } = createKeys(issuer, clock);

  expect((await keys.refresh()).ok).toBe(true);
  expect(count(issuer.requests, KEYS)).toBe(1);

  // The issuer rotates its key one minute after the last read.
  clock.advance(60);
  issuer.serve(KEYS, { keys: [second.jwk] });
  const found = await keys.keys(second.kid);
  expect(count(issuer.requests, KEYS)).toBe(2);
  expect(found.ok).toBe(true);
  if (!found.ok) return;
  expect(found.value).toHaveLength(1);
  const publicKey = found.value[0];
  expect(publicKey).toBeDefined();
  if (publicKey === undefined) return;
  expect(await verifies(publicKey, second)).toBe(true);

  // An identifier that the issuer still does not know is answered from the
  // keys of the last read: that read is less than 30 seconds old, so the
  // client makes no request and gives an empty list.
  const unknown = await keys.keys("key-3");
  expect(count(issuer.requests, KEYS)).toBe(2);
  expect(unknown.ok).toBe(true);
  if (!unknown.ok) return;
  expect(unknown.value).toEqual([]);
});

test("SES-18 GTW-11: unreadable metadata gives a failure and no readiness", async () => {
  const issuer = createTestIssuer();
  const key = await createTestKey("key-1");
  issuer.serve(AUTHORIZATION_SERVER, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(KEYS, { keys: [key.jwk] });
  const { keys, readiness } = createKeys(issuer, manualClock());

  expect((await keys.refresh()).ok).toBe(true);
  expect(keys.readable()).toBe(true);
  expect(readiness.issuerReadable).toBe(true);

  // The issuer answers 404 for both documents.
  issuer.absent(AUTHORIZATION_SERVER);
  issuer.absent(OPENID_CONFIGURATION);
  const outcome = expectFailure(await keys.refresh());
  expect(outcome.reason).toBe("unreadable");
  expect(outcome.message).toBe("The metadata of the token issuer cannot be read.");
  expect(keys.readable()).toBe(false);
  expect(readiness.issuerReadable).toBe(false);

  // The client keeps no key of the first read. The last read attempt is less
  // than 30 seconds old, so `keys` makes no request and gives the failure of
  // that read.
  const found = expectFailure(await keys.keys(key.kid));
  expect(found.reason).toBe("unreadable");
  expect(found.message).toBe("The metadata of the token issuer cannot be read.");
  expect(count(issuer.requests, KEYS)).toBe(1);
  expect(readiness.issuerReadable).toBe(false);

  // A second call inside the window makes no request either.
  const second = expectFailure(await keys.keys(key.kid));
  expect(second.reason).toBe("unreadable");
  expect(second.message).toBe("The metadata of the token issuer cannot be read.");
  expect(count(issuer.requests, KEYS)).toBe(1);
  expect(readiness.issuerReadable).toBe(false);

  // An issuer that does not answer gives the same failure.
  issuer.close();
  const stopped = expectFailure(await keys.refresh());
  expect(stopped.reason).toBe("unreadable");
  expect(stopped.message).toBe("The metadata of the token issuer cannot be read.");
  expect(keys.readable()).toBe(false);
  expect(readiness.issuerReadable).toBe(false);
});

test("SES-17: an unknown key identifier inside 30 seconds makes no request", async () => {
  const issuer = createTestIssuer();
  const key = await createTestKey("key-1");
  issuer.serve(AUTHORIZATION_SERVER, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(KEYS, { keys: [key.jwk] });
  const clock = manualClock();
  const { keys, readiness } = createKeys(issuer, clock);

  expect((await keys.refresh()).ok).toBe(true);
  expect(issuer.requests).toEqual([AUTHORIZATION_SERVER, KEYS]);

  // Two tokens with identifiers that the issuer does not know arrive ten
  // seconds after the read.
  clock.advance(10);
  for (const kid of ["key-2", "key-3"]) {
    const unknown = await keys.keys(kid);
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) return;
    expect(unknown.value).toEqual([]);
  }
  // The client made no request to the issuer.
  expect(issuer.requests).toEqual([AUTHORIZATION_SERVER, KEYS]);

  // The known key is still returned, and it reads nothing more.
  const found = await keys.keys(key.kid);
  expect(found.ok).toBe(true);
  if (!found.ok) return;
  expect(found.value).toHaveLength(1);
  const publicKey = found.value[0];
  expect(publicKey).toBeDefined();
  if (publicKey === undefined) return;
  expect(await verifies(publicKey, key)).toBe(true);
  expect(issuer.requests).toEqual([AUTHORIZATION_SERVER, KEYS]);
  expect(keys.readable()).toBe(true);
  expect(readiness.issuerReadable).toBe(true);

  // 30 seconds after the last read attempt an unknown identifier reads the
  // keys again.
  clock.advance(20);
  const later = await keys.keys("key-4");
  expect(count(issuer.requests, KEYS)).toBe(2);
  expect(later.ok).toBe(true);
  if (!later.ok) return;
  expect(later.value).toEqual([]);
});

test("SES-18: metadata of another issuer is refused", async () => {
  const issuer = createTestIssuer();
  const key = await createTestKey("key-1");
  issuer.serve(AUTHORIZATION_SERVER, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(KEYS, { keys: [key.jwk] });
  const { keys, readiness } = createKeys(issuer, manualClock());

  expect((await keys.refresh()).ok).toBe(true);
  expect(keys.readable()).toBe(true);
  expect(readiness.issuerReadable).toBe(true);

  // The authorization server metadata names another issuer. Its `jwks_uri`
  // is not read, and the client reads no other document.
  issuer.serve(AUTHORIZATION_SERVER, { issuer: "https://another.issuer.example", jwks_uri: `${issuer.url}${KEYS}` });
  issuer.serve(OPENID_CONFIGURATION, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  const outcome = expectFailure(await keys.refresh());
  expect(outcome.reason).toBe("unreadable");
  expect(outcome.message).toBe("The metadata of the token issuer cannot be read.");
  expect(keys.readable()).toBe(false);
  expect(readiness.issuerReadable).toBe(false);
  expect(issuer.requests).toEqual([AUTHORIZATION_SERVER, KEYS, AUTHORIZATION_SERVER]);

  // The client keeps no key of the first read: inside the window `keys`
  // makes no request and gives the failure of the last read.
  const found = expectFailure(await keys.keys(key.kid));
  expect(found.reason).toBe("unreadable");
  expect(found.message).toBe("The metadata of the token issuer cannot be read.");
  expect(issuer.requests).toHaveLength(3);

  // The OpenID Connect document is refused in the same way if it names
  // another issuer.
  issuer.absent(AUTHORIZATION_SERVER);
  issuer.serve(OPENID_CONFIGURATION, { issuer: "https://another.issuer.example", jwks_uri: `${issuer.url}${KEYS}` });
  const other = expectFailure(await keys.refresh());
  expect(other.reason).toBe("unreadable");
  expect(other.message).toBe("The metadata of the token issuer cannot be read.");
  expect(keys.readable()).toBe(false);
  expect(readiness.issuerReadable).toBe(false);
  expect(count(issuer.requests, OPENID_CONFIGURATION)).toBe(1);
  expect(count(issuer.requests, KEYS)).toBe(1);

  // A document without the `issuer` member is refused as well.
  issuer.serve(OPENID_CONFIGURATION, { jwks_uri: `${issuer.url}${KEYS}` });
  const without = expectFailure(await keys.refresh());
  expect(without.reason).toBe("unreadable");
  expect(without.message).toBe("The metadata of the token issuer cannot be read.");
  expect(keys.readable()).toBe(false);
  expect(readiness.issuerReadable).toBe(false);
  expect(count(issuer.requests, OPENID_CONFIGURATION)).toBe(2);
  expect(count(issuer.requests, KEYS)).toBe(1);

  // The client still reads the keys of a document of its own issuer.
  issuer.serve(OPENID_CONFIGURATION, { issuer: issuer.url, jwks_uri: `${issuer.url}${KEYS}` });
  expect((await keys.refresh()).ok).toBe(true);
  expect(keys.readable()).toBe(true);
  expect(readiness.issuerReadable).toBe(true);
  expect(count(issuer.requests, KEYS)).toBe(2);
});

