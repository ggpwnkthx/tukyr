# Gateway

Domain: gateway
Identifier: GTW

## 1. Purpose

This specification tells how an operator starts, watches and stops the gateway of Tukyr.
It gives the configuration, the secrets, the health and readiness answers, the metrics, the logs and the audit events.
It also gives the data directory, the revocation of an account, the operator credential and the answers of the gateway.

## 2. Scope

This specification includes:

- the configuration from environment variables and the checks at start
- the secrets and the rules for logs and audit events
- the health, readiness and metrics paths
- the shutdown of the gateway and the clock of the gateway
- the data that the gateway keeps in its data directory
- the revocation of an account and the operator credential
- the answers, the origins and the transport of the gateway

This specification does not include:

- the check of the connection token and the limits of a session. Session has them: SES-1 to SES-41.
- the key packages, the groups and the commits. Groups has them: GRP-1 to GRP-35.
- the publish request, the queue and the receipts. Messaging has them: MSG-1 to MSG-47.
- the registration of a device and the push payload. Push notifications has them: PSH-1 to PSH-23 and PSH-51 to PSH-52.
- the files and the sign-in of the web app. Web app has them: WEB-1 to WEB-23.
- the deployment, the packaging and the backup of the data directory. No specification includes them.

## 3. Terms

| Term | Definition |
| --- | --- |
| account | An account is the identity that owns devices and receives messages. |
| audit event | An audit event is a record of a security relevant action that holds no secret. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| device | A device is a client installation that is registered to an account. |
| device token | A device token is the identifier that a push provider assigns to one device. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| operator credential | An operator credential is the key pair that an operator uses to sign its requests. |
| origin | An origin is the scheme, host and port that a client sends in the `Origin` header of a request. |
| publish policy | The publish policy is the configured rules that tell which service may publish to which account and topic. |
| rate limit | A rate limit is the maximum number of operations in a time window. |
| secret | A secret is a value that gives access to the product or to a provider. |
| session | A session is the WebSocket connection of one member, from its upgrade to its close. |
| sign-in session | A sign-in session is the server-side record that links a browser cookie to the connection token of an account. |
| web push subscription | A web push subscription is the endpoint URL and the keys that a browser gives for push notifications. |

## 4. Concepts

### 4.1 One process and its configuration

The gateway is one process that serves the sessions, the HTTP requests and the files of the web app.
It reads its configuration from environment variables.
Each setting has a default or is necessary.
Every limit of the gateway is a setting with a default.
If a necessary setting is missing or a setting is not valid, the gateway prints the name of the setting and stops.

### 4.2 Secure by default

A feature that needs a decision of the project owner stays off until the configuration turns it on.
The gateway rejects every connection token until a token issuer is configured.
The gateway rejects every publish request of a service until the publish policy has a rule.
An empty origin allowlist permits no origin.
The gateway accepts no connection token that is not bound to the key of its member.
Thus a gateway with an empty configuration accepts no session and no message.

### 4.3 Secrets

A secret is a value that gives access to the product or to a provider.
A connection token, a proof of possession, a device token, the private key of an operator credential and the credentials of the providers are secrets.
The gateway reads its secrets from environment variables or from files that only the owner can read.
A secret does not appear in a log, in an audit event, in a metric or in an answer of the gateway.

### 4.4 Logs and audit events

The gateway writes each log line as one JSON object.
The object has the keys `time`, `level`, `event` and the fields of the event.
The gateway also writes an audit event for each security relevant action.
Table 1 gives the audit events.
An audit event holds the time, the event, the account, the address and the result.
It holds no secret and no content of a message.

Table 1: The audit events

| Event | Action |
| --- | --- |
| `session_opened` | The gateway accepts a connection token and opens a session. |
| `session_rejected` | The gateway closes a session because the connection token or the member is not permitted. |
| `account_revoked` | An operator revokes an account. |
| `device_registered` | A client registers a device or replaces its device token. |
| `device_key_changed` | A device replaces its signature key. |
| `device_removed` | A client or the gateway removes a device. |
| `topic_settings_changed` | An operator changes the settings of a topic. |
| `publish_rejected` | The gateway rejects a publish request. |
| `rate_limited` | The gateway answers with status 429 or closes a session with code 4429. |
| `grant_changed` | An account or an operator sets or removes a grant. |
| `group_created` | A member creates a group. |
| `member_added` | A commit adds a member to a group. |
| `member_removed` | A commit removes a member from a group. |

### 4.5 Health, readiness and metrics

The path `/healthz` tells that the process is alive.
The path `/readyz` tells that the gateway accepts sessions and requests.
The gateway answers `/readyz` with status 503 during the start and during the shutdown.
It also answers with status 503 if it cannot read the metadata of the token issuer.
The path `/metrics` gives the metrics of table 2 in the Prometheus text format.
The answer carries no account identifier, no device identifier and no address.
Thus a metric tells how the gateway works and nothing about a person.

Table 2: The metrics of the gateway

| Metric | Type | Meaning |
| --- | --- | --- |
| `sessions_open` | gauge | The number of open sessions. |
| `sessions_rejected_total` | counter | The number of sessions that the gateway closed with a code of the 4xxx range. |
| `messages_published_total` | counter | The number of accepted publish requests. |
| `messages_delivered_total` | counter | The number of receipts that the gateway received. |
| `messages_expired_total` | counter | The number of pending events that expired. |
| `queue_pending` | gauge | The number of pending events in the queue. |
| `push_attempts_total` | counter | The number of attempts to send a push notification, by platform. |
| `push_sent_total` | counter | The number of push notifications that a provider accepted, by platform. |
| `push_failed_total` | counter | The number of push notifications that the gateway gave up, by platform. |
| `groups_active` | gauge | The number of groups, by kind. |
| `group_commits_total` | counter | The number of accepted commits. |
| `key_packages_available` | gauge | The number of key packages in the state `available`. |

### 4.6 Shutdown and the clock

On a stop signal, the gateway stops accepting new sessions and requests.
It closes the open sessions with code 1012 and finishes the requests that are in flight.
Then it stops.
The gateway reads the time from one clock for the expiry, the retries and the rate limits.
A test can replace that clock.
Thus a test can show the expiry and the retries without a real wait.

### 4.7 The data directory

The gateway keeps its data in one data directory.
The data directory holds the devices, the key packages, the groups, the pending events and the idempotency keys.
A restart of the gateway keeps the groups, their epoch and their members, and the pending events of each member.
The data directory holds no connection token and no sign-in session.
It holds no copy of a message after the pending events of the message are gone.

### 4.8 Revocation of an account

An operator revokes an account with an HTTP `POST` request to the path `/v1/accounts/{account}/revocation`.
The request carries the key identifier of the operator credential in the `Authorization` header.
A revoked account cannot open a session, register a device, publish a key package or set a grant.
The gateway accepts no message from a revoked account and no message for it.
The gateway sends no push notification to the devices of a revoked account.
The gateway removes the revocation with an HTTP `DELETE` request to the same path.

### 4.9 The operator credential

An operator credential is an Ed25519 key pair that an operator uses to sign its requests.
The configuration holds the public keys of the operators with a key identifier.
The operator signs each request with the scheme of HTTP Message Signatures.
The headers `Signature-Input` and `Signature` cover the method, the target URI, the authority and the digest of the body.
The signature carries the key identifier, the algorithm `ed25519`, the time of creation and a nonce.
The gateway rejects a signature that is older than 60 seconds or that uses a nonce for the second time.

### 4.10 Answers, origins and transport

The gateway answers an error with the content type `application/problem+json`.
An answer to a request that carries a connection token has the header `Cache-Control: no-store`.
The gateway sends the header `Access-Control-Allow-Origin` only for an origin in its allowlist.
The gateway verifies the certificate of every connection to a provider.
The gateway does not offer a TLS version below 1.3.

## 5. Requirements

### Configuration and start

- **GTW-1** The gateway must read its configuration from environment variables.
- **GTW-2** If a necessary setting is missing or not valid, the gateway must stop at start.
- **GTW-3** The gateway must print the name of each setting that is missing or not valid.
- **GTW-4** The gateway must read a secret only from an environment variable or a file with mode `0600`.
- **GTW-5** If a secret file has a mode other than `0600`, the gateway must refuse to start.
- **GTW-6** If the publish policy or the origin allowlist is not valid, the gateway must refuse to start.
- **GTW-7** The gateway must store the public keys of the operators and no private key of an operator.

### Health, readiness and metrics

- **GTW-8** The gateway must answer the path `/healthz` with status 200 when the process is alive.
- **GTW-9** The gateway must answer the path `/readyz` with status 200 when it accepts sessions and requests.
- **GTW-10** The gateway must answer the path `/readyz` with status 503 during the start and the shutdown.
- **GTW-11** If the metadata of the token issuer cannot be read, the gateway must answer the path `/readyz` with status 503.
- **GTW-12** The gateway must answer the path `/metrics` with the metrics of table 2 in the Prometheus text format.
- **GTW-13** The gateway must not put an account identifier, a device identifier or an address in a metric.

### Shutdown and the clock

- **GTW-14** On a stop signal, the gateway must finish the in-flight requests before it stops.
- **GTW-15** On a stop signal, the gateway must close every open session with code 1012.
- **GTW-16** The gateway must read the time for expiry, retries and rate limits from one replaceable clock.

### The data directory

- **GTW-17** The gateway must keep the devices, the key packages, the groups and the pending events in its data directory.
- **GTW-18** A restart of the gateway must keep the epoch and the members of each group.
- **GTW-19** The gateway must keep no copy of a message in the data directory after its pending events are gone.
- **GTW-20** The gateway must keep the sign-in sessions in memory and not in the data directory.

### Logs and audit events

- **GTW-21** The gateway must write each log line as one JSON object with the keys `time`, `level` and `event`.
- **GTW-22** The gateway must not write a secret, a device token or a web push subscription to a log.
- **GTW-23** The gateway must not write the content or the display text of a message to a log.
- **GTW-24** The gateway must write an audit event for each action of table 1.
- **GTW-25** An audit event must hold the time, the event, the account, the address and the result.
- **GTW-26** An audit event must not hold a secret or the content of a message.

### Revocation of an account

- **GTW-27** The gateway must accept a revocation only at the path `/v1/accounts/{account}/revocation` with the method `POST`.
- **GTW-28** The gateway must answer a revocation request without a valid operator credential with status 401.
- **GTW-29** The gateway must keep a revocation until an operator removes it with the method `DELETE`.
- **GTW-30** The gateway must not accept a session, a device registration or a message for a revoked account.
- **GTW-31** The gateway must reject an operator request whose signature does not cover its method, target and body digest.
- **GTW-32** The gateway must reject an operator request whose signature is older than 60 seconds or whose nonce was used before.

### Answers and transport

- **GTW-33** The gateway must answer a request for an unknown path with status 404.
- **GTW-34** The gateway must answer a request with a method that the path does not support with status 405.
- **GTW-35** The gateway must answer a request with status 413 if the body is larger than 128 KiB.
- **GTW-36** The gateway must send the header `Retry-After` with every answer that has status 429.
- **GTW-37** The gateway must answer an error with the content type `application/problem+json` and the keys `type`, `title`, `status` and `detail`.
- **GTW-38** The gateway must send the header `Cache-Control: no-store` with every answer to a request that carries a connection token.
- **GTW-39** The gateway must send the header `Access-Control-Allow-Origin` only for an origin in the allowlist.
- **GTW-40** The gateway must send the header `Strict-Transport-Security` with every answer on an encrypted connection.
- **GTW-41** The gateway must verify the certificate of every connection to a provider.
- **GTW-42** The gateway must not offer a TLS version below 1.3.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| GTW-1 | Start the gateway with the environment variable `ORIGIN_ALLOWLIST=https://app.example`. Send an upgrade request with that origin. Make sure that the gateway upgrades the request. |
| GTW-2, GTW-3 | Start the gateway without the setting for the data directory. Make sure that the gateway stops with a non-zero exit code and the output names the setting `DATA_DIR`. |
| GTW-4, GTW-5 | Create a secret file with mode `0644` and start the gateway with it. Make sure that the gateway does not start and the output names the file. Start the gateway with the same secret in an environment variable. Make sure that the gateway starts. |
| GTW-6 | Start the gateway with a publish policy that is not valid JSON. Make sure that the gateway does not start and the output names the setting. |
| GTW-7 | Read the configuration and the data directory of the gateway. Make sure that the configuration holds the public keys of the operators and no private key. |
| GTW-8 | Start the gateway. Send a `GET` request to `/healthz`. Make sure that the answer has status 200. |
| GTW-9 | Start the gateway and wait for the start. Send a `GET` request to `/readyz`. Make sure that the answer has status 200. |
| GTW-10 | Start the shutdown of the gateway. Send a `GET` request to `/readyz`. Make sure that the answer has status 503. |
| GTW-11 | Start the gateway with an issuer address that does not answer. Send a `GET` request to `/readyz`. Make sure that the answer has status 503. |
| GTW-12 | Open a session, publish a message and read `/metrics`. Make sure that the answer has the lines `sessions_open 1`, `messages_published_total 1` and `queue_pending 1`. |
| GTW-13 | Open a session for account `a1` and device `d1`. Read `/metrics`. Make sure that the answer does not contain `a1` or `d1`. |
| GTW-14 | Start a publish request and send a stop signal to the gateway during the request. Make sure that the publish request gets status 202 and the gateway then stops. |
| GTW-15 | Start the gateway with one open session. Send a stop signal. Make sure that the session closes with code 1012. |
| GTW-16 | Replace the clock with a clock that is one hour ahead. Publish a message with a time to live of 1 second. Make sure that the message expires at once. |
| GTW-17, GTW-18 | Create a group, add a member with a commit and publish a message. Restart the gateway. Make sure that the group has epoch 1, two members and one pending event. |
| GTW-19 | Publish a message in the device group of `a1`. Let the device send a receipt. Read the data directory. Make sure that no file contains the application message of the publish request. |
| GTW-20 | Sign in. Stop the gateway and start it again. Send a `POST` request to `/v1/webapp/registration` with the old cookie. Make sure that the gateway answers with status 401. |
| GTW-21 | Start the gateway, open a session and close it. Read the log. Make sure that each line is a JSON object with the keys `time`, `level` and `event`. |
| GTW-22 | Open a session with the connection token `token-marker-1`. Register a device with the token `token-marker-2` and a subscription with the endpoint `https://endpoint-marker-1.example/push`. Read the log. Make sure that the log contains none of the three markers. |
| GTW-23 | Publish a message with the content `message-marker-1` and the display text `display-marker-1`. Read the log. Make sure that the log contains neither marker. |
| GTW-24, GTW-25 | Open a session, register a device, create a group and add a member. Read the audit events. Make sure that each action of table 1 has one event with the keys `time`, `event`, `account`, `address` and `result`. |
| GTW-26 | Open a session with the connection token `token-marker-1` and publish a message with the content `message-marker-1`. Read the audit events. Make sure that no event contains `token-marker-1` or `message-marker-1`. |
| GTW-27 | Send a revocation with the method `PUT` to `/v1/accounts/a1/revocation`. Make sure that the gateway answers with status 405. |
| GTW-28 | Send a revocation to `/v1/accounts/a1/revocation` without an `Authorization` header. Make sure that the gateway answers with status 401. |
| GTW-29 | Revoke account `a1` and send a `DELETE` request to the same path with a valid operator credential. Send an `authenticate` frame for `a1`. Make sure that the session opens. |
| GTW-30 | Revoke account `a1`. Send a device registration, a publish request and an `authenticate` frame for `a1`. Make sure that each one is refused. |
| GTW-31 | Send a revocation whose signature covers another target. Make sure that the gateway answers with status 401. |
| GTW-32 | Send a revocation with a signature that is 61 seconds old. Make sure that the gateway answers with status 401. Send a revocation and repeat its nonce. Make sure that the second request gets status 401. |
| GTW-33 | Send a `GET` request to `/v1/unknown`. Make sure that the gateway answers with status 404. |
| GTW-34 | Send a `GET` request to `/v1/devices`. Make sure that the gateway answers with status 405. |
| GTW-35 | Send a publish request with a body of 131073 bytes. Make sure that the gateway answers with status 413. |
| GTW-36 | Send 121 publish requests in one minute from one sender. Make sure that the last answer has status 429 and the header `Retry-After`. |
| GTW-37 | Send a `GET` request to `/v1/unknown`. Make sure that the answer has the content type `application/problem+json` and the keys `type`, `title`, `status` and `detail`. |
| GTW-38 | Send a publish request with a valid connection token. Make sure that the answer has the header `Cache-Control: no-store`. |
| GTW-39 | Send a request with the header `Origin: https://app.example` and an allowlist that holds that origin. Make sure that the answer has the header `Access-Control-Allow-Origin`. Send the same request with another origin. Make sure that the answer has no such header. |
| GTW-40 | Start the gateway with `TLS_CERT_FILE` and `TLS_KEY_FILE` and send a request on the encrypted connection. Make sure that the answer has the header `Strict-Transport-Security`. |
| GTW-41 | Configure a provider address whose certificate does not match its host. Publish a message to a device of that platform. Make sure that the gateway sends no request to the provider. |
| GTW-42 | Start the gateway with `TLS_CERT_FILE` and `TLS_KEY_FILE` and connect with `openssl s_client -tls1_2`. Make sure that the handshake fails. |
