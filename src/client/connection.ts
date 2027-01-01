/**
 * The session of the client library: one session that renews its token and
 * connects again after a fault.
 *
 * `openConnection` opens a WebSocket to `/v1/connect` with the function
 * `connect` of its caller and sends an `authenticate` frame with a connection
 * token of `tokens`, a new proof of possession for the upgrade request and
 * the device of `identity`. The session is open when the gateway answers with
 * an `authenticated` frame.
 *
 * ## The time
 *
 * The module reads the time only from the `Clock` of its caller. A timer of
 * the runtime calls a tick several times a second, and the tick decides with
 * the time of the clock what is due: a new session, a new `authenticate`
 * frame on the open session when 60 seconds or less remain before the expiry
 * of its token, or the end of a session that died without a close event. A
 * test moves its clock and waits for a tick.
 *
 * ## The connection again
 *
 * After a closed session the library waits 1 second, and doubles the delay
 * with every further closed session up to 60 seconds. A session that stayed
 * open for 60 seconds sets the delay back to 1 second. The close code 4403
 * ends the connection: the library does not connect again, and each `send`
 * gives `failure("forbidden", "The gateway refused the device or the
 * account.")`. A caller that passes `permitted` tells with it whether the
 * registration of the device at the gateway is over: a gateway that holds no
 * device yet closes the session of a device that is still being registered
 * with code 4403, so that close does not end the connection while
 * `permitted` gives `false`. The next 4403 after `permitted` gives `true`
 * ends it.
 *
 * ## The session that dies without a close event
 *
 * A laptop that sleeps or a phone that changes its network leaves a socket
 * that looks open and gets no close event. Two limits end such a session at
 * once:
 *
 * - an open session that got no frame of the gateway for 90 seconds, which
 *   are three heartbeats of 30 seconds,
 * - a socket that got no `authenticated` frame for 30 seconds, counted from
 *   the moment the socket opened, or from the call of `connect` for a socket
 *   that never opens.
 *
 * The setting `HEARTBEAT_INTERVAL_SECONDS` of the gateway must stay below
 * 90 seconds: a gateway that sends its heartbeats less often would end
 * sessions that work. A session that ends this way counts like any closed
 * session for the delay. The library gives the open requests
 * `unknown("The session closed before the answer.")`, closes the socket
 * without waiting for its close event, which can take minutes on a dead
 * network, and connects again after the delay. A frame or a close event of
 * that socket that arrives later changes nothing.
 *
 * ## The answer that does not come
 *
 * Every frame that expects an answer has 30 seconds of the clock: a frame of
 * `send`, and the `authenticate` frame that renews the token of an open
 * session. The session ends at that deadline like a session that died: every
 * open request gets `unknown("The session closed before the answer.")`, the
 * socket is closed, and the library connects again after the delay. A
 * heartbeat or any other frame of the gateway does not extend the deadline.
 * The deadline is on the session and not on the request alone because the
 * answers of several kinds of frame are matched by their order and their
 * type: an answer that comes late could be taken for the answer of the next
 * frame. A frame of the socket that ended this way changes nothing.
 *
 * ## The frames
 *
 * - `send` sends a frame and gives the answer frame of the gateway: the frame
 *   with the same `request_id`, or the frame of the answer that the type of
 *   the request names (`create_group` and `group_created`, `commit` and
 *   `commit_result`, `receipt` and `receipt`, `chat_roles` and `chat_leave`
 *   and `chat_updated`). A session that closes before
 *   the answer gives `unknown("The session closed before the answer.")`, and
 *   a `send` without an open session gives
 *   `unknown("The session is not open.")`. A frame of a type that the gateway
 *   does not answer, `heartbeat_ack`, is answered at once with the frame
 *   itself.
 * - A `heartbeat` frame is answered with a `heartbeat_ack` frame at once.
 * - An answer frame is given to its `send` at once: it never waits behind a
 *   handler, so that a handler may wait for the answer of its own `send`.
 * - Every other frame goes to the handler of its type, one frame after the
 *   other for each type, and the types run beside each other.
 * - Each handler of `onOpen` is called after each `authenticated` frame of a
 *   new session, one after the other. A renewal of the token of an open
 *   session is not a new session.
 *
 * The module keeps the token of a session no longer than the session: it is
 * in the `authenticate` frame alone. It writes nothing to a log, and no
 * result names a token, a proof or a frame.
 */

import type { Clock } from "../clock.ts";
import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { Identity } from "./identity.ts";
import { forgetConnectionToken, gatewayOrigin, type ConnectionTokens } from "./token.ts";

/** The session of the client library. */
export interface Connection {
  /** Sends a frame and gives the answer frame of the gateway. */
  send(frame: object): Promise<Outcome<object>>;
  /** Gives each frame of a type that is no answer to the handler of that type. A later handler replaces an earlier one. */
  onFrame(type: string, handler: (frame: object) => Promise<void>): void;
  /** Calls a handler after each `authenticated` frame of a new session. */
  onOpen(handler: () => Promise<void>): void;
  /** Closes the session and connects no more. */
  close(): void;
}

/** The path of the upgrade request of a session. */
const CONNECT_PATH = "/v1/connect";

/** The seconds before the expiry of the token of a session from which a new `authenticate` frame is due. */
const RENEW_SECONDS = 60;

/** The seconds between two attempts to renew the token of one session. */
const RENEW_INTERVAL_SECONDS = 30;

/** The seconds of the delay after the first closed session. */
const FIRST_DELAY_SECONDS = 1;

/** The largest delay after a closed session. */
const MAX_DELAY_SECONDS = 60;

/** The seconds after which an open session sets the delay back to 1 second. */
const STABLE_SECONDS = 60;

/** The seconds without a frame of the gateway after which an open session is treated as ended. */
const SILENT_SECONDS = 90;

/** The seconds after which a frame that expects an answer and got none ends the session. */
const ANSWER_SECONDS = 30;

/** The milliseconds between two ticks of the timer of the runtime. */
const TICK_MILLISECONDS = 100;

/** The code of a close for a device or an account that is not permitted. */
const CLOSE_FORBIDDEN = 4403;

/** The code of a close for a connection token that the gateway does not accept. */
const CLOSE_TOKEN = 4401;

/** The code of a close that the library sends itself. */
const CLOSE_NORMAL = 1000;

const MESSAGES = {
  forbidden: "The gateway refused the device or the account.",
  closed: "The session closed before the answer.",
  not_open: "The session is not open.",
} as const;

/** A request that waits for its answer. */
interface Request {
  /** The type of the frame of the request. */
  type: string | null;
  /** The `request_id` of the frame, or `null` when it has none. */
  requestId: string | null;
  /** The `group_id` of the frame, or `null` when it has none. */
  groupId: string | null;
  /** The `number` of the frame, or `null` when it has none. */
  number: number | null;
  /** The time at which the frame was sent. */
  sentAt: number;
  /** Gives the answer of the gateway, or the result of a session that closed. */
  resolve(outcome: Outcome<object>): void;
}

/** The function of a handler of a type of frame. */
type Handler = (frame: object) => Promise<void>;

/** The function of a handler of an open session. */
type OpenHandler = () => Promise<void>;

/**
 * Opens the connection of a device and connects at once.
 *
 * `connect` receives the address of the session, `wss://<origin>/v1/connect`
 * for an `https` origin, and gives the WebSocket. The origin is the origin of
 * the `TokenSource` of `tokens` (see `gatewayOrigin` in `token.ts`), or the
 * origin of the page in a browser. Without an origin the connection opens no
 * session.
 *
 * `permitted` tells whether the registration of the device at the gateway is
 * over. A close with code 4403 ends the connection only when `permitted` is
 * not given or gives `true`.
 */
export function openConnection(
  tokens: ConnectionTokens,
  identity: Identity,
  clock: Clock,
  connect: (url: string) => WebSocket,
  permitted?: () => boolean,
): Connection {
  const origin = gatewayOrigin(tokens) ?? pageOrigin();
  const address = origin === null ? null : socketAddress(origin);
  const target = origin === null ? "" : `${origin}${CONNECT_PATH}`;

  /** The socket of the session that is connecting or open, or `null` when there is none. */
  let socket: WebSocket | null = null;
  /** `true` when the gateway accepted the `authenticate` frame of the session of `socket`. */
  let open = false;
  /** `true` when `close` was called. */
  let stopped = false;
  /** `true` after the close code 4403. */
  let forbidden = false;
  /** The time at which the token of the session of `socket` expires, or `null` without a session. */
  let expiry: number | null = null;
  /** The time at which the session of `socket` was accepted, or `null` when no session was accepted. */
  let acceptedAt: number | null = null;
  /** The time of the last `authenticate` frame of the session of `socket`, or of the last attempt to renew its token. */
  let presentedAt = 0;
  /** The time of the last frame that the gateway sent on the session of `socket`. */
  let lastFrameAt = 0;
  /** The time at which the `authenticate` frame that renews the token of the session of `socket` was sent and is still unanswered, or `null`. */
  let renewalAt: number | null = null;
  /** The time from which the socket of `socket` waits for its `authenticated` frame. */
  let awaitingSince = 0;
  /** The renewal of the token that is under way, or `null` when none is. */
  let renewing: Promise<void> | null = null;
  /** The number of closed sessions since a session stayed open for 60 seconds. */
  let failures = 0;
  /** The time from which the library connects again. */
  let connectAt = 0;

  const requests: Request[] = [];
  const handlers = new Map<string, Handler>();
  const chains = new Map<string, Promise<void>>();
  const openHandlers: OpenHandler[] = [];
  let opening: Promise<void> = Promise.resolve();

  const timer = setInterval(tick, TICK_MILLISECONDS);

  const connection: Connection = {
    send(frame: object): Promise<Outcome<object>> {
      if (forbidden) return Promise.resolve(refused());
      const current = socket;
      if (stopped || current === null || !open) return Promise.resolve(unknown(MESSAGES.not_open));

      const type = typeOf(frame);
      // The gateway sends no answer to a `heartbeat_ack` frame.
      if (type === "heartbeat_ack") {
        write(current, frame);
        return Promise.resolve(success(frame));
      }

      const number = fieldOf(frame, "number");
      const sentAt = clock.now();
      const answer = new Promise<Outcome<object>>((resolve) => {
        requests.push({
          type,
          requestId: textOf(frame, "request_id"),
          groupId: textOf(frame, "group_id"),
          number: typeof number === "number" ? number : null,
          sentAt,
          resolve,
        });
      });
      if (!write(current, frame)) {
        // The frame was the last one that was added, and nothing ran since then.
        requests.pop();
        return Promise.resolve(unknown(MESSAGES.closed));
      }
      // A frame that is sent on a session whose token is about to expire starts the renewal.
      tick();
      return answer;
    },

    onFrame(type: string, handler: (frame: object) => Promise<void>): void {
      handlers.set(type, handler);
    },

    onOpen(handler: () => Promise<void>): void {
      openHandlers.push(handler);
    },

    close(): void {
      stopped = true;
      clearInterval(timer);
      const current = socket;
      socket = null;
      open = false;
      if (current !== null) leave(current);
      for (const request of requests.splice(0)) request.resolve(unknown(MESSAGES.closed));
    },
  };

  /** Does what is due: it opens a session, renews the token of the open session, or ends a session that died without a close event. */
  function tick(): void {
    if (stopped || forbidden || address === null) return;
    const now = clock.now();
    const current = socket;
    if (current === null) {
      if (now >= connectAt) startSession();
      return;
    }
    // A session that died without a close event, or that left a frame without its answer, ends here, at once.
    if (open ? now - lastFrameAt >= SILENT_SECONDS || unanswered(now) : now - awaitingSince >= ANSWER_SECONDS) {
      ended(current, null);
      return;
    }
    if (
      open &&
      expiry !== null &&
      expiry - now <= RENEW_SECONDS &&
      now - presentedAt >= RENEW_INTERVAL_SECONDS &&
      renewing === null
    ) {
      presentedAt = now;
      renewing = renew()
        .catch(() => undefined)
        .finally(() => {
          renewing = null;
        });
    }
  }

  /**
   * Whether a frame of the open session got no answer for `ANSWER_SECONDS`.
   *
   * The frames of the gateway do not extend the deadline of a frame: a
   * heartbeat proves that the session lives, not that the gateway answered.
   */
  function unanswered(now: number): boolean {
    if (renewalAt !== null && now - renewalAt >= ANSWER_SECONDS) return true;
    return requests.some((request) => now - request.sentAt >= ANSWER_SECONDS);
  }

  /** Opens a socket and sends its `authenticate` frame. */
  function startSession(): void {
    if (address === null) return;
    let current: WebSocket;
    try {
      current = connect(address);
    } catch {
      failed(clock.now());
      return;
    }
    socket = current;
    awaitingSince = clock.now();
    current.onopen = () => {
      if (current !== socket) return;
      awaitingSince = clock.now();
      void present(current).then((presented) => {
        if (!presented && current === socket) leave(current);
      });
    };
    current.onmessage = (event: MessageEvent) => {
      receive(current, event.data);
    };
    current.onclose = (event: CloseEvent) => {
      ended(current, event.code);
    };
    current.onerror = () => {
      // The close event follows the error.
    };
  }

  /**
   * Sends an `authenticate` frame with a token of `tokens` and a new proof.
   *
   * The function gives `false` when it sent no frame: `tokens` gave no token,
   * the proof could not be made, or the session ended while it waited.
   */
  async function present(current: WebSocket): Promise<boolean> {
    try {
      const held = await tokens.current();
      if (!held.ok || current !== socket) return false;
      const proof = await tokens.proof("GET", target, held.value.token);
      if (current !== socket) return false;
      const frame = { type: "authenticate", token: held.value.token, proof, device_id: identity.deviceId };
      if (!write(current, frame)) return false;
      expiry = held.value.expiresAt;
      presentedAt = clock.now();
      if (open) renewalAt = presentedAt;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends a new `authenticate` frame on the open session.
   *
   * A renewal that gets no token leaves the session as it is: the next attempt
   * follows after `RENEW_INTERVAL_SECONDS`, and the gateway closes the session
   * when its token expires.
   */
  async function renew(): Promise<void> {
    const current = socket;
    if (current === null) return;
    await present(current);
  }

  /** Reads a frame of the gateway. */
  function receive(current: WebSocket, data: unknown): void {
    if (current !== socket) return;
    lastFrameAt = clock.now();
    const frame = parseFrame(data);
    if (frame === null) return;
    const type = typeOf(frame);
    if (type === null) return;

    if (type === "heartbeat") {
      write(current, { type: "heartbeat_ack" });
      return;
    }

    // An answer frame is given to its request before any handler runs.
    const index = answerIndex(requests, frame, type);
    if (index !== -1) {
      const [request] = requests.splice(index, 1);
      request?.resolve(success(frame));
      return;
    }

    if (type === "authenticated") {
      renewalAt = null;
      accepted();
      return;
    }
    dispatch(type, frame);
  }

  /** Takes the session of `socket` as open and calls the handlers of `onOpen` if it is a new session. */
  function accepted(): void {
    if (open) return;
    open = true;
    acceptedAt = clock.now();
    const handlersOfSession = [...openHandlers];
    opening = opening.then(async () => {
      for (const handler of handlersOfSession) {
        try {
          await handler();
        } catch {
          // A handler that fails stops no other handler.
        }
      }
    });
  }

  /** Gives a frame to the handler of its type, after the frames of that type that arrived before it. */
  function dispatch(type: string, frame: object): void {
    const handler = handlers.get(type);
    if (handler === undefined) return;
    const previous = chains.get(type) ?? Promise.resolve();
    const next = previous
      .then(() => handler(frame))
      .catch(() => undefined);
    chains.set(type, next);
  }

  /**
   * The session of `current` ended: its requests get no answer, and the
   * library connects again after a delay.
   *
   * `code` is the code of the close event of the socket, or `null` when the
   * session is treated as ended because it died without a close event. The
   * socket of such a session is closed here: its close event can take
   * minutes on a dead network, and it changes nothing when it arrives.
   */
  function ended(current: WebSocket, code: number | null): void {
    if (current !== socket) return;
    socket = null;
    open = false;
    expiry = null;
    renewalAt = null;
    const now = clock.now();
    if (acceptedAt !== null && now - acceptedAt >= STABLE_SECONDS) failures = 0;
    acceptedAt = null;
    failed(now);
    if (code === CLOSE_FORBIDDEN && (permitted === undefined || permitted())) forbidden = true;
    // The token in memory may be a token of a gateway that restarted with a new key.
    if (code === CLOSE_TOKEN) forgetConnectionToken(tokens);
    if (code === null) leave(current);
    const outcome = forbidden ? refused() : unknown(MESSAGES.closed);
    for (const request of requests.splice(0)) request.resolve(outcome);
  }

  /** Sets the time of the next session after a session that closed at `now`. */
  function failed(now: number): void {
    failures += 1;
    connectAt = now + retryDelay(failures);
  }

  tick();
  return connection;
}

/**
 * The seconds of the delay after `failures` closed sessions: 1 second after
 * the first one, then twice as long after each further one, up to 60 seconds.
 *
 * The function is exported for a caller that retries something else with the
 * delays of the session. A session counts its closed sessions itself.
 */
export function retryDelay(failures: number): number {
  return Math.min(MAX_DELAY_SECONDS, FIRST_DELAY_SECONDS * 2 ** (failures - 1));
}

/** The failure of each `send` after the close code 4403. */
function refused(): Failure {
  return failure("forbidden", MESSAGES.forbidden);
}

/** The origin of the page, or `null` outside a browser. */
function pageOrigin(): string | null {
  const location: unknown = (globalThis as { location?: unknown }).location;
  if (typeof location !== "object" || location === null || !("origin" in location)) return null;
  const origin: unknown = location.origin;
  return typeof origin === "string" ? origin : null;
}

/** The address of the session for an origin, or `null` if the origin is no address. */
function socketAddress(origin: string): string | null {
  try {
    const url = new URL(CONNECT_PATH, origin);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  } catch {
    return null;
  }
}

/** Sends a frame, and tells whether the socket took it. */
function write(socket: WebSocket, frame: object): boolean {
  try {
    socket.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

/** Closes a socket that the library opened itself. */
function leave(socket: WebSocket): void {
  try {
    socket.close(CLOSE_NORMAL);
  } catch {
    // The socket is closed already.
  }
}

/** The JSON object of the text of a frame, or `null` if the frame is no such object. */
function parseFrame(data: unknown): object | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
}

/** The own `type` field of a frame, or `null` if the frame has no such field or its value is not a text. */
function typeOf(frame: object): string | null {
  const type = fieldOf(frame, "type");
  return typeof type === "string" && type !== "" ? type : null;
}

/** The own field of a frame, or `undefined` if the frame has no such field. */
function fieldOf(frame: object, name: string): unknown {
  return Object.hasOwn(frame, name) ? (frame as Record<string, unknown>)[name] : undefined;
}

/** The own field of a frame that is a text, or `null`. */
function textOf(frame: object, name: string): string | null {
  const value = fieldOf(frame, name);
  return typeof value === "string" ? value : null;
}

/**
 * The index of the request that a frame of the gateway answers, or -1 when
 * the frame is no answer to a request that waits.
 *
 * A frame with a `request_id` answers the request with that identifier and no
 * other. A frame without one answers the oldest request of the type that it
 * names, and an `error` frame the oldest request whose type is not `publish`:
 * the answer to a `publish` frame always carries its `request_id`.
 */
function answerIndex(requests: readonly Request[], frame: object, type: string): number {
  const requestId = textOf(frame, "request_id");
  if (requestId !== null && requestId !== "") {
    return requests.findIndex((request) => request.requestId === requestId);
  }
  const groupId = fieldOf(frame, "group_id");
  const number = fieldOf(frame, "number");
  const sameGroup = (request: Request): boolean => request.groupId === null || request.groupId === groupId;
  switch (type) {
    case "group_created":
      return requests.findIndex((request) => request.type === "create_group" && sameGroup(request));
    case "commit_result":
      return requests.findIndex((request) => (request.type === "commit" || request.type === "commit_invalid") && sameGroup(request));
    case "receipt":
      return requests.findIndex((request) => request.type === "receipt" && sameGroup(request) && request.number === number);
    case "chat_updated":
      return requests.findIndex((request) => (request.type === "chat_roles" || request.type === "chat_leave") && sameGroup(request));
    case "authenticated":
      return requests.findIndex((request) => request.type === "authenticate");
    case "error":
      return requests.findIndex((request) => request.type !== "publish");
    default:
      return -1;
  }
}
