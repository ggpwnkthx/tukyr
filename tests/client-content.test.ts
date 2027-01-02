/**
 * The content of a message: its versioned form, its padding and its checks.
 *
 * The module has no storage, no clock and no connection, so each test gives
 * a content to `encodeContent` and reads the encoded text with
 * `decodeContent` or with `JSON.parse`. A wrong value is written by hand
 * into the JSON, as another person could write it.
 */

import { expect, test } from "bun:test";
import { decodeContent, encodeContent, type Content } from "../src/client/content.ts";
import type { Failure, Outcome } from "../src/result.ts";

/** The time of the contents of the tests: the seconds since the Unix epoch. */
const SENT_AT = 1_700_000_000;

/** A content of the kind `text` with the given text and timer. */
function textContent(text: string, timer: number | null = null): Content {
  return { version: 1, kind: "text", id: "m1", timer, sentAt: SENT_AT, body: { text } };
}

/** The JSON of a content in which a member is replaced by another value. */
function withMember(content: Content, member: string, value: unknown): string {
  const json: Record<string, unknown> = { ...content };
  if (value === undefined) {
    delete json[member];
  } else {
    json[member] = value;
  }
  return JSON.stringify(json);
}

/** The number of bytes of UTF-8 of a text. */
function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The value of a successful outcome. */
function valueOf<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome is not a success.");
  return outcome.value;
}

/** The failure of an outcome that is no success. */
function failureOf<T>(outcome: Outcome<T>): Failure {
  if (outcome.ok || outcome.kind !== "failure") throw new Error("The outcome is not a failure.");
  return outcome;
}

test("LIB-10: the limit of a text is 16384 bytes", () => {
  const largest = "a".repeat(16384);
  const encoded = valueOf(encodeContent(textContent(largest)));
  expect(valueOf(decodeContent(encoded)).body).toEqual({ text: largest });

  const tooLarge = failureOf(encodeContent(textContent(largest + "a")));
  expect(tooLarge).toEqual({ kind: "failure", ok: false, reason: "too_large", message: "The text is larger than 16384 bytes." });

  // The limit counts the bytes of UTF-8: an accent is two bytes.
  const accents = "é".repeat(8192);
  expect(bytes(accents)).toBe(16384);
  expect(encodeContent(textContent(accents)).ok).toBe(true);
  expect(failureOf(encodeContent(textContent(accents + "é"))).reason).toBe("too_large");

  // A text over the limit is refused at the decoding as well, whoever wrote it.
  expect(failureOf(decodeContent(withMember(textContent("a"), "body", { text: largest + "a" }))).reason).toBe("too_large");
});

test("LIB-11: the size is a multiple of 256 bytes", () => {
  const short = valueOf(encodeContent(textContent("a")));
  const longer = valueOf(encodeContent(textContent("a".repeat(100))));
  expect(bytes(short)).toBe(256);
  expect(bytes(longer)).toBe(256);
  expect(short).not.toBe(longer);

  // The padding is made of space characters that follow the JSON object.
  expect(short.startsWith(JSON.stringify(textContent("a")))).toBe(true);
  expect(short.slice(JSON.stringify(textContent("a")).length)).toBe(" ".repeat(256 - bytes(JSON.stringify(textContent("a")))));
  expect(JSON.parse(short)).toEqual(textContent("a"));

  for (const length of [0, 1, 255, 256, 257, 16384]) {
    const encoded = valueOf(encodeContent(textContent("a".repeat(length))));
    expect(bytes(encoded) % 256).toBe(0);
    expect(valueOf(decodeContent(encoded)).body).toEqual({ text: "a".repeat(length) });
  }
});

test("LIB-28: the limits of a timer", () => {
  for (const seconds of [5, 2419200]) {
    const content = textContent("a", seconds);
    expect(valueOf(decodeContent(valueOf(encodeContent(content)))).timer).toBe(seconds);
  }
  expect(valueOf(decodeContent(valueOf(encodeContent(textContent("a", null))))).timer).toBeNull();

  for (const seconds of [4, 2419201]) {
    const refused: Failure = { kind: "failure", ok: false, reason: "timer", message: "The timer is not valid." };
    expect(failureOf(encodeContent(textContent("a", seconds)))).toEqual(refused);
    expect(failureOf(decodeContent(withMember(textContent("a"), "timer", seconds)))).toEqual(refused);
  }

  // A timer is a whole number or nothing.
  for (const timer of [60.5, "60", true, 0, -60]) {
    expect(failureOf(decodeContent(withMember(textContent("a"), "timer", timer))).reason).toBe("timer");
  }
  // A number that JSON cannot hold is read as an endless number.
  const endless = JSON.stringify(textContent("a")).replace('"timer":null', '"timer":1e999');
  expect(failureOf(decodeContent(endless)).reason).toBe("timer");
});

test("LIB-29: the timer is in the content", () => {
  const decoded = valueOf(decodeContent(valueOf(encodeContent(textContent("hello", 60)))));
  expect(decoded.timer).toBe(60);
  expect(decoded).toEqual(textContent("hello", 60));

  // The kinds `timer` and `chat_state` carry an object that this module does not read.
  const chatState: Content = {
    version: 1,
    kind: "chat_state",
    id: "m2",
    timer: null,
    sentAt: SENT_AT,
    body: { groupId: "g1", name: "A chat", admins: ["a1"], postPolicy: "members", accepted: true },
  };
  expect(valueOf(decodeContent(valueOf(encodeContent(chatState))))).toEqual(chatState);
  const timer: Content = { version: 1, kind: "timer", id: "m3", timer: 60, sentAt: SENT_AT, body: {} };
  expect(valueOf(decodeContent(valueOf(encodeContent(timer))))).toEqual(timer);

  const content = textContent("a");
  const wrongKind: Failure = {
    kind: "failure",
    ok: false,
    reason: "content_kind",
    message: "The kind of the content is not known.",
  };
  expect(failureOf(decodeContent(withMember(content, "kind", "image")))).toEqual(wrongKind);
  expect(failureOf(encodeContent({ ...content, kind: "image" }))).toEqual(wrongKind);

  // Every wrong member is a failure, and no text makes the decoding throw.
  const notValid: Failure = { kind: "failure", ok: false, reason: "content", message: "The content is not valid." };
  const notKnown: Failure = { kind: "failure", ok: false, reason: "content_version", message: "The version of the content is not known." };
  const tooLarge: Failure = { kind: "failure", ok: false, reason: "too_large", message: "The text is larger than 16384 bytes." };
  const wrong: [string, Failure][] = [
    ["", notValid],
    ["{", notValid],
    ["null", notValid],
    ["[]", notValid],
    ['"text"', notValid],
    ["42", notValid],
    [withMember(content, "version", undefined), notKnown],
    [withMember(content, "version", 2), notKnown],
    [withMember(content, "version", "1"), notKnown],
    [withMember(content, "kind", undefined), notValid],
    [withMember(content, "kind", 7), wrongKind],
    [withMember(content, "id", undefined), notValid],
    [withMember(content, "id", 7), notValid],
    [withMember(content, "id", null), notValid],
    [withMember(content, "timer", undefined), notValid],
    [withMember(content, "sentAt", undefined), notValid],
    [withMember(content, "sentAt", "1700000000"), notValid],
    [withMember(content, "sentAt", 1.5), notValid],
    [withMember(content, "sentAt", 1e999), notValid],
    [withMember(content, "body", undefined), notValid],
    [withMember(content, "body", null), notValid],
    [withMember(content, "body", "a"), notValid],
    [withMember(content, "body", ["a"]), notValid],
    [withMember(content, "body", {}), notValid],
    [withMember(content, "body", { text: 7 }), notValid],
    [withMember(content, "body", { text: null }), notValid],
    [withMember(content, "body", { text: "a", extra: 1 }), notValid],
    [withMember(content, "body", { text: ["a"] }), notValid],
    [JSON.stringify({ ...content, extra: 1 }), notValid],
    [JSON.stringify({ ...content, extra: { text: "a" } }), notValid],
    [withMember(content, "body", { text: "a".repeat(16385) }), tooLarge],
    ["{}", notKnown],
  ];
  for (const [text, expected] of wrong) {
    expect(failureOf(decodeContent(text))).toEqual(expected);
  }
  for (const other of [undefined, null, 7, {}, []]) {
    expect(failureOf(decodeContent(other as unknown as string))).toEqual(notValid);
  }

  // The decoded content holds the six members of the form, in its order, and no padding.
  const padded = valueOf(encodeContent(content));
  expect(Object.keys(valueOf(decodeContent(padded)))).toEqual(["version", "kind", "id", "timer", "sentAt", "body"]);
});

test("LIB-16: an id or a body that a hostile contact writes is refused", () => {
  const notValid: Failure = { kind: "failure", ok: false, reason: "content", message: "The content is not valid." };

  // The inbox builds the name of a stored message from the id: the id is short and holds no slash.
  for (const id of ["", "a/b", "../x", "a".repeat(65), "a b", "a\n", "a.b", "a#b", "é", "a%2Fb"]) {
    expect(failureOf(decodeContent(withMember(textContent("a"), "id", id)))).toEqual(notValid);
    expect(failureOf(encodeContent({ ...textContent("a"), id }))).toEqual(notValid);
  }
  for (const id of ["a", "A", "0", "_", "-", "Az_09-", "a".repeat(64)]) {
    expect(valueOf(decodeContent(valueOf(encodeContent({ ...textContent("a"), id })))).id).toBe(id);
  }

  // The body of a hostile contact is not deeper than 16 levels, the body itself being the first level.
  const deepText = (kind: string, levels: number): string =>
    `{"version":1,"kind":"${kind}","id":"m","timer":null,"sentAt":1,"body":` + '{"a":'.repeat(levels) + "1" + "}".repeat(levels) + "}";
  const deepBody = (levels: number): Record<string, unknown> => {
    let body: Record<string, unknown> = {};
    for (let level = 1; level < levels; level++) body = { a: body };
    return body;
  };
  const arrayText = (levels: number): string =>
    '{"version":1,"kind":"chat_state","id":"m","timer":null,"sentAt":1,"body":{"a":' + "[".repeat(levels) + "1" + "]".repeat(levels) + "}}";

  for (const kind of ["timer", "chat_state"]) {
    // A content that is accepted survives JSON.stringify, here and in a later module that stores it.
    const decoded = valueOf(decodeContent(deepText(kind, 16)));
    expect(() => JSON.stringify(decoded)).not.toThrow();
    expect(encodeContent(decoded).ok).toBe(true);
    expect(failureOf(decodeContent(deepText(kind, 17)))).toEqual(notValid);

    // A body of 100000 levels is refused at the decoding and at the encoding, without a throw.
    expect(failureOf(decodeContent(deepText(kind, 100000)))).toEqual(notValid);
    const content: Content = { version: 1, kind, id: "m", timer: null, sentAt: SENT_AT, body: deepBody(100000) };
    expect(failureOf(encodeContent(content))).toEqual(notValid);
    expect(failureOf(encodeContent({ ...content, body: deepBody(17) }))).toEqual(notValid);
  }

  // An array is a level as well, and a body that holds a cycle is refused at the encoding.
  expect(decodeContent(arrayText(15)).ok).toBe(true);
  expect(failureOf(decodeContent(arrayText(16)))).toEqual(notValid);
  expect(failureOf(decodeContent(arrayText(100000)))).toEqual(notValid);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const cyclic: Content = { version: 1, kind: "timer", id: "m", timer: null, sentAt: SENT_AT, body: cycle };
  expect(failureOf(encodeContent(cyclic))).toEqual(notValid);
});
