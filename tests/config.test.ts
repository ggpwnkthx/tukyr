import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import type { Failure, Outcome } from "../src/result.ts";
import {
  createTestEnv,
  TEST_OPERATOR_KEY_ID,
  TEST_OPERATOR_PRIVATE_KEY,
  TEST_OPERATOR_PUBLIC_KEY,
} from "./fixtures/env.ts";

function expectFailure(outcome: Outcome<Config>): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  return outcome;
}

describe("loadConfig", () => {
  test("GTW-1 GTW-2 GTW-3: a missing setting stops the start and names it", () => {
    const { env, cleanup } = createTestEnv({ DATA_DIR: undefined });
    try {
      const result = expectFailure(loadConfig(env));
      expect(result.reason).toBe("invalid");
      expect(result.message).toBe("Missing or invalid settings: DATA_DIR.");
    } finally {
      cleanup();
    }
  });

  test("GTW-2 GTW-3: every setting that is missing or not valid is named", () => {
    const { env, cleanup } = createTestEnv({ DATA_DIR: undefined, ORIGIN_ALLOWLIST: "not a url" });
    try {
      const result = expectFailure(loadConfig(env));
      expect(result.reason).toBe("invalid");
      expect(result.message).toBe("Missing or invalid settings: DATA_DIR, ORIGIN_ALLOWLIST.");
    } finally {
      cleanup();
    }
  });

  test("GTW-4 GTW-5: a secret file with mode 0644 stops the start", () => {
    const { env, dir, cleanup } = createTestEnv();
    try {
      const path = join(dir, "wide.key");
      writeFileSync(path, "secret-marker-1\n");
      chmodSync(path, 0o644);
      env.DATA_KEY_FILE = path;

      const result = expectFailure(loadConfig(env));
      expect(result.reason).toBe("mode");
      expect(result.message).toBe("The secret file must have mode 0600.");
    } finally {
      cleanup();
    }
  });

  test("GTW-6: an invalid publish policy stops the start", () => {
    const { env, cleanup } = createTestEnv({ PUBLISH_POLICY: "{" });
    try {
      const result = expectFailure(loadConfig(env));
      expect(result.reason).toBe("invalid");
      expect(result.message).toBe("Missing or invalid settings: PUBLISH_POLICY.");
    } finally {
      cleanup();
    }
  });

  test("GTW-7: the configuration holds no private key of an operator", () => {
    const { env, cleanup } = createTestEnv();
    try {
      const outcome = loadConfig(env);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;

      expect(outcome.value.operatorKeys[TEST_OPERATOR_KEY_ID]).toBe(TEST_OPERATOR_PUBLIC_KEY);
      const json = JSON.stringify(outcome.value);
      expect(json).toContain(TEST_OPERATOR_PUBLIC_KEY);
      expect(json).not.toContain(TEST_OPERATOR_PRIVATE_KEY);
    } finally {
      cleanup();
    }
  });
});
