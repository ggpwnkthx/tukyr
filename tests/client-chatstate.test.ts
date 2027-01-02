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
  const first = applyChatState(null, "a1", chat("Team"));
  expect(first.ok).toBe(true);
  let state = valueOf(first);

  const refused = applyChatState(state, "a2", { ...state, name: "Taken", admins: ["a2"] });
  expect(refused).toEqual({ kind: "failure", ok: false, reason: "forbidden", message: "Only an admin changes the state of a chat." });
  // The caller stores a state only when the answer is a success.
  state = refused.ok ? refused.value : state;
  expect(state.name).toBe("Team");
  expect(state.admins).toEqual(["a1"]);

  // An admin changes the state.
  expect(valueOf(applyChatState(state, "a1", { ...state, name: "Renamed" })).name).toBe("Renamed");

  // A state without an admin, without a name or with an unknown post policy is no state, whoever sends it.
  const invalid: Failure = { kind: "failure", ok: false, reason: "chat_state", message: "The state of the chat is not valid." };
  expect(applyChatState(state, "a1", { ...state, admins: [] })).toEqual(invalid);
  expect(applyChatState(null, "a1", { ...chat("Team"), name: "" })).toEqual(invalid);
  expect(applyChatState(state, "a1", { ...state, postPolicy: "nobody" })).toEqual(invalid);
  expect(failureOf(applyChatState(state, "a2", { ...state, admins: [] })).reason).toBe("forbidden");
});
