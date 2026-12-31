/**
 * The payload of a push notification.
 *
 * The gateway sends two kinds of push notification, and this module builds the
 * payload of each kind:
 *
 * - `messageAlertPayload` builds the message alert for a member of the group
 *   of a message. It carries the message identifier, the topic, the sequence
 *   number and the display text of the message.
 * - `offlineAlertPayload` builds the offline alert for a device outside the
 *   group. It carries the generic text and names no message.
 *
 * A payload is a JSON object with the key `text` and the optional keys
 * `message_id`, `topic` and `sequence`. `JSON.stringify` of a `PushPayload`
 * gives that object: a key whose value is `null` is left out, and the
 * identifier is named `message_id`.
 *
 * No payload carries an application message, the content of the message or a
 * key of a group. The functions of this module take no such value, and the
 * module reads no record of the data directory.
 *
 * The greatest number of characters of a display text is `maxCharacters`: the
 * setting `MAX_DISPLAY_TEXT_CHARACTERS` of the configuration, which defaults
 * to 128 (PSH-21).
 */

import { DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS } from "../config.ts";
import { failure, success, type Outcome } from "../result.ts";

/** The text of an alert for a message without a display text. */
const GENERIC_TEXT = "You have a new message.";

/**
 * The payload of one push notification.
 *
 * A field that the alert does not carry is `null`.
 */
export interface PushPayload {
  text: string;
  messageId: string | null;
  topic: string | null;
  sequence: number | null;
}

/** The JSON object of a payload: the keys that the provider and the web app know. */
interface PushPayloadJson {
  text: string;
  message_id?: string;
  topic?: string;
  sequence?: number;
}

/**
 * Checks the display text of a message.
 *
 * A text of at most `maxCharacters` characters is accepted, and `null` is
 * accepted for a message without a display text. A longer text gives
 * `failure("too_long", "The display text is longer than <maxCharacters> characters.")`.
 * A character is one code point, so a character outside the Basic Latin
 * block counts once. `maxCharacters` is 128 when the caller passes none.
 */
export function checkDisplayText(
  text: string | null,
  maxCharacters: number = DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS,
): Outcome<string | null> {
  if (text !== null && countCharacters(text) > maxCharacters) {
    return failure("too_long", `The display text is longer than ${maxCharacters} characters.`);
  }
  return success(text);
}

/**
 * Builds the payload of the message alert of one message.
 *
 * The payload carries the message identifier, the topic, the sequence number
 * and the display text of the message. A message without a display text gets
 * the generic text, and a display text that `checkDisplayText` rejects gets
 * the generic text as well, because this function cannot fail. That check
 * takes `maxCharacters`, which is 128 when the caller passes none.
 */
export function messageAlertPayload(
  messageId: string,
  topic: string,
  sequence: number,
  displayText: string | null,
  maxCharacters: number = DEFAULT_MAX_DISPLAY_TEXT_CHARACTERS,
): PushPayload {
  const checked = checkDisplayText(displayText, maxCharacters);
  const text = checked.ok && checked.value !== null ? checked.value : GENERIC_TEXT;
  return buildPayload(text, messageId, topic, sequence);
}

/**
 * Builds the payload of an offline alert.
 *
 * The payload carries the generic text and no message identifier, no topic
 * and no sequence number.
 */
export function offlineAlertPayload(): PushPayload {
  return buildPayload(GENERIC_TEXT, null, null, null);
}

/** Builds a payload whose JSON object is the wire form of the alert. */
function buildPayload(
  text: string,
  messageId: string | null,
  topic: string | null,
  sequence: number | null,
): PushPayload {
  const payload: PushPayload = { text, messageId, topic, sequence };
  Object.defineProperty(payload, "toJSON", {
    value: (): PushPayloadJson => toJson(payload),
    enumerable: false,
  });
  return payload;
}

/** Gives the JSON object of a payload without the keys whose value is `null`. */
function toJson(payload: PushPayload): PushPayloadJson {
  const json: PushPayloadJson = { text: payload.text };
  if (payload.messageId !== null) json.message_id = payload.messageId;
  if (payload.topic !== null) json.topic = payload.topic;
  if (payload.sequence !== null) json.sequence = payload.sequence;
  return json;
}

/** Counts the characters of a text, one per code point. */
function countCharacters(text: string): number {
  let count = 0;
  for (const _character of text) count += 1;
  return count;
}
