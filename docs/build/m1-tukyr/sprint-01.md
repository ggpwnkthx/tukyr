# M1-S1 The gateway, the sessions and the devices

Milestone: M1 tukyr
Sprint: M1-S1
Depends on: none
Requirements: GTW 1-11, 14-17, 21-23, 27-38; SES 1-2, 4-41; PSH 1-13, 15-16
Specifications: docs/specs/gateway/gateway.md, docs/specs/session/session.md, docs/specs/push/push.md
Tasks: 15
New dependencies: typescript (type check), @types/bun (types of the runtime)

## Goal

The gateway starts from its environment, checks the connection token of a member and opens a session.
A client, a notifier and a tokenless device register, and a removed device leaves no pending event.
A script shows a session, a registration and the stop of the gateway.

## Prerequisites

Bun is installed, and the repository has no source file.

```sh
bun --version
```

Expected: exit code 0

## Deliveries

- D1: A gateway starts from the environment and answers its health paths (M1-S1-T01, M1-S1-T03, M1-S1-T04)
- D2: A request with a valid connection token and proof of possession passes the check, and each invalid token is refused (M1-S1-T05, M1-S1-T06)
- D3: A member opens a session that receives a heartbeat, and each limit closes a session with its code (M1-S1-T08, M1-S1-T09, M1-S1-T10, M1-S1-T11)
- D4: A client, a notifier and a tokenless device register, and a removed device leaves no pending event (M1-S1-T02, M1-S1-T12, M1-S1-T13, M1-S1-T14)
- D5: A signed operator request revokes an account, and the demonstration script shows a session and a registration (M1-S1-T07, M1-S1-T15)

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
- Depends on: M1-S1-T01, M1-S1-T02, M1-S1-T03
- Implements: GTW-27, GTW-28, GTW-29, GTW-30, GTW-31, GTW-32
- Read: docs/specs/gateway/gateway.md section 4.8 "The revocation of an account"; docs/build/conventions.md section 6 "Simulated and real checks"
- Files: create `src/auth/operator.ts`; create `src/store/revocations.ts`; create `tests/operator.test.ts`; create `tests/revocations.test.ts`
- Gives:
  - `verifyOperatorRequest` in `src/auth/operator.ts`: `verifyOperatorRequest(request: Request, body: string, config: Config, clock: Clock, nonces: Set<string>): Promise<Outcome<string>>`
  - `RevocationStore` in `src/store/revocations.ts`: `interface RevocationStore { add(account: string): Promise<Outcome<void>>; remove(account: string): Promise<Outcome<void>>; isRevoked(account: string): Promise<Outcome<boolean>> }`
  - `openRevocationStore` in `src/store/revocations.ts`: `openRevocationStore(records: RecordStore): Promise<Outcome<RevocationStore>>`
  - `revocationRoutes` in `src/store/revocations.ts`: `revocationRoutes(router: Router, store: RevocationStore, config: Config, clock: Clock): void`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** An operator signs its requests, and the gateway keeps the revocation of an account until an operator removes it. Every route and every session asks the revocation store.

**Steps**
1. Create `src/auth/operator.ts` with `verifyOperatorRequest`. The signature covers the method, the target and the digest of the body, and the headers carry the key identifier, the nonce and the time.
2. A signature that does not cover the method, the target or the body digest gives `failure("signature", "The signature of the operator does not cover the request.")`.
3. A signature that is older than 60 seconds or a nonce that was used before gives `failure("stale", "The signature of the operator is not fresh.")`.
4. Create `src/store/revocations.ts` with `RevocationStore`, `openRevocationStore` and `revocationRoutes`. A revocation is a record of the kind `revocation` with the account as its identifier.
5. `revocationRoutes` answers `POST` and `DELETE` on `/v1/accounts/{account}/revocation`, and a request without a valid operator credential gets status 401.
6. The revocation store is the only source of the check of a revoked account, and every route and every session asks it.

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

### M1-S1-T08 Open a session and authenticate its first frame

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T02, M1-S1-T05
- Implements: SES-1, SES-2, SES-4, SES-5, SES-6, SES-7
- Read: docs/specs/session/session.md section 4.1 "The handshake"; docs/specs/session/session.md section 4.2 "Authentication of a session"
- Files: create `src/session/handshake.ts`; create `tests/handshake.test.ts`
- Gives:
  - `SessionState` in `src/session/handshake.ts`: `type SessionState = "waiting" | "open" | "closed"`
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }`
  - `acceptSession` in `src/session/handshake.ts`: `acceptSession(request: Request, config: Config, clock: Clock): Promise<Outcome<Session>>`
  - `authenticateSession` in `src/session/handshake.ts`: `authenticateSession(session: Session, frame: object, config: Config, keys: IssuerKeys, clock: Clock, devices: DeviceStore): Promise<Outcome<Session>>`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `verifyToken` in `src/auth/tokens.ts`: `verifyToken(token: string, config: Config, keys: IssuerKeys, clock: Clock): Promise<Outcome<TokenClaims>>` (M1-S1-T05)

**Goal.** A member opens a session with an upgrade request, and the gateway accepts the connection token in the first frame. Each failed check closes the session with its code.

**Steps**
1. Create `src/session/handshake.ts` with `SessionState`, `Session`, `acceptSession` and `authenticateSession`. `acceptSession` accepts only an upgrade request to `/v1/connect` on an encrypted connection.
2. A request to another path or without the upgrade header gives `failure("bad_request", "The session request is not an upgrade of /v1/connect.")`.
3. An `Origin` header that is not in the allowlist gives `failure("forbidden", "The origin of the session is not permitted.")`. A request without an `Origin` header is accepted.
4. `acceptSession` does not negotiate the extension `permessage-deflate`, and its answer has no `Sec-WebSocket-Extensions` header.
5. `authenticateSession` accepts an `authenticate` frame only as the first frame. A frame of another type before it gives `failure("protocol", "The first frame of a session must be an authenticate frame.")`.
6. The first frame must arrive in 5 seconds, and a late frame gives `failure("timeout", "The authenticate frame did not arrive in time.")`.
7. `authenticateSession` calls `verifyToken` and binds the session to the account of the token and to the device of the frame.
8. The close code of a failure is `4408` for `timeout`, `4400` for `protocol`, `4401` for a failure of the token and `4403` for a failure of the member.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `SES-1: a session is accepted only at /v1/connect` | `tests/handshake.test.ts` | An upgrade request to `/v1/socket` gives a failure with the reason `bad_request`, and an upgrade request to `/v1/connect` on an encrypted connection gives a session in the state `waiting`. |
| `SES-2: an origin outside the allowlist is refused` | same | An upgrade request with the origin `https://other.example` gives a failure with the reason `forbidden`. |
| `SES-4: permessage-deflate is not negotiated` | same | The answer of an upgrade request with the header `Sec-WebSocket-Extensions: permessage-deflate` has no `Sec-WebSocket-Extensions` header. |
| `SES-5: the authenticate frame is the first frame` | same | A `publish` frame before the `authenticate` frame gives a failure with the reason `protocol` and closes the session with code `4400`. |
| `SES-6: a late first frame closes the session` | same | With the clock advanced by 6 seconds, the `authenticate` frame gives a failure with the reason `timeout` and closes the session with code `4408`. |
| `SES-7: a frame before authentication is refused` | same | A `heartbeat` frame before the `authenticate` frame gives a failure with the reason `protocol`. |

**Acceptance**

```sh
bun test tests/handshake.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/session/handshake.ts` keeps no connection token after the authentication.
- [ ] A session sends no frame before its state is `open`.

### M1-S1-T09 Bind a session to its member and keep the registry

- Size: medium
- Depends on: M1-S1-T02, M1-S1-T07, M1-S1-T08
- Implements: SES-23, SES-24, SES-25, SES-26, SES-27, SES-30, SES-31
- Read: docs/specs/session/session.md section 4.4 "The binding of a session"; docs/specs/messaging/messaging.md section 4.3 "The publish policy"
- Files: create `src/session/registry.ts`; change `src/session/handshake.ts`; create `tests/registry.test.ts`
- Gives:
  - `SessionRegistry` in `src/session/registry.ts`: `interface SessionRegistry { add(session: Session): void; ofDevice(account: string, deviceId: string): Session[]; ofAccount(account: string): Session[]; remove(session: Session): void }`
  - `createSessionRegistry` in `src/session/registry.ts`: `createSessionRegistry(): SessionRegistry`
  - `closeSessionsOfDevice` in `src/session/registry.ts`: `closeSessionsOfDevice(registry: SessionRegistry, account: string, deviceId: string): number`
  - `closeSessionsOfAccount` in `src/session/registry.ts`: `closeSessionsOfAccount(registry: SessionRegistry, account: string): number`
  - `sessionRoutes` in `src/session/registry.ts`: `sessionRoutes(router: Router, config: Config, devices: DeviceStore, revocations: RevocationStore, keys: IssuerKeys, clock: Clock, registry: SessionRegistry): void`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)
  - `acceptSession` in `src/session/handshake.ts`: `acceptSession(request: Request, config: Config, clock: Clock): Promise<Outcome<Session>>` (M1-S1-T08)
  - `authenticateSession` in `src/session/handshake.ts`: `authenticateSession(session: Session, frame: object, config: Config, keys: IssuerKeys, clock: Clock, devices: DeviceStore): Promise<Outcome<Session>>` (M1-S1-T08)

**Goal.** An open session belongs to one account and one member. The registry closes the sessions of a removed device and of a revoked account.

**Steps**
1. Create `src/session/registry.ts` with `SessionRegistry`, `createSessionRegistry`, `closeSessionsOfDevice`, `closeSessionsOfAccount` and `sessionRoutes`. The registry keeps the open sessions of each account and of each device.
2. An `authenticate` frame that names a device of another account closes the session with code 4403, because the registry reads the device store.
3. A session without a device binds to the service of the token, and it closes with code 4403 unless the publish policy has a rule for its subject.
4. An `authenticate` frame that names a notifier closes the session with code 4403, because a notifier holds no key.
5. `closeSessionsOfDevice` closes every open session of a device with code 4403, and `closeSessionsOfAccount` closes every open session of an account with code 4403.
6. `sessionRoutes` adds the route of `/v1/connect` to the router, and it calls `acceptSession` and `authenticateSession`.
7. A session of a revoked account closes with code 4403, because the registry reads the revocation store.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `SES-23: a session is bound to its account and device` | `tests/registry.test.ts` | After an `authenticate` frame for device `d1` of account `a1`, the session in the registry has the account `a1` and the member `d1`. |
| `SES-24: a device of another account closes the session` | same | An `authenticate` frame for device `d2` of account `a2` with the token of `a1` closes the session with code `4403`. |
| `SES-25: a session without a device binds to its service` | same | An `authenticate` frame without a device gives a session with the member `service:p1`. |
| `SES-26: a service without a rule closes the session` | same | With an empty publish policy, a session without a device closes with code `4403`. |
| `SES-27: a notifier cannot open a session` | same | An `authenticate` frame for a notifier closes the session with code `4403`. |
| `SES-30: a removed device loses its sessions` | same | After `closeSessionsOfDevice`, the registry holds no open session of `d1` and each session was closed with code `4403`. |
| `SES-31: a revoked account loses its sessions` | same | After a revocation of `a1`, `closeSessionsOfAccount` closes each open session of `a1` with code `4403`. |

**Acceptance**

```sh
bun test tests/registry.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The registry keeps no connection token.
- [ ] `sessionRoutes` adds no route besides `/v1/connect`.

### M1-S1-T10 Keep the token and the limits of a session

- Size: medium
- Depends on: M1-S1-T08, M1-S1-T09
- Implements: SES-28, SES-29, SES-32, SES-33, SES-37, SES-38, SES-39
- Read: docs/specs/session/session.md section 4.5 "The limits of a session"; docs/specs/session/session.md section 4.4 "The binding of a session"
- Files: create `src/session/limits.ts`; change `src/session/handshake.ts`; change `src/session/registry.ts`; create `tests/limits.test.ts`
- Gives:
  - `SessionLimits` in `src/session/limits.ts`: `interface SessionLimits { maxSessionsPerAccount: number; framesPerMinute: number; maxFrameBytes: number; maxUnsentBytes: number }`
  - `checkFrameRate` in `src/session/limits.ts`: `checkFrameRate(session: Session, limits: SessionLimits, clock: Clock, kind: string): Outcome<void>`
  - `countOpenSessions` in `src/session/registry.ts`: `countOpenSessions(registry: SessionRegistry, account: string): number`
  - `replaceToken` in `src/session/registry.ts`: `replaceToken(registry: SessionRegistry, session: Session, claims: TokenClaims): Outcome<Session>`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)
  - `SessionRegistry` in `src/session/registry.ts`: `interface SessionRegistry { add(session: Session): void; ofDevice(account: string, deviceId: string): Session[]; ofAccount(account: string): Session[]; remove(session: Session): void }` (M1-S1-T09)

**Goal.** An open session follows the lifetime of its token and the limits of the gateway. A new token for the same member replaces the old one.

**Steps**
1. Create `src/session/limits.ts` with `SessionLimits` and `checkFrameRate`. The limits are `maxSessionsPerAccount`, `framesPerMinute`, `maxFrameBytes` and `maxUnsentBytes`.
2. An open session closes with code 4401 when its connection token expires, because the registry compares the expiry time with the clock.
3. `replaceToken` accepts a new `authenticate` frame for the same member and replaces the token of the session. A frame for another member or with an invalid token closes the session with code 4401.
4. `countOpenSessions` gives the number of open sessions of an account, and a new session of an account with 10 open sessions closes with code 4429.
5. `checkFrameRate` counts the frames of a session in one minute, and a session above 120 frames closes with code 4429. A receipt and a heartbeat acknowledgement do not count.
6. A session whose unsent data exceeds 1 MiB closes with code 1013.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `SES-28: an expired token closes the session` | `tests/limits.test.ts` | With the clock advanced past the expiry time, the session closes with code `4401`. |
| `SES-29: a new token for the same member replaces the token` | same | After a second `authenticate` frame for `d1`, the session stays open and holds the second token. |
| `SES-32: a frame for another member closes the session` | same | A second `authenticate` frame for `d2` closes the session with code `4401`. |
| `SES-33: an account with ten sessions refuses a new session` | same | With 10 open sessions of `a1`, a new session of `a1` closes with code `4429`. |
| `SES-37: a session above 120 frames closes` | same | After 121 frames in one minute, the session closes with code `4429`. |
| `SES-38: a receipt and a heartbeat do not count` | same | 121 receipts and heartbeat acknowledgements in one minute keep the session open. |
| `SES-39: unsent data above 1 MiB closes the session` | same | With 1048577 bytes of unsent data, the session closes with code `1013`. |

**Acceptance**

```sh
bun test tests/limits.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/session/limits.ts` keeps no state of a session after the session closes.
- [ ] The frame counter of a session starts at the first frame after the authentication.

### M1-S1-T11 Validate the frames of a session and send the heartbeat

- Size: medium
- Depends on: M1-S1-T08
- Implements: SES-34, SES-35, SES-36, SES-40, SES-41
- Read: docs/specs/session/session.md section 4.6 "The frames of a session"; docs/specs/session/session.md section 4.7 "The heartbeat"
- Files: create `src/session/frames.ts`; create `src/session/heartbeat.ts`; create `tests/frames.test.ts`; create `tests/heartbeat.test.ts`
- Gives:
  - `parseFrame` in `src/session/frames.ts`: `parseFrame(text: string, limits: SessionLimits): Outcome<{ type: string; fields: Record<string, unknown> }>`
  - `Heartbeat` in `src/session/heartbeat.ts`: `interface Heartbeat { stop(): void }`
  - `startHeartbeat` in `src/session/heartbeat.ts`: `startHeartbeat(session: Session, clock: Clock, config: Config): Heartbeat`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)

**Goal.** A frame of a session is a JSON object with a type. The gateway closes a session that sends a frame it cannot read, and the heartbeat shows that the session is alive.

**Steps**
1. Create `src/session/frames.ts` with `parseFrame`. A frame is a JSON object with a `type` field, and a frame of more than 64 KiB and at most 1 MiB closes the session with code 4413.
2. A frame that is not a JSON object with a `type` field closes the session with code 4400. A binary frame or a frame of an unknown type closes the session with code 4400.
3. `parseFrame` gives the type and the fields of the frame, and it reads no field outside the frame.
4. Create `src/session/heartbeat.ts` with `Heartbeat` and `startHeartbeat`. The gateway sends a `heartbeat` frame every 30 seconds.
5. A session that does not answer a heartbeat in 45 seconds closes with code 1001, and an answer resets the interval.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `SES-34: a frame above 64 KiB closes the session` | `tests/frames.test.ts` | A frame of 65537 bytes closes the session with code `4413`, and a frame of 64 KiB is accepted. |
| `SES-35: a frame without a type closes the session` | same | A frame `{"a":1}` closes the session with code `4400`. |
| `SES-36: a binary or unknown frame closes the session` | same | A binary frame and a frame of the type `unknown_type` close the session with code `4400`. |
| `SES-40: the gateway sends a heartbeat every 30 seconds` | `tests/heartbeat.test.ts` | With the clock advanced by 30 seconds, the session receives one `heartbeat` frame, and after 60 seconds it receives a second one. |
| `SES-41: a session without an answer closes` | same | With the clock advanced by 46 seconds and no answer, the session closes with code `1001`. |

**Acceptance**

```sh
bun test tests/frames.test.ts tests/heartbeat.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/session/frames.ts` reads no field of an application message.
- [ ] The heartbeat timer of a closed session is cleared.

### M1-S1-T12 Register a device and answer its kind

- Size: medium
- Depends on: M1-S1-T02, M1-S1-T03, M1-S1-T05, M1-S1-T06
- Implements: PSH-1, PSH-2, PSH-3, PSH-4, PSH-5, PSH-6, PSH-10, PSH-12
- Read: docs/specs/push/push.md section 4.1 "Device registration"; docs/specs/push/push.md section 4.2 "The kinds of devices"; docs/build/conventions.md section 5 "Valid device fixtures"
- Files: create `src/push/devices.ts`; create `tests/device-registration.test.ts`
- Gives:
  - `DeviceRegistration` in `src/push/devices.ts`: `interface DeviceRegistration { deviceId: string; platform: string; token: string | null; keyPackages: string[] }`
  - `registerDevice` in `src/push/devices.ts`: `registerDevice(router: Router, store: DeviceStore, check: TokenCheck, proof: ProofCheck, config: Config, records: RecordStore): void`
  - `deviceAnswer` in `src/push/devices.ts`: `deviceAnswer(status: number, kind: string, deviceId: string): Response`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }` (M1-S1-T03)
  - `TokenCheck` in `src/auth/tokens.ts`: `type TokenCheck = (request: Request) => Promise<Outcome<TokenClaims>>` (M1-S1-T05)
  - `ProofCheck` in `src/auth/dpop.ts`: `type ProofCheck = (request: Request) => Promise<Outcome<void>>` (M1-S1-T06)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }` (M1-S1-T02)
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>` (M1-S1-T02)

**Goal.** A client registers a device with its platform, its token and its key packages. A token that belongs to another account removes that device and its pending events.

**Steps**
1. Create `src/push/devices.ts` with `DeviceRegistration`, `registerDevice` and `deviceAnswer`. The function `registerDevice` adds the route `POST /v1/devices` to the router.
2. A request without a valid connection token or without a valid proof of possession gets status 401. A body whose device identifier, platform or token is not valid gets status 400.
3. A registration with a new device identifier gets status 201, and a registration with a known device identifier gets status 200 and replaces the token of the device.
4. A registration whose token belongs to a device of another account removes that device from the other account, and `removePendingEventsOfDevice` removes its pending events.
5. A registration with key packages answers the kind `client`, and a registration without key packages answers the kind `notifier`. A platform without a configured adapter gets status 400.
6. `deviceAnswer` sends the status, the kind and the device identifier as one JSON object.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-1: a registration is accepted only at its path and method` | `tests/device-registration.test.ts` | A `GET` request to `/v1/devices` gives status `405` and a `POST` request to `/v1/device` gives status `404`. |
| `PSH-2: a registration without a token gets 401` | same | A `POST` request without an `Authorization` header gives status `401`. |
| `PSH-3: an invalid platform gets 400` | same | A registration with the platform `sms` gives status `400`. |
| `PSH-4 PSH-5: a new device gets 201 and a known device gets 200` | same | The first registration of `d1` gives status `201`, the second registration of `d1` with another token gives status `200`, and the record of `d1` holds the second token. |
| `PSH-6: a token of another account removes that device` | same | After the registration of `d2` for `a2` with the token of `d1`, the record of `a1` holds no device `d1` and the queue holds no pending event of `d1`. |
| `PSH-10: the kind follows the key packages` | same | A registration with key packages answers the kind `client`, and a registration without key packages answers the kind `notifier`. |
| `PSH-12: a platform without an adapter gets 400` | same | With no adapter for the platform `fcm`, a registration with that platform gives status `400`. |

**Acceptance**

```sh
bun test tests/device-registration.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/push/devices.ts` writes no device token to a log.
- [ ] The answer of a registration holds no field besides the status, the kind and the device identifier.

### M1-S1-T13 Isolate a tokenless device from every other device

- Size: medium
- Depends on: M1-S1-T12
- Implements: PSH-13, PSH-15, PSH-16
- Read: docs/specs/push/push.md section 4.3 "Tokenless devices"; docs/build/conventions.md section 5 "Valid device fixtures"
- Files: change `src/push/devices.ts`; create `tests/tokenless.test.ts`
- Gives:
  - `tokenlessRecord` in `src/push/devices.ts`: `tokenlessRecord(account: string, deviceId: string): DeviceRecord`
- Uses:
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }` (M1-S1-T02)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `registerDevice` in `src/push/devices.ts`: `registerDevice(router: Router, store: DeviceStore, check: TokenCheck, proof: ProofCheck, config: Config, records: RecordStore): void` (M1-S1-T12)

**Goal.** A device without a device token is a device of its account and of nothing else. A missing token never matches a device of another account.

**Steps**
1. Add `tokenlessRecord` to `src/push/devices.ts`. A registration with the platform `none` and no token is accepted, and `registerDevice` stores the record of `tokenlessRecord`.
2. The record of a tokenless device holds no device token, and the sealed form of the record holds no empty token.
3. A registration of a tokenless device removes no device of another account and replaces no device token of another device.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-13 PSH-16: a tokenless device registers without a token` | `tests/tokenless.test.ts` | A registration with the platform `none` and no token gives status `201`, and the record of the device holds no token. |
| `PSH-15: a tokenless registration removes no device of another account` | same | After a registration of `d2` for `a2` with the platform `none`, the record of `a1` still holds device `d1` with its subscription. |
| `PSH-15: a tokenless registration replaces no token of another device` | same | After the registration of a tokenless device `d3` for `a1`, the record of `d1` holds its own token. |

**Acceptance**

```sh
bun test tests/tokenless.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `tokenlessRecord` holds no field that a device token can fill.
- [ ] The check of the platform `none` reads no allowlist of endpoints.

### M1-S1-T14 Remove a device with its sessions and its pending events

- Size: medium
- Depends on: M1-S1-T09, M1-S1-T12
- Implements: PSH-7, PSH-8, PSH-9
- Read: docs/specs/push/push.md section 4.1 "Device registration"; docs/specs/messaging/messaging.md section 4.7 "The queue"
- Files: change `src/push/devices.ts`; create `tests/device-removal.test.ts`
- Gives:
  - `removeDevice` in `src/push/devices.ts`: `removeDevice(router: Router, store: DeviceStore, check: TokenCheck, proof: ProofCheck, registry: SessionRegistry, records: RecordStore): void`
- Uses:
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }` (M1-S1-T03)
  - `TokenCheck` in `src/auth/tokens.ts`: `type TokenCheck = (request: Request) => Promise<Outcome<TokenClaims>>` (M1-S1-T05)
  - `ProofCheck` in `src/auth/dpop.ts`: `type ProofCheck = (request: Request) => Promise<Outcome<void>>` (M1-S1-T06)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `SessionRegistry` in `src/session/registry.ts`: `interface SessionRegistry { add(session: Session): void; ofDevice(account: string, deviceId: string): Session[]; ofAccount(account: string): Session[]; remove(session: Session): void }` (M1-S1-T09)
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>` (M1-S1-T02)
  - `closeSessionsOfDevice` in `src/session/registry.ts`: `closeSessionsOfDevice(registry: SessionRegistry, account: string, deviceId: string): number` (M1-S1-T09)

**Goal.** A removal takes the record, the sessions and the pending events of a device. The route is the only place that removes a device.

**Steps**
1. Add `removeDevice` to `src/push/devices.ts`. The function adds the route `DELETE /v1/devices/{device_id}` to the router.
2. A removal of an unknown device gets status 404, and a removal without a valid connection token or proof of possession gets status 401.
3. `removeDevice` removes the record of the device, then calls `closeSessionsOfDevice` and `removePendingEventsOfDevice`.
4. The answer of a removal is status 200 with an empty body.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-7: a removal is accepted only at its path and method` | `tests/device-removal.test.ts` | A `POST` request to `/v1/devices/d1` gives status `405`. |
| `PSH-8: a removal of an unknown device gets 404` | same | A `DELETE` request to `/v1/devices/unknown` gives status `404`. |
| `PSH-9: a removed device leaves no pending event` | same | After a message to `d1` without a session and a `DELETE` request to `/v1/devices/d1`, the answer has status `200`, the queue holds no pending event of `d1` and the registry holds no session of `d1`. |

**Acceptance**

```sh
bun test tests/device-removal.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `removeDevice` is the only route that removes a record of a device.
- [ ] The removal closes the sessions before it answers.

### M1-S1-T15 Stop the gateway in order and show the sprint

- Size: medium
- Depends on: M1-S1-T09, M1-S1-T12
- Implements: GTW-14, GTW-15
- Read: docs/specs/gateway/gateway.md section 4.5 "The shutdown of the gateway"; docs/build/conventions.md section 1 "The check command"
- Files: change `src/main.ts`; create `scripts/demo-s1.ts`; create `tests/shutdown.test.ts`
- Gives:
  - `stopGateway` in `src/main.ts`: `stopGateway(server: { stop(): Promise<void> }, registry: SessionRegistry): Promise<Outcome<number>>`
- Uses:
  - `createServer` in `src/main.ts`: `createServer(config: Config, router: Router, readiness: Readiness): { listen(port: number): Promise<void>; stop(): Promise<void> }` (M1-S1-T03)
  - `loadConfig` in `src/config.ts`: `loadConfig(env: Record<string, string | undefined>): Outcome<Config>` (M1-S1-T01)
  - `systemClock` in `src/clock.ts`: `systemClock(): Clock` (M1-S1-T01)
  - `createRouter` in `src/http/router.ts`: `createRouter(): Router` (M1-S1-T03)
  - `openRecordStore` in `src/store/records.ts`: `openRecordStore(dir: string, dataKey: CryptoKey): Promise<Outcome<RecordStore>>` (M1-S1-T02)
  - `openDeviceStore` in `src/store/devices.ts`: `openDeviceStore(records: RecordStore, dataKey: CryptoKey): Promise<Outcome<DeviceStore>>` (M1-S1-T02)
  - `registerDevice` in `src/push/devices.ts`: `registerDevice(router: Router, store: DeviceStore, check: TokenCheck, proof: ProofCheck, config: Config, records: RecordStore): void` (M1-S1-T12)
  - `acceptSession` in `src/session/handshake.ts`: `acceptSession(request: Request, config: Config, clock: Clock): Promise<Outcome<Session>>` (M1-S1-T08)
  - `authenticateSession` in `src/session/handshake.ts`: `authenticateSession(session: Session, frame: object, config: Config, keys: IssuerKeys, clock: Clock, devices: DeviceStore): Promise<Outcome<Session>>` (M1-S1-T08)
  - `createTestIssuer` in `tests/fixtures/issuer.ts`: `createTestIssuer(clock: Clock): Promise<TestIssuer>` (M1-S1-T05)
  - `createSessionRegistry` in `src/session/registry.ts`: `createSessionRegistry(): SessionRegistry` (M1-S1-T09)

**Goal.** A stop signal finishes the requests that are in flight and closes every open session. A script shows a session, a registration and the stop of the gateway.

**Steps**
1. Add `stopGateway` to `src/main.ts`. On a stop signal it accepts no new request, finishes the in-flight requests and closes every open session with code 1012.
2. `stopGateway` returns the number of closed sessions after the in-flight requests are done.
3. Create `scripts/demo-s1.ts`. The script reads the configuration with `loadConfig`, builds the router with `createRouter` and starts the gateway with `createServer`.
4. The script creates a test issuer with `createTestIssuer`, registers device `d1` for account `a1` with `registerDevice` and opens a session with `acceptSession` and `authenticateSession`.
5. The script prints `session opened for account a1`, `device d1 registered` and `gateway stopped`, and it stops the gateway with `stopGateway`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GTW-14: the in-flight requests finish before the stop` | `tests/shutdown.test.ts` | With one request in flight, `stopGateway` answers that request with status `200` and then stops. |
| `GTW-15: every open session closes with code 1012` | same | With two open sessions, `stopGateway` returns `2` and each session was closed with code `1012`. |

**Acceptance**

```sh
bun test tests/shutdown.test.ts
bun run check
```

Expected: `2 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `scripts/demo-s1.ts` reads no credential of a real issuer.
- [ ] `stopGateway` leaves no open timer.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/config.test.ts tests/clock.test.ts tests/store.test.ts tests/devices.test.ts tests/queue.test.ts tests/logger.test.ts tests/router.test.ts tests/answers.test.ts tests/issuer.test.ts tests/tokens.test.ts tests/dpop.test.ts tests/operator.test.ts tests/revocations.test.ts tests/handshake.test.ts tests/registry.test.ts tests/limits.test.ts tests/frames.test.ts tests/heartbeat.test.ts tests/device-registration.test.ts tests/tokenless.test.ts tests/device-removal.test.ts tests/shutdown.test.ts
```

Expected: exit code 0; `79 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches a session, a registration and the stop of the gateway.

```sh
bun run scripts/demo-s1.ts
```

Expected: `session opened for account a1`, `device d1 registered` and `gateway stopped`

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
| M1-S1-T08 | none | The handshake uses the WebSocket objects of the runtime. |
| M1-S1-T09 | none | The registry is a plain module over the sessions. |
| M1-S1-T10 | none | The limits are plain counters over the clock. |
| M1-S1-T11 | none | The frames and the heartbeat are plain modules over the session. |
| M1-S1-T12 | none | The registration is a plain module over the store and the router. |
| M1-S1-T13 | none | The isolation of a tokenless device is a plain record. |
| M1-S1-T14 | none | The removal is a plain module over the store and the registry. |
| M1-S1-T15 | none | The stop and the demonstration script need no skill. |
