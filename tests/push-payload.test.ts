import { expect, test } from "bun:test";
import {
  checkDisplayText,
  messageAlertPayload,
  offlineAlertPayload,
  type PushPayload,
} from "../src/push/payload.ts";
import type { Failure, Outcome } from "../src/result.ts";

/** The application message of the test message, base64 of `message-marker-3`. */
const APPLICATION_MESSAGE = "bWVzc2FnZS1tYXJrZXItMw";

/** The JSON object that the gateway sends for a payload. */
function jsonOf(payload: PushPayload): Record<string, unknown> {
  const parsed: unknown = JSON.parse(JSON.stringify(payload));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The payload is not a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function expectFailure<T>(outcome: Outcome<T>): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  return outcome;
}

test("PSH-18: a message alert carries its four fields", () => {
  const payload = messageAlertPayload("m1", "alerts", 1, "display-marker-3");

  expect(payload.text).toBe("display-marker-3");
  expect(payload.messageId).toBe("m1");
  expect(payload.topic).toBe("alerts");
  expect(payload.sequence).toBe(1);

  const json = jsonOf(payload);
  expect(json.text).toBe("display-marker-3");
  expect(json.message_id).toBe("m1");
  expect(json.topic).toBe("alerts");
  expect(json.sequence).toBe(1);
  expect(Object.keys(json).sort()).toEqual(["message_id", "sequence", "text", "topic"]);
});

test("PSH-19: the payload carries no application message", () => {
  const payload = messageAlertPayload("m1", "alerts", 1, "display-marker-3");

  expect(payload.text).not.toContain(APPLICATION_MESSAGE);
  expect(JSON.stringify(payload)).not.toContain(APPLICATION_MESSAGE);
  expect(Object.keys(jsonOf(payload)).sort()).toEqual(["message_id", "sequence", "text", "topic"]);
});

test("PSH-21: a display text above 128 characters is rejected", () => {
  const tooLong = expectFailure(checkDisplayText("a".repeat(129)));
  expect(tooLong.reason).toBe("too_long");
  expect(tooLong.message).toBe("The display text is longer than 128 characters.");

  const accepted = checkDisplayText("a".repeat(128));
  expect(accepted.ok).toBe(true);
  if (!accepted.ok) return;
  expect(accepted.value).toBe("a".repeat(128));
});

test("PSH-22: a message without a display text gets the generic text", () => {
  const payload = messageAlertPayload("m1", "alerts", 1, null);

  expect(payload.text).toBe("You have a new message.");
  expect(jsonOf(payload).text).toBe("You have a new message.");
  expect(payload.messageId).toBe("m1");
  expect(payload.topic).toBe("alerts");
  expect(payload.sequence).toBe(1);

  const absent = checkDisplayText(null);
  expect(absent.ok).toBe(true);
  if (!absent.ok) return;
  expect(absent.value).toBeNull();
});

test("PSH-51: an offline alert names no message", () => {
  const payload = offlineAlertPayload();

  expect(payload.text).toBe("You have a new message.");
  expect(payload.messageId).toBeNull();
  expect(payload.topic).toBeNull();
  expect(payload.sequence).toBeNull();

  const json = jsonOf(payload);
  expect(json.text).toBe("You have a new message.");
  expect(Object.keys(json)).toEqual(["text"]);
  expect(json).not.toHaveProperty("message_id");
  expect(json).not.toHaveProperty("topic");
  expect(json).not.toHaveProperty("sequence");
});
