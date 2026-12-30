import { expect, test } from "bun:test";
import type { Failure, Outcome } from "../src/result.ts";
import { parseFrame, readFrame } from "../src/session/frames.ts";
import type { Session } from "../src/session/handshake.ts";

/** The limits of the sessions of the tests: 64 KiB per frame, 1 MiB of unsent data. */
const limits = {
  maxSessionsPerAccount: 10,
  framesPerMinute: 120,
  maxFrameBytes: 65536,
  maxUnsentBytes: 1048576,
};

/** The types of the frames of a session. */
const FRAME_TYPES = [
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
];

/** A session in the state `open` that records the frames it sends and the codes with which it closes. */
interface RecordingSession extends Session {
  sent: object[];
  codes: number[];
}

function openSession(): RecordingSession {
  const sent: object[] = [];
  const codes: number[] = [];
  const session: RecordingSession = {
    id: "s1",
    state: "open",
    account: "a1",
    member: "d1",
    sent,
    codes,
    send(frame: object): void {
      sent.push(frame);
    },
    close(code: number): void {
      codes.push(code);
      session.state = "closed";
    },
  };
  return session;
}

/** A frame of a type whose text is exactly `bytes` bytes long. */
function frameOfBytes(bytes: number, type = "publish"): string {
  const head = `{"type":"${type}","message":"`;
  const tail = `"}`;
  return `${head}${"a".repeat(bytes - head.length - tail.length)}${tail}`;
}

function expectFailure<T>(outcome: Outcome<T>, reason: string): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  expect(outcome.reason).toBe(reason);
  return outcome;
}

function expectFrame(outcome: Outcome<{ type: string; fields: Record<string, unknown> }>): {
  type: string;
  fields: Record<string, unknown>;
} {
  expect(outcome.ok).toBe(true);
  if (outcome.kind !== "success") throw new Error("The result is not a success.");
  return outcome.value;
}

test("SES-34: a frame above 64 KiB closes the session", () => {
  // A frame of 64 KiB is accepted.
  const session = openSession();
  const largest = frameOfBytes(65536);
  expect(Buffer.byteLength(largest, "utf8")).toBe(65536);
  const frame = expectFrame(readFrame(session, largest, limits));
  expect(frame.type).toBe("publish");
  expect(typeof frame.fields.message).toBe("string");
  expect(session.codes).toEqual([]);
  expect(session.state).toBe("open");

  // A frame of one byte more closes the session with code 4413.
  const other = openSession();
  const refused = expectFailure(readFrame(other, frameOfBytes(65537), limits), "too_large");
  expect(refused.message).toBe("The frame is larger than the limit of a frame of a session.");
  expect(other.codes).toEqual([4413]);
  expect(other.state).toBe("closed");
  expect(other.sent).toEqual([]);

  // The limit counts bytes and not characters: this text has fewer than 64 KiB characters and more than 64 KiB bytes.
  const wide = openSession();
  const wideText = `{"type":"publish","message":"${"é".repeat(32768)}"}`;
  expect(wideText.length).toBeLessThan(65536);
  expect(Buffer.byteLength(wideText, "utf8")).toBeGreaterThan(65536);
  expectFailure(readFrame(wide, wideText, limits), "too_large");
  expect(wide.codes).toEqual([4413]);

  // The limit of the frames is the limit of the session.
  const larger = { ...limits, maxFrameBytes: 65537 };
  expectFrame(parseFrame(frameOfBytes(65537), larger));
  expectFailure(parseFrame(frameOfBytes(65538), larger), "too_large");

  // A binary frame above the limit closes the session with the same code.
  const binary = openSession();
  const bytes = new TextEncoder().encode(frameOfBytes(65537));
  expectFailure(readFrame(binary, bytes, limits), "too_large");
  expect(binary.codes).toEqual([4413]);
});

test("SES-35: a frame without a type closes the session", () => {
  const session = openSession();
  const refused = expectFailure(readFrame(session, '{"a":1}', limits), "protocol");
  expect(refused.message).toBe("The frame is not a JSON object with a type field.");
  expect(session.codes).toEqual([4400]);
  expect(session.state).toBe("closed");
  expect(session.sent).toEqual([]);

  // Every text that is not a JSON object with a type field of a string closes the session with code 4400.
  const texts = [
    '{"a":1}',
    "[]",
    '[{"type":"publish"}]',
    '"publish"',
    "42",
    "null",
    "true",
    "not json",
    "",
    '{"type":5}',
    '{"type":null}',
    '{"type":""}',
    '{"type":["publish"]}',
    '{"type":{"name":"publish"}}',
  ];
  for (const text of texts) {
    const other = openSession();
    expectFailure(readFrame(other, text, limits), "protocol");
    expect(other.codes).toEqual([4400]);
    expect(other.state).toBe("closed");
  }

  // A frame with a type and no other field is valid.
  const valid = openSession();
  const frame = expectFrame(readFrame(valid, '{"type":"heartbeat_ack"}', limits));
  expect(frame.type).toBe("heartbeat_ack");
  expect(frame.fields).toEqual({});
  expect(valid.codes).toEqual([]);

  // The fields of a frame are its own properties: a field with the name `__proto__` is a field and changes no prototype.
  const own = openSession();
  const withPrototype = expectFrame(
    readFrame(own, '{"type":"publish","__proto__":{"admin":true},"topic":"alerts"}', limits),
  );
  expect(withPrototype.type).toBe("publish");
  expect(Object.keys(withPrototype.fields)).toEqual(["__proto__", "topic"]);
  expect(Object.getOwnPropertyDescriptor(withPrototype.fields, "__proto__")?.value).toEqual({ admin: true });
  expect(Object.getPrototypeOf(withPrototype.fields)).toBe(Object.prototype);
  expect("admin" in withPrototype.fields).toBe(false);
  expect(own.codes).toEqual([]);
});

test("SES-36: a binary or unknown frame closes the session", () => {
  // A binary frame is not valid, whatever its bytes are.
  const session = openSession();
  const refused = expectFailure(readFrame(session, new TextEncoder().encode('{"type":"publish"}'), limits), "protocol");
  expect(refused.message).toBe("A binary frame is not valid.");
  expect(session.codes).toEqual([4400]);
  expect(session.state).toBe("closed");
  expect(session.sent).toEqual([]);

  const bytes = openSession();
  expectFailure(readFrame(bytes, Buffer.from([0x00, 0x01, 0x02, 0xff]), limits), "protocol");
  expect(bytes.codes).toEqual([4400]);

  // A frame of an unknown type closes the session with code 4400.
  const unknown = openSession();
  const notKnown = expectFailure(readFrame(unknown, '{"type":"unknown_type"}', limits), "protocol");
  expect(notKnown.message).toBe("The type of the frame is not known.");
  expect(unknown.codes).toEqual([4400]);
  expect(unknown.state).toBe("closed");

  for (const type of ["PUBLISH", "publish ", " publish", "publish\n", "auth"]) {
    const other = openSession();
    expectFailure(readFrame(other, JSON.stringify({ type }), limits), "protocol");
    expect(other.codes).toEqual([4400]);
  }

  // Every type of the frames of a session is known, and the fields of a frame pass the parse unchanged.
  for (const type of FRAME_TYPES) {
    const other = openSession();
    const text = JSON.stringify({ type, topic: "alerts", message: { nested: [1, 2, 3] }, count: 0 });
    const frame = expectFrame(readFrame(other, text, limits));
    expect(frame.type).toBe(type);
    expect(frame.fields).toEqual({ topic: "alerts", message: { nested: [1, 2, 3] }, count: 0 });
    expect(other.codes).toEqual([]);
    expect(other.sent).toEqual([]);
  }

  // The parse reads the type of a frame and no other field: a message of another shape is still a valid frame.
  const message = openSession();
  const parsed = expectFrame(parseFrame('{"type":"publish","message":42,"topic":null}', limits));
  expect(parsed).toEqual({ type: "publish", fields: { message: 42, topic: null } });
  expect(message.codes).toEqual([]);
});
