/**
 * The redemption of an invite and the decision about it: the redemption key,
 * two redemptions at the same moment, an unknown and an expired invite, the
 * own account, the rate limit, the grants of the redemption and of the
 * decision, and a declined redemption.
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
const NOW = 1_700_000_000;

const ORIGIN = "https://gateway.test";
const INVITES_URL = `${ORIGIN}/v1/invites`;

/** The expiry of an invite whose request names none: 7 days. */
const DEFAULT_EXPIRY_SECONDS = 604800;

/** The text of the acceptance of the tests. */
const ACCEPTANCE = "YWNjZXB0YW5jZQ";

/**
 * A redemption key and its hash, computed outside the gateway.
 *
 * The key is the base64url of the 32 bytes `tukyr fixed redemption key vector 01`. The hash is the base64url of the SHA-256 hash of the UTF-8 bytes of the text of the key.
 */
const FIXED_KEY = "dHVreXIgZml4ZWQgcmVkZW1wdGlvbiBrZXkgdmVjdG8";
const FIXED_KEY_HASH = "3JWkQfk6LxlzExZNoaZk_645eBxGUVo5677kIuGe1bs";

/** An invite of a test: its identifier and its redemption key. */
interface Invite {
  id: string;
  key: string;
}

/** The choices of a request that creates an invite. */
interface InviteOptions {
  key?: string;
  keyHash?: string;
  expiresIn?: number;
}

/** An entry of the answer of the list of the invites of an account. */
interface InviteEntry {
  id: string;
  state: string;
  expires_at: number;
  redeemer: string | null;
  acceptance: string | null;
}

let now: number;
let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let check: TokenCheck;
let member: MemberKey;
let identifiers: number;
let directory: string;
let dataDir: string;
let dataKey: CryptoKey;
let records: RecordStore;
let invites: InviteStore;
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
  member = await createMemberKey();

  identifiers = 0;
  directory = mkdtempSync(join(tmpdir(), "tukyr-redemptions-"));
  dataDir = join(directory, "data");
  dataKey = await crypto.subtle.importKey("raw", Buffer.from(TEST_DATA_KEY, "base64url"), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  records = opened(await openRecordStore(dataDir, dataKey));
  invites = openInviteStore(records, clock);
  grants = openGrantStore(records);
  router = routes(invites, grants);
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

/** A router with the routes of the invites and of the redemptions over the given stores. */
function routes(inviteStore: InviteStore, grantStore: GrantStore): Router {
  const built = createRouter();
  // The routes take the check of the gateway: the token check that demands a proof of possession.
  const bound = createBoundTokenCheck(check, clock);
  inviteRoutes(built, inviteStore, bound, clock);
  redemptionRoutes(built, inviteStore, grantStore, bound, clock);
  return built;
}

/** The stores and the router of a gateway that starts again over the data directory of the test. */
async function restarted(): Promise<{ invites: InviteStore; grants: GrantStore; router: Router }> {
  const reopened = opened(await openRecordStore(dataDir, dataKey));
  const inviteStore = openInviteStore(reopened, clock);
  const grantStore = openGrantStore(reopened);
  return { invites: inviteStore, grants: grantStore, router: routes(inviteStore, grantStore) };
}

/** A grant store whose writes of a grant, the set and the removal, fail when the pair of accounts matches. */
function failingGrants(inner: GrantStore, fails: (account: string, sender: string) => boolean): GrantStore {
  return {
    set(account: string, sender: string, state: string): Promise<Outcome<void>> {
      if (fails(account, sender)) return Promise.resolve(failure("unwritable", "The grant cannot be written."));
      return inner.set(account, sender, state);
    },
    get(account: string, sender: string): Promise<Outcome<string>> {
      return inner.get(account, sender);
    },
    list(account: string): Promise<Outcome<string[]>> {
      return inner.list(account);
    },
    remove(account: string, sender: string): Promise<Outcome<void>> {
      if (fails(account, sender)) return Promise.resolve(failure("unremovable", "The grant cannot be removed."));
      return inner.remove(account, sender);
    },
  };
}

/** An invite store whose save of the given invites fails. */
function failingSaves(inner: InviteStore, ids: string[]): InviteStore {
  return {
    create(record: InviteRecord): Promise<Outcome<void>> {
      return inner.create(record);
    },
    read(id: string): Promise<Outcome<InviteRecord>> {
      return inner.read(id);
    },
    save(record: InviteRecord): Promise<Outcome<void>> {
      if (ids.includes(record.id)) return Promise.resolve(failure("unwritable", "The record cannot be written."));
      return inner.save(record);
    },
    remove(id: string): Promise<Outcome<void>> {
      return inner.remove(id);
    },
    list(account: string): Promise<Outcome<InviteRecord[]>> {
      return inner.list(account);
    },
  };
}

/** An invite store that runs a step before each save of the given invites, as a request that arrives while a decision runs does. */
function savesAfter(inner: InviteStore, ids: string[], step: () => Promise<void>): InviteStore {
  return {
    create(record: InviteRecord): Promise<Outcome<void>> {
      return inner.create(record);
    },
    read(id: string): Promise<Outcome<InviteRecord>> {
      return inner.read(id);
    },
    async save(record: InviteRecord): Promise<Outcome<void>> {
      if (ids.includes(record.id)) await step();
      return inner.save(record);
    },
    remove(id: string): Promise<Outcome<void>> {
      return inner.remove(id);
    },
    list(account: string): Promise<Outcome<InviteRecord[]>> {
      return inner.list(account);
    },
  };
}

/** An invite store whose list of the invites of an account fails. */
function failingLists(inner: InviteStore): InviteStore {
  return {
    create(record: InviteRecord): Promise<Outcome<void>> {
      return inner.create(record);
    },
    read(id: string): Promise<Outcome<InviteRecord>> {
      return inner.read(id);
    },
    save(record: InviteRecord): Promise<Outcome<void>> {
      return inner.save(record);
    },
    remove(id: string): Promise<Outcome<void>> {
      return inner.remove(id);
    },
    list(): Promise<Outcome<InviteRecord[]>> {
      return Promise.resolve(failure("unreadable", "The records of the kind cannot be listed."));
    },
  };
}

/** The base64url of 16 bytes: the identifier of an invite. The identifiers of a test grow with its calls. */
function id(): string {
  identifiers += 1;
  return Buffer.alloc(16, identifiers).toString("base64url");
}

/** The identifier of an invite that no account created. */
function unknownId(): string {
  return Buffer.alloc(16, 200).toString("base64url");
}

/** The base64url of 32 random bytes: a redemption key. */
function newKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/** The base64url of the SHA-256 hash of the UTF-8 bytes of a text. */
async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("base64url");
}

/** The last character of a key with a bit that the base64url of 32 bytes does not use. */
function nonCanonical(key: string): string {
  const last = key.charCodeAt(key.length - 1);
  return `${key.slice(0, -1)}${String.fromCharCode(last % 4 === 0 ? last + 1 : last - 1)}`;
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

/** Creates an invite of an account through the routes and gives its identifier and its redemption key. */
async function createInvite(account: string, options: InviteOptions = {}): Promise<Invite> {
  const key = options.key ?? newKey();
  const inviteId = id();
  const payload = {
    id: inviteId,
    key_hash: options.keyHash ?? (await hashOf(key)),
    ...(options.expiresIn === undefined ? {} : { expires_in: options.expiresIn }),
  };
  const answer = await router.handle(await tokenRequest("POST", INVITES_URL, account, payload));
  expect(answer.status).toBe(201);
  return { id: inviteId, key };
}

/** The answer of a request that redeems an invite. */
function redeem(invite: Invite, account: string, payload?: unknown): Promise<Response> {
  const url = `${INVITES_URL}/${invite.id}/redemption`;
  const body = payload ?? { key: invite.key, acceptance: ACCEPTANCE };
  return tokenRequest("POST", url, account, body).then((request) => router.handle(request));
}

/** The answer of a request that decides about the redemption of an invite. */
function decide(inviteId: string, account: string, decision: unknown = "accepted"): Promise<Response> {
  const url = `${INVITES_URL}/${inviteId}/decision`;
  return tokenRequest("PUT", url, account, { decision }).then((request) => router.handle(request));
}

/** The entry of an invite in the answer of the list of the invites of its account. */
async function inviteOf(account: string, inviteId: string): Promise<InviteEntry | undefined> {
  const answer = await router.handle(await tokenRequest("GET", INVITES_URL, account));
  expect(answer.status).toBe(200);
  return ((await answer.json()) as InviteEntry[]).find((entry) => entry.id === inviteId);
}

/** The state of a grant in a store, or `null` if the store holds no grant for the sender. */
async function stateOf(source: GrantStore, account: string, sender: string): Promise<string | null> {
  const outcome = await source.get(account, sender);
  if (outcome.kind === "failure" && outcome.reason === "not_found") return null;
  if (outcome.kind !== "success") throw new Error("The grant store does not answer.");
  return outcome.value;
}

/**
 * The title, the status and the detail of the problem document of an answer.
 *
 * No refusal tells the account of the creator of an invite: the document has
 * no member `account` and its text does not name the creator of the tests.
 */
async function problemOf(response: Response): Promise<{ title: string; status: number; detail: string }> {
  const text = await response.text();
  const document = JSON.parse(text) as { title: string; status: number; detail: string };
  expect(document).not.toHaveProperty("account");
  expect(text).not.toContain("a1");
  return { title: document.title, status: document.status, detail: document.detail };
}

test("IDN-22: a wrong redemption key gets 403", async () => {
  const invite = await createInvite("a1");
  const wrong = await redeem(invite, "a2", { key: newKey(), acceptance: ACCEPTANCE });
  expect(wrong.status).toBe(403);
  expect(await problemOf(wrong)).toEqual({ title: "Forbidden", status: 403, detail: "The redemption key is not valid." });

  // A key of another form is a wrong key: with padding, too short, too long, not base64url, empty or not canonical.
  for (const key of [`${invite.key}=`, invite.key.slice(1), `${invite.key}A`, "not base64url!", "", nonCanonical(invite.key)]) {
    const answer = await redeem(invite, "a2", { key, acceptance: ACCEPTANCE });
    expect(answer.status).toBe(403);
  }

  // The wrong keys left the invite open and wrote no grant.
  expect(await inviteOf("a1", invite.id)).toEqual({
    id: invite.id,
    state: "open",
    expires_at: NOW + DEFAULT_EXPIRY_SECONDS,
    redeemer: null,
    acceptance: null,
  });
  expect(await stateOf(grants, "a2", "a1")).toBeNull();
  expect(await stateOf(grants, "a1", "a2")).toBeNull();

  // The right key redeems the invite, and the answer names the creator of the invite.
  const right = await redeem(invite, "a2");
  expect(right.status).toBe(200);
  expect(await right.json()).toEqual({
    id: invite.id,
    account: "a1",
    state: "waiting",
    expires_at: NOW + DEFAULT_EXPIRY_SECONDS,
    redeemer: "a2",
    acceptance: ACCEPTANCE,
  });
  expect(await inviteOf("a1", invite.id)).toMatchObject({ state: "waiting", redeemer: "a2", acceptance: ACCEPTANCE });
});

test("IDN-23: two redemptions at the same moment give one success", async () => {
  const invite = await createInvite("a1");
  const [first, second] = await Promise.all([redeem(invite, "a2"), redeem(invite, "a3")]);
  expect([first.status, second.status].sort()).toEqual([200, 409]);

  // The account that lost gets the problem of an invite that is used.
  const loser = first.status === 200 ? second : first;
  expect(await problemOf(loser)).toEqual({ title: "Conflict", status: 409, detail: "The invite is used." });
  const winner = first.status === 200 ? "a2" : "a3";
  const other = first.status === 200 ? "a3" : "a2";
  expect(await (first.status === 200 ? first : second).json()).toEqual({
    id: invite.id,
    account: "a1",
    state: "waiting",
    expires_at: NOW + DEFAULT_EXPIRY_SECONDS,
    redeemer: winner,
    acceptance: ACCEPTANCE,
  });
  expect(await inviteOf("a1", invite.id)).toEqual({
    id: invite.id,
    state: "waiting",
    expires_at: NOW + DEFAULT_EXPIRY_SECONDS,
    redeemer: winner,
    acceptance: ACCEPTANCE,
  });

  // Only the account that redeemed the invite has a grant for the creator.
  expect(await stateOf(grants, winner, "a1")).toBe("granted");
  expect(await stateOf(grants, other, "a1")).toBeNull();
  expect(await stateOf(grants, "a1", winner)).toBeNull();
  expect(await stateOf(grants, "a1", other)).toBeNull();

  // A later redemption of the same invite is refused as well.
  expect((await redeem(invite, other)).status).toBe(409);
});

test("IDN-24: an unknown and an expired invite get the same answer", async () => {
  const unknown = await redeem({ id: unknownId(), key: newKey() }, "a2");
  const expired = await createInvite("a1", { expiresIn: 60 });
  const removed = await createInvite("a1");
  expect((await router.handle(await tokenRequest("DELETE", `${INVITES_URL}/${removed.id}`, "a1"))).status).toBe(204);
  now = NOW + 60;
  const gone = await redeem(expired, "a2");
  const erased = await redeem(removed, "a2");

  expect(unknown.status).toBe(404);
  expect(gone.status).toBe(404);
  expect(erased.status).toBe(404);
  const text = await unknown.text();
  expect(JSON.parse(text)).not.toHaveProperty("account");
  expect(text).not.toContain("a1");
  expect(await gone.text()).toBe(text);
  expect(await erased.text()).toBe(text);
  expect(JSON.parse(text)).toEqual({ type: "about:blank", title: "Not Found", status: 404, detail: "There is no such invite." });

  // No redemption wrote a grant, and neither the expired invite nor the removed invite has a record.
  expect(await stateOf(grants, "a2", "a1")).toBeNull();
  expect(opened(await records.list("invite"))).toEqual([]);
});

test("IDN-25: an account cannot redeem its own invite", async () => {
  const invite = await createInvite("a1");
  const own = await redeem(invite, "a1");
  expect(own.status).toBe(400);
  expect(await problemOf(own)).toEqual({
    title: "Invalid redemption",
    status: 400,
    detail: "The invite belongs to this account.",
  });

  // The invite stays open, and the creator has no decision to make about it.
  expect(await inviteOf("a1", invite.id)).toMatchObject({ state: "open", redeemer: null, acceptance: null });
  expect(await stateOf(grants, "a1", "a1")).toBeNull();
  const undecided = await decide(invite.id, "a1", "declined");
  expect(undecided.status).toBe(409);
  expect(await problemOf(undecided)).toEqual({ title: "Conflict", status: 409, detail: "The invite waits for no decision." });

  // A body that is not a redemption gets 400, a request without a connection token and one without a proof get 401.
  for (const payload of [{ key: invite.key }, { key: invite.key, acceptance: ACCEPTANCE, account: "a1" }, { key: 1, acceptance: ACCEPTANCE }]) {
    const answer = await redeem(invite, "a2", payload);
    expect(answer.status).toBe(400);
    expect(await problemOf(answer)).toEqual({
      title: "Invalid redemption",
      status: 400,
      detail: "The body of the request is not a redemption.",
    });
  }
  const url = `${INVITES_URL}/${invite.id}/redemption`;
  const payload = { key: invite.key, acceptance: ACCEPTANCE };
  expect((await router.handle(anonymous("POST", url, payload))).status).toBe(401);
  const token = await issuer.token({ sub: "a2", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint } });
  const unbound = new Request(url, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
  expect((await router.handle(unbound)).status).toBe(401);
  expect(await inviteOf("a1", invite.id)).toMatchObject({ state: "open", redeemer: null, acceptance: null });
});

test("IDN-26: the eleventh redemption in a minute gets 429", async () => {
  for (let count = 1; count <= 10; count += 1) {
    const answer = await redeem({ id: unknownId(), key: newKey() }, "a2");
    expect(answer.status).toBe(404);
  }
  const refused = await redeem({ id: unknownId(), key: newKey() }, "a2");
  expect(refused.status).toBe(429);
  expect(await problemOf(refused)).toEqual({
    title: "Too Many Requests",
    status: 429,
    detail: "The account exceeds 10 redemptions per minute.",
  });
  expect(refused.headers.get("retry-after")).toBe("1");

  // The limit is the limit of one account, and a refused request wrote no grant.
  expect((await redeem({ id: unknownId(), key: newKey() }, "a3")).status).toBe(404);
  expect(await stateOf(grants, "a2", "a1")).toBeNull();

  // A minute later the account may redeem again.
  now = NOW + 60;
  expect((await redeem({ id: unknownId(), key: newKey() }, "a2")).status).toBe(404);
  const invite = await createInvite("a1");
  expect((await redeem(invite, "a2")).status).toBe(200);
});

test("IDN-29 IDN-30: the grants follow the redemption and the decision", async () => {
  // The invite holds the fixed hash, and the redemption sends the fixed key whose text hashes to it.
  const invite = await createInvite("a1", { key: FIXED_KEY, keyHash: FIXED_KEY_HASH });
  // The same 32 bytes in a text that is not the canonical base64url are a wrong key.
  const head = FIXED_KEY.slice(0, 42);
  expect(Buffer.from(`${head}9`, "base64url").equals(Buffer.from(FIXED_KEY, "base64url"))).toBe(true);
  expect((await redeem(invite, "a2", { key: `${head}9`, acceptance: ACCEPTANCE })).status).toBe(403);

  const long = "a".repeat(4097);
  const tooLong = await redeem(invite, "a2", { key: FIXED_KEY, acceptance: long });
  expect(tooLong.status).toBe(400);
  expect(await problemOf(tooLong)).toEqual({
    title: "Invalid redemption",
    status: 400,
    detail: "The body of the request is not a redemption.",
  });

  const redeemed = await redeem(invite, "a2", { key: FIXED_KEY, acceptance: "a".repeat(4096) });
  expect(redeemed.status).toBe(200);
  const waiting: InviteEntry = {
    id: invite.id,
    state: "waiting",
    expires_at: NOW + DEFAULT_EXPIRY_SECONDS,
    redeemer: "a2",
    acceptance: "a".repeat(4096),
  };
  expect(await redeemed.json()).toEqual({ ...waiting, account: "a1" });
  expect(await inviteOf("a1", invite.id)).toEqual(waiting);

  // The redemption gives the creator the grant of the redeemer, and the creator has no grant for the redeemer.
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");
  expect(await stateOf(grants, "a1", "a2")).toBeNull();

  // Only the creator decides, and the decision is `accepted` or `declined`.
  expect((await decide(invite.id, "a3", "accepted")).status).toBe(404);
  for (const decision of ["maybe", "", null, 1]) {
    expect((await decide(invite.id, "a1", decision)).status).toBe(400);
  }
  expect(await stateOf(grants, "a1", "a2")).toBeNull();

  const accepted = await decide(invite.id, "a1", "accepted");
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ ...waiting, state: "accepted" });
  expect(await stateOf(grants, "a1", "a2")).toBe("granted");
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");

  // An invite that is decided waits for no decision and for no redemption.
  const again = await decide(invite.id, "a1", "declined");
  expect(again.status).toBe(409);
  expect(await problemOf(again)).toEqual({ title: "Conflict", status: 409, detail: "The invite waits for no decision." });
  const later = await redeem(invite, "a3");
  expect(later.status).toBe(409);
  expect(await problemOf(later)).toEqual({ title: "Conflict", status: 409, detail: "The invite is used." });

  // A grant that cannot be written leaves the invite in its earlier state.
  const other = await createInvite("a1");
  const failing = routes(invites, failingGrants(grants, (account, sender) => account === "a2" && sender === "a1"));
  const refused = await failing.handle(
    await tokenRequest("POST", `${INVITES_URL}/${other.id}/redemption`, "a2", { key: other.key, acceptance: ACCEPTANCE }),
  );
  expect(refused.status).toBe(500);
  expect(await inviteOf("a1", other.id)).toMatchObject({ state: "open", redeemer: null, acceptance: null });

  const third = await createInvite("a1");
  expect((await redeem(third, "a3")).status).toBe(200);
  const undecided = routes(invites, failingGrants(grants, (account, sender) => account === "a1" && sender === "a3"));
  const stuck = await undecided.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${third.id}/decision`, "a1", { decision: "accepted" }),
  );
  expect(stuck.status).toBe(500);
  expect(await inviteOf("a1", third.id)).toMatchObject({ state: "waiting", redeemer: "a3" });
  expect(await stateOf(grants, "a1", "a3")).toBeNull();
  expect(await stateOf(grants, "a3", "a1")).toBe("granted");
});

test("IDN-31: a declined redemption leaves no grant", async () => {
  const invite = await createInvite("a1");
  expect((await redeem(invite, "a2")).status).toBe(200);
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");

  // The record says that the redemption created the grant, so a gateway that starts again declines as the first one did.
  const afterRestart = await restarted();
  const declined = await afterRestart.router.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${invite.id}/decision`, "a1", { decision: "declined" }),
  );
  expect(declined.status).toBe(200);
  expect(await declined.json()).toEqual({
    id: invite.id,
    state: "declined",
    expires_at: NOW + DEFAULT_EXPIRY_SECONDS,
    redeemer: "a2",
    acceptance: ACCEPTANCE,
  });
  expect(await stateOf(afterRestart.grants, "a2", "a1")).toBeNull();
  expect(await stateOf(afterRestart.grants, "a1", "a2")).toBeNull();
  expect(await inviteOf("a1", invite.id)).toMatchObject({ state: "declined", redeemer: "a2" });
  expect((await decide(invite.id, "a1", "declined")).status).toBe(409);

  // A grant that the redeemer had before the redemption is put back to its earlier state.
  expect((await grants.set("a3", "a1", "replied")).ok).toBe(true);
  const kept = await createInvite("a1");
  expect((await redeem(kept, "a3")).status).toBe(200);
  expect(await stateOf(grants, "a3", "a1")).toBe("granted");
  expect((await decide(kept.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a3", "a1")).toBe("replied");
  expect(await stateOf(grants, "a1", "a3")).toBeNull();
  expect(await inviteOf("a1", kept.id)).toMatchObject({ state: "declined", redeemer: "a3" });
});

test("IDN-31: a decline leaves the grant of another invite", async () => {
  // The first invite created the grant of `a2` for `a1`, the second one found it.
  const first = await createInvite("a1");
  const second = await createInvite("a1");
  expect((await redeem(first, "a2")).status).toBe(200);
  expect((await redeem(second, "a2")).status).toBe(200);
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");

  // Accepting the second invite and declining the first one keeps the grant that the second one needs.
  expect((await decide(second.id, "a1", "accepted")).status).toBe(200);
  expect((await decide(first.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");
  expect(await stateOf(grants, "a1", "a2")).toBe("granted");
  expect(await inviteOf("a1", first.id)).toMatchObject({ state: "declined" });
  expect(await inviteOf("a1", second.id)).toMatchObject({ state: "accepted" });

  // Declining the first invite and then the second one leaves no grant, and so does the other order.
  for (const order of [1, 2]) {
    const one = await createInvite("a1");
    const two = await createInvite("a1");
    expect((await redeem(one, "a3")).status).toBe(200);
    expect((await redeem(two, "a3")).status).toBe(200);
    const [earlier, later] = order === 1 ? [one, two] : [two, one];
    expect((await decide(earlier.id, "a1", "declined")).status).toBe(200);
    // The other invite waits for its decision, so the grant stays.
    expect(await stateOf(grants, "a3", "a1")).toBe("granted");
    expect((await decide(later.id, "a1", "declined")).status).toBe(200);
    expect(await stateOf(grants, "a3", "a1")).toBeNull();
    expect(await stateOf(grants, "a1", "a3")).toBeNull();
  }

  // Two decisions at the same moment on the two invites run one after the other.
  const one = await createInvite("a1");
  const two = await createInvite("a1");
  expect((await redeem(one, "a4")).status).toBe(200);
  expect((await redeem(two, "a4")).status).toBe(200);
  const [accepted, declined] = await Promise.all([decide(two.id, "a1", "accepted"), decide(one.id, "a1", "declined")]);
  expect([accepted.status, declined.status]).toEqual([200, 200]);
  expect(await stateOf(grants, "a4", "a1")).toBe("granted");
  expect(await stateOf(grants, "a1", "a4")).toBe("granted");
  expect(await inviteOf("a1", one.id)).toMatchObject({ state: "declined" });
  expect(await inviteOf("a1", two.id)).toMatchObject({ state: "accepted" });

  const three = await createInvite("a1");
  const four = await createInvite("a1");
  expect((await redeem(three, "a5")).status).toBe(200);
  expect((await redeem(four, "a5")).status).toBe(200);
  const [firstDeclined, secondDeclined] = await Promise.all([
    decide(three.id, "a1", "declined"),
    decide(four.id, "a1", "declined"),
  ]);
  expect([firstDeclined.status, secondDeclined.status]).toEqual([200, 200]);
  expect(await stateOf(grants, "a5", "a1")).toBeNull();
  expect(await stateOf(grants, "a1", "a5")).toBeNull();

  // An invite of the other direction does not keep a grant: each decline gives its own grant back.
  const mine = await createInvite("a1");
  const theirs = await createInvite("a6");
  expect((await redeem(mine, "a6")).status).toBe(200);
  expect((await redeem(theirs, "a1")).status).toBe(200);
  expect((await decide(mine.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a6", "a1")).toBeNull();
  expect(await stateOf(grants, "a1", "a6")).toBe("granted");
  expect((await decide(theirs.id, "a6", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a6", "a1")).toBeNull();
  expect(await stateOf(grants, "a1", "a6")).toBeNull();
});

test("IDN-31: a decline after a failed save can be repeated", async () => {
  const invite = await createInvite("a1");
  expect((await redeem(invite, "a2")).status).toBe(200);

  // The invite cannot be saved: it stays waiting, its grant is already at its earlier state, and the second
  // decline leaves it there.
  const failing = routes(failingSaves(invites, [invite.id]), grants);
  const refused = await failing.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${invite.id}/decision`, "a1", { decision: "declined" }),
  );
  expect(refused.status).toBe(500);
  expect(await inviteOf("a1", invite.id)).toMatchObject({ state: "waiting", redeemer: "a2" });
  expect(await stateOf(grants, "a2", "a1")).toBeNull();

  // The second decline gives the right result.
  expect((await decide(invite.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a2", "a1")).toBeNull();
  expect(await inviteOf("a1", invite.id)).toMatchObject({ state: "declined" });

  // The grant cannot be restored: the invite stays waiting and the grant stays.
  const other = await createInvite("a1");
  expect((await redeem(other, "a3")).status).toBe(200);
  const stuck = routes(invites, failingGrants(grants, (account, sender) => account === "a3" && sender === "a1"));
  const undecided = await stuck.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${other.id}/decision`, "a1", { decision: "declined" }),
  );
  expect(undecided.status).toBe(500);
  expect(await inviteOf("a1", other.id)).toMatchObject({ state: "waiting", redeemer: "a3" });
  expect(await stateOf(grants, "a3", "a1")).toBe("granted");
  expect((await decide(other.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a3", "a1")).toBeNull();

  // With another invite of the same redeemer waiting, a failed save leaves both invites waiting.
  const one = await createInvite("a1");
  const two = await createInvite("a1");
  expect((await redeem(one, "a4")).status).toBe(200);
  expect((await redeem(two, "a4")).status).toBe(200);
  const failingOne = routes(failingSaves(invites, [one.id]), grants);
  const again = await failingOne.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${one.id}/decision`, "a1", { decision: "declined" }),
  );
  expect(again.status).toBe(500);
  expect(await inviteOf("a1", one.id)).toMatchObject({ state: "waiting" });
  expect(await inviteOf("a1", two.id)).toMatchObject({ state: "waiting" });
  expect(await stateOf(grants, "a4", "a1")).toBe("granted");

  // The second decline of the first invite and the decline of the second one leave no grant.
  expect((await decide(one.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a4", "a1")).toBe("granted");
  expect((await decide(two.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a4", "a1")).toBeNull();
});

test("IDN-31: a decline of an invite that is gone leaves the grant", async () => {
  // A DELETE that arrives after the decision read the invite and before its last save removes the invite.
  const removed = await createInvite("a1");
  expect((await redeem(removed, "a2")).status).toBe(200);
  const deleting = routes(savesAfter(invites, [removed.id], async () => {
      await invites.remove(removed.id);
    }), grants);
  const gone = await deleting.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${removed.id}/decision`, "a1", { decision: "declined" }),
  );
  expect(gone.status).toBe(404);
  expect(await problemOf(gone)).toEqual({ title: "Not Found", status: 404, detail: "There is no such invite." });
  // The removal alone changes no grant: the grant is as it was before the decline.
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");
  expect(await stateOf(grants, "a1", "a2")).toBeNull();
  expect(opened(await records.list("invite"))).toEqual([]);

  // The same for an invite whose expiry comes while the creator decides.
  const expired = await createInvite("a1");
  expect((await redeem(expired, "a3")).status).toBe(200);
  const expiring = routes(
    savesAfter(invites, [expired.id], async () => {
      now = NOW + DEFAULT_EXPIRY_SECONDS;
    }),
    grants,
  );
  const lapsed = await expiring.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${expired.id}/decision`, "a1", { decision: "declined" }),
  );
  expect(lapsed.status).toBe(404);
  expect(await stateOf(grants, "a3", "a1")).toBe("granted");
  expect(opened(await records.list("invite"))).toEqual([]);

  // A grant that the redeemer had before the redemption is `granted` at the time of the decline, and stays so.
  expect((await grants.set("a4", "a1", "replied")).ok).toBe(true);
  const kept = await createInvite("a1");
  expect((await redeem(kept, "a4")).status).toBe(200);
  const removing = routes(savesAfter(invites, [kept.id], async () => {
      await invites.remove(kept.id);
    }), grants);
  const erased = await removing.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${kept.id}/decision`, "a1", { decision: "declined" }),
  );
  expect(erased.status).toBe(404);
  expect(await stateOf(grants, "a4", "a1")).toBe("granted");
  expect(await stateOf(grants, "a1", "a4")).toBeNull();
});

test("IDN-31: a decline leaves a grant that changed after the redemption", async () => {
  // The redeemer had a grant, redeems an invite and then blocks the creator by removing the grant.
  const kept = await createInvite("a1");
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  expect((await redeem(kept, "a2")).status).toBe(200);
  expect((await grants.remove("a2", "a1")).ok).toBe(true);
  expect((await decide(kept.id, "a1", "declined")).status).toBe(200);
  expect(await inviteOf("a1", kept.id)).toMatchObject({ state: "declined", redeemer: "a2" });
  expect(await stateOf(grants, "a2", "a1")).toBeNull();

  // The same with a grant that did not exist before the redemption.
  const created = await createInvite("a1");
  expect((await redeem(created, "a3")).status).toBe(200);
  expect((await grants.remove("a3", "a1")).ok).toBe(true);
  expect((await decide(created.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a3", "a1")).toBeNull();

  // A grant that became `replied` after the redemption stays `replied`, and one that was revoked stays revoked.
  const replied = await createInvite("a1");
  expect((await redeem(replied, "a4")).status).toBe(200);
  expect((await grants.set("a4", "a1", "replied")).ok).toBe(true);
  expect((await decide(replied.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a4", "a1")).toBe("replied");

  const revoked = await createInvite("a1");
  expect((await redeem(revoked, "a5")).status).toBe(200);
  expect((await grants.set("a5", "a1", "revoked")).ok).toBe(true);
  expect((await decide(revoked.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a5", "a1")).toBe("revoked");

  // A grant in the state `granted` still goes back to its earlier state.
  const earlier = await createInvite("a1");
  expect((await grants.set("a6", "a1", "replied")).ok).toBe(true);
  expect((await redeem(earlier, "a6")).status).toBe(200);
  expect(await stateOf(grants, "a6", "a1")).toBe("granted");
  expect((await decide(earlier.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a6", "a1")).toBe("replied");
});

test("IDN-31: an accepted invite keeps the grant after its record expired", async () => {
  // The redeemer redeems the first invite, and the second one 400000 seconds later.
  const first = await createInvite("a1");
  const second = await createInvite("a1");
  expect((await redeem(first, "a2")).status).toBe(200);
  now = NOW + 400000;
  expect((await redeem(second, "a2")).status).toBe(200);

  // The creator accepts the first invite, and its record is expired 300000 seconds later.
  expect((await decide(first.id, "a1", "accepted")).status).toBe(200);
  now = NOW + 700000;
  expect(opened(await invites.list("a1")).map((record) => record.id)).toEqual([second.id]);

  // The decline of the second invite keeps the grant of the accepted contact.
  expect((await decide(second.id, "a1", "declined")).status).toBe(200);
  expect(await inviteOf("a1", second.id)).toMatchObject({ state: "declined", redeemer: "a2" });
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");
  expect(await stateOf(grants, "a1", "a2")).toBe("granted");
});

test("IDN-30: an acceptance whose save fails puts back what it wrote", async () => {
  const first = await createInvite("a1");
  const second = await createInvite("a1");
  expect((await redeem(first, "a2")).status).toBe(200);
  expect((await redeem(second, "a2")).status).toBe(200);

  // The state of the first invite cannot be saved: the invite stays waiting.
  const failing = routes(failingSaves(invites, [first.id]), grants);
  const refused = await failing.handle(
    await tokenRequest("PUT", `${INVITES_URL}/${first.id}/decision`, "a1", { decision: "accepted" }),
  );
  expect(refused.status).toBe(500);
  expect(await inviteOf("a1", first.id)).toMatchObject({ state: "waiting", redeemer: "a2" });
  // The other invite and the grants are as they were before the acceptance.
  expect(opened(await invites.read(second.id)).grantBefore).toBe("absent");
  expect(await stateOf(grants, "a1", "a2")).toBeNull();
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");

  // The second acceptance gives the right result.
  expect((await decide(first.id, "a1", "accepted")).status).toBe(200);
  expect(opened(await invites.read(second.id)).grantBefore).toBe("granted");
  expect(await stateOf(grants, "a1", "a2")).toBe("granted");
  expect((await decide(second.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");
});

test("IDN-31: a failing list of the invites refuses a redemption", async () => {
  const invite = await createInvite("a1");
  const failing = routes(failingLists(invites), grants);
  const refused = await failing.handle(
    await tokenRequest("POST", `${INVITES_URL}/${invite.id}/redemption`, "a2", { key: invite.key, acceptance: ACCEPTANCE }),
  );
  expect(refused.status).toBe(500);
  // The redemption wrote nothing: no grant, and the invite stays open.
  expect(await stateOf(grants, "a2", "a1")).toBeNull();
  expect(await inviteOf("a1", invite.id)).toMatchObject({ state: "open", redeemer: null, acceptance: null });

  // A store that reads its lists again redeems the invite.
  expect((await redeem(invite, "a2")).status).toBe(200);
  expect(await stateOf(grants, "a2", "a1")).toBe("granted");
});

test("IDN-31: a block between two redemptions holds in both orders of the decline", async () => {
  // The redeemer has a grant, redeems the first invite, blocks the creator by removing the grant, and redeems the
  // second invite.
  for (const order of [1, 2]) {
    const one = await createInvite("a1");
    const two = await createInvite("a1");
    expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
    expect((await redeem(one, "a2")).status).toBe(200);
    expect(opened(await invites.read(one.id)).grantBefore).toBe("granted");
    expect((await grants.remove("a2", "a1")).ok).toBe(true);
    expect((await redeem(two, "a2")).status).toBe(200);
    // Both invites carry the earlier state `absent`.
    expect(opened(await invites.read(one.id)).grantBefore).toBe("absent");
    expect(opened(await invites.read(two.id)).grantBefore).toBe("absent");

    // The block holds, whichever invite the creator declines first.
    const [earlier, later] = order === 1 ? [one, two] : [two, one];
    expect((await decide(earlier.id, "a1", "declined")).status).toBe(200);
    expect((await decide(later.id, "a1", "declined")).status).toBe(200);
    expect(await stateOf(grants, "a2", "a1")).toBeNull();
  }

  // The same with a grant that the redeemer revoked between the two redemptions.
  for (const order of [1, 2]) {
    const one = await createInvite("a1");
    const two = await createInvite("a1");
    expect((await grants.set("a3", "a1", "granted")).ok).toBe(true);
    expect((await redeem(one, "a3")).status).toBe(200);
    expect((await grants.set("a3", "a1", "revoked")).ok).toBe(true);
    expect((await redeem(two, "a3")).status).toBe(200);
    expect(opened(await invites.read(one.id)).grantBefore).toBe("revoked");
    expect(opened(await invites.read(two.id)).grantBefore).toBe("revoked");

    const [earlier, later] = order === 1 ? [one, two] : [two, one];
    expect((await decide(earlier.id, "a1", "declined")).status).toBe(200);
    expect((await decide(later.id, "a1", "declined")).status).toBe(200);
    expect(await stateOf(grants, "a3", "a1")).toBe("revoked");
  }
});

test("IDN-31: a redemption that cannot write another invite writes nothing", async () => {
  const one = await createInvite("a1");
  const two = await createInvite("a1");
  expect((await grants.set("a2", "a1", "granted")).ok).toBe(true);
  expect((await redeem(one, "a2")).status).toBe(200);
  expect((await grants.remove("a2", "a1")).ok).toBe(true);

  // The second redemption writes the first invite, then the grant, then itself. Each of the three writes fails in turn.
  const failures = [
    routes(failingSaves(invites, [one.id]), grants),
    routes(invites, failingGrants(grants, (account, sender) => account === "a2" && sender === "a1")),
    routes(failingSaves(invites, [two.id]), grants),
  ];
  for (const failing of failures) {
    const refused = await failing.handle(
      await tokenRequest("POST", `${INVITES_URL}/${two.id}/redemption`, "a2", { key: two.key, acceptance: ACCEPTANCE }),
    );
    expect(refused.status).toBe(500);
    // Nothing was written: no grant, the first invite keeps its earlier state, the second invite stays open.
    expect(await stateOf(grants, "a2", "a1")).toBeNull();
    expect(opened(await invites.read(one.id)).grantBefore).toBe("granted");
    expect(await inviteOf("a1", two.id)).toMatchObject({ state: "open", redeemer: null, acceptance: null });
  }

  // A store that writes again redeems the invite, and the block holds in both orders of the decline.
  expect((await redeem(two, "a2")).status).toBe(200);
  expect(opened(await invites.read(one.id)).grantBefore).toBe("absent");
  expect((await decide(two.id, "a1", "declined")).status).toBe(200);
  expect((await decide(one.id, "a1", "declined")).status).toBe(200);
  expect(await stateOf(grants, "a2", "a1")).toBeNull();
});
