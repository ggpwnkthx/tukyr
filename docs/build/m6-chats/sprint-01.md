# M6-S1 Group chats

Milestone: M6 group chats
Sprint: M6-S1
Depends on: M5-S2
Requirements: LIB 25, 42; CHT 1-40; MSG 48-51; GRP 36-37; GTW 85
Specifications: docs/specs/chats/group-chats.md, docs/specs/client/client-library.md, docs/specs/messaging/messaging.md, docs/specs/groups/groups.md, docs/specs/gateway/gateway.md
Tasks: 15
New dependencies: none

## Goal

Up to 100 accounts exchange encrypted messages in one chat.
Admins control the members, the roles and the post policy.
Each client checks each change of a chat itself.

## Prerequisites

Sprint M5-S2 must be complete.

```sh
bun run check
```

Expected: exit code 0.

## Deliveries

- D1: An admin creates a chat and adds an account that knows the admin (M6-S1-T01, M6-S1-T02)
- D2: An admin changes the roles, and an account leaves the chat (M6-S1-T03)
- D3: Each member gets the messages, and the post policy stops the others (M6-S1-T04)
- D4: A new member reads the ratchet tree and joins (M6-S1-T05, M6-S1-T07)
- D5: Each client refuses a change that breaks a rule, and the script shows a chat (M6-S1-T06, M6-S1-T07, M6-S1-T08)
- D6: A person blocks an account, and the blocked account cannot see it (M6-S1-T09, M6-S1-T10)

## Tasks

### M6-S1-T01 Create chats at the gateway

- Size: medium
- Depends on: none
- Implements: CHT-1, CHT-2, CHT-3
- Read: docs/specs/chats/group-chats.md section 4.1 "The chat"
- Files: create `src/chats/chats.ts`; change `src/groups/groups.ts`; change `src/gateway.ts`; create `tests/chats.test.ts`
- Gives:
  - `ChatRecord` in `src/chats/chats.ts`: `interface ChatRecord { groupId: string; accounts: string[]; admins: string[]; postPolicy: string; left: string[]; epochs: { epoch: number; committer: string }[] }`
  - `ChatStore` in `src/chats/chats.ts`: `interface ChatStore { read(groupId: string): Promise<Outcome<ChatRecord>>; save(record: ChatRecord): Promise<Outcome<void>>; remove(groupId: string): Promise<Outcome<void>> }`
  - `openChatStore` in `src/chats/chats.ts`: `openChatStore(records: RecordStore): ChatStore`
- Uses: none

**Goal.** The gateway knows a fourth kind of group. A chat keeps its accounts, its admins and its post policy.

**Steps**
1. Create `src/chats/chats.ts`. One chat is one record of the kind `chat` with the group identifier as its identifier.
2. In `src/groups/groups.ts`, accept the kind `chat` with exactly the account of the creator and without a service. Its key is `chat/` and the group identifier, so two chats never share a key.
3. Write the chat record before the group record, with the creator as the only account and admin, no entry in `epochs` and the post policy `everyone`.
4. If the group record is not written, remove the chat record and give the result of the write.
5. For more than one account give `failure("bad_request", "A chat starts with the account of its creator.")`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-1: a chat is created at epoch 0` | `tests/chats.test.ts` | The `group_created` frame has the epoch `0`, and a frame with two accounts gives the code `bad_request`. |
| `CHT-2: the creator is the only account and admin` | same | The record has `accounts` equal to `["a1"]` and `admins` equal to `["a1"]`. |
| `CHT-3: one account can have two chats` | same | Two frames give two different identifiers and `0` errors. |

**Acceptance**

```sh
bun test tests/chats.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The rules of the other three kinds have no change.

### M6-S1-T02 Check the members of a chat commit

- Size: medium
- Depends on: M6-S1-T01
- Implements: CHT-4, CHT-5, CHT-6, CHT-7, CHT-10
- Read: docs/specs/chats/group-chats.md section 4.3 "Two checks of each rule"
- Files: create `src/chats/members.ts`; change `src/groups/commits.ts`; change `src/gateway.ts`; create `tests/chat-members.test.ts`
- Gives:
  - `checkChatCommit` in `src/chats/members.ts`: `checkChatCommit(chat: ChatRecord, committer: string, added: string[], removed: string[], grants: GrantStore): Promise<Outcome<ChatRecord>>`
- Uses:
  - `ChatRecord` in `src/chats/chats.ts`: `interface ChatRecord { groupId: string; accounts: string[]; admins: string[]; postPolicy: string; left: string[]; epochs: { epoch: number; committer: string }[] }` (M6-S1-T01)
  - `ChatStore` in `src/chats/chats.ts`: `interface ChatStore { read(groupId: string): Promise<Outcome<ChatRecord>>; save(record: ChatRecord): Promise<Outcome<void>>; remove(groupId: string): Promise<Outcome<void>> }` (M6-S1-T01)

**Goal.** Only an admin changes the members of a chat. Nobody can add a person who did not trade an invite link with the admin.

**Steps**
1. Create `src/chats/members.ts`. `checkChatCommit` takes the accounts that a commit adds and removes and gives the new `ChatRecord`.
2. If a member that is no admin adds an account, give `failure("forbidden", "Only an admin changes the members of a chat.")`.
3. If the added account has no grant `granted` or `replied` for the committer, give `failure("forbidden", "The account did not accept this sender.")`.
4. If the new record has more than 100 accounts, give `failure("forbidden", "A chat has at most 100 accounts.")`.
5. A member can remove a leaf only if its account is in `left`. An admin can remove each account.
6. In `src/groups/commits.ts`, call `checkChatCommit` for the kind `chat` before the acceptance. Write the chat record in the same lock as the group record, with the new epoch and its committer in `epochs` if the commit has a welcome.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-4: a member cannot add an account` | `tests/chat-members.test.ts` | The commit of `a2` gives the code `forbidden`. |
| `CHT-5: an account without a grant is not added` | same | The commit of the admin `a1` for `a3` gives the code `forbidden`, and after a grant the epoch is `2`. |
| `CHT-6: the limit is 100 accounts` | same | The commit for account 100 is accepted, and the commit for account 101 gives the code `forbidden`. |
| `CHT-7: only an admin removes an account` | same | The commit of `a2` gives the code `forbidden`, and the commit of `a1` removes `a3`. |
| `CHT-10: a member removes the leaf of an account that left` | same | With `a3` in `left`, the commit of `a2` is accepted and `left` is `[]`. |

**Acceptance**

```sh
bun test tests/chat-members.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The checks for the other kinds have no change.

### M6-S1-T03 Change roles and leave a chat

- Size: medium
- Depends on: M6-S1-T02
- Implements: CHT-8, CHT-9, CHT-11, CHT-12
- Read: docs/specs/chats/group-chats.md section 4.2 "The roles and the post policy"
- Files: create `src/chats/roles.ts`; change `src/gateway.ts`; change `src/groups/sync.ts`; change `src/groups/commits.ts`; create `tests/chat-roles.test.ts`
- Gives:
  - `chatLeaveHandler` in `src/chats/roles.ts`: `chatLeaveHandler(chats: ChatStore, groups: GroupStore): FrameHandler`
  - `chatRolesHandler` in `src/chats/roles.ts`: `chatRolesHandler(chats: ChatStore): FrameHandler`
- Uses:
  - `ChatRecord` in `src/chats/chats.ts`: `interface ChatRecord { groupId: string; accounts: string[]; admins: string[]; postPolicy: string; left: string[]; epochs: { epoch: number; committer: string }[] }` (M6-S1-T01)
  - `ChatStore` in `src/chats/chats.ts`: `interface ChatStore { read(groupId: string): Promise<Outcome<ChatRecord>>; save(record: ChatRecord): Promise<Outcome<void>>; remove(groupId: string): Promise<Outcome<void>> }` (M6-S1-T01)

**Goal.** A chat always has an admin, and each account can leave. An account that left gets no later event.

**Steps**
1. Create `src/chats/roles.ts`. A `chat_roles` frame has `group_id`, `admins` and `post_policy`. Its answer is a `chat_updated` frame.
2. For a sender that is no admin give `failure("forbidden", "Only an admin changes the roles of a chat.")`.
3. For an empty list of admins, or the last admin that leaves other accounts, give `failure("conflict", "A chat needs an admin.")`.
4. For an admin that is not an account of the chat, or another post policy than `everyone` and `admins`, give `failure("bad_request", "The roles of the chat are not valid.")`.
5. `chatLeaveHandler` moves the account to `left`, removes its pending events of the chat and takes its members out of the delivery. If no account stays, remove the chat.
6. In `src/groups/sync.ts`, accept the kind `chat`, name the leaves of `left` in the removals and give no addition for an account of `left`. In `src/gateway.ts`, add the frames `chat_roles` and `chat_leave`.
7. In `src/groups/commits.ts`, read an optional `account` of a remove proposal. For a chat, an admin that removes a leaf without a device record removes this account too, if the same commit does not add it. For a leaf with a device record, another `account` than its own gives `forbidden`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-8: an account that left gets no event` | `tests/chat-roles.test.ts` | After `chat_leave` of `a3`, a message of `a1` gives `0` events for `a3`. |
| `CHT-9: the leaves of the account are removals` | same | `a1` and `a2` receive a `group_sync` frame whose `removals` hold the leaf of `a3`. |
| `CHT-11: only an admin changes the roles` | same | The frame of `a2` gives the code `forbidden`, and the frame of `a1` makes `a2` an admin. |
| `CHT-12: a chat keeps an admin` | same | The only admin gets the code `conflict`, and with a second admin the answer is `chat_updated`. |

**Acceptance**

```sh
bun test tests/chat-roles.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] A chat without an account has no record.

### M6-S1-T04 Accept messages for a chat

- Size: medium
- Depends on: M6-S1-T02
- Implements: CHT-13, CHT-14, CHT-15
- Read: docs/specs/chats/group-chats.md section 4.2 "The roles and the post policy"
- Files: change `src/messaging/publish.ts`; create `tests/chat-publish.test.ts`
- Gives: none
- Uses:
  - `ChatRecord` in `src/chats/chats.ts`: `interface ChatRecord { groupId: string; accounts: string[]; admins: string[]; postPolicy: string; left: string[]; epochs: { epoch: number; committer: string }[] }` (M6-S1-T01)
  - `ChatStore` in `src/chats/chats.ts`: `interface ChatStore { read(groupId: string): Promise<Outcome<ChatRecord>>; save(record: ChatRecord): Promise<Outcome<void>>; remove(groupId: string): Promise<Outcome<void>> }` (M6-S1-T01)
  - `openChatStore` in `src/chats/chats.ts`: `openChatStore(records: RecordStore): ChatStore` (M6-S1-T01)

**Goal.** A `publish` frame can name a chat in place of a recipient. Each device of the chat gets the message.

**Steps**
1. In `src/messaging/publish.ts`, accept the channel `chat` only in a `publish` frame. The frame has `group_id` and no `recipient`.
2. For a request over HTTP with the channel `chat`, or a group of another kind, give `failure("bad_request", "The group is not a chat.")`.
3. For a sender that is no member of the chat, or an unknown group, give `failure("forbidden", "The sender is not a member of the chat.")`.
4. If the post policy is `admins` and the sender is no admin, give `failure("forbidden", "Only an admin sends messages in this chat.")`.
5. Skip the revoked accounts of the chat in the delivery. The message lifetime is the time to live of the frame or the default lifetime, whichever is shorter.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-14: each member gets the message` | `tests/chat-publish.test.ts` | A message of `a1` in a chat of three accounts gives `1` event for `a2` and `1` event for `a3`. |
| `CHT-14: a stranger cannot send` | same | The frame of `a4` gives the code `forbidden`, and an unknown group gives the same code and text. |
| `CHT-13: the post policy admins stops a member` | same | The frame of `a2` gives the code `forbidden`, and the frame of the admin `a1` is accepted. |
| `CHT-15: a conversation is no chat` | same | The channel `chat` with the identifier of a conversation gives the code `bad_request`. |

**Acceptance**

```sh
bun test tests/chat-publish.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The channels `device`, `service` and `conversation` have no change.

### M6-S1-T05 Serve the ratchet tree of a chat

- Size: small
- Depends on: M6-S1-T03
- Implements: CHT-16, CHT-17, CHT-18, CHT-28
- Read: docs/specs/chats/group-chats.md section 4.5 "The ratchet tree"
- Files: create `src/chats/tree.ts`; change `src/gateway.ts`; create `tests/chat-tree.test.ts`
- Gives:
  - `treeRoutes` in `src/chats/tree.ts`: `treeRoutes(router: Router, chats: ChatStore, groups: GroupStore, check: TokenCheck): void`
- Uses:
  - `ChatRecord` in `src/chats/chats.ts`: `interface ChatRecord { groupId: string; accounts: string[]; admins: string[]; postPolicy: string; left: string[]; epochs: { epoch: number; committer: string }[] }` (M6-S1-T01)
  - `ChatStore` in `src/chats/chats.ts`: `interface ChatStore { read(groupId: string): Promise<Outcome<ChatRecord>>; save(record: ChatRecord): Promise<Outcome<void>>; remove(groupId: string): Promise<Outcome<void>> }` (M6-S1-T01)

**Goal.** A new member of a large chat reads the ratchet tree over HTTP. A frame of 64 KiB cannot hold the tree of 100 accounts.

**Steps**
1. Create `src/chats/tree.ts` with `PUT` and `GET` on `/v1/groups/{group}/tree`. The body is binary, and the header `Epoch` names its epoch.
2. Read the body with a limit. For more than 262144 bytes answer `problem(413, "Content Too Large", "The ratchet tree is larger than 262144 bytes.")`.
3. For an epoch that `epochs` does not hold with the account of the request, answer `problem(403, "Forbidden", "Only the committer stores the ratchet tree.")`.
4. For an account outside the chat, or an epoch without a tree, answer `problem(404, "Not Found", "There is no such ratchet tree.")`.
5. Keep one tree for each entry of `epochs`. At each request for the chat, first remove each entry whose epoch has no pending welcome event. Remove all with the chat. In `src/gateway.ts`, wire `treeRoutes` with the check that demands a proof of possession.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-16: the limit is 262144 bytes` | `tests/chat-tree.test.ts` | A tree of `262144` bytes gives status `204`, and one of `262145` bytes gives status `413`. |
| `CHT-17: only the committer stores the current tree` | same | Another member gives status `403`, and the committer of the epoch 2 gives status `204` after a commit of the epoch 3. |
| `CHT-28: a tree stays until the last welcome has its receipt` | same | After two later commits `a3` reads the tree of its epoch with status `200`, and after its receipt the status is `404`. |
| `CHT-18: only an account of the chat reads the tree` | same | `a2` gets status `200` and the same bytes, and `a4` gets status `404`. |

**Acceptance**

```sh
bun test tests/chat-tree.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The gateway does not decode the tree.

### M6-S1-T06 Check the rules of a chat in the library

- Size: small
- Depends on: none
- Implements: CHT-20, CHT-21
- Read: docs/specs/chats/group-chats.md section 4.3 "Two checks of each rule"
- Files: create `src/client/chatstate.ts`; create `tests/client-chatstate.test.ts`
- Gives:
  - `ChatState` in `src/client/chatstate.ts`: `interface ChatState { groupId: string; name: string; admins: string[]; postPolicy: string; accepted: boolean }`
  - `chatCommitRule` in `src/client/chatstate.ts`: `chatCommitRule(state: ChatState, left: string[]): CommitRule`
  - `applyChatState` in `src/client/chatstate.ts`: `applyChatState(state: ChatState | null, sender: string, next: ChatState): Outcome<ChatState>`
- Uses:
  - `CommitRule` in `src/client/mls.ts`: `type CommitRule = (change: { committer: string; added: string[]; removed: string[] }) => boolean` (M5-S2-T03)

**Goal.** The library knows the roles from encrypted content. A gateway under the control of an attacker cannot give a member the rights of an admin.

**Steps**
1. Create `src/client/chatstate.ts`. `chatCommitRule` gives `true` for each change of an admin.
2. For another member it gives `true` only if the commit adds no account and removes only accounts of `left` or leaves of its own account.
3. `applyChatState` accepts the first state of a chat from the account that added the person, and each later state from an admin of the present state.
4. For another sender give `failure("forbidden", "Only an admin changes the state of a chat.")`.
5. For a state without an admin or with an empty name give `failure("chat_state", "The state of the chat is not valid.")`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-20: a commit of a member that adds or removes another account is refused` | `tests/client-chatstate.test.ts` | The rule gives `false` for `a2` with `added` equal to `["a4"]`, and `true` for `removed` equal to `["a3"]` after `a3` left. |
| `CHT-21: a chat state of a member is refused` | same | A state from `a2` gives the failure `forbidden`, and the earlier name stays. |

**Acceptance**

```sh
bun test tests/client-chatstate.test.ts
bun run check
```

Expected: `2 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The two functions read no storage and send no frame.

### M6-S1-T07 Run chats in the client library

- Size: medium
- Depends on: M6-S1-T03, M6-S1-T04, M6-S1-T05, M6-S1-T06, M5-S2-T09
- Implements: CHT-19, CHT-22, CHT-23, CHT-24, CHT-25, CHT-26, CHT-27, LIB-25
- Read: docs/specs/chats/group-chats.md section 4.4 "The introduction of a member"; docs/specs/chats/group-chats.md section 4.5 "The ratchet tree"
- Files: create `src/client/chats.ts`; change `src/client/inbox.ts`; change `src/client/outbox.ts`; change `src/client/client.ts`; create `tests/client-chats.test.ts`
- Gives:
  - `ChatMembers` in `src/client/chats.ts`: `interface ChatMembers { add(groupId: string, account: string): Promise<Outcome<void>>; remove(groupId: string, account: string): Promise<Outcome<void>>; decide(groupId: string, accept: boolean): Promise<Outcome<void>> }`
  - `Chats` in `src/client/chats.ts`: `interface Chats { members: ChatMembers; create(name: string): Promise<Outcome<string>>; update(next: ChatState): Promise<Outcome<void>>; send(groupId: string, text: string): Promise<Outcome<string>> }`
  - `openChats` in `src/client/chats.ts`: `openChats(tokens: ConnectionTokens, book: ContactBook, inbox: Inbox, outbox: Outbox, conversations: Conversations, store: SealedStore): Chats`
- Uses:
  - `ChatState` in `src/client/chatstate.ts`: `interface ChatState { groupId: string; name: string; admins: string[]; postPolicy: string; accepted: boolean }` (M6-S1-T06)
  - `chatCommitRule` in `src/client/chatstate.ts`: `chatCommitRule(state: ChatState, left: string[]): CommitRule` (M6-S1-T06)
  - `applyChatState` in `src/client/chatstate.ts`: `applyChatState(state: ChatState | null, sender: string, next: ChatState): Outcome<ChatState>` (M6-S1-T06)
  - `ContactBook` in `src/client/contacts.ts`: `interface ContactBook { read(account: string): Promise<Outcome<Contact | null>>; pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>>; verify(account: string, key: string): Promise<Outcome<Contact>>; present(account: string, key: string): Promise<Outcome<Contact>> }` (M5-S1-T07)
  - `ConnectionTokens` in `src/client/token.ts`: `interface ConnectionTokens { current(): Promise<Outcome<{ token: string; expiresAt: number }>>; proof(method: string, url: string, token: string): Promise<string> }` (M5-S2-T01)
  - `Outbox` in `src/client/outbox.ts`: `interface Outbox { onAccepted(handler: (messageId: string, at: number) => void): void; send(groupId: string, content: Content): Promise<Outcome<string>>; commit(groupId: string, add: string[], remove: string[]): Promise<Outcome<GroupState>>; resume(): Promise<void> }` (M5-S2-T06)
  - `Inbox` in `src/client/inbox.ts`: `interface Inbox { handle(frame: object): Promise<Outcome<void>>; state(groupId: string): Promise<Outcome<GroupState | null>>; onJoin(rule: JoinRule): void; onEvent(rule: EventRule): void; close(): void }` (M5-S2-T11)
  - `Conversations` in `src/client/conversations.ts`: `interface Conversations { open(account: string): Promise<Outcome<string>>; block(account: string): Promise<Outcome<void>>; unblock(account: string): Promise<Outcome<void>>; blocks(): Promise<Outcome<string[]>>; blocked(account: string): Promise<boolean>; close(): void }` (M5-S2-T10)
  - `GroupCrypto` in `src/client/mls.ts`: `interface GroupCrypto { join(welcome: string, tree: string | null): Promise<Outcome<GroupState>>; encrypt(state: GroupState, content: string): Promise<Outcome<{ state: GroupState; message: string }>>; process(state: GroupState, payload: string, rule: CommitRule): Promise<Outcome<Processed>> }` (M5-S2-T03)
  - `Client` in `src/client/client.ts`: `interface Client { invite(): Promise<Outcome<string>>; redeem(link: string): Promise<Outcome<void>>; send(account: string, text: string): Promise<Outcome<string>>; conversations: Conversations & Invitations; timers: Timers; contacts: ContactBook; close(): void }` (M5-S2-T09)
  - `createClient` in `src/client/client.ts`: `createClient(options: { source: TokenSource; store: ClientStore; storageKey: CryptoKey; account: string; deviceId: string; push: PushDestination | null; clock: Clock; emit: (event: ClientEvent) => void }): Promise<Outcome<Client>>` (M5-S2-T09)

**Goal.** Up to 100 accounts exchange messages, and each client checks each change itself.

**Steps**
1. Create `src/client/chats.ts`. `add` commits, stores the ratchet tree at the gateway, then sends the content `chat_state`.
2. In `src/client/inbox.ts`, read the tree of the epoch before the join. If the tree is absent, try again after 5 seconds. If the hash does not fit, give `failure("tree", "The ratchet tree does not fit the welcome message.")` and keep the event for a later attempt.
3. Give `chatCommitRule` to each `process` of a chat. For a refused commit send a `commit_invalid` frame and report the chat as broken.
4. Before the check of a new member, pin its identity key as `introduced` if the committer is a contact that is not `changed`. Refuse the commit of an unknown committer.
5. Report a new chat as a message request, and show its messages after the decision. A declined request sends `chat_leave` and deletes the chat from the storage.
6. `send` commits each pending removal that `chatCommitRule` permits before the message, and sends nothing if that commit gives no success. A member leaves the leaf of a replaced device to an admin and sends the message.
7. Drop each message of a blocked account after its receipt.
8. In `src/client/outbox.ts`, name the account of each removed leaf of a chat in its remove proposal. Read the account from the group state, because the gateway does not know the owner of a replaced device.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-19: a changed tree stops the join` | `tests/client-chats.test.ts` | A tree with one changed byte gives the failure `tree`, and the chat has `0` stored messages. |
| `CHT-22 CHT-23: the name reaches only the members` | same | The application of `a3` receives `chat-name-marker`, and `0` files of the gateway contain it. |
| `CHT-24 CHT-25: a chat is a message request` | same | `a2` receives one request, and after a decline the gateway receives `1` frame `chat_leave`. |
| `CHT-26: an admin introduces a member` | same | `a2` holds `a3` as `introduced`, and a commit of an unknown account gives the failure `unknown_member`. |
| `CHT-27: a pending removal comes before the message` | same | After `a3` leaves, the frames of `a2` are `commit` and then `publish`. |
| `LIB-25: a blocked account is silent in a chat` | same | The application of `a1` receives `0` messages of `a2`, and `a3` receives `1`. |

**Acceptance**

```sh
bun test tests/client-chats.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The chat name is in no argument of a request to the gateway.

### M6-S1-T08 Show a chat of three accounts

- Size: small
- Depends on: M6-S1-T07
- Implements: none
- Secondary: CHT-6, CHT-14, CHT-16, CHT-26
- Read: docs/specs/chats/group-chats.md section 4.1 "The chat"
- Files: create `scripts/demo-m6-s1.ts`; create `tests/demo-m6-s1.test.ts`
- Gives:
  - `runChatDemo` in `scripts/demo-m6-s1.ts`: `runChatDemo(write: (line: string) => void): Promise<void>`
- Uses:
  - `createClient` in `src/client/client.ts`: `createClient(options: { source: TokenSource; store: ClientStore; storageKey: CryptoKey; account: string; deviceId: string; push: PushDestination | null; clock: Clock; emit: (event: ClientEvent) => void }): Promise<Outcome<Client>>` (M5-S2-T09)
  - `ChatMembers` in `src/client/chats.ts`: `interface ChatMembers { add(groupId: string, account: string): Promise<Outcome<void>>; remove(groupId: string, account: string): Promise<Outcome<void>>; decide(groupId: string, accept: boolean): Promise<Outcome<void>> }` (M6-S1-T07)
  - `Chats` in `src/client/chats.ts`: `interface Chats { members: ChatMembers; create(name: string): Promise<Outcome<string>>; update(next: ChatState): Promise<Outcome<void>>; send(groupId: string, text: string): Promise<Outcome<string>> }` (M6-S1-T07)

**Goal.** A person sees the release from invite links to a chat. The script uses only the public interface of the library.

**Steps**
1. Create `scripts/demo-m6-s1.ts` with `runChatDemo`. Start a gateway, a test issuer and three clients with `createClient`.
2. The client `a1` trades one link with `a2` and one with `a3`, creates a chat, adds both and sends one text.
3. Let `a3` leave, let `a2` send a text and count the messages of `a3`.
4. Write the five lines of the section Demonstration and stop each process.
5. In `tests/demo-m6-s1.test.ts`, also add accounts until a chat has 100 accounts and read the size of the largest frame.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-14 CHT-26: three accounts exchange messages` | `tests/demo-m6-s1.test.ts` | The first line is `chat created by a1` and the last line is `message of a2 did not reach a3`. |
| `CHT-6 CHT-16: a chat of 100 accounts stays below the frame limit` | same | The last account joins and reads one text, and the largest frame has fewer than `65536` bytes. |

**Acceptance**

```sh
bun test tests/demo-m6-s1.test.ts
bun run check
```

Expected: `2 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The script keeps no process and no file after its end.

### M6-S1-T09 Keep a block at the gateway

- Size: medium
- Depends on: none
- Implements: MSG-48, MSG-49, MSG-50, MSG-51
- Read: docs/specs/messaging/messaging.md section 4.4 "The grants"
- Files: create `src/messaging/blocks.ts`; change `src/gateway.ts`; change `src/push/fallback.ts`; create `tests/blocks.test.ts`
- Gives:
  - `BlockStore` in `src/messaging/blocks.ts`: `interface BlockStore { set(account: string, sender: string): Promise<Outcome<void>>; remove(account: string, sender: string): Promise<Outcome<void>>; has(account: string, sender: string): Promise<Outcome<boolean>> }`
- Uses: none

**Goal.** The gateway sends no push notification for a blocked sender. The sender sees no difference.

**Steps**
1. Create `src/messaging/blocks.ts` with the store and its routes. One block is one record of the kind `block`. The checks of a request are the checks of a grant request.
2. In `src/push/fallback.ts`, skip each recipient that blocked the sender of the event. The event waits for the device as before.
3. If the store gives no success, send no push notification for that event.
4. Write no account of a block to the log. In `src/gateway.ts`, wire the store and the routes.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-48 MSG-49: only the account sets and removes its block` | `tests/blocks.test.ts` | The statuses are `200` and `204` for `a1` and `401` for `a2`. |
| `MSG-50 MSG-51: a block stops only the push notification` | same | The push service receives `0` requests, the answer to `a2` has no change, and `a1` receives `1` event. |

**Acceptance**

```sh
bun test tests/blocks.test.ts
bun run check
```

Expected: `2 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] A block changes no grant.

### M6-S1-T10 Hide a block from the blocked account

- Size: small
- Depends on: M6-S1-T09
- Implements: LIB-42
- Secondary: LIB-24, LIB-26, LIB-27, LIB-36, LIB-37
- Read: docs/specs/client/client-library.md section 5 "Requirements"
- Files: change `src/client/conversations.ts`; change `tests/client-conversations.test.ts`
- Gives: none
- Uses:
  - `Conversations` in `src/client/conversations.ts`: `interface Conversations { open(account: string): Promise<Outcome<string>>; block(account: string): Promise<Outcome<void>>; unblock(account: string): Promise<Outcome<void>>; blocks(): Promise<Outcome<string[]>>; blocked(account: string): Promise<boolean>; close(): void }` (M5-S2-T10)

**Goal.** A blocked person sees accepted messages and open invites. Nothing of that person reaches the application.

**Steps**
1. `block` stores the mark and then the block at the gateway. It removes no grant. `unblock` removes the block at the gateway first.
2. Store each block at the gateway again after a connection if its request gave no success.
3. Leave the redemption of a blocked account in the state `waiting`. `requests` does not name it before `unblock`.
4. A blocked contact that is accepted stays a full member. The rule of a welcome and the handler of `group_sync` do not look at the block.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-24 LIB-36: a block is at the gateway until the unblock` | `tests/client-conversations.test.ts` | A message of `a2` gets `published`, and the grants of `a1` have no change. |
| `LIB-26: the redemption of a blocked account stays open` | same | The state is `waiting`, `requests` gives `0` entries, and it gives `1` entry after `unblock`. |
| `LIB-27 LIB-37 LIB-42: a blocked account sees no difference` | same | The types of the frames of `a1` are the same with and without the block, and the application receives `0` messages. |

**Acceptance**

```sh
bun test tests/client-conversations.test.ts
bun run check
```

Expected: `0 fail`; exit code 0.

**Done when**
- [ ] A conversation that the blocked account starts again works after `unblock`.

### M6-S1-T11 Leave and join a chat with encrypted content

- Size: medium
- Depends on: M6-S1-T07
- Implements: CHT-29, CHT-30, CHT-31, CHT-32, CHT-33
- Read: docs/specs/chats/group-chats.md section 4.3 "Two checks of each rule"
- Files: change `src/chats/roles.ts`; change `src/client/chats.ts`; change `src/client/mls.ts`; change `src/client/inbox.ts`; change `tests/client-chats.test.ts`
- Gives: none
- Uses: none

**Goal.** A member that was not connected accepts each correct commit. A replaced device comes back without an action of the person.

**Steps**
1. A `chat_leave` frame has the optional fields `epoch` and `message`. In the lock of the group, queue the message for the accounts that stay, then apply the leave.
2. `decide` with `false` encrypts the content `chat_leave` for that frame. After a wrong epoch, process the next events and try again at most 5 times.
3. Put an account into `left` only for the content `chat_leave` of that account. A commit that adds the account again takes it out.
4. Put the chat state into the extension of the group info. A new member stores it with the chat, and no state is `null`.
5. If a `group_sync` frame names a new device and the old leaf of one account, an admin commits the replacement. If the leaf is gone already, do nothing.
6. `send` commits only leaves of accounts in `left`. Each call ends with a result.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-29 CHT-30 CHT-31: a member that was not connected follows a leave` | `tests/client-chats.test.ts` | `a4` receives the message, and the number of `commit_invalid` frames is `0`. |
| `CHT-32: a new member knows the chat state at once` | same | `a5` applies the commit of the second admin and has the chat name. |
| `CHT-33: an admin replaces the leaf of a replaced device` | same | `a2` sends a message before and after the replacement, and the new device of `a3` receives `1` message. |

**Acceptance**

```sh
bun test tests/client-chats.test.ts
bun run check
```

Expected: `9 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] No claim of the gateway changes `left`.

### M6-S1-T12 Keep a chat when one device fails

- Size: medium
- Depends on: M6-S1-T11
- Implements: CHT-34, CHT-35, CHT-36, CHT-37
- Secondary: CHT-17
- Read: docs/specs/chats/group-chats.md section 4.3 "Two checks of each rule"
- Files: change `src/groups/sync.ts`; change `src/gateway.ts`; change `src/client/inbox.ts`; change `src/client/chats.ts`; create `tests/chat-recovery.test.ts`; change `tests/chat-tree.test.ts`
- Gives: none
- Uses: none

**Goal.** One device that fails, or a member with bad intentions, cannot stop a chat of 100 accounts.

**Steps**
1. For the kind `chat`, a `commit_invalid` frame does not mark the group as broken. Store the leaf of the sender as a leaf to replace, and remove it with the next commit that removes it.
2. Name the leaf in the removals and its key package in the additions of the `group_sync` frame.
3. An admin replaces the leaf with the step of M6-S1-T11.
4. If the leaf of each admin is a leaf to replace, a member replaces it. The gateway refuses each other commit of a member without a removal of an account that left.
5. A device whose chat is stalled accepts a new welcome of that chat and keeps its decision, its stored messages and its timer.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-34: a report of one device does not stop a chat` | `tests/chat-recovery.test.ts` | After the frame of `a2`, `a1` and `a3` exchange `2` messages. |
| `CHT-35 CHT-36: a stalled device joins again` | same | `a2` receives the message after the commit of the admin, and its request is not asked again. |
| `CHT-37 CHT-17: only the committer stores the current tree` | `tests/chat-tree.test.ts` | The commit without a proposal of a member gives `forbidden`. |

**Acceptance**

```sh
bun test tests/chat-recovery.test.ts
bun run check
```

Expected: `2 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The rules of the other three kinds have no change.

### M6-S1-T13 Repair the client faults of the review

- Size: medium
- Depends on: M6-S1-T12
- Implements: CHT-38, CHT-39, CHT-40
- Read: docs/specs/chats/group-chats.md section 4.3 "Two checks of each rule"
- Files: change `src/client/mls.ts`; change `src/client/inbox.ts`; change `src/client/chats.ts`; change `src/client/chatstate.ts`; change `tests/client-chats.test.ts`; change `tests/client-chatstate.test.ts`
- Gives: none
- Uses: none

**Goal.** A removed account can come back, and the last account of a chat can add other accounts.

**Steps**
1. Read an empty parent hash of a leaf as an empty value.
2. If a commit removes the own account, tell the application, end the chat and take a later welcome as a new request.
3. Give no account of `left` a right of an admin in the two client rules.
4. Name the committer in the event for a refused commit, and give no event for a refused chat state.
5. If another commit removed the leaf already, build the commit again and send the message.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-38: a removed account comes back` | `tests/client-chats.test.ts` | `a3` is told of the removal, gets a second request and receives `1` message. |
| `CHT-39: an admin that left has no right` | `tests/client-chatstate.test.ts` | The rules refuse an admin that is in `left`. |
| `CHT-40: the committer of a refused commit is named` | `tests/client-chats.test.ts` | The event names the account of the committer. |

**Acceptance**

```sh
bun test tests/client-chats.test.ts
bun run check
```

Expected: `11 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] Each finding of the review for the client has a check that fails without its repair.

### M6-S1-T14 Repair the gateway faults of the review

- Size: medium
- Depends on: M6-S1-T12
- Implements: none
- Secondary: CHT-34
- Read: docs/specs/chats/group-chats.md section 4.3 "Two checks of each rule"
- Files: change `src/groups/commits.ts`; change `src/push/fallback.ts`; change `tests/chat-recovery.test.ts`; change `tests/blocks.test.ts`
- Gives: none
- Uses: none

**Goal.** A stop of the gateway during a repair leaves a chat that can be repaired.

**Steps**
1. Keep a replaced leaf in `replace` until the record of the group is written.
2. Send no push notification for a message of a blocked account that is no member any more.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `CHT-34: a stop keeps the leaf to replace` | `tests/chat-recovery.test.ts` | After a failed write of the group record, `replace` holds the leaf. |

**Acceptance**

```sh
bun run check
```

Expected: exit code 0.

**Done when**
- [ ] The answers of the gateway have no change.

### M6-S1-T15 Finish a commit after a stop

- Size: medium
- Depends on: M6-S1-T14
- Implements: GRP-36, GRP-37, GTW-85
- Read: docs/specs/groups/groups.md section 4.11 "A stop during a commit"
- Files: create `src/groups/journal.ts`; change `src/groups/commits.ts`; change `src/groups/events.ts`; change `src/messaging/queue.ts`; change `src/gateway.ts`; create `tests/commit-stop.test.ts`
- Gives: none
- Uses: none

**Goal.** No stop of the gateway leaves a group that cannot go on.

**Steps**
1. After the checks of a commit, write one record with its complete result: the records, the key packages, the events with their numbers and the receivers.
2. Apply the result with writes that give the same state when they run again, and remove the record at the end.
3. At the start, finish each result that is left before the gateway accepts a session or a request.
4. If a write fails and the process goes on, finish the result in the turn of the group before the next change of that group.
5. On a stop signal, take no new frame and wait for the frames under way until the deadline of the stop.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `GRP-36 GRP-37: a stop after each write of a commit` | `tests/commit-stop.test.ts` | For each write, each member gets the commit `1` time, and the next commit has the next epoch. |
| `GTW-85: a stop signal waits for a frame` | same | After the restart, the other member gets the event of the commit. |

**Acceptance**

```sh
bun test tests/commit-stop.test.ts
bun run check
```

Expected: `2 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The answers of the gateway have no change.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/chats.test.ts tests/chat-members.test.ts tests/chat-roles.test.ts tests/chat-publish.test.ts tests/chat-tree.test.ts tests/client-chatstate.test.ts tests/client-chats.test.ts tests/demo-m6-s1.test.ts tests/blocks.test.ts
```

Expected: exit code 0; `43 pass`, `0 fail`.

## Demonstration

A person runs the script and sees a chat of three accounts.

```sh
bun run scripts/demo-m6-s1.ts
```

Expected: `chat created by a1`, `a2 and a3 joined the chat`, `message of a1 reached a2 and a3`, `a3 left the chat` and `message of a2 did not reach a3`.

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M6-S1-T01 | none | The project has no catalog of skills. |
| M6-S1-T02 | none | The project has no catalog of skills. |
| M6-S1-T03 | none | The project has no catalog of skills. |
| M6-S1-T04 | none | The project has no catalog of skills. |
| M6-S1-T05 | none | The project has no catalog of skills. |
| M6-S1-T06 | none | The project has no catalog of skills. |
| M6-S1-T07 | none | The project has no catalog of skills. |
| M6-S1-T08 | none | The project has no catalog of skills. |
| M6-S1-T09 | none | The project has no catalog of skills. |
| M6-S1-T10 | none | The project has no catalog of skills. |
| M6-S1-T11 | none | The project has no catalog of skills. |
| M6-S1-T12 | none | The project has no catalog of skills. |
| M6-S1-T13 | none | The project has no catalog of skills. |
| M6-S1-T14 | none | The project has no catalog of skills. |
| M6-S1-T15 | none | The project has no catalog of skills. |
