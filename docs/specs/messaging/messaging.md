# Messaging

Domain: messaging
Identifier: MSG

## 1. Purpose

This specification tells how a sender sends a message to a recipient and how the gateway gives it to the members of a group.
It gives the publish request, the publish frame, the channels, the publish policy, the grants and the topic settings.
It also gives the queue of pending events, the sequence numbers, the receipts, the push fallback and the rate limits.

## 2. Scope

This specification includes:

- the publish request of a service and the publish frame of a member
- the channels, the grants and the publish policy
- the topic settings of an account
- the queue of pending events for each member
- the delivery on a session, the receipts and the repeated delivery
- the push fallback, the idempotency key and the rate limits of sending

This specification does not include:

- the handshake, the heartbeat and the close codes. Session has them: SES-1 to SES-41.
- the key packages, the groups and the commits. Groups has them: GRP-1 to GRP-35.
- the registration of a device and the push payload. Push notifications has them: PSH-1 to PSH-23 and PSH-51 to PSH-52.
- the configuration, the logs and the answers of the gateway. Gateway has them: GTW-1 to GTW-42.
- the display of a push notification in the web app. Web app has it: WEB-37 to WEB-41.

## 3. Terms

| Term | Definition |
| --- | --- |
| account | An account is the identity that owns devices and receives messages. |
| application message | An application message is the encrypted message that a member sends in a group. |
| channel | A channel is the kind of group that carries a message: `device`, `service`, `conversation` or `chat`. |
| commit | A commit is the message that changes the members or the keys of a group. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| device | A device is a client installation that is registered to an account. |
| display text | A display text is the short clear text that a sender can give for a message so that a push notification shows it. |
| epoch | An epoch is the version of the keys of a group between two commits. |
| event number | An event number is the number that orders the group events of one group. |
| frame | A frame is one unit of data that a session carries in one direction. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| grant | A grant is the permission that lets a sender send messages to an account. |
| group | A group is the set of members that share one set of encryption keys. |
| group event | A group event is a commit, a welcome or an application message that the gateway sends in order. |
| idempotency key | An idempotency key is the identifier that a sender assigns to a message so that a repeated message creates one message. |
| member | A member is a client device or a service that belongs to a group. |
| message | A message is the unit of content that a sender sends to a recipient on a topic. |
| message alert | A message alert is the push notification that carries the message identifier, the topic and the sequence number of one message. |
| offline alert | An offline alert is the generic push notification that tells a device of an account that a message waits for the account. |
| pending event | A pending event is a group event that waits in the queue until its member sends a receipt or the gateway removes it. |
| publish policy | The publish policy is the configured rules that tell which service may publish to which account and topic. |
| push notification | A push notification is the notice that a provider shows on a device. |
| queue | The queue is the store of pending events, with one list for each member. |
| rate limit | A rate limit is the maximum number of operations in a time window. |
| receipt | A receipt is the frame that a member sends after it processes a group event. |
| recipient | A recipient is the account or the service that a message is sent to. |
| sender | The sender of a message is the member that sent it. |
| sequence number | A sequence number is the number that orders the messages of one group and topic. |
| service | A service is a server-side sender that publishes notifications to accounts under the publish policy. |
| session | A session is the WebSocket connection of one member, from its upgrade to its close. |
| topic | A topic is the name that separates the messages of a group into streams. |
| topic settings | Topic settings are the lifetime that an operator sets for one account and topic. |

## 4. Concepts

### 4.1 The message

A message has an identifier, a sender, a recipient, a channel, a group, a topic, a sequence number, an expiry time and an application message.
The application message is the encrypted content, and the gateway cannot read it.
A sender can give a display text for the push notification of the message.
The display text is clear text of at most 128 characters, and it is not the content of the message.

### 4.2 The publish request and the publish frame

A service sends a publish request with an HTTP `POST` request to the path `/v1/messages`.
A member sends a message with a `publish` frame on its session.
Both carry the recipient, the channel, the topic, the application message, the time to live, the display text and the idempotency key.
The channel `chat` is valid only in a `publish` frame, which then names a group in place of a recipient.
For an account, the member of a publish request over HTTP is a client device of the account of the connection token.
The gateway finds the device whose key package has the signature key of the `cnf.jkt` claim of the token.
A token whose `cnf.jkt` names no device of its account gets status 403.

### 4.3 The publish policy

The publish policy is a list of rules for services.
Each rule gives a service, an account pattern and a list of topics.
A rule with the account `*` permits every account, and a rule with the topic `*` permits every topic.
The gateway accepts a publish request of a service only if one rule permits the service, the account and the topic.
An empty policy permits no publish request.

### 4.4 The grants

A grant is the permission that lets a sender send messages to an account.
A client device can send to its own account at any time.
A client device can send to another account only if that account has granted it, or if that account has sent a message to it.
A client device can send to a service only if the account permits the service.
An account permits a service if the publish policy has a rule for it, or if the account has a grant for the service.
The gateway creates no permission for a service by itself.
Thus a reply to a service needs a rule or a grant, and a message from a service gives that service no new access.
An account sets a grant with an HTTP `PUT` request to the path `/v1/accounts/{account}/grants/{sender}`.
The request carries the connection token of the account or the key identifier of an operator credential in the `Authorization` header.
An accepted invite sets a grant too, as Identity and invites tells.
The account removes a grant with an HTTP `DELETE` request to the same path.
The account reads its grants with an HTTP `GET` request to the path `/v1/accounts/{account}/grants`.
Table 1 gives the states of a grant.

Table 1: The states of a grant

| State | Definition |
| --- | --- |
| `granted` | The account has given the sender the permission to send messages to it. |
| `replied` | The account has sent a message to the sender, and the sender can reply. |
| `revoked` | The account has taken the permission from the sender. |

A sender can send to an account if the state of its grant is `granted` or `replied`.
When the gateway accepts a message from an account to another account, it sets the grant that the recipient has for the sender to `replied`.
The state `replied` holds between two accounts, and a service keeps the rule or the grant that it has.

An account can block another account with an HTTP `PUT` request to the path `/v1/accounts/{account}/blocks/{sender}`.
It removes the block with an HTTP `DELETE` request to the same path.
A block changes no grant and no answer to the blocked sender, and it only stops the push notifications.
Thus the blocked sender cannot see the block.

### 4.5 Topic settings

Topic settings are the lifetime of one account and topic.
An operator sets them with an HTTP `PUT` request to the path `/v1/accounts/{account}/topics/{topic}`.
The request carries the key identifier of the operator credential in the `Authorization` header.
The body is a JSON object with the key `ttl_seconds`.
The account reads the settings of its topics with an HTTP `GET` request to the same path and its connection token.
The default lifetime is 24 hours, and the maximum lifetime is 7 days.
The lifetime of a message is the lifetime of its topic, or the shorter time to live that the sender gives.
The settings of the recipient account apply to each message.

### 4.6 The states of a pending event

Table 2 gives the states of a pending event.

Table 2: The states of a pending event

| State | Definition |
| --- | --- |
| `queued` | The event waits in the queue for its member. |
| `delivered` | The member sent a receipt, and the gateway removed the event from the queue. |
| `expired` | The gateway removed the event because the message expired or because no member needs it. |

### 4.7 The queue

The queue holds one list of pending events for each member.
When the gateway accepts a message, it adds one pending event for each member of the group.
A member that joins the group after the gateway accepts a message does not receive it.
The gateway keeps no copy of a message after its last pending event is gone.
Thus each member receives every message at least one time, in the order of the event numbers.

### 4.8 Delivery and receipts

The gateway sends the pending events of a member on its open session, in the order of the event numbers of each group.
The member processes an event and then sends a `receipt` frame with the keys `group_id` and `number`.
The gateway then removes the pending event of that member from the queue.
At most 32 events without a receipt are in flight on one session.
If a receipt does not arrive in 30 seconds, the gateway sends the event again.
Thus a member can receive one event more than one time, and it processes the event only one time.
Table 3 gives the keys of an `event` frame.

Table 3: The keys of an event frame

| Key | A message event | A commit or welcome event |
| --- | --- | --- |
| `group_id` | The group of the event. | The group of the event. |
| `number` | The event number. | The event number. |
| `kind` | `message` | `commit` or `welcome` |
| `epoch` | The epoch of the message. | The epoch of the commit. |
| `sender` | The member that sent the message. | The member that sent the commit. |
| `message_id` | The identifier of the message. | absent |
| `topic` | The topic of the message. | absent |
| `sequence` | The sequence number of the message. | absent |
| `message` | The base64url text of the application message. | absent |
| `payload` | absent | The commit or the welcome. |
| `expires_at` | The expiry time of the message. | absent |

### 4.9 Sequence numbers

Each group and topic has its own sequence numbers.
The numbers start at 1 and increase by 1 for each accepted message.
A gap in the sequence numbers of a topic shows a message that the queue no longer holds.

### 4.10 Push fallback

A device without an open session cannot receive a message on a session.
The gateway then requests a push notification for the message.
The gateway requests a message alert for a member of the group that has no session.
The gateway requests an offline alert for a device of the recipient account that is not a member of the group.
The gateway also requests a message alert if a receipt does not arrive in 30 seconds.
A device of the platform `none` receives no push notification.
Thus the delivery of a message stays inside its group, and the offline alert tells the account only that a message waits.
Refer to PSH-17 to PSH-23 and PSH-51 to PSH-52 of Push notifications for the sending of the push notification.

### 4.11 Idempotency

A sender can repeat a message after a network error.
The idempotency key makes the repeated message give the same message.
The gateway keeps each idempotency key of a sender for 1 hour.
The record of a key holds a digest of the application message and no copy of the message.
An idempotency key is a string of 1 to 128 printable characters.

### 4.12 The answers to a member

The gateway answers an accepted `publish` frame with a `published` frame.
The `published` frame carries the request identifier, the message identifier and the sequence number.
The gateway answers a rejected `publish` frame with an `error` frame, and the session stays open unless SES-37 of Session closes it.
The `error` frame carries the request identifier, a code and the status of the failed check.
Table 4 gives the codes of an error frame.

Table 4: The codes of an error frame

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | The frame or the message is not valid. |
| `unauthorized` | 401 | The connection token is absent or not valid. |
| `forbidden` | 403 | The sender has no permission, or the member is not in the group. |
| `not_found` | 404 | The recipient has no device. |
| `conflict` | 409 | The idempotency key, the epoch or the group is in conflict. |
| `too_large` | 413 | The application message or the body is too large. |
| `rate_limited` | 429 | The sender or the recipient exceeds a rate limit. |

A publish request that a member sends over HTTP gets the same status for the same check.

## 5. Requirements

### Publish requests

- **MSG-1** The gateway must accept a publish request only at the path `/v1/messages` with the method `POST`.
- **MSG-2** The gateway must answer a publish request without a valid connection token with status 401.
- **MSG-3** The gateway must answer a publish request of a service with status 403 if no rule permits it.
- **MSG-4** The gateway must answer a publish request with status 400 if its recipient, topic or channel is not valid.
- **MSG-5** The gateway must answer a valid publish request with status 202 and the keys `message_id` and `sequence`.
- **MSG-6** The gateway must give each message an identifier that is a UUID of version 7.
- **MSG-7** The gateway must answer a publish request with status 404 if the recipient is an account without a registered device.

### Channels and permissions

- **MSG-8** The gateway must reject a message of a service on a channel other than `service`.
- **MSG-9** The gateway must reject a device message on the channel `device` if the recipient is not its own account.
- **MSG-10** The gateway must reject a device message on the channel `conversation` if the recipient has no grant for its account.
- **MSG-11** The gateway must answer a publish request with status 409 if no unbroken group exists for its channel, sender and recipient.
- **MSG-12** The gateway must reject a message whose sender is not a member of the group of the message.
- **MSG-45** The gateway must reject a device message on the channel `service` if no rule or grant permits the service.
- **MSG-46** The gateway must not create a grant for a service when it accepts a message from that service.

### Grants

- **MSG-13** The gateway must accept a grant at the path `/v1/accounts/{account}/grants/{sender}` with the methods `PUT` and `DELETE`.
- **MSG-14** The gateway must answer a grant request without a valid credential of the account with status 401.
- **MSG-15** The gateway must answer the path `/v1/accounts/{account}/grants` with the grants of the account.
- **MSG-16** When the gateway accepts a message between two accounts, it must set the grant of the sender to `replied`.
- **MSG-48** The gateway must accept a block at the path `/v1/accounts/{account}/blocks/{sender}` with the methods `PUT` and `DELETE`.
- **MSG-49** The gateway must answer a block request without a valid credential of the account with status 401.
- **MSG-50** The gateway must send no push notification for an event of a sender that the recipient blocked.
- **MSG-51** The gateway must give a blocked sender the same answers as a sender without a block.

### Idempotency

- **MSG-17** If a sender repeats an idempotency key with the same application message, the gateway must return the first message identifier.
- **MSG-18** If a sender repeats an idempotency key with another application message, the gateway must answer with status 409.
- **MSG-19** The gateway must keep each idempotency key for 1 hour.

### Topic settings

- **MSG-20** The gateway must accept topic settings at the path `/v1/accounts/{account}/topics/{topic}` with the methods `PUT` and `GET`.
- **MSG-21** The gateway must answer a `PUT` request for topic settings without a valid operator credential with status 401.
- **MSG-22** The gateway must answer a topic settings request with status 400 if the lifetime exceeds 7 days.
- **MSG-23** For a topic without settings, the gateway must use a lifetime of 24 hours.
- **MSG-24** The lifetime of a message must be the shorter of the lifetime of its topic and the time to live.

### Sequence numbers and the queue

- **MSG-25** The gateway must give each accepted message the next sequence number of its group and topic.
- **MSG-26** The gateway must add one pending event to the queue for each member of the group.
- **MSG-27** The gateway must not add a pending event for a member that joins after the gateway accepts the message.
- **MSG-28** The gateway must keep a pending event in the queue until the member sends a receipt or the message expires.
- **MSG-29** When a message expires, the gateway must remove its pending events from the queue.
- **MSG-30** The gateway must not send a push notification for an expired message.

### Delivery on a session

- **MSG-31** The gateway must send the pending events of a member on its session in event number order for each group.
- **MSG-32** The gateway must send each group event in an `event` frame with the keys of table 3.
- **MSG-33** The gateway must not send more than 32 events without a receipt on one session.
- **MSG-34** The member must send a `receipt` frame with the keys `group_id` and `number` after it processes the event.
- **MSG-35** When the gateway receives a receipt, it must remove the pending event of that member from the queue.
- **MSG-36** The gateway must send a pending event again if its receipt does not arrive in 30 seconds.

### Push fallback

- **MSG-37** For each new message, the gateway must request a message alert for every member of the group without a session.
- **MSG-38** For each new message, the gateway must request an offline alert for every device of the recipient outside the group.
- **MSG-47** If a receipt does not arrive in 30 seconds, the gateway must request a message alert for the message.

### Rate limits of sending

- **MSG-39** The gateway must answer a publish request with status 429 if its sender sends more than 120 publish requests per minute.

### The publish frame of a member

- **MSG-40** The gateway must use the member of the session as the sender of a `publish` frame.
- **MSG-41** The gateway must answer an accepted `publish` frame with a `published` frame.
- **MSG-42** The `published` frame must carry the request identifier, the message identifier and the sequence number.
- **MSG-43** The gateway must answer a rejected `publish` frame with an `error` frame and keep the session open.
- **MSG-44** The `error` frame must carry the request identifier, a code and the status of the failed check.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| MSG-1, MSG-2 | Send a `GET` request to `/v1/messages`. Make sure that the gateway answers with status 405. Send a publish request without an `Authorization` header. Make sure that the gateway answers with status 401. |
| MSG-3 | Configure a rule for service `p1`, account `a1` and topic `alerts`. Send a publish request from `p1` to account `a2`. Make sure that the gateway answers with status 403. Start the gateway with an empty publish policy and send a publish request from a service with a valid token. Make sure that the gateway answers with status 403. |
| MSG-4 | Send a publish request with the topic `Alerts!`. Make sure that the gateway answers with status 400. Send a publish request with the channel `room`. Make sure that the gateway answers with status 400. |
| MSG-5, MSG-6 | Send a valid publish request to account `a1` on topic `alerts`. Make sure that the answer has status 202, the key `message_id` holds a UUID of version 7 and the key `sequence` holds 1. |
| MSG-7 | Send a publish request to account `a2`, which has no registered device. Make sure that the gateway answers with status 404. |
| MSG-8 | Send a publish request from service `p1` on the channel `device`. Make sure that the gateway answers with status 403. |
| MSG-9 | Send a publish request from device `d1` of account `a1` on the channel `device` to account `a2`. Make sure that the gateway answers with status 403. |
| MSG-10 | Send a publish request from device `d1` of account `a1` on the channel `conversation` to account `a2` without a grant. Make sure that the gateway answers with status 403. |
| MSG-11 | Send a publish request on the channel `service` for a service without a group with account `a1`. Make sure that the gateway answers with status 409. |
| MSG-12 | Send a `publish` frame for the device group of `a1` from the session of device `d2` of account `a2`. Make sure that the gateway answers with an `error` frame with the code `forbidden`. |
| MSG-45 | Send a publish request from device `d1` of account `a1` on the channel `service` to service `p1` without a rule and without a grant. Make sure that the gateway answers with status 403. |
| MSG-46 | Let service `p1` publish a message to account `a1` under a rule. Read the grants of `a1`. Make sure that `a1` holds no grant for `p1` and that a publish request from `d1` to `p1` without a rule gets status 403. |
| MSG-13, MSG-14, MSG-15 | Send a `PUT` request to `/v1/accounts/a1/grants/a2` with the token of `a1`. Make sure that the answer has status 200. Send a `GET` request to `/v1/accounts/a1/grants`. Make sure that the answer holds the grant of `a2` with the state `granted`. Send the `PUT` request without a credential. Make sure that the answer has status 401. Send a `DELETE` request to the same path. Make sure that the grant is gone. |
| MSG-16 | Send a publish request from device `d1` of account `a1` to account `a2` with a grant. Read the grants of `a2`. Make sure that the grant of `a1` has the state `replied`. |
| MSG-48, MSG-49 | Send a `PUT` and a `DELETE` request to `/v1/accounts/a1/blocks/a2` with the token of `a1`. Make sure that the statuses are 200 and 204. Send the requests with the token of `a2`. Make sure that the status is 401. |
| MSG-50, MSG-51 | Block `a2` as `a1`, close the session of `a1` and send a message of `a2`. Make sure that the answer is the answer without a block, that the event waits for `a1`, and that the push service received no request. |
| MSG-17, MSG-18, MSG-19 | Send a publish request with the idempotency key `k1` and an application message. Send the same request again. Make sure that both answers hold the same `message_id`. Send the key `k1` with another application message. Make sure that the answer has status 409. Advance the clock by 1 hour, send the first request again and make sure that the answer holds a new `message_id`. |
| MSG-20, MSG-21 | Send a `PUT` request to `/v1/accounts/a1/topics/alerts` with a valid operator credential and the body `{"ttl_seconds":3600}`. Make sure that the answer has status 200. Send the same request without a credential. Make sure that the answer has status 401. |
| MSG-22 | Send a `PUT` request for topic settings with the body `{"ttl_seconds":604801}`. Make sure that the gateway answers with status 400. |
| MSG-23, MSG-24 | Publish a message on a topic without settings and read the `expires_at` of its `event` frame. Make sure that the expiry time is 24 hours after the acceptance. Publish a message with a time to live of 60 seconds on the same topic. Make sure that the expiry time is 60 seconds after the acceptance. |
| MSG-25 | Publish two messages on topic `alerts` in the device group of `a1`. Make sure that the sequence numbers are 1 and 2. |
| MSG-26 | Publish a message in a group with two members. Make sure that the queue holds one pending event for each member. |
| MSG-27 | Publish a message in the device group of `a1` with the member `d1`. Add device `d2` with a commit. Make sure that the queue of `d2` holds no pending event for the message. |
| MSG-28, MSG-29, MSG-30 | Publish a message with a time to live of 60 seconds to a device without a session. Advance the clock by 61 seconds. Make sure that the queue holds no pending event for the message and the test push service received no request. |
| MSG-31, MSG-32 | Publish a message in the device group of `a1`. Open a session for device `d1`. Make sure that the `event` frame has the keys of table 3 and the `message` value equals the application message of the publish request. |
| MSG-33 | Open a session for `d1` and send no receipt. Publish 33 messages in its group. Make sure that the session receives 32 `event` frames and the thirty third event stays in the queue. |
| MSG-34, MSG-35 | Publish a message to device `d1` and let `d1` send a `receipt` frame with the keys `group_id` and `number`. Make sure that the queue of `d1` holds no pending event for the message. |
| MSG-36 | Publish a message to device `d1` and send no receipt. Advance the clock by 31 seconds. Make sure that the session of `d1` receives the `event` frame a second time. |
| MSG-37 | Register device `d1` for account `a1` with the platform `webpush`, add `d1` to the device group of `a1` and open no session. Publish a message in the group. Make sure that the test push service receives one message alert with the message identifier, the topic and the sequence number. |
| MSG-38 | Register notifier `n1` for account `a1` with the platform `webpush`. Publish a message in the device group of `a1` whose only member is `d1`. Make sure that the test push service receives one offline alert for `n1` with the generic text and no topic. |
| MSG-47 | Open a session for device `d1`, publish a message in its group and send no receipt. Advance the clock by 31 seconds. Make sure that the test push service receives one message alert. |
| MSG-39 | Send 121 publish requests in one minute from one sender. Make sure that the last answer has status 429. |
| MSG-40, MSG-41, MSG-42 | Send a `publish` frame from the session of device `d1`. Make sure that the `published` frame carries the request identifier, the message identifier and the sequence number, and that the sender of the message is `d1`. |
| MSG-43, MSG-44 | Send a `publish` frame with an application message of the wrong epoch. Make sure that the gateway answers with an `error` frame that carries the request identifier, the code `conflict` and the status 409, and that the session stays open. |
