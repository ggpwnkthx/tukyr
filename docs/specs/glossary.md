# Glossary

This file gives the technical names that the specifications use.
Each name has one definition.

Section 3 of each specification has the names that the specification uses, with the same definitions.
If a specification needs a new technical name, add the name here first.
Then copy the name and its definition into section 3 of the specification, without a change.

## Terms

The third column gives the title of each specification that has the term in its section 3.

| Term | Definition | Specifications |
| --- | --- | --- |
| acceptance | An acceptance is the encrypted text with which the person who redeems an invite proves an identity key. | Identity and invites |
| access token | An access token is the token that a token issuer gives to a client for access to a resource server. A connection token is one kind of access token. | Gateway, Web app |
| account | An account is the identity that owns devices and receives messages. | Gateway, Session, Groups, Messaging, Push notifications, Web app, Identity and invites, Group chats, Client library |
| adapter | An adapter is the gateway component that sends push notifications to one platform. | Push notifications |
| admin | An admin is an account of a chat that can change its members, its roles and its post policy. | Group chats |
| application | An application is the program with a user interface that uses the client library. | Identity and invites, Group chats, Client library |
| application message | An application message is the encrypted message that a member sends in a group. | Groups, Messaging, Push notifications |
| audit event | An audit event is a record of a security relevant action that holds no secret. | Gateway |
| binding proof | A binding proof is the proof of possession that the holder of a token pair signs with the bound key at the token exchange. | Gateway |
| bound key | A bound key is the key that a token issuer binds to a token pair and names in the `cnf` claim of the ID token. | Gateway, Web app |
| channel | A channel is the kind of group that carries a message: `device`, `service`, `conversation` or `chat`. | Groups, Messaging |
| chat | A chat is a group of the client devices of 1 to 100 accounts. | Group chats |
| client | A client is the application on a client device. | Session, Push notifications |
| client device | A client device is a device that holds a signature key and can be a member of a group. | Session, Groups, Push notifications |
| client library | The client library is the shared code that an application uses to exchange encrypted messages. | Identity and invites, Group chats, Client library |
| close code | A close code is the number that tells why a session ended. | Session |
| commit | A commit is the message that changes the members or the keys of a group. | Groups, Messaging |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. | Gateway, Session, Groups, Messaging, Push notifications, Web app, Identity and invites, Client library |
| contact | A contact is another account whose identity key the client library keeps. | Identity and invites, Group chats, Client library |
| content | Content is the structured text that the client library encrypts into one application message. | Group chats, Client library |
| conversation group | A conversation group is the group of the client devices of two accounts. | Groups |
| device | A device is a client installation that is registered to an account. | Gateway, Session, Groups, Messaging, Push notifications, Web app |
| device certificate | A device certificate is a statement, signed with an identity key, that names a device and its signature key. | Identity and invites, Group chats, Client library |
| device group | A device group is the group of the client devices of one account. | Groups |
| device token | A device token is the identifier that a push provider assigns to one device. | Gateway, Push notifications |
| display text | A display text is the short clear text that a sender can give for a message so that a push notification shows it. | Messaging, Push notifications |
| epoch | An epoch is the version of the keys of a group between two commits. | Groups, Messaging |
| event number | An event number is the number that orders the group events of one group. | Groups, Messaging |
| frame | A frame is one unit of data that a session carries in one direction. | Session, Messaging |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. | Gateway, Session, Groups, Messaging, Push notifications, Web app, Identity and invites, Group chats, Client library |
| grant | A grant is the permission that lets a sender send messages to an account. | Messaging |
| group | A group is the set of members that share one set of encryption keys. | Groups, Messaging, Group chats, Client library |
| group event | A group event is a commit, a welcome or an application message that the gateway sends in order. | Groups, Messaging |
| heartbeat | A heartbeat is a frame that one side sends at a fixed interval to prove that the session is alive. | Session |
| ID token | An ID token is the token of a token response that tells who signed in and which key the token issuer bound. | Gateway, Web app |
| idempotency key | An idempotency key is the identifier that a sender assigns to a message so that a repeated message creates one message. | Messaging |
| identity key | An identity key is the Ed25519 key pair that stands for one account on its client device. | Identity and invites, Group chats, Client library |
| invite | An invite is the record at the gateway that one other account can redeem one time. | Identity and invites, Client library |
| invite link | An invite link is the link that carries an invite, an identity key and an invite secret. | Identity and invites, Client library |
| invite secret | An invite secret is the 32 random bytes that only an invite link carries. | Identity and invites |
| key package | A key package is the signed public key material that a member publishes so that a group can add it. | Groups, Push notifications |
| key thumbprint | A key thumbprint is the base64url of the SHA-256 hash of the canonical JSON of the required members of a public key, as RFC 7638 defines it. | Gateway, Web app |
| listed issuer | A listed issuer is a token issuer that the configuration of the gateway names for the token exchange. | Gateway, Web app |
| member | A member is a client device or a service that belongs to a group. | Session, Groups, Messaging, Push notifications |
| message request | A message request is a contact or a chat that waits for the decision of the person. | Group chats, Client library |
| minted token | A minted token is a token that the gateway signs itself at the token exchange with a key that lives only in memory. A minted token is a connection token or a registration token. | Gateway, Session |
| message | A message is the unit of content that a sender sends to a recipient on a topic. | Groups, Messaging, Push notifications |
| message alert | A message alert is the push notification that carries the message identifier, the topic and the sequence number of one message. | Messaging, Push notifications, Web app |
| notification permission | The notification permission is the permission of a web app to show notifications on a device. | Web app |
| offline alert | An offline alert is the generic push notification that tells a device of an account that a message waits for the account. | Messaging, Push notifications, Web app |
| notifier | A notifier is a device that receives push notifications and holds no key. | Session, Push notifications, Web app |
| operator credential | An operator credential is the key pair that an operator uses to sign its requests. | Gateway |
| origin | An origin is the scheme, host and port that a client sends in the `Origin` header of a request. | Gateway, Session, Web app |
| pending event | A pending event is a group event that waits in the queue until its member sends a receipt or the gateway removes it. | Messaging, Push notifications |
| pinned key | A pinned key is the identity key that the client library keeps for a contact. | Identity and invites, Group chats |
| platform | A platform is the push service family of a device, for example APNs, FCM or Web Push. | Push notifications |
| post policy | The post policy is the setting that tells which accounts can send messages in a chat. | Group chats |
| proof of possession | A proof of possession is the DPoP proof that the holder of a connection token sends with a request. | Session |
| provider | A provider is the push service of a platform that delivers push notifications to devices. | Push notifications |
| publish policy | The publish policy is the configured rules that tell which service may publish to which account and topic. | Gateway, Session, Groups, Messaging |
| push notification | A push notification is the notice that a provider shows on a device. | Messaging, Push notifications, Web app |
| push payload | A push payload is the data that the gateway sends to a provider for one push notification. | Push notifications, Web app |
| queue | The queue is the store of pending events, with one list for each member. | Messaging, Push notifications |
| ratchet tree | A ratchet tree is the public key structure of a group. | Group chats |
| rate limit | A rate limit is the maximum number of operations in a time window. | Gateway, Session, Messaging |
| receipt | A receipt is the frame that a member sends after it processes a group event. | Messaging |
| recipient | A recipient is the account or the service that a message is sent to. | Messaging, Push notifications |
| redemption | A redemption is the request with which an account uses an invite. | Identity and invites |
| registration token | A registration token is the token that the token exchange mints for the first registration of a device. Its scope is `device_registration`. | Gateway, Session, Push notifications |
| safety number | A safety number is the 60 digits that two persons compare to verify their identity keys. | Identity and invites |
| secret | A secret is a value that gives access to the product or to a provider. | Gateway |
| sender | The sender of a message is the member that sent it. | Messaging |
| sequence number | A sequence number is the number that orders the messages of one group and topic. | Messaging, Push notifications |
| service | A service is a server-side sender that publishes notifications to accounts under the publish policy. | Session, Groups, Messaging |
| service group | A service group is the group of the client devices of one account and one service. | Groups |
| service worker | A service worker is the background script of a web app that receives push messages and shows notifications. | Web app |
| session | A session is the WebSocket connection of one member, from its upgrade to its close. | Gateway, Session, Messaging |
| sign-in session | A sign-in session is the server-side record that links a browser cookie to the account of a person who signed in. | Gateway, Web app |
| signature key | A signature key is the Ed25519 key pair that a member uses to sign its key packages, its commits, its messages and its proofs of possession. | Session, Groups, Identity and invites |
| signature proof | A signature proof is the proof of possession that a member signs with its signature key. | Gateway |
| storage key | A storage key is the key with which the client library encrypts its stored values. | Client library |
| timer | A timer is the number of seconds after which the client library deletes a message. | Client library |
| token exchange | A token exchange is the request at the path `/v1/token` that turns a token pair of a listed issuer and two proofs of possession into a minted token. | Gateway, Session, Web app |
| token issuer | The token issuer is the OpenID Connect provider that signs the connection tokens. | Session, Web app |
| token pair | A token pair is the access token and the ID token of one token response of a token issuer. | Gateway, Web app |
| tokenless device | A tokenless device is a device of the platform `none` that has no device token. | Push notifications |
| topic | A topic is the name that separates the messages of a group into streams. | Groups, Messaging, Push notifications |
| topic settings | Topic settings are the lifetime that an operator sets for one account and topic. | Groups, Messaging |
| VAPID | VAPID is the standard that identifies the sender of a Web Push notification with a key pair. | Push notifications, Web app |
| web app | The web app is the page and the service worker that the gateway serves for push notifications on a phone. | Web app |
| web app manifest | A web app manifest is the JSON file that tells a browser how a website runs as an app from the Home Screen. | Web app |
| web push subscription | A web push subscription is the endpoint URL and the keys that a browser gives for push notifications. | Gateway, Push notifications, Web app |

## Names of states

Write each name of a state in code format.

- The states of a session are `waiting`, `open` and `closed`. Table 1 of Session gives the definitions.
- The states of a key package are `available`, `taken` and `used`. Table 2 of Groups gives the definitions.
- The states of a pending event are `queued`, `delivered` and `expired`. Table 1 of Messaging gives the definitions.
- The states of a grant are `granted`, `replied` and `revoked`. Table 2 of Messaging gives the definitions.
- The results of a push notification are `sent`, `rejected` and `unknown`. Table 2 of Push notifications gives the definitions.
- The states of the page are `install`, `unsupported`, `signin`, `signin_failed`, `denied`, `ready`, `on` and `failed`. Table 2 of Web app gives the definitions.
- The states of an invite are `open`, `waiting`, `accepted` and `declined`. Table 1 of Identity and invites gives the definitions.
- The states of a contact are `invited`, `introduced`, `verified` and `changed`. Table 2 of Identity and invites gives the definitions.
- The states of a sent message are `sending`, `sent` and `failed`. Table 1 of Client library gives the definitions.

## Decisions about words

The writers had to decide these words themselves, because the product has no earlier documents.
Use each word only as this table tells.

| Word | Decision | Use |
| --- | --- | --- |
| `publish` | Technical verb | The act of a sender that gives a message to the gateway. The noun is "publication". |
| `deliver` | Technical verb | The act of the gateway that sends a pending event on a session. The noun is "delivery". |
| `send` | Approved word | The act of any component that puts data on a connection. |
| `notifier` | Approved word | A device that receives push notifications and holds no key. |
| `tokenless device` | Approved word | A device of the platform `none`. It never receives a push notification. |
| `notification` | Replaced | Write "push notification" for the notice of a provider and "message" for the content. |
| `mint` | Technical verb | The act of the gateway that signs a connection token with its own key. The noun is "minted token". |
| `chat` | Technical name | The group of 1 to 100 accounts. Write "conversation" for the group of two accounts. |
| `pin` | Technical verb | To keep the identity key of a contact. The noun is "pinned key". |
| `redeem` | Technical verb | To use an invite. The noun is "redemption". |
