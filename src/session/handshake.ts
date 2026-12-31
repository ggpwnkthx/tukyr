/**
 * The handshake of a session and the authentication of its first frame.
 *
 * `acceptSession` accepts an upgrade request to the path `/v1/connect` on an
 * encrypted connection whose `Origin` header is absent or in the allowlist,
 * and it gives a session in the state `waiting` (SES-1, SES-2). It negotiates
 * no extension: a request that offers `permessage-deflate` is accepted, and
 * the extension is not in the answer of the handshake (SES-4).
 *
 * `authenticateSession` reads a frame of a session. The first frame of a
 * session must be an `authenticate` frame, and it must arrive in the seconds
 * of the setting `AUTHENTICATE_TIMEOUT_SECONDS` (SES-5, SES-6, SES-7). The
 * function checks the connection token with `verifyToken`, then the proof of
 * possession of
 * the frame with `verifyProof`, and binds the session to the account of the
 * token and to the device of the frame, which the device store must know as a
 * device of that account. A frame without a device identifier binds the
 * session to the service of the token, unless no rule of the publish policy
 * names that service. A frame that names a notifier closes the session with
 * code 4403, because a notifier holds no key (SES-26, SES-27).
 *
 * Every `authenticate` frame carries a proof of possession in its member
 * `proof`, the first frame and a later frame of an open session alike. The
 * proof is a DPoP proof for the upgrade request of the session: its `htm`
 * claim is `GET`, its `htu` claim is the address of that request without its
 * query, and its `ath` claim is the hash of the connection token of the
 * frame. A frame without a proof, with a proof that is not valid for the
 * token, for the key of the token or for the request, and with a proof whose
 * `jti` was used in the last 60 seconds closes the session with code 4401
 * (SES-19, SES-20, SES-21). The module keeps the `jti` values of the proofs
 * that passed every check for 60 seconds, for every session together.
 *
 * A session that passes every check becomes `open` and sends its
 * `authenticated` frame. A session that fails a check is closed with the code
 * of the check and sends no frame:
 *
 * | Check | Code |
 * | --- | --- |
 * | the first frame is late | 4408 |
 * | the frame is not an `authenticate` frame, or its device identifier is not a string | 4400 |
 * | the connection token is absent or not valid | 4401 |
 * | the proof of possession is absent or not valid | 4401 |
 * | the device is not a device of the account of the token | 4403 |
 * | the device is a notifier | 4403 |
 * | the service of the token has no rule in the publish policy | 4403 |
 * | a check cannot tell whether it succeeded | 1011 |
 *
 * An open session that sends a new `authenticate` frame keeps its member: a
 * valid token of the same member leaves the session open, and a token that is
 * not valid or a frame that names another member closes it with code 4401
 * (SES-29, SES-32). A frame of another type on an open session is not for
 * this function, and the function gives the open session back.
 *
 * The function keeps no connection token: the token of a frame goes to
 * `verifyToken` and is in no field of the session and in no frame that the
 * session sends. The record of a session holds the claims of the token that
 * passed every check, which `tokenClaimsOf` gives to the registry. The claims
 * go when the session closes.
 *
 * The module starts no timer and counts no frame. A session that sends no
 * frame at all stays `waiting` until its caller closes it.
 *
 * A session closes with code 1013 when its unsent data exceeds the
 * `SESSION_MAX_UNSENT_BYTES` of the configuration it was accepted with: the
 * data that the session handed to a socket that reports its `bufferedAmount`
 * and that the socket did not send yet, or the frames that wait for a socket
 * (SES-39). The close of a session tells the module of the limits to forget
 * the counter of frames of that session.
 */

import { verifyProof } from "../auth/dpop.ts";
import type { IssuerKeys } from "../auth/issuer.ts";
import { verifyToken, type TokenClaims } from "../auth/tokens.ts";
import type { Clock } from "../clock.ts";
import type { Config, PublishPolicy } from "../config.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { DeviceStore } from "../store/devices.ts";
import { forgetSession } from "./limits.ts";

export type SessionState = "waiting" | "open" | "closed";

/**
 * A session is the WebSocket connection of one member, from its upgrade to
 * its close.
 *
 * A session in the state `waiting` has no account and no member: both are the
 * empty string until `authenticateSession` binds it. `send` sends a frame
 * only in the state `open`, and `close` ends the session with a code. A
 * closed session stays closed: a later `send` and a later `close` do nothing.
 *
 * `send` closes the session with code 1013 when the unsent data of the
 * session exceeds its limit after the frame: 1 MiB, unless the configuration
 * of `acceptSession` sets another number of bytes.
 */
export interface Session {
  id: string;
  state: SessionState;
  account: string;
  member: string;
  send(frame: object): void;
  close(code: number): void;
}

/**
 * The part of a WebSocket that a session uses. A `ServerWebSocket` of Bun is one.
 *
 * `bufferedAmount` is the number of bytes that the socket holds and did not
 * send yet. A socket that does not report it tells the session nothing about
 * its unsent data, and the session never closes it for unsent data.
 */
export interface SessionSocket {
  send(text: string): void;
  close(code: number): void;
  readonly bufferedAmount?: number;
}

/** The path of the upgrade request of a session. */
const CONNECT_PATH = "/v1/connect";

/** The code of a close for a check that cannot tell whether it succeeded. */
const CLOSE_INTERNAL = 1011;
/** The code of a close for a session that receives data too slowly. */
const CLOSE_SLOW = 1013;
/** The code of a close for a frame that is not valid. */
const CLOSE_NOT_VALID = 4400;
/** The code of a close for a connection token that is absent or not valid. */
const CLOSE_TOKEN = 4401;
/** The code of a close for a device that is not permitted. */
const CLOSE_MEMBER = 4403;
/** The code of a close for a first frame that is late. */
const CLOSE_TIMEOUT = 4408;

/** The member of a session without a device, and the account of its token. */
interface Member {
  account: string;
  member: string;
  /** The device of the session, or `null` for the session of a service. */
  deviceId: string | null;
}

/** What a session keeps besides the fields of `Session`. */
interface SessionRecord {
  /** The time of the clock at which the gateway accepted the session. */
  acceptedAt: number;
  /** The address of the upgrade request without its query, which the `htu` claim of a proof of possession names. */
  target: string;
  /** The socket of the session, once it is attached. */
  socket: SessionSocket | null;
  /** The frames that the session sent while it had no socket. */
  pending: string[];
  /** The bytes of the frames that the session sent while it had no socket. */
  pendingBytes: number;
  /** The claims of the token that the session presented last and that passed every check. */
  claims: TokenClaims | null;
  /** The code of the close, once the session is closed. */
  closeCode: number | null;
  /** The bytes of unsent data above which the session closes, of the configuration (SES-39). */
  maxUnsentBytes: number;
}

/**
 * The records of the sessions that `acceptSession` created.
 *
 * A record holds no connection token. It goes when its session is gone, and a
 * closed session keeps only the code of its close.
 */
const records = new WeakMap<Session, SessionRecord>();

/**
 * The `jti` values of the proofs of possession that passed every check.
 *
 * The set belongs to the module and not to a session: a proof that one session
 * used is a used proof for every other session, and the entries of the set
 * that are older than 60 seconds go at the next check (SES-21).
 */
const usedProofs = new Set<string>();

/**
 * Accepts the upgrade request of a session.
 *
 * The request must be a `GET` request to `/v1/connect` with the header
 * `Upgrade: websocket` on an encrypted connection. Its `Origin` header must be
 * absent or in the allowlist of the configuration: an empty allowlist permits
 * no origin. The header `X-Forwarded-Proto` is not read, because the gateway
 * cannot tell whether a proxy that it trusts set it.
 *
 * The session has no socket until `attachSocket` gives it one.
 */
export async function acceptSession(request: Request, config: Config, clock: Clock): Promise<Outcome<Session>> {
  const url = new URL(request.url);
  const upgrade = request.headers.get("upgrade");
  if (url.pathname !== CONNECT_PATH || request.method !== "GET" || upgrade?.toLowerCase() !== "websocket") {
    return failure("bad_request", "The session request is not an upgrade of /v1/connect.");
  }

  const origin = request.headers.get("origin");
  if (origin !== null && !config.originAllowlist.includes(origin)) {
    return failure("forbidden", "The origin of the session is not permitted.");
  }

  if (url.protocol !== "https:") {
    return failure("bad_request", "The session request is not on an encrypted connection.");
  }

  const record: SessionRecord = {
    acceptedAt: clock.now(),
    target: `${url.origin}${url.pathname}`,
    socket: null,
    pending: [],
    pendingBytes: 0,
    claims: null,
    closeCode: null,
    maxUnsentBytes: config.sessionMaxUnsentBytes,
  };
  const session: Session = {
    id: crypto.randomUUID(),
    state: "waiting",
    account: "",
    member: "",

    send(frame: object): void {
      if (session.state !== "open") return;
      const text = JSON.stringify(frame);
      if (record.socket === null) {
        record.pending.push(text);
        record.pendingBytes += Buffer.byteLength(text, "utf8");
      } else {
        record.socket.send(text);
      }
      if (unsentBytes(record) > record.maxUnsentBytes) session.close(CLOSE_SLOW);
    },

    close(code: number): void {
      if (session.state === "closed") return;
      session.state = "closed";
      record.closeCode = code;
      record.pending = [];
      record.pendingBytes = 0;
      record.claims = null;
      forgetSession(session);
      record.socket?.close(code);
    },
  };
  records.set(session, record);
  return success(session);
}

/**
 * Attaches the socket of a session.
 *
 * The frames that the session sent while it had no socket are sent on the
 * socket in their order. A session that is closed already closes its socket
 * at once with the code of its close. A session whose unsent data exceeds its
 * limit after the frames closes with code 1013: that limit is the
 * `SESSION_MAX_UNSENT_BYTES` of the configuration that `acceptSession` took.
 *
 * @throws if the session was not created by `acceptSession`.
 */
export function attachSocket(session: Session, socket: SessionSocket): void {
  const record = records.get(session);
  if (record === undefined) {
    throw new Error("The socket belongs to a session that acceptSession did not create.");
  }
  if (record.closeCode !== null) {
    socket.close(record.closeCode);
    return;
  }
  record.socket = socket;
  for (const text of record.pending) socket.send(text);
  record.pending = [];
  record.pendingBytes = 0;
  if (unsentBytes(record) > record.maxUnsentBytes) session.close(CLOSE_SLOW);
}

/**
 * Gives the claims of the connection token that a session presented last and
 * that passed every check, or `null` if the session is not authenticated or is
 * closed.
 *
 * The claims hold no token: they are the subject, the audience, the scopes,
 * the times of validity and the thumbprint of the key of the member. The
 * registry keeps them for the lifetime of the token of an open session.
 */
export function tokenClaimsOf(session: Session): TokenClaims | null {
  return records.get(session)?.claims ?? null;
}

/**
 * Authenticates a session with a frame.
 *
 * The frame of a session in the state `waiting` is its first frame: it must
 * be an `authenticate` frame that arrives in the seconds of
 * `config.authenticateTimeoutSeconds`.
 * The frame carries the connection token in `token`, the proof of possession
 * in `proof` and the device in `device_id`; a frame without `device_id` is the
 * frame of a service.
 *
 * The function gives the open session, or the failure of the first check that
 * failed. A failure closes the session with the code of the check.
 */
export async function authenticateSession(
  session: Session,
  frame: object,
  config: Config,
  keys: IssuerKeys,
  clock: Clock,
  devices: DeviceStore,
): Promise<Outcome<Session>> {
  if (session.state === "closed") return failure("protocol", "The session is closed.");

  const fields = isRecord(frame) ? frame : {};
  const isAuthenticate = fields.type === "authenticate";
  if (session.state === "open") {
    // A frame of another type needs no authentication.
    if (!isAuthenticate) return success(session);
  } else {
    // A session that acceptSession did not create has no time of acceptance:
    // its first frame is in time.
    const acceptedAt = records.get(session)?.acceptedAt ?? clock.now();
    if (clock.now() - acceptedAt > config.authenticateTimeoutSeconds) {
      return refused(session, failure("timeout", "The authenticate frame did not arrive in time."), CLOSE_TIMEOUT);
    }
    if (!isAuthenticate) {
      return refused(
        session,
        failure("protocol", "The first frame of a session must be an authenticate frame."),
        CLOSE_NOT_VALID,
      );
    }
  }

  const token = fields.token;
  if (typeof token !== "string" || token === "") {
    return refused(session, failure("missing", "The authenticate frame has no connection token."), CLOSE_TOKEN);
  }
  const verified = await verifyToken(token, config, keys, clock);
  if (!verified.ok) {
    return refused(session, verified, verified.kind === "unknown" ? CLOSE_INTERNAL : CLOSE_TOKEN);
  }

  // Every authenticate frame needs its own proof, a later frame of an open
  // session as well as the first frame of a waiting session.
  const possession = await verifyPossession(session, fields.proof, token, verified.value, clock);
  if (!possession.ok) return refused(session, possession, CLOSE_TOKEN);

  // An open session keeps its member: a frame that names another member is
  // refused before the device store is read (SES-32).
  const subject = verified.value.subject;
  const named = fields.device_id;
  if (session.state === "open" && !namesMemberOf(session, subject, named)) {
    return refused(session, failure("forbidden", "The authenticate frame names another member."), CLOSE_TOKEN);
  }

  const bound = await bindMember(subject, named, devices, config.publishPolicy);
  if (!bound.ok) return refused(session, bound, closeCodeOf(bound));

  const { account, member, deviceId } = bound.value;
  session.state = "open";
  session.account = account;
  session.member = member;
  const record = records.get(session);
  if (record !== undefined) record.claims = verified.value;
  session.send({
    type: "authenticated",
    heartbeat_interval: config.heartbeatIntervalSeconds,
    session_id: session.id,
    account,
    device_id: deviceId,
  });
  return success(session);
}

/**
 * Checks the proof of possession of an `authenticate` frame.
 *
 * The proof is a DPoP proof for the upgrade request of the session. The
 * function builds that request with the connection token of the frame in its
 * `Authorization` header, so that `verifyProof` reads the token of the `ath`
 * claim from the request, and it keeps no token afterwards.
 *
 * A frame whose `proof` member is absent, is not a string or is empty gives
 * the failure `missing`. A session that `acceptSession` did not create has no
 * address of an upgrade request, and no proof is valid for it.
 */
async function verifyPossession(
  session: Session,
  proof: unknown,
  token: string,
  claims: TokenClaims,
  clock: Clock,
): Promise<Outcome<void>> {
  const target = records.get(session)?.target;
  if (target === undefined) return failure("unknown", "The session has no upgrade request.");
  if (typeof proof !== "string" || proof.trim() === "") {
    return failure("missing", "The authenticate frame has no proof of possession.");
  }
  const request = new Request(target, { method: "GET", headers: { authorization: `Bearer ${token}` } });
  const verified = await verifyProof(proof, request, claims, clock, usedProofs);
  if (!verified.ok) return verified;
  return success(undefined);
}

/** The bytes that a session handed to its socket and that the socket did not send yet. */
function unsentBytes(record: SessionRecord): number {
  if (record.socket === null) return record.pendingBytes;
  return record.socket.bufferedAmount ?? 0;
}

/** Closes a session with the code of a failed check and gives the failure of the check. */
function refused(session: Session, outcome: Failure | Unknown, code: number): Failure | Unknown {
  session.close(code);
  return outcome;
}

/** The code of the close for a check of the member of a session that failed. */
function closeCodeOf(outcome: Failure | Unknown): number {
  if (outcome.kind === "unknown") return CLOSE_INTERNAL;
  return outcome.reason === "protocol" ? CLOSE_NOT_VALID : CLOSE_MEMBER;
}

/**
 * Tells whether an `authenticate` frame names the member of an open session.
 *
 * A frame without a device identifier names the service of its token.
 */
function namesMemberOf(session: Session, subject: string, deviceId: unknown): boolean {
  if (session.account !== subject) return false;
  if (deviceId === undefined || deviceId === null) return session.member === `service:${subject}`;
  return deviceId === session.member;
}

/**
 * Binds a member to the account of its token and to the device it names.
 *
 * A device identifier that is absent or `null` names the service of the token,
 * and a service is permitted only if a rule of the publish policy names it
 * (SES-26). A device identifier of another type is not valid, and a device
 * that the store does not hold as a device of the account is not permitted
 * (SES-24). A notifier holds no key and cannot open a session (SES-27).
 *
 * A session and the token exchange share this rule.
 */
export async function bindMember(
  account: string,
  deviceId: unknown,
  devices: DeviceStore,
  policy: PublishPolicy,
): Promise<Outcome<Member>> {
  if (deviceId === undefined || deviceId === null) {
    if (!policy.names(account)) {
      return failure("forbidden", "The service of the session has no rule in the publish policy.");
    }
    return success({ account, member: `service:${account}`, deviceId: null });
  }
  if (typeof deviceId !== "string" || deviceId === "") {
    return failure("protocol", "The device identifier of the authenticate frame is not valid.");
  }
  const found = await devices.read(`${account}/${deviceId}`);
  if (!found.ok) return found;
  if (found.value.account !== account || found.value.deviceId !== deviceId) {
    return failure("forbidden", "The device of the session is not registered to the account of the token.");
  }
  if (found.value.keyPackages.length === 0) {
    return failure("forbidden", "A notifier cannot open a session.");
  }
  return success({ account, member: deviceId, deviceId });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
