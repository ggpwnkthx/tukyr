/**
 * The invites at the gateway: the token of a request, the default expiry, the
 * longest expiry, the limit of open invites, the reading of an account, the
 * removal of an invite and the time that a redemption leaves for the decision.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoundTokenCheck } from "../src/auth/bound.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck, type TokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { inviteRoutes, openInviteStore, type InviteRecord, type InviteStore } from "../src/invites/invites.ts";
import { redemptionRoutes } from "../src/invites/redemptions.ts";
import { openGrantStore, type GrantStore } from "../src/messaging/grants.ts";
import { failure, type Outcome } from "../src/result.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, type MemberKey } from "./fixtures/member.ts";

/** The time of the start of the tests, in seconds. */
const NOW = 1000;

const ORIGIN = "https://gateway.test";
const INVITES_URL = `${ORIGIN}/v1/invites`;

/** The expiry of an invite whose request names none: 7 days. */
const DEFAULT_EXPIRY_SECONDS = 604800;

/** The longest expiry of an invite: 30 days. */
const MAX_EXPIRY_SECONDS = 2592000;

/** The base64url of 32 bytes: the hash of a redemption key. */
const KEY_HASH = Buffer.alloc(32, 7).toString("base64url");

/** The base64url of 32 bytes: the redemption key of the test of a late redemption. */
const KEY = Buffer.alloc(32, 3).toString("base64url");

/** The text of the acceptance of the test of a late redemption. */
const ACCEPTANCE = "YWNjZXB0YW5jZQ";

/** The seconds that an invite stays after a redemption, at the least: 7 days. */
const KEEP_SECONDS = 604800;

/** An entry of the answer of the list of the invites of an account. */
interface InviteEntry {
  id: string;
  state: string;
  expires_at: number;
  redeemer: string | null;
  acceptance: string | null;
  account?: string;
}

let now: number;
let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let check: TokenCheck;
let bound: TokenCheck;
let member: MemberKey;
let directory: string;
let dataDir: string;
let dataKey: CryptoKey;
let records: RecordStore;
let store: InviteStore;
let grants: GrantStore;
let router: Router;

beforeEach(async () => {
  now = NOW;
  clock = { now: () => now };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;
  keys = createIssuerKeys(issuer.url, fetch, clock, { alive: true, ready: false, issuerReadable: false });
  expect((await keys.refresh()).ok).toBe(true);
  check = createTokenCheck(config, keys, clock);
  bound = createBoundTokenCheck(check, clock);
  member = await createMemberKey();

  identifiers = 0;
  directory = mkdtempSync(join(tmpdir(), "tukyr-invites-"));
  dataDir = join(directory, "data");
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = opened(await openRecordStore(dataDir, dataKey));
  store = openInviteStore(records, clock);
  grants = openGrantStore(records);
  router = routes(store);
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

/** The number of identifiers that a test asked for. */
let identifiers = 0;

/** The base64url of 16 bytes: the identifier of an invite. The identifiers of a test grow with its calls. */
function id(): string {
  identifiers += 1;
  return Buffer.alloc(16, identifiers).toString("base64url");
}

/** The base64url of the SHA-256 hash of the UTF-8 bytes of a text. */
async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("base64url");
}

/** The body of a request that creates an invite with a new identifier. */
function body(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: id(), key_hash: KEY_HASH, ...changes };
}

/** A request that carries the connection token of an account and a valid proof of possession. */
async function tokenRequest(method: string, url: string, account: string, payload?: unknown): Promise<Request> {
  const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  const proof = await member.proof({ method, url, token }, clock);
  return new Request(url, {
    method,
    headers: { authorization: `Bearer ${token}`, dpop: proof },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

/** A request without a connection token. */
function anonymous(method: string, url: string, payload?: unknown): Request {
  return new Request(url, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
}

/** The answer of a request that creates an invite. */
async function create(account: string, changes: Record<string, unknown> = {}): Promise<Response> {
  return router.handle(await tokenRequest("POST", INVITES_URL, account, body(changes)));
}

/** The answer of a request that removes an invite. */
async function remove(account: string, inviteId: string): Promise<Response> {
  return router.handle(await tokenRequest("DELETE", `${INVITES_URL}/${inviteId}`, account));
}

/** The entries of the answer of the list of the invites of an account. */
async function invitesOf(account: string): Promise<InviteEntry[]> {
  const answer = await router.handle(await tokenRequest("GET", INVITES_URL, account));
  expect(answer.status).toBe(200);
  return (await answer.json()) as InviteEntry[];
}

/** The record of an invite in the record store. */
async function recordOf(inviteId: string): Promise<InviteRecord> {
  return JSON.parse(opened(await records.read("invite", inviteId))) as InviteRecord;
}

/** The title, the status and the detail of the problem document of an answer. */
async function problemOf(response: Response): Promise<{ title: string; status: number; detail: string }> {
  const document = (await response.json()) as { title: string; status: number; detail: string };
  return { title: document.title, status: document.status, detail: document.detail };
}

/** A router with the routes of the invites and of the redemptions over the given store of invites. */
function routes(inviteStore: InviteStore): Router {
  const built = createRouter();
  // The routes take the check of the gateway: the token check that demands a proof of possession.
  inviteRoutes(built, inviteStore, bound, clock);
  redemptionRoutes(built, inviteStore, grants, bound, clock);
  return built;
}

/** An invite store over a new record store of the same data directory, as a restart of the gateway opens it. */
async function restarted(): Promise<InviteStore> {
  return openInviteStore(opened(await openRecordStore(dataDir, dataKey)), clock);
}

/** A record store that notes the identifier of each read of a record of the kind `invite`. */
function countingReads(inner: RecordStore): { records: RecordStore; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    records: {
      read(kind: string, recordId: string): Promise<Outcome<string>> {
        if (kind === "invite") reads.push(recordId);
        return inner.read(kind, recordId);
      },
      write(kind: string, recordId: string, value: string): Promise<Outcome<void>> {
        return inner.write(kind, recordId, value);
      },
      remove(kind: string, recordId: string): Promise<Outcome<void>> {
        return inner.remove(kind, recordId);
      },
      list(kind: string): Promise<Outcome<string[]>> {
        return inner.list(kind);
      },
    },
  };
}

/** A record store whose write of the given records of the kind `invite` fails. */
function failingWrites(inner: RecordStore, ids: string[]): RecordStore {
  return {
    read(kind: string, recordId: string): Promise<Outcome<string>> {
      return inner.read(kind, recordId);
    },
    write(kind: string, recordId: string, value: string): Promise<Outcome<void>> {
      if (kind === "invite" && ids.includes(recordId)) return Promise.resolve(failure("unwritable", "The record cannot be written."));
      return inner.write(kind, recordId, value);
    },
    remove(kind: string, recordId: string): Promise<Outcome<void>> {
      return inner.remove(kind, recordId);
    },
    list(kind: string): Promise<Outcome<string[]>> {
      return inner.list(kind);
    },
  };
}

test("IDN-13: an invite needs a connection token", async () => {
  const inviteId = id();
  const created = await create("a1", { id: inviteId });
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ id: inviteId, state: "open", expires_at: NOW + DEFAULT_EXPIRY_SECONDS });

  // The record holds the hash of the redemption key, the account and the expiry, and nothing else.
  expect(await recordOf(inviteId)).toEqual({
    id: inviteId,
    account: "a1",
    keyHash: KEY_HASH,
    state: "open",
    expiresAt: NOW + DEFAULT_EXPIRY_SECONDS,
    redeemer: null,
    acceptance: null,
  });

  // A request without a connection token and a request without a proof of possession get 401 and create no invite.
  const without = await router.handle(anonymous("POST", INVITES_URL, body()));
  expect(without.status).toBe(401);
  const token = await issuer.token({ sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  const unbound = await router.handle(
    new Request(INVITES_URL, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body()) }),
  );
  expect(unbound.status).toBe(401);
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([inviteId]);

  // The identifier is the base64url of 16 bytes and the hash is the base64url of 32 bytes.
  for (const invalid of [
    { id: "invite-1" },
    { id: id().slice(1) },
    { id: `${id()}=` },
    { key_hash: "hash" },
    { key_hash: KEY_HASH.slice(1) },
    { key_hash: `${KEY_HASH}=` },
  ]) {
    const answer = await create("a1", invalid);
    expect(answer.status).toBe(400);
    expect(await problemOf(answer)).toEqual({
      title: "Invalid invite",
      status: 400,
      detail: invalid.id === undefined ? "The hash of the redemption key is not valid." : "The identifier of the invite is not valid.",
    });
  }
  for (const payload of ["", "[]", "{}", { id: id() }, { id: id(), key_hash: KEY_HASH, state: "open" }]) {
    expect((await router.handle(await tokenRequest("POST", INVITES_URL, "a1", payload))).status).toBe(400);
  }
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([inviteId]);

  // An identifier that exists belongs to one invite.
  const again = await create("a1", { id: inviteId });
  expect(again.status).toBe(409);
  expect(await problemOf(again)).toEqual({ title: "Conflict", status: 409, detail: "The invite exists." });
  const foreign = await create("a2", { id: inviteId });
  expect(foreign.status).toBe(409);
  expect((await recordOf(inviteId)).account).toBe("a1");
});

test("IDN-14: the default expiry is 7 days", async () => {
  const created = await create("a1");
  expect(created.status).toBe(201);
  const entry = (await created.json()) as InviteEntry;
  expect(entry.expires_at).toBe(605800);

  // An expiry in the request replaces the default.
  const shortest = await create("a1", { expires_in: 60 });
  expect(shortest.status).toBe(201);
  expect(((await shortest.json()) as InviteEntry).expires_at).toBe(NOW + 60);
  const named = await create("a1", { expires_in: DEFAULT_EXPIRY_SECONDS });
  expect(named.status).toBe(201);
  expect(((await named.json()) as InviteEntry).expires_at).toBe(605800);

  // The expiry of the record is the expiry of the answer.
  expect((await recordOf(entry.id)).expiresAt).toBe(605800);
});

test("IDN-15: an expiry of more than 30 days gets 400", async () => {
  const longest = await create("a1", { expires_in: MAX_EXPIRY_SECONDS });
  expect(longest.status).toBe(201);
  expect(((await longest.json()) as InviteEntry).expires_at).toBe(NOW + MAX_EXPIRY_SECONDS);

  for (const expiresIn of [MAX_EXPIRY_SECONDS + 1, 59, 0, -1, 1.5, "600", null]) {
    const answer = await create("a1", { expires_in: expiresIn });
    expect(answer.status).toBe(400);
    expect(await problemOf(answer)).toEqual({
      title: "Invalid invite",
      status: 400,
      detail: "The expiry of the invite is not valid.",
    });
  }
  // The refused requests created no invite.
  expect(await invitesOf("a1")).toHaveLength(1);
});

test("IDN-16: the twenty-first open invite gets 429", async () => {
  const created: string[] = [];
  for (let count = 0; count < 20; count += 1) {
    const answer = await create("a1");
    expect(answer.status).toBe(201);
    created.push(((await answer.json()) as InviteEntry).id);
  }

  const refused = await create("a1");
  expect(refused.status).toBe(429);
  expect(await problemOf(refused)).toEqual({
    title: "Too many invites",
    status: 429,
    detail: "The account has 20 open invites.",
  });
  expect(await invitesOf("a1")).toHaveLength(20);

  // One invite less makes room for one invite.
  const removeOne = async (): Promise<void> => {
    const removed = created.shift();
    if (removed === undefined) throw new Error("The test created no invite.");
    expect((await remove("a1", removed)).status).toBe(204);
  };
  await removeOne();
  const next = await create("a1");
  expect(next.status).toBe(201);
  expect(await invitesOf("a1")).toHaveLength(20);

  // Two requests at the same moment cannot both take the last place.
  await removeOne();
  const [one, other] = await Promise.all([create("a1"), create("a1")]);
  expect([one.status, other.status].sort()).toEqual([201, 429]);
  expect(await invitesOf("a1")).toHaveLength(20);

  // The limit is the limit of one account.
  expect((await create("a2")).status).toBe(201);
});

test("IDN-17: an account reads only its own invites", async () => {
  const first = await create("a1", { expires_in: 60 });
  const second = await create("a1");
  const other = await create("a2");
  expect([first.status, second.status, other.status]).toEqual([201, 201, 201]);
  const entries = await invitesOf("a1");
  expect(entries).toHaveLength(2);
  expect(await invitesOf("a2")).toHaveLength(1);
  expect(await invitesOf("a3")).toEqual([]);

  // The entries are the identifiers, the state, the expiry, the redeemer and the acceptance.
  const firstId = ((await first.json()) as InviteEntry).id;
  const secondId = ((await second.json()) as InviteEntry).id;
  const otherId = ((await other.json()) as InviteEntry).id;
  expect(entries).toEqual([
    { id: firstId, state: "open", expires_at: NOW + 60, redeemer: null, acceptance: null },
    { id: secondId, state: "open", expires_at: NOW + DEFAULT_EXPIRY_SECONDS, redeemer: null, acceptance: null },
  ]);
  expect(await invitesOf("a2")).toEqual([
    { id: otherId, state: "open", expires_at: NOW + DEFAULT_EXPIRY_SECONDS, redeemer: null, acceptance: null },
  ]);
  // The answer holds no hash of a key.
  expect(JSON.stringify(entries)).not.toContain(KEY_HASH);

  // The invites are written before the answer, so a restart of the gateway keeps them.
  const afterRestart = await restarted();
  expect(opened(await afterRestart.list("a1")).map((record) => record.id).sort()).toEqual([firstId, secondId].sort());
  expect(opened(await afterRestart.list("a2")).map((record) => record.id)).toEqual([otherId]);

  // A request without a connection token reads no invite.
  expect((await router.handle(anonymous("GET", INVITES_URL))).status).toBe(401);
});

test("IDN-17: the list of an account reads only the records of that account", async () => {
  const firstId = id();
  const secondId = id();
  const otherId = id();
  const thirdId = id();
  for (const [account, inviteId] of [
    ["a1", firstId],
    ["a1", secondId],
    ["a2", otherId],
    ["a3", thirdId],
  ] as const) {
    expect((await create(account, { id: inviteId })).status).toBe(201);
  }

  // A gateway that starts again reads every record once at its first list, to learn the account of each invite. The
  // list of an account without an invite reads no record for itself.
  const counted = countingReads(records);
  const afterRestart = openInviteStore(counted.records, clock);
  expect(opened(await afterRestart.list("a4"))).toEqual([]);
  expect(counted.reads.sort()).toEqual([firstId, secondId, otherId, thirdId].sort());

  // After that the list of an account reads the records of that account and no record of another account.
  counted.reads.length = 0;
  expect(opened(await afterRestart.list("a1")).map((record) => record.id)).toEqual([firstId, secondId].sort());
  expect(counted.reads.sort()).toEqual([firstId, secondId].sort());

  counted.reads.length = 0;
  expect(opened(await afterRestart.list("a2")).map((record) => record.id)).toEqual([otherId]);
  expect(counted.reads).toEqual([otherId]);

  counted.reads.length = 0;
  expect(opened(await afterRestart.list("a3")).map((record) => record.id)).toEqual([thirdId]);
  expect(counted.reads).toEqual([thirdId]);

  counted.reads.length = 0;
  expect(opened(await afterRestart.list("a4"))).toEqual([]);
  expect(counted.reads).toEqual([]);
});

test("IDN-17: a corrupt record does not affect the invites of the accounts", async () => {
  const mineId = id();
  const otherId = id();
  expect((await create("a1", { id: mineId })).status).toBe(201);
  expect((await create("a2", { id: otherId })).status).toBe(201);

  // A record of the kind of the invites that is not an invite record.
  const corruptId = id();
  expect((await records.write("invite", corruptId, "{ not an invite")).ok).toBe(true);

  const afterRestart = routes(await restarted());
  for (const [account, inviteId] of [
    ["a1", mineId],
    ["a2", otherId],
  ] as const) {
    const answer = await afterRestart.handle(await tokenRequest("GET", INVITES_URL, account));
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as InviteEntry[]).map((entry) => entry.id)).toEqual([inviteId]);
  }

  // A request that names the corrupt record gets 500 and changes nothing.
  const refused = await afterRestart.handle(await tokenRequest("DELETE", `${INVITES_URL}/${corruptId}`, "a1"));
  expect(refused.status).toBe(500);
  expect(opened(await records.read("invite", corruptId))).toBe("{ not an invite");
});

test("IDN-17: the index of the invites is right after a failed write, a removal, an expiry and a restart", async () => {
  const keptId = id();
  const shortId = id();
  const failedId = id();
  expect((await create("a1", { id: keptId })).status).toBe(201);
  expect((await create("a1", { id: shortId, expires_in: 60 })).status).toBe(201);

  // A write that fails creates no invite, and no list knows one.
  const failing = routes(openInviteStore(failingWrites(records, [failedId]), clock));
  const refused = await failing.handle(await tokenRequest("POST", INVITES_URL, "a1", { id: failedId, key_hash: KEY_HASH }));
  expect(refused.status).toBe(500);
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([keptId, shortId].sort());

  // The gateway that writes again creates it.
  expect((await create("a1", { id: failedId })).status).toBe(201);
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([keptId, shortId, failedId].sort());

  // A removal and an expiry take an invite out of the list at once.
  expect((await remove("a1", failedId)).status).toBe(204);
  now = NOW + 60;
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([keptId]);

  // A gateway that starts again lists the same invites.
  const afterRestart = await restarted();
  expect(opened(await afterRestart.list("a1")).map((record) => record.id)).toEqual([keptId]);
  expect(opened(await records.list("invite"))).toEqual([keptId]);
});

test("IDN-18: a removed invite is absent", async () => {
  const created = await create("a1");
  const inviteId = ((await created.json()) as InviteEntry).id;

  expect((await remove("a1", inviteId)).status).toBe(204);
  expect((await remove("a1", inviteId)).status).toBe(404);
  expect(await invitesOf("a1")).toEqual([]);

  // An invite of another account is not an invite of the caller, and it stays where it is.
  const foreign = await create("a1");
  const foreignId = ((await foreign.json()) as InviteEntry).id;
  const byOther = await remove("a2", foreignId);
  expect(byOther.status).toBe(404);
  expect(await problemOf(byOther)).toEqual({ title: "Not Found", status: 404, detail: "There is no such invite." });
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([foreignId]);
  expect((await remove("a1", foreignId)).status).toBe(204);

  // A request without a connection token removes no invite.
  const kept = await create("a1");
  const keptId = ((await kept.json()) as InviteEntry).id;
  expect((await router.handle(anonymous("DELETE", `${INVITES_URL}/${keptId}`))).status).toBe(401);
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([keptId]);

  // An expired invite has no record: it is neither listed nor removed.
  const short = await create("a1", { expires_in: 60 });
  const shortId = ((await short.json()) as InviteEntry).id;
  now = NOW + 60;
  expect((await invitesOf("a1")).map((entry) => entry.id)).toEqual([keptId]);
  expect((await remove("a1", shortId)).status).toBe(404);
  expect((await remove("a1", keptId)).status).toBe(204);
  expect(opened(await records.list("invite"))).toEqual([]);
});

test("IDN-24: a read of an expired invite leaves the invite that takes its identifier", async () => {
  const inviteId = id();
  expect((await create("a1", { id: inviteId, expires_in: 60 })).status).toBe(201);
  now = NOW + 60;

  // The read of the expired record waits in the record store, while another request creates a new invite with the
  // same identifier.
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const pausing: RecordStore = {
    async read(kind: string, recordId: string): Promise<Outcome<string>> {
      const outcome = await records.read(kind, recordId);
      if (first && recordId === inviteId) {
        first = false;
        await held;
      }
      return outcome;
    },
    write(kind: string, recordId: string, value: string): Promise<Outcome<void>> {
      return records.write(kind, recordId, value);
    },
    remove(kind: string, recordId: string): Promise<Outcome<void>> {
      return records.remove(kind, recordId);
    },
    list(kind: string): Promise<Outcome<string[]>> {
      return records.list(kind);
    },
  };
  const reading = openInviteStore(pausing, clock).read(inviteId);

  const created = await create("a1", { id: inviteId });
  expect(created.status).toBe(201);
  release();
  // The read ends after the creation. What it gives is not the point: the expired record is gone in any case.
  await reading;

  // The read of the expired record removed the expired record only: the new invite is where it was created.
  expect(await invitesOf("a1")).toEqual([
    { id: inviteId, state: "open", expires_at: now + DEFAULT_EXPIRY_SECONDS, redeemer: null, acceptance: null },
  ]);
  expect(await recordOf(inviteId)).toEqual({
    id: inviteId,
    account: "a1",
    keyHash: KEY_HASH,
    state: "open",
    expiresAt: now + DEFAULT_EXPIRY_SECONDS,
    redeemer: null,
    acceptance: null,
  });
  expect((await remove("a1", inviteId)).status).toBe(204);
});

test("IDN-42: the redeemer reads the decision", async () => {
  const inviteId = id();
  const url = `${INVITES_URL}/${inviteId}/redemption`;
  const read = (account: string): Promise<Response> => tokenRequest("GET", url, account).then((request) => router.handle(request));
  const absent = { title: "Not Found", status: 404, detail: "There is no such invite." };

  // An open invite has no redemption: its creator and another account get the same 404 as for an invite that does not exist.
  expect((await create("a1", { id: inviteId, key_hash: await hashOf(KEY) })).status).toBe(201);
  expect(await problemOf(await read("a1"))).toEqual(absent);
  expect(await problemOf(await read("a2"))).toEqual(absent);
  expect(await problemOf(await read("a3"))).toEqual(absent);

  // The account that redeemed the invite reads the creator, the state and the expiry, and nothing else.
  const redeemed = await router.handle(await tokenRequest("POST", url, "a2", { key: KEY, acceptance: ACCEPTANCE }));
  expect(redeemed.status).toBe(200);
  const waiting = await read("a2");
  expect(waiting.status).toBe(200);
  expect(await waiting.json()).toEqual({ id: inviteId, account: "a1", state: "waiting", expires_at: NOW + DEFAULT_EXPIRY_SECONDS });

  // The creator and every other account get 404. A request without a connection token and one without a proof of possession get 401.
  expect(await problemOf(await read("a1"))).toEqual(absent);
  expect(await problemOf(await read("a3"))).toEqual(absent);
  expect((await router.handle(anonymous("GET", url))).status).toBe(401);
  const token = await issuer.token({ sub: "a2", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  expect((await router.handle(new Request(url, { method: "GET", headers: { authorization: `Bearer ${token}` } }))).status).toBe(401);

  // After the decision the redeemer reads the new state.
  const accepted = await router.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${inviteId}/decision`, "a1", { decision: "accepted" }),
  );
  expect(accepted.status).toBe(200);
  const decided = await read("a2");
  expect(decided.status).toBe(200);
  expect(await decided.json()).toEqual({ id: inviteId, account: "a1", state: "accepted", expires_at: NOW + DEFAULT_EXPIRY_SECONDS });
  expect(await problemOf(await read("a1"))).toEqual(absent);
  expect(await problemOf(await read("a3"))).toEqual(absent);

  // An unknown invite and an expired invite give the same answer to every account.
  const unknown = await router.handle(await tokenRequest("GET", `${INVITES_URL}/${id()}/redemption`, "a2"));
  const short = await create("a1", { expires_in: 60 });
  expect(short.status).toBe(201);
  const shortId = ((await short.json()) as InviteEntry).id;
  now = NOW + 60;
  const expired = await router.handle(await tokenRequest("GET", `${INVITES_URL}/${shortId}/redemption`, "a2"));
  expect(unknown.status).toBe(404);
  expect(expired.status).toBe(404);
  expect(await expired.text()).toBe(await unknown.text());
});

test("IDN-39: a late redemption leaves time for the decision", async () => {
  // An invite that expires in one minute, redeemed 60 seconds before its expiry.
  const inviteId = id();
  const created = await create("a1", { id: inviteId, key_hash: await hashOf(KEY), expires_in: 60 });
  expect(created.status).toBe(201);
  expect(((await created.json()) as InviteEntry).expires_at).toBe(NOW + 60);

  const redeemed = await router.handle(
    await tokenRequest("POST", `${INVITES_URL}/${inviteId}/redemption`, "a2", { key: KEY, acceptance: ACCEPTANCE }),
  );
  expect(redeemed.status).toBe(200);
  const entry = (await redeemed.json()) as InviteEntry;
  expect(entry.state).toBe("waiting");
  // The invite stays 604800 seconds after the redemption.
  expect(entry.expires_at).toBe(NOW + KEEP_SECONDS);
  expect(await recordOf(inviteId)).toMatchObject({ state: "waiting", expiresAt: NOW + KEEP_SECONDS });

  // An invite whose expiry is further away than that keeps its expiry.
  const long = await create("a1", { key_hash: await hashOf(KEY), expires_in: MAX_EXPIRY_SECONDS });
  const longId = ((await long.json()) as InviteEntry).id;
  const late = await router.handle(
    await tokenRequest("POST", `${INVITES_URL}/${longId}/redemption`, "a2", { key: KEY, acceptance: ACCEPTANCE }),
  );
  expect(late.status).toBe(200);
  expect(((await late.json()) as InviteEntry).expires_at).toBe(NOW + MAX_EXPIRY_SECONDS);

  // The creator accepts six days later, when the invite would have expired without the redemption.
  now = NOW + 6 * 86400;
  expect((await invitesOf("a1")).map((listed) => listed.id).sort()).toEqual([inviteId, longId].sort());
  const accepted = await router.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${inviteId}/decision`, "a1", { decision: "accepted" }),
  );
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({
    id: inviteId,
    state: "accepted",
    expires_at: NOW + KEEP_SECONDS,
    redeemer: "a2",
    acceptance: ACCEPTANCE,
  });
});
