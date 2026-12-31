/**
 * The settings of the token exchange and of the sign-in of the web app.
 *
 * `TOKEN_EXCHANGE_ISSUERS`, `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE`,
 * `OIDC_SIGNIN_SCOPES` and `OIDC_SIGNIN_CODE_HASH_CLAIM` are optional. The
 * tests of this file check three things:
 *
 * - without the four settings the configuration holds the defaults of the
 *   four new properties, and every other property is the one of today;
 * - a value that is not valid stops the start and is named, once, with the
 *   message of `loadConfig` and no value of a setting;
 * - the settings that are valid only together name the setting that is
 *   missing or not valid.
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

/** The issuer, the audience and the scope of the fixture environment. */
const ISSUER = "https://issuer.test";
const AUDIENCE = "tukyr";
const SCOPE = "tukyr";

/** The four settings of this file, with a value that is valid together with the fixture environment. */
const VALID: Record<string, string> = {
  TOKEN_EXCHANGE_ISSUERS: JSON.stringify([{ issuer: ISSUER, audience: AUDIENCE, token_types: ["JWT"] }]),
  TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "7",
  OIDC_SIGNIN_SCOPES: `${SCOPE} openid bound_key`,
  OIDC_SIGNIN_CODE_HASH_CLAIM: "c_s256",
};

/** The properties of the four settings. */
const NEW_PROPERTIES = [
  "tokenExchangeIssuers",
  "tokenExchangeRequestsPerMinute",
  "oidcSigninScopes",
  "oidcSigninCodeHashClaim",
] as const;

/** The configuration without the four properties of this file. */
type Rest = Omit<Config, (typeof NEW_PROPERTIES)[number]>;

/** The failure of an outcome that is no success. */
function expectFailure(outcome: Outcome<Config>): Failure {
  expect(outcome.ok).toBe(false);
  if (outcome.kind !== "failure") throw new Error("The result is not a failure.");
  return outcome;
}

/** The configuration of an environment whose settings are replaced. */
function loadFrom(env: Record<string, string | undefined>, overrides: Record<string, string | undefined>): Config {
  const outcome = loadConfig({ ...env, ...overrides });
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error("The environment of the test is not valid.");
  return outcome.value;
}

/** The configuration of an environment, which a test cleans up after its use. */
function load(overrides: Record<string, string | undefined>): Config {
  const { env, cleanup } = createTestEnv(overrides);
  try {
    return loadFrom(env, {});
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

/**
 * The properties of a configuration without the four properties of this file,
 * as the JSON of the configuration. The JSON leaves out the two functions of
 * the publish policy, which a comparison of two policies cannot tell apart.
 */
function rest(config: Config): Rest {
  const copy: Record<string, unknown> = { ...config };
  for (const property of NEW_PROPERTIES) delete copy[property];
  return JSON.parse(JSON.stringify(copy)) as Rest;
}

/** The value of `TOKEN_EXCHANGE_ISSUERS` for the given entries. */
function issuers(...entries: unknown[]): string {
  return JSON.stringify(entries);
}

describe("the four settings are optional", () => {
  test("without the four settings the configuration holds their defaults", () => {
    const config = load({
      TOKEN_EXCHANGE_ISSUERS: undefined,
      TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: undefined,
      OIDC_SIGNIN_SCOPES: undefined,
      OIDC_SIGNIN_CODE_HASH_CLAIM: undefined,
    });
    expect(config.tokenExchangeIssuers).toEqual([]);
    expect(config.tokenExchangeRequestsPerMinute).toBe(10);
    expect(DEFAULT_TOKEN_EXCHANGE_REQUESTS_PER_MINUTE).toBe(10);
    expect(config.oidcSigninScopes).toEqual([]);
    expect(config.oidcSigninCodeHashClaim).toBe("");
  });

  test("a setting that is empty is absent", () => {
    const config = load({
      TOKEN_EXCHANGE_ISSUERS: "  ",
      TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "",
      OIDC_SIGNIN_SCOPES: " \t ",
      OIDC_SIGNIN_CODE_HASH_CLAIM: " ",
    });
    expect(config.tokenExchangeIssuers).toEqual([]);
    expect(config.tokenExchangeRequestsPerMinute).toBe(10);
    expect(config.oidcSigninScopes).toEqual([]);
    expect(config.oidcSigninCodeHashClaim).toBe("");
  });

  test("without the four settings the configuration of the other settings is the one of today", () => {
    const { env, cleanup } = createTestEnv();
    try {
      const today = rest(loadFrom(env, {}));
      // The scopes of the sign-in and the claim of the code are valid only
      // with the exchange, so the settings come in the combinations that are
      // valid.
      const combinations = [
        { TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS },
        { TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: VALID.TOKEN_EXCHANGE_REQUESTS_PER_MINUTE },
        { TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS, OIDC_SIGNIN_SCOPES: VALID.OIDC_SIGNIN_SCOPES },
        VALID,
      ];
      for (const combination of combinations) {
        expect(rest(loadFrom(env, combination))).toEqual(today);
      }
    } finally {
      cleanup();
    }
  });

  test("the settings of the issuer of the gateway stay optional without the exchange", () => {
    const config = load({ OIDC_ISSUER: undefined, OIDC_AUDIENCE: undefined, OIDC_SCOPE: undefined });
    expect(config.oidcIssuer).toBe("");
    expect(config.oidcAudience).toBe("");
    expect(config.oidcScope).toBe("");
    expect(config.tokenExchangeIssuers).toEqual([]);
  });
});

describe("TOKEN_EXCHANGE_ISSUERS", () => {
  test("reads the issuers of the setting, in their order", () => {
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

  test("an issuer without token_types takes at+jwt", () => {
    const config = load({ TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: ISSUER, audience: AUDIENCE }) });
    expect(config.tokenExchangeIssuers[0]?.tokenTypes).toEqual(["at+jwt"]);
  });

  test("an issuer is kept exactly as it is written", () => {
    const written = [
      "https://issuer.test",
      "https://issuer.test/",
      "https://issuer.test:8443/application/o/token/",
      "http://issuer.test",
      "https://issuer.test/with?query#fragment",
    ];
    for (const issuer of written) {
      const config = load({ TOKEN_EXCHANGE_ISSUERS: issuers({ issuer, audience: AUDIENCE }) });
      expect(config.tokenExchangeIssuers).toEqual([{ issuer, audience: AUDIENCE, tokenTypes: ["at+jwt"] }]);
    }
  });

  test("a document that is not a list of issuers stops the start and is named", () => {
    const documents: unknown[] = [
      "{",
      "null",
      "true",
      "12",
      '"https://issuer.test"',
      "{}",
      "[]",
      issuers(),
      issuers("https://issuer.test"),
      issuers(null),
      issuers(12),
      issuers([]),
      issuers(["https://issuer.test"]),
    ];
    for (const document of documents) {
      expectNames({ TOKEN_EXCHANGE_ISSUERS: String(document) }, ["TOKEN_EXCHANGE_ISSUERS"]);
    }
  });

  test("an entry with a member that is not known stops the start and is named", () => {
    const entries: unknown[] = [
      { issuer: ISSUER, audience: AUDIENCE, unknown: "x" },
      { issuer: ISSUER, audience: AUDIENCE, tokenTypes: ["JWT"] },
      { issuer: ISSUER, audience: AUDIENCE, token_types: ["JWT"], issuer_url: ISSUER },
      { issuer: ISSUER, audience: AUDIENCE, "token-types": ["JWT"] },
      { issuer: ISSUER },
      { audience: AUDIENCE },
      {},
    ];
    for (const members of entries) {
      expectNames({ TOKEN_EXCHANGE_ISSUERS: issuers(members) }, ["TOKEN_EXCHANGE_ISSUERS"]);
    }
  });

  test("an issuer that is not an address like OIDC_ISSUER stops the start and is named", () => {
    const invalid = [
      "",
      "issuer.test",
      "/token",
      "not a url",
      "ftp://issuer.test",
      "javascript:alert(1)",
      "https://user:secret@issuer.test",
      "https://issuer.test:notaport",
      12,
      null,
      ["https://issuer.test"],
      { href: "https://issuer.test" },
    ];
    for (const issuer of invalid) {
      expectNames({ TOKEN_EXCHANGE_ISSUERS: issuers({ issuer, audience: AUDIENCE }) }, ["TOKEN_EXCHANGE_ISSUERS"]);
    }
  });

  test("an audience that is not a text that is not empty stops the start and is named", () => {
    const invalid = ["", 12, null, ["tukyr"], { value: "tukyr" }, true];
    for (const audience of invalid) {
      expectNames({ TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: ISSUER, audience }) }, ["TOKEN_EXCHANGE_ISSUERS"]);
    }
  });

  test("token_types that is not a list of at+jwt and JWT stops the start and is named", () => {
    const invalid: unknown[] = [
      "JWT",
      "at+jwt",
      12,
      null,
      {},
      [],
      [""],
      ["jwt"],
      ["AT+JWT"],
      ["at+jwt "],
      ["dpop+id_token"],
      ["logout+jwt"],
      ["dpop+jwt"],
      ["id_token+jwt"],
      ["JWT", "dpop+id_token"],
      ["at+jwt", 12],
      ["at+jwt", null],
      [["JWT"]],
    ];
    for (const tokenTypes of invalid) {
      expectNames({ TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: ISSUER, audience: AUDIENCE, token_types: tokenTypes }) }, [
        "TOKEN_EXCHANGE_ISSUERS",
      ]);
    }
  });

  test("the same issuer twice stops the start and is named", () => {
    const same = { issuer: ISSUER, audience: AUDIENCE };
    expectNames({ TOKEN_EXCHANGE_ISSUERS: issuers(same, same) }, ["TOKEN_EXCHANGE_ISSUERS"]);
    expectNames(
      {
        TOKEN_EXCHANGE_ISSUERS: issuers(
          { issuer: "https://a.test", audience: "a" },
          { issuer: "https://b.test", audience: "b" },
          { issuer: "https://a.test", audience: "other" },
        ),
      },
      ["TOKEN_EXCHANGE_ISSUERS"],
    );
  });

  test("an issuer that is written twice with a difference in its form is not the same issuer", () => {
    const config = load({
      TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: "https://issuer.test", audience: AUDIENCE }, { issuer: "https://issuer.test/", audience: AUDIENCE }),
    });
    expect(config.tokenExchangeIssuers.map((issuer) => issuer.issuer)).toEqual(["https://issuer.test", "https://issuer.test/"]);
  });

  test("the exchange needs the issuer, the audience and the scope of the gateway", () => {
    expectNames({ TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS, OIDC_ISSUER: undefined }, ["OIDC_ISSUER"]);
    expectNames({ TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS, OIDC_AUDIENCE: undefined }, ["OIDC_AUDIENCE"]);
    expectNames({ TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS, OIDC_SCOPE: undefined }, ["OIDC_SCOPE"]);
    expectNames(
      {
        TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS,
        OIDC_ISSUER: undefined,
        OIDC_AUDIENCE: undefined,
        OIDC_SCOPE: undefined,
      },
      ["OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_SCOPE"],
    );
  });

  test("the exchange needs the three settings of the gateway even when its own value is not valid", () => {
    expectNames({ TOKEN_EXCHANGE_ISSUERS: "[]", OIDC_AUDIENCE: undefined }, ["TOKEN_EXCHANGE_ISSUERS", "OIDC_AUDIENCE"]);
  });

  test("an issuer of the gateway that is not valid is named once", () => {
    expectNames({ TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS, OIDC_ISSUER: "not a url" }, ["OIDC_ISSUER"]);
  });

  test("the failure names no value of a setting", () => {
    const { env, cleanup } = createTestEnv({
      TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: ISSUER, audience: "audience-marker", token_types: ["dpop+jwt"] }),
    });
    try {
      const result = expectFailure(loadConfig(env));
      expect(result.message).toBe("Missing or invalid settings: TOKEN_EXCHANGE_ISSUERS.");
      expect(result.message).not.toContain("marker");
    } finally {
      cleanup();
    }
  });
});

describe("TOKEN_EXCHANGE_REQUESTS_PER_MINUTE", () => {
  test("reads the value of its setting", () => {
    expect(load({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "1" }).tokenExchangeRequestsPerMinute).toBe(1);
    expect(load({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "7" }).tokenExchangeRequestsPerMinute).toBe(7);
    expect(load({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: " 250 " }).tokenExchangeRequestsPerMinute).toBe(250);
  });

  test("a value that is not a whole number of at least 1 stops the start and is named", () => {
    const invalid = ["0", "-1", "1.5", "x", "1e3", "1 2", "99999999999999999999", "9007199254740992", "+1", "0x10"];
    for (const value of invalid) {
      expectNames({ TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: value }, ["TOKEN_EXCHANGE_REQUESTS_PER_MINUTE"]);
    }
  });
});

describe("OIDC_SIGNIN_SCOPES", () => {
  test("reads the scopes of the setting, in their order", () => {
    expect(load({ OIDC_SIGNIN_SCOPES: SCOPE }).oidcSigninScopes).toEqual([SCOPE]);
    expect(load({ ...VALID, OIDC_SIGNIN_SCOPES: `${SCOPE} openid bound_key` }).oidcSigninScopes).toEqual([SCOPE, "openid", "bound_key"]);
    expect(load({ ...VALID, OIDC_SIGNIN_SCOPES: `  ${SCOPE}\topenid\n bound_key  ` }).oidcSigninScopes).toEqual([SCOPE, "openid", "bound_key"]);
    expect(load({ OIDC_SIGNIN_SCOPES: `${SCOPE} openid profile email` }).oidcSigninScopes).toEqual([SCOPE, "openid", "profile", "email"]);
  });

  test("a scope may hold every character of a scope token of RFC 6749", () => {
    const token = "!#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^_`abcdefghijklmnopqrstuvwxyz{|}~";
    expect(load({ OIDC_SIGNIN_SCOPES: `${SCOPE} ${token}` }).oidcSigninScopes).toEqual([SCOPE, token]);
  });

  test("a scope with a character that RFC 6749 does not allow stops the start and is named", () => {
    const invalid = [
      `${SCOPE} open"id`,
      `${SCOPE} open\\id`,
      `${SCOPE} café`,
      `${SCOPE} open\u0000id`,
      `${SCOPE} open\u007fid`,
      `${SCOPE} open\u200bid`,
      `${SCOPE} open\u001fid`,
    ];
    for (const value of invalid) {
      expectNames({ OIDC_SIGNIN_SCOPES: value }, ["OIDC_SIGNIN_SCOPES"]);
    }
  });

  test("a scope that is in the list twice stops the start and is named", () => {
    for (const value of [`${SCOPE} ${SCOPE}`, `${SCOPE} openid openid`, `openid ${SCOPE} openid`]) {
      expectNames({ OIDC_SIGNIN_SCOPES: value }, ["OIDC_SIGNIN_SCOPES"]);
    }
  });

  test("the scopes of the sign-in hold the scope of the gateway", () => {
    for (const value of ["openid", "openid profile", "tukyr-api", "TUKYR", "tukyr:api", "tukyr/api"]) {
      expectNames({ OIDC_SIGNIN_SCOPES: value }, ["OIDC_SIGNIN_SCOPES"]);
    }
    expect(load({ OIDC_SIGNIN_SCOPES: "openid", OIDC_SCOPE: "openid" }).oidcSigninScopes).toEqual(["openid"]);
  });

  test("the scopes of the sign-in need the scope of the gateway", () => {
    expectNames({ OIDC_SIGNIN_SCOPES: "openid", OIDC_SCOPE: undefined }, ["OIDC_SIGNIN_SCOPES"]);
  });

  test("bound_key needs an issuer of the exchange that is the issuer of the gateway", () => {
    const scopes = `${SCOPE} bound_key`;
    expect(load({ OIDC_SIGNIN_SCOPES: scopes, TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS }).oidcSigninScopes).toEqual([SCOPE, "bound_key"]);
    expect(load({ OIDC_SIGNIN_SCOPES: scopes, TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: ISSUER, audience: "other" }) }).oidcSigninScopes).toEqual([
      SCOPE,
      "bound_key",
    ]);
  });

  test("bound_key without an issuer of the exchange that is the issuer of the gateway names TOKEN_EXCHANGE_ISSUERS", () => {
    const scopes = `${SCOPE} bound_key`;
    expectNames({ OIDC_SIGNIN_SCOPES: scopes, TOKEN_EXCHANGE_ISSUERS: undefined }, ["TOKEN_EXCHANGE_ISSUERS"]);
    expectNames(
      { OIDC_SIGNIN_SCOPES: scopes, TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: "https://other.test", audience: AUDIENCE }) },
      ["TOKEN_EXCHANGE_ISSUERS"],
    );
    expectNames(
      {
        OIDC_SIGNIN_SCOPES: scopes,
        TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: "https://issuer.test/", audience: AUDIENCE }),
        OIDC_ISSUER: "https://issuer.test",
      },
      ["TOKEN_EXCHANGE_ISSUERS"],
    );
    expectNames(
      { OIDC_SIGNIN_SCOPES: scopes, TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS, OIDC_ISSUER: "https://other.test" },
      ["TOKEN_EXCHANGE_ISSUERS"],
    );
    expectNames({ OIDC_SIGNIN_SCOPES: scopes, TOKEN_EXCHANGE_ISSUERS: VALID.TOKEN_EXCHANGE_ISSUERS, OIDC_ISSUER: undefined }, [
      "OIDC_ISSUER",
      "TOKEN_EXCHANGE_ISSUERS",
    ]);
  });

  test("bound_key names TOKEN_EXCHANGE_ISSUERS once when its value is not valid", () => {
    expectNames({ OIDC_SIGNIN_SCOPES: `${SCOPE} bound_key`, TOKEN_EXCHANGE_ISSUERS: "[]" }, ["TOKEN_EXCHANGE_ISSUERS"]);
  });

  test("a scope list that is not valid is named once", () => {
    expectNames({ OIDC_SIGNIN_SCOPES: `${SCOPE} ${SCOPE}`, OIDC_SCOPE: undefined }, ["OIDC_SIGNIN_SCOPES"]);
    expectNames({ OIDC_SIGNIN_SCOPES: `openid openid`, OIDC_SCOPE: undefined }, ["OIDC_SIGNIN_SCOPES"]);
  });
});

describe("OIDC_SIGNIN_CODE_HASH_CLAIM", () => {
  test("reads the claim of its setting", () => {
    const config = load(VALID);
    expect(config.oidcSigninCodeHashClaim).toBe("c_s256");
  });

  test("a claim that is not c_s256 stops the start and is named", () => {
    for (const value of ["C_S256", "c_hash", "at_hash", "s256", "c_s384", "c-s256", "x".repeat(500)]) {
      expectNames({ ...VALID, OIDC_SIGNIN_CODE_HASH_CLAIM: value }, ["OIDC_SIGNIN_CODE_HASH_CLAIM"]);
    }
  });

  test("the claim needs the scope bound_key of the sign-in", () => {
    expectNames({ OIDC_SIGNIN_CODE_HASH_CLAIM: "c_s256" }, ["OIDC_SIGNIN_CODE_HASH_CLAIM"]);
    expectNames({ OIDC_SIGNIN_SCOPES: `${SCOPE} openid`, OIDC_SIGNIN_CODE_HASH_CLAIM: "c_s256" }, ["OIDC_SIGNIN_CODE_HASH_CLAIM"]);
    expect(load({ ...VALID, OIDC_SIGNIN_CODE_HASH_CLAIM: undefined }).oidcSigninCodeHashClaim).toBe("");
  });

  test("the claim needs the scope bound_key when the scopes of the sign-in are not valid", () => {
    expectNames({ OIDC_SIGNIN_SCOPES: `${SCOPE} ${SCOPE}`, OIDC_SIGNIN_CODE_HASH_CLAIM: "c_s256" }, [
      "OIDC_SIGNIN_SCOPES",
      "OIDC_SIGNIN_CODE_HASH_CLAIM",
    ]);
  });

  test("the claim is named once when its value is not valid and the scope bound_key is absent", () => {
    expectNames({ OIDC_SIGNIN_CODE_HASH_CLAIM: "c_hash" }, ["OIDC_SIGNIN_CODE_HASH_CLAIM"]);
  });
});

describe("every setting that is missing or not valid is named once", () => {
  test("the four settings together with the settings of today", () => {
    expectNames(
      {
        DATA_DIR: undefined,
        TOKEN_EXCHANGE_ISSUERS: "[]",
        TOKEN_EXCHANGE_REQUESTS_PER_MINUTE: "0",
        OIDC_SIGNIN_SCOPES: "openid",
        OIDC_SIGNIN_CODE_HASH_CLAIM: "c_hash",
        ORIGIN_ALLOWLIST: "not a url",
      },
      ["DATA_DIR", "ORIGIN_ALLOWLIST", "TOKEN_EXCHANGE_ISSUERS", "TOKEN_EXCHANGE_REQUESTS_PER_MINUTE", "OIDC_SIGNIN_SCOPES", "OIDC_SIGNIN_CODE_HASH_CLAIM"],
    );
  });

  test("a setting that several rules refuse is named once", () => {
    expectNames(
      {
        TOKEN_EXCHANGE_ISSUERS: issuers({ issuer: ISSUER, audience: AUDIENCE }, { issuer: ISSUER, audience: AUDIENCE }),
        OIDC_SIGNIN_SCOPES: `${SCOPE} bound_key bound_key`,
        OIDC_SIGNIN_CODE_HASH_CLAIM: "c_s256",
        OIDC_ISSUER: undefined,
        OIDC_AUDIENCE: undefined,
        OIDC_SCOPE: undefined,
      },
      ["TOKEN_EXCHANGE_ISSUERS", "OIDC_SIGNIN_SCOPES", "OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_SCOPE", "OIDC_SIGNIN_CODE_HASH_CLAIM"],
    );
  });
});
