/**
 * The conversations of the client library: the message requests, the
 * conversations with accepted contacts and the blocks.
 *
 * ## An invitation
 *
 * `invite` creates an invite at the gateway and stores the link. The gateway
 * receives the identifier of the invite and the hash of its redemption key,
 * and neither the invite secret nor the identity key of the link.
 *
 * `redeem` stores the link of another person and sends the acceptance, which
 * is the device certificate of this device sealed with the invite secret. The
 * account of a link is the claim of whoever wrote it, so the answer of the
 * gateway must name the account of the link: an answer that names another
 * account removes the link and gives the failure `link`. The redeemer pins
 * nothing here.
 *
 * A redemption sets at the gateway the grant that lets the creator of the
 * invite write to the redeemer. The link of a blocked account is therefore
 * refused with the failure `blocked` before it is stored, and nothing is
 * sent. The acceptance is sent in the turn of the block of the account of the
 * link, and the block is looked at again in that turn, right before the
 * request leaves: a block that holds the turn first makes the link be
 * removed without a request, and a block that waits for the turn removes the
 * grant that the request set. The account of the link is a claim: when the
 * gateway names another account, the grant that the redemption gave to that
 * account is removed at once when it is blocked.
 *
 * `requests` reads the invites of the account, opens the acceptance of each
 * invite in the state `waiting` with the stored link and gives the valid ones
 * to the application. `decide` with `true` pins the identity key of the
 * acceptance, sends the decision `accepted`, records the contact as accepted
 * and opens the conversation; with `false` it sends the decision `declined`.
 * A key that the contact book refuses (`changed_key`) ends `decide` before
 * any decision leaves: only the person replaces a pinned key.
 *
 * `refresh` reads each stored redemption: it pins the key of the link for the
 * state `accepted` and removes the link for the state `declined`. A pin that
 * gives `changed_key` keeps the link for the decision of the person and is
 * reported as it is. Thus the redeemer pins the key of the link only after
 * the creator accepted the redemption, and a changed key is never replaced
 * without the person. `refresh` runs after each connection, at the start of
 * `open` when the contact is not accepted yet, and before the inbox joins a
 * group.
 *
 * A redemption is under way from the moment its link is stored until the
 * answer of the gateway to its request. The gateway answers a read of the
 * redemption with `not_found` when it holds no redemption of this account
 * for the invite, and a read that it took before the request of the
 * redemption says so although the redemption arrives right after it. A
 * refresh therefore leaves a link alone when a request for it was under way
 * when its read started, or started while its read was on its way: the
 * answer of that request decides, and the link stays. It happens by itself
 * when a client redeems a link right after its start, because the connection
 * runs a refresh as it opens.
 *
 * A stored link whose request never arrived, because the application stopped
 * between the two or because the answer was lost, is sent again by the next
 * refresh: the link is stored, so its acceptance can be sealed again. That
 * is the answer for a read that gives `not_found` while no request for the
 * link is under way. A link that the gateway refuses then is removed, so
 * that no link stays for ever without a redemption. The link of a blocked
 * account is removed instead of being sent again: its redemption would give
 * the blocked account a grant at the gateway.
 *
 * ## A conversation
 *
 * `open` gives the identifier of the unbroken conversation with an accepted
 * contact or creates one. An account that is not an accepted contact gives
 * the failure `not_accepted`, and nothing is sent to the gateway. The calls
 * of `open` for one account run one after the other, so that two calls at one
 * moment give one conversation.
 *
 * A conversation is *usable* while its state holds a leaf of this device and
 * a leaf of the other account. An entry that is usable and not `stalled` is
 * the conversation with its account. An entry whose other account has no leaf
 * any more, or from which this device was removed, is *over*.
 *
 * ### The creation of a conversation
 *
 * The entry of a new conversation is stored, with the state of
 * `GroupEngine.create`, before the `create_group` frame leaves. A stop
 * between the two, or an answer that is not known, leaves an entry that has
 * the epoch 0, only the own leaf and no proof of its creation. The next
 * `open` sends `create_group` again with the same identifier:
 *
 * - `group_created` proves the creation.
 * - `conflict` is ambiguous: the gateway holds an unbroken group of these
 *   accounts, which is this group, whose answer was lost, or another one. The
 *   commit that adds the other account tells the two apart. The gateway
 *   answers a `commit` frame for a group that it does not hold with an
 *   `error` frame of the code `not_found`, and a commit for a group that it
 *   holds with a `commit_result` frame, whatever its checks say
 *   (`commitHandler` of `src/groups/commits.ts`). The outbox gives the first
 *   as the failure `not_found`. The same reason comes from a key package that
 *   vanished between the directory and the take, so a `not_found` of that
 *   commit is confirmed by a commit without proposals, which takes no key
 *   package: `not_found` there means that the gateway does not hold the
 *   group. The entry lost to the group of the other side: it is removed, and
 *   `open` takes the old conversation or waits for the welcome of the other
 *   group.
 * - Any other refusal removes the entry as well. Its code is the reason of
 *   the failure when the gateway documents that code; every other code gives
 *   `refused`.
 *
 * An entry with a pending commit, or one whose creation this module saw, is
 * not asked again. A commit may give `unknown` although it succeeds later:
 * the members of the entry are read before a commit is repeated.
 *
 * ### A conversation that is stalled or over
 *
 * The mark `stalled` is a suspicion: only a `create_group` that succeeds
 * proves that the old group is broken. `open` stores the entry of a new
 * group and sends `create_group` for it. When the gateway answers
 * `conflict` and this device holds a stalled entry of the same accounts, the
 * gateway holds an unbroken group of these accounts: the old one, whose mark
 * was a suspicion, or a new one that the other side created at this moment.
 * The new entry is removed, and one commit without proposals goes to the
 * old group, which the gateway accepts only for a group that is unbroken.
 * Then:
 *
 * - the commit is accepted: the old group is intact, its mark is taken off
 *   and its identifier is given at once;
 * - the welcome of another group of the same accounts arrives: a group that
 *   was joined by a welcome for the same two accounts is proof that the old
 *   one is over. `open` gives the identifier of the new group, and the texts
 *   that are still in `outgoing` of the old group are sent in the new
 *   conversation with the same content id, each one time;
 * - a newer commit of the old group arrives: the old group is intact, and
 *   its identifier is given;
 * - none of them comes within 30 seconds: the failure `conflict` is given.
 *
 * So two devices that hold the same broken group as stalled and that open at
 * one moment end in the conversation of the side whose `create_group`
 * succeeded, and no text is sent to the broken group in between. When
 * `create_group` succeeds, the old group was broken: the texts that are
 * still in `outgoing` of the old group are sent in the new conversation with
 * the same content id, each one time.
 *
 * A conversation that is over is replaced in the same way. The gateway
 * refuses a second unbroken group of the same accounts, so this device
 * reports the old group as broken with a `commit_invalid` frame when it is
 * still a member of it. A device that was removed cannot report anything: a
 * `conflict` then gives the failure `over`.
 *
 * ### The conversation that was established last
 *
 * The encrypted storage holds, for each account, the identifier of the
 * conversation that was established last and the entry whose texts are still
 * to be moved into it. A move that a stop interrupted is finished when the
 * conversations open and by the next `open`; a text that is in the new
 * conversation already is not sent again.
 *
 * A text that the gateway accepted in the old conversation is not moved: its
 * own event takes it over in the old group, and a second copy in the new
 * conversation would reach the receiver twice. A text whose answer is not
 * known is moved. A text that stays in the old group is sent again there
 * after every connection, although the gateway refuses a group that is
 * broken: it reaches nobody, and no failure tells the person. A text that
 * is moved reaches the receiver twice only when the gateway accepted it in
 * the old group and its answer was lost; both copies carry the same content
 * id.
 *
 * When the gateway answers `create_group` with `conflict` and this device
 * holds no stalled or over entry, the other side created the conversation:
 * `open` waits for its welcome, at most 30 seconds. The signature of
 * `openConversations` carries no clock, so these seconds are the seconds of
 * the runtime.
 *
 * ## The pending changes of a group
 *
 * A `group_sync` frame is a claim of the gateway about the members of a
 * group. The handler adds a pending member only through `Outbox.commit`: the
 * outbox takes the key packages of the account and gives each one to
 * `GroupEngine.change`, which checks every leaf with `checkMember` of
 * `contacts.ts`. A device whose certificate is not valid, whose certificate
 * names another account or another identity key than the pinned key, or whose
 * account is no contact, is left out, and no commit frame leaves when no
 * device of the account passes. The handler itself adds only accounts of the
 * conversation that are not blocked. It follows a removal only as the
 * replacement of a device: the same commit adds a device of the account of
 * the removed leaf, which the group engine accepts with `checkMember`. A
 * removal alone is ignored, so that a false claim of the gateway cannot
 * remove a device from a conversation.
 *
 * A commit waits for its own event. The handler starts the commit and
 * returns, outside of the turn of the group and outside of the turn of the
 * storage: no frame waits behind it.
 *
 * ## The rule of a welcome
 *
 * `prepare` reads the redemptions. It gives a failure only when the
 * redemption of an account could not be read for a reason that passes, which
 * is `unknown` or `rate_limited`: a definite failure about one redemption, a
 * failed decline or a changed key that waits for the decision of the person
 * holds no welcome of another contact back. `prepare` runs inside the turn of
 * the new group and reads no group.
 *
 * `admit` accepts the accounts that are exactly the own one and one accepted
 * contact that is not blocked, each one time. A group whose accounts hold
 * another leaf is refused with a receipt and no sign for a blocked person.
 *
 * ## A block
 *
 * `block` stores the account and removes at the gateway the grant that lets
 * it write to this account. It sends no frame to a group, and nothing tells
 * the blocked account about the block. It removes the stored links of the
 * account as well, so that no refresh sends a redemption of it again. A
 * removal that gives no success keeps the block and is tried again after the
 * next connection. A redemption of a blocked account is declined and is no
 * message request.
 *
 * The block holds in the application as well. The inbox gets an `EventRule`
 * that refuses the sender of a message whose account is blocked: such a
 * message, whatever its kind, advances the state of its group and gets its
 * receipt, and it is neither stored nor given to the application, and it
 * changes no timer. That is the fate of a message that the gateway accepted
 * before the block as well as of a message that a dishonest gateway delivers
 * after it. An event of a blocked account that is still in `undelivered`
 * when the block comes is dropped with its stored copy. The rule reads the
 * mark of the block in the storage and takes no turn.
 *
 * `unblock` sets the grant of an accepted contact at the gateway again and
 * removes the block only then: a grant that fails keeps the block. An
 * account that is no accepted contact gets no grant, and an account that is
 * not blocked is left as it is. `blocks` lists the blocked accounts. The
 * calls of `block` and `unblock` for one account run one after the other,
 * and the removal of the grants after a connection takes the same turn: it
 * looks at the block of each account in the turn of that account, so that it
 * never removes the grant of an account that was unblocked after the list
 * was read.
 *
 * ## The end
 *
 * `close` ends the conversations. The wait for a welcome ends at once, and
 * each call of `open` that is open settles with
 * `unknown("The conversations are closed.")` at once, whatever it waits for;
 * a later call of `open` gives that result without a request, a frame or a
 * commit. The request that is under way is ended, and no request, frame,
 * commit or `group_sync` work starts after `close`. A later call of `invite`,
 * `redeem`, `refresh`, `requests`, `decide`, `block` or `unblock` gives
 * `unknown` as well, and a call that is open ends with its request. `blocks`
 * and `blocked` read the storage as before. A second `close` does nothing.
 *
 * What is stored stays stored as it is: a block mark, a stored link, an
 * accepted contact and the entry of a conversation that was not sent are
 * taken up by the next start.
 *
 * ## What is stored
 *
 * | Name | Value |
 * | --- | --- |
 * | `invite/<id>` | the link of an invite of this account |
 * | `redemption/<id>` | the link of an invite that this account redeemed |
 * | `accepted/<account>` | `1` for a contact whose invite was accepted |
 * | `block/<account>` | `1` for a blocked account |
 * | `conversation/<account>` | the conversation that was established last and the entry whose texts are to be moved into it |
 *
 * The module uses only interfaces that a browser and the Bun runtime both
 * have. It writes nothing to a log, and no failure names a token, a key, a
 * link or a text of a message.
 */

import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { Connection } from "./connection.ts";
import type { ContactBook } from "./contacts.ts";
import { messageKey, onGroupChange, outgoingKey, type GroupBook, type GroupEntry } from "./groups.ts";
import type { Identity } from "./identity.ts";
import type { EventRule, Inbox, JoinRule } from "./inbox.ts";
import { createInviteLink, openAcceptance, parseInviteLink, redemptionKey, sealAcceptance, type InviteLink } from "./invites.ts";
import { toBase64Url } from "./keys.ts";
import type { GroupCrypto, GroupEngine } from "./mls.ts";
import { frameReason, isSentRecord, type Outbox, type Replacement } from "./outbox.ts";
import type { SealedStore } from "./store.ts";
import { gatewayOrigin, type ConnectionTokens } from "./token.ts";

/** The conversations of one client device. */
export interface Conversations {
  /** The identifier of the unbroken conversation with an accepted contact, which is created when there is none. */
  open(account: string): Promise<Outcome<string>>;
  /** Blocks an account: no message of it reaches this account any more, and it gets no sign of the block. */
  block(account: string): Promise<Outcome<void>>;
  /** Unblocks an account: an accepted contact gets its grant at the gateway again, and only then is the block removed. */
  unblock(account: string): Promise<Outcome<void>>;
  /** The blocked accounts. */
  blocks(): Promise<Outcome<string[]>>;
  /** Whether an account is blocked. A storage that cannot tell counts as blocked. */
  blocked(account: string): Promise<boolean>;
  /** Ends the conversations: the wait for a welcome ends, each open call of `open` settles with `unknown`, and no request, frame or commit starts any more. */
  close(): void;
}

/** The invitations of one client device. */
export interface Invitations {
  /** Creates an invite at the gateway and gives the link of the invite. */
  invite(): Promise<Outcome<string>>;
  /** Redeems an invite link: stores the link and sends the acceptance. */
  redeem(link: string): Promise<Outcome<void>>;
  /** Reads each stored redemption and pins the key of a link whose redemption the creator accepted. */
  refresh(): Promise<Outcome<void>>;
  /** The valid redemptions that wait for the decision of the person. */
  requests(): Promise<Outcome<MessageRequest[]>>;
  /** Accepts or declines the redemption of an invite of this account. */
  decide(inviteId: string, accept: boolean): Promise<Outcome<void>>;
}

/** A redemption that waits for the decision of the person. */
export interface MessageRequest {
  /** The identifier of the invite. */
  inviteId: string;
  /** The account that redeemed the invite. */
  account: string;
}

const MESSAGES = {
  link: "The invite link is not valid.",
  not_accepted: "The contact did not accept a message request.",
  changed_key: "The identity key of the contact changed.",
  blocked: "The account is blocked.",
  account: "The account cannot be blocked.",
  invite: "The invite is not known.",
  acceptance: "The acceptance does not belong to this invite.",
  decision: "The invite waits for no decision.",
  welcome: "The other side did not add this device to the conversation.",
  over: "The conversation is over.",
  group: "The gateway refused the conversation.",
  origin: "The origin of the gateway is not known.",
  proof: "The proof of the request cannot be signed.",
  no_answer: "The gateway did not answer the request.",
  bad_answer: "The answer of the gateway is not valid.",
  refused: "The gateway refused the request.",
  not_found: "The gateway found no such invite.",
  rate_limited: "The gateway limits the requests.",
  bad_request: "The gateway did not accept the request.",
  fault: "The conversation could not be opened.",
  closed: "The conversations are closed.",
} as const;

/** The prefix of the name under which the encrypted storage holds the link of an invite of this account. */
const INVITE_PREFIX = "invite/";

/** The prefix of the name under which the encrypted storage holds the link of an invite that this account redeemed. */
const REDEMPTION_PREFIX = "redemption/";

/** The prefix of the name under which the encrypted storage holds an accepted contact. */
const ACCEPTED_PREFIX = "accepted/";

/** The prefix of the name under which the encrypted storage holds a blocked account. */
const BLOCK_PREFIX = "block/";

/** The prefix of the name under which the encrypted storage holds the conversation that was established last. */
const CONVERSATION_PREFIX = "conversation/";

/** The type of the frame that tells the pending changes of a group. */
const SYNC_TYPE = "group_sync";

/** The kind of the group of a conversation. */
const CONVERSATION = "conversation";

/** The states of an invite. */
const WAITING = "waiting";
const ACCEPTED = "accepted";
const DECLINED = "declined";

/** The decisions about a redemption. */
const DECISION_ACCEPTED = "accepted";
const DECISION_DECLINED = "declined";

/** The reason of a pin that the person must decide about. */
const CHANGED_KEY = "changed_key";

/** The state of a contact whose identity key is not the pinned key. */
const CHANGED = "changed";

/** The state of a contact whose key an invite link gave. */
const INVITED = "invited";

/** The reason of the gateway for a request or a frame that names a thing it does not hold. */
const NOT_FOUND = "not_found";

/** The reason of the outbox for a message that is in a conversation already. */
const DUPLICATE = "duplicate";

/** The reason of the outbox for a message that the gateway refused. */
const REFUSED = "refused";

/** The reason of a request that the gateway limits. */
const RATE_LIMITED = "rate_limited";

/** The number of times that `open` reads the entries again after it removed an entry that the gateway does not hold. */
const OPEN_ROUNDS = 4;

/** The number of bytes of the identifier of a group. */
const GROUP_ID_BYTES = 32;

/** The seconds that `open` waits for the welcome of a conversation that the other side created. */
const WELCOME_SECONDS = 30;

/** The milliseconds after which a request without an answer is a network fault. */
const REQUEST_MILLISECONDS = 20_000;

/** The value of an accepted contact and of a blocked account in the encrypted storage. */
const MARK = "1";

/** An invite of this account, as the gateway lists it. */
interface InviteEntry {
  id: string;
  state: string;
  redeemer: string | null;
  acceptance: string | null;
}

/** An entry of a conversation with an account. */
interface Conversation {
  id: string;
  entry: GroupEntry;
}

/** The conversation with an account that was established last, and the entry whose texts are still to be moved into it. */
interface Pointer {
  group: string;
  from: string | null;
}

/** What one run of `refresh` found. */
interface Refreshed {
  /** The first result that is not a success. */
  first: Failure | Unknown | null;
  /** The first result of a redemption that is not a success for a reason that passes: `unknown` or `rate_limited`. */
  held: Failure | Unknown | null;
}

/** What the requests that send the acceptance of an invite had done. */
interface Posts {
  /** The number of requests that started. */
  begun: number;
  /** The number of requests that ended. */
  ended: number;
}

/** The pending changes of a group in a `group_sync` frame. */
interface SyncFrame {
  groupId: string;
  additions: { account: string; deviceId: string }[];
  removals: string[];
}

/**
 * Opens the conversations of a device on the encrypted storage of the library.
 *
 * The function gives the inbox its `JoinRule`: `prepare` is `refresh`, and
 * `admit` accepts the own account with one accepted contact that is not
 * blocked. A `changed_key` that waits for the decision of the person does not
 * hold a welcome back. It takes the `group_sync` frames of the `connection`
 * and reads the stored redemptions after each connection.
 */
export function openConversations(
  connection: Connection,
  tokens: ConnectionTokens,
  identity: Identity,
  engine: GroupEngine & GroupCrypto,
  groups: GroupBook,
  book: ContactBook,
  inbox: Inbox,
  outbox: Outbox,
  store: SealedStore,
): Conversations & Invitations {
  const origin = gatewayOrigin(tokens);
  const me = identity.account;
  /** The call of `open` that runs for each account. */
  const opens = new Map<string, Promise<unknown>>();
  /** The call of `block` or `unblock` that runs for each account. */
  const blockTurns = new Map<string, Promise<unknown>>();
  /** The requests that send the acceptance of an invite, by the identifier of the invite. */
  const posts = new Map<string, Posts>();
  /** The run of `refresh` that runs, after the runs that were started before it. */
  let refreshing: Promise<unknown> = Promise.resolve();
  /** The identifiers of the groups whose creation this module saw. */
  const created = new Set<string>();
  /** The conversation that was established last with each account, as far as this module read it. */
  const pointers = new Map<string, Pointer | null>();
  /** Whether `close` was called. */
  let closed = false;
  /** Ends the request that is under way. */
  const ending = new AbortController();
  /** Gives the calls of `open` that are open the result that they settle with at `close`. */
  let settleOpen: (outcome: Unknown) => void = () => undefined;
  const ended = new Promise<Unknown>((resolve) => {
    settleOpen = resolve;
  });
  /** The waits for a welcome that are open, each with the function that ends it. */
  const welcomes = new Set<(outcome: Outcome<string>) => void>();

  /** Sends a frame to the gateway. Closed conversations send no frame. */
  function sendFrame(frame: object): Promise<Outcome<object>> {
    if (closed) return Promise.resolve(unknown(MESSAGES.closed));
    return connection.send(frame);
  }

  /** Sends a request to the gateway with the connection token of the device and a proof of possession. */
  async function request(method: string, path: string, body?: object): Promise<Outcome<string>> {
    if (origin === null) return failure("origin", MESSAGES.origin);
    if (closed) return unknown(MESSAGES.closed);
    const current = await tokens.current();
    if (!current.ok) return current;
    const url = `${origin}${path}`;
    const token = current.value.token;
    let proof: string;
    try {
      proof = await tokens.proof(method, url, token);
    } catch {
      return failure("proof", MESSAGES.proof);
    }
    if (closed) return unknown(MESSAGES.closed);
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), REQUEST_MILLISECONDS);
    const end = (): void => controller.abort();
    ending.signal.addEventListener("abort", end, { once: true });
    let status: number;
    let text: string;
    try {
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          dpop: proof,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      status = response.status;
      text = await response.text();
    } catch {
      // The request was ended, or it failed: no answer came.
      return unknown(MESSAGES.no_answer);
    } finally {
      clearTimeout(deadline);
      ending.signal.removeEventListener("abort", end);
    }
    if (status >= 200 && status < 300) return success(text);
    if (status === 401 || status === 403) return failure("refused", MESSAGES.refused);
    if (status === 404) return failure("not_found", MESSAGES.not_found);
    if (status === 409) return failure("conflict", MESSAGES.refused);
    if (status === 429) return failure("rate_limited", MESSAGES.rate_limited);
    if (status >= 400 && status < 500) return failure("bad_request", MESSAGES.bad_request);
    return unknown(MESSAGES.no_answer);
  }

  /** The JSON of the text of an answer of the gateway. */
  function json(text: string): Outcome<unknown> {
    try {
      return success(JSON.parse(text));
    } catch {
      return unknown(MESSAGES.bad_answer);
    }
  }

  /** The link that is stored under a name, or `null` when the storage holds no valid link of that invite. */
  async function storedLink(prefix: string, id: string): Promise<Outcome<InviteLink | null>> {
    const stored = await store.read(`${prefix}${id}`);
    if (!stored.ok) return stored;
    if (stored.value === null) return success(null);
    const link = parseInviteLink(stored.value);
    return success(link.ok && link.value.id === id ? link.value : null);
  }

  /** The links that are stored under a prefix. */
  async function storedLinks(prefix: string): Promise<Outcome<InviteLink[]>> {
    const names = await store.list(prefix);
    if (!names.ok) return names;
    const links: InviteLink[] = [];
    for (const name of names.value) {
      const link = await storedLink(prefix, name.slice(prefix.length));
      if (!link.ok) return link;
      if (link.value !== null) links.push(link.value);
    }
    return success(links);
  }

  /** Removes the link of a redemption that is over. */
  async function forget(link: InviteLink): Promise<Outcome<void>> {
    const removed = await store.remove(`${REDEMPTION_PREFIX}${link.id}`);
    return removed.ok ? success(undefined) : removed;
  }

  /** Whether an account is blocked. A storage that cannot tell counts as blocked. */
  async function blocked(account: string): Promise<boolean> {
    const stored = await store.read(`${BLOCK_PREFIX}${account}`);
    return !stored.ok || stored.value !== null;
  }

  /** Whether an account is a contact whose invite was accepted. */
  async function isAccepted(account: string): Promise<Outcome<boolean>> {
    const marked = await store.read(`${ACCEPTED_PREFIX}${account}`);
    if (!marked.ok) return marked;
    if (marked.value === null) return success(false);
    const contact = await book.read(account);
    if (!contact.ok) return contact;
    return success(contact.value !== null);
  }

  /** The invites of this account at the gateway. */
  async function ownInvites(): Promise<Outcome<InviteEntry[]>> {
    const answer = await request("GET", "/v1/invites");
    if (!answer.ok) return answer;
    const value = json(answer.value);
    if (!value.ok) return value;
    if (!Array.isArray(value.value)) return unknown(MESSAGES.bad_answer);
    const entries: InviteEntry[] = [];
    for (const item of value.value) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.state !== "string") {
        return unknown(MESSAGES.bad_answer);
      }
      entries.push({ id: item.id, state: item.state, redeemer: text(item.redeemer), acceptance: text(item.acceptance) });
    }
    return success(entries);
  }

  /** Declines each waiting redemption of a blocked account. */
  async function declineBlocked(entries: InviteEntry[]): Promise<Outcome<void>> {
    let first: Failure | Unknown | null = null;
    for (const entry of entries) {
      if (entry.state !== WAITING || entry.redeemer === null || !(await blocked(entry.redeemer))) continue;
      const answer = await request("PUT", `/v1/invites/${encodeURIComponent(entry.id)}/decision`, { decision: DECISION_DECLINED });
      if (!answer.ok) first ??= answer;
    }
    return first ?? success(undefined);
  }

  /** Removes the stored links of the invites that the gateway holds no more. Only the names that were listed before the answer of the gateway are pruned. */
  async function pruneInvites(names: string[], entries: InviteEntry[]): Promise<Outcome<void>> {
    const known = new Set(entries.map((entry) => entry.id));
    for (const name of names) {
      if (known.has(name.slice(INVITE_PREFIX.length))) continue;
      const removed = await store.remove(name);
      if (!removed.ok) return removed;
    }
    return success(undefined);
  }

  /** Reads one stored redemption: it pins the key of the link for the state `accepted` and removes the link for `declined`. */
  async function refreshOne(link: InviteLink): Promise<Outcome<void>> {
    // The counts are copied: the requests that start from now on change the counts of the map.
    const before = { ...(posts.get(link.id) ?? { begun: 0, ended: 0 }) };
    const answer = await request("GET", `/v1/invites/${encodeURIComponent(link.id)}/redemption`);
    if (!answer.ok) {
      if (answer.kind !== "failure" || answer.reason !== "not_found") return answer;
      // The gateway holds no redemption of this account for the invite. A request that was under way when the read
      // started, or that started while the read was on its way, may come after the read at the gateway: the answer
      // of that request decides, and the link stays until then.
      const now = posts.get(link.id) ?? { begun: 0, ended: 0 };
      if (before.ended < before.begun || now.begun !== before.begun) return success(undefined);
      // No request is under way: the acceptance never arrived. The stored link is sent again, and the link of a
      // blocked account is removed in the turn of its block.
      return send(link, success(undefined));
    }
    const value = json(answer.value);
    if (!value.ok) return value;
    if (!isRecord(value.value) || value.value.id !== link.id || value.value.account !== link.account) {
      return refuseLink(link, isRecord(value.value) ? text(value.value.account) : null);
    }
    const state = value.value.state;
    if (state === ACCEPTED) {
      // The creator accepted the redemption: only now the key of the link is pinned. A `changed_key` keeps the
      // link for the decision of the person, and the failure is reported as it is.
      const pinned = await book.pin(link.account, link.identityKey, INVITED);
      if (!pinned.ok) return pinned;
      const marked = await store.write(`${ACCEPTED_PREFIX}${link.account}`, MARK);
      if (!marked.ok) return marked;
      return forget(link);
    }
    if (state === DECLINED) return forget(link);
    if (state === WAITING) return success(undefined);
    return unknown(MESSAGES.bad_answer);
  }

  /** One run of `refresh`: the stored redemptions, then the waiting redemptions of blocked accounts. */
  async function runRefresh(): Promise<Refreshed> {
    if (closed) {
      const fault = unknown(MESSAGES.closed);
      return { first: fault, held: fault };
    }
    let first: Failure | Unknown | null = null;
    let held: Failure | Unknown | null = null;
    const links = await storedLinks(REDEMPTION_PREFIX);
    if (!links.ok) {
      first = links;
      if (passes(links)) held = links;
    } else {
      for (const link of links.value) {
        const outcome = await refreshOne(link);
        if (outcome.ok) continue;
        first ??= outcome;
        if (passes(outcome)) held ??= outcome;
      }
    }

    // The names are listed before the gateway answers: a link that `invite` stores while the answer is on its way is not pruned.
    const names = await store.list(INVITE_PREFIX);
    if (!names.ok) return { first: first ?? names, held };
    const listed = await ownInvites();
    if (!listed.ok) return { first: first ?? listed, held };
    const declined = await declineBlocked(listed.value);
    if (!declined.ok) first ??= declined;
    const pruned = await pruneInvites(names.value, listed.value);
    if (!pruned.ok) first ??= pruned;
    return { first, held };
  }

  /** Reads the stored redemptions, one run after the other. */
  function readRedemptions(): Promise<Refreshed> {
    const run = refreshing.then(runRefresh).catch((): Refreshed => {
      const fault = unknown(MESSAGES.fault);
      return { first: fault, held: fault };
    });
    refreshing = run.then(settled, settled);
    return run;
  }

  /** Reads the stored redemptions and gives the first result that is not a success. */
  async function refresh(): Promise<Outcome<void>> {
    if (closed) return unknown(MESSAGES.closed);
    const found = await readRedemptions();
    return found.first ?? success(undefined);
  }

  /** Reads the stored redemptions before a welcome and gives a failure only when a redemption could not be read for a reason that passes. */
  async function prepare(): Promise<Outcome<void>> {
    const found = await readRedemptions();
    return found.held ?? success(undefined);
  }

  /** Checks the answer to a redemption: the gateway must name the invite of the link and its creator. */
  async function redeemed(link: InviteLink, answer: string): Promise<Outcome<void>> {
    const value = json(answer);
    if (!value.ok) return value;
    if (!isRecord(value.value) || value.value.id !== link.id || value.value.account !== link.account) {
      return refuseLink(link, isRecord(value.value) ? text(value.value.account) : null);
    }
    return success(undefined);
  }

  /**
   * Removes the link of a redemption whose answer names another account than the link, and gives the failure `link`.
   *
   * The account of a link is a claim: the gateway names the creator of the invite. A blocked creator keeps no
   * grant that the redemption gave it, whatever the link claimed.
   */
  async function refuseLink(link: InviteLink, named: string | null): Promise<Outcome<void>> {
    const removed = await forget(link);
    if (!removed.ok) return removed;
    if (named === null || named === link.account || !(await blocked(named))) return failure("link", MESSAGES.link);
    const revoked = await revoke(named);
    return revoked.ok ? failure("link", MESSAGES.link) : revoked;
  }

  /**
   * Sends the acceptance of a link to the gateway, in the turn of the block of the account of the link.
   *
   * The block of that account is looked at in its turn, right before the request leaves: a block that holds the
   * turn first makes the link be removed without a request, and a block that waits for the turn removes the
   * grant that the request set. `refused` is the result for a link that is removed this way.
   *
   * A link that the gateway refuses is removed. A link whose answer is not known stays: a later refresh reads its
   * redemption or sends it again.
   */
  function send(link: InviteLink, refused: Outcome<void>): Promise<Outcome<void>> {
    return onBlockTurn(link.account, async () => {
      if (await blocked(link.account)) {
        const removed = await forget(link);
        return removed.ok ? refused : removed;
      }
      const count = posts.get(link.id) ?? { begun: 0, ended: 0 };
      count.begun += 1;
      posts.set(link.id, count);
      let answer: Outcome<string>;
      try {
        answer = await request("POST", `/v1/invites/${encodeURIComponent(link.id)}/redemption`, {
          key: await redemptionKey(link),
          acceptance: await sealAcceptance(link, identity),
        });
      } catch {
        return unknown(MESSAGES.fault);
      } finally {
        count.ended += 1;
      }
      if (answer.ok) return redeemed(link, answer.value);
      // A link whose key is wrong or whose invite is gone is of no use. An invite that is used may be the
      // redemption of this account whose answer was lost.
      if (answer.kind !== "failure") return answer;
      if (answer.reason === "conflict") return settleUsed(link, answer);
      if (answer.reason === "refused" || answer.reason === "not_found" || answer.reason === "bad_request") {
        const removed = await forget(link);
        return removed.ok ? answer : removed;
      }
      return answer;
    });
  }

  /** The answer to a redemption whose invite the gateway holds as used: it is this account's when the gateway gives its redemption. */
  async function settleUsed(link: InviteLink, used: Failure): Promise<Outcome<void>> {
    const answer = await request("GET", `/v1/invites/${encodeURIComponent(link.id)}/redemption`);
    if (answer.ok) return redeemed(link, answer.value);
    if (answer.kind === "failure" && answer.reason === "not_found") {
      const removed = await forget(link);
      return removed.ok ? used : removed;
    }
    return answer;
  }

  /** Whether an entry is the conversation of this account with an account. */
  function isConversation(entry: GroupEntry, account: string): boolean {
    return entry.kind === CONVERSATION && sameAccounts(entry.accounts, me, account);
  }

  /** Whether the state of an entry holds a leaf of this device and a leaf of an account. */
  function isUsable(entry: GroupEntry, account: string): boolean {
    const names = entry.state?.accounts ?? [];
    return names.includes(me) && names.includes(account);
  }

  /** Whether an entry is a conversation that was stored and whose creation is not proven: the epoch 0 and only the own leaf. */
  function isUnfinished(entry: GroupEntry): boolean {
    const state = entry.state;
    return state !== null && !entry.stalled && state.epoch === 0 && state.accounts.length === 1 && state.accounts[0] === me;
  }

  /** Whether a conversation is over: the other account has no leaf any more, or this device was removed. */
  function isOver(entry: GroupEntry, account: string): boolean {
    return !isUsable(entry, account) && !isUnfinished(entry);
  }

  /** The entries of the conversations with an account that hold a state. */
  async function entriesOf(account: string): Promise<Outcome<Conversation[]>> {
    const ids = await groups.list();
    if (!ids.ok) return ids;
    const found: Conversation[] = [];
    for (const id of ids.value) {
      const read = await groups.read(id);
      if (!read.ok) return read;
      const entry = read.value;
      if (entry !== null && entry.state !== null && isConversation(entry, account)) found.push({ id, entry });
    }
    return success(found);
  }

  /** The conversation with an account that was established last, or `null`. */
  async function pointerOf(account: string): Promise<Outcome<Pointer | null>> {
    const known = pointers.get(account);
    if (known !== undefined) return success(known);
    const stored = await store.read(`${CONVERSATION_PREFIX}${account}`);
    if (!stored.ok) return stored;
    const pointer = parsePointer(stored.value);
    pointers.set(account, pointer);
    return success(pointer);
  }

  /** Records the conversation with an account that is established from now on. */
  async function remember(account: string, pointer: Pointer): Promise<Outcome<void>> {
    const known = pointers.get(account);
    if (known !== undefined && known !== null && known.group === pointer.group && known.from === pointer.from) {
      return success(undefined);
    }
    const written = await store.write(`${CONVERSATION_PREFIX}${account}`, JSON.stringify(pointer));
    if (!written.ok) return written;
    pointers.set(account, pointer);
    return success(undefined);
  }

  /** Removes the entry of a group. */
  function remove(groupId: string): Promise<Outcome<void>> {
    return groups.update(groupId, () => Promise.resolve(success({ entry: null, result: undefined })));
  }

  /** Takes the mark `stalled` off an entry. */
  function clearStalled(groupId: string): Promise<Outcome<void>> {
    return groups.update(groupId, (entry) =>
      Promise.resolve(success({ entry: entry === null || !entry.stalled ? entry : { ...entry, stalled: false }, result: undefined })),
    );
  }

  /** The `create_group` frame of the conversation of this account with an account. */
  function createFrame(groupId: string, account: string): object {
    return { type: "create_group", kind: CONVERSATION, accounts: [me, account], service: null, group_id: groupId };
  }

  /** Adds an account to a conversation whose entry holds no leaf of it. */
  async function join(groupId: string, account: string): Promise<Outcome<string>> {
    const found = await groups.read(groupId);
    if (!found.ok) return found;
    const entry = found.value;
    if (entry !== null && isUsable(entry, account)) return success(groupId);
    if (closed) return unknown(MESSAGES.closed);
    const committed = await outbox.commit(groupId, [account], []);
    if (committed.ok) return success(groupId);
    // A commit may give `unknown` although its event arrives later: the members of the entry tell whether it did.
    const again = await groups.read(groupId);
    if (again.ok && again.value !== null && isUsable(again.value, account)) return success(groupId);
    return committed;
  }

  /** Whether a text is in a conversation: in its outgoing messages, or stored as a message that the inbox took over. */
  async function isIn(groupId: string, contentId: string): Promise<boolean> {
    const messageId = `${groupId}/${me}/${contentId}`;
    const found = await groups.read(groupId);
    if (found.ok && found.value !== null && found.value.outgoing.some((item) => item.messageId === messageId)) return true;
    const stored = await store.read(messageKey(messageId));
    return stored.ok && stored.value !== null;
  }

  /**
   * Moves the texts that are still in `outgoing` of an old conversation into a new one.
   *
   * Each text is sent in the new conversation with the same content id, so its identifier there is the new group, the
   * sender and that content id. The outbox refuses a text that is in the new conversation already, so a move that
   * is repeated sends nothing twice. A text that is in the new conversation, or that the gateway refused, leaves
   * the old group with its record; a text that is in neither stays for the next move.
   *
   * A text that the gateway accepted in the old conversation stays there with its record: its own event takes it
   * over, and a copy in the new conversation would reach the receiver a second time. A text whose answer is not
   * known is moved. A record that cannot be read ends the move before that text: nothing is decided on a guess.
   */
  async function moveTexts(sourceId: string, newId: string): Promise<Outcome<void>> {
    const found = await groups.read(sourceId);
    if (!found.ok) return found;
    const entry = found.value;
    if (entry === null) return success(undefined);
    let first: Failure | Unknown | null = null;
    for (const message of [...entry.outgoing]) {
      const record = await store.read(outgoingKey(message.messageId));
      if (!record.ok) return record;
      if (isSentRecord(record.value)) continue;
      if (closed) return unknown(MESSAGES.closed);
      const sent = await outbox.send(newId, message.content);
      // The outbox stores a message in its group before it sends it: a text that is there is moved, whatever became of its frame.
      const over =
        sent.ok ||
        (sent.kind === "failure" && (sent.reason === DUPLICATE || sent.reason === REFUSED)) ||
        (await isIn(newId, message.content.id));
      if (!over) {
        first ??= sent;
        continue;
      }
      const removed = await store.remove(outgoingKey(message.messageId));
      if (!removed.ok) return removed;
      const cleared = await groups.update(sourceId, (current) =>
        Promise.resolve(
          success({
            entry: current === null ? null : { ...current, outgoing: current.outgoing.filter((item) => item.messageId !== message.messageId) },
            result: undefined,
          }),
        ),
      );
      if (!cleared.ok) return cleared;
    }
    return first ?? success(undefined);
  }

  /** Makes a conversation the one with an account: the texts of the conversations that it replaces are moved into it. */
  async function settle(account: string, sources: string[], target: string): Promise<Outcome<void>> {
    for (const source of sources) {
      if (source === target) continue;
      // The entry is recorded before its texts move, so that a stop in the middle is finished when the conversations open and by the next `open`.
      const marked = await remember(account, { group: target, from: source });
      if (!marked.ok) return marked;
      const moved = await moveTexts(source, target);
      if (!moved.ok) return moved;
    }
    return remember(account, { group: target, from: null });
  }

  /**
   * Waits for the welcome of a conversation that the other side created, at most 30 seconds of the runtime.
   *
   * With `old`, the wait ends as well when a commit of the group `old.id` moved its state beyond the epoch
   * `old.epoch`: the gateway accepted a commit for that group, so it holds the group as one that is unbroken, and
   * the identifier of that group is given.
   */
  function waitForWelcome(account: string, old: { id: string; epoch: number } | null): Promise<Outcome<string>> {
    if (closed) return Promise.resolve(unknown(MESSAGES.closed));
    return new Promise((resolve) => {
      let finished = false;
      const finish = (outcome: Outcome<string>): void => {
        if (finished) return;
        finished = true;
        welcomes.delete(finish);
        stop();
        clearTimeout(timer);
        resolve(outcome);
      };
      const check = async (groupId: string): Promise<void> => {
        try {
          const found = await groups.read(groupId);
          if (!found.ok || found.value === null) return;
          const entry = found.value;
          if (old !== null && groupId === old.id) {
            if (entry.state !== null && entry.state.epoch > old.epoch) finish(success(old.id));
            return;
          }
          if (entry.state === null || entry.stalled || !isConversation(entry, account) || !isUsable(entry, account)) return;
          const remembered = await remember(account, { group: groupId, from: null });
          finish(remembered.ok ? success(groupId) : remembered);
        } catch {
          // A check that fails waits for the next change of a group.
        }
      };
      const stop = onGroupChange(groups, (groupId: string) => {
        void check(groupId);
      });
      welcomes.add(finish);
      const timer = setTimeout(() => finish(failure("conflict", MESSAGES.welcome)), WELCOME_SECONDS * 1000);
      void (async () => {
        const ids = await groups.list();
        if (!ids.ok) {
          finish(ids);
          return;
        }
        for (const id of ids.value) await check(id);
      })().catch(() => finish(unknown(MESSAGES.fault)));
    });
  }

  /**
   * Takes up the creation of a conversation whose entry has no proof of its creation.
   *
   * `null` means that the gateway does not hold the group: the entry was removed, and `open` reads the entries again.
   */
  async function recover(item: Conversation, account: string, sources: string[]): Promise<Outcome<string> | null> {
    const { id, entry } = item;
    if (entry.pending === null && !created.has(id)) {
      const answer = await sendFrame(createFrame(id, account));
      if (!answer.ok) return answer;
      const type = textOf(answer.value, "type");
      if (type === "error") {
        const code = textOf(answer.value, "code");
        if (code !== "conflict") {
          const removed = await remove(id);
          return removed.ok ? failure(frameReason(code), MESSAGES.group) : removed;
        }
        // The gateway holds an unbroken group of these accounts: this one, whose answer was lost, or another one.
        // The commit of `join` tells the two apart.
      } else if (type === "group_created" && textOf(answer.value, "group_id") === id) {
        created.add(id);
      } else {
        return unknown(MESSAGES.bad_answer);
      }
    }

    const joined = await join(id, account);
    if (!joined.ok) {
      if (joined.kind === "failure" && joined.reason === NOT_FOUND) {
        // A commit without proposals takes no key package: `not_found` can only be the answer for a group that the gateway does not hold.
        if (closed) return unknown(MESSAGES.closed);
        const probe = await outbox.commit(id, [], []);
        if (probe.kind === "failure" && probe.reason === NOT_FOUND) {
          const removed = await remove(id);
          return removed.ok ? null : removed;
        }
      }
      return joined;
    }
    created.add(id);
    const settled = await settle(account, sources, id);
    return settled.ok ? success(id) : settled;
  }

  /** Gives the identifier of an old group that is intact: its mark is taken off, and a move that a stop interrupted is still to be finished. */
  async function intact(account: string, groupId: string, pending: string | null): Promise<Outcome<string>> {
    const cleared = await clearStalled(groupId);
    if (!cleared.ok) return cleared;
    const remembered = await remember(account, { group: groupId, from: pending !== groupId ? pending : null });
    return remembered.ok ? success(groupId) : remembered;
  }

  /**
   * Decides which conversation with an account is the one, after the gateway answered `conflict` to the creation of a new group while this device holds a stalled entry of the same accounts.
   *
   * The gateway holds an unbroken group of these accounts: the old one, whose mark was a suspicion, or a new one
   * that the other side created. One commit without proposals goes to the old group, which the gateway accepts only
   * for a group that is unbroken. A refusal leaves two proofs to wait for: the welcome of another group of the same
   * accounts, which proves that the old one is over, or a newer commit of the old group, which proves that it is
   * unbroken. Without either within 30 seconds the failure `conflict` is given.
   */
  async function afterConflict(account: string, source: Conversation, epoch: number, pending: string | null): Promise<Outcome<string>> {
    if (closed) return unknown(MESSAGES.closed);
    const probed = await outbox.probe(source.id);
    const proof = probed.ok ? success(source.id) : await waitForWelcome(account, { id: source.id, epoch });
    if (!proof.ok) return proof;
    if (proof.value === source.id) return intact(account, source.id, pending);
    // The texts that wait in the old group go into the group of the other side.
    const sources = [...new Set([source.id, pending].filter((id): id is string => id !== null && id !== undefined))];
    const settled = await settle(account, sources, proof.value);
    return settled.ok ? success(proof.value) : settled;
  }

  /** Creates the conversation with an account and adds the account to it. */
  async function start(account: string, source: Conversation | null, pending: string | null): Promise<Outcome<string>> {
    const contact = await book.read(account);
    if (!contact.ok) return contact;
    if (contact.value === null) return failure("not_accepted", MESSAGES.not_accepted);
    if (contact.value.state === CHANGED) return failure(CHANGED_KEY, MESSAGES.changed_key);

    // A conversation that is over and whose group this device is still a member of is reported as broken, so that
    // a new group can take its place. A device that was removed cannot report anything.
    if (source !== null && isOver(source.entry, account) && (source.entry.state?.accounts.includes(me) ?? false)) {
      await sendFrame({ type: "commit_invalid", group_id: source.id });
    }

    const groupId = toBase64Url(crypto.getRandomValues(new Uint8Array(GROUP_ID_BYTES)));
    const state = await engine.create(groupId);
    if (!state.ok) return state;
    const entry: GroupEntry = {
      kind: CONVERSATION,
      accounts: [me, account],
      state: state.value,
      number: 0,
      sequence: null,
      pending: null,
      outgoing: [],
      undelivered: [],
      timer: null,
      stalled: false,
    };
    // The entry is stored before the frame leaves: a stop between the two, or an answer that is not known, leaves
    // an entry that the next `open` takes up.
    const written = await groups.update(groupId, () => Promise.resolve(success({ entry, result: undefined })));
    if (!written.ok) return written;

    const answer = await sendFrame(createFrame(groupId, account));
    if (!answer.ok) return answer;
    const type = textOf(answer.value, "type");
    if (type === "error") {
      const code = textOf(answer.value, "code");
      // The identifier is new and the gateway refused it: the entry is removed.
      const removed = await remove(groupId);
      if (!removed.ok) return removed;
      if (code !== "conflict") return failure(frameReason(code), MESSAGES.group);
      if (source === null) return waitForWelcome(account, null);
      const found = await groups.read(source.id);
      if (!found.ok) return found;
      const old = found.value;
      if (old === null) return waitForWelcome(account, null);
      if (!old.stalled) {
        // The entry is not a stalled one: it is over, and a device that was removed cannot tell whose group the gateway holds.
        if (!isUsable(old, account)) return failure("over", MESSAGES.over);
        // A commit was applied while the frame was on its way: the old group is the conversation.
        return intact(account, source.id, pending);
      }
      return afterConflict(account, source, old.state?.epoch ?? 0, pending);
    }
    if (type !== "group_created" || textOf(answer.value, "group_id") !== groupId) return unknown(MESSAGES.bad_answer);
    created.add(groupId);

    const joined = await join(groupId, account);
    if (!joined.ok) return joined;
    const sources = [...new Set([source?.id, pending].filter((id): id is string => id !== null && id !== undefined))];
    const settled = await settle(account, sources, groupId);
    return settled.ok ? success(groupId) : settled;
  }

  /** Whether an account is an accepted contact whose key is the pinned key. The creator may have accepted the redemption since the last connection. */
  async function acceptedContact(account: string): Promise<Outcome<void>> {
    let accepted = await isAccepted(account);
    if (!accepted.ok) return accepted;
    if (!accepted.value) {
      const refreshed = await refresh();
      if (!refreshed.ok && !isChangedKey(refreshed)) return refreshed;
      accepted = await isAccepted(account);
      if (!accepted.ok) return accepted;
      if (!accepted.value) return failure("not_accepted", MESSAGES.not_accepted);
    }
    const contact = await book.read(account);
    if (!contact.ok) return contact;
    if (contact.value === null) return failure("not_accepted", MESSAGES.not_accepted);
    return contact.value.state === CHANGED ? failure(CHANGED_KEY, MESSAGES.changed_key) : success(undefined);
  }

  /** Opens the conversation with an account, after the calls of `open` for that account that started before. */
  async function runOpen(account: string): Promise<Outcome<string>> {
    if (closed) return unknown(MESSAGES.closed);
    if (await blocked(account)) return failure("blocked", MESSAGES.blocked);
    const held = await pointerOf(account);
    if (!held.ok) return held;
    const pointer = held.value;

    // The conversation that was established last.
    if (pointer !== null) {
      const found = await groups.read(pointer.group);
      if (!found.ok) return found;
      const entry = found.value;
      if (entry !== null && entry.state !== null && !entry.stalled && isConversation(entry, account) && isUsable(entry, account)) {
        if (pointer.from === null) return success(pointer.group);
        const settled = await settle(account, [pointer.from], pointer.group);
        return settled.ok ? success(pointer.group) : settled;
      }
    }

    const listed = await entriesOf(account);
    if (!listed.ok) return listed;
    let entries = listed.value;
    for (let round = 0; round < OPEN_ROUNDS; round += 1) {
      // The conversations that this one replaces: their texts move into it, and so do the texts of a move that a stop interrupted.
      const sources = (target: string): string[] => [
        ...new Set([...entries.filter((item) => item.id !== target && (item.entry.stalled || isOver(item.entry, account))).map((item) => item.id), pointer?.from]),
      ].filter((id): id is string => typeof id === "string" && id !== target);

      const usable = entries.find((item) => !item.entry.stalled && isUsable(item.entry, account));
      if (usable !== undefined) {
        // A conversation that this device joined by a welcome, or that an earlier run established.
        const settled = await settle(account, sources(usable.id), usable.id);
        return settled.ok ? success(usable.id) : settled;
      }

      const unfinished = entries.find((item) => isUnfinished(item.entry));
      if (unfinished === undefined) break;
      const recovered = await recover(unfinished, account, sources(unfinished.id));
      if (recovered !== null) return recovered;
      const again = await entriesOf(account);
      if (!again.ok) return again;
      entries = again.value;
    }

    // No usable conversation and no entry whose creation is to be taken up: a stalled or over entry is replaced, or a conversation is created.
    const replaceable = entries.filter((item) => item.entry.stalled || isOver(item.entry, account));
    const current = pointer === null ? undefined : entries.find((item) => item.id === pointer.group);
    const source = current !== undefined && (current.entry.stalled || isOver(current.entry, account)) ? current : replaceable[0] ?? null;
    if (source === null) {
      const accepted = await acceptedContact(account);
      if (!accepted.ok) return accepted;
    }
    return start(account, source, pointer?.from ?? null);
  }

  /** Finishes each move that a stop interrupted, so that no text waits in the outgoing messages of a group that is over. */
  async function finishMoves(): Promise<void> {
    if (closed) return;
    const names = await store.list(CONVERSATION_PREFIX);
    if (!names.ok) return;
    for (const name of names.value) {
      if (closed) return;
      const account = name.slice(CONVERSATION_PREFIX.length);
      const held = await pointerOf(account);
      if (!held.ok || held.value === null || held.value.from === null) continue;
      await settle(account, [held.value.from], held.value.group);
    }
  }

  /** Removes at the gateway the grant that lets an account write to this account. */
  async function revoke(account: string): Promise<Outcome<void>> {
    const answer = await request("DELETE", `/v1/accounts/${encodeURIComponent(me)}/grants/${encodeURIComponent(account)}`);
    return answer.ok ? success(undefined) : answer;
  }

  /** Sets at the gateway the grant that lets an account write to this account. */
  async function grant(account: string): Promise<Outcome<void>> {
    const answer = await request("PUT", `/v1/accounts/${encodeURIComponent(me)}/grants/${encodeURIComponent(account)}`);
    return answer.ok ? success(undefined) : answer;
  }

  /** Runs an operation on the block of an account after the operations that were started before it on that account. */
  function onBlockTurn<T>(account: string, operation: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
    const previous = blockTurns.get(account) ?? Promise.resolve();
    const result = previous.then(operation).catch(() => unknown(MESSAGES.fault));
    const tail = result.then(settled, settled);
    blockTurns.set(account, tail);
    void tail.then(() => {
      // A later call has its own entry, which stays until that call is done.
      if (blockTurns.get(account) === tail) blockTurns.delete(account);
    });
    return result;
  }

  /** Removes the grant of each blocked account again. */
  async function revokeBlocked(): Promise<void> {
    if (closed) return;
    const names = await store.list(BLOCK_PREFIX);
    if (!names.ok) return;
    for (const name of names.value) {
      if (closed) return;
      const account = name.slice(BLOCK_PREFIX.length);
      // The block is looked at in the turn of the account: an account that was unblocked after the list keeps its grant.
      await onBlockTurn(account, async () => {
        if (!(await blocked(account))) return success(undefined);
        return revoke(account);
      });
    }
  }

  /** The pending changes of a group, as far as the device may follow them. */
  async function sync(frame: object): Promise<void> {
    if (closed) return;
    try {
      const read = readSync(frame);
      if (read === null) return;
      const found = await groups.read(read.groupId);
      if (!found.ok) return;
      const entry = found.value;
      const state = entry?.state ?? null;
      if (entry === null || state === null) return;

      const add: string[] = [];
      for (const addition of read.additions) {
        // An account outside the conversation is no member, a member is no pending member, and a blocked
        // account gets no sign: its device stays out.
        if (addition.account === me || !entry.accounts.includes(addition.account)) continue;
        if (state.leaves.includes(addition.deviceId) || add.includes(addition.account)) continue;
        if (await blocked(addition.account)) continue;
        add.push(addition.account);
      }
      if (add.length === 0) return;
      // A removal is followed only as the replacement of a device: the same commit adds a device of the account
      // of the leaf. A removal alone would let a false claim of the gateway remove a device from the conversation.
      const replace: Replacement[] = [];
      for (const leaf of read.removals) {
        const index = state.leaves.indexOf(leaf);
        const account = index === -1 ? undefined : state.accounts[index];
        if (account === undefined || account === me || !add.includes(account)) continue;
        if (replace.some((item) => item.leaf === leaf)) continue;
        replace.push({ account, leaf });
      }
      // The outbox takes the key packages, and the group engine checks each leaf with `checkMember`. A device
      // that it refuses leaves its leaf in the group. The commit waits for its own event: the handler starts it
      // and returns, so that no frame waits behind it.
      if (closed) return;
      void outbox.commit(read.groupId, add, [], replace);
    } catch {
      // A frame that the device cannot follow changes nothing. The gateway sends the pending changes again.
    }
  }

  const rule: JoinRule = {
    prepare,

    async admit(accounts: string[]): Promise<boolean> {
      // The accounts are exactly the own one and one other account, each one time.
      const others = accounts.filter((account) => account !== me);
      const other = others[0];
      if (accounts.length !== 2 || others.length !== 1 || other === undefined) return false;
      if (await blocked(other)) return false;
      const accepted = await isAccepted(other);
      return accepted.ok && accepted.value;
    },
  };

  /** The rule of the messages of the inbox: a blocked account gets no message into this device. */
  const events: EventRule = {
    admit: async (sender: string): Promise<boolean> => !(await blocked(sender)),
  };

  const conversations: Conversations & Invitations = {
    async invite(): Promise<Outcome<string>> {
      if (origin === null) return failure("origin", MESSAGES.origin);
      if (closed) return unknown(MESSAGES.closed);
      const created = await createInviteLink(origin, identity);
      const answer = await request("POST", "/v1/invites", { id: created.id, key_hash: created.keyHash });
      if (!answer.ok) return answer;
      const stored = await store.write(`${INVITE_PREFIX}${created.id}`, created.link);
      return stored.ok ? success(created.link) : stored;
    },

    async redeem(text: string): Promise<Outcome<void>> {
      const parsed = parseInviteLink(text);
      if (!parsed.ok) return failure("link", MESSAGES.link);
      const link = parsed.value;
      if (origin === null) return failure("origin", MESSAGES.origin);
      if (link.origin !== origin) return failure("link", MESSAGES.link);
      // A redemption gives the creator of the invite a grant to write to this account: the link of a blocked
      // account is refused before it is stored, and the block is looked at again in the turn of the request.
      if (await blocked(link.account)) return failure("blocked", MESSAGES.blocked);
      if (closed) return unknown(MESSAGES.closed);

      const stored = await store.write(`${REDEMPTION_PREFIX}${link.id}`, text);
      if (!stored.ok) return stored;
      return send(link, failure("blocked", MESSAGES.blocked));
    },

    refresh,

    async requests(): Promise<Outcome<MessageRequest[]>> {
      if (closed) return unknown(MESSAGES.closed);
      const listed = await ownInvites();
      if (!listed.ok) return listed;
      // A redemption of a blocked account is declined and is no message request. A decline that fails is
      // tried again at the next call.
      await declineBlocked(listed.value);

      const found: MessageRequest[] = [];
      for (const entry of listed.value) {
        if (entry.state !== WAITING || entry.redeemer === null || entry.acceptance === null) continue;
        if (await blocked(entry.redeemer)) continue;
        const link = await storedLink(INVITE_PREFIX, entry.id);
        if (!link.ok) return link;
        if (link.value === null) continue;
        const certificate = await openAcceptance(link.value, entry.redeemer, entry.acceptance);
        if (!certificate.ok) continue;
        found.push({ inviteId: entry.id, account: entry.redeemer });
      }
      return success(found);
    },

    async decide(inviteId: string, accept: boolean): Promise<Outcome<void>> {
      if (closed) return unknown(MESSAGES.closed);
      const stored = await storedLink(INVITE_PREFIX, inviteId);
      if (!stored.ok) return stored;
      const link = stored.value;
      if (link === null) return failure("invite", MESSAGES.invite);
      const listed = await ownInvites();
      if (!listed.ok) return listed;
      const entry = listed.value.find((item) => item.id === inviteId);
      if (entry === undefined) return failure("invite", MESSAGES.invite);
      const path = `/v1/invites/${encodeURIComponent(inviteId)}/decision`;

      if (!accept) {
        if (entry.state === DECLINED) return success(undefined);
        if (entry.state !== WAITING) return failure("conflict", MESSAGES.decision);
        const answer = await request("PUT", path, { decision: DECISION_DECLINED });
        return answer.ok ? success(undefined) : answer;
      }

      // An invite that this account accepted already is accepted again without a decision: an answer that
      // was lost is no reason to refuse the conversation.
      if (entry.state !== WAITING && entry.state !== ACCEPTED) return failure("conflict", MESSAGES.decision);
      const { redeemer, acceptance } = entry;
      if (redeemer === null || acceptance === null) return failure("acceptance", MESSAGES.acceptance);
      if (await blocked(redeemer)) return failure("blocked", MESSAGES.blocked);
      const certificate = await openAcceptance(link, redeemer, acceptance);
      if (!certificate.ok) return certificate;
      // The key of the acceptance is pinned before the decision leaves. A `changed_key` ends here: the
      // person decides about a key that is not the pinned key.
      const pinned = await book.pin(certificate.value.account, certificate.value.identityKey, INVITED);
      if (!pinned.ok) return pinned;

      if (entry.state === WAITING) {
        const answer = await request("PUT", path, { decision: DECISION_ACCEPTED });
        if (!answer.ok) {
          // The gateway may have accepted the decision: the contact is accepted, and the answer is not known.
          if (answer.kind === "failure") return answer;
          const marked = await store.write(`${ACCEPTED_PREFIX}${redeemer}`, MARK);
          return marked.ok ? answer : marked;
        }
      }
      const marked = await store.write(`${ACCEPTED_PREFIX}${redeemer}`, MARK);
      if (!marked.ok) return marked;
      const opened = await conversations.open(redeemer);
      return opened.ok ? success(undefined) : opened;
    },

    open(account: string): Promise<Outcome<string>> {
      if (closed) return Promise.resolve(unknown(MESSAGES.closed));
      const previous = opens.get(account) ?? Promise.resolve();
      // A call that is open when the conversations are closed settles with `unknown` at once, whatever it waits
      // for: the call that ran for it ends at its next request, frame or commit.
      const result = Promise.race([previous.then(() => runOpen(account)).catch(() => unknown(MESSAGES.fault)), ended]);
      const tail = result.then(settled, settled);
      opens.set(account, tail);
      void tail.then(() => {
        // A later call has its own entry, which stays until that call is done.
        if (opens.get(account) === tail) opens.delete(account);
      });
      return result;
    },

    block(account: string): Promise<Outcome<void>> {
      if (account === "" || account === me) return Promise.resolve(failure("account", MESSAGES.account));
      if (closed) return Promise.resolve(unknown(MESSAGES.closed));
      return onBlockTurn(account, async () => {
        const stored = await store.write(`${BLOCK_PREFIX}${account}`, MARK);
        if (!stored.ok) return stored;
        // The stored links of the account go: a refresh must not send a redemption again that would give the
        // blocked account a grant at the gateway.
        const links = await storedLinks(REDEMPTION_PREFIX);
        if (!links.ok) return links;
        for (const link of links.value) {
          if (link.account !== account) continue;
          const removed = await forget(link);
          if (!removed.ok) return removed;
        }
        // No frame goes to a group: the blocked account gets no sign of the block.
        return revoke(account);
      });
    },

    unblock(account: string): Promise<Outcome<void>> {
      if (account === "" || account === me) return Promise.resolve(failure("account", MESSAGES.account));
      if (closed) return Promise.resolve(unknown(MESSAGES.closed));
      return onBlockTurn(account, async () => {
        const marked = await store.read(`${BLOCK_PREFIX}${account}`);
        if (!marked.ok) return marked;
        // An account that is not blocked keeps its grants as they are.
        if (marked.value === null) return success(undefined);
        const accepted = await isAccepted(account);
        if (!accepted.ok) return accepted;
        // The grant comes first: an accepted contact may write again as soon as the block is gone. A grant that
        // fails keeps the block, and the next connection removes the grant again.
        if (accepted.value) {
          const granted = await grant(account);
          if (!granted.ok) return granted;
        }
        const removed = await store.remove(`${BLOCK_PREFIX}${account}`);
        return removed.ok ? success(undefined) : removed;
      });
    },

    async blocks(): Promise<Outcome<string[]>> {
      const names = await store.list(BLOCK_PREFIX);
      return names.ok ? success(names.value.map((name) => name.slice(BLOCK_PREFIX.length))) : names;
    },

    blocked,

    close(): void {
      if (closed) return;
      closed = true;
      for (const finish of [...welcomes]) finish(unknown(MESSAGES.closed));
      ending.abort();
      settleOpen(unknown(MESSAGES.closed));
    },
  };

  inbox.onJoin(rule);
  inbox.onEvent(events);
  connection.onFrame(SYNC_TYPE, sync);
  // A move that a stop interrupted is finished at once: the session may not be open yet, and the outbox sends each
  // text again after the connection.
  void finishMoves().catch(() => undefined);
  // The handlers of an open session run one after the other: this one starts its requests and returns, so that it holds up no other handler.
  connection.onOpen(() => {
    void (async () => {
      try {
        await refresh();
        await revokeBlocked();
      } catch {
        // The next connection reads the redemptions and removes the grants again.
      }
    })();
    return Promise.resolve();
  });
  return conversations;
}

/** Whether a list of accounts is the own account and one other account, in any order. */
function sameAccounts(accounts: readonly string[], own: string, other: string): boolean {
  const names = new Set(accounts);
  return names.size === 2 && names.has(own) && names.has(other);
}

/** The pending changes of a `group_sync` frame, or `null` if the frame names no group. */
function readSync(frame: object): SyncFrame | null {
  if (textOf(frame, "type") !== SYNC_TYPE) return null;
  const groupId = textOf(frame, "group_id");
  if (groupId === null || groupId === "") return null;

  const additions: SyncFrame["additions"] = [];
  const claimed = own(frame, "additions");
  if (Array.isArray(claimed)) {
    for (const item of claimed) {
      // An addition without an account names no account whose certificate could be checked.
      if (!isRecord(item)) continue;
      const account = text(item.account);
      const deviceId = text(item.device_id);
      if (account !== null && deviceId !== null) additions.push({ account, deviceId });
    }
  }
  const removals: string[] = [];
  const leaves = own(frame, "removals");
  if (Array.isArray(leaves)) {
    for (const leaf of leaves) {
      const name = text(leaf);
      if (name !== null) removals.push(name);
    }
  }
  return { groupId, additions, removals };
}

/** The own field of a frame, or `undefined`. */
function own(frame: object, name: string): unknown {
  return Object.hasOwn(frame, name) ? (frame as Record<string, unknown>)[name] : undefined;
}

/** The own field of a frame that is a text, or `null`. */
function textOf(frame: object, name: string): string | null {
  return text(own(frame, name));
}

/** A value that is a text, or `null`. */
function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** The conversation that a stored text holds for an account, or `null` if the text is no such value. */
function parsePointer(text: string | null): Pointer | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.group !== "string" || value.group === "") return null;
  if (value.from !== null && typeof value.from !== "string") return null;
  return { group: value.group, from: value.from };
}

/** Whether a result that is not a success is one that passes: the reason may be gone when the request is repeated. */
function passes(outcome: Failure | Unknown): boolean {
  return outcome.kind === "unknown" || outcome.reason === RATE_LIMITED;
}

/** Whether a result that is not a success is the refusal of a changed key. */
function isChangedKey(outcome: Failure | Unknown): boolean {
  return outcome.kind === "failure" && outcome.reason === CHANGED_KEY;
}

/** Whether a value is an object that is neither `null` nor an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}
