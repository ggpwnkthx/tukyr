# M5-S1 Identity keys and invite links

Milestone: M5 private messages
Sprint: M5-S1
Depends on: M4-S1
Requirements: IDN 1-3, 5-11, 13-34, 36-39, 42-44; LIB 2; PSH 54
Specifications: docs/specs/identity/identity.md, docs/specs/client/client-library.md, docs/specs/push/push.md
Tasks: 8
New dependencies: none

## Goal

Two persons trade one invite link and know the identity key of each other.
The client library refuses a member that the gateway made up.
This sprint closes the gap that the token exchange opened between two members.

## Prerequisites

Sprint M4-S1 must be complete.

```sh
bun run check
```

Expected: exit code 0.

## Deliveries

- D1: A key package carries its protocol part through the gateway (M5-S1-T01)
- D2: The library makes an identity key and keeps it encrypted (M5-S1-T02, M5-S1-T03)
- D3: An account creates an invite, and one other account redeems it one time (M5-S1-T04, M5-S1-T05)
- D4: One link gives both persons the identity key of the other, and a false member is refused (M5-S1-T06, M5-S1-T07)
- D5: Both persons compute the same safety number (M5-S1-T08)

## Tasks

### M5-S1-T01 Carry a protocol key package through the gateway

- Size: medium
- Depends on: none
- Implements: IDN-9, IDN-10, IDN-11, PSH-54
- Read: docs/specs/identity/identity.md section 4.1 "The trust between two persons"
- Files: change `src/groups/keypackages.ts`; change `src/push/devices.ts`; create `tests/keypackages-mls.test.ts`
- Gives:
  - `KeyPackage` in `src/groups/keypackages.ts`: `interface KeyPackage { id: string; account: string; deviceId: string; leaf: string; signatureKey: string; state: string; taker: string | null; mls: string | null }`
- Uses: none

**Goal.** A key package can carry the encoded key package of the Messaging Layer Security protocol. The present format has only a signature key and a credential, so two clients cannot make a group from it.

**Steps**
1. In `src/groups/keypackages.ts`, add the optional member `mls` after `leaf` to the body of a key package and to `KeyPackage`. A record without the member reads as `mls: null`.
2. If `mls` is not base64url text or has more than 8192 characters, answer `problem(400, "Invalid key package", "The member mls is not valid.")`.
3. If the body holds `mls`, put it into the signed text after `leaf`. If the body does not hold it, keep the signed text without a change.
4. Add `mls` to the answer of the take route and leave it out of the answer of the directory.
5. In `src/push/devices.ts`, accept key packages in a registration with the platform `none`. The entries of `key_packages` stay text, and the kind is `client`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-9: a key package with an mls member is accepted up to its limit` | `tests/keypackages-mls.test.ts` | An `mls` member of 8192 characters gives status `201`, one of 8193 characters gives status `400`, and the text `a+b` gives status `400`. |
| `IDN-10: the taker gets the same mls member` | same | Device `d1` takes the key package of `d2`, and the member `mls` of the answer equals the published text `bWxz`. |
| `IDN-11: a key package without an mls member is accepted` | same | The body of the present format gives status `201`, and its record has `mls` equal to `null`. |
| `PSH-54: a client device needs no push destination` | same | A registration of `d1` with the platform `none` and the key package `k1` gives status `201` and the kind `client`, and a session of `d1` opens. |

**Acceptance**

```sh
bun test tests/keypackages-mls.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The gateway does not decode the member `mls`.

**Out of scope.** The check of the protocol key package is in M5-S1-T07.

### M5-S1-T02 Encrypt the storage of the client library

- Size: small
- Depends on: none
- Implements: LIB-2
- Read: docs/specs/client/client-library.md section 4.1 "The role of the client library"
- Files: create `src/client/store.ts`; create `tests/client-store.test.ts`
- Gives:
  - `ClientStore` in `src/client/store.ts`: `interface ClientStore { read(key: string): Promise<Uint8Array | null>; write(key: string, value: Uint8Array): Promise<void>; remove(key: string): Promise<void>; list(prefix: string): Promise<string[]> }`
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }`
  - `openSealedStore` in `src/client/store.ts`: `openSealedStore(store: ClientStore, storageKey: CryptoKey): SealedStore`
- Uses:
  - `success` in `src/result.ts`: `success<T>(value: T): Success<T>` (M1-S1-T01)
  - `unknown` in `src/result.ts`: `unknown(cause: string): Unknown` (M1-S1-T01)

**Goal.** The library keeps each value encrypted in a storage that the application gives. Each later card keeps its state through this module.

**Steps**
1. Create `src/client/store.ts` with `ClientStore`, `SealedStore` and `openSealedStore`.
2. `write` encrypts the UTF-8 bytes with AES-256-GCM, a new random nonce of 12 bytes and the key name as additional data, and stores the nonce before the encrypted bytes.
3. `read` gives `success(null)` for an absent value. If the value does not decrypt, give `failure("storage_key", "The stored value does not decrypt with the storage key.")`.
4. If the storage throws an error, give the kind `unknown` with the cause "The storage did not complete the operation.".

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `LIB-2: a stored value is encrypted` | `tests/client-store.test.ts` | After `write` of `marker-1`, the raw bytes do not contain `marker-1`, and `read` gives `marker-1`. |
| `LIB-2: another storage key cannot read the value` | same | `read` with a second key gives the failure `storage_key`. |
| `LIB-2: a value that moved to another key name is refused` | same | The raw bytes of the key `a` under the key `b` give the failure `storage_key`. |
| `LIB-2: a storage that fails is not known` | same | A storage whose `write` throws gives the kind `unknown`. |

**Acceptance**

```sh
bun test tests/client-store.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] `src/client/store.ts` imports no module of Bun or Node.

### M5-S1-T03 Make the identity key and the device certificate

- Size: small
- Depends on: M5-S1-T02
- Implements: IDN-1, IDN-2, IDN-3, IDN-44
- Read: docs/specs/identity/identity.md section 4.2 "The device certificate"
- Files: create `src/client/identity.ts`; create `tests/client-identity.test.ts`
- Gives:
  - `Identity` in `src/client/identity.ts`: `interface Identity { account: string; deviceId: string; identityKey: string; signatureKeys: CryptoKeyPair; certificate: string; sign(bytes: Uint8Array): Promise<string> }`
  - `loadIdentity` in `src/client/identity.ts`: `loadIdentity(store: SealedStore, account: string, deviceId: string): Promise<Outcome<Identity>>`
  - `DeviceCertificate` in `src/client/identity.ts`: `interface DeviceCertificate { account: string; deviceId: string; identityKey: string; signatureKey: string }`
  - `readCertificate` in `src/client/identity.ts`: `readCertificate(text: string): Promise<Outcome<DeviceCertificate>>`
- Uses:
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }` (M5-S1-T02)
  - `openSealedStore` in `src/client/store.ts`: `openSealedStore(store: ClientStore, storageKey: CryptoKey): SealedStore` (M5-S1-T02)

**Goal.** A client device has an identity key, a signature key and a certificate that joins them. The certificate is the evidence that replaces the connection token between members.

**Steps**
1. Create `src/client/identity.ts`. `loadIdentity` reads the keys from `SealedStore` and makes two Ed25519 key pairs if the storage holds none.
2. The certificate is `payload.signature` in base64url. The payload is JSON with the members `v`, `account`, `device_id`, `identity_key` and `signature_key` in this order, and `v` is 1.
3. The identity key signs the text `tukyr device certificate v1`, a zero byte and the payload.
4. `readCertificate` checks the form, refuses a key of small order and checks the signature. For each fault give `failure("certificate", "The device certificate is not valid.")`.
5. If the stored account is not the given account, give `failure("account", "The storage belongs to another account.")`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-1: the identity key stays the same after a second start` | `tests/client-identity.test.ts` | Two calls of `loadIdentity` on one storage give the same `identityKey`, and an empty storage gives another one. |
| `IDN-2: a changed certificate is refused` | same | A certificate with one changed byte gives the failure `certificate`. |
| `IDN-3: the certificate names the account, the device and the keys` | same | `readCertificate` gives `a1`, `d1`, the identity key and the signature key of the client. |
| `IDN-44: a key of small order is refused` | same | A certificate with the neutral point as identity key gives the failure `certificate`. |
| `IDN-1: the storage of another account is refused` | same | `loadIdentity` for `a2` on the storage of `a1` gives the failure `account`. |

**Acceptance**

```sh
bun test tests/client-identity.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] No exported function gives the private identity key.

**Out of scope.** A second device for the same account is in no card.

### M5-S1-T04 Keep the invites at the gateway

- Size: medium
- Depends on: none
- Implements: IDN-13, IDN-14, IDN-15, IDN-16, IDN-17, IDN-18, IDN-39, IDN-42
- Read: docs/specs/identity/identity.md section 4.4 "The states of an invite"
- Files: create `src/invites/invites.ts`; change `src/gateway.ts`; create `tests/invites.test.ts`
- Gives:
  - `InviteRecord` in `src/invites/invites.ts`: `interface InviteRecord { id: string; account: string; keyHash: string; state: string; expiresAt: number; redeemer: string | null; acceptance: string | null }`
  - `InviteStore` in `src/invites/invites.ts`: `interface InviteStore { create(record: InviteRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<InviteRecord>>; save(record: InviteRecord): Promise<Outcome<void>>; remove(id: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<InviteRecord[]>> }`
  - `openInviteStore` in `src/invites/invites.ts`: `openInviteStore(records: RecordStore, clock: Clock): InviteStore`
  - `inviteRoutes` in `src/invites/invites.ts`: `inviteRoutes(router: Router, store: InviteStore, check: TokenCheck, clock: Clock): void`
- Uses: none

**Goal.** An account creates, reads and removes its invites. The gateway holds the hash of a redemption key and no invite secret.

**Steps**
1. Create `src/invites/invites.ts`. One invite is one record of the kind `invite`, and an expired record counts as absent and is removed when it is read.
2. `POST /v1/invites` takes `id`, which is base64url of 16 bytes, `key_hash`, which is base64url of 32 bytes, and optionally `expires_in` in seconds.
3. The default of `expires_in` is 604800. For a value outside 60 to 2592000 answer `problem(400, "Invalid invite", "The expiry of the invite is not valid.")`.
4. For an account with 20 invites in the state `open` answer `problem(429, "Too many invites", "The account has 20 open invites.")`.
5. For an `id` that exists answer `problem(409, "Conflict", "The invite exists.")`. A new invite gets status 201 with `id`, `state` and `expires_at`.
6. `GET /v1/invites` gives the invites of the account with `id`, `state`, `expires_at`, `redeemer` and `acceptance`.
7. `GET /v1/invites/{invite}/redemption` gives the redeemer `id`, `account`, `state` and `expires_at`, and 404 to each other account. `DELETE /v1/invites/{invite}` answers 204, and 404 for an invite of another account.
8. In `src/gateway.ts`, wire `inviteRoutes` with the check that demands a proof of possession.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-13: an invite needs a connection token` | `tests/invites.test.ts` | A valid request gives status `201` and the state `open`, and a request without a token gives status `401`. |
| `IDN-14: the default expiry is 7 days` | same | An invite at the time 1000 without `expires_in` has `expires_at` equal to `605800`. |
| `IDN-15: an expiry of more than 30 days gets 400` | same | The values `2592000` and `2592001` give status `201` and status `400`. |
| `IDN-16: the twenty-first open invite gets 429` | same | After 20 invites the next one gives status `429`, and after one `DELETE` it gives status `201`. |
| `IDN-17: an account reads only its own invites` | same | `a1` with two invites and `a2` with one invite read `2` and `1` entries. |
| `IDN-39: a late redemption leaves time for the decision` | same | An invite that `a2` redeems 60 seconds before its expiry has `expires_at` equal to `604800` seconds after the redemption. |
| `IDN-42: the redeemer reads the decision` | same | `a2` reads `a1` with the states `waiting` and `accepted`, and `a3` gets status `404`. |
| `IDN-18: a removed invite is absent` | same | `DELETE` gives status `204`, a second `DELETE` gives `404`, and a `DELETE` by `a2` of an invite of `a1` gives `404`. |

**Acceptance**

```sh
bun test tests/invites.test.ts
bun run check
```

Expected: `8 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The module has no field for an invite secret.

**Out of scope.** The redemption is in M5-S1-T05.

### M5-S1-T05 Redeem an invite and decide about it

- Size: medium
- Depends on: M5-S1-T04
- Implements: IDN-22, IDN-23, IDN-24, IDN-25, IDN-26, IDN-29, IDN-30, IDN-31
- Read: docs/specs/identity/identity.md section 4.3 "The invite link"
- Files: create `src/invites/redemptions.ts`; change `src/gateway.ts`; create `tests/redemptions.test.ts`
- Gives:
  - `redemptionRoutes` in `src/invites/redemptions.ts`: `redemptionRoutes(router: Router, store: InviteStore, grants: GrantStore, check: TokenCheck, clock: Clock): void`
- Uses:
  - `InviteRecord` in `src/invites/invites.ts`: `interface InviteRecord { id: string; account: string; keyHash: string; state: string; expiresAt: number; redeemer: string | null; acceptance: string | null }` (M5-S1-T04)
  - `InviteStore` in `src/invites/invites.ts`: `interface InviteStore { create(record: InviteRecord): Promise<Outcome<void>>; read(id: string): Promise<Outcome<InviteRecord>>; save(record: InviteRecord): Promise<Outcome<void>>; remove(id: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<InviteRecord[]>> }` (M5-S1-T04)

**Goal.** One account redeems an invite one time, and the creator decides. The two grants follow the decision, so two persons can exchange messages without an operator.

**Steps**
1. Create `src/invites/redemptions.ts`. `POST /v1/invites/{invite}/redemption` takes `key` and `acceptance`, which has at most 4096 characters.
2. Check in this order: the rate limit, the existence, the own account, the hash of `key` in constant time, and the state.
3. Answer `problem(429, "Too Many Requests", "The account exceeds 10 redemptions per minute.")` and `problem(404, "Not Found", "There is no such invite.")` for the first two checks.
4. Answer `problem(400, "Invalid redemption", "The invite belongs to this account.")`, `problem(403, "Forbidden", "The redemption key is not valid.")` and `problem(409, "Conflict", "The invite is used.")` for the others.
5. Hold one lock for each invite during the check and the write. An accepted redemption sets the state `waiting`, the redeemer and the acceptance, and sets the grant of the redeemer for the creator. The answer names the creator in `account`.
6. `PUT /v1/invites/{invite}/decision` of the creator takes `accepted` or `declined` for the state `waiting`. Answer another state with `problem(409, "Conflict", "The invite waits for no decision.")`.
7. `accepted` sets the grant of the creator for the redeemer. `accepted` also makes `granted` the earlier state of each other waiting invite of the two accounts. `declined` puts a grant that is still `granted` back to its earlier state, unless the same redeemer has another waiting invite of the creator.
8. If a grant is not written, answer status 500 and keep the earlier state of the invite.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-22: a wrong redemption key gets 403` | `tests/redemptions.test.ts` | The answer has status `403`, and the state stays `open`. |
| `IDN-23: two redemptions at the same moment give one success` | same | Two parallel requests of `a2` and `a3` give the statuses `200` and `409`. |
| `IDN-24: an unknown and an expired invite get the same answer` | same | The two answers have status `404` and equal bodies. |
| `IDN-25: an account cannot redeem its own invite` | same | A redemption by the creator `a1` gives status `400`. |
| `IDN-26: the eleventh redemption in a minute gets 429` | same | The answers 1 to 10 have status `404` for unknown invites, and answer 11 has status `429`. |
| `IDN-29 IDN-30: the grants follow the redemption and the decision` | same | After the redemption only `a2` has a grant for `a1`, and after `accepted` the grant of `a1` for `a2` is `granted`. |
| `IDN-31: a declined redemption leaves no grant` | same | After `declined`, `a2` has no grant for `a1`, and a grant that existed before the redemption stays. |

**Acceptance**

```sh
bun test tests/redemptions.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The comparison of the hash runs in constant time.

### M5-S1-T06 Write and read invite links in the library

- Size: medium
- Depends on: M5-S1-T03
- Implements: IDN-19, IDN-20, IDN-21, IDN-27, IDN-28
- Read: docs/specs/identity/identity.md section 4.3 "The invite link"
- Files: create `src/client/invites.ts`; create `tests/client-invites.test.ts`
- Gives:
  - `InviteLink` in `src/client/invites.ts`: `interface InviteLink { origin: string; id: string; account: string; identityKey: string; secret: string }`
  - `createInviteLink` in `src/client/invites.ts`: `createInviteLink(origin: string, identity: Identity): Promise<{ link: string; id: string; keyHash: string }>`
  - `parseInviteLink` in `src/client/invites.ts`: `parseInviteLink(text: string): Outcome<InviteLink>`
  - `redemptionKey` in `src/client/invites.ts`: `redemptionKey(link: InviteLink): Promise<string>`
  - `sealAcceptance` in `src/client/invites.ts`: `sealAcceptance(link: InviteLink, identity: Identity): Promise<string>`
  - `openAcceptance` in `src/client/invites.ts`: `openAcceptance(link: InviteLink, redeemer: string, acceptance: string): Promise<Outcome<DeviceCertificate>>`
- Uses:
  - `Identity` in `src/client/identity.ts`: `interface Identity { account: string; deviceId: string; identityKey: string; signatureKeys: CryptoKeyPair; certificate: string; sign(bytes: Uint8Array): Promise<string> }` (M5-S1-T03)
  - `DeviceCertificate` in `src/client/identity.ts`: `interface DeviceCertificate { account: string; deviceId: string; identityKey: string; signatureKey: string }` (M5-S1-T03)
  - `readCertificate` in `src/client/identity.ts`: `readCertificate(text: string): Promise<Outcome<DeviceCertificate>>` (M5-S1-T03)

**Goal.** One link carries what two persons need to verify each other. The gateway sees neither the identity key of the link nor the invite secret.

**Steps**
1. Create `src/client/invites.ts`. The link is the origin, `/i#` and base64url of JSON with the members `v`, `id`, `account`, `identity_key` and `secret`, and `v` is 1.
2. The invite secret has 32 random bytes and the identifier has 16. HKDF-SHA-256 with the identifier as salt gives two keys, with the info texts `tukyr invite redemption v1` and `tukyr invite acceptance v1`.
3. `redemptionKey` gives the first key in base64url, and `keyHash` is its SHA-256 hash.
4. `sealAcceptance` encrypts the device certificate of the redeemer with the second key and AES-256-GCM. The additional data is the identifier and the identity key of the link.
5. `openAcceptance` decrypts, calls `readCertificate` and compares the account. For each fault give `failure("acceptance", "The acceptance does not belong to this invite.")`.
6. `parseInviteLink` gives `failure("link", "The invite link is not valid.")` for another scheme, another version or an absent member.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-19: the secret and the identity key stand only after the character #` | `tests/client-invites.test.ts` | The text before `#` is `https://gateway.test/i`. |
| `IDN-20: the values for the gateway do not hold the secret` | same | The redemption key and `keyHash` differ from the secret, and the acceptance does not contain the secret. |
| `IDN-21: a wrong link is refused` | same | The scheme `http`, `v` equal to `2` and a link without `identity_key` give the failure `link`. |
| `IDN-27: an acceptance needs the invite secret` | same | An acceptance with the key of another secret gives the failure `acceptance`. |
| `IDN-28: an acceptance of another account is refused` | same | A certificate of `a2` with the redeemer `a3` gives the failure `acceptance`. |

**Acceptance**

```sh
bun test tests/client-invites.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The invite secret is in no message of a failure.

### M5-S1-T07 Pin contacts and check each member against them

- Size: medium
- Depends on: M5-S1-T03, M5-S1-T06
- Implements: IDN-5, IDN-6, IDN-7, IDN-8, IDN-33, IDN-34, IDN-36, IDN-38
- Read: docs/specs/identity/identity.md section 4.5 "The states of a contact"
- Files: create `src/client/contacts.ts`; create `tests/client-contacts.test.ts`
- Gives:
  - `Contact` in `src/client/contacts.ts`: `interface Contact { account: string; identityKey: string; state: string; presentedKey: string | null }`
  - `ContactBook` in `src/client/contacts.ts`: `interface ContactBook { read(account: string): Promise<Outcome<Contact | null>>; pin(account: string, identityKey: string, state: string): Promise<Outcome<Contact>>; verify(account: string, key: string): Promise<Outcome<Contact>>; present(account: string, key: string): Promise<Outcome<Contact>> }`
  - `openContactBook` in `src/client/contacts.ts`: `openContactBook(store: SealedStore): ContactBook`
  - `checkMember` in `src/client/contacts.ts`: `checkMember(book: ContactBook, credential: string, signatureKey: string): Promise<Outcome<Contact>>`
- Uses:
  - `SealedStore` in `src/client/store.ts`: `interface SealedStore { read(key: string): Promise<Outcome<string | null>>; write(key: string, value: string): Promise<Outcome<void>>; remove(key: string): Promise<Outcome<void>>; list(prefix: string): Promise<Outcome<string[]>> }` (M5-S1-T02)
  - `openSealedStore` in `src/client/store.ts`: `openSealedStore(store: ClientStore, storageKey: CryptoKey): SealedStore` (M5-S1-T02)
  - `readCertificate` in `src/client/identity.ts`: `readCertificate(text: string): Promise<Outcome<DeviceCertificate>>` (M5-S1-T03)
  - `openAcceptance` in `src/client/invites.ts`: `openAcceptance(link: InviteLink, redeemer: string, acceptance: string): Promise<Outcome<DeviceCertificate>>` (M5-S1-T06)
  - `parseInviteLink` in `src/client/invites.ts`: `parseInviteLink(text: string): Outcome<InviteLink>` (M5-S1-T06)

**Goal.** The library accepts a member only with a certificate of the pinned identity key. A token that the gateway signed is no evidence, so the gateway cannot add a false member.

**Steps**
1. Create `src/client/contacts.ts`. One contact is one stored value with the state `invited`, `introduced`, `verified` or `changed`.
2. `pin` with `invited` keeps the state `verified` for the same key and gives the failure `changed_key` for another key. `pin` with `replaced` is the confirmation of the person and gives the state `invited`. `pin` with the state `introduced` never replaces a key and never lowers a state.
3. `present` gives the failure `unknown_member` for an account without a contact and stores nothing. It keeps a contact with the same key. For another key it sets the state `changed`, stores the new key as `presentedKey` and keeps the pinned key.
4. `verify` takes the key that the person compared, pins it and sets `verified`. If it is neither the pinned key nor `presentedKey`, give `failure("changed_key", "The identity key of the contact changed.")`.
5. `checkMember` calls `readCertificate` and gives `failure("certificate", "The device certificate is not valid.")` or `failure("leaf_key", "The certificate names another signature key.")`.
6. For an account without a contact give `failure("unknown_member", "The account is not a contact.")`. For another identity key call `present` and give `failure("changed_key", "The identity key of the contact changed.")`.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-5: a leaf without a valid certificate is refused` | `tests/client-contacts.test.ts` | An empty credential and a changed certificate give the failure `certificate`. |
| `IDN-6: a leaf with the certificate of another device is refused` | same | The certificate of `d2` with the signature key of `d3` gives the failure `leaf_key`. |
| `IDN-7 IDN-34: another identity key sets the contact to changed` | same | A certificate of a new key for `a2` gives the failure `changed_key`, and the state is `changed`. |
| `IDN-8: a token that the gateway signed is no evidence` | same | A valid minted connection token for `a2` as credential gives the failure `certificate`. |
| `IDN-33: one link gives both identity keys` | same | After `parseInviteLink` and `openAcceptance`, each book holds the key of the other with the state `invited`. |
| `IDN-36: a pinned key changes only after a link or a confirmation` | same | After 5 calls of `present` the pinned key is the same, and after `pin` with `replaced` it is the new key. |
| `IDN-36: a key that arrives during the comparison is not confirmed` | same | After `present` of a second new key, `verify` with the first new key gives the failure `changed_key`, and the pinned key is the same. |
| `IDN-38: only a confirmation gives the state verified` | same | The state is `invited` after the link and `verified` after `verify`. |

**Acceptance**

```sh
bun test tests/client-contacts.test.ts
bun run check
```

Expected: `8 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] `checkMember` sends no request to the gateway.

**Out of scope.** The refusal to send to a changed contact is in M5-S2-T06.

### M5-S1-T08 Compute the safety number and show the trust

- Size: medium
- Depends on: M5-S1-T01, M5-S1-T05, M5-S1-T07
- Implements: IDN-32, IDN-37, IDN-43
- Read: docs/specs/identity/identity.md section 4.6 "The safety number"
- Files: change `src/client/contacts.ts`; create `scripts/demo-m5-s1.ts`; create `tests/demo-m5-s1.test.ts`
- Gives:
  - `safetyNumber` in `src/client/contacts.ts`: `safetyNumber(first: { account: string; identityKey: string }, second: { account: string; identityKey: string }): Promise<string>`
  - `runTrustDemo` in `scripts/demo-m5-s1.ts`: `runTrustDemo(write: (line: string) => void): Promise<void>`
- Uses:
  - `openContactBook` in `src/client/contacts.ts`: `openContactBook(store: SealedStore): ContactBook` (M5-S1-T07)
  - `checkMember` in `src/client/contacts.ts`: `checkMember(book: ContactBook, credential: string, signatureKey: string): Promise<Outcome<Contact>>` (M5-S1-T07)
  - `loadIdentity` in `src/client/identity.ts`: `loadIdentity(store: SealedStore, account: string, deviceId: string): Promise<Outcome<Identity>>` (M5-S1-T03)
  - `openSealedStore` in `src/client/store.ts`: `openSealedStore(store: ClientStore, storageKey: CryptoKey): SealedStore` (M5-S1-T02)
  - `createInviteLink` in `src/client/invites.ts`: `createInviteLink(origin: string, identity: Identity): Promise<{ link: string; id: string; keyHash: string }>` (M5-S1-T06)
  - `parseInviteLink` in `src/client/invites.ts`: `parseInviteLink(text: string): Outcome<InviteLink>` (M5-S1-T06)
  - `redemptionKey` in `src/client/invites.ts`: `redemptionKey(link: InviteLink): Promise<string>` (M5-S1-T06)
  - `sealAcceptance` in `src/client/invites.ts`: `sealAcceptance(link: InviteLink, identity: Identity): Promise<string>` (M5-S1-T06)
  - `openAcceptance` in `src/client/invites.ts`: `openAcceptance(link: InviteLink, redeemer: string, acceptance: string): Promise<Outcome<DeviceCertificate>>` (M5-S1-T06)

**Goal.** Two clients trade one link through a running gateway and get the same safety number. The script also shows that a false member is refused.

**Steps**
1. In `src/client/contacts.ts`, add `safetyNumber`. Start with SHA-512 over `0001`, the identity key and the account. Repeat SHA-512 over the last hash and the identity key until 5200 rounds are complete.
2. Take the first 30 bytes, read six numbers of 5 bytes, take each modulo 100000 and write each with 5 digits. Join the two results of 30 digits in ascending order.
3. Create `scripts/demo-m5-s1.ts` with `runTrustDemo`. Start a gateway and a test issuer on the loopback interface with a temporary data directory.
4. Create two clients with `openSealedStore`, `loadIdentity` and `openContactBook`. Trade one link with `createInviteLink`, `parseInviteLink`, `redemptionKey`, `sealAcceptance` and `openAcceptance`.
5. Give `checkMember` a leaf whose credential is a token that the gateway signed. Write the four lines of the section Demonstration and stop the gateway.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `IDN-37: both clients compute the same safety number` | `tests/demo-m5-s1.test.ts` | The two results are equal and match `^[0-9]{60}$`, and another identity key gives another result. |
| `IDN-32: the log holds no value of an invite` | same | The log lines of the run contain neither the identifier, nor the redemption key, nor the acceptance, and the count of matches is `0`. |
| `IDN-43: a link replaces a pinned key only after a confirmation` | same | `pin` of a new key with `invited` gives the failure `changed_key`, and with `replaced` it gives the state `invited`. |
| `IDN-37: the demonstration writes its four lines` | same | The first line is `invite created by a1` and the last line is `false member refused`. |

**Acceptance**

```sh
bun test tests/demo-m5-s1.test.ts
bun run check
```

Expected: `4 pass`, `0 fail`; exit code 0.

**Done when**
- [ ] The script keeps no process and no file after its end.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/keypackages-mls.test.ts tests/client-store.test.ts tests/client-identity.test.ts tests/invites.test.ts tests/redemptions.test.ts tests/client-invites.test.ts tests/client-contacts.test.ts tests/demo-m5-s1.test.ts
```

Expected: exit code 0; `45 pass`, `0 fail`.

## Demonstration

A person runs the script and sees two clients that trade one link through a gateway.

```sh
bun run scripts/demo-m5-s1.ts
```

Expected: `invite created by a1`, `a1 and a2 pinned each other`, `safety numbers are equal` and `false member refused`.

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M5-S1-T01 | none | The project has no catalog of skills. |
| M5-S1-T02 | none | The project has no catalog of skills. |
| M5-S1-T03 | none | The project has no catalog of skills. |
| M5-S1-T04 | none | The project has no catalog of skills. |
| M5-S1-T05 | none | The project has no catalog of skills. |
| M5-S1-T06 | none | The project has no catalog of skills. |
| M5-S1-T07 | none | The project has no catalog of skills. |
| M5-S1-T08 | none | The project has no catalog of skills. |
