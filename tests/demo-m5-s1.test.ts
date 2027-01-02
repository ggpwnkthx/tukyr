/**
 * The safety number and the demonstration of the trust between two persons.
 *
 * The first test computes the safety number on two clients that traded one
 * link. The other tests run `runTrustDemo` of `scripts/demo-m5-s1.ts`, which
 * trades one link through a gateway on the loopback interface, and check the
 * lines that it writes and what its log holds.
 */

import { expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { runTrustDemo } from "../scripts/demo-m5-s1.ts";
import { openContactBook, safetyNumber, type Contact, type ContactBook } from "../src/client/contacts.ts";
import { loadIdentity, type Identity } from "../src/client/identity.ts";
import { createInviteLink, openAcceptance, parseInviteLink, sealAcceptance } from "../src/client/invites.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import type { Outcome } from "../src/result.ts";

const ORIGIN = "https://gateway.test";

/**
 * A fixed safety number, computed outside of this project.
 *
 * The identity key of `a1` is the 32 bytes 0 to 31 and the identity key of `a2` is the 32 bytes 32 to 63. The number was computed with the SHA-512 of the `hashlib` module of Python, which shares no code with the library: 5200 rounds for each account, six numbers of 5 bytes modulo 100000, and the two blocks of 30 digits in ascending order.
 */
const VECTOR_FIRST = { account: "a1", identityKey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" };
const VECTOR_SECOND = { account: "a2", identityKey: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8" };
const VECTOR_SAFETY_NUMBER = "491226646688080890388162274809925263768543307930539238523419";

/** A client device of the test: its identity, its contact book and the storage that holds both. */
interface Client {
  identity: Identity;
  book: ContactBook;
}

async function client(account: string, deviceId: string): Promise<Client> {
  const store = memoryStore();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The key of the test is not a secret key.");
  const sealed = openSealedStore(store, key);
  const identity = expectValue(await loadIdentity(sealed, account, deviceId));
  return { identity, book: openContactBook(sealed) };
}

/** A storage in the memory of the test. */
function memoryStore(): ClientStore {
  const values = new Map<string, Uint8Array>();
  return {
    async read(key: string): Promise<Uint8Array | null> {
      return values.get(key) ?? null;
    },
    async write(key: string, value: Uint8Array): Promise<void> {
      values.set(key, value);
    },
    async remove(key: string): Promise<void> {
      values.delete(key);
    },
    async list(prefix: string): Promise<string[]> {
      return [...values.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

/** The contact of an account, which the book must hold. */
async function contactOf(book: ContactBook, account: string): Promise<Contact> {
  const contact = expectValue(await book.read(account));
  if (contact === null) throw new Error("The account is no contact.");
  return contact;
}

/**
 * One link from the first client to the second: the second pins the first from
 * the link, and the first pins the second from the acceptance.
 */
async function trade(first: Client, second: Client): Promise<void> {
  const link = expectValue(parseInviteLink((await createInviteLink(ORIGIN, first.identity)).link));
  expectValue(await second.book.pin(link.account, link.identityKey, "invited"));
  const acceptance = await sealAcceptance(link, second.identity);
  const certificate = expectValue(await openAcceptance(link, second.identity.account, acceptance));
  expectValue(await first.book.pin(certificate.account, certificate.identityKey, "invited"));
}

/** One request that the demonstration sent. */
interface RecordedRequest {
  method: string;
  url: string;
  /** The `Authorization` header of the request, or `null`. */
  authorization: string | null;
  /** The `DPoP` header of the request, or `null`. */
  proof: string | null;
  body: string;
}

/** What one run of the demonstration gave the test. */
interface Run {
  /** The lines that the demonstration wrote. */
  lines: string[];
  /** The lines that the gateway and its modules wrote to the log. */
  logs: string[];
  /** The requests that the demonstration, the gateway and the test issuer sent. */
  requests: RecordedRequest[];
}

/**
 * Runs the demonstration once.
 *
 * The test sees every request that the run sent, and every line that the
 * gateway wrote to the log beside the lines of the demonstration.
 */
async function runDemo(): Promise<Run> {
  const run: Run = { lines: [], logs: [], requests: [] };
  const original = globalThis.fetch;
  const record = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    run.requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.get("authorization"),
      proof: request.headers.get("dpop"),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return original(input, init);
  };
  // The runtime declares `preconnect` beside `fetch`, so a function alone is no `typeof fetch`.
  const network = spyOn(globalThis, "fetch").mockImplementation(record as typeof fetch);
  const log = spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    run.logs.push(values.map((value) => String(value)).join(" "));
  });
  try {
    await runTrustDemo((line) => run.lines.push(line));
  } finally {
    network.mockRestore();
    log.mockRestore();
  }
  return run;
}

/** The JSON object of the body of the request with the method and the path, which the run must hold. */
function bodyOf(run: Run, method: string, path: string): Record<string, unknown> {
  const request = run.requests.find((entry) => entry.method === method && new URL(entry.url).pathname === path);
  if (request === undefined) throw new Error(`The demonstration sent no ${method} request to ${path}.`);
  const value: unknown = JSON.parse(request.body);
  if (!isRecord(value)) throw new Error(`The body of the ${method} request to ${path} is no JSON object.`);
  return value;
}

/** The text of a member of a JSON object, which it must hold. */
function textOf(value: Record<string, unknown>, member: string): string {
  const text = value[member];
  if (typeof text !== "string" || text === "") throw new Error(`The body has no text member ${member}.`);
  return text;
}

/** The public signature key in the header of a proof of possession. */
function signatureKeyOf(proof: string): string {
  const header: unknown = JSON.parse(Buffer.from(proof.split(".")[0] ?? "", "base64url").toString("utf8"));
  if (!isRecord(header) || !isRecord(header.jwk) || typeof header.jwk.x !== "string") {
    throw new Error("The proof of possession has no key in its header.");
  }
  return header.jwk.x;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The temporary directories of the demonstration that exist. */
function directories(): string[] {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith("tukyr-demo-m5-s1-"))
    .sort();
}

function expectValue<T>(outcome: Outcome<T>): T {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("IDN-37: both clients compute the same safety number", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await trade(a1, a2);

  // Each client computes the number from its own identity and the pinned key of the other.
  const first = await safetyNumber(a1.identity, await contactOf(a1.book, "a2"));
  const second = await safetyNumber(a2.identity, await contactOf(a2.book, "a1"));
  expect(first).toBe(second);
  expect(first).toMatch(/^[0-9]{60}$/);

  // Another identity key gives another result: another key of the same account, and another account.
  const lost = await client("a2", "d2");
  expect(await safetyNumber(a1.identity, { account: "a2", identityKey: lost.identity.identityKey })).not.toBe(first);
  const a3 = await client("a3", "d3");
  expect(await safetyNumber(a3.identity, await contactOf(a1.book, "a2"))).not.toBe(first);

  // The fixed accounts give the fixed number, in either order.
  expect(await safetyNumber(VECTOR_FIRST, VECTOR_SECOND)).toBe(VECTOR_SAFETY_NUMBER);
  expect(await safetyNumber(VECTOR_SECOND, VECTOR_FIRST)).toBe(VECTOR_SAFETY_NUMBER);

  // A text that is no identity key is refused, and the error names no key.
  for (const identityKey of ["", "not-a-key", VECTOR_FIRST.identityKey.slice(0, -1), `${VECTOR_FIRST.identityKey}=`]) {
    await expect(safetyNumber(VECTOR_FIRST, { account: "a2", identityKey })).rejects.toThrow(
      "The identity key is not valid.",
    );
  }
});

test("IDN-32: the log holds no value of an invite", async () => {
  const run = await runDemo();

  // The identifier, the redemption key and the acceptance that the run sent to the gateway.
  const identifier = textOf(bodyOf(run, "POST", "/v1/invites"), "id");
  const redemption = bodyOf(run, "POST", `/v1/invites/${identifier}/redemption`);
  const key = textOf(redemption, "key");
  const acceptance = textOf(redemption, "acceptance");
  expect(identifier).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);

  // The connection tokens, the proofs of possession and the signature keys of the requests are no part of a
  // line of the log either.
  const credentials = run.requests.flatMap((request) =>
    request.authorization === null || request.proof === null
      ? []
      : [request.authorization.replace(/^Bearer /, ""), request.proof, signatureKeyOf(request.proof)],
  );
  expect(credentials.length).toBeGreaterThan(0);

  // No line that the demonstration or the gateway wrote holds one of the values.
  const values = [identifier, key, acceptance, ...credentials];
  const lines = [...run.lines, ...run.logs];
  const matches = lines.filter((line) => values.some((value) => line.includes(value))).length;
  expect(matches).toBe(0);
});

test("IDN-37: the demonstration writes its four lines", async () => {
  const before = directories();
  const run = await runDemo();

  expect(run.lines[0]).toBe("invite created by a1");
  expect(run.lines[run.lines.length - 1]).toBe("false member refused");
  expect(run.lines).toEqual([
    "invite created by a1",
    "a1 and a2 pinned each other",
    "safety numbers are equal",
    "false member refused",
  ]);

  // The script keeps no process and no file after its end: the gateway and the test issuer answer no request,
  // and the temporary directory of the run is gone.
  const answered = run.requests.filter(
    (request) => new URL(request.url).pathname === "/readyz" || new URL(request.url).pathname.startsWith("/.well-known/"),
  );
  expect(answered.length).toBeGreaterThanOrEqual(2);
  for (const request of answered) {
    await expect(fetch(request.url)).rejects.toThrow();
  }
  expect(directories()).toEqual(before);
});
