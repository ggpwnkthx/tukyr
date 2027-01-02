/**
 * The rules of a chat that the client library checks itself.
 *
 * The two functions of `chatstate.ts` read no storage and send no frame, so
 * each test gives a state and a change to them and reads the answer. A test
 * of this file starts no gateway for that reason.
 */

import { expect, test } from "bun:test";
import { applyChatState, chatCommitRule, type ChatState } from "../src/client/chatstate.ts";
import type { Failure, Outcome } from "../src/result.ts";

/** A chat of `a1` and `a2` in which `a1` is the only admin. */
function chat(name: string): ChatState {
  return { groupId: "g1", name, admins: ["a1"], postPolicy: "everyone", accepted: true };
}

/** The value of a successful outcome. */
function valueOf<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome is not a success.");
  return outcome.value;
}

/** The failure of an outcome that is no success. */
function failureOf<T>(outcome: Outcome<T>): Failure {
  if (!outcome.ok && outcome.kind === "failure") return outcome;
  throw new Error("The outcome is not a failure.");
}

test("CHT-20: a commit of a member that adds or removes another account is refused", () => {
  const rule = chatCommitRule(chat("Team"), []);
  expect(rule({ committer: "a2", added: ["a4"], removed: [], replaced: [] })).toBe(false);
  expect(rule({ committer: "a1", added: ["a4"], removed: [], replaced: [] })).toBe(true);

  // A member sends no commit that changes nothing: it removes a leaf or it replaces one.
  expect(rule({ committer: "a2", added: [], removed: [], replaced: [] })).toBe(false);
  // An admin removes each account.
  expect(rule({ committer: "a1", added: [], removed: ["a2"], replaced: [] })).toBe(true);

  // A member removes an account that left.
  const left = chatCommitRule(chat("Team"), ["a3"]);
  expect(left({ committer: "a2", added: [], removed: ["a3"], replaced: [] })).toBe(true);

  // Without the account in `left` the same commit is refused.
  expect(rule({ committer: "a2", added: [], removed: ["a3"], replaced: [] })).toBe(false);
  // A member removes its own account, and it removes no account that stayed.
  expect(left({ committer: "a2", added: [], removed: ["a2"], replaced: [] })).toBe(true);
  expect(left({ committer: "a2", added: [], removed: ["a3", "a4"], replaced: [] })).toBe(false);

  // A member replaces leaves with leaves of the same accounts, and it replaces no leaf of an account that left. A leaf that a commit
  // removes and adds again with another account is an addition and a removal.
  expect(rule({ committer: "a2", added: [], removed: [], replaced: [{ leaf: "a3-d1", account: "a3" }] })).toBe(true);
  expect(rule({ committer: "a2", added: ["a3"], removed: ["a3"], replaced: [] })).toBe(true);
  expect(rule({ committer: "a2", added: ["a4"], removed: ["a3"], replaced: [] })).toBe(false);
  expect(left({ committer: "a2", added: [], removed: [], replaced: [{ leaf: "a3-d1", account: "a3" }] })).toBe(false);
});

test("CHT-21: a chat state of a member is refused", () => {
  // `a1` added the person and sends the first state of the chat.
  const first = applyChatState(null, "a1", chat("Team"), []);
  expect(first.ok).toBe(true);
  let state = valueOf(first);

  const refused = applyChatState(state, "a2", { ...state, name: "Taken", admins: ["a2"] }, []);
  expect(refused).toEqual({ kind: "failure", ok: false, reason: "forbidden", message: "Only an admin changes the state of a chat." });
  // The caller stores a state only when the answer is a success.
  state = refused.ok ? refused.value : state;
  expect(state.name).toBe("Team");
  expect(state.admins).toEqual(["a1"]);

  // An admin changes the state.
  expect(valueOf(applyChatState(state, "a1", { ...state, name: "Renamed" }, [])).name).toBe("Renamed");

  // A state without an admin, without a name or with an unknown post policy is no state, whoever sends it.
  const invalid: Failure = { kind: "failure", ok: false, reason: "chat_state", message: "The state of the chat is not valid." };
  expect(applyChatState(state, "a1", { ...state, admins: [] }, [])).toEqual(invalid);
  expect(applyChatState(null, "a1", { ...chat("Team"), name: "" }, [])).toEqual(invalid);
  expect(applyChatState(state, "a1", { ...state, postPolicy: "nobody" }, [])).toEqual(invalid);
  expect(failureOf(applyChatState(state, "a2", { ...state, admins: [] }, [])).reason).toBe("forbidden");
});

test("CHT-39: an admin that left has no right", () => {
  // a2 is the second admin of the chat, and it left the chat.
  const state: ChatState = { groupId: "g1", name: "Team", admins: ["a1", "a2"], postPolicy: "everyone", accepted: true };
  const left = ["a2"];
  const forbidden: Failure = { kind: "failure", ok: false, reason: "forbidden", message: "Only an admin changes the state of a chat." };

  // The commit of the account that left is the commit of a member: it adds no account, it removes no account that stayed, and it may remove its own account.
  const rule = chatCommitRule(state, left);
  expect(rule({ committer: "a2", added: ["a4"], removed: [], replaced: [] })).toBe(false);
  expect(rule({ committer: "a2", added: [], removed: ["a3"], replaced: [] })).toBe(false);
  expect(rule({ committer: "a2", added: [], removed: ["a2"], replaced: [] })).toBe(true);
  expect(rule({ committer: "a1", added: ["a4"], removed: [], replaced: [] })).toBe(true);

  // The chat state of the account that left is refused.
  expect(applyChatState(state, "a2", { ...state, name: "Taken" }, left)).toEqual(forbidden);
  // A later state of an admin that still names the account is kept without it: the account is no admin of the state that the client holds.
  const kept = valueOf(applyChatState(state, "a1", { ...state, name: "Renamed" }, left));
  expect(kept.name).toBe("Renamed");
  expect(kept.admins).toEqual(["a1"]);
  // The account is added again: only a new state of an admin gives it the right of an admin.
  expect(applyChatState(kept, "a2", { ...kept, admins: ["a1", "a2"] }, [])).toEqual(forbidden);
  expect(valueOf(applyChatState(kept, "a1", { ...kept, admins: ["a1", "a2"] }, [])).admins).toEqual(["a1", "a2"]);
  // A state whose only admin is an account that left is kept without an admin: the members of such a chat still read and send.
  const none = valueOf(applyChatState(state, "a1", { ...state, admins: ["a2"] }, left));
  expect(none.admins).toEqual([]);
  // Nobody is an admin of a chat without an admin, and a state that names no admin is no state.
  expect(applyChatState(none, "a1", { ...state, name: "Taken" }, left)).toEqual(forbidden);
  expect(failureOf(applyChatState(state, "a1", { ...state, admins: [] }, left)).reason).toBe("chat_state");
  // The commits of a chat without an admin are the commits of members: a member removes the leaves of the accounts that left, and nothing else.
  const members = chatCommitRule(none, left);
  expect(members({ committer: "a1", added: [], removed: ["a2"], replaced: [] })).toBe(true);
  expect(members({ committer: "a1", added: ["a4"], removed: [], replaced: [] })).toBe(false);
});
