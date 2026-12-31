/**
 * The demonstration of the key packages, the groups and the group events of
 * the gateway.
 *
 * The script starts a test issuer and the gateway. Device `d2` publishes the
 * key package `k1`, device `d1` creates the group `g1`, takes the key package
 * and adds it to the group with a commit. The script then opens the store of
 * the data directory again and reads the first event of the group. It prints
 *
 * ```text
 * key package k1 accepted
 * group g1 created
 * event 1 recorded for group g1
 * ```
 *
 * and a step that fails stops the script with an error before it prints the
 * line of that step.
 *
 * The script reads nothing from the environment of the process, no credential
 * of a real issuer and no key package of a person: the issuer is the test
 * issuer of the tests on the loopback interface, the key pairs of the members
 * and the keys of the web push subscriptions are generated for the run, the
 * key packages are signed for the run, and the data directory is a temporary
 * directory that the script removes. The subscription names the host
 * `push.test` of the reserved domain `test`, which is no host of a person.
 *
 * The name `g1` is the name that the demonstration gives to the group: the
 * identifier of a group is 32 bytes, which the creator chooses, and the
 * script prints the name and not the identifier.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import { systemClock, type Clock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { commitHandler } from "../src/groups/commits.ts";
import { openEventLog } from "../src/groups/events.ts";
import { createGroup, openGroupStore } from "../src/groups/groups.ts";
import { keyPackageRoutes, openKeyPackagePool, serviceKeyPackages } from "../src/groups/keypackages.ts";
import { readiness } from "../src/http/answers.ts";
import { createRouter } from "../src/http/router.ts";
import { createServer, stopGateway, trackOpenSessions } from "../src/main.ts";
import { registerDevice } from "../src/push/devices.ts";
import type { Failure, Outcome, Unknown } from "../src/result.ts";
import { createFrameTable } from "../src/session/frames.ts";
import { acceptSession, attachSocket, authenticateSession, type SessionSocket } from "../src/session/handshake.ts";
import { createSessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { createTestIssuer, type TestIssuer } from "../tests/fixtures/issuer.ts";

/** The account of the demonstration. */
const ACCOUNT = "a1";

/** The device that creates the group and adds the key package. */
const CREATOR = "d1";

/** The device whose key package enters the group. */
const MEMBER = "d2";

/** The key package that enters the group event. */
const KEY_PACKAGE = "k1";

/** The key package of the creator, which its registration names. */
const CREATOR_KEY_PACKAGE = "k0";

/** The name that the demonstration gives to the group. */
const GROUP = "g1";

/** The service at whose path the key packages are published. */
const SERVICE = "p1";

/** The host of the endpoint of the web push subscription of a device, a name of the reserved domain `test`. */
const ENDPOINT_HOST = "push.test";

const encoder = new TextEncoder();

/** A device of the demonstration with its signature key and its connection token. */
interface Member {
  deviceId: string;
  privateKey: CryptoKey;
  /** The base64url of the raw Ed25519 public key of the device. */
  signatureKey: string;
  token: string;
}

/** Runs the demonstration. */
export async function runGroupDemo(): Promise<void> {
  const clock = systemClock();
  const issuer = await createTestIssuer(clock);
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-"));
  const port = await freePort();

  const loaded = loadConfig({
    DATA_DIR: join(directory, "data"),
    PORT: String(port),
    OIDC_ISSUER: issuer.url,
    OIDC_AUDIENCE: "tukyr",
    OIDC_SCOPE: "tukyr",
    WEBPUSH_ENDPOINT_ALLOWLIST: ENDPOINT_HOST,
  });
  if (!loaded.ok) throw new Error(message(loaded));
  const config = loaded.value;

  const keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  if (!(await keys.refresh()).ok) throw new Error("The test issuer cannot be read.");

  const dataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const records = await openRecordStore(config.dataDir, dataKey);
  if (!records.ok) throw new Error(message(records));
  const devices = await openDeviceStore(records.value, dataKey);
  if (!devices.ok) throw new Error(message(devices));

  const registry = trackOpenSessions(createSessionRegistry());
  const router = createRouter();
  const check = createTokenCheck(config, keys, clock);
  const possession = createProofCheck(check, clock);
  registerDevice(router, devices.value, check, possession, config, records.value);
  const pool = openKeyPackagePool(records.value);
  serviceKeyPackages(router, pool, check);
  keyPackageRoutes(router, pool, check);

  const groups = openGroupStore(records.value);
  const log = openEventLog(records.value);
  const table = createFrameTable();
  table.set("create_group", (session, frame) => createGroup(groups, config.publishPolicy, session, frame));
  table.set("commit", commitHandler(groups, pool, log));

  const server = createServer(config, router, readiness);
  await server.listen(config.port);
  readiness.ready = true;
  const origin = `http://127.0.0.1:${config.port}`;

  try {
    const ready = await fetch(`${origin}/readyz`);
    if (ready.status !== 200) throw new Error("The gateway of the demonstration is not ready.");

    // Two devices of the account, each with its own key pair and its own connection token.
    const creator = await member(issuer, ACCOUNT, CREATOR);
    const added = await member(issuer, ACCOUNT, MEMBER);

    // Device `d2` publishes the key package `k1`, which it signs with its signature key, and registers with it.
    const published = await publishKeyPackage(origin, added, KEY_PACKAGE);
    if (published.status !== 201) {
      throw new Error(`The key package was refused with status ${published.status}.`);
    }
    console.log(`key package ${KEY_PACKAGE} accepted`);
    await register(origin, added, [KEY_PACKAGE], clock);

    // Device `d1` publishes its own key package and registers with it.
    const own = await publishKeyPackage(origin, creator, CREATOR_KEY_PACKAGE);
    if (own.status !== 201) throw new Error(`The key package of the creator was refused with status ${own.status}.`);
    await register(origin, creator, [CREATOR_KEY_PACKAGE], clock);

    // The session of device `d1`. The gateway accepts a session only on an encrypted connection, and the
    // demonstration calls the handshake in the process: no request of the session goes over the network.
    const connectUrl = `https://127.0.0.1:${config.port}/v1/connect`;
    const request = new Request(connectUrl, { headers: { upgrade: "websocket" } });
    const accepted = await acceptSession(request, config, clock);
    if (!accepted.ok) throw new Error(message(accepted));
    const session = accepted.value;
    attachSocket(session, quietSocket());
    const authenticated = await authenticateSession(
      session,
      {
        type: "authenticate",
        token: creator.token,
        device_id: CREATOR,
        proof: await signProof(creator.privateKey, creator.signatureKey, {
          htm: "GET",
          htu: connectUrl,
          iat: clock.now(),
          jti: crypto.randomUUID(),
          ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(creator.token))),
        }),
      },
      config,
      keys,
      clock,
      devices.value,
    );
    if (!authenticated.ok) throw new Error(message(authenticated));
    registry.add(session);

    // The device group of the account, whose only member is `d1` at the epoch 0.
    const groupId = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
    const created = await table.handle(session, {
      type: "create_group",
      kind: "device",
      accounts: [ACCOUNT],
      service: null,
      group_id: groupId,
    });
    if (frameType(created) !== "group_created") throw new Error("The gateway did not create the group.");
    console.log(`group ${GROUP} created`);

    // Device `d1` takes the key package `k1` and adds it to the group with a commit: the commit is the event 1 of the group.
    const taken = await fetch(`${origin}/v1/accounts/${ACCOUNT}/key-packages/${KEY_PACKAGE}/take`, {
      method: "POST",
      headers: { authorization: `Bearer ${creator.token}`, "content-type": "application/json" },
      body: JSON.stringify({ device_id: CREATOR }),
    });
    if (taken.status !== 200) throw new Error(`The key package could not be taken: status ${taken.status}.`);
    const committed = await table.handle(session, {
      type: "commit",
      group_id: groupId,
      epoch: 0,
      sender: CREATOR,
      proposals: [{ kind: "add", leaf: MEMBER, key_package: KEY_PACKAGE }],
      payload: Buffer.from("commit-of-the-demonstration", "utf8").toString("base64url"),
    });
    if (frameType(committed) !== "commit_result") throw new Error("The gateway did not accept the commit.");

    // The store of the data directory is opened again, as after a restart of the gateway, and the log of
    // the events of the group is read from the records.
    const reopened = await openRecordStore(config.dataDir, dataKey);
    if (!reopened.ok) throw new Error(message(reopened));
    const events = await openEventLog(reopened.value).of(groupId);
    if (!events.ok) throw new Error(message(events));
    const first = events.value[0];
    if (events.value.length !== 1 || first === undefined || first.number !== 1 || first.kind !== "commit") {
      throw new Error("The store that was opened again does not hold the event 1 of the group.");
    }
    console.log(`event ${first.number} recorded for group ${GROUP}`);
  } finally {
    const stopped = await stopGateway(server, registry);
    if (!stopped.ok) throw new Error(message(stopped));
    await issuer.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** The type of the frame of an answer of the gateway, or the message of a result that is not a success. */
function frameType(outcome: Outcome<object>): string {
  if (!outcome.ok) throw new Error(message(outcome));
  const type = (outcome.value as Record<string, unknown>).type;
  if (typeof type !== "string") throw new Error("The answer of the gateway is not a frame.");
  return type;
}

/** A device of an account: an Ed25519 key pair and a connection token that binds the account to the key. */
async function member(issuer: TestIssuer, account: string, deviceId: string): Promise<Member> {
  const pair = await keyPair();
  const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof publicKey.x !== "string") throw new Error("The public key of the member has no member `x`.");
  const thumbprint = base64url(
    await crypto.subtle.digest("SHA-256", encoder.encode(`{"crv":"Ed25519","kty":"OKP","x":"${publicKey.x}"}`)),
  );
  const token = await issuer.token({ sub: account, aud: "tukyr", scope: "tukyr", cnf: { jkt: thumbprint } });
  return { deviceId, privateKey: pair.privateKey, signatureKey: publicKey.x, token };
}

/** Publishes a key package of a device, which the device signs with its signature key. */
async function publishKeyPackage(origin: string, device: Member, id: string): Promise<Response> {
  const body = {
    id,
    device_id: device.deviceId,
    protocol_version: "mls10",
    cipher_suite: "0x0001",
    leaf: { signature_key: device.signatureKey, credential: device.token },
  };
  // The signature covers the JSON text of the key package without its `signature` member.
  const signature = await crypto.subtle.sign("Ed25519", device.privateKey, encoder.encode(JSON.stringify(body)));
  return fetch(`${origin}/v1/services/${SERVICE}/key-packages`, {
    method: "POST",
    headers: { authorization: `Bearer ${device.token}`, "content-type": "application/json" },
    body: JSON.stringify({ ...body, signature: base64url(signature) }),
  });
}

/** Registers a client device with its key packages and a web push subscription. */
async function register(origin: string, device: Member, keyPackages: string[], clock: Clock): Promise<void> {
  const url = `${origin}/v1/devices`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `DPoP ${device.token}`,
      dpop: await signProof(device.privateKey, device.signatureKey, {
        htm: "POST",
        htu: url,
        iat: clock.now(),
        jti: crypto.randomUUID(),
        ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(device.token))),
      }),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      device_id: device.deviceId,
      platform: "webpush",
      token: await subscription(device.deviceId),
      key_packages: keyPackages,
    }),
  });
  if (response.status !== 201) {
    throw new Error(`The registration of the device was refused with status ${response.status}.`);
  }
}

/** An Ed25519 key pair whose private key cannot be exported. */
async function keyPair(): Promise<CryptoKeyPair> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the demonstration is not a key pair.");
  return pair;
}

/**
 * The device token of a valid web push subscription: the JSON text of the
 * `endpoint` and the `keys` object. The `p256dh` key is the 65 byte public key
 * of a P-256 key pair of the run, and the `auth` secret is 16 random bytes.
 */
async function subscription(deviceId: string): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const p256dh = base64url(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = base64url(crypto.getRandomValues(new Uint8Array(16)).buffer);
  return JSON.stringify({ endpoint: `https://${ENDPOINT_HOST}/${deviceId}`, keys: { p256dh, auth } });
}

/** The socket of the session of the demonstration, which sends nothing and closes without an error. */
function quietSocket(): SessionSocket {
  return {
    send(): void {
      // The demonstration prints its own lines and no frame of a session.
    },
    close(): void {
      // The code of a close is in the state of the session.
    },
  };
}

/** A port of the loopback interface that no server listens on. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 204 }) });
  const port = probe.port;
  await probe.stop(true);
  if (typeof port !== "number") throw new Error("The demonstration found no free port.");
  return port;
}

/** The base64url of bytes. */
function base64url(bytes: ArrayBufferLike): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** A proof of possession of the member for a request to a URL. */
async function signProof(
  privateKey: CryptoKey,
  x: string,
  claims: { htm: string; htu: string; iat: number; jti: string; ath: string },
): Promise<string> {
  const header = encode({ typ: "dpop+jwt", alg: "EdDSA", jwk: { kty: "OKP", crv: "Ed25519", x } });
  const signingInput = `${header}.${encode(claims)}`;
  const signature = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(signingInput));
  return `${signingInput}.${base64url(signature)}`;
}

if (import.meta.main) {
  await runGroupDemo();
}
