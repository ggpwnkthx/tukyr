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
 * An open session follows the lifetime of its connection token and the limits
 * of the gateway:
 *
 * | Check before the gateway reads a frame of an open session | Code |
 * | --- | --- |
 * | the token of the session is expired | 4401 |
 * | the session sends more than 120 frames in a minute | 4429 |
 *
 * | Check after the gateway authenticated a new session | Code |
 * | --- | --- |
 * | the account has 10 open sessions | 4429 |
 *
 * The registry keeps the claims of the token of each open session, and never
 * the token: a token is in the frame that `authenticateSession` checks, and it
 * is in no field of the registry, of a session or of a frame that the gateway
 * sends. `replaceToken` keeps the claims of a new token of the member of a
 * session, and the route compares the expiry time of the claims with the clock
 * before it reads a frame of the session (SES-28, SES-29, SES-32). A session
 * whose token expired closes with its next frame, whatever that frame is: the
 * member sends a new `authenticate` frame before the token expires.
 *
 * The frame counter of a session starts with the first frame after its
 * authentication: the route counts no frame of a session in the state
 * `waiting`.
 *
 * The module starts no timer. A session that sends no first frame stays
 * `waiting` until its caller closes it.
 */

import { createHash } from "node:crypto";
import type { IssuerKeys } from "../auth/issuer.ts";
import type { TokenClaims } from "../auth/tokens.ts";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { DeviceStore } from "../store/devices.ts";
import type { RevocationStore } from "../store/revocations.ts";
import { acceptSession, authenticateSession, tokenClaimsOf, type Session } from "./handshake.ts";
import { checkFrameRate, sessionLimitsOf } from "./limits.ts";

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
/** The code of a close for a connection token that is absent or not valid. */
const CLOSE_TOKEN = 4401;
/** The code of a close for an account that is not permitted. */
const CLOSE_MEMBER = 4403;
/** The code of a close for a session that exceeds a rate limit. */
const CLOSE_RATE_LIMIT = 4429;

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
 * The claims of the connection token of each open session of a route.
 *
 * The claims hold no token. They go when the registry forgets the session.
 */
const tokens = new WeakMap<Session, TokenClaims>();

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
 * Gives the number of open sessions of an account.
 *
 * A session that ended is not counted, whether the registry removed it or
 * not, and the session of a service is a session of the account of its token.
 */
export function countOpenSessions(registry: SessionRegistry, account: string): number {
  return registry.ofAccount(account).length;
}

/**
 * Keeps the claims of a new connection token for a session.
 *
 * The claims must name the member of the session: the subject of the claims
 * is the account of the session, whose member is a device of that account or
 * the service of that account. The claims of another member close the session
 * with code 4401, and the registry forgets the session (SES-32). A session
 * that is not open gets no token.
 *
 * The caller checks the token before it calls this function: the claims are
 * the claims of a token that `verifyToken` accepted, and a token that is not
 * valid closes the session with code 4401 in `authenticateSession`. The route
 * of the sessions calls this function for the first token of a session as
 * well, so that the registry knows the expiry time of the token of every open
 * session.
 */
export function replaceToken(registry: SessionRegistry, session: Session, claims: TokenClaims): Outcome<Session> {
  if (session.state !== "open") return failure("protocol", "The session is not open.");
  if (claims.subject !== session.account) {
    session.close(CLOSE_TOKEN);
    forget(registry, session);
    return failure("forbidden", "The authenticate frame names another member.");
  }
  tokens.set(session, claims);
  return success(session);
}

/**
 * Adds the route `GET /v1/connect` to a router.
 *
 * The handler calls `acceptSession`, and the route reads the frames of the
 * sessions that it accepted with `readSessionFrame`. The limits of the
 * sessions are the settings of the configuration: the frames of a minute and
 * the open sessions of an account.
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
    forget(registry, session);
    return failure("forbidden", "The account of the session is not permitted.");
  }

  /** Closes a session whose connection token is expired and gives the failure of the check. */
  function refuseExpired(session: Session): Failure {
    session.close(CLOSE_TOKEN);
    forget(registry, session);
    return failure("expired", "The connection token of the session has expired.");
  }

  /** Reads one frame of a session of the route. */
  async function read(session: Session, text: string): Promise<Outcome<Session>> {
    const limits = sessionLimitsOf(config);
    try {
      const frame = frameOf(text);
      const waiting = session.state === "waiting";
      if (session.state === "open") {
        if (await revoked(session.account)) return refuse(session);
        // A session without known claims has no valid token.
        const claims = tokens.get(session);
        if (claims === undefined || clock.now() >= claims.expiresAt) return refuseExpired(session);
        const rate = checkFrameRate(session, limits, clock, kindOf(frame));
        if (!rate.ok) {
          // The session closed with code 4429.
          forget(registry, session);
          return rate;
        }
      }

      const outcome = await authenticateSession(session, frame, config, keys, clock, devices);
      if (!outcome.ok) {
        // The session closed with the code of its failed check.
        forget(registry, session);
        return outcome;
      }
      // The account of a new session is known only now, after the check of its token.
      if (waiting && countOpenSessions(registry, session.account) >= limits.maxSessionsPerAccount) {
        session.close(CLOSE_RATE_LIMIT);
        return failure("rate_limit", "The account of the session has too many open sessions.");
      }
      // The count and the addition are one step: two sessions of one account that
      // authenticate at the same time cannot both pass the limit of the account.
      registry.add(session);
      if (await revoked(session.account)) return refuse(session);
      const claims = tokenClaimsOf(session);
      if (claims !== null) {
        const replaced = replaceToken(registry, session, claims);
        if (!replaced.ok) return replaced;
      }
      return outcome;
    } catch {
      // A check that throws cannot tell whether it succeeded: the session ends with an internal error.
      session.close(CLOSE_INTERNAL);
      forget(registry, session);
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
    forget(registry, session);
  }
  return sessions.length;
}

/** Removes a session from the registry and forgets the claims of its token. */
function forget(registry: SessionRegistry, session: Session): void {
  registry.remove(session);
  tokens.delete(session);
}

/** The type of a frame, or the empty text if the frame has no type that is a text. */
function kindOf(frame: object): string {
  const type = (frame as Record<string, unknown>).type;
  return typeof type === "string" ? type : "";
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
