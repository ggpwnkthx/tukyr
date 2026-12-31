/**
 * The composition of the gateway: one process that reads its configuration,
 * opens its stores, serves every route and runs its live sessions.
 *
 * `startGateway` is the start of the process. It gives a handle with the port
 * of the server and with `stop`, which stops the gateway through
 * `stopGateway` of `src/main.ts`. The entry point of `src/main.ts` calls it
 * with the environment of the process.
 *
 * ## The start
 *
 * The start reads the configuration with `loadConfig` and gives its failure
 * as it is, so that the entry point prints the message of `loadConfig` and
 * stops with the exit code 1 (GTW-1, GTW-2, GTW-3). Then it imports the data
 * key, opens the record store and every store over it, creates the client of
 * the keys of the token issuer and reads those keys, registers every route
 * module of `src` and listens on the port of the configuration.
 *
 * The readiness follows GTW-9, GTW-10 and GTW-11: `/readyz` answers 503
 * while the gateway starts, 200 once it listens and the keys of the issuer
 * could be read, 503 when the keys of the issuer cannot be read, and 503
 * from the moment the stop begins.
 *
 * ## The request that the modules see
 *
 * The server of Bun reports an `http` address for a local server, and the
 * modules demand an `https` address: a session is accepted on an encrypted
 * connection only, the files of the web app answer 400 to a request whose URL
 * is `http`, and a proof of possession is valid for the URL of its request
 * only. The composition therefore builds the request that the router handles
 * with the public origin of the gateway, in `requestOfPublicOrigin`, which
 * is the one place of the composition that does so. No module check is
 * weakened: a gateway without a public origin answers the modules with the
 * address that the runtime reports, and the modules refuse it.
 *
 * The public origin is the setting `PUBLIC_ORIGIN` of the configuration, for
 * a proxy that ends TLS in front of the gateway, or the option `publicOrigin`
 * of `startGateway`, which a test passes for a server on the loopback
 * interface. The gateway reads no forwarded header.
 *
 * ## The checks of the requests
 *
 * The check of the connection token of the routes over HTTP is
 * `bound(revoked(token))`: `createTokenCheck`, wrapped by
 * `createRevokedCheck` and then by `createBoundTokenCheck`. The routes of
 * the registration and of the removal of a device get the revocation-aware
 * check and `createProofCheck` over the same revocation-aware check: they
 * call the check and then the proof check for one request, and a bound check
 * would count the proof of the request as a replay of itself. The route of
 * the key packages of a service gets the bound check for its caller and the
 * plain token check for the credential of a leaf, which is a token as a
 * document and comes with no proof.
 *
 * The routes of the grants and of the topics get one check of the operator
 * credential, which is `verifyOperatorRequest` bound to the configuration,
 * to the clock and to one set of nonces.
 *
 * ## The live session
 *
 * The route `GET /v1/connect` of `sessionRoutes` answers the handshake of a
 * session, and the server completes the upgrade with `upgradeSession`. The
 * socket is attached to the session with `attachSocket`.
 *
 * Every message of a session is read in this order:
 *
 * 1. `readFrame` checks the size of the frame, that it is a text frame and
 *    that it is a JSON object with a known type. A frame that fails a check
 *    closes the session with the code of the check (4413 or 4400).
 * 2. `readSessionFrame` reads the frame of the route of the sessions: it
 *    authenticates the first frame of a session, and for an open session it
 *    checks the revocation of the account, the expiry of the connection
 *    token and the limit of frames of a minute (`checkFrameRate` of
 *    `src/session/limits.ts`) before it reads the frame.
 * 3. An `authenticate` frame of an open session replaces its token. The
 *    first `authenticate` frame opens the session: its heartbeat starts, the
 *    timer of the expiry of its token is set, and its pending events are
 *    delivered.
 * 4. A `heartbeat_ack` frame is the answer of the member to a heartbeat.
 * 5. Every other frame goes to the table of the frames, and the frame of the
 *    answer is sent back to the session. A handler whose outcome is unknown
 *    closes the session with code 1011.
 * 6. After an accepted `publish`, `commit` or `receipt` frame, the pending
 *    events of every member with an open session are delivered.
 *
 * The frames of one session are handled one after the other, in the order in
 * which they arrived.
 *
 * A session that sends no `authenticate` frame in the seconds of
 * `AUTHENTICATE_TIMEOUT_SECONDS` is closed with code 4408 by a timer, and an
 * open session whose connection token expires is closed with code 4401 by a
 * timer, whatever it sends (SES-6, SES-28). Both timers read the clock of
 * the gateway, so a test moves its clock and waits for the next tick.
 *
 * ## The periodic work
 *
 * One timer runs the work that the modules expose and that no request
 * starts: the sweep of the keys of the token issuer, the removal of the
 * pending events whose message expired, the delivery of the pending events
 * of the open sessions, which sends an event again when its receipt is late,
 * the alerts of the late receipts, the removal of the records of the alerts
 * whose message is gone, and the sweep of the idempotency keys. The stop
 * clears the timer and cancels the waits of the retries of the push
 * notifications that are on their way.
 *
 * ## The stop
 *
 * `stop` clears the periodic work, calls `stopGateway` with the server and
 * with the registry that `trackOpenSessions` wrapped, closes the sessions
 * that were still waiting for their first frame, and waits for the server to
 * end. The server accepts no new connection from the moment the stop
 * begins, and its `stop` resolves when the requests that are in flight are
 * finished, without waiting for the WebSocket connections: the promise of
 * the runtime waits for every connection, and `stopGateway` closes the open
 * sessions after the `stop` of the server.
 */

import { join } from "node:path";
import { createBoundTokenCheck } from "./auth/bound.ts";
import { createProofCheck } from "./auth/dpop.ts";
import { createIssuerKeys } from "./auth/issuer.ts";
import { verifyOperatorRequest } from "./auth/operator.ts";
import { createRevokedCheck } from "./auth/revoked.ts";
import { createTokenCheck } from "./auth/tokens.ts";
import { systemClock, type Clock } from "./clock.ts";
import { httpsOrigin, loadConfig, type Config } from "./config.ts";
import { commitHandler } from "./groups/commits.ts";
import { openConfirmationLog, openEventLog } from "./groups/events.ts";
import { createGroup, openGroupStore } from "./groups/groups.ts";
import { keyPackageRoutes, openKeyPackagePool, serviceKeyPackages } from "./groups/keypackages.ts";
import { droppingMessageCopies } from "./groups/messages.ts";
import { problem, readiness } from "./http/answers.ts";
import { createRouter, type Handler, type Router } from "./http/router.ts";
import { logEvent } from "./logger.ts";
import { stopGateway, trackOpenSessions } from "./main.ts";
import { deliverPendingEvents, receiptHandler, type DeliveryLimits } from "./messaging/delivery.ts";
import { grantRoutes, openGrantStore } from "./messaging/grants.ts";
import { openIdempotencyStore } from "./messaging/idempotency.ts";
import {
  publishFrameHandler,
  publishRequestServices,
  publishRoutes,
  type MessageRecord,
  type PublishStores,
} from "./messaging/publish.ts";
import { removeExpiredEvents } from "./messaging/queue.ts";
import { createRateLimiter } from "./messaging/ratelimit.ts";
import { openTopicStore, topicRoutes } from "./messaging/topics.ts";
import { registerDevice, removeDevice } from "./push/devices.ts";
import { systemDnsLookup, type DnsLookup } from "./push/endpoint.ts";
import {
  createAlertPublisher,
  removeStaleAlertRequests,
  requestLateAlerts,
  type AlertLimits,
  type PushSender,
} from "./push/fallback.ts";
import { withRetries } from "./push/results.ts";
import { createWebPushAdapter } from "./push/webpush.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "./result.ts";
import { createFrameTable, readFrame } from "./session/frames.ts";
import { attachSocket, tokenClaimsOf, type Session } from "./session/handshake.ts";
import { answerHeartbeat, startHeartbeat, type Heartbeat } from "./session/heartbeat.ts";
import { sessionLimitsOf } from "./session/limits.ts";
import {
  closeSessionsOfAccount,
  createSessionRegistry,
  readSessionFrame,
  sessionRoutes,
  upgradeSession,
} from "./session/registry.ts";
import { openDeviceStore } from "./store/devices.ts";
import { openRecordStore } from "./store/records.ts";
import { openRevocationStore, revocationRoutes, type RevocationStore } from "./store/revocations.ts";
import { webAppRoutes } from "./webapp/files.ts";
import { webappRegistration } from "./webapp/registration.ts";
import {
  endSignin,
  finishSignin,
  openSigninSessions,
  signinAnswer,
  startSignin,
  type SigninRequest,
} from "./webapp/signin.ts";

/** What a caller of `startGateway` replaces: the parts of the gateway that a test does not run for real. */
export interface GatewayOptions {
  /** The clock of the gateway: the clock of the process when it is absent (GTW-16). */
  clock?: Clock;
  /** The function that reads the keys of the token issuer and sends the push notifications: `fetch` when it is absent. */
  fetch?: typeof fetch;
  /** The directory of the files of the web app: `src/webapp/public` when it is absent. */
  webAppDir?: string;
  /** The origin at which the gateway is reached, which replaces the setting `PUBLIC_ORIGIN`. It must be an `https` origin. */
  publicOrigin?: string;
  /** The resolution of the host of a web push endpoint: `systemDnsLookup` when it is absent. */
  lookup?: DnsLookup;
  /** The milliseconds between two ticks of the periodic work and of the timers of the sessions: 1000 when it is absent. */
  tickMilliseconds?: number;
}

/** The running gateway. */
export interface GatewayHandle {
  /** The port on which the server listens. */
  readonly port: number;
  /** Stops the gateway in order: no new request, the requests that are in flight, then the sessions with code 1012. */
  stop(): Promise<void>;
}

/** The code of a close for a session whose service restarts (GTW-15). */
const CLOSE_RESTART = 1012;
/** The code of a close for a check that cannot tell whether it succeeded. */
const CLOSE_INTERNAL = 1011;
/** The code of a close for a session that sends no `authenticate` frame in time (SES-6). */
const CLOSE_NO_AUTHENTICATE = 4408;
/** The code of a close for a session whose connection token expired (SES-28). */
const CLOSE_TOKEN_EXPIRED = 4401;

/** The bytes above which the runtime closes a session with code 1009 before the gateway reads the frame (SES-34). */
const RUNTIME_FRAME_LIMIT_BYTES = 1024 * 1024;

/** The milliseconds between two ticks of the periodic work and of the timers of the sessions. */
const DEFAULT_TICK_MILLISECONDS = 1000;

/**
 * The seconds after which the stop forces the end of the connections that
 * are still open once every session is closed.
 */
const FORCE_STOP_SECONDS = 5;

/** The seconds of the window of the limit of the publish requests of a sender. */
const PUBLISH_WINDOW_SECONDS = 60;

/** The path of the sign-in of the web app. */
const SIGNIN_PATH = "/auth/login";
/** The path of the callback of the sign-in of the web app. */
const SIGNIN_CALLBACK_PATH = "/auth/callback";
/** The path of the end of the sign-in of the web app. */
const SIGNIN_LOGOUT_PATH = "/auth/logout";

/** The algorithm of the key pair that signs the proof of possession of the sign-in. */
const SIGNIN_KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;

/** What the composition keeps of a session whose socket is attached. */
interface LiveSession {
  /** The heartbeat of the session, once the session is open. */
  heartbeat: Heartbeat | null;
  /** Cancels the timer of the first frame of the session. */
  firstFrame: Deadline | null;
  /** Cancels the timer of the expiry of the connection token of the session. */
  expiry: Deadline | null;
}

/** A timer that calls a function once when the clock of the gateway reaches a time. */
interface Deadline {
  cancel(): void;
}

/**
 * Starts the gateway.
 *
 * The result is a failure whose message names each setting that is missing or
 * not valid when `loadConfig` refuses the environment, or a failure that
 * names the step that could not open a store or listen. A token issuer whose
 * metadata cannot be read is no failure of the start: the gateway listens and
 * `/readyz` answers 503 until the keys can be read (GTW-11).
 */
export async function startGateway(
  env: Record<string, string | undefined>,
  options: GatewayOptions = {},
): Promise<Outcome<GatewayHandle>> {
  const loaded = loadConfig(env);
  if (!loaded.ok) return loaded;
  const config = loaded.value;

  const clock = options.clock ?? systemClock();
  const fetchFn = options.fetch ?? fetch;
  const lookup = options.lookup ?? systemDnsLookup;
  const webAppDir = options.webAppDir ?? join(import.meta.dir, "webapp", "public");
  const tickMilliseconds = options.tickMilliseconds ?? DEFAULT_TICK_MILLISECONDS;
  if (!Number.isSafeInteger(tickMilliseconds) || tickMilliseconds < 1) {
    return failure("invalid", "The interval of the periodic work must be a whole number of milliseconds of at least 1.");
  }

  let origin = config.publicOrigin;
  if (options.publicOrigin !== undefined) {
    const given = httpsOrigin(options.publicOrigin);
    if (given === null) return failure("invalid", "The public origin of the gateway must be an https origin.");
    origin = given;
  }

  // The gateway is not ready while it starts (GTW-10).
  readiness.ready = false;

  const dataKey = await importDataKey(config.dataKey);
  if (!dataKey.ok) return dataKey;

  const opened = await openRecordStore(config.dataDir, dataKey.value);
  if (!opened.ok) return opened;
  const records = opened.value;
  // The store that takes a pending event out of the queue removes the copies of its message with it (GTW-19).
  const dropping = droppingMessageCopies(records);

  const deviceStore = await openDeviceStore(records, dataKey.value);
  if (!deviceStore.ok) return deviceStore;
  const devices = deviceStore.value;

  const revocationStore = await openRevocationStore(records);
  if (!revocationStore.ok) return revocationStore;
  const revocations = revocationStore.value;

  const groups = openGroupStore(records);
  const pool = openKeyPackagePool(records);
  const eventLog = openEventLog(records);
  const confirmations = openConfirmationLog(records);
  const grants = openGrantStore(records);
  const topics = openTopicStore(records, config.messageMaxTtlSeconds);
  const idempotency = openIdempotencyStore(records, config.idempotencyKeyLifetimeSeconds);
  const sessions = openSigninSessions(clock);

  const registry = trackOpenSessions(createSessionRegistry());
  // The route of the revocation accepts a revocation with a valid operator
  // credential and then asks the store to add it: the open sessions of the
  // account end at that moment (SES-31).
  const guarded: RevocationStore = {
    async add(account: string): Promise<Outcome<void>> {
      const added = await revocations.add(account);
      if (added.ok) closeSessionsOfAccount(registry, account);
      return added;
    },
    remove(account: string): Promise<Outcome<void>> {
      return revocations.remove(account);
    },
    isRevoked(account: string): Promise<Outcome<boolean>> {
      return revocations.isRevoked(account);
    },
  };

  const keys = createIssuerKeys(config.oidcIssuer, fetchFn, clock, readiness, config.issuerKeysRefreshIntervalSeconds);
  const refreshed = await keys.refresh();
  // The gateway starts without the keys of the issuer: `/readyz` answers 503 and every session is closed
  // with code 4401 until the periodic work reads the keys (GTW-11, SES-18).
  if (!refreshed.ok) logEvent("error", "issuer_keys_unreadable", { reason: reasonOf(refreshed) });

  const plain = createTokenCheck(config, keys, clock);
  const revoked = createRevokedCheck(plain, guarded);
  const bound = createBoundTokenCheck(revoked, clock);
  const proof = createProofCheck(revoked, clock);
  const nonces = new Set<string>();
  const operator = (request: Request, body: string): Promise<Outcome<string>> =>
    verifyOperatorRequest(request, body, config, clock, nonces);

  // The adapters of the push notifications. The adapter of Web Push exists
  // when the platform is configured and the VAPID key pair is given: a
  // gateway without VAPID settings sends no push notification.
  const adapters = new Map<string, PushSender>();
  const retryWaits = new Set<Deadline>();
  if (config.pushAdapters.includes("webpush") && config.vapidPublicKey !== "" && config.vapidPrivateKey !== "") {
    const sleep = (seconds: number): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          retryWaits.delete(wait);
          resolve();
        }, Math.max(0, seconds * 1000));
        // A wait that the stop cancels never ends: the retries it belongs to are abandoned.
        const wait: Deadline = {
          cancel(): void {
            clearTimeout(timer);
            retryWaits.delete(wait);
          },
        };
        retryWaits.add(wait);
      });
    adapters.set(
      "webpush",
      withRetries(
        createWebPushAdapter(config, fetchFn, clock, lookup),
        sleep,
        { devices, records: dropping },
        config.pushRetryDelaysSeconds,
      ),
    );
  }

  const alertLimits: AlertLimits = {
    resendSeconds: config.eventResendSeconds,
    maxDisplayTextCharacters: config.maxDisplayTextCharacters,
  };
  const readGroup = (id: string) => groups.read(id);
  const publisher = createAlertPublisher(records, registry, devices, adapters, guarded, clock, readGroup, alertLimits);

  const stores: PublishStores = {
    policy: config.publishPolicy,
    devices,
    groups,
    records,
    topics,
    revocations: guarded,
    grants,
    clock,
    idempotency,
    limiter: createRateLimiter(config.publishRequestsPerMinute, PUBLISH_WINDOW_SECONDS, clock),
    maxChars: config.maxApplicationMessageChars,
    limits: {
      maxDisplayTextCharacters: config.maxDisplayTextCharacters,
      maxIdempotencyKeyCharacters: config.maxIdempotencyKeyCharacters,
      idempotencyKeyLifetimeSeconds: config.idempotencyKeyLifetimeSeconds,
      messageDefaultTtlSeconds: config.messageDefaultTtlSeconds,
    },
  };
  const deliveryLimits: DeliveryLimits = {
    maxEventsInFlight: config.maxEventsInFlight,
    resendSeconds: config.eventResendSeconds,
  };

  // The routes. The router that the server calls builds the request that
  // the modules see with the public origin.
  const routes = createRouter(config.httpBodyLimitBytes);
  const router: Router = {
    add(method: string, path: string, handler: Handler): void {
      routes.add(method, path, handler);
    },
    handle(request: Request): Promise<Response> {
      return routes.handle(requestOfPublicOrigin(request, origin));
    },
  };

  registerDevice(router, devices, revoked, proof, config, dropping, lookup, registry);
  removeDevice(router, devices, revoked, proof, registry, dropping);
  serviceKeyPackages(router, pool, bound, plain, config.maxAvailableKeyPackages);
  keyPackageRoutes(router, pool, bound);
  grantRoutes(router, grants, bound, operator);
  topicRoutes(router, topics, bound, operator, config.messageMaxTtlSeconds);
  revocationRoutes(router, guarded, config, clock);
  // The alerts of a publish request over HTTP deliver the pending events of the open sessions first.
  const requestAlerts = async (message: MessageRecord): Promise<void> => {
    await deliverOpen();
    await publisher(message);
  };
  publishRoutes(router, bound, publishRequestServices(stores, requestAlerts), config.publishRequestsPerMinute);
  webAppRoutes(router, webAppDir, config, sessions);
  webappRegistration(router, sessions, devices, config, dropping, lookup, registry);
  sessionRoutes(router, config, devices, guarded, keys, clock, registry);

  // The sign-in of the web app. Its key pair signs the proof of possession of
  // the token request, and the issuer binds the connection token to that key.
  const signinKeys = await crypto.subtle.generateKey(SIGNIN_KEY_ALGORITHM, false, ["sign", "verify"]);
  const pending = new Map<string, SigninRequest>();
  router.add("GET", SIGNIN_PATH, async (): Promise<Response> => {
    const started = startSignin(config, clock, signinKeys, pending);
    if (started.ok) return started.value;
    return problem(503, "Sign-in unavailable", detail(started));
  });
  router.add("GET", SIGNIN_CALLBACK_PATH, async (request: Request): Promise<Response> => {
    const finished = await finishSignin(request, config, clock, signinKeys, fetchFn, pending);
    // The connection token of a session stays in the memory of the process (GTW-20).
    if (finished.ok) sessions.add(finished.value);
    return signinAnswer(finished);
  });
  router.add("POST", SIGNIN_LOGOUT_PATH, async (request: Request): Promise<Response> => {
    const ended = endSignin(sessions, request);
    if (ended.ok) return ended.value;
    return problem(500, "Internal Server Error", "The gateway could not end the sign-in.");
  });

  // The table of the frames that an open session sends.
  const table = createFrameTable();
  table.set("create_group", (session: Session, frame: object) => createGroup(groups, config.publishPolicy, session, frame));
  table.set("commit", commitHandler(groups, pool, eventLog, records));
  table.set("publish", publishFrameHandler(stores, publisher));
  table.set("receipt", receiptHandler(dropping, confirmations, clock));

  const limits = sessionLimitsOf(config);
  const live = new Map<Session, LiveSession>();
  const open = new Set<Session>();
  const chains = new Map<Session, Promise<void>>();
  const deliveries = new Map<Session, Promise<void>>();

  /** Forgets a session: its heartbeat, its timers and its place in the registry. */
  function forget(session: Session): void {
    const record = live.get(session);
    if (record !== undefined) {
      record.heartbeat?.stop();
      record.firstFrame?.cancel();
      record.expiry?.cancel();
      live.delete(session);
    }
    open.delete(session);
    chains.delete(session);
    deliveries.delete(session);
    registry.remove(session);
  }

  /** Closes a session with a code and forgets it. */
  function end(session: Session, code: number): void {
    session.close(code);
    forget(session);
  }

  /** Sends the pending events of the member of a session on that session, one delivery of a session at a time. */
  function deliver(session: Session): Promise<void> {
    const previous = deliveries.get(session) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        if (session.state !== "open") return;
        const outcome = await deliverPendingEvents(
          records,
          confirmations,
          session,
          config.maxEventsInFlight,
          clock.now(),
          deliveryLimits,
        );
        if (!outcome.ok) logEvent("error", "delivery_failed", { reason: reasonOf(outcome) });
      })
      .catch((error: unknown) => {
        logEvent("error", "delivery_failed", { reason: error instanceof Error ? error.message : String(error) });
      });
    deliveries.set(session, next);
    return next;
  }

  /** Sends the pending events of every member with an open session. */
  async function deliverOpen(): Promise<void> {
    await Promise.all([...open].map((session) => deliver(session)));
  }

  /** Sets the timer that closes a session when its connection token expires. */
  function armExpiry(session: Session): void {
    const record = live.get(session);
    if (record === undefined) return;
    record.expiry?.cancel();
    const claims = tokenClaimsOf(session);
    record.expiry =
      claims === null
        ? null
        : at(clock, claims.expiresAt, tickMilliseconds, () => {
            if (session.state === "open") end(session, CLOSE_TOKEN_EXPIRED);
          });
  }

  /** Reads one message of a session. */
  async function handleFrame(session: Session, message: string | Uint8Array): Promise<void> {
    if (session.state === "closed") return;

    const frame = readFrame(session, message, limits);
    if (!frame.ok || typeof message !== "string") {
      // The session is closed with the code of the check that failed.
      forget(session);
      return;
    }

    const read = await readSessionFrame(session, message);
    if (!read.ok) {
      // The session is closed with the code of the check that failed.
      forget(session);
      return;
    }
    if (session.state !== "open") return;

    const type = frame.value.type;
    if (type === "authenticate") {
      const record = live.get(session);
      if (record === undefined) return;
      record.firstFrame?.cancel();
      record.firstFrame = null;
      armExpiry(session);
      if (open.has(session)) return;
      // The session is open: its heartbeat starts and its pending events are delivered.
      open.add(session);
      record.heartbeat = startHeartbeat(session, clock, config);
      await deliver(session);
      return;
    }

    if (type === "heartbeat_ack") {
      answerHeartbeat(session, clock);
      return;
    }

    // The fields of a frame are its own properties: a field with the name `__proto__` changes no prototype.
    const answer = await table.handle(session, { type, ...frame.value.fields });
    if (!answer.ok) {
      end(session, CLOSE_INTERNAL);
      return;
    }
    session.send(answer.value);
    if (acceptedAnswer(answer.value)) await deliverOpen();
  }

  /** Handles the messages of a session one after the other, in the order in which they arrived. */
  function enqueue(session: Session, message: string | Uint8Array): void {
    const previous = chains.get(session) ?? Promise.resolve();
    const next = previous
      .then(() => handleFrame(session, message))
      .catch((error: unknown) => {
        logEvent("error", "session_frame_failed", { reason: error instanceof Error ? error.message : String(error) });
        end(session, CLOSE_INTERNAL);
      });
    chains.set(session, next);
  }

  // The server. `stopped` is the promise of the runtime: it resolves when
  // every connection has ended, the WebSocket connections included.
  let inFlight = 0;
  let drained: (() => void) | null = null;
  let stopped: Promise<void> | null = null;
  let server: Bun.Server<Session>;
  try {
    server = Bun.serve<Session>({
      port: config.port,
      async fetch(request: Request, current: Bun.Server<Session>): Promise<Response | undefined> {
        inFlight += 1;
        try {
          const response = await router.handle(request);
          // The upgrade takes the request that the server received, and the answer of the route names the session.
          return upgradeSession(request, response, current) ? undefined : response;
        } finally {
          inFlight -= 1;
          if (inFlight === 0 && drained !== null) {
            drained();
            drained = null;
          }
        }
      },
      error(): Response {
        return problem(500, "Internal Server Error", "The gateway could not answer the request.");
      },
      websocket: {
        // The runtime closes a frame above 1 MiB with code 1009, before the gateway reads it.
        maxPayloadLength: RUNTIME_FRAME_LIMIT_BYTES,
        // The gateway negotiates no extension of the WebSocket protocol (SES-4).
        perMessageDeflate: false,
        // The session closes itself with code 1013 when its unsent data exceeds its limit: the runtime
        // keeps twice that limit as its own last guard, so that the check of the session acts first.
        backpressureLimit: config.sessionMaxUnsentBytes * 2,
        // Only the heartbeat of the gateway closes a session that is silent.
        idleTimeout: 0,
        open(ws: Bun.ServerWebSocket<Session>): void {
          const session = ws.data;
          attachSocket(session, ws);
          // A session that sends no `authenticate` frame in time is closed with code 4408. The check of
          // `authenticateSession` is the same: it is late one second after the seconds of the setting.
          const firstFrame = at(clock, clock.now() + config.authenticateTimeoutSeconds + 1, tickMilliseconds, () => {
            if (session.state === "waiting") end(session, CLOSE_NO_AUTHENTICATE);
          });
          live.set(session, { heartbeat: null, firstFrame, expiry: null });
        },
        message(ws: Bun.ServerWebSocket<Session>, message: string | Buffer): void {
          enqueue(ws.data, message);
        },
        close(ws: Bun.ServerWebSocket<Session>, code: number): void {
          end(ws.data, code);
        },
      },
    });
  } catch (error) {
    return failure("listen", `The gateway cannot listen on port ${config.port}: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** The periodic work of the gateway, one run at a time. */
  let ticking = false;
  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      await keys.sweep();
      const now = clock.now();
      await report("expired_events", removeExpiredEvents(dropping, now));
      await deliverOpen();
      await report("late_alerts", requestLateAlerts(records, devices, adapters, guarded, clock, readGroup, alertLimits));
      await report("stale_alerts", removeStaleAlertRequests(records, clock));
      await report("idempotency_keys", idempotency.sweep(now));
    } catch (error) {
      logEvent("error", "periodic_work_failed", { reason: error instanceof Error ? error.message : String(error) });
    } finally {
      ticking = false;
    }
  }

  let periodic: ReturnType<typeof setInterval> | null = setInterval(() => {
    void tick();
  }, tickMilliseconds);

  /** Stops the server: no new connection, and the requests that are in flight are finished. */
  async function stopServer(): Promise<void> {
    readiness.ready = false;
    if (stopped !== null) return;
    stopped = server.stop();
    stopped.catch(() => undefined);
    if (inFlight > 0) {
      await new Promise<void>((resolve) => {
        drained = resolve;
      });
    }
  }

  /** Waits for the end of the server once every session is closed. */
  async function settle(): Promise<void> {
    if (stopped === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([
      stopped.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), FORCE_STOP_SECONDS * 1000);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (ended) return;
    // A connection that did not end is closed at once.
    try {
      await server.stop(true);
    } catch {
      // The server is stopped already, or the runtime refuses a second stop.
    }
  }

  let stopping: Promise<void> | null = null;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      if (periodic !== null) {
        clearInterval(periodic);
        periodic = null;
      }
      for (const wait of [...retryWaits]) wait.cancel();
      const outcome = await stopGateway({ stop: stopServer }, registry);
      if (!outcome.ok) logEvent("error", "gateway_stop_failed", { reason: reasonOf(outcome) });
      // A session that waits for its first frame is no open session: it ends with the open sessions.
      for (const session of [...live.keys()]) end(session, CLOSE_RESTART);
      await settle();
    })();
    return stopping;
  }

  // The gateway accepts sessions and requests (GTW-9).
  readiness.ready = true;

  return success({ port: server.port ?? config.port, stop });
}

/**
 * The request that the modules see: the request of the client with the URL
 * of the public origin of the gateway.
 *
 * This is the one place of the composition that changes the URL of a request.
 * The modules refuse a session whose request is not encrypted, answer 400 to
 * a request of the web app whose URL is `http`, and compare the URL of a
 * proof of possession with the URL of its request: without a public origin
 * they see the `http` address that the runtime reports and refuse it.
 */
function requestOfPublicOrigin(request: Request, origin: string): Request {
  if (origin === "") return request;
  const url = new URL(request.url);
  return new Request(`${origin}${url.pathname}${url.search}`, {
    method: request.method,
    headers: request.headers,
    body: request.body,
  });
}

/**
 * A timer that calls `due` once when the clock of the gateway reaches `dueAt`.
 *
 * The timer checks the clock after the seconds that separate it from the
 * deadline, which is exact for the clock of the process, and then once per
 * tick, so that a test moves its clock and waits for the next tick.
 */
function at(clock: Clock, dueAt: number, tickMilliseconds: number, due: () => void): Deadline {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;

  function cancel(): void {
    if (timeout !== null) {
      clearTimeout(timeout);
      timeout = null;
    }
    if (interval !== null) {
      clearInterval(interval);
      interval = null;
    }
  }

  function check(): void {
    if (clock.now() < dueAt) return;
    cancel();
    due();
  }

  timeout = setTimeout(check, Math.max(0, (dueAt - clock.now()) * 1000));
  interval = setInterval(check, tickMilliseconds);
  return { cancel };
}

/** Tells whether the frame of the answer of the table answers an accepted `publish`, `commit` or `receipt` frame. */
function acceptedAnswer(frame: object): boolean {
  const type = (frame as Record<string, unknown>).type;
  if (type === "published" || type === "receipt") return true;
  // A commit whose check failed is answered with the code of the check.
  return type === "commit_result" && !Object.hasOwn(frame, "code");
}

/** Imports the data key of the data directory. */
async function importDataKey(value: string): Promise<Outcome<CryptoKey>> {
  if (value === "") return failure("invalid", "The setting DATA_KEY_FILE is missing: the gateway seals its device tokens with the data key.");
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(Buffer.from(value, "base64url")),
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
    return success(key);
  } catch {
    return failure("invalid", "The setting DATA_KEY_FILE does not hold a key of the data directory.");
  }
}

/** The reason of an outcome that is not a success, for a log line. */
function reasonOf(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.reason : outcome.cause;
}

/** The message of an outcome that is not a success. */
function detail(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** Writes the failure of a step of the periodic work to the log. */
async function report(step: string, work: Promise<Outcome<unknown>>): Promise<void> {
  const outcome = await work;
  if (!outcome.ok) logEvent("error", "periodic_work_failed", { step, reason: reasonOf(outcome) });
}
