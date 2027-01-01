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
 *
 * The tests that need a message that the library never makes build it with
 * the protocol package itself, in a context of the test whose authentication
 * service accepts each credential. That context makes the message of the
 * attacker; the engine under test checks it with its own service.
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
import { inTurn, openSealedStore, type ClientStore, type SealedStore } from "../src/client/store.ts";
import type { Clock } from "../src/clock.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import type { Failure, Outcome, Unknown } from "../src/result.ts";
import { createTestEnv, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import {
  clientStateDecoder,
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  createProposal,
  decode,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  getCiphersuiteImpl,
  joinGroupExternal,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  proposeAddExternal,
  protocolVersions,
  wireformats,
  type CiphersuiteImpl,
  type ClientState,
  type Credential,
  type KeyPackage,
  type Lifetime,
  type MlsContext,
  type MlsKeyPackage,
  type MlsMessage,
  type PrivateKeyPackage,
  type Proposal,
  type SignatureKeyPair,
} from "ts-mls";

/** The origin at which the gateway of the tests is reached. */
const ORIGIN = "https://gateway.test";

/** The time of the clock of the tests. */
const NOW = 1_700_000_000;

/** The path at which a test publishes a key package. */
const PUBLISH_PATH = "/v1/services/p1/key-packages";

/** The prefix of the name under which the engine stores the private part of a key package. */
const KEY_PACKAGE_PREFIX = "mls/key-package/";

/** The name of the cipher suite 1 of RFC 9420. */
const CIPHER_SUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519";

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

// The helpers of the tests that build a message that the library never makes.

/** The cipher suite of the tests. */
async function cipherSuite(): Promise<CiphersuiteImpl> {
  return getCiphersuiteImpl(CIPHER_SUITE);
}

/** A context of the protocol package whose authentication service accepts each credential. */
function rawContext(cs: CiphersuiteImpl): MlsContext {
  return {
    cipherSuite: cs,
    authService: {
      batchSize: 32,
      validateCredentialBatch(): Promise<{ kind: "ok" }> {
        return Promise.resolve({ kind: "ok" });
      },
    },
  };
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

/** The signature key pair of an identity, in the form that the package uses. */
async function signatureKeys(identity: Identity): Promise<SignatureKeyPair> {
  const [publicKey, signKey] = await Promise.all([
    crypto.subtle.exportKey("raw", identity.signatureKeys.publicKey),
    crypto.subtle.exportKey("pkcs8", identity.signatureKeys.privateKey),
  ]);
  return { publicKey: new Uint8Array(publicKey), signKey: new Uint8Array(signKey) };
}

/** A key package that the test makes for a credential, with a signature key pair of the test or of an identity. */
async function madeKeyPackage(
  cs: CiphersuiteImpl,
  credential: Credential,
  keys?: SignatureKeyPair,
  lifetime?: Lifetime,
): Promise<{ publicPackage: KeyPackage; privatePackage: PrivateKeyPackage }> {
  return generateKeyPackageWithKey({
    credential,
    signatureKeyPair: keys ?? (await cs.signature.keygen()),
    cipherSuite: cs,
    lifetime,
    capabilities: {
      versions: [protocolVersions.mls10],
      ciphersuites: [cs.id],
      extensions: [],
      proposals: [],
      credentials: [defaultCredentialTypes.basic, defaultCredentialTypes.x509],
    },
  });
}

/**
 * The other texts of the bytes of a payload: each bit flipped in its turn,
 * every bit flipped at once, and one byte appended.
 */
function forms(text: string): string[] {
  const bytes = fromBase64Url(text);
  if (bytes === null) throw new Error("The payload of the test is no base64url text.");
  const forms: string[] = [];
  for (let index = 0; index < bytes.length; index += 1) {
    for (let bit = 0; bit < 8; bit += 1) {
      const changed = bytes.slice();
      changed[index] = (changed[index] ?? 0) ^ (1 << bit);
      forms.push(toBase64Url(changed));
    }
  }
  forms.push(toBase64Url(bytes.map((byte) => byte ^ 0xff)));
  forms.push(toBase64Url(new Uint8Array([...bytes, 0])));
  return forms;
}

/** Two other texts of the bytes of a message: another version, and one byte appended. */
function otherForms(text: string): string[] {
  const bytes = fromBase64Url(text);
  if (bytes === null) throw new Error("The message of the test is no base64url text.");
  // The first two bytes of a message of the protocol are its version.
  const version = bytes.slice();
  version[0] = (version[0] ?? 0) ^ 0x01;
  return [toBase64Url(version), toBase64Url(new Uint8Array([...bytes, 0]))];
}

/** The entry of `add` for a key package that a test made. */
function entryOf(keyPackage: KeyPackage, account: string): string {
  const message: MlsKeyPackage = { wireformat: wireformats.mls_key_package, keyPackage, version: protocolVersions.mls10 };
  return JSON.stringify({ account, mls: payload(message) });
}

/** A contact of the two members of a conversation, whose key package went through the gateway. */
async function thirdMember(a1: Client, a2: Client): Promise<Client> {
  const a3 = await client("a3", "d3");
  await pin(a1.book, a3);
  await pin(a2.book, a3);
  return a3;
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

test("LIB-4: a stored key package survives a restart", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  await pin(a2.book, a1);

  // The first engine of `a2` makes the key package and stores its private part.
  const made = await publish(a2);
  expect(await a2.raw.list(KEY_PACKAGE_PREFIX)).toHaveLength(1);

  // The second engine of `a2` is a new engine over the same storage, as after a restart of the application.
  const restarted = openGroupEngine(a2.identity, openContactBook(a2.store), openSealedStore(a2.raw, a2.key));

  const group = value(await a1.engine.create(groupId()));
  const changed = value(await a1.engine.change(group, [await take(a1, "a2", made.id)], [], true));
  if (changed.welcome === null) throw new Error("The commit of the test has no welcome.");
  const joined = value(await restarted.join(changed.welcome, null));
  expect(joined.accounts).toEqual(["a1", "a2"]);
  expect(joined.leaves).toEqual(["d1", "d2"]);

  // The key package stays stored until the caller stored the state and told the engine so.
  expect(await a2.raw.list(KEY_PACKAGE_PREFIX)).toHaveLength(1);
  value(await restarted.joined(changed.welcome));
  expect(await a2.raw.list(KEY_PACKAGE_PREFIX)).toHaveLength(0);
});

test("LIB-3: a join that was not stored can be repeated", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  await pin(a2.book, a1);
  const group = value(await a1.engine.create(groupId()));
  const changed = value(await a1.engine.change(group, [await taken(a2)], [], true));
  if (changed.welcome === null) throw new Error("The commit of the test has no welcome.");

  // The first join succeeds, and the process stops before the caller stored the state.
  const first = value(await a2.engine.join(changed.welcome, null));
  expect(await a2.raw.list(KEY_PACKAGE_PREFIX)).toHaveLength(1);

  // A new engine over the same storage joins again with the same welcome.
  const restarted = openGroupEngine(a2.identity, openContactBook(a2.store), openSealedStore(a2.raw, a2.key));
  const second = value(await restarted.join(changed.welcome, null));
  expect(second.bytes).toBe(first.bytes);
  expect(second.accounts).toEqual(["a1", "a2"]);

  // After the state is stored, the key package is removed and the welcome does not open the group again.
  expect(value(await restarted.joined(changed.welcome))).toBeUndefined();
  expect(await a2.raw.list(KEY_PACKAGE_PREFIX)).toEqual([]);
  expect(reason(await restarted.join(changed.welcome, null))).toBe("decrypt");

  // A second call is a success.
  expect((await restarted.joined(changed.welcome)).ok).toBe(true);

  // A call for a welcome that names no stored key package of the device is a success, and removes nothing.
  await taken(a2);
  const a3 = await client("a3", "d3");
  await pin(a1.book, a3);
  const other = value(await a1.engine.change(group, [await taken(a3)], [], true));
  if (other.welcome === null) throw new Error("The commit of the test has no welcome.");
  expect((await restarted.joined(other.welcome)).ok).toBe(true);
  expect((await restarted.joined("no welcome")).ok).toBe(true);
  expect(await a2.raw.list(KEY_PACKAGE_PREFIX)).toHaveLength(1);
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

test("IDN-4: two members exchange a message", async () => {
  const { a1, a2, group, joined } = await conversation();
  expect(group.epoch).toBe(1);
  expect(joined.epoch).toBe(1);
  expect(joined.groupId).toBe(group.groupId);

  const first = value(await a1.engine.encrypt(group, "hello"));
  const received = value(await a2.engine.process(joined, first.message, allowAll));
  expect(received.content).toBe("hello");
  expect(received.sender).toBe("a1");

  const second = value(await a2.engine.encrypt(received.state, "hi"));
  const answer = value(await a1.engine.process(first.state, second.message, allowAll));
  expect(answer.content).toBe("hi");
  expect(answer.sender).toBe("a2");
  expect(answer.state.epoch).toBe(1);
  expect(answer.state.accounts).toEqual(["a1", "a2"]);
  expect(received.state.accounts).toEqual(["a1", "a2"]);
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

test("IDN-4: a member with an unknown identity is refused", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  const group = value(await a1.engine.create(groupId()));
  const entry = await taken(a2);

  expect(reason(await a1.engine.change(group, [entry], [], true))).toBe("unknown_member");
  expect(value(await a1.book.read("a2"))).toBeNull();
});

test("IDN-9 IDN-10: a key package of the engine goes through the gateway", async () => {
  const { a1, a2, joined, welcome } = await conversation();
  const made = keyPackageBody(value(await a1.engine.keyPackage()));
  const body = await publishBody(a1, made);
  const signature = await a1.identity.sign(encoder.encode(JSON.stringify(body)));
  expect((await call(a1, "POST", PUBLISH_PATH, { ...body, signature })).status).toBe(201);
  const response = await call(a2, "POST", `/v1/accounts/a1/key-packages/${made.id}/take`, { device_id: "d2" });
  expect(response.status).toBe(200);
  const answer: unknown = await response.json();
  if (!isRecord(answer)) throw new Error("The answer of the take route is no JSON object.");
  expect(answer.mls).toBe(made.mls);
  expect(answer.signature_key).toBe(a1.signatureKey);
  expect(answer.device_id).toBe("d1");

  // The key package that `a2` used for the welcome is used up, and a second welcome for it does not decrypt.
  const listed = await a2.store.list(KEY_PACKAGE_PREFIX);
  expect(listed.ok && listed.value).toEqual([]);
  expect(joined.accounts).toEqual(["a1", "a2"]);
  expect(reason(await a2.engine.join(welcome, null))).toBe("decrypt");
});

test("IDN-5 IDN-8: a credential that is no device certificate is refused", async () => {
  const cs = await cipherSuite();
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  const group = value(await a1.engine.create(groupId()));

  // A connection token that the gateway accepts is no device certificate.
  const token = await tokenOf(a2);
  const withToken = await madeKeyPackage(cs, basic(token));
  expect(reason(await a1.engine.change(group, [entryOf(withToken.publicPackage, "a2")], [], true))).toBe("certificate");

  // A certificate whose signature was changed is no device certificate.
  const changed = `${a2.identity.certificate.slice(0, -4)}AAAA`;
  const withChanged = await madeKeyPackage(cs, basic(changed));
  expect(reason(await a1.engine.change(group, [entryOf(withChanged.publicPackage, "a2")], [], true))).toBe("certificate");

  // A credential of another kind than a basic credential is refused.
  const x509: Credential = { credentialType: defaultCredentialTypes.x509, certificates: [encoder.encode(a2.identity.certificate)] };
  const withX509 = await madeKeyPackage(cs, x509);
  expect(reason(await a1.engine.change(group, [entryOf(withX509.publicPackage, "a2")], [], true))).toBe("certificate");

  // A key package with a valid certificate of a contact passes the check of the certificate.
  const valid = await madeKeyPackage(cs, basic(a2.identity.certificate), await signatureKeys(a2.identity));
  expect((await a1.engine.change(group, [entryOf(valid.publicPackage, "a2")], [], true)).ok).toBe(true);
  const text = (await a1.engine.change(group, [entryOf(withToken.publicPackage, "a2")], [], true)) as Failure;
  expect(text.message).toBe("The device certificate is not valid.");
  expect(text.message).not.toContain(token);
});

test("IDN-6: the own device is accepted only with its own certificate and key", async () => {
  const cs = await cipherSuite();
  const a1 = await client("a1", "d1");
  const group = value(await a1.engine.create(groupId()));

  // A leaf with the certificate of the device and another signature key.
  const otherKey = await madeKeyPackage(cs, basic(a1.identity.certificate));
  expect(reason(await a1.engine.change(group, [entryOf(otherKey.publicPackage, "a1")], [], true))).toBe("leaf_key");

  // A leaf with another certificate of the account of the device, which the contact book does not know.
  const twin = await client("a1", "d9");
  const twinKey = await madeKeyPackage(cs, basic(twin.identity.certificate), await signatureKeys(twin.identity));
  expect(reason(await a1.engine.change(group, [entryOf(twinKey.publicPackage, "a1")], [], true))).toBe("certificate");
  expect(value(await a1.book.read("a1"))).toBeNull();

  // The state of another device is no state of this device.
  const a2 = await client("a2", "d2");
  const foreign = value(await a2.engine.create(groupId()));
  expect(reason(await a1.engine.encrypt(foreign, "hello"))).toBe("state");
});

test("IDN-7: a leaf of a changed identity key is refused", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  const group = value(await a1.engine.create(groupId()));

  // The same account with another identity key, as after a new start with an empty storage.
  const other = await client("a2", "d2");
  expect(other.identity.identityKey).not.toBe(a2.identity.identityKey);
  expect(reason(await a1.engine.change(group, [await taken(other)], [], true))).toBe("changed_key");
  const contact = value(await a1.book.read("a2"));
  expect(contact?.state).toBe("changed");
  expect(contact?.presentedKey).toBe(other.identity.identityKey);
});

test("LIB-4: no key of an earlier epoch is kept", async () => {
  const { a1, a2, group, joined } = await conversation();
  const early = value(await a1.engine.encrypt(group, "one"));
  const changed = value(await a1.engine.change(group, [], [], true));
  expect(changed.welcome).toBeNull();
  const next = value(await a2.engine.process(joined, changed.commit, allowAll));
  expect(next.content).toBeNull();
  expect(next.sender).toBe("a1");
  expect(next.state.epoch).toBe(2);

  // The message of the epoch 1 does not decrypt with the state of the epoch 2.
  expect(reason(await a2.engine.process(next.state, early.message, allowAll))).toBe("decrypt");
  expect(rawState(next.state).historicalReceiverData.size).toBe(0);
  expect(rawState(changed.state).historicalReceiverData.size).toBe(0);

  const later = value(await a1.engine.encrypt(changed.state, "two"));
  expect(value(await a2.engine.process(next.state, later.message, allowAll)).content).toBe("two");
});

test("LIB-16: a message that does not decrypt does not stop the next one", async () => {
  const { a1, a2, group, joined } = await conversation();
  const first = value(await a1.engine.encrypt(group, "one"));
  const second = value(await a1.engine.encrypt(first.state, "two"));

  // The last byte of the first message is the end of its authentication tag.
  const bytes = fromBase64Url(first.message);
  if (bytes === null) throw new Error("The message of the test is no base64url text.");
  const last = bytes.length - 1;
  bytes[last] = (bytes[last] ?? 0) ^ 0xff;
  const broken = await a2.engine.process(joined, toBase64Url(bytes), allowAll);
  expect(reason(broken)).toBe("decrypt");
  expect(text(broken as Failure)).not.toContain("one");

  const received = value(await a2.engine.process(joined, second.message, allowAll));
  expect(received.content).toBe("two");
  expect(received.sender).toBe("a1");
});

test("IDN-4: an external commit is refused", async () => {
  const cs = await cipherSuite();
  const { a1, a2, group, joined } = await conversation();
  const a3 = await client("a3", "d3");
  const info = await createGroupInfoWithExternalPubAndRatchetTree(rawState(group), [], cs);
  const keys = await signatureKeys(a3.identity);
  const made = await madeKeyPackage(cs, basic(a3.identity.certificate), keys);
  const external = await joinGroupExternal({
    context: rawContext(cs),
    groupInfo: info,
    keyPackage: made.publicPackage,
    privateKeys: made.privatePackage,
    resync: false,
  });

  const refused = await a1.engine.process(group, payload(external.commit), allowAll);
  expect(reason(refused)).toBe("commit_refused");
  expect(value(await a1.book.read("a3"))).toBeNull();

  // The group of `a1` is unchanged: the next message of `a2` decrypts.
  const answer = value(await a2.engine.encrypt(joined, "hi"));
  expect(value(await a1.engine.process(group, answer.message, allowAll)).content).toBe("hi");
});

test("IDN-4: a proposal from outside the group is refused", async () => {
  const cs = await cipherSuite();
  const { a1, a2, group, joined } = await conversation();
  const a3 = await client("a3", "d3");
  await pin(a1.book, a3);
  const info = await createGroupInfoWithExternalPubAndRatchetTree(rawState(group), [], cs);
  const made = await madeKeyPackage(cs, basic(a3.identity.certificate), await signatureKeys(a3.identity));

  // A public proposal of a sender that is no member of the group.
  const outside = await proposeAddExternal(info, made.publicPackage, made.privatePackage, cs);
  expect(reason(await a1.engine.process(group, payload(outside), allowAll))).toBe("proposal");

  // A proposal of a member of the group, outside a commit.
  const proposal: Proposal = { proposalType: defaultProposalTypes.add, add: { keyPackage: made.publicPackage } };
  const inside = await createProposal({ context: rawContext(cs), state: rawState(joined), proposal });
  expect(reason(await a1.engine.process(group, payload(inside.message), allowAll))).toBe("proposal");

  // No proposal is stored: the state of `a1` holds none, and the next message of `a2` decrypts.
  expect(Object.keys(rawState(group).unappliedProposals)).toEqual([]);
  const answer = value(await a2.engine.encrypt(joined, "hi"));
  expect(value(await a1.engine.process(group, answer.message, allowAll)).content).toBe("hi");
});

test("IDN-4: a commit that replaces the credential of a leaf is refused", async () => {
  const cs = await cipherSuite();
  const { a1, a2, group, joined } = await conversation();
  const a3 = await thirdMember(a1, a2);

  // `a2` replaces its own leaf with the certificate of `a3` and the signature key of `a3`.
  const withOther = await createCommit({
    context: rawContext(cs),
    state: rawState(joined),
    leafNodePatch: { credential: basic(a3.identity.certificate), signatureKeyPair: await signatureKeys(a3.identity) },
  });
  expect(reason(await a1.engine.process(group, payload(withOther.commit), allowAll))).toBe("certificate");

  // `a2` replaces its own leaf with another signature key than the key of its certificate.
  const withOtherKey = await createCommit({
    context: rawContext(cs),
    state: rawState(joined),
    leafNodePatch: { signatureKeyPair: await cs.signature.keygen() },
  });
  expect(reason(await a1.engine.process(group, payload(withOtherKey.commit), allowAll))).toBe("leaf_key");

  // The leaf of `a2` is unchanged: its next message decrypts.
  const answer = value(await a2.engine.encrypt(joined, "hi"));
  const received = value(await a1.engine.process(group, answer.message, allowAll));
  expect(received.content).toBe("hi");
  expect(received.sender).toBe("a2");
  expect(received.state.accounts).toEqual(["a1", "a2"]);
});

test("IDN-4: a payload of another group does not decrypt", async () => {
  const first = await conversation();
  const a1 = first.a1;
  const a3 = await client("a3", "d3");
  await pin(a1.book, a3);
  await pin(a3.book, a1);
  const other = value(await a1.engine.create(groupId()));
  const changed = value(await a1.engine.change(other, [await taken(a3)], [], true));
  if (changed.welcome === null) throw new Error("The commit of the test has no welcome.");
  const joined = value(await a3.engine.join(changed.welcome, null));
  const message = value(await a3.engine.encrypt(joined, "elsewhere"));

  expect(reason(await first.a2.engine.process(first.joined, message.message, allowAll))).toBe("decrypt");
  expect(reason(await a1.engine.process(first.group, message.message, allowAll))).toBe("decrypt");
  expect((await a1.engine.process(changed.state, message.message, allowAll)).ok).toBe(true);
});

test("IDN-4: a state that names another group or other members is refused", async () => {
  const { a1, a2, group, joined } = await conversation();
  const message = value(await a1.engine.encrypt(group, "hello"));

  expect(reason(await a2.engine.process({ ...joined, groupId: groupId() }, message.message, allowAll))).toBe("state");
  expect(reason(await a2.engine.process({ ...joined, epoch: 0 }, message.message, allowAll))).toBe("state");
  expect(reason(await a2.engine.process({ ...joined, accounts: ["a1"] }, message.message, allowAll))).toBe("state");
  expect(reason(await a2.engine.process({ ...joined, leaves: ["d1", "d9"] }, message.message, allowAll))).toBe("state");
  expect(reason(await a2.engine.process({ ...joined, bytes: "not a state" }, message.message, allowAll))).toBe("state");
  expect(reason(await a1.engine.encrypt({ ...group, bytes: joined.bytes }, "hello"))).toBe("state");
  expect(reason(await a1.engine.create(""))).toBe("group_id");
  expect(reason(await a1.engine.create("x".repeat(256)))).toBe("group_id");
  expect(reason(await a1.engine.create("\ud800"))).toBe("group_id");
  expect(value(await a2.engine.process(joined, message.message, allowAll)).content).toBe("hello");
});

test("IDN-4: the rule sees the accounts of the real change", async () => {
  const cs = await cipherSuite();
  const { a1, a2, group, joined } = await conversation();
  const a3 = await thirdMember(a1, a2);

  const changes: { committer: string; added: string[]; removed: string[] }[] = [];
  const record: CommitRule = (change) => {
    changes.push(change);
    return true;
  };
  const added = value(await a1.engine.change(group, [await taken(a3)], [], true));
  const withThird = value(await a2.engine.process(joined, added.commit, record));
  expect(changes).toEqual([{ committer: "a1", added: ["a3"], removed: [] }]);
  expect(withThird.state.accounts).toEqual(["a1", "a2", "a3"]);
  expect(withThird.sender).toBe("a1");

  // A rule that refuses a commit keeps the state: the rule is not called for a message, which then decrypts.
  const second = value(await a1.engine.encrypt(added.state, "hello"));
  const refused = await a2.engine.process(withThird.state, second.message, () => false);
  expect(refused.ok).toBe(true);
  const commit = value(await a1.engine.change(added.state, [], [], true));
  const refusedCommit = await a2.engine.process(withThird.state, commit.commit, () => false);
  expect(reason(refusedCommit)).toBe("commit_refused");
  const again = value(await a2.engine.process(withThird.state, second.message, allowAll));
  expect(again.content).toBe("hello");

  // The removal names the account of the leaf that the package decoded.
  const removed = value(await a1.engine.change(added.state, [], ["d3"], true));
  const without = value(await a2.engine.process(again.state, removed.commit, record));
  expect(changes[1]).toEqual({ committer: "a1", added: [], removed: ["a3"] });
  expect(without.state.accounts).toEqual(["a1", "a2"]);
  expect(without.state.leaves).toEqual(["d1", "d2"]);

  // `a1` adds the key package of `a3` without its engine: the rule of `a2` sees `a3`, not a name of the payload.
  const made = await madeKeyPackage(cs, basic(a3.identity.certificate), await signatureKeys(a3.identity));
  const forged = await createCommit({
    context: rawContext(cs),
    state: rawState(removed.state),
    extraProposals: [{ proposalType: defaultProposalTypes.add, add: { keyPackage: made.publicPackage } }],
  });
  const seen = value(await a2.engine.process(without.state, payload(forged.commit), record));
  expect(changes[2]).toEqual({ committer: "a1", added: ["a3"], removed: [] });
  expect(seen.state.accounts).toEqual(["a1", "a2", "a3"]);

  expect(reason(await a1.engine.change(removed.state, [], ["d9"], true))).toBe("unknown_leaf");
});

test("IDN-4: a commit that holds a proposal of another kind is refused", async () => {
  const cs = await cipherSuite();
  const { a1, a2, group, joined } = await conversation();
  const extensions: Proposal = {
    proposalType: defaultProposalTypes.group_context_extensions,
    groupContextExtensions: { extensions: [] },
  };
  const made = await createCommit({ context: rawContext(cs), state: rawState(joined), extraProposals: [extensions] });

  const refused = await a1.engine.process(group, payload(made.commit), allowAll);
  expect(reason(refused)).toBe("commit_refused");
  const answer = value(await a2.engine.encrypt(joined, "hi"));
  expect(value(await a1.engine.process(group, answer.message, allowAll)).content).toBe("hi");
});

test("IDN-4: a removed member cannot send", async () => {
  const { a1, a2, group, joined } = await conversation();
  // A device cannot remove itself, and a device that is a member is not added a second time.
  expect(reason(await a1.engine.change(group, [], ["d1"], true))).toBe("invalid_change");
  expect(reason(await a1.engine.change(group, [await taken(a2)], [], true))).toBe("invalid_change");

  const removed = value(await a1.engine.change(group, [], ["d2"], true));
  expect(removed.state.accounts).toEqual(["a1"]);
  const left = value(await a2.engine.process(joined, removed.commit, allowAll));
  expect(left.content).toBeNull();
  expect(left.sender).toBe("a1");
  expect(left.state.accounts).toEqual(["a1"]);

  expect(reason(await a2.engine.encrypt(left.state, "hello"))).toBe("removed");
  expect(reason(await a2.engine.change(left.state, [], [], true))).toBe("removed");
  expect(reason(await a1.engine.change(removed.state, [], ["d2"], true))).toBe("unknown_leaf");
});

test("IDN-4: the welcome carries the tree or the tree stands beside it", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  await pin(a2.book, a1);
  const group = value(await a1.engine.create(groupId()));
  const entry = await taken(a2);

  // The tree beside the welcome: the joiner needs it, and another tree does not open the group.
  const beside = value(await a1.engine.change(group, [entry], [], false));
  if (beside.welcome === null) throw new Error("The commit of the test has no welcome.");
  expect(reason(await a2.engine.join(beside.welcome, null))).toBe("decrypt");
  expect(reason(await a2.engine.join(beside.welcome, "not a tree"))).toBe("decrypt");
  const joined = value(await a2.engine.join(beside.welcome, beside.tree));
  expect(joined.accounts).toEqual(["a1", "a2"]);
  expect(joined.groupId).toBe(group.groupId);

  // The tree in the welcome: the joiner gives no tree, and the tree beside it is not needed.
  const inside = value(await a1.engine.change(group, [await taken(a2)], [], true));
  if (inside.welcome === null) throw new Error("The commit of the test has no welcome.");
  const second = value(await a2.engine.join(inside.welcome, null));
  expect(second.accounts).toEqual(["a1", "a2"]);

  // The private part of a key package is used one time: after `joined` the same welcome does not open the group again.
  value(await a2.engine.joined(inside.welcome));
  expect(reason(await a2.engine.join(inside.welcome, null))).toBe("decrypt");

  // The tree beside a welcome that holds the tree is read too.
  const third = value(await a1.engine.change(group, [await taken(a2)], [], true));
  if (third.welcome === null) throw new Error("The commit of the test has no welcome.");
  expect(value(await a2.engine.join(third.welcome, third.tree)).accounts).toEqual(["a1", "a2"]);
});

test("LIB-3: the engine takes no turn of the storage", async () => {
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  await pin(a2.book, a1);
  const group = value(await a1.engine.create(groupId()));

  // Another operation holds the turn of the storage while the engine makes its key package and the gateway takes it.
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const turn = inTurn(a1.store, () => held);
  const made = keyPackageBody(value(await a2.engine.keyPackage()));
  const entry = await take(a1, "a2", (await publish(a2, made)).id);
  release();
  await turn;

  // The commit checks the member of the key package, which takes the turn of the storage that no one holds now.
  const changed = value(await a1.engine.change(group, [entry], [], true));
  expect(changed.state.accounts).toEqual(["a1", "a2"]);
});

test("LIB-15: a payload is accepted only in its one form", async () => {
  const { a1, a2, group, joined } = await conversation();
  const sent = value(await a1.engine.encrypt(group, "hello"));
  const commit = value(await a1.engine.change(group, [], [], true));

  // Each bit of the message and of the commit flipped in its turn, every bit flipped at once, and one byte appended.
  let accepted = 0;
  for (const text of [...forms(sent.message), ...forms(commit.commit)]) {
    if ((await a2.engine.process(joined, text, allowAll)).ok) accepted += 1;
  }
  expect(accepted).toBe(0);

  // The one form of each payload is accepted.
  expect((await a2.engine.process(joined, sent.message, allowAll)).ok).toBe(true);
  expect((await a2.engine.process(joined, commit.commit, allowAll)).ok).toBe(true);

  // A welcome and a key package are taken only in their one form as well.
  const made = keyPackageBody(value(await a2.engine.keyPackage()));
  const fresh = value(await a1.engine.create(groupId()));
  const added = value(await a1.engine.change(fresh, [entryOf(keyPackageOf(made.mls), "a2")], [], true));
  if (added.welcome === null) throw new Error("The commit of the test has no welcome.");
  for (const text of otherForms(added.welcome)) {
    expect(reason(await a2.engine.join(text, null))).toBe("decrypt");
  }
  for (const text of otherForms(made.mls)) {
    expect(reason(await a1.engine.change(fresh, [JSON.stringify({ account: "a2", mls: text })], [], true))).toBe("key_package");
  }
  expect((await a2.engine.join(added.welcome, null)).ok).toBe(true);
}, 60000);

test("IDN-9: a key package lives 90 days and an expired one is refused", async () => {
  const cs = await cipherSuite();
  const a1 = await client("a1", "d1");
  const a2 = await client("a2", "d2");
  await pin(a1.book, a2);
  const group = value(await a1.engine.create(groupId()));
  const day = 86400n;
  const now = BigInt(Math.floor(Date.now() / 1000));

  // The lifetime begins one day before the creation of the key package and ends 90 days after it.
  const made = keyPackageBody(value(await a2.engine.keyPackage()));
  const { lifetime } = keyPackageOf(made.mls).leafNode;
  expect(lifetime.notAfter - lifetime.notBefore).toBe(91n * day);
  expect(lifetime.notBefore <= now && lifetime.notBefore >= now - day - 60n).toBe(true);
  expect(lifetime.notAfter >= now + 90n * day - 60n).toBe(true);

  // A key package whose lifetime is over, and one whose lifetime did not begin, are refused.
  const keys = await signatureKeys(a2.identity);
  const expired = await madeKeyPackage(cs, basic(a2.identity.certificate), keys, {
    notBefore: now - 10n * day,
    notAfter: now - 5n * day,
  });
  const early = await madeKeyPackage(cs, basic(a2.identity.certificate), keys, {
    notBefore: now + 5n * day,
    notAfter: now + 10n * day,
  });
  expect(reason(await a1.engine.change(group, [entryOf(expired.publicPackage, "a2")], [], true))).toBe("key_package");
  expect(reason(await a1.engine.change(group, [entryOf(early.publicPackage, "a2")], [], true))).toBe("key_package");

  // A key package whose lifetime holds is added.
  expect((await a1.engine.change(group, [entryOf(keyPackageOf(made.mls), "a2")], [], true)).ok).toBe(true);
});
