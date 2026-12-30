# M1-S1 Foundation and authentication

Milestone: M1 gateway
Sprint: M1-S1
Depends on: none
Requirements: GTW 1-11, 16-17, 21-23, 27-38; SES 8-22; PSH 11
Specifications: docs/specs/gateway/gateway.md, docs/specs/session/session.md, docs/specs/push/push.md
Tasks: 7
New dependencies: typescript (type check), @types/bun (types of the runtime)

## Goal

The gateway starts from its environment and answers its health paths.
It checks connection tokens, proofs of possession and operator credentials.
A script shows authentication and account revocation.

## Prerequisites

Bun is installed, and the repository has no source file.

```sh
bun --version
```

Expected: exit code 0

## Deliveries

- D1: The project stores its configuration and records and answers its health paths (M1-S1-T01, M1-S1-T02, M1-S1-T03, M1-S1-T04)
- D2: A valid connection token and proof of possession pass, and each invalid value is refused (M1-S1-T05, M1-S1-T06)
- D3: A signed operator request revokes an account, and the demonstration script shows the checks (M1-S1-T07)

## Tasks

### M1-S1-T01 Create the project, the result type and the configuration

- Size: medium
- Depends on: none
- Implements: GTW-1, GTW-2, GTW-3, GTW-4, GTW-5, GTW-6, GTW-7, GTW-16
- Read: docs/specs/gateway/gateway.md section 4.1 "One process and its configuration"; docs/build/conventions.md section 2 "The strict type check"
- Files: create `package.json`; create `tsconfig.json`; create `src/result.ts`; create `src/clock.ts`; create `src/config.ts`; create `tests/fixtures/env.ts`; create `tests/config.test.ts`; create `tests/clock.test.ts`
- Gives:
  - `Outcome` in `src/result.ts`: `type Outcome<T> = Success<T> | Failure | Unknown`
  - `success` in `src/result.ts`: `success<T>(value: T): Success<T>`
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure`
  - `unknown` in `src/result.ts`: `unknown(cause: string): Unknown`
  - `Clock` in `src/clock.ts`: `interface Clock { now(): number }`
  - `systemClock` in `src/clock.ts`: `systemClock(): Clock`
  - `Config` in `src/config.ts`: `interface Config // every setting of the gateway with its default`
  - `loadConfig` in `src/config.ts`: `loadConfig(env: Record<string, string | undefined>): Outcome<Config>`
  - `readSecretFile` in `src/config.ts`: `readSecretFile(path: string): Outcome<string>`
  - `PublishPolicy` in `src/config.ts`: `interface PublishPolicy { permits(service: string, account: string, topic: string): boolean }`
- Uses: none

**Goal.** The project has its scripts, its result type, its clock and its configuration. A test reads a setting from the environment and names each setting that is missing.

**Steps**
1. Create `package.json` with the scripts `check`, `test` and `typecheck`, and create `tsconfig.json` with `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride` and `noEmit`. The script `check` runs the type check and then every test.
2. Create `src/result.ts` with `Outcome`, `success`, `failure` and `unknown`. A `Failure` carries a `reason` and a `message`, and an `Unknown` carries a `cause`.
3. Create `src/clock.ts` with `Clock` and `systemClock`. `systemClock` returns the whole seconds of the time of the process.
4. Create `src/config.ts` with `Config`, `loadConfig`, `readSecretFile` and `PublishPolicy`. A property of `Config` has the name of its setting in lower camel case, so `DATA_DIR` becomes `dataDir`.
5. `loadConfig` reads the settings of the process and of the token issuer: `DATA_DIR`, `PORT`, `ORIGIN_ALLOWLIST`, `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_SCOPE`, `OIDC_ALGORITHMS`, `TOKEN_MAX_LIFETIME_SECONDS`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET_FILE` and `OIDC_REDIRECT_URI`.
6. `loadConfig` reads the settings of the policy, the keys and the providers: `PUBLISH_POLICY`, `OPERATOR_KEYS`, `DATA_KEY_FILE`, `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_FILE` and `WEBPUSH_ENDPOINT_ALLOWLIST`.
7. Every limit of the gateway is a setting with a default, and each card that needs a limit adds it. `PUBLISH_POLICY` is a JSON list of rules with the keys `service`, `account` and `topics`, and `OPERATOR_KEYS` maps a key identifier to a base64url Ed25519 public key.
8. `readSecretFile` gives the content, `failure("unreadable", "The secret file cannot be read.")` or `failure("mode", "The secret file must have mode 0600.")`. `loadConfig` gives one failure that names each setting: `failure("invalid", "Missing or invalid settings: DATA_DIR, ORIGIN_ALLOWLIST.")`

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GTW-1 GTW-2 GTW-3: a missing setting stops the start and names it` | `tests/config.test.ts` | Without `DATA_DIR`, `loadConfig` gives a failure with the reason `invalid` and the message `Missing or invalid settings: DATA_DIR.` |
| `GTW-2 GTW-3: every setting that is missing or not valid is named` | same | Without `DATA_DIR` and with `ORIGIN_ALLOWLIST=not a url`, the message is `Missing or invalid settings: DATA_DIR, ORIGIN_ALLOWLIST.` |
| `GTW-4 GTW-5: a secret file with mode 0644 stops the start` | same | With `DATA_KEY_FILE` at a file of mode `0644`, the result is a failure with the reason `mode` and the message `The secret file must have mode 0600.` |
| `GTW-6: an invalid publish policy stops the start` | same | With `PUBLISH_POLICY={`, the message is `Missing or invalid settings: PUBLISH_POLICY.` |
| `GTW-7: the configuration holds no private key of an operator` | same | With one public key in `OPERATOR_KEYS`, the property `operatorKeys` holds that key and the JSON of the config holds no private key of the test operator. |
| `GTW-16: the clock is replaceable` | `tests/clock.test.ts` | A clock of the test returns `1000` from `now()`, and `systemClock().now()` is within 2 seconds of the whole seconds of the time of the test. |

**Acceptance**

```sh
bun test tests/config.test.ts tests/clock.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/config.ts` reads no file besides the secret files.
- [ ] `loadConfig` writes no secret to the console.

### M1-S1-T02 Create the store of the data directory and the logs

- Size: medium
- Depends on: M1-S1-T01
- Implements: GTW-17, GTW-21, GTW-22, GTW-23, PSH-11
- Read: docs/specs/gateway/gateway.md section 4.3 "Secrets"; docs/specs/push/push.md section 4.1 "Device registration"; docs/build/conventions.md section 3 "The layout of the source tree"
- Files: create `src/store/records.ts`; create `src/store/devices.ts`; create `src/messaging/queue.ts`; create `src/logger.ts`; create `tests/store.test.ts`; create `tests/devices.test.ts`; create `tests/queue.test.ts`; create `tests/logger.test.ts`
- Gives:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }`
  - `openRecordStore` in `src/store/records.ts`: `openRecordStore(dir: string, dataKey: CryptoKey): Promise<Outcome<RecordStore>>`
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }`
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }`
  - `openDeviceStore` in `src/store/devices.ts`: `openDeviceStore(records: RecordStore, dataKey: CryptoKey): Promise<Outcome<DeviceStore>>`
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>`
  - `logEvent` in `src/logger.ts`: `logEvent(level: string, event: string, fields: Record<string, unknown>): void`
- Uses: none

**Goal.** The gateway keeps its records in the data directory, and it seals every device token. One function removes the pending events of a device, and a log line holds no secret.

**Steps**
1. Create `src/store/records.ts` with `RecordStore` and `openRecordStore`. A record of a kind and an identifier is one file below the data directory, and `openRecordStore` creates the directory.
2. Create `src/store/devices.ts` with `DeviceRecord`, `DeviceStore` and `openDeviceStore`. `openDeviceStore` seals the token of a record with the data key and opens it for a read.
3. The key of a device is the account, the character `/` and the device identifier, so `read` and `remove` take one key.
4. The method `byToken` opens the token of every record of the data directory and returns the records whose opened token equals its argument.
5. Create `src/messaging/queue.ts` with `removePendingEventsOfDevice`. The function removes every record of the kind `pending-event` of the device and returns the number of removed records.
6. Create `src/logger.ts` with `logEvent`. The function writes one JSON object with the keys `time`, `level` and `event`.
7. `logEvent` drops each field whose name is `secret`, `token`, `subscription`, `message` or `displayText`, and the value of a dropped field does not appear in the line.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GTW-17: a record survives a restart` | `tests/store.test.ts` | A record of the kind `device` and the identifier `d1` is read again from a second store of the same directory. |
| `PSH-11: a device token is sealed in the data directory` | `tests/devices.test.ts` | After `save`, the bytes of the data directory do not contain `token-marker-1`, and `read` returns the token `token-marker-1`. |
| `GTW-17: the queue removes the pending events of a device` | `tests/queue.test.ts` | After two records of the kind `pending-event` for device `d1` and one for `d2`, `removePendingEventsOfDevice` returns `2` and the list holds one record. |
| `GTW-21: a log line is one JSON object` | `tests/logger.test.ts` | A line of `logEvent("info", "session_opened", {})` parses as JSON with the keys `time`, `level` and `event`. |
| `GTW-22 GTW-23: a log line has no secret and no message content` | same | A line with the fields `token`, `subscription`, `message` and `displayText` holds none of the values `token-marker-2` and `display-marker-1`. |

**Acceptance**

```sh
bun test tests/store.test.ts tests/devices.test.ts tests/queue.test.ts tests/logger.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `removePendingEventsOfDevice` is the only place that removes a record of the kind `pending-event` for a device.
- [ ] `src/logger.ts` reads no file.

### M1-S1-T03 Create the router, the answers and the health paths

- Size: medium
- Depends on: M1-S1-T01
- Implements: GTW-8, GTW-9, GTW-10, GTW-33, GTW-34, GTW-35, GTW-36, GTW-37
- Read: docs/specs/gateway/gateway.md section 4.10 "Answers, origins and transport"; docs/build/conventions.md section 3 "The layout of the source tree"
- Files: create `src/http/router.ts`; create `src/http/answers.ts`; create `src/main.ts`; create `tests/router.test.ts`; create `tests/answers.test.ts`
- Gives:
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }`
  - `Handler` in `src/http/router.ts`: `type Handler = (request: Request, params: Record<string, string>) => Promise<Response>`
  - `createRouter` in `src/http/router.ts`: `createRouter(): Router`
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response`
  - `Readiness` in `src/http/answers.ts`: `interface Readiness { alive: boolean; ready: boolean; issuerReadable: boolean }`
  - `createServer` in `src/main.ts`: `createServer(config: Config, router: Router, readiness: Readiness): { listen(port: number): Promise<void>; stop(): Promise<void> }`
- Uses: none

**Goal.** The gateway answers an HTTP request with its route, its status and its problem document. The health paths follow the readiness of the process.

**Steps**
1. Create `src/http/router.ts` with `Router`, `Handler` and `createRouter`. A path with a segment in braces, for example `/v1/devices/{device_id}`, gives its value in `params`.
2. A request for a path that no route has gets status 404, and a request with a method that the path does not have gets status 405.
3. A request whose body is larger than the limit of the configuration gets status 413, and the router does not read that body.
4. Create `src/http/answers.ts` with `problem` and `Readiness`. `problem` sends the content type `application/problem+json` and the keys `type`, `title`, `status` and `detail`.
5. The router adds the header `Retry-After` with the value `1` to every answer that has status 429.
6. The router answers `/healthz` with status 200 when the process is alive, and `/readyz` with status 200 when it accepts sessions and requests.
7. `/readyz` answers with status 503 in every other case, and a health answer has an empty body.
8. Create `src/main.ts` with `createServer`. The server listens on the port of the configuration and stops after the in-flight requests.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GTW-33: an unknown path gives 404` | `tests/router.test.ts` | A `GET` request to `/v1/unknown` gives status `404`. |
| `GTW-34: a method that the path does not have gives 405` | same | A `GET` request to a path that has only a `POST` route gives status `405`. |
| `GTW-35: a body over the limit gives 413` | same | A request with a body of `131073` bytes gives status `413`. |
| `GTW-36: an answer with status 429 has Retry-After` | same | A route that answers `429` has the header `Retry-After` with the value `1`. |
| `GTW-8 GTW-9 GTW-10: the health paths follow the readiness` | same | With the process alive and not ready, `/healthz` gives `200` and `/readyz` gives `503`. With the process ready and the issuer readable, `/readyz` gives `200`. |
| `GTW-37: an error answer is a problem document` | `tests/answers.test.ts` | `problem(404, "Not found", "No route.")` has the content type `application/problem+json` and the keys `type`, `title`, `status` and `detail`. |

**Acceptance**

```sh
bun test tests/router.test.ts tests/answers.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/http/router.ts` reads no file and starts no timer.
- [ ] The router has no route for a path that no specification names.

### M1-S1-T04 Read the metadata and the keys of the token issuer

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T03
- Implements: SES-14, SES-15, SES-16, SES-17, SES-18, GTW-11
- Read: docs/specs/session/session.md section 4.2 "Authentication of a session"; docs/specs/gateway/gateway.md section 4.1 "One process and its configuration"
- Files: create `src/auth/issuer.ts`; create `tests/issuer.test.ts`
- Gives:
  - `IssuerKeys` in `src/auth/issuer.ts`: `interface IssuerKeys { keys(kid: string): Promise<Outcome<CryptoKey[]>>; refresh(): Promise<Outcome<void>>; sweep(): Promise<void>; readable(): boolean }`
  - `createIssuerKeys` in `src/auth/issuer.ts`: `createIssuerKeys(issuer: string, fetchFn: typeof fetch, clock: Clock, readiness: Readiness): IssuerKeys`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** The gateway reads the public keys of the token issuer and keeps them fresh. The readiness of the gateway follows the result of the last read.

**Steps**
1. Create `src/auth/issuer.ts` with `IssuerKeys` and `createIssuerKeys`. The method `refresh` reads the authorization server metadata of the issuer and then the keys of its `jwks_uri`.
2. If the metadata document is absent, `refresh` reads the OpenID Connect discovery document of the issuer and then the keys of its `jwks_uri`.
3. The method `keys` returns the key of an identifier, and it calls `refresh` one more time if the identifier is unknown.
4. The method `sweep` reads the keys again when the last read is older than 3600 seconds.
5. A failed read sets the readiness of the issuer to false and gives `failure("unreadable", "The metadata of the token issuer cannot be read.")`. A successful read sets it to true.
6. The client keeps no key after a failed read.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `SES-14: the JWKS address comes from the authorization server metadata` | `tests/issuer.test.ts` | A test issuer that serves the metadata with the `jwks_uri` `/keys.json` gives its key after `refresh()`. |
| `SES-15: the OpenID Connect document is the fallback` | same | An issuer that answers `404` for the metadata document gives its key from the discovery document. |
| `SES-16: the keys are read again after an hour` | same | With a manual clock, the client reads `/keys.json` one time, and after 3600 seconds and `sweep()` it reads the file one more time. |
| `SES-17: an unknown key identifier reads the keys again` | same | A second key of the issuer is found by `keys` with its identifier one minute after the last read. |
| `SES-18 GTW-11: unreadable metadata gives a failure and no readiness` | same | An issuer that answers `404` for both documents gives a failure with the reason `unreadable`, `readable()` is false and the readiness of the issuer is false. |

**Acceptance**

```sh
bun test tests/issuer.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/auth/issuer.ts` keeps no key after a failed read.
- [ ] The client reads no document of the issuer besides the two metadata documents and the keys.

### M1-S1-T05 Verify the connection token of a request

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T03, M1-S1-T04
- Implements: SES-8, SES-9, SES-10, SES-11, SES-12, SES-13, GTW-38
- Read: docs/specs/session/session.md section 4.2 "Authentication of a session"; docs/specs/gateway/gateway.md section 4.10 "Answers, origins and transport"
- Files: create `src/auth/tokens.ts`; change `src/http/router.ts`; create `tests/fixtures/issuer.ts`; create `tests/tokens.test.ts`
- Gives:
  - `TokenClaims` in `src/auth/tokens.ts`: `interface TokenClaims { subject: string; audience: string; scopes: string[]; expiresAt: number; notBefore: number; jkt: string }`
  - `verifyToken` in `src/auth/tokens.ts`: `verifyToken(token: string, config: Config, keys: IssuerKeys, clock: Clock): Promise<Outcome<TokenClaims>>`
  - `TokenCheck` in `src/auth/tokens.ts`: `type TokenCheck = (request: Request) => Promise<Outcome<TokenClaims>>`
  - `createTokenCheck` in `src/auth/tokens.ts`: `createTokenCheck(config: Config, keys: IssuerKeys, clock: Clock): TokenCheck`
  - `tokenAnswerHeaders` in `src/http/router.ts`: `tokenAnswerHeaders(request: Request): Record<string, string>`
  - `TestIssuer` in `tests/fixtures/issuer.ts`: `interface TestIssuer { url: string; token(claims: Record<string, unknown>): Promise<string>; close(): Promise<void> }`
  - `createTestIssuer` in `tests/fixtures/issuer.ts`: `createTestIssuer(clock: Clock): Promise<TestIssuer>`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** The gateway checks every claim of a connection token and refuses each token that fails a check. An answer to a request that carries a token is not stored by a cache.

**Steps**
1. Create `src/auth/tokens.ts` with `TokenClaims`, `verifyToken`, `TokenCheck` and `createTokenCheck`. A token that is not three base64url parts gives `failure("malformed", "The connection token is not a JSON Web Token.")`.
2. The header must have the type `at+jwt` and an algorithm of `OIDC_ALGORITHMS`. The other results are `failure("type", "The type of the connection token is not valid.")` and `failure("algorithm", "The algorithm of the connection token is not permitted.")`.
3. `verifyToken` takes the key of the `kid` from the issuer keys and verifies the signature. A wrong signature gives `failure("signature", "The signature of the connection token is not valid.")`.
4. The issuer and the audience are checked. The results are `failure("issuer", "The issuer of the connection token is not the configured issuer.")` and `failure("audience", "The audience of the connection token is not the configured audience.")`.
5. The scope and the lifetime are checked. The results are `failure("scope", "The scope of the connection token does not contain the configured scope.")` and `failure("lifetime", "The lifetime of the connection token is longer than the configured maximum.")`.
6. The times and the binding are checked. The results are `failure("not_yet_valid", "The connection token is not yet valid.")`, `failure("expired", "The connection token has expired.")` and `failure("unbound", "The connection token is not bound to a key.")`.
7. Without a configured issuer the result is `failure("no_issuer", "The gateway has no token issuer.")`. A valid token gives the subject, the audience, the scopes, the times and the `jkt` of the `cnf` claim.
8. Create `tests/fixtures/issuer.ts` with `TestIssuer` and `createTestIssuer`, and add `tokenAnswerHeaders` to `src/http/router.ts`. The function gives the header `cache-control` with the value `no-store` for a request that carries an `Authorization` header.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `SES-8: a malformed token is refused` | `tests/tokens.test.ts` | A token of two parts gives a failure with the reason `malformed` and the message `The connection token is not a JSON Web Token.` |
| `SES-9: a wrong signature or issuer is refused` | same | A token of another issuer gives a failure with the reason `issuer`, and a token with a changed signature gives the reason `signature`. |
| `SES-10: a token without the configured scope is refused` | same | A token with the scope `other` gives a failure with the reason `scope`. |
| `SES-11: a token with a long lifetime is refused` | same | A token whose `exp` minus `iat` is 3601 seconds gives a failure with the reason `lifetime`. |
| `SES-12: a token without a cnf claim is refused` | same | A token without a `cnf` claim gives a failure with the reason `unbound`. |
| `SES-13: without an issuer every token is refused` | same | With an empty issuer, a valid token gives a failure with the reason `no_issuer`. |
| `GTW-38: an answer to a token request has no-store` | same | `tokenAnswerHeaders` of a request with an `Authorization` header gives `cache-control` `no-store`, and an empty object without the header. |

**Acceptance**

```sh
bun test tests/tokens.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/auth/tokens.ts` keeps no token after the check.
- [ ] The test issuer of `tests/fixtures/issuer.ts` signs no token of a real issuer.

### M1-S1-T06 Verify the proof of possession of a request

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T05
- Implements: SES-19, SES-20, SES-21, SES-22
- Read: docs/specs/session/session.md section 4.3 "The proof of possession"
- Files: create `src/auth/dpop.ts`; create `tests/dpop.test.ts`
- Gives:
  - `ProofClaims` in `src/auth/dpop.ts`: `interface ProofClaims { htm: string; htu: string; iat: number; jti: string; ath: string }`
  - `verifyProof` in `src/auth/dpop.ts`: `verifyProof(proof: string, request: Request, claims: TokenClaims, clock: Clock, used: Set<string>): Promise<Outcome<ProofClaims>>`
  - `ProofCheck` in `src/auth/dpop.ts`: `type ProofCheck = (request: Request) => Promise<Outcome<void>>`
  - `createProofCheck` in `src/auth/dpop.ts`: `createProofCheck(check: TokenCheck, clock: Clock): ProofCheck`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** A request that carries a connection token also carries a proof of possession. The gateway checks the key, the claims and the freshness of the proof.

**Steps**
1. Create `src/auth/dpop.ts` with `ProofClaims`, `verifyProof`, `ProofCheck` and `createProofCheck`. A proof is a token with the header type `dpop+jwt` and the claims `htm`, `htu`, `iat`, `jti` and `ath`.
2. `verifyProof` verifies the signature with the key of the `jkt` of the connection token. A wrong signature gives `failure("signature", "The proof of possession is not valid.")`.
3. The claims `htm`, `htu`, `iat` and `ath` must match the request. The result is `failure("claims", "The proof of possession does not match the request.")`.
4. A `jti` that was used in the last 60 seconds gives `failure("replay", "The proof of possession was used before.")`. The list of used `jti` values is in memory.
5. `createProofCheck` reads the `DPoP` header of a request. A request without the header gives `failure("missing", "The request has no proof of possession.")`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `SES-19: a proof of another key is refused` | `tests/dpop.test.ts` | A proof signed with another key gives a failure with the reason `signature`. |
| `SES-20: a proof for another method or target is refused` | same | A proof with `htm` `GET` for a `POST` request gives a failure with the reason `claims`. |
| `SES-21: a repeated proof is refused` | same | The same `jti` in two requests 30 seconds apart gives a failure with the reason `replay` at the second request. |
| `SES-22: a request without a proof is refused` | same | The proof check of a request without a `DPoP` header gives a failure with the reason `missing` and the message `The request has no proof of possession.` |

**Acceptance**

```sh
bun test tests/dpop.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/auth/dpop.ts` keeps no proof after the check.
- [ ] The list of used `jti` values holds no entry that is older than 60 seconds.

### M1-S1-T07 Verify the operator credential and keep the revocations

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T02, M1-S1-T03, M1-S1-T06
- Implements: GTW-27, GTW-28, GTW-29, GTW-30, GTW-31, GTW-32
- Read: docs/specs/gateway/gateway.md section 4.8 "The revocation of an account"; docs/specs/session/session.md section 4.2 "Authentication of a session"; docs/specs/session/session.md section 4.3 "The proof of possession"; docs/build/conventions.md section 6 "Simulated and real checks"
- Files: create `src/auth/operator.ts`; create `src/store/revocations.ts`; create `scripts/demo-m1-s1.ts`; create `tests/operator.test.ts`; create `tests/revocations.test.ts`
- Gives:
  - `verifyOperatorRequest` in `src/auth/operator.ts`: `verifyOperatorRequest(request: Request, body: string, config: Config, clock: Clock, nonces: Set<string>): Promise<Outcome<string>>`
  - `RevocationStore` in `src/store/revocations.ts`: `interface RevocationStore { add(account: string): Promise<Outcome<void>>; remove(account: string): Promise<Outcome<void>>; isRevoked(account: string): Promise<Outcome<boolean>> }`
  - `openRevocationStore` in `src/store/revocations.ts`: `openRevocationStore(records: RecordStore): Promise<Outcome<RevocationStore>>`
  - `revocationRoutes` in `src/store/revocations.ts`: `revocationRoutes(router: Router, store: RevocationStore, config: Config, clock: Clock): void`
  - `runGatewayAuthDemo` in `scripts/demo-m1-s1.ts`: `runGatewayAuthDemo(): Promise<void>`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `loadConfig` in `src/config.ts`: `loadConfig(env: Record<string, string | undefined>): Outcome<Config>` (M1-S1-T01)
  - `systemClock` in `src/clock.ts`: `systemClock(): Clock` (M1-S1-T01)
  - `createRouter` in `src/http/router.ts`: `createRouter(): Router` (M1-S1-T03)
  - `createServer` in `src/main.ts`: `createServer(config: Config, router: Router, readiness: Readiness): { listen(port: number): Promise<void>; stop(): Promise<void> }` (M1-S1-T03)
  - `openRecordStore` in `src/store/records.ts`: `openRecordStore(dir: string, dataKey: CryptoKey): Promise<Outcome<RecordStore>>` (M1-S1-T02)
  - `createIssuerKeys` in `src/auth/issuer.ts`: `createIssuerKeys(issuer: string, fetchFn: typeof fetch, clock: Clock, readiness: Readiness): IssuerKeys` (M1-S1-T04)
  - `createTokenCheck` in `src/auth/tokens.ts`: `createTokenCheck(config: Config, keys: IssuerKeys, clock: Clock): TokenCheck` (M1-S1-T05)
  - `createTestIssuer` in `tests/fixtures/issuer.ts`: `createTestIssuer(clock: Clock): Promise<TestIssuer>` (M1-S1-T05)
  - `createProofCheck` in `src/auth/dpop.ts`: `createProofCheck(check: TokenCheck, clock: Clock): ProofCheck` (M1-S1-T06)

**Goal.** An operator signs its requests, and the gateway keeps the revocation of an account until an operator removes it. Every route and every session asks the revocation store. A script shows token, proof and operator checks.

**Steps**
1. Create `src/auth/operator.ts` with `verifyOperatorRequest`. The signature covers the method, the target and the digest of the body, and the headers carry the key identifier, the nonce and the time.
2. A signature that does not cover the method, the target or the body digest gives `failure("signature", "The signature of the operator does not cover the request.")`.
3. A signature that is older than 60 seconds or a nonce that was used before gives `failure("stale", "The signature of the operator is not fresh.")`.
4. Create `src/store/revocations.ts` with `RevocationStore`, `openRevocationStore` and `revocationRoutes`. A revocation is a record of the kind `revocation` with the account as its identifier.
5. `revocationRoutes` answers `POST` and `DELETE` on `/v1/accounts/{account}/revocation`, and a request without a valid operator credential gets status 401.
6. The revocation store is the only source of the check of a revoked account, and every route and every session asks it.
7. Create `scripts/demo-m1-s1.ts` with `runGatewayAuthDemo`. The script starts a test issuer and the gateway, then checks one token and one proof.
8. The script sends one signed revocation through `revocationRoutes`, prints `token accepted for account a1`, `proof accepted for account a1` and `account a1 revoked`, then stops the gateway.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GTW-27: a revocation is accepted only at its path and method` | `tests/revocations.test.ts` | A `GET` request to `/v1/accounts/a1/revocation` gives status `405` and a `POST` request to `/v1/revocation` gives status `404`. |
| `GTW-28: a revocation without an operator credential gives 401` | same | A `POST` request without the signature headers gives status `401`. |
| `GTW-29: a revocation stays until an operator removes it` | same | After a `POST` the store holds the revocation of `a1`, and after a `DELETE` it holds none. |
| `GTW-30: a revoked account is refused everywhere` | same | After a revocation of `a1`, `isRevoked` gives true for `a1` and false for `a2`, and the routes of the other cards ask the same store. |
| `GTW-31: a signature that does not cover the request is refused` | `tests/operator.test.ts` | A signature over another target gives a failure with the reason `signature`. |
| `GTW-32: a stale signature or a used nonce is refused` | same | A signature that is 61 seconds old gives the reason `stale`, and a repeated nonce gives the reason `stale`. |

**Acceptance**

```sh
bun test tests/operator.test.ts tests/revocations.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/auth/operator.ts` keeps no private key of an operator.
- [ ] The list of used nonces is in memory and holds no entry that is older than 60 seconds.
- [ ] `scripts/demo-m1-s1.ts` reads no credential of a real issuer.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/config.test.ts tests/clock.test.ts tests/store.test.ts tests/devices.test.ts tests/queue.test.ts tests/logger.test.ts tests/router.test.ts tests/answers.test.ts tests/issuer.test.ts tests/tokens.test.ts tests/dpop.test.ts tests/operator.test.ts tests/revocations.test.ts
```

Expected: exit code 0; `39 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches token, proof and revocation checks.

```sh
bun run scripts/demo-m1-s1.ts
```

Expected: `token accepted for account a1`, `proof accepted for account a1` and `account a1 revoked`

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M1-S1-T01 | none | The project setup, the result type and the configuration need no skill. |
| M1-S1-T02 | none | The store and the log module are plain modules over the file system. |
| M1-S1-T03 | none | The router uses the HTTP objects of the runtime. |
| M1-S1-T04 | none | The keys of the issuer use the built-in fetch and cryptography. |
| M1-S1-T05 | none | The token check uses the built-in cryptography of the runtime. |
| M1-S1-T06 | none | The proof of possession is a plain function over the request. |
| M1-S1-T07 | none | The operator signature is a plain function over the request. |
