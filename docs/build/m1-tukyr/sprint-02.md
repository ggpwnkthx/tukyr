# M1-S2 The groups, the messages and the receipts

Milestone: M1 tukyr
Sprint: M1-S2
Depends on: M1-S1
Requirements: GRP 1-35; MSG 1-36, 39-46; GTW 18-19
Specifications: docs/specs/groups/groups.md, docs/specs/messaging/messaging.md, docs/specs/gateway/gateway.md
Tasks: 14
New dependencies: none

## Goal

Members publish key packages, create groups and change them with commits, and the gateway orders the events of each group.
A service and a member send a message, and each failed check gives its status.
A member receives the events on its session, and its receipts remove them from the queue.

## Prerequisites

The sprint M1-S1 is complete, and the gateway opens a session and registers a device.

```sh
bun run check
bun test tests/frames.test.ts
```

Expected: exit code 0; exit code 0

## Deliveries

- D1: A member publishes key packages, and the gateway checks each one and keeps a pool (M1-S2-T01, M1-S2-T02)
- D2: A member creates a group, and a commit adds and removes members after the check of the key package list (M1-S2-T03, M1-S2-T04, M1-S2-T05, M1-S2-T06)
- D3: A service and a member send a message, and each failed check gives its status (M1-S2-T11, M1-S2-T12, M1-S2-T13)
- D4: A message gets its identifier, its sequence number and one pending event for each member (M1-S2-T07, M1-S2-T08)
- D5: A member receives the events on its session, and its receipts remove them from the queue (M1-S2-T09, M1-S2-T10)
- D6: The demonstration script shows an encrypted message from one device to another (M1-S2-T14)

## Tasks

### M1-S2-T01 Accept the key packages of a service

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

### M1-S2-T02 Take a key package and answer the directory

- Size: medium
- Depends on: M1-S2-T01
- Implements: GRP-5, GRP-8, GRP-9, GRP-10
- Read: docs/specs/groups/groups.md section 4.3 "Key packages and credentials"; docs/build/conventions.md section 4 "The proposed interfaces"
- Files: change `src/groups/keypackages.ts`; create `tests/keypackage-directory.test.ts`
- Gives:
  - `takeKeyPackage` in `src/groups/keypackages.ts`: `takeKeyPackage(pool: KeyPackagePool, account: string, packageId: string, deviceId: string): Promise<Outcome<KeyPackage>>`
  - `keyPackageRoutes` in `src/groups/keypackages.ts`: `keyPackageRoutes(router: Router, pool: KeyPackagePool, check: TokenCheck): void`
- Uses:
  - `KeyPackagePool` in `src/groups/keypackages.ts`: `interface KeyPackagePool { add(item: KeyPackage): Promise<Outcome<void>>; available(account: string): Promise<Outcome<KeyPackage[]>>; taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>; setState(item: KeyPackage): Promise<Outcome<void>> }` (M1-S2-T01)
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

### M1-S2-T03 Create a group from a frame of a session

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T02, M1-S1-T08, M1-S1-T11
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
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)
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

### M1-S2-T04 Check a commit against the group and the pool

- Size: medium
- Depends on: M1-S2-T02, M1-S2-T03
- Implements: GRP-6, GRP-17, GRP-18, GRP-19, GRP-20
- Read: docs/specs/groups/groups.md section 4.4 "Commits"; docs/specs/groups/groups.md section 4.3 "Key packages and credentials"
- Files: create `src/groups/commits.ts`; change `src/session/frames.ts`; create `tests/commit-checks.test.ts`
- Gives:
  - `CommitProposal` in `src/groups/commits.ts`: `interface CommitProposal { kind: string; leaf: string; keyPackage: string | null }`
  - `checkCommit` in `src/groups/commits.ts`: `checkCommit(groups: GroupStore, pool: KeyPackagePool, session: Session, frame: object): Promise<Outcome<CommitProposal[]>>`
- Uses:
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M1-S2-T03)
  - `KeyPackagePool` in `src/groups/keypackages.ts`: `interface KeyPackagePool { add(item: KeyPackage): Promise<Outcome<void>>; available(account: string): Promise<Outcome<KeyPackage[]>>; taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>; setState(item: KeyPackage): Promise<Outcome<void>> }` (M1-S2-T01)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)
  - `FrameTable` in `src/session/frames.ts`: `interface FrameTable { set(type: string, handler: FrameHandler): void; handle(session: Session, frame: object): Promise<Outcome<object>> }` (M1-S2-T03)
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

### M1-S2-T05 Accept a commit and store an application message

- Size: medium
- Depends on: M1-S2-T04
- Implements: GRP-7, GRP-21, GRP-22, GRP-23, GRP-24, GRP-25, GRP-26
- Read: docs/specs/groups/groups.md section 4.4 "Commits"; docs/specs/groups/groups.md section 4.5 "The application messages"
- Files: change `src/groups/commits.ts`; create `src/groups/messages.ts`; change `src/session/frames.ts`; create `tests/commit-accept.test.ts`; create `tests/application-messages.test.ts`
- Gives:
  - `acceptCommit` in `src/groups/commits.ts`: `acceptCommit(groups: GroupStore, pool: KeyPackagePool, record: GroupRecord, proposals: CommitProposal[]): Promise<Outcome<GroupRecord>>`
  - `checkApplicationMessage` in `src/groups/messages.ts`: `checkApplicationMessage(groups: GroupStore, session: Session, frame: object, maxChars: number): Promise<Outcome<GroupRecord>>`
  - `storeApplicationMessage` in `src/groups/messages.ts`: `storeApplicationMessage(records: RecordStore, groupId: string, messageId: string, message: string): Promise<Outcome<void>>`
- Uses:
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M1-S2-T03)
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }` (M1-S2-T03)
  - `KeyPackagePool` in `src/groups/keypackages.ts`: `interface KeyPackagePool { add(item: KeyPackage): Promise<Outcome<void>>; available(account: string): Promise<Outcome<KeyPackage[]>>; taken(account: string, deviceId: string): Promise<Outcome<KeyPackage[]>>; setState(item: KeyPackage): Promise<Outcome<void>> }` (M1-S2-T01)
  - `CommitProposal` in `src/groups/commits.ts`: `interface CommitProposal { kind: string; leaf: string; keyPackage: string | null }` (M1-S2-T04)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `FrameTable` in `src/session/frames.ts`: `interface FrameTable { set(type: string, handler: FrameHandler): void; handle(session: Session, frame: object): Promise<Outcome<object>> }` (M1-S2-T03)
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

### M1-S2-T06 Number the events and mark a broken group

- Size: medium
- Depends on: M1-S2-T05
- Implements: GRP-27, GRP-31, GRP-32, GRP-33, GRP-34, GRP-35, GTW-18
- Read: docs/specs/groups/groups.md section 4.6 "The order of the group events"; docs/specs/groups/groups.md section 4.9 "A broken group"
- Files: create `src/groups/events.ts`; change `src/groups/groups.ts`; change `src/groups/commits.ts`; change `src/groups/messages.ts`; create `tests/group-events.test.ts`; create `tests/broken-group.test.ts`; create `tests/restart.test.ts`
- Gives:
  - `GroupEvent` in `src/groups/events.ts`: `interface GroupEvent { groupId: string; number: number; kind: string; epoch: number; sender: string; payload: string }`
  - `EventLog` in `src/groups/events.ts`: `interface EventLog { append(group: string, kind: string, epoch: number, sender: string, payload: string): Promise<Outcome<GroupEvent>>; of(group: string): Promise<Outcome<GroupEvent[]>> }`
  - `openEventLog` in `src/groups/events.ts`: `openEventLog(records: RecordStore): EventLog`
  - `ConfirmationLog` in `src/groups/events.ts`: `interface ConfirmationLog { confirm(group: string, member: string, number: number): Promise<Outcome<void>>; ready(group: string, member: string, number: number): Promise<Outcome<boolean>> }`
  - `openConfirmationLog` in `src/groups/events.ts`: `openConfirmationLog(records: RecordStore): ConfirmationLog`
  - `groupSyncFrame` in `src/groups/events.ts`: `groupSyncFrame(record: GroupRecord, additions: string[], removals: string[]): object`
  - `markGroupBroken` in `src/groups/groups.ts`: `markGroupBroken(groups: GroupStore, id: string): Promise<Outcome<GroupRecord>>`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }` (M1-S2-T03)
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M1-S2-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** Every event of a group gets a number in the order of acceptance, and a member reads the events in that order. A broken group accepts no commit and no message, and a new group of the same kind takes its place.

**Steps**
1. Create `src/groups/events.ts` with `GroupEvent`, `EventLog`, `openEventLog`, `ConfirmationLog` and `openConfirmationLog`. One event is one record of `RecordStore` with the kind `group-event`.
2. The method `append` gives the next number of its group, and the numbers of a group start at 1. The method `of` reads the events of a group in the order of the numbers.
3. The method `confirm` records the number that a member confirmed, and the method `ready` tells whether a member has confirmed every earlier event of the group.
4. The function `groupSyncFrame` reads the `GroupRecord` of the group and builds a frame with the keys `group_id`, `epoch`, `additions` and `removals`. The additions name the pending devices and the removals name the leaves of the removed devices.
5. The frame carries no key package, so a device that reads the frame gets no key material from the gateway.
6. Add `markGroupBroken` to `src/groups/groups.ts`. The function sets the flag of the group in `GroupStore`, and a commit or a message for a broken group gets `failure("conflict", "The group is broken.")`.
7. A `create_group` frame for the kind and the accounts of a broken group creates a new group, because `find` reads only a group that is not broken.
8. The record of a group holds its epoch and its members, so a restart of the gateway reads the same epoch and the same members from the store.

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

### M1-S2-T07 Keep the grants and the topic settings

- Size: medium
- Depends on: M1-S1-T02, M1-S1-T03, M1-S1-T05, M1-S1-T07
- Implements: MSG-13, MSG-14, MSG-15, MSG-20, MSG-21, MSG-22
- Read: docs/specs/messaging/messaging.md section 4.4 "The grants"; docs/specs/messaging/messaging.md section 4.5 "Topic settings"
- Files: create `src/messaging/grants.ts`; create `src/messaging/topics.ts`; create `tests/grants.test.ts`; create `tests/topics.test.ts`
- Gives:
  - `GrantStore` in `src/messaging/grants.ts`: `interface GrantStore { set(account: string, sender: string, state: string): Promise<Outcome<void>>; get(account: string, sender: string): Promise<Outcome<string>>; list(account: string): Promise<Outcome<string[]>>; remove(account: string, sender: string): Promise<Outcome<void>> }`
  - `openGrantStore` in `src/messaging/grants.ts`: `openGrantStore(records: RecordStore): GrantStore`
  - `grantRoutes` in `src/messaging/grants.ts`: `grantRoutes(router: Router, store: GrantStore, check: TokenCheck, operator: typeof verifyOperatorRequest): void`
  - `TopicSettings` in `src/messaging/topics.ts`: `interface TopicSettings { account: string; topic: string; ttlSeconds: number }`
  - `TopicStore` in `src/messaging/topics.ts`: `interface TopicStore { set(settings: TopicSettings): Promise<Outcome<void>>; get(account: string, topic: string): Promise<Outcome<TopicSettings>> }`
  - `openTopicStore` in `src/messaging/topics.ts`: `openTopicStore(records: RecordStore): TopicStore`
  - `topicRoutes` in `src/messaging/topics.ts`: `topicRoutes(router: Router, store: TopicStore, check: TokenCheck, operator: typeof verifyOperatorRequest): void`
  - `messageExpiry` in `src/messaging/topics.ts`: `messageExpiry(settings: TopicSettings | null, ttlSeconds: number | null, now: number): number`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }` (M1-S1-T03)
  - `TokenCheck` in `src/auth/tokens.ts`: `type TokenCheck = (request: Request) => Promise<Outcome<TokenClaims>>` (M1-S1-T05)
  - `verifyOperatorRequest` in `src/auth/operator.ts`: `verifyOperatorRequest(request: Request, body: string, config: Config, clock: Clock, nonces: Set<string>): Promise<Outcome<string>>` (M1-S1-T07)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** An account sets and reads its grants, and an operator sets the lifetime of a topic. The gateway keeps both in the data directory and refuses a request without a credential.

**Steps**
1. Create `src/messaging/grants.ts` with `GrantStore`, `openGrantStore` and `grantRoutes`. One grant is one record of `RecordStore` with the kind `grant`.
2. The route `PUT /v1/accounts/{account}/grants/{sender}` sets the state `granted`, the route `DELETE` removes the grant, and the route `GET /v1/accounts/{account}/grants` answers the grants of the account.
3. A grant request without a valid connection token of the account and without a valid operator credential gets `problem(401, "Unauthorized", "The credential of the account is absent or not valid.")`.
4. Create `src/messaging/topics.ts` with `TopicSettings`, `TopicStore`, `openTopicStore`, `topicRoutes` and `messageExpiry`. One setting is one record of the kind `topic-setting`.
5. The route `PUT /v1/accounts/{account}/topics/{topic}` needs a valid operator credential and the body `{"ttl_seconds": 3600}`. A lifetime above 604800 seconds gets `problem(400, "Invalid lifetime", "The lifetime of a topic is at most 7 days.")`.
6. The route `GET /v1/accounts/{account}/topics/{topic}` needs the connection token of the account, and a topic without settings gives `failure("not_found", "There are no settings for this topic.")`.
7. The function `messageExpiry` gives the expiry time of a message. It uses the lifetime of the topic, or 86400 seconds without settings, and it keeps the shorter of that value and the time to live of the sender.
8. The store writes every grant and every setting before it answers, so a restart of the gateway keeps them.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-13: a grant is set and removed at its path` | `tests/grants.test.ts` | A `PUT` request to `/v1/accounts/a1/grants/a2` gives status `200`, and a `DELETE` request to the same path removes the grant. |
| `MSG-14: a grant request without a credential gets 401` | same | A `PUT` request to `/v1/accounts/a1/grants/a2` without a credential gives status `401`. |
| `MSG-15: the account reads its grants` | same | A `GET` request to `/v1/accounts/a1/grants` holds the sender `a2` with the state `granted`. |
| `MSG-20 MSG-21: topic settings need an operator credential` | `tests/topics.test.ts` | A `PUT` request to `/v1/accounts/a1/topics/alerts` with a valid operator credential and the body `{"ttl_seconds":3600}` gives status `200`, and the same request without a credential gives status `401`. |
| `MSG-22: a lifetime above 7 days gets 400` | same | A `PUT` request with the body `{"ttl_seconds":604801}` gives status `400`. |
| `MSG-20: the account reads the settings of its topic` | same | A `GET` request to `/v1/accounts/a1/topics/alerts` with the token of `a1` holds the value `3600`. |

**Acceptance**

```sh
bun test tests/grants.test.ts tests/topics.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] A grant request of an account reads no grant of another account.
- [ ] `messageExpiry` never gives a time before the time of the call.

### M1-S2-T08 Keep the pending events and the sequence numbers

- Size: medium
- Depends on: M1-S2-T06
- Implements: MSG-25, MSG-26, MSG-27, MSG-28
- Read: docs/specs/messaging/messaging.md section 4.7 "The queue"; docs/specs/messaging/messaging.md section 4.9 "Sequence numbers"
- Files: change `src/messaging/queue.ts`; create `tests/pending-events.test.ts`
- Gives:
  - `PendingEvent` in `src/messaging/queue.ts`: `interface PendingEvent { account: string; deviceId: string; groupId: string; number: number; messageId: string; topic: string; sequence: number; expiresAt: number }`
  - `addPendingEvent` in `src/messaging/queue.ts`: `addPendingEvent(records: RecordStore, record: GroupRecord, event: PendingEvent): Promise<Outcome<number>>`
  - `pendingEventsOf` in `src/messaging/queue.ts`: `pendingEventsOf(records: RecordStore, account: string, deviceId: string): Promise<Outcome<PendingEvent[]>>`
  - `nextSequence` in `src/messaging/queue.ts`: `nextSequence(records: RecordStore, groupId: string, topic: string): Promise<Outcome<number>>`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }` (M1-S2-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** Every accepted message gets the next sequence number of its group and topic, and the queue holds one event for each member. A member that joins later gets no event of that message.

**Steps**
1. Add `PendingEvent`, `addPendingEvent`, `pendingEventsOf` and `nextSequence` to `src/messaging/queue.ts`. One pending event is one record of `RecordStore` with the kind `pending-event`.
2. The function `nextSequence` reads the last sequence number of a group and a topic from the store and gives the next one. The numbers of a topic start at 1.
3. The function `addPendingEvent` writes one event for each member of the `GroupRecord` at the time of the call, and it gives the number of written events.
4. A member that joins the group after the call gets no pending event, because the function writes the events of the members of the record only.
5. The function `pendingEventsOf` reads the events of one member in the order of the event numbers of each group.
6. A pending event stays in the queue until a receipt removes it or the message expires. A member without an event gives `failure("not_found", "There is no pending event of this member.")`.
7. The record of a pending event holds the identifier of the message and no text of the message.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-25: the sequence numbers of a topic start at 1` | `tests/pending-events.test.ts` | Two calls of `nextSequence` for the group `g1` and the topic `alerts` give `1` and `2`. |
| `MSG-26: one pending event is added for each member` | same | After `addPendingEvent` for a group with the members `d1` and `d2`, the queue of `d1` holds one event and the queue of `d2` holds one event. |
| `MSG-27: a member that joins later gets no pending event` | same | After `addPendingEvent` for a group with the member `d1` and the later addition of `d2`, the queue of `d2` holds no event. |
| `MSG-28: a pending event stays until a receipt or the expiry` | same | After `addPendingEvent`, a read of the queue of `d1` still holds the event with the number `1`. |

**Acceptance**

```sh
bun test tests/pending-events.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/messaging/queue.ts` keeps no text of a message.
- [ ] The queue writes the event of a member before it answers.

### M1-S2-T09 Send the events of a member and expire the old ones

- Size: medium
- Depends on: M1-S2-T08
- Implements: MSG-29, MSG-30, MSG-31, MSG-32, MSG-33, GRP-28, GRP-29, GRP-30
- Read: docs/specs/messaging/messaging.md section 4.8 "Delivery and receipts"; docs/specs/groups/groups.md section 4.6 "The order of the group events"
- Files: create `src/messaging/delivery.ts`; change `src/messaging/queue.ts`; create `tests/delivery.test.ts`; create `tests/expiry.test.ts`
- Gives:
  - `eventFrame` in `src/messaging/delivery.ts`: `eventFrame(event: PendingEvent, kind: string, epoch: number, sender: string, payload: string | null): object`
  - `deliverPendingEvents` in `src/messaging/delivery.ts`: `deliverPendingEvents(records: RecordStore, log: ConfirmationLog, session: Session, limit: number): Promise<Outcome<number>>`
  - `removeExpiredEvents` in `src/messaging/queue.ts`: `removeExpiredEvents(records: RecordStore, now: number): Promise<Outcome<PendingEvent[]>>`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `PendingEvent` in `src/messaging/queue.ts`: `interface PendingEvent { account: string; deviceId: string; groupId: string; number: number; messageId: string; topic: string; sequence: number; expiresAt: number }` (M1-S2-T08)
  - `pendingEventsOf` in `src/messaging/queue.ts`: `pendingEventsOf(records: RecordStore, account: string, deviceId: string): Promise<Outcome<PendingEvent[]>>` (M1-S2-T08)
  - `ConfirmationLog` in `src/groups/events.ts`: `interface ConfirmationLog { confirm(group: string, member: string, number: number): Promise<Outcome<void>>; ready(group: string, member: string, number: number): Promise<Outcome<boolean>> }` (M1-S2-T06)
  - `EventLog` in `src/groups/events.ts`: `interface EventLog { append(group: string, kind: string, epoch: number, sender: string, payload: string): Promise<Outcome<GroupEvent>>; of(group: string): Promise<Outcome<GroupEvent[]>> }` (M1-S2-T06)
  - `GroupEvent` in `src/groups/events.ts`: `interface GroupEvent { groupId: string; number: number; kind: string; epoch: number; sender: string; payload: string }` (M1-S2-T06)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)

**Goal.** A member receives the events of its groups in the order of the numbers, and a barrier waits for the earlier confirmations. An expired message leaves the queue and asks for no push notification.

**Steps**
1. Add `removeExpiredEvents` to `src/messaging/queue.ts`. The function reads the records of `RecordStore`, removes every pending event whose expiry time is before the time of the call and gives the removed events.
2. An expired message asks for no alert: `removeExpiredEvents` writes no record of the kind `alert-request`, so the gateway sends no push notification of an expired message.
3. Create `src/messaging/delivery.ts` with `eventFrame` and `deliverPendingEvents`. The function `eventFrame` builds the frame of a `PendingEvent` with the keys of table 3 of the messaging specification.
4. The function `deliverPendingEvents` reads the events of the member with `pendingEventsOf`, sorts them by group and by event number, and sends them on the session.
5. A `Session` in the state `waiting` receives no event: `deliverPendingEvents` sends no frame for such a session.
6. A commit or a welcome is a barrier. `deliverPendingEvents` asks `ConfirmationLog` with `ready` and holds the barrier until the member has confirmed every earlier event of the group.
7. At most 32 events without a receipt are in flight on one session, and the next event stays in the queue.
8. The order of the frames of one group is the order of the numbers of `EventLog`, and a `GroupEvent` of a commit carries the key `payload` and no key `message`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-29 MSG-30: an expired message leaves no pending event and no alert request` | `tests/expiry.test.ts` | After the clock passes the expiry time of the message, `removeExpiredEvents` removes the event of `d1` and the data directory holds no record of the kind `alert-request`. |
| `MSG-31 GRP-28: the events of a group arrive in the order of the numbers` | `tests/delivery.test.ts` | With the events `1`, `2` and `3` in the queue of `d2`, the session of `d2` receives the frames in the order `1`, `2` and `3`. |
| `MSG-32: the event frame has the keys of table 3` | same | The frame of a message event holds the keys `group_id`, `number`, `kind`, `epoch`, `sender`, `message_id`, `topic`, `sequence`, `message` and `expires_at`. |
| `MSG-33: at most 32 events are in flight without a receipt` | same | With 33 events in the queue of `d1` and no receipt, the session receives `32` frames and the thirty third event stays in the queue. |
| `GRP-29: a barrier waits for the confirmations of the earlier events` | same | With a message and a commit in the queue of `d2`, the session receives the message and no commit, and after the confirmation of the message it receives the commit. |
| `GRP-30: a session in the state waiting receives no event` | same | A session in the state `waiting` receives no `event` frame after a message in the device group of its account. |

**Acceptance**

```sh
bun test tests/delivery.test.ts tests/expiry.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/messaging/delivery.ts` holds no text of a message besides the frame it sends.
- [ ] The barrier of a member holds no event of another member.

### M1-S2-T10 Take the receipts and send an event again

- Size: medium
- Depends on: M1-S2-T09
- Implements: MSG-34, MSG-35, MSG-36
- Read: docs/specs/messaging/messaging.md section 4.8 "Delivery and receipts"; docs/build/conventions.md section 6 "Simulated and real checks"
- Files: change `src/messaging/delivery.ts`; change `src/messaging/queue.ts`; create `tests/receipts.test.ts`
- Gives:
  - `ReceiptLog` in `src/messaging/delivery.ts`: `interface ReceiptLog { sent(eventId: string, at: number): Promise<Outcome<void>>; receipt(eventId: string, at: number): Promise<Outcome<void>>; due(now: number): Promise<Outcome<string[]>> }`
  - `openReceiptLog` in `src/messaging/delivery.ts`: `openReceiptLog(records: RecordStore): ReceiptLog`
  - `removePendingEvent` in `src/messaging/queue.ts`: `removePendingEvent(records: RecordStore, account: string, deviceId: string, groupId: string, number: number): Promise<Outcome<boolean>>`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `pendingEventsOf` in `src/messaging/queue.ts`: `pendingEventsOf(records: RecordStore, account: string, deviceId: string): Promise<Outcome<PendingEvent[]>>` (M1-S2-T08)
  - `ConfirmationLog` in `src/groups/events.ts`: `interface ConfirmationLog { confirm(group: string, member: string, number: number): Promise<Outcome<void>>; ready(group: string, member: string, number: number): Promise<Outcome<boolean>> }` (M1-S2-T06)
  - `FrameTable` in `src/session/frames.ts`: `interface FrameTable { set(type: string, handler: FrameHandler): void; handle(session: Session, frame: object): Promise<Outcome<object>> }` (M1-S2-T03)
  - `deliverPendingEvents` in `src/messaging/delivery.ts`: `deliverPendingEvents(records: RecordStore, log: ConfirmationLog, session: Session, limit: number): Promise<Outcome<number>>` (M1-S2-T09)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** A receipt of a member removes its pending event and confirms the event of its group. An event whose receipt does not arrive in 30 seconds is sent again.

**Steps**
1. Add `removePendingEvent` to `src/messaging/queue.ts`. The function removes the pending event of one member, one group and one number, and it gives `failure("not_found", "There is no pending event of this member.")` when the event is gone.
2. Add `ReceiptLog` and `openReceiptLog` to `src/messaging/delivery.ts`. The log records the time of the last send of a pending event and the time of its receipt.
3. The `FrameTable` gets the type `receipt`. The frame carries the keys `group_id` and `number`, and a frame without both keys gets an `error` frame with the code `bad_request`.
4. A receipt removes the pending event with `removePendingEvent` and records the confirmation in `ConfirmationLog`, so a barrier of the member can pass.
5. The log lists the events whose receipt is late, and `deliverPendingEvents` sends an event again 30 seconds after its last send.
6. A member can receive one event more than one time, and the queue holds no copy of an event after its receipt.
7. The gateway reads the events of the member with `pendingEventsOf` before it sends them again, so a removed event is not sent.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-34: a receipt needs the keys group_id and number` | `tests/receipts.test.ts` | A `receipt` frame with the keys `group_id` and `number` is accepted, and a frame without the key `number` gives an `error` frame with the code `bad_request`. |
| `MSG-35: a receipt removes the pending event` | same | After a receipt for the group `g1` and the number `1`, the queue of `d1` holds no pending event and the log holds the confirmation. |
| `MSG-36: an event without a receipt comes again after 30 seconds` | same | With the clock advanced by 31 seconds and no receipt, the session of `d1` receives the `event` frame a second time. |

**Acceptance**

```sh
bun test tests/receipts.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0

**Done when**
- [ ] A receipt of a member removes no event of another member.
- [ ] The second send of an event keeps its event number.

### M1-S2-T11 Accept a publish request of a sender

- Size: medium
- Depends on: M1-S2-T03, M1-S2-T07, M1-S2-T08
- Implements: MSG-1, MSG-2, MSG-3, MSG-4, MSG-5, MSG-6, MSG-23, MSG-24
- Read: docs/specs/messaging/messaging.md section 4.2 "The publish request and the publish frame"; docs/specs/messaging/messaging.md section 4.5 "Topic settings"
- Files: create `src/messaging/publish.ts`; create `tests/publish-request.test.ts`
- Gives:
  - `PublishRequest` in `src/messaging/publish.ts`: `interface PublishRequest { recipient: string; channel: string; topic: string; message: string; ttlSeconds: number | null; displayText: string | null; idempotencyKey: string }`
  - `MessageRecord` in `src/messaging/publish.ts`: `interface MessageRecord { id: string; sender: string; recipient: string; channel: string; groupId: string; topic: string; sequence: number; expiresAt: number; message: string }`
  - `checkPublishRequest` in `src/messaging/publish.ts`: `checkPublishRequest(request: Request, claims: TokenClaims, devices: DeviceStore, groups: GroupStore): Promise<Outcome<PublishRequest>>`
  - `publishAnswer` in `src/messaging/publish.ts`: `publishAnswer(status: number, messageId: string, sequence: number): Response`
- Uses:
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }` (M1-S1-T03)
  - `TokenCheck` in `src/auth/tokens.ts`: `type TokenCheck = (request: Request) => Promise<Outcome<TokenClaims>>` (M1-S1-T05)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M1-S2-T03)
  - `PublishPolicy` in `src/config.ts`: `interface PublishPolicy { permits(service: string, account: string, topic: string): boolean }` (M1-S1-T01)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)
  - `nextSequence` in `src/messaging/queue.ts`: `nextSequence(records: RecordStore, groupId: string, topic: string): Promise<Outcome<number>>` (M1-S2-T08)
  - `addPendingEvent` in `src/messaging/queue.ts`: `addPendingEvent(records: RecordStore, record: GroupRecord, event: PendingEvent): Promise<Outcome<number>>` (M1-S2-T08)
  - `messageExpiry` in `src/messaging/topics.ts`: `messageExpiry(settings: TopicSettings | null, ttlSeconds: number | null, now: number): number` (M1-S2-T07)

**Goal.** A sender posts a message, and the gateway checks the request and the settings of the topic. The gateway gives the message its identifier and its sequence number, and it queues one event for each member.

**Steps**
1. Create `src/messaging/publish.ts` with `PublishRequest`, `MessageRecord`, `checkPublishRequest` and `publishAnswer`. The route is `POST /v1/messages`, and a request with another method gets status 405.
2. The function `checkPublishRequest` needs a token that `TokenCheck` accepts. A request without a valid connection token gets `problem(401, "Unauthorized", "The connection token is absent or not valid.")`.
3. A request of a service that no rule of `PublishPolicy` permits gets `problem(403, "Forbidden", "No rule permits this service, account and topic.")`.
4. A recipient, a topic or a channel that is not valid gets `problem(400, "Invalid request", "The recipient, the topic or the channel is not valid.")`. A topic has 1 to 128 printable characters and a channel is `device`, `service` or `conversation`.
5. The gateway finds the device of the sender with `DeviceStore` and the group of the message with `GroupStore`.
6. The identifier of a message is a UUID of version 7, and the sequence number comes from `nextSequence` for the group and the topic of the message.
7. The expiry time comes from `messageExpiry` with the settings of the topic of the recipient, so a topic without settings gives 86400 seconds and a shorter time to live wins.
8. The gateway writes the `MessageRecord`, adds one pending event for each member with `addPendingEvent`, and `publishAnswer` answers status 202 with the keys `message_id` and `sequence`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-1 MSG-2: a publish request needs its path, method and token` | `tests/publish-request.test.ts` | A `GET` request to `/v1/messages` gives status `405`, and a `POST` request without an `Authorization` header gives status `401`. |
| `MSG-3: a service without a rule gets 403` | same | A publish request of the service `p1` for the account `a1` and the topic `alerts` with an empty policy gives status `403`. |
| `MSG-4: an invalid recipient, topic or channel gets 400` | same | A request with the channel `room` gives status `400`, and a request with an empty topic gives status `400`. |
| `MSG-5 MSG-6: the answer carries the identifier and the sequence` | same | The answer of a valid request has the status `202` and the keys `message_id` and `sequence`, and the identifier has the form of a UUID of version `7`. |
| `MSG-23: a topic without settings gives a lifetime of 24 hours` | same | A message on a topic without settings has an expiry time that is `86400` seconds after the time of the acceptance. |
| `MSG-24: the shorter time to live wins` | same | A message with the time to live `60` on the same topic has an expiry time that is `60` seconds after the time of the acceptance. |

**Acceptance**

```sh
bun test tests/publish-request.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/messaging/publish.ts` writes no device token to a log.
- [ ] The message record holds the text of the application message and no key of the group.

### M1-S2-T12 Check the channel, the grant and the group

- Size: medium
- Depends on: M1-S2-T11
- Implements: MSG-7, MSG-8, MSG-9, MSG-10, MSG-11, MSG-12, MSG-16, MSG-45
- Read: docs/specs/messaging/messaging.md section 4.3 "The publish policy"; docs/specs/messaging/messaging.md section 4.4 "The grants"
- Files: change `src/messaging/publish.ts`; create `tests/channels.test.ts`
- Gives:
  - `checkChannel` in `src/messaging/publish.ts`: `checkChannel(request: PublishRequest, sender: string, grants: GrantStore, policy: PublishPolicy, groups: GroupStore, devices: DeviceStore): Promise<Outcome<string>>`
  - `markReplied` in `src/messaging/publish.ts`: `markReplied(grants: GrantStore, recipient: string, sender: string): Promise<Outcome<void>>`
- Uses:
  - `PublishRequest` in `src/messaging/publish.ts`: `interface PublishRequest { recipient: string; channel: string; topic: string; message: string; ttlSeconds: number | null; displayText: string | null; idempotencyKey: string }` (M1-S2-T11)
  - `GrantStore` in `src/messaging/grants.ts`: `interface GrantStore { set(account: string, sender: string, state: string): Promise<Outcome<void>>; get(account: string, sender: string): Promise<Outcome<string>>; list(account: string): Promise<Outcome<string[]>>; remove(account: string, sender: string): Promise<Outcome<void>> }` (M1-S2-T07)
  - `GroupStore` in `src/groups/groups.ts`: `interface GroupStore { create(record: GroupRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<GroupRecord>>; save(record: GroupRecord): Promise<Outcome<void>>; find(key: string): Promise<Outcome<GroupRecord>> }` (M1-S2-T03)
  - `PublishPolicy` in `src/config.ts`: `interface PublishPolicy { permits(service: string, account: string, topic: string): boolean }` (M1-S1-T01)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** The gateway checks the channel of a message, the permission of its sender and the group of its recipient. An accepted message between two accounts sets the grant of the sender to replied.

**Steps**
1. Add `checkChannel` and `markReplied` to `src/messaging/publish.ts`. The function `checkChannel` takes the channel, the sender, the recipient and the topic of a `PublishRequest`.
2. A message of a service on a channel other than `service` gets `failure("bad_request", "A service sends only on the channel service.")`.
3. A message on the channel `device` whose recipient is not the account of the sender gets `failure("forbidden", "A device message goes only to its own account.")`.
4. A message on the channel `conversation` needs a grant of the recipient for the sender in `GrantStore` with the state `granted` or `replied`. A message without a grant gets `failure("forbidden", "The recipient has no grant for this sender.")`.
5. A message on the channel `service` needs a rule of `PublishPolicy` or a grant of the account for the service. A message without both gets `failure("forbidden", "No rule and no grant permit this service.")`.
6. The gateway finds the group of the channel, the sender and the recipient in `GroupStore`. A message without an unbroken group gets `failure("conflict", "There is no group for this channel, sender and recipient.")`.
7. A sender that is not a member of the group gets `failure("forbidden", "The sender is not a member of the group.")`, and a recipient account without a device in `DeviceStore` gets `failure("not_found", "The recipient has no registered device.")`.
8. When the gateway accepts a message from an account to another account, `markReplied` sets the grant of the sender in the grant store of the recipient to `replied`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-7: a recipient without a device gets 404` | `tests/channels.test.ts` | A publish request for the account `a9`, which has no device, gives the status `404`. |
| `MSG-8 MSG-9: a service and a device message use their channel` | same | A message of the service `p1` on the channel `device` gives the status `400`, and a device message of `a1` for the account `a2` on the channel `device` gives the status `403`. |
| `MSG-10: a conversation message needs a grant` | same | A message from `d1` of `a1` to `a2` on the channel `conversation` without a grant gives the status `403`, and with a grant it gives the status `202`. |
| `MSG-11 MSG-12: the group and the member are checked` | same | A message without an unbroken group gives the status `409`, and a message from a device that is not a member of the group gives the status `403`. |
| `MSG-16: an accepted message sets the grant to replied` | same | After a message from `a1` to `a2`, the grant of `a1` in the store of `a2` has the state `replied`. |
| `MSG-45: a reply to a service needs a rule or a grant` | same | A message from `d1` of `a1` to the service `p1` without a rule and without a grant gives the status `403`. |

**Acceptance**

```sh
bun test tests/channels.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `checkChannel` creates no grant of its own.
- [ ] A rejected message changes no grant and no record of the queue.

### M1-S2-T13 Keep the idempotency keys and the rate limit

- Size: medium
- Depends on: M1-S2-T12
- Implements: MSG-17, MSG-18, MSG-19, MSG-39, MSG-46
- Read: docs/specs/messaging/messaging.md section 4.11 "Idempotency"; docs/specs/messaging/messaging.md section 4.4 "The grants"
- Files: create `src/messaging/idempotency.ts`; create `src/messaging/ratelimit.ts`; change `src/messaging/publish.ts`; create `tests/idempotency.test.ts`; create `tests/ratelimit.test.ts`
- Gives:
  - `IdempotencyStore` in `src/messaging/idempotency.ts`: `interface IdempotencyStore { find(sender: string, key: string): Promise<Outcome<string>>; save(sender: string, key: string, digest: string, messageId: string, at: number): Promise<Outcome<void>>; sweep(now: number): Promise<Outcome<number>> }`
  - `openIdempotencyStore` in `src/messaging/idempotency.ts`: `openIdempotencyStore(records: RecordStore): IdempotencyStore`
  - `RateLimiter` in `src/messaging/ratelimit.ts`: `interface RateLimiter { take(sender: string, now: number): Outcome<number> }`
  - `createRateLimiter` in `src/messaging/ratelimit.ts`: `createRateLimiter(limit: number, windowSeconds: number, clock: Clock): RateLimiter`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `Clock` in `src/clock.ts`: `interface Clock { now(): number }` (M1-S1-T01)
  - `GrantStore` in `src/messaging/grants.ts`: `interface GrantStore { set(account: string, sender: string, state: string): Promise<Outcome<void>>; get(account: string, sender: string): Promise<Outcome<string>>; list(account: string): Promise<Outcome<string[]>>; remove(account: string, sender: string): Promise<Outcome<void>> }` (M1-S2-T07)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)

**Goal.** A repeated idempotency key gives the first message, and a sender that sends too many requests is refused. A message from a service creates no grant for that service.

**Steps**
1. Create `src/messaging/idempotency.ts` with `IdempotencyStore` and `openIdempotencyStore`. One key is one record of `RecordStore` with the kind `idempotency-key`.
2. The record holds the sender, the key, a digest of the application message and the identifier of the first message. It holds no copy of the message.
3. A repeated key with the same digest gives the identifier of the first message, and a repeated key with another digest gets `problem(409, "Conflict", "The idempotency key belongs to another message.")`.
4. The store removes a key 3600 seconds after its first use, and the time comes from the `Clock` of the gateway.
5. Create `src/messaging/ratelimit.ts` with `RateLimiter` and `createRateLimiter`. The limiter counts the publish requests of one sender in one window.
6. A sender with more than 120 publish requests in one minute gets `problem(429, "Too many requests", "The sender exceeds 120 publish requests per minute.")`.
7. The gateway creates no grant for a service when it accepts a message from that service, so the `GrantStore` of the recipient keeps no entry for the service.
8. The limiter keeps its counters in memory and starts again at a restart of the gateway, and the keys stay in the data directory.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-17: a repeated key gives the first identifier` | `tests/idempotency.test.ts` | Two publish requests with the key `k1` and the same application message answer the same `message_id`. |
| `MSG-18: a repeated key with another message gets 409` | same | A second request with the key `k1` and another application message gives the status `409`. |
| `MSG-19: a key is kept for one hour` | same | After the clock advances by 3600 seconds, a request with the key `k1` gives a new `message_id`. |
| `MSG-39: more than 120 requests in a minute get 429` | `tests/ratelimit.test.ts` | The 121st publish request of one sender in one minute gives the status `429`. |
| `MSG-46: a message from a service creates no grant` | same | After a message from the service `p1` to `a1` under a rule, the grants of `a1` hold no entry for `p1` and a reply from `d1` to `p1` without a rule gives the status `403`. |

**Acceptance**

```sh
bun test tests/idempotency.test.ts tests/ratelimit.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The record of an idempotency key holds a digest and no text of a message.
- [ ] The limiter counts one sender and no other sender.

### M1-S2-T14 Answer a publish frame and drop the message copy

- Size: medium
- Depends on: M1-S2-T05, M1-S2-T13
- Implements: MSG-40, MSG-41, MSG-42, MSG-43, MSG-44, GTW-19
- Read: docs/specs/messaging/messaging.md section 4.12 "The answers to a member"; docs/specs/gateway/gateway.md section 4.7 "The data directory"
- Files: change `src/messaging/publish.ts`; change `src/groups/messages.ts`; create `scripts/demo-s2.ts`; create `tests/publish-frame.test.ts`; create `tests/message-copy.test.ts`
- Gives:
  - `publishedFrame` in `src/messaging/publish.ts`: `publishedFrame(requestId: string, messageId: string, sequence: number): object`
  - `errorFrame` in `src/messaging/publish.ts`: `errorFrame(requestId: string, code: string, status: number): object`
  - `removeApplicationMessage` in `src/groups/messages.ts`: `removeApplicationMessage(records: RecordStore, groupId: string, messageId: string): Promise<Outcome<void>>`
- Uses:
  - `FrameTable` in `src/session/frames.ts`: `interface FrameTable { set(type: string, handler: FrameHandler): void; handle(session: Session, frame: object): Promise<Outcome<object>> }` (M1-S2-T03)
  - `Session` in `src/session/handshake.ts`: `interface Session { id: string; state: SessionState; account: string; member: string; send(frame: object): void; close(code: number): void }` (M1-S1-T08)
  - `MessageRecord` in `src/messaging/publish.ts`: `interface MessageRecord { id: string; sender: string; recipient: string; channel: string; groupId: string; topic: string; sequence: number; expiresAt: number; message: string }` (M1-S2-T11)
  - `checkChannel` in `src/messaging/publish.ts`: `checkChannel(request: PublishRequest, sender: string, grants: GrantStore, policy: PublishPolicy, groups: GroupStore, devices: DeviceStore): Promise<Outcome<string>>` (M1-S2-T12)
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `storeApplicationMessage` in `src/groups/messages.ts`: `storeApplicationMessage(records: RecordStore, groupId: string, messageId: string, message: string): Promise<Outcome<void>>` (M1-S2-T05)

**Goal.** A member publishes a message on its session and gets a `published` frame or an `error` frame. The data directory keeps no copy of a message after its last pending event is gone.

**Steps**
1. Add `publishedFrame` and `errorFrame` to `src/messaging/publish.ts`. The frame `published` carries the keys `request_id`, `message_id` and `sequence`.
2. The frame `error` carries the keys `request_id`, `code` and `status`, and the status of a code is the status of table 4 of the messaging specification.
3. The `FrameTable` handler of the type `publish` uses the member of the `Session` as the sender of the message and runs `checkChannel` before it writes the message.
4. An accepted frame answers `publishedFrame` with the request identifier of the frame. A rejected frame answers `errorFrame` and keeps the session open.
5. Add `removeApplicationMessage` to `src/groups/messages.ts`. The function removes the record of the kind `application-message` from `RecordStore`.
6. The gateway calls `removeApplicationMessage` when the last pending event of a message is gone, so the data directory keeps no copy of the message.
7. The handler of the type `publish` stores the message with `storeApplicationMessage` and writes one `MessageRecord` for the queue.
8. The demonstration script `scripts/demo-s2.ts` starts a gateway, registers two devices, creates a group, publishes a message from the first device and shows the event on the session of the second device.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-40 MSG-41: a publish frame uses the member of the session` | `tests/publish-frame.test.ts` | A `publish` frame from the session of device `d1` answers a `published` frame, and the sender of the message is `d1`. |
| `MSG-42: the published frame carries its three keys` | same | The `published` frame holds the request identifier `r1`, a `message_id` and the sequence `1`. |
| `MSG-43 MSG-44: a rejected frame gives an error frame and keeps the session` | same | A `publish` frame with an application message of the wrong epoch gives an `error` frame with the request identifier `r2`, the code `conflict` and the status `409`, and the session stays open. |
| `GTW-19: the data directory keeps no copy after the last receipt` | `tests/message-copy.test.ts` | After the receipt of the only pending event, no file of the data directory contains the text `bWVzc2FnZS1tYXJrZXItMg`. |
| `GTW-19: the message stays while a pending event is in the queue` | same | Before the receipt, the record of the kind `application-message` holds the text `bWVzc2FnZS1tYXJrZXItMg`. |

**Acceptance**

```sh
bun test tests/publish-frame.test.ts tests/message-copy.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The demonstration script reads no secret of a person.
- [ ] The handler of the type `publish` keeps the session open after every rejected frame.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/keypackages.test.ts tests/keypackage-directory.test.ts tests/group-creation.test.ts tests/commit-checks.test.ts tests/commit-accept.test.ts tests/application-messages.test.ts tests/group-events.test.ts tests/broken-group.test.ts tests/restart.test.ts tests/grants.test.ts tests/topics.test.ts tests/pending-events.test.ts tests/delivery.test.ts tests/expiry.test.ts tests/receipts.test.ts tests/publish-request.test.ts tests/channels.test.ts tests/idempotency.test.ts tests/ratelimit.test.ts tests/publish-frame.test.ts tests/message-copy.test.ts
```

Expected: exit code 0; `77 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches an encrypted message travel from one device to another.

```sh
bun run scripts/demo-s2.ts
```

Expected: `message published for topic alerts` and `event 1 delivered to d2`

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M1-S2-T01 | none | The key package checks are plain functions over the request and the pool. |
| M1-S2-T02 | none | The take and the directory are plain modules over the pool and the router. |
| M1-S2-T03 | none | The group store and the frame table are plain modules. |
| M1-S2-T04 | none | The commit checks read the group and the pool and need no skill. |
| M1-S2-T05 | none | The commit acceptance and the message checks are plain modules. |
| M1-S2-T06 | none | The event log, the confirmation log and the broken flag are plain modules. |
| M1-S2-T07 | none | The grants and the topic settings are plain modules over the store. |
| M1-S2-T08 | none | The queue and the sequence numbers are plain modules over the store. |
| M1-S2-T09 | none | The delivery reads the queue and the confirmation log and needs no skill. |
| M1-S2-T10 | none | The receipts and the resend are plain modules over the queue. |
| M1-S2-T11 | none | The publish request is a plain module over the store, the groups and the router. |
| M1-S2-T12 | none | The channel checks read the grants, the policy and the groups. |
| M1-S2-T13 | none | The idempotency keys and the rate limit are plain modules. |
| M1-S2-T14 | none | The publish frame and the demonstration script need no skill. |
