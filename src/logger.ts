/**
 * The log of the gateway.
 *
 * `logEvent` writes one line, and the line is one JSON object with the keys
 * `time`, `level` and `event` and the fields of the event.
 *
 * A secret and the content of a message stay out of a log line: the function
 * drops each field whose name is `secret`, `token`, `subscription`, `message`
 * or `displayText`, with its value. The module reads no file.
 */

import { systemClock } from "./clock.ts";

/** The names of the fields that a log line never holds. */
const DROPPED_FIELDS = new Set(["secret", "token", "subscription", "message", "displayText"]);

/**
 * Writes one log line to the standard output.
 *
 * The time is the whole seconds of the clock of the process. A field with the
 * name `time`, `level` or `event` does not replace the key of the line.
 */
export function logEvent(level: string, event: string, fields: Record<string, unknown>): void {
  const entries: [string, unknown][] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (DROPPED_FIELDS.has(name)) continue;
    entries.push([name, serializable(value)]);
  }
  // The three keys of the line come last, so a field of the event cannot
  // replace one of them.
  entries.push(["time", systemClock().now()], ["level", level], ["event", event]);
  console.log(JSON.stringify(Object.fromEntries(entries)));
}

/**
 * The value of a field that `JSON.stringify` can write.
 *
 * A value that it cannot write, for example a `bigint` or an object that holds
 * itself, becomes its text, so that a field never stops a log line.
 */
function serializable(value: unknown): unknown {
  try {
    JSON.stringify(value);
    return value;
  } catch {
    // The value is not a JSON value.
  }
  try {
    return String(value);
  } catch {
    return null;
  }
}
