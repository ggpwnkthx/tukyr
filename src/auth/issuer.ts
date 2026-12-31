/**
 * The public keys of the token issuer.
 *
 * `createIssuerKeys` reads the metadata of the issuer and then the keys of its
 * `jwks_uri`. It reads the authorization server metadata of the issuer first
 * and the OpenID Connect discovery document only if that document is absent
 * (SES-14, SES-15). It reads no other document of the issuer.
 *
 * A metadata document is the document of the issuer only if its `issuer`
 * member is identical to the configured issuer, as RFC 8414 section 3.3 and
 * OpenID Connect Discovery require. A document of another issuer is a failed
 * read, and its `jwks_uri` is not requested.
 *
 * A successful read keeps the keys and sets `issuerReadable` of the readiness
 * to `true`. A failed read keeps no key and sets it to `false`, so that the
 * path `/readyz` answers with status 503 (SES-18, GTW-11).
 *
 * The keys of an identifier come from the last successful read. An identifier
 * that the client does not know makes it read the keys again (SES-17) if the
 * last read attempt is 30 seconds old or older, so that tokens with arbitrary
 * identifiers cause no more than one read in 30 seconds. Inside that window
 * the client makes no request and answers with the keys it has, or with the
 * failure `unreadable` if the last read attempt failed. `sweep` reads the
 * keys again when the last read is `refreshIntervalSeconds` old, which is an
 * hour unless the caller gives another number of seconds (SES-16).
 */

import type { webcrypto } from "node:crypto";
import type { Clock } from "../clock.ts";
import { DEFAULT_ISSUER_KEYS_REFRESH_INTERVAL_SECONDS } from "../config.ts";
import type { Readiness } from "../http/answers.ts";
import type { GatewayKey } from "./minted.ts";
import { failure, success, type Failure, type Outcome } from "../result.ts";

/** The public keys of the token issuer for the checks of connection tokens. */
export interface IssuerKeys {
  /**
   * The keys of an identifier from the last successful read.
   *
   * An identifier that the client does not know makes it read the keys one
   * more time if the last read attempt is 30 seconds old or older. Inside
   * that window the client makes no request. The result is an empty list if
   * the identifier is unknown, and the failure `unreadable` if a read fails
   * or if the last read attempt failed.
   */
  keys(kid: string): Promise<Outcome<CryptoKey[]>>;
  /** Reads the metadata of the issuer and the keys of its `jwks_uri`. */
  refresh(): Promise<Outcome<void>>;
  /** Reads the keys again if the last read is `refreshIntervalSeconds` old or older. */
  sweep(): Promise<void>;
  /** Tells whether the last read succeeded. */
  readable(): boolean;
  /**
   * The key of the gateway, if it mints connection tokens of its own.
   *
   * `createIssuerKeys` does not set this member. A gateway that mints tokens
   * adds the key to the keys it got, so that `verifyToken` checks a token of
   * that key with it and with no key of the issuer.
   */
  readonly own?: GatewayKey;
}

/**
 * An unknown key identifier reads the keys again only if the last read attempt
 * is at least this many seconds old (SES-17).
 */
const UNKNOWN_KEY_REFRESH_INTERVAL_SECONDS = 30;

/** A request to the issuer gives up after this many milliseconds. */
const REQUEST_TIMEOUT_MS = 10_000;

/** The largest document the client reads from the issuer: 256 KiB. */
const DOCUMENT_LIMIT_BYTES = 256 * 1024;

/** The members of a JSON Web Key that hold a public key. */
const PUBLIC_MEMBERS = ["kty", "use", "alg", "crv", "n", "e", "x", "y"] as const;

/** The result of one request to the issuer. */
type Read = { kind: "document"; value: unknown } | { kind: "absent" } | { kind: "failed" };

/**
 * Creates the client of the keys of a token issuer.
 *
 * `issuer` is the address of the issuer, for example `https://issuer.example`.
 * An address that is not an absolute `http` or `https` address gives the
 * failure `unreadable` on every read and no request.
 *
 * `refreshIntervalSeconds` is the age of the last read at which `sweep` reads
 * the keys again: the setting `ISSUER_KEYS_REFRESH_INTERVAL_SECONDS` of the
 * configuration, which defaults to the hour of SES-16.
 */
export function createIssuerKeys(
  issuer: string,
  fetchFn: typeof fetch,
  clock: Clock,
  readiness: Readiness,
  refreshIntervalSeconds: number = DEFAULT_ISSUER_KEYS_REFRESH_INTERVAL_SECONDS,
): IssuerKeys {
  const base = parseIssuer(issuer);
  let keys = new Map<string, CryptoKey[]>();
  let lastRead: number | null = null;
  let readable = false;
  let pending: Promise<Outcome<void>> | null = null;

  async function read(): Promise<Outcome<void>> {
    const outcome = base === null ? unreadable() : await readKeys(fetchFn, base, issuer);
    lastRead = clock.now();
    readable = outcome.ok;
    readiness.issuerReadable = outcome.ok;
    // A failed read keeps no key, so that no token is checked with a key that
    // the issuer may have revoked.
    keys = outcome.ok ? outcome.value : new Map();
    return outcome.ok ? success(undefined) : unreadable();
  }

  function refresh(): Promise<Outcome<void>> {
    // Requests that arrive during a read share that read.
    if (pending !== null) return pending;
    const run = read().finally(() => {
      pending = null;
    });
    pending = run;
    return run;
  }

  function lookup(kid: string): CryptoKey[] | null {
    return keys.get(kid) ?? null;
  }

  /**
   * Tells whether an unknown key identifier may make the client read the keys
   * again. A client that never read the keys may read them at once.
   */
  function mayReadAgain(): boolean {
    return lastRead === null || clock.now() - lastRead >= UNKNOWN_KEY_REFRESH_INTERVAL_SECONDS;
  }

  return {
    async keys(kid: string): Promise<Outcome<CryptoKey[]>> {
      let found = lookup(kid);
      if (found === null && mayReadAgain()) {
        const outcome = await refresh();
        if (!outcome.ok) return outcome;
        found = lookup(kid);
      }
      // A failed last read attempt stays visible inside the window, so that
      // the caller sees an unreadable issuer and not an unknown key.
      if (found === null && !readable) return unreadable();
      return success(found === null ? [] : [...found]);
    },

    refresh,

    async sweep(): Promise<void> {
      if (lastRead !== null && clock.now() - lastRead < refreshIntervalSeconds) return;
      await refresh();
    },

    readable(): boolean {
      return readable;
    },
  };
}

/** The failure of a read that gave no keys. */
function unreadable(): Failure {
  return failure("unreadable", "The metadata of the token issuer cannot be read.");
}

/** The address of the issuer, or `null` if it is not an absolute `http` or `https` address. */
function parseIssuer(issuer: string): URL | null {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  return url;
}

/**
 * The address of the authorization server metadata of the issuer.
 *
 * The well-known segment stands between the host and the path of the issuer.
 */
function authorizationServerUrl(issuer: URL): string {
  const path = issuer.pathname.replace(/\/+$/, "");
  return `${issuer.origin}/.well-known/oauth-authorization-server${path}`;
}

/**
 * The address of the OpenID Connect discovery document of the issuer.
 *
 * The well-known segment stands after the path of the issuer.
 */
function openIdConfigurationUrl(issuer: URL): string {
  const path = issuer.pathname.replace(/\/+$/, "");
  return `${issuer.origin}${path}/.well-known/openid-configuration`;
}

/**
 * Reads the metadata of the issuer and then the keys of its `jwks_uri`.
 *
 * `configured` is the issuer of the configuration, and a metadata document
 * that does not name it is a failed read.
 */
async function readKeys(fetchFn: typeof fetch, issuer: URL, configured: string): Promise<Outcome<Map<string, CryptoKey[]>>> {
  let metadata = await request(fetchFn, authorizationServerUrl(issuer));
  if (metadata.kind === "absent") {
    metadata = await request(fetchFn, openIdConfigurationUrl(issuer));
  }
  if (metadata.kind !== "document") return unreadable();
  if (!isDocumentOf(metadata.value, configured)) return unreadable();

  const jwksUrl = jwksUri(metadata.value, issuer);
  if (jwksUrl === null) return unreadable();

  const jwks = await request(fetchFn, jwksUrl);
  if (jwks.kind !== "document") return unreadable();
  return importKeys(jwks.value);
}

/**
 * Tells whether a metadata document is the document of the configured issuer.
 *
 * RFC 8414 section 3.3 and OpenID Connect Discovery require that the `issuer`
 * member of the document is identical to the issuer that the client asked
 * for. The configured value is compared as it was given, and a document
 * without the member is the document of no issuer.
 */
function isDocumentOf(document: unknown, configured: string): boolean {
  return isRecord(document) && document.issuer === configured;
}

/**
 * The `jwks_uri` of a metadata document.
 *
 * The address is absolute, it has no credentials, and it is not less secure
 * than the address of the issuer: an issuer with an `https` address gives an
 * `https` address.
 */
function jwksUri(document: unknown, issuer: URL): string | null {
  if (!isRecord(document)) return null;
  const value = document.jwks_uri;
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (issuer.protocol === "https:" && url.protocol !== "https:") return null;
  return url.href;
}

/**
 * Requests one document of the issuer.
 *
 * A request that fails, that does not succeed or that answers with something
 * other than a JSON document is a failed read. The status 404 means that the
 * document is absent.
 */
async function request(fetchFn: typeof fetch, url: string): Promise<Read> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { kind: "failed" };
  }
  if (response.status === 404) return { kind: "absent" };
  if (!response.ok) return { kind: "failed" };

  const text = await readText(response);
  if (text === null) return { kind: "failed" };
  try {
    const value: unknown = JSON.parse(text);
    return { kind: "document", value };
  } catch {
    return { kind: "failed" };
  }
}

/** The text of a response that is not larger than the limit, or `null`. */
async function readText(response: Response): Promise<string | null> {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > DOCUMENT_LIMIT_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Imports the public keys of a JWKS document by their key identifier.
 *
 * A document whose `keys` member is not a list is a failed read. An entry
 * that is not a public key for the verification of a signature, for example a
 * symmetric key or a key without an identifier, is left out, and the other
 * entries are imported.
 */
async function importKeys(document: unknown): Promise<Outcome<Map<string, CryptoKey[]>>> {
  if (!isRecord(document)) return unreadable();
  const entries: unknown = document.keys;
  if (!Array.isArray(entries)) return unreadable();

  const keys = new Map<string, CryptoKey[]>();
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry)) continue;
    const kid = entry.kid;
    if (typeof kid !== "string" || kid === "") continue;
    const imported = await importKey(entry);
    if (imported.length === 0) continue;
    const known = keys.get(kid);
    if (known === undefined) {
      keys.set(kid, imported);
    } else {
      known.push(...imported);
    }
  }
  return success(keys);
}

/**
 * Imports one public key for the verification of a signature.
 *
 * Only the public members of the entry are passed to the import, so that no
 * private member of a JSON Web Key enters the gateway. The list is empty if
 * the entry is not a supported public key.
 */
async function importKey(entry: Record<string, unknown>): Promise<CryptoKey[]> {
  const algorithms = importAlgorithms(entry);
  if (algorithms.length === 0) return [];

  const jwk: webcrypto.JsonWebKey = {};
  for (const member of PUBLIC_MEMBERS) {
    const value = entry[member];
    if (typeof value === "string") jwk[member] = value;
  }
  const keyOps: unknown = entry.key_ops;
  if (Array.isArray(keyOps)) {
    jwk.key_ops = keyOps.filter((operation: unknown): operation is string => typeof operation === "string");
  }

  const keys: CryptoKey[] = [];
  for (const algorithm of algorithms) {
    try {
      keys.push(await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]));
    } catch {
      // The entry is not a key for this algorithm.
    }
  }
  return keys;
}

/** The hash of a signature algorithm of the `RS` and `PS` families, by its last three characters. */
const RSA_HASHES: Record<string, string> = { "256": "SHA-256", "384": "SHA-384", "512": "SHA-512" };

/**
 * The algorithms of a JSON Web Key: one algorithm, or none if the key is not
 * a public key for the verification of a signature.
 *
 * The type and the curve of the key give the algorithm of an EC key and of an
 * OKP key. The `alg` of an RSA key gives its padding and its hash, and an RSA
 * key without an `alg` is imported with each hash of the RSASSA-PKCS1-v1_5
 * family.
 */
function importAlgorithms(entry: Record<string, unknown>): (webcrypto.EcKeyImportParams | webcrypto.RsaHashedImportParams | webcrypto.Algorithm)[] {
  switch (entry.kty) {
    case "EC": {
      const curve = entry.crv;
      if (curve === "P-256" || curve === "P-384" || curve === "P-521") {
        return [{ name: "ECDSA", namedCurve: curve }];
      }
      return [];
    }
    case "RSA": {
      const alg = typeof entry.alg === "string" ? entry.alg : "";
      const name = alg.startsWith("PS") ? "RSA-PSS" : "RSASSA-PKCS1-v1_5";
      if (alg === "") {
        return Object.values(RSA_HASHES).map((hash) => ({ name, hash }));
      }
      const hash = RSA_HASHES[alg.slice(-3)];
      return hash === undefined ? [] : [{ name, hash }];
    }
    case "OKP":
      return entry.crv === "Ed25519" ? [{ name: "Ed25519" }] : [];
    default:
      return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
