# M2-S1 Key packages and groups

Milestone: M2 messaging
Sprint: M2-S1
Depends on: M1-S2
Requirements: GRP 1-27, 31-35; GTW 18
Specifications: docs/specs/groups/groups.md, docs/specs/gateway/gateway.md
Tasks: 6
New dependencies: none

## Goal

Members publish key packages, create groups and change them with commits.
The gateway orders the events of each group and keeps a broken group closed.
A script shows a key package, a group and its first event.

## Prerequisites

Each card starts after its own dependencies. The M1-S2 acceptance gate must pass before this sprint completes.

```sh
bun run check
```

Expected: exit code 0

## Deliveries

- D1: A member publishes key packages, and the gateway checks each one and keeps a pool (M2-S1-T01, M2-S1-T02)
- D2: A member creates a group, and a commit adds and removes members after the key package check (M2-S1-T03, M2-S1-T04, M2-S1-T05)
- D3: The gateway numbers group events, marks a broken group and shows the sprint (M2-S1-T06)

## Tasks

### M2-S1-T01 Accept the key packages of a service

- Size: medium
- Depends on: M1-S1-T02, M1-S1-T03, M1-S1-T05
- Implements: GRP-1, GRP-2, GRP-3, GRP-4
- Read: docs/specs/groups/groups.md section 4.3 "Key packages and credentials"; docs/build/conventions.md section 3 "The layout of the source tree"
- Files: create `src/groups/keypackages.ts`; create `tests/keypackages.test.ts`
- Gives:
  - `KeyPackage` in `src/groups/keypackages.ts`: `interface KeyPackage { id: string; account: string; deviceId: string; leaf: string; signatureKey: string; state: string; taker: string | null }`
  - `KeyPackagePool` in `src/groups/keypackages.ts`: `interface KeyPackagePool { add(item: KeyPackage): Promise<Outcome<void>>; available(account: string): Promise<Outcome<KeyPackage[]>>; taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>; setState(item: KeyPackage): Promise<Outcome<void>> }`
  - `openKeyPackagePool` in `src/groups/keypackages.ts`: `openKeyPackagePool(records: RecordStore): KeyPackagePool`
  - `serviceKeyPackages` in `src/groups/keypackages.ts`: `serviceKeyPackages(router: Router, pool: KeyPackagePool, check: TokenCheck): void`
- Uses:
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)

**Goal.** The gateway accepts the key packages of a service at its own path and keeps them in a pool. A key package that fails a check is refused, and a member holds at most 5 available key packages.

**Steps**
1. Create `src/groups/keypackages.ts` with `KeyPackage`, `KeyPackagePool`, `openKeyPackagePool` and `serviceKeyPackages`. One key package is one record of the kind `key-package`.
2. The function `serviceKeyPackages` adds the route `POST /v1/services/{service}/key-packages`. A request with another method gets status 405 and a request without a valid connection token gets status 401.
3. A key package whose protocol version is not `mls10` or whose cipher suite is not `0x0001` gets `problem(400, "Invalid key package", "The protocol version or the cipher suite is not valid.")`.
4. A key package whose signature does not verify with the signature key of its leaf gets `problem(400, "Invalid key package", "The signature of the key package is not valid.")`.
5. A key package whose leaf credential does not bind the signature key of its leaf gets `problem(403, "Unbound credential", "The credential of the leaf does not bind the signature key.")`.
6. The route counts the key packages of the device in the state `available`. A sixth key package gets `problem(429, "Too many key packages", "The member has 5 available key packages.")`.
7. An accepted key package is stored with the state `available` and with no taker, and the answer has status 201 and an empty body.
8. `openKeyPackagePool` reads the list of an account from the store at every call, so a restart of the gateway keeps the pool.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GRP-1: a key package is accepted only at its path and method` | `tests/keypackages.test.ts` | A `GET` request to `/v1/services/p1/key-packages` gives status `405`, and a `POST` request to `/v1/services/p1/key-package` gives status `404`. |
| `GRP-2: an invalid version, suite or signature gets 400` | same | A key package of the protocol version `mls11` gives status `400`, a key package of the cipher suite `0x0002` gives status `400`, and a key package with a wrong signature gives status `400`. |
| `GRP-3: an unbound credential gets 403` | same | A key package whose leaf credential is the token of another member gives status `403`, and a token without a `cnf.jkt` claim for the leaf gives status `403`. |
| `GRP-4: a sixth key package gets 429` | same | After 5 accepted key packages for device `d1`, the sixth gives status `429` and the pool holds `5` key packages in the state `available`. |
| `GRP-1: a request without a connection token gets 401` | same | A `POST` request to `/v1/services/p1/key-packages` without an `Authorization` header gives status `401`. |

**Acceptance**

```sh
bun test tests/keypackages.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/groups/keypackages.ts` holds no private key of a member.
- [ ] The pool keeps no key package in memory and reads the store at every call.

### M2-S1-T02 Take a key package and answer the directory

- Size: medium
- Depends on: M2-S1-T01
- Implements: GRP-5, GRP-8, GRP-9, GRP-10
- Read: docs/specs/groups/groups.md section 4.3 "Key packages and credentials"; docs/build/conventions.md section 4 "The proposed interfaces"
- Files: change `src/groups/keypackages.ts`; create `tests/keypackage-directory.test.ts`
- Gives:
  - `takeKeyPackage` in `src/groups/keypackages.ts`: `takeKeyPackage(pool: KeyPackagePool, account: string, packageId: string, deviceId: string): Promise<Outcome<KeyPackage>>`
  - `keyPackageRoutes` in `src/groups/keypackages.ts`: `keyPackageRoutes(router: Router, pool: KeyPackagePool, check: TokenCheck): void`
- Uses:
  - `KeyPackagePool` in `src/groups/keypackages.ts`: `interface KeyPackagePool { add(item: KeyPackage): Promise<Outcome<void>>; available(account: string): Promise<Outcome<KeyPackage[]>>; taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>; setState(item: KeyPackage): Promise<Outcome<void>> }` (M2-S1-T01)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)

**Goal.** A member takes a key package from the pool, and the directory of an account answers the actual list of available key packages. The answer holds no device token, no platform and no subscription.

**Steps**
1. Add `takeKeyPackage` and `keyPackageRoutes` to `src/groups/keypackages.ts`. The route `POST /v1/accounts/{account}/key-packages/{package_id}/take` gives a key package to the device of the connection token.
2. The function `takeKeyPackage` reads the key package from `KeyPackagePool`, sets its state to `taken` and records the device as its taker. A key package that is not available gives `failure("conflict", "The key package is not available.")`.
3. The route `GET /v1/accounts/{account}/key-packages` answers the available key packages of the account. Each entry is a JSON object with the keys `id`, `device_id`, `leaf` and `signature_key`.
4. A request for the directory without a valid connection token gets `problem(401, "Unauthorized", "The connection token is absent or not valid.")`.
5. The answer of the directory holds no device token, no platform and no subscription, and it names only key packages in the state `available`.
6. A key package in the state `taken` or `used` is not in the answer, so a second read after a take holds the actual list.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GRP-5: a taken key package has the state taken` | `tests/keypackage-directory.test.ts` | After the take of the key package `kp1` by device `d1`, the record of `kp1` has the state `taken` and the taker `d1`. |
| `GRP-5: a second take of the same key package is refused` | same | A second `POST` request for `kp1` gives status `409` and the taker stays `d1`. |
| `GRP-8: the directory holds the available key packages of the account` | same | With the key packages `kp1` of `d1` and `kp2` of `d2` for account `a1`, the answer of `/v1/accounts/a1/key-packages` holds `kp1` and `kp2`. |
| `GRP-8: the directory holds the actual list after a take` | same | After the take of `kp2`, the answer holds `kp1` and no `kp2`. |
| `GRP-9: the directory needs a connection token` | same | A `GET` request to `/v1/accounts/a1/key-packages` without an `Authorization` header gives status `401`. |
| `GRP-10: the answer holds no device token, platform or subscription` | same | The answer holds no key `token`, no key `platform` and no key `subscription`, and its text does not contain `token-marker-3`. |

**Acceptance**

```sh
bun test tests/keypackage-directory.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The take route is the only place that sets the state `taken`.
- [ ] The directory reads the pool at every request and keeps no copy of the list.

### M2-S1-T03 Create a group from a frame of a session

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T02, M1-S2-T01, M1-S2-T04
- Implements: GRP-11, GRP-12, GRP-13, GRP-14, GRP-15, GRP-16
- Read: docs/specs/groups/groups.md section 4.2 "The kinds of groups"; docs/specs/groups/groups.md section 4.1 "Members and groups"
- Files: create `src/groups/groups.ts`; change `src/session/frames.ts`; create `tests/group-creation.test.ts`
- Gives:
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }`
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }`
  - `openGroupStore` in `src/groups/groups.ts`: `openGroupStore(records: RecordStore): GroupStore`
  - `createGroup` in `src/groups/groups.ts`: `createGroup(groups: GroupStore, policy: PublishPolicy, session: Session, frame: object): Promise<Outcome<object>>`
  - `FrameTable` in `src/session/frames.ts`: `interface FrameTable { set(type: string, handler: FrameHandler): void; handle(session: Session, frame: object): Promise<Outcome<object>> }`
  - `FrameHandler` in `src/session/frames.ts`: `type FrameHandler = (session: Session, frame: object) => Promise<Outcome<object>>`
  - `createFrameTable` in `src/session/frames.ts`: `createFrameTable(): FrameTable`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `PublishPolicy` in `src/config.ts`: `interface PublishPolicy { permits(service: string, account: string, topic: string): boolean }` (M1-S1-T01)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S2-T01)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** A member creates a group from a frame of its session, and the gateway records the creator as the only member at epoch 0. The gateway refuses a kind, a permission and a second unbroken group of the same kind and accounts.

**Steps**
1. Create `src/groups/groups.ts` with `GroupRecord`, `GroupStore`, `openGroupStore` and `createGroup`. One group is one record of `RecordStore` with the kind `group`.
2. The key of a group is its kind, its sorted accounts and its service, joined by the character `/`. The method `find` gives `failure("not_found", "There is no group of this kind and these accounts.")` when no record is there.
3. Add `FrameTable`, `FrameHandler` and `createFrameTable` to `src/session/frames.ts`. A handler that returns a failure becomes an `error` frame with the reason as its code.
4. The table gets the type `create_group` with a handler that binds the store and the policy and calls `createGroup` with the `Session` and the frame. The frame carries the keys `kind`, `accounts`, `service` and `group_id`.
5. A kind other than `device`, `service` and `conversation` gets `failure("bad_request", "The kind of the group is not valid.")`, and a group identifier of another length than 32 bytes gets the same code.
6. A creator that the kind does not permit gets `failure("forbidden", "The kind of the group does not permit this creator.")`. A service group needs a rule of `PublishPolicy` for the service and the account.
7. A second unbroken group of the same key gets `failure("conflict", "There is already a group of this kind and these accounts.")`.
8. An accepted frame gives a `group_created` frame with the keys `group_id` and `epoch`, and the record holds the creator as its only member at epoch 0.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GRP-11 GRP-12: a group is created from a frame of a session` | `tests/group-creation.test.ts` | A `create_group` frame from the session of device `d1` for account `a1` gives a `group_created` frame with the epoch `0`, and the record of the group holds one member. |
| `GRP-11: a group is created only from a frame of a session` | same | A `POST` request to `/v1/groups` gives status `404` and the store holds no group. |
| `GRP-13: an unknown kind gets bad_request` | same | A `create_group` frame with the kind `room` gives an `error` frame with the code `bad_request`. |
| `GRP-14: a creator that the kind does not permit gets forbidden` | same | A `create_group` frame for a service group from an account that no rule of the policy permits gives an `error` frame with the code `forbidden`. |
| `GRP-15: a second unbroken group of the same key gets conflict` | same | After the device group of `a1`, a second `create_group` frame for `a1` gives an `error` frame with the code `conflict`. |
| `GRP-16: the answer carries the identifier and the epoch` | same | A `create_group` frame with a group identifier of 16 bytes gives an `error` frame with the code `bad_request`, and a valid frame gives a `group_created` frame with the keys `group_id` and `epoch`. |

**Acceptance**

```sh
bun test tests/group-creation.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The group store keeps no key of a group.
- [ ] `createGroup` reads the session for the creator and no other source.

### M2-S1-T04 Check a commit against the group and the pool

- Size: medium
- Depends on: M2-S1-T02, M2-S1-T03
- Implements: GRP-6, GRP-17, GRP-18, GRP-19, GRP-20
- Read: docs/specs/groups/groups.md section 4.4 "Commits"; docs/specs/groups/groups.md section 4.3 "Key packages and credentials"
- Files: create `src/groups/commits.ts`; change `src/session/frames.ts`; create `tests/commit-checks.test.ts`
- Gives:
  - `CommitProposal` in `src/groups/commits.ts`: `interface CommitProposal { kind: string; leaf: string; keyPackage: string | null }`
  - `checkCommit` in `src/groups/commits.ts`: `checkCommit(groups: GroupStore, pool: KeyPackagePool, session: Session, frame: object): Promise<Outcome<CommitProposal[]>>`
- Uses:
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M2-S1-T03)
  - `KeyPackagePool` in `src/groups/keypackages.ts`: `interface KeyPackagePool { add(item: KeyPackage): Promise<Outcome<void>>; available(account: string): Promise<Outcome<KeyPackage[]>>; taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>; setState(item: KeyPackage): Promise<Outcome<void>> }` (M2-S1-T01)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S2-T01)
  - `FrameTable` in `src/session/frames.ts`: `interface FrameTable { set(type: string, handler: FrameHandler): void; handle(session: Session, frame: object): Promise<Outcome<object>> }` (M2-S1-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** The gateway checks a commit against the epoch of its group, the member of the session and the actual key package list. A failed check leaves the group and the pool unchanged.

**Steps**
1. Create `src/groups/commits.ts` with `CommitProposal` and `checkCommit`. A `commit` frame carries the keys `group_id`, `epoch`, `sender`, `proposals` and `payload`.
2. The `FrameTable` gets the type `commit` with a handler that binds the store and the pool. The handler answers a known group with a `commit_result` frame and an unknown group with a failure that becomes an `error` frame.
3. `checkCommit` reads the group of the frame from `GroupStore`. A commit whose epoch is not the epoch of the group gets `failure("conflict", "The epoch of the commit is not the epoch of the group.")`.
4. A commit whose sender is not the leaf of the member of the `Session` gets `failure("forbidden", "The sender of the commit is not the member of the session.")`.
5. An add proposal whose key package is not in the taken list of the committer gets `failure("forbidden", "The key package is not in the taken list of the committer.")`. The check reads the list from `KeyPackagePool` at the time of the commit.
6. An add proposal that the kind of the group does not permit gets `failure("forbidden", "The kind of the group does not permit this member.")`, and a remove proposal of a leaf that is not a member gets `failure("bad_request", "The leaf is not a member of the group.")`.
7. A failed check of a known group gives a `commit_result` frame with the keys `group_id`, `epoch` and `code`, and the epoch of the group stays.
8. `checkCommit` gives the proposals of a valid commit in the order of the frame, and it verifies no signature of the commit.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GRP-6: an add proposal is checked against the actual taken list` | `tests/commit-checks.test.ts` | A commit from `d1` that adds a key package which the taken list of `d1` does not hold gives a `commit_result` frame with the code `forbidden`. |
| `GRP-6: the check reads the list at the time of the commit` | same | After device `d2` takes a key package, a commit from `d1` that adds it gives a `commit_result` frame with the code `forbidden`. |
| `GRP-17: a commit of another epoch gets conflict` | same | A commit for the epoch `0` in a group at the epoch `1` gives a `commit_result` frame with the code `conflict`. |
| `GRP-18: a commit of another sender gets forbidden` | same | A commit whose sender is the leaf of another member gives a `commit_result` frame with the code `forbidden`. |
| `GRP-19: an add proposal that the kind does not permit is rejected` | same | A commit that adds a device of account `a2` to the device group of `a1` gives a `commit_result` frame with the code `forbidden`. |
| `GRP-20: a remove proposal of a leaf outside the group is rejected` | same | A commit that removes the leaf `leaf-9`, which is not a member, gives a `commit_result` frame with the code `bad_request`. |

**Acceptance**

```sh
bun test tests/commit-checks.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `checkCommit` verifies no signature of a commit, because the gateway holds no ratchet tree.
- [ ] A rejected commit changes no record of the group and no key package.

### M2-S1-T05 Accept a commit and store an application message

- Size: medium
- Depends on: M2-S1-T04
- Implements: GRP-7, GRP-21, GRP-22, GRP-23, GRP-24, GRP-25, GRP-26
- Read: docs/specs/groups/groups.md section 4.4 "Commits"; docs/specs/groups/groups.md section 4.5 "The application messages"
- Files: change `src/groups/commits.ts`; create `src/groups/messages.ts`; change `src/session/frames.ts`; create `tests/commit-accept.test.ts`; create `tests/application-messages.test.ts`
- Gives:
  - `acceptCommit` in `src/groups/commits.ts`: `acceptCommit(groups: GroupStore, pool: KeyPackagePool, record: GroupRecord, proposals: CommitProposal[]): Promise<Outcome<GroupRecord>>`
  - `checkApplicationMessage` in `src/groups/messages.ts`: `checkApplicationMessage(groups: GroupStore, session: Session, frame: object, maxChars: number): Promise<Outcome<GroupRecord>>`
  - `storeApplicationMessage` in `src/groups/messages.ts`: `storeApplicationMessage(records: RecordStore, groupId: string, messageId: string, message: string): Promise<Outcome<void>>`
- Uses:
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M2-S1-T03)
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }` (M2-S1-T03)
  - `KeyPackagePool` in `src/groups/keypackages.ts`: `interface KeyPackagePool { add(item: KeyPackage): Promise<Outcome<void>>; available(account: string): Promise<Outcome<KeyPackage[]>>; taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>; setState(item: KeyPackage): Promise<Outcome<void>> }` (M2-S1-T01)
  - `CommitProposal` in `src/groups/commits.ts`: `interface CommitProposal { kind: string; leaf: string; keyPackage: string | null }` (M2-S1-T04)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S2-T01)
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `FrameTable` in `src/session/frames.ts`: `interface FrameTable { set(type: string, handler: FrameHandler): void; handle(session: Session, frame: object): Promise<Outcome<object>> }` (M2-S1-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** An accepted commit increases the epoch of the group and marks each added key package as used. An application message is checked against the group and stored without a change to its bytes.

**Steps**
1. Add `acceptCommit` to `src/groups/commits.ts`. The function applies the proposals of `CommitProposal` to the `GroupRecord` of the group and increases the epoch by one.
2. An add proposal sets the state of its key package to `used` in `KeyPackagePool` and appends its leaf to the members. A remove proposal takes its leaf out of the members.
3. The gateway answers an accepted commit with a `commit_result` frame that carries the keys `group_id` and `epoch`, and the new epoch is the old epoch plus one.
4. Create `src/groups/messages.ts` with `checkApplicationMessage` and `storeApplicationMessage`. The check reads the group of the frame and the epoch of the message.
5. A message whose epoch is not the epoch of its group gets `failure("conflict", "The epoch of the message is not the epoch of the group.")`, and a message whose sender is not a member of the group of the `Session` gets `failure("forbidden", "The sender is not a member of the group.")`.
6. The size of an application message is the length of its base64url text. A text above 49152 characters gets `failure("too_large", "The application message is too large.")`.
7. The `FrameTable` gets the type `publish` with a handler that calls `checkApplicationMessage` and then `storeApplicationMessage`. The record of `RecordStore` holds the text of the message and no key of the group.
8. The gateway decrypts no application message, because it holds no key of a group.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GRP-7: an added key package has the state used` | `tests/commit-accept.test.ts` | After a commit that adds the key package `kp1`, the record of `kp1` has the state `used` and the directory of the account no longer holds it. |
| `GRP-21 GRP-22: an accepted commit increases the epoch` | same | A valid commit from `d1` in a group at the epoch `0` gives a `commit_result` frame with the epoch `1`, and the record of the group has the epoch `1`. |
| `GRP-23: a message of another epoch gets conflict` | `tests/application-messages.test.ts` | A `publish` frame with an application message of the epoch `0` in a group at the epoch `1` gives an `error` frame with the code `conflict`. |
| `GRP-24: a message of a sender outside the group gets forbidden` | same | A `publish` frame for the device group of `a1` from the session of device `d2` of account `a2` gives an `error` frame with the code `forbidden`. |
| `GRP-25: the stored message equals the message of the frame` | same | After a publish, the record of the kind `application-message` holds the text `bWVzc2FnZS1tYXJrZXItMQ` and no other byte of the frame. |
| `GRP-26: the gateway cannot decrypt the message` | same | A decryption of the stored text with the data key of the configuration fails, and the answer of the gateway holds no plain text of `bWVzc2FnZS1tYXJrZXItMQ`. |

**Acceptance**

```sh
bun test tests/commit-accept.test.ts tests/application-messages.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/groups/messages.ts` holds no key of a group.
- [ ] An accepted commit writes the record of the group before it answers the frame.

### M2-S1-T06 Number the events and mark a broken group

- Size: medium
- Depends on: M2-S1-T05
- Implements: GRP-27, GRP-31, GRP-32, GRP-33, GRP-34, GRP-35, GTW-18
- Read: docs/specs/groups/groups.md section 4.6 "The order of the group events"; docs/specs/groups/groups.md section 4.9 "A broken group"
- Files: create `src/groups/events.ts`; change `src/groups/groups.ts`; change `src/groups/commits.ts`; change `src/groups/messages.ts`; create `scripts/demo-m2-s1.ts`; create `tests/group-events.test.ts`; create `tests/broken-group.test.ts`; create `tests/restart.test.ts`
- Gives:
  - `GroupEvent` in `src/groups/events.ts`: `interface GroupEvent { groupId: string; number: number; kind: string; epoch: number; sender: string; payload: string }`
  - `EventLog` in `src/groups/events.ts`: `interface EventLog { append(group: string, kind: string, epoch: number, sender: string, payload: string): Promise<Outcome<GroupEvent>>; of(group: string): Promise<Outcome<GroupEvent[]>> }`
  - `openEventLog` in `src/groups/events.ts`: `openEventLog(records: RecordStore): EventLog`
  - `ConfirmationLog` in `src/groups/events.ts`: `interface ConfirmationLog { confirm(group: string, member: string, number: number): Promise<Outcome<void>>; ready(group: string, member: string, number: number): Promise<Outcome<boolean>> }`
  - `openConfirmationLog` in `src/groups/events.ts`: `openConfirmationLog(records: RecordStore): ConfirmationLog`
  - `groupSyncFrame` in `src/groups/events.ts`: `groupSyncFrame(record: GroupRecord, additions: string[], removals: string[]): object`
  - `markGroupBroken` in `src/groups/groups.ts`: `markGroupBroken(groups: GroupStore, id: string): Promise<Outcome<GroupRecord>>`
  - `runGroupDemo` in `scripts/demo-m2-s1.ts`: `runGroupDemo(): Promise<void>`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }` (M2-S1-T03)
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M2-S1-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `openRecordStore` in `src/store/records.ts`: `openRecordStore(dir: string, dataKey: CryptoKey): Promise<Outcome<RecordStore>>` (M1-S1-T02)
  - `openKeyPackagePool` in `src/groups/keypackages.ts`: `openKeyPackagePool(records: RecordStore): KeyPackagePool` (M2-S1-T01)
  - `openGroupStore` in `src/groups/groups.ts`: `openGroupStore(records: RecordStore): GroupStore` (M2-S1-T03)
  - `createGroup` in `src/groups/groups.ts`: `createGroup(groups: GroupStore, policy: PublishPolicy, session: Session, frame: object): Promise<Outcome<object>>` (M2-S1-T03)

**Goal.** Every event of a group gets a number in the order of acceptance, and a member reads the events in that order. A broken group accepts no commit and no message, and a new group of the same kind takes its place. A script shows a key package, a group and its first event.

**Steps**
1. Create `src/groups/events.ts` with `GroupEvent`, `EventLog`, `openEventLog`, `ConfirmationLog` and `openConfirmationLog`. One event is one record of `RecordStore` with the kind `group-event`.
2. The method `append` gives the next number of its group, and the numbers of a group start at 1. The method `of` reads the events of a group in the order of the numbers.
3. The method `confirm` records the number that a member confirmed, and the method `ready` tells whether a member has confirmed every earlier event of the group.
4. The function `groupSyncFrame` names pending devices in `additions`, removed leaves in `removals`, the group epoch and no key package.
6. Add `markGroupBroken` to `src/groups/groups.ts`. The function sets the flag of the group in `GroupStore`, and a commit or a message for a broken group gets `failure("conflict", "The group is broken.")`.
7. A `create_group` frame for the kind and the accounts of a broken group creates a new group, because `find` reads only a group that is not broken.
8. Create `scripts/demo-m2-s1.ts` with `runGroupDemo`. It accepts key package `k1`, creates group `g1`, records event `1`, reopens the store and prints the three demonstration lines.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GRP-27: the events of a group get numbers in the order of acceptance` | `tests/group-events.test.ts` | Two application messages and one commit in one group get the numbers `1`, `2` and `3` in the order of acceptance. |
| `GRP-31: the sync frame names the pending members` | same | After the registration of device `d2` with a key package, the frame names `d2` in its additions and carries the epoch of the group. |
| `GRP-32: the sync frame carries no key package` | same | The text of the frame holds no key package and no value of the key package of `d2`. |
| `GRP-33: the sync frame names the leaf of a removed device` | same | After the removal of device `d2` from the group, the frame names the leaf of `d2` in its removals. |
| `GRP-34: a broken group accepts no commit and no message` | `tests/broken-group.test.ts` | After `markGroupBroken`, a commit gives the code `conflict` and a `publish` frame gives an `error` frame with the code `conflict`. |
| `GRP-35: a broken group can be replaced` | same | After `markGroupBroken`, a `create_group` frame for the same kind and accounts gives a `group_created` frame with the epoch `0`. |
| `GTW-18: a restart keeps the epoch and the members` | `tests/restart.test.ts` | After a commit that adds a member and one message, a second store on the same directory reads the epoch `1` and `2` members. |

**Acceptance**

```sh
bun test tests/group-events.test.ts tests/broken-group.test.ts tests/restart.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/groups/events.ts` keeps no key of a group.
- [ ] The event log keeps the numbers of a group after a restart of the gateway.
- [ ] `scripts/demo-m2-s1.ts` reads no key package of a person.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/keypackages.test.ts tests/keypackage-directory.test.ts tests/group-creation.test.ts tests/commit-checks.test.ts tests/commit-accept.test.ts tests/application-messages.test.ts tests/group-events.test.ts tests/broken-group.test.ts tests/restart.test.ts
```

Expected: exit code 0; `36 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches a key package enter a group event.

```sh
bun run scripts/demo-m2-s1.ts
```

Expected: `key package k1 accepted`, `group g1 created` and `event 1 recorded for group g1`

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M2-S1-T01 | none | The key package checks are plain functions over the request and the pool. |
| M2-S1-T02 | none | The take and the directory are plain modules over the pool and the router. |
| M2-S1-T03 | none | The group store and the frame table are plain modules. |
| M2-S1-T04 | none | The commit checks read the group and the pool and need no skill. |
| M2-S1-T05 | none | The commit acceptance and the message checks are plain modules. |
| M2-S1-T06 | none | The event log, the confirmation log and the broken flag are plain modules. |
