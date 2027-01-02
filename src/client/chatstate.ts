/**
 * The rules of a chat that the client library checks itself.
 *
 * The gateway checks each change of a chat as well, because it can stop a
 * change before it reaches the members. A gateway under the control of an
 * attacker passes a change that breaks a rule, so each client checks the
 * same change again with the roles that it knows from encrypted content.
 * This module holds the two checks, and nothing else: it reads no storage,
 * it sends no frame, it writes no log and it reads no clock.
 *
 * ## The commit rule
 *
 * `chatCommitRule(state, left)` gives the rule that the group engine calls
 * before it applies a commit. The rule sees the account of the committer,
 * the accounts that the commit adds, the accounts that it removes and the
 * accounts of the leaves that it replaces.
 *
 * | Committer | The rule gives `true` |
 * | --- | --- |
 * | an admin of `state` that is not in `left` | for each change |
 * | any other account | if the commit removes only accounts of `left` or the account of the committer |
 * | any other account | if each account that loses a leaf gets a leaf again, and no account of `left` loses or gets one |
 *
 * `left` holds the accounts that left the chat and whose leaves are still in
 * the group. An account of `left` is no admin, whatever `state` names: its
 * commit is the commit of a member. A member may remove such a leaf, because
 * the account is gone already, and it may remove its own account. It may not
 * add an account and it may not remove an account that stayed. A member may
 * replace leaves,
 * because a device that cannot follow a commit is replaced by a device of its
 * own account: no account joins the chat or goes by that. A commit of a
 * member that adds no account, removes no account and replaces no leaf
 * changes nothing that the rule can see, and no member sends one.
 *
 * The rule is made from the `state` and the `left` of the moment, so a later
 * change of the chat needs a new rule. It reads no key: the group engine
 * checks each leaf that a commit adds against the contact book after the rule
 * allowed the commit, so a leaf is replaced only with the identity key that
 * the contact book pins for its account.
 *
 * ## The chat state
 *
 * `applyChatState(state, sender, next, left)` decides whether a chat state
 * that `sender` sent replaces the state that the client holds.
 *
 * | `state` | The state is accepted |
 * | --- | --- |
 * | `null` | the first state of the chat, which the account that added the person sends |
 * | a state | if `sender` is an admin of that state and is not in `left` |
 *
 * With `state === null` the function has no state to compare, so it cannot
 * tell who added the person: it accepts the first state from the given
 * `sender`, and the caller makes sure that this sender is the account whose
 * commit added the device.
 *
 * A state that is accepted has a name, at least one admin and a post policy of
 * the specification. The function
 * checks the values that come from another person, although the type names
 * them: an `admins` value that is no list of accounts is a state without an
 * admin. It does not check the group identifier.
 *
 * The accounts of `left` are no admins of the state that the function gives,
 * whatever `next` names: a state that still names an account that left does
 * not give it the right of an admin. An account that is added again is an
 * admin only when a later state of an admin names it, and a state whose only
 * admins are accounts of `left` is no state.
 *
 * ## The failures
 *
 * | Reason | Meaning |
 * | --- | --- |
 * | `forbidden` | `state` is not `null` and `sender` is no admin of it or is in `left`. |
 * | `chat_state` | `next` has no admin that is not in `left`, no name or an unknown post policy. |
 *
 * The module imports the result type of the gateway and the type of the
 * commit rule. It imports no module of Bun or of Node.
 */

import { failure, success, type Outcome } from "../result.ts";
import type { CommitRule } from "./mls.ts";

/** The state of a chat as the client library knows it. */
export interface ChatState {
  /** The identifier of the group of the chat. */
  groupId: string;
  /** The name of the chat, which only the members read. */
  name: string;
  /** The accounts that can change the members, the roles, the post policy and the name. */
  admins: string[];
  /** The post policy: `everyone` or `admins`. */
  postPolicy: string;
  /** Whether the person accepted the chat. */
  accepted: boolean;
}

/**
 * The rule of the commits of a chat: an admin that did not leave the chat
 * changes each account, and any other account only removes the leaves of the
 * accounts that left and the leaves of its own account, or replaces leaves
 * with leaves of the same accounts.
 */
export function chatCommitRule(state: ChatState, left: string[]): CommitRule {
  const admins = new Set(state.admins);
  const gone = new Set(left);
  return (change) => {
    if (admins.has(change.committer) && !gone.has(change.committer)) return true;
    // The accounts of the leaves that the commit replaces lose a leaf and get one.
    const replaced = change.replaced.map((item) => item.account);
    const from = [...change.removed, ...replaced];
    const to = [...change.added, ...replaced];
    // A replacement: each account that loses a leaf gets a leaf again, and no account that left loses or gets one.
    if (to.length > 0) return sameAccounts(from, to) && from.every((account) => !gone.has(account));
    // A commit that removes no leaf is a commit without a proposal.
    return change.removed.length > 0 && change.removed.every((account) => account === change.committer || gone.has(account));
  };
}

/** Whether two lists hold the same accounts, each one as often as in the other. */
function sameAccounts(first: string[], second: string[]): boolean {
  if (first.length !== second.length) return false;
  const rest = [...first];
  for (const account of second) {
    const index = rest.indexOf(account);
    if (index === -1) return false;
    rest.splice(index, 1);
  }
  return true;
}

/**
 * Applies a chat state that `sender` sent: the first state of a chat, or a
 * state of an admin of the present state that did not leave the chat. The
 * accounts of `left` are no admins of the state that the function gives. The
 * present state stays as it is when the answer is a failure.
 */
export function applyChatState(state: ChatState | null, sender: string, next: ChatState, left: string[]): Outcome<ChatState> {
  if (state !== null && (!state.admins.includes(sender) || left.includes(sender))) return failure("forbidden", "Only an admin changes the state of a chat.");
  if (!isValidState(next)) return failure("chat_state", "The state of the chat is not valid.");
  const admins = next.admins.filter((admin) => !left.includes(admin));
  if (admins.length === 0) return failure("chat_state", "The state of the chat is not valid.");
  return success({ ...next, admins });
}

/** Whether a state has a name, a known post policy and at least one admin that is an account. */
function isValidState(state: ChatState): boolean {
  if (typeof state.name !== "string" || state.name.length === 0) return false;
  if (state.postPolicy !== "everyone" && state.postPolicy !== "admins") return false;
  if (!Array.isArray(state.admins) || state.admins.length === 0) return false;
  return state.admins.every((admin) => typeof admin === "string" && admin.length > 0);
}
