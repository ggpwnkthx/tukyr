# Push notifications

Domain: push
Identifier: PSH

## 1. Purpose

This specification tells how a device registers for push notifications and how the gateway sends a push notification to it.
It gives the device registration, the kinds of devices, the adapters of the platforms, the push payload, the results of a provider and the retries.
It also gives the representation of a web push subscription, the matching of a subscription and the checks of an endpoint.

## 2. Scope

This specification includes:

- the registration, the update and the removal of a device
- the kinds of devices and the isolation of a tokenless device
- the adapters for APNs, FCM and Web Push
- the push payload and the collapse of push notifications
- the results of a provider, the retries and the removal of an invalid device token
- the representation, the matching and the checks of a web push subscription

This specification does not include:

- the moment at which the gateway sends a push notification. Messaging has it: MSG-37, MSG-38 and MSG-47.
- the handshake and the frames of a session. Session has them: SES-1 to SES-45.
- the key packages and the groups of a device. Groups has them: GRP-1 to GRP-35.
- the credentials of the providers and the rules for logs. Gateway has them: GTW-1 to GTW-84.
- the display of a push notification in the web app. Web app has it: WEB-37 to WEB-41.
- the delivery of a push notification by a provider. No specification includes it.

## 3. Terms

| Term | Definition |
| --- | --- |
| account | An account is the identity that owns devices and receives messages. |
| adapter | An adapter is the gateway component that sends push notifications to one platform. |
| application message | An application message is the encrypted message that a member sends in a group. |
| client | A client is the application on a client device. |
| client device | A client device is a device that holds a signature key and can be a member of a group. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| device | A device is a client installation that is registered to an account. |
| device token | A device token is the identifier that a push provider assigns to one device. |
| display text | A display text is the short clear text that a sender can give for a message so that a push notification shows it. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| key package | A key package is the signed public key material that a member publishes so that a group can add it. |
| member | A member is a client device or a service that belongs to a group. |
| message | A message is the unit of content that a sender sends to a recipient on a topic. |
| message alert | A message alert is the push notification that carries the message identifier, the topic and the sequence number of one message. |
| notifier | A notifier is a device that receives push notifications and holds no key. |
| offline alert | An offline alert is the generic push notification that tells a device of an account that a message waits for the account. |
| pending event | A pending event is a group event that waits in the queue until its member sends a receipt or the gateway removes it. |
| platform | A platform is the push service family of a device, for example APNs, FCM or Web Push. |
| provider | A provider is the push service of a platform that delivers push notifications to devices. |
| push notification | A push notification is the notice that a provider shows on a device. |
| push payload | A push payload is the data that the gateway sends to a provider for one push notification. |
| queue | The queue is the store of pending events, with one list for each member. |
| recipient | A recipient is the account or the service that a message is sent to. |
| registration token | A registration token is the token that the token exchange mints for the first registration of a device. Its scope is `device_registration`. |
| sequence number | A sequence number is the number that orders the messages of one group and topic. |
| tokenless device | A tokenless device is a device of the platform `none` that has no device token. |
| topic | A topic is the name that separates the messages of a group into streams. |
| VAPID | VAPID is the standard that identifies the sender of a Web Push notification with a key pair. |
| web push subscription | A web push subscription is the endpoint URL and the keys that a browser gives for push notifications. |

## 4. Concepts

### 4.1 Device registration

A client registers its device with an HTTP `POST` request to the path `/v1/devices`.
The request carries the connection token in the `Authorization` header.
The body is a JSON object with the keys `device_id`, `platform` and `token`.
A client device also sends the key `key_packages` with its key packages.
The platform is `apns`, `fcm`, `webpush` or `none`.
A device of the platform `none` sends no token.
The gateway removes a device with an HTTP `DELETE` request to the path `/v1/devices/{device_id}`.
The gateway stores every device token in encrypted form.

The first registration of a device carries a registration token instead of a connection token.
The gateway accepts a registration token only with a valid proof of possession, and only for the device identifier of its `device_id` claim.
A registration token opens no session and passes no other route.

### 4.2 The kinds of devices

Table 1 gives the kinds of devices.

Table 1: The kinds of devices

| Kind | Key packages | Session | Group | Push notification |
| --- | --- | --- | --- | --- |
| `client` | The registration carries key packages. | It can open a session. | It can be a member of a group. | It receives one through the adapter of its platform, and none on the platform `none`. |
| `notifier` | The registration carries no key package. | It cannot open a session. | It belongs to no group. | It receives one through the adapter of its platform. |
| `notifier` of the platform `none` | The registration carries no key package and no token. | It cannot open a session. | It belongs to no group. | It receives none. |

A notifier holds no key, opens no session and belongs to no group.
The page of the web app registers a notifier.
A tokenless device is a client device or a notifier of the platform `none`.
Thus a person who permits no push notification can still exchange messages.
The key packages of a registration only tell the kind of the device.
A member can take a key package only after its device publishes it, as Groups tells.

### 4.3 Tokenless devices

A tokenless device has no device token, and the gateway cannot send a push notification to it.
The gateway keeps a tokenless device in the record of its account, because the account owns it.
The isolation of a tokenless device has three parts:

- The registration of a tokenless device replaces no device token of another device.
- The registration of a tokenless device removes no device of another account.
- The record of a tokenless device holds no device token.

Thus a missing token never matches a device of another account, and a device without a token never receives a push notification.

### 4.4 The adapters and the two kinds of push notification

An adapter sends the push notifications of one platform.
The gateway sends a push notification only through the adapter of the platform of the device.
The gateway sends two kinds of push notification:

- A message alert tells a member of the group of a message that the message waits for it.
- An offline alert tells a device of the account that a message waits for the account.

The payload of a message alert carries the message identifier, the topic, the sequence number and a display text.
The payload of an offline alert carries a generic text and no message identifier, no topic and no sequence number.
Thus an offline alert names no group and no message, and it cannot show the content of a message.
No payload carries an application message or the content of the message.
If the message has no display text, the gateway uses a generic text in the message alert.
The gateway sends one message alert for the newest pending message of each device and topic.
The gateway sends no offline alert to a member of the group of the message.

### 4.5 The results of a provider and the retries

The result of a push notification is `sent`, `rejected` or `unknown`.
A rejected answer has a reason: `unregistered`, `rate_limited`, `rejected` or `error`.
The reason `unregistered` removes the registration of the device, because the provider no longer knows it.
The gateway sends no push notification again after the reason `rejected`.
If the result is `unknown` or the reason is `error`, the gateway tries again after 1, 2, 4, 8 and 16 seconds.
The gateway stops after the fifth retry.
If the reason is `rate_limited`, the gateway waits for the time of the `Retry-After` header of the answer.
Table 2 gives the result and the reason for each answer of a Web Push provider.

Table 2: The results of a Web Push answer

| Answer of the provider | Result | Reason |
| --- | --- | --- |
| status 200 to 299 | `sent` | none |
| status 404 or 410 | `rejected` | `unregistered` |
| status 429 | `rejected` | `rate_limited` |
| status 400, 401, 403, 405 or 413 | `rejected` | `rejected` |
| status 500 to 599 | `rejected` | `error` |
| another status | `rejected` | `rejected` |
| no answer | `unknown` | none |

### 4.6 The representation of a web push subscription

A web push subscription is the endpoint URL and the keys that a browser gives for push notifications.
The browser gives an object with the key `endpoint`, the key `expirationTime` and the key `keys`.
The `keys` object holds the base64url text of the public key `p256dh` and of the secret `auth`.
The `p256dh` key is 65 bytes and the `auth` secret is at least 16 bytes.
The gateway stores the subscription as the device token of a device of the platform `webpush`.
The device token of such a device is the JSON text of the `endpoint` and the `keys` object of the subscription.
The gateway keeps the key `expirationTime` when the browser sends it.

### 4.7 The matching of a subscription to a device

The gateway matches a registration to a device by the device identifier of the registration.
A registration with a known device identifier replaces the subscription of that device, and the answer has status 200.
A registration with a new device identifier creates a device, and the answer has status 201.
A subscription whose endpoint is already the token of a device of another account removes that device from the other account.
Thus one endpoint belongs to one device of one account, and the browser cannot keep a stale device of another account alive.

### 4.8 The checks of a web push endpoint

A web push endpoint comes from the client, and the gateway sends a request to it.
The gateway checks the endpoint itself.
The check has four parts:

- The scheme of the endpoint is `https`.
- The host of the endpoint is in the configured allowlist.
- The host of the endpoint is a name and not an IP address.
- No address to which the host resolves is a private, loopback or link-local address.

An entry of the allowlist is a host name or a pattern that starts with `*.`.
For an iPhone the allowlist holds `*.push.apple.com`.
The gateway runs the check when a device registers and again before each send.
The second check finds a host that resolves to another address after the registration.
If the check fails before a send, the gateway sends no request and records the result `unknown`.
The gateway then tries again, and each attempt runs the check again.
The device stays registered.

### 4.9 The Web Push request

The Web Push adapter sends one request to the endpoint of the subscription for each push notification.
The adapter encrypts the payload with the keys of the subscription and signs the request with the VAPID private key.
The gateway gives the adapter the time to live, the urgency and the collapse identifier.
The time to live is the number of whole seconds until the expiry time of the message, and it is never below 0.
The urgency is `high`, so that the provider delivers the push notification immediately.
The collapse identifier is the `Topic` header, and Web Push accepts at most 32 characters from `[A-Za-z0-9_-]`.
If the topic does not fit, the gateway sends no `Topic` header.
The push payload is at most 3993 bytes before the encryption.
A request with no activity on its connection for 10 seconds ends, and the gateway records the result `unknown`.

### 4.10 Simulated and real checks

A test uses a test push service on the local machine.
The test push service records each request and answers with the status that the test chooses.
Thus a test shows the payload, the headers, the retries and the results without a real provider.
A real provider, a real browser subscription and an iPhone need a person.
A test device is valid when its registration has a device identifier, a platform and a token that the checks accept.
A valid web push subscription has an `https` endpoint on a host of the allowlist, a `p256dh` key of 65 bytes and an `auth` secret of 16 bytes.
Thus a fixture of a valid device can be used in every test that registers a device.

## 5. Requirements

### Device registration

- **PSH-1** The gateway must accept a device registration only at the path `/v1/devices` with the method `POST`.
- **PSH-2** The gateway must answer a device registration without a valid connection token or a valid registration token with status 401.
- **PSH-3** The gateway must answer a device registration with status 400 if its device identifier, platform or token is not valid.
- **PSH-4** The gateway must answer a new device registration with status 201 and a known device registration with status 200.
- **PSH-5** If a client registers a known device identifier again, the gateway must replace the token of the device.
- **PSH-6** If a device token is registered to another account, the gateway must remove the device from that account.
- **PSH-7** The gateway must accept a device removal only at the path `/v1/devices/{device_id}` with the method `DELETE`.
- **PSH-8** The gateway must answer a device removal for an unknown device with status 404.
- **PSH-9** The gateway must remove the pending events of a device that is removed or changes its account.
- **PSH-10** The gateway must answer a device registration with the kind `client` if it carries key packages and `notifier` otherwise.
- **PSH-11** The gateway must store every device token in encrypted form.
- **PSH-12** The gateway must answer a device registration with status 400 if its platform has no configured adapter.
- **PSH-53** The gateway must accept a registration token at `POST /v1/devices` only with a valid proof of possession and only for the device identifier of its `device_id` claim, and it must answer a registration for another device identifier with status 403.

### Tokenless devices

- **PSH-13** The gateway must accept a device registration with the platform `none` and no token.
- **PSH-54** The gateway must accept key packages in a registration with the platform `none` and answer the kind `client`.
- **PSH-14** The gateway must not send a push notification to a tokenless device.
- **PSH-15** A registration of a tokenless device must not remove or replace a device of another account.
- **PSH-16** The record of a tokenless device must hold no device token.

### The push payload

- **PSH-17** The gateway must send a push notification only through the adapter of the platform of the device.
- **PSH-18** A message alert payload must hold the message identifier, the topic, the sequence number and a display text.
- **PSH-19** The push payload must not contain the application message or the content of the message.
- **PSH-20** The gateway must send one message alert for the newest pending message of each device and topic.
- **PSH-21** The gateway must reject a display text that is longer than 128 characters.
- **PSH-22** If the message has no display text, the gateway must use a generic text in the message alert.
- **PSH-23** The gateway must not send a push notification to a device of a revoked account.
- **PSH-51** An offline alert payload must hold a generic text and no message identifier, topic or sequence number.
- **PSH-52** The gateway must not send an offline alert to a member of the group of the message.

### The results of a provider and the retries

- **PSH-24** The gateway must record the result and the reason of an answer as table 2 gives them.
- **PSH-25** If a provider answers with the reason `unregistered`, the gateway must remove the registration of the device.
- **PSH-26** The gateway must not send a push notification again after the reason `rejected`.
- **PSH-27** If the result is `unknown` or the reason is `error`, the gateway must try again after 1, 2, 4, 8 and 16 seconds.
- **PSH-28** The gateway must stop after the fifth retry for one push notification.
- **PSH-29** If a provider answers with the reason `rate_limited`, the gateway must wait for the time of its `Retry-After` header.

### Web Push subscriptions

- **PSH-30** The gateway must store the device token of a web push device as the `endpoint` and the `keys` object of the subscription.
- **PSH-31** The gateway must reject a web push subscription without `endpoint`, a `p256dh` of 65 bytes or an `auth` of at least 16 bytes.
- **PSH-32** The gateway must accept a web push subscription that carries the key `expirationTime`.
- **PSH-33** The gateway must match a registration to a device by its device identifier.
- **PSH-34** If an endpoint is registered to another account, the gateway must remove the device of that account.
- **PSH-35** The gateway must reject a web push subscription whose endpoint scheme is not `https`.
- **PSH-36** The gateway must reject a web push subscription whose endpoint host is not in the configured allowlist.
- **PSH-37** The gateway must reject a web push subscription whose endpoint host is an IP address.
- **PSH-38** The gateway must reject a web push subscription whose endpoint resolves to a private, loopback or link-local address.
- **PSH-39** The gateway must check the endpoint of a web push device again before each send.
- **PSH-40** If the endpoint check fails before a send, the gateway must record the result `unknown` and send no request.

### Web Push requests

- **PSH-41** The gateway must encrypt the payload of a Web Push notification with the keys of the subscription.
- **PSH-42** The gateway must not send a Web Push payload that is larger than 3993 bytes before encryption.
- **PSH-43** The gateway must send the `TTL` header of a Web Push notification as the seconds until its message expires.
- **PSH-44** The gateway must send the `Urgency` header `high` with every Web Push notification.
- **PSH-45** The gateway must end a Web Push request that is inactive for 10 seconds.
- **PSH-46** The gateway must send the topic of a message alert as the collapse identifier when it fits the provider.
- **PSH-47** If a topic does not match `[A-Za-z0-9_-]{1,32}`, the gateway must send a message alert without a `Topic` header.
- **PSH-48** The gateway must stop at start if the VAPID subject, public key or private key is not valid.

### The adapters of the other platforms

- **PSH-49** The gateway must send an APNs notification with the header `apns-collapse-id` and the device token.
- **PSH-50** The gateway must send an FCM notification with the registration token of the device.

## 6. Verification

In a procedure, a web push subscription is a token with the `endpoint` of the procedure and a valid `keys` object.

| Requirement | Procedure |
| --- | --- |
| PSH-1, PSH-2 | Send a `GET` request to `/v1/devices`. Make sure that the gateway answers with status 405. Send a registration to `/v1/devices` without an `Authorization` header. Make sure that the gateway answers with status 401. Send a registration with a connection token whose proof of possession is absent. Make sure that the gateway answers with status 401. |
| PSH-3 | Send a device registration with the platform `sms`. Make sure that the gateway answers with status 400. |
| PSH-4, PSH-5 | Register device `d1` for account `a1`. Register device `d1` for account `a1` again with another token. Make sure that the first answer has status 201, the second answer has status 200 and the record of `d1` holds the second token. |
| PSH-6 | Register device `d1` for account `a1` with the token `t1`. Register device `d2` for account `a2` with the token `t1`. Make sure that the record of `a1` holds no device `d1`. |
| PSH-7, PSH-8, PSH-9 | Register device `d1` for account `a1` and publish a message to `a1` without a session of `d1`. Send a `DELETE` request to `/v1/devices/d1`. Make sure that the answer has status 200 and the queue holds no pending event of `d1`. Send the `DELETE` request again. Make sure that the answer has status 404. Register device `d3` for account `a1` with the endpoint `https://push.test/e9` and publish a message to `a1`. Register device `d4` for account `a2` with the same endpoint. Make sure that the record of `a1` holds no device `d3` and the queue holds no pending event of `d3`. |
| PSH-10 | Register a device with key packages and a device without key packages. Make sure that the first answer holds the kind `client` and the second answer holds the kind `notifier`. |
| PSH-11 | Register a device with the token `token-marker-1`. Read the data directory of the gateway. Make sure that the stored bytes do not contain `token-marker-1`. |
| PSH-12 | Start the gateway without an adapter for the platform `fcm`. Register a device with the platform `fcm`. Make sure that the gateway answers with status 400. |
| PSH-13, PSH-16 | Register device `d1` for account `a1` with the platform `none` and no token. Make sure that the answer has status 201 and the record of `d1` holds no device token. |
| PSH-54 | Register device `d1` for account `a1` with the platform `none` and one key package. Make sure that the answer has the kind `client`, the record holds no device token and a session of `d1` opens. |
| PSH-14 | Register device `d1` for account `a1` with the platform `none`. Publish a message to `a1` without a session of `d1`. Make sure that the test push service receives no request. |
| PSH-15 | Register device `d1` for account `a1` with the platform `webpush` and a subscription. Register device `d2` for account `a2` with the platform `none` and no token. Make sure that the record of `a1` still holds device `d1` with its subscription. |
| PSH-17 | Register a device with the platform `webpush` and a device with the platform `none`. Publish a message to the account. Make sure that the test push service receives one request for the web push device. |
| PSH-18, PSH-19 | Publish a message with the display text `display-marker-3` to account `a1`. Read the payload of the message alert at the test push service. Make sure that the payload contains `display-marker-3`, the message identifier, the topic and the sequence number, and that it does not contain the application message. |
| PSH-20 | Publish two messages on topic `alerts` to a device without a session. Make sure that the test push service receives one message alert for the newest message. |
| PSH-21 | Send a publish request with a display text of 129 characters. Make sure that the gateway answers with status 400. |
| PSH-22 | Publish a message without a display text to account `a1`. Read the payload of the message alert at the test push service. Make sure that the payload contains the generic text of the gateway. |
| PSH-51, PSH-52 | Register notifier `n1` for account `a1` with the platform `webpush`, add client device `d1` to the device group of `a1` and open a session for `d1`. Publish a message in the group. Read the request for `n1` at the test push service. Make sure that its payload holds the generic text of the gateway and no message identifier, no topic and no sequence number. Make sure that the test push service receives no request for `d1`. |
| PSH-23 | Revoke account `a1`. Publish a message to `a1`. Make sure that the test push service receives no request. |
| PSH-25 | Configure the test push service to answer with status 410. Register a device with the platform `webpush` and publish a message. Make sure that the gateway removes the device. |
| PSH-26 | Configure the test push service to answer with status 403. Register a device with the platform `webpush` and publish a message. Advance the clock by 60 seconds. Make sure that the test push service receives no second request. |
| PSH-27, PSH-28 | Configure the test push service to answer with status 503. Register a device with the platform `webpush` and publish a message. Advance the clock and read the times of the requests. Make sure that the test push service receives six requests in total, at 0, 1, 3, 7, 15 and 31 seconds. |
| PSH-29 | Configure the test push service to answer with status 429 and the header `Retry-After: 20`. Publish a message to a web push device. Make sure that the gateway sends the request again after 20 seconds. |
| PSH-30, PSH-32 | Register a device with the platform `webpush` and a subscription that carries `expirationTime`. Read the record of the device. Make sure that the token holds the `endpoint` and the `keys` object of the subscription. |
| PSH-31 | Register a device with a subscription whose `p256dh` key has 64 bytes. Make sure that the gateway answers with status 400. Register a device with a subscription whose `auth` secret has 15 bytes. Make sure that the gateway answers with status 400. |
| PSH-33 | Register device `d1` for account `a1` with a subscription. Register device `d1` again with another endpoint. Make sure that the answer has status 200 and the record of `d1` holds the second endpoint. |
| PSH-34 | Register device `d1` for account `a1` with the endpoint `https://push.test/e1`. Register device `d2` for account `a2` with the same endpoint. Make sure that the record of `a1` holds no device `d1`. |
| PSH-35, PSH-36, PSH-37 | Register a device with the endpoint `http://push.test/e1`. Make sure that the gateway answers with status 400. Start the gateway with an allowlist without the host `push.test` and register a device with the endpoint `https://push.test/e1`. Make sure that the gateway answers with status 400. Register a device with the endpoint `https://192.0.2.1/e1`. Make sure that the gateway answers with status 400. |
| PSH-38 | Configure the host `push.test` to resolve to `127.0.0.1`. Register a device with the endpoint `https://push.test/e1`. Make sure that the gateway answers with status 400. |
| PSH-39, PSH-40 | Configure an allowlist with the host of the test push service. Register a device with the platform `webpush` and a subscription of that host. Start the gateway again with an allowlist without that host. Publish a message to its account. Make sure that the test push service receives no request, the gateway records the result `unknown` and the device stays registered. |
| PSH-41 | Register a device with the platform `webpush` and a valid subscription. Publish a message to its account. Make sure that the test push service receives a payload that it can decrypt with the keys of the subscription. |
| PSH-42 | Publish a message with a display text of 128 characters on a topic of 64 characters to a web push device. Decrypt the recorded payload with the keys of the subscription. Make sure that the payload has at most 3993 bytes. |
| PSH-43 | Publish a message with a time to live of 60 seconds to a web push device. Make sure that the header `TTL` of the request to the test push service is `60` or `59`. |
| PSH-44 | Publish a message to a web push device. Make sure that the request to the test push service has the header `Urgency` with the value `high`. |
| PSH-45 | Configure the test push service to accept the connection and send no answer. Publish a message to a web push device. Make sure that the gateway ends the request after 10 seconds and records the result `unknown`. |
| PSH-46 | Publish a message on the topic `alerts` to a web push device. Make sure that the request for its message alert to the test push service has the header `Topic` with the value `alerts`. |
| PSH-47 | Publish a message on the topic `team.alerts` to a web push device. Make sure that the request for its message alert to the test push service has no `Topic` header. |
| PSH-48 | Start the gateway with a VAPID public key of 64 bytes. Make sure that the gateway stops and the output names the setting. Start the gateway with a VAPID private key of 31 bytes. Make sure that the gateway stops and the output names the setting. |
| PSH-49 | Register a device with the platform `apns`. Publish a message to its account on topic `alerts`. Make sure that the request to the test provider has the header `apns-collapse-id` with the value `alerts` and the device token. |
| PSH-50 | Register a device with the platform `fcm`. Publish a message to its account. Make sure that the request to the test provider carries the registration token of the device. |

The procedure of PSH-24 has one trial for each answer of table 2.

- **PSH-24** Configure the test push service to answer with status 201. Register a device with the platform `webpush` and publish a message to its account.
  Expect the result `sent`.
  Configure the test push service to answer with status 410. Register the device again and publish a message.
  Expect the result `rejected` with the reason `unregistered`.
  Configure the test push service to answer with status 429. Register the device again and publish a message.
  Expect the result `rejected` with the reason `rate_limited`.
  Configure the test push service to answer with status 403. Register the device again and publish a message.
  Expect the result `rejected` with the reason `rejected`.
  Configure the test push service to answer with status 503. Register the device again and publish a message.
  Expect the result `rejected` with the reason `error`.
  Configure the test push service to answer with status 301. Register the device again and publish a message.
  Expect the result `rejected` with the reason `rejected`.
  Stop the test push service. Register the device again and publish a message.
  Expect the result `unknown`.
| PSH-53 | Make an exchange with `purpose` `device_registration` for account `a1` and `device_id` `d9`. Send a registration for `d9` with the registration token and a valid proof of possession. Make sure that the answer has status 201. Make an exchange for `device_id` `d10` and send a registration for `d11` with its registration token. Make sure that the answer has status 403 and no device `d11` exists. |
