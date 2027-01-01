/**
 * The group engine of the client library over the protocol package.
 *
 * The key packages that a test adds to a group go through the real gateway
 * of the test process: the engine makes the key package, the test publishes it
 * at `POST /v1/services/p1/key-packages` with a connection token of the test
 * issuer that is bound to the signature key of the device, and it takes the
 * key package at `POST /v1/accounts/{account}/key-packages/{id}/take`. The
 * entry of `add` is the JSON of the answer of the take route with the
 * requested account, as the outbox of the library builds it.
 *
 * The gateway listens on a port of the loopback interface, its data directory
 * is a temporary directory that the test removes, and its clock is a clock
 * that stands still. No test waits for a real time.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { openContactBook, type ContactBook } from "../src/client/contacts.ts";
import { loadIdentity, readCertificate, type Identity } from "../src/client/identity.ts";
import { fromBase64Url, toBase64Url } from "../src/client/keys.ts";
import {
  openGroupEngine,
  type CommitRule,
  type GroupCrypto,
  type GroupEngine,
  type GroupState,
} from "../src/client/mls.ts";
import { openSealedStore, type ClientStore, type SealedStore } from "../src/client/store.ts";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import type { Failure, Outcome, Unknown } from "../src/result.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import {
  clientStateDecoder,
  decode,
  defaultCredentialTypes,
  encode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  protocolVersions,
  wireformats,
  type ClientState,
  type Credential,
  type KeyPackage,
  type MlsKeyPackage,
  type MlsMessage,
} from "ts-mls";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The path at which a test publishes a key package. */
const PUBLISH_PATH = "/v1/services/p1/key-packages";

const encoder = new TextEncoder();

let issuer: TestIssuer;
let environment: TestEnv;
let gateway: GatewayHandle;
let base: string;

beforeAll(async () => {
  const clock: Clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url, PORT: "0" });
  const loaded = loadConfig(environment.env);
  if (!loaded.ok) throw new Error("The environment of the test is not valid.");
  const started = await startGateway(environment.env, { clock, publicOrigin: ORIGIN });
  if (!started.ok) throw new Error("The gateway of the test does not start.");
  gateway = started.value;
  base = `http://127.0.0.1:${gateway.port}`;
});

afterAll(async () => {
  await gateway.stop();
  await issuer.close();
  environment.cleanup();
});

/** A client device of a test: its identity, its contact book, its storage and its engine. */
interface Client {
  identity: Identity;
  book: ContactBook;
  store: SealedStore;
  raw: ClientStore;
  /** The storage key of the device, which a second engine over the same storage reads again. */
  key: CryptoKey;
  engine: GroupEngine & GroupCrypto;
  /** The signature key of the device, as its certificate names it. */
  signatureKey: string;
  /** The connection token of the device, which the test issuer signed for its signature key. */
  token: string | null;
}

/** A conversation of two members: `a1` created the group and added `a2`. */
interface Conversation {
  a1: Client;
  a2: Client;
  /** The state of `a1` after the commit that added `a2`. */
  group: GroupState;
  /** The state of `a2` after the welcome. */
  joined: GroupState;
  /** The welcome that added `a2`. */
  welcome: string;
}

/** The body of a key package that `keyPackage` gives. */
interface KeyPackageBody {
  id: string;
  device_id: string;
  protocol_version: string;
  cipher_suite: string;
  leaf: { signature_key: string };
  mls: string;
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

/** A client device over a storage in the memory of the test, or over the given storage. */
async function client(account: string, deviceId: string, raw: ClientStore = memoryStore()): Promise<Client> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The storage key of the test is not a secret key.");
  const store = openSealedStore(raw, key);
  const identity = value(await loadIdentity(store, account, deviceId));
  const book = openContactBook(store);
  const signatureKey = value(await readCertificate(identity.certificate)).signatureKey;
  return { identity, book, store, raw, key, engine: openGroupEngine(identity, book, store), signatureKey, token: null };
}

/** Pins the identity key of a client for the book of another client, as an accepted invite does. */
async function pin(book: ContactBook, other: Client): Promise<void> {
  value(await book.pin(other.identity.account, other.identity.identityKey, "invited"));
}

/** The connection token of a client, which the test issuer signs for the signature key of the client. */
async function tokenOf(client: Client): Promise<string> {
  client.token ??= await issuer.token({
    sub: client.identity.account,
    aud: "tukyr",
    scope: "tukyr",
    cnf: { jkt: await thumbprint(client.signatureKey) },
  });
  return client.token;
}

/** Sends a request with the connection token of a client and a proof of possession for the public origin. */
async function call(client: Client, method: string, path: string, body?: unknown): Promise<Response> {
  const token = await tokenOf(client);
  const header = { typ: "dpop+jwt", alg: "EdDSA", jwk: { kty: "OKP", crv: "Ed25519", x: client.signatureKey } };
  const claims = {
    htm: method,
    htu: `${ORIGIN}${path}`,
    iat: NOW,
    jti: crypto.randomUUID(),
    ath: toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token)))),
  };
  const signingInput = `${toBase64Url(encoder.encode(JSON.stringify(header)))}.${toBase64Url(encoder.encode(JSON.stringify(claims)))}`;
  const proof = `${signingInput}.${await client.identity.sign(encoder.encode(signingInput))}`;
  return fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      dpop: proof,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The body of a key package in the form that the gateway signs, without its signature. */
async function publishBody(client: Client, made: KeyPackageBody): Promise<Record<string, unknown>> {
  return {
    id: made.id,
    device_id: made.device_id,
    protocol_version: made.protocol_version,
    cipher_suite: made.cipher_suite,
    leaf: { signature_key: made.leaf.signature_key, credential: await tokenOf(client) },
    mls: made.mls,
  };
}

/** Publishes a key package of the engine at the gateway and gives the body that it published. */
async function publish(client: Client, given?: KeyPackageBody): Promise<KeyPackageBody> {
  const made = given ?? keyPackageBody(value(await client.engine.keyPackage()));
  const body = await publishBody(client, made);
  const signature = await client.identity.sign(encoder.encode(JSON.stringify(body)));
  const response = await call(client, "POST", PUBLISH_PATH, { ...body, signature });
  expect(response.status).toBe(201);
  return made;
}

/** Takes a key package of an account at the gateway and gives the JSON of the entry of `add` for it. */
async function take(client: Client, account: string, id: string): Promise<string> {
  const response = await call(client, "POST", `/v1/accounts/${account}/key-packages/${id}/take`, {
    device_id: client.identity.deviceId,
  });
  expect(response.status).toBe(200);
  const answer: unknown = await response.json();
  if (!isRecord(answer)) throw new Error("The answer of the take route is no JSON object.");
  return JSON.stringify({ ...answer, account });
}

/** Publishes a key package of a client and takes it for its own account. */
async function taken(client: Client): Promise<string> {
  const made = await publish(client);
  return take(client, client.identity.account, made.id);
}

/** The identifier of a group: the base64url of 32 bytes that the creator chooses. */
function groupId(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** A conversation of `a1` and `a2`, whose key package went through the gateway. */
async function conversation(): Promise<Conversation> {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  await pin(a2.book, a1);
  const created = value(await a1.engine.create(groupId()));
  const changed = value(await a1.engine.change(created, [await taken(a2)], [], true));
  if (changed.welcome === null) throw new Error("The commit of the test has no welcome.");
  const joined = value(await a2.engine.join(changed.welcome, null));
  // The caller stores the state, and then tells the engine that the key package is used.
  value(await a2.engine.joined(changed.welcome));
  return { a1, a2, group: changed.state, joined, welcome: changed.welcome };
}

/** The rule that allows each commit. */
const allowAll: CommitRule = () => true;

/** The key package of a value that `keyPackage` gave. */
function keyPackageBody(value: object): KeyPackageBody {
  if (!isRecord(value)) throw new Error("The key package is no JSON object.");
  const { id, device_id: deviceId, protocol_version: protocolVersion, cipher_suite: cipherSuite, leaf, mls } = value;
  if (typeof id !== "string" || typeof deviceId !== "string" || typeof protocolVersion !== "string") {
    throw new Error("The key package has no identifier, device or protocol version.");
  }
  if (typeof cipherSuite !== "string" || typeof mls !== "string" || !isRecord(leaf) || typeof leaf.signature_key !== "string") {
    throw new Error("The key package has no cipher suite, leaf or protocol part.");
  }
  return { id, device_id: deviceId, protocol_version: protocolVersion, cipher_suite: cipherSuite, leaf: { signature_key: leaf.signature_key }, mls };
}

/** The key package of a text that holds a key package message of the protocol. */
function keyPackageOf(mls: string): KeyPackage {
  const message = decode(mlsMessageDecoder, fromBase64Url(mls) ?? new Uint8Array());
  if (message === undefined || message.wireformat !== wireformats.mls_key_package) {
    throw new Error("The text is no key package of the protocol.");
  }
  return message.keyPackage;
}

/** The value of a result that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`The outcome is not a success: ${text(outcome)}`);
  return outcome.value;
}

/** The reason of a result that is not a success, with its message. */
function reason(outcome: Outcome<unknown>): string {
  if (outcome.ok) throw new Error("The outcome is a success.");
  return outcome.kind === "failure" ? outcome.reason : `unknown: ${outcome.cause}`;
}

/** The text of a result that is not a success. */
function text(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** The thumbprint of RFC 7638 of an Ed25519 public key, which the `cnf` claim of a connection token names. */
async function thumbprint(x: string): Promise<string> {
  const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${x}"}`;
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonical))));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The state of the protocol package that a state of the library holds. */
function rawState(state: GroupState): ClientState {
  const client = decode(clientStateDecoder, fromBase64Url(state.bytes) ?? new Uint8Array());
  if (client === undefined) throw new Error("The state of the test is no state of the protocol package.");
  return client;
}

/** The payload of a message of the protocol. */
function payload(message: MlsMessage): string {
  return toBase64Url(encode(mlsMessageEncoder, message));
}

/** The basic credential of a device certificate. */
function basic(certificate: string): Credential {
  return { credentialType: defaultCredentialTypes.basic, identity: encoder.encode(certificate) };
}

/** The entry of `add` for a key package that a test made. */
function entryOf(keyPackage: KeyPackage, account: string): string {
  const message: MlsKeyPackage = { wireformat: wireformats.mls_key_package, keyPackage, version: protocolVersions.mls10 };
  return JSON.stringify({ account, mls: payload(message) });
}

test("IDN-4: the credential of a leaf is the device certificate", async () => {
  const a1 = await client("a1", "d1");
  const made = keyPackageBody(value(await a1.engine.keyPackage()));
  const leaf = keyPackageOf(made.mls).leafNode;
  expect(leaf.credential.credentialType).toBe(defaultCredentialTypes.basic);
  expect(leaf.credential).toEqual(basic(a1.identity.certificate));
  expect(leaf.signaturePublicKey.length).toBe(32);

  const state = value(await a1.engine.create(groupId()));
  const own = rawState(state).ratchetTree[0];
  if (own?.nodeType !== nodeTypes.leaf) throw new Error("The group of the test has no leaf.");
  expect(own.leaf.credential).toEqual(basic(a1.identity.certificate));
  expect(state.accounts).toEqual(["a1"]);
  expect(state.leaves).toEqual(["d1"]);
});

test("IDN-12: a key package without a protocol part is refused", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  const group = value(await a1.engine.create(groupId()));

  // The gateway accepts a key package without the member `mls`, and the take route gives `null` for it.
  const made = keyPackageBody(value(await a2.engine.keyPackage()));
  const { mls, ...without } = await publishBody(a2, made);
  const signature = await a2.identity.sign(encoder.encode(JSON.stringify(without)));
  expect((await call(a2, "POST", PUBLISH_PATH, { ...without, signature })).status).toBe(201);
  const entry = await take(a1, "a2", made.id);
  expect(JSON.parse(entry).mls).toBeNull();

  expect(reason(await a1.engine.change(group, [entry], [], true))).toBe("key_package");
  expect(reason(await a1.engine.change(group, [JSON.stringify({ account: "a2" })], [], true))).toBe("key_package");
  expect(reason(await a1.engine.change(group, [JSON.stringify({ account: "a2", mls: "not base64url!" })], [], true))).toBe("key_package");
  expect(reason(await a1.engine.change(group, ["no json"], [], true))).toBe("key_package");
  expect((await a1.engine.change(group, [entryOf(keyPackageOf(made.mls), "a2")], [], true)).ok).toBe(true);
});

test("LIB-4: a used message key is gone", async () => {
  const { a1, a2, group, joined } = await conversation();
  const sent = value(await a1.engine.encrypt(group, "hello"));
  const first = value(await a2.engine.process(joined, sent.message, allowAll));
  expect(first.content).toBe("hello");
  expect(first.sender).toBe("a1");

  // The state that the receiver stored holds no key of the message any more.
  const second = await a2.engine.process(first.state, sent.message, allowAll);
  expect(reason(second)).toBe("decrypt");
  expect(text(second as Failure)).toBe("The message does not decrypt.");
});

test("LIB-1: the library builds for a browser", async () => {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/client/mls.ts")], target: "browser" });
  expect(built.success).toBe(true);
  const output = built.outputs[0];
  if (output === undefined) throw new Error("The build of the test has no output.");
  const text = await output.text();
  const runtimeImports = text.match(/(?:from|import)\s*\(?\s*["'](?:bun|node):[^"']+["']/g) ?? [];
  expect(runtimeImports).toEqual([]);
});

test("IDN-41: a key package of another account is refused", async () => {
  const a1 = await client("a1", "d1");
  const a3 = await client("a3", "d3");
  await pin(a1.book, a3);
  const group = value(await a1.engine.create(groupId()));
  const answer: unknown = JSON.parse(await taken(a3));
  if (!isRecord(answer)) throw new Error("The entry of the test is no JSON object.");
  // The answer of a gateway that gives the key package of `a3` for a request for `a2`.
  const entry = JSON.stringify({ ...answer, account: "a2" });
  expect(reason(await a1.engine.change(group, [entry], [], true))).toBe("other_account");

  // The same key package is added for the account that its certificate names.
  const changed = value(await a1.engine.change(group, [JSON.stringify(answer)], [], true));
  expect(changed.state.accounts).toEqual(["a1", "a3"]);
});
