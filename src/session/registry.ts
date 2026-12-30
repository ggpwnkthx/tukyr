/**
 * The registry of the open sessions and the route of the sessions.
 *
 * An open session belongs to one account and to one member: a device of the
 * account of its token, or the service of its token (SES-23, SES-25).
 * `createSessionRegistry` keeps the open sessions of each account and of each
 * device. `closeSessionsOfDevice` closes the sessions of a removed device and
 * `closeSessionsOfAccount` the sessions of a revoked account, each with code
 * 4403 (SES-30, SES-31). A session that is no longer open is not kept: the
 * registry drops it at the next read.
 *
 * `sessionRoutes` adds the route `GET /v1/connect` to a router and no other
 * route. The handler of the route calls `acceptSession`. A refused request
 * gets the problem document of its failure: status 403 for an origin that is
 * not permitted and status 400 for a request that is not an upgrade of the
 * path. An accepted request gets the answer of the handshake, and the session
 * waits for its socket.
 *
 * The router gives a handler no way to upgrade a request, so the server that
 * called the router completes the upgrade with `upgradeSession` and reads the
 * frames of the session with `readSessionFrame`:
 *
 *     const server = Bun.serve<Session>({
 *       async fetch(request, server) {
 *         const response = await router.handle(request);
 *         return upgradeSession(request, response, server) ? undefined : response;
 *       },
 *       websocket: {
 *         open(ws) {
 *           attachSocket(ws.data, ws);
 *         },
 *         message(ws, text) {
 *           void readSessionFrame(ws.data, text);
 *         },
 *         close(ws, code) {
 *           ws.data.close(code);
 *         },
 *       },
 *     });
 *
 * A frame of a session in the state `waiting` is its first frame:
 * `authenticateSession` checks it and opens the session, and the registry
 * keeps the open session. A session whose account is revoked closes with code
 * 4403: the route asks the revocation store before it reads a frame of an
 * open session and after it authenticated a session. Thus a session of an
 * account that is revoked while the session is open closes with its next
 * frame.
 *
 * The registry keeps no connection token: a token is in the frame that
 * `authenticateSession` checks, and it is in no field of the registry, of a
 * session or of a frame that the gateway sends.
 *
 * The module starts no timer. A session that sends no first frame stays
 * `waiting` until its caller closes it.
 */

import { createHash } from "node:crypto";
import type { IssuerKeys } from "../auth/issuer.ts";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { DeviceStore } from "../store/devices.ts";
import type { RevocationStore } from "../store/revocations.ts";
import { acceptSession, authenticateSession, type Session } from "./handshake.ts";

export interface SessionRegistry {
  add(session: Session): void;
  ofDevice(account: string, deviceId: string): Session[];
  ofAccount(account: string): Session[];
  remove(session: Session): void;
}

/** The part of a Bun server that upgrades a request to a WebSocket. */
export interface SessionUpgrader {
  upgrade(request: Request, options: { data: Session }): boolean;
}

/** The path of the upgrade request of a session. */
const CONNECT_PATH = "/v1/connect";

/** The code of a close for a check that cannot tell whether it succeeded. */
const CLOSE_INTERNAL = 1011;
/** The code of a close for an account that is not permitted. */
const CLOSE_MEMBER = 4403;

/** The key of RFC 6455 that turns the key of a request into the key of the answer. */
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * The header of the answer of the handshake that names the session of the
 * request, so that the server upgrades the request with that session.
 *
 * The value is a random identifier that is used once. It is no secret and it
 * is no session identifier. The server removes it when it does not upgrade
 * the request.
 */
const UPGRADE_HEADER = "x-tukyr-upgrade";

/**
 * The largest number of sessions that wait for the socket of their upgrade.
 *
 * A server that upgrades each accepted request takes its session at once, so
 * the sessions wait only between the answer of the route and the upgrade. The
 * limit bounds the memory of a server that never calls `upgradeSession`.
 */
const MAX_AWAITING = 4096;

/**
 * The sessions that wait for the socket of their upgrade, by the identifier
 * of the header of their handshake answer.
 */
const awaiting = new Map<string, Session>();

/** The functions that read the frames of the sessions of a route. */
const readers = new WeakMap<Session, (text: string) => Promise<Outcome<Session>>>();

/** The frame that a session is reading, by the session. */
const reading = new WeakMap<Session, Promise<unknown>>();

/**
 * Creates a registry that keeps the open sessions.
 *
 * `add` keeps a session in the state `open` and ignores a session of another
 * state, and a session that is kept twice is kept once. `remove` forgets a
 * session, and it succeeds for a session that the registry does not hold.
 * `ofDevice` gives the open sessions of one device of one account, and
 * `ofAccount` the open sessions of one account: the session of a service is a
 * session of the account of its token, whose member is `service:<account>`.
 */
export function createSessionRegistry(): SessionRegistry {
  const sessions = new Set<Session>();

  /** The sessions that are open, without the sessions that ended. */
  function openSessions(): Session[] {
    for (const session of sessions) {
      if (session.state !== "open") sessions.delete(session);
    }
    return [...sessions];
  }

  return {
    add(session: Session): void {
      if (session.state === "open") sessions.add(session);
    },

    ofDevice(account: string, deviceId: string): Session[] {
      return openSessions().filter((session) => session.account === account && session.member === deviceId);
    },

    ofAccount(account: string): Session[] {
      return openSessions().filter((session) => session.account === account);
    },

    remove(session: Session): void {
      sessions.delete(session);
    },
  };
}

/**
 * Closes every open session of a device with code 4403 and gives the number
 * of the sessions that it closed.
 *
 * The registry holds no session of the device afterwards.
 */
export function closeSessionsOfDevice(registry: SessionRegistry, account: string, deviceId: string): number {
  return closeAll(registry, registry.ofDevice(account, deviceId));
}

/**
 * Closes every open session of an account with code 4403 and gives the number
 * of the sessions that it closed.
 *
 * The registry holds no session of the account afterwards.
 */
export function closeSessionsOfAccount(registry: SessionRegistry, account: string): number {
  return closeAll(registry, registry.ofAccount(account));
}

/**
 * Adds the route `GET /v1/connect` to a router.
 *
 * The handler calls `acceptSession`, and the route reads the frames of the
 * sessions that it accepted with `readSessionFrame`.
 */
export function sessionRoutes(
  router: Router,
  config: Config,
  devices: DeviceStore,
  revocations: RevocationStore,
  keys: IssuerKeys,
  clock: Clock,
  registry: SessionRegistry,
): void {
  /** Tells whether the account is revoked, or whether the store cannot tell it. */
  async function revoked(account: string): Promise<boolean> {
    const outcome = await revocations.isRevoked(account);
    return !outcome.ok || outcome.value;
  }

  /** Closes a session whose account is not permitted and gives the failure of the check. */
  function refuse(session: Session): Failure {
    session.close(CLOSE_MEMBER);
    registry.remove(session);
    return failure("forbidden", "The account of the session is not permitted.");
  }

  /** Reads one frame of a session of the route. */
  async function read(session: Session, text: string): Promise<Outcome<Session>> {
    try {
      if (session.state === "open" && (await revoked(session.account))) return refuse(session);
      const outcome = await authenticateSession(session, frameOf(text), config, keys, clock, devices);
      if (!outcome.ok) {
        // The session closed with the code of its failed check.
        registry.remove(session);
        return outcome;
      }
      if (await revoked(session.account)) return refuse(session);
      registry.add(session);
      return outcome;
    } catch {
      // A check that throws cannot tell whether it succeeded: the session ends with an internal error.
      session.close(CLOSE_INTERNAL);
      registry.remove(session);
      return unknown("The gateway cannot read a frame of the session.");
    }
  }

  router.add("GET", CONNECT_PATH, async (request: Request): Promise<Response> => {
    const accepted = await acceptSession(request, config, clock);
    if (!accepted.ok) return refusedAnswer(accepted);

    // A request without the key of RFC 6455 is no upgrade of a WebSocket.
    const key = request.headers.get("sec-websocket-key");
    if (key === null || key === "") {
      return problem(400, "Bad Request", "The session request is not an upgrade of /v1/connect.");
    }

    const session = accepted.value;
    readers.set(session, (text: string) => read(session, text));
    if (awaiting.size >= MAX_AWAITING) {
      // The oldest session waits for a socket that no request upgrades.
      const oldest = awaiting.keys().next();
      if (!oldest.done) awaiting.delete(oldest.value);
    }
    const identifier = crypto.randomUUID();
    awaiting.set(identifier, session);
    return new Response(null, {
      status: 101,
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-accept": acceptKey(key),
        [UPGRADE_HEADER]: identifier,
      },
    });
  });
}

/**
 * Upgrades a request whose route answer is the answer of the handshake of a
 * session.
 *
 * The server calls this function with the request that it received, with the
 * answer that the router gave for that request and with itself, after the
 * router handled the request. It gives `false` if the route accepted no
 * session for the request, if the server does not upgrade the request or if
 * the answer was used already, and the caller answers the request with the
 * answer of the router. The header that names the session is removed from an
 * answer that is not used for an upgrade, so that the header reaches no
 * client.
 */
export function upgradeSession(request: Request, response: Response, server: SessionUpgrader): boolean {
  const identifier = response.headers.get(UPGRADE_HEADER);
  if (identifier === null) return false;
  const session = awaiting.get(identifier);
  if (session === undefined) return false;
  // One answer upgrades one request, whether the server upgrades it or not.
  awaiting.delete(identifier);
  if (server.upgrade(request, { data: session })) return true;
  response.headers.delete(UPGRADE_HEADER);
  return false;
}

/**
 * Reads one frame that a session sent.
 *
 * The frame of a session in the state `waiting` is authenticated with
 * `authenticateSession`, and an open session is kept in the registry. The
 * result is the open session, or the failure of the check that closed the
 * session: a failure of the member has the reason `forbidden` and closes the
 * session with code 4403.
 *
 * The frames of a session are read one after the other in the order in which
 * they arrived, so that a caller may read a frame without waiting for the
 * frame before it: the promise of a frame resolves when the frames before it
 * are read.
 *
 * The function is for the sessions that `sessionRoutes` accepted. A session
 * that the route did not accept gives the failure `unknown` and is not read.
 */
export function readSessionFrame(session: Session, text: string): Promise<Outcome<Session>> {
  const read = readers.get(session);
  if (read === undefined) return Promise.resolve(failure("unknown", "The session was not opened by sessionRoutes."));
  const previous = reading.get(session) ?? Promise.resolve();
  const outcome = previous.then(() => read(text));
  // A frame is read whatever the result of the frame before it.
  reading.set(session, outcome.catch(() => undefined));
  return outcome;
}

/** Closes the sessions of a removal and forgets them. */
function closeAll(registry: SessionRegistry, sessions: Session[]): number {
  for (const session of sessions) {
    session.close(CLOSE_MEMBER);
    registry.remove(session);
  }
  return sessions.length;
}

/** The answer to an upgrade request that `acceptSession` refused. */
function refusedAnswer(outcome: Failure | Unknown): Response {
  if (outcome.kind === "unknown") {
    return problem(500, "Internal Server Error", "The gateway cannot tell whether it accepts the session.");
  }
  if (outcome.reason === "forbidden") return problem(403, "Forbidden", outcome.message);
  return problem(400, "Bad Request", outcome.message);
}

/** The key of the answer of a handshake for the key of its request. */
function acceptKey(key: string): string {
  return createHash("sha1").update(`${key}${WEBSOCKET_GUID}`).digest("base64");
}

/** The JSON object of the text of a frame, or an object without a field if the text is not such an object. */
function frameOf(text: string): object {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
