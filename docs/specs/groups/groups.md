# Groups

Domain: groups
Identifier: GRP

## 1. Purpose

This specification tells how the members of a group encrypt the content of a message so that only the members can read it.
It gives the key packages, the credentials, the kinds of groups, the commits and the application messages.
The gateway orders the events of a group and checks the membership, and it holds no key of a group.

## 2. Scope

This specification includes:

- the key packages and the credentials of the members
- the kinds of groups and the members that each kind permits
- the commits, the welcomes and the checks of the gateway
- the application messages and the order of the group events
- the pending changes of a group and a broken group

This specification does not include:

- the registration of a device and the device token. Push notifications has them: PSH-1 to PSH-16.
- the publish request, the queue and the receipts. Messaging has them: MSG-1 to MSG-36.
- the handshake and the frames of a session. Session has them: SES-1 to SES-41.
- the configuration, the logs and the answers of the gateway. Gateway has them: GTW-1 to GTW-42.
- the steps of MLS on a device. No specification includes them.
- the export of the keys of old epochs between members. No specification includes it.
- the verification of the members of a group between two persons. Identity and invites has it: IDN-1 to IDN-44.
- the members, the roles and the ratchet tree of a chat. Group chats has them: CHT-1 to CHT-28.

## 3. Terms

| Term | Definition |
| --- | --- |
| account | An account is the identity that owns devices and receives messages. |
| application message | An application message is the encrypted message that a member sends in a group. |
| channel | A channel is the kind of group that carries a message: `device`, `service`, `conversation` or `chat`. |
| client device | A client device is a device that holds a signature key and can be a member of a group. |
| commit | A commit is the message that changes the members or the keys of a group. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| conversation group | A conversation group is the group of the client devices of two accounts. |
| device | A device is a client installation that is registered to an account. |
| device group | A device group is the group of the client devices of one account. |
| epoch | An epoch is the version of the keys of a group between two commits. |
| event number | An event number is the number that orders the group events of one group. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| group | A group is the set of members that share one set of encryption keys. |
| group event | A group event is a commit, a welcome or an application message that the gateway sends in order. |
| key package | A key package is the signed public key material that a member publishes so that a group can add it. |
| member | A member is a client device or a service that belongs to a group. |
| message | A message is the unit of content that a sender sends to a recipient on a topic. |
| publish policy | The publish policy is the configured rules that tell which service may publish to which account and topic. |
| service | A service is a server-side sender that publishes notifications to accounts under the publish policy. |
| service group | A service group is the group of the client devices of one account and one service. |
| signature key | A signature key is the Ed25519 key pair that a member uses to sign its key packages, its commits, its messages and its proofs of possession. |
| topic | A topic is the name that separates the messages of a group into streams. |
| topic settings | Topic settings are the lifetime that an operator sets for one account and topic. |

## 4. Concepts

### 4.1 Members and groups

A member is a client device or a service that belongs to a group.
A group is a set of members that share one set of encryption keys.
The keys of a group change with each commit, and each version of the keys is an epoch.
The gateway is the delivery service of the group.
It keeps the members and the epoch of each group, and it holds no key of a group.
A member proves its identity to the gateway with its signature key and with its connection token.

### 4.2 The kinds of groups

Table 1 gives the kinds of groups and the members that each kind permits.

Table 1: The kinds of groups

| Kind | Members | Purpose |
| --- | --- | --- |
| `device` | The client devices of one account | The devices of one account share their own messages. |
| `service` | The client devices of one account and one service | A service sends notifications to the devices of one account. |
| `conversation` | The client devices of two accounts | Two accounts exchange messages. |
| `chat` | The client devices of 1 to 100 accounts | The accounts of a chat exchange messages. |

The gateway keeps at most one unbroken group for each device account, account and service, and pair of accounts.
This limit does not apply to a chat.
A group identifier is 32 bytes, and the creator chooses it.

### 4.3 Key packages and credentials

A key package is the signed public key material that a member publishes so that a group can add it.
A key package carries a leaf, and a leaf carries a credential.
The credential is the connection token that binds the identity of the member to the signature key.
The gateway verifies the credential of each key package.
The credential is no evidence between two client devices, because the token exchange lets the gateway sign a connection token.
A client device verifies the device certificate of another client device, as Identity and invites tells.
The gateway verifies a key package when it accepts it, and it gives each key package to one member only.
A key package is used one time, because a second use lets an attacker replay a welcome.
The gateway reads the stored list of key packages when it checks a commit, and it keeps no copy from an earlier request.
Table 2 gives the states of a key package.

Table 2: The states of a key package

| State | Definition |
| --- | --- |
| `available` | The key package waits in the pool of its member. |
| `taken` | A member has the key package and can add it to a group. |
| `used` | A commit has added the key package to a group, and the gateway removed it from the pool. |

### 4.4 Commits

A commit is the message that changes the members or the keys of a group.
A commit carries its proposals, its signature and its confirmation tag.
The proposals are add, remove and update.
An add proposal holds a key package, a remove proposal names a leaf, and an update proposal holds a new leaf for the committer.
The group context is the public state of the group at one epoch, and the ratchet tree is the public key structure of the group.
The gateway reads the epoch, the sender and the proposals of a commit, and it checks each proposal against its rules.
The first valid commit of an epoch wins, and a later commit for the same epoch is rejected.
When the gateway accepts a commit, the epoch of the group increases by one.
A commit that adds a member comes with a welcome message for each new member.
The gateway cannot verify the signature of a commit, because it does not hold the ratchet tree.
The session of the committer proves the identity of the committer, and the members verify the signature.

The gateway answers a commit for a known group with a `commit_result` frame.
The frame carries the new epoch for an accepted commit and the code of the failed check for a rejected commit.
The gateway answers a commit for an unknown group, or a malformed `commit` frame, with an `error` frame.

### 4.5 The application messages

An application message is the encrypted message that a member sends in a group.
The member encrypts it with the keys of the current epoch, and the other members decrypt it with the same keys.
The gateway checks the wire format, the group, the epoch and the size of an application message.
It cannot read the content, because it holds no key of the group.
The gateway stores an application message and sends it without a change to its bytes.

The gateway measures the size of an application message on its base64url text in the frame.
Thus the largest application message is 36 KiB of bytes, because base64url text has four characters for three bytes.

### 4.6 The order of the group events

A group event is a commit, a welcome or an application message.
The gateway gives each event of a group a number in the order of acceptance.
The gateway sends the events of a group to each member in the order of the numbers.
A commit or a welcome is a barrier.
The gateway sends a barrier to a member only when the member has confirmed every earlier event of the group.
Thus a member processes the events of an epoch before it processes the commit that ends the epoch.
The member can then delete the keys of the old epoch.

### 4.7 The pending changes of a group

The members of a group do not always equal the client devices that the group permits.
A client device that registers key packages is a pending member of each group that permits it.
A device that is removed, or that has no session for 30 days, is a pending removal.
The gateway sends a `group_sync` frame to the members with the pending members and the pending removals.
The frame has the keys `group_id`, `epoch`, `additions` and `removals`.
An addition is an object with the keys `account` and `device_id`, and a removal is the number of a leaf.
A member adds a pending member with a commit, and it removes a pending removal with a commit.
After a commit that adds a member, the gateway names the new member in a `group_sync` frame.
A client that keeps its own messages can then send the new member the keys of earlier epochs.

### 4.8 The lifetime of a message

The gateway keeps a message only until its last pending event is gone.
It removes the record of the message at that moment, after a receipt or after the expiry time.
The gateway keeps no history, so a member that was not in the group at the epoch of a message cannot receive it later.
A client that keeps its own messages decides on its own how it shares them with a new device.
The epochs of a group stay in the record of the group, because the members need them to order the events.

### 4.9 A broken group

A member can find that a commit that the gateway accepted is not valid.
The member sends a `commit_invalid` frame, and the gateway marks the group as broken.
The gateway accepts no commit and no application message for a broken group.
A member creates a new group of the same kind and accounts in its place.

### 4.10 What the gateway cannot do

The gateway cannot read the content of a message, because it holds no key of a group.
It cannot forge a message of a member, because each message carries the signature of its sender.
It cannot add a false client device that a member accepts, because it holds no identity key.
It can delay, drop or block the events of a group.

### 4.11 A stop during a commit

A commit changes more than one record of the data directory, and the process can end between two of them.
The gateway writes the complete result of the commit before it changes the first record.
After a restart it finishes that result before it accepts a session.
Thus each member gets the events of each commit that the gateway accepted.

## 5. Requirements

### Key packages and credentials

- **GRP-1** The gateway must accept the key packages of a service only at the path `/v1/services/{service}/key-packages` with the method `POST`.
- **GRP-2** The gateway must reject a key package whose signature, protocol version or cipher suite is not valid.
- **GRP-3** The gateway must reject a key package whose leaf credential is not bound to the signature key of its leaf.
- **GRP-4** The gateway must reject a key package if the member already has 5 key packages in the state `available`.
- **GRP-5** The gateway must change a key package to the state `taken` when it gives it to a member.
- **GRP-6** The gateway must validate each add proposal of a commit against the actual key package list of its committer.
- **GRP-7** The gateway must change a key package to the state `used` when a commit adds it to a group.
- **GRP-8** The gateway must answer the path `/v1/accounts/{account}/key-packages` with the actual list of available key packages of the account.
- **GRP-9** The gateway must answer a key package directory without a valid connection token with status 401.
- **GRP-10** The answer of the key package directory must not contain a device token, a platform or a web push subscription.

### The creation of a group

- **GRP-11** The gateway must create a group only from a `create_group` frame of a session.
- **GRP-12** The gateway must record the creator of a group as its only member at epoch 0.
- **GRP-13** The gateway must reject a group whose kind is not `device`, `service`, `conversation` or `chat`.
- **GRP-14** The gateway must reject a group of a kind whose accounts or service do not permit the creator.
- **GRP-15** The gateway must keep at most one unbroken group for each device account, account and service, and pair of accounts.
- **GRP-16** The gateway must answer a `create_group` frame with a `group_created` frame that carries the group identifier and the epoch.

### Commits

- **GRP-17** The gateway must reject a commit whose epoch is not the current epoch of its group.
- **GRP-18** The gateway must reject a commit whose sender is not the leaf of the member of the session.
- **GRP-19** The gateway must reject a commit that adds a member that the kind of the group does not permit.
- **GRP-20** The gateway must reject a commit that removes a leaf that is not a member of the group.
- **GRP-21** The gateway must increase the epoch of a group by one when it accepts a commit.
- **GRP-22** The gateway must answer an accepted commit with a `commit_result` frame that carries the new epoch.

### The application messages

- **GRP-23** The gateway must reject an application message whose epoch is not the current epoch of its group.
- **GRP-24** The gateway must reject an application message whose sender is not a member of its group.
- **GRP-25** The gateway must store an application message and send it without a change to its bytes.
- **GRP-26** The gateway must not decrypt an application message with the key of its data directory.

### The order of the group events

- **GRP-27** The gateway must give each event of a group a number in the order of acceptance.
- **GRP-28** The gateway must send the events of a group to each member in the order of the numbers.
- **GRP-29** The gateway must send a commit or a welcome only after the member confirms every earlier event of the group.
- **GRP-30** The gateway must not send an event of a group to a session in the state `waiting`.

### The pending changes of a group

- **GRP-31** The gateway must send a `group_sync` frame with the pending members and the pending removals of a group.
- **GRP-32** The `group_sync` frame must carry no key package.
- **GRP-33** The gateway must name the leaf of a removed device in the removals of a `group_sync` frame.

### A broken group

- **GRP-34** The gateway must accept no commit and no application message for a broken group.
- **GRP-35** The gateway must answer a `create_group` frame for the kind and accounts of a broken group with a `group_created` frame.

### A stop during a commit

- **GRP-36** After a stop at any moment of a commit, the gateway must finish the commit or change nothing.
- **GRP-37** The gateway must give each event of a finished commit to each member one time and with one number.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| GRP-1 | Send a `GET` request to `/v1/services/p1/key-packages`. Make sure that the gateway answers with status 405. |
| GRP-2 | Publish a key package with a wrong signature. Make sure that the gateway answers with status 400. Publish a key package of another protocol version. Make sure that the gateway answers with status 400. |
| GRP-3 | Publish a key package whose leaf credential is the token of another member. Make sure that the gateway answers with status 403. Publish a key package whose token has no `cnf.jkt` claim for the leaf. Make sure that the gateway answers with status 403. |
| GRP-4 | Publish 6 key packages for device `d1`. Make sure that the sixth answer has status 429. |
| GRP-5, GRP-6 | Publish a key package for device `d2` and let device `d1` take it. Read the taken list of `d1`. Make sure that the state of the key package is `taken` and the taken list of `d1` holds it. Send a commit from `d1` that adds a key package that the taken list of `d1` does not hold. Make sure that the `commit_result` frame rejects the commit. |
| GRP-7 | Take a key package and add it to a group with a commit. Make sure that the state of the key package is `used` and the directory no longer holds it. |
| GRP-8, GRP-9, GRP-10 | Register client devices `d1` and `d2` for account `a1` with key packages. Read `/v1/accounts/a1/key-packages` with a valid token. Make sure that the answer holds the available key packages of `d1` and `d2` and no device token, no platform and no subscription. Let `d1` take one key package of `d2` and read the path again. Make sure that the answer holds the actual list of available key packages, without the taken one. Read the same path without a token. Make sure that the answer has status 401. |
| GRP-11, GRP-12 | Send a `create_group` frame from the session of device `d1` for account `a1`. Make sure that the `group_created` frame carries the group identifier and epoch 0, and the group has one member. |
| GRP-13, GRP-14 | Send a `create_group` frame with the kind `room`. Make sure that the gateway answers with an `error` frame. Send a `create_group` frame for a service group from a session of an account that the publish policy does not permit. Make sure that the gateway answers with an `error` frame. |
| GRP-15 | Create the device group of `a1` and send a second `create_group` frame for the same account. Make sure that the gateway answers with an `error` frame with the code `conflict`. |
| GRP-16 | Send a `create_group` frame with a group identifier of 16 bytes. Make sure that the gateway answers with an `error` frame with the code `bad_request`. |
| GRP-17 | Send a commit for epoch 0 in a group at epoch 1. Make sure that the `commit_result` frame rejects the commit with the code `conflict`. |
| GRP-18 | Send a commit whose sender is the leaf of another member. Make sure that the `commit_result` frame rejects the commit with the code `forbidden`. |
| GRP-19, GRP-20 | Send a commit that adds a device of another account to a device group. Make sure that the `commit_result` frame rejects the commit. Send a commit that removes a leaf that is not in the group. Make sure that the `commit_result` frame rejects the commit. |
| GRP-21, GRP-22 | Send a valid commit from `d1` in a group at epoch 0. Make sure that the `commit_result` frame carries epoch 1 and the record of the group has epoch 1. |
| GRP-23, GRP-24 | Send a `publish` frame with an application message of epoch 0 in a group at epoch 1. Make sure that the gateway answers with an `error` frame with the code `conflict`. Send a `publish` frame for the device group of `a1` from the session of device `d2` of account `a2`. Make sure that the gateway answers with an `error` frame with the code `forbidden`. |
| GRP-25 | Publish a message and read the stored application message in the data directory. Make sure that the stored bytes equal the application message of the publish request. |
| GRP-26 | Encrypt a message with the test client and publish it. Try to decrypt the application message with the data key of the configuration. Make sure that the decryption fails. |
| GRP-27, GRP-28 | Send two application messages and one commit in a group. Make sure that the event numbers of the three group events are 1, 2 and 3 in the order of acceptance. Queue three events for device `d2`, which has no session. Open a session for `d2`. Make sure that the three `event` frames arrive in the order of their numbers. |
| GRP-29 | Queue an application message and a commit for device `d2`, which has no session. Open a session for `d2` and send no receipt for the message. Make sure that the session of `d2` receives the message and not the commit. Send a receipt for the message. Make sure that the session then receives the commit. |
| GRP-30 | Open a session and send no `authenticate` frame. Publish a message in the device group of its account. Make sure that the session receives no `event` frame. |
| GRP-31, GRP-32 | Register client device `d2` for account `a1` with a key package. Keep the session of `d1` open in the device group of `a1`. Make sure that the session of `d1` receives a `group_sync` frame that names `d2` in its additions and carries no key package. |
| GRP-33 | Add device `d2` to the device group of `a1` and remove device `d2`. Make sure that the `group_sync` frame of the group names the leaf of `d2` in its removals. |
| GRP-34 | Send a `commit_invalid` frame for a group. Send a commit for the group. Make sure that the `commit_result` frame has the code `conflict`. Publish a message in the group. Make sure that the gateway answers with an `error` frame with the code `conflict`. |
| GRP-35 | Mark a group as broken. Send a `create_group` frame for the same kind and accounts. Make sure that the gateway answers with a `group_created` frame. |
| GRP-36, GRP-37 | Stop the gateway after each write of a commit that adds a member, and start it again. Make sure that each member gets the commit one time and that the group accepts the next commit. |
