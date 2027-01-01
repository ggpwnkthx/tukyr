/**
 * The conversations of the client library: the message requests, the
 * conversations with accepted contacts and the blocks.
 *
 * ## An invitation
 *
 * `invite` creates an invite link, stores the link and creates the invite at
 * the gateway. The gateway receives the identifier of the invite and the hash
 * of its redemption key, and neither the invite secret nor the identity key
 * of the link.
 *
 * `redeem` stores the link of another person and sends the acceptance, which
 * is the device certificate of this device sealed with the invite secret. The
 * account of a link is the claim of whoever wrote it, so the answer of the
 * gateway must name the account of the link: an answer that names another
 * account removes the link and gives the failure `link`. The redeemer pins
 * nothing here.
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
 * ## A conversation
 *
 * `open` gives the identifier of the unbroken conversation with an accepted
 * contact or creates one. An account that is not an accepted contact gives
 * the failure `not_accepted`, and nothing is sent to the gateway. A
 * conversation whose entry is `stalled` is left for a new group. When the
 * gateway answers `create_group` with `conflict`, the other side created the
 * conversation: `open` waits for its welcome, at most 30 seconds. The
 * signature of `openConversations` carries no clock, so these seconds are the
 * seconds of the runtime.
 *
 * The calls of `open` for one account run one after the other, so that two
 * calls at one moment give one conversation.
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
 * conversation that are not blocked, and it commits each pending removal that
 * names a leaf of the group other than the leaf of this device.
 *
 * The handler awaits its commit outside of the turn of the group and outside
 * of the turn of the storage, and it uses no chain of the inbox: the event of
 * its own commit reaches the inbox and is processed while the handler waits.
 *
 * ## A block
 *
 * `block` stores the account and removes at the gateway the grant that lets
 * it write to this account. It sends no frame to a group, and nothing tells
 * the blocked account about the block. A removal that gives no success keeps
 * the block and is tried again after the next connection. A redemption of a
 * blocked account is declined and is no message request.
 *
 * ## What is stored
 *
 * | Name | Value |
 * | --- | --- |
 * | `invite/<id>` | the link of an invite of this account |
 * | `redemption/<id>` | the link of an invite that this account redeemed |
 * | `accepted/<account>` | `1` for a contact whose invite was accepted |
 * | `block/<account>` | `1` for a blocked account |
 *
 * The module uses only interfaces that a browser and the Bun runtime both
 * have. It writes nothing to a log, and no failure names a token, a key, a
 * link or a text of a message.
 */

import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { Connection } from "./connection.ts";
import type { ContactBook } from "./contacts.ts";
import { onGroupChange, type GroupBook, type GroupEntry } from "./groups.ts";
import type { Identity } from "./identity.ts";
import type { Inbox, JoinRule } from "./inbox.ts";
import { createInviteLink, openAcceptance, parseInviteLink, redemptionKey, sealAcceptance, type InviteLink } from "./invites.ts";
import { toBase64Url } from "./keys.ts";
import type { GroupCrypto, GroupEngine } from "./mls.ts";
import type { Outbox } from "./outbox.ts";
import type { SealedStore } from "./store.ts";
import { gatewayOrigin, type ConnectionTokens } from "./token.ts";

/** The conversations of one client device. */
export interface Conversations {
  /** The identifier of the unbroken conversation with an accepted contact, which is created when there is none. */
  open(account: string): Promise<Outcome<string>>;
  /** Blocks an account: no message of it reaches this account any more, and it gets no sign of the block. */
  block(account: string): Promise<Outcome<void>>;
  /** Whether an account is blocked. A storage that cannot tell counts as blocked. */
  blocked(account: string): Promise<boolean>;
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
} as const;

/** The prefix of the name under which the encrypted storage holds the link of an invite of this account. */
const INVITE_PREFIX = "invite/";

/** The prefix of the name under which the encrypted storage holds the link of an invite that this account redeemed. */
const REDEMPTION_PREFIX = "redemption/";

/** The prefix of the name under which the encrypted storage holds an accepted contact. */
const ACCEPTED_PREFIX = "accepted/";

/** The prefix of the name under which the encrypted storage holds a blocked account. */
const BLOCK_PREFIX = "block/";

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
  /** The call of `refresh` that runs, after the calls that were started before it. */
  let refreshing: Promise<unknown> = Promise.resolve();

  /** Sends a request to the gateway with the connection token of the device and a proof of possession. */
  async function request(method: string, path: string, body?: object): Promise<Outcome<Response>> {
    if (origin === null) return failure("origin", MESSAGES.origin);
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
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          dpop: proof,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_MILLISECONDS),
      });
    } catch {
      return unknown(MESSAGES.no_answer);
    }
    const status = response.status;
    if (status >= 200 && status < 300) return success(response);
    if (status === 401 || status === 403) return failure("refused", MESSAGES.refused);
    if (status === 404) return failure("not_found", MESSAGES.not_found);
    if (status === 409) return failure("conflict", MESSAGES.refused);
    if (status === 429) return failure("rate_limited", MESSAGES.rate_limited);
    if (status >= 400 && status < 500) return failure("bad_request", MESSAGES.bad_request);
    return unknown(MESSAGES.no_answer);
  }

  /** The JSON of an answer of the gateway. */
  async function json(response: Response): Promise<Outcome<unknown>> {
    try {
      return success(await response.json());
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
    const value = await json(answer.value);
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

  /** Removes the stored links of the invites that the gateway holds no more. */
  async function pruneInvites(entries: InviteEntry[]): Promise<Outcome<void>> {
    const names = await store.list(INVITE_PREFIX);
    if (!names.ok) return names;
    const known = new Set(entries.map((entry) => entry.id));
    for (const name of names.value) {
      if (known.has(name.slice(INVITE_PREFIX.length))) continue;
      const removed = await store.remove(name);
      if (!removed.ok) return removed;
    }
    return success(undefined);
  }

  /** Reads one stored redemption: it pins the key of the link for the state `accepted` and removes the link for `declined`. */
  async function refreshOne(link: InviteLink): Promise<Outcome<void>> {
    const answer = await request("GET", `/v1/invites/${encodeURIComponent(link.id)}/redemption`);
    if (!answer.ok) {
      // The invite is gone, or another account redeemed it: the link is of no use any more.
      if (answer.kind === "failure" && answer.reason === "not_found") return forget(link);
      return answer;
    }
    const value = await json(answer.value);
    if (!value.ok) return value;
    if (!isRecord(value.value) || value.value.id !== link.id || value.value.account !== link.account) {
      const removed = await forget(link);
      return removed.ok ? failure("link", MESSAGES.link) : removed;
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
  async function runRefresh(): Promise<Outcome<void>> {
    const links = await storedLinks(REDEMPTION_PREFIX);
    if (!links.ok) return links;
    let first: Failure | Unknown | null = null;
    for (const link of links.value) {
      const outcome = await refreshOne(link);
      if (!outcome.ok) first ??= outcome;
    }
    const listed = await ownInvites();
    if (!listed.ok) return first ?? listed;
    const declined = await declineBlocked(listed.value);
    if (!declined.ok) first ??= declined;
    const pruned = await pruneInvites(listed.value);
    if (!pruned.ok) first ??= pruned;
    return first ?? success(undefined);
  }

  /** Reads the stored redemptions, one run after the other. */
  function refresh(): Promise<Outcome<void>> {
    const result = refreshing.then(runRefresh).catch(() => unknown(MESSAGES.fault));
    refreshing = result.then(settled, settled);
    return result;
  }

  /** Checks the answer to a redemption: the gateway must name the invite of the link and its creator. */
  async function redeemed(link: InviteLink, answer: Response): Promise<Outcome<void>> {
    const value = await json(answer);
    if (!value.ok) return value;
    if (!isRecord(value.value) || value.value.id !== link.id || value.value.account !== link.account) {
      const removed = await forget(link);
      return removed.ok ? failure("link", MESSAGES.link) : removed;
    }
    return success(undefined);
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

  /** The identifier of the unbroken conversation with an account, or `null` when the device holds none. */
  async function findConversation(account: string): Promise<Outcome<string | null>> {
    const ids = await groups.list();
    if (!ids.ok) return ids;
    for (const id of ids.value) {
      const found = await groups.read(id);
      if (!found.ok) return found;
      const entry = found.value;
      if (entry !== null && entry.state !== null && !entry.stalled && isConversation(entry, account)) return success(id);
    }
    return success(null);
  }

  /** Adds an account to a conversation whose entry holds no leaf of it. */
  async function join(groupId: string, account: string): Promise<Outcome<string>> {
    const found = await groups.read(groupId);
    if (!found.ok) return found;
    const state = found.value?.state ?? null;
    if (state !== null && state.accounts.includes(account)) return success(groupId);
    const committed = await outbox.commit(groupId, [account], []);
    return committed.ok ? success(groupId) : committed;
  }

  /** Waits for the welcome of a conversation that the other side created, at most 30 seconds of the runtime. */
  function waitForWelcome(account: string): Promise<Outcome<string>> {
    return new Promise((resolve) => {
      let finished = false;
      const finish = (outcome: Outcome<string>): void => {
        if (finished) return;
        finished = true;
        stop();
        clearTimeout(timer);
        resolve(outcome);
      };
      const check = async (groupId: string): Promise<void> => {
        try {
          const found = await groups.read(groupId);
          if (!found.ok || found.value === null) return;
          const entry = found.value;
          if (entry.state !== null && !entry.stalled && isConversation(entry, account)) finish(success(groupId));
        } catch {
          // A check that fails waits for the next change of a group.
        }
      };
      const stop = onGroupChange(groups, (groupId: string) => {
        void check(groupId);
      });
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

  /** Creates the conversation with an account and adds the account to it. */
  async function create(account: string): Promise<Outcome<string>> {
    const groupId = toBase64Url(crypto.getRandomValues(new Uint8Array(GROUP_ID_BYTES)));
    const answer = await connection.send({
      type: "create_group",
      kind: CONVERSATION,
      accounts: [me, account],
      service: null,
      group_id: groupId,
    });
    if (!answer.ok) return answer;
    const type = textOf(answer.value, "type");
    if (type === "error") {
      const code = textOf(answer.value, "code");
      // The other side created the conversation at the same moment: its welcome names the group.
      if (code === "conflict") return waitForWelcome(account);
      return failure(code ?? "refused", MESSAGES.group);
    }
    if (type !== "group_created" || textOf(answer.value, "group_id") !== groupId) return unknown(MESSAGES.bad_answer);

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
    const written = await groups.update(groupId, () => Promise.resolve(success({ entry, result: undefined })));
    if (!written.ok) return written;
    // The commit waits for its event outside of the turn of the group.
    const committed = await outbox.commit(groupId, [account], []);
    return committed.ok ? success(groupId) : committed;
  }

  /** Opens the conversation with an account, after the calls of `open` for that account that started before. */
  async function runOpen(account: string): Promise<Outcome<string>> {
    if (await blocked(account)) return failure("blocked", MESSAGES.blocked);
    const found = await findConversation(account);
    if (!found.ok) return found;
    if (found.value !== null) return join(found.value, account);

    let accepted = await isAccepted(account);
    if (!accepted.ok) return accepted;
    if (!accepted.value) {
      // The creator may have accepted the redemption since the last connection.
      const refreshed = await refresh();
      if (!refreshed.ok && !isChangedKey(refreshed)) return refreshed;
      accepted = await isAccepted(account);
      if (!accepted.ok) return accepted;
      if (!accepted.value) return failure("not_accepted", MESSAGES.not_accepted);
    }
    const contact = await book.read(account);
    if (!contact.ok) return contact;
    if (contact.value === null) return failure("not_accepted", MESSAGES.not_accepted);
    if (contact.value.state === CHANGED) return failure(CHANGED_KEY, MESSAGES.changed_key);
    return create(account);
  }

  /** Removes at the gateway the grant that lets an account write to this account. */
  async function revoke(account: string): Promise<Outcome<void>> {
    const answer = await request("DELETE", `/v1/accounts/${encodeURIComponent(me)}/grants/${encodeURIComponent(account)}`);
    return answer.ok ? success(undefined) : answer;
  }

  /** Removes the grant of each blocked account again. */
  async function revokeBlocked(): Promise<void> {
    const names = await store.list(BLOCK_PREFIX);
    if (!names.ok) return;
    for (const name of names.value) await revoke(name.slice(BLOCK_PREFIX.length));
  }

  /** The pending changes of a group, as far as the device may follow them. */
  async function sync(frame: object): Promise<void> {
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
      // A removal names a leaf of the group. This device does not remove itself on the claim of the gateway.
      const remove = read.removals.filter((leaf) => state.leaves.includes(leaf) && leaf !== identity.deviceId);
      if (add.length === 0 && remove.length === 0) return;
      // The outbox takes the key packages, and the group engine checks each leaf with `checkMember`. The
      // commit waits for its event outside of the turn of the group, so the handler holds no frame back.
      await outbox.commit(read.groupId, add, remove);
    } catch {
      // A frame that the device cannot follow changes nothing. The gateway sends the pending changes again.
    }
  }

  const rule: JoinRule = {
    async prepare(): Promise<Outcome<void>> {
      const refreshed = await refresh();
      // A changed key that waits for the decision of the person is no reason to hold a welcome back.
      return refreshed.ok || isChangedKey(refreshed) ? success(undefined) : refreshed;
    },

    async admit(accounts: string[]): Promise<boolean> {
      const others = [...new Set(accounts)].filter((account) => account !== me);
      const other = others[0];
      if (!accounts.includes(me) || others.length !== 1 || other === undefined) return false;
      if (await blocked(other)) return false;
      const accepted = await isAccepted(other);
      return accepted.ok && accepted.value;
    },
  };

  const conversations: Conversations & Invitations = {
    async invite(): Promise<Outcome<string>> {
      if (origin === null) return failure("origin", MESSAGES.origin);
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

      const stored = await store.write(`${REDEMPTION_PREFIX}${link.id}`, text);
      if (!stored.ok) return stored;
      const answer = await request("POST", `/v1/invites/${encodeURIComponent(link.id)}/redemption`, {
        key: await redemptionKey(link),
        acceptance: await sealAcceptance(link, identity),
      });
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
    },

    refresh,

    async requests(): Promise<Outcome<MessageRequest[]>> {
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
      const previous = opens.get(account) ?? Promise.resolve();
      const result = previous.then(() => runOpen(account)).catch(() => unknown(MESSAGES.fault));
      const tail = result.then(settled, settled);
      opens.set(account, tail);
      void tail.then(() => {
        // A later call has its own entry, which stays until that call is done.
        if (opens.get(account) === tail) opens.delete(account);
      });
      return result;
    },

    async block(account: string): Promise<Outcome<void>> {
      if (account === "" || account === me) return failure("account", MESSAGES.account);
      const stored = await store.write(`${BLOCK_PREFIX}${account}`, MARK);
      if (!stored.ok) return stored;
      // No frame goes to a group: the blocked account gets no sign of the block.
      return revoke(account);
    },

    blocked,
  };

  inbox.onJoin(rule);
  connection.onFrame(SYNC_TYPE, sync);
  connection.onOpen(async () => {
    try {
      await refresh();
      await revokeBlocked();
    } catch {
      // The next connection reads the redemptions and removes the grants again.
    }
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
