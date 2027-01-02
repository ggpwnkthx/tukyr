# Group chats

Domain: chats
Identifier: CHT

## 1. Purpose

This specification gives the chats, in which 1 to 100 accounts exchange encrypted messages.
It tells who can change the members, who can send messages and how a new member gets the keys.

## 2. Scope

This specification includes:

- the chat, its accounts and its admins
- the post policy and the messages of a chat
- the ratchet tree that a new member needs
- the checks that the client library does against the gateway

This specification does not include:

- the identity key and the pinned key. Identity and invites has them: IDN-1 to IDN-38.
- the content of a message and the timers. Client library has them: LIB-1 to LIB-34.
- the epochs, the commits and the order of the events. The specification Groups has them.
- an invite link to a chat. No specification includes it.

## 3. Terms

| Term | Definition |
| --- | --- |
| account | An account is the identity that owns devices and receives messages. |
| admin | An admin is an account of a chat that can change its members, its roles and its post policy. |
| application | An application is the program with a user interface that uses the client library. |
| chat | A chat is a group of the client devices of 1 to 100 accounts. |
| client library | The client library is the shared code that an application uses to exchange encrypted messages. |
| contact | A contact is another account whose identity key the client library keeps. |
| content | Content is the structured text that the client library encrypts into one application message. |
| device certificate | A device certificate is a statement, signed with an identity key, that names a device and its signature key. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| group | A group is the set of members that share one set of encryption keys. |
| identity key | An identity key is the Ed25519 key pair that stands for one account on its client device. |
| message request | A message request is a contact or a chat that waits for the decision of the person. |
| pinned key | A pinned key is the identity key that the client library keeps for a contact. |
| post policy | The post policy is the setting that tells which accounts can send messages in a chat. |
| ratchet tree | A ratchet tree is the public key structure of a group. |

## 4. Concepts

### 4.1 The chat

A chat is a kind of group beside the kinds of the specification Groups.
Two accounts can share more than one chat.
A chat starts with its creator, who is the first admin.
An admin adds an account only if that account has a grant for the admin.
Thus nobody can add a person who did not trade an invite link with the admin.

### 4.2 The roles and the post policy

Table 1 gives the roles of an account in a chat.

Table 1: The roles of an account

| Role | Definition |
| --- | --- |
| `admin` | The account can change members, roles, the post policy and the chat name. |
| `member` | The account can read messages, leave the chat and send messages if the post policy permits it. |

The post policy is `everyone` or `admins`.
Each account of a chat can read each message from the time of its entry.
A new member cannot read an earlier message, because the keys of the earlier epochs do not reach it.

### 4.3 Two checks of each rule

The gateway checks each change of a chat, because it can stop a change before it reaches the members.
The client library checks the same change again, because the gateway can be under the control of an attacker.
The chat state holds the roles, the post policy and the chat name.
An admin sends the chat state as encrypted content.
Thus the gateway sees the accounts, the roles and the post policy, and it never sees the chat name.

The gateway cannot prove that an account left, and a member that was not connected does not learn it from the gateway.
Thus the account that leaves tells it with encrypted content, which reaches each member before the commit that removes the leaf.
A welcome message carries the chat state, so that a new member can check the next commit.
One device that cannot process a commit does not stop the chat: an admin adds that device again.
If no admin can process the commit, a member adds the device again, and no account joins or goes by that commit.
The gateway records one report of a leaf in 5 minutes, and it names a later report when that time has passed.
The gateway cannot read a commit.
Thus a member with bad intentions can still stop a chat before the leaf of an account that left is removed.
The other members then create a new chat.
The application names the account that did it, so that the members can leave that account out.
The gateway alone enforces the post policy, because a client cannot know the order of a policy change and a message.

### 4.4 The introduction of a member

The members of a chat do not all trade invite links with each other.
The commit of an admin introduces a new member, and the signature of the admin covers the device certificate.
The client library then pins the identity key in the state `introduced`.
A person can compare the safety number to verify an introduced contact.

### 4.5 The ratchet tree

A new member needs the ratchet tree of the chat.
The tree of a chat with 100 accounts can be larger than one frame.
Thus the committer stores the tree at the gateway, and the new member reads it over HTTP.
The gateway keeps the tree of each epoch that a new member still needs, because later commits change the tree.
The welcome message carries the hash of the tree, thus the gateway cannot replace the tree.

## 5. Requirements

### The creation of a chat

- **CHT-1** The gateway must accept the kind `chat` in a `create_group` frame.
- **CHT-2** The gateway must record the creator of a chat as its only account and its only admin.
- **CHT-3** The gateway must let the same accounts share more than one chat.

### Members

- **CHT-4** The gateway must reject a commit that adds an account if the committer is not an admin of the chat.
- **CHT-5** The gateway must reject a commit that adds an account without a grant for the account of the committer.
- **CHT-6** The gateway must reject a commit that gives a chat more than 100 accounts.
- **CHT-7** The gateway must reject a commit of a member that removes another account that did not leave.
- **CHT-8** When an account sends a `chat_leave` frame, the gateway must send it no later event of the chat.
- **CHT-9** After an account leaves, the gateway must name its leaves in the removals of a `group_sync` frame.
- **CHT-10** The gateway must accept a commit of each member that removes the leaf of an account that left.
- **CHT-30** The gateway must give the message of a `chat_leave` frame to each account that stays, under each post policy.
- **CHT-34** After a `commit_invalid` frame for a chat, the gateway must keep the chat and name the sender as a removal.
- **CHT-36** If the leaf of each admin is a removal, the gateway must let a member replace it for its account.
- **CHT-37** The gateway must refuse a commit of a member that removes no account that left and replaces no leaf.

### Roles and post policy

- **CHT-11** The gateway must accept a `chat_roles` frame only from an admin of the chat.
- **CHT-12** The gateway must reject a change that leaves a chat of two or more accounts without an admin.
- **CHT-13** If the post policy is `admins`, the gateway must reject a message of an account that is not an admin.

### Messages

- **CHT-14** The gateway must accept a `publish` frame for a chat only from a member of that chat.
- **CHT-15** The gateway must reject a `publish` frame with the channel `chat` that names a group of another kind.

### The ratchet tree

- **CHT-16** The gateway must accept a ratchet tree of at most 262144 bytes with `PUT` at `/v1/groups/{group}/tree`.
- **CHT-17** The gateway must accept a ratchet tree of an epoch only from the account whose commit made that epoch.
- **CHT-18** The gateway must give the ratchet tree only to an account of the chat.
- **CHT-28** The gateway must keep the ratchet tree of an epoch until each welcome of that epoch has its receipt.
- **CHT-19** The client library must refuse a ratchet tree whose hash is not the tree hash of the welcome message.

### Checks of the client library

- **CHT-20** The client library must reject a commit that adds or removes another account if the committer is not an admin.
- **CHT-21** The client library must accept a chat state only from an admin of the chat.
- **CHT-22** The client library must send the chat name only in encrypted content.
- **CHT-23** After an admin adds an account, the client library must send the chat state in the new epoch.
- **CHT-24** The client library must report a chat to which another account adds the person as a message request.
- **CHT-25** If the person declines the message request of a chat, the client library must send a `chat_leave` frame.
- **CHT-26** The client library must pin an unknown member as `introduced` only if a pinned admin added that member.
- **CHT-27** Before the client library sends a message, it must commit each pending removal that its role permits.
- **CHT-29** When the person leaves a chat, the client library must put encrypted content that says so into the `chat_leave` frame.
- **CHT-31** The client library must take an account as left only from encrypted content of that account.
- **CHT-32** The client library must put the chat state into the encrypted part of each welcome message of a chat.
- **CHT-33** When an account of a chat replaces its device, the client library of an admin must replace its leaf.
- **CHT-35** If a device cannot process a commit of a chat, its client library must join again with a new welcome.
- **CHT-38** The client library must tell the application of its removal, and a later welcome must be a new request.
- **CHT-39** The client library must give an account that left a chat no right of an admin.
- **CHT-40** If the client library refuses a commit, it must name the committer to the application.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| CHT-1 | Send a `create_group` frame with the kind `chat`. Make sure that the `group_created` frame carries epoch 0. |
| CHT-2 | Create a chat as `a1`. Make sure that its accounts and its admins hold only `a1`. |
| CHT-3 | Create two chats as `a1`. Make sure that the gateway accepts both and that the two identifiers differ. |
| CHT-4 | Send a commit that adds `a3` from the member `a2`. Make sure that the `commit_result` frame has the code `forbidden`. |
| CHT-5 | Add `a3`, which has no grant for `a1`. Make sure that the `commit_result` frame has the code `forbidden`. |
| CHT-6 | Add account 100 and then account 101. Make sure that the first commit is accepted and the second has the code `forbidden`. |
| CHT-7 | Remove `a3` from the member `a2`. Make sure that the `commit_result` frame has the code `forbidden`. Remove `a3` from the admin `a1`. Make sure that the commit is accepted. |
| CHT-8 | Leave the chat as `a3` and send a message as `a1`. Make sure that `a3` receives no event. |
| CHT-9 | Leave the chat as `a3`. Make sure that `a1` and `a2` receive a `group_sync` frame that names the leaf of `a3`. |
| CHT-10 | Leave the chat as `a3` and remove its leaf from the member `a2`. Make sure that the commit is accepted. |
| CHT-11 | Send a `chat_roles` frame from the member `a2`. Make sure that the `error` frame has the code `forbidden`. Send it from the admin `a1`. Make sure that the role changes. |
| CHT-12 | Leave the chat as its only admin. Make sure that the `error` frame has the code `conflict`. Make `a2` an admin and leave again. Make sure that the gateway accepts it. |
| CHT-13 | Set the post policy `admins` and send a message as `a2`. Make sure that the `error` frame has the code `forbidden`. |
| CHT-14 | Send a message as `a1` in a chat of three accounts. Make sure that `a2` and `a3` receive it. Send a message as `a4`. Make sure that the `error` frame has the code `forbidden`. |
| CHT-15 | Name a conversation in a `publish` frame with the channel `chat`. Make sure that the `error` frame has the code `bad_request`. |
| CHT-16 | Store a tree of 262144 bytes. Make sure that the answer has status 204. Store a tree of 262145 bytes. Make sure that the answer has status 413. |
| CHT-17 | Store a tree as another member. Make sure that the answer has status 403. Let another member commit and then store the tree of the earlier epoch as its committer. Make sure that the answer has status 204. |
| CHT-18 | Read the tree as `a2` and as `a4`. Make sure that the first answer has status 200 and the second has status 404. |
| CHT-28 | Add `a3`, which has no session, and make two more commits. Open a session for `a3`. Make sure that `a3` reads the tree of its epoch and joins. Make sure that the tree is removed after the receipt. |
| CHT-19 | Change one byte of the stored tree. Make sure that the new member does not join and reports a failure. |
| CHT-20 | Let a changed gateway accept a commit of the member `a2` that adds `a4`. Make sure that the client of `a1` sends a `commit_invalid` frame. |
| CHT-21 | Send a chat state as the member `a2`. Make sure that the clients of `a1` and `a3` keep the earlier state. |
| CHT-22 | Create a chat with the name `chat-name-marker`. Make sure that no frame, no request and no record of the gateway holds that text. |
| CHT-23 | Add `a3` to a chat with a name. Make sure that the application of `a3` receives the name and the roles. |
| CHT-24 | Add `a2` to a chat. Make sure that the application of `a2` receives a message request that names the chat and the admin. |
| CHT-25 | Decline the message request of a chat. Make sure that the gateway receives a `chat_leave` frame and the storage holds no message of the chat. |
| CHT-26 | Add `a3` as the admin `a1`, whom `a2` knows. Make sure that `a2` holds `a3` in the state `introduced`. Let an unknown account add `a4`. Make sure that `a2` refuses the commit. |
| CHT-27 | Leave the chat as `a3` and send a message as `a2`. Make sure that the commit that removes `a3` comes before the message. |
| CHT-29, CHT-30, CHT-31 | Set the post policy to `admins` and close the session of `a4`. Leave as `a3`, send a message as the admin and open the session of `a4`. Make sure that `a4` receives the message. |
| CHT-32 | Add `a5` as `a1` and remove `a3` as the second admin before `a1` sends the next frame. Make sure that `a5` knows the chat name and applies the commit. |
| CHT-33 | Replace the device of `a3`. Make sure that an admin adds the new device without a call of the application, and that `a2` can send messages at each time. |
| CHT-34, CHT-35 | Send a `commit_invalid` frame as `a2`. Make sure that `a1` and `a3` exchange messages, and that `a2` receives messages again after the commit of an admin. |
| CHT-36 | Send a `commit_invalid` frame as the only admin. Make sure that the client library of a member replaces the leaf, and that the admin receives messages again. |
| CHT-37 | Send a commit without a proposal as a member that is not an admin. Make sure that the answer is `forbidden` and that the epoch has no change. |
| CHT-38 | Remove `a3` as `a1` and add `a3` again. Make sure that `a3` is told of the removal, gets a new message request and receives messages after it accepts. |
| CHT-39 | Leave as the second admin. Make sure that the client library of `a1` refuses a commit and a chat state of that account. |
| CHT-40 | Send a commit with a false list of proposals. Make sure that the event of the application names the account of the committer. |
