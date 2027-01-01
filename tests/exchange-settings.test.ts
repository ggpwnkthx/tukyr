/**
 * The settings of the token exchange.
 *
 * `TOKEN_EXCHANGE_ISSUERS` and `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE` are
 * optional. The tests of this file check that the configuration reads them,
 * and that a value of `TOKEN_EXCHANGE_ISSUERS` that is not valid stops the
 * start and is named.
 */

import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TOKEN_EXCHANGE_REQUESTS_PER_MINUTE,
  loadConfig,
  type Config,
  type ExchangeIssuer,
} from "../src/config.ts";
import type { Failure, Outcome } from "../src/result.ts";
import { createTestEnv } from "./fixtures/env.ts";

/** The issuer and the audience of the fixture environment. */
const ISSUER = "https://issuer.test";
const AUDIENCE = "tukyr";

/** The failure of an outcome that is no success. */
function expectFailure(outcome: Outcome<Config>): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  return outcome;
}

/** The configuration of an environment, which a test cleans up after its use. */
function load(overrides: Record<string, string | undefined>): Config {
  const { env, cleanup } = createTestEnv(overrides);
  try {
    const outcome = loadConfig(env);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("The environment of the test is not valid.");
    return outcome.value;
  } finally {
    cleanup();
  }
}

/**
 * The failure of an environment, which a test cleans up after its use. The
 * message names the given settings, in the given order, and nothing else.
 */
function expectNames(overrides: Record<string, string | undefined>, names: string[]): void {
  const { env, cleanup } = createTestEnv(overrides);
  try {
    const result = expectFailure(loadConfig(env));
    expect(result.reason).toBe("invalid");
    expect(result.message).toBe(`Missing or invalid settings: ${names.join(", ")}.`);
  } finally {
    cleanup();
  }
}

/** The value of `TOKEN_EXCHANGE_ISSUERS` for the given entries. */
function issuers(...entries: unknown[]): string {
  return JSON.stringify(entries);
}

describe("the settings of the token exchange", () => {
  test("GTW-43: reads the issuers of the setting, in their order", () => {
    const config = load({
      TOKEN_EXCHANGE_ISSUERS: issuers(
        { issuer: "https://issuer.test", audience: "tukyr", token_types: ["JWT"] },
        { issuer: "https://other.test", audience: "other-audience" },
        { issuer: "https://third.test", audience: "third-audience", token_types: ["at+jwt", "JWT"] },
      ),
    });
    const expected: ExchangeIssuer[] = [
      { issuer: "https://issuer.test", audience: "tukyr", tokenTypes: ["JWT"] },
      { issuer: "https://other.test", audience: "other-audience", tokenTypes: ["at+jwt"] },
      { issuer: "https://third.test", audience: "third-audience", tokenTypes: ["at+jwt", "JWT"] },
    ];
    expect(config.tokenExchangeIssuers).toEqual(expected);
  });

  test("GTW-45: a value of TOKEN_EXCHANGE_ISSUERS that is not valid stops the start and is named", () => {
    const entry = { issuer: ISSUER, audience: AUDIENCE };
    const invalid: unknown[] = [
      // A document that is not JSON, and a document that is not a list of issuers.
      "{",
      "null",
      "{}",
      "[]",
      issuers("https://issuer.test"),
      // An entry without a member that it needs, and an entry with a member that is not known.
      issuers({ issuer: ISSUER }),
      issuers({ ...entry, unknown: "x" }),
      // An issuer that is not an address, and an audience that is not a text that is not empty.
      issuers({ ...entry, issuer: "not a url" }),
      issuers({ ...entry, audience: "" }),
      // Types that are not a list of `at+jwt` and `JWT`, and an issuer that is listed twice.
      issuers({ ...entry, token_types: "JWT" }),
      issuers({ ...entry, token_types: ["dpop+id_token"] }),
      issuers(entry, entry),
    ];
    for (const document of invalid) {
      expectNames({ TOKEN_EXCHANGE_ISSUERS: String(document) }, ["TOKEN_EXCHANGE_ISSUERS"]);
    }
  });

  test("GTW-46: the limit of exchange requests is 10 by default and reads its setting", () => {
    expect(load({}).tokenExchangeRequestsPerMinute).toBe(10);
    expect(DEFAULT_TOKEN_EXCHANGE_REQUESTS_PER_MINUTE).toBe(10);
    expect(load({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "7" }).tokenExchangeRequestsPerMinute).toBe(7);
  });
});
