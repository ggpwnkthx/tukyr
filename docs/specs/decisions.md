# Decisions

This file lists the decisions that the requirements contain.
The writer of the specifications recommended the decisions that the design rules and the reference documents do not fix, and the orchestrator accepted them.
Each row gives the basis of its decision, thus a reader can see who made it.
The project owner can change each decision.

The column "Status" has one of these values:

- "Decided", with the date of the decision.
- "Needs the project owner". Only the project owner can decide the question. The row names the requirement that holds until then.

If a decision changes, change the requirements that the row names, then write the new date in the last column.
A number in this file does not change. The next free number is D-42.

The column "Basis" gives the reason of each decision:

- "Statement of the project owner" tells that the project owner gave the answer.
- "Decision of the orchestrator" tells that the orchestrator selected the answer.
- "Recommendation of the writer of the specification" tells that the writer recommended the answer and the orchestrator accepted it.
- "Design rule" refers to the design rules in the [list of specifications](README.md).

## 1. Gateway

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-1 | The gateway is one TypeScript process on the Bun runtime that serves the sessions, the HTTP requests and the files of the web app. | Statement of the project owner, because the project is one process with no second service. | GTW-1 of Gateway. | Decided 2026-12-30 |
| D-2 | A secret comes from an environment variable or from a file with mode `0600`, and the gateway stops when a secret file has another mode. | Design rule 2, because a secret in a file with a wide mode is readable by every process of the machine. | GTW-4 and GTW-5 of Gateway. | Decided 2026-12-30 |
| D-3 | The gateway keeps no copy of a message after its pending events are gone. | Design rule 8, because the project owner wants messages that are as ephemeral as possible. | GTW-19 of Gateway and MSG-29 of Messaging. | Decided 2026-12-30 |
| D-4 | The metrics path, the audit events, the transport hardening and the proxy header are not a part of the first build plan. | Recommendation of the writer of the specification, because the first vertical slice shows delivery and not operations. | GTW-12, GTW-13, GTW-24 to GTW-26 and GTW-39 to GTW-42 of Gateway and SES-3 of Session. | Needs the project owner |

## 2. Session

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-5 | A session that fails a check closes with a code of the 44xx range, and the client decides what to do next. | Recommendation of the writer of the specification, because a close code is cheaper than an answer frame and a client can read it. | SES-6 to SES-13 of Session. | Decided 2026-12-30 |
| D-6 | The gateway reads the time for expiry, retries and rate limits from one replaceable clock. | Recommendation of the writer of the specification, because a test needs to advance the time without a wait. | GTW-16 of Gateway. | Decided 2026-12-30 |

## 3. Groups

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-7 | The gateway validates each add proposal of a commit against the actual key package list of its committer. | Decision of the orchestrator, because a review found that a copy of the list accepts a key package that the committer has not taken. | GRP-6 and GRP-8 of Groups. | Decided 2026-12-30 |

## 4. Messaging

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-8 | A reply to a service needs a rule of the publish policy or a grant, and a message from a service creates no grant. | Decision of the orchestrator, because a review asked for explicit checks and no automatic access. | MSG-45 and MSG-46 of Messaging. | Decided 2026-12-30 |
| D-9 | An account can send a message to another account only with a grant, and an accepted message between two accounts sets the grant of the sender to `replied`. | Recommendation of the writer of the specification, because two accounts that exchange messages must not need an operator. | MSG-10 and MSG-16 of Messaging. | Decided 2026-12-30 |
| D-10 | The offline alert goes to every device of the recipient account that is not a member of the group of the message. | Recommendation of the writer of the specification, because a device outside the group cannot learn the topic of the message. | MSG-38 of Messaging and PSH-52 of Push notifications. | Needs the project owner |

## 5. Push notifications

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-11 | A device without a device token is isolated from every device that has one, and a missing token never matches another device. | Design rule 9, because a tokenless device cannot receive a push notification and a missing token is not an identity. | PSH-13 to PSH-16 of Push notifications. | Decided 2026-12-30 |
| D-12 | One owner removes the pending events of a device, both for a removed device and for a device whose token moves to another account. | Decision of the orchestrator, because a review found two owners of the same cleanup. | PSH-9 of Push notifications. | Decided 2026-12-30 |
| D-13 | The gateway checks the endpoint of a web push subscription at registration and again before each send. | Recommendation of the writer of the specification, because a host can resolve to another address after the registration. | PSH-38 to PSH-40 of Push notifications. | Decided 2026-12-30 |
| D-14 | The adapters of APNs and FCM stay in the specification, and the first build plan defers them. | Recommendation of the writer of the specification, because the first slice delivers to the Home Screen web app of an iPhone through Web Push. | PSH-49 and PSH-50 of Push notifications. | Needs the project owner |

## 6. Web app

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-15 | The web app manifest carries the name Tukyr and two icons that come from the logo of Tukyr. | Decision of the orchestrator, because a review asked for the brand assets of the product. | WEB-4 and WEB-5 of Web app. | Decided 2026-12-30 |
| D-16 | The notification sound of the brand is not a part of the notification of the web app. | Recommendation of the writer of the specification, because a service worker cannot play a sound. | WEB-37 of Web app. | Needs the project owner |
| D-26 | The gateway binds each sign-in of the web app to the browser that started it with the cookie `__Host-signin`, whose value is 32 random bytes and of which the sign-in request keeps only the SHA-256 hash. The state itself in the cookie, a signed cookie and one cookie per sign-in are rejected. | Statement of the project owner, because a callback that any browser may finish lets an attacker sign a victim in to the account of the attacker. | WEB-52 to WEB-58 of Web app. | Decided 2026-12-31 |

## 7. Token exchange

Tukyr accepts authentik 2026.11.1 as its token issuer.
The access token of authentik has the type `JWT` and no `cnf` claim, and authentik binds an EC or RSA key, never an Ed25519 key.
A session of Tukyr accepts only a connection token of the type `at+jwt` that names the Ed25519 signature key of its member.
Thus the gateway cannot use the access token of authentik as a connection token, and it gets the connection token in another way.
The decisions of this section give that way.

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-17 | The gateway exchanges a token pair of a listed issuer and two proofs of possession for a connection token that the gateway mints itself, at the path `POST /v1/token`. The access token of a listed issuer is never a connection token. | Statement of the project owner, because authentik 2026.11.1 puts no `cnf` claim into its access token and binds no Ed25519 key, so the gateway cannot check that access token as a connection token. | GTW-43 to GTW-84 of Gateway, SES-42 to SES-45 of Session, PSH-53 of Push notifications and WEB-42 to WEB-51 of Web app. | Decided 2026-12-31 |
| D-18 | The member does not present the ID token with every request. Rejected. | Statement of the project owner, because an ID token has no `scope` claim and is not an access token, and a token in every request is a token that can be stolen in more places. | GTW-51 and GTW-53 of Gateway. | Decided 2026-12-31 |
| D-19 | The gateway does not accept the type `JWT` of an access token as a connection token. Rejected. | Statement of the project owner, because the access token of authentik names no key, and a token without a `cnf` claim is a bearer token. | GTW-52 of Gateway, SES-9 and SES-12 of Session. | Decided 2026-12-31 |
| D-20 | The `cnf` claim of the ID token is not optional at the exchange. Rejected. | Statement of the project owner, because a pair without a binding lets its holder name any signature key, which is trust on first use. | GTW-55 and GTW-56 of Gateway. | Decided 2026-12-31 |
| D-21 | The key that signs a minted token lives only in the memory of the process. A persistent gateway key is rejected. | Statement of the project owner, because a key on disk outlives the process, a backup copies it, and a stolen data directory would then let a thief mint a connection token for every account. | GTW-67 and GTW-70 of Gateway, SES-43 of Session. | Decided 2026-12-31 |
| D-22 | The minted token names the Ed25519 signature key of the member in its `cnf.jkt` claim, and not the bound key. | Statement of the project owner, because a session and a route accept only a proof of possession that the signature key signs, and authentik binds an EC or RSA key, never an Ed25519 key. | GTW-60 and GTW-68 of Gateway, SES-42 of Session. | Decided 2026-12-31 |
| D-23 | The allowlist of the type `typ` in `token_types` applies only at the exchange, and only together with a verified binding. A session and a route keep the type `at+jwt`. | Statement of the project owner, because the type `JWT` says nothing about the binding of a token, and the exchange accepts it only with the `cnf` claim of the ID token, the binding proof and the signature proof. | GTW-52 of Gateway, SES-9 of Session. | Decided 2026-12-31 |
| D-24 | Design rule 2 has one exception: the answer of the exchange carries the minted token to the member that proved possession of both keys. | Statement of the project owner, because the member cannot get the minted token in another way. | GTW-66 and GTW-71 of Gateway. | Decided 2026-12-31 |
| D-25 | The exchange mints a registration token for the first registration of a device. The body of the request may hold `purpose` with the value `device_registration` together with a `device_id`. The tokens, the proofs and the order of the checks are the same, and only the last check differs: the device need not be registered. The registration token has the scope `device_registration`, the claim `device_id`, the `cnf.jkt` of the signature key and a lifetime of at most 60 seconds. Only `POST /v1/devices` accepts it, with a proof of possession and only for that device. The client then makes the normal exchange. The proofs cover the method, the URL, the time, the hash of the access token and the key thumbprint of the signature key, and not the body: someone who can alter a request in transit could change its `device_id` or its `purpose`, and that gives nothing, because TLS protects the request and the minted token stays bound to the signature key of the member. Any account whose token pair and proofs pass can ask for a registration token, also an account that the operator uses for a service and that has no rule in `PUBLISH_POLICY`. That is no new right: `POST /v1/devices` never asked the publish policy, before the exchange either. For an operator the publish policy limits publishing as a service, and not which accounts of the issuer may be members; who may get tokens is decided at the issuer, with the scope and the application bindings. | Statement of the project owner, because the exchange needs a registered device and the registration of a device needs a connection token, so a new device could not start without a registration token. | GTW-76 to GTW-83 of Gateway, SES-45 of Session and PSH-53 of Push notifications. | Decided 2026-12-31 |

### 7.1 The properties that the exchange keeps

The exchange adds a second way to get a connection token.
It changes none of the properties of the table below.

| Property | Why it stays |
| --- | --- |
| An access token alone is useless. | A session and a route accept no access token of a listed issuer. The exchange needs the ID token of the same token response, a binding proof and a signature proof. |
| A request is accepted only if the presenter proves possession of the key that was bound. | The exchange checks the binding proof with the key of the `cnf` claim of the ID token. The minted token is bound to the signature key whose possession the exchange has checked. |
| No bearer token. | The exchange accepts the access token only with the scheme `DPoP`, the ID token, the binding proof and the signature proof. The minted token names a key, and every use of it needs a proof of possession. |
| No trust on first use. | The exchange registers no key. The right to name a signature key comes from the binding proof of the bound key of each pair. |
| No "any key the client presents". | The bound key comes from the signed ID token of the issuer. The signature key must have the key thumbprint that the binding proof names. |
| An ID token is never an access token and never a connection token. | The exchange checks the type allowlist and the scope on the access token. A session and a route accept only the type `at+jwt`. |
| No proof is skipped. | The exchange checks the binding proof and then the signature proof, and a missing proof is a refusal. |
| No relaxation of issuer, audience, scope or lifetime. | The exchange checks the issuer, the audience, the scope and the lifetime of the access token against the listed issuer. A minted token passes the same checks as a connection token of the token issuer. |
| No token, claim, proof, key or secret in a log or in an error message. | The exchange writes no log line about a request, and its error answers hold a title and a fixed detail. The only secret in an answer is the minted token, which goes to the member that asked for it. |
| A registration token is never a connection token. | Its scope is exactly `device_registration`, so a session and every route except `POST /v1/devices` refuse it. |

### 7.2 The threats

The table below names each threat that the project owner has considered for the exchange and the result.

| Threat | Result |
| --- | --- |
| A thief steals the access token. | The thief cannot use it at a session or at a route, because its type is not `at+jwt` and it names no key. At the exchange it fails without the ID token, the binding proof and the signature proof. |
| A thief steals the token pair. | The ID token carries the public key of the bound key and nothing else. Without the private key the thief cannot sign the binding proof, and the exchange answers `Invalid binding proof`. |
| A thief steals the refresh token. | The gateway holds no refresh token and accepts none. The thief can use it only at the token endpoint of the issuer, where a bound refresh needs the proof of the bound key. The exchange still needs the binding proof and the signature proof. |
| A thief steals the minted token. | Every session and every route needs a proof of possession of the signature key. The token alone gives nothing. |
| A thief replays a proof or sends it to another request. | Each proof names its method, its URL, its time and the hash of the access token, and the gateway refuses a `jti` that was used in the last 60 seconds. The binding proof names the signature key, so a signature proof of another key fails. |
| A thief presents the ID token as an access token. | The type allowlist and the scope check apply to the access token. An ID token has no `scope` claim, so it fails the scope check. |
| A listed issuer is malicious. | Every listed issuer can assert any `sub`: it can sign a pair for any account with a key of its choice, and the exchange then mints a token for that account. Listing an issuer is a decision to trust it for every account, like the token issuer of the sessions. |
| The gateway restarts. | The lists of used `jti` values are empty, so a proof that was used before the restart can be used again. A replayed exchange then gives a token that is bound to the signature key of the original request, and only the holder of that key can use it. The key of the gateway is gone, so every minted token of the earlier process is void. |
| A thief holds the bound key of an account. | The exchange lets the holder of the bound key register a device for its own account, which a connection token of that account could do already. A registration token opens no session and passes no other route. |
| A thief steals a registration token. | It is valid for at most 60 seconds, only at `POST /v1/devices`, only for the `device_id` of its claim, and only with a proof of possession of the signature key. |
| The gateway signs a token for a false member of a group. | The exchange gives the gateway a key that can sign the credential of a leaf. A member checks the device certificate of each client device against its pinned key (D-30), so such a token identifies nobody to another member. |
| Someone alters the body of an exchange request in transit. | The proofs cover the method, the URL, the time, the hash of the access token and the key thumbprint of the signature key, and not the body, so the `device_id` or the `purpose` of the request could be changed. That gives nothing: TLS protects the request, and the minted token stays bound to the signature key of the member. |
| An attacker starts a sign-in, signs in at the issuer with their own account and makes a victim open the callback URL (login CSRF). | The sign-in request keeps the hash of the cookie `__Host-signin` of the browser that started it. A callback of a browser without that cookie is refused with `Invalid state` before any request goes to the issuer, and it leaves the sign-in to its own browser. The browser of the victim gets no session of the account of the attacker. |
| An account without a rule of the publish policy registers a client device for itself. | Any account whose token pair and proofs pass can ask for a registration token with the purpose `device_registration`, also an account that the operator uses for a service and that has no rule in `PUBLISH_POLICY`. That is no new right: `POST /v1/devices` never asked the publish policy, before the exchange either. For an operator the publish policy limits publishing as a service, and not which accounts of the issuer may be members. Who may get tokens is decided at the issuer, with the scope and the application bindings. |

### 7.3 Three facts about authentik 2026.11.1

The gateway pairs the access token and the ID token of a token response by their `jti` claim.
authentik does not document this pairing.
Its source of version 2026.11.1 shows it for the authorization code grant, the device code grant and the refresh grant: `views/token.py` encodes both tokens from one `IDToken`.
The gateway refuses a pair whose `jti` claims are absent or differ, so an authentik version that drops the pairing cannot be used with the exchange.

The gateway checks the scope on the access token.
An ID token has no `scope` claim, so the gateway cannot check the scope on the ID token.

The gateway accepts only the type `dpop+id_token` for an ID token.
An authentik pair that was made without the scope `bound_key` has an ID token of the type `JWT`, and the gateway refuses it as `Invalid ID token`.
A token of the type `dpop+id_token` without a `cnf` claim, or with a `cnf` claim that holds neither a `jwk` nor a `jkt`, is refused as `Unbound token`.
A `cnf` claim that holds a key which the gateway does not accept is refused as `Unsupported binding key`.

## 8. Identity

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-27 | The first delivery is a shared client library, and an application with a user interface comes later. | Statement of the project owner, who selected the library. | LIB-1 of Client library. | Decided 2026-12-31 |
| D-28 | Each account that the token issuer accepts can use the messenger, and an invite link is the only way to a contact. No directory and no username exist. | Statement of the project owner. | IDN-13 to IDN-21 of Identity and invites. | Decided 2026-12-31 |
| D-29 | An invite link is the first verification of a person, and the pinned identity key identifies the person after that. | Statement of the project owner. | IDN-33 to IDN-36 of Identity and invites. | Decided 2026-12-31 |
| D-30 | A device certificate and not a connection token identifies a member to another member. | Recommendation of the writer of the specification that the project owner accepted, because the gateway signs the tokens of the token exchange itself and could add a false member. | IDN-2 to IDN-8 of Identity and invites. | Decided 2026-12-31 |
| D-31 | One link verifies both persons, because the acceptance needs the invite secret. A second link in the other direction is possible and not necessary. | Recommendation of the writer of the specification that the project owner accepted, because the statement about traded links did not tell the number of links. | IDN-27, IDN-28 and IDN-33 of Identity and invites. | Decided 2026-12-31 |
| D-32 | The creator of an invite decides about each redemption. | Recommendation of the writer of the specification that the project owner accepted, because a thief can redeem a stolen link first. | IDN-29 to IDN-31 of Identity and invites and LIB-21 of Client library. | Decided 2026-12-31 |
| D-33 | One account has one client device, and the loss of the device ends the identity key. | Recommendation of the writer of the specification that the project owner accepted, because the transfer of an identity key needs its own design. | IDN-1 and IDN-34 of Identity and invites and LIB-22 of Client library. | Decided 2026-12-31 |

## 9. Client library

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-34 | The first release has text messages, chats, message requests, blocking, safety numbers and disappearing messages. | Statement of the project owner. | LIB-10 to LIB-34 of Client library. | Decided 2026-12-31 |
| D-35 | The library uses the package ts-mls in the version 2.0.0 for the Messaging Layer Security protocol. | Recommendation of the writer of the specification that the project owner accepted, because the package has the cipher suite of the gateway and runs in a browser. Its authors state that it has no formal security audit. | LIB-1 and LIB-4 of Client library. | Decided 2026-12-31 |
| D-36 | The library sends no display text, so a push notification shows only a generic text. | Recommendation of the writer of the specification that the project owner accepted, because a display text is clear text at the gateway and at the push provider. | LIB-12 of Client library. | Decided 2026-12-31 |
| D-40 | A client device can register without a push destination. | Decision of the orchestrator, because a person who permits no push notification must still be able to exchange messages. | PSH-54 of Push notifications and LIB-35 of Client library. | Decided 2026-12-31 |
| D-41 | The library adds the package @noble/hashes in the version 2.4.0. | Statement of the project owner, because ts-mls does not load in the Bun runtime without it. | LIB-1 of Client library. | Decided 2027-01-01 |
| D-42 | The library removes a device of a contact only together with its replacement. A device that is lost and not replaced stays a member. | Decision of the orchestrator, because a false removal by the gateway would end the conversation for the contact. | LIB-40 of Client library. | Decided 2027-01-01 |
| D-43 | A text whose answer is not known moves into the new conversation when a conversation breaks, and it can arrive two times. | Decision of the orchestrator, because the other choice loses the text without a report. | LIB-15 and LIB-23 of Client library. | Decided 2027-01-01 |
| D-44 | A block is invisible to the blocked account. The gateway learns the block and only stops the push notifications. | Statement of the project owner. The block at the gateway is a decision of the orchestrator, because a push notification of a blocked sender would still disturb the person. | LIB-24, LIB-26 and LIB-42 of Client library and MSG-48 to MSG-51 of Messaging. | Decided 2027-01-02 |
| D-45 | Leaving a chat is encrypted content of the account that leaves, and no device can stop a chat for the others. | Decision of the orchestrator after the review of the client library: a member that was not connected refused the commit for an account that left, and the gateway marked the chat as broken for all. | CHT-29 to CHT-35 of Group chats. | Decided 2027-01-02 |

## 10. Group chats

| Number | Decision | Basis | Requirements | Status |
| --- | --- | --- | --- | --- |
| D-37 | A chat has at most 100 accounts and has admins, and a chat can restrict messages to its admins. | Statement of the project owner. | CHT-4 to CHT-13 of Group chats. | Decided 2026-12-31 |
| D-38 | An admin introduces the members of a chat to each other. | Recommendation of the writer of the specification that the project owner accepted, because 100 persons cannot trade invite links with each other. | CHT-26 of Group chats. | Decided 2026-12-31 |
| D-39 | The gateway sees the accounts and the roles of a chat and not its name. | Recommendation of the writer of the specification that the project owner accepted, because the gateway cannot enforce a role that it does not see. | CHT-11, CHT-13 and CHT-22 of Group chats. | Decided 2026-12-31 |
