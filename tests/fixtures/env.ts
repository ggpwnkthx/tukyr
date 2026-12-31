/**
 * A valid environment for the tests.
 *
 * `createTestEnv` makes a temporary directory with the three secret files of
 * mode `0600` and gives every setting of the gateway a valid value.
 * A caller replaces a setting with a value, or removes it with `undefined`.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The key identifier of the test operator. */
export const TEST_OPERATOR_KEY_ID = "test-operator-1";

/** The base64url Ed25519 public key of the test operator. */
export const TEST_OPERATOR_PUBLIC_KEY = "w5HuQSF7KbX4uxUFw3u1Ad5K1EZ0yryji6KglveQU8c";

/** The base64url Ed25519 private key of the test operator, for tests that sign. */
export const TEST_OPERATOR_PRIVATE_KEY = "LItDE8ufUTfa71b0OoOEZw37JQWmhde0WLhnZoJPZHc";

/** The base64url P-256 public key of the test VAPID key pair, 65 bytes. */
export const TEST_VAPID_PUBLIC_KEY =
  "BGCmm4bcVeW3S3AWrJjRxr4yav0qhQUN2KzlPQ_b8W_f19JPMxJo4i-EKfA-RUrNZWIAhvCOF5TVlLF9S5m1gNI";

/** The base64url P-256 private key of the test VAPID key pair, 32 bytes. */
export const TEST_VAPID_PRIVATE_KEY = "EufgTEXi7QWaAI7K_C9f22WGLDOitjRE65xJNhZT6fQ";

/** The base64url data key of the tests, 32 bytes. */
export const TEST_DATA_KEY = "_fR79y7QsaHv4Yw4NE4jOT8hyBdioITMO_MrMhehw3w";

export interface TestEnv {
  /** The environment for `loadConfig`. */
  env: Record<string, string | undefined>;
  /** The temporary directory that holds the secret files. */
  dir: string;
  /** Removes the temporary directory. */
  cleanup(): void;
}

export function createTestEnv(overrides: Record<string, string | undefined> = {}): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-test-"));
  const secretFile = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, `${content}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  };

  const env: Record<string, string | undefined> = {
    DATA_DIR: join(dir, "data"),
    PORT: "8080",
    ORIGIN_ALLOWLIST: "https://app.example",
    OIDC_ISSUER: "https://issuer.test",
    OIDC_AUDIENCE: "tukyr",
    OIDC_SCOPE: "tukyr",
    OIDC_ALGORITHMS: "ES256",
    TOKEN_MAX_LIFETIME_SECONDS: "3600",
    OIDC_CLIENT_ID: "tukyr-gateway",
    OIDC_CLIENT_SECRET_FILE: secretFile("oidc-client-secret", "test-oidc-client-secret"),
    OIDC_AUTHORIZATION_ENDPOINT: "https://issuer.test/authorize",
    OIDC_TOKEN_ENDPOINT: "https://issuer.test/token",
    OIDC_REDIRECT_URI: "https://gateway.test/auth/callback",
    PUBLISH_POLICY: JSON.stringify([{ service: "p1", account: "a1", topics: ["alerts"] }]),
    OPERATOR_KEYS: JSON.stringify({ [TEST_OPERATOR_KEY_ID]: TEST_OPERATOR_PUBLIC_KEY }),
    DATA_KEY_FILE: secretFile("data.key", TEST_DATA_KEY),
    VAPID_SUBJECT: "mailto:ops@tukyr.test",
    VAPID_PUBLIC_KEY: TEST_VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY_FILE: secretFile("vapid.key", TEST_VAPID_PRIVATE_KEY),
    WEBPUSH_ENDPOINT_ALLOWLIST: "push.test, *.push.apple.com",
    ...overrides,
  };

  return {
    env,
    dir,
    cleanup(): void {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
