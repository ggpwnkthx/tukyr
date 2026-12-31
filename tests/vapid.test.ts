/**
 * The VAPID settings of the gateway (PSH-48).
 *
 * `loadConfig` refuses a VAPID subject, public key or private key that is not
 * valid, and the failure names the setting, so that the gateway stops at its
 * start. The name of the private key is the name of its setting
 * `VAPID_PRIVATE_KEY_FILE`, whatever the content of the file is.
 */

import { expect, test } from "bun:test";
import { createECDH } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { createTestEnv, TEST_VAPID_PRIVATE_KEY, TEST_VAPID_PUBLIC_KEY, type TestEnv } from "./fixtures/env.ts";

/** The base64url text of a number of bytes. */
function keyOfBytes(bytes: number): string {
  return Buffer.alloc(bytes, 7).toString("base64url");
}

/** The failure of a configuration that the gateway must not start with. */
function failureOf(outcome: Outcome<Config>): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  return outcome;
}

/** An environment whose private key file holds the given key, in a file of mode `0600`. */
function withPrivateKey(environment: TestEnv, key: string): TestEnv {
  const path = join(environment.dir, "case.key");
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  environment.env.VAPID_PRIVATE_KEY_FILE = path;
  return environment;
}

test("PSH-48: an invalid VAPID setting stops the start", () => {
  // The valid settings of the tests start the gateway.
  const valid = createTestEnv();
  try {
    const outcome = loadConfig(valid.env);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.vapidSubject).toBe("mailto:ops@tukyr.test");
    expect(outcome.value.vapidPublicKey).toBe(TEST_VAPID_PUBLIC_KEY);
    expect(outcome.value.vapidPrivateKey).toBe(TEST_VAPID_PRIVATE_KEY);
  } finally {
    valid.cleanup();
  }

  // A public key of 64 bytes stops the start, and the output names `VAPID_PUBLIC_KEY`.
  const shortPublicKey = createTestEnv({ VAPID_PUBLIC_KEY: keyOfBytes(64) });
  try {
    const result = failureOf(loadConfig(shortPublicKey.env));
    expect(result.reason).toBe("invalid");
    expect(result.message).toBe("Missing or invalid settings: VAPID_PUBLIC_KEY.");
  } finally {
    shortPublicKey.cleanup();
  }

  // A private key of 31 bytes stops the start, and the output names `VAPID_PRIVATE_KEY_FILE`.
  const shortPrivateKey = withPrivateKey(createTestEnv(), keyOfBytes(31));
  try {
    const result = failureOf(loadConfig(shortPrivateKey.env));
    expect(result.reason).toBe("invalid");
    expect(result.message).toBe("Missing or invalid settings: VAPID_PRIVATE_KEY_FILE.");
  } finally {
    shortPrivateKey.cleanup();
  }

  // Every setting that is not valid is named, whatever its kind.
  for (const [subject, publicKey, privateKey, named] of [
    ["ops@tukyr.test", TEST_VAPID_PUBLIC_KEY, TEST_VAPID_PRIVATE_KEY, "VAPID_SUBJECT"],
    ["http://tukyr.test", TEST_VAPID_PUBLIC_KEY, TEST_VAPID_PRIVATE_KEY, "VAPID_SUBJECT"],
    ["mailto:", TEST_VAPID_PUBLIC_KEY, TEST_VAPID_PRIVATE_KEY, "VAPID_SUBJECT"],
    ["mailto:ops@tukyr.test", keyOfBytes(33), TEST_VAPID_PRIVATE_KEY, "VAPID_PUBLIC_KEY"],
    ["mailto:ops@tukyr.test", "not base64url!", TEST_VAPID_PRIVATE_KEY, "VAPID_PUBLIC_KEY"],
    ["mailto:ops@tukyr.test", TEST_VAPID_PUBLIC_KEY, keyOfBytes(33), "VAPID_PRIVATE_KEY_FILE"],
    ["mailto:ops@tukyr.test", TEST_VAPID_PUBLIC_KEY, Buffer.alloc(32, 0).toString("base64url"), "VAPID_PRIVATE_KEY_FILE"],
    ["ops@tukyr.test", keyOfBytes(64), keyOfBytes(31), "VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY_FILE"],
  ] as const) {
    const environment = withPrivateKey(
      createTestEnv({ VAPID_SUBJECT: subject, VAPID_PUBLIC_KEY: publicKey }),
      privateKey,
    );
    try {
      const result = failureOf(loadConfig(environment.env));
      expect(result.reason).toBe("invalid");
      expect(result.message).toBe(`Missing or invalid settings: ${named}.`);
    } finally {
      environment.cleanup();
    }
  }

  // A subject that is an `https` address is valid, and a setting that is absent stays empty.
  const other = createTestEnv({ VAPID_SUBJECT: "https://tukyr.test/contact" });
  try {
    expect(loadConfig(other.env).ok).toBe(true);
  } finally {
    other.cleanup();
  }
  const absent = createTestEnv({
    VAPID_SUBJECT: undefined,
    VAPID_PUBLIC_KEY: undefined,
    VAPID_PRIVATE_KEY_FILE: undefined,
  });
  try {
    const outcome = loadConfig(absent.env);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.vapidSubject).toBe("");
    expect(outcome.value.vapidPublicKey).toBe("");
    expect(outcome.value.vapidPrivateKey).toBe("");
  } finally {
    absent.cleanup();
  }
});

test("a private key of another pair stops the start", () => {
  // Another key pair of the P-256 curve, which the test generates.
  const other = createECDH("prime256v1");
  other.generateKeys();
  const otherPublicKey = other.getPublicKey().toString("base64url");
  const otherPrivateKey = other.getPrivateKey().toString("base64url");
  expect(otherPublicKey).not.toBe(TEST_VAPID_PUBLIC_KEY);
  expect(otherPrivateKey).not.toBe(TEST_VAPID_PRIVATE_KEY);

  // The valid public key of the tests with the valid private key of the other pair stops the start, and the output
  // names `VAPID_PRIVATE_KEY_FILE`.
  const mixed = withPrivateKey(createTestEnv(), otherPrivateKey);
  try {
    const result = failureOf(loadConfig(mixed.env));
    expect(result.reason).toBe("invalid");
    expect(result.message).toBe("Missing or invalid settings: VAPID_PRIVATE_KEY_FILE.");
  } finally {
    mixed.cleanup();
  }

  // The other way round, the private key of the tests with the public key of the other pair stops the start as well.
  const reversed = createTestEnv({ VAPID_PUBLIC_KEY: otherPublicKey });
  try {
    const result = failureOf(loadConfig(reversed.env));
    expect(result.reason).toBe("invalid");
    expect(result.message).toBe("Missing or invalid settings: VAPID_PRIVATE_KEY_FILE.");
  } finally {
    reversed.cleanup();
  }

  // A public key whose point is not on the curve is no public key of the private key either.
  const point = Buffer.from(TEST_VAPID_PUBLIC_KEY, "base64url");
  point[40] = (point[40] ?? 0) ^ 1;
  const offCurve = createTestEnv({ VAPID_PUBLIC_KEY: point.toString("base64url") });
  try {
    const result = failureOf(loadConfig(offCurve.env));
    expect(result.reason).toBe("invalid");
    expect(result.message).toBe("Missing or invalid settings: VAPID_PRIVATE_KEY_FILE.");
  } finally {
    offCurve.cleanup();
  }

  // Each key with the key of its own pair starts the gateway.
  const own = withPrivateKey(createTestEnv({ VAPID_PUBLIC_KEY: otherPublicKey }), otherPrivateKey);
  try {
    const outcome = loadConfig(own.env);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.vapidPublicKey).toBe(otherPublicKey);
    expect(outcome.value.vapidPrivateKey).toBe(otherPrivateKey);
  } finally {
    own.cleanup();
  }
});

test("a missing VAPID setting beside the others stops the start", () => {
  // The VAPID settings are valid only together: a setting that is missing beside the others is named.
  const cases: [Record<string, string | undefined>, string][] = [
    [{ VAPID_SUBJECT: undefined }, "VAPID_SUBJECT"],
    [{ VAPID_PUBLIC_KEY: undefined }, "VAPID_PUBLIC_KEY"],
    [{ VAPID_PRIVATE_KEY_FILE: undefined }, "VAPID_PRIVATE_KEY_FILE"],
    [{ VAPID_SUBJECT: undefined, VAPID_PUBLIC_KEY: undefined }, "VAPID_SUBJECT, VAPID_PUBLIC_KEY"],
    [{ VAPID_SUBJECT: undefined, VAPID_PRIVATE_KEY_FILE: undefined }, "VAPID_SUBJECT, VAPID_PRIVATE_KEY_FILE"],
    [{ VAPID_PUBLIC_KEY: undefined, VAPID_PRIVATE_KEY_FILE: undefined }, "VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY_FILE"],
  ];
  for (const [overrides, named] of cases) {
    const environment = createTestEnv(overrides);
    try {
      const result = failureOf(loadConfig(environment.env));
      expect(result.reason).toBe("invalid");
      expect(result.message).toBe(`Missing or invalid settings: ${named}.`);
    } finally {
      environment.cleanup();
    }
  }

  // A setting that is empty is missing as well, and a setting that is invalid beside a missing one is named with it.
  const empty = createTestEnv({ VAPID_PUBLIC_KEY: "", VAPID_SUBJECT: "ops@tukyr.test" });
  try {
    const result = failureOf(loadConfig(empty.env));
    expect(result.reason).toBe("invalid");
    expect(result.message).toBe("Missing or invalid settings: VAPID_PUBLIC_KEY, VAPID_SUBJECT.");
  } finally {
    empty.cleanup();
  }

  // No VAPID setting at all stays allowed: the gateway configures no adapter of Web Push.
  const none = createTestEnv({ VAPID_SUBJECT: undefined, VAPID_PUBLIC_KEY: undefined, VAPID_PRIVATE_KEY_FILE: undefined });
  try {
    expect(loadConfig(none.env).ok).toBe(true);
  } finally {
    none.cleanup();
  }
});
