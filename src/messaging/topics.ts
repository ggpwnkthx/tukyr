/**
 * The topic settings of the accounts.
 *
 * Topic settings are the lifetime of one account and topic. One setting is
 * one record of the `RecordStore` with the kind `topic-setting`. The
 * identifier of the record is the account and the topic, each written with
 * `encodeURIComponent` and separated by a `/`, so that no pair of names can
 * name the record of another pair. The record is a JSON object with the keys
 * `account`, `topic` and `ttlSeconds`, and `get` checks the record against the
 * pair it was asked for.
 *
 * `topicRoutes` answers `PUT` and `GET` on the path
 * `/v1/accounts/{account}/topics/{topic}`. A `PUT` request needs an operator
 * credential, and a `GET` request needs the connection token of the account
 * of the path. The routes hold no state of their own.
 *
 * `messageExpiry` gives the expiry time of a message from the settings of its
 * topic and the time to live of its sender.
 *
 * The largest lifetime of a topic is `maxTtlSeconds`, and the lifetime of a
 * message on a topic without settings is `defaultTtlSeconds`: the settings
 * `MESSAGE_MAX_TTL_SECONDS` and `MESSAGE_DEFAULT_TTL_SECONDS` of the
 * configuration, which default to 7 days and 24 hours (MSG-22, MSG-23).
 */

import type { verifyOperatorRequest } from "../auth/operator.ts";
import type { TokenCheck } from "../auth/tokens.ts";
import { DEFAULT_MESSAGE_DEFAULT_TTL_SECONDS, DEFAULT_MESSAGE_MAX_TTL_SECONDS } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { RecordStore } from "../store/records.ts";

export interface TopicSettings {
  account: string;
  topic: string;
  ttlSeconds: number;
}

export interface TopicStore {
  set(settings: TopicSettings): Promise<Outcome<void>>;
  get(account: string, topic: string): Promise<Outcome<TopicSettings>>;
}

/** The kind of the record of topic settings in the record store. */
const RECORD_KIND = "topic-setting";

/** The smallest lifetime of a topic: one second. */
const MIN_TTL_SECONDS = 1;

/** The path of the settings of one topic of an account. */
const TOPIC_PATH = "/v1/accounts/{account}/topics/{topic}";

/**
 * The check of the operator credential that the routes call.
 *
 * The routes take the type of `verifyOperatorRequest`, which also needs the
 * configuration, the clock and the list of used nonces. The routes hold none
 * of the three, so the caller passes the check bound to them, for example
 * `(request, body) => verifyOperatorRequest(request, body, config, clock, nonces)`.
 */
type OperatorCheck = (request: Request, body: string) => Promise<Outcome<string>>;

/** The identifier of the record of topic settings. */
function recordId(account: string, topic: string): string {
  return `${encodeURIComponent(account)}/${encodeURIComponent(topic)}`;
}

/** The settings of the text of a record, or `null` if the text is not such a record. */
function parseSettings(value: string, maxTtlSeconds: number): TopicSettings | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { account, topic, ttlSeconds } = parsed as Record<string, unknown>;
  if (typeof account !== "string" || typeof topic !== "string" || !isLifetime(ttlSeconds, maxTtlSeconds)) return null;
  if (account === "" || topic === "") return null;
  return { account, topic, ttlSeconds };
}

/** Tells whether a value is a lifetime that the gateway keeps: a whole number of seconds from 1 to `maxTtlSeconds`. */
function isLifetime(value: unknown, maxTtlSeconds: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_TTL_SECONDS && value <= maxTtlSeconds;
}

function invalidNames(): Failure {
  return failure("invalid", "The account and the topic of topic settings must not be empty.");
}

/**
 * Opens the store of the topic settings over a record store.
 *
 * The settings are written before `set` answers, so a restart of the gateway
 * keeps them. `get` gives the failure `not_found` if the account has no
 * settings for the topic.
 *
 * The largest lifetime that the store keeps is `maxTtlSeconds`, which is 7
 * days when the caller passes none.
 */
export function openTopicStore(
  records: RecordStore,
  maxTtlSeconds: number = DEFAULT_MESSAGE_MAX_TTL_SECONDS,
): TopicStore {
  return {
    async set(settings: TopicSettings): Promise<Outcome<void>> {
      if (settings.account === "" || settings.topic === "") return invalidNames();
      if (!isLifetime(settings.ttlSeconds, maxTtlSeconds)) {
        return failure("invalid", `The lifetime of a topic is a whole number of seconds from 1 to ${maxTtlSeconds}.`);
      }
      return records.write(RECORD_KIND, recordId(settings.account, settings.topic), JSON.stringify(settings));
    },

    async get(account: string, topic: string): Promise<Outcome<TopicSettings>> {
      if (account === "" || topic === "") return invalidNames();
      const read = await records.read(RECORD_KIND, recordId(account, topic));
      if (!read.ok) {
        if (read.kind === "failure" && read.reason === "not_found") {
          return failure("not_found", "There are no settings for this topic.");
        }
        return read;
      }
      const settings = parseSettings(read.value, maxTtlSeconds);
      if (settings === null || settings.account !== account || settings.topic !== topic) {
        return failure("corrupt", "A topic-setting record of the data directory is not a topic-setting record.");
      }
      return success(settings);
    },
  };
}

/**
 * Adds the routes of the topic settings of an account to a router.
 *
 * `PUT /v1/accounts/{account}/topics/{topic}` needs a valid operator
 * credential and the body `{"ttl_seconds": 3600}`. It answers with status 200
 * and the object `{"account", "topic", "ttl_seconds"}`. A lifetime above
 * 604800 seconds gets status 400.
 *
 * `GET` of the same path needs the connection token of the account of the
 * path and answers with the same object, or with status 404 if the account
 * has no settings for the topic.
 *
 * A request without its credential gets status 401 and changes and reads
 * nothing. `operator` is the check of the operator credential bound to its
 * configuration, its clock and its list of used nonces.
 *
 * The largest lifetime that the route accepts is `maxTtlSeconds`, which is 7
 * days when the caller passes none.
 */
export function topicRoutes(
  router: Router,
  store: TopicStore,
  check: TokenCheck,
  operator: typeof verifyOperatorRequest,
  maxTtlSeconds: number = DEFAULT_MESSAGE_MAX_TTL_SECONDS,
): void {
  const verify = operatorCheck(operator);

  router.add("PUT", TOPIC_PATH, async (request, params) => {
    const account = params.account ?? "";
    const topic = params.topic ?? "";
    const body = await request.text();
    if (!(await verify(request, body)).ok) {
      return problem(401, "Unauthorized", "The request has no valid operator credential.");
    }
    const lifetime = parseLifetime(body, maxTtlSeconds);
    if (!lifetime.ok) {
      return lifetime.kind === "failure" && lifetime.reason !== "invalid"
        ? problem(400, "Invalid lifetime", lifetime.message)
        : problem(400, "Bad Request", lifetime.kind === "failure" ? lifetime.message : lifetime.cause);
    }
    const settings: TopicSettings = { account, topic, ttlSeconds: lifetime.value };
    const written = await store.set(settings);
    if (!written.ok) return storeFailure(written, "The settings of the topic cannot be written.");
    return json(200, settingsAnswer(settings));
  });

  router.add("GET", TOPIC_PATH, async (request, params) => {
    const account = params.account ?? "";
    const topic = params.topic ?? "";
    const claims = await check(request);
    if (!claims.ok || claims.value.subject !== account) {
      return problem(401, "Unauthorized", "The credential of the account is absent or not valid.");
    }
    const settings = await store.get(account, topic);
    if (!settings.ok) {
      if (settings.kind === "failure" && settings.reason === "not_found") {
        return problem(404, "Not Found", "There are no settings for this topic.");
      }
      return storeFailure(settings, "The settings of the topic cannot be read.");
    }
    return json(200, settingsAnswer(settings.value));
  });
}

/**
 * Gives the expiry time of a message that the gateway accepts at the time
 * `now` (MSG-23, MSG-24).
 *
 * The lifetime of the message is the lifetime of its topic, or
 * `defaultTtlSeconds` for a topic without settings, or the time to live of
 * the sender if that is shorter. The expiry time is never before `now`: a
 * time to live that is not positive gives `now`. `defaultTtlSeconds` is 24
 * hours when the caller passes none.
 */
export function messageExpiry(
  settings: TopicSettings | null,
  ttlSeconds: number | null,
  now: number,
  defaultTtlSeconds: number = DEFAULT_MESSAGE_DEFAULT_TTL_SECONDS,
): number {
  const lifetime = settings === null ? defaultTtlSeconds : settings.ttlSeconds;
  const shorter = ttlSeconds === null ? lifetime : Math.min(lifetime, ttlSeconds);
  // A value that is not a number is no time to live, and a negative one has ended.
  return now + (Number.isNaN(shorter) ? 0 : Math.max(0, shorter));
}

/**
 * Reads the lifetime from the text of the body of a request.
 *
 * The body is a JSON object with the key `ttl_seconds`. A body that is not
 * such an object gives the failure `invalid`, a lifetime above `maxTtlSeconds`
 * gives the failure `too_long`, and a lifetime below 1 second gives the
 * failure `too_short`.
 */
function parseLifetime(text: string, maxTtlSeconds: number): Outcome<number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalidBody();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return invalidBody();
  const { ttl_seconds: ttlSeconds } = parsed as Record<string, unknown>;
  if (typeof ttlSeconds !== "number" || !Number.isSafeInteger(ttlSeconds)) return invalidBody();
  if (ttlSeconds > maxTtlSeconds) return failure("too_long", `The lifetime of a topic is at most ${largestLifetime(maxTtlSeconds)}.`);
  if (ttlSeconds < MIN_TTL_SECONDS) return failure("too_short", "The lifetime of a topic is at least 1 second.");
  return success(ttlSeconds);
}

/**
 * The largest lifetime as a problem document names it: in days when it is a
 * whole number of days, and in seconds otherwise.
 */
function largestLifetime(maxTtlSeconds: number): string {
  if (maxTtlSeconds % 86400 !== 0) return `${maxTtlSeconds} seconds`;
  const days = maxTtlSeconds / 86400;
  return days === 1 ? "1 day" : `${days} days`;
}

function invalidBody(): Failure {
  return failure("invalid", "The body of the request is not a JSON object with a whole number ttl_seconds.");
}

/** The answer to a request whose store operation failed. */
function storeFailure(outcome: Outcome<unknown>, detail: string): Response {
  if (outcome.kind === "failure" && outcome.reason === "invalid") {
    return problem(400, "Bad Request", outcome.message);
  }
  return problem(500, "Internal Server Error", detail);
}

/**
 * Gives the check of the operator credential that the routes call.
 *
 * A function that takes more than the request and the body would get no
 * configuration, so the routes refuse it when they are added to the router.
 */
function operatorCheck(operator: typeof verifyOperatorRequest): OperatorCheck {
  if (operator.length > 2) {
    throw new Error(
      "The operator check of the topic routes takes the request and the body, bound to its configuration, its clock and its list of nonces.",
    );
  }
  return operator as OperatorCheck;
}

/** The settings of a topic as the answer of a request gives them. */
function settingsAnswer(settings: TopicSettings): Record<string, unknown> {
  return { account: settings.account, topic: settings.topic, ttl_seconds: settings.ttlSeconds };
}

/** An answer with a JSON object. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
