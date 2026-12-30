import { expect, spyOn, test } from "bun:test";
import { logEvent } from "../src/logger.ts";

test("GTW-21: a log line is one JSON object", () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    logEvent("info", "session_opened", {});

    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0]?.[0];
    expect(typeof line).toBe("string");
    expect(String(line).includes("\n")).toBe(false);

    const parsed: unknown = JSON.parse(String(line));
    expect(typeof parsed).toBe("object");
    expect(Object.keys(parsed as object)).toEqual(["time", "level", "event"]);
    expect(parsed).toMatchObject({ level: "info", event: "session_opened" });
    expect(typeof (parsed as { time: unknown }).time).toBe("number");
  } finally {
    log.mockRestore();
  }
});

test("GTW-22 GTW-23: a log line has no secret and no message content", () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    logEvent("info", "device_registered", {
      account: "a1",
      secret: "secret-marker-1",
      token: "token-marker-2",
      subscription: { endpoint: "https://push.test/e1", keys: { p256dh: "key-marker-1", auth: "auth-marker-1" } },
      message: "message-marker-1",
      displayText: "display-marker-1",
    });

    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).not.toContain("token-marker-2");
    expect(line).not.toContain("display-marker-1");
    // The other values of the dropped fields stay out of the line as well.
    expect(line).not.toContain("secret-marker-1");
    expect(line).not.toContain("key-marker-1");
    expect(line).not.toContain("auth-marker-1");
    expect(line).not.toContain("message-marker-1");

    const parsed: unknown = JSON.parse(line);
    expect(parsed).toMatchObject({ level: "info", event: "device_registered", account: "a1" });
  } finally {
    log.mockRestore();
  }
});
