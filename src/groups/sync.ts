/**
 * The pending changes of the groups and the report of a commit that is not
 * valid.
 *
 * ## The pending changes of a group
 *
 * The members of a group do not always equal the client devices that the group
 * permits (section 4.7 of the specification of groups). The pending changes of
 * a group are computed from the stores at every run, and no list of them is
 * kept anywhere:
 *
 * - an addition is a client device of an account of the group that has a key
 *   package in the state `available` in the pool and is not a member of the
 *   group. Every kind of group permits the client devices of its accounts. A
 *   notifier is never an addition, whatever the pool holds for its
 *   identifier, and neither is a device that is not registered, a device of
 *   another account or a member of the group;
 * - a removal is a member of the group that is no client device of an account
 *   of the group: the record of the device was removed, another account took
 *   the device over, an account outside the group holds it, or the identifier
 *   belongs to a notifier now. The service of a service group is no device
 *   and is never a removal.
 *
 * A chat is a group of the kind `chat`, whose members are the client devices
 * of its accounts like the members of every other kind. The leaves of the
 * accounts that left a chat are removals as well, whatever the record of the
 * group holds, and an account that left gets no addition and no frame: the
 * sync reads the accounts that left from the store of the chats, when it has
 * one, and a group of the kind `chat` without the record of its chat gets no
 * frame.
 *
 * The leaves to replace of a chat are removals as well: they are the members
 * that reported a commit as invalid, which the record of the chat holds in
 * `replace` (CHT-34). A leaf to replace is a member of the group, and its
 * device comes again with a new key package, so the frame names the device of
 * that leaf in its additions when the pool holds an available key package of
 * it. An admin then commits one commit that adds the key package and removes
 * the leaf, and the device joins again with the welcome of that commit.
 *
 * The 30 days without a session that the specification counts as a pending
 * removal are not built. The gateway keeps no time of the last session of a
 * device: the time at which a session was accepted lives in the memory of the
 * process and is gone with it, and no record of the data directory holds it.
 * A device that was not removed stays a member, whatever the time is.
 *
 * ## The `group_sync` frame
 *
 * The frame goes to the open sessions of the members of a group that has
 * pending changes. It has the keys `group_id`, `epoch`, `additions` and
 * `removals`, and it carries no key package. An addition is an object with the
 * keys `account` and `device_id`. A removal is the leaf of the member, which
 * is the name under which the record of the group holds it: the specification
 * names the number of a leaf, and the gateway holds no ratchet tree, so it
 * knows no number of a leaf.
 *
 * A run reads every group of the record store. A group that is broken gets no
 * frame, and a group without pending changes gets no frame either. The members
 * of a group are the open sessions of the registry whose member is in the
 * record of the group and for which `isGroupMember` holds: a session of an
 * account outside the group that carries the identifier of a member is not a
 * member and gets no frame.
 *
 * A run starts
 *
 * - after a request that changed the devices or the key packages: the
 *   registration of a device, the removal of a device, a take-over and the
 *   publication of a key package. `syncingRouter` wires that;
 * - after the retries of a push notification removed a device whose provider
 *   does not know its token any more. `syncingDevices` wires that;
 * - when a session opens: `sendPendingTo` sends the frames of the groups of
 *   that session to that session;
 * - after an accepted commit that added or removed a member: `afterCommit`.
 *   When the commit added a member, the frame names the new member in its
 *   additions, although the member is no pending member, so that a client
 *   that keeps its own messages can send the new member the keys of earlier
 *   epochs. When the commit removed a member, the frame carries the pending
 *   changes, if there are any.
 *
 * A failure of a store is written to the log and ends the run of its group, a
 * session that cannot be sent a frame is written to the log, and no method of
 * `GroupSync` ever rejects: a failure while sending never fails the request
 * that caused it.
 *
 * ## The `commit_invalid` frame
 *
 * `commitInvalidHandler` gives the `FrameTable` its handler of the type
 * `commit_invalid`. The frame carries the key `group_id`. The handler takes
 * the turn of the group, reads its record and checks the member of the
 * session in that one step: only a member marks a group, and a commit that is
 * accepted at the same moment cannot write its record over the flag. A frame
 * without a group identifier gives `bad_request`, a group that does not exist
 * gives `not_found`, and a session that is not a member of the group gets
 * `forbidden` and the group stays as it was.
 *
 * The specification names no frame for the answer to an accepted report. The
 * table of frames sends the frame of every success, so the answer is the
 * `commit_result` frame of a group that is broken: its identifier, its epoch
 * and the code `conflict`.
 *
 * The members learn that a group is broken as section 4.9 of the specification
 * says: a commit gets a `commit_result` frame with the code `conflict`, a
 * `publish` frame gets an `error` frame with the code `conflict`, and a
 * `create_group` frame for the same kind and accounts creates a new group. No
 * frame announces it, and a broken group gets no `group_sync` frame.
 *
 * ## The `commit_invalid` frame of a chat
 *
 * A device that cannot process a commit of a chat does not stop the chat
 * (CHT-34). When the handler has the stores of the chats, the report of a
 * member of a chat does not mark the group as broken: in the turn of the
 * group, the leaf of the session joins `replace` in the record of the chat,
 * and the sync names it in the removals of a `group_sync` frame until a
 * commit removes it. The answer is the `commit_result` frame of the chat: its
 * identifier and its epoch, without a code, because the chat is not broken. A
 * session that is not a member of the chat gets `forbidden`, as in every
 * other group.
 *
 * A leaf is recorded one time in the time of a report, which is one hour:
 * a report of a leaf that the gateway recorded less than an hour ago is
 * answered and does not make it a leaf to replace again. The record of the
 * chat keeps an entry for each leaf in `reported`, with the time of its last
 * report and the epoch of the group that it reported then, so the limit holds
 * through a restart of the gateway, and a device that cannot process the
 * commit that replaced its leaf does not cost the admins a second commit. An
 * entry of a leaf that is to replace stays, whatever its age. A later report
 * of a leaf that is known moves the epoch of its entry to the epoch of the
 * group.
 *
 * A commit that no other leaf can follow breaks the chat as it breaks a group
 * of another kind: when every leaf of the group but the leaf that made the
 * last commit reported the epoch of the group as invalid, and those leaves
 * belong to more than one account, the gateway marks the group as broken, so
 * that the committer does not stay alone in an epoch that nobody else has.
 * The answer is then the `commit_result` frame of a broken group, with the
 * code `conflict`, and a later report of a broken chat gets that answer. A
 * chat of two accounts is never broken this way: the report of its other
 * account is the report of one device that cannot follow.
 *
 * A handler without the stores of the chats knows no chat: a report for a
 * group of the kind `chat` gets `not_found` and changes nothing.
 *
 * The turn of the group is the turn of `markGroupBroken` of
 * `src/groups/groups.ts`, which the handler does not call: it reads the kind
 * of the group in the same step.
 */

import type { ChatStore } from "../chats/chats.ts";
import type { Clock } from "../clock.ts";
import type { Handler, Router } from "../http/router.ts";
import { logEvent } from "../logger.ts";
import { failure, success, type Outcome } from "../result.ts";
import type { FrameHandler } from "../session/frames.ts";
import type { Session } from "../session/handshake.ts";
import type { SessionRegistry } from "../session/registry.ts";
import type { DeviceRecord, DeviceStore } from "../store/devices.ts";
import type { RecordStore } from "../store/records.ts";
import { groupSyncFrame, type SyncAddition } from "./events.ts";
import { isGroupMember, withGroupLock, type GroupRecord, type GroupStore } from "./groups.ts";
import type { KeyPackage, KeyPackagePool } from "./keypackages.ts";

/** The stores that the pending changes of a group are computed from. */
export interface PendingStores {
  devices: DeviceStore;
  pool: KeyPackagePool;
}

/** The stores that a `commit_invalid` frame for a chat reads. */
export interface ChatReportStores {
  /** The store of the chats, which keeps the leaves to replace. */
  chats: ChatStore;
  /** The store of the devices, which tells the account of a leaf. */
  devices: DeviceStore;
  /** The clock of the gateway, which limits the reports of a leaf. */
  clock: Clock;
}

/** The pending changes of a group: the members to add and the leaves to remove. */
export interface PendingChanges {
  additions: SyncAddition[];
  removals: string[];
}

/**
 * The lists of the devices and of the available key packages of the accounts
 * that one run read already, so that a run reads each account one time.
 */
export interface PendingReads {
  devices: Map<string, DeviceRecord[]>;
  packages: Map<string, KeyPackage[]>;
}

/** What the sync of the groups reads. */
export interface GroupSyncParts extends PendingStores {
  groups: GroupStore;
  /** The record store, which lists the identifiers of the groups. */
  records: RecordStore;
  registry: SessionRegistry;
  /**
   * The store of the chats, which tells the accounts that left a chat. A sync
   * without it reads no account that left: a chat is then a group like the
   * groups of the other kinds.
   */
  chats?: ChatStore;
}

/** The runs that send the pending changes of the groups. */
export interface GroupSync {
  /** Sends the pending changes of every group that has some to the open sessions of its members. */
  sendPending(): Promise<void>;
  /** Sends the pending changes of the groups of one open session to that session. */
  sendPendingTo(session: Session): Promise<void>;
  /** Sends the pending changes of the group of an accepted commit, naming the members that the commit added. */
  afterCommit(frame: object, answer: object): Promise<void>;
}

/** The kind of the record of a group in the record store, as `src/groups/groups.ts` writes it. */
const GROUP_RECORD_KIND = "group";

/** The kinds of groups (Table 1 of the specification of groups) and the chat. */
const GROUP_KINDS: ReadonlySet<string> = new Set(["device", "service", "conversation", "chat"]);

/** The kind of the groups that have a record of a chat. */
const CHAT_KIND = "chat";

/** The kind of a device that holds key packages. */
const CLIENT = "client";

/** The member of the session of a service: the word `service:`, a colon and the account of its token. */
const SERVICE_MEMBER = "service:";

/** The seconds in which the gateway records one report of a leaf. */
const REPORT_SECONDS = 3600;

/** The routes whose answers change the devices or the key packages, as `method path`. */
const SYNCED_ROUTES: ReadonlySet<string> = new Set([
  "POST /v1/devices",
  "DELETE /v1/devices/{device_id}",
  "POST /v1/webapp/registration",
  "POST /v1/services/{service}/key-packages",
]);

/** An empty set of reads for one run. */
function newReads(): PendingReads {
  return { devices: new Map(), packages: new Map() };
}

/**
 * Computes the pending changes of a group from the stores.
 *
 * The additions are the client devices of the accounts of the group that have
 * a key package in the state `available` and are not members of the group, in
 * the order of the accounts of the group and then of the key packages of each
 * account. A device with several available key packages is one addition. The
 * removals are the members of the group that are no client device of an
 * account of the group, in the order of the members.
 *
 * A group whose kind is not a kind of Table 1 of the specification and is no
 * chat permits no device and has no addition. The function writes nothing and
 * reads no key package besides the state of a key package.
 *
 * `reads` keeps the lists of the accounts that were read already, so that a
 * caller that computes the changes of several groups reads each account one
 * time. A failure of a store gives the failure of that store.
 */
export async function pendingChanges(
  stores: PendingStores,
  record: GroupRecord,
  reads: PendingReads = newReads(),
): Promise<Outcome<PendingChanges>> {
  // The client devices of the accounts of the group, by device identifier.
  const clients = new Map<string, string>();
  const additions: SyncAddition[] = [];
  const permits = GROUP_KINDS.has(record.kind);

  for (const account of record.accounts) {
    const devices = await devicesOf(stores, reads, account);
    if (!devices.ok) return devices;
    for (const device of devices.value) {
      if (device.kind === CLIENT) clients.set(device.deviceId, account);
    }
    if (!permits) continue;

    const available = await packagesOf(stores, reads, account);
    if (!available.ok) return available;
    for (const item of available.value) {
      // A member is no pending member, and a key package of the pool is an
      // addition only for the client device of the account of the key package.
      if (record.members.includes(item.deviceId) || clients.get(item.deviceId) !== account) continue;
      if (additions.some((addition) => addition.device_id === item.deviceId)) continue;
      additions.push({ account, device_id: item.deviceId });
    }
  }

  const removals = record.members.filter((member) => !member.startsWith(SERVICE_MEMBER) && !clients.has(member));
  return success({ additions, removals });
}

/**
 * Creates the runs that send the pending changes of the groups.
 *
 * The sync keeps no pending change of its own: every run reads the groups,
 * the devices and the key packages, and sends a `group_sync` frame for each
 * group that is not broken and has something to say. No method rejects.
 */
export function createGroupSync(parts: GroupSyncParts): GroupSync {
  /** Sends the frame of a group to the sessions that are members of the group. */
  function send(record: GroupRecord, frame: object, sessions: Session[]): void {
    for (const session of sessions) {
      if (session.state !== "open" || !isGroupMember(record, session)) continue;
      try {
        session.send(frame);
      } catch (error) {
        logEvent("error", "group_sync_failed", { groupId: record.id, session: session.id, reason: reasonOf(error) });
      }
    }
  }

  /** One run: the frame of every group that `choose` wants a frame of, with the pending changes of the group. */
  async function run(choose: (record: GroupRecord) => Promise<Wanted | null>): Promise<void> {
    try {
      const ids = await parts.records.list(GROUP_RECORD_KIND);
      if (!ids.ok) {
        report(null, ids);
        return;
      }
      const reads = newReads();
      for (const id of ids.value) {
        const found = await parts.groups.read(id);
        if (!found.ok) {
          // The record went between the list and the read.
          if (found.kind === "failure" && found.reason === "not_found") continue;
          report(id, found);
          continue;
        }
        const record = found.value;
        if (record.broken) continue;
        const chat = await chatChanges(record);
        if (chat === null) continue;
        const wanted = await choose(record);
        if (wanted === null) continue;

        const pending = await pendingChanges(parts, record, reads);
        if (!pending.ok) {
          report(id, pending);
          continue;
        }
        const again = await replacedAdditions(record, chat.replace, reads);
        if (!again.ok) {
          report(id, again);
          continue;
        }
        // An account that left a chat gets no addition and no frame, and the leaves of the accounts that left are removals (CHT-9).
        const additions = [...wanted.added, ...pending.value.additions, ...again.value].filter((addition) => !chat.left.has(addition.account));
        const gone = await leftLeaves(record, chat.left, reads);
        if (!gone.ok) {
          report(id, gone);
          continue;
        }
        const removals = record.members.filter(
          (member) => pending.value.removals.includes(member) || gone.value.has(member) || chat.replace.includes(member),
        );
        // A frame that says nothing is not sent.
        if (additions.length === 0 && removals.length === 0) continue;
        send(record, groupSyncFrame(record, additions, removals), wanted.sessions.filter((session) => !chat.left.has(session.account)));
      }
    } catch (error) {
      report(null, error);
    }
  }

  /** What the record of a chat adds to the pending changes of its group, or `null` for a group that gets no frame. */
  async function chatChanges(record: GroupRecord): Promise<{ left: Set<string>; replace: string[] } | null> {
    // A group of another kind, and a sync without the store of the chats, has no account that left and no leaf to replace.
    if (record.kind !== CHAT_KIND || parts.chats === undefined) return { left: new Set(), replace: [] };
    const chat = await parts.chats.read(record.id);
    if (!chat.ok) {
      // A group of the kind `chat` without the record of its chat is no chat, and the failure of the store ends the run of the group.
      if (!(chat.kind === "failure" && chat.reason === "not_found")) report(record.id, chat);
      return null;
    }
    return { left: new Set(chat.value.left), replace: chat.value.replace };
  }

  /**
   * The additions of the leaves to replace of a chat: a device that reported a commit as invalid comes again with a new key package.
   *
   * A leaf is named when it is a member of the group, when its device is a client device of an account of the group and when the pool holds an
   * available key package of that device.
   */
  async function replacedAdditions(record: GroupRecord, replace: string[], reads: PendingReads): Promise<Outcome<SyncAddition[]>> {
    const additions: SyncAddition[] = [];
    if (replace.length === 0) return success(additions);
    for (const account of record.accounts) {
      const devices = await devicesOf(parts, reads, account);
      if (!devices.ok) return devices;
      const leaves = devices.value
        .filter((device) => device.kind === CLIENT && record.members.includes(device.deviceId) && replace.includes(device.deviceId))
        .map((device) => device.deviceId);
      if (leaves.length === 0) continue;
      const available = await packagesOf(parts, reads, account);
      if (!available.ok) return available;
      for (const leaf of leaves) {
        if (available.value.some((item) => item.deviceId === leaf)) additions.push({ account, device_id: leaf });
      }
    }
    return success(additions);
  }

  /** The leaves of the members of a group that belong to the accounts that left it. */
  async function leftLeaves(record: GroupRecord, left: Set<string>, reads: PendingReads): Promise<Outcome<Set<string>>> {
    const leaves = new Set<string>();
    for (const account of left) {
      const devices = await devicesOf(parts, reads, account);
      if (!devices.ok) return devices;
      for (const device of devices.value) {
        if (device.kind === CLIENT && record.members.includes(device.deviceId)) leaves.add(device.deviceId);
      }
    }
    return success(leaves);
  }

  return {
    sendPending(): Promise<void> {
      return run(async (record) => ({ sessions: openMembers(parts.registry, record), added: [] }));
    },

    sendPendingTo(session: Session): Promise<void> {
      return run(async (record) => (isGroupMember(record, session) ? { sessions: [session], added: [] } : null));
    },

    afterCommit(frame: object, answer: object): Promise<void> {
      const fields = isRecord(frame) ? frame : {};
      const groupId = typeof fields.group_id === "string" ? fields.group_id : "";
      if (groupId === "" || !isAcceptedCommit(answer)) return Promise.resolve();
      const changed = changedLeaves(fields.proposals);
      if (changed === null || (changed.added.length === 0 && changed.removed.length === 0)) return Promise.resolve();
      return run(async (record) => {
        if (record.id !== groupId) return null;
        return { sessions: openMembers(parts.registry, record), added: await addedMembers(parts, record, fields.proposals, changed.added) };
      });
    },
  };
}

/**
 * Gives the `FrameTable` its handler of the type `commit_invalid`.
 *
 * The handler reads the `group_id` of the frame, takes the turn of that group
 * and marks it as broken, if the member of the session is a member of the
 * group. A commit which is accepted at the same moment cannot write its
 * record over the flag.
 *
 * A frame whose `group_id` is not a text that is not empty gives
 * `failure("bad_request", ...)`, a group that does not exist gives the failure
 * of the store, and a session that is not a member of the group gets
 * `failure("forbidden", "The member of the session is not a member of the
 * group.")` while the group stays as it was. The answer to an accepted report
 * is the `commit_result` frame of the broken group: its identifier, its epoch
 * and the code `conflict`.
 *
 * With `chats`, a report for a chat keeps the chat: the leaf of the session
 * becomes a leaf to replace in the record of the chat, and the answer is the
 * `commit_result` frame of the chat without a code. The answer of a chat that
 * no other leaf can follow is the frame of a broken group. Without `chats` a
 * report for a chat gives `not_found`.
 */
export function commitInvalidHandler(groups: GroupStore, chats?: ChatReportStores): FrameHandler {
  return (session: Session, frame: object): Promise<Outcome<object>> => {
    const fields = isRecord(frame) ? frame : {};
    const groupId = fields.group_id;
    if (typeof groupId !== "string" || groupId === "") {
      return Promise.resolve(failure("bad_request", "The commit_invalid frame has no group identifier."));
    }
    return withGroupLock(groupId, async () => {
      const found = await groups.read(groupId);
      if (!found.ok) return found;
      const record = found.value;
      if (!isGroupMember(record, session)) return failure("forbidden", "The member of the session is not a member of the group.");
      if (record.kind !== CHAT_KIND) {
        if (record.broken) return success(brokenAnswer(record));
        const marked = await groups.save({ ...record, broken: true });
        return marked.ok ? success(brokenAnswer(record)) : marked;
      }
      if (chats === undefined) return failure("not_found", "There is no chat of this identifier.");
      return reportChat(groups, chats, record, session);
    });
  };
}

/** The answer to the report of a member of a group that is broken. */
function brokenAnswer(record: GroupRecord): object {
  return { type: "commit_result", group_id: record.id, epoch: record.epoch, code: "conflict" };
}

/**
 * Records the report of a member of a chat: the leaf of the session becomes a
 * leaf to replace, and the chat stays as it is.
 *
 * The caller holds the turn of the group and gives the record of the group
 * that it read in that turn, so that the record of the chat is the record that
 * the commit before it wrote, and a report that arrives while a commit removes
 * the leaf is recorded after that commit.
 */
async function reportChat(groups: GroupStore, stores: ChatReportStores, record: GroupRecord, session: Session): Promise<Outcome<object>> {
  if (record.broken) return success(brokenAnswer(record));
  const chat = await stores.chats.read(record.id);
  if (!chat.ok) return chat;

  const leaf = session.member;
  const now = stores.clock.now();
  // The entry of a leaf that is to replace stays, and so does a report that is younger than the time of the limit.
  const reported = chat.value.reported.filter((entry) => chat.value.replace.includes(entry.leaf) || now - entry.at < REPORT_SECONDS);
  const known = reported.find((entry) => entry.leaf === leaf);
  // A leaf that is known is no leaf to replace a second time, and a leaf that is not known becomes one. The entry of the leaf names the epoch of the group that it reports.
  const entries =
    known === undefined
      ? [...reported, { leaf, at: now, epoch: record.epoch }]
      : reported.map((entry) => (entry.leaf === leaf ? { ...entry, epoch: record.epoch } : entry));
  const replace = known === undefined ? [...chat.value.replace, leaf] : chat.value.replace;
  const next = { ...chat.value, replace, reported: entries };

  // The leaves that reported the epoch of the group must not be the leaves of one account alone, or the report of the other account of a chat of two accounts would break the chat.
  const reporters = record.members.filter(
    (member) => member !== chat.value.lastCommit && entries.some((entry) => entry.leaf === member && entry.epoch === record.epoch),
  );
  const accounts = reporters.length === record.members.length - 1 ? await accountsOfLeaves(stores.devices, record, reporters) : null;
  if (accounts !== null && !accounts.ok) return accounts;
  if (accounts !== null && accounts.value.size > 1) {
    const saved = await stores.chats.save(next);
    if (!saved.ok) return saved;
    const broken = await groups.save({ ...record, broken: true });
    if (!broken.ok) return broken;
    return success(brokenAnswer(record));
  }

  if (known === undefined || known.epoch !== record.epoch) {
    const saved = await stores.chats.save(next);
    if (!saved.ok) return saved;
  }
  return success({ type: "commit_result", group_id: record.id, epoch: record.epoch });
}

/** The accounts of the leaves of `leaves`, which are members of the group. */
async function accountsOfLeaves(devices: DeviceStore, record: GroupRecord, leaves: string[]): Promise<Outcome<Set<string>>> {
  const accounts = new Set<string>();
  for (const account of record.accounts) {
    const listed = await devices.list(account);
    if (!listed.ok) return listed;
    for (const device of listed.value) {
      if (device.kind === CLIENT && leaves.includes(device.deviceId)) accounts.add(account);
    }
  }
  return success(accounts);
}

/**
 * Gives a router whose handlers of the routes that change the devices or the
 * key packages send the pending changes of the groups afterwards.
 *
 * The routes are `POST /v1/devices`, `DELETE /v1/devices/{device_id}`,
 * `POST /v1/webapp/registration` and `POST /v1/services/{service}/key-packages`.
 * A handler that answers with a status from 200 to 299 changed the stores, and
 * the pending changes of every group are sent to the open sessions of its
 * members before the answer leaves. An answer of another status sends nothing.
 *
 * The sync never rejects and its failures are written to the log, so the
 * answer of the route is the answer of its handler whatever the sync does.
 */
export function syncingRouter(router: Router, sync: GroupSync): Router {
  return {
    add(method: string, path: string, handler: Handler, bodyLimitBytes?: number): void {
      router.add(method, path, SYNCED_ROUTES.has(`${method.toUpperCase()} ${path}`) ? withPendingSync(handler, sync) : handler, bodyLimitBytes);
    },

    handle(request: Request): Promise<Response> {
      return router.handle(request);
    },
  };
}

/**
 * Gives a store of the devices that sends the pending changes of the groups
 * after a device was removed.
 *
 * The store does what the given store does, and after a removal that
 * succeeded it sends the pending changes of every group, so that the members
 * of the groups of the removed device learn that it is gone. The sync never
 * rejects, so the outcome of a removal stays the outcome of the given store.
 */
export function syncingDevices(devices: DeviceStore, sync: GroupSync): DeviceStore {
  return {
    save(record: DeviceRecord): Promise<Outcome<void>> {
      return devices.save(record);
    },

    read(key: string): Promise<Outcome<DeviceRecord>> {
      return devices.read(key);
    },

    async remove(key: string): Promise<Outcome<void>> {
      const removed = await devices.remove(key);
      if (removed.ok) await sync.sendPending();
      return removed;
    },

    list(account: string): Promise<Outcome<DeviceRecord[]>> {
      return devices.list(account);
    },

    byToken(token: string): Promise<Outcome<DeviceRecord[]>> {
      return devices.byToken(token);
    },
  };
}

/** What a run sends for one group: the sessions that get its frame, and the members that a commit added. */
interface Wanted {
  sessions: Session[];
  added: SyncAddition[];
}

/** The leaves that the proposals of a commit add to the group and remove from it. */
interface ChangedLeaves {
  added: string[];
  removed: string[];
}

/** The handler of a route that sends the pending changes after an answer that changed the stores. */
function withPendingSync(handler: Handler, sync: GroupSync): Handler {
  return async (request: Request, params: Record<string, string>): Promise<Response> => {
    const response = await handler(request, params);
    if (response.status >= 200 && response.status < 300) await sync.sendPending();
    return response;
  };
}

/** The open sessions of the members of a group. */
function openMembers(registry: SessionRegistry, record: GroupRecord): Session[] {
  const sessions = new Set<Session>();
  const accounts = record.service === null ? record.accounts : [...record.accounts, record.service];
  for (const account of accounts) {
    for (const session of registry.ofAccount(account)) {
      if (record.members.includes(session.member) && isGroupMember(record, session)) sessions.add(session);
    }
  }
  return [...sessions];
}

/** The devices of an account, read one time per run. */
async function devicesOf(stores: PendingStores, reads: PendingReads, account: string): Promise<Outcome<DeviceRecord[]>> {
  const known = reads.devices.get(account);
  if (known !== undefined) return success(known);
  const listed = await stores.devices.list(account);
  if (listed.ok) reads.devices.set(account, listed.value);
  return listed;
}

/** The key packages in the state `available` of an account, read one time per run. */
async function packagesOf(stores: PendingStores, reads: PendingReads, account: string): Promise<Outcome<KeyPackage[]>> {
  const known = reads.packages.get(account);
  if (known !== undefined) return success(known);
  const listed = await stores.pool.available(account);
  if (listed.ok) reads.packages.set(account, listed.value);
  return listed;
}

/** Tells whether the answer of the table of frames accepts a commit: a `commit_result` frame without a code. */
function isAcceptedCommit(answer: object): boolean {
  return isRecord(answer) && answer.type === "commit_result" && !Object.hasOwn(answer, "code");
}

/**
 * The leaves that the proposals of a commit add to its group and remove from
 * it, or `null` if the proposals are not a list of proposals with a kind and a
 * leaf that are texts.
 *
 * Every remove proposal is applied before every add proposal, as `acceptCommit` applies them: a leaf that a commit removes and adds again
 * is a leaf of the group before and after the commit, and is in neither list.
 */
function changedLeaves(proposals: unknown): ChangedLeaves | null {
  if (!Array.isArray(proposals)) return null;
  const added = new Set<string>();
  const removed = new Set<string>();
  for (const entry of proposals) {
    if (!isRecord(entry) || typeof entry.kind !== "string" || typeof entry.leaf !== "string") return null;
    if (entry.kind === "add") added.add(entry.leaf);
    else if (entry.kind === "remove") removed.add(entry.leaf);
  }
  return { added: [...added].filter((leaf) => !removed.has(leaf)), removed: [...removed].filter((leaf) => !added.has(leaf)) };
}

/**
 * The additions that name the members that a commit added to a group.
 *
 * The account of a client device is the account of its device record among
 * the accounts of the group, and it is the account that its add proposal names
 * when the record of the device cannot be read. The account of the service of
 * a service group is the name of the service, and its `device_id` is its leaf,
 * `service:<service>`. A leaf whose account is not an account of the group is
 * not named.
 */
async function addedMembers(
  stores: PendingStores,
  record: GroupRecord,
  proposals: unknown,
  leaves: string[],
): Promise<SyncAddition[]> {
  const named = new Map<string, string>();
  if (Array.isArray(proposals)) {
    for (const entry of proposals) {
      if (isRecord(entry) && entry.kind === "add" && typeof entry.leaf === "string" && typeof entry.account === "string") {
        named.set(entry.leaf, entry.account);
      }
    }
  }

  const additions: SyncAddition[] = [];
  for (const leaf of leaves) {
    if (leaf.startsWith(SERVICE_MEMBER)) {
      const service = leaf.slice(SERVICE_MEMBER.length);
      if (service !== "" && service === record.service) additions.push({ account: service, device_id: leaf });
      continue;
    }
    let account: string | null = null;
    for (const candidate of record.accounts) {
      const device = await stores.devices.read(`${candidate}/${leaf}`);
      if (device.ok && device.value.deviceId === leaf && device.value.account === candidate) {
        account = candidate;
        break;
      }
    }
    const fallback = named.get(leaf);
    if (account === null && fallback !== undefined && record.accounts.includes(fallback)) account = fallback;
    if (account !== null) additions.push({ account, device_id: leaf });
  }
  return additions;
}

/** Writes the failure of a run to the log of the gateway. The line holds no key package and no text of a frame. */
function report(groupId: string | null, outcome: unknown): void {
  logEvent("error", "group_sync_failed", { groupId, reason: reasonOf(outcome) });
}

/** The reason of an outcome that is not a success, or of a value that was thrown. */
function reasonOf(outcome: unknown): string {
  if (isRecord(outcome) && outcome.kind === "failure" && typeof outcome.reason === "string") return outcome.reason;
  if (isRecord(outcome) && outcome.kind === "unknown" && typeof outcome.cause === "string") return outcome.cause;
  return outcome instanceof Error ? outcome.message : String(outcome);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
