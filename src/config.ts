/**
 * The configuration of the gateway.
 *
 * `loadConfig` reads every setting from the environment, checks it and gives
 * the configuration or one failure that names each setting that is missing or
 * not valid. It reads no file besides the secret files.
 *
 * A property of `Config` has the name of its setting in lower camel case,
 * so `DATA_DIR` becomes `dataDir`.
 */

import { createECDH } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { failure, success, type Outcome } from "./result.ts";

/** The rules that tell which service may publish to which account and topic. */
export interface PublishPolicy {
  permits(service: string, account: string, topic: string): boolean;
  /** Tells whether a rule names the service, whatever the account and the topics of the rule. */
  names(service: string): boolean;
}

/** One rule of the publish policy. */
interface PublishRule {
  service: string;
  account: string;
  topics: string[];
}

/** Every setting of the gateway with its default. */
export interface Config {
  // The process.
  dataDir: string;
  port: number;
  originAllowlist: string[];
  // The token issuer.
  oidcIssuer: string;
  oidcAudience: string;
  oidcScope: string;
  oidcAlgorithms: string[];
  tokenMaxLifetimeSeconds: number;
  oidcClientId: string;
  oidcClientSecretFile: string;
  oidcClientSecret: string;
  // The sign-in of the web app.
  oidcAuthorizationEndpoint: string;
  oidcTokenEndpoint: string;
  oidcRedirectUri: string;
  // The policy, the keys and the providers.
  publishPolicy: PublishPolicy;
  operatorKeys: Record<string, string>;
  dataKeyFile: string;
  dataKey: string;
  vapidSubject: string;
  vapidPublicKey: string;
  vapidPrivateKeyFile: string;
  vapidPrivateKey: string;
  webpushEndpointAllowlist: string[];
  pushAdapters: string[];
}

const DEFAULT_PORT = 8080;
const DEFAULT_TOKEN_MAX_LIFETIME_SECONDS = 3600;
const DEFAULT_OIDC_ALGORITHMS = ["ES256"];

/**
 * The platforms whose adapter the gateway configures when `PUSH_ADAPTERS` is
 * absent. The first slice of the gateway delivers through Web Push only.
 */
const DEFAULT_PUSH_ADAPTERS = ["webpush"];

/** The platforms that can have an adapter. */
const PUSH_PLATFORMS = new Set(["apns", "fcm", "webpush"]);

/** The asymmetric signature algorithms of the JSON Web Signature registry. */
const OIDC_ALGORITHMS = new Set([
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "PS384",
  "PS512",
  "RS256",
  "RS384",
  "RS512",
  "EdDSA",
]);

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HOST_NAME =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const WHOLE_NUMBER = /^\d+$/;

/** The bytes of a raw Ed25519 public key. */
const OPERATOR_KEY_BYTES = 32;

/** The bytes of an uncompressed public key of the P-256 curve. */
const VAPID_PUBLIC_KEY_BYTES = 65;

/** The bytes of a private key of the P-256 curve. */
const VAPID_PRIVATE_KEY_BYTES = 32;

/**
 * Reads the configuration from the environment.
 *
 * The result is one failure with the reason `invalid` that names each setting
 * that is missing or not valid, or the failure of a secret file whose mode is
 * not `0600`.
 */
export function loadConfig(env: Record<string, string | undefined>): Outcome<Config> {
  const invalid: string[] = [];

  const dataDir = required(env, "DATA_DIR", invalid);
  const port = integer(env, "PORT", DEFAULT_PORT, 0, 65535, invalid);
  const originAllowlist = list(env, "ORIGIN_ALLOWLIST", parseOrigin, invalid);
  const oidcIssuer = optionalUrl(env, "OIDC_ISSUER", invalid);
  const oidcAudience = text(env, "OIDC_AUDIENCE");
  const oidcScope = text(env, "OIDC_SCOPE");
  const oidcAlgorithms = list(env, "OIDC_ALGORITHMS", parseAlgorithm, invalid, DEFAULT_OIDC_ALGORITHMS);
  const tokenMaxLifetimeSeconds = integer(
    env,
    "TOKEN_MAX_LIFETIME_SECONDS",
    DEFAULT_TOKEN_MAX_LIFETIME_SECONDS,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const oidcClientId = text(env, "OIDC_CLIENT_ID");
  const oidcClientSecretFile = text(env, "OIDC_CLIENT_SECRET_FILE");
  const oidcAuthorizationEndpoint = optionalUrl(env, "OIDC_AUTHORIZATION_ENDPOINT", invalid);
  const oidcTokenEndpoint = optionalUrl(env, "OIDC_TOKEN_ENDPOINT", invalid);
  const oidcRedirectUri = optionalUrl(env, "OIDC_REDIRECT_URI", invalid);
  const publishRules = json(env, "PUBLISH_POLICY", parsePublishRules, invalid);
  const operatorKeys = json(env, "OPERATOR_KEYS", parseOperatorKeys, invalid);
  const dataKeyFile = text(env, "DATA_KEY_FILE");
  const vapidSubject = text(env, "VAPID_SUBJECT");
  const vapidPublicKey = text(env, "VAPID_PUBLIC_KEY");
  const vapidPrivateKeyFile = text(env, "VAPID_PRIVATE_KEY_FILE");
  const webpushEndpointAllowlist = list(env, "WEBPUSH_ENDPOINT_ALLOWLIST", parseHostPattern, invalid);
  const pushAdapters = list(env, "PUSH_ADAPTERS", parsePushPlatform, invalid, DEFAULT_PUSH_ADAPTERS);

  // A secret file that cannot be read makes its setting invalid, and a secret
  // file with a wrong mode stops the start with the failure of the mode.
  let modeFailure: Outcome<string> | null = null;
  const secret = (name: string, path: string): string => {
    if (path === "") return "";
    const outcome = readSecretFile(path);
    if (outcome.ok) {
      if (outcome.value === "") invalid.push(name);
      return outcome.value;
    }
    if (outcome.kind === "failure" && outcome.reason === "mode") {
      modeFailure ??= outcome;
      return "";
    }
    invalid.push(name);
    return "";
  };
  const oidcClientSecret = secret("OIDC_CLIENT_SECRET_FILE", oidcClientSecretFile);
  const dataKey = secret("DATA_KEY_FILE", dataKeyFile);
  const vapidPrivateKey = secret("VAPID_PRIVATE_KEY_FILE", vapidPrivateKeyFile);

  // The VAPID settings are valid only together (PSH-48): a setting that is
  // given without the others names the settings that are missing. A gateway
  // without any of the three settings is allowed: it configures no adapter of
  // Web Push, and the composition of the gateway decides about that.
  const vapidGiven = [vapidSubject !== "", vapidPublicKey !== "", vapidPrivateKeyFile !== ""];
  if (vapidGiven.some((given) => given)) {
    const names = ["VAPID_SUBJECT", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY_FILE"];
    names.forEach((name, index) => {
      if (!vapidGiven[index] && !invalid.includes(name)) invalid.push(name);
    });
  }
  // A VAPID setting that is given must be valid, and the two keys must be one
  // key pair. A key whose shape is not valid is named for its own setting, and
  // two keys of the right shape that are no pair are named for the private key.
  const publicKeyValid = vapidPublicKey !== "" && isVapidPublicKey(vapidPublicKey);
  const privateKeyValid = vapidPrivateKey !== "" && isVapidPrivateKey(vapidPrivateKey);
  if (vapidSubject !== "" && !isVapidSubject(vapidSubject)) invalid.push("VAPID_SUBJECT");
  if (vapidPublicKey !== "" && !publicKeyValid) invalid.push("VAPID_PUBLIC_KEY");
  if (vapidPrivateKey !== "" && !privateKeyValid) invalid.push("VAPID_PRIVATE_KEY_FILE");
  if (publicKeyValid && privateKeyValid && !isVapidKeyPair(vapidPublicKey, vapidPrivateKey)) {
    invalid.push("VAPID_PRIVATE_KEY_FILE");
  }

  if (invalid.length > 0) {
    return failure("invalid", `Missing or invalid settings: ${invalid.join(", ")}.`);
  }
  if (modeFailure !== null) return modeFailure;

  return success({
    dataDir,
    port,
    originAllowlist,
    oidcIssuer,
    oidcAudience,
    oidcScope,
    oidcAlgorithms,
    tokenMaxLifetimeSeconds,
    oidcClientId,
    oidcClientSecretFile,
    oidcClientSecret,
    oidcAuthorizationEndpoint,
    oidcTokenEndpoint,
    oidcRedirectUri,
    publishPolicy: createPublishPolicy(publishRules ?? []),
    operatorKeys: operatorKeys ?? {},
    dataKeyFile,
    dataKey,
    vapidSubject,
    vapidPublicKey,
    vapidPrivateKeyFile,
    vapidPrivateKey,
    webpushEndpointAllowlist,
    pushAdapters,
  });
}

/**
 * Reads a secret from a file that only its owner can read.
 *
 * The content is the text of the file without its surrounding whitespace.
 * A file that cannot be read gives the reason `unreadable`, and a file whose
 * mode is not `0600` gives the reason `mode` and is not read.
 */
export function readSecretFile(path: string): Outcome<string> {
  let mode: number;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return failure("unreadable", "The secret file cannot be read.");
    mode = stats.mode & 0o777;
  } catch {
    return failure("unreadable", "The secret file cannot be read.");
  }
  if (mode !== 0o600) return failure("mode", "The secret file must have mode 0600.");
  try {
    return success(readFileSync(path, "utf8").trim());
  } catch {
    return failure("unreadable", "The secret file cannot be read.");
  }
}

/** A rule permits a publish request if it names the service, the account or `*`, and the topic or `*`. */
function createPublishPolicy(rules: PublishRule[]): PublishPolicy {
  // The rules stay on the policy, so the JSON of the configuration holds them.
  const policy = {
    rules,
    permits(service: string, account: string, topic: string): boolean {
      return rules.some(
        (rule) =>
          rule.service === service &&
          (rule.account === "*" || rule.account === account) &&
          (rule.topics.includes("*") || rule.topics.includes(topic)),
      );
    },
    names(service: string): boolean {
      return rules.some((rule) => rule.service === service);
    },
  };
  return policy;
}

/** The value of a setting, or `undefined` if it is absent, empty or only whitespace. */
function text(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  return value === undefined ? "" : value.trim();
}

function present(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = text(env, name);
  return value === "" ? undefined : value;
}

function required(env: Record<string, string | undefined>, name: string, invalid: string[]): string {
  const value = present(env, name);
  if (value === undefined) {
    invalid.push(name);
    return "";
  }
  return value;
}

function integer(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
  invalid: string[],
): number {
  const value = present(env, name);
  if (value === undefined) return fallback;
  if (!WHOLE_NUMBER.test(value)) {
    invalid.push(name);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    invalid.push(name);
    return fallback;
  }
  return parsed;
}

/** A setting that is a comma separated list. */
function list(
  env: Record<string, string | undefined>,
  name: string,
  parse: (entry: string) => string | null,
  invalid: string[],
  fallback: string[] = [],
): string[] {
  const value = present(env, name);
  if (value === undefined) return [...fallback];
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const parsed: string[] = [];
  for (const entry of entries) {
    const item = parse(entry);
    if (item === null) {
      invalid.push(name);
      return [];
    }
    parsed.push(item);
  }
  return parsed;
}

/** A setting that is a JSON document. */
function json<T>(
  env: Record<string, string | undefined>,
  name: string,
  parse: (document: string) => T | null,
  invalid: string[],
): T | undefined {
  const value = present(env, name);
  if (value === undefined) return undefined;
  const parsed = parse(value);
  if (parsed === null) {
    invalid.push(name);
    return undefined;
  }
  return parsed;
}

/** An optional setting that is an absolute `http` or `https` address. */
function optionalUrl(env: Record<string, string | undefined>, name: string, invalid: string[]): string {
  const value = present(env, name);
  if (value === undefined) return "";
  if (parseUrl(value) === null) {
    invalid.push(name);
    return "";
  }
  return value;
}

function parseUrl(entry: string): URL | null {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  return url;
}

/** An origin is the scheme, the host and the port of an `http` or `https` address, without a path. */
function parseOrigin(entry: string): string | null {
  const url = parseUrl(entry);
  if (url === null) return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  return url.origin;
}

function parseAlgorithm(entry: string): string | null {
  return OIDC_ALGORITHMS.has(entry) ? entry : null;
}

/** A platform that can have an adapter. */
function parsePushPlatform(entry: string): string | null {
  return PUSH_PLATFORMS.has(entry) ? entry : null;
}

/** A host name, or a pattern that starts with `*.`. */
function parseHostPattern(entry: string): string | null {
  const host = entry.toLowerCase();
  if (host.length > 253) return null;
  if (host.split(".").some((label) => label.length > 63)) return null;
  return HOST_NAME.test(host) ? host : null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string" && entry !== "");
}

/** A JSON list of rules with the keys `service`, `account` and `topics`. */
function parsePublishRules(document: string): PublishRule[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const rules: PublishRule[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const { service, account, topics } = entry as Record<string, unknown>;
    if (typeof service !== "string" || service === "") return null;
    if (typeof account !== "string" || account === "") return null;
    if (!isStringArray(topics)) return null;
    rules.push({ service, account, topics });
  }
  return rules;
}

/** A VAPID subject is a `mailto` address or an `https` address. */
function isVapidSubject(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return parseUrl(value) !== null;
  return url.protocol === "mailto:" && /^[^@\s]+@[^@\s]+$/.test(url.pathname);
}

/**
 * A VAPID public key is the base64url text of 65 bytes that start with the
 * byte `0x04`: an uncompressed point of the P-256 curve.
 *
 * The function checks the shape of the key only. That the point is on the
 * curve is checked with the private key, by `isVapidKeyPair`: a key pair is
 * configured as a whole or not at all.
 */
function isVapidPublicKey(value: string): boolean {
  if (!BASE64URL.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === VAPID_PUBLIC_KEY_BYTES && bytes[0] === 0x04;
}

/** A VAPID private key is the base64url text of 32 bytes. */
function isVapidPrivateKey(value: string): boolean {
  if (!BASE64URL.test(value)) return false;
  return Buffer.from(value, "base64url").length === VAPID_PRIVATE_KEY_BYTES;
}

/**
 * Tells whether a private key is the private key of a public key of the
 * P-256 curve.
 *
 * The function derives the public key of the private key and compares it with
 * the given public key, so that a public key of another key pair, and a
 * public key whose point is not on the curve, are not valid. A private key
 * that is no scalar of the curve is not valid either.
 */
function isVapidKeyPair(publicKey: string, privateKey: string): boolean {
  try {
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return pair.getPublicKey().equals(Buffer.from(publicKey, "base64url"));
  } catch {
    return false;
  }
}

/** A JSON object that maps a key identifier to a base64url Ed25519 public key. */
function parseOperatorKeys(document: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const keys: Record<string, string> = {};
  for (const [id, key] of Object.entries(parsed as Record<string, unknown>)) {
    if (id === "" || typeof key !== "string" || !BASE64URL.test(key)) return null;
    if (Buffer.from(key, "base64url").length !== OPERATOR_KEY_BYTES) return null;
    keys[id] = key;
  }
  return keys;
}
