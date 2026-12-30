/**
 * The checks of a commit against its group and the pool of the key packages.
 *
 * A commit is the message that changes the members or the keys of a group.
 * The gateway holds no ratchet tree and no key of a group, so it verifies no
 * signature of a commit and reads no byte of its payload: the session of the
 * committer proves the identity of the committer, and the members verify the
 * signature. This module reads the epoch, the sender and the proposals of a
 * commit and checks each of them against the record of the group and against
 * the key packages that the committer has taken at the time of the commit.
 * It writes nothing: a check that fails leaves the group and the pool as they
 * were, and the card that accepts a commit (M2-S1-T05) writes the record of
 * the group and the state of each key package.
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
 * group, of its service.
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
 */

import { failure, success, type Outcome } from "../result.ts";
import type { Session } from "../session/handshake.ts";
import type { GroupRecord, GroupStore } from "./groups.ts";
import type { KeyPackage, KeyPackagePool } from "./keypackages.ts";

export interface CommitProposal {
  kind: string;
  leaf: string;
  keyPackage: string | null;
}

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The kinds of the proposals of a commit. */
const PROPOSAL_KINDS: ReadonlySet<string> = new Set(["add", "remove", "update"]);

/** The kinds of groups (Table 1 of the specification of groups). */
const GROUP_KINDS: ReadonlySet<string> = new Set(["device", "service", "conversation"]);

/** A proposal of a commit after the frame is read. */
interface ReadProposal {
  kind: string;
  leaf: string;
  /** The identifier of the key package of an add proposal, and `null` for every other proposal. */
  keyPackage: string | null;
  /** The account of the key package of an add proposal, when the proposal names it. */
  account: string | null;
}

/** A `commit` frame after its keys are read. */
interface CommitFrame {
  groupId: string;
  epoch: number;
  sender: string;
  proposals: ReadonlyArray<ReadProposal>;
}

/**
 * Checks a commit against the epoch of its group, the member of the session
 * and the key packages that the member has taken.
 *
 * The function reads the group of the frame from `groups` and the taken list
 * of the committer from `pool` at the time of the call. It gives the
 * proposals of a valid commit in the order of the frame, or the failure of
 * the first check that failed. It verifies no signature, because the gateway
 * holds no ratchet tree, and it writes no record: a commit that fails a
 * check leaves the group and the pool unchanged.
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
  const record = found.value;

  if (commit.epoch !== record.epoch) {
    return failure("conflict", "The epoch of the commit is not the epoch of the group.");
  }
  if (commit.sender !== session.member) {
    return failure("forbidden", "The sender of the commit is not the member of the session.");
  }
  // A commit comes from a member of the group: a session whose member is not
  // in the record holds no key of the group, so its commit cannot be valid.
  if (!record.members.includes(session.member)) {
    return failure("forbidden", "The member of the session is not a member of the group.");
  }

  // The lists of the accounts that this commit has read. The map lives for
  // one call of the function: the next commit reads the pool again.
  const lists = new Map<string, KeyPackage[]>();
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
    proposals.push({ kind: proposal.kind, leaf: proposal.leaf, keyPackage: proposal.keyPackage });
  }
  return success(proposals);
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

/** Reads a proposal of a commit, or gives `null` if it is not a proposal. */
function readProposal(value: unknown): ReadProposal | null {
  if (!isRecord(value)) return null;
  const { kind, leaf, key_package: keyPackage, account } = value;
  if (typeof kind !== "string" || !PROPOSAL_KINDS.has(kind)) return null;
  if (typeof leaf !== "string" || !isName(leaf)) return null;

  if (kind === "add") {
    if (typeof keyPackage !== "string" || !isName(keyPackage)) return null;
    // The account of a key package is optional: a proposal without it is
    // checked against the lists of the accounts of the group.
    if (account === undefined || account === null) return { kind, leaf, keyPackage, account: null };
    if (typeof account !== "string" || !isName(account)) return null;
    return { kind, leaf, keyPackage, account };
  }

  // A remove proposal names a leaf and an update proposal holds a leaf: no
  // other proposal carries a key package.
  if (keyPackage !== null) return null;
  return { kind, leaf, keyPackage: null, account: null };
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
