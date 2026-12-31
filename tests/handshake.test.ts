import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import type { Failure, Outcome } from "../src/result.ts";
import {
  acceptSession,
  attachSocket,
  authenticateSession,
  type Session,
  type SessionSocket,
} from "../src/session/handshake.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";
import { createMemberKey, hashToken, type MemberKey } from "./fixtures/member.ts";

const NOW = 1_700_000_000;
const GATEWAY = "https://gateway.test";
const CONNECT_URL = `${GATEWAY}/v1/connect`;

/** The key of RFC 6455 that turns the key of a request into the key of the answer. */
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** A clock that only a test moves. */
interface ManualClock extends Clock {
  advance(seconds: number): void;
}

function manualClock(): ManualClock {
  let now = NOW;
  return {
    now(): number {
      return now;
    },
    advance(seconds: number): void {
      now += seconds;
    },
  };
}

/** A socket that records the frames of a session and the codes with which it closes. */
interface RecordingSocket extends SessionSocket {
  sent: object[];
  codes: number[];
}

function recordingSocket(): RecordingSocket {
  const sent: object[] = [];
  const codes: number[] = [];
  return {
    sent,
    codes,
    send(text: string): void {
      sent.push(JSON.parse(text) as object);
    },
    close(code: number): void {
      codes.push(code);
    },
  };
}

let clock: ManualClock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let devices: DeviceStore;
let member: MemberKey;
let other: MemberKey;

beforeEach(async () => {
  clock = manualClock();
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  const loaded = loadConfig(environment.env);
  if (loaded.kind !== "success") throw new Error("The environment of the test is not valid.");
  config = loaded.value;

  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);

  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = await openRecordStore(config.dataDir, dataKey);
  if (!records.ok) throw new Error("The record store of the test cannot be opened.");
  const store = await openDeviceStore(records.value, dataKey);
  if (!store.ok) throw new Error("The device store of the test cannot be opened.");
  devices = store.value;
  member = await createMemberKey();
  other = await createMemberKey();
  // The client device `d1` of the account `a1`, and the client device `d2` of the account `a2`.
  expect(
    (
      await devices.save({
        account: "a1",
        deviceId: "d1",
        platform: "webpush",
        kind: "client",
        token: "device-token-1",
        keyPackages: ["key-package-1"],
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await devices.save({
        account: "a2",
        deviceId: "d2",
        platform: "webpush",
        kind: "client",
        token: "device-token-2",
        keyPackages: ["key-package-2"],
      })
    ).ok,
  ).toBe(true);
});

afterEach(async () => {
  await issuer.close();
  environment.cleanup();
});

/** The claims of a valid token of account `a1`, which is bound to the key of the member. */
function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: "a1", aud: "tukyr", scope: "tukyr", cnf: { jkt: member.thumbprint }, ...overrides };
}

/** The claims of a proof of possession for the upgrade request of a session and a connection token. */
async function proofClaims(token: string, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return { htm: "GET", htu: CONNECT_URL, iat: clock.now(), jti: crypto.randomUUID(), ath: await hashToken(token), ...overrides };
}

/** An `authenticate` frame with a valid proof of possession for its connection token. */
async function authenticateFrame(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = typeof fields.token === "string" ? fields.token : "";
  return { type: "authenticate", ...fields, proof: await member.proof({ method: "GET", url: CONNECT_URL, token }, clock) };
}

/** An upgrade request to the gateway on an encrypted connection. */
function upgradeRequest(path = "/v1/connect", headers: Record<string, string> = {}): Request {
  return new Request(`${GATEWAY}${path}`, { headers: { upgrade: "websocket", ...headers } });
}

/** A session in the state `waiting` whose socket records what it sends and how it closes. */
async function waitingSession(): Promise<{ session: Session; socket: RecordingSocket }> {
  const session = expectSession(await acceptSession(upgradeRequest(), config, clock));
  const socket = recordingSocket();
  attachSocket(session, socket);
  return { session, socket };
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectSession(outcome: Outcome<Session>): Session {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

/** The head of the answer to an upgrade request that a plain socket sends. */
function handshake(port: number, lines: string[]): Promise<{ status: number; headers: Headers }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.on("connect", () => {
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.destroy();
      const head = text.slice(0, end).split("\r\n");
      const status = Number(head[0]?.split(" ")[1]);
      const headers = new Headers(
        head.slice(1).map((line) => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon), line.slice(colon + 1).trim()];
        }),
      );
      resolve({ status, headers });
    });
    socket.on("error", reject);
  });
}

test("SES-1: a session is accepted only at /v1/connect", async () => {
  const other = expectFailure(await acceptSession(upgradeRequest("/v1/socket"), config, clock), "bad_request");
  expect(other.message).toBe("The session request is not an upgrade of /v1/connect.");

  // A request without the upgrade header, and a request on a connection that is not encrypted.
  expectFailure(await acceptSession(new Request(`${GATEWAY}/v1/connect`), config, clock), "bad_request");
  const plain = expectFailure(
    await acceptSession(new Request("http://gateway.test/v1/connect", { headers: { upgrade: "websocket" } }), config, clock),
    "bad_request",
  );
  expect(plain.message).toBe("The session request is not on an encrypted connection.");
  // The header of a proxy is not read, because the gateway cannot tell whether a proxy that it trusts set it.
  expectFailure(
    await acceptSession(
      new Request("http://gateway.test/v1/connect", {
        headers: { upgrade: "websocket", "x-forwarded-proto": "https" },
      }),
      config,
      clock,
    ),
    "bad_request",
  );

  const session = expectSession(await acceptSession(upgradeRequest(), config, clock));
  expect(session.state).toBe("waiting");
  expect(session.account).toBe("");
  expect(session.member).toBe("");
  expect(session.id).not.toBe("");
  expect(expectSession(await acceptSession(upgradeRequest(), config, clock)).id).not.toBe(session.id);
});

test("SES-2: an origin outside the allowlist is refused", async () => {
  const refused = expectFailure(
    await acceptSession(upgradeRequest("/v1/connect", { origin: "https://other.example" }), config, clock),
    "forbidden",
  );
  expect(refused.message).toBe("The origin of the session is not permitted.");

  // A native client omits the header, and a browser sends the origin of the web app.
  expectSession(await acceptSession(upgradeRequest(), config, clock));
  expectSession(await acceptSession(upgradeRequest("/v1/connect", { origin: "https://app.example" }), config, clock));

  // An empty allowlist permits no origin.
  const without = { ...config, originAllowlist: [] };
  expectFailure(
    await acceptSession(upgradeRequest("/v1/connect", { origin: "https://app.example" }), without, clock),
    "forbidden",
  );
  expectSession(await acceptSession(upgradeRequest(), without, clock));
});

test("SES-4: permessage-deflate is not negotiated", async () => {
  const opened = Promise.withResolvers<Session>();
  const server = Bun.serve<Session>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      // The test stands in for the proxy that ends TLS: the gateway sees the request on an encrypted connection.
      const secure = new Request(`${GATEWAY}${new URL(request.url).pathname}`, { headers: request.headers });
      const accepted = await acceptSession(secure, config, clock);
      if (accepted.kind === "failure") {
        return new Response(null, { status: accepted.reason === "forbidden" ? 403 : 400 });
      }
      if (!accepted.ok) return new Response(null, { status: 500 });
      return server.upgrade(request, { data: accepted.value }) ? undefined : new Response(null, { status: 500 });
    },
    websocket: {
      open(ws) {
        attachSocket(ws.data, ws);
        opened.resolve(ws.data);
      },
      message() {},
      close(ws, code) {
        ws.data.close(code);
      },
    },
  });

  try {
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
    const answer = await handshake(server.port ?? 0, [
      "GET /v1/connect HTTP/1.1",
      `Host: 127.0.0.1:${server.port ?? 0}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits",
      "Origin: https://app.example",
    ]);

    expect(answer.status).toBe(101);
    expect(answer.headers.get("upgrade")?.toLowerCase()).toBe("websocket");
    expect(answer.headers.get("sec-websocket-accept")).toBe(
      createHash("sha1").update(`${key}${WEBSOCKET_GUID}`).digest("base64"),
    );
    expect(answer.headers.has("sec-websocket-extensions")).toBe(false);
    expect((await opened.promise).state).toBe("waiting");
  } finally {
    await server.stop(true);
  }
});

test("SES-5: the authenticate frame is the first frame", async () => {
  const { session, socket } = await waitingSession();

  // A session in the state `waiting` sends no frame.
  session.send({ type: "heartbeat" });
  expect(socket.sent).toEqual([]);

  // The authenticate frame opens the session, and the session is bound to the account of the token and to the device of the frame.
  const token = await issuer.token(validClaims());
  const opened = expectSession(
    await authenticateSession(session, await authenticateFrame({ token, device_id: "d1" }), config, keys, clock, devices),
  );
  expect(opened).toBe(session);
  expect(session.state).toBe("open");
  expect(session.account).toBe("a1");
  expect(session.member).toBe("d1");
  expect(socket.sent).toEqual([
    { type: "authenticated", heartbeat_interval: 30, session_id: session.id, account: "a1", device_id: "d1" },
  ]);
  expect(socket.codes).toEqual([]);

  // The session keeps no connection token.
  expect(JSON.stringify(socket.sent)).not.toContain(token);
  expect(JSON.stringify(session)).not.toContain(token);

  // A publish frame before the authenticate frame closes the session with code 4400, and it sends no frame.
  const other = await waitingSession();
  const refused = expectFailure(
    await authenticateSession(other.session, { type: "publish", topic: "alerts", message: "aGk" }, config, keys, clock, devices),
    "protocol",
  );
  expect(refused.message).toBe("The first frame of a session must be an authenticate frame.");
  expect(other.socket.codes).toEqual([4400]);
  expect(other.socket.sent).toEqual([]);
  expect(other.session.state).toBe("closed");

  // A frame that is not a JSON object is not an authenticate frame.
  const list = await waitingSession();
  expectFailure(await authenticateSession(list.session, [], config, keys, clock, devices), "protocol");
  expect(list.socket.codes).toEqual([4400]);

  // An authenticate frame without a token, with a token that is not valid, and with an expired token closes the session with code 4401.
  const absent = await waitingSession();
  const missing = expectFailure(
    await authenticateSession(absent.session, { type: "authenticate", device_id: "d1" }, config, keys, clock, devices),
    "missing",
  );
  expect(missing.message).toBe("The authenticate frame has no connection token.");
  expect(absent.socket.codes).toEqual([4401]);
  expect(absent.session.state).toBe("closed");

  const malformed = await waitingSession();
  expectFailure(
    await authenticateSession(
      malformed.session,
      { type: "authenticate", token: "not-a-token", device_id: "d1" },
      config,
      keys,
      clock,
      devices,
    ),
    "malformed",
  );
  expect(malformed.socket.codes).toEqual([4401]);

  const expired = await waitingSession();
  const old = await issuer.token(validClaims({ iat: NOW - 3600, exp: NOW }));
  expectFailure(
    await authenticateSession(expired.session, { type: "authenticate", token: old, device_id: "d1" }, config, keys, clock, devices),
    "expired",
  );
  expect(expired.socket.codes).toEqual([4401]);
  expect(expired.socket.sent).toEqual([]);

  // A device that is not registered to the account of the token closes the session with code 4403.
  const foreign = await waitingSession();
  const notPermitted = expectFailure(
    await authenticateSession(
      foreign.session,
      await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d2" }),
      config,
      keys,
      clock,
      devices,
    ),
    "not_found",
  );
  expect(notPermitted.message).toBe("The record does not exist.");
  expect(foreign.socket.codes).toEqual([4403]);
  expect(foreign.socket.sent).toEqual([]);

  const unknown = await waitingSession();
  expectFailure(
    await authenticateSession(
      unknown.session,
      await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d3" }),
      config,
      keys,
      clock,
      devices,
    ),
    "not_found",
  );
  expect(unknown.socket.codes).toEqual([4403]);

  // A device identifier that is not a string makes the frame not valid.
  const invalid = await waitingSession();
  expectFailure(
    await authenticateSession(
      invalid.session,
      await authenticateFrame({ token: await issuer.token(validClaims()), device_id: 7 }),
      config,
      keys,
      clock,
      devices,
    ),
    "protocol",
  );
  expect(invalid.socket.codes).toEqual([4400]);

  // An authenticate frame without a device is the frame of a service.
  const service = await waitingSession();
  expectSession(
    await authenticateSession(
      service.session,
      await authenticateFrame({ token: await issuer.token(validClaims({ sub: "p1" })) }),
      config,
      keys,
      clock,
      devices,
    ),
  );
  expect(service.session.member).toBe("service:p1");
  expect(service.socket.sent).toEqual([
    { type: "authenticated", heartbeat_interval: 30, session_id: service.session.id, account: "p1", device_id: null },
  ]);
});

test("SES-6: a late first frame closes the session", async () => {
  const { session, socket } = await waitingSession();
  const inTime = await waitingSession();
  const token = await issuer.token(validClaims());

  // A first frame that arrives in 5 seconds is in time.
  clock.advance(5);
  expectSession(
    await authenticateSession(inTime.session, await authenticateFrame({ token, device_id: "d1" }), config, keys, clock, devices),
  );
  expect(inTime.socket.codes).toEqual([]);

  // A first frame that arrives after 5 seconds closes the session with code 4408, whatever its type.
  clock.advance(1);
  const late = expectFailure(
    await authenticateSession(session, { type: "authenticate", token, device_id: "d1" }, config, keys, clock, devices),
    "timeout",
  );
  expect(late.message).toBe("The authenticate frame did not arrive in time.");
  expect(socket.codes).toEqual([4408]);
  expect(socket.sent).toEqual([]);
  expect(session.state).toBe("closed");

  const lateOther = await waitingSession();
  clock.advance(6);
  expectFailure(
    await authenticateSession(lateOther.session, { type: "publish", topic: "alerts" }, config, keys, clock, devices),
    "timeout",
  );
  expect(lateOther.socket.codes).toEqual([4408]);

  // A closed session stays closed, and it sends no frame.
  session.send({ type: "heartbeat" });
  expectFailure(
    await authenticateSession(session, { type: "authenticate", token, device_id: "d1" }, config, keys, clock, devices),
    "protocol",
  );
  expect(socket.codes).toEqual([4408]);
  expect(socket.sent).toEqual([]);
});

test("SES-7: a frame before authentication is refused", async () => {
  const { session, socket } = await waitingSession();

  const refused = expectFailure(
    await authenticateSession(session, { type: "heartbeat_ack" }, config, keys, clock, devices),
    "protocol",
  );
  expect(refused.message).toBe("The first frame of a session must be an authenticate frame.");
  expect(session.state).toBe("closed");
  expect(socket.codes).toEqual([4400]);
  expect(socket.sent).toEqual([]);

  // A session that was authenticated accepts an authenticate frame of its member again, and no other frame closes it.
  const open = await waitingSession();
  expectSession(
    await authenticateSession(
      open.session,
      await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d1" }),
      config,
      keys,
      clock,
      devices,
    ),
  );
  const again = await issuer.token(validClaims());
  expectSession(
    await authenticateSession(open.session, await authenticateFrame({ token: again, device_id: "d1" }), config, keys, clock, devices),
  );
  expect(open.session.state).toBe("open");
  expect(open.socket.codes).toEqual([]);
  expect(open.socket.sent).toHaveLength(2);
  expect(JSON.stringify(open.socket.sent)).not.toContain(again);

  expectSession(await authenticateSession(open.session, { type: "heartbeat_ack" }, config, keys, clock, devices));
  expect(open.session.state).toBe("open");
  expect(open.socket.sent).toHaveLength(2);

  // An authenticate frame for another member closes the open session with code 4401.
  expectFailure(
    await authenticateSession(
      open.session,
      await authenticateFrame({ token: await issuer.token(validClaims()), device_id: "d2" }),
      config,
      keys,
      clock,
      devices,
    ),
    "forbidden",
  );
  expect(open.socket.codes).toEqual([4401]);
  expect(open.session.state).toBe("closed");
});

test("SES-19: an authenticate frame without a valid proof closes the session", async () => {
  const token = await issuer.token(validClaims());

  // A frame without a proof of possession closes the session with code 4401, and the session sends no frame.
  const absent = await waitingSession();
  const missing = expectFailure(
    await authenticateSession(absent.session, { type: "authenticate", token, device_id: "d1" }, config, keys, clock, devices),
    "missing",
  );
  expect(missing.message).toBe("The authenticate frame has no proof of possession.");
  expect(absent.socket.codes).toEqual([4401]);
  expect(absent.session.state).toBe("closed");
  expect(absent.socket.sent).toEqual([]);

  // An empty proof, and a proof that is not a JSON Web Token.
  for (const proof of ["", "   ", "not-a-proof"]) {
    const malformed = await waitingSession();
    expectFailure(
      await authenticateSession(
        malformed.session,
        { type: "authenticate", token, device_id: "d1", proof },
        config,
        keys,
        clock,
        devices,
      ),
      proof.trim() === "" ? "missing" : "malformed",
    );
    expect(malformed.socket.codes).toEqual([4401]);
    expect(malformed.socket.sent).toEqual([]);
  }

  // A proof that another key signed: its header names the other key, or it names the key of the member.
  const claims = await proofClaims(token);
  for (const proof of [await other.sign(claims), await other.sign(claims, { jwk: member.jwk })]) {
    const forged = await waitingSession();
    const refused = expectFailure(
      await authenticateSession(
        forged.session,
        { type: "authenticate", token, device_id: "d1", proof },
        config,
        keys,
        clock,
        devices,
      ),
      "signature",
    );
    expect(refused.message).toBe("The proof of possession is not valid.");
    expect(forged.socket.codes).toEqual([4401]);
    expect(forged.socket.sent).toEqual([]);
  }

  // A proof of the key of the member for a token that is bound to another key is not valid either.
  const unbound = await waitingSession();
  const unboundToken = await issuer.token(validClaims({ cnf: { jkt: other.thumbprint } }));
  expectFailure(
    await authenticateSession(
      unbound.session,
      { type: "authenticate", token: unboundToken, device_id: "d1", proof: await member.sign(await proofClaims(unboundToken)) },
      config,
      keys,
      clock,
      devices,
    ),
    "signature",
  );
  expect(unbound.socket.codes).toEqual([4401]);

  // A later authenticate frame of an open session needs its own proof as well.
  const open = await waitingSession();
  expectSession(await authenticateSession(open.session, await authenticateFrame({ token, device_id: "d1" }), config, keys, clock, devices));
  expectFailure(
    await authenticateSession(
      open.session,
      { type: "authenticate", token: await issuer.token(validClaims()), device_id: "d1" },
      config,
      keys,
      clock,
      devices,
    ),
    "missing",
  );
  expect(open.socket.codes).toEqual([4401]);
  expect(open.session.state).toBe("closed");
  expect(open.socket.sent).toHaveLength(1);
});

test("SES-20: a proof for another target closes the session", async () => {
  const token = await issuer.token(validClaims());

  // A proof whose claims match the upgrade request of the session opens it.
  const valid = await waitingSession();
  expectSession(await authenticateSession(valid.session, await authenticateFrame({ token, device_id: "d1" }), config, keys, clock, devices));
  expect(valid.socket.codes).toEqual([]);

  // The method of the upgrade request is GET, and its address is the address of /v1/connect without a query.
  const otherToken = await issuer.token(validClaims());
  const changes: Record<string, unknown>[] = [
    { htm: "POST" },
    { htu: `${GATEWAY}/v1/sessions` },
    { htu: "https://other.test/v1/connect" },
    { htu: `${CONNECT_URL}?token=${token}` },
    { htu: "/v1/connect" },
    { iat: NOW - 61 },
    { iat: NOW + 1 },
    { ath: await hashToken(otherToken) },
    { ath: token },
  ];
  for (const change of changes) {
    const refusedSession = await waitingSession();
    const refused = expectFailure(
      await authenticateSession(
        refusedSession.session,
        {
          type: "authenticate",
          token,
          device_id: "d1",
          proof: await member.proof({ method: "GET", url: CONNECT_URL, token }, clock, change),
        },
        config,
        keys,
        clock,
        devices,
      ),
      "claims",
    );
    expect(refused.message).toBe("The proof of possession does not match the request.");
    expect(refusedSession.socket.codes).toEqual([4401]);
    expect(refusedSession.session.state).toBe("closed");
    expect(refusedSession.socket.sent).toEqual([]);
  }

  // A proof of 60 seconds is valid, and a proof for another token is valid for that token.
  const edge = await waitingSession();
  expectSession(
    await authenticateSession(
      edge.session,
      {
        type: "authenticate",
        token: otherToken,
        device_id: "d1",
        proof: await member.proof({ method: "GET", url: CONNECT_URL, token: otherToken }, clock, { iat: NOW - 60 }),
      },
      config,
      keys,
      clock,
      devices,
    ),
  );
  expect(edge.socket.codes).toEqual([]);
});

test("SES-21: a repeated proof closes the second session", async () => {
  const token = await issuer.token(validClaims());
  const jti = crypto.randomUUID();
  const proof = await member.proof({ method: "GET", url: CONNECT_URL, token }, clock, { jti });

  // The first session opens with the proof.
  const first = await waitingSession();
  expectSession(
    await authenticateSession(first.session, { type: "authenticate", token, device_id: "d1", proof }, config, keys, clock, devices),
  );
  expect(first.socket.codes).toEqual([]);

  // The second session that sends the same proof closes with code 4401.
  const second = await waitingSession();
  const refused = expectFailure(
    await authenticateSession(second.session, { type: "authenticate", token, device_id: "d1", proof }, config, keys, clock, devices),
    "replay",
  );
  expect(refused.message).toBe("The proof of possession was used before.");
  expect(second.socket.codes).toEqual([4401]);
  expect(second.session.state).toBe("closed");
  expect(second.socket.sent).toEqual([]);

  // A new proof with the same `jti` 30 seconds later is a replay as well.
  clock.advance(30);
  const repeated = await waitingSession();
  expectFailure(
    await authenticateSession(
      repeated.session,
      {
        type: "authenticate",
        token,
        device_id: "d1",
        proof: await member.proof({ method: "GET", url: CONNECT_URL, token }, clock, { jti }),
      },
      config,
      keys,
      clock,
      devices,
    ),
    "replay",
  );
  expect(repeated.socket.codes).toEqual([4401]);

  // A proof with another `jti` opens the session, and a failed proof uses no `jti`.
  const failed = await member.proof({ method: "GET", url: CONNECT_URL, token }, clock, { htm: "POST" });
  const refusedSession = await waitingSession();
  expectFailure(
    await authenticateSession(
      refusedSession.session,
      { type: "authenticate", token, device_id: "d1", proof: failed },
      config,
      keys,
      clock,
      devices,
    ),
    "claims",
  );
  const third = await waitingSession();
  expectSession(
    await authenticateSession(
      third.session,
      { type: "authenticate", token, device_id: "d1", proof: await member.sign(await proofClaims(token)) },
      config,
      keys,
      clock,
      devices,
    ),
  );
  expect(third.socket.codes).toEqual([]);
});
