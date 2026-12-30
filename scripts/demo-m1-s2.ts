/**
 * The demonstration of the sessions and the devices of the gateway.
 *
 * The script starts a test issuer and the gateway, registers the device `d1`
 * for the account `a1`, opens a session of that device with a proof of
 * possession for the upgrade request, removes the device and stops the
 * gateway. It prints
 *
 * ```text
 * session opened for account a1
 * device d1 registered
 * device d1 removed
 * gateway stopped
 * ```
 *
 * and a step that fails stops the script with an error before it prints the
 * line of that step.
 *
 * The script reads nothing from the environment of the process and no
 * credential of a real issuer: the issuer is the test issuer of the tests on
 * the loopback interface, the key pair of the member and the key of the web
 * push subscription are generated for the run, and the data directory is a
 * temporary directory that the script removes. The subscription names the host
 * `push.test` of the reserved domain `test`, which is no host of a person.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import { systemClock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { readiness } from "../src/http/answers.ts";
import { createRouter } from "../src/http/router.ts";
import { createServer, stopGateway, trackOpenSessions } from "../src/main.ts";
import { registerDevice, removeDevice } from "../src/push/devices.ts";
import type { Failure, Unknown } from "../src/result.ts";
import { acceptSession, attachSocket, authenticateSession, type SessionSocket } from "../src/session/handshake.ts";
import { createSessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore } from "../src/store/devices.ts";
import { openRecordStore, type RecordStore } from "../src/store/records.ts";
import { createTestIssuer } from "../tests/fixtures/issuer.ts";

/** The account of the demonstration. */
const ACCOUNT = "a1";

/** The device of the demonstration. */
const DEVICE = "d1";

/** The host of the endpoint of the web push subscription of the device, a name of the reserved domain `test`. */
const ENDPOINT_HOST = "push.test";

/** The kind of the record of a pending event in the record store. */
const PENDING_EVENT_KIND = "pending-event";

const encoder = new TextEncoder();

/** Runs the demonstration. */
export async function runGatewaySessionDemo(): Promise<void> {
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
  removeDevice(router, devices.value, check, possession, registry, records.value);

  const server = createServer(config, router, readiness);
  await server.listen(config.port);
  readiness.ready = true;
  const origin = `http://127.0.0.1:${config.port}`;

  try {
    const ready = await fetch(`${origin}/readyz`);
    if (ready.status !== 200) throw new Error("The gateway of the demonstration is not ready.");

    // One connection token: the test issuer signs it for the key of the member.
    const member = await keyPair();
    const memberKey = await crypto.subtle.exportKey("jwk", member.publicKey);
    if (typeof memberKey.x !== "string") throw new Error("The public key of the member has no member `x`.");
    const thumbprint = base64url(
      await crypto.subtle.digest("SHA-256", encoder.encode(`{"crv":"Ed25519","kty":"OKP","x":"${memberKey.x}"}`)),
    );
    const token = await issuer.token({ sub: ACCOUNT, aud: "tukyr", scope: "tukyr", cnf: { jkt: thumbprint } });

    // The registration of the device `d1`: a client device with a web push subscription and one key package.
    const registrationUrl = `${origin}/v1/devices`;
    const registration = await fetch(registrationUrl, {
      method: "POST",
      headers: {
        authorization: `DPoP ${token}`,
        dpop: await signProof(member.privateKey, memberKey.x, {
          htm: "POST",
          htu: registrationUrl,
          iat: clock.now(),
          jti: crypto.randomUUID(),
          ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(token))),
        }),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        device_id: DEVICE,
        platform: "webpush",
        token: await subscription(),
        key_packages: ["key-package-1"],
      }),
    });
    if (registration.status !== 201) {
      throw new Error(`The registration of the device was refused with status ${registration.status}.`);
    }

    // The session of the device. The gateway accepts a session only on an encrypted connection, and the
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
        token,
        device_id: DEVICE,
        proof: await signProof(member.privateKey, memberKey.x, {
          htm: "GET",
          htu: connectUrl,
          iat: clock.now(),
          jti: crypto.randomUUID(),
          ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(token))),
        }),
      },
      config,
      keys,
      clock,
      devices.value,
    );
    if (!authenticated.ok) throw new Error(message(authenticated));
    registry.add(session);
    if (session.account !== ACCOUNT || session.member !== DEVICE) {
      throw new Error("The session is not bound to the device of the account.");
    }
    console.log(`session opened for account ${session.account}`);
    console.log(`device ${DEVICE} registered`);

    // One pending event of the device, as a message to the device leaves it in the queue.
    const written = await records.value.write(
      PENDING_EVENT_KIND,
      `${ACCOUNT}/${DEVICE}/g1/1`,
      JSON.stringify({
        account: ACCOUNT,
        deviceId: DEVICE,
        groupId: "g1",
        number: 1,
        messageId: "m1",
        topic: "alerts",
        sequence: 1,
        expiresAt: clock.now() + 3600,
      }),
    );
    if (!written.ok) throw new Error(message(written));

    // The removal of the device `d1` takes its record, its session and its pending events.
    const removalUrl = `${origin}/v1/devices/${DEVICE}`;
    const removal = await fetch(removalUrl, {
      method: "DELETE",
      headers: {
        authorization: `DPoP ${token}`,
        dpop: await signProof(member.privateKey, memberKey.x, {
          htm: "DELETE",
          htu: removalUrl,
          iat: clock.now(),
          jti: crypto.randomUUID(),
          ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(token))),
        }),
      },
    });
    if (removal.status !== 200) throw new Error(`The removal of the device was refused with status ${removal.status}.`);

    const device = await devices.value.read(`${ACCOUNT}/${DEVICE}`);
    if (device.ok) throw new Error("The record of the removed device is in the store.");
    if (registry.ofDevice(ACCOUNT, DEVICE).length > 0) throw new Error("A session of the removed device is open.");
    if ((await pendingEventsOf(records.value, ACCOUNT, DEVICE)) > 0) {
      throw new Error("A pending event of the removed device is in the queue.");
    }
    console.log(`device ${DEVICE} removed`);

    // The stop of the gateway: no request is in flight, and the removal closed the only session.
    console.log("gateway stopped");
    const stopped = await stopGateway(server, registry);
    if (!stopped.ok) throw new Error(message(stopped));
  } finally {
    await server.stop();
    await issuer.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** The number of the pending events of a device. */
async function pendingEventsOf(records: RecordStore, account: string, deviceId: string): Promise<number> {
  const ids = await records.list(PENDING_EVENT_KIND);
  if (!ids.ok) throw new Error(message(ids));
  let found = 0;
  for (const id of ids.value) {
    const record = await records.read(PENDING_EVENT_KIND, id);
    if (!record.ok) throw new Error(message(record));
    const event: unknown = JSON.parse(record.value);
    if (typeof event !== "object" || event === null) continue;
    const { account: eventAccount, deviceId: eventDevice } = event as Record<string, unknown>;
    if (eventAccount === account && eventDevice === deviceId) found += 1;
  }
  return found;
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
async function subscription(): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const p256dh = base64url(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = base64url(crypto.getRandomValues(new Uint8Array(16)).buffer);
  return JSON.stringify({ endpoint: `https://${ENDPOINT_HOST}/e1`, keys: { p256dh, auth } });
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
  await runGatewaySessionDemo();
}
