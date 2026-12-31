/**
 * The configuration of the gateway.
 *
 * `loadConfig` reads every setting from the environment, checks it and gives
 * the configuration or one failure that names each setting that is missing or
 * not valid. It reads no file besides the secret files.
 *
 * A property of `Config` has the name of its setting in lower camel case,
 * so `DATA_DIR` becomes `dataDir`.
 *
 * Every limit of the gateway is an optional setting whose name holds its unit
 * (design rule 4). The default of a limit is the number of its specification,
 * and a module that gets no configuration takes the default of this module
 * when its caller passes no value.
 */

import { createECDH } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { REGISTRATION_SCOPE } from "./auth/minted.ts";
import { failure, success, type Outcome } from "./result.ts";

/** The rules that tell which service may publish to which account and topic. */
export interface PublishPolicy {
  permits(service: string, account: string, topic: string): boolean;
  /** Tells whether a rule names the service, whatever the account and the topics of the rule. */
  names(service: string): boolean;
}

/** One token issuer whose token pairs the exchange accepts. */
export interface ExchangeIssuer {
  /** The issuer, exactly as the setting writes it. */
  issuer: string;
  /** The audience that the access token of the issuer must name. */
  audience: string;
  /** The `typ` headers that an access token of the issuer may have. */
  tokenTypes: string[];
}

/** One rule of the publish policy. */
interface PublishRule {
  service: string;
  account: string;
  topics: string[];
}

/** Every setting of the gateway with its default. */
export interface Config {
  // The process.
  dataDir: string;
  port: number;
  originAllowlist: string[];
  /**
   * The origin at which the gateway is reached, for example
   * `https://gateway.example`, or the empty text when the setting
   * `PUBLIC_ORIGIN` is absent.
   *
   * The gateway listens without TLS of its own, and the modules of the
   * sessions, of the files of the web app and of the proofs of possession
   * demand an `https` address: they refuse a session whose request is not
   * encrypted, they answer 400 to a request of the web app whose URL is
   * `http`, and a proof of possession is valid for the URL of its request
   * only. The composition builds the request that a module sees with this
   * origin, so that a module sees the address that the client used.
   *
   * The setting is for a deployment in which a proxy in front of the gateway
   * ends TLS: the operator is responsible for the encryption in front of the
   * gateway when it is set, because the gateway cannot check that the
   * connection to the proxy is encrypted. The gateway reads no forwarded
   * header (`X-Forwarded-Proto` is not read, SES-3 is deferred).
   */
  publicOrigin: string;
  // The token issuer.
  oidcIssuer: string;
  oidcAudience: string;
  oidcScope: string;
  oidcAlgorithms: string[];
  tokenMaxLifetimeSeconds: number;
  oidcClientId: string;
  oidcClientSecretFile: string;
  oidcClientSecret: string;
  /**
   * The issuers whose token pairs the exchange accepts, or an empty list when
   * the setting `TOKEN_EXCHANGE_ISSUERS` is absent. An empty list means that
   * the exchange does not exist.
   */
  tokenExchangeIssuers: ExchangeIssuer[];
  // The sign-in of the web app.
  oidcAuthorizationEndpoint: string;
  oidcTokenEndpoint: string;
  oidcRedirectUri: string;
  /**
   * The scopes of the sign-in, or an empty list when the setting
   * `OIDC_SIGNIN_SCOPES` is absent. An empty list means `OIDC_SCOPE` alone.
   */
  oidcSigninScopes: string[];
  /**
   * The claim of the proof of possession of the token request that holds the
   * hash of the code of the sign-in, or the empty text when the setting
   * `OIDC_SIGNIN_CODE_HASH_CLAIM` is absent.
   */
  oidcSigninCodeHashClaim: string;
  // The policy, the keys and the providers.
  publishPolicy: PublishPolicy;
  operatorKeys: Record<string, string>;
  dataKeyFile: string;
  dataKey: string;
  vapidSubject: string;
  vapidPublicKey: string;
  vapidPrivateKeyFile: string;
  vapidPrivateKey: string;
  webpushEndpointAllowlist: string[];
  pushAdapters: string[];
  // The limits of the gateway (design rule 4).
  httpBodyLimitBytes: number;
  sessionMaxSessionsPerAccount: number;
  sessionFramesPerMinute: number;
  sessionMaxFrameBytes: number;
  sessionMaxUnsentBytes: number;
  authenticateTimeoutSeconds: number;
  heartbeatIntervalSeconds: number;
  heartbeatTimeoutSeconds: number;
  issuerKeysRefreshIntervalSeconds: number;
  maxAvailableKeyPackages: number;
  maxApplicationMessageChars: number;
  maxEventsInFlight: number;
  eventResendSeconds: number;
  publishRequestsPerMinute: number;
  tokenExchangeRequestsPerMinute: number;
  idempotencyKeyLifetimeSeconds: number;
  messageDefaultTtlSeconds: number;
  messageMaxTtlSeconds: number;
  maxDisplayTextCharacters: number;
  maxIdempotencyKeyCharacters: number;
  pushRetryDelaysSeconds: number[];
  webpushMaxPayloadBytes: number;
  webpushInactivitySeconds: number;
  vapidLifetimeSeconds: number;
}

const DEFAULT_PORT = 8080;
const DEFAULT_TOKEN_MAX_LIFETIME_SECONDS = 3600;

/**
 * The largest number of seconds a setting may hold when its value becomes the
 * delay of a timer of the runtime: `setTimeout` takes at most 2147483647
 * milliseconds, and it fires at once above that.
 *
 * The settings whose value becomes a timer are `AUTHENTICATE_TIMEOUT_SECONDS`
 * (the timer of the first frame of a session), `PUSH_RETRY_DELAYS_SECONDS`
 * (the waits between two attempts of a push notification) and
 * `WEBPUSH_INACTIVITY_SECONDS` (the end of a request to a push service that
 * sends no answer).
 */
const MAX_TIMER_SECONDS = 2_147_483;

/*
 * The defaults of the limits. A module that takes a limit through a parameter
 * imports its default from here, so that the number of a limit is in one place.
 */

/** The largest body the gateway accepts: 128 KiB (GTW-35). */
export const DEFAULT_HTTP_BODY_LIMIT_BYTES = 128 * 1024;

/** The open sessions of one account (SES-33). */
export const DEFAULT_SESSION_MAX_SESSIONS_PER_ACCOUNT = 10;

/** The frames that a session sends in a minute (SES-37). */
export const DEFAULT_SESSION_FRAMES_PER_MINUTE = 120;

/** The bytes of a frame of a session: 64 KiB (SES-34). */
export const DEFAULT_SESSION_MAX_FRAME_BYTES = 65_536;

/** The bytes of the unsent data of a session: 1 MiB (SES-39). */
export const DEFAULT_SESSION_MAX_UNSENT_BYTES = 1_048_576;

/** The seconds in which the first frame of a session must arrive (SES-6). */
export const DEFAULT_AUTHENTICATE_TIMEOUT_SECONDS = 5;

/** The seconds between two heartbeat frames (SES-40). */
export const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 30;

/** The seconds in which a session must answer a heartbeat (SES-41). */
export const DEFAULT_HEARTBEAT_TIMEOUT_SECONDS = 45;

/** The seconds after which the keys of the token issuer are read again (SES-16). */
export const DEFAULT_ISSUER_KEYS_REFRESH_INTERVAL_SECONDS = 3600;

/** The key packages in the state `available` that a device holds (GRP-4). */
export const DEFAULT_MAX_AVAILABLE_KEY_PACKAGES = 5;

/**
 * The characters of the base64url text of an application message: 36 KiB of
 * bytes, because base64url text has four characters for three bytes.
 */
export const DEFAULT_MAX_APPLICATION_MESSAGE_CHARS = 49_152;

/** The events without a receipt that are in flight on one session (MSG-33). */
export const DEFAULT_MAX_EVENTS_IN_FLIGHT = 32;

/** The seconds after the last send of an event in which its receipt must arrive (MSG-36, MSG-47). */
export const DEFAULT_EVENT_RESEND_SECONDS = 30;

/** The publish requests that a sender sends in a minute (MSG-39). */
export const DEFAULT_PUBLISH_REQUESTS_PER_MINUTE = 120;

/** The exchanges of a token pair that an account asks for in a minute. */
export const DEFAULT_TOKEN_EXCHANGE_REQUESTS_PER_MINUTE = 10;

/** The seconds a key is kept after its first use: one hour (MSG-19). */
export const DEFAULT_IDEMPOTENCY_KEY_LIFETIME_SECONDS = 3600;

/** The lifetime of a message on a topic without settings: 24 hours (MSG-23). */
export const DEFAULT_MESSAGE_DEFAULT_TTL_SECONDS = 86_400;

/** The largest lifetime of a topic: 7 days (MSG-22). */
export const DEFAULT_MESSAGE_MAX_TTL_SECONDS = 604_800;

/** The characters of a display text (PSH-21). */
export const DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS = 128;

/** The characters of an idempotency key. */
export const DEFAULT_MAX_IDEMPOTENCY_KEY_CHARACTERS = 128;

/** The delays of the retries of a push notification (PSH-27, PSH-28). */
export const DEFAULT_PUSH_RETRY_DELAYS_SECONDS: readonly number[] = Object.freeze([1, 2, 4, 8, 16]);

/** The bytes of a Web Push payload before the encryption (PSH-42). */
export const DEFAULT_WEBPUSH_MAX_PAYLOAD_BYTES = 3993;

/** The seconds without an answer after which a Web Push request ends (PSH-45). */
export const DEFAULT_WEBPUSH_INACTIVITY_SECONDS = 10;

/**
 * The seconds for which the VAPID header of a request is valid: half of the
 * day that RFC 8292 allows.
 */
export const DEFAULT_VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

/**
 * The most bytes of a Web Push payload before the encryption: one record of
 * 4096 bytes without its overhead. The adapter encrypts one record, so a
 * larger payload could not be decrypted.
 */
const WEBPUSH_MAX_PAYLOAD_BYTES = 3993;

/** The seconds that RFC 8292 allows for the validity of a VAPID header. */
const VAPID_LIFETIME_SECONDS = 24 * 60 * 60;
const DEFAULT_OIDC_ALGORITHMS = ["ES256"];

/** The `typ` header of an access token of an exchange issuer that names no `token_types`. */
const DEFAULT_EXCHANGE_TOKEN_TYPES = ["at+jwt"];

/** The `typ` headers that an access token of an exchange issuer may have. */
const EXCHANGE_TOKEN_TYPES = new Set(["at+jwt", "JWT"]);

/** The members of an entry of `TOKEN_EXCHANGE_ISSUERS`. */
const EXCHANGE_ISSUER_MEMBERS = new Set(["issuer", "audience", "token_types"]);

/** The claim of the proof of the token request that holds the hash of the code of a sign-in. */
const SIGNIN_CODE_HASH_CLAIM = "c_s256";

/** The scope that turns on the binding of the sign-in that the issuer asserts. */
const BOUND_KEY_SCOPE = "bound_key";

/**
 * The characters of a scope token of RFC 6749: the printable ASCII characters
 * without the space, the quotation mark and the backslash.
 */
const SCOPE_TOKEN = /^[!#-[\]-~]+$/;

/**
 * The platforms whose adapter the gateway configures when `PUSH_ADAPTERS` is
 * absent. The first slice of the gateway delivers through Web Push only.
 */
const DEFAULT_PUSH_ADAPTERS = ["webpush"];

/** The platforms that can have an adapter. */
const PUSH_PLATFORMS = new Set(["apns", "fcm", "webpush"]);

/** The asymmetric signature algorithms of the JSON Web Signature registry. */
const OIDC_ALGORITHMS = new Set([
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "PS384",
  "PS512",
  "RS256",
  "RS384",
  "RS512",
  "EdDSA",
]);

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HOST_NAME =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const WHOLE_NUMBER = /^\d+$/;

/** The bytes of a raw Ed25519 public key. */
const OPERATOR_KEY_BYTES = 32;

/** The bytes of an uncompressed public key of the P-256 curve. */
const VAPID_PUBLIC_KEY_BYTES = 65;

/** The bytes of a private key of the P-256 curve. */
const VAPID_PRIVATE_KEY_BYTES = 32;

/**
 * Reads the configuration from the environment.
 *
 * The result is one failure with the reason `invalid` that names each setting
 * that is missing or not valid, or the failure of a secret file whose mode is
 * not `0600`.
 */
export function loadConfig(env: Record<string, string | undefined>): Outcome<Config> {
  const invalid: string[] = [];

  const dataDir = required(env, "DATA_DIR", invalid);
  const port = integer(env, "PORT", DEFAULT_PORT, 0, 65535, invalid);
  const originAllowlist = list(env, "ORIGIN_ALLOWLIST", parseOrigin, invalid);
  const publicOrigin = optionalOrigin(env, "PUBLIC_ORIGIN", invalid);
  const oidcIssuer = optionalUrl(env, "OIDC_ISSUER", invalid);
  const oidcAudience = text(env, "OIDC_AUDIENCE");
  const oidcScope = text(env, "OIDC_SCOPE");
  const oidcAlgorithms = list(env, "OIDC_ALGORITHMS", parseAlgorithm, invalid, DEFAULT_OIDC_ALGORITHMS);
  const tokenMaxLifetimeSeconds = integer(
    env,
    "TOKEN_MAX_LIFETIME_SECONDS",
    DEFAULT_TOKEN_MAX_LIFETIME_SECONDS,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const oidcClientId = text(env, "OIDC_CLIENT_ID");
  const oidcClientSecretFile = text(env, "OIDC_CLIENT_SECRET_FILE");
  const oidcAuthorizationEndpoint = optionalUrl(env, "OIDC_AUTHORIZATION_ENDPOINT", invalid);
  const oidcTokenEndpoint = optionalUrl(env, "OIDC_TOKEN_ENDPOINT", invalid);
  const oidcRedirectUri = optionalUrl(env, "OIDC_REDIRECT_URI", invalid);
  const tokenExchangeIssuers = json(env, "TOKEN_EXCHANGE_ISSUERS", parseExchangeIssuers, invalid);
  const oidcSigninScopes = scopes(env, "OIDC_SIGNIN_SCOPES", invalid);
  const oidcSigninCodeHashClaim = text(env, "OIDC_SIGNIN_CODE_HASH_CLAIM");
  const publishRules = json(env, "PUBLISH_POLICY", parsePublishRules, invalid);
  const operatorKeys = json(env, "OPERATOR_KEYS", parseOperatorKeys, invalid);
  const dataKeyFile = text(env, "DATA_KEY_FILE");
  const vapidSubject = text(env, "VAPID_SUBJECT");
  const vapidPublicKey = text(env, "VAPID_PUBLIC_KEY");
  const vapidPrivateKeyFile = text(env, "VAPID_PRIVATE_KEY_FILE");
  const webpushEndpointAllowlist = list(env, "WEBPUSH_ENDPOINT_ALLOWLIST", parseHostPattern, invalid);
  const pushAdapters = list(env, "PUSH_ADAPTERS", parsePushPlatform, invalid, DEFAULT_PUSH_ADAPTERS);
  const httpBodyLimitBytes = integer(env, "HTTP_BODY_LIMIT_BYTES", DEFAULT_HTTP_BODY_LIMIT_BYTES, 1, Number.MAX_SAFE_INTEGER, invalid);
  const sessionMaxSessionsPerAccount = integer(
    env,
    "SESSION_MAX_SESSIONS_PER_ACCOUNT",
    DEFAULT_SESSION_MAX_SESSIONS_PER_ACCOUNT,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const sessionFramesPerMinute = integer(env, "SESSION_FRAMES_PER_MINUTE", DEFAULT_SESSION_FRAMES_PER_MINUTE, 1, Number.MAX_SAFE_INTEGER, invalid);
  const sessionMaxFrameBytes = integer(env, "SESSION_MAX_FRAME_BYTES", DEFAULT_SESSION_MAX_FRAME_BYTES, 1, Number.MAX_SAFE_INTEGER, invalid);
  const sessionMaxUnsentBytes = integer(env, "SESSION_MAX_UNSENT_BYTES", DEFAULT_SESSION_MAX_UNSENT_BYTES, 1, Number.MAX_SAFE_INTEGER, invalid);
  const authenticateTimeoutSeconds = integer(env, "AUTHENTICATE_TIMEOUT_SECONDS", DEFAULT_AUTHENTICATE_TIMEOUT_SECONDS, 1, MAX_TIMER_SECONDS, invalid);
  const heartbeatIntervalSeconds = integer(env, "HEARTBEAT_INTERVAL_SECONDS", DEFAULT_HEARTBEAT_INTERVAL_SECONDS, 1, Number.MAX_SAFE_INTEGER, invalid);
  const heartbeatTimeoutSeconds = integer(env, "HEARTBEAT_TIMEOUT_SECONDS", DEFAULT_HEARTBEAT_TIMEOUT_SECONDS, 1, Number.MAX_SAFE_INTEGER, invalid);
  const issuerKeysRefreshIntervalSeconds = integer(
    env,
    "ISSUER_KEYS_REFRESH_INTERVAL_SECONDS",
    DEFAULT_ISSUER_KEYS_REFRESH_INTERVAL_SECONDS,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const maxAvailableKeyPackages = integer(env, "MAX_AVAILABLE_KEY_PACKAGES", DEFAULT_MAX_AVAILABLE_KEY_PACKAGES, 1, Number.MAX_SAFE_INTEGER, invalid);
  const maxApplicationMessageChars = integer(env, "MAX_APPLICATION_MESSAGE_CHARS", DEFAULT_MAX_APPLICATION_MESSAGE_CHARS, 1, Number.MAX_SAFE_INTEGER, invalid);
  const maxEventsInFlight = integer(env, "MAX_EVENTS_IN_FLIGHT", DEFAULT_MAX_EVENTS_IN_FLIGHT, 1, Number.MAX_SAFE_INTEGER, invalid);
  const eventResendSeconds = integer(env, "EVENT_RESEND_SECONDS", DEFAULT_EVENT_RESEND_SECONDS, 1, Number.MAX_SAFE_INTEGER, invalid);
  const publishRequestsPerMinute = integer(env, "PUBLISH_REQUESTS_PER_MINUTE", DEFAULT_PUBLISH_REQUESTS_PER_MINUTE, 1, Number.MAX_SAFE_INTEGER, invalid);
  const tokenExchangeRequestsPerMinute = integer(
    env,
    "TOKEN_EXCHANGE_REQUESTS_PER_MINUTE",
    DEFAULT_TOKEN_EXCHANGE_REQUESTS_PER_MINUTE,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const idempotencyKeyLifetimeSeconds = integer(
    env,
    "IDEMPOTENCY_KEY_LIFETIME_SECONDS",
    DEFAULT_IDEMPOTENCY_KEY_LIFETIME_SECONDS,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const messageDefaultTtlSeconds = integer(env, "MESSAGE_DEFAULT_TTL_SECONDS", DEFAULT_MESSAGE_DEFAULT_TTL_SECONDS, 1, Number.MAX_SAFE_INTEGER, invalid);
  const messageMaxTtlSeconds = integer(env, "MESSAGE_MAX_TTL_SECONDS", DEFAULT_MESSAGE_MAX_TTL_SECONDS, 1, Number.MAX_SAFE_INTEGER, invalid);
  const maxDisplayTextCharacters = integer(env, "MAX_DISPLAY_TEXT_CHARACTERS", DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS, 1, Number.MAX_SAFE_INTEGER, invalid);
  const maxIdempotencyKeyCharacters = integer(
    env,
    "MAX_IDEMPOTENCY_KEY_CHARACTERS",
    DEFAULT_MAX_IDEMPOTENCY_KEY_CHARACTERS,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const pushRetryDelaysSeconds = integers(
    env,
    "PUSH_RETRY_DELAYS_SECONDS",
    DEFAULT_PUSH_RETRY_DELAYS_SECONDS,
    1,
    MAX_TIMER_SECONDS,
    invalid,
  );
  const webpushMaxPayloadBytes = integer(env, "WEBPUSH_MAX_PAYLOAD_BYTES", DEFAULT_WEBPUSH_MAX_PAYLOAD_BYTES, 1, WEBPUSH_MAX_PAYLOAD_BYTES, invalid);
  const webpushInactivitySeconds = integer(env, "WEBPUSH_INACTIVITY_SECONDS", DEFAULT_WEBPUSH_INACTIVITY_SECONDS, 1, MAX_TIMER_SECONDS, invalid);
  const vapidLifetimeSeconds = integer(env, "VAPID_LIFETIME_SECONDS", DEFAULT_VAPID_LIFETIME_SECONDS, 1, VAPID_LIFETIME_SECONDS, invalid);

  // A secret file that cannot be read makes its setting invalid, and a secret
  // file with a wrong mode stops the start with the failure of the mode.
  let modeFailure: Outcome<string> | null = null;
  const secret = (name: string, path: string): string => {
    if (path === "") return "";
    const outcome = readSecretFile(path);
    if (outcome.ok) {
      if (outcome.value === "") invalid.push(name);
      return outcome.value;
    }
    if (outcome.kind === "failure" && outcome.reason === "mode") {
      modeFailure ??= outcome;
      return "";
    }
    invalid.push(name);
    return "";
  };
  const oidcClientSecret = secret("OIDC_CLIENT_SECRET_FILE", oidcClientSecretFile);
  const dataKey = secret("DATA_KEY_FILE", dataKeyFile);
  const vapidPrivateKey = secret("VAPID_PRIVATE_KEY_FILE", vapidPrivateKeyFile);

  // A session must answer a heartbeat before the next one reaches it: a
  // timeout that is not larger than the interval closes the session between
  // two heartbeat frames. The setting that must be larger is named.
  if (
    !invalid.includes("HEARTBEAT_INTERVAL_SECONDS") &&
    !invalid.includes("HEARTBEAT_TIMEOUT_SECONDS") &&
    heartbeatTimeoutSeconds <= heartbeatIntervalSeconds
  ) {
    invalid.push("HEARTBEAT_TIMEOUT_SECONDS");
  }
  // The lifetime of a message on a topic without settings cannot be longer
  // than the largest lifetime of a topic. The setting that must not be above
  // the other is named.
  if (
    !invalid.includes("MESSAGE_DEFAULT_TTL_SECONDS") &&
    !invalid.includes("MESSAGE_MAX_TTL_SECONDS") &&
    messageDefaultTtlSeconds > messageMaxTtlSeconds
  ) {
    invalid.push("MESSAGE_DEFAULT_TTL_SECONDS");
  }

  // The VAPID settings are valid only together (PSH-48): a setting that is
  // given without the others names the settings that are missing. A gateway
  // without any of the three settings is allowed: it configures no adapter of
  // Web Push, and the composition of the gateway decides about that.
  const vapidGiven = [vapidSubject !== "", vapidPublicKey !== "", vapidPrivateKeyFile !== ""];
  if (vapidGiven.some((given) => given)) {
    const names = ["VAPID_SUBJECT", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY_FILE"];
    names.forEach((name, index) => {
      if (!vapidGiven[index] && !invalid.includes(name)) invalid.push(name);
    });
  }
  // A VAPID setting that is given must be valid, and the two keys must be one
  // key pair. A key whose shape is not valid is named for its own setting, and
  // two keys of the right shape that are no pair are named for the private key.
  const publicKeyValid = vapidPublicKey !== "" && isVapidPublicKey(vapidPublicKey);
  const privateKeyValid = vapidPrivateKey !== "" && isVapidPrivateKey(vapidPrivateKey);
  if (vapidSubject !== "" && !isVapidSubject(vapidSubject)) invalid.push("VAPID_SUBJECT");
  if (vapidPublicKey !== "" && !publicKeyValid) invalid.push("VAPID_PUBLIC_KEY");
  if (vapidPrivateKey !== "" && !privateKeyValid) invalid.push("VAPID_PRIVATE_KEY_FILE");
  if (publicKeyValid && privateKeyValid && !isVapidKeyPair(vapidPublicKey, vapidPrivateKey)) {
    invalid.push("VAPID_PRIVATE_KEY_FILE");
  }

  // The settings of the exchange and of the sign-in are valid only together.
  // A setting that is not valid is named once.
  const mark = (name: string): void => {
    if (!invalid.includes(name)) invalid.push(name);
  };
  // The exchange works with the tokens of the gateway: without the issuer,
  // the audience and the scope of the gateway it has no token to exchange.
  // The exchange mints a registration token beside the connection token, and
  // the two kinds are told apart by their scope alone: the scope of the
  // connection token can never be the scope of the registration token.
  if (text(env, "TOKEN_EXCHANGE_ISSUERS") !== "") {
    if (oidcIssuer === "") mark("OIDC_ISSUER");
    if (oidcAudience === "") mark("OIDC_AUDIENCE");
    if (oidcScope === "" || oidcScope === REGISTRATION_SCOPE) mark("OIDC_SCOPE");
  }
  // The scopes of the sign-in are the scope of the gateway and more. The
  // scope that turns on the binding of the sign-in is a scope that the
  // exchange must know, so the issuer of the gateway must be an issuer of the
  // exchange. The claim with the hash of the code is a part of that binding.
  if (oidcSigninScopes.length > 0 && !oidcSigninScopes.includes(oidcScope)) mark("OIDC_SIGNIN_SCOPES");
  if (oidcSigninScopes.includes(BOUND_KEY_SCOPE) && !hasIssuer(tokenExchangeIssuers, oidcIssuer)) {
    mark("TOKEN_EXCHANGE_ISSUERS");
  }
  if (oidcSigninCodeHashClaim !== "" && (oidcSigninCodeHashClaim !== SIGNIN_CODE_HASH_CLAIM || !oidcSigninScopes.includes(BOUND_KEY_SCOPE))) {
    mark("OIDC_SIGNIN_CODE_HASH_CLAIM");
  }

  if (invalid.length > 0) {
    return failure("invalid", `Missing or invalid settings: ${invalid.join(", ")}.`);
  }
  if (modeFailure !== null) return modeFailure;

  return success({
    dataDir,
    port,
    originAllowlist,
    publicOrigin,
    oidcIssuer,
    oidcAudience,
    oidcScope,
    oidcAlgorithms,
    tokenMaxLifetimeSeconds,
    oidcClientId,
    oidcClientSecretFile,
    oidcClientSecret,
    oidcAuthorizationEndpoint,
    oidcTokenEndpoint,
    oidcRedirectUri,
    tokenExchangeIssuers: tokenExchangeIssuers ?? [],
    oidcSigninScopes,
    oidcSigninCodeHashClaim,
    publishPolicy: createPublishPolicy(publishRules ?? []),
    operatorKeys: operatorKeys ?? {},
    dataKeyFile,
    dataKey,
    vapidSubject,
    vapidPublicKey,
    vapidPrivateKeyFile,
    vapidPrivateKey,
    webpushEndpointAllowlist,
    pushAdapters,
    httpBodyLimitBytes,
    sessionMaxSessionsPerAccount,
    sessionFramesPerMinute,
    sessionMaxFrameBytes,
    sessionMaxUnsentBytes,
    authenticateTimeoutSeconds,
    heartbeatIntervalSeconds,
    heartbeatTimeoutSeconds,
    issuerKeysRefreshIntervalSeconds,
    maxAvailableKeyPackages,
    maxApplicationMessageChars,
    maxEventsInFlight,
    eventResendSeconds,
    publishRequestsPerMinute,
    tokenExchangeRequestsPerMinute,
    idempotencyKeyLifetimeSeconds,
    messageDefaultTtlSeconds,
    messageMaxTtlSeconds,
    maxDisplayTextCharacters,
    maxIdempotencyKeyCharacters,
    pushRetryDelaysSeconds,
    webpushMaxPayloadBytes,
    webpushInactivitySeconds,
    vapidLifetimeSeconds,
  });
}

/**
 * Reads a secret from a file that only its owner can read.
 *
 * The content is the text of the file without its surrounding whitespace.
 * A file that cannot be read gives the reason `unreadable`, and a file whose
 * mode is not `0600` gives the reason `mode` and is not read.
 */
export function readSecretFile(path: string): Outcome<string> {
  let mode: number;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return failure("unreadable", "The secret file cannot be read.");
    mode = stats.mode & 0o777;
  } catch {
    return failure("unreadable", "The secret file cannot be read.");
  }
  if (mode !== 0o600) return failure("mode", "The secret file must have mode 0600.");
  try {
    return success(readFileSync(path, "utf8").trim());
  } catch {
    return failure("unreadable", "The secret file cannot be read.");
  }
}

/** A rule permits a publish request if it names the service, the account or `*`, and the topic or `*`. */
function createPublishPolicy(rules: PublishRule[]): PublishPolicy {
  // The rules stay on the policy, so the JSON of the configuration holds them.
  const policy = {
    rules,
    permits(service: string, account: string, topic: string): boolean {
      return rules.some(
        (rule) =>
          rule.service === service &&
          (rule.account === "*" || rule.account === account) &&
          (rule.topics.includes("*") || rule.topics.includes(topic)),
      );
    },
    names(service: string): boolean {
      return rules.some((rule) => rule.service === service);
    },
  };
  return policy;
}

/** The value of a setting, or `undefined` if it is absent, empty or only whitespace. */
function text(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  return value === undefined ? "" : value.trim();
}

function present(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = text(env, name);
  return value === "" ? undefined : value;
}

function required(env: Record<string, string | undefined>, name: string, invalid: string[]): string {
  const value = present(env, name);
  if (value === undefined) {
    invalid.push(name);
    return "";
  }
  return value;
}

function integer(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
  invalid: string[],
): number {
  const value = present(env, name);
  if (value === undefined) return fallback;
  if (!WHOLE_NUMBER.test(value)) {
    invalid.push(name);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    invalid.push(name);
    return fallback;
  }
  return parsed;
}

/**
 * A setting that is a comma separated list of whole numbers, each from `min`
 * to `max`. A list with no number is not valid.
 */
function integers(
  env: Record<string, string | undefined>,
  name: string,
  fallback: readonly number[],
  min: number,
  max: number,
  invalid: string[],
): number[] {
  const value = present(env, name);
  if (value === undefined) return [...fallback];
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const parsed: number[] = [];
  for (const entry of entries) {
    const item = WHOLE_NUMBER.test(entry) ? Number(entry) : Number.NaN;
    if (!Number.isSafeInteger(item) || item < min || item > max) {
      invalid.push(name);
      return [...fallback];
    }
    parsed.push(item);
  }
  if (parsed.length === 0) {
    invalid.push(name);
    return [...fallback];
  }
  return parsed;
}

/** A setting that is a comma separated list. */
function list(
  env: Record<string, string | undefined>,
  name: string,
  parse: (entry: string) => string | null,
  invalid: string[],
  fallback: string[] = [],
): string[] {
  const value = present(env, name);
  if (value === undefined) return [...fallback];
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const parsed: string[] = [];
  for (const entry of entries) {
    const item = parse(entry);
    if (item === null) {
      invalid.push(name);
      return [];
    }
    parsed.push(item);
  }
  return parsed;
}

/**
 * An optional setting that is a list of scopes separated by whitespace. A
 * scope is a token of RFC 6749, and a scope is in the list once.
 */
function scopes(env: Record<string, string | undefined>, name: string, invalid: string[]): string[] {
  const value = present(env, name);
  if (value === undefined) return [];
  const entries = value.split(/\s+/).filter((entry) => entry !== "");
  if (entries.some((entry) => !SCOPE_TOKEN.test(entry)) || new Set(entries).size !== entries.length) {
    invalid.push(name);
    return [];
  }
  return entries;
}

/** A setting that is a JSON document. */
function json<T>(
  env: Record<string, string | undefined>,
  name: string,
  parse: (document: string) => T | null,
  invalid: string[],
): T | undefined {
  const value = present(env, name);
  if (value === undefined) return undefined;
  const parsed = parse(value);
  if (parsed === null) {
    invalid.push(name);
    return undefined;
  }
  return parsed;
}

/** An optional setting that is an absolute `http` or `https` address. */
function optionalUrl(env: Record<string, string | undefined>, name: string, invalid: string[]): string {
  const value = present(env, name);
  if (value === undefined) return "";
  if (parseUrl(value) === null) {
    invalid.push(name);
    return "";
  }
  return value;
}

function parseUrl(entry: string): URL | null {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  return url;
}

/**
 * The `https` origin of a text, or `null` if the text is not an `https`
 * address whose path is `/` and that has no query and no fragment.
 *
 * The composition uses this function for the public origin that a caller
 * passes to `startGateway` as well, so that the option and the setting
 * `PUBLIC_ORIGIN` are checked by the same rule.
 */
export function httpsOrigin(value: string): string | null {
  const url = parseUrl(value);
  if (url === null || url.protocol !== "https:") return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  return url.origin;
}

/** An optional setting that is an `https` origin, or the empty text when the setting is absent. */
function optionalOrigin(env: Record<string, string | undefined>, name: string, invalid: string[]): string {
  const value = present(env, name);
  if (value === undefined) return "";
  const origin = httpsOrigin(value);
  if (origin === null) {
    invalid.push(name);
    return "";
  }
  return origin;
}

/** An origin is the scheme, the host and the port of an `http` or `https` address, without a path. */
function parseOrigin(entry: string): string | null {
  const url = parseUrl(entry);
  if (url === null) return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  return url.origin;
}

function parseAlgorithm(entry: string): string | null {
  return OIDC_ALGORITHMS.has(entry) ? entry : null;
}

/** A platform that can have an adapter. */
function parsePushPlatform(entry: string): string | null {
  return PUSH_PLATFORMS.has(entry) ? entry : null;
}

/** A host name, or a pattern that starts with `*.`. */
function parseHostPattern(entry: string): string | null {
  const host = entry.toLowerCase();
  if (host.length > 253) return null;
  if (host.split(".").some((label) => label.length > 63)) return null;
  return HOST_NAME.test(host) ? host : null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string" && entry !== "");
}

/** A JSON list of rules with the keys `service`, `account` and `topics`. */
function parsePublishRules(document: string): PublishRule[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const rules: PublishRule[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const { service, account, topics } = entry as Record<string, unknown>;
    if (typeof service !== "string" || service === "") return null;
    if (typeof account !== "string" || account === "") return null;
    if (!isStringArray(topics)) return null;
    rules.push({ service, account, topics });
  }
  return rules;
}

/**
 * A JSON list of the issuers of the exchange. An entry is an object with the
 * keys `issuer`, `audience` and `token_types`, and no other key. The issuer
 * is an address like `OIDC_ISSUER` and stays as it is written, the audience
 * is not empty, and `token_types` is a list of `typ` headers of an access
 * token that is not empty. A list without an entry, and a list that names an
 * issuer twice, are not valid.
 */
function parseExchangeIssuers(document: string): ExchangeIssuer[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const issuers: ExchangeIssuer[] = [];
  const seen = new Set<string>();
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const members = entry as Record<string, unknown>;
    if (Object.keys(members).some((name) => !EXCHANGE_ISSUER_MEMBERS.has(name))) return null;
    const { issuer, audience, token_types: tokenTypes } = members;
    if (typeof issuer !== "string" || parseUrl(issuer) === null) return null;
    if (typeof audience !== "string" || audience === "") return null;
    if (tokenTypes !== undefined && !isExchangeTokenTypes(tokenTypes)) return null;
    if (seen.has(issuer)) return null;
    seen.add(issuer);
    issuers.push({
      issuer,
      audience,
      tokenTypes: tokenTypes === undefined ? [...DEFAULT_EXCHANGE_TOKEN_TYPES] : [...tokenTypes],
    });
  }
  return issuers.length === 0 ? null : issuers;
}

/** The `typ` headers of an access token: a list that is not empty and holds only `at+jwt` and `JWT`. */
function isExchangeTokenTypes(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry: unknown) => typeof entry === "string" && EXCHANGE_TOKEN_TYPES.has(entry));
}

/** Tells whether an issuer of the exchange is the given issuer. */
function hasIssuer(issuers: ExchangeIssuer[] | undefined, issuer: string): boolean {
  return issuers !== undefined && issuers.some((entry) => entry.issuer === issuer);
}

/** A VAPID subject is a `mailto` address or an `https` address. */
function isVapidSubject(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return parseUrl(value) !== null;
  return url.protocol === "mailto:" && /^[^@\s]+@[^@\s]+$/.test(url.pathname);
}

/**
 * A VAPID public key is the base64url text of 65 bytes that start with the
 * byte `0x04`: an uncompressed point of the P-256 curve.
 *
 * The function checks the shape of the key only. That the point is on the
 * curve is checked with the private key, by `isVapidKeyPair`: a key pair is
 * configured as a whole or not at all.
 */
function isVapidPublicKey(value: string): boolean {
  if (!BASE64URL.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === VAPID_PUBLIC_KEY_BYTES && bytes[0] === 0x04;
}

/** A VAPID private key is the base64url text of 32 bytes. */
function isVapidPrivateKey(value: string): boolean {
  if (!BASE64URL.test(value)) return false;
  return Buffer.from(value, "base64url").length === VAPID_PRIVATE_KEY_BYTES;
}

/**
 * Tells whether a private key is the private key of a public key of the
 * P-256 curve.
 *
 * The function derives the public key of the private key and compares it with
 * the given public key, so that a public key of another key pair, and a
 * public key whose point is not on the curve, are not valid. A private key
 * that is no scalar of the curve is not valid either.
 */
function isVapidKeyPair(publicKey: string, privateKey: string): boolean {
  try {
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return pair.getPublicKey().equals(Buffer.from(publicKey, "base64url"));
  } catch {
    return false;
  }
}

/** A JSON object that maps a key identifier to a base64url Ed25519 public key. */
function parseOperatorKeys(document: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const keys: Record<string, string> = {};
  for (const [id, key] of Object.entries(parsed as Record<string, unknown>)) {
    if (id === "" || typeof key !== "string" || !BASE64URL.test(key)) return null;
    if (Buffer.from(key, "base64url").length !== OPERATOR_KEY_BYTES) return null;
    keys[id] = key;
  }
  return keys;
}
