/**
 * The demonstration of the trust between two persons: two clients trade one
 * invite link through a running gateway, compute the same safety number and
 * refuse a false member whose credential the gateway signed.
 *
 * The script starts the gateway with `startGateway` on a port of the loopback
 * interface, with a test issuer and a temporary data directory, and talks to
 * it as a client talks to it: HTTP requests with `fetch` to the real routes
 * `/readyz`, `/v1/invites`, `/v1/invites/{invite}/redemption` and
 * `/v1/invites/{invite}/decision`. It writes
 *
 * ```text
 * invite created by a1
 * a1 and a2 pinned each other
 * safety numbers are equal
 * false member refused
 * ```
 *
 * The four lines are the steps of the demonstration:
 *
 * 1. The client `a1` creates an invite link and the invite at the gateway. The
 *    gateway receives the identifier and the hash of the redemption key, and
 *    neither the invite secret nor the identity key of the link.
 * 2. The client `a2` opens the link. It redeems the invite with the
 *    redemption key and its acceptance, which is its device certificate
 *    encrypted with the invite secret. The client `a1` reads the acceptance
 *    from the gateway, opens it, pins `a2` and accepts the redemption. The
 *    client `a2` reads the decision and only then pins `a1`. Each book then
 *    accepts the leaf of the other.
 * 3. Each client computes the safety number from its own identity and the
 *    pinned key of the other, and the two numbers are equal.
 * 4. The gateway makes up a member of `a2`: a leaf whose signature key is a
 *    key of the gateway and whose credential is a connection token that a key
 *    of the gateway signed for `a2`, which the check of connection tokens of
 *    the gateway accepts. The client `a1` refuses that leaf, because a
 *    connection token is no device certificate.
 *
 * A line is written only after the step that it names succeeded, and a step
 * that fails stops the script with an error before it writes the line of that
 * step. No error names a token, a proof, a key, an invite secret, a redemption
 * key or an acceptance, and no answer of the gateway is written.
 *
 * The script reads nothing from the environment of the process, and it uses
 * no token, no subscription and no key of a person: the token issuer is the
 * test issuer of the tests on the loopback interface, the connection tokens
 * are bound to the signature keys of the two clients, the data key and the
 * VAPID key pair are generated for the run, and the data directory is a
 * temporary directory that the script removes.
 */

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssuerKeys } from "../src/auth/issuer.ts";
import { createGatewayKey } from "../src/auth/minted.ts";
import { verifyToken } from "../src/auth/tokens.ts";
import { checkMember, openContactBook, safetyNumber, type Contact, type ContactBook } from "../src/client/contacts.ts";
import { loadIdentity, readCertificate, type Identity } from "../src/client/identity.ts";
import {
  createInviteLink,
  openAcceptance,
  parseInviteLink,
  redemptionKey,
  sealAcceptance,
} from "../src/client/invites.ts";
import { openSealedStore, type ClientStore } from "../src/client/store.ts";
import { systemClock, type Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { startGateway, type GatewayHandle } from "../src/gateway.ts";
import type { Readiness } from "../src/http/answers.ts";
import type { Failure, Outcome, Unknown } from "../src/result.ts";
import { createTestIssuer, type TestIssuer } from "../tests/fixtures/issuer.ts";

/** The origin at which the gateway of the demonstration is reached. */
const ORIGIN = "https://gateway.test";

/** The audience and the scope of the connection tokens of the demonstration. */
const AUDIENCE = "tukyr";
const SCOPE = "tukyr";

/** The accounts of the two clients and their devices. */
const FIRST_ACCOUNT = "a1";
const SECOND_ACCOUNT = "a2";
const FIRST_DEVICE = "d1";
const SECOND_DEVICE = "d2";

/** The seconds for which the connection token of the false member is valid. */
const FALSE_MEMBER_SECONDS = 600;

const encoder = new TextEncoder();

/** A client of the demonstration: the identity of one device, its contact book and its connection token. */
interface Client {
  account: string;
  identity: Identity;
  book: ContactBook;
  /** The connection token of the test issuer, which is bound to the signature key of the identity. */
  token: string;
  /** The signature key of the identity, as its device certificate names it. */
  signatureKey: string;
}

/** Runs the demonstration. */
export async function runTrustDemo(write: (line: string) => void): Promise<void> {
  const clock = systemClock();
  const issuer = await createTestIssuer(clock);
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-m5-s1-"));
  let gateway: GatewayHandle | null = null;
  try {
    const env = await environment(directory, issuer.url);
    const loaded = loadConfig(env);
    if (!loaded.ok) throw new Error(message(loaded));
    const started = await startGateway(env, { clock, publicOrigin: ORIGIN });
    if (!started.ok) throw new Error(message(started));
    gateway = started.value;
    const base = `http://127.0.0.1:${gateway.port}`;

    // The gateway listens and has read the keys of the test issuer.
    const ready = await fetch(`${base}/readyz`);
    if (ready.status !== 200) throw new Error(`The gateway is not ready: /readyz answered with status ${ready.status}.`);

    const a1 = await createClient(issuer, clock, FIRST_ACCOUNT, FIRST_DEVICE);
    const a2 = await createClient(issuer, clock, SECOND_ACCOUNT, SECOND_DEVICE);

    // The first client creates the link and the invite. The gateway receives the identifier and the hash of
    // the redemption key.
    const created = await createInviteLink(ORIGIN, a1.identity);
    const invite = await json(
      call(base, clock, a1, "POST", "/v1/invites", { id: created.id, key_hash: created.keyHash }),
      201,
      "creation of the invite",
    );
    if (textOf(invite, "state") !== "open") throw new Error("The gateway holds no open invite of the first client.");
    write(`invite created by ${FIRST_ACCOUNT}`);

    // The second client opens the link and redeems the invite with the redemption key and its acceptance. The
    // account of the link is the claim of whoever wrote it, so the client compares it with the creator that the
    // gateway names. It pins nothing yet.
    const link = check(parseInviteLink(created.link));
    const redemption = await json(
      call(base, clock, a2, "POST", `/v1/invites/${link.id}/redemption`, {
        key: await redemptionKey(link),
        acceptance: await sealAcceptance(link, a2.identity),
      }),
      200,
      "redemption of the invite",
    );
    if (textOf(redemption, "account") !== link.account || textOf(redemption, "state") !== "waiting") {
      throw new Error("The gateway holds no waiting redemption of the second client for the invite of the first client.");
    }

    // The first client reads the acceptance from the gateway, opens it and pins the second client. Then it
    // accepts the redemption.
    const invites: unknown = await json(call(base, clock, a1, "GET", "/v1/invites"), 200, "list of the invites");
    const waiting = Array.isArray(invites)
      ? invites.find((entry: unknown) => textOf(entry, "id") === link.id)
      : undefined;
    const acceptance = textOf(waiting, "acceptance");
    if (acceptance === null) throw new Error("The gateway holds no acceptance of the second client for the invite.");
    const certificate = check(await openAcceptance(link, SECOND_ACCOUNT, acceptance));
    check(await a1.book.pin(certificate.account, certificate.identityKey, "invited"));
    const decision = await json(
      call(base, clock, a1, "PUT", `/v1/invites/${link.id}/decision`, { decision: "accepted" }),
      200,
      "decision about the redemption",
    );
    if (textOf(decision, "state") !== "accepted") throw new Error("The gateway did not accept the redemption.");

    // The second client reads the decision and only then pins the key of the link. The first client cannot open
    // the acceptance of a link with another identity key, so it never accepts the redemption of a changed link.
    const answer = await json(
      call(base, clock, a2, "GET", `/v1/invites/${link.id}/redemption`),
      200,
      "request for the decision",
    );
    if (textOf(answer, "account") !== link.account || textOf(answer, "state") !== "accepted") {
      throw new Error("The first client did not accept the redemption of the second client.");
    }
    check(await a2.book.pin(link.account, link.identityKey, "invited"));

    // Each book holds the pinned key of the other and accepts the leaf of the other.
    check(await checkMember(a1.book, a2.identity.certificate, a2.signatureKey));
    check(await checkMember(a2.book, a1.identity.certificate, a1.signatureKey));
    write(`${FIRST_ACCOUNT} and ${SECOND_ACCOUNT} pinned each other`);

    // Each client computes the safety number from its own identity and the pinned key of the other.
    const first = await safetyNumber(a1.identity, await contactOf(a1.book, SECOND_ACCOUNT));
    const second = await safetyNumber(a2.identity, await contactOf(a2.book, FIRST_ACCOUNT));
    if (first !== second) throw new Error("The two clients computed different safety numbers.");
    write("safety numbers are equal");

    // The gateway makes up a member of the second account: a leaf with a key of the gateway and a connection
    // token that a key of the gateway signed for that account. The check of connection tokens of the gateway
    // accepts the token.
    const own = await createGatewayKey(ORIGIN);
    const madeUp = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    if (!("privateKey" in madeUp)) throw new Error("The key of the false member is not a key pair.");
    const exported = await crypto.subtle.exportKey("jwk", madeUp.publicKey);
    if (typeof exported.x !== "string") throw new Error("The key of the false member has no member `x`.");
    const token = check(
      await own.mint(
        {
          subject: SECOND_ACCOUNT,
          audience: AUDIENCE,
          scope: SCOPE,
          jkt: await thumbprint(exported.x),
          expiresAt: clock.now() + FALSE_MEMBER_SECONDS,
        },
        clock,
      ),
    );
    const keys = createIssuerKeys(issuer.url, fetch, clock, { alive: true, ready: false, issuerReadable: false });
    if (!(await keys.refresh()).ok) throw new Error("The test issuer cannot be read.");
    const claims = check(await verifyToken(token, loaded.value, { ...keys, own }, clock));
    if (claims.subject !== SECOND_ACCOUNT) {
      throw new Error("The check of connection tokens does not accept the token of the false member.");
    }

    // The leaf of the false member is refused: its credential is no device certificate.
    const refused = await checkMember(a1.book, token, exported.x);
    if (refused.ok || refused.kind !== "failure" || refused.reason !== "certificate") {
      throw new Error("The false member was not refused.");
    }
    write("false member refused");
  } finally {
    if (gateway !== null) await gateway.stop();
    await issuer.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** The settings of the gateway of the run, with a data key and a VAPID key pair that are generated for it. */
async function environment(directory: string, issuer: string): Promise<Record<string, string | undefined>> {
  const vapid = await createVapidKeys(directory);
  const dataKeyFile = join(directory, "data.key");
  await writeFile(dataKeyFile, `${base64url(crypto.getRandomValues(new Uint8Array(32)))}\n`, { mode: 0o600 });
  await chmod(dataKeyFile, 0o600);
  return {
    DATA_DIR: join(directory, "data"),
    PORT: "0",
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: AUDIENCE,
    OIDC_SCOPE: SCOPE,
    DATA_KEY_FILE: dataKeyFile,
    VAPID_SUBJECT: "mailto:ops@tukyr.test",
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY_FILE: vapid.privateKeyFile,
  };
}

/**
 * Creates the VAPID key pair of the run and writes its private key into a file of mode `0600`.
 *
 * The demonstration sends no push notification. The settings let the gateway
 * start with its adapter of Web Push, so that it writes no line about a push
 * adapter that is off.
 */
async function createVapidKeys(directory: string): Promise<{ publicKey: string; privateKeyFile: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The VAPID key of the demonstration is not a key pair.");
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (typeof jwk.d !== "string") throw new Error("The VAPID key of the demonstration has no private key.");

  const privateKeyFile = join(directory, "vapid.key");
  await writeFile(privateKeyFile, `${jwk.d}\n`, { mode: 0o600 });
  await chmod(privateKeyFile, 0o600);
  return { publicKey, privateKeyFile };
}

/**
 * Creates a client with a storage in the memory of the run.
 *
 * The connection token comes from the test issuer and is bound to the
 * signature key of the identity, which signs the proofs of possession.
 */
async function createClient(issuer: TestIssuer, clock: Clock, account: string, deviceId: string): Promise<Client> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if ("privateKey" in key) throw new Error("The storage key of the client is not a secret key.");
  const sealed = openSealedStore(memoryStore(), key);
  const identity = check(await loadIdentity(sealed, account, deviceId));
  const signatureKey = check(await readCertificate(identity.certificate)).signatureKey;
  const token = await issuer.token({
    sub: account,
    aud: AUDIENCE,
    scope: SCOPE,
    cnf: { jkt: await thumbprint(signatureKey) },
  });
  return { account, identity, book: openContactBook(sealed), token, signatureKey };
}

/** A storage in the memory of the run. */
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

/**
 * Sends a request of a client to the gateway.
 *
 * The request carries the connection token of the client and a proof of
 * possession that the signature key of the client signs for the request at the
 * public origin, as a client behind a proxy that ends TLS sends it.
 */
async function call(base: string, clock: Clock, client: Client, method: string, path: string, body?: unknown): Promise<Response> {
  const url = `${ORIGIN}${path}`;
  const header = { typ: "dpop+jwt", alg: "EdDSA", jwk: { kty: "OKP", crv: "Ed25519", x: client.signatureKey } };
  const claims = {
    htm: method,
    htu: url,
    iat: clock.now(),
    jti: crypto.randomUUID(),
    ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(client.token))),
  };
  const signingInput = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(claims)))}`;
  const proof = `${signingInput}.${await client.identity.sign(encoder.encode(signingInput))}`;
  return fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${client.token}`,
      dpop: proof,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The contact of an account, which the book must hold. */
async function contactOf(book: ContactBook, account: string): Promise<Contact> {
  const contact = check(await book.read(account));
  if (contact === null) throw new Error("The account is no contact.");
  return contact;
}

/**
 * The JSON value of an answer of the gateway, which must have the given status.
 *
 * The error names the step and the status alone: the body of an answer can
 * hold an acceptance.
 */
async function json(answer: Promise<Response>, status: number, what: string): Promise<unknown> {
  const response = await answer;
  if (response.status !== status) throw new Error(`The gateway answered the ${what} with status ${response.status}.`);
  const text = await response.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`The answer of the gateway to the ${what} is no JSON document.`);
  }
  return value;
}

/** The text of a member of a JSON object, or `null` if the value is no such member. */
function textOf(value: unknown, member: string): string | null {
  if (!isRecord(value)) return null;
  const text = value[member];
  return typeof text === "string" ? text : null;
}

/** Tells whether a value is a JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The thumbprint of RFC 7638 of an Ed25519 public key, which the `cnf` claim
 * of a connection token names: the SHA-256 hash of the required members of
 * the key in lexicographic order and without whitespace.
 */
async function thumbprint(x: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", encoder.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)));
}

/** The base64url of bytes. */
function base64url(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");
}

/** The value of a result that succeeded. */
function check<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(message(outcome));
  return outcome.value;
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

if (import.meta.main) {
  await runTrustDemo((line) => console.log(line));
}
