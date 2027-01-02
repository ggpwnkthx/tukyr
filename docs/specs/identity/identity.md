# Identity and invites

Domain: identity
Identifier: IDN

## 1. Purpose

This specification tells how two persons know that they exchange messages with each other and not with the gateway.
It gives the identity key, the device certificate, the invite link, the contact and the safety number.

## 2. Scope

This specification includes:

- the identity key of an account and the certificate of its device
- the invites, their redemption and the decision about them
- the pinned key of a contact, a changed key and the safety number
- the transport of a key package of the Messaging Layer Security protocol

This specification does not include:

- the session, the messages and the storage of the client library. Client library has them: LIB-1 to LIB-34.
- the chats of more than two accounts. Group chats has them: CHT-1 to CHT-28.
- the sign-in of a person and the connection token. The specifications Gateway and Session have them.
- a second client device for one account. No specification includes it.
- the recovery of an identity key after the loss of a device. No specification includes it.

## 3. Terms

| Term | Definition |
| --- | --- |
| acceptance | An acceptance is the encrypted text with which the person who redeems an invite proves an identity key. |
| account | An account is the identity that owns devices and receives messages. |
| application | An application is the program with a user interface that uses the client library. |
| client library | The client library is the shared code that an application uses to exchange encrypted messages. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| contact | A contact is another account whose identity key the client library keeps. |
| device certificate | A device certificate is a statement, signed with an identity key, that names a device and its signature key. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| identity key | An identity key is the Ed25519 key pair that stands for one account on its client device. |
| invite | An invite is the record at the gateway that one other account can redeem one time. |
| invite link | An invite link is the link that carries an invite, an identity key and an invite secret. |
| invite secret | An invite secret is the 32 random bytes that only an invite link carries. |
| pinned key | A pinned key is the identity key that the client library keeps for a contact. |
| redemption | A redemption is the request with which an account uses an invite. |
| safety number | A safety number is the 60 digits that two persons compare to verify their identity keys. |
| signature key | A signature key is the Ed25519 key pair that a member uses to sign its key packages, its commits, its messages and its proofs of possession. |

## 4. Concepts

### 4.1 The trust between two persons

The gateway delivers messages, and it can be under the control of an attacker.
A connection token proves an account to the gateway.
It proves nothing to another person, because the gateway can sign a connection token itself.
Thus the client library never uses a connection token to identify another member.
It uses the identity key, which the gateway never holds.

### 4.2 The device certificate

An identity key stands for one account.
The client device makes the identity key and signs a device certificate for its own signature key.
The certificate travels in the credential of each leaf of the device.
A person who knows the identity key can verify the certificate without the gateway and without the token issuer.

### 4.3 The invite link

A person sends an invite link through a channel that the person trusts.
The part of a link after the character `#` stays in the client, thus the gateway never receives it.
The link carries the identity key of its creator and an invite secret.
The person who opens the link knows the identity key of the creator.
That person answers with an acceptance that only a holder of the invite secret can make.
Thus one link gives each of the two persons the identity key of the other.
Two persons can also trade two links, and the result is the same.
The client library derives a redemption key of 32 bytes from the invite secret and writes it as base64url text without padding.
The gateway stores only the SHA-256 hash of the UTF-8 bytes of that text, also as base64url text without padding.
A stolen link lets the thief redeem it first, thus the creator decides about each redemption.
A person who changes the link on its way can put another identity key into it.
The creator cannot open the acceptance of a changed link, because the acceptance depends on the identity key.
Thus the redeemer pins the key of the link only after the creator accepted the redemption.
A gateway that lies about the decision can hide such a change, and only the safety number shows it.

### 4.4 The states of an invite

The creator needs time to decide, so a redemption keeps the invite for at least 7 more days.
A declined redemption changes no grant that another waiting invite of the same two accounts in the same direction still needs.
An accepted redemption confirms the grants of both accounts, so a later decline of another invite does not remove them.
If the redeemer removed the grant before the decline, the decline does not bring it back.
The removal or the expiry of a waiting invite changes no grant, because the redeemer permitted the messages of the creator.

Table 1 gives the states of an invite.

Table 1: The states of an invite

| State | Definition |
| --- | --- |
| `open` | The invite waits for a redemption. |
| `waiting` | An account redeemed the invite, and the creator has not decided. |
| `accepted` | The creator accepted the redemption. |
| `declined` | The creator declined the redemption. |

An expired or removed invite has no record.

### 4.5 The states of a contact

Table 2 gives the states of a contact.

Table 2: The states of a contact

| State | Definition |
| --- | --- |
| `invited` | An invite link gave the identity key. |
| `introduced` | A member of a chat gave the identity key. |
| `verified` | The two persons compared their safety number. |
| `changed` | The account presents an identity key that is not the pinned key. |

After the first contact, the pinned key identifies the person.
A key that an account only presents never becomes a pinned key by itself, also for an account that is no contact.
The application confirms a safety number for one identity key, because the presented key can change during the comparison.
A person who loses the device gets a new identity key and must trade a new invite link.

### 4.6 The safety number

A safety number is the same 60 digits for both persons.
It has 30 digits for each account, in ascending order.
The digits of an account come from 5200 rounds of SHA-512.
The first round takes the text `0001`, the 32 bytes of the identity key and the text of the account.
Each later round takes the last hash and the 32 bytes of the identity key.
The first 30 bytes of the last hash are six big-endian numbers of 5 bytes.
Each number modulo 100000 gives 5 digits, with zeros in front.

## 5. Requirements

### Identity key and device certificate

- **IDN-1** The client library must create one Ed25519 identity key for an account when its storage holds none.
- **IDN-2** The client library must sign a device certificate for the signature key of its device with the identity key.
- **IDN-3** The device certificate must name the account, the device identifier, the identity key and the signature key.
- **IDN-4** The client library must put the device certificate into the credential of each leaf that it creates.
- **IDN-5** The client library must refuse a leaf whose device certificate is absent or has an invalid signature.
- **IDN-6** The client library must refuse a leaf whose signature key is not the signature key of its device certificate.
- **IDN-7** The client library must refuse a leaf whose identity key is not the pinned key of its account.
- **IDN-8** The client library must not use a connection token to identify another member.

### Key packages

- **IDN-9** The gateway must accept a key package with an `mls` member of at most 8192 characters of base64url text.
- **IDN-10** The gateway must give the `mls` member without a change to the member that takes the key package.
- **IDN-11** The gateway must accept a key package without an `mls` member.
- **IDN-12** The client library must refuse a taken key package without an `mls` member.

### Invites

- **IDN-13** The gateway must create an invite for the account of the connection token with `POST` at `/v1/invites`.
- **IDN-14** If a request names no expiry, the gateway must set the expiry of the invite to 7 days.
- **IDN-15** The gateway must answer an invite whose expiry is more than 30 days away with status 400.
- **IDN-16** The gateway must answer an invite request with status 429 if the account has 20 invites in the state `open`.
- **IDN-17** The gateway must give an account its own invites at the path `/v1/invites` with the method `GET`.
- **IDN-18** The gateway must remove an invite of the account at the path `/v1/invites/{invite}` with the method `DELETE`.

### Invite links

- **IDN-19** The client library must put the invite secret and the identity key only into the part of the link after `#`.
- **IDN-20** The client library must not send the invite secret to the gateway.
- **IDN-21** The client library must refuse a link with another scheme than `https`, an unknown version or an absent member.

### Redemptions

- **IDN-22** The gateway must answer a redemption with status 403 if the hash of its redemption key is not the stored hash.
- **IDN-23** The gateway must accept one redemption of an invite and answer each later redemption with status 409.
- **IDN-24** The gateway must answer the redemption of an unknown, expired or removed invite with status 404.
- **IDN-25** The gateway must answer the redemption of an invite by its own account with status 400.
- **IDN-26** The gateway must answer more than 10 redemption requests of one account in 60 seconds with status 429.
- **IDN-27** The client library must refuse an acceptance that does not decrypt with the invite secret.
- **IDN-28** The client library must refuse an acceptance whose account is not the account of the redemption.
- **IDN-29** When the gateway accepts a redemption, it must set the grant of the redeemer for the creator to `granted`.
- **IDN-30** When the creator accepts a redemption, the gateway must set the grant of the creator for the redeemer to `granted`.
- **IDN-31** When the creator declines a redemption, the gateway must put the grant of the redeemer back to its earlier state.
- **IDN-39** After a redemption, the gateway must keep the invite for at least 7 days.
- **IDN-32** The gateway must not write an invite identifier, a redemption key or an acceptance to a log.

### Contacts

- **IDN-33** The client library must pin the identity key of an invite link and the identity key of a valid acceptance.
- **IDN-34** If a contact presents another identity key, the client library must set the state of the contact to `changed`.
- **IDN-35** The client library must send no message to a contact in the state `changed`.
- **IDN-36** The client library must replace a pinned key only after a new invite link or a confirmed safety number.
- **IDN-37** The client library must compute one safety number of 60 digits for the two accounts of a conversation.
- **IDN-38** The client library must set a contact to `verified` only when the application confirms the safety number.
- **IDN-40** The client library must pin the key of an invite link only after the creator accepted the redemption.
- **IDN-42** The gateway must give the redeemer of an invite the creator and the state of the redemption.
- **IDN-43** The client library must replace a pinned key with the key of a link only after a confirmation.
- **IDN-44** The client library must refuse an identity key or a signature key of small order.
- **IDN-41** The client library must refuse a taken key package whose device certificate names another account than requested.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| IDN-1 | Open the client library with an empty storage, close it and open it again. Make sure that the identity key is the same after the second start. |
| IDN-2 | Read the device certificate of a new client. Make sure that its signature is valid for the identity key and that a certificate with one changed byte is not valid. |
| IDN-3 | Read the device certificate of device `d1` of account `a1`. Make sure that it names `a1`, `d1`, the identity key and the signature key. |
| IDN-4 | Create a key package and read the credential of its leaf. Make sure that the credential is the device certificate. |
| IDN-5 | Present a leaf without a certificate and a leaf with a changed certificate. Make sure that the client library refuses each leaf. |
| IDN-6 | Present a leaf that carries the certificate of another device. Make sure that the client library refuses the leaf. |
| IDN-7 | Pin the identity key of account `a2`. Present a leaf of `a2` with a certificate of another identity key. Make sure that the client library refuses the leaf. |
| IDN-8 | Present a leaf whose credential is a valid connection token that the gateway signed for account `a2`. Make sure that the client library refuses the leaf. |
| IDN-9 | Publish a key package with an `mls` member of 8192 characters. Make sure that the answer has status 201. Publish one with 8193 characters. Make sure that the answer has status 400. |
| IDN-10 | Take a key package from the session of another device. Make sure that the `mls` member equals the published text. |
| IDN-11 | Publish a key package without an `mls` member. Make sure that the answer has status 201. |
| IDN-12 | Give the client library a key package without an `mls` member. Make sure that it adds no member. |
| IDN-13 | Send a `POST` request to `/v1/invites` with a valid token. Make sure that the answer has status 201 and the state `open`. Send it without a token. Make sure that the answer has status 401. |
| IDN-14 | Create an invite without an expiry. Make sure that its expiry is 604800 seconds after its creation. |
| IDN-15 | Create an invite with an expiry of 2592001 seconds. Make sure that the answer has status 400. |
| IDN-16 | Create 21 invites. Make sure that the last answer has status 429. |
| IDN-17 | Create invites for accounts `a1` and `a2`. Read the path as `a1`. Make sure that the answer holds only the invites of `a1`. |
| IDN-18 | Remove an invite and redeem it. Make sure that the first answer has status 204 and the second answer has status 404. |
| IDN-19 | Create an invite link. Make sure that the part before `#` holds neither the invite secret nor the identity key. |
| IDN-20 | Create and redeem an invite and record each request. Make sure that no request holds the invite secret. |
| IDN-21 | Open a link with the scheme `http`, a link of version 2 and a link without an identity key. Make sure that each link is refused and that no request goes to the gateway. |
| IDN-22 | Redeem an invite with another redemption key. Make sure that the answer has status 403 and the state stays `open`. |
| IDN-23 | Redeem one invite from two accounts at the same moment. Make sure that one answer has status 200 and the other has status 409. |
| IDN-24 | Redeem an unknown invite and an expired invite. Make sure that the two answers have status 404 and the same text. |
| IDN-25 | Redeem an invite of `a1` as `a1`. Make sure that the answer has status 400. |
| IDN-26 | Send 11 redemption requests in 60 seconds. Make sure that the last answer has status 429. |
| IDN-27 | Replace the acceptance of a redemption with another text. Make sure that the client library shows no message request. |
| IDN-28 | Present an acceptance of account `a2` in a redemption of account `a3`. Make sure that the client library refuses it. |
| IDN-29 | Redeem an invite of `a1` as `a2`. Make sure that `a2` has a grant for `a1` and that `a1` has no grant for `a2`. |
| IDN-30 | Accept the redemption of `a2`. Make sure that `a1` has a grant for `a2` and the state is `accepted`. |
| IDN-31 | Decline the redemption of `a2`. Make sure that `a2` has no grant for `a1` and the state is `declined`. Redeem two invites of `a1` as `a2`, accept one and decline the other. Make sure that `a2` keeps its grant for `a1`. Give `a2` a grant for `a1`, redeem an invite, remove the grant and decline. Make sure that `a2` has no grant for `a1`. |
| IDN-39 | Redeem an invite 60 seconds before its expiry. Make sure that `a1` can accept it 6 days later. |
| IDN-32 | Create, redeem and accept an invite. Make sure that no log line holds one of the three values. |
| IDN-33 | Trade one invite link between two clients. Make sure that each client holds the identity key of the other in the state `invited`. |
| IDN-34 | Start a new client for account `a2` with an empty storage. Present its leaf to `a1`. Make sure that the contact `a2` has the state `changed`. |
| IDN-35 | Send a message to a contact in the state `changed`. Make sure that the client library sends no `publish` frame. |
| IDN-36 | Present a new identity key five times. Make sure that the pinned key stays the same. Trade a new invite link. Make sure that the pinned key is the new key. |
| IDN-37 | Compute the safety number on both clients. Make sure that the two results have 60 digits and are equal. Change one identity key. Make sure that the result differs. |
| IDN-38 | Trade an invite link. Make sure that the state is `invited`. Confirm the safety number. Make sure that the state is `verified`. |
| IDN-40 | Redeem a link of `a3` that names the account `a2`. Make sure that the pinned key of `a2` stays the same. Replace the identity key in a link of `a1` and redeem it. Make sure that `a1` cannot open the acceptance and that the library pins no key. |
| IDN-42 | Redeem an invite of `a1` as `a2`. Read the redemption as `a2` before and after the decision. Make sure that the answers name `a1` and the states `waiting` and `accepted`. Read it as `a3`. Make sure that the answer has status 404. |
| IDN-43 | Open a link of the contact `a2` with another identity key. Make sure that the pinned key stays the same before the confirmation and changes after it. |
| IDN-44 | Read a certificate whose identity key is the neutral point of the curve. Make sure that the library refuses it. |
| IDN-41 | Ask for a key package of `a2` and answer with a key package of the contact `a3`. Make sure that the library adds no member. |
