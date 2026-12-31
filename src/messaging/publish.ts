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
 * `publishRequestRoutes` adds the route `POST /v1/messages` to a router. A
 * request with another method gets status 405 from the router, and a request
 * of another path gets status 404. The route answers in this order, and the
 * first check that fails gives its status:
 *
 * | Check | Status |
 * | --- | --- |
 * | the connection token is absent or not valid | 401 |
 * | the body, the recipient, the topic or the channel is not valid | 400 |
 * | the application message is larger than the largest message of the gateway | 413 |
 * | the token names no device of its account and no rule permits the service | 403 |
 * | a service sends on a channel other than `service` | 403 |
 * | a device message goes to another account, or has no grant, or no rule and no grant permit the service | 403 |
 * | the account of the recipient is revoked | 403 |
 * | there is no unbroken group for the channel, the sender and the recipient | 409 |
 * | the sender is not a member of the group | 403 |
 * | the recipient account has no registered device | 404 |
 * | the message is accepted | 202 |
 *
 * A request without a valid connection token gets
 * `problem(401, "Unauthorized", "The connection token is absent or not valid.")`,
 * and a request of a service that no rule of the publish policy permits gets
 * `problem(403, "Forbidden", "No rule permits this service, account and topic.")`.
 *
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
 * The size of an application message is the length of its base64url text, as
 * it is for the `publish` frame (`checkApplicationMessage` of
 * `src/groups/messages.ts`). A text of more than `maxChars` characters, the
 * same maximum that the wiring passes to `publishHandler` for the frame, gets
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
 * The module writes no line to a log, and no device token leaves the device
 * store.
 */

import type { TokenCheck, TokenClaims } from "../auth/tokens.ts";
import type { Clock } from "../clock.ts";
import type { PublishPolicy } from "../config.ts";
import { openEventLog } from "../groups/events.ts";
import { withGroupLock, type GroupRecord, type GroupStore } from "../groups/groups.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import type { RevocationStore } from "../store/revocations.ts";
import type { GrantStore } from "./grants.ts";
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
  recipient: string;
  channel: string;
  groupId: string;
  topic: string;
  sequence: number;
  expiresAt: number;
  message: string;
}

/**
 * The stores, the largest message and the clock that the acceptance of a
 * publish request reads.
 *
 * Every member is required: a wiring that forgets the store of the
 * revocations, the grants or the largest message does not compile.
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
  /**
   * The largest number of characters of the base64url text of an application
   * message: the `maxChars` that the wiring passes to `publishHandler` of
   * `src/groups/messages.ts` for the `publish` frame.
   */
  maxChars: number;
}

/** The path of the publish request. */
const PATH = "/v1/messages";

/** The kind of the record of a message in the record store. */
const MESSAGE_RECORD_KIND = "message";

/** The kind of the record of a key package in the record store. */
const KEY_PACKAGE_RECORD_KIND = "key-package";

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The channels of a message: the kinds of groups. */
const CHANNELS: ReadonlySet<string> = new Set(["device", "service", "conversation"]);

/** The largest number of characters of a recipient, a display text and an idempotency key. */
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
 */
export async function checkPublishRequest(
  request: Request,
  claims: TokenClaims,
  devices: DeviceStore,
  groups: GroupStore,
): Promise<Outcome<PublishRequest>> {
  return readRequest(request);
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
  return withGroupLock(groupId, () => acceptInGroup(request, sender, account, groupId, stores));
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

/**
 * Adds the route `POST /v1/messages` to a router.
 *
 * A request with another method gets status 405, and a request without a
 * valid connection token gets status 401 and changes nothing. A request whose
 * body is not a publish request gets status 400, and a request whose
 * application message is larger than the largest message of the gateway gets
 * status 413. A request whose token names no device of its account is a
 * request of a service: it gets status 403 unless a rule of the publish
 * policy permits the service, the recipient and the topic. A request for a
 * revoked account gets status 403, and a request without an unbroken group
 * gets status 409.
 *
 * A service that sends on a channel other than `service` gets status 403, as
 * do a device message for another account, a conversation message without a
 * grant and a reply to a service without a rule and without a grant. A
 * request whose sender is not a member of the group of the message gets
 * status 403, and a request for a recipient account without a registered
 * device gets status 404.
 *
 * An accepted message from an account to another account sets the grant of
 * the account of the sender in the grant store of the recipient to `replied`,
 * and sets the grant of the recipient in the store of the sender to `replied`
 * when it is absent or `granted`. A failure of the grant store after the
 * acceptance does not change the answer: the message is accepted.
 *
 * An accepted request answers with status 202 and the keys `message_id` and
 * `sequence`. The route holds no state of its own, and it writes nothing to
 * a log.
 *
 * `check` checks the connection token of the request, which is a bound check
 * when the gateway wires one.
 */
export function publishRequestRoutes(router: Router, check: TokenCheck, stores: PublishStores): void {
  router.add("POST", PATH, async (request: Request): Promise<Response> => {
    const claims = await check(request);
    if (!claims.ok) return problem(401, "Unauthorized", "The connection token is absent or not valid.");

    const checked = await checkPublishRequest(request, claims.value, stores.devices, stores.groups);
    if (!checked.ok) {
      return checked.kind === "failure" && checked.reason === "bad_request"
        ? problem(400, "Invalid request", checked.message)
        : problem(500, "Internal Server Error", "The gateway could not read the publish request.");
    }
    if (checked.value.message.length > stores.maxChars) {
      return problem(413, "Content Too Large", "The application message is too large.");
    }

    const sender = await publishSender(claims.value, stores.devices, stores.records);
    if (!sender.ok) {
      return problem(500, "Internal Server Error", "The gateway could not find the member of the connection token.");
    }
    const account = claims.value.subject;
    const member = sender.value;
    if (isServiceMember(member) && !stores.policy.permits(account, checked.value.recipient, checked.value.topic)) {
      return problem(403, "Forbidden", "No rule permits this service, account and topic.");
    }

    // The revocation is checked before the group is looked for, as it is in `acceptPublishRequest`.
    const revoked = await stores.revocations.isRevoked(checked.value.recipient);
    if (!revoked.ok) return problem(500, "Internal Server Error", "The gateway could not accept the message.");
    if (revoked.value) return problem(403, "Forbidden", "The account of the recipient is revoked.");

    const channel = await checkChannel(
      checked.value,
      qualifiedSender(member, account),
      stores.grants,
      stores.policy,
      stores.groups,
      stores.devices,
    );
    if (!channel.ok) return channelAnswer(channel);

    const accepted = await acceptPublishRequest(checked.value, member, account, stores);
    if (!accepted.ok) {
      if (accepted.kind === "failure") {
        if (accepted.reason === "revoked") return problem(403, "Forbidden", accepted.message);
        if (accepted.reason === "too_large") return problem(413, "Content Too Large", accepted.message);
        if (accepted.reason === "conflict") return problem(409, "Conflict", accepted.message);
        if (accepted.reason === "forbidden") return problem(403, "Forbidden", accepted.message);
      }
      return problem(500, "Internal Server Error", "The gateway could not accept the message.");
    }
    // The message between two accounts is accepted: `markReplied` sets its grants to `replied`. A store that
    // fails here loses no permission that an account gave, and the accepted message keeps its answer.
    if (checked.value.channel === "conversation" && !isServiceMember(member)) {
      await markReplied(stores.grants, checked.value.recipient, account);
    }
    return publishAnswer(202, accepted.value.id, accepted.value.sequence);
  });
}

/** The sender of `checkChannel` for the member of a connection token: `service:<account>` or `<account>/<deviceId>`. */
function qualifiedSender(member: string, account: string): string {
  return isServiceMember(member) ? member : `${account}/${member}`;
}

/** The answer to a publish request whose channel, grant or group failed its check. */
function channelAnswer(outcome: Outcome<unknown>): Response {
  if (outcome.kind === "failure") {
    if (outcome.reason === "bad_request") return problem(400, "Invalid request", outcome.message);
    if (outcome.reason === "forbidden" || outcome.reason === "revoked") return problem(403, "Forbidden", outcome.message);
    if (outcome.reason === "not_found") return problem(404, "Not Found", outcome.message);
    if (outcome.reason === "conflict") return problem(409, "Conflict", outcome.message);
  }
  return problem(500, "Internal Server Error", "The gateway could not check the channel of the message.");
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

  const sequence = await nextSequence(stores.records, group.id, request.topic);
  if (!sequence.ok) return sequence;

  const settings = await readSettings(stores.topics, request.recipient, request.topic);
  if (!settings.ok) return settings;

  const now = stores.clock.now();
  const expiresAt = messageExpiry(settings.value, request.ttlSeconds, now);
  const message: MessageRecord = {
    id: messageId(now),
    sender,
    recipient: request.recipient,
    channel: request.channel,
    groupId: group.id,
    topic: request.topic,
    sequence: sequence.value,
    expiresAt,
    message: request.message,
  };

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
    sequence: sequence.value,
    expiresAt,
  };
  const added = await addPendingEvent(stores.records, group, pending);
  if (!added.ok) return added;
  return success(message);
}

/** Reads the body of a request and checks it. */
async function readRequest(request: Request): Promise<Outcome<PublishRequest>> {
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

  const { recipient, channel, topic, message, ttl_seconds: ttlSeconds, display_text: displayText, idempotency_key: idempotencyKey } = parsed;
  if (typeof recipient !== "string" || typeof channel !== "string" || typeof topic !== "string" || typeof message !== "string") {
    return malformed();
  }
  if (!isRecipient(recipient) || !isTopic(topic) || !CHANNELS.has(channel)) return invalidNames();
  if (!BASE64URL.test(message)) return invalidMessage();

  const ttl = readTtl(ttlSeconds);
  if (!ttl.ok) return ttl;
  const display = readDisplayText(displayText);
  if (!display.ok) return display;
  const key = readIdempotencyKey(idempotencyKey);
  if (!key.ok) return key;

  return success({
    recipient,
    channel,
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

/** The display text of the body: a text of at most 128 characters, or `null` when the body holds none. */
function readDisplayText(value: unknown): Outcome<string | null> {
  if (value === undefined || value === null) return success(null);
  if (typeof value !== "string" || value.length > MAX_TEXT_LENGTH) {
    return failure("bad_request", "The display text is not valid.");
  }
  return success(value);
}

/** The idempotency key of the body: 1 to 128 printable characters, or the empty text when the body holds none. */
function readIdempotencyKey(value: unknown): Outcome<string> {
  if (value === undefined || value === null || value === "") return success("");
  if (typeof value !== "string" || !isPrintable(value) || value.length > MAX_TEXT_LENGTH) {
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

function notMember(): Failure {
  return failure("forbidden", "The sender is not a member of the group.");
}

function noDevice(): Failure {
  return failure("not_found", "The recipient has no registered device.");
}
