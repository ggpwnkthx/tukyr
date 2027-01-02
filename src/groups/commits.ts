/**
 * The checks of a commit against its group and the pool of the key packages,
 * and the acceptance of a commit that passed every check.
 *
 * A commit is the message that changes the members or the keys of a group.
 * The gateway holds no ratchet tree and no key of a group, so it verifies no
 * signature of a commit and reads no byte of its payload: the session of the
 * committer proves the identity of the committer, and the members verify the
 * signature. This module reads the epoch, the sender and the proposals of a
 * commit and checks each of them against the record of the group and against
 * the key packages that the committer has taken at the time of the commit.
 * `checkCommit` writes nothing: a check that fails leaves the group and the
 * pool as they were. `acceptCommit` applies the proposals of a commit that
 * passed every check: it sets the state of each added key package to `used`
 * and writes the record of the group with the epoch plus one. The handler of
 * a `commit` frame that has the record store accepts a commit with a journal
 * (`src/groups/journal.ts`) instead: the complete result of the commit is
 * written before the first change and applied to its end, so that a stop of
 * the process at any moment leaves no commit half applied.
 *
 * ## The `commit` frame
 *
 * A member sends a commit in a `commit` frame of its session. The frame
 * carries these keys:
 *
 * | Key | Value |
 * | --- | --- |
 * | `group_id` | The identifier of the group. |
 * | `epoch` | The epoch of the group that the commit was made for. |
 * | `sender` | The leaf of the member that sends the commit. |
 * | `proposals` | The proposals of the commit, in their order. |
 * | `payload` | The text of the commit that the gateway forwards without reading it. |
 *
 * A proposal is an object with the keys `kind`, `leaf` and `key_package`:
 *
 * | `kind` | `leaf` | `key_package` |
 * | --- | --- | --- |
 * | `add` | The leaf of the new member: the device identifier of its key package, or `service:<service>` for the key package of the service of a service group. | The identifier of the key package of the new member. |
 * | `remove` | The leaf that leaves the group. | `null`. |
 * | `update` | The new leaf of the committer. | `null`. |
 *
 * An add proposal may carry the key `account`, the account of its key
 * package. The key package pool lists the key packages that a device has
 * taken one account at a time, so a proposal that names its account is
 * checked against the list of that account. A proposal without the key is
 * checked against the list of each account of the group and, for a service
 * group, of its service. A remove proposal may carry the key `account` as
 * well, the account of the leaf that it removes; the checks of a chat read
 * it.
 *
 * ## The welcome of an add proposal
 *
 * A commit that adds a member comes with a welcome message for each new
 * member. An add proposal may carry the key `welcome`, the base64url text of
 * the welcome message for the member that the proposal adds. The key is
 * optional: an add proposal without it stays valid, and a commit whose add
 * proposals carry no welcome is accepted as before. When the key is present,
 * its value must be a text of the characters of base64url that is not empty;
 * any other value, `null` included, is a malformed welcome and makes the
 * `commit` frame malformed, which gives the reason `protocol`. The gateway
 * reads no byte of the welcome and forwards it as it is. A `welcome` key of a
 * remove or update proposal is not read.
 *
 * When the gateway accepts a commit, it numbers the commit as one group event
 * of the kind `commit`, and then one group event of the kind `welcome` for
 * each add proposal that carries a welcome, in the order of the proposals.
 * Each welcome event has the new epoch of the group, the committer as sender
 * and the text of the welcome as payload, and the queue holds one pending
 * event of it for the new member of its proposal only. A rejected commit
 * numbers no welcome.
 *
 * ## The leaf of a member
 *
 * The gateway keeps no ratchet tree, so it knows a leaf by the name under
 * which the record of the group holds the member: the device identifier of a
 * client device, or `service:<account>` for a service. The record of a group
 * holds its creator as `Session.member` (M2-S1-T03), the sender of a commit
 * is the leaf of the member of the session, and a remove proposal names a
 * leaf that the record holds in `members`. Device identifiers are unique
 * across the accounts, so a leaf names one device.
 *
 * The leaf of an add proposal is the leaf of the new member, and it must be
 * the leaf of the member of the key package of the proposal: the device
 * identifier of the key package when the key package belongs to an account
 * of the group, and `service:<service>` when it belongs to the service of a
 * service group. An add proposal that names another leaf is rejected, so
 * that a committer cannot add a name of its choice as a member with the key
 * package of someone else. The card that accepts a commit appends the leaf
 * of an accepted add proposal to the members.
 *
 * ## The checks
 *
 * The checks run in this order, and the first one that fails gives the
 * failure:
 *
 * | Check | Failure |
 * | --- | --- |
 * | the frame is not a `commit` frame | `protocol` |
 * | there is no group of the identifier | the failure of the store, `not_found` |
 * | the group is broken | `conflict` |
 * | the epoch of the commit is not the epoch of the group | `conflict` |
 * | the sender is not the leaf of the member of the session | `forbidden` |
 * | the member of the session is not a member of the group | `forbidden` |
 * | the key package of an add proposal is not in the taken list of the committer | `forbidden` |
 * | the kind of the group does not permit the member of an add proposal | `forbidden` |
 * | the leaf of an add proposal is not the leaf of the member of its key package | `forbidden` |
 * | the leaf of a remove proposal is not a member of the group | `bad_request` |
 *
 * The checks of the proposals run in the order of the frame. A frame whose
 * keys or proposals are not valid is malformed, and a malformed frame gives
 * the reason `protocol`, so that a caller tells it from the `bad_request` of
 * a remove proposal of a known group. A key of the frame that this table
 * does not name is not read.
 *
 * The taken list of the committer is read from the pool at every commit, and
 * the pool keeps no copy of it from an earlier request.
 *
 * ## The acceptance of a commit
 *
 * `acceptCommit` applies the proposals of a commit that passed every check to
 * the record of its group and increases the epoch by one. It refuses a record
 * whose group is broken. An add proposal sets the state of its key package
 * to `used` in the pool and appends its
 * leaf to the members, a remove proposal takes its leaf out of the members,
 * and an update proposal changes nothing in the record, because the gateway
 * holds no ratchet tree. The record of the group is written after the key
 * packages, and a key package that was set to `used` is set back to `taken`
 * when the record cannot be written: a commit is accepted as a whole or it
 * leaves the group and the pool as they were. The handler of a `commit` frame
 * that has no record store accepts a commit with this function.
 *
 * Every remove proposal is applied before every add proposal, in the order
 * of the protocol (section 12.4 of RFC 9420) and of the group engine of the
 * client library: a leaf that a commit removes and adds again is a member of
 * the new epoch, with a new key package.
 *
 * ## The commits of a chat
 *
 * The gateway cannot read the payload of a commit, so a commit of a member of
 * a chat that is no admin is accepted only for a reason that its proposals
 * tell: it removes leaves of accounts that left the chat, or it replaces
 * leaves to replace. A commit without a proposal has no such reason and is
 * refused, whatever its payload holds.
 *
 * An admin replaces a leaf to replace: a commit that removes a leaf and adds
 * a key package with the same leaf is accepted only while the leaf is a leaf
 * to replace. A member that is no admin replaces leaves to replace only while
 * the leaf of every admin is a leaf to replace, because nobody else can
 * repair the chat then. Its commit removes leaves to replace and adds a
 * device of the account of each of them: no account joins the chat or goes
 * by it, and an account that is in the chat needs no grant for that. The
 * chat is never broken by a report (CHT-34).
 *
 * A `CommitProposal` names neither the account nor the taker of its key
 * package. `acceptCommit` looks for the key package in the taken list of the
 * account that the add proposal of the frame names for it and of the member
 * that commits, and then in the taken lists of the members of the group, over
 * the accounts of the group and, for a service group, its service.
 * `checkCommit` has checked that the committer, a member of the group, holds
 * it.
 *
 * ## The handler of the `commit` frame
 *
 * `commitHandler` gives the `FrameTable` its handler of the type `commit`.
 * The handler binds the store of the groups, the pool of the key packages
 * and, when the caller gives it, the log of the group events and the record
 * store of the queue. It reads the group of the frame, checks the commit with
 * `checkCommit` and accepts it with `acceptCommit`. A commit for a known group
 * is answered with a `commit_result` frame: the new epoch of an accepted
 * commit, or the epoch of the group and the code of the check that failed. A
 * commit for an unknown group and a malformed frame give a failure, which the
 * table turns into an `error` frame, and so does a commit whose acceptance
 * fails after the checks.
 *
 * An accepted commit is an event of its group: when the handler has a log, it
 * appends a `commit` event with the new epoch, the member of the session as
 * sender and the payload of the frame, which it forwards without reading it.
 * It then appends one `welcome` event for each add proposal that carries a
 * welcome. When the handler has the record store, it writes the pending events
 * of the events that the log numbered: one pending event of the commit for
 * each member that the group had before the commit, the committer and a
 * member that the commit removes included, and one pending event of each
 * welcome for the new member of its add proposal only. A member that the
 * commit adds gets no pending event of the commit, and a welcome gets no
 * pending event of another member.
 *
 * A handler without the record store writes the record of the group before
 * the events, and numbers the events before their pending events are written,
 * so that a pending event never names an event that the log does not hold. A
 * commit that was accepted is accepted: when the log cannot number an event,
 * the handler answers `commit_result` with the new epoch all the same,
 * because the group is at its new epoch and the committer must not read a
 * rejection in that answer. The events that were numbered stay. The handler
 * writes the failure to the log of the gateway with `logEvent`, as the event
 * `group_event_not_queued`, so that the missing events are not silent.
 *
 * A handler with the record store, which is the handler of the gateway,
 * accepts a commit with a journal: the numbers of the events are reserved,
 * the members that get a pending event are read, and one record holds the
 * record of the group, the record of the chat, the key packages and the
 * events with their numbers and their members. That record is written before
 * the first change of the commit, and `applyCommitJournal` applies it. A
 * commit whose journal cannot be written is refused as a commit whose record
 * could not be written, and nothing of the commit was changed. A commit whose
 * journal is written is accepted: a write of the application that fails leaves
 * the journal, the handler writes `commit_journal_left` to the log of the
 * gateway, and the next turn of the group applies the journal before its
 * operation.
 *
 * A handler without a log accepts a commit that no member receives, and a
 * handler without the record store accepts it without a journal, so the
 * wiring of the gateway binds the log and the record store.
 *
 * The commits of one group take the turn of the group (`withGroupLock` of
 * `src/groups/groups.ts`), so that the first valid commit of an epoch wins, a
 * later commit for the same epoch reads the epoch that the first one wrote,
 * and a commit that ends an epoch gets its number after every message of that
 * epoch that the gateway accepted. The marking of one key package runs one
 * after the other as well, so that two commits of two groups cannot both use
 * a key package that the committer has taken.
 *
 * ## The commit of a chat
 *
 * A commit of a group of the kind `chat` is checked against the record of its
 * chat as well, with `checkChatCommit` of `src/chats/members.ts`: only an
 * admin adds an account, an added account has a grant for the committer, a
 * chat has at most 100 accounts and a member removes the leaf of an account
 * that left. The accounts of the proposals are read before the checks of the
 * chat: the account of the key package of an add proposal, which the
 * committer has taken, and the account of the device record of the leaf of a
 * remove proposal. An add proposal whose key package is not in the taken list
 * of the committer gives the same failure as in every other group. A leaf
 * whose account is not an account of the chat, because the device record is
 * gone, is removed by an admin only.
 *
 * A remove proposal may name the account of its leaf, because the gateway
 * does not know the owner of a leaf whose device record is gone. The account
 * of a leaf that has a device record is the account of that record, and a
 * proposal that names another account gives `forbidden`. An admin that
 * removes a leaf without a device record removes the account that the
 * proposal names as well, unless the same commit adds that account.
 *
 * A commit that removes a leaf and adds it again replaces the leaf of a
 * device that reported a commit as invalid (CHT-34): the new leaf has the
 * device identifier of the old one, and a welcome for the device. The gateway
 * accepts such a commit only while the leaf is a leaf to replace, so that the
 * admins of a chat replace a leaf one time, whatever the number of the admins
 * that read the same `group_sync` frame. A commit that removes a leaf takes
 * it out of the leaves to replace, and it does so only after the record of
 * the group is written.
 *
 * Every check runs before the first write, and a commit writes in the turn of
 * the group.
 *
 * A handler with the record store writes the record of the chat one time, in
 * its journal: the accounts, the admins and the accounts that left after the
 * commit, the new epoch with its committer in `epochs` if an add proposal
 * carries a welcome, and the leaves to replace and the reports after the
 * commit. The leaves that the commit removes are no leaves to replace, no
 * report that one of them sent before the commit is remembered, and an
 * account that left the chat goes out of `left`. The journal is written
 * before the first change and applied to its end, so that a stop of the
 * process leaves either the chat as it was before the commit or the commit
 * complete, and a write that fails leaves a journal that the next turn of the
 * group applies.
 *
 * A handler without the record store writes the record of the chat twice, as
 * `acceptChatCommit` does. The first record of the chat holds the accounts,
 * the admins and the accounts that left after the commit, and the new epoch
 * with its committer in `epochs` if an add proposal carries a welcome. An
 * entry of the same epoch is replaced, so that a commit whose record of the
 * group was never written cannot refuse the tree of its epoch to the commit
 * that takes that epoch. The first record keeps the leaves to replace and the
 * reports as they were, and an account that left the chat and whose leaf the
 * commit removes stays in `left`.
 *
 * If the record of the group is not written, the record of the chat is
 * written back as it was. A stop between the first record of the chat and the
 * record of the group leaves the record of the chat with the accounts of a
 * commit whose group is still at its epoch, and with every leaf to replace:
 * the committer can send the commit again, and the record of the group is
 * then written with the accounts of the chat. A key package that was set to
 * `used` before the stop is in no taken list any more, and the committer
 * takes another key package of the device.
 *
 * The second record of the chat is written after the record of the group: the
 * leaves that the commit removes are no leaves to replace, no report that one
 * of them sent before the commit is remembered, and an account that left the
 * chat goes out of `left`. A failure of this write is written to the log and
 * changes no answer: a leaf that stays a leaf to replace can cost one more
 * replacement, and it stops no chat and removes no account.
 *
 * A stop after the record of the group and before its events are numbered
 * leaves the group at its new epoch while no member knows the commit: the
 * events are numbered after the record of the group, as in every group. This
 * is the stop of a handler without the record store; the handler of the
 * gateway writes a journal.
 *
 * The record of the group of a chat holds the accounts of the chat that did
 * not leave it. The checks of the proposals and the acceptance run on the
 * record that holds the accounts of the chat that did not leave it after the
 * commit, so the checks of the members of the other kinds have no change. An
 * add proposal of a chat names its account when the account is not an account
 * of the chat yet.
 *
 * A handler without the stores of the chats accepts no commit of a chat.
 */

import { openChatStore, type ChatRecord, type ChatStore } from "../chats/chats.ts";
import { checkChatCommit, isChatAdmin } from "../chats/members.ts";
import { logEvent } from "../logger.ts";
import type { GrantStore } from "../messaging/grants.ts";
import { memberAccounts } from "../messaging/queue.ts";
import { failure, success, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { FrameHandler } from "../session/frames.ts";
import type { Session } from "../session/handshake.ts";
import type { DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import type { EventLog, GroupEvent } from "./events.ts";
import { isGroupMember, withGroupLock, type GroupRecord, type GroupStore } from "./groups.ts";
import {
  applyCommitJournal,
  writeCommitJournal,
  type CommitJournal,
  type CommitJournalStores,
  type JournalEvent,
  type JournalReceiver,
} from "./journal.ts";
import type { KeyPackage, KeyPackagePool } from "./keypackages.ts";

export interface CommitProposal {
  kind: string;
  leaf: string;
  keyPackage: string | null;
  /** The base64url text of the welcome message of an add proposal, when the proposal carries one. */
  welcome?: string;
}

/** The member that commits, and the accounts that its add proposals name for their key packages. */
export interface CommitTaker {
  /** The leaf of the member of the session, which took the key packages of the commit. */
  member: string;
  /** The account that each add proposal names for its key package, by identifier of the key package. */
  accounts: ReadonlyMap<string, string>;
}

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The kinds of the proposals of a commit. */
const PROPOSAL_KINDS: ReadonlySet<string> = new Set(["add", "remove", "update"]);

/** The kinds of groups (Table 1 of the specification of groups) and the chat. */
const GROUP_KINDS: ReadonlySet<string> = new Set(["device", "service", "conversation", "chat"]);

/** The kind of the groups that have a record of a chat. */
const CHAT_KIND = "chat";

/** The characters of a base64url text: letters, digits, `_` and `-`, without padding. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A proposal of a commit after the frame is read. */
interface ReadProposal {
  kind: string;
  leaf: string;
  /** The identifier of the key package of an add proposal, and `null` for every other proposal. */
  keyPackage: string | null;
  /** The account of the key package of an add proposal or of the leaf of a remove proposal, when the proposal names it. */
  account: string | null;
  /** The base64url text of the welcome of an add proposal, and `null` for a proposal without one. */
  welcome: string | null;
}

/** A `commit` frame after its keys are read. */
interface CommitFrame {
  groupId: string;
  epoch: number;
  sender: string;
  proposals: ReadonlyArray<ReadProposal>;
}

/** The stores that the checks of a commit of a chat read. */
export interface ChatCommitStores {
  chats: ChatStore;
  grants: GrantStore;
  devices: DeviceStore;
}

/** A commit of a chat that passed every check. */
interface CheckedChatCommit {
  /** The record of the chat as it is before the commit. */
  chat: ChatRecord;
  /** The record of the chat that the commit writes before the record of the group. */
  next: ChatRecord;
  /** The record of the chat that the commit writes after the record of the group. */
  settled: ChatRecord;
  /** The record of the group that the commit is applied to: it holds the accounts of `next`. */
  record: GroupRecord;
  /** The record of the group whose members and accounts get the pending events of the commit. */
  before: GroupRecord;
  proposals: CommitProposal[];
}

/**
 * Checks a commit against the epoch of its group, the member of the session
 * and the key packages that the member has taken.
 *
 * The function reads the group of the frame from `groups` and the taken list
 * of the committer from `pool` at the time of the call. It gives the
 * proposals of a valid commit in the order of the frame, with the welcome of
 * each add proposal that carries one, or the failure of
 * the first check that failed: a commit for a group that is broken gives
 * `failure("conflict", "The group is broken.")`, whatever its epoch is. It
 * verifies no signature, because the gateway holds no ratchet tree, and it
 * writes no record: a commit that fails a check leaves the group and the pool
 * unchanged.
 */
export async function checkCommit(
  groups: GroupStore,
  pool: KeyPackagePool,
  session: Session,
  frame: object,
): Promise<Outcome<CommitProposal[]>> {
  const read = readCommitFrame(frame);
  if (!read.ok) return read;
  const commit = read.value;

  const found = await groups.read(commit.groupId);
  if (!found.ok) return found;
  return checkProposals(pool, session, commit, found.value, new Map());
}

/**
 * Checks the epoch of a commit and the member of its session against the
 * record of its group.
 */
function checkCommitter(session: Session, commit: CommitFrame, record: GroupRecord): Outcome<void> {
  if (record.broken) return brokenGroup();
  if (commit.epoch !== record.epoch) {
    return failure("conflict", "The epoch of the commit is not the epoch of the group.");
  }
  if (commit.sender !== session.member) {
    return failure("forbidden", "The sender of the commit is not the member of the session.");
  }
  // A commit comes from a member of the group: a session whose member is not
  // in the record, or whose account does not fit the group, holds no key of
  // the group, so its commit cannot be valid.
  if (!isGroupMember(record, session)) {
    return failure("forbidden", "The member of the session is not a member of the group.");
  }
  return success(undefined);
}

/**
 * Checks the proposals of a commit against the record of its group and the
 * key packages that the member of the session has taken.
 *
 * `lists` holds the lists of the key packages that the commit has read: it
 * lives for one commit, and the next commit reads the pool again.
 */
async function checkProposals(
  pool: KeyPackagePool,
  session: Session,
  commit: CommitFrame,
  record: GroupRecord,
  lists: Map<string, KeyPackage[]>,
): Promise<Outcome<CommitProposal[]>> {
  const committer = checkCommitter(session, commit, record);
  if (!committer.ok) return committer;

  const proposals: CommitProposal[] = [];
  for (const proposal of commit.proposals) {
    if (proposal.kind === "add") {
      const item = await takenKeyPackage(pool, session.member, proposal, record, lists);
      if (!item.ok) return item;
      if (item.value === null) {
        return failure("forbidden", "The key package is not in the taken list of the committer.");
      }
      if (!permitsMember(record, item.value.account)) {
        return failure("forbidden", "The kind of the group does not permit this member.");
      }
      if (proposal.leaf !== leafOfMember(record, item.value)) {
        return failure("forbidden", "The leaf of the add proposal is not the device of the key package.");
      }
    } else if (proposal.kind === "remove") {
      if (!record.members.includes(proposal.leaf)) {
        return failure("bad_request", "The leaf is not a member of the group.");
      }
    }
    // An update proposal holds the new leaf of the committer, and the
    // gateway has nothing to check in it.
    proposals.push(
      proposal.welcome === null
        ? { kind: proposal.kind, leaf: proposal.leaf, keyPackage: proposal.keyPackage }
        : { kind: proposal.kind, leaf: proposal.leaf, keyPackage: proposal.keyPackage, welcome: proposal.welcome },
    );
  }
  return success(proposals);
}

/**
 * Applies the proposals of a commit that passed every check to the record of
 * its group and increases the epoch by one. A record whose group is broken
 * gives `failure("conflict", "The group is broken.")` and writes nothing.
 *
 * An add proposal sets the state of its key package to `used` in the pool and
 * appends its leaf to the members, a remove proposal takes its leaf out of
 * the members, and an update proposal changes nothing in the record. Every
 * remove proposal is applied before every add proposal, as the protocol
 * applies them: a leaf that a commit removes and adds again is a member of
 * the new epoch. The record of the group is written
 * after the key packages, and the function gives the record that it wrote.
 *
 * A commit is accepted as a whole: when a key package is not in the taken
 * list of a member of the group any more, or when the pool or the store
 * cannot be written, the key packages that this call set to `used` are set
 * back to `taken` and the function gives the failure of the first step that
 * failed.
 *
 * The caller has checked the commit with `checkCommit`, and the record is the
 * record that the check read. Two calls that use the same key package run one
 * after the other, so that a key package enters one group only.
 *
 * `taker` is the member that commits with the accounts that the add proposals
 * of the frame name for their key packages, which the check read from the
 * session and the frame: the key package of such a proposal is looked up in
 * the taken list of that account for that member first. A call without it
 * looks for the key package in the taken lists of the members of the record
 * alone.
 *
 * The function trusts the record it is given: it reads no record of the
 * store. A caller that accepts a commit of a group holds the turn of the
 * group, so that the record it read is the record it writes back, and the
 * record of a group that was marked broken in the meantime cannot be
 * replaced.
 */
export async function acceptCommit(
  groups: GroupStore,
  pool: KeyPackagePool,
  record: GroupRecord,
  proposals: CommitProposal[],
  taker?: CommitTaker,
): Promise<Outcome<GroupRecord>> {
  if (record.broken) return brokenGroup();

  const marked: KeyPackage[] = [];
  for (const proposal of proposals) {
    if (proposal.kind !== "add") continue;
    const item = await serialized(markings, proposal.keyPackage ?? "", () => markUsed(pool, record, proposal, taker));
    if (!item.ok) {
      await restore(pool, marked);
      return item;
    }
    marked.push(item.value);
  }

  const next = nextRecord(record, proposals);
  const saved = await groups.save(next);
  if (!saved.ok) {
    await restore(pool, marked);
    return saved;
  }
  return success(next);
}

/**
 * Gives the `FrameTable` its handler of the type `commit`.
 *
 * The handler binds the store of the groups, the pool of the key packages
 * and, when the caller gives it, the log of the group events and the record
 * store of the queue. It reads the group of the `group_id` of the frame, and a
 * commit for a group that does not exist gives the failure of the store, which
 * the table turns into an `error` frame. It then checks the commit with
 * `checkCommit` and accepts it, and the answer is a `commit_result` frame:
 *
 * | Outcome | `commit_result` frame |
 * | --- | --- |
 * | the commit is accepted | `group_id` and the new `epoch` |
 * | a check of the commit failed | `group_id`, the `epoch` of the group and the `code` of the failure |
 * | the frame is malformed, or the acceptance failed | a failure, which becomes an `error` frame |
 *
 * A commit for a broken group is a check that failed: its answer carries the
 * code `conflict`.
 *
 * With the record store, the handler accepts a commit with a journal
 * (`acceptWithJournal`): the complete result of the commit is written before
 * the first change, and applied to its end, so that a stop of the process at
 * any moment leaves a commit that is finished by the next start of the
 * gateway (`src/groups/journal.ts`). Without the record store it accepts the
 * commit as `acceptCommit` and `acceptChatCommit` do.
 *
 * The commits of one group take the turn of the group: the second commit of
 * an epoch reads the record that the first one wrote.
 */
export function commitHandler(
  groups: GroupStore,
  pool: KeyPackagePool,
  log?: EventLog,
  records?: RecordStore,
  chats?: ChatCommitStores,
): FrameHandler {
  return (session: Session, frame: object): Promise<Outcome<object>> => {
    const fields = isRecord(frame) ? frame : {};
    const groupId = typeof fields.group_id === "string" ? fields.group_id : "";
    const taker: CommitTaker = { member: session.member, accounts: namedAccounts(frame) };
    return withGroupLock(groupId, async () => {
      const known = await groups.read(groupId);
      if (!known.ok) return known;
      if (records === undefined) return acceptWithoutJournal(groups, pool, log, chats, session, frame, known.value, taker);
      return acceptWithJournal({ groups, pool, records, log, chats }, session, frame, known.value, taker);
    });
  };
}

/** The stores that a handler without a record store writes. */
interface DirectParts {
  groups: GroupStore;
  pool: KeyPackagePool;
  log: EventLog | undefined;
  chats: ChatCommitStores | undefined;
}

/**
 * Accepts a commit that passed every check without a journal: the record of
 * the group is written first, and the events are numbered after it.
 *
 * A handler without a log accepts a commit that no member receives, and a
 * handler without the record store numbers the events and writes no pending
 * event, so the wiring of the gateway binds the log and the record store.
 */
async function acceptWithoutJournal(
  groups: GroupStore,
  pool: KeyPackagePool,
  log: EventLog | undefined,
  chats: ChatCommitStores | undefined,
  session: Session,
  frame: object,
  known: GroupRecord,
  taker: CommitTaker,
): Promise<Outcome<object>> {
  const fields = isRecord(frame) ? frame : {};
  // The answer to an accepted commit and the events of the commit. The commit is accepted: the record of the group is at its new epoch, and the answer says so whatever becomes of its events.
  const finish = async (accepted: GroupRecord, before: GroupRecord, proposals: CommitProposal[]): Promise<Outcome<object>> => {
    const answer = { type: "commit_result", group_id: accepted.id, epoch: accepted.epoch };
    if (log === undefined) return success(answer);

    const payload = typeof fields.payload === "string" ? fields.payload : "";
    await numberEvents(log, accepted, session.member, payload, proposals);
    return success(answer);
  };

  if (known.kind === CHAT_KIND) {
    const checkedChat = await checkChat(pool, chats, session, frame, known);
    if (!checkedChat.ok) return refused(known, checkedChat);
    const acceptedChat = await acceptChatCommit(groups, pool, chats, checkedChat.value, taker);
    if (!acceptedChat.ok) return acceptedChat;
    return finish(acceptedChat.value, checkedChat.value.before, checkedChat.value.proposals);
  }

  const checked = await checkCommit(groups, pool, session, frame);
  if (!checked.ok) return refused(known, checked);

  const accepted = await acceptCommit(groups, pool, known, checked.value, taker);
  if (!accepted.ok) return accepted;
  return finish(accepted.value, known, checked.value);
}

/** The stores that a handler with a record store writes. */
interface JournalParts {
  groups: GroupStore;
  pool: KeyPackagePool;
  records: RecordStore;
  log: EventLog | undefined;
  chats: ChatCommitStores | undefined;
}

/**
 * Accepts a commit that passed every check with a journal.
 *
 * The function writes nothing before the journal: it reserves the numbers of
 * the events of the commit, reads the members that get a pending event of
 * each event, and writes the journal with the record of the group, the record
 * of the chat, the key packages and the events. A commit whose journal cannot
 * be written is refused as a commit whose record could not be written: no
 * record of the commit was changed, and the numbers that were reserved stay
 * free.
 *
 * A commit whose journal is written is accepted: `applyCommitJournal` applies
 * it, and a write of the application that fails leaves the journal, which the
 * next turn of the group applies before its operation. The answer is the
 * `commit_result` frame with the new epoch in both cases.
 *
 * The key packages are looked up again under the lock of their marking, which
 * is held until the journal is applied, so that two commits of two groups
 * cannot both use a key package that the committer has taken.
 */
async function acceptWithJournal(
  parts: JournalParts,
  session: Session,
  frame: object,
  known: GroupRecord,
  taker: CommitTaker,
): Promise<Outcome<object>> {
  const fields = isRecord(frame) ? frame : {};
  let before: GroupRecord;
  let record: GroupRecord;
  let chat: ChatRecord | null = null;
  let proposals: CommitProposal[];
  if (known.kind === CHAT_KIND) {
    const checked = await checkChat(parts.pool, parts.chats, session, frame, known);
    if (!checked.ok) return refused(known, checked);
    before = checked.value.before;
    record = checked.value.record;
    chat = checked.value.settled;
    proposals = checked.value.proposals;
  } else {
    const checked = await checkCommit(parts.groups, parts.pool, session, frame);
    if (!checked.ok) return refused(known, checked);
    before = known;
    record = known;
    proposals = checked.value;
  }

  const keyPackages = [...new Set(proposals.filter((proposal) => proposal.kind === "add").map((proposal) => proposal.keyPackage ?? ""))].sort();
  return withMarkings(keyPackages, async (): Promise<Outcome<object>> => {
    const marked: KeyPackage[] = [];
    for (const proposal of proposals) {
      if (proposal.kind !== "add") continue;
      const item = await findTaken(parts.pool, record, proposal, taker);
      if (!item.ok) return item;
      marked.push(item.value);
    }

    const next = nextRecord(record, proposals);
    const payload = typeof fields.payload === "string" ? fields.payload : "";
    const events = await journalEvents(parts, before, next, session.member, payload, proposals);
    if (!events.ok) return events;

    // The record of the chat of the journal is read only for a chat, which the check read with the store of the chats.
    const stores: CommitJournalStores = {
      records: parts.records,
      groups: parts.groups,
      pool: parts.pool,
      chats: parts.chats === undefined ? openChatStore(parts.records) : parts.chats.chats,
    };
    const journal: CommitJournal = { group: next, chat, keyPackages: marked, events: events.value };
    const written = await writeCommitJournal(stores, journal);
    if (!written.ok) return written;
    await applyCommitJournal(stores, journal);
    return success({ type: "commit_result", group_id: next.id, epoch: next.epoch });
  });
}

/**
 * Numbers the events of an accepted commit and reads the members that get a
 * pending event of each: the commit first, then one welcome for each add
 * proposal that carries one, in the order of the proposals.
 *
 * The numbers are reserved before the journal is written, and the events
 * themselves are written by the application of the journal. A log that cannot
 * reserve the numbers gives the failure of the store, and the commit is
 * refused: nothing of the commit was written.
 *
 * The members of the commit are the members that the group had before it,
 * and the member of a welcome is the new member of its proposal. The account
 * of each of them is read one time for the whole commit.
 */
async function journalEvents(
  parts: JournalParts,
  before: GroupRecord,
  next: GroupRecord,
  sender: string,
  payload: string,
  proposals: CommitProposal[],
): Promise<Outcome<JournalEvent[]>> {
  const log = parts.log;
  if (log === undefined) return success([]);

  const drafts: { kind: "commit" | "welcome"; payload: string; member: string | null }[] = [{ kind: "commit", payload, member: null }];
  for (const proposal of proposals) {
    if (proposal.kind === "add" && proposal.welcome !== undefined) {
      drafts.push({ kind: "welcome", payload: proposal.welcome, member: proposal.leaf });
    }
  }
  const first = await log.reserve(next.id, drafts.length);
  if (!first.ok) return first;

  const leaves = drafts.flatMap((draft) => (draft.member === null ? [] : [draft.member]));
  const accounts = await memberAccounts(parts.records, before, [...new Set([...before.members, ...leaves])]);
  if (!accounts.ok) return accounts;

  const events: JournalEvent[] = [];
  for (const [index, draft] of drafts.entries()) {
    const event: GroupEvent = { groupId: next.id, number: first.value + index, kind: draft.kind, epoch: next.epoch, sender, payload: draft.payload };
    const receivers: JournalReceiver[] = [];
    for (const [member, account] of accounts.value) {
      if (draft.member === null ? before.members.includes(member) : draft.member === member) receivers.push({ account, member });
    }
    events.push({ event, receivers });
  }
  return success(events);
}

/**
 * The record of a group as a commit that passed every check leaves it: the
 * epoch plus one, and the members after the proposals.
 *
 * Every remove proposal is applied before every add proposal, as the protocol
 * applies them: a leaf that a commit removes and adds again is a member of
 * the new epoch. A leaf enters the members one time: a commit that names a
 * leaf that is a member already keeps the list of the members as it is.
 */
function nextRecord(record: GroupRecord, proposals: CommitProposal[]): GroupRecord {
  let members = [...record.members];
  for (const proposal of proposals) {
    if (proposal.kind === "remove") members = members.filter((member) => member !== proposal.leaf);
  }
  for (const proposal of proposals) {
    if (proposal.kind === "add" && !members.includes(proposal.leaf)) members.push(proposal.leaf);
  }
  return { ...record, epoch: record.epoch + 1, members };
}

/**
 * The answer to a commit whose check failed: a `commit_result` frame with the
 * epoch of the group and the code of the failure, or the failure of a
 * malformed frame, which the table turns into an `error` frame.
 */
function refused(record: GroupRecord, outcome: Failure | Unknown): Outcome<object> {
  if (outcome.kind === "failure" && outcome.reason !== "protocol") {
    return success({ type: "commit_result", group_id: record.id, epoch: record.epoch, code: outcome.reason });
  }
  return outcome;
}

/**
 * Checks a commit of a chat against the record of its group, the record of
 * its chat and the grants of the accounts that it adds.
 *
 * The function reads the record of the chat, the key packages that the
 * committer has taken, the device records of the leaves that the commit
 * removes and the grants of the accounts that the commit adds. It writes
 * nothing: a commit that fails a check leaves the chat, the group and the pool
 * as they were.
 *
 * The caller holds the turn of the group.
 */
async function checkChat(
  pool: KeyPackagePool,
  stores: ChatCommitStores | undefined,
  session: Session,
  frame: object,
  record: GroupRecord,
): Promise<Outcome<CheckedChatCommit>> {
  const read = readCommitFrame(frame);
  if (!read.ok) return read;
  const commit = read.value;

  const committer = checkCommitter(session, commit, record);
  if (!committer.ok) return committer;

  if (stores === undefined) return failure("not_found", "There is no chat of this identifier.");
  const found = await stores.chats.read(record.id);
  if (!found.ok) return found;
  const chat = found.value;

  // A commit that removes a leaf and adds it again replaces the leaf: the gateway accepts that only while the leaf is a leaf to replace.
  const addedLeaves = new Set(commit.proposals.filter((proposal) => proposal.kind === "add").map((proposal) => proposal.leaf));
  const removedLeaves = commit.proposals.filter((proposal) => proposal.kind === "remove").map((proposal) => proposal.leaf);
  if (removedLeaves.some((leaf) => addedLeaves.has(leaf) && !chat.replace.includes(leaf))) {
    return failure("forbidden", "The leaf is not a leaf to replace.");
  }

  // The lists of the key packages that this commit reads, for the accounts of the proposals and for their checks.
  const lists = new Map<string, KeyPackage[]>();
  const added: string[] = [];
  const leaves: string[] = [];
  for (const proposal of commit.proposals) {
    if (proposal.kind === "add") {
      const item = await takenKeyPackage(pool, session.member, proposal, record, lists);
      if (!item.ok) return item;
      if (item.value === null) {
        return failure("forbidden", "The key package is not in the taken list of the committer.");
      }
      added.push(item.value.account);
    } else if (proposal.kind === "remove") {
      leaves.push(proposal.leaf);
    }
  }

  const owners = await leafAccounts(stores.devices, chat.accounts, leaves);
  if (!owners.ok) return owners;
  // A leaf without a device record has no account that the gateway knows. A member removes it only for an account that left: its
  // proposal names that account, and each client checks the account of the leaf in the ratchet tree.
  const unknownLeaf = commit.proposals.some(
    (proposal) =>
      proposal.kind === "remove" && !owners.value.has(proposal.leaf) && (proposal.account === null || !chat.left.includes(proposal.account)),
  );
  if (unknownLeaf && !isChatAdmin(chat, session.account)) {
    return failure("forbidden", "Only an admin changes the members of a chat.");
  }
  // The account of a leaf that has a device record is the account of that record, and a proposal that names another account is refused. The leaf of a proposal without a device record belongs to no account that the gateway knows, so the account that the proposal names leaves the chat with its leaf, unless the same commit adds it.
  const removed = new Set(owners.value.values());
  for (const proposal of commit.proposals) {
    if (proposal.kind !== "remove" || proposal.account === null) continue;
    const owner = owners.value.get(proposal.leaf);
    if (owner !== undefined) {
      if (proposal.account !== owner) return failure("forbidden", "The account of the leaf is not the account of its device.");
    } else if (!added.includes(proposal.account)) {
      removed.add(proposal.account);
    }
  }

  // A member that is no admin commits only for a reason that the proposals tell: it removes leaves of the accounts that left, or it
  // replaces leaves to replace while the leaf of every admin is a leaf to replace. A commit without a proposal has no reason, and the
  // gateway cannot read its payload.
  const admin = isChatAdmin(chat, session.account);
  const repair = !admin && added.length > 0 ? await checkRepair(stores.devices, chat, record, commit, added, owners.value) : null;
  if (repair !== null && !repair.ok) return repair;
  if (!admin && repair === null && removed.size === 0) {
    return failure("forbidden", "A member commits only the removal of the leaves of an account that left or the replacement of a leaf to replace.");
  }
  const next = await checkChatCommit(chat, session.account, repair === null ? added : [], repair === null ? [...removed] : [], stores.grants);
  if (!next.ok) return next;

  // The record of the group gets the accounts of the chat that did not leave it after the commit.
  const wanted: GroupRecord = { ...record, accounts: next.value.accounts.filter((account) => !next.value.left.includes(account)) };
  const checked = await checkProposals(pool, session, commit, wanted, lists);
  if (!checked.ok) return checked;

  const epoch = record.epoch + 1;
  const welcomed = checked.value.some((proposal) => proposal.kind === "add" && proposal.welcome !== undefined);
  // An entry of the epoch of the commit is replaced: a commit whose record of the group was never written must not refuse the tree of its
  // epoch to the commit that takes that epoch.
  const epochs = welcomed ? [...next.value.epochs.filter((entry) => entry.epoch !== epoch), { epoch, committer: session.account }] : next.value.epochs;
  // The first record of the chat keeps the leaves to replace and the reports as they were, because the record of the group is not written
  // yet: a leaf that the commit replaces is a leaf to replace as long as the group holds the old epoch. An account that left the chat and
  // whose leaf the commit removes stays in `left`, so that the committer can send its commit again.
  const first: ChatRecord = {
    ...next.value,
    left: [...next.value.left, ...chat.left.filter((account) => !next.value.accounts.includes(account))],
    replace: chat.replace,
    reported: chat.reported,
    epochs,
  };
  // The leaves that the commit removes are no leaves to replace, and no report that one of them sent before the commit is remembered.
  const settled: ChatRecord = {
    ...next.value,
    replace: next.value.replace.filter((leaf) => !removedLeaves.includes(leaf)),
    reported: next.value.reported.map((entry) => (removedLeaves.includes(entry.leaf) ? { ...entry, again: false } : entry)),
    epochs,
  };

  // The pending events of the commit go to the members that the group had before the commit, and the pending event of a welcome to its new member: both are found among the accounts of the group before and after the commit.
  const accounts = [...record.accounts, ...added.filter((account) => !record.accounts.includes(account))];
  return success({ chat, next: first, settled, record: wanted, before: { ...record, accounts }, proposals: checked.value });
}

/**
 * Applies a commit of a chat that passed every check: it writes the record of
 * the chat, then the record of the group, then the record of the chat again,
 * and gives the record of the group at its new epoch.
 *
 * The first record of the chat holds the accounts of the commit and keeps the
 * leaves to replace. If the record of the group is not written, the record of
 * the chat is written back as it was and the function gives the failure of
 * the write of the group.
 *
 * The second record of the chat takes the leaves that the commit removes out
 * of the leaves to replace. A failure of its write is written to the log and
 * changes no answer, because the commit is accepted: the leaves stay leaves
 * to replace, which can cost one more replacement and stops no chat.
 *
 * The caller holds the turn of the group.
 */
async function acceptChatCommit(
  groups: GroupStore,
  pool: KeyPackagePool,
  stores: ChatCommitStores | undefined,
  checked: CheckedChatCommit,
  taker?: CommitTaker,
): Promise<Outcome<GroupRecord>> {
  if (stores === undefined) return failure("not_found", "There is no chat of this identifier.");
  const saved = await stores.chats.save(checked.next);
  if (!saved.ok) return saved;
  const accepted = await acceptCommit(groups, pool, checked.record, checked.proposals, taker);
  if (!accepted.ok) {
    const restored = await stores.chats.save(checked.chat);
    if (!restored.ok) logEvent("error", "chat_record_not_restored", { groupId: checked.record.id, reason: reasonOf(restored) });
    return accepted;
  }
  const settled = await stores.chats.save(checked.settled);
  if (!settled.ok) logEvent("error", "chat_record_not_settled", { groupId: checked.record.id, reason: reasonOf(settled) });
  return accepted;
}

/**
 * Checks the commit of a member of a chat that is no admin and that adds key
 * packages: it replaces leaves to replace, and nothing else.
 *
 * The leaf of every admin of the chat must be a leaf to replace, because an
 * admin whose leaf is no leaf to replace replaces it. Each leaf that the
 * commit removes is a leaf to replace of an account that is in the chat and
 * that did not leave it, each account that loses a leaf gets a key package of
 * that account, and no proposal of another kind is in the commit.
 *
 * `added` holds the accounts of the key packages of the commit and `owners`
 * the accounts of the leaves that it removes.
 */
async function checkRepair(
  devices: DeviceStore,
  chat: ChatRecord,
  record: GroupRecord,
  commit: CommitFrame,
  added: string[],
  owners: Map<string, string>,
): Promise<Outcome<void>> {
  const leaves: string[] = [];
  for (const account of chat.admins) {
    const listed = await devices.list(account);
    if (!listed.ok) return listed;
    for (const device of listed.value) {
      if (record.members.includes(device.deviceId)) leaves.push(device.deviceId);
    }
  }
  if (!leaves.every((leaf) => chat.replace.includes(leaf))) return noRepair();

  const removed: string[] = [];
  for (const proposal of commit.proposals) {
    if (proposal.kind === "add") continue;
    const owner = owners.get(proposal.leaf);
    if (proposal.kind !== "remove" || owner === undefined || !chat.replace.includes(proposal.leaf) || chat.left.includes(owner)) return noRepair();
    removed.push(owner);
  }
  if (removed.length !== added.length) return noRepair();
  const rest = [...added];
  for (const account of removed) {
    const index = rest.indexOf(account);
    if (index === -1) return noRepair();
    rest.splice(index, 1);
  }
  return success(undefined);
}

/** The failure of a commit of a member that is no repair of its chat. */
function noRepair(): Failure {
  return failure("forbidden", "A member replaces a leaf to replace with a device of its account, and only while the leaf of every admin is a leaf to replace.");
}

/**
 * Reads the account of each leaf that a commit removes: the account of the
 * chat whose device record is the record of the leaf.
 *
 * A leaf whose device record is the record of no account of the chat is not
 * in the answer. A device record that cannot be read gives the failure of the
 * store.
 */
async function leafAccounts(devices: DeviceStore, accounts: string[], leaves: string[]): Promise<Outcome<Map<string, string>>> {
  const owners = new Map<string, string>();
  for (const leaf of leaves) {
    if (owners.has(leaf)) continue;
    for (const account of accounts) {
      const device = await devices.read(`${account}/${leaf}`);
      if (device.ok) {
        if (device.value.deviceId === leaf && device.value.account === account) owners.set(leaf, account);
        break;
      }
      if (device.kind === "failure" && device.reason === "not_found") continue;
      return device;
    }
  }
  return success(owners);
}

/** The events of an accepted commit that the log numbered, in the order of their numbers. */
interface NumberedEvents {
  /** The event of the commit, and `null` when the log could not number it. */
  commit: GroupEvent | null;
  /** The event of each welcome that the log numbered, with the member that the welcome is for. */
  welcomes: { member: string; event: GroupEvent }[];
}

/**
 * Numbers the events of an accepted commit: the commit first, then one welcome
 * for each add proposal that carries one, in the order of the proposals.
 *
 * The function gives the events that the log numbered. A log that cannot
 * number an event ends the numbering: the commit is accepted, so the events
 * that were numbered before the failure keep their number and are given.
 */
async function numberEvents(
  log: EventLog,
  record: GroupRecord,
  sender: string,
  payload: string,
  proposals: CommitProposal[],
): Promise<NumberedEvents> {
  const numbered: NumberedEvents = { commit: null, welcomes: [] };
  const commit = await log.append(record.id, "commit", record.epoch, sender, payload);
  if (!commit.ok) {
    report(record.id, "commit", commit);
    return numbered;
  }
  numbered.commit = commit.value;

  for (const proposal of proposals) {
    if (proposal.kind !== "add" || proposal.welcome === undefined) continue;
    const welcome = await log.append(record.id, "welcome", record.epoch, sender, proposal.welcome);
    if (!welcome.ok) {
      report(record.id, "welcome", welcome);
      break;
    }
    numbered.welcomes.push({ member: proposal.leaf, event: welcome.value });
  }
  return numbered;
}

/**
 * Writes the failure of the log to number an event of an accepted commit to
 * the log of the gateway.
 *
 * The line holds the group, the kind of the event and the reason of the
 * failure. It holds no text of a commit and no text of a welcome.
 */
function report(groupId: string, kind: string, outcome: Failure | Unknown): void {
  logEvent("error", "group_event_not_queued", { step: "log", groupId, number: null, kind, reason: reasonOf(outcome) });
}

/** The reason of an outcome that is not a success. */
function reasonOf(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.reason : outcome.cause;
}

/** The markings of each key package that run at this moment, by the identifier of the key package. */
const markings = new Map<string, Promise<void>>();

/**
 * Runs the operations of one key one after the other.
 *
 * The entry of a key stays in the map while an operation of that key runs,
 * and a later operation waits for the operation before it. An operation that
 * ends with a failure does not keep the operations behind it from running.
 */
function serialized<T>(locks: Map<string, Promise<void>>, key: string, run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const result = (locks.get(key) ?? Promise.resolve()).then(run);
  const done = result.then(settled, settled);
  locks.set(key, done);
  void done.then(() => {
    // A later operation has its own entry, which stays until that operation is done.
    if (locks.get(key) === done) locks.delete(key);
  });
  return result;
}

/**
 * Runs an operation that marks the key packages of the given identifiers, one
 * marking of a key package at a time.
 *
 * The identifiers are taken in their order, so that two operations that mark
 * several key packages cannot wait for each other. An operation holds the
 * entry of each of its key packages until it is done.
 */
function withMarkings<T>(ids: string[], run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const [first, ...rest] = ids;
  if (first === undefined) return run();
  return serialized(markings, first, () => withMarkings(rest, run)).then((inner) => inner);
}

/** The value of an operation that is done, whatever its result. */
function settled(): undefined {
  return undefined;
}

/**
 * Sets the state of the key package of an add proposal to `used`.
 *
 * The key package of a proposal that names its account is in the taken list
 * of that account for the member that commits, and in no other list: the
 * function reads that list first. It then looks for the key package in the
 * taken lists of the members of the group, over the accounts of the group and,
 * for a service group, of its service, and it reads each list from the pool.
 * It gives the key package as it was in the state `taken`, or the failure of
 * the pool, or
 * `failure("forbidden", "The key package is not in the taken list of the committer.")`
 * when no member of the group has taken a key package of that identifier.
 */
async function markUsed(pool: KeyPackagePool, record: GroupRecord, proposal: CommitProposal, taker?: CommitTaker): Promise<Outcome<KeyPackage>> {
  const found = await findTaken(pool, record, proposal, taker);
  if (!found.ok) return found;
  const marked = await pool.setState({ ...found.value, state: "used" });
  if (!marked.ok) return marked;
  return success(found.value);
}

/**
 * Finds the key package of an add proposal in the taken lists of the members
 * of the group, as `markUsed` finds it, and writes nothing.
 */
async function findTaken(pool: KeyPackagePool, record: GroupRecord, proposal: CommitProposal, taker?: CommitTaker): Promise<Outcome<KeyPackage>> {
  const id = proposal.keyPackage;
  if (id === null) return notTaken();
  const lists: [string, string][] = [];
  if (taker !== undefined) {
    const named = taker.accounts.get(id);
    if (named !== undefined) lists.push([named, taker.member]);
  }
  for (const account of accountsOf(record)) {
    for (const member of record.members) lists.push([account, member]);
  }
  for (const [account, member] of lists) {
    const listed = await pool.taken(account, member);
    if (!listed.ok) return listed;
    const item = listed.value.find((entry) => entry.id === id);
    if (item !== undefined) return success(item);
  }
  return notTaken();
}

/** The failure of a key package that is in no taken list of the members of the group. */
function notTaken(): Outcome<KeyPackage> {
  return failure("forbidden", "The key package is not in the taken list of the committer.");
}

/**
 * The accounts that the add proposals of a frame name for their key packages,
 * by identifier of the key package.
 *
 * A proposal that names no account, and a frame whose proposals are not a
 * list of objects, name no account: the acceptance then looks for their key
 * packages in the taken lists of the members of the group alone.
 */
function namedAccounts(frame: object): Map<string, string> {
  const named = new Map<string, string>();
  const fields = isRecord(frame) ? frame : {};
  if (!Array.isArray(fields.proposals)) return named;
  for (const entry of fields.proposals) {
    if (!isRecord(entry)) continue;
    const { kind, key_package: keyPackage, account } = entry;
    if (kind === "add" && typeof keyPackage === "string" && typeof account === "string") named.set(keyPackage, account);
  }
  return named;
}

/**
 * Sets the key packages that an acceptance marked back to the state `taken`.
 *
 * The restoration runs under the lock of each key package, like the marking.
 * A key package that cannot be set back stays in the state `used`, which is
 * the safe side: a used key package enters no group a second time.
 */
async function restore(pool: KeyPackagePool, marked: KeyPackage[]): Promise<void> {
  for (const item of [...marked].reverse()) {
    await serialized(markings, item.id, async () => {
      const restored = await pool.setState(item);
      return restored.ok ? success(undefined) : restored;
    });
  }
}

/**
 * Reads the keys of a `commit` frame, or gives the failure of a frame that
 * is not one.
 *
 * A key package identifier, a leaf, a sender and an account must be names:
 * a text that is not empty and holds no character `/`, as the records of the
 * groups and of the key packages require.
 */
function readCommitFrame(frame: object): Outcome<CommitFrame> {
  const fields = isRecord(frame) ? frame : {};

  const groupId = fields.group_id;
  if (typeof groupId !== "string" || groupId === "") return malformed();

  const epoch = fields.epoch;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) return malformed();

  const sender = fields.sender;
  if (typeof sender !== "string" || !isName(sender)) return malformed();

  const proposals = fields.proposals;
  if (!Array.isArray(proposals)) return malformed();
  const read: ReadProposal[] = [];
  for (const entry of proposals) {
    const proposal = readProposal(entry);
    if (proposal === null) return malformed();
    read.push(proposal);
  }

  // The payload is the text of the commit, which the gateway forwards as it
  // is: it must be a text, and nothing else is checked in it.
  if (typeof fields.payload !== "string") return malformed();

  return success({ groupId, epoch, sender, proposals: read });
}

/**
 * Reads a proposal of a commit, or gives `null` if it is not a proposal.
 *
 * An add proposal may carry the key `welcome`, whose value must be a base64url
 * text that is not empty: a key with any other value makes the proposal not a
 * proposal, and the frame malformed.
 *
 * A remove proposal may carry the key `account`, whose value must be a name:
 * a key with any other value makes the proposal not a proposal, and the frame
 * malformed. An update proposal carries no account, and its key `account` is
 * not read.
 */
function readProposal(value: unknown): ReadProposal | null {
  if (!isRecord(value)) return null;
  const { kind, leaf, key_package: keyPackage, account, welcome } = value;
  if (typeof kind !== "string" || !PROPOSAL_KINDS.has(kind)) return null;
  if (typeof leaf !== "string" || !isName(leaf)) return null;

  if (kind === "add") {
    if (typeof keyPackage !== "string" || !isName(keyPackage)) return null;
    // The welcome of an add proposal is optional: a proposal without the key
    // adds its member without a welcome message. A key that is present must
    // hold a base64url text, so `null` is a malformed welcome.
    if (welcome !== undefined && (typeof welcome !== "string" || !BASE64URL.test(welcome))) return null;
    // The account of a key package is optional: a proposal without it is
    // checked against the lists of the accounts of the group.
    if (account === undefined || account === null) return { kind, leaf, keyPackage, account: null, welcome: welcome ?? null };
    if (typeof account !== "string" || !isName(account)) return null;
    return { kind, leaf, keyPackage, account, welcome: welcome ?? null };
  }

  // A remove proposal names a leaf and an update proposal holds a leaf: no
  // other proposal carries a key package, and no other proposal carries a
  // welcome, whose key is not read here.
  if (keyPackage !== null) return null;
  // The account of the leaf of a remove proposal is optional: a proposal
  // without it names no account, like an add proposal without an account.
  if (kind !== "remove" || account === undefined || account === null) return { kind, leaf, keyPackage: null, account: null, welcome: null };
  if (typeof account !== "string" || !isName(account)) return null;
  return { kind, leaf, keyPackage: null, account, welcome: null };
}

/**
 * Finds the key package of an add proposal in the taken list of the
 * committer.
 *
 * The pool lists the key packages that a device has taken one account at a
 * time. A proposal that names its account is looked up in the list of that
 * account, and a proposal without an account in the list of each account of
 * the group and, for a service group, of its service. A list is read once
 * per commit, at the time of the commit.
 */
async function takenKeyPackage(
  pool: KeyPackagePool,
  taker: string,
  proposal: ReadProposal,
  record: GroupRecord,
  lists: Map<string, KeyPackage[]>,
): Promise<Outcome<KeyPackage | null>> {
  const wanted = proposal.account === null ? accountsOf(record) : [proposal.account];
  for (const account of wanted) {
    let items = lists.get(account);
    if (items === undefined) {
      const listed = await pool.taken(account, taker);
      if (!listed.ok) return listed;
      items = listed.value;
      lists.set(account, items);
    }
    const item = items.find((entry) => entry.id === proposal.keyPackage);
    if (item !== undefined) return success(item);
  }
  return success(null);
}

/**
 * Tells whether the kind of a group permits the member of a key package.
 *
 * Every kind permits the client devices of the accounts of the group, and
 * the account of a key package is the account of its member. A service group
 * permits in addition the service itself.
 */
function permitsMember(record: GroupRecord, account: string): boolean {
  if (!GROUP_KINDS.has(record.kind)) return false;
  if (record.accounts.includes(account)) return true;
  return record.kind === "service" && record.service !== null && account === record.service;
}

/**
 * The leaf that the member of a key package has in a group.
 *
 * The member of a key package of an account of the group is a client device,
 * whose leaf is its device identifier. The member of a key package of the
 * service of a service group is the service itself, whose leaf is the member
 * of its session: the word `service:`, a colon and the name of the service.
 */
function leafOfMember(record: GroupRecord, item: KeyPackage): string {
  return record.accounts.includes(item.account) ? item.deviceId : `${SERVICE_MEMBER}${record.service}`;
}

/**
 * The accounts whose key packages a proposal without an account is checked
 * against: the accounts of the group and, for a service group, its service.
 */
function accountsOf(record: GroupRecord): string[] {
  if (record.kind !== "service" || record.service === null || record.accounts.includes(record.service)) {
    return record.accounts;
  }
  return [...record.accounts, record.service];
}

/** A name that is a whole segment of the key of a record. */
function isName(value: string): boolean {
  return value !== "" && !value.includes("/");
}

function malformed(): Outcome<never> {
  return failure("protocol", "The commit frame is not valid.");
}

function brokenGroup(): ReturnType<typeof failure> {
  return failure("conflict", "The group is broken.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
