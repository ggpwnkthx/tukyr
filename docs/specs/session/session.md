# Session

Domain: session
Identifier: SES

## 1. Purpose

This specification tells how a member opens, keeps and closes a session with the gateway.
It gives the handshake, the check of the connection token, the proof of possession, the heartbeat and the limits of a session.
It also gives the frames of a session and the close codes that a member uses to decide what to do next.

## 2. Scope

This specification includes:

- the WebSocket upgrade and the origin check
- the check of the connection token and the proof of possession
- the binding of a session to a member
- the heartbeat, the idle timeout and the limits of a session
- the frames of a session and the close codes

This specification does not include:

- the configuration, the logs and the answers of the gateway. Gateway has them: GTW-1 to GTW-72.
- the registration of a device. Push notifications has it: PSH-1 to PSH-16 and PSH-53.
- the groups, the commits and the application messages. Groups has them: GRP-1 to GRP-35.
- the publish request, the queue and the receipts. Messaging has them: MSG-1 to MSG-47.
- the sign-in of the web app. Web app has it: WEB-7 to WEB-58.

## 3. Terms

| Term | Definition |
| --- | --- |
| account | An account is the identity that owns devices and receives messages. |
| client | A client is the application on a client device. |
| client device | A client device is a device that holds a signature key and can be a member of a group. |
| close code | A close code is the number that tells why a session ended. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| device | A device is a client installation that is registered to an account. |
| frame | A frame is one unit of data that a session carries in one direction. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| heartbeat | A heartbeat is a frame that one side sends at a fixed interval to prove that the session is alive. |
| member | A member is a client device or a service that belongs to a group. |
| notifier | A notifier is a device that receives push notifications and holds no key. |
| minted token | A minted token is a token that the gateway signs itself at the token exchange with a key that lives only in memory. A minted token is a connection token or a registration token. |
| origin | An origin is the scheme, host and port that a client sends in the `Origin` header of a request. |
| proof of possession | A proof of possession is the DPoP proof that the holder of a connection token sends with a request. |
| publish policy | The publish policy is the configured rules that tell which service may publish to which account and topic. |
| rate limit | A rate limit is the maximum number of operations in a time window. |
| registration token | A registration token is the token that the token exchange mints for the first registration of a device. Its scope is `device_registration`. |
| service | A service is a server-side sender that publishes notifications to accounts under the publish policy. |
| session | A session is the WebSocket connection of one member, from its upgrade to its close. |
| signature key | A signature key is the Ed25519 key pair that a member uses to sign its key packages, its commits, its messages and its proofs of possession. |
| token exchange | A token exchange is the request at the path `/v1/token` that turns a token pair of a listed issuer and two proofs of possession into a minted token. |
| token issuer | The token issuer is the OpenID Connect provider that signs the connection tokens. |

## 4. Concepts

### 4.1 The handshake

The member opens a session with an HTTP upgrade request to the path `/v1/connect`.
The gateway accepts the request only on an encrypted connection and only from an origin in its allowlist.
A browser sends the `Origin` header on every upgrade request, and a native client can omit it.
An empty allowlist permits no origin.
In a deployment with a reverse proxy, the proxy terminates TLS and sets the `X-Forwarded-Proto` header.
The gateway trusts that header only from the addresses of its configured proxies.
The gateway does not negotiate the `permessage-deflate` extension, because compression next to text that an attacker chooses can leak a secret.

### 4.2 The states of a session

The states of a session are `waiting`, `open` and `closed`.
A session is `waiting` from the upgrade until the gateway accepts the connection token.
A session is `open` from that moment until its close.
A session is `closed` after the close.
The gateway reads no frame other than `authenticate` in the state `waiting`.
Thus a session in the state `waiting` carries no member and receives no group event.
Table 1 gives the states and their definitions.

Table 1: The states of a session

| State | Definition |
| --- | --- |
| `waiting` | The session has no member until the gateway accepts its connection token. |
| `open` | The session carries one member and can send and receive frames. |
| `closed` | The session has ended and the gateway reads no frame of it. |

### 4.3 Authentication after the upgrade

The member sends its connection token in the first frame of the session.
The token does not appear in the URL of the upgrade request, because a URL can appear in the logs of proxies.
The gateway reads the public keys of the token issuer from the JWKS address of the issuer metadata.
It checks the signature, the type, the issuer, the audience, the algorithm, the scope, the `cnf` claim and the validity times of the token.
The gateway has a second source of connection tokens: the connection tokens that it minted itself at the token exchange (Gateway, section 4.11).
It checks the signature of a minted token with the key of the gateway, which lives only in the memory of the process, and it checks the issuer of the token with `PUBLIC_ORIGIN`.
Every other check is the same for both sources.
A restart of the gateway ends that key, so every minted token of the earlier process is void.
A registration token is a minted token whose scope is `device_registration`.
A session refuses it, because its scope does not contain the configured scope.
The account of a session is the subject of the connection token.
The `authenticate` frame of a device carries the token, the device identifier and the proof of possession.
The `authenticate` frame of a service carries the token and the proof of possession, and its subject is the identifier of the service.
If the check succeeds, the gateway answers with an `authenticated` frame and the session becomes `open`.
The `authenticated` frame carries the heartbeat interval, the session identifier, the account and the device identifier.
If the check fails, the gateway closes the session with a close code.
An open session closes when its token expires, and the member sends a new `authenticate` frame before that moment.

### 4.4 The proof of possession

A connection token carries the `cnf` claim with the `jkt` thumbprint of a key.
The key is the signature key of the member, and the thumbprint is the SHA-256 thumbprint of the public key.
The holder of the token sends a proof of possession with each request and with each `authenticate` frame.
The proof is a JWT with the type `dpop+jwt` and the claims `jti`, `htm`, `htu`, `iat` and `ath`.
The gateway verifies the signature of the proof with the public key of the thumbprint, and it verifies each claim.
The `htm` claim is the method of the request, or `GET` for the upgrade request of a session.
The `htu` claim is the URL of the request without its query, or the URL of `/v1/connect` for a session.
The `ath` claim is the base64url of the SHA-256 hash of the connection token.
The `iat` claim is not older than 60 seconds.
The gateway keeps each `jti` for 60 seconds and rejects a second use of the same `jti`.
The gateway accepts no token without a `cnf` claim.

### 4.5 The heartbeat

The gateway sends a `heartbeat` frame every 30 seconds on an open session.
The member answers each `heartbeat` frame with a `heartbeat_ack` frame.
A mobile network can drop a connection without a close frame, and the heartbeat finds such a session.
Thus the gateway closes a session that does not answer.

### 4.6 Close codes

Table 2 gives the close codes of a session.

Table 2: The close codes of a session

| Code | Meaning |
| --- | --- |
| 1000 | The session ends normally. |
| 1001 | The session does not answer the heartbeat. |
| 1009 | The runtime closes a frame that is larger than 1 MiB. |
| 1011 | The gateway meets an internal error. |
| 1012 | The gateway restarts. |
| 1013 | The session receives data too slowly. |
| 4400 | A frame is not valid. |
| 4401 | The connection token or the proof of possession is absent or not valid. |
| 4403 | The account, the device or the service is not permitted. |
| 4408 | The `authenticate` frame does not arrive in time. |
| 4413 | A frame is too large. |
| 4429 | The session exceeds a rate limit. |

The runtime of the gateway closes a session with code 1009 when a frame is larger than 1 MiB, before the gateway reads the frame.
A member can open a new session after the codes 1001, 1012, 1013 and 4429.
A member needs a new connection token after the code 4401.
It does not send the refused token again.
A member whose connection token is a minted token also needs a new token after the code 1012, because a restart voids every minted token.

### 4.7 Backpressure

A session that reads slowly makes the gateway buffer the frames that it sends.
The gateway limits the unsent data of a session to 1 MiB.
When the unsent data exceeds that limit, the gateway closes the session with code 1013.
The pending events of the member stay in the queue, and the member receives them on its next session.

### 4.8 The frames of a session

Table 3 gives the frames of a session.

Table 3: The frames of a session

| Frame | Direction | Purpose |
| --- | --- | --- |
| `authenticate` | member to gateway | It presents a connection token and a proof of possession. |
| `authenticated` | gateway to member | It confirms the authentication and gives the session identifier. |
| `heartbeat` | gateway to member | It proves that the session is alive. |
| `heartbeat_ack` | member to gateway | It answers a heartbeat. |
| `publish` | member to gateway | It sends a message. |
| `published` | gateway to member | It confirms a message. |
| `create_group` | member to gateway | It creates a group. |
| `group_created` | gateway to member | It confirms a group. |
| `commit` | member to gateway | It changes the members or the keys of a group. |
| `commit_result` | gateway to member | It accepts or rejects a commit. |
| `event` | gateway to member | It carries a group event. |
| `receipt` | member to gateway | It confirms a group event. |
| `group_sync` | gateway to member | It gives the pending changes of a group. |
| `commit_invalid` | member to gateway | It reports that a commit of a group is not valid. |
| `chat_roles` | member to gateway | It changes the admins and the post policy of a chat. |
| `chat_updated` | gateway to member | It confirms a change of a chat. |
| `chat_leave` | member to gateway | It removes the account of the member from a chat. |
| `error` | gateway to member | It rejects a frame of the member. |

Every frame is a JSON text frame with a `type` field, and a binary frame is not valid.
The gateway rejects a frame of the member with an `error` frame or a close code.
Messaging tells the frames of a message, and Groups tells the frames of a group.

## 5. Requirements

### Handshake

- **SES-1** The gateway must accept a session only at the path `/v1/connect` with an upgrade request on an encrypted connection.
- **SES-2** The gateway must answer an upgrade request whose `Origin` header is not in the allowlist with status 403.
- **SES-3** The gateway must trust the `X-Forwarded-Proto` header only from the addresses of its configured proxies.
- **SES-4** The gateway must not negotiate the `permessage-deflate` extension of a WebSocket upgrade request.

### Authentication of a session

- **SES-5** The member must send the connection token in an `authenticate` frame as the first frame of the session.
- **SES-6** If the first frame does not arrive in 5 seconds, the gateway must close the session with code 4408.
- **SES-7** If a frame arrives before authentication and is not an `authenticate` frame, the gateway must close the session with code 4400.
- **SES-8** The gateway must close the session with code 4401 if the connection token is absent, malformed, expired or not yet valid.
- **SES-9** The gateway must close the session with code 4401 if the token signature, issuer, audience, algorithm or type is not valid.
- **SES-10** The gateway must close the session with code 4401 if the token scope does not contain the configured scope.
- **SES-11** The gateway must close the session with code 4401 if the token lifetime exceeds 1 hour.
- **SES-12** The gateway must close the session with code 4401 if the token has no `cnf.jkt` claim.
- **SES-13** If no token issuer is configured, the gateway must close every session with code 4401.
- **SES-14** The gateway must read the JWKS address of the issuer from its authorization server metadata.
- **SES-15** If the authorization server metadata is absent, the gateway must read the JWKS address from the OpenID Connect discovery document.
- **SES-16** The gateway must refresh the public keys of the token issuer at least every hour.
- **SES-17** The gateway must fetch the public keys again if a token names an unknown key identifier.
- **SES-18** The gateway must close the session with code 4401 if the metadata of the issuer cannot be read.
- **SES-42** The gateway must accept a connection token that it minted at the token exchange, and it must check the signature of that token with the key of the gateway.
- **SES-43** The gateway must close the session with code 4401 if its connection token was minted by an earlier process of the gateway.
- **SES-44** After the code 4401, a member must not send the refused connection token again, and a member whose connection token was minted by the gateway must make a new token exchange.
- **SES-45** The gateway must close a session with code 4401 if its connection token is a registration token.

### The proof of possession

- **SES-19** The gateway must reject a proof of possession whose signature does not match the key of the `cnf.jkt` claim.
- **SES-20** The gateway must reject a proof of possession whose `htm`, `htu`, `iat` or `ath` claim is not valid for the request.
- **SES-21** The gateway must reject a proof of possession whose `jti` claim was used in the last 60 seconds.
- **SES-22** The gateway must answer a request with a connection token and without a valid proof of possession with status 401.

### The binding of a session

- **SES-23** The gateway must bind an open session to the account of the token and to the device of the `authenticate` frame.
- **SES-24** The gateway must close the session with code 4403 if the device is not registered to the account of the token.
- **SES-25** The gateway must bind an open session without a device to the service of the token.
- **SES-26** The gateway must close a session without a device with code 4403 unless a publish policy rule names its subject.
- **SES-27** The gateway must close the session with code 4403 if the `authenticate` frame names a notifier.
- **SES-28** The gateway must close an open session with code 4401 when its connection token expires.
- **SES-29** The gateway must replace the token of an open session that sends a valid `authenticate` frame for the same member.
- **SES-30** When a device is removed, the gateway must close every open session of the device with code 4403.
- **SES-31** If an account is revoked, the gateway must close every open session of the account with code 4403.
- **SES-32** The gateway must close an open session with code 4401 if a new `authenticate` frame names another member or an invalid token.

### The limits of a session

- **SES-33** The gateway must close a new session with code 4429 when the account already has 10 open sessions.
- **SES-34** The gateway must close a session with code 4413 when a frame is larger than 64 KiB and at most 1 MiB.
- **SES-35** The gateway must close a session with code 4400 if a frame is not a JSON object with a `type` field.
- **SES-36** The gateway must close a session with code 4400 if a frame is binary or has an unknown type.
- **SES-37** The gateway must close a session with code 4429 when the member sends more than 120 frames per minute.
- **SES-38** The gateway must not count a receipt or a heartbeat acknowledgement toward the limit of frames of a session.
- **SES-39** The gateway must close a session with code 1013 when its unsent data exceeds 1 MiB.

### The heartbeat

- **SES-40** The gateway must send a `heartbeat` frame every 30 seconds on an open session.
- **SES-41** The gateway must close a session with code 1001 if it does not answer a heartbeat in 45 seconds.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| SES-1 | Send an upgrade request to `/v1/sessions`. Make sure that the gateway answers with status 404. Send an upgrade request to `/v1/connect` on a connection that is not encrypted. Make sure that the gateway does not upgrade the request. |
| SES-2 | Start the gateway with the allowlist `https://app.example`. Send an upgrade request with the header `Origin: https://other.example`. Make sure that the answer has status 403. |
| SES-3 | Start the gateway with a configured proxy address. Send an upgrade request from that address with the header `X-Forwarded-Proto: https`. Make sure that the gateway upgrades the request. Send the same request from another address. Make sure that the gateway does not upgrade the request. |
| SES-4 | Open a session with the header `Sec-WebSocket-Extensions: permessage-deflate`. Make sure that the answer of the handshake has no `Sec-WebSocket-Extensions` header. |
| SES-5, SES-6 | Open a session and send an `authenticate` frame with a valid token. Make sure that the session becomes `open`. Open a session and send no frame for 5 seconds. Make sure that the gateway closes the session with code 4408. |
| SES-7 | Open a session and send a `publish` frame as the first frame. Make sure that the gateway closes the session with code 4400. |
| SES-8 | Open a session and send an `authenticate` frame without a token. Make sure that the gateway closes the session with code 4401. Send a token that expires in 1 second, advance the clock by 2 seconds and send the frame. Make sure that the gateway closes the session with code 4401. |
| SES-9 | Send an `authenticate` frame with a token that another key signed. Make sure that the gateway closes the session with code 4401. Repeat with a wrong issuer, a wrong audience, another algorithm and the type `JWT`. Make sure that each session closes with code 4401. |
| SES-10 | Send an `authenticate` frame with a token whose scope is `other.scope`. Make sure that the gateway closes the session with code 4401. |
| SES-11 | Send an `authenticate` frame with a token whose lifetime is 2 hours. Make sure that the gateway closes the session with code 4401. |
| SES-12 | Send an `authenticate` frame with a valid token that has no `cnf` claim. Make sure that the gateway closes the session with code 4401. |
| SES-13 | Start the gateway without a token issuer. Send an `authenticate` frame with a well formed token. Make sure that the gateway closes the session with code 4401. |
| SES-14 | Start the gateway with a test issuer that serves authorization server metadata. Read the request log of the test issuer. Make sure that the gateway requested `/.well-known/oauth-authorization-server` and the `jwks_uri` of the metadata. |
| SES-15 | Start the gateway with a test issuer that serves only the OpenID Connect discovery document. Send an `authenticate` frame with a valid token. Make sure that the gateway opens the session. |
| SES-16, SES-17 | Start the gateway with a test issuer. Change the JWKS address in the metadata of the test issuer. Advance the clock by 1 hour. Send an `authenticate` frame with a token that the new key signed. Make sure that the gateway opens the session. |
| SES-18 | Start the gateway with an issuer address that does not answer. Send an `authenticate` frame with a well formed token. Make sure that the gateway closes the session with code 4401. |
| SES-19 | Send an `authenticate` frame with a token that has a `cnf.jkt` claim and a proof of possession that another key signed. Make sure that the gateway closes the session with code 4401. |
| SES-20 | Send an `authenticate` frame with a proof of possession whose `htm` claim is `POST`. Make sure that the gateway closes the session with code 4401. Repeat with a wrong `htu`, an `iat` of 61 seconds and a wrong `ath`. Make sure that each session closes with code 4401. |
| SES-21 | Send an `authenticate` frame with a valid proof of possession. Send the same proof on a second session. Make sure that the second session closes with code 4401. |
| SES-22 | Send a publish request with a valid connection token and no `DPoP` header. Make sure that the gateway answers with status 401. |
| SES-23 | Open a session for account `a1` and device `d1`. Publish a message in the device group of `a1`. Make sure that the session of `d1` receives the event. |
| SES-24 | Open a session for account `a1` with an `authenticate` frame for device `d2`, which is not registered to `a1`. Make sure that the gateway closes the session with code 4403. |
| SES-25, SES-26 | Open a session with a valid token of service `p1` and send an `authenticate` frame without a device. Make sure that the `authenticated` frame names `p1`. Open the same session with an empty publish policy. Make sure that the gateway closes the session with code 4403. |
| SES-27 | Open a session with a valid token of account `a1`. Send an `authenticate` frame that names a notifier of `a1`. Make sure that the gateway closes the session with code 4403. |
| SES-28 | Open a session with a token that expires in 60 seconds. Advance the clock by 61 seconds. Make sure that the gateway closes the session with code 4401. |
| SES-29, SES-32 | Open a session for account `a1` and device `d1` with a token that expires in 60 seconds. Send an `authenticate` frame for `a1` and `d1` with a token that expires in 1 hour. Advance the clock by 61 seconds. Make sure that the session stays open. Send an `authenticate` frame for device `d2`. Make sure that the gateway closes the session with code 4401. |
| SES-30 | Open a session for device `d1` of account `a1`. Remove device `d1`. Make sure that the session closes with code 4403. |
| SES-31 | Open a session for account `a1`. Revoke account `a1`. Make sure that the session closes with code 4403. |
| SES-33 | Open 10 sessions for account `a1`. Open an eleventh session for account `a1`. Make sure that the gateway closes the eleventh session with code 4429. |
| SES-34 | Open a session. Send a frame of 65537 bytes. Make sure that the gateway closes the session with code 4413. |
| SES-35 | Open a session. Send a frame with the text `[]`. Make sure that the gateway closes the session with code 4400. |
| SES-36 | Open a session. Send a binary frame. Make sure that the gateway closes the session with code 4400. Send a frame with the type `subscribe`. Make sure that the gateway closes the session with code 4400. |
| SES-37, SES-38 | Open a session. Send 121 `publish` frames in one minute. Make sure that the gateway closes the session with code 4429. Open a session and send 200 `heartbeat_ack` frames and 200 `receipt` frames in one minute. Make sure that the session stays open. |
| SES-39 | Open a session and do not read from it. Publish messages to its account until the unsent data exceeds 1 MiB. Make sure that the gateway closes the session with code 1013. |
| SES-40, SES-41 | Open a session and wait 30 seconds. Make sure that the gateway sends a `heartbeat` frame. Answer the first `heartbeat` frame with a `heartbeat_ack` frame and send no frame for 45 seconds. Make sure that the gateway closes the session with code 1001. |
| SES-42 | Make an exchange for account `a1` and device `d1` with a signature key. Open a session with the minted token and a proof of possession of that key. Make sure that the session opens. |
| SES-43 | Make an exchange, restart the gateway and open a session with the minted token and a valid proof of possession. Make sure that the gateway closes the session with code 4401. |
| SES-44 | Run a client against a gateway that refuses its connection token with code 4401. Make sure that the client makes a new token exchange and sends no frame with the refused token. Restart the gateway while a client holds a minted token. Make sure that the client makes a new token exchange before it opens a new session. |
| SES-45 | Make an exchange with `purpose` `device_registration`. Open a session and send an `authenticate` frame with the registration token and a valid proof of possession. Make sure that the gateway closes the session with code 4401. |
