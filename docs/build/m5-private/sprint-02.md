# M5-S2 Private conversations

Milestone: M5 private messages
Sprint: M5-S2
Depends on: M5-S1
Requirements: IDN 4, 12, 35, 40-41; LIB 1, 3-24, 26-41
Specifications: docs/specs/identity/identity.md, docs/specs/client/client-library.md
Tasks: 11
New dependencies: ts-mls (group encryption of RFC 9420 in the exact version 2.0.0), @noble/hashes (the entry file of ts-mls imports it, exact version 2.4.0)

## Goal

Two applications exchange encrypted text messages through the client library.
A person accepts a message request, blocks an account and sets a timer.
The gateway holds no text of a message.

## Prerequisites

Sprint M5-S1 must be complete.

```sh
bun run check
```

Expected: exit code 0.

## Deliveries

- D1: The library gets a token, registers its device and holds a session (M5-S2-T01, M5-S2-T02)
- D2: Two members exchange a message with keys that the gateway does not hold (M5-S2-T03, M5-S2-T04)
- D3: Each message arrives one time after a fault, a retry or a restart (M5-S2-T05, M5-S2-T06)
- D4: A person decides about a message request and blocks an account (M5-S2-T07)
- D5: A message disappears after its timer, and the script shows the sprint (M5-S2-T08, M5-S2-T09)
- D6: The library resists a false gateway, starts without a network and ends completely (M5-S2-T10, M5-S2-T11)

## Tasks

### M5-S2-T01 Get connection tokens and register the device

- Size: medium
- Depends on: M5-S1-T03
- Implements: LIB-5, LIB-6, LIB-35
- Read: docs/specs/client/client-library.md section 4.1 "The role of the client library"
- Files: create `src/client/token.ts`; create `tests/client-token.test.ts`
- Gives:
  - `TokenSource` in `src/client/token.ts`: `interface TokenSource { origin: string; pair(): Promise<{ accessToken: string; idToken: string; boundKeys: CryptoKeyPair }> }`
  - `ConnectionTokens` in `src/client/token.ts`: `interface ConnectionTokens { current(): Promise<Outcome<{ token: string; expiresAt: number }>>; proof(method: string, url: string, token: string): Promise<string> }`
  - `openConnectionTokens` in `src/client/token.ts`: `openConnectionTokens(source: TokenSource, identity: Identity, clock: Clock): ConnectionTokens`
  - `PushDestination` in `src/client/token.ts`: `interface PushDestination { platform: string; token: string }`
  - `ensureDevice` in `src/client/token.ts`: `ensureDevice(source: TokenSource, identity: Identity, push: PushDestination | null, clock: Clock): Promise<Outcome<void>>`
- Uses:
  - `Identity` in `src/client/identity.ts`: `interface Identity { account: string; deviceId: string; identityKey: string; signatureKeys: CryptoKeyPair; certificate: string; sign(bytes: Uint8Array): Promise<string> }` (M5-S1-T03)
  - `unknown` in `src/result.ts`: `unknown(cause: string): Unknown` (M1-S1-T01)

**Goal.** The library changes the token pair of the application into a connection token. A new device registers itself before its first session.

**Steps**
1. Create `src/client/token.ts`. `openConnectionTokens` sends the token pair and the two proofs to `POST /v1/token` and keeps the answer in memory only.
2. The binding proof uses `boundKeys`, and the signature proof uses the signature key of `Identity`. Each request gets a new `jti`.
3. `ensureDevice` asks for a registration token with the purpose `device_registration` and registers the device with the platform and the token of `push`, or with the platform `none`. The body names one key package identifier, because it gives the kind `client`.
4. If the exchange answers 401 or 403, give `failure("refused", "The gateway refused the token pair.")`. If it answers 429, give `failure("rate_limited", "The gateway limits the token exchange.")`.
5. For a network fault or a status of 500 or more, give the kind `unknown` with the cause "The gateway did not answer the token request.".

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-5: a token pair gives a connection token` | `tests/client-token.test.ts` | The test gateway accepts the token of `current` at a route, and a second call in its lifetime sends `0` new requests. |
| `LIB-6: a new device registers itself` | same | After `ensureDevice` the gateway holds `d1` for `a1`, and `current` then gives a token. |
| `LIB-35: the push destination decides the platform` | same | A registration with a web push subscription has the platform `webpush`, and one without has the platform `none`. |
| `LIB-5: a refused token pair is a failure` | same | The status `401` gives the failure `refused`, and a closed port gives the kind `unknown`. |

**Acceptance**

```sh
bun test tests/client-token.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] No token is in the storage and in no message of a failure.

### M5-S2-T02 Hold one session and restore it

- Size: medium
- Depends on: M5-S2-T01
- Implements: LIB-7, LIB-8
- Read: docs/specs/client/client-library.md section 4.1 "The role of the client library"
- Files: create `src/client/connection.ts`; create `tests/client-connection.test.ts`
- Gives:
  - `Connection` in `src/client/connection.ts`: `interface Connection { send(frame: object): Promise<Outcome<object>>; onFrame(type: string, handler: (frame: object) => Promise<void>): void; onOpen(handler: () => Promise<void>): void; close(): void }`
  - `openConnection` in `src/client/connection.ts`: `openConnection(tokens: ConnectionTokens, identity: Identity, clock: Clock, connect: (url: string) => WebSocket): Connection`
- Uses:
  - `ConnectionTokens` in `src/client/token.ts`: `interface ConnectionTokens { current(): Promise<Outcome<{ token: string; expiresAt: number }>>; proof(method: string, url: string, token: string): Promise<string> }` (M5-S2-T01)
  - `Identity` in `src/client/identity.ts`: `interface Identity { account: string; deviceId: string; identityKey: string; signatureKeys: CryptoKeyPair; certificate: string; sign(bytes: Uint8Array): Promise<string> }` (M5-S1-T03)
  - `unknown` in `src/result.ts`: `unknown(cause: string): Unknown` (M1-S1-T01)

**Goal.** The library holds one session, renews its token and connects again after a fault.

**Steps**
1. Create `src/client/connection.ts`. `openConnection` opens `/v1/connect` and sends an `authenticate` frame with a token and a new proof.
2. Send a new `authenticate` frame when 60 seconds or less remain before the expiry of the token.
3. After a closed session wait 1 second, and double the delay to a maximum of 60 seconds. Set the delay to 1 second after a session stays open for 60 seconds.
4. After the close code 4403 do not connect again, and give `failure("forbidden", "The gateway refused the device or the account.")` to each open `send`.
5. `send` gives the answer frame with the same request identifier. If the session closes first, give the kind `unknown` with the cause "The session closed before the answer.".
6. Answer each `heartbeat` frame.
7. Give each other frame to the handler of its type, one after the other for each type. Never let a handler delay an answer frame.
8. Call each handler of `onOpen` after each accepted `authenticate` frame of a new session.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-7: the token is renewed before its expiry` | `tests/client-connection.test.ts` | With a token of 300 seconds, the library sends a second `authenticate` frame at `240` seconds. |
| `LIB-8: the delay doubles up to 60 seconds` | same | Eight closed sessions give the delays `1, 2, 4, 8, 16, 32, 60, 60`. |
| `LIB-8: a refused device does not connect again` | same | After the code `4403` the count of new connections is `0`. |
| `LIB-7: a handler can send and wait` | same | A handler of an `event` frame that waits for `send` gets the answer. |
| `LIB-7: an open request is not known after a fault` | same | A session that closes before the answer gives the kind `unknown`. |

**Acceptance**

```sh
bun test tests/client-connection.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The module reads the time only from the clock of its caller.

### M5-S2-T03 Add the group engine over the protocol package

- Size: medium
- Depends on: M5-S1-T07
- Implements: IDN-4, IDN-12, IDN-41, LIB-1, LIB-4
- Read: docs/specs/identity/identity.md section 4.2 "The device certificate"; docs/specs/client/client-library.md section 4.2 "What the gateway can see"
- Files: create `src/client/mls.ts`; change `package.json`; change `bun.lock`; create `tests/client-mls.test.ts`
- Gives:
  - `GroupState` in `src/client/mls.ts`: `interface GroupState { groupId: string; epoch: number; bytes: string; accounts: string[]; leaves: string[] }`
  - `CommitRule` in `src/client/mls.ts`: `type CommitRule = (change: { committer: string; added: string[]; removed: string[] }) => boolean`
  - `Processed` in `src/client/mls.ts`: `interface Processed { state: GroupState; content: string | null; sender: string }`
  - `GroupEngine` in `src/client/mls.ts`: `interface GroupEngine { keyPackage(): Promise<Outcome<object>>; create(groupId: string): Promise<Outcome<GroupState>>; change(state: GroupState, add: string[], remove: string[], treeInWelcome: boolean): Promise<Outcome<{ state: GroupState; commit: string; welcome: string | null; tree: string }>> }`
  - `GroupCrypto` in `src/client/mls.ts`: `interface GroupCrypto { join(welcome: string, tree: string | null): Promise<Outcome<GroupState>>; encrypt(state: GroupState, content: string): Promise<Outcome<{ state: GroupState; message: string }>>; process(state: GroupState, payload: string, rule: CommitRule): Promise<Outcome<Processed>> }`
  - `joined` in `src/client/mls.ts`: `joined(welcome: string): Promise<Outcome<void>>`
  - `openGroupEngine` in `src/client/mls.ts`: `openGroupEngine(identity: Identity, book: ContactBook, store: SealedStore): GroupEngine & GroupCrypto`
- Uses:
  - `Identity` in `src/client/identity.ts`: `interface Identity { account: string; deviceId: string; identityKey: string; signatureKeys: CryptoKeyPair; certificate: string; sign(bytes: Uint8Array): Promise<string> }` (M5-S1-T03)
  - `ContactBook` in `src/client/contacts.ts`: `interface ContactBook { read(account: string): Promise<Outcome<Contact | null>>; pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>>; verify(account: string, key: string): Promise<Outcome<Contact>>; present(account: string, key: string): Promise<Outcome<Contact>> }` (M5-S1-T07)
  - `checkMember` in `src/client/contacts.ts`: `checkMember(book: ContactBook, credential: string, signatureKey: string): Promise<Outcome<Contact>>` (M5-S1-T07)
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }` (M5-S1-T02)

**Goal.** One module holds each use of the package `ts-mls`. Another package can replace it without a change of another file.

**Steps**

1. Add `ts-mls` in the exact version `2.0.0` and `@noble/hashes` in the exact version `2.4.0` to `package.json`. Use the cipher suite 1, which is the suite of the gateway.
2. Create `src/client/mls.ts`. The credential of each leaf is a basic credential whose identity is the device certificate. Give the package an authentication service that calls `checkMember` for each credential. Never use the test service of the package that accepts each credential.
3. Each entry of `add` is the JSON of a taken key package with the requested `account`. If its certificate names another account, give `failure("other_account", "The key package belongs to another account.")`.
4. `change` makes one commit with its adds and removes and gives the ratchet tree. With `treeInWelcome` the encrypted welcome holds the tree too, and `join` then gets `null`. `join` checks each leaf with `checkMember`. The leaf of the own device must have the own certificate.
5. `process` calls `CommitRule` before it applies a commit. For `false` give `failure("commit_refused", "The commit breaks a rule of the group.")`. `sender` is the account of the checked certificate of the leaf that signed the message. It never comes from the gateway.
6. For a payload that does not decrypt give `failure("decrypt", "The message does not decrypt.")`. For a key package without `mls` give `failure("key_package", "The key package has no protocol part.")`.
7. Overwrite each used key that the package reports, and keep only the newest state of a group. Keep no key of an earlier epoch.
8. Store the private part of a key package before `keyPackage` gives its public part. The member `joined` of `GroupCrypto` removes the private part after the caller stored the group.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-4: the credential of a leaf is the device certificate` | `tests/client-mls.test.ts` | The identity bytes of a new key package equal `Identity.certificate`. |
| `IDN-12: a key package without a protocol part is refused` | same | `change` with a key package without `mls` gives the failure `key_package`. |
| `LIB-4: a used message key is gone` | same | The second `process` of one message with the stored state gives the failure `decrypt`. |
| `LIB-4: a stored key package survives a restart` | same | A second engine over the same storage joins with a welcome for the first key package. |
| `LIB-1: the library builds for a browser` | same | A build for the target `browser` succeeds, and its output has `0` imports of `bun:` or `node:`. |
| `IDN-4: two members exchange a message` | same | `a1` creates a group and adds `a2`, and `a2` decrypts the text `hello`. |
| `IDN-41: a key package of another account is refused` | same | A request for `a2` with the key package of the contact `a3` gives the failure `other_account`. |
| `IDN-4: a member with an unknown identity is refused` | same | `change` with the key package of an account that is no contact gives the failure `unknown_member`. |

**Acceptance**

```sh
bun test tests/client-mls.test.ts
bun run check
```

Expected: `8 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] Only `src/client/mls.ts` imports `ts-mls`.
- [ ] The lock file holds the exact version `2.0.0`.

### M5-S2-T04 Encode the content of a message

- Size: small
- Depends on: none
- Implements: LIB-10, LIB-11, LIB-28, LIB-29
- Read: docs/specs/client/client-library.md section 4.2 "What the gateway can see"; docs/specs/client/client-library.md section 4.5 "Disappearing messages"
- Files: create `src/client/content.ts`; create `tests/client-content.test.ts`
- Gives:
  - `Content` in `src/client/content.ts`: `interface Content { version: 1; kind: string; id: string; timer: number | null; sentAt: number; body: object }`
  - `encodeContent` in `src/client/content.ts`: `encodeContent(content: Content): Outcome<string>`
  - `decodeContent` in `src/client/content.ts`: `decodeContent(text: string): Outcome<Content>`
- Uses: none

**Goal.** Each message has one versioned form. The padded size hides the exact length of a text.

**Steps**
1. Create `src/client/content.ts`. `encodeContent` writes JSON and adds space characters until the UTF-8 size is a multiple of 256 bytes.
2. The kinds are `text`, `timer` and `chat_state`. For another kind `decodeContent` gives `failure("content_kind", "The kind of the content is not known.")`.
3. For a text of more than 16384 bytes give `failure("too_large", "The text is larger than 16384 bytes.")`.
4. The timer is `null` or a whole number of 5 to 2419200 seconds. For another value give `failure("timer", "The timer is not valid.")`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-10: the limit of a text is 16384 bytes` | `tests/client-content.test.ts` | A text of `16384` bytes is encoded, and one of `16385` bytes gives the failure `too_large`. |
| `LIB-11: the size is a multiple of 256 bytes` | same | Texts of 1 and 100 bytes both give `256` bytes. |
| `LIB-28: the limits of a timer` | same | The values `4` and `2419201` give the failure `timer`, and `5`, `2419200` and `null` are accepted. |
| `LIB-29: the timer is in the content` | same | `decodeContent` of a text with the timer 60 gives `60`. |

**Acceptance**

```sh
bun test tests/client-content.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The module has no state.

### M5-S2-T05 Process events and send receipts

- Size: medium
- Depends on: M5-S2-T02, M5-S2-T03, M5-S2-T04
- Implements: LIB-3, LIB-15, LIB-16, LIB-17
- Read: docs/specs/client/client-library.md section 4.1 "The role of the client library"
- Files: create `src/client/groups.ts`; create `src/client/inbox.ts`; create `tests/client-inbox.test.ts`
- Gives:
  - `GroupEntry` in `src/client/groups.ts`: `interface GroupEntry { kind: string; accounts: string[]; state: GroupState | null; number: number; sequence: number | null; pending: PendingCommit | null; outgoing: OutgoingMessage[]; undelivered: ClientEvent[]; timer: number | null; stalled: boolean }`
  - `PendingCommit` in `src/client/groups.ts`: `interface PendingCommit { commit: string; state: GroupState; epoch: number; proposals: object[] }`
  - `OutgoingMessage` in `src/client/groups.ts`: `interface OutgoingMessage { messageId: string; key: string; epoch: number; message: string; content: Content }`
  - `GroupBook` in `src/client/groups.ts`: `interface GroupBook { read(groupId: string): Promise<Outcome<GroupEntry | null>>; list(): Promise<Outcome<string[]>>; update<T>(groupId: string, change: GroupChange<T>): Promise<Outcome<T>> }`
  - `GroupChange` in `src/client/groups.ts`: `type GroupChange<T> = (entry: GroupEntry | null) => Promise<Outcome<{ entry: GroupEntry | null; result: T }>>`
  - `openGroupBook` in `src/client/groups.ts`: `openGroupBook(store: SealedStore): GroupBook`
  - `JoinRule` in `src/client/inbox.ts`: `interface JoinRule { prepare(): Promise<Outcome<void>>; admit(accounts: string[]): Promise<boolean> }`
  - `ClientEvent` in `src/client/inbox.ts`: `interface ClientEvent { kind: string; groupId: string; messageId: string | null; sender: string | null; content: Content | null; missing: number }`
  - `Inbox` in `src/client/inbox.ts`: `interface Inbox { handle(frame: object): Promise<Outcome<void>>; state(groupId: string): Promise<Outcome<GroupState | null>>; onJoin(rule: JoinRule): void }`
  - `openInbox` in `src/client/inbox.ts`: `openInbox(connection: Connection, identity: Identity, engine: GroupEngine & GroupCrypto, groups: GroupBook, store: SealedStore, emit: (event: ClientEvent) => void): Inbox`
- Uses:
  - `joined` in `src/client/mls.ts`: `joined(welcome: string): Promise<Outcome<void>>` (M5-S2-T03)
  - `checkMember` in `src/client/contacts.ts`: `checkMember(book: ContactBook, credential: string, signatureKey: string): Promise<Outcome<Contact>>` (M5-S1-T07)
  - `Connection` in `src/client/connection.ts`: `interface Connection { send(frame: object): Promise<Outcome<object>>; onFrame(type: string, handler: (frame: object) => Promise<void>): void; onOpen(handler: () => Promise<void>): void; close(): void }` (M5-S2-T02)
  - `GroupState` in `src/client/mls.ts`: `interface GroupState { groupId: string; epoch: number; bytes: string; accounts: string[]; leaves: string[] }` (M5-S2-T03)
  - `CommitRule` in `src/client/mls.ts`: `type CommitRule = (change: { committer: string; added: string[]; removed: string[] }) => boolean` (M5-S2-T03)
  - `GroupCrypto` in `src/client/mls.ts`: `interface GroupCrypto { join(welcome: string, tree: string | null): Promise<Outcome<GroupState>>; encrypt(state: GroupState, content: string): Promise<Outcome<{ state: GroupState; message: string }>>; process(state: GroupState, payload: string, rule: CommitRule): Promise<Outcome<Processed>> }` (M5-S2-T03)
  - `Content` in `src/client/content.ts`: `interface Content { version: 1; kind: string; id: string; timer: number | null; sentAt: number; body: object }` (M5-S2-T04)
  - `decodeContent` in `src/client/content.ts`: `decodeContent(text: string): Outcome<Content>` (M5-S2-T04)
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }` (M5-S1-T02)

**Goal.** The library processes each event one time and in order. A fault between two steps does not lose a message.

**Steps**

1. Create `src/client/groups.ts`. One stored value holds the `GroupEntry` of a group, and only `GroupBook` writes it. `update` runs the changes of one group one after the other with a turn of its own. Do not use `inTurn`: `checkMember` takes that turn inside a change, so both wait forever.
2. Create `src/client/inbox.ts`. For each event, process it, write the entry with the message in `undelivered`, then call `emit`, then send the receipt. Keep the message itself under `message/<messageId>`. If the write does not succeed, send no receipt and give the result of the write.
3. The `messageId` is `<groupId>/<sender>/<content id>` with the sender of `GroupCrypto`. A known `messageId` gives no second message.
4. An event whose text equals `pending.commit` is the own commit: take `pending.state`. A message of the own device needs no decryption. Send the receipt for both.
5. For a welcome call `prepare`, then `join`, then `admit`, write the entry, and then call `joined`. If `prepare` gives no success, send no receipt. The group identifier of the state must equal the one of the event.
6. Give `process` a `CommitRule` that accepts only leaves of the two accounts of a conversation. For a refused commit send a `commit_invalid` frame.
7. For an event number that is not larger than the stored number, send the receipt and do nothing else. If the sequence number jumps, set `missing` to the number of absent messages.
8. If a message does not decrypt, call `emit` with the kind `undecryptable`, store the event number and send the receipt. After a restart, give each stored message without a delivery mark to `emit` again, and set the mark after `emit` returns.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-3: no receipt goes out before the state is stored` | `tests/client-inbox.test.ts` | A storage that refuses the write gives `0` receipts, and after a restart the message arrives one time. |
| `LIB-3: the own events do not stop the inbox` | same | An own message and an own commit give `2` receipts, and the next message of `a2` arrives. |
| `LIB-15: a repeated event gives one message` | same | Two deliveries of the event 3 give `1` message and `2` receipts. |
| `LIB-16: a message that does not decrypt does not stop the next one` | same | A changed message and a valid message give the kinds `undecryptable` and `text`. |
| `LIB-17: a gap is counted` | same | The sequence numbers 1 and 4 give `missing` equal to `2`. |

**Acceptance**

```sh
bun test tests/client-inbox.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The receipt is the last step of each event.

### M5-S2-T06 Send messages and commits with safe retries

- Size: medium
- Depends on: M5-S2-T05
- Implements: IDN-35, LIB-9, LIB-12, LIB-13, LIB-14, LIB-18
- Read: docs/specs/client/client-library.md section 4.3 "The states of a sent message"
- Files: create `src/client/outbox.ts`; create `tests/client-outbox.test.ts`
- Gives:
  - `Outbox` in `src/client/outbox.ts`: `interface Outbox { onAccepted(handler: (messageId: string, at: number) => void): void; send(groupId: string, content: Content): Promise<Outcome<string>>; commit(groupId: string, add: string[], remove: string[]): Promise<Outcome<GroupState>>; resume(): Promise<void> }`
  - `onFailed` in `src/client/outbox.ts`: `onFailed(handler: (messageId: string) => void): void`
  - `openOutbox` in `src/client/outbox.ts`: `openOutbox(connection: Connection, tokens: ConnectionTokens, identity: Identity, engine: GroupEngine & GroupCrypto, groups: GroupBook, book: ContactBook, store: SealedStore, clock: Clock): Outbox`
- Uses:
  - `OutgoingMessage` in `src/client/groups.ts`: `interface OutgoingMessage { messageId: string; key: string; epoch: number; message: string; content: Content }` (M5-S2-T05)
  - `PendingCommit` in `src/client/groups.ts`: `interface PendingCommit { commit: string; state: GroupState; epoch: number; proposals: object[] }` (M5-S2-T05)
  - `GroupBook` in `src/client/groups.ts`: `interface GroupBook { read(groupId: string): Promise<Outcome<GroupEntry | null>>; list(): Promise<Outcome<string[]>>; update<T>(groupId: string, change: GroupChange<T>): Promise<Outcome<T>> }` (M5-S2-T05)
  - `ConnectionTokens` in `src/client/token.ts`: `interface ConnectionTokens { current(): Promise<Outcome<{ token: string; expiresAt: number }>>; proof(method: string, url: string, token: string): Promise<string> }` (M5-S2-T01)
  - `Connection` in `src/client/connection.ts`: `interface Connection { send(frame: object): Promise<Outcome<object>>; onFrame(type: string, handler: (frame: object) => Promise<void>): void; onOpen(handler: () => Promise<void>): void; close(): void }` (M5-S2-T02)
  - `GroupEngine` in `src/client/mls.ts`: `interface GroupEngine { keyPackage(): Promise<Outcome<object>>; create(groupId: string): Promise<Outcome<GroupState>>; change(state: GroupState, add: string[], remove: string[], treeInWelcome: boolean): Promise<Outcome<{ state: GroupState; commit: string; welcome: string | null; tree: string }>> }` (M5-S2-T03)
  - `GroupCrypto` in `src/client/mls.ts`: `interface GroupCrypto { join(welcome: string, tree: string | null): Promise<Outcome<GroupState>>; encrypt(state: GroupState, content: string): Promise<Outcome<{ state: GroupState; message: string }>>; process(state: GroupState, payload: string, rule: CommitRule): Promise<Outcome<Processed>> }` (M5-S2-T03)
  - `Inbox` in `src/client/inbox.ts`: `interface Inbox { handle(frame: object): Promise<Outcome<void>>; state(groupId: string): Promise<Outcome<GroupState | null>>; onJoin(rule: JoinRule): void }` (M5-S2-T05)
  - `encodeContent` in `src/client/content.ts`: `encodeContent(content: Content): Outcome<string>` (M5-S2-T04)
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }` (M5-S1-T02)
  - `ContactBook` in `src/client/contacts.ts`: `interface ContactBook { read(account: string): Promise<Outcome<Contact | null>>; pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>>; verify(account: string, key: string): Promise<Outcome<Contact>>; present(account: string, key: string): Promise<Outcome<Contact>> }` (M5-S1-T07)
  - `unknown` in `src/result.ts`: `unknown(cause: string): Unknown` (M1-S1-T01)

**Goal.** A message has one key for each attempt, so a retry never gives two messages. A commit that loses a race starts again on the new epoch.

**Steps**
1. Create `src/client/outbox.ts`. In one `update`, encrypt, and store the advanced state with the `OutgoingMessage`. Send only after that write. Two messages from one state use one key two times.
2. Send the `publish` frame with the topic `chat` and without a display text.
3. If a member of the group is a contact in the state `changed`, give `failure("changed_key", "The identity key of the contact changed.")` and send nothing.
4. For an `unknown` result keep the state `sending` and send the same bytes and the same key after the next connection. For the code `conflict` encrypt again on the new epoch with the same key.
5. For the code `rate_limited` keep the state `sending` and try again after 60 seconds. Call the handler of `onAccepted` with the time of the acceptance. For another code set the state `failed`, call the handler of `onFailed`, a member of `Outbox`, and give `failure("refused", "The gateway refused the message.")`.
6. Each entry of `add` is an account, and each entry of `remove` is a device identifier. `commit` takes a key package of each new device and leaves out a refused device.
7. `commit` stores `pending` and then sends the frame outside of `update`. Only the inbox takes `pending.state`, at the own event. A commit without an answer is sent again. For `conflict` wait for the newer commit and try again. After 5 more attempts give `failure("conflict", "The group changes too often.")`.
8. After each connection and each taken key package, publish key packages of `GroupEngine` until the gateway holds 5, if it holds fewer than 3.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-12 LIB-13: the frame has the topic chat and no display text` | `tests/client-outbox.test.ts` | The frame has `topic` equal to `chat` and no key `display_text`. |
| `LIB-14: no state encrypts two messages` | same | After a stop between the write and the frame, the next message uses another generation of the key. |
| `LIB-14: a retry uses the same idempotency key` | same | A lost answer gives two frames with one key, and the receiver gets `1` message. |
| `LIB-18: two commits at one epoch both succeed` | same | Two clients commit at the epoch 1, and the group reaches the epoch `3`. |
| `LIB-18: the attempts end` | same | Six `conflict` codes give the failure `conflict`. |
| `IDN-35: no message goes to a changed contact` | same | `send` gives the failure `changed_key` and the count of frames is `0`. |
| `LIB-9: the key packages are filled again` | same | With 2 available key packages, the library publishes `3` more. |

**Acceptance**

```sh
bun test tests/client-outbox.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The outbox deletes no message in the state `sending`.

### M5-S2-T07 Handle message requests, conversations and blocking

- Size: medium
- Depends on: M5-S2-T06
- Implements: IDN-40, LIB-19, LIB-21, LIB-22, LIB-23, LIB-24, LIB-26, LIB-27
- Secondary: LIB-20
- Read: docs/specs/client/client-library.md section 4.4 "Message requests"; docs/specs/identity/identity.md section 4.3 "The invite link"
- Files: create `src/client/conversations.ts`; create `tests/client-conversations.test.ts`
- Gives:
  - `Conversations` in `src/client/conversations.ts`: `interface Conversations { open(account: string): Promise<Outcome<string>>; block(account: string): Promise<Outcome<void>>; blocked(account: string): Promise<boolean> }`
  - `Invitations` in `src/client/conversations.ts`: `interface Invitations { invite(): Promise<Outcome<string>>; redeem(link: string): Promise<Outcome<void>>; refresh(): Promise<Outcome<void>>; requests(): Promise<Outcome<MessageRequest[]>>; decide(inviteId: string, accept: boolean): Promise<Outcome<void>> }`
  - `MessageRequest` in `src/client/conversations.ts`: `interface MessageRequest { inviteId: string; account: string }`
  - `openConversations` in `src/client/conversations.ts`: `openConversations(connection: Connection, tokens: ConnectionTokens, identity: Identity, engine: GroupEngine & GroupCrypto, groups: GroupBook, book: ContactBook, inbox: Inbox, outbox: Outbox, store: SealedStore): Conversations & Invitations`
- Uses:
  - `JoinRule` in `src/client/inbox.ts`: `interface JoinRule { prepare(): Promise<Outcome<void>>; admit(accounts: string[]): Promise<boolean> }` (M5-S2-T05)
  - `GroupBook` in `src/client/groups.ts`: `interface GroupBook { read(groupId: string): Promise<Outcome<GroupEntry | null>>; list(): Promise<Outcome<string[]>>; update<T>(groupId: string, change: GroupChange<T>): Promise<Outcome<T>> }` (M5-S2-T05)
  - `Connection` in `src/client/connection.ts`: `interface Connection { send(frame: object): Promise<Outcome<object>>; onFrame(type: string, handler: (frame: object) => Promise<void>): void; onOpen(handler: () => Promise<void>): void; close(): void }` (M5-S2-T02)
  - `ConnectionTokens` in `src/client/token.ts`: `interface ConnectionTokens { current(): Promise<Outcome<{ token: string; expiresAt: number }>>; proof(method: string, url: string, token: string): Promise<string> }` (M5-S2-T01)
  - `ContactBook` in `src/client/contacts.ts`: `interface ContactBook { read(account: string): Promise<Outcome<Contact | null>>; pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>>; verify(account: string, key: string): Promise<Outcome<Contact>>; present(account: string, key: string): Promise<Outcome<Contact>> }` (M5-S1-T07)
  - `checkMember` in `src/client/contacts.ts`: `checkMember(book: ContactBook, credential: string, signatureKey: string): Promise<Outcome<Contact>>` (M5-S1-T07)
  - `openAcceptance` in `src/client/invites.ts`: `openAcceptance(link: InviteLink, redeemer: string, acceptance: string): Promise<Outcome<DeviceCertificate>>` (M5-S1-T06)
  - `Inbox` in `src/client/inbox.ts`: `interface Inbox { handle(frame: object): Promise<Outcome<void>>; state(groupId: string): Promise<Outcome<GroupState | null>>; onJoin(rule: JoinRule): void }` (M5-S2-T05)
  - `Outbox` in `src/client/outbox.ts`: `interface Outbox { onAccepted(handler: (messageId: string, at: number) => void): void; send(groupId: string, content: Content): Promise<Outcome<string>>; commit(groupId: string, add: string[], remove: string[]): Promise<Outcome<GroupState>>; resume(): Promise<void> }` (M5-S2-T06)
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }` (M5-S1-T02)

**Goal.** The person decides who can write. A conversation starts only after the decision, and a block ends it.

**Steps**

1. Create `src/client/conversations.ts`. `invite` creates an invite, stores its link and gives it. `requests` reads the invites, calls `openAcceptance` for each invite in the state `waiting` and gives the valid ones.
2. `decide` with `true` pins the identity key, sends the decision `accepted` and creates the conversation. With `false` it sends `declined`.
3. `open` gives the identifier of the unbroken conversation or creates one. If the entry is `stalled`, try `create_group`. For an account that is no accepted contact give `failure("not_accepted", "The contact did not accept a message request.")`. If `create_group` answers `conflict`, the other side created the conversation. Wait for its welcome, at most 30 seconds.
4. Handle a `group_sync` frame: add a pending member only if `checkMember` succeeds for its key package, and commit each pending removal.
5. `block` stores the account, removes the grant at the gateway and creates no message. If the removal gives no success, keep the block and try again after the next connection. Decline a redemption of a blocked account without a message request.
6. `redeem` stores the link and sends the acceptance. If the answer names another account than the link, remove the link and give `failure("link", "The invite link is not valid.")`.
7. `refresh` reads each stored redemption after each connection. Pin the key of the link for the state `accepted`, and remove the link for `declined`. If `pin` gives `changed_key`, keep the link for the decision of the person.
8. Give `Inbox` a `JoinRule`: `prepare` is `refresh`, and `admit` accepts the own account with one accepted contact that is not blocked.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-19 LIB-21: nothing goes out before the decision` | `tests/client-conversations.test.ts` | With a waiting redemption, `open` gives the failure `not_accepted`, and the count of `create_group` and `publish` frames is `0`. |
| `LIB-20: a valid redemption is a message request` | same | `requests` gives one entry for `a2`, and an acceptance of another secret gives `0` entries. |
| `LIB-22: a device without a valid certificate is not added` | same | A `group_sync` frame that names `d9` with another identity key gives `0` commits. |
| `LIB-23: a broken conversation starts again` | same | After `commit_invalid`, `open` gives a new identifier and the text `again` arrives. |
| `LIB-24 LIB-27: a block removes the grant without a notice` | same | After `block`, a message of `a2` gets the code `forbidden`, and `a1` sent `0` frames to the group. |
| `IDN-40: a changed link pins nothing` | same | A link of `a3` that names `a2` gives the failure `link`. A link of `a1` with another identity key pins `0` keys, and `a1` gets `0` message requests. |
| `LIB-19: both sides open at one moment` | same | Two calls of `open` give one identifier, and a text arrives in each direction. |
| `LIB-26: a blocked account cannot redeem` | same | The invite gets the state `declined`, and `requests` gives `0` entries. |

**Acceptance**

```sh
bun test tests/client-conversations.test.ts
bun run check
```

Expected: `8 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] Each member of a conversation passed `checkMember`.

**Out of scope.** Blocked accounts in a chat are in M6-S1-T07.

### M5-S2-T08 Delete messages when their timer ends

- Size: medium
- Depends on: M5-S2-T06
- Implements: LIB-30, LIB-31, LIB-32, LIB-33, LIB-34
- Read: docs/specs/client/client-library.md section 4.5 "Disappearing messages"
- Files: create `src/client/timers.ts`; create `tests/client-timers.test.ts`
- Gives:
  - `Timers` in `src/client/timers.ts`: `interface Timers { set(groupId: string, seconds: number | null): Promise<Outcome<void>>; started(messageId: string, seconds: number): Promise<Outcome<void>>; sweep(): Promise<Outcome<string[]>>; close(): void }`
  - `openTimers` in `src/client/timers.ts`: `openTimers(outbox: Outbox, groups: GroupBook, store: SealedStore, clock: Clock, deleted: (messageId: string) => void): Timers`
- Uses:
  - `GroupEntry` in `src/client/groups.ts`: `interface GroupEntry { kind: string; accounts: string[]; state: GroupState | null; number: number; sequence: number | null; pending: PendingCommit | null; outgoing: OutgoingMessage[]; undelivered: ClientEvent[]; timer: number | null; stalled: boolean }` (M5-S2-T05)
  - `GroupBook` in `src/client/groups.ts`: `interface GroupBook { read(groupId: string): Promise<Outcome<GroupEntry | null>>; list(): Promise<Outcome<string[]>>; update<T>(groupId: string, change: GroupChange<T>): Promise<Outcome<T>> }` (M5-S2-T05)
  - `Outbox` in `src/client/outbox.ts`: `interface Outbox { onAccepted(handler: (messageId: string, at: number) => void): void; send(groupId: string, content: Content): Promise<Outcome<string>>; commit(groupId: string, add: string[], remove: string[]): Promise<Outcome<GroupState>>; resume(): Promise<void> }` (M5-S2-T06)
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }` (M5-S1-T02)
  - `Content` in `src/client/content.ts`: `interface Content { version: 1; kind: string; id: string; timer: number | null; sentAt: number; body: object }` (M5-S2-T04)

**Goal.** A message disappears on each device after its timer. A stopped application does not keep it longer than its next start.

**Steps**
1. Create `src/client/timers.ts`. `set` sends a content of the kind `timer` and stores the value in the `GroupEntry`.
2. `started` stores the end time of a message. Call it from `onAccepted` of `Outbox` for a sent message. The application calls it when it shows a received message. A second call changes nothing.
3. `sweep` deletes `message/<messageId>` and the copies in `undelivered` and `outgoing` of each message whose end time is reached, calls `deleted` one time for each and gives the identifiers.
4. Call `sweep` before the first event after a start, and then at the next stored end time.
5. A received content of the kind `timer` stores the new value and goes to the application with its sender.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-30: the timer of the sender starts at the acceptance` | `tests/client-timers.test.ts` | A message accepted at 100 with the timer 60 is absent at `160` and present at `159`. |
| `LIB-31: the timer of a receiver starts when the message is shown` | same | The message is present after 120 seconds, and it is absent `60` seconds after `started`. |
| `LIB-32: an ended timer deletes at the start` | same | After a stop of 500 seconds, the storage holds `0` messages before the first event. |
| `LIB-33: a change of the timer names its account` | same | The application of `a2` receives the timer `60` and the sender `a1`. |
| `LIB-34: a deletion is reported one time` | same | Two calls of `sweep` give the identifier `1` time. |

**Acceptance**

```sh
bun test tests/client-timers.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The deletion removes the stored value and not only its index.

### M5-S2-T09 Join the parts into one client

- Size: medium
- Depends on: M5-S2-T07, M5-S2-T08, M5-S1-T08
- Implements: LIB-20
- Secondary: LIB-2, LIB-3, LIB-15, LIB-30
- Read: docs/specs/client/client-library.md section 4.1 "The role of the client library"
- Files: create `src/client/client.ts`; create `scripts/demo-m5-s2.ts`; create `tests/demo-m5-s2.test.ts`
- Gives:
  - `Client` in `src/client/client.ts`: `interface Client { invite(): Promise<Outcome<string>>; redeem(link: string): Promise<Outcome<void>>; send(account: string, text: string): Promise<Outcome<string>>; conversations: Conversations & Invitations; timers: Timers; contacts: ContactBook; close(): void }`
  - `createClient` in `src/client/client.ts`: `createClient(options: { source: TokenSource; store: ClientStore; storageKey: CryptoKey; account: string; deviceId: string; push: PushDestination | null; clock: Clock; emit: (event: ClientEvent) => void }): Promise<Outcome<Client>>`
  - `runConversationDemo` in `scripts/demo-m5-s2.ts`: `runConversationDemo(write: (line: string) => void): Promise<void>`
- Uses:
  - `Conversations` in `src/client/conversations.ts`: `interface Conversations { open(account: string): Promise<Outcome<string>>; block(account: string): Promise<Outcome<void>>; blocked(account: string): Promise<boolean> }` (M5-S2-T07)
  - `Invitations` in `src/client/conversations.ts`: `interface Invitations { invite(): Promise<Outcome<string>>; redeem(link: string): Promise<Outcome<void>>; refresh(): Promise<Outcome<void>>; requests(): Promise<Outcome<MessageRequest[]>>; decide(inviteId: string, accept: boolean): Promise<Outcome<void>> }` (M5-S2-T07)
  - `ClientStore` in `src/client/store.ts`: `interface ClientStore { read(key: string): Promise<Uint8Array | null>; write(key: string, value: Uint8Array): Promise<void>; remove(key: string): Promise<void>; list(prefix: string): Promise<string[]> }` (M5-S1-T02)
  - `loadIdentity` in `src/client/identity.ts`: `loadIdentity(store: SealedStore, account: string, deviceId: string): Promise<Outcome<Identity>>` (M5-S1-T03)
  - `openConnectionTokens` in `src/client/token.ts`: `openConnectionTokens(source: TokenSource, identity: Identity, clock: Clock): ConnectionTokens` (M5-S2-T01)
  - `ensureDevice` in `src/client/token.ts`: `ensureDevice(source: TokenSource, identity: Identity, push: PushDestination | null, clock: Clock): Promise<Outcome<void>>` (M5-S2-T01)
  - `openConnection` in `src/client/connection.ts`: `openConnection(tokens: ConnectionTokens, identity: Identity, clock: Clock, connect: (url: string) => WebSocket): Connection` (M5-S2-T02)
  - `openGroupEngine` in `src/client/mls.ts`: `openGroupEngine(identity: Identity, book: ContactBook, store: SealedStore): GroupEngine & GroupCrypto` (M5-S2-T03)
  - `openInbox` in `src/client/inbox.ts`: `openInbox(connection: Connection, identity: Identity, engine: GroupEngine & GroupCrypto, groups: GroupBook, store: SealedStore, emit: (event: ClientEvent) => void): Inbox` (M5-S2-T05)
  - `openOutbox` in `src/client/outbox.ts`: `openOutbox(connection: Connection, tokens: ConnectionTokens, identity: Identity, engine: GroupEngine & GroupCrypto, groups: GroupBook, book: ContactBook, store: SealedStore, clock: Clock): Outbox` (M5-S2-T06)
  - `openConversations` in `src/client/conversations.ts`: `openConversations(connection: Connection, tokens: ConnectionTokens, identity: Identity, engine: GroupEngine & GroupCrypto, groups: GroupBook, book: ContactBook, inbox: Inbox, outbox: Outbox, store: SealedStore): Conversations & Invitations` (M5-S2-T07)
  - `openTimers` in `src/client/timers.ts`: `openTimers(outbox: Outbox, groups: GroupBook, store: SealedStore, clock: Clock, deleted: (messageId: string) => void): Timers` (M5-S2-T08)

**Goal.** An application uses one function to start the library. Two persons exchange disappearing messages through a real gateway process.

**Steps**
1. Create `src/client/client.ts`. `createClient` opens the storage, the identity, the contacts and the tokens. Then it calls `ensureDevice`, and it opens each other part after the parts that it needs.
2. If one step gives no success, close each part that is open and give the result of that step.
3. `invite` and `redeem` of `Client` call the functions of `Invitations`. `send` puts the timer of the conversation, which the entry of its group holds, into the content of each message. `close` ends the timers and the connection.
4. Register each handler and wait for the first `sweep` before the connection opens, so that no event of the first session is lost and no ended message is shown.
5. Create `scripts/demo-m5-s2.ts` with `runConversationDemo`. Two clients trade a link, exchange two texts and set a timer.
6. Read the data directory of the gateway during the run and search for the two texts.
7. Write the five lines of the section Demonstration and stop each process.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-20 LIB-30: two persons exchange disappearing messages` | `tests/demo-m5-s2.test.ts` | The first line is `message request from a2` and the last line is `message deleted after 60 seconds`. |
| `LIB-3 LIB-15: a restart loses no message` | same | `a2` stops and starts between two texts of `a1`, and each text arrives `1` time. |
| `LIB-2: the gateway holds no text` | same | The count of files that contain `hello from a1` is `0`. |

**Acceptance**

```sh
bun test tests/demo-m5-s2.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] `src/client/client.ts` is the only module that an application imports.

### M5-S2-T10 Protect the conversations from a false gateway

- Size: medium
- Depends on: M5-S2-T09
- Implements: LIB-36, LIB-37, LIB-40
- Read: docs/specs/client/client-library.md section 5 "Requirements"
- Files: change `src/client/conversations.ts`; change `src/client/inbox.ts`; change `src/client/outbox.ts`; change `tests/client-conversations.test.ts`
- Gives:
  - `Conversations` in `src/client/conversations.ts`: `interface Conversations { open(account: string): Promise<Outcome<string>>; block(account: string): Promise<Outcome<void>>; unblock(account: string): Promise<Outcome<void>>; blocks(): Promise<Outcome<string[]>>; blocked(account: string): Promise<boolean>; close(): void }`
- Uses: none

**Goal.** A review attacked the joined client. Each fault that it proved in the conversations has a test and a repair.

**Steps**
1. Keep the link of a redemption while its request is under way, and send it again when it never arrived.
2. Move a text into a new conversation only when the gateway did not accept it in the old one.
3. Drop each message of a blocked account before it is stored. `unblock` restores the grant and then removes the block.
4. Follow a removal in a `group_sync` frame only together with a new device of the same account.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-36: unblock gives an accepted contact its grant again` | `tests/client-conversations.test.ts` | The list of grants holds `a2` after `unblock`. |
| `LIB-37: a message that the gateway accepted before the block is not given to the application` | same | The application of `a1` receives `0` messages of `a2`. |
| `LIB-40: a removal alone in a group_sync is ignored` | same | The group keeps `2` members. |

**Acceptance**

```sh
bun run check
```

Expected: exit code 0.

**Done when**
- [ ] Each of the eight demonstrations ends with exit code 0.

### M5-S2-T11 Start without a network and end completely

- Size: medium
- Depends on: M5-S2-T10
- Implements: LIB-38, LIB-39, LIB-41
- Read: docs/specs/client/client-library.md section 5 "Requirements"
- Files: change `src/client/client.ts`; change `src/client/connection.ts`; change `src/client/inbox.ts`; change `src/client/outbox.ts`; change `src/client/timers.ts`; change `tests/client-connection.test.ts`; change `tests/demo-m5-s2.test.ts`
- Gives:
  - `Inbox` in `src/client/inbox.ts`: `interface Inbox { handle(frame: object): Promise<Outcome<void>>; state(groupId: string): Promise<Outcome<GroupState | null>>; onJoin(rule: JoinRule): void; onEvent(rule: EventRule): void; close(): void }`
- Uses: none

**Goal.** The library waits for no answer without an end, and a person can open the application without a network.

**Steps**
1. End a session that leaves a frame without an answer for 30 seconds.
2. Keep an event in memory that the storage refused, and process it again after 5 seconds.
3. Start a registered device without a network, and register it again in the background.
4. End each timer, each wait and each request when the application closes the client.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-38: a device that was registered before starts without a network` | `tests/demo-m5-s2.test.ts` | The text arrives `1` time after the network comes. |
| `LIB-39: a frame without an answer ends the session` | `tests/client-connection.test.ts` | The frame gives `unknown` after `30` seconds. |
| `LIB-41: a closed client leaves no interval, whatever it was doing` | `tests/demo-m5-s2.test.ts` | The count of intervals after `close` is `0`. |

**Acceptance**

```sh
bun run check
```

Expected: exit code 0.

**Done when**
- [ ] Each of the eight demonstrations ends with exit code 0.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/client-token.test.ts tests/client-connection.test.ts tests/client-mls.test.ts tests/client-content.test.ts tests/client-inbox.test.ts tests/client-outbox.test.ts tests/client-conversations.test.ts tests/client-timers.test.ts tests/demo-m5-s2.test.ts
```

Expected: exit code 0; `131 pass`, `0 fail`.

## Demonstration

A person runs the script and sees a conversation from the invite link to the deletion of a message.

```sh
bun run scripts/demo-m5-s2.ts
```

Expected: `message request from a2`, `a2 received: hello from a1`, `a1 received: hello from a2`, `the gateway holds no text` and `message deleted after 60 seconds`.

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M5-S2-T01 | none | The project has no catalog of skills. |
| M5-S2-T02 | none | The project has no catalog of skills. |
| M5-S2-T03 | none | The project has no catalog of skills. |
| M5-S2-T04 | none | The project has no catalog of skills. |
| M5-S2-T05 | none | The project has no catalog of skills. |
| M5-S2-T06 | none | The project has no catalog of skills. |
| M5-S2-T07 | none | The project has no catalog of skills. |
| M5-S2-T08 | none | The project has no catalog of skills. |
| M5-S2-T09 | none | The project has no catalog of skills. |
| M5-S2-T10 | none | The project has no catalog of skills. |
| M5-S2-T11 | none | The project has no catalog of skills. |
