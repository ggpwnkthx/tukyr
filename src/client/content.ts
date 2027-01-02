/**
 * The content of a message: one versioned and padded form.
 *
 * The client library encrypts the content of a message, and the gateway
 * forwards the encrypted bytes without reading them (see `mls.ts`). What the
 * gateway can see is the size of the encrypted message, so the content is
 * padded: `encodeContent` writes the JSON of the content and adds space
 * characters until its UTF-8 size is a multiple of 256 bytes. A space after
 * the JSON object belongs to no member, so the padding changes the size and
 * not the content.
 *
 * ## The form of version 1
 *
 * | Member | Value |
 * | --- | --- |
 * | `version` | `1` |
 * | `kind` | `text`, `timer`, `chat_state` or `chat_leave` |
 * | `id` | a text of 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `_` and `-`: the identifier of the content, which the inbox adds to the identifier of the message |
 * | `timer` | `null`, or a whole number of 5 to 2419200 seconds |
 * | `sentAt` | a whole number: the seconds since the Unix epoch |
 * | `body` | an object |
 *
 * The body of the kind `text` is the object with the one member `text`, a
 * text of at most 16384 bytes of UTF-8. The body of the kind `timer`, of the
 * kind `chat_state` and of the kind `chat_leave` is an object that is nested
 * at most 16 levels deep, the body itself being the first level. This module
 * reads no member of such a body: the module of the timer and the module of
 * the chats read it.
 *
 * The identifier is short and holds no slash, because the inbox builds the
 * name of a stored message from it.
 *
 * `decodeContent` reads a text that another person wrote, so it checks every
 * member and gives a failure for each wrong value instead of throwing or
 * ignoring it:
 *
 * | Wrong value | Failure |
 * | --- | --- |
 * | the text is not the JSON of an object | `content` |
 * | another version, or a member that version 1 does not have | `content_version` for the version, `content` for the member |
 * | another kind | `content_kind` |
 * | a text of more than 16384 bytes | `too_large` |
 * | a timer that is not `null` and not a whole number of 5 to 2419200 | `timer` |
 * | an `id`, a `sentAt` or a `body` of another type | `content` |
 * | an `id` that is empty, is longer than 64 characters or holds another character | `content` |
 * | a body of the kind `timer`, `chat_state` or `chat_leave` that is nested deeper than 16 levels | `content` |
 *
 * The size of the padding is not checked at the decoding: a peer that pads
 * differently sends a content that is as valid as any other, and the gateway
 * does not see the padding of a message that it forwards.
 *
 * ## What a decoded content guarantees
 *
 * Every content that `decodeContent` accepts survives `JSON.stringify`. Its
 * members are texts, whole numbers, `null` and objects that come from JSON,
 * so an encoder fails on none of them, and no object is nested deeper than
 * 17 levels, which is far below the depth at which an encoder runs out of
 * its stack. A later module can store a decoded content or encode it again
 * without a guard of its own.
 *
 * The module uses only the text codec of a browser. It has no state, it
 * writes nothing to a log, and no failure names a text of a message or an
 * identifier.
 */

import { failure, success, type Failure, type Outcome } from "../result.ts";

/** The content of a message, in the form of version 1. */
export interface Content {
  /** The version of the form: `1`. */
  version: 1;
  /** The kind of the content: `text`, `timer`, `chat_state` or `chat_leave`. */
  kind: string;
  /** The identifier of the content, which the sender chooses: 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `_` and `-`. */
  id: string;
  /** The timer of the conversation in seconds, or `null` for no timer. */
  timer: number | null;
  /** The time at which the sender wrote the content: the seconds since the Unix epoch. */
  sentAt: number;
  /** The body of the content, whose members the kind decides. */
  body: object;
}

/** The version of the form that this module writes and reads. */
const VERSION = 1;

/** The kinds of the content of version 1. */
const KINDS: readonly string[] = ["text", "timer", "chat_state", "chat_leave"];

/** The members of the content of version 1. */
const MEMBERS: readonly string[] = ["version", "kind", "id", "timer", "sentAt", "body"];

/** The largest text of a content of the kind `text`, in bytes of UTF-8. */
const MAX_TEXT_BYTES = 16384;

/** The form of the identifier of a content. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The deepest nesting of the body of a content of the kind `timer`, `chat_state` or `chat_leave`, the body being the first level. */
const MAX_BODY_DEPTH = 16;

/** The smallest timer of a content, in seconds. */
const MIN_TIMER = 5;

/** The largest timer of a content, in seconds: four weeks. */
const MAX_TIMER = 2419200;

/** The number of bytes of which the size of an encoded content is a multiple. */
const PAD_BYTES = 256;

/** The message of each failure that this module gives. */
const MESSAGES = {
  content: "The content is not valid.",
  content_version: "The version of the content is not known.",
  content_kind: "The kind of the content is not known.",
  too_large: "The text is larger than 16384 bytes.",
  timer: "The timer is not valid.",
};

/**
 * Encodes the content of a message: the JSON of the content, padded with
 * space characters to a multiple of 256 bytes of UTF-8.
 *
 * The content is checked as `decodeContent` checks it, so that the library
 * sends no content that it would refuse to read.
 */
export function encodeContent(content: Content): Outcome<string> {
  const checked = read(content);
  if (!checked.ok) return checked;
  const value = checked.value;

  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return refused("content");
  }
  const padding = (PAD_BYTES - (utf8Bytes(json) % PAD_BYTES)) % PAD_BYTES;
  return success(json + " ".repeat(padding));
}

/**
 * Decodes the encoded content of a message.
 *
 * The text is the JSON of the content, which the padding may follow. Each
 * member of the content is checked, and no wrong value is ignored. The
 * function does not throw.
 */
export function decodeContent(text: string): Outcome<Content> {
  if (typeof text !== "string") return refused("content");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refused("content");
  }
  return read(value);
}

/**
 * Checks every member of a value and gives the content of version 1 that the
 * value holds, with its members in the order of the form.
 */
function read(value: unknown): Outcome<Content> {
  if (!isRecord(value)) return refused("content");
  if (value.version !== VERSION) return refused("content_version");
  if (Object.keys(value).length !== MEMBERS.length || !MEMBERS.every((name) => Object.hasOwn(value, name))) {
    return refused("content");
  }

  const { kind, id, sentAt, body } = value;
  if (typeof kind !== "string" || !KINDS.includes(kind)) return refused("content_kind");
  if (typeof id !== "string" || !ID.test(id)) return refused("content");
  if (typeof sentAt !== "number" || !Number.isSafeInteger(sentAt)) return refused("content");
  if (!isRecord(body)) return refused("content");

  let text: string | null = null;
  if (kind === "text") {
    if (Object.keys(body).length !== 1 || typeof body.text !== "string") return refused("content");
    text = body.text;
    if (utf8Bytes(text) > MAX_TEXT_BYTES) return refused("too_large");
  } else if (isTooDeep(body)) {
    return refused("content");
  }

  const timer = readTimer(value.timer);
  if (timer === undefined) return refused("timer");

  return success({ version: VERSION, kind, id, timer, sentAt, body: text === null ? body : { text } });
}

/** The timer that a value holds, or `undefined` if the value is no timer. */
function readTimer(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value < MIN_TIMER || value > MAX_TIMER) return undefined;
  return value;
}

/**
 * Whether a body is nested deeper than `MAX_BODY_DEPTH` levels.
 *
 * The check walks the body level by level with a loop and never calls
 * itself, so that a body of any depth cannot overflow the stack of the
 * check. An object that stands at several levels is walked once at each
 * level, so that a body which holds a cycle ends at the first level over the
 * limit.
 */
function isTooDeep(body: object): boolean {
  let level: Set<object> = new Set([body]);
  for (let depth = 1; depth <= MAX_BODY_DEPTH; depth++) {
    const next: Set<object> = new Set();
    for (const value of level) {
      const members: unknown[] = Object.values(value);
      for (const member of members) {
        if (typeof member === "object" && member !== null) next.add(member);
      }
    }
    if (next.size === 0) return false;
    level = next;
  }
  return true;
}

/** The number of bytes of UTF-8 of a text. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Whether a value is an object that is neither `null` nor an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The failure of a reason of `MESSAGES`, which every fault of that reason gives. */
function refused(reason: keyof typeof MESSAGES): Failure {
  return failure(reason, MESSAGES[reason]);
}
