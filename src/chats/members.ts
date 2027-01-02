/**
 * The checks of a commit against the members of a chat.
 *
 * A commit is the message that changes the members or the keys of a group,
 * and the gateway checks the members of a chat before it accepts a commit of
 * a chat (CHT-4, CHT-5, CHT-6, CHT-7, CHT-10). `checkChatCommit` reads the
 * record of the chat and the grants of the accounts that the commit adds, and
 * it writes nothing: a commit that fails a check leaves the chat as it was.
 *
 * ## The rules
 *
 * The checks run in this order, and the first one that fails gives the
 * failure:
 *
 * | Check | Failure |
 * | --- | --- |
 * | the committer is not an account of the chat, or it left the chat | `forbidden` |
 * | a member that is no admin adds an account | `forbidden` |
 * | an added account has no grant `granted` or `replied` for the committer | `forbidden` |
 * | the chat has more than 100 accounts after the commit | `forbidden` |
 * | a member removes the leaf of an account that did not leave | `forbidden` |
 * | the chat has no admin after the commit | `conflict` |
 *
 * A grant is the permission that lets a sender send messages to an account:
 * the account that a commit adds must have a grant for the committer, so
 * that nobody can add a person who did not trade an invite link with the
 * admin. An account that is already in the chat needs the grant as well when
 * a commit adds another of its devices.
 *
 * An admin removes each account of the chat. A member removes the leaves of
 * the accounts that left the chat, which are in `left` (CHT-10).
 *
 * The last check keeps an admin in the chat (CHT-12): a commit that removes
 * the last admin of a chat, or the last account of a chat, is refused. An
 * account that left the chat is not an admin any more, whatever `admins`
 * holds.
 *
 * ## The new record
 *
 * The new record holds the accounts, the admins and the accounts that left
 * after the commit: an account that the commit removes leaves the accounts,
 * the admins and `left`, and an account that the commit adds again leaves
 * `left`. The epochs of the record do not change: the handler of the commit
 * adds the epoch of a commit that carries a welcome.
 */

import type { GrantStore } from "../messaging/grants.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";
import type { ChatRecord } from "./chats.ts";

/** The largest number of accounts of a chat (CHT-6). */
const MAX_ACCOUNTS = 100;

/** The states of a grant that permit a sender. */
const PERMITTING_STATES: ReadonlySet<string> = new Set(["granted", "replied"]);

/**
 * Tells whether an account changes the members of a chat: it is an admin of
 * the chat, it is an account of the chat and it did not leave the chat.
 */
export function isChatAdmin(chat: ChatRecord, account: string): boolean {
  return chat.accounts.includes(account) && chat.admins.includes(account) && !chat.left.includes(account);
}

/**
 * Checks a commit against the members of a chat and gives the new record of
 * the chat.
 *
 * `added` and `removed` are the accounts that the proposals of the commit
 * add to the chat and remove from it, and `committer` is the account of the
 * session that sends the commit. The function reads the grants of the added
 * accounts and writes nothing.
 */
export async function checkChatCommit(
  chat: ChatRecord,
  committer: string,
  added: string[],
  removed: string[],
  grants: GrantStore,
): Promise<Outcome<ChatRecord>> {
  // An account that is not in the chat, or that left it, changes nothing.
  const admin = isChatAdmin(chat, committer);
  if (!admin && (!chat.accounts.includes(committer) || chat.left.includes(committer))) return onlyAdmin();

  if (added.length > 0 && !admin) return onlyAdmin();

  for (const account of added) {
    const state = await grants.get(account, committer);
    if (!state.ok) {
      if (state.kind === "failure" && state.reason === "not_found") return noGrant();
      return state;
    }
    if (!PERMITTING_STATES.has(state.value)) return noGrant();
  }

  const accounts = chat.accounts.filter((account) => !removed.includes(account));
  for (const account of added) {
    if (!accounts.includes(account)) accounts.push(account);
  }
  if (accounts.length > MAX_ACCOUNTS) return failure("forbidden", "A chat has at most 100 accounts.");

  if (!admin && removed.some((account) => !chat.left.includes(account))) return onlyAdmin();

  const admins = chat.admins.filter((account) => accounts.includes(account));
  const left = chat.left.filter((account) => accounts.includes(account) && !added.includes(account));
  // A chat without an account has no admin, and a chat without an admin takes no commit that removes one.
  if (admins.every((account) => left.includes(account))) return failure("conflict", "A chat needs an admin.");

  return success({ ...chat, accounts, admins, left });
}

function onlyAdmin(): Failure {
  return failure("forbidden", "Only an admin changes the members of a chat.");
}

function noGrant(): Failure {
  return failure("forbidden", "The account did not accept this sender.");
}
