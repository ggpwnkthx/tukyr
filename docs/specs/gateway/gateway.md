# Gateway

Domain: gateway
Identifier: GTW

## 1. Purpose

This specification tells how an operator starts, watches and stops the gateway of Tukyr.
It gives the configuration, the secrets, the health and readiness answers, the metrics, the logs and the audit events.
It also gives the data directory, the revocation of an account, the operator credential and the answers of the gateway.
It also gives the token exchange, which turns a token pair of a listed issuer into a connection token of the gateway.

## 2. Scope

This specification includes:

- the configuration from environment variables and the checks at start
- the secrets and the rules for logs and audit events
- the health, readiness and metrics paths
- the shutdown of the gateway and the clock of the gateway
- the data that the gateway keeps in its data directory
- the revocation of an account and the operator credential
- the answers, the origins and the transport of the gateway
- the token exchange, its settings, its order of checks and its refusals

This specification does not include:

- the check of the connection token and the limits of a session. Session has them: SES-1 to SES-45.
- the key packages, the groups and the commits. Groups has them: GRP-1 to GRP-35.
- the publish request, the queue and the receipts. Messaging has them: MSG-1 to MSG-47.
- the registration of a device and the push payload. Push notifications has them: PSH-1 to PSH-23 and PSH-51 to PSH-53.
- the files and the sign-in of the web app. Web app has them: WEB-1 to WEB-58.
- the deployment, the packaging and the backup of the data directory. No specification includes them.

## 3. Terms

| Term | Definition |
| --- | --- |
| access token | An access token is the token that a token issuer gives to a client for access to a resource server. A connection token is one kind of access token. |
| account | An account is the identity that owns devices and receives messages. |
| audit event | An audit event is a record of a security relevant action that holds no secret. |
| binding proof | A binding proof is the proof of possession that the holder of a token pair signs with the bound key at the token exchange. |
| bound key | A bound key is the key that a token issuer binds to a token pair and names in the `cnf` claim of the ID token. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| device | A device is a client installation that is registered to an account. |
| device token | A device token is the identifier that a push provider assigns to one device. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| ID token | An ID token is the token of a token response that tells who signed in and which key the token issuer bound. |
| key thumbprint | A key thumbprint is the base64url of the SHA-256 hash of the canonical JSON of the required members of a public key, as RFC 7638 defines it. |
| listed issuer | A listed issuer is a token issuer that the configuration of the gateway names for the token exchange. |
| minted token | A minted token is a token that the gateway signs itself at the token exchange with a key that lives only in memory. A minted token is a connection token or a registration token. |
| operator credential | An operator credential is the key pair that an operator uses to sign its requests. |
| origin | An origin is the scheme, host and port that a client sends in the `Origin` header of a request. |
| publish policy | The publish policy is the configured rules that tell which service may publish to which account and topic. |
| rate limit | A rate limit is the maximum number of operations in a time window. |
| registration token | A registration token is the token that the token exchange mints for the first registration of a device. Its scope is `device_registration`. |
| secret | A secret is a value that gives access to the product or to a provider. |
| session | A session is the WebSocket connection of one member, from its upgrade to its close. |
| sign-in session | A sign-in session is the server-side record that links a browser cookie to the account of a person who signed in. |
| signature proof | A signature proof is the proof of possession that a member signs with its signature key. |
| token exchange | A token exchange is the request at the path `/v1/token` that turns a token pair of a listed issuer and two proofs of possession into a minted token. |
| token pair | A token pair is the access token and the ID token of one token response of a token issuer. |
| web push subscription | A web push subscription is the endpoint URL and the keys that a browser gives for push notifications. |

## 4. Concepts

### 4.1 One process and its configuration

The gateway is one process that serves the sessions, the HTTP requests and the files of the web app.
It reads its configuration from environment variables.
Each setting has a default or is necessary.
Every limit of the gateway is a setting with a default.
If a necessary setting is missing or a setting is not valid, the gateway prints the name of the setting and stops.
Four optional settings belong to the token exchange and to the sign-in of the web app: `TOKEN_EXCHANGE_ISSUERS`, `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE`, `OIDC_SIGNIN_SCOPES` and `OIDC_SIGNIN_CODE_HASH_CLAIM`.
With none of them set, the gateway behaves as a gateway without them.
The setting `PUBLIC_ORIGIN` is necessary when `TOKEN_EXCHANGE_ISSUERS` is set, and it must not be a listed issuer.

### 4.2 Secure by default

A feature that needs a decision of the project owner stays off until the configuration turns it on.
The gateway rejects every connection token until a token issuer is configured.
The gateway rejects every publish request of a service until the publish policy has a rule.
An empty origin allowlist permits no origin.
The gateway accepts no connection token that is not bound to the key of its member.
The token exchange does not exist until `TOKEN_EXCHANGE_ISSUERS` lists an issuer.
The gateway then starts only with a `PUBLIC_ORIGIN` that is not a listed issuer, and only if `OIDC_SCOPE` is not `device_registration`.
Thus a gateway with an empty configuration accepts no session and no message.

### 4.3 Secrets

A secret is a value that gives access to the product or to a provider.
A connection token, a proof of possession, a device token, the private key of an operator credential and the credentials of the providers are secrets.
The gateway reads its secrets from environment variables or from files that only the owner can read.
A secret does not appear in a log, in an audit event, in a metric or in an answer of the gateway.
The one exception is the minted token in the answer of the token exchange: it goes to the member that proved possession of both keys, and to nobody else.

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

### 4.11 The token exchange

A listed issuer signs a token pair: the access token and the ID token of one token response.
The access token of a listed issuer is not a connection token.
Its type is not `at+jwt`, and it names no key.
The exchange turns a token pair and two proofs of possession into a minted token.
The exchange is the path `/v1/token` with the method `POST`.
If `TOKEN_EXCHANGE_ISSUERS` is absent, the path is an unknown path and the gateway answers with status 404.
Thus a gateway without that setting has no exchange.

The request has this wire format:

- The header `Authorization` carries the access token after the scheme `DPoP`.
- The header `DPoP` carries the signature proof.
- The body is a JSON object with exactly the keys `id_token`, `binding_proof` and optionally `device_id` and `purpose`.
- A `device_id` that is absent or null asks for a token of a service.
- The key `purpose` is absent for a connection token.
  Its only value is `device_registration`, which asks for a registration token and needs a `device_id` that holds no `/`.

The binding proof is a JSON Web Token with the type `dpop+jwt` that the bound key signs.
Its header carries the public key of the bound key, whose key thumbprint is the key thumbprint of the bound key.
Its payload carries the claims `htm`, `htu`, `iat`, `jti`, `ath` and `signature_jkt`.
The `htm` claim is `POST`, the `htu` claim is the URL of the exchange at the public origin of the gateway without its query, and the `ath` claim is the base64url of the SHA-256 hash of the access token.
The `signature_jkt` claim is the key thumbprint of the Ed25519 signature key of the member.

The signature proof is an ordinary proof of possession that the signature key signs.
It has the type `dpop+jwt` and the claims `htm`, `htu`, `iat`, `jti` and `ath` for the exchange.
The gateway checks it with the check of the proof of possession of a request (SES-19 to SES-21), against the key thumbprint `signature_jkt`.

The gateway checks a request in this order, and it stops at the first failed check:

1. It checks the access token against the listed issuer of its `iss` claim, and then the ID token against the same issuer.
   The check of the access token covers the signature, the algorithm, the type, the issuer, the audience, the scope, the lifetime and the validity times.
   The check of the ID token covers the type, the signature, the algorithm, the issuer, the audience, the lifetime and the validity times.
   The type of an ID token is exactly `dpop+id_token`.
   An ID token has no `scope` claim, so the scope check applies to the access token.
2. It reads the `cnf` claim of the ID token and takes the key thumbprint of the bound key.
   The claim may hold a `jwk`, a `jkt` or both for the same key.
   A `jwk` gives the key thumbprint of its key, and a `jkt` is the key thumbprint that the issuer asserted.
   A `jkt` alone is accepted, and the key of the binding proof must have that key thumbprint.
   A `jwk` and a `jkt` of different keys are an unsupported binding key, and a `cnf` claim with neither member is an unbound token.
3. It compares the `jti` claims of the two tokens and then their `sub` claims.
   A token without a `jti` claim is refused.
4. It checks the binding proof with the bound key, and then the signature proof against the key thumbprint `signature_jkt`.
5. It checks the rate limit of the account, the revocation of the account, and then the device or the service.
   For the purpose `device_registration` the device need not be registered.
6. It mints the token: a connection token, or a registration token for the purpose `device_registration`.
   A token pair that was valid at its check and expires while the gateway handles the request is refused like an expired access token, with status 401 and the title `Invalid access token`, and the gateway mints nothing.

The answer of a successful exchange has status 200 and the header `Cache-Control: no-store`.
Its body is a JSON object with the keys `access_token`, `token_type` and `expires_in`.
The `access_token` is the minted token: a connection token, or a registration token for the purpose `device_registration`.
The `token_type` is `DPoP`, and `expires_in` is the number of seconds until the minted token expires.

The connection token of the exchange has the type `at+jwt`, and its `cnf.jkt` claim is the key thumbprint of the signature key.
The gateway signs it with a key that lives only in the memory of the process, and its issuer is the public origin of the gateway, `PUBLIC_ORIGIN`.
It passes the same checks as a connection token of the token issuer, and the gateway accepts it wherever it accepts a connection token of the token issuer.
The key is gone when the process stops, so every minted token of an earlier process is void.

The first registration of a device has no connection token: the exchange needs a registered device, and `POST /v1/devices` needs a connection token.
A request with the purpose `device_registration` breaks that circle.
It carries the same tokens and the same proofs as a normal exchange, and it passes the same checks in the same order.
Only the last check differs: the `device_id` of the request need not be registered.
The gateway then mints a registration token:

- Its scope is exactly `device_registration`, and it never contains the configured scope.
- It carries the claim `device_id` with the device identifier of the request.
- Its `cnf.jkt` claim is the key thumbprint of the signature key.
- Its lifetime is at most 60 seconds, and it expires no later than the earlier expiry of the two tokens of the pair.
- It is void after a restart of the gateway, like every minted token.

Only the path `POST /v1/devices` accepts a registration token, with a proof of possession as usual, and only for the `device_id` of its claim.
A session and every other route refuse it, because its scope does not contain the configured scope.
After the registration the client makes the normal exchange and gets its connection token.
Another value of `purpose`, or the purpose `device_registration` without a `device_id` or with a `device_id` that holds a `/`, is an invalid exchange request.

The setting `token_types` of a listed issuer is the allowlist of the type `typ` of the access token at the exchange.
Its default is `["at+jwt"]`.
It applies only at the exchange, and only together with the `cnf` claim of the ID token and both proofs.
A session and a route accept only the type `at+jwt` (SES-9), whatever `token_types` holds.

Table 3 gives every refusal of the exchange.
An error answer of the exchange holds no token, no claim, no proof and no key.

Table 3: The refusals of the exchange

| Status | Title | Reason |
| --- | --- | --- |
| 404 | `Not Found` | `TOKEN_EXCHANGE_ISSUERS` is absent, so the path is an unknown path (GTW-33). |
| 400 | `Invalid exchange request` | The body is not a JSON object with exactly the keys `id_token` and `binding_proof` and optionally `device_id` and `purpose`, or `purpose` holds another value than `device_registration`, or `purpose` is `device_registration` and the body has no `device_id` or its `device_id` holds a `/`. |
| 401 | `Invalid access token` | The access token is absent or fails a check against the listed issuer, or the token pair expires while the gateway handles the request. The detail of that last reason is `The token pair has expired.` |
| 401 | `Invalid ID token` | The ID token fails a check against the listed issuer, or its type is not `dpop+id_token`. |
| 401 | `Unbound token` | The ID token has no `cnf` claim, or its `cnf` claim holds neither a `jwk` nor a `jkt`. |
| 401 | `Unsupported binding key` | The `cnf` claim of the ID token holds a `jwk` that is not a public key of a supported type, a `jkt` that is not a key thumbprint, or a `jwk` and a `jkt` of different keys. |
| 401 | `Unpaired tokens` | A token of the pair has no `jti` claim, or the two `jti` claims differ. |
| 401 | `Subject mismatch` | The `sub` claims of the two tokens differ. |
| 401 | `Invalid binding proof` | The binding proof is absent or fails a check. |
| 401 | `Invalid signature proof` | The signature proof is absent or fails a check, or its key does not have the key thumbprint `signature_jkt`. |
| 403 | `Account revoked` | The account of the pair is revoked. |
| 403 | `Device not permitted` | The request has no `purpose`, and its `device_id` names a device that is not registered to the account of the pair or names a notifier. |
| 403 | `Service not permitted` | The request has no `device_id` and no rule of the publish policy names the subject of the pair. |
| 429 | `Too Many Requests` | The account of the pair exceeds `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE` in one minute. |
| 503 | `Issuer unavailable` | The keys of the listed issuer cannot be read. |
| 500 | `Internal Server Error` | A store of the gateway cannot tell whether the account of the pair is revoked or whether the device is a client device of the account. The gateway mints no token. |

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
- **GTW-85** On a stop signal, the gateway must finish each session frame that it began to handle before it stops.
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

### The token exchange

- **GTW-43** The gateway must read the issuers of the exchange from the setting `TOKEN_EXCHANGE_ISSUERS`, a JSON list of objects with the keys `issuer`, `audience` and optionally `token_types`.
- **GTW-44** If `TOKEN_EXCHANGE_ISSUERS` is absent, the gateway must answer the path `/v1/token` with status 404.
- **GTW-45** If `TOKEN_EXCHANGE_ISSUERS` is not valid, the gateway must refuse to start.
- **GTW-46** The gateway must read the maximum number of exchange requests per account and minute from the setting `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE`, whose default is 10.
- **GTW-47** The gateway must accept the exchange only at the path `/v1/token` with the method `POST`.
- **GTW-48** The gateway must answer an exchange request with status 400 and the title `Invalid exchange request` if its body is not a JSON object with exactly the keys `id_token` and `binding_proof` and optionally `device_id` and `purpose`.
- **GTW-49** The gateway must read the access token of an exchange request from the `Authorization` header after the scheme `DPoP`.
- **GTW-50** The gateway must check the access token of an exchange request against the listed issuer of its `iss` claim: signature, algorithm, type, issuer, audience, scope, lifetime and validity times. It must answer with status 401 and the title `Invalid access token` if the token pair expires while the gateway handles the request.
- **GTW-51** The gateway must check that the scope of the access token of an exchange request contains the configured scope.
- **GTW-52** The gateway must accept at the exchange only a type `typ` of the access token that the `token_types` of the listed issuer names, whose default is `["at+jwt"]`.
- **GTW-53** The gateway must check the ID token of an exchange request against the listed issuer of the access token: the type `dpop+id_token`, signature, algorithm, issuer, audience, lifetime and validity times.
- **GTW-54** If the keys of the listed issuer cannot be read, the gateway must answer an exchange request with status 503 and the title `Issuer unavailable`.
- **GTW-55** The gateway must answer an exchange request with status 401 and the title `Unbound token` if the ID token has no `cnf` claim or if its `cnf` claim holds neither a `jwk` nor a `jkt`.
- **GTW-56** The gateway must accept at the exchange a `cnf` claim of the ID token that holds a `jkt` alone or a `jwk` and a `jkt` of the same key, and it must answer an exchange request with status 401 and the title `Unsupported binding key` if the `cnf` claim holds a `jwk` that is not a public key of a supported type, a `jkt` that is not a key thumbprint, or a `jwk` and a `jkt` of different keys.
- **GTW-57** The gateway must answer an exchange request with status 401 and the title `Unpaired tokens` if a token of the pair has no `jti` claim or if the two `jti` claims differ.
- **GTW-58** The gateway must answer an exchange request with status 401 and the title `Subject mismatch` if the `sub` claims of the two tokens differ.
- **GTW-59** The gateway must check the binding proof with the bound key of the ID token, and it must answer with status 401 and the title `Invalid binding proof` if the proof is absent or fails a check.
- **GTW-60** The gateway must check the signature proof with the check of the proof of possession of a request, against the key thumbprint `signature_jkt` of the binding proof, and it must answer with status 401 and the title `Invalid signature proof` if the proof is absent or fails a check.
- **GTW-61** The gateway must stop at the first failed check of the order of section 4.11 and answer with the reason of that check.
- **GTW-62** The gateway must answer an exchange request with status 429 and the title `Too Many Requests` if the account of the pair exceeds `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE` in one minute.
- **GTW-63** The gateway must answer an exchange request with status 403 and the title `Account revoked` if the account of the pair is revoked.
- **GTW-64** The gateway must answer an exchange request with status 403 and the title `Device not permitted` if the request has no `purpose` and its `device_id` names a device that is not registered to the account of the pair or names a notifier.
- **GTW-65** The gateway must answer an exchange request with status 403 and the title `Service not permitted` if the request has no `device_id` and no rule of the publish policy names the subject of the pair.
- **GTW-66** The gateway must answer a successful exchange with status 200, a JSON object with the keys `access_token`, `token_type` and `expires_in`, and the header `Cache-Control: no-store`.
- **GTW-67** The gateway must mint the connection token with a key that lives only in the memory of the process.
- **GTW-68** The gateway must bind the minted token to the signature key of the signature proof with the `cnf.jkt` claim of its key thumbprint.
- **GTW-69** The gateway must accept a connection token that it minted at the exchange wherever it accepts a connection token of the token issuer.
- **GTW-70** The gateway must refuse every minted token of an earlier process after a restart.
- **GTW-71** The gateway must not write a token, a claim, a proof, a key or a secret to a log or to an error answer.
- **GTW-72** If none of the settings `TOKEN_EXCHANGE_ISSUERS`, `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE`, `OIDC_SIGNIN_SCOPES` and `OIDC_SIGNIN_CODE_HASH_CLAIM` is set, the gateway must behave as a gateway without these settings.
- **GTW-73** If `TOKEN_EXCHANGE_ISSUERS` is set and `PUBLIC_ORIGIN` is absent, the gateway must refuse to start and print the name `PUBLIC_ORIGIN`.
- **GTW-74** If `TOKEN_EXCHANGE_ISSUERS` lists the `PUBLIC_ORIGIN` of the gateway as an issuer, the gateway must refuse to start.
- **GTW-75** The issuer of a minted token must be the `PUBLIC_ORIGIN` of the gateway.
- **GTW-76** The gateway must answer an exchange request with status 400 and the title `Invalid exchange request` if `purpose` holds another value than `device_registration`, or if `purpose` is `device_registration` and the body has no `device_id` or its `device_id` holds a `/`.
- **GTW-77** For an exchange request with `purpose` `device_registration`, the gateway must not require that the `device_id` is registered to the account of the pair.
- **GTW-78** For an exchange request with `purpose` `device_registration`, the gateway must mint a registration token whose scope is exactly `device_registration` and never contains the configured scope.
- **GTW-79** The registration token must carry the claim `device_id` with the device identifier of the request and the `cnf.jkt` claim of the key thumbprint of the signature key.
- **GTW-80** The lifetime of the registration token must be at most 60 seconds, and it must expire no later than the earlier expiry of the two tokens of the pair.
- **GTW-81** The gateway must accept a registration token only at the path `POST /v1/devices`, with a valid proof of possession, and only for the `device_id` of its claim.
- **GTW-82** The gateway must refuse a registration token at every route except `POST /v1/devices`.
- **GTW-83** If `TOKEN_EXCHANGE_ISSUERS` is set and `OIDC_SCOPE` is `device_registration`, the gateway must refuse to start.
- **GTW-84** The gateway must answer an exchange request with status 500 and the title `Internal Server Error`, and mint no token, if a store of the gateway cannot tell whether the account of the pair is revoked or whether the device is a client device of the account.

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
| GTW-85 | Send a commit in a session and send a stop signal during the commit. Start the gateway again. Make sure that each member gets the event of the commit. |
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
| GTW-43 | Start the gateway with `TOKEN_EXCHANGE_ISSUERS=[{"issuer":"https://issuer.test/","audience":"tukyr","token_types":["JWT"]}]`. Read the configuration. Make sure that it holds one issuer with its audience and its types. |
| GTW-44 | Start the gateway without `TOKEN_EXCHANGE_ISSUERS`. Send a `POST` request to `/v1/token`. Make sure that the answer has status 404. |
| GTW-45 | Start the gateway with `TOKEN_EXCHANGE_ISSUERS=not-json`. Make sure that the gateway does not start and the output names the setting `TOKEN_EXCHANGE_ISSUERS`. |
| GTW-46 | Start the gateway without `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE`. Read the configuration. Make sure that the limit is 10. Start the gateway with `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE=2`. Make sure that the limit is 2. |
| GTW-47 | Start the gateway with one listed issuer. Send a `GET` request to `/v1/token`. Make sure that the answer has status 405. |
| GTW-48 | Send an exchange request with the body `{"id_token":"a","binding_proof":"b","other":"c"}`. Make sure that the answer has status 400 and the title `Invalid exchange request`. Repeat with a body that is not JSON and with a body without `binding_proof`. Make sure that each answer has status 400. Send a request whose body has the key `purpose` with the value `device_registration`. Make sure that the gateway reads the request. |
| GTW-49 | Send an exchange request with the header `Authorization: Bearer <access token of the test issuer>`. Make sure that the answer has status 401 and the title `Invalid access token`. Send the same request with the scheme `DPoP`. Make sure that the gateway reads the access token. |
| GTW-50 | Send an exchange request whose access token has another issuer, another audience, another signature, an expired time or a lifetime of 2 hours. Make sure that each answer has status 401 and the title `Invalid access token`. Send an exchange request whose token pair is valid when the gateway checks it and expires before the gateway mints its token. Make sure that the answer has status 401 and the title `Invalid access token`. |
| GTW-51 | Send an exchange request whose access token has the scope `other.scope`. Make sure that the answer has status 401 and the title `Invalid access token`. |
| GTW-52 | Send an exchange request whose access token has the type `JWT` to an issuer without `token_types`. Make sure that the answer has status 401 and the title `Invalid access token`. Repeat with `token_types` `["JWT"]`. Make sure that the gateway accepts the access token. |
| GTW-53 | Send an exchange request whose ID token has the type `JWT`, another issuer, another audience, another signature, an expired time or a lifetime of 2 hours. Make sure that each answer has status 401 and the title `Invalid ID token`. |
| GTW-54 | Start the gateway with a listed issuer that does not answer. Send an exchange request. Make sure that the answer has status 503 and the title `Issuer unavailable`. |
| GTW-55 | Send an exchange request whose ID token has no `cnf` claim. Make sure that the answer has status 401 and the title `Unbound token`. Repeat with a `cnf` claim that holds neither a `jwk` nor a `jkt`. Make sure that the answer has status 401 and the title `Unbound token`. |
| GTW-56 | Send an exchange request whose ID token has a `cnf` claim with a key of a type that the gateway does not support. Make sure that the answer has status 401 and the title `Unsupported binding key`. Repeat with a `jkt` that is not a key thumbprint, and with a `jwk` and a `jkt` of different keys. Make sure that each answer has status 401 and the title `Unsupported binding key`. Send an exchange request whose ID token has a `cnf` claim with a `jkt` alone and whose binding proof is signed by the key of that key thumbprint. Make sure that the answer has status 200. Repeat with a binding proof of another key. Make sure that the answer has status 401 and the title `Invalid binding proof`. |
| GTW-57 | Send an exchange request whose access token has no `jti` claim. Make sure that the answer has status 401 and the title `Unpaired tokens`. Repeat with an ID token without `jti` and with an ID token that has another `jti`. |
| GTW-58 | Send an exchange request whose ID token has the subject `a2` and whose access token has the subject `a1`. Make sure that the answer has status 401 and the title `Subject mismatch`. |
| GTW-59 | Send an exchange request whose binding proof is signed by another key. Make sure that the answer has status 401 and the title `Invalid binding proof`. Repeat with a wrong `htm`, a wrong `htu`, a wrong `ath`, an `iat` of 61 seconds, a used `jti` and a proof without `signature_jkt`. |
| GTW-60 | Send an exchange request without a `DPoP` header. Make sure that the answer has status 401 and the title `Invalid signature proof`. Repeat with a signature proof of another key than `signature_jkt`, a wrong `htm`, a wrong `htu`, a wrong `ath`, an `iat` of 61 seconds and a used `jti`. |
| GTW-61 | Send an exchange request whose access token is expired and whose binding proof is signed by another key. Make sure that the answer has the title `Invalid access token`. Send an exchange request whose ID token has no `cnf` claim and whose signature proof is absent. Make sure that the answer has the title `Unbound token`. |
| GTW-62 | Start the gateway with `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE=2`. Send three valid exchange requests for account `a1` in one minute. Make sure that the third answer has status 429, the title `Too Many Requests` and the header `Retry-After`. Send a valid exchange request for account `a2`. Make sure that it succeeds. |
| GTW-63 | Revoke account `a1`. Send a valid exchange request for `a1`. Make sure that the answer has status 403 and the title `Account revoked`. |
| GTW-64 | Register device `d1` and notifier `n1` to account `a1`. Send an exchange request for `a1` with `device_id` `d2`. Make sure that the answer has status 403 and the title `Device not permitted`. Repeat with `device_id` `n1` and with `device_id` `d1`. Make sure that the answer for `n1` has status 403 and the answer for `d1` has status 200. |
| GTW-65 | Send an exchange request for subject `p1` without `device_id` and with an empty publish policy. Make sure that the answer has status 403 and the title `Service not permitted`. Repeat with a publish policy rule that names `p1`. Make sure that the answer has status 200. |
| GTW-66 | Send a valid exchange request. Make sure that the answer has status 200, the header `Cache-Control: no-store` and a JSON body with the keys `access_token`, `token_type` and `expires_in`, and that `token_type` is `DPoP`. |
| GTW-67 | Make an exchange, stop the gateway and read its data directory. Make sure that no file of the data directory holds a key that verifies the minted token. |
| GTW-68 | Make an exchange with a signature key. Decode the minted token. Make sure that its `cnf.jkt` claim is the key thumbprint of the public key of the signature key. Open a session with the minted token and a proof of possession of that key. Make sure that the session opens. Send a proof of another key. Make sure that the gateway refuses it. |
| GTW-69 | Make an exchange for a registered device. Send a device registration and a publish request with the minted token and a valid proof of possession. Make sure that the gateway accepts both. |
| GTW-70 | Make an exchange, restart the gateway and send a publish request with the minted token and a valid proof of possession. Make sure that the answer has status 401. |
| GTW-71 | Send exchange requests with the access token `token-marker-3`, the ID token `id-token-marker-3`, the proof `proof-marker-3` and the subject `subject-marker-3`, and make each one fail. Read the log and the answers. Make sure that no log line and no answer holds one of the markers. |
| GTW-72 | Run every test of the repository with none of the four settings in the environment. Make sure that every test passes and that a `POST` request to `/v1/token` gets status 404. |
| GTW-73 | Start the gateway with `TOKEN_EXCHANGE_ISSUERS` and without `PUBLIC_ORIGIN`. Make sure that the gateway does not start and the output names the setting `PUBLIC_ORIGIN`. |
| GTW-74 | Start the gateway with `PUBLIC_ORIGIN=https://gateway.example` and a `TOKEN_EXCHANGE_ISSUERS` whose issuer is `https://gateway.example`. Make sure that the gateway does not start. |
| GTW-75 | Make an exchange and decode the minted token. Make sure that its `iss` claim is the `PUBLIC_ORIGIN` of the gateway. |
| GTW-76 | Send an exchange request with `purpose` `other`. Make sure that the answer has status 400 and the title `Invalid exchange request`. Repeat with `purpose` `device_registration` and no `device_id`, and with `purpose` `device_registration` and a `device_id` that holds a `/`. Make sure that each answer has status 400 and the title `Invalid exchange request`. |
| GTW-77 | Send an exchange request for account `a1` with `device_id` `d9`, which is not registered, and `purpose` `device_registration`. Make sure that the answer has status 200. |
| GTW-78 | Make an exchange with `purpose` `device_registration`. Decode the registration token. Make sure that its `scope` claim is exactly `device_registration`. |
| GTW-79 | Make an exchange with `purpose` `device_registration` for `device_id` `d9` and a signature key. Decode the registration token. Make sure that its `device_id` claim is `d9` and that its `cnf.jkt` claim is the key thumbprint of the public key of the signature key. |
| GTW-80 | Make an exchange with `purpose` `device_registration` for a pair whose access token expires in 20 seconds and whose ID token expires in 10 seconds. Decode the registration token. Make sure that its lifetime is at most 60 seconds and that it expires no later than the ID token. |
| GTW-81 | Make an exchange with `purpose` `device_registration` for `device_id` `d9`. Send a device registration for `d9` with the registration token and a valid proof of possession. Make sure that the gateway registers `d9`. Send a device registration for `d10` with the same token. Make sure that the answer has status 403. Send a device registration for `d9` without a `DPoP` header. Make sure that the answer has status 401. |
| GTW-82 | Make an exchange with `purpose` `device_registration`. Send a publish request, a key package request and a device removal with the registration token and a valid proof of possession. Make sure that each answer has status 401. |
| GTW-83 | Start the gateway with `TOKEN_EXCHANGE_ISSUERS` and `OIDC_SCOPE=device_registration`. Make sure that the gateway does not start and the output names the setting `OIDC_SCOPE`. |
| GTW-84 | Make the record of the revocation of account `a1` unreadable and send a valid exchange request for `a1`. Make sure that the answer has status 500, the title `Internal Server Error` and no token. Repeat with an unreadable record of the device that the request names. Make sure that the answer has status 500 and the title `Internal Server Error`. |
