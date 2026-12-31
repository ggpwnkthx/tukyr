/**
 * The key packages of the members and the pool of the gateway.
 *
 * A key package is the signed public key material that a member publishes so
 * that a group can add it. One key package is one record of the `RecordStore`
 * with the kind `key-package` and the identifier `<account>/<id>`. The record
 * holds the leaf and the signature key of the key package, its state, its
 * taker and its member `mls`. It holds no private key of a member and no
 * connection token.
 *
 * ## The key package of a request
 *
 * The body of `POST /v1/services/{service}/key-packages` is a JSON object
 * with exactly these members, of which `mls` is the only optional one:
 *
 * | Member | Value |
 * | --- | --- |
 * | `id` | The identifier of the key package, which the member chooses. |
 * | `device_id` | The device whose key package it is. |
 * | `protocol_version` | The protocol version: `mls10`. |
 * | `cipher_suite` | The cipher suite: `0x0001`. |
 * | `leaf` | An object with exactly the members `signature_key` and `credential`. |
 * | `mls` | Optional. The base64url text of the encoded key package of the Messaging Layer Security protocol, of at most 8192 characters. |
 * | `signature` | The base64url of the Ed25519 signature of the key package. |
 *
 * `signature_key` is the base64url of the 32 raw bytes of the Ed25519 public
 * key of the leaf. `credential` is a connection token that binds the identity
 * of the member to that key: its `cnf.jkt` is the RFC 7638 thumbprint of the
 * key, and its subject is the account of the member. The credential is a
 * document and not a request: it carries no proof of possession, and the
 * route verifies it with the check of the connection token alone.
 *
 * The signature covers the UTF-8 bytes of the JSON text of the key package
 * without its `signature` member, with the members in the order of the table
 * and the members of the leaf in the order `signature_key`, `credential`.
 * That text is the output of `JSON.stringify` for this order, so it holds no
 * white space. A body with the member `mls` has it in that text after `leaf`,
 * so the signature covers it; a body without the member has the text of the
 * format that came before.
 *
 * ## What the gateway keeps
 *
 * The gateway verifies the credential when it accepts a key package and keeps
 * no copy of it, because a connection token is a secret. The leaf of the
 * record is therefore the JSON text `{"signature_key":"…"}`, and the account
 * of the record is the subject of the credential.
 *
 * The gateway does not decode the member `mls`: it checks that the member is
 * base64url text of at most 8192 characters and keeps the text as it is. The
 * record of a key package without the member holds `mls` equal to `null`, and
 * a record of an earlier format, which has no member, reads as `null` as well.
 *
 * The segment `{service}` of the path names the service at whose path the key
 * packages are published. This module binds no rule to that segment: the
 * function `serviceKeyPackages` gets no publish policy, and `KeyPackage` has
 * no field for a service.
 *
 * ## The take route and the directory
 *
 * `GET /v1/accounts/{account}/key-packages` answers the key packages of the
 * account that are in the state `available`. It reads the pool at every
 * request and keeps no copy of the list. An entry is a JSON object with the
 * keys `id`, `device_id`, `leaf` and `signature_key`, so the answer holds
 * nothing of a device besides its identifier and its key: no device token, no
 * platform and no subscription. `leaf` is the text of the record,
 * `{"signature_key":"…"}`.
 *
 * `POST /v1/accounts/{account}/key-packages/{package_id}/take` gives a key
 * package to a device. Its answer is the entry of the directory with the
 * member `mls` in addition, so the member that takes the key package gets the
 * protocol part of the key package. The body of the request is the JSON
 * object `{"device_id":"…"}`. The device identifier comes from that body, because a
 * connection token names the account of a member and its key, and no device:
 * the route checks the token and takes the device of the body as the taker
 * without a check against the device store. A key package that exists and is
 * not available gives status 409, and a key package that does not exist gives
 * status 404.
 *
 * The route is the only place of the gateway that sets the state `taken`, and
 * it sets it through `takeKeyPackage`.
 */

import type { TokenCheck } from "../auth/tokens.ts";
import { DEFAULT_MAX_AVAILABLE_KEY_PACKAGES } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface KeyPackage {
  id: string;
  account: string;
  deviceId: string;
  leaf: string;
  signatureKey: string;
  state: string;
  taker: string | null;
  mls: string | null;
}

export interface KeyPackagePool {
  add(item: KeyPackage): Promise<Outcome<void>>;
  available(account: string): Promise<Outcome<KeyPackage[]>>;
  taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>;
  setState(item: KeyPackage): Promise<Outcome<void>>;
}

/** The kind of the record of a key package in the record store. */
const RECORD_KIND = "key-package";

/** The states of a key package (Table 2 of the specification of groups). */
const STATES = new Set(["available", "taken", "used"]);

/** The protocol version of an accepted key package. */
const PROTOCOL_VERSION = "mls10";

/** The cipher suite of an accepted key package. */
const CIPHER_SUITE = "0x0001";

/** The bytes of a raw Ed25519 public key. */
const SIGNATURE_KEY_BYTES = 32;

/** The largest number of characters of the member `mls` of a key package. */
const MLS_MAX_CHARACTERS = 8192;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * The record store of every pool that `openKeyPackagePool` opened.
 *
 * `KeyPackagePool` tells whether a key package is available, and that is all
 * a member of a group needs. The take route must also tell a key package that
 * does not exist from one that is taken or used, and only the store knows
 * that. The map holds no key package: it lets the take route ask the store
 * whether one record exists.
 */
const stores = new WeakMap<KeyPackagePool, RecordStore>();

/**
 * The takes of each key package that run at this moment, by the key of its
 * record. An entry exists while a take of that key package runs.
 */
const takes = new Map<string, Promise<void>>();

/** The members of the body of a request, in the order of the signature. */
const BODY_MEMBERS = ["id", "device_id", "protocol_version", "cipher_suite", "leaf", "signature"];

/** The optional member of the body of a request, which follows the leaf in the order of the signature. */
const MLS_MEMBER = "mls";

/** The members of the leaf of a request, in the order of the signature. */
const LEAF_MEMBERS = ["signature_key", "credential"];

/** A key package of a request, after its body is read. */
interface PublishedKeyPackage {
  id: string;
  deviceId: string;
  protocolVersion: string;
  cipherSuite: string;
  leaf: { signatureKey: string; credential: string };
  /** The member `mls` as the body gives it, before it is read. */
  mls: unknown;
  signature: string;
}

/**
 * Reads the member `mls` of a key package.
 *
 * The value `undefined` is a key package without the member and gives
 * `success(null)`. Base64url text of at most 8192 characters gives
 * `success(text)`, and every other value gives
 * `failure("invalid", "The member mls is not valid.")`. The function does not
 * decode the text: the gateway carries the member and does not read it.
 */
export function parseMls(value: unknown): Outcome<string | null> {
  if (value === undefined) return success(null);
  if (typeof value !== "string" || value.length > MLS_MAX_CHARACTERS || !BASE64URL.test(value)) {
    return failure("invalid", "The member mls is not valid.");
  }
  return success(value);
}

/**
 * Opens the pool of the key packages over a record store.
 *
 * The pool keeps no key package in memory: every method reads the records of
 * the store, so a restart of the gateway keeps the pool.
 */
export function openKeyPackagePool(records: RecordStore): KeyPackagePool {
  const pool: KeyPackagePool = {
    async add(item: KeyPackage): Promise<Outcome<void>> {
      if (!isStorable(item)) {
        return failure(
          "invalid",
          "The account, the identifier and the device identifier of a key package must not be empty and must not hold the character /.",
        );
      }
      const key = recordKey(item.account, item.id);
      const existing = await records.read(RECORD_KIND, key);
      // A key package is used one time: a second key package of the same
      // identifier must not replace one that a member has taken or used.
      if (existing.ok) return failure("conflict", "The key package exists already.");
      if (existing.kind === "failure" && existing.reason !== "not_found") return existing;
      return records.write(RECORD_KIND, key, JSON.stringify(item));
    },

    async available(account: string): Promise<Outcome<KeyPackage[]>> {
      const items = await ofAccount(records, account);
      if (!items.ok) return items;
      return success(items.value.filter((item) => item.state === "available"));
    },

    async taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>> {
      const items = await ofAccount(records, account);
      if (!items.ok) return items;
      return success(items.value.filter((item) => item.state === "taken" && item.taker === deviceId));
    },

    async setState(item: KeyPackage): Promise<Outcome<void>> {
      if (!isName(item.account) || !isName(item.id)) {
        return failure("invalid", "The account and the identifier of a key package must not be empty and must not hold the character /.");
      }
      if (!isState(item.state) || !(item.taker === null || isName(item.taker))) {
        return failure("invalid", "The state of a key package is available, taken or used, and its taker is a device identifier or null.");
      }
      const key = recordKey(item.account, item.id);
      const stored = await readKeyPackage(records, key);
      if (!stored.ok) return stored;
      // Only the state and the taker of the record change: the leaf, the
      // signature key, the device and the member `mls` of a key package stay
      // as they were accepted.
      return records.write(RECORD_KIND, key, JSON.stringify({ ...stored.value, state: item.state, taker: item.taker }));
    },
  };
  stores.set(pool, records);
  return pool;
}

/**
 * Adds the route `POST /v1/services/{service}/key-packages` to a router.
 *
 * A request without a valid connection token gets status 401. The key package
 * of the body is then checked in this order: its shape and its names, its
 * protocol version and its cipher suite, its member `mls`, its signature, the
 * credential of its leaf, and the number of key packages in the state
 * `available` that its device holds. A member `mls` that is not base64url
 * text of at most 8192 characters gets status 400 with the detail "The member
 * mls is not valid.". A key package that passes every check is stored in the
 * state `available` without a taker, and the answer has status 201 and an
 * empty body.
 *
 * `check` checks the connection token of the caller of the request, which is
 * a bound check when the gateway wires one. `credentialCheck` checks the
 * credential of the leaf of the key package: it is the check of the
 * connection token alone, because a credential is a token as a document and
 * comes with no proof of possession. Without the argument the route takes the
 * credential with `check`.
 *
 * `maxAvailableKeyPackages` is the largest number of key packages in the
 * state `available` that a device holds (GRP-4): the setting
 * `MAX_AVAILABLE_KEY_PACKAGES` of the configuration, which defaults to 5.
 */
export function serviceKeyPackages(
  router: Router,
  pool: KeyPackagePool,
  check: TokenCheck,
  credentialCheck: TokenCheck = check,
  maxAvailableKeyPackages: number = DEFAULT_MAX_AVAILABLE_KEY_PACKAGES,
): void {
  router.add("POST", "/v1/services/{service}/key-packages", async (request: Request): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return problem(401, "Unauthorized", "The connection token is absent or not valid.");

    const published = await readPublished(request);
    if (published === null) {
      return problem(400, "Invalid key package", "The body of the request is not a key package.");
    }
    if (!isName(published.id) || !isName(published.deviceId)) {
      return problem(400, "Invalid key package", "The identifier or the device identifier of the key package is not valid.");
    }
    if (published.protocolVersion !== PROTOCOL_VERSION || published.cipherSuite !== CIPHER_SUITE) {
      return problem(400, "Invalid key package", "The protocol version or the cipher suite is not valid.");
    }
    // The member `mls` is read before the signature, so a body whose member is
    // not valid gets the answer of the member whatever its signature is.
    const mls = parseMls(published.mls);
    if (!mls.ok) return problem(400, "Invalid key package", "The member mls is not valid.");
    if (!(await signatureVerifies(published, mls.value))) {
      return problem(400, "Invalid key package", "The signature of the key package is not valid.");
    }

    const credential = await credentialCheck(credentialRequest(request.url, published.leaf.credential));
    if (!credential.ok || credential.value.jkt !== (await thumbprint(published.leaf.signatureKey))) {
      return problem(403, "Unbound credential", "The credential of the leaf does not bind the signature key.");
    }
    const account = credential.value.subject;
    if (!isName(account)) {
      return problem(400, "Invalid key package", "The account of the credential of the leaf is not valid.");
    }

    const available = await pool.available(account);
    if (!available.ok) {
      return problem(500, "Internal Server Error", "The gateway could not read the key packages of the member.");
    }
    const held = available.value.filter((item) => item.deviceId === published.deviceId).length;
    if (held >= maxAvailableKeyPackages) {
      return problem(429, "Too many key packages", `The member has ${maxAvailableKeyPackages} available key packages.`);
    }

    const added = await pool.add({
      id: published.id,
      account,
      deviceId: published.deviceId,
      leaf: JSON.stringify({ signature_key: published.leaf.signatureKey }),
      signatureKey: published.leaf.signatureKey,
      state: "available",
      taker: null,
      mls: mls.value,
    });
    if (!added.ok) {
      if (added.kind === "failure" && added.reason === "conflict") {
        return problem(409, "Key package exists", "The key package exists already.");
      }
      return problem(500, "Internal Server Error", "The gateway could not store the key package.");
    }
    return new Response(null, { status: 201 });
  });
}

/**
 * Takes a key package of an account for a device.
 *
 * The function reads the key package from the pool, sets its state to `taken`
 * and records the device as its taker. It gives the key package in the state
 * `taken` back. A key package that the pool does not hold in the state
 * `available`, because it does not exist, because a member has taken it or
 * because a commit has used it, gives
 * `failure("conflict", "The key package is not available.")`.
 *
 * The takes of one key package run one after the other: the second take of a
 * key package reads the pool after the first one wrote its state. Two requests
 * that arrive at the same moment cannot both take the same key package.
 */
export function takeKeyPackage(
  pool: KeyPackagePool,
  account: string,
  packageId: string,
  deviceId: string,
): Promise<Outcome<KeyPackage>> {
  const key = recordKey(account, packageId);
  const result = (takes.get(key) ?? Promise.resolve()).then(() => takeFromPool(pool, account, packageId, deviceId));
  const done = result.then(settled, settled);
  takes.set(key, done);
  void done.then(() => {
    // A later take has its own entry, which stays until that take is done.
    if (takes.get(key) === done) takes.delete(key);
  });
  return result;
}

/**
 * Adds the routes of the key packages of the accounts to a router:
 * `GET /v1/accounts/{account}/key-packages` and
 * `POST /v1/accounts/{account}/key-packages/{package_id}/take`.
 *
 * A request without a valid connection token gets status 401. Every valid
 * token may read the directory of every account and take a key package of
 * every account, because a member adds the device of another account to a
 * conversation group.
 *
 * `check` checks the connection token of the caller of each request, which is
 * a bound check when the gateway wires one.
 *
 * The directory answers the key packages of the account that are in the state
 * `available`, read from the pool at the time of the request.
 *
 * The take route reads the device of the body of the request and gives the
 * key package to that device: status 200 and the entry of the key package
 * with the member `mls`, which is `null` for a key package without it,
 * status 400 if the body is not `{"device_id":"…"}` with a device identifier
 * that is not empty and holds no `/`, status 404 if the key package does not
 * exist, and status 409 if it exists and is not available.
 */
export function keyPackageRoutes(router: Router, pool: KeyPackagePool, check: TokenCheck): void {
  router.add("GET", "/v1/accounts/{account}/key-packages", async (request: Request, params: Record<string, string>): Promise<Response> => {
    const caller = await check(request);
    if (!caller.ok) return problem(401, "Unauthorized", "The connection token is absent or not valid.");

    const available = await pool.available(params.account ?? "");
    if (!available.ok) {
      return problem(500, "Internal Server Error", "The gateway could not read the key packages of the account.");
    }
    return Response.json(available.value.map(directoryEntry));
  });

  router.add(
    "POST",
    "/v1/accounts/{account}/key-packages/{package_id}/take",
    async (request: Request, params: Record<string, string>): Promise<Response> => {
      const caller = await check(request);
      if (!caller.ok) return problem(401, "Unauthorized", "The connection token is absent or not valid.");

      const deviceId = await readDeviceId(request);
      if (deviceId === null) {
        return problem(400, "Invalid request", "The body of the request is not a take request.");
      }
      const account = params.account ?? "";
      const packageId = params.package_id ?? "";
      if (!isName(account) || !isName(packageId)) return problem(404, "Not Found", "The key package does not exist.");

      const taken = await takeKeyPackage(pool, account, packageId, deviceId);
      if (taken.ok) return Response.json(takenEntry(taken.value));
      if (taken.kind === "failure" && taken.reason === "conflict") {
        return (await keyPackageExists(pool, account, packageId))
          ? problem(409, "Key package not available", "The key package is not available.")
          : problem(404, "Not Found", "The key package does not exist.");
      }
      return problem(500, "Internal Server Error", "The gateway could not take the key package.");
    },
  );
}

/** The entry of a key package in the answer of the directory: its identifier, its device, its leaf and its signature key. */
function directoryEntry(item: KeyPackage): { id: string; device_id: string; leaf: string; signature_key: string } {
  return { id: item.id, device_id: item.deviceId, leaf: item.leaf, signature_key: item.signatureKey };
}

/** The entry of a key package in the answer of the take route: the entry of the directory and the member `mls`. */
function takenEntry(item: KeyPackage): { id: string; device_id: string; leaf: string; signature_key: string; mls: string | null } {
  return { ...directoryEntry(item), mls: item.mls };
}

/** Reads the key package of the pool and sets its state to `taken` for the device. */
async function takeFromPool(
  pool: KeyPackagePool,
  account: string,
  packageId: string,
  deviceId: string,
): Promise<Outcome<KeyPackage>> {
  const available = await pool.available(account);
  if (!available.ok) return available;
  const found = available.value.find((item) => item.id === packageId);
  if (found === undefined) return failure("conflict", "The key package is not available.");
  const taken: KeyPackage = { ...found, state: "taken", taker: deviceId };
  const stored = await pool.setState(taken);
  if (!stored.ok) return stored;
  return success(taken);
}

/** The value of a take that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/**
 * Tells whether a key package exists, in any state.
 *
 * A pool that `openKeyPackagePool` did not open cannot tell a key package that
 * does not exist from one that is not available: the answer is `true`.
 */
async function keyPackageExists(pool: KeyPackagePool, account: string, packageId: string): Promise<boolean> {
  const records = stores.get(pool);
  if (records === undefined) return true;
  return (await records.read(RECORD_KIND, recordKey(account, packageId))).ok;
}

/** Reads the device identifier of the body of a take request, or `null` if the body is not one. */
async function readDeviceId(request: Request): Promise<string | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !hasExactMembers(parsed, ["device_id"])) return null;
  const deviceId = parsed.device_id;
  return typeof deviceId === "string" && isName(deviceId) ? deviceId : null;
}

/** The key of the record of a key package: the account, the character `/` and the identifier. */
function recordKey(account: string, id: string): string {
  return `${account}/${id}`;
}

/** A name that is a whole segment of the key of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isState(value: string): boolean {
  return STATES.has(value);
}

/** Tells whether a key package can be stored: its names and its state are valid. */
function isStorable(item: KeyPackage): boolean {
  return (
    isName(item.account) &&
    isName(item.id) &&
    isName(item.deviceId) &&
    isState(item.state) &&
    (item.taker === null || isName(item.taker))
  );
}

/**
 * Reads every key package of an account from the store.
 *
 * The keys of the records of an account start with the account. A record that
 * is not a key package record stops the read.
 */
async function ofAccount(records: RecordStore, account: string): Promise<Outcome<KeyPackage[]>> {
  const keys = await records.list(RECORD_KIND);
  if (!keys.ok) return keys;
  const items: KeyPackage[] = [];
  for (const key of keys.value) {
    if (!key.startsWith(`${account}/`)) continue;
    const item = await readKeyPackage(records, key);
    if (!item.ok) return item;
    items.push(item.value);
  }
  return success(items);
}

/** Reads the key package of a key of the store. */
async function readKeyPackage(records: RecordStore, key: string): Promise<Outcome<KeyPackage>> {
  const read = await records.read(RECORD_KIND, key);
  if (!read.ok) return read;
  const item = parseKeyPackage(read.value);
  if (item === null || recordKey(item.account, item.id) !== key) {
    return failure("corrupt", "A key package record of the data directory is not a key package record.");
  }
  return success(item);
}

function parseKeyPackage(value: string): KeyPackage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { id, account, deviceId, leaf, signatureKey, state, taker } = parsed;
  if (typeof id !== "string" || typeof account !== "string" || typeof deviceId !== "string") return null;
  if (typeof leaf !== "string" || typeof signatureKey !== "string") return null;
  if (typeof state !== "string" || !isState(state)) return null;
  if (taker !== null && typeof taker !== "string") return null;
  // A record of the format that came before has no member `mls`, and a record
  // of a key package without the member holds `null`.
  const mls = parsed.mls === undefined || parsed.mls === null ? success(null) : parseMls(parsed.mls);
  if (!mls.ok) return null;
  return { id, account, deviceId, leaf, signatureKey, state, taker, mls: mls.value };
}

/** Reads the key package of the body of a request, or `null` if the body is not one. */
async function readPublished(request: Request): Promise<PublishedKeyPackage | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !hasBodyMembers(parsed)) return null;
  const { id, device_id: deviceId, protocol_version: protocolVersion, cipher_suite: cipherSuite, leaf, signature } = parsed;
  if (typeof id !== "string" || typeof deviceId !== "string") return null;
  if (typeof protocolVersion !== "string" || typeof cipherSuite !== "string" || typeof signature !== "string") return null;
  if (!isRecord(leaf) || !hasExactMembers(leaf, LEAF_MEMBERS)) return null;
  const { signature_key: signatureKey, credential } = leaf;
  if (typeof signatureKey !== "string" || typeof credential !== "string") return null;
  return { id, deviceId, protocolVersion, cipherSuite, leaf: { signatureKey, credential }, mls: parsed.mls, signature };
}

/** Tells whether a body has the members of a key package, with or without the optional member `mls`. */
function hasBodyMembers(value: Record<string, unknown>): boolean {
  return hasExactMembers(value, BODY_MEMBERS) || hasExactMembers(value, [...BODY_MEMBERS, MLS_MEMBER]);
}

function hasExactMembers(value: Record<string, unknown>, members: string[]): boolean {
  return Object.keys(value).length === members.length && members.every((member) => Object.hasOwn(value, member));
}

/** The text that the signature of a key package covers. */
function signingInput(published: PublishedKeyPackage, mls: string | null): string {
  const body = {
    id: published.id,
    device_id: published.deviceId,
    protocol_version: published.protocolVersion,
    cipher_suite: published.cipherSuite,
    leaf: { signature_key: published.leaf.signatureKey, credential: published.leaf.credential },
  };
  // A body without the member `mls` has the text of the format that came
  // before, without a change.
  return JSON.stringify(mls === null ? body : { ...body, mls });
}

/** Tells whether the signature of a key package verifies with the signature key of its leaf. */
async function signatureVerifies(published: PublishedKeyPackage, mls: string | null): Promise<boolean> {
  const key = decodeBase64url(published.leaf.signatureKey);
  if (key === null || key.length !== SIGNATURE_KEY_BYTES) return false;
  const signature = decodeBase64url(published.signature);
  if (signature === null) return false;
  try {
    const publicKey = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signature,
      new TextEncoder().encode(signingInput(published, mls)),
    );
  } catch {
    return false;
  }
}

/**
 * The RFC 7638 thumbprint of an Ed25519 public key: the base64url of the
 * SHA-256 hash of the JSON Web Key `{"crv":"Ed25519","kty":"OKP","x":"…"}`,
 * whose members are in lexicographic order and hold no white space. The value
 * `x` is the base64url of the raw public key.
 */
async function thumbprint(signatureKey: string): Promise<string> {
  const jwk = JSON.stringify({ crv: "Ed25519", kty: "OKP", x: signatureKey });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(jwk));
  return Buffer.from(digest).toString("base64url");
}

/**
 * A request that carries the credential of a leaf, for the check of the
 * connection token, which reads the `Authorization` header of a request.
 */
function credentialRequest(url: string, credential: string): Request {
  return new Request(url, { headers: { authorization: `Bearer ${credential}` } });
}

/** The bytes of a base64url text, or `null` if the text is not base64url in its canonical form. */
function decodeBase64url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.toString("base64url") === value ? new Uint8Array(decoded) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
