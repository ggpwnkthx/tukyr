# M1-S2 Sessions and devices

Milestone: M1 gateway
Sprint: M1-S2
Depends on: M1-S1
Requirements: GTW 14-15; SES 1-2, 4-7, 23-41; PSH 1-10, 12-13, 15-16
Specifications: docs/specs/gateway/gateway.md, docs/specs/session/session.md, docs/specs/push/push.md, docs/specs/messaging/messaging.md
Tasks: 8
New dependencies: none

## Goal

A member opens a bounded session that receives a heartbeat.
A client, a notifier and a tokenless device register, and a removed device leaves no pending event.
A script shows a session, a registration, a removal and the stop of the gateway.

## Prerequisites

Each card starts after its own dependencies. The M1-S1 acceptance gate must pass before this sprint completes.

```sh
bun run check
```

Expected: exit code 0

## Deliveries

- D1: A member opens a session that receives a heartbeat, and each limit closes it with its code (M1-S2-T01, M1-S2-T02, M1-S2-T03, M1-S2-T04)
- D2: A client, a notifier and a tokenless device register (M1-S2-T05, M1-S2-T06)
- D3: A removed device leaves no session and no pending event (M1-S2-T07)
- D4: The gateway stops in order, and the demonstration script shows the sprint (M1-S2-T08)

## Tasks

### M1-S2-T01 Open a session and authenticate its first frame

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

### M1-S2-T02 Bind a session to its member and keep the registry

- Size: medium
- Depends on: M1-S1-T02, M1-S1-T07, M1-S2-T01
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
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S2-T01)
  - `acceptSession` in `src/session/handshake.ts`: `acceptSession(request: Request, config: Config, clock: Clock): Promise<Outcome<Session>>` (M1-S2-T01)
  - `authenticateSession` in `src/session/handshake.ts`: `authenticateSession(session: Session, frame: object, config: Config, keys: IssuerKeys, clock: Clock, devices: DeviceStore): Promise<Outcome<Session>>` (M1-S2-T01)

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

### M1-S2-T03 Keep the token and the limits of a session

- Size: medium
- Depends on: M1-S2-T01, M1-S2-T02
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
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S2-T01)
  - `SessionRegistry` in `src/session/registry.ts`: `interface SessionRegistry { add(session: Session): void; ofDevice(account: string, deviceId: string): Session[]; ofAccount(account: string): Session[]; remove(session: Session): void }` (M1-S2-T02)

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

### M1-S2-T04 Validate the frames of a session and send the heartbeat

- Size: medium
- Depends on: M1-S2-T01
- Implements: SES-34, SES-35, SES-36, SES-40, SES-41
- Read: docs/specs/session/session.md section 4.6 "The frames of a session"; docs/specs/session/session.md section 4.7 "The heartbeat"
- Files: create `src/session/frames.ts`; create `src/session/heartbeat.ts`; create `tests/frames.test.ts`; create `tests/heartbeat.test.ts`
- Gives:
  - `parseFrame` in `src/session/frames.ts`: `parseFrame(text: string, limits: SessionLimits): Outcome<{ type: string; fields: Record<string, unknown> }>`
  - `Heartbeat` in `src/session/heartbeat.ts`: `interface Heartbeat { stop(): void }`
  - `startHeartbeat` in `src/session/heartbeat.ts`: `startHeartbeat(session: Session, clock: Clock, config: Config): Heartbeat`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S2-T01)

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

### M1-S2-T05 Register a device and answer its kind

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

### M1-S2-T06 Isolate a tokenless device from every other device

- Size: medium
- Depends on: M1-S2-T05
- Implements: PSH-13, PSH-15, PSH-16
- Read: docs/specs/push/push.md section 4.3 "Tokenless devices"; docs/build/conventions.md section 5 "Valid device fixtures"
- Files: change `src/push/devices.ts`; create `tests/tokenless.test.ts`
- Gives:
  - `tokenlessRecord` in `src/push/devices.ts`: `tokenlessRecord(account: string, deviceId: string): DeviceRecord`
- Uses:
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }` (M1-S1-T02)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `registerDevice` in `src/push/devices.ts`: `registerDevice(router: Router, store: DeviceStore, check: TokenCheck, proof: ProofCheck, config: Config, records: RecordStore): void` (M1-S2-T05)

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

### M1-S2-T07 Remove a device with its sessions and its pending events

- Size: medium
- Depends on: M1-S2-T02, M1-S2-T05, M1-S2-T06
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
  - `SessionRegistry` in `src/session/registry.ts`: `interface SessionRegistry { add(session: Session): void; ofDevice(account: string, deviceId: string): Session[]; ofAccount(account: string): Session[]; remove(session: Session): void }` (M1-S2-T02)
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>` (M1-S1-T02)
  - `closeSessionsOfDevice` in `src/session/registry.ts`: `closeSessionsOfDevice(registry: SessionRegistry, account: string, deviceId: string): number` (M1-S2-T02)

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

### M1-S2-T08 Stop the gateway in order and show the sprint

- Size: medium
- Depends on: M1-S2-T02, M1-S2-T05, M1-S2-T07
- Implements: GTW-14, GTW-15
- Read: docs/specs/gateway/gateway.md section 4.5 "The shutdown of the gateway"; docs/specs/push/push.md section 4.1 "Device registration"; docs/build/conventions.md section 1 "The check command"
- Files: change `src/main.ts`; create `scripts/demo-m1-s2.ts`; create `tests/shutdown.test.ts`
- Gives:
  - `stopGateway` in `src/main.ts`: `stopGateway(server: { stop(): Promise<void> }, registry: SessionRegistry): Promise<Outcome<number>>`
  - `runGatewaySessionDemo` in `scripts/demo-m1-s2.ts`: `runGatewaySessionDemo(): Promise<void>`
- Uses:
  - `createServer` in `src/main.ts`: `createServer(config: Config, router: Router, readiness: Readiness): { listen(port: number): Promise<void>; stop(): Promise<void> }` (M1-S1-T03)
  - `loadConfig` in `src/config.ts`: `loadConfig(env: Record<string, string | undefined>): Outcome<Config>` (M1-S1-T01)
  - `systemClock` in `src/clock.ts`: `systemClock(): Clock` (M1-S1-T01)
  - `createRouter` in `src/http/router.ts`: `createRouter(): Router` (M1-S1-T03)
  - `openRecordStore` in `src/store/records.ts`: `openRecordStore(dir: string, dataKey: CryptoKey): Promise<Outcome<RecordStore>>` (M1-S1-T02)
  - `openDeviceStore` in `src/store/devices.ts`: `openDeviceStore(records: RecordStore, dataKey: CryptoKey): Promise<Outcome<DeviceStore>>` (M1-S1-T02)
  - `registerDevice` in `src/push/devices.ts`: `registerDevice(router: Router, store: DeviceStore, check: TokenCheck, proof: ProofCheck, config: Config, records: RecordStore): void` (M1-S2-T05)
  - `acceptSession` in `src/session/handshake.ts`: `acceptSession(request: Request, config: Config, clock: Clock): Promise<Outcome<Session>>` (M1-S2-T01)
  - `authenticateSession` in `src/session/handshake.ts`: `authenticateSession(session: Session, frame: object, config: Config, keys: IssuerKeys, clock: Clock, devices: DeviceStore): Promise<Outcome<Session>>` (M1-S2-T01)
  - `createTestIssuer` in `tests/fixtures/issuer.ts`: `createTestIssuer(clock: Clock): Promise<TestIssuer>` (M1-S1-T05)
  - `createSessionRegistry` in `src/session/registry.ts`: `createSessionRegistry(): SessionRegistry` (M1-S2-T02)
  - `removeDevice` in `src/push/devices.ts`: `removeDevice(router: Router, store: DeviceStore, check: TokenCheck, proof: ProofCheck, registry: SessionRegistry, records: RecordStore): void` (M1-S2-T07)

**Goal.** A stop signal finishes the requests that are in flight and closes every open session. A script shows a session, a registration, a removal and the stop of the gateway.

**Steps**
1. Add `stopGateway` to `src/main.ts`. On a stop signal it accepts no new request, finishes the in-flight requests and closes every open session with code 1012.
2. `stopGateway` returns the number of closed sessions after the in-flight requests are done.
3. Create `scripts/demo-m1-s2.ts` with `runGatewaySessionDemo`. The script reads the configuration with `loadConfig`, builds the router with `createRouter` and starts the gateway with `createServer`.
4. The script creates a test issuer with `createTestIssuer`, registers device `d1` for account `a1` with `registerDevice` and opens a session with `acceptSession` and `authenticateSession`.
5. The script removes `d1` with `removeDevice` and confirms that no session and no pending event of `d1` remains.
6. The script prints `session opened for account a1`, `device d1 registered`, `device d1 removed` and `gateway stopped`, then calls `stopGateway`.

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
- [ ] `scripts/demo-m1-s2.ts` reads no credential of a real issuer.
- [ ] `stopGateway` leaves no open timer.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/handshake.test.ts tests/registry.test.ts tests/limits.test.ts tests/frames.test.ts tests/heartbeat.test.ts tests/device-registration.test.ts tests/tokenless.test.ts tests/device-removal.test.ts tests/shutdown.test.ts
```

Expected: exit code 0; `40 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches a session, a registration, a removal and the stop.

```sh
bun run scripts/demo-m1-s2.ts
```

Expected: `session opened for account a1`, `device d1 registered`, `device d1 removed` and `gateway stopped`

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M1-S2-T01 | none | The handshake uses the WebSocket objects of the runtime. |
| M1-S2-T02 | none | The registry is a plain module over the sessions. |
| M1-S2-T03 | none | The limits are plain counters over the clock. |
| M1-S2-T04 | none | The frames and the heartbeat are plain modules over the session. |
| M1-S2-T05 | none | The registration is a plain module over the store and the router. |
| M1-S2-T06 | none | The isolation of a tokenless device is a plain record. |
| M1-S2-T07 | none | The removal is a plain module over the store and the registry. |
| M1-S2-T08 | none | The stop and the demonstration script need no skill. |
