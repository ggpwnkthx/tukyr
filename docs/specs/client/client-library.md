# Client library

Domain: client
Identifier: LIB

## 1. Purpose

This specification gives the behavior of the client library, which an application uses to exchange encrypted messages.
It covers the storage, the connection, the messages, the message requests, the blocking and the timers.

## 2. Scope

This specification includes:

- the storage and the connection of the client library
- the content of a message and its delivery to the application
- the conversations between two accounts
- the message requests, the blocking and the disappearing messages

This specification does not include:

- the identity key, the invites and the contacts. Identity and invites has them: IDN-1 to IDN-38.
- the chats of more than two accounts. Group chats has them: CHT-1 to CHT-28.
- the user interface of an application. No specification includes it.
- attachments, read receipts, typing signs and calls. No specification includes them.
- the protection of the sender and the group from the view of the gateway. No specification includes it.

## 3. Terms

| Term | Definition |
| --- | --- |
| account | An account is the identity that owns devices and receives messages. |
| application | An application is the program with a user interface that uses the client library. |
| client library | The client library is the shared code that an application uses to exchange encrypted messages. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| contact | A contact is another account whose identity key the client library keeps. |
| content | Content is the structured text that the client library encrypts into one application message. |
| device certificate | A device certificate is a statement, signed with an identity key, that names a device and its signature key. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| group | A group is the set of members that share one set of encryption keys. |
| identity key | An identity key is the Ed25519 key pair that stands for one account on its client device. |
| invite | An invite is the record at the gateway that one other account can redeem one time. |
| invite link | An invite link is the link that carries an invite, an identity key and an invite secret. |
| message request | A message request is a contact or a chat that waits for the decision of the person. |
| storage key | A storage key is the key with which the client library encrypts its stored values. |
| timer | A timer is the number of seconds after which the client library deletes a message. |

## 4. Concepts

### 4.1 The role of the client library

The client library does the encryption, and the application shows the messages.
The library runs in a browser and in the runtime of the gateway.
The application gives the library a storage, a storage key and the tokens of the person.
It can also give a push destination, which is a platform and its device token.
Without a push destination the library receives messages only during an open session.
One client library serves one client device of one account.

### 4.2 What the gateway can see

The gateway cannot read the content of a message.
It can see the accounts of a conversation, the time of a message and its padded size.
Thus the library does not send a display text, because a display text is clear text.

### 4.3 The states of a sent message

Table 1 gives the states of a sent message.

Table 1: The states of a sent message

| State | Definition |
| --- | --- |
| `sending` | The library keeps the message and has no answer. |
| `sent` | The gateway accepted the message. |
| `failed` | The gateway refused the message, or its time to live ended. |

### 4.4 Message requests

A redemption of an invite is a message request until the creator decides.
A chat to which another account adds the person is a message request too.
The person accepts or declines a message request.
A block is invisible to the blocked account.
The messages of a blocked account reach the device, and the library discards them there.
Only a new timer of a blocked account takes effect, because the next messages would otherwise show the block.

### 4.5 Disappearing messages

A timer belongs to a conversation or to a chat, and each message carries its value.
The timer of the sender starts when the gateway accepts the message.
The timer of a receiver starts when the application shows the message.
A timer is an agreement between the clients.
It cannot stop a person who keeps a copy of a message.

## 5. Requirements

### Storage

- **LIB-1** The client library must use only interfaces that a browser and the Bun runtime both have.
- **LIB-2** The client library must encrypt each stored value with AES-256-GCM and the storage key of the application.
- **LIB-3** The client library must save the new state of a group before it sends the receipt of the event.
- **LIB-4** The client library must not keep an encryption key that it used for a message.

### Connection

- **LIB-5** The client library must exchange a token pair of the application for a connection token at the path `/v1/token`.
- **LIB-6** If the gateway does not hold the device, the client library must register it with a registration token.
- **LIB-35** The client library must register the device with the push destination of the application, or with the platform `none` without one.
- **LIB-7** The client library must send a new `authenticate` frame at least 60 seconds before its connection token expires.
- **LIB-8** After a closed session, the client library must connect again after 1 second and double the delay up to 60 seconds.
- **LIB-9** The client library must publish new key packages when the gateway holds fewer than 3 available key packages of its device.
- **LIB-39** If a frame gets no answer in 30 seconds, the client library must end the session and connect again.
- **LIB-38** If the gateway registered the device before, the client library must start without a connection to the gateway.
- **LIB-41** After the application closes the client library, the library must run no timer and give no event.

### Messages

- **LIB-10** The client library must refuse a text of more than 16384 bytes of UTF-8 before it encrypts the text.
- **LIB-11** The client library must pad the content of each message to a multiple of 256 bytes.
- **LIB-12** The client library must send no display text in a `publish` frame.
- **LIB-13** The client library must send each message on the topic `chat`.
- **LIB-14** The client library must use the same idempotency key for each attempt to send one message.
- **LIB-15** The client library must give each received message to the application one time.
- **LIB-16** If a message does not decrypt, the client library must report the failure and process the next event.
- **LIB-17** If the sequence numbers of a group have a gap, the client library must report the number of missing messages.
- **LIB-18** If the gateway refuses a commit with the code `conflict`, the client library must try again at most 5 times.

### Conversations and message requests

- **LIB-19** The client library must create a conversation only with a contact whose invite is in the state `accepted`.
- **LIB-20** The client library must report a valid redemption to the application as a message request.
- **LIB-21** The client library must send no content to the redeemer before the person accepts the message request.
- **LIB-22** The client library must add a pending member of a group only after the check of its device certificate.
- **LIB-23** If a conversation is broken, the client library must create a new conversation with the same contact.
- **LIB-40** The client library must remove a device from a conversation only in a commit that adds its replacement.

### Blocking

- **LIB-24** When the person blocks an account, the client library must store the block at the gateway.
- **LIB-25** The client library must discard each message of a blocked account in a chat.
- **LIB-26** The client library must neither report nor decide the redemption of an invite by a blocked account.
- **LIB-27** The client library must not send a notice of the block to the blocked account.
- **LIB-36** When the person unblocks an account, the client library must remove the block at the gateway.
- **LIB-42** The client library must answer each event of a blocked account with the same frames as without the block.
- **LIB-37** The client library must give the application no message of a blocked account in a conversation.

### Disappearing messages

- **LIB-28** The client library must accept a timer of 5 to 2419200 seconds or the value `off`.
- **LIB-29** The client library must put the timer of the conversation into the content of each message.
- **LIB-30** The client library of the sender must start the timer when the gateway accepts the message.
- **LIB-31** The client library of a receiver must start the timer when the application reports that it shows the message.
- **LIB-32** The client library must delete each message whose timer ended before the start of the library.
- **LIB-33** When a member changes the timer, the client library must report the change and its account to the application.
- **LIB-34** The client library must tell the application when it deletes a message.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| LIB-1 | Build the library for the browser target. Make sure that the build has no import of a runtime module. |
| LIB-2 | Write a value and read the raw storage. Make sure that the raw bytes do not hold the value and that another storage key cannot read it. |
| LIB-3 | Let the storage refuse a write during an event. Make sure that the library sends no receipt. Start the library again. Make sure that the event is processed one time. |
| LIB-4 | Receive a message and read each stored group state. Make sure that the state cannot decrypt the same message again. |
| LIB-5 | Give the library a token pair and its bound key. Make sure that the library gets a connection token and opens a session. |
| LIB-6 | Start a new device. Make sure that the gateway holds the device and that the session then opens. |
| LIB-35 | Start a client with a web push subscription and a client without one. Make sure that the gateway holds the platforms `webpush` and `none`. |
| LIB-7 | Advance the clock to 61 seconds before the expiry. Make sure that the library sends an `authenticate` frame and that the session stays open. |
| LIB-8 | Close the session eight times. Make sure that the delays are 1, 2, 4, 8, 16, 32, 60 and 60 seconds. |
| LIB-9 | Take three of five key packages. Make sure that the directory again holds five key packages. |
| LIB-39 | Keep the answer of a frame and send heartbeats. Make sure that the session ends after 30 seconds and a new session opens. |
| LIB-38 | Start a registered device without a network, send a text and connect the network. Make sure that the text arrives one time. |
| LIB-41 | Close the client library during a wait. Make sure that no timer runs and the application receives no event. |
| LIB-10 | Send a text of 16384 bytes and a text of 16385 bytes. Make sure that the first is sent and the second is refused. |
| LIB-11 | Send texts of 1 byte and of 100 bytes. Make sure that the two application messages have the same size. |
| LIB-12 | Send a message and read its `publish` frame. Make sure that the frame holds no display text. |
| LIB-13 | Send a message and read its `publish` frame. Make sure that its topic is `chat`. |
| LIB-14 | Drop the answer of the first attempt. Make sure that the second attempt has the same key and the receiver gets one message. |
| LIB-15 | Deliver one event two times. Make sure that the application receives one message and the gateway receives two receipts. |
| LIB-16 | Deliver a changed message and then a valid message. Make sure that the application receives one failure and one message. |
| LIB-17 | Deliver the sequence numbers 1 and 4. Make sure that the library reports 2 missing messages. |
| LIB-18 | Let two clients commit at the same epoch. Make sure that each change is in the group. Refuse six commits. Make sure that the library reports a failure after 5 more attempts. |
| LIB-19 | Create a conversation with an account in the state `waiting`. Make sure that the library sends no `create_group` frame. |
| LIB-20 | Redeem an invite of `a1` as `a2`. Make sure that the application of `a1` receives one message request that names `a2`. |
| LIB-21 | Redeem an invite and send no decision. Make sure that the library of the creator sends no `publish` frame. |
| LIB-22 | Register a second device for account `a2` without a certificate of the pinned key. Make sure that the client of `a1` sends no commit for that device. |
| LIB-23 | Mark a conversation as broken and send a message. Make sure that the message arrives in a new group. |
| LIB-40 | Report the removal of a device of `a2` without a new device. Make sure that the conversation of `a1` keeps the device. |
| LIB-24 | Block account `a2`. Make sure that the gateway holds the block and that a message of `a2` gets the answer of a message without a block. |
| LIB-25 | Block account `a2` in a chat of three accounts and let `a2` send a message. Make sure that the application of `a1` receives nothing and the third account receives the message. |
| LIB-26 | Block `a2` and let `a2` redeem a new invite. Make sure that the state of the invite stays `waiting` and the application receives no message request. |
| LIB-27 | Block `a2` and record each frame. Make sure that no frame goes to a group of `a2`. |
| LIB-36 | Block and unblock `a2`. Make sure that a new message of `a2` arrives in the same conversation. |
| LIB-42 | Record the frames of `a1` for a message and a commit of `a2`, block `a2` and record them again. Make sure that the types of the frames are the same. |
| LIB-37 | Accept a message of `a2` at the gateway and block `a2` before its delivery. Make sure that the application receives nothing. |
| LIB-28 | Set the timers 4, 5, 2419200 and 2419201 seconds. Make sure that the first and the last are refused. |
| LIB-29 | Set a timer of 60 seconds and send a message. Make sure that the content holds the timer 60. |
| LIB-30 | Send a message with a timer of 60 seconds. Advance the clock by 60 seconds after the acceptance. Make sure that the storage of the sender does not hold the message. |
| LIB-31 | Receive a message with a timer of 60 seconds and wait 120 seconds. Make sure that the message exists. Show it and advance the clock by 60 seconds. Make sure that it is deleted. |
| LIB-32 | Stop the library, advance the clock past the timer and start the library. Make sure that the storage does not hold the message. |
| LIB-33 | Change the timer as `a1`. Make sure that the application of `a2` receives the new timer and the account `a1`. |
| LIB-34 | Let the timer of a message end. Make sure that the application receives the identifier of the message one time. |
