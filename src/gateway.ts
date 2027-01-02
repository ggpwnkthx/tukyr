/**
 * The composition of the gateway: one process that reads its configuration,
 * opens its stores, serves its routes and runs its live sessions.
 *
 * `startGateway` is the start of the process. It gives a handle with the port
 * of the server and with `stop`, which stops the gateway through
 * `stopGateway` of `src/main.ts`. The entry point of `src/main.ts` calls it
 * with the environment of the process.
 *
 * The file holds one function per part: `openStores` for the data directory,
 * `createPush` for the push notifications, `createChecks` for the checks of
 * the requests, `createExchange` for the token exchange, `registerRoutes`
 * for the routes, `createSessionFrames` for the table of the frames,
 * `createSessionHost` for the live sessions,
 * `startServer` for the server and `startPeriodicWork` for the work that no
 * request starts.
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
 * could be read, 503 while the keys of the issuer cannot be read, and 503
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
 * The route of the registration of a device gets, beside those checks, the
 * checks of a registration token (`createRegistrationChecks`) when the
 * gateway has a token exchange: a request whose token is no connection token
 * may carry a registration token of the key of the gateway, which is good for
 * the device it names alone. No other route takes a registration token, and a
 * gateway without a token exchange has no registration token.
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
 * 6. The pending events are delivered where they can wait: after a `receipt`
 *    to the session that sent it, and after a `publish` or a `commit` to the
 *    open sessions of the members for which the frame wrote a pending event.
 * 7. A commit that added or removed a member sends the pending changes of its
 *    group, which name the new member, after its events. An accepted
 *    `chat_leave` frame sends the pending changes of the groups as well: the
 *    leaves of the account that left are removals of its chat. An accepted
 *    `commit_invalid` frame sends them too: the leaf of a member of a chat
 *    that reports a commit is a removal of its chat. After the receipt of a
 *    member the gateway forgets the report that the member sent before it
 *    confirmed a welcome of its chat.
 *
 * The frames of one session are handled one after the other, in the order in
 * which they arrived.
 *
 * A session that sends no `authenticate` frame in the seconds of
 * `AUTHENTICATE_TIMEOUT_SECONDS` is closed with code 4408 by a timer, and an
 * open session whose connection token expires is closed with code 4401 by a
 * timer, whatever it sends (SES-6, SES-28). Both timers read the clock of
 * the gateway, so a test moves its clock and waits for the next second.
 *
 * ## The periodic work
 *
 * Every kind of work has its own timer, and a run starts only when the run
 * before it of the same kind ended. A failure is written to the log and
 * stops no other kind:
 *
 * | Kind | Period |
 * | --- | --- |
 * | the delivery of the pending events of the open sessions, which sends an event again when its receipt is late | 5 seconds |
 * | the leaves of the chats whose remembered report is due to be named again | 60 seconds |
 * | the alerts of the late receipts, which wait for the push service | 5 seconds |
 * | the removal of the pending events whose message expired | 60 seconds |
 * | the removal of the records of the alerts whose message is gone | 60 seconds |
 * | the sweep of the idempotency keys | 60 seconds |
 * | the keys of the token issuer: a read that failed is tried again, and a read that succeeded is swept when it is old | 5 seconds |
 *
 * ## The stop
 *
 * `stop` ends the periodic work and takes no new frame of a session. The
 * server accepts no new connection from the moment the stop begins, and its
 * `stop` resolves when the requests that are in flight are finished, without
 * waiting for the WebSocket connections: the promise of the runtime waits for
 * every connection. The stop then waits for the frames that are under way and
 * for their deliveries, calls `stopGateway` with the server and with the
 * registry that `trackOpenSessions` wrapped, which closes the open sessions
 * with code 1012, closes the sessions that were still waiting for their first
 * frame, and waits for the runs of the periodic work that are under way and
 * for the server to end. It waits no longer than `FORCE_STOP_SECONDS` in
 * all, and then closes the connections that are still open: a frame that
 * never ends holds the stop until that deadline and no longer (GTW-85).
 */

import { join } from "node:path";
import { createBoundTokenCheck } from "./auth/bound.ts";
import { createProofCheck, type ProofCheck } from "./auth/dpop.ts";
import { tokenExchangeRoute } from "./auth/exchange.ts";
import { createIssuerKeys, type IssuerKeys } from "./auth/issuer.ts";
import { createGatewayKey, type GatewayKey } from "./auth/minted.ts";
import type { ExchangeIssuerKeys } from "./auth/pair.ts";
import { verifyOperatorRequest } from "./auth/operator.ts";
import { createRegistrationChecks } from "./auth/registration.ts";
import { createRevokedCheck } from "./auth/revoked.ts";
import { createTokenCheck, type TokenCheck } from "./auth/tokens.ts";
import { openChatStore, type ChatStore } from "./chats/chats.ts";
import { chatLeaveHandler, chatRolesHandler } from "./chats/roles.ts";
import { treeRoutes } from "./chats/tree.ts";
import { systemClock, type Clock } from "./clock.ts";
import { httpsOrigin, loadConfig, type Config, type ExchangeIssuer } from "./config.ts";
import { commitHandler } from "./groups/commits.ts";
import { openConfirmationLog, openEventLog, type ConfirmationLog, type EventLog } from "./groups/events.ts";
import { createGroup, openGroupStore, type GroupStore } from "./groups/groups.ts";
import { applyCommitJournals } from "./groups/journal.ts";
import { keyPackageRoutes, openKeyPackagePool, serviceKeyPackages, type KeyPackagePool } from "./groups/keypackages.ts";
import { droppingMessageCopies } from "./groups/messages.ts";
import { commitInvalidHandler, createGroupSync, syncingDevices, syncingRouter, type GroupSync } from "./groups/sync.ts";
import { problem, readiness, type Readiness } from "./http/answers.ts";
import { createRouter, type Handler, type Router } from "./http/router.ts";
import { inviteRoutes, openInviteStore, type InviteStore } from "./invites/invites.ts";
import { redemptionRoutes } from "./invites/redemptions.ts";
import { logEvent } from "./logger.ts";
import { stopGateway, trackOpenSessions } from "./main.ts";
import { blockRoutes, openBlockStore, type BlockStore } from "./messaging/blocks.ts";
import { deliverPendingEvents, receiptHandler, type DeliveryLimits } from "./messaging/delivery.ts";
import { grantRoutes, openGrantStore, type GrantStore } from "./messaging/grants.ts";
import { openIdempotencyStore, type IdempotencyStore } from "./messaging/idempotency.ts";
import {
  publishFrameHandler,
  publishRequestServices,
  publishRoutes,
  type MessageRecord,
  type PublishStores,
} from "./messaging/publish.ts";
import { removeExpiredEvents } from "./messaging/queue.ts";
import { createRateLimiter } from "./messaging/ratelimit.ts";
import { openTopicStore, topicRoutes, type TopicStore } from "./messaging/topics.ts";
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
import { createFrameTable, readFrame, type FrameTable } from "./session/frames.ts";
import { attachSocket, tokenClaimsOf, type Session } from "./session/handshake.ts";
import { answerHeartbeat, startHeartbeat, type Heartbeat } from "./session/heartbeat.ts";
import { sessionLimitsOf } from "./session/limits.ts";
import {
  closeSessionsOfAccount,
  createSessionRegistry,
  readSessionFrame,
  sessionRoutes,
  upgradeSession,
  type SessionRegistry,
} from "./session/registry.ts";
import { openDeviceStore, type DeviceStore } from "./store/devices.ts";
import { openRecordStore, type RecordStore } from "./store/records.ts";
import { openRevocationStore, revocationRoutes, type RevocationStore } from "./store/revocations.ts";
import { webAppRoutes } from "./webapp/files.ts";
import { webappRegistration } from "./webapp/registration.ts";
import {
  endSignin,
  finishSignin,
  openSigninSessions,
  signinAnswer,
  signinThumbprint,
  startSignin,
  type SigninRequest,
  type SigninSessions,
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
  /**
   * The milliseconds that stand for one second in the timers of the gateway:
   * the timers of the sessions read the clock once a second, and the
   * periodic work runs every 5 or 60 seconds. It is 1000 when it is absent,
   * and a test shortens it. The clock still gives seconds.
   */
  secondMilliseconds?: number;
  /**
   * A function that each frame of a session passes before the gateway handles it, with the type of the frame. A test holds a frame
   * with it, so that the stop of the gateway begins while the frame is under way (GTW-85). The frame is handled when the function answers.
   */
  frameGate?: (type: string) => Promise<void>;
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

/** The milliseconds that stand for one second in the timers of the gateway. */
const SECOND_MILLISECONDS = 1000;

/** The largest delay of a timer of the runtime, in milliseconds: `setTimeout` fires at once above it. */
const MAX_TIMER_MILLISECONDS = 2_147_483_000;

/** The seconds between two deliveries of the pending events of the open sessions. */
const DELIVERY_SECONDS = 5;
/** The seconds between two runs of the alerts of the late receipts. */
const LATE_ALERTS_SECONDS = 5;
/** The seconds between two runs of the removal of the expired events, of the stale alert records and of the old idempotency keys. */
const MAINTENANCE_SECONDS = 60;
/** The seconds between two runs of the sweep of the keys of the token issuer. */
const ISSUER_SWEEP_SECONDS = 5;

/** The seconds after which the stop closes the connections that are still open. */
const FORCE_STOP_SECONDS = 5;

/** The seconds of the window of the limit of the publish requests of a sender. */
const PUBLISH_WINDOW_SECONDS = 60;

/** The kind of the record of a pending event in the record store. */
const PENDING_EVENT_KIND = "pending-event";

/** The path of the sign-in of the web app. */
const SIGNIN_PATH = "/auth/login";
/** The path of the callback of the sign-in of the web app. */
const SIGNIN_CALLBACK_PATH = "/auth/callback";
/** The path of the end of the sign-in of the web app. */
const SIGNIN_LOGOUT_PATH = "/auth/logout";

/** The algorithm of the key pair that signs the proof of possession of the sign-in. */
const SIGNIN_KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;

/** The stores of the gateway, opened over the data directory. */
interface Stores {
  /** The record store. It notes the members for which a pending event is written. */
  records: RecordStore;
  /** The record store that removes the copies of a message when its last pending event leaves the queue (GTW-19). */
  dropping: RecordStore;
  devices: DeviceStore;
  revocations: RevocationStore;
  groups: GroupStore;
  chats: ChatStore;
  pool: KeyPackagePool;
  eventLog: EventLog;
  confirmations: ConfirmationLog;
  grants: GrantStore;
  /** The blocks of the accounts, which stop the push notifications for the events of a blocked sender. */
  blocks: BlockStore;
  invites: InviteStore;
  topics: TopicStore;
  idempotency: IdempotencyStore;
  /** The members for which a pending event was written since the last delivery, as `account/member`. */
  touched: { members: Set<string> };
}

/** The checks of the requests over HTTP. */
interface Checks {
  /** The check of the connection token alone. */
  plain: TokenCheck;
  /** The check of the connection token that refuses a revoked account. */
  revoked: TokenCheck;
  /** The check of the connection token that demands a proof of possession and refuses a revoked account. */
  bound: TokenCheck;
  /** The check of the proof of possession of a request. */
  proof: ProofCheck;
  /** The check of the operator credential, bound to the configuration, the clock and one set of nonces. */
  operator: (request: Request, body: string) => Promise<Outcome<string>>;
}

/** The parts of the token exchange. */
interface Exchange {
  /** The key that signs the connection tokens of the exchange, or `null` when the configuration lists no issuer. */
  key: GatewayKey | null;
  /** The listed issuers with the keys of their metadata. */
  issuers: ExchangeIssuerKeys[];
  /** The periodic work of the keys of the listed issuers that are not the token issuer. */
  jobs: PeriodicJob[];
}

/** The push notifications of the gateway. */
interface Push {
  /** The adapter of every platform that has one. */
  adapters: Map<string, PushSender>;
  /** Ends the waits of the retries of the push notifications that are on their way. */
  cancelWaits(): void;
}

/** What the routes need. */
interface RouteParts {
  config: Config;
  clock: Clock;
  fetchFn: typeof fetch;
  lookup: DnsLookup;
  webAppDir: string;
  stores: Stores;
  checks: Checks;
  keys: IssuerKeys;
  registry: SessionRegistry;
  /** The store of the revocations that ends the open sessions of a revoked account. */
  revocations: RevocationStore;
  signin: SigninSessions;
  signinKeys: CryptoKeyPair;
  publishStores: PublishStores;
  publisher: (message: MessageRecord) => Promise<void>;
  /** Delivers the pending events that the last accepted publish wrote. */
  deliverTouched(): Promise<void>;
  /** The listed issuers of the token exchange with their keys, or an empty list when the gateway has no exchange. */
  exchangeIssuers: ExchangeIssuerKeys[];
  /** The key that signs the connection tokens of the token exchange, or `null` when the gateway has no exchange. */
  exchangeKey: GatewayKey | null;
}

/** What the live sessions need. */
interface SessionParts {
  config: Config;
  clock: Clock;
  secondMilliseconds: number;
  registry: SessionRegistry;
  table: FrameTable;
  stores: Stores;
  deliveryLimits: DeliveryLimits;
  sync: GroupSync;
  frameGate: ((type: string) => Promise<void>) | undefined;
}

/** The live sessions of the gateway: what the server does with a socket. */
interface SessionHost {
  open(ws: Bun.ServerWebSocket<Session>): void;
  message(ws: Bun.ServerWebSocket<Session>, message: string | Buffer): void;
  close(ws: Bun.ServerWebSocket<Session>, code: number): void;
  /** Sends the pending events of every open session, which sends an event again when its receipt is late. */
  deliverOpen(): Promise<void>;
  /** Sends the pending events of the open sessions whose member got a pending event since the last call. */
  deliverTouched(): Promise<void>;
  /** Takes no new frame of a session from now on. */
  hold(): void;
  /** Waits for the frames that are under way and for their deliveries until the deadline. */
  settle(deadline: number): Promise<void>;
  /** Closes every session whose socket is attached. */
  closeRemaining(code: number): void;
}

/** The server of the gateway. */
interface ServerHandle {
  /** The port on which the server listens. */
  readonly port: number;
  /** Stops the server: no new connection, and the requests that are in flight are finished. */
  stop(): Promise<void>;
  /** Waits for the end of the server until the deadline, and closes the connections that are still open after it. */
  settle(deadline: number): Promise<void>;
}

/** One kind of the periodic work. */
interface PeriodicJob {
  /** The name of the kind in a line of the log. */
  name: string;
  /** The seconds between two runs. */
  seconds: number;
  run(): Promise<Outcome<unknown> | void>;
}

/** The periodic work of the gateway. */
interface PeriodicWork {
  /** Starts no new run. */
  stop(): void;
  /** Waits for the runs that are under way until the deadline. */
  settle(deadline: number): Promise<void>;
}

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
 * not valid when `loadConfig` refuses the environment or when the
 * configuration asks for Web Push without its settings, or a failure that
 * names the step that could not open a store, finish a commit or listen. A
 * token issuer whose metadata cannot be read is no failure of the start: the
 * gateway listens, `/readyz` answers 503, and the periodic work reads the keys
 * again until it can (GTW-11).
 *
 * Every commit that a stop of the process left unfinished is finished as soon
 * as the stores are open, before the first route, session, delivery or
 * periodic work: no part of the gateway sees a group whose commit is not
 * complete (GRP-36).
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
  const secondMilliseconds = options.secondMilliseconds ?? SECOND_MILLISECONDS;
  if (!Number.isSafeInteger(secondMilliseconds) || secondMilliseconds < 1) {
    return failure("invalid", "The length of a second of the timers must be a whole number of milliseconds of at least 1.");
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
  const opened = await openStores(config, dataKey.value, clock);
  if (!opened.ok) return opened;
  const stores = opened.value;

  // The journals of the commits that a stop left, before anything reads or writes a group.
  const finished = await applyCommitJournals({ records: stores.records, groups: stores.groups, pool: stores.pool, chats: stores.chats });
  if (!finished.ok) return finished;

  const registry = trackOpenSessions(createSessionRegistry());
  const revocations = guardedRevocations(stores.revocations, registry);
  const sync = createGroupSync({
    groups: stores.groups,
    records: stores.records,
    devices: stores.devices,
    pool: stores.pool,
    registry,
    chats: stores.chats,
    clock,
  });

  const push = createPush(config, env, fetchFn, clock, lookup, stores, sync);
  if (!push.ok) return push;
  const adapters = push.value.adapters;
  const cancelWaits = push.value.cancelWaits;

  const keys = createIssuerKeys(config.oidcIssuer, fetchFn, clock, readiness, config.issuerKeysRefreshIntervalSeconds);
  const refreshed = await keys.refresh();
  if (!refreshed.ok) logEvent("error", "issuer_keys_unreadable", { reason: reasonOf(refreshed) });

  const exchange = await createExchange(config, origin, fetchFn, clock, keys);
  if (!exchange.ok) return exchange;
  const { key: own, issuers: exchangeIssuers, jobs: exchangeJobs } = exchange.value;
  // The checks and the sessions take the tokens of the issuer and the tokens of the exchange.
  const tokenKeys: IssuerKeys = own === null ? keys : { ...keys, own };

  const checks = createChecks(config, tokenKeys, clock, revocations);
  const signin = openSigninSessions(clock);
  const alertLimits: AlertLimits = {
    resendSeconds: config.eventResendSeconds,
    maxDisplayTextCharacters: config.maxDisplayTextCharacters,
  };
  const readGroup = (id: string) => stores.groups.read(id);
  const publisher = createAlertPublisher(
    stores.records,
    registry,
    stores.devices,
    adapters,
    revocations,
    clock,
    readGroup,
    alertLimits,
    stores.blocks,
  );
  const publishStores: PublishStores = {
    policy: config.publishPolicy,
    devices: stores.devices,
    groups: stores.groups,
    records: stores.records,
    topics: stores.topics,
    revocations,
    grants: stores.grants,
    clock,
    idempotency: stores.idempotency,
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

  const table = createSessionFrames(config, clock, stores, publishStores, publisher, sync);
  const sessions = createSessionHost({
    config,
    clock,
    secondMilliseconds,
    registry,
    table,
    stores,
    deliveryLimits,
    sync,
    frameGate: options.frameGate,
  });

  // The routes. The router that the server calls builds the request that
  // the modules see with the public origin.
  const routes = createRouter(config.httpBodyLimitBytes);
  const router: Router = {
    add(method: string, path: string, handler: Handler, bodyLimitBytes?: number): void {
      routes.add(method, path, handler, bodyLimitBytes);
    },
    handle(request: Request): Promise<Response> {
      return routes.handle(requestOfPublicOrigin(request, origin));
    },
  };
  const signinKeys = await crypto.subtle.generateKey(SIGNIN_KEY_ALGORITHM, false, ["sign", "verify"]);
  registerRoutes(syncingRouter(router, sync), {
    config,
    clock,
    fetchFn,
    lookup,
    webAppDir,
    stores,
    checks,
    keys: tokenKeys,
    registry,
    revocations,
    signin,
    signinKeys,
    publishStores,
    publisher,
    deliverTouched: sessions.deliverTouched,
    exchangeIssuers,
    exchangeKey: own,
  });

  const started = startServer(config, router, sessions);
  if (!started.ok) return started;
  const server = started.value;

  const periodic = startPeriodicWork(secondMilliseconds, [
    {
      name: "delivery",
      seconds: DELIVERY_SECONDS,
      async run(): Promise<void> {
        await sessions.deliverOpen();
      },
    },
    {
      name: "late_alerts",
      seconds: LATE_ALERTS_SECONDS,
      run: () =>
        requestLateAlerts(stores.records, stores.devices, adapters, revocations, clock, readGroup, alertLimits, stores.blocks),
    },
    {
      name: "leaves_to_replace",
      seconds: MAINTENANCE_SECONDS,
      async run(): Promise<void> {
        await sync.sendDue();
      },
    },
    {
      name: "expired_events",
      seconds: MAINTENANCE_SECONDS,
      run: () => removeExpiredEvents(stores.dropping, clock.now()),
    },
    {
      name: "stale_alerts",
      seconds: MAINTENANCE_SECONDS,
      run: () => removeStaleAlertRequests(stores.records, clock),
    },
    {
      name: "idempotency_keys",
      seconds: MAINTENANCE_SECONDS,
      run: () => stores.idempotency.sweep(clock.now()),
    },
    ...issuerJob(config, keys, refreshed.ok),
    ...exchangeJobs,
  ]);

  let stopping: Promise<void> | null = null;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      const deadline = Date.now() + FORCE_STOP_SECONDS * 1000;
      periodic.stop();
      cancelWaits();
      // The server takes no new connection and no new request, and the sessions take no new frame. The frames that are under way are
      // finished with their deliveries before the sessions are closed (GTW-85).
      sessions.hold();
      try {
        await server.stop();
      } catch {
        logEvent("error", "gateway_stop_failed", { reason: "The server of the gateway cannot be stopped." });
      }
      await sessions.settle(deadline);
      const outcome = await stopGateway(server, registry);
      if (!outcome.ok) logEvent("error", "gateway_stop_failed", { reason: reasonOf(outcome) });
      sessions.closeRemaining(CLOSE_RESTART);
      await periodic.settle(deadline);
      await server.settle(deadline);
    })();
    return stopping;
  }

  // The gateway accepts sessions and requests (GTW-9). The path `/readyz`
  // answers 200 only when the keys of the token issuer could be read as well.
  readiness.ready = true;

  return success({ port: server.port, stop });
}

/**
 * Opens every store of the gateway over the data directory.
 *
 * The record store that the stores share notes the member of every pending
 * event that is written through it, so that a delivery after a publish or a
 * commit knows which members can have something new. The store that removes
 * the copies of a message is the one that every caller gets which takes a
 * pending event out of the queue: the handler of a `receipt` frame, the
 * removal of the expired events, the removal of a device, a take-over and the
 * removal of a device whose provider does not know it any more (GTW-19).
 */
async function openStores(config: Config, dataKey: CryptoKey, clock: Clock): Promise<Outcome<Stores>> {
  const opened = await openRecordStore(config.dataDir, dataKey);
  if (!opened.ok) return opened;
  const touched = { members: new Set<string>() };
  const records = notingPendingEvents(opened.value, touched);
  const dropping = droppingMessageCopies(records);

  const deviceStore = await openDeviceStore(records, dataKey);
  if (!deviceStore.ok) return deviceStore;
  const revocationStore = await openRevocationStore(records);
  if (!revocationStore.ok) return revocationStore;

  return success({
    records,
    dropping,
    devices: deviceStore.value,
    revocations: revocationStore.value,
    groups: openGroupStore(records),
    chats: openChatStore(records),
    pool: openKeyPackagePool(records),
    eventLog: openEventLog(records),
    confirmations: openConfirmationLog(records),
    grants: openGrantStore(records),
    blocks: openBlockStore(records),
    invites: openInviteStore(records, clock),
    topics: openTopicStore(records, config.messageMaxTtlSeconds),
    idempotency: openIdempotencyStore(records, config.idempotencyKeyLifetimeSeconds),
    touched,
  });
}

/**
 * A record store that notes the member of every pending event that is
 * written through it.
 *
 * The identifier of a pending event is the account, the name of the member,
 * the group and the number of the event. The store does what the given store
 * does, and it adds `account/member` to `touched.members` after a pending
 * event was written.
 */
function notingPendingEvents(records: RecordStore, touched: { members: Set<string> }): RecordStore {
  return {
    read(kind: string, id: string): Promise<Outcome<string>> {
      return records.read(kind, id);
    },

    list(kind: string): Promise<Outcome<string[]>> {
      return records.list(kind);
    },

    remove(kind: string, id: string): Promise<Outcome<void>> {
      return records.remove(kind, id);
    },

    async write(kind: string, id: string, value: string): Promise<Outcome<void>> {
      const written = await records.write(kind, id, value);
      if (written.ok && kind === PENDING_EVENT_KIND) {
        const parts = id.split("/");
        const account = parts[0];
        const member = parts[1];
        if (parts.length === 4 && account !== undefined && member !== undefined) touched.members.add(`${account}/${member}`);
      }
      return written;
    },
  };
}

/**
 * The store of the revocations that ends the open sessions of an account
 * when a revocation is added.
 *
 * The route of the revocation checks the operator credential and then asks
 * the store to add the revocation: the open sessions of the account end at
 * that moment (SES-31).
 */
function guardedRevocations(store: RevocationStore, registry: SessionRegistry): RevocationStore {
  return {
    async add(account: string): Promise<Outcome<void>> {
      const added = await store.add(account);
      if (added.ok) closeSessionsOfAccount(registry, account);
      return added;
    },
    remove(account: string): Promise<Outcome<void>> {
      return store.remove(account);
    },
    isRevoked(account: string): Promise<Outcome<boolean>> {
      return store.isRevoked(account);
    },
  };
}

/**
 * Creates the adapters of the push notifications.
 *
 * The adapter of Web Push is the adapter of the platform wrapped by
 * `withRetries`, and it is the only adapter of the first slice. Its waits
 * between two attempts end when the gateway stops, so that a push
 * notification that is on its way holds no run of the periodic work.
 *
 * The retries remove a device whose provider does not know its token any
 * more, and they do it through a store that sends the pending changes of the
 * groups after a removal, so that the members of its groups learn that the
 * device is gone.
 *
 * A configuration whose adapter list names `webpush` needs the VAPID
 * settings. When the operator set `PUSH_ADAPTERS` and the settings are
 * absent, the start fails and names the settings that are missing. When the
 * list is only the default of the configuration, the gateway starts without
 * an adapter and writes one line to the log: push is off.
 */
function createPush(
  config: Config,
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch,
  clock: Clock,
  lookup: DnsLookup,
  stores: Stores,
  sync: GroupSync,
): Outcome<Push> {
  const adapters = new Map<string, PushSender>();
  const waits = new Set<Deadline>();
  const cancelWaits = (): void => {
    for (const wait of [...waits]) wait.cancel();
  };
  if (!config.pushAdapters.includes("webpush")) return success({ adapters, cancelWaits });

  const missing = (
    [
      ["VAPID_SUBJECT", config.vapidSubject],
      ["VAPID_PUBLIC_KEY", config.vapidPublicKey],
      ["VAPID_PRIVATE_KEY_FILE", config.vapidPrivateKeyFile],
    ] as const
  )
    .filter(([, value]) => value === "")
    .map(([name]) => name);
  if (missing.length > 0) {
    const named = env.PUSH_ADAPTERS !== undefined && env.PUSH_ADAPTERS.trim() !== "";
    if (named) return failure("invalid", `Missing or invalid settings: ${missing.join(", ")}.`);
    logEvent("warn", "push_disabled", { platform: "webpush", reason: "The VAPID settings are absent." });
    return success({ adapters, cancelWaits });
  }

  const sleep = (seconds: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waits.delete(wait);
        resolve();
      }, Math.max(0, seconds * 1000));
      const wait: Deadline = {
        cancel(): void {
          clearTimeout(timer);
          waits.delete(wait);
          // The retries of the push notification end with the gateway.
          reject(new Error("The gateway stops."));
        },
      };
      waits.add(wait);
    });
  adapters.set(
    "webpush",
    withRetries(
      createWebPushAdapter(config, fetchFn, clock, lookup),
      sleep,
      { devices: syncingDevices(stores.devices, sync), records: stores.dropping },
      config.pushRetryDelaysSeconds,
    ),
  );
  return success({ adapters, cancelWaits });
}

/** Creates the checks of the requests over HTTP. */
function createChecks(config: Config, keys: IssuerKeys, clock: Clock, revocations: RevocationStore): Checks {
  const plain = createTokenCheck(config, keys, clock);
  const revoked = createRevokedCheck(plain, revocations);
  const nonces = new Set<string>();
  return {
    plain,
    revoked,
    bound: createBoundTokenCheck(revoked, clock),
    proof: createProofCheck(revoked, clock),
    operator: (request: Request, body: string): Promise<Outcome<string>> =>
      verifyOperatorRequest(request, body, config, clock, nonces),
  };
}

/**
 * Creates the parts of the token exchange, or nothing when the configuration
 * lists no issuer.
 *
 * A gateway without `TOKEN_EXCHANGE_ISSUERS` has no exchange: it creates no
 * key, it reads no key of another issuer and it has no route `/v1/token`. A
 * gateway with that setting needs a public origin, which is the issuer of
 * every minted token and must not be a listed issuer: the start fails and
 * names `PUBLIC_ORIGIN`, as it does for the VAPID settings.
 *
 * The listed issuer that is the token issuer of the gateway uses the keys of
 * that issuer. Every other listed issuer gets its own client of keys with its
 * own readiness, so that the path `/readyz` still depends on the token issuer
 * alone. Its keys are read at the start, which is no failure of the start, and
 * its periodic job is the job of the token issuer.
 *
 * The keys of the other listed issuers are read at the same time, so that an
 * issuer that does not answer holds the start for the time of its own request
 * alone and not for the requests of the issuers before it. The results are
 * taken in the order of the list: the issuers, the jobs and the log lines of
 * failed reads keep that order.
 */
async function createExchange(
  config: Config,
  origin: string,
  fetchFn: typeof fetch,
  clock: Clock,
  keys: IssuerKeys,
): Promise<Outcome<Exchange>> {
  if (config.tokenExchangeIssuers.length === 0) return success({ key: null, issuers: [], jobs: [] });
  if (origin === "") return failure("invalid", "Missing or invalid settings: PUBLIC_ORIGIN.");
  if (config.tokenExchangeIssuers.some((entry) => entry.issuer === origin)) {
    return failure("invalid", "Missing or invalid settings: PUBLIC_ORIGIN. The public origin of the gateway must not be an issuer of the token exchange.");
  }

  const key = await createGatewayKey(origin);
  // Every read is started before the first of them is awaited, and no read
  // rejects: a failed read is a result like a successful one.
  const reads = await Promise.all(
    config.tokenExchangeIssuers.map(
      async (entry): Promise<{ entry: ExchangeIssuer; keys: IssuerKeys; read: Outcome<void>; jobs: PeriodicJob[] }> => {
        // The token issuer of the gateway keeps the keys and the periodic job that it has.
        if (entry.issuer === config.oidcIssuer) return { entry, keys, read: success(undefined), jobs: [] };
        const ownReadiness: Readiness = { alive: true, ready: false, issuerReadable: false };
        const other = createIssuerKeys(entry.issuer, fetchFn, clock, ownReadiness, config.issuerKeysRefreshIntervalSeconds);
        const read = await other.refresh();
        return { entry, keys: other, read, jobs: issuerJob(config, other, read.ok) };
      },
    ),
  );
  const issuers: ExchangeIssuerKeys[] = [];
  const jobs: PeriodicJob[] = [];
  for (const { entry, keys: listed, read, jobs: listedJobs } of reads) {
    // A failed read is no failure of the start.
    if (!read.ok) logEvent("error", "issuer_keys_unreadable", { reason: reasonOf(read) });
    issuers.push({ entry, keys: listed });
    jobs.push(...listedJobs);
  }
  return success({ key, issuers, jobs });
}

/**
 * Registers every route of the gateway.
 *
 * Every module that adds routes to a router is registered here with the
 * stores, the checks and the limits of the configuration. The routes of the
 * sign-in of the web app are added here as well: `startSignin`,
 * `finishSignin`, `signinAnswer` and `endSignin` are the steps of the three
 * paths.
 */
function registerRoutes(router: Router, parts: RouteParts): void {
  const { config, clock, fetchFn, lookup, webAppDir, stores, checks, keys, registry, revocations, signin, signinKeys, publishStores, publisher } = parts;

  // A registration token exists only with the token exchange, whose key signs it.
  const registrationChecks =
    parts.exchangeKey === null ? undefined : createRegistrationChecks(keys, config, clock, revocations);
  registerDevice(router, stores.devices, checks.revoked, checks.proof, config, stores.dropping, lookup, registry, registrationChecks);
  removeDevice(router, stores.devices, checks.revoked, checks.proof, registry, stores.dropping);
  serviceKeyPackages(router, stores.pool, checks.bound, checks.plain, config.maxAvailableKeyPackages);
  keyPackageRoutes(router, stores.pool, checks.bound);
  grantRoutes(router, stores.grants, checks.bound, checks.operator);
  blockRoutes(router, stores.blocks, checks.bound, checks.operator);
  inviteRoutes(router, stores.invites, checks.bound, clock);
  redemptionRoutes(router, stores.invites, stores.grants, checks.bound, clock);
  topicRoutes(router, stores.topics, checks.bound, checks.operator, config.messageMaxTtlSeconds);
  revocationRoutes(router, revocations, config, clock);
  // The ratchet trees of the chats are read with a proof of possession, like every request that carries a connection token.
  treeRoutes(router, stores.chats, stores.groups, stores.records, checks.bound);
  // The alerts of a publish request over HTTP deliver the pending events that it wrote, and then request the push notifications.
  const requestAlerts = async (message: MessageRecord): Promise<void> => {
    await parts.deliverTouched();
    await publisher(message);
  };
  publishRoutes(router, checks.bound, publishRequestServices(publishStores, requestAlerts), config.publishRequestsPerMinute);
  webAppRoutes(router, webAppDir, config, signin);
  webappRegistration(router, signin, stores.devices, config, stores.dropping, lookup, registry);
  sessionRoutes(router, config, stores.devices, revocations, keys, clock, registry);
  // The token exchange exists only when the configuration lists an issuer.
  if (parts.exchangeKey !== null) {
    tokenExchangeRoute(router, {
      config,
      clock,
      issuers: parts.exchangeIssuers,
      own: parts.exchangeKey,
      devices: stores.devices,
      revocations,
    });
  }

  // The sign-in of the web app. Its key pair signs the proof of possession of
  // the token request. The issuer binds the connection token to that key, and
  // the token pair of a bound sign-in as well: the redirect of such a sign-in
  // names the thumbprint of the key, which `signinThumbprint` computes.
  const pending = new Map<string, SigninRequest>();
  router.add("GET", SIGNIN_PATH, async (request: Request): Promise<Response> => {
    const started = startSignin(request, config, clock, signinKeys, pending, await signinThumbprint(config, signinKeys));
    if (started.ok) return started.value;
    return problem(503, "Sign-in unavailable", detail(started));
  });
  router.add("GET", SIGNIN_CALLBACK_PATH, async (request: Request): Promise<Response> => {
    const finished = await finishSignin(request, config, clock, signinKeys, fetchFn, pending);
    // The connection token of a session stays in the memory of the process (GTW-20).
    if (finished.ok) signin.add(finished.value);
    return signinAnswer(finished);
  });
  router.add("POST", SIGNIN_LOGOUT_PATH, async (request: Request): Promise<Response> => {
    const ended = endSignin(signin, request);
    if (ended.ok) return ended.value;
    return problem(500, "Internal Server Error", "The gateway could not end the sign-in.");
  });
}

/**
 * Creates the table of the frames that an open session sends.
 *
 * The handler of a `publish` frame is `publishFrameHandler` of
 * `src/messaging/publish.ts`, and never `publishHandler` of
 * `src/groups/messages.ts` beside it. The handler of a `commit` frame gets
 * the record store, so that the pending events of the commit and of its
 * welcomes are written. The handler of a `commit_invalid` frame marks the
 * group of the frame as broken, if the member of the session is a member of
 * the group, and keeps a chat whose member reports a commit: the leaf of the
 * member becomes a leaf to replace. `sync` sends the pending changes of the
 * groups after an accepted report, which
 * `syncingRouter` wires to the routes that change the devices and the key
 * packages.
 */
function createSessionFrames(
  config: Config,
  clock: Clock,
  stores: Stores,
  publishStores: PublishStores,
  publisher: (message: MessageRecord) => Promise<void>,
  sync: GroupSync,
): FrameTable {
  const table = createFrameTable();
  table.set("create_group", (session: Session, frame: object) => createGroup(stores.groups, config.publishPolicy, session, frame, stores.chats));
  table.set("commit", commitHandler(stores.groups, stores.pool, stores.eventLog, stores.records, {
    chats: stores.chats,
    grants: stores.grants,
    devices: stores.devices,
  }));
  table.set("commit_invalid", commitInvalidHandler(stores.groups, { chats: stores.chats, clock }));
  table.set("chat_roles", chatRolesHandler(stores.chats));
  table.set("chat_leave", chatLeaveHandler(stores.chats, stores.groups, stores.records, config.maxApplicationMessageChars));
  table.set("publish", publishFrameHandler(publishStores, publisher));
  table.set("receipt", receiptHandler(stores.dropping, stores.confirmations, clock));
  return table;
}

/**
 * Creates the host of the live sessions: what the server does with the
 * socket of a session.
 *
 * The header comment of this file describes the order in which a message is
 * read and the timers of a session.
 */
function createSessionHost(parts: SessionParts): SessionHost {
  const { config, clock, secondMilliseconds, registry, table, stores, deliveryLimits, sync, frameGate } = parts;
  const limits = sessionLimitsOf(config);
  const live = new Map<Session, LiveSession>();
  const openSessions = new Set<Session>();
  const chains = new Map<Session, Promise<void>>();
  const deliveries = new Map<Session, Promise<void>>();
  /** The frames that are under way and the deliveries that are under way, whatever became of their sessions. */
  const underWay = new Set<Promise<void>>();
  /** Whether the stop of the gateway began: no new frame is taken. */
  let holding = false;

  /** Follows a run of a session, so that the stop of the gateway can wait for it. */
  function track(run: Promise<void>): Promise<void> {
    underWay.add(run);
    const done = (): void => {
      underWay.delete(run);
    };
    void run.then(done, done);
    return run;
  }

  /** Forgets a session: its heartbeat, its timers and its place in the registry. */
  function forget(session: Session): void {
    const record = live.get(session);
    if (record !== undefined) {
      record.heartbeat?.stop();
      record.firstFrame?.cancel();
      record.expiry?.cancel();
      live.delete(session);
    }
    openSessions.delete(session);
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
    const next = track(
      previous
        .then(async () => {
          if (session.state !== "open") return;
          // The time of the call is given, so that an event is sent again only when its receipt is late.
          const outcome = await deliverPendingEvents(
            stores.records,
            stores.confirmations,
            session,
            config.maxEventsInFlight,
            clock.now(),
            deliveryLimits,
          );
          if (!outcome.ok) logEvent("error", "delivery_failed", { reason: reasonOf(outcome) });
        })
        .catch((error: unknown) => {
          logEvent("error", "delivery_failed", { reason: error instanceof Error ? error.message : String(error) });
        }),
    );
    deliveries.set(session, next);
    return next;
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
        : at(clock, claims.expiresAt, secondMilliseconds, () => {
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
    if (frameGate !== undefined) await frameGate(type);
    if (type === "authenticate") {
      const record = live.get(session);
      if (record === undefined) return;
      record.firstFrame?.cancel();
      record.firstFrame = null;
      armExpiry(session);
      if (openSessions.has(session)) return;
      // The session is open: its heartbeat starts and its pending events are delivered.
      openSessions.add(session);
      record.heartbeat = startHeartbeat(session, clock, config);
      await deliver(session);
      await sync.sendPendingTo(session);
      return;
    }

    if (type === "heartbeat_ack") {
      answerHeartbeat(session, clock);
      return;
    }

    // The record of an event goes when the last pending event of it is gone: the kind of the event of a receipt is read before the receipt
    // is handled.
    const welcomed = type === "receipt" ? sync.isWelcome(session, frame.value.fields) : null;
    // The fields of a frame are its own properties: a field with the name `__proto__` changes no prototype.
    const answer = await table.handle(session, { type, ...frame.value.fields });
    if (!answer.ok) {
      end(session, CLOSE_INTERNAL);
      return;
    }
    session.send(answer.value);
    // A receipt can only let the session that sent it pass a barrier or free a place for an event.
    if (type === "receipt") {
      await deliver(session);
      if (welcomed !== null) await sync.afterReceipt(session, frame.value.fields, await welcomed);
    }
    // A publish or a commit writes pending events for the members of its group, and for a removed member
    // for the group as it was before the commit.
    if (type === "publish" || type === "commit") await deliverTouched();
    if (type === "commit") await sync.afterCommit(frame.value.fields, answer.value);
    // A leaf to replace of a chat is a pending change of its group: the admins of the chat learn it at once.
    if (type === "commit_invalid" && isCommitResult(answer.value)) await sync.sendPending();
    // An account that left a chat is no account of the group of the chat: the members learn of the leaves that they must remove.
    if (type === "chat_leave" && isChatUpdated(answer.value)) await sync.sendPending();
  }

  /** Handles the messages of a session one after the other, in the order in which they arrived. */
  function enqueue(session: Session, message: string | Uint8Array): void {
    const previous = chains.get(session) ?? Promise.resolve();
    const next = track(
      previous
        .then(() => handleFrame(session, message))
        .catch((error: unknown) => {
          logEvent("error", "session_frame_failed", { reason: error instanceof Error ? error.message : String(error) });
          end(session, CLOSE_INTERNAL);
        }),
    );
    chains.set(session, next);
  }

  /** Waits for the frames that are under way and for their deliveries, and no longer than until the deadline. */
  async function settle(deadline: number): Promise<void> {
    const remaining = deadline - Date.now();
    if (underWay.size === 0 || remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...underWay]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }

  async function deliverOpen(): Promise<void> {
    await Promise.all([...openSessions].map((session) => deliver(session)));
  }

  async function deliverTouched(): Promise<void> {
    const members = stores.touched.members;
    stores.touched.members = new Set();
    await Promise.all(
      [...openSessions]
        .filter((session) => members.has(`${session.account}/${session.member}`))
        .map((session) => deliver(session)),
    );
  }

  return {
    open(ws: Bun.ServerWebSocket<Session>): void {
      const session = ws.data;
      attachSocket(session, ws);
      // A session that sends no `authenticate` frame in time is closed with code 4408. The check of
      // `authenticateSession` is the same: it is late one second after the seconds of the setting.
      const firstFrame = at(clock, clock.now() + config.authenticateTimeoutSeconds + 1, secondMilliseconds, () => {
        if (session.state === "waiting") end(session, CLOSE_NO_AUTHENTICATE);
      });
      live.set(session, { heartbeat: null, firstFrame, expiry: null });
    },

    message(ws: Bun.ServerWebSocket<Session>, message: string | Buffer): void {
      // A frame that arrives after the stop began is not handled: the session is closed with the others.
      if (holding) return;
      enqueue(ws.data, message);
    },

    close(ws: Bun.ServerWebSocket<Session>, code: number): void {
      end(ws.data, code);
    },

    deliverOpen,
    deliverTouched,

    hold(): void {
      holding = true;
    },

    settle,

    closeRemaining(code: number): void {
      // A session that waits for its first frame is no open session: it ends with the open sessions.
      for (const session of [...live.keys()]) end(session, code);
    },
  };
}

/**
 * Starts the server of the gateway.
 *
 * The server answers a request with the answer of the router. A request that
 * the router does not answer gives status 500 as a problem document. The
 * server writes nothing to the console.
 */
function startServer(config: Config, router: Router, sessions: SessionHost): Outcome<ServerHandle> {
  // `stopped` is the promise of the runtime: it resolves when every
  // connection has ended, the WebSocket connections included.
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
          sessions.open(ws);
        },
        message(ws: Bun.ServerWebSocket<Session>, message: string | Buffer): void {
          sessions.message(ws, message);
        },
        close(ws: Bun.ServerWebSocket<Session>, code: number): void {
          sessions.close(ws, code);
        },
      },
    });
  } catch (error) {
    return failure("listen", `The gateway cannot listen on port ${config.port}: ${error instanceof Error ? error.message : String(error)}`);
  }

  return success({
    port: server.port ?? config.port,

    async stop(): Promise<void> {
      // The path `/readyz` answers 503 from the moment the stop begins (GTW-10).
      readiness.ready = false;
      if (stopped !== null) return;
      stopped = server.stop();
      stopped.catch(() => undefined);
      if (inFlight > 0) {
        await new Promise<void>((resolve) => {
          drained = resolve;
        });
      }
    },

    async settle(deadline: number): Promise<void> {
      if (stopped === null) return;
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ended = await Promise.race([
          stopped.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), remaining);
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (ended) return;
      }
      // A connection that did not end is closed at once.
      try {
        await server.stop(true);
      } catch {
        // The server is stopped already, or the runtime refuses a second stop.
      }
    },
  });
}

/**
 * Starts the periodic work of the gateway.
 *
 * Every kind of work has its own timer. A run of a kind starts only when the
 * run before it of the same kind ended, so that a kind that waits for a push
 * service holds no other kind. A failure is written to the log and starts no
 * other run. `stop` starts no new run, and `settle` waits for the runs that
 * are under way until the deadline.
 */
function startPeriodicWork(secondMilliseconds: number, jobs: PeriodicJob[]): PeriodicWork {
  const underWay = new Set<Promise<void>>();
  const timers: ReturnType<typeof setInterval>[] = [];

  for (const job of jobs) {
    let current: Promise<void> | null = null;
    const timer = setInterval(() => {
      if (current !== null) return;
      const run: Promise<void> = job
        .run()
        .then((outcome) => {
          if (outcome !== undefined && !outcome.ok) {
            logEvent("error", "periodic_work_failed", { step: job.name, reason: reasonOf(outcome) });
          }
        })
        .catch((error: unknown) => {
          logEvent("error", "periodic_work_failed", { step: job.name, reason: error instanceof Error ? error.message : String(error) });
        })
        .then(() => {
          current = null;
          underWay.delete(run);
        });
      current = run;
      underWay.add(run);
    }, job.seconds * secondMilliseconds);
    timers.push(timer);
  }

  return {
    stop(): void {
      for (const timer of timers) clearInterval(timer);
      timers.length = 0;
    },

    async settle(deadline: number): Promise<void> {
      const remaining = deadline - Date.now();
      if (underWay.size === 0 || remaining <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...underWay]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/**
 * The periodic work of the keys of the token issuer.
 *
 * A read that failed is tried again on every run, so that the path `/readyz`
 * turns to 200 when the issuer answers again (GTW-11). A read that succeeded
 * is swept, which reads the keys again when the last read is as old as the
 * setting `ISSUER_KEYS_REFRESH_INTERVAL_SECONDS` (SES-16). The failure of a
 * read is written to the log when the keys were readable before: an issuer
 * that stays unreadable does not fill the log.
 *
 * A gateway without a token issuer has no such work: it reads nothing.
 */
function issuerJob(config: Config, keys: IssuerKeys, readable: boolean): PeriodicJob[] {
  if (config.oidcIssuer === "") return [];
  let wasReadable = readable;
  return [
    {
      name: "issuer_keys",
      seconds: ISSUER_SWEEP_SECONDS,
      async run(): Promise<void> {
        if (keys.readable()) {
          await keys.sweep();
          wasReadable = true;
          return;
        }
        const outcome = await keys.refresh();
        if (outcome.ok) {
          wasReadable = true;
        } else {
          if (wasReadable) logEvent("error", "issuer_keys_unreadable", { reason: reasonOf(outcome) });
          wasReadable = false;
        }
      },
    },
  ];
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
 * second, so that a test moves its clock and waits for the next second. The
 * first delay is never larger than the largest delay of the runtime, so that
 * a deadline more than 24 days away, the expiry of a long-lived token, does
 * not make the timer fire at once.
 */
function at(clock: Clock, dueAt: number, secondMilliseconds: number, due: () => void): Deadline {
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

  timeout = setTimeout(check, Math.min(Math.max(0, (dueAt - clock.now()) * 1000), MAX_TIMER_MILLISECONDS));
  interval = setInterval(check, secondMilliseconds);
  return { cancel };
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

/** Tells whether the answer of a frame is the `chat_updated` frame of a chat whose accounts changed. */
function isChatUpdated(answer: object): boolean {
  return isRecord(answer) && answer.type === "chat_updated";
}

/** Tells whether the answer of a frame is a `commit_result` frame. */
function isCommitResult(answer: object): boolean {
  return isRecord(answer) && answer.type === "commit_result";
}

/** The reason of an outcome that is not a success, for a log line. */
function reasonOf(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.reason : outcome.cause;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The message of an outcome that is not a success. */
function detail(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}
