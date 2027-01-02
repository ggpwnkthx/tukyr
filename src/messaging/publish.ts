/**
 * The publish request of a sender over HTTP.
 *
 * A service sends a publish request with an HTTP `POST` request to the path
 * `/v1/messages`. The request carries the recipient, the channel, the topic,
 * the application message, the time to live, the display text and the
 * idempotency key. This module checks the request, gives the message its
 * identifier and its sequence number, and queues one pending event for each
 * member of the group of the message. The gateway holds no key of a group: it
 * stores the text of the application message as the sender sent it.
 *
 * ## The route
 *
 * `publishRoutes` adds the route `POST /v1/messages` to a router, with the
 * services that `publishRequestServices` builds over the stores. A request
 * with another method gets status 405 from the router, and a request of
 * another path gets status 404. The route answers in this order, and the
 * first check that fails gives its status:
 *
 * | Check | Status |
 * | --- | --- |
 * | the connection token is absent or not valid | 401 |
 * | the body, the recipient, the topic or the channel is not valid | 400 |
 * | the sender has sent 120 publish requests in the last minute | 429 |
 * | the application message is larger than the largest message of the gateway | 413 |
 * | the token names no device of its account and no rule permits the service | 403 |
 * | a service sends on a channel other than `service` | 403 |
 * | a device message goes to another account, or has no grant, or no rule and no grant permit the service | 403 |
 * | the account of the recipient is revoked | 403 |
 * | there is no unbroken group for the channel, the sender and the recipient | 409 |
 * | the sender is not a member of the group | 403 |
 * | the recipient account has no registered device | 404 |
 * | the idempotency key of the sender belongs to another application message | 409 |
 * | the message is accepted | 202 |
 *
 * A request without a valid connection token gets
 * `problem(401, "Unauthorized", "The connection token is absent or not valid.")`,
 * and a request of a service that no rule of the publish policy permits gets
 * `problem(403, "Forbidden", "No rule permits this service, account and topic.")`.
 *
 * ## The steps of a publish request
 *
 * `acceptCheckedPublishRequest` does every step that follows the reading of the
 * request and the finding of its member, for a publish request over HTTP and
 * for a `publish` frame alike: the limit, the size of the application message,
 * the policy of a service, the revocation of the recipient, the channel, the
 * idempotency key, the acceptance and the grants. It takes the request that
 * `checkPublishRequest` read, the member, the account of the member and the
 * stores, and it gives the identifier and the sequence number of the message.
 *
 * A failure of one of these steps has the reason of the code of table 4 of the
 * messaging specification: `bad_request`, `forbidden`, `not_found`, `conflict`,
 * `too_large` or `rate_limited`. A failure of a store is given as it is, and
 * the route answers it with status 500.
 *
 * ## The idempotency key and the rate limit
 *
 * The sender of the key and of the limit is the member that sends the message,
 * as `checkChannel` names it: `service:<account>` or `<account>/<deviceId>`. A
 * key belongs to one sender, and a request without a key is a new message every
 * time.
 *
 * The limiter is asked first, before the policy and before any store is read,
 * so that every request of a sender is counted: a request that is refused and a
 * request that repeats a key are counted like a request that is accepted. A
 * sender that sent 120 requests in the minute that ends at its request gets the
 * failure `rate_limited`, which the route answers with
 * `problem(429, "Too many requests", "The sender exceeds 120 publish requests per minute.")`,
 * and the refused request is not counted.
 *
 * The function looks for the key of a request after every check of the request
 * and before it accepts the message, so that a repeated request that is not
 * permitted any more gets the failure of the check that refuses it.
 *
 * | The key of the sender | The outcome |
 * | --- | --- |
 * | the store has no record of the key | the message is accepted, and the key is kept with the identifier and the sequence number of the message |
 * | the record belongs to the same application message and its lifetime is not over | the identifier and the sequence number of the first message, and no new message |
 * | the record belongs to another application message and its lifetime is not over | `failure("conflict", "The idempotency key belongs to another message.")` |
 * | the lifetime of the record is over | the message is accepted, and the record of the key is replaced |
 *
 * The digest of the record is the digest of the application message alone, as
 * the card M2-S2-T07 says: a repeated key with the same application message
 * gives the first message, whatever the other fields of the request are. The
 * record of a key holds the sequence number of the first message, so that the
 * answer to a repeated key keeps that number after the record of the message is
 * gone.
 *
 * A key is kept for one hour after its first use, and the time is the time of
 * the clock of the gateway. The function removes the keys whose hour is over at
 * most once a minute, when it gets a request with a key, and a failure of that
 * removal changes no outcome. The time of the last removal belongs to the store
 * of the keys, so that the route and a `publish` frame share it.
 *
 * The requests of one sender and one key take their turn, so that a request
 * that a sender repeats while the gateway still accepts the first one waits for
 * the first one and gets its identifier: the turn holds the lookup of the key,
 * the acceptance of the message and the keeping of the key.
 *
 * A message is accepted before its key is kept. A failure of the store of the
 * keys after the acceptance does not change the outcome: the message is
 * accepted, and the key is lost.
 * ## The channel, the grant and the group
 *
 * `checkChannel` checks the channel of a message, the permission of its sender
 * and the group of its recipient, and it gives the identifier of the group of
 * the message. It reads the grants, the groups and the devices, and it writes
 * nothing: no grant and no record of the queue is created by the check. The
 * route asks the store of the revocations before it calls `checkChannel`, so
 * that a revoked recipient gets status 403 and never status 409 or 404. A
 * caller of `checkChannel` that passes the store of the revocations gets the
 * same answer from the function itself.
 *
 * A service that sends on a channel other than `service` gets
 * `failure("forbidden", "A service sends only on the channel service.")`. The
 * verification of MSG-8 in `docs/specs/messaging/messaging.md` wants status
 * 403 for such a message, where the card M2-S2-T06 says `bad_request` (400):
 * the specification decides, as it does for the topic rule of the card
 * M2-S2-T05, so the failure is `forbidden`.
 *
 * The `sender` of `checkChannel` names both the account and the member of the
 * sender, because the stores cannot tell which account a bare device
 * identifier belongs to: a client device is `<account>/<deviceId>` and a
 * service is `service:<account>`, the member of its session. The member of a
 * connection token over HTTP is `publishSender`, so the route passes
 * `<account>/<deviceId>` for a client device.
 *
 * A message between two accounts needs the grant of the recipient for the
 * account of the sender. When the gateway accepts such a message, `markReplied`
 * sets that grant to `replied` and sets the grant of the recipient in the
 * store of the sender to `replied` when it is absent or `granted`, so that
 * the recipient can answer.
 *
 * The group of a message is read by `checkChannel` before the messages of the
 * group take their turn, and a commit can remove the sender in between.
 * `acceptPublishRequest` reads the group again inside the turn and checks the
 * membership again with the rule of `isGroupMember` of `src/groups/groups.ts`:
 * a sender that is no member gets `forbidden`, and nothing is written.
 *
 * ## The topic of a message
 *
 * A topic has 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`.
 * This rule is narrower than the rule of the build card M2-S2-T05, which
 * names printable characters: the verification of MSG-4 in
 * `docs/specs/messaging/messaging.md` sends the topic `Alerts!` and wants
 * status 400, and the specification decides. `checkPublishRequest` and
 * `acceptPublishRequest` use the same rule.
 *
 * ## The size of a message
 *
 * The size of an application message is the length of its base64url text. A
 * text of more than `maxChars` characters gets
 * `problem(413, "Content Too Large", "The application message is too large.")`,
 * the status of the code `too_large` of table 4 of the specification.
 *
 * ## A revoked account
 *
 * The gateway accepts no message for a revoked account (GTW-30). After the
 * checks of the request and the check of the publish policy, and before the
 * group of the message is looked for, `acceptPublishRequest` asks the store
 * of the revocations whether the account of the recipient is revoked. A
 * revoked recipient gets
 * `problem(403, "Forbidden", "The account of the recipient is revoked.")`, and
 * a store that cannot tell whether the account is revoked gives status 500:
 * the gateway accepts nothing when it cannot tell. The sender is not checked
 * here, because the check of the connection token refuses the token of a
 * revoked account (`src/auth/revoked.ts`).
 *
 * ## The member of a connection token
 *
 * For an account, the member of a publish request is a client device of the
 * account of the connection token: the device whose key package has the
 * signature key of the `cnf.jkt` claim of the token. `publishSender` finds
 * that device: it reads the key packages of the account from the record store
 * and tells whether one of them has the signature key of the claim. A token
 * whose `cnf.jkt` names no device of its account is the token of a service,
 * whose member is `service:<account>`, and the route then asks the publish
 * policy: a token that names no device and that no rule permits gets status
 * 403.
 *
 * ## The group of a message
 *
 * The group of a message is the unbroken group of the key that its channel,
 * the account of its sender and its recipient give: `device/<account>/`,
 * `conversation/<account>/<recipient>/` with the two accounts in the order of
 * their texts, or `service/<account>/<service>`, where the service is the
 * account of the token of a service that sends and the recipient of a device
 * that sends to a service.
 *
 * ## The record of a message
 *
 * One accepted message is one record of the `RecordStore` with the kind
 * `message` and the identifier `<groupId>/<messageId>`. The value of the
 * record is the JSON text of a `MessageRecord`: it holds the text of the
 * application message and no key of the group. The message is an event of its
 * group, so the event log numbers it, and one pending event is written for
 * each member of the group. The identifier of a message is a UUID of version
 * 7, and its sequence number is the next number of its group and topic.
 *
 * The record holds the display text of the message as well, when its sender
 * gave one: the push fallback reads it for the message alert of the message
 * (PSH-18). A message without a display text has no such key, so the record
 * of a message of today keeps its form, and a record that was written before
 * the key existed is read like a record of a message without a display text.
 * The display text is in no other record: it goes when the record of the
 * message goes, which is when the last pending event of the message leaves
 * the queue.
 *
 * The record holds the account of the sender as well: the push fallback reads
 * it for the block of the sender (MSG-50), which must hold when the sender is
 * no member of the group any more. A record that was written before the key
 * existed has none and is read like a record whose account of the sender is
 * found in the records of the group.
 *
 * ## The route over the services
 *
 * `publishRoutes` takes its steps from a `PublishServices`: `check` reads the
 * request, `accept` accepts it and gives the record of its message, and
 * `alerts` requests the push notifications of the message. The route checks
 * the connection token, calls `check` and `accept`, starts `alerts` for a
 * message that was accepted and answers with `publishAnswer` without waiting
 * for the alerts. It passes the account of the connection token to `accept`
 * as the sender.
 *
 * `publishRequestServices` builds the services of the gateway over the
 * stores: its `check` is `checkPublishRequest`, its `accept` finds the member
 * of the connection token with `publishSender` and accepts the message with
 * the steps of `acceptCheckedPublishRequest`, and its `alerts` is the hook of
 * the push fallback, which it calls for a new message only.
 *
 * ## The `publish` frame
 *
 * `publishFrameHandler` gives the `FrameTable` its handler of the type
 * `publish`. The frame carries the keys of the body of a publish request and,
 * in addition, `request_id` and `epoch`, and it may carry `group_id`:
 *
 * | Key | Value |
 * | --- | --- |
 * | `request_id` | The identifier of the request, which the answer carries. |
 * | `epoch` | The epoch of the group that the message was encrypted for. |
 * | `group_id` | The identifier of the group of the message, when the frame names it. |
 * | `recipient`, `channel`, `topic`, `message` | The keys of the body of a publish request. |
 * | `ttl_seconds`, `display_text`, `idempotency_key` | The optional keys of the body of a publish request. |
 *
 * The sender is the member of the `Session`, and no key of the frame names
 * it. A key of the frame that this table does not name is not read. The
 * handler reads the frame with the rules of the body of a publish request,
 * and then accepts its message with the steps of
 * `acceptCheckedPublishRequest`, which runs `checkChannel` with the member of
 * the session as sender. The first check that fails gives an `error` frame
 * with the code and the status of table 4 of the messaging specification:
 *
 * | Check | Code and status |
 * | --- | --- |
 * | the frame is not a `publish` frame, or its request identifier, epoch, recipient, topic, channel, application message, time to live, display text or idempotency key is not valid | `bad_request`, 400 |
 * | the sender has sent 120 publish requests in the last minute | `rate_limited`, 429 |
 * | the application message is larger than `maxChars` characters | `too_large`, 413 |
 * | the channel, the grant, the group, the membership or the device of the recipient fails its check | the code of the check |
 * | the group of the channel, the sender and the recipient is not the group that the frame names | `conflict`, 409 |
 * | the idempotency key of the sender belongs to another application message | `conflict`, 409 |
 * | the epoch of the message is not the epoch of the group | `conflict`, 409 |
 * | a store fails | the reason of the failure, 500 |
 *
 * A frame that is not valid is read before the limiter, like the body of a
 * request, and it is not counted. Every frame that was read is counted by
 * the limiter, whatever the answer is. A frame that repeats an idempotency
 * key with the same application message gets the identifier and the sequence
 * number of the first message before the group is read again, so the answer
 * is the first message even when a commit moved the epoch of the group on
 * since the first message.
 *
 * The epoch of the frame is checked inside the turn of the group, with the
 * record of the group that the acceptance reads there: a commit that ends the
 * epoch before the message takes its turn refuses the message with
 * `conflict`, and nothing is written for it. The handler stores the
 * application message with `storeApplicationMessage` before the first record
 * of the message is written, and the acceptance writes the record of the kind
 * `message`, the event of the group and one pending event for each member.
 * An accepted frame is answered with a `published` frame.
 *
 * The handler answers every rejected frame with an `error` frame and closes
 * no session. A check whose outcome is an `Unknown` is given as it is, and
 * the caller of the `FrameTable` closes the session.
 *
 * ## The message of a chat
 *
 * A `publish` frame with the channel `chat` names a chat in place of a
 * recipient: it carries `group_id` and no `recipient`. The channel `chat`
 * belongs to the frame alone. A publish request over HTTP with that channel
 * gets `failure("bad_request", "The group is not a chat.")`.
 *
 * The checks of such a frame run in this order, and the first one that fails
 * gives its failure:
 *
 * | Check | Failure |
 * | --- | --- |
 * | the frame has no `group_id`, or it has a `recipient`, or its topic, application message, time to live, display text or idempotency key is not valid | `bad_request` |
 * | the sender sent 120 publish requests in the last minute | `rate_limited` |
 * | the application message is larger than `maxChars` characters | `too_large` |
 * | the sender is a service | `forbidden`: `A service sends only on the channel service.` |
 * | there is no group of the identifier, or the sender is no member of the chat | `forbidden`: `The sender is not a member of the chat.` |
 * | the group of the identifier is not a chat | `bad_request`: `The group is not a chat.` |
 * | the post policy is `admins` and the sender is no admin | `forbidden`: `Only an admin sends messages in this chat.` |
 * | the idempotency key of the sender belongs to another application message | `conflict` |
 * | the chat is broken | `conflict`: `There is no group for this channel, sender and recipient.` |
 * | the epoch of the message is not the epoch of the chat | `conflict` |
 *
 * A group that the store does not hold and a chat of other accounts give the
 * same answer: the gateway tells a stranger nothing about a chat.
 *
 * A member of a chat is a member of its group whose account is in the record
 * of the chat and did not leave it. The group, the record of the chat, the
 * membership and the post policy are read again inside the turn of the group,
 * as the group and the epoch are for every other channel.
 *
 * The message of a chat has no recipient: the recipient of its record is the
 * empty text, its lifetime is the time to live of the frame or the default
 * lifetime, whichever is shorter, and no device outside the group gets an
 * offline alert. The members of a revoked account get no event of the
 * message. A block stops the push notifications for the account that set it,
 * as it does for every other message.
 *
 * ## The alerts of a message
 *
 * The alerts of a message are started for a message that was newly accepted,
 * and the answer of the route and of the frame does not wait for them: a
 * push service can take 31 seconds to answer. A hook of the alerts that
 * rejects or that throws changes no answer, and its rejection is caught.
 *
 * ## The copy of a message
 *
 * The record of the kind `message` and the event of the group hold the text
 * of an application message, like the record of the kind `application-message`
 * does. `droppingMessageCopies` of `src/groups/messages.ts` removes the three
 * records when the last pending event of the message leaves the queue, so a
 * wiring passes the store of that function to the code that takes a pending
 * event out of the queue. A message that gets no pending event at all is
 * dropped inside the turn of its group, as soon as it is accepted.
 *
 * The module writes no line to a log, and no device token leaves the device
 * store.
 */

import type { TokenCheck, TokenClaims } from "../auth/tokens.ts";
import { openChatStore, type ChatRecord, type ChatStore } from "../chats/chats.ts";
import type { Clock } from "../clock.ts";
import {
  DEFAULT_IDEMPOTENCY_KEY_LIFETIME_SECONDS,
  DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS,
  DEFAULT_MESSAGE_DEFAULT_TTL_SECONDS,
  DEFAULT_MAX_IDEMPOTENCY_KEY_CHARACTERS,
  DEFAULT_PUBLISH_REQUESTS_PER_MINUTE,
  type PublishPolicy,
} from "../config.ts";
import { openEventLog } from "../groups/events.ts";
import { withGroupLock, type GroupRecord, type GroupStore } from "../groups/groups.ts";
import { dropCopiesWhenLast, storeApplicationMessage } from "../groups/messages.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { FrameHandler } from "../session/frames.ts";
import type { Session } from "../session/handshake.ts";
import type { DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import type { RevocationStore } from "../store/revocations.ts";
import type { GrantStore } from "./grants.ts";
import { keyExpired, messageDigest, parseIdempotencyRecord, type IdempotencyStore } from "./idempotency.ts";
import type { RateLimiter } from "./ratelimit.ts";
import { addPendingEvent, nextSequence, type PendingEvent } from "./queue.ts";
import { messageExpiry, type TopicSettings, type TopicStore } from "./topics.ts";

export interface PublishRequest {
  recipient: string;
  channel: string;
  topic: string;
  message: string;
  ttlSeconds: number | null;
  displayText: string | null;
  idempotencyKey: string;
}

export interface MessageRecord {
  id: string;
  sender: string;
  /**
   * The account or the service that the message was sent to.
   *
   * A message of a chat is sent to the chat and has no recipient: its
   * recipient is the empty text, which names no account and no service.
   */
  recipient: string;
  channel: string;
  groupId: string;
  topic: string;
  sequence: number;
  expiresAt: number;
  message: string;
  /**
   * The display text that the sender gave for the push notification of the
   * message (PSH-18).
   *
   * The member is optional: a message whose sender gave no display text has
   * no such key in its record, and a record that was written before this
   * member existed has none either. A reader takes a missing key for a
   * message without a display text.
   */
  displayText?: string | null;
  /**
   * The account of the sender of the message, which the push fallback reads
   * for the block of the sender (MSG-50).
   *
   * The member is optional: a record that was written before this member
   * existed has no such key, and a reader takes a missing key for an account
   * that it must find in the records of the group.
   */
  senderAccount?: string;
}

/**
 * The limits of a publish request that the configuration sets.
 *
 * A wiring passes them in `PublishStores.limits`; a store without limits gets
 * the numbers of the specifications.
 */
export interface PublishLimits {
  /** The characters of a display text (PSH-21). */
  maxDisplayTextCharacters: number;
  /** The characters of an idempotency key. */
  maxIdempotencyKeyCharacters: number;
  /** The seconds a key is kept after its first use: one hour (MSG-19). */
  idempotencyKeyLifetimeSeconds: number;
  /** The seconds a message lives on a topic without settings: 24 hours (MSG-23). */
  messageDefaultTtlSeconds: number;
}

/** The limits of the specification: 128 characters, one hour and 24 hours. */
export const DEFAULT_PUBLISH_LIMITS: PublishLimits = Object.freeze({
  maxDisplayTextCharacters: DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS,
  maxIdempotencyKeyCharacters: DEFAULT_MAX_IDEMPOTENCY_KEY_CHARACTERS,
  idempotencyKeyLifetimeSeconds: DEFAULT_IDEMPOTENCY_KEY_LIFETIME_SECONDS,
  messageDefaultTtlSeconds: DEFAULT_MESSAGE_DEFAULT_TTL_SECONDS,
});

/**
 * The stores, the largest message and the clock that the acceptance of a
 * publish request reads.
 *
 * Every member is required: a wiring that forgets the store of the
 * revocations, the grants, the idempotency keys, the limiter or the largest
 * message does not compile. Only `limits` is optional: without it the limits
 * of the specification apply.
 */
export interface PublishStores {
  policy: PublishPolicy;
  devices: DeviceStore;
  groups: GroupStore;
  records: RecordStore;
  topics: TopicStore;
  revocations: RevocationStore;
  /** The grants of the accounts. */
  grants: GrantStore;
  clock: Clock;
  /** The idempotency keys of the senders. */
  idempotency: IdempotencyStore;
  /** The limiter of the publish requests of a sender. */
  limiter: RateLimiter;
  /**
   * The largest number of characters of the base64url text of an application
   * message: the `maxChars` that the wiring passes to `publishHandler` of
   * `src/groups/messages.ts` for the `publish` frame.
   */
  maxChars: number;
  /**
   * The limits of the texts of a request, of the lifetime of an idempotency
   * key and of the lifetime of a message on a topic without settings, which
   * default to the numbers of the specifications.
   *
   * The lifetime here is the lifetime that the lookup of a key reads. The
   * store of the idempotency keys takes the same number for its sweep.
   */
  limits?: PublishLimits;
}

/** The path of the publish request. */
const PATH = "/v1/messages";

/** The kind of the record of a message in the record store. */
const MESSAGE_RECORD_KIND = "message";

/** The kind of the record of a key package in the record store. */
const KEY_PACKAGE_RECORD_KIND = "key-package";

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The channels of a message that names a recipient: the kinds of groups. */
const CHANNELS: ReadonlySet<string> = new Set(["device", "service", "conversation"]);

/** The channel of a message that names a chat in place of a recipient, and the kind of the group of a chat. */
const CHAT_CHANNEL = "chat";

/** The seconds between two removals of the idempotency keys whose lifetime is over. */
const KEY_SWEEP_INTERVAL_SECONDS = 60;

/** The status of every code of table 4 of the messaging specification. */
const CODE_STATUS: ReadonlyMap<string, number> = new Map([
  ["bad_request", 400],
  ["unauthorized", 401],
  ["forbidden", 403],
  ["not_found", 404],
  ["conflict", 409],
  ["too_large", 413],
  ["rate_limited", 429],
]);

/** The status of a check that failed because of a store: no code of table 4 names it. */
const STORE_FAILURE_STATUS = 500;

/** The requests of one sender and one idempotency key that wait for the request before them. */
const keyTurns = new Map<string, Promise<void>>();

/** The time of the last removal of the keys whose lifetime is over, for each store of idempotency keys. */
const lastSweeps = new WeakMap<IdempotencyStore, number>();

/** The largest number of characters of a recipient. */
const MAX_TEXT_LENGTH = 128;

/** A topic: 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. */
const TOPIC = /^[A-Za-z0-9._-]{1,128}$/;

/** The characters of a base64url text: letters, digits, `_` and `-`, without padding. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Reads the publish request of the body of an HTTP request and checks it.
 *
 * The body is a JSON object with the keys `recipient`, `channel`, `topic` and
 * `message`, and the optional keys `ttl_seconds`, `display_text` and
 * `idempotency_key`. A key that the body does not hold, or holds as `null`,
 * gives `null` for the time to live and for the display text, and the empty
 * text for the idempotency key. A key that this module does not know is not
 * read.
 *
 * The checks run in this order, and the first one that fails gives a failure
 * of the reason `bad_request`:
 *
 * | Check | Message of the failure |
 * | --- | --- |
 * | the body is not a JSON object with the four texts | `The body of the request is not a publish request.` |
 * | the recipient is empty, holds the character `/`, is longer than 128 characters or holds a control character | `The recipient, the topic or the channel is not valid.` |
 * | the topic is not 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-` | `The recipient, the topic or the channel is not valid.` |
 * | the channel is not `device`, `service` or `conversation` | `The recipient, the topic or the channel is not valid.` |
 * | the channel is `chat`, which belongs to the `publish` frame alone | `The group is not a chat.` |
 * | the application message is not a base64url text | `The application message is not valid.` |
 * | the time to live is not a whole number of seconds | `The time to live is not valid.` |
 * | the display text is longer than 128 characters | `The display text is not valid.` |
 * | the idempotency key is not 1 to 128 printable characters | `The idempotency key is not valid.` |
 *
 * The function reads the body of the request and no store, and it writes
 * nothing. It takes the claims of the connection token, the device store and
 * the group store of the gateway: the member of the token and the group of
 * the message are found after this check, by `publishSender` and by
 * `acceptPublishRequest`. A device record holds the identifiers of the key
 * packages of a device and not their signature keys, so the member of a token
 * cannot be found with the device store alone.
 *
 * The `limits` are the limits of the display text and of the idempotency key,
 * which default to 128 characters.
 */
export async function checkPublishRequest(
  request: Request,
  claims: TokenClaims,
  devices: DeviceStore,
  groups: GroupStore,
  limits: PublishLimits = DEFAULT_PUBLISH_LIMITS,
): Promise<Outcome<PublishRequest>> {
  return readRequest(request, limits);
}

/**
 * Finds the member of a connection token.
 *
 * The member is the device of the account of the token whose key package has
 * the signature key of the `cnf.jkt` claim: the device identifier of that
 * device, which the device store holds as a device of the account. A key
 * package whose device is not a registered device of the account names no
 * device.
 *
 * A token whose `cnf.jkt` names no device of its account is the token of a
 * service: the member is `service:<account>`. The function does not tell
 * whether a rule permits that service, so a caller asks the publish policy.
 *
 * The function reads the records of the key packages of the account from the
 * record store, because the device record holds the identifiers of the key
 * packages and not their signature keys. A record of the kind `key-package`
 * that is not a key package record gives the failure `corrupt`, and a failure
 * of a store is given as it is. The function writes nothing.
 */
export async function publishSender(claims: TokenClaims, devices: DeviceStore, records: RecordStore): Promise<Outcome<string>> {
  const account = claims.subject;
  if (!isName(account)) return invalidToken();

  const ids = await records.list(KEY_PACKAGE_RECORD_KIND);
  if (!ids.ok) return ids;
  for (const id of ids.value) {
    if (!id.startsWith(`${account}/`)) continue;
    const read = await records.read(KEY_PACKAGE_RECORD_KIND, id);
    if (!read.ok) {
      // A key package that went between the list and the read names no device.
      if (read.kind === "failure" && read.reason === "not_found") continue;
      return read;
    }
    const item = parseKeyPackage(read.value);
    if (item === null || item.account !== account || `${item.account}/${item.id}` !== id) {
      return failure("corrupt", "A key-package record of the data directory is not a key-package record.");
    }
    if ((await thumbprint(item.signatureKey)) !== claims.jkt) continue;

    const device = await devices.read(`${account}/${item.deviceId}`);
    if (!device.ok) {
      // The key package names a device that is not registered to the account.
      if (device.kind === "failure" && device.reason === "not_found") continue;
      return device;
    }
    if (device.value.account !== account || device.value.deviceId !== item.deviceId) continue;
    return success(device.value.deviceId);
  }
  return success(`${SERVICE_MEMBER}${account}`);
}

/**
 * Checks the channel of a message, the permission of its sender and the group
 * of its recipient, and gives the identifier of the group of the message.
 *
 * The `sender` names the account and the member of the sender: a client
 * device is `<account>/<deviceId>`, whose member is the device identifier,
 * and a service is `service:<account>`, whose member is `service:<account>`.
 * A sender of another form gets `failure("invalid", "The sender of a message
 * is service:<account> or <account>/<deviceId>.")`, and a channel that is not
 * `device`, `service` or `conversation` gets the failure `bad_request` of an
 * invalid channel.
 *
 * The `revocations` is the store of the revocations. A caller that passes it
 * gets the failure `revoked` of a revoked recipient, and the failure of a
 * store that cannot tell, before the group, the member and the device are
 * looked for. A caller that passes no store checks the revocation itself
 * before it calls the function, as the route does.
 *
 * The checks run in this order, and the first one that fails gives its
 * failure:
 *
 * | Check | Failure |
 * | --- | --- |
 * | a service sends on a channel other than `service` | `forbidden`: `A service sends only on the channel service.` |
 * | a message on the channel `device` goes to another account than the account of the sender | `forbidden`: `A device message goes only to its own account.` |
 * | a message on the channel `conversation` has no grant of the recipient for the account of the sender in the state `granted` or `replied` | `forbidden`: `The recipient has no grant for this sender.` |
 * | a message on the channel `service` has no rule of the policy and no grant of the account for the service | `forbidden`: `No rule and no grant permit this service.` |
 * | the account of the recipient is revoked | `revoked`: `The account of the recipient is revoked.` |
 * | there is no unbroken group of the channel, the sender and the recipient | `conflict`: `There is no group for this channel, sender and recipient.` |
 * | the sender is not a member of the group | `forbidden`: `The sender is not a member of the group.` |
 * | the recipient account has no registered device | `not_found`: `The recipient has no registered device.` |
 *
 * A service that sends on the channel `service` needs a rule of the policy
 * for the service, the recipient and the topic: a grant permits a client
 * device to send to a service, and it gives a service no access (section 4.3
 * and section 4.4 of the messaging specification). A client device that sends
 * on the channel `service` needs a rule for the service, its account and the
 * topic, or a grant of its account for the service in the state `granted` or
 * `replied`.
 *
 * The recipient of a client device on the channel `service` is a service, so
 * the device store is asked for the recipient of every other message.
 *
 * The function reads the grants, the groups and the devices, and it writes
 * nothing: it creates no grant and no record of the queue. A failure of a
 * store is given as it is, and a grant that the store does not hold is no
 * grant.
 */
export async function checkChannel(
  request: PublishRequest,
  sender: string,
  grants: GrantStore,
  policy: PublishPolicy,
  groups: GroupStore,
  devices: DeviceStore,
  revocations?: RevocationStore,
): Promise<Outcome<string>> {
  const who = senderMember(sender);
  if (!who.ok) return who;
  const member = who.value;
  if (!CHANNELS.has(request.channel)) return invalidNames();

  if (member.service && request.channel !== "service") return wrongChannel();
  if (request.channel === "device" && request.recipient !== member.account) return foreignAccount();

  if (request.channel === "conversation") {
    const granted = await hasGrant(grants, request.recipient, member.account);
    if (!granted.ok) return granted;
    if (!granted.value) return noGrant();
  }
  if (request.channel === "service") {
    if (member.service) {
      if (!policy.permits(member.account, request.recipient, request.topic)) return noRuleOrGrant();
    } else if (!policy.permits(request.recipient, member.account, request.topic)) {
      const granted = await hasGrant(grants, member.account, request.recipient);
      if (!granted.ok) return granted;
      if (!granted.value) return noRuleOrGrant();
    }
  }

  // The gateway accepts no message for a revoked account, and nothing when the store cannot tell.
  if (revocations !== undefined) {
    const revoked = await revocations.isRevoked(request.recipient);
    if (!revoked.ok) return revoked;
    if (revoked.value) return revokedRecipient();
  }

  const found = await groups.find(groupKeyOf(request, member.account, member.member));
  if (!found.ok) {
    if (found.kind === "failure" && found.reason === "not_found") return noGroup();
    return found;
  }
  const group = found.value;
  if (group.broken) return noGroup();
  if (!isMemberOfGroup(group, member.account, member.member)) return notMember();

  // The recipient of a client device on the channel `service` is a service, which owns no device.
  if (request.channel === "service" && !member.service) return success(group.id);
  const registered = await devices.list(request.recipient);
  if (!registered.ok) return registered;
  if (registered.value.length === 0) return noDevice();
  return success(group.id);
}

/**
 * Sets to `replied` the grants of an accepted message between two accounts.
 *
 * The `sender` is the account of the sender, which is what a grant names. The
 * form `<account>/<deviceId>` gives the same account, and `service:<account>`
 * is a service: the function then does nothing, because the gateway creates
 * no permission for a service by itself. The caller calls the function for a
 * message of a client device on the channel `conversation` only.
 *
 * The grant that the recipient has for the sender is set to `replied` when it
 * is `granted` (MSG-16). The function does not create that grant: it does
 * nothing when the recipient has no grant for the sender.
 *
 * The grant that the sender has for the recipient, the way back, is set to
 * `replied` when it is absent or `granted`: the recipient has sent a message
 * to the sender, and the sender can answer (section 4.4 and table 1 of the
 * messaging specification).
 *
 * A grant in the state `revoked` is never changed, in either store: the
 * function never gives a permission that an account took away. A grant in the
 * state `replied` needs no write.
 */
export async function markReplied(grants: GrantStore, recipient: string, sender: string): Promise<Outcome<void>> {
  const account = senderAccount(sender);
  if (account === null || account === recipient) return success(undefined);

  const state = await grants.get(recipient, account);
  if (!state.ok) {
    // A grant that the recipient removed is not created again.
    if (!(state.kind === "failure" && state.reason === "not_found")) return state;
  } else if (state.value === "granted") {
    const written = await grants.set(recipient, account, "replied");
    if (!written.ok) return written;
  }

  const back = await grants.get(account, recipient);
  if (!back.ok) {
    if (!(back.kind === "failure" && back.reason === "not_found")) return back;
  } else if (back.value !== "granted") {
    return success(undefined);
  }
  return grants.set(account, recipient, "replied");
}

/**
 * Accepts a publish request that passed every check and gives the record of
 * its message.
 *
 * The `sender` is the member of the message: the device identifier of a
 * client device, or `service:<account>` for a service. The `account` is the
 * account of the connection token, which is the name of the service when the
 * sender is a service.
 *
 * The function checks the request again: its names, the characters of its
 * application message, and the size of that message, whose text of more than
 * `maxChars` characters gives
 * `failure("too_large", "The application message is too large.")`.
 *
 * Then it asks the store of the revocations whether the account of the
 * recipient is revoked, before it looks for the group of the message. A
 * revoked recipient gets
 * `failure("revoked", "The account of the recipient is revoked.")`, and a
 * store that cannot tell whether the account is revoked gives its own
 * failure: the function accepts nothing when it cannot tell.
 *
 * The function finds the unbroken group of the channel, the sender and the
 * recipient. A request without such a group gets
 * `failure("conflict", "There is no group for this channel, sender and recipient.")`.
 * The messages of one group take the turn of the group, so that a message of
 * an epoch gets its event number before the commit that ends that epoch: the
 * record of the group is read again inside the turn, and a group that is
 * broken or gone gives the same failure. The record is read again inside the
 * turn because a commit can remove the sender after `checkChannel` read the
 * group: a sender that is no member of the group inside the turn gets
 * `failure("forbidden", "The sender is not a member of the group.")`, and
 * nothing is written.
 *
 * The message gets the next sequence number of its group and topic, an
 * identifier that is a UUID of version 7, and the expiry time of the settings
 * of the topic of the recipient and the time to live of the sender. Then the
 * event log numbers the message as an event of its group, the record of the
 * message is written, and one pending event is written for each member of the
 * group. Every write is in the record store before the function answers. A
 * write that fails gives the failure of the store.
 */
export async function acceptPublishRequest(
  request: PublishRequest,
  sender: string,
  account: string,
  stores: PublishStores,
): Promise<Outcome<MessageRecord>> {
  return acceptRequest(request, sender, account, stores, {});
}

/**
 * Accepts a publish request like `acceptPublishRequest`, with what the sender
 * names about the group of its message and with the step that runs for a
 * message whose identifier, sequence number and expiry time are known and
 * whose first record is not written yet.
 */
async function acceptRequest(
  request: PublishRequest,
  sender: string,
  account: string,
  stores: PublishStores,
  options: AcceptOptions,
): Promise<Outcome<MessageRecord>> {
  // The channel `chat` belongs to the `publish` frame alone.
  if (request.channel === CHAT_CHANNEL) return notAChat();
  if (!CHANNELS.has(request.channel) || !isTopic(request.topic) || !isRecipient(request.recipient)) return invalidNames();
  if (!isName(account) || !isName(sender)) return invalidSender();
  if (!BASE64URL.test(request.message)) return invalidMessage();
  if (request.message.length > stores.maxChars) return tooLarge();

  // The gateway accepts no message for a revoked account, and nothing when the store cannot tell.
  const revoked = await stores.revocations.isRevoked(request.recipient);
  if (!revoked.ok) return revoked;
  if (revoked.value) return revokedRecipient();

  const found = await stores.groups.find(groupKeyOf(request, account, sender));
  if (!found.ok) {
    if (found.kind === "failure" && found.reason === "not_found") return noGroup();
    return found;
  }
  const groupId = found.value.id;
  // The group of the channel, the sender and the recipient is the group that the sender named, when it named one.
  if (options.groupId !== undefined && options.groupId !== groupId) return groupMismatch();
  return withGroupLock(groupId, () => acceptInGroup(request, sender, account, groupId, stores, options));
}

/**
 * Answers a publish request that the gateway accepted.
 *
 * The answer has the given status and the JSON object with the keys
 * `message_id` and `sequence`.
 */
export function publishAnswer(status: number, messageId: string, sequence: number): Response {
  return new Response(JSON.stringify({ message_id: messageId, sequence }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The answer to an accepted publish request: the identifier of its message and its sequence number. */
export interface PublishedMessage {
  messageId: string;
  sequence: number;
}

/**
 * Accepts a publish request that was read and whose member was found, and
 * gives the identifier and the sequence number of its message.
 *
 * The `request` is the request that `checkPublishRequest` read, the `member`
 * is the member that sends it, as `publishSender` finds it or as the session
 * names it: the device identifier of a client device or `service:<account>`.
 * The `account` is the account of the member.
 *
 * The function runs the steps of the section "The steps of a publish request"
 * of this module in this order, and the first one that fails gives its
 * failure:
 *
 * | Step | Failure |
 * | --- | --- |
 * | the sender sent 120 publish requests in the minute that ends at this request | `rate_limited`: `The sender exceeds 120 publish requests per minute.` |
 * | the application message is larger than `maxChars` characters | `too_large`: `The application message is too large.` |
 * | a service that no rule of the policy permits | `forbidden`: `No rule permits this service, account and topic.` |
 * | the account of the recipient is revoked | `forbidden`: `The account of the recipient is revoked.` |
 * | the channel, the grant, the group, the membership or the device of the recipient fails its check | the failure of `checkChannel` |
 * | the idempotency key of the sender belongs to another application message | `conflict`: `The idempotency key belongs to another message.` |
 * | the message is not accepted | the failure of `acceptPublishRequest` |
 *
 * The reasons of these failures are the codes of table 4 of the messaging
 * specification, and a failure of a store is given as it is. A request
 * without an idempotency key is a new message every time. A request with a
 * key that the sender used for the same application message less than an hour
 * ago gives the identifier and the sequence number of the first message and
 * accepts no message.
 *
 * An accepted message from an account to another account sets the grants of
 * `markReplied`. A failure of the grant store after the acceptance does not
 * change the outcome: the message is accepted.
 */
export async function acceptCheckedPublishRequest(
  request: PublishRequest,
  member: string,
  account: string,
  stores: PublishStores,
): Promise<Outcome<PublishedMessage>> {
  const accepted = await acceptChecked(request, member, account, stores, {});
  if (!accepted.ok) return accepted;
  return success({ messageId: accepted.value.messageId, sequence: accepted.value.sequence });
}

/** What a caller of `acceptChecked` gets for an accepted request. */
interface AcceptedPublish {
  messageId: string;
  sequence: number;
  /** The identifier of the group of the message. */
  groupId: string;
  /** The record of a new message, or `null` when the idempotency key gave the first message again. */
  record: MessageRecord | null;
}

/** What a caller of `acceptChecked` asks for in addition to the steps of `acceptCheckedPublishRequest`. */
interface AcceptOptions {
  /** The group that the sender names, which must be the group of the channel, the sender and the recipient. */
  groupId?: string;
  /** The epoch that the sender encrypted its message for, which must be the epoch of the group inside the turn of the group. */
  epoch?: number;
  /** A step that runs for a new message after it got its identifier, its sequence number and its expiry time, and before its first record is written. */
  beforeQueue?: (message: MessageRecord) => Promise<Outcome<void>>;
  /** The chat that the frame names, for a frame with the channel `chat`. */
  chat?: ChatTarget;
}

/** The chat of a `publish` frame with the channel `chat`. */
interface ChatTarget {
  /** The identifier of the chat, which the frame names in place of a recipient. */
  groupId: string;
  /** The store of the records of the chats. */
  chats: ChatStore;
}

/** The steps of `acceptCheckedPublishRequest`, with the group and the record of a new message. */
async function acceptChecked(
  request: PublishRequest,
  member: string,
  account: string,
  stores: PublishStores,
  options: AcceptOptions,
): Promise<Outcome<AcceptedPublish>> {
  const who = qualifiedSender(member, account);
  const limits = stores.limits ?? DEFAULT_PUBLISH_LIMITS;

  // The limit is asked before the policy and before any store is read: every request of a sender is counted.
  const taken = stores.limiter.take(who, stores.clock.now());
  if (!taken.ok) return checkFailure(taken);

  if (request.message.length > stores.maxChars) return tooLarge();
  // The channel `chat` belongs to the `publish` frame alone, which names its chat.
  if (options.chat === undefined && request.channel === CHAT_CHANNEL) return notAChat();

  const channel =
    options.chat === undefined
      ? await checkRequestChannel(request, member, account, stores)
      : await checkChatSender(options.chat, account, member, stores.groups);
  if (!channel.ok) return checkFailure(channel);
  const groupId = channel.value;

  const key = request.idempotencyKey;
  if (key === "") return acceptAndMark(request, member, account, stores, options);

  const digest = await messageDigest(request.message);
  return withKeyTurn(JSON.stringify([who, key]), async (): Promise<Outcome<AcceptedPublish>> => {
    const now = stores.clock.now();
    await sweepKeys(stores.idempotency, now);

    const found = await stores.idempotency.find(who, key);
    if (!found.ok) {
      if (!(found.kind === "failure" && found.reason === "not_found")) return found;
    } else {
      const record = parseIdempotencyRecord(found.value);
      if (record === null) return corruptKey();
      if (!keyExpired(record.at, now, limits.idempotencyKeyLifetimeSeconds)) {
        if (record.digest !== digest) return failure("conflict", "The idempotency key belongs to another message.");
        return success({ messageId: record.messageId, sequence: record.sequence, groupId, record: null });
      }
    }

    const accepted = await acceptMessage(request, member, account, stores, options);
    if (!accepted.ok) return checkFailure(accepted);
    // The message is accepted before its key is kept: a key that cannot be kept is lost, and the outcome does not change.
    await stores.idempotency.save(who, key, digest, accepted.value.id, stores.clock.now(), accepted.value.sequence);
    // The message between two accounts is accepted: `markReplied` sets its grants to `replied`. A store that
    // fails here loses no permission that an account gave, and the accepted message keeps its answer.
    if (request.channel === "conversation" && !isServiceMember(member)) {
      await markReplied(stores.grants, request.recipient, account);
    }
    return success({ messageId: accepted.value.id, sequence: accepted.value.sequence, groupId, record: accepted.value });
  });
}

/** Accepts the message of a request, sets the grants of a message between two accounts and gives the answer. */
async function acceptAndMark(
  request: PublishRequest,
  member: string,
  account: string,
  stores: PublishStores,
  options: AcceptOptions,
): Promise<Outcome<AcceptedPublish>> {
  const accepted = await acceptMessage(request, member, account, stores, options);
  if (!accepted.ok) return checkFailure(accepted);
  if (request.channel === "conversation" && !isServiceMember(member)) {
    await markReplied(stores.grants, request.recipient, account);
  }
  return success({ messageId: accepted.value.id, sequence: accepted.value.sequence, groupId: accepted.value.groupId, record: accepted.value });
}

/**
 * Checks the permission of the sender of a publish request that names a
 * recipient and gives the identifier of the group of its message.
 */
async function checkRequestChannel(
  request: PublishRequest,
  member: string,
  account: string,
  stores: PublishStores,
): Promise<Outcome<string>> {
  if (isServiceMember(member) && !stores.policy.permits(account, request.recipient, request.topic)) {
    return failure("forbidden", "No rule permits this service, account and topic.");
  }

  // The revocation is checked before the group is looked for, as it is in `acceptPublishRequest`.
  const revoked = await stores.revocations.isRevoked(request.recipient);
  if (!revoked.ok) return revoked;
  if (revoked.value) return failure("forbidden", "The account of the recipient is revoked.");

  return checkChannel(request, qualifiedSender(member, account), stores.grants, stores.policy, stores.groups, stores.devices);
}

/**
 * Checks the group, the membership and the post policy of a `publish` frame
 * for a chat, and gives the identifier of the chat.
 *
 * A group that the store does not hold gives the failure of a sender that is
 * no member, so that a stranger cannot tell a chat of other accounts from a
 * group that does not exist. A group of another kind is not a chat. A failure
 * of a store is given as it is, and a chat whose record is missing gives
 * `corrupt`. The function writes nothing.
 */
async function checkChatSender(chat: ChatTarget, account: string, member: string, groups: GroupStore): Promise<Outcome<string>> {
  if (isServiceMember(member)) return wrongChannel();

  const found = await groups.read(chat.groupId);
  if (!found.ok) {
    if (found.kind === "failure" && found.reason === "not_found") return notChatMember();
    return found;
  }
  if (found.value.kind !== CHAT_CHANNEL) return notAChat();

  const record = await readChat(chat.chats, chat.groupId);
  if (!record.ok) return record;
  if (!isChatMember(record.value, found.value, account, member)) return notChatMember();
  if (!mayPost(record.value, account)) return onlyAdminsPost();
  return success(chat.groupId);
}

/** Reads the record of a chat whose group exists, and gives the failure `corrupt` if the record is missing. */
async function readChat(chats: ChatStore, groupId: string): Promise<Outcome<ChatRecord>> {
  const record = await chats.read(groupId);
  if (record.ok) return record;
  if (record.kind === "failure" && record.reason === "not_found") {
    return failure("corrupt", "A chat record of the data directory is missing.");
  }
  return record;
}

/**
 * Tells whether the member of an account is a member of a chat: it is a
 * member of the group of the chat, its account is in the record of the chat
 * and it did not leave the chat.
 */
function isChatMember(chat: ChatRecord, group: GroupRecord, account: string, member: string): boolean {
  return isMemberOfGroup(group, account, member) && chat.accounts.includes(account) && !chat.left.includes(account);
}

/** Tells whether an account may send messages in a chat: the post policy `admins` permits the admins only. */
function mayPost(chat: ChatRecord, account: string): boolean {
  return chat.postPolicy !== "admins" || chat.admins.includes(account);
}

/** Accepts the message of a request: in the group of its channel, or in the chat that the frame names. */
function acceptMessage(
  request: PublishRequest,
  member: string,
  account: string,
  stores: PublishStores,
  options: AcceptOptions,
): Promise<Outcome<MessageRecord>> {
  const chat = options.chat;
  if (chat === undefined) return acceptRequest(request, member, account, stores, options);
  return withGroupLock(chat.groupId, () => acceptChatInGroup(request, member, account, stores, options, chat));
}

/**
 * Gives the failure of a check with the reason of the code of table 4 of the
 * messaging specification: `invalid` is the code `bad_request`, and `revoked`
 * is the code `forbidden`. A failure of a store is given as it is.
 */
function checkFailure(outcome: Failure | Unknown): Failure | Unknown {
  if (outcome.kind !== "failure") return outcome;
  if (outcome.reason === "invalid") return failure("bad_request", outcome.message);
  if (outcome.reason === "revoked") return failure("forbidden", outcome.message);
  return outcome;
}

/**
 * Removes the idempotency keys whose lifetime is over, at most once a minute
 * for one store.
 *
 * The time of the last removal belongs to the store of the keys and not to
 * the caller, so that the route and a `publish` frame remove the keys
 * together. A failure of the removal is not given: the lookup of a key tells
 * whether its lifetime is over.
 */
async function sweepKeys(keys: IdempotencyStore, now: number): Promise<void> {
  const sweptAt = lastSweeps.get(keys);
  if (sweptAt !== undefined && now - sweptAt < KEY_SWEEP_INTERVAL_SECONDS) return;
  lastSweeps.set(keys, now);
  await keys.sweep(now);
}

/**
 * The answer of the route to the outcome of `acceptCheckedPublishRequest`.
 *
 * The answer to a sender that exceeds its rate limit names `requestsPerMinute`,
 * the limit of the limiter of the route.
 */
function publishOutcome(outcome: Outcome<PublishedMessage>, requestsPerMinute: number): Response {
  if (outcome.ok) return publishAnswer(202, outcome.value.messageId, outcome.value.sequence);
  if (outcome.kind === "failure") {
    switch (outcome.reason) {
      case "bad_request":
        return problem(400, "Invalid request", outcome.message);
      case "unauthorized":
        return problem(401, "Unauthorized", outcome.message);
      case "forbidden":
        return problem(403, "Forbidden", outcome.message);
      case "not_found":
        return problem(404, "Not Found", outcome.message);
      case "conflict":
        return problem(409, "Conflict", outcome.message);
      case "too_large":
        return problem(413, "Content Too Large", outcome.message);
      case "rate_limited":
        return problem(429, "Too many requests", `The sender exceeds ${requestsPerMinute} publish requests per minute.`);
      default:
        break;
    }
  }
  return problem(500, "Internal Server Error", "The gateway could not accept the message.");
}

/**
 * Builds the `published` frame of an accepted `publish` frame.
 *
 * The frame carries the type `published` and the keys `request_id`,
 * `message_id` and `sequence`.
 */
export function publishedFrame(requestId: string, messageId: string, sequence: number): object {
  return { type: "published", request_id: requestId, message_id: messageId, sequence };
}

/**
 * Builds the `error` frame of a rejected `publish` frame.
 *
 * The frame carries the type `error` and the keys `request_id`, `code` and
 * `status`. The status of a code of table 4 of the messaging specification is
 * the status of that table, and the status of a check that failed because of
 * a store is 500.
 */
export function errorFrame(requestId: string, code: string, status: number): object {
  return { type: "error", request_id: requestId, code, status };
}

/**
 * The three steps of the route `POST /v1/messages` that a caller gives to
 * `publishRoutes`.
 */
export interface PublishServices {
  check(request: Request, claims: TokenClaims): Promise<Outcome<PublishRequest>>;
  accept(request: PublishRequest, sender: string): Promise<Outcome<MessageRecord>>;
  alerts(message: MessageRecord): Promise<void>;
}

/**
 * Adds the route `POST /v1/messages` to a router.
 *
 * The route checks the connection token of the request, and a request without
 * a valid connection token gets status 401 and calls no method of the
 * services. Then it calls `services.check` with the request and the claims of
 * the token, and `services.accept` with the request that `check` gave and the
 * account of the token as the sender. It answers with `publishAnswer`: status
 * 202 with the keys `message_id` and `sequence` for an accepted message, the
 * status of table 4 of the messaging specification for the failure of a
 * check, and status 500 for the failure of a store.
 *
 * The route starts `services.alerts` with the record of a message that was
 * accepted and does not wait for it: the answer of an accepted message does
 * not wait for a push service. A hook of the alerts that rejects or that
 * throws changes no answer, and its rejection is caught.
 *
 * A method of the services that throws gives the route no answer, and the
 * server of `createServer` answers the request with status 500.
 *
 * `requestsPerMinute` is the limit of the limiter of the route, which the
 * answer with status 429 names: the setting `PUBLISH_REQUESTS_PER_MINUTE` of
 * the configuration, which defaults to 120.
 */
export function publishRoutes(
  router: Router,
  check: TokenCheck,
  services: PublishServices,
  requestsPerMinute: number = DEFAULT_PUBLISH_REQUESTS_PER_MINUTE,
): void {
  router.add("POST", PATH, async (request: Request): Promise<Response> => {
    const claims = await check(request);
    if (!claims.ok) return problem(401, "Unauthorized", "The connection token is absent or not valid.");

    const checked = await services.check(request, claims.value);
    if (!checked.ok) return publishOutcome(checked, requestsPerMinute);

    const accepted = await services.accept(checked.value, claims.value.subject);
    if (!accepted.ok) return publishOutcome(accepted, requestsPerMinute);

    // The message is accepted: the alerts start now, and the answer does not wait for them.
    startAlerts(() => services.alerts(accepted.value));
    return publishAnswer(202, accepted.value.id, accepted.value.sequence);
  });
}

/**
 * Starts the alerts of a message without waiting for them.
 *
 * The function is called after the message was accepted. It returns at once,
 * whatever the alerts do: a hook that rejects, or that throws before it
 * returns its promise, gives a rejection that is caught here, so that it
 * never becomes an unhandled rejection and never changes the answer of the
 * accepted message. The hook of the push fallback writes its own failures to
 * the log.
 */
function startAlerts(alerts: () => Promise<void>): void {
  try {
    void alerts().catch(() => {
      // The alerts of an accepted message failed: the answer of the message stays the answer of an accepted message.
    });
  } catch {
    // A hook that throws before it returns a promise failed like a hook that rejects.
  }
}

/**
 * Builds the services of the route `POST /v1/messages` over the stores.
 *
 * `check` is `checkPublishRequest`, and it remembers the claims of the
 * connection token of the request it read. `accept` finds the member of that
 * token with `publishSender` and accepts the message with the steps of
 * `acceptCheckedPublishRequest`, so that a publish request over HTTP gets the
 * same status for the same check as a `publish` frame. `accept` gives the
 * record of a new message. For a repeated idempotency key it gives a record
 * that holds the identifier and the sequence number of the first message and
 * the other fields of the repeated request, and the expiry time that a
 * message of that request would get now: no new message was accepted.
 *
 * `alerts` is the given hook, which it calls for the record of a new message
 * only: a repeated idempotency key is not a new message and asks for no
 * alert. A hook that is absent sends nothing. The route does not wait for
 * the hook, and a hook that rejects or that throws changes no answer.
 */
export function publishRequestServices(
  stores: PublishStores,
  alerts?: (message: MessageRecord) => Promise<void>,
): PublishServices {
  const claimsOf = new WeakMap<PublishRequest, TokenClaims>();
  const newMessages = new WeakSet<MessageRecord>();

  return {
    async check(request: Request, claims: TokenClaims): Promise<Outcome<PublishRequest>> {
      const checked = await checkPublishRequest(request, claims, stores.devices, stores.groups, stores.limits ?? DEFAULT_PUBLISH_LIMITS);
      if (checked.ok) claimsOf.set(checked.value, claims);
      return checked;
    },

    async accept(request: PublishRequest, sender: string): Promise<Outcome<MessageRecord>> {
      const claims = claimsOf.get(request);
      if (claims === undefined || claims.subject !== sender) {
        return failure("invalid", "The publish request was not checked with the connection token of its sender.");
      }
      const member = await publishSender(claims, stores.devices, stores.records);
      if (!member.ok) return member;
      const limits = stores.limits ?? DEFAULT_PUBLISH_LIMITS;

      const accepted = await acceptChecked(request, member.value, claims.subject, stores, {});
      if (!accepted.ok) return accepted;
      const record = accepted.value.record;
      if (record !== null) {
        newMessages.add(record);
        return success(record);
      }

      const settings = await readSettings(stores.topics, request.recipient, request.topic);
      if (!settings.ok) return settings;
      return success({
        id: accepted.value.messageId,
        sender: member.value,
        recipient: request.recipient,
        channel: request.channel,
        groupId: accepted.value.groupId,
        topic: request.topic,
        sequence: accepted.value.sequence,
        expiresAt: messageExpiry(settings.value, request.ttlSeconds, stores.clock.now(), limits.messageDefaultTtlSeconds),
        message: request.message,
      });
    },

    async alerts(message: MessageRecord): Promise<void> {
      if (alerts === undefined || !newMessages.has(message)) return;
      await alerts(message);
    },
  };
}

/**
 * Gives the `FrameTable` its handler of the type `publish`.
 *
 * The handler reads the frame that the section "The `publish` frame` of this
 * module describes and accepts its message with the steps of
 * `acceptCheckedPublishRequest`, whose sender is the member of the session.
 * The epoch of the frame is checked inside the turn of the group, and the
 * message is stored with `storeApplicationMessage` before the acceptance
 * writes the record of the kind `message`, the event of the group and the
 * pending events.
 *
 * The handler answers an accepted frame with `publishedFrame` and a rejected
 * frame with `errorFrame`, and it closes no session. A check whose outcome is
 * an `Unknown` is given as it is.
 *
 * `alerts` is the hook of the push fallback, which the handler starts for a
 * new message after the message is accepted. The answer of the frame does
 * not wait for the hook. A hook that is absent sends nothing, and a hook
 * that rejects or that throws changes no answer.
 */
export function publishFrameHandler(
  stores: PublishStores,
  alerts?: (message: MessageRecord) => Promise<void>,
): FrameHandler {
  const chats = openChatStore(stores.records);
  return async (session: Session, frame: object): Promise<Outcome<object>> => {
    const fields = ownFields(frame);
    const requestId = typeof fields.request_id === "string" ? fields.request_id : "";
    const read = readPublishFrame(fields, stores.limits ?? DEFAULT_PUBLISH_LIMITS);
    if (!read.ok) return rejected(requestId, read);

    // The sender is the member of the session, and the epoch of the frame is checked inside the turn of the group.
    const { request, groupId, epoch } = read.value;
    const accepted = await acceptChecked(request, session.member, session.account, stores, {
      groupId,
      epoch,
      beforeQueue: (message: MessageRecord) => storeApplicationMessage(stores.records, message.groupId, message.id, message.message),
      chat: request.channel === CHAT_CHANNEL && groupId !== undefined ? { groupId, chats } : undefined,
    });
    if (!accepted.ok) return rejected(requestId, accepted);

    const record = accepted.value.record;
    if (record !== null && alerts !== undefined) startAlerts(() => alerts(record));
    return success(publishedFrame(requestId, accepted.value.messageId, accepted.value.sequence));
  };
}

/** The own properties of a frame besides its type. */
function ownFields(frame: object): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(frame)) {
    if (key !== "type") fields[key] = (frame as Record<string, unknown>)[key];
  }
  return fields;
}

/** The request of a `publish` frame and what the frame names about the group of its message. */
interface PublishFrame {
  request: PublishRequest;
  /** The group that the frame names, or `undefined` when it names none. */
  groupId: string | undefined;
  /** The epoch that the message was encrypted for. */
  epoch: number;
}

/**
 * Reads a `publish` frame whose keys are the own properties of the frame
 * besides its type.
 *
 * The request identifier must be a text, the epoch a whole number that is not
 * negative, and the group identifier, when the frame has one, a text that is
 * not empty. The other keys are read with the rules of the body of a publish
 * request.
 *
 * A frame with the channel `chat` names its group and has no recipient: a
 * frame without `group_id`, or with a recipient, is not valid. Its request
 * has the channel `chat` and the empty text as its recipient, which no check
 * of a request that names a recipient reads.
 */
function readPublishFrame(fields: Record<string, unknown>, limits: PublishLimits): Outcome<PublishFrame> {
  if (typeof fields.request_id !== "string") return malformedFrame();
  const { group_id: groupId, epoch } = fields;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) return malformedFrame();
  if (groupId !== undefined && (typeof groupId !== "string" || groupId === "")) return malformedFrame();

  if (fields.channel === CHAT_CHANNEL) {
    if (groupId === undefined || (fields.recipient !== undefined && fields.recipient !== null)) return malformedFrame();
    const chat = chatRequestOf(fields, limits);
    if (!chat.ok) return chat;
    return success({ request: chat.value, groupId, epoch });
  }

  const request = publishRequestOf(fields, limits);
  if (!request.ok) return request;
  return success({ request: request.value, groupId, epoch });
}

/**
 * The answer of the handler of a `publish` frame to a check that failed.
 *
 * A failure becomes an `error` frame: the code is the reason of the failure
 * and the status is the status of that code in table 4 of the messaging
 * specification, or 500 for the reason of a failure of a store. An unknown is
 * given as it is.
 */
function rejected(requestId: string, outcome: Failure | Unknown): Outcome<object> {
  if (outcome.kind === "unknown") return outcome;
  return success(errorFrame(requestId, outcome.reason, CODE_STATUS.get(outcome.reason) ?? STORE_FAILURE_STATUS));
}

/**
 * Runs the operations of one sender and idempotency key one after the other.
 *
 * The entry of a key stays in the map while an operation of that key runs,
 * and a later operation waits for the operation before it. It is the rule of
 * `serialized` of `src/groups/groups.ts`.
 */
function withKeyTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const result = (keyTurns.get(key) ?? Promise.resolve()).then(run);
  const done = result.then(settled, settled);
  keyTurns.set(key, done);
  void done.then(() => {
    // A later operation has its own entry, which stays until that operation is done.
    if (keyTurns.get(key) === done) keyTurns.delete(key);
  });
  return result;
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/** The sender of `checkChannel` for the member of a connection token: `service:<account>` or `<account>/<deviceId>`. */
function qualifiedSender(member: string, account: string): string {
  return isServiceMember(member) ? member : `${account}/${member}`;
}

/**
 * Tells whether the member of an account is a member of a group.
 *
 * This is the rule of `isGroupMember` of `src/groups/groups.ts`: the record
 * holds the member, and the account of the member fits the group. A device
 * identifier alone does not prove the account of the sender.
 */
function isMemberOfGroup(group: GroupRecord, account: string, member: string): boolean {
  if (!group.members.includes(member)) return false;
  if (member === `${SERVICE_MEMBER}${account}`) return group.service === account;
  return group.accounts.includes(account);
}

/** The account and the member of a sender of `checkChannel`. */
interface Sender {
  account: string;
  member: string;
  service: boolean;
}

/** Reads the sender of `checkChannel`: `service:<account>` or `<account>/<deviceId>`. */
function senderMember(sender: string): Outcome<Sender> {
  if (sender.startsWith(SERVICE_MEMBER)) {
    const account = sender.slice(SERVICE_MEMBER.length);
    if (!isName(account)) return invalidSender();
    return success({ account, member: sender, service: true });
  }
  const parts = sender.split("/");
  const account = parts[0] ?? "";
  const deviceId = parts[1] ?? "";
  if (parts.length !== 2 || !isName(account) || !isName(deviceId)) return invalidSender();
  return success({ account, member: deviceId, service: false });
}

/** The account of a sender of `markReplied`, or `null` if the sender is a service. */
function senderAccount(sender: string): string | null {
  if (sender.startsWith(SERVICE_MEMBER)) return null;
  const separator = sender.indexOf("/");
  return separator < 0 ? sender : sender.slice(0, separator);
}

/** Tells whether the account has a grant for the sender in the state `granted` or `replied`. */
async function hasGrant(grants: GrantStore, account: string, sender: string): Promise<Outcome<boolean>> {
  const state = await grants.get(account, sender);
  if (state.ok) return success(state.value === "granted" || state.value === "replied");
  if (state.kind === "failure" && state.reason === "not_found") return success(false);
  return state;
}

/** Accepts a message in the group of its identifier, while the caller holds the turn of the group. */
async function acceptInGroup(
  request: PublishRequest,
  sender: string,
  account: string,
  groupId: string,
  stores: PublishStores,
  options: AcceptOptions,
): Promise<Outcome<MessageRecord>> {
  const current = await stores.groups.read(groupId);
  if (!current.ok) {
    if (current.kind === "failure" && current.reason === "not_found") return noGroup();
    return current;
  }
  const group = current.value;
  if (group.broken) return noGroup();
  // A commit can remove the sender after `checkChannel` read the group: the membership is checked inside the turn.
  if (!isMemberOfGroup(group, account, sender)) return notMember();
  // A commit can end the epoch after `checkChannel` read the group: the epoch of the sender is checked inside the turn,
  // before anything is written for the message.
  if (options.epoch !== undefined && options.epoch !== group.epoch) return epochMismatch();

  const sequence = await nextSequence(stores.records, group.id, request.topic);
  if (!sequence.ok) return sequence;

  const settings = await readSettings(stores.topics, request.recipient, request.topic);
  if (!settings.ok) return settings;

  const now = stores.clock.now();
  const expiresAt = messageExpiry(settings.value, request.ttlSeconds, now, (stores.limits ?? DEFAULT_PUBLISH_LIMITS).messageDefaultTtlSeconds);
  const message: MessageRecord = {
    id: messageId(now),
    sender,
    senderAccount: account,
    recipient: request.recipient,
    channel: request.channel,
    groupId: group.id,
    topic: request.topic,
    sequence: sequence.value,
    expiresAt,
    message: request.message,
  };
  // A message without a display text keeps the record of a message of today: the key is absent.
  if (request.displayText !== null) message.displayText = request.displayText;

  return queueMessage(message, sender, account, request, stores, options, group, group);
}

/**
 * Accepts a message in the chat of its identifier, while the caller holds the
 * turn of the group of the chat.
 *
 * The group, the record of the chat, the membership and the post policy are
 * read again inside the turn, because a commit can remove the sender, change
 * the post policy or end the epoch after `checkChatSender` read them. A group
 * that is gone gives the failure of a sender that is no member, as an unknown
 * group does, and a chat that is broken takes no message, as every other
 * broken group.
 *
 * The message has no recipient: it gets no settings of a topic, and its
 * lifetime is the time to live of the frame or the default lifetime,
 * whichever is shorter. The members of a revoked account get no event of it.
 */
async function acceptChatInGroup(
  request: PublishRequest,
  sender: string,
  account: string,
  stores: PublishStores,
  options: AcceptOptions,
  chat: ChatTarget,
): Promise<Outcome<MessageRecord>> {
  const current = await stores.groups.read(chat.groupId);
  if (!current.ok) {
    if (current.kind === "failure" && current.reason === "not_found") return notChatMember();
    return current;
  }
  const group = current.value;
  if (group.kind !== CHAT_CHANNEL) return notAChat();
  if (group.broken) return noGroup();

  const record = await readChat(chat.chats, chat.groupId);
  if (!record.ok) return record;
  if (!isChatMember(record.value, group, account, sender)) return notChatMember();
  if (!mayPost(record.value, account)) return onlyAdminsPost();
  if (options.epoch !== undefined && options.epoch !== group.epoch) return epochMismatch();

  // The revocations are read before anything is written for the message: the gateway accepts nothing when it cannot tell.
  const unrevoked = await withoutRevokedAccounts(stores.revocations, group);
  if (!unrevoked.ok) return unrevoked;

  const sequence = await nextSequence(stores.records, group.id, request.topic);
  if (!sequence.ok) return sequence;

  const now = stores.clock.now();
  const expiresAt = messageExpiry(null, request.ttlSeconds, now, (stores.limits ?? DEFAULT_PUBLISH_LIMITS).messageDefaultTtlSeconds);
  // A message of a chat has no recipient, and a message without a display text keeps the record of a message of today: the key is absent.
  const message: MessageRecord = {
    id: messageId(now),
    sender,
    senderAccount: account,
    recipient: "",
    channel: CHAT_CHANNEL,
    groupId: group.id,
    topic: request.topic,
    sequence: sequence.value,
    expiresAt,
    message: request.message,
  };
  if (request.displayText !== null) message.displayText = request.displayText;

  return queueMessage(message, sender, account, request, stores, options, group, unrevoked.value);
}

/**
 * Gives the record of a chat without the accounts that are revoked.
 *
 * `addPendingEvent` finds the account of each member among the accounts of
 * the record that it gets, and it writes no event for a member whose device
 * is not a device of an account of that record. The members of a revoked
 * account get no event of a message of the chat when the revoked accounts
 * are not in the record. A store that cannot tell whether an account is
 * revoked gives its failure.
 */
async function withoutRevokedAccounts(revocations: RevocationStore, group: GroupRecord): Promise<Outcome<GroupRecord>> {
  const accounts: string[] = [];
  for (const account of group.accounts) {
    const revoked = await revocations.isRevoked(account);
    if (!revoked.ok) return revoked;
    if (!revoked.value) accounts.push(account);
  }
  return success({ ...group, accounts });
}

/**
 * Writes the event, the record and the pending events of a message that
 * passed every check, and gives its record.
 *
 * The `group` is the record of the group as the checks read it, and `queue` is
 * the record whose members get a pending event: the same record for a message
 * that names a recipient, and the record without the revoked accounts for a
 * message of a chat.
 */
async function queueMessage(
  message: MessageRecord,
  sender: string,
  account: string,
  request: PublishRequest,
  stores: PublishStores,
  options: AcceptOptions,
  group: GroupRecord,
  queue: GroupRecord,
): Promise<Outcome<MessageRecord>> {
  // The step of the caller runs before the first record of the message is written: nothing is written for a message it refuses.
  if (options.beforeQueue !== undefined) {
    const prepared = await options.beforeQueue(message);
    if (!prepared.ok) return prepared;
  }

  // The message is an event of its group: the event log gives it the next number of the group.
  const event = await openEventLog(stores.records).append(group.id, "message", group.epoch, sender, request.message);
  if (!event.ok) return event;

  const written = await stores.records.write(MESSAGE_RECORD_KIND, `${group.id}/${message.id}`, JSON.stringify(message));
  if (!written.ok) return written;

  const pending: PendingEvent = {
    account,
    deviceId: sender,
    groupId: group.id,
    number: event.value.number,
    messageId: message.id,
    topic: request.topic,
    sequence: message.sequence,
    expiresAt: message.expiresAt,
  };
  const added = await addPendingEvent(stores.records, queue, pending);
  // A message that no member waits for must not stay in the data directory: its copies go when no pending event of it
  // is in the queue, and the events that were written before a failure keep the copies of their message.
  if (!added.ok || added.value === 0) {
    const dropped = await dropCopiesWhenLast(stores.records, pending);
    if (!dropped.ok) return dropped;
  }
  if (!added.ok) return added;
  return success(message);
}

/** Reads the body of a request and checks it. */
async function readRequest(request: Request, limits: PublishLimits): Promise<Outcome<PublishRequest>> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return malformed();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return malformed();
  }
  if (!isRecord(parsed)) return malformed();
  // The channel `chat` belongs to the `publish` frame alone.
  if (parsed.channel === CHAT_CHANNEL) return notAChat();
  return publishRequestOf(parsed, limits);
}

/**
 * Checks the fields of the body of a publish request, or of a `publish`
 * frame, whose keys are the own properties of the given object.
 */
function publishRequestOf(fields: Record<string, unknown>, limits: PublishLimits): Outcome<PublishRequest> {
  const { recipient, channel } = fields;
  if (typeof recipient !== "string" || typeof channel !== "string") return malformed();
  if (!isRecipient(recipient) || !CHANNELS.has(channel)) return invalidNames();

  const read = messageFieldsOf(fields, limits);
  if (!read.ok) return read;
  return success({ recipient, channel, ...read.value });
}

/** The request of a `publish` frame with the channel `chat`, which names no recipient. */
function chatRequestOf(fields: Record<string, unknown>, limits: PublishLimits): Outcome<PublishRequest> {
  const read = messageFieldsOf(fields, limits);
  if (!read.ok) return read;
  return success({ recipient: "", channel: CHAT_CHANNEL, ...read.value });
}

/** The keys of a publish request besides its recipient and its channel. */
interface MessageFields {
  topic: string;
  message: string;
  ttlSeconds: number | null;
  displayText: string | null;
  idempotencyKey: string;
}

/** Reads the topic, the application message, the time to live, the display text and the idempotency key of a request. */
function messageFieldsOf(fields: Record<string, unknown>, limits: PublishLimits): Outcome<MessageFields> {
  const { topic, message, ttl_seconds: ttlSeconds, display_text: displayText, idempotency_key: idempotencyKey } = fields;
  if (typeof topic !== "string" || typeof message !== "string") return malformed();
  if (!isTopic(topic)) return invalidNames();
  if (!BASE64URL.test(message)) return invalidMessage();

  const ttl = readTtl(ttlSeconds);
  if (!ttl.ok) return ttl;
  const display = readDisplayText(displayText, limits.maxDisplayTextCharacters);
  if (!display.ok) return display;
  const key = readIdempotencyKey(idempotencyKey, limits.maxIdempotencyKeyCharacters);
  if (!key.ok) return key;

  return success({
    topic,
    message,
    ttlSeconds: ttl.value,
    displayText: display.value,
    idempotencyKey: key.value,
  });
}

/** The time to live of the body: a whole number of seconds, or `null` when the body holds none. */
function readTtl(value: unknown): Outcome<number | null> {
  if (value === undefined || value === null) return success(null);
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return failure("bad_request", "The time to live is not valid.");
  }
  return success(value);
}

/** The display text of the body: a text of at most `maxCharacters` characters, or `null` when the body holds none. */
function readDisplayText(value: unknown, maxCharacters: number): Outcome<string | null> {
  if (value === undefined || value === null) return success(null);
  if (typeof value !== "string" || value.length > maxCharacters) {
    return failure("bad_request", "The display text is not valid.");
  }
  return success(value);
}

/** The idempotency key of the body: 1 to `maxCharacters` printable characters, or the empty text when the body holds none. */
function readIdempotencyKey(value: unknown, maxCharacters: number): Outcome<string> {
  if (value === undefined || value === null || value === "") return success("");
  if (typeof value !== "string" || !isPrintable(value) || value.length > maxCharacters) {
    return failure("bad_request", "The idempotency key is not valid.");
  }
  return success(value);
}

/** The settings of the topic of a recipient, or `null` if the recipient has no settings for the topic. */
async function readSettings(topics: TopicStore, account: string, topic: string): Promise<Outcome<TopicSettings | null>> {
  const settings = await topics.get(account, topic);
  if (settings.ok) return success(settings.value);
  if (settings.kind === "failure" && settings.reason === "not_found") return success(null);
  return settings;
}

/** The key of the group of a message: its channel, its sorted accounts and its service, joined by the character `/`. */
function groupKeyOf(request: PublishRequest, account: string, sender: string): string {
  if (request.channel === "service") {
    // The account of the group is the recipient of a service that sends, and the account of a device that sends to a service.
    return isServiceMember(sender)
      ? `service/${request.recipient}/${account}`
      : `service/${account}/${request.recipient}`;
  }
  if (request.channel === "conversation") {
    return `conversation/${[account, request.recipient].sort().join("/")}/`;
  }
  return `device/${account}/`;
}

/**
 * The identifier of a message: a UUID of version 7 whose first 48 bits are
 * the time of the acceptance in milliseconds, whose version is 7 and whose
 * variant is the variant of RFC 9562.
 */
function messageId(now: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let milliseconds = Math.floor(now) * 1000;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = milliseconds % 256;
    milliseconds = Math.floor(milliseconds / 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The fields of a key package record that name its device and its signature key. */
interface StoredKeyPackage {
  account: string;
  id: string;
  deviceId: string;
  signatureKey: string;
}

/** The fields of the text of a record of a key package, or `null` if the text is not such a record. */
function parseKeyPackage(value: string): StoredKeyPackage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { account, id, deviceId, signatureKey } = parsed;
  if (typeof account !== "string" || typeof id !== "string" || typeof deviceId !== "string" || typeof signatureKey !== "string") {
    return null;
  }
  if (!isName(account) || !isName(id) || !isName(deviceId)) return null;
  return { account, id, deviceId, signatureKey };
}

/**
 * The RFC 7638 thumbprint of an Ed25519 public key: the base64url of the
 * SHA-256 hash of the JSON Web Key `{"crv":"Ed25519","kty":"OKP","x":"…"}`,
 * whose members are in lexicographic order and hold no white space. The value
 * `x` is the base64url of the raw public key, which is the `signature_key` of
 * the leaf of a key package.
 */
async function thumbprint(signatureKey: string): Promise<string> {
  const jwk = JSON.stringify({ crv: "Ed25519", kty: "OKP", x: signatureKey });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(jwk));
  return Buffer.from(digest).toString("base64url");
}

/** Tells whether a member is the member of a service. */
function isServiceMember(member: string): boolean {
  return member.startsWith(SERVICE_MEMBER);
}

/** A recipient: a printable text of 1 to 128 characters that holds no character `/`. */
function isRecipient(value: string): boolean {
  return isName(value) && isPrintable(value) && value.length <= MAX_TEXT_LENGTH;
}

/** A topic: 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. */
function isTopic(value: string): boolean {
  return TOPIC.test(value);
}

/** Tells whether a text holds no control character. */
function isPrintable(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

/** A name that is a whole segment of the identifier of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function malformed(): Failure {
  return failure("bad_request", "The body of the request is not a publish request.");
}

function invalidNames(): Failure {
  return failure("bad_request", "The recipient, the topic or the channel is not valid.");
}

function invalidMessage(): Failure {
  return failure("bad_request", "The application message is not valid.");
}

function tooLarge(): Failure {
  return failure("too_large", "The application message is too large.");
}

function revokedRecipient(): Failure {
  return failure("revoked", "The account of the recipient is revoked.");
}

function invalidSender(): Failure {
  return failure("invalid", "The account and the member of a message must not be empty and must not hold the character /.");
}

function corruptKey(): Failure {
  return failure("corrupt", "An idempotency-key record of the data directory is not an idempotency-key record.");
}

function invalidToken(): Failure {
  return failure("invalid", "The subject of the connection token is not a name.");
}

function noGroup(): Failure {
  return failure("conflict", "There is no group for this channel, sender and recipient.");
}

function wrongChannel(): Failure {
  return failure("forbidden", "A service sends only on the channel service.");
}

function foreignAccount(): Failure {
  return failure("forbidden", "A device message goes only to its own account.");
}

function noGrant(): Failure {
  return failure("forbidden", "The recipient has no grant for this sender.");
}

function noRuleOrGrant(): Failure {
  return failure("forbidden", "No rule and no grant permit this service.");
}

function groupMismatch(): Failure {
  return failure("conflict", "The group of the frame is not the group of this channel, sender and recipient.");
}

function epochMismatch(): Failure {
  return failure("conflict", "The epoch of the message is not the epoch of the group.");
}

function malformedFrame(): Failure {
  return failure("bad_request", "The publish frame is not valid.");
}

function notMember(): Failure {
  return failure("forbidden", "The sender is not a member of the group.");
}

function notAChat(): Failure {
  return failure("bad_request", "The group is not a chat.");
}

function notChatMember(): Failure {
  return failure("forbidden", "The sender is not a member of the chat.");
}

function onlyAdminsPost(): Failure {
  return failure("forbidden", "Only an admin sends messages in this chat.");
}

function noDevice(): Failure {
  return failure("not_found", "The recipient has no registered device.");
}
