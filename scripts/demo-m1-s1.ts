/**
 * The demonstration of the authentication of the gateway.
 *
 * The script starts a test issuer and the gateway, checks one connection
 * token and one proof of possession with the checks that the gateway uses,
 * and sends one signed revocation to the gateway. It prints
 *
 * ```text
 * token accepted for account a1
 * proof accepted for account a1
 * account a1 revoked
 * ```
 *
 * and stops the gateway. A check that fails stops the script with an error
 * before it prints the line of that check.
 *
 * The script reads nothing from the environment of the process and no
 * credential of a real issuer: the issuer is the test issuer of the tests on
 * the loopback interface, the operator key pair and the key pair of the member
 * are generated for the run, and the data directory is a temporary directory
 * that the script removes.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import { systemClock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { readiness } from "../src/http/answers.ts";
import { createRouter } from "../src/http/router.ts";
import { createServer } from "../src/main.ts";
import { openRecordStore } from "../src/store/records.ts";
import { openRevocationStore, revocationRoutes } from "../src/store/revocations.ts";
import type { Failure, Unknown } from "../src/result.ts";
import { createTestIssuer } from "../tests/fixtures/issuer.ts";

/** The account of the demonstration. */
const ACCOUNT = "a1";

/** The key identifier of the operator of the demonstration. */
const OPERATOR_KEY_ID = "demo-operator-1";

/** The path of the revocation of the account. */
const REVOCATION_PATH = `/v1/accounts/${ACCOUNT}/revocation`;

const encoder = new TextEncoder();

/** Runs the demonstration. */
export async function runGatewayAuthDemo(): Promise<void> {
  const clock = systemClock();
  const issuer = await createTestIssuer(clock);
  const directory = await mkdtemp(join(tmpdir(), "tukyr-demo-"));
  const operator = await keyPair();
  const port = await freePort();

  const loaded = loadConfig({
    DATA_DIR: join(directory, "data"),
    PORT: String(port),
    OIDC_ISSUER: issuer.url,
    OIDC_AUDIENCE: "tukyr",
    OIDC_SCOPE: "tukyr",
    OPERATOR_KEYS: JSON.stringify({
      [OPERATOR_KEY_ID]: base64url(await crypto.subtle.exportKey("raw", operator.publicKey)),
    }),
  });
  if (!loaded.ok) throw new Error(message(loaded));
  const config = loaded.value;

  const keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  if (!(await keys.refresh()).ok) throw new Error("The test issuer cannot be read.");

  const dataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const records = await openRecordStore(config.dataDir, dataKey);
  if (!records.ok) throw new Error(message(records));
  const store = await openRevocationStore(records.value);
  if (!store.ok) throw new Error(message(store));

  const router = createRouter();
  revocationRoutes(router, store.value, config, clock);
  const server = createServer(config, router, readiness);
  await server.listen(config.port);
  readiness.ready = true;

  try {
    const url = `http://127.0.0.1:${port}${REVOCATION_PATH}`;
    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
    if (ready.status !== 200) throw new Error("The gateway of the demonstration is not ready.");

    // One connection token: the test issuer signs it for the key of the member.
    const member = await keyPair();
    const memberKey = await crypto.subtle.exportKey("jwk", member.publicKey);
    if (typeof memberKey.x !== "string") throw new Error("The public key of the member has no member `x`.");
    const thumbprint = base64url(
      await crypto.subtle.digest("SHA-256", encoder.encode(`{"crv":"Ed25519","kty":"OKP","x":"${memberKey.x}"}`)),
    );
    const token = await issuer.token({ sub: ACCOUNT, aud: "tukyr", scope: "tukyr", cnf: { jkt: thumbprint } });

    const checkToken = createTokenCheck(config, keys, clock);
    const tokenRequest = new Request(url, { method: "POST", headers: { authorization: `DPoP ${token}` } });
    const claims = await checkToken(tokenRequest);
    if (!claims.ok) throw new Error(message(claims));
    if (claims.value.subject !== ACCOUNT) throw new Error("The connection token is for another account.");
    console.log(`token accepted for account ${claims.value.subject}`);

    // One proof of possession: the member signs it with the key of the thumbprint.
    const proof = await signProof(member.privateKey, memberKey.x, {
      htm: "POST",
      htu: url,
      iat: clock.now(),
      jti: crypto.randomUUID(),
      ath: base64url(await crypto.subtle.digest("SHA-256", encoder.encode(token))),
    });
    const proofRequest = new Request(url, {
      method: "POST",
      headers: { authorization: `DPoP ${token}`, dpop: proof },
    });
    const checked = await createProofCheck(checkToken, clock)(proofRequest);
    if (!checked.ok) throw new Error(message(checked));
    console.log(`proof accepted for account ${ACCOUNT}`);

    // One signed revocation: the operator signs the request, and the gateway answers it.
    const revocation = await signRevocation(operator.privateKey, url, clock.now());
    const answer = await fetch(revocation);
    if (answer.status !== 204) throw new Error(`The revocation was refused with status ${answer.status}.`);
    const revoked = await store.value.isRevoked(ACCOUNT);
    if (!revoked.ok) throw new Error(message(revoked));
    if (!revoked.value) throw new Error("The account is not revoked.");
    console.log(`account ${ACCOUNT} revoked`);
  } finally {
    await server.stop();
    await issuer.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/** The message of a result that is not a success. */
function message(outcome: Failure | Unknown): string {
  return outcome.kind === "failure" ? outcome.message : outcome.cause;
}

/** An Ed25519 key pair whose private key cannot be exported. */
async function keyPair(): Promise<CryptoKeyPair> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("The key of the demonstration is not a key pair.");
  return pair;
}

/** A port of the loopback interface that no server listens on. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 204 }) });
  const port = probe.port;
  await probe.stop(true);
  if (typeof port !== "number") throw new Error("The demonstration found no free port.");
  return port;
}

/** The base64url of bytes. */
function base64url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The base64url of a JSON value. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** A proof of possession of the member for a `POST` request to a URL. */
async function signProof(
  privateKey: CryptoKey,
  x: string,
  claims: { htm: string; htu: string; iat: number; jti: string; ath: string },
): Promise<string> {
  const header = encode({ typ: "dpop+jwt", alg: "EdDSA", jwk: { kty: "OKP", crv: "Ed25519", x } });
  const signingInput = `${header}.${encode(claims)}`;
  const signature = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(signingInput));
  return `${signingInput}.${base64url(signature)}`;
}

/**
 * A signed revocation request of the operator to a URL.
 *
 * The signature covers the method, the target URI, the authority and the
 * digest of the empty body, as RFC 9421 section 2.5 describes it.
 */
async function signRevocation(privateKey: CryptoKey, url: string, created: number): Promise<Request> {
  const nonce = crypto.randomUUID();
  const target = new URL(url);
  const digest = `sha-256=:${Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(""))).toString("base64")}:`;
  const parameters = `;alg="ed25519";created=${created};keyid="${OPERATOR_KEY_ID}";nonce="${nonce}"`;
  const base = [
    '"@method": POST',
    `"@target-uri": ${target.href}`,
    `"@authority": ${target.host}`,
    `"content-digest": ${digest}`,
    `"@signature-params": ("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
  ].join("\n");
  const signature = await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(base));
  return new Request(url, {
    method: "POST",
    headers: {
      authorization: `Signature keyid="${OPERATOR_KEY_ID}"`,
      "content-digest": digest,
      "signature-input": `sig1=("@method" "@target-uri" "@authority" "content-digest")${parameters}`,
      signature: `sig1=:${Buffer.from(signature).toString("base64")}:`,
    },
    body: "",
  });
}

if (import.meta.main) {
  await runGatewayAuthDemo();
}
