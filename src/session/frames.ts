/**
 * The frames of a session.
 *
 * Every frame of a session is a JSON text frame with a `type` field, and a
 * binary frame is not valid. `parseFrame` checks a frame and gives its type
 * and its fields. `readFrame` checks a frame that a session sent and closes
 * the session with the code of the failed check:
 *
 * | Check | Code |
 * | --- | --- |
 * | the frame is larger than `maxFrameBytes` | 4413 |
 * | the frame is binary, is not a JSON object with a `type` field, or has an unknown type | 4400 |
 *
 * A frame that is larger than 1 MiB does not reach this module: the runtime
 * closes the session with code 1009 before the gateway reads the frame.
 *
 * The module reads the `type` field of a frame and no other field: it tells
 * nothing about the content of a message, of a commit or of a group event.
 * `fields` holds the own properties of the frame besides `type`, and a
 * property of the prototype of an object is not a field of a frame.
 *
 * ## The table of the frames of a session
 *
 * `createFrameTable` gives the table of the handlers of the frames that an
 * open session sends. `set` gives a type of frame its handler, and a later
 * `set` of the same type replaces the earlier handler. `handle` reads the
 * `type` of a frame and calls the handler of that type with the session and
 * the frame:
 *
 * | Outcome of the handler | Answer of `handle` |
 * | --- | --- |
 * | a success with a frame | the frame of the success |
 * | a failure | a success with the `error` frame `{ type, code, message }`, whose `code` is the reason of the failure |
 * | an unknown | the unknown, which the caller of `handle` answers with a close of the session |
 *
 * A frame whose type has no handler gives
 * `failure("bad_request", "The type of the frame has no handler.")`. The
 * table sends no frame: the caller sends the frame of a success to the
 * session. The table closes no session.
 *
 * The caller binds the handlers of the groups with `set`:
 *
 * | Type | Handler | Answer |
 * | --- | --- | --- |
 * | `create_group` | `createGroup` of `src/groups/groups.ts` (M2-S1-T03) | a `group_created` frame |
 * | `commit` | `commitHandler` of `src/groups/commits.ts` (M2-S1-T05) | a `commit_result` frame for a known group |
 * | `publish` | `publishHandler` of `src/groups/messages.ts` (M2-S1-T05) | a `published` frame |
 *
 * `commitHandler` binds the store of the groups and the pool of the key
 * packages: it answers a commit for a known group with a `commit_result`
 * frame, and it gives a failure for a commit for an unknown group or for a
 * malformed frame, which becomes an `error` frame. `publishHandler` binds the
 * store of the groups and the record store: it checks the application message
 * of the frame, stores it and answers a `published` frame.
 */

import { failure, success, unknown, type Failure, type Outcome, type Unknown } from "../result.ts";
import type { Session } from "./handshake.ts";

/**
 * The limits of a session.
 *
 * This is the shape of `SessionLimits` of `src/session/limits.ts`
 * (M1-S2-T03). That module is not a dependency of this card, so the shape is
 * declared here: a later merge replaces it with an import of that module.
 */
interface SessionLimits {
  maxSessionsPerAccount: number;
  framesPerMinute: number;
  maxFrameBytes: number;
  maxUnsentBytes: number;
}

/** A frame of a session after its parse. */
type Frame = { type: string; fields: Record<string, unknown> };

/** The handler of a type of frame: it reads the session and the frame and gives the frame of the answer. */
export type FrameHandler = (session: Session, frame: object) => Promise<Outcome<object>>;

/** The handlers of the types of frames that a session sends. */
export interface FrameTable {
  set(type: string, handler: FrameHandler): void;
  handle(session: Session, frame: object): Promise<Outcome<object>>;
}

/** The code of a close for a frame that is not valid. */
const CLOSE_NOT_VALID = 4400;
/** The code of a close for a frame that is too large. */
const CLOSE_TOO_LARGE = 4413;
/** The code of a close for a check that cannot tell whether it succeeded. */
const CLOSE_INTERNAL = 1011;

/** The types of the frames of a session, in both directions. */
const FRAME_TYPES: ReadonlySet<string> = new Set([
  "authenticate",
  "authenticated",
  "heartbeat",
  "heartbeat_ack",
  "publish",
  "published",
  "create_group",
  "group_created",
  "commit",
  "commit_result",
  "event",
  "receipt",
  "group_sync",
  "commit_invalid",
  "error",
]);

/**
 * Parses the text of a frame of a session.
 *
 * The text must be at most `maxFrameBytes` bytes long, and it must be a JSON
 * object with a `type` field whose value is a known type of frame. The
 * function gives the type of the frame and its other fields, or the failure
 * of the first check that failed: `too_large` for a frame above the limit,
 * and `protocol` for every other frame that is not valid.
 *
 * The function closes no session and sends no frame: `readFrame` does that
 * for a frame that a session sent.
 */
export function parseFrame(text: string, limits: SessionLimits): Outcome<{ type: string; fields: Record<string, unknown> }> {
  if (Buffer.byteLength(text, "utf8") > limits.maxFrameBytes) {
    return tooLargeFailure();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return notValid("The frame is not a JSON object with a type field.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return notValid("The frame is not a JSON object with a type field.");
  }

  // The entries of an object are its own enumerable properties: a property
  // of its prototype is not a field of the frame.
  const entries = Object.entries(parsed);
  const type = entries.find(([key]) => key === "type")?.[1];
  if (typeof type !== "string" || type === "") {
    return notValid("The frame is not a JSON object with a type field.");
  }
  if (!FRAME_TYPES.has(type)) {
    return notValid("The type of the frame is not known.");
  }

  // `Object.fromEntries` defines each field as an own property of the
  // object: a field with the name `__proto__` changes no prototype.
  const fields: Record<string, unknown> = Object.fromEntries(entries.filter(([key]) => key !== "type"));
  return success({ type, fields });
}

/**
 * Reads a frame that a session sent.
 *
 * The message is the frame as the runtime gives it: the text of a text
 * frame, or the bytes of a binary frame. A frame that fails a check closes
 * the session with the code of the check, and the function gives the failure
 * of the check. A closed session stays closed.
 *
 * This function is not in the `Gives` of the card M1-S2-T04: `parseFrame`
 * takes the text of a frame only, so it can neither close a session nor see
 * that a frame is binary.
 */
export function readFrame(session: Session, message: string | Uint8Array, limits: SessionLimits): Outcome<Frame> {
  const bytes = typeof message === "string" ? Buffer.byteLength(message, "utf8") : message.byteLength;
  if (bytes > limits.maxFrameBytes) {
    return refused(session, tooLargeFailure());
  }
  if (typeof message !== "string") {
    return refused(session, notValid("A binary frame is not valid."));
  }
  const outcome = parseFrame(message, limits);
  if (outcome.kind !== "success") return refused(session, outcome);
  return outcome;
}

/**
 * Creates a table of frames with no handler.
 *
 * The table holds one handler for each type of frame. A handler that gives a
 * failure becomes an `error` frame with the reason of the failure as its
 * code, and a handler that throws becomes an unknown.
 */
export function createFrameTable(): FrameTable {
  const handlers = new Map<string, FrameHandler>();
  return {
    set(type: string, handler: FrameHandler): void {
      handlers.set(type, handler);
    },

    async handle(session: Session, frame: object): Promise<Outcome<object>> {
      const type = frameType(frame);
      const handler = type === null ? undefined : handlers.get(type);
      if (handler === undefined) {
        return failure("bad_request", "The type of the frame has no handler.");
      }
      let outcome: Outcome<object>;
      try {
        outcome = await handler(session, frame);
      } catch {
        return unknown("The handler of the frame did not finish.");
      }
      if (outcome.kind === "failure") {
        return success({ type: "error", code: outcome.reason, message: outcome.message });
      }
      return outcome;
    },
  };
}

/** The own `type` field of a frame, or `null` if the frame has no such field or its value is not a text. */
function frameType(frame: object): string | null {
  if (!Object.hasOwn(frame, "type")) return null;
  const type = (frame as Record<string, unknown>).type;
  return typeof type === "string" && type !== "" ? type : null;
}

/** Closes a session with the code of a failed check and gives the failure of the check. */
function refused(session: Session, outcome: Failure | Unknown): Failure | Unknown {
  if (outcome.kind === "unknown") {
    session.close(CLOSE_INTERNAL);
    return outcome;
  }
  session.close(outcome.reason === "too_large" ? CLOSE_TOO_LARGE : CLOSE_NOT_VALID);
  return outcome;
}

function tooLargeFailure(): Failure {
  return failure("too_large", "The frame is larger than the limit of a frame of a session.");
}

function notValid(message: string): Failure {
  return failure("protocol", message);
}
