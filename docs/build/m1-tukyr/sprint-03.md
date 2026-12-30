# M1-S3 The push fallback and the web app

Milestone: M1 tukyr
Sprint: M1-S3
Depends on: M1-S2
Requirements: PSH 14, 17-48, 51-52; MSG 37-38, 47; WEB 1-41; GTW 20
Specifications: docs/specs/push/push.md, docs/specs/messaging/messaging.md, docs/specs/web-app/web-app.md, docs/specs/gateway/gateway.md
Tasks: 13
New dependencies: none

## Goal

A device without a session receives a push notification, and the gateway records the result of the provider and retries.
The gateway serves the web app, signs a person in and registers a notifier for the account of the session.
The page shows its state, subscribes and registers, and the service worker shows a notification.

## Prerequisites

The sprint M1-S2 is complete, and the gateway delivers the events of a group on a session.

```sh
bun run check
bun test tests/delivery.test.ts
```

Expected: exit code 0; exit code 0

## Deliveries

- D1: A member without a session receives a message alert, and a device outside the group receives an offline alert (M1-S3-T01, M1-S3-T02)
- D2: The gateway sends a Web Push request that the test push service can decrypt, and it checks the endpoint again before each send (M1-S3-T04, M1-S3-T05, M1-S3-T06)
- D3: A provider answer gives its result and its reason, and the gateway retries after the configured times (M1-S3-T03)
- D4: The gateway serves the files of the web app and signs the person in with a bound connection token (M1-S3-T07, M1-S3-T08, M1-S3-T09)
- D5: The page shows its state, subscribes and registers a notifier, and the service worker shows a notification (M1-S3-T10, M1-S3-T11, M1-S3-T12, M1-S3-T13)
- D6: The demonstration script shows a message alert and an offline alert (M1-S3-T13)

## Tasks

### M1-S3-T01 Build the payload of a push notification

- Size: medium
- Depends on: M1-S1-T01
- Implements: PSH-18, PSH-19, PSH-21, PSH-22, PSH-51
- Read: docs/specs/push/push.md section 4.4 "The adapters and the two kinds of push notification"; docs/build/conventions.md section 4 "The proposed interfaces"
- Files: create `src/push/payload.ts`; create `tests/push-payload.test.ts`
- Gives:
  - `PushPayload` in `src/push/payload.ts`: `interface PushPayload { text: string; messageId: string | null; topic: string | null; sequence: number | null }`
  - `messageAlertPayload` in `src/push/payload.ts`: `messageAlertPayload(messageId: string, topic: string, sequence: number, displayText: string | null): PushPayload`
  - `offlineAlertPayload` in `src/push/payload.ts`: `offlineAlertPayload(): PushPayload`
  - `checkDisplayText` in `src/push/payload.ts`: `checkDisplayText(text: string | null): Outcome<string | null>`
- Uses:
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** A message alert carries the message identifier, the topic, the sequence number and a display text. An offline alert carries a generic text and names no message.

**Steps**
1. Create `src/push/payload.ts` with `PushPayload`, `messageAlertPayload`, `offlineAlertPayload` and `checkDisplayText`. A payload is a JSON object with the key `text` and the optional keys `message_id`, `topic` and `sequence`.
2. The function `messageAlertPayload` gives the message identifier, the topic, the sequence number and the display text of the message.
3. The function `offlineAlertPayload` gives the generic text `You have a new message.` and no message identifier, no topic and no sequence number.
4. The function `checkDisplayText` gives `failure("too_long", "The display text is longer than 128 characters.")` for a text above 128 characters.
5. A message without a display text gets the generic text `You have a new message.` in its message alert.
6. No payload carries an application message, the content of the message or a key of a group.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-18: a message alert carries its four fields` | `tests/push-payload.test.ts` | The payload of a message alert holds the text `display-marker-3`, the message identifier `m1`, the topic `alerts` and the sequence `1`. |
| `PSH-19: the payload carries no application message` | same | The text of the payload does not contain the application message `bWVzc2FnZS1tYXJrZXItMw`. |
| `PSH-21: a display text above 128 characters is rejected` | same | A display text of 129 characters gives a failure with the reason `too_long`, and a text of 128 characters is accepted. |
| `PSH-22: a message without a display text gets the generic text` | same | The payload of a message without a display text holds the text `You have a new message.`. |
| `PSH-51: an offline alert names no message` | same | The payload of an offline alert holds the text `You have a new message.` and no key `message_id`, no key `topic` and no key `sequence`. |

**Acceptance**

```sh
bun test tests/push-payload.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/push/payload.ts` reads no record of the data directory.
- [ ] The two payload functions build no key that a provider does not know.

### M1-S3-T02 Request the alerts of a message

- Size: medium
- Depends on: M1-S3-T01
- Implements: MSG-37, MSG-38, MSG-47, PSH-14, PSH-17, PSH-20, PSH-23, PSH-52
- Read: docs/specs/messaging/messaging.md section 4.10 "Push fallback"; docs/specs/push/push.md section 4.4 "The adapters and the two kinds of push notification"
- Files: create `src/push/fallback.ts`; create `tests/push-fallback.test.ts`
- Gives:
  - `PushOptions` in `src/push/fallback.ts`: `interface PushOptions { ttlSeconds: number; urgency: string; topic: string | null }`
  - `PushResult` in `src/push/fallback.ts`: `interface PushResult { result: string; reason: string | null; status: number | null; retryAfter: number | null }`
  - `PushSender` in `src/push/fallback.ts`: `interface PushSender { send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> }`
  - `requestMessageAlerts` in `src/push/fallback.ts`: `requestMessageAlerts(records: RecordStore, registry: SessionRegistry, devices: DeviceStore, adapters: Map<string, PushSender>, message: MessageRecord, group: GroupRecord): Promise<Outcome<number>>`
  - `requestOfflineAlerts` in `src/push/fallback.ts`: `requestOfflineAlerts(records: RecordStore, registry: SessionRegistry, devices: DeviceStore, adapters: Map<string, PushSender>, message: MessageRecord, group: GroupRecord): Promise<Outcome<number>>`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `SessionRegistry` in `src/session/registry.ts`: `interface SessionRegistry { add(session: Session): void; ofDevice(account: string, deviceId: string): Session[]; ofAccount(account: string): Session[]; remove(session: Session): void }` (M1-S1-T09)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }` (M1-S1-T02)
  - `RevocationStore` in `src/store/revocations.ts`: `interface RevocationStore { add(account: string): Promise<Outcome<void>>; remove(account: string): Promise<Outcome<void>>; isRevoked(account: string): Promise<Outcome<boolean>> }` (M1-S1-T07)
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }` (M1-S2-T03)
  - `MessageRecord` in `src/messaging/publish.ts`: `interface MessageRecord { id: string; sender: string; recipient: string; channel: string; groupId: string; topic: string; sequence: number; expiresAt: number; message: string }` (M1-S2-T11)
  - `PushPayload` in `src/push/payload.ts`: `interface PushPayload { text: string; messageId: string | null; topic: string | null; sequence: number | null }` (M1-S3-T01)
  - `messageAlertPayload` in `src/push/payload.ts`: `messageAlertPayload(messageId: string, topic: string, sequence: number, displayText: string | null): PushPayload` (M1-S3-T01)
  - `offlineAlertPayload` in `src/push/payload.ts`: `offlineAlertPayload(): PushPayload` (M1-S3-T01)
  - `checkDisplayText` in `src/push/payload.ts`: `checkDisplayText(text: string | null): Outcome<string | null>` (M1-S3-T01)

**Goal.** A member of a group without a session gets a message alert, and a device outside the group gets an offline alert. A device of the platform `none` and a revoked account get no push notification.

**Steps**
1. Create `src/push/fallback.ts` with `PushOptions`, `PushResult`, `PushSender`, `requestMessageAlerts` and `requestOfflineAlerts`. One request is one record of `RecordStore` with the kind `alert-request`.
2. The function `requestMessageAlerts` takes the members of the `GroupRecord` that have no open session in `SessionRegistry`, and it asks the adapter of the platform of each `DeviceRecord` in `DeviceStore`.
3. A member with an open session gets no message alert, and a member whose platform has no adapter in the map gets no request.
4. The function `requestOfflineAlerts` takes the devices of the recipient account that are not members of the group, and it sends them the payload of `offlineAlertPayload`.
5. A member of the group gets no offline alert, and a device of the platform `none` gets no request at all.
6. The payload of a message alert comes from `messageAlertPayload` with the display text that `checkDisplayText` accepts.
7. One device and one topic get one message alert for the newest pending message. A record of the kind `alert-request` with a higher sequence stops the request.
8. An account in `RevocationStore` gets no message alert and no offline alert, and a message whose receipt is late after 30 seconds gets one message alert.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `MSG-37: a member without a session gets a message alert` | `tests/push-fallback.test.ts` | After a message in the device group of `a1` with the member `d1` and no session, the test push service receives one message alert with the message identifier `m1`, the topic `alerts` and the sequence `1`. |
| `MSG-38: a device outside the group gets an offline alert` | same | The test push service receives one offline alert for the notifier `n1` with the text `You have a new message.` and no key `topic`. |
| `MSG-47: a late receipt gets a message alert` | same | After a session of `d1`, a message and 31 seconds without a receipt, the test push service receives one message alert. |
| `PSH-14: a tokenless device gets no push notification` | same | The test push service receives no request for the device `d1` of the platform `none`. |
| `PSH-17: only the adapter of the platform sends` | same | The test push service receives one request for the web push device and no request for the device of the platform `none`. |
| `PSH-20: one message alert for the newest message` | same | Two messages on the topic `alerts` for a device without a session give one message alert with the sequence `2`. |
| `PSH-23: a revoked account gets no push notification` | same | After the revocation of `a1`, the test push service receives no request. |
| `PSH-52: a member of the group gets no offline alert` | same | The test push service receives no request for `d1`, which is a member of the group of the message. |

**Acceptance**

```sh
bun test tests/push-fallback.test.ts
bun run check
```

Expected: `8 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/push/fallback.ts` writes no device token to a log.
- [ ] The fallback sends no payload that carries an application message.

### M1-S3-T03 Classify the answer of a provider and retry

- Size: medium
- Depends on: M1-S3-T02
- Implements: PSH-24, PSH-25, PSH-26, PSH-27, PSH-28, PSH-29
- Read: docs/specs/push/push.md section 4.5 "The results of a provider and the retries"; docs/build/conventions.md section 6 "Simulated and real checks"
- Files: create `src/push/results.ts`; create `tests/push-results.test.ts`
- Gives:
  - `classifyAnswer` in `src/push/results.ts`: `classifyAnswer(status: number | null, retryAfter: number | null): PushResult`
  - `RetryPlan` in `src/push/results.ts`: `interface RetryPlan { delays: number[]; attempt: number }`
  - `createRetryPlan` in `src/push/results.ts`: `createRetryPlan(): RetryPlan`
  - `sendWithRetries` in `src/push/results.ts`: `sendWithRetries(sender: PushSender, device: DeviceRecord, payload: PushPayload, options: PushOptions, plan: RetryPlan, sleep: (seconds: number) => Promise<void>): Promise<Outcome<PushResult>>`
- Uses:
  - `PushSender` in `src/push/fallback.ts`: `interface PushSender { send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> }` (M1-S3-T02)
  - `PushResult` in `src/push/fallback.ts`: `interface PushResult { result: string; reason: string | null; status: number | null; retryAfter: number | null }` (M1-S3-T02)
  - `PushOptions` in `src/push/fallback.ts`: `interface PushOptions { ttlSeconds: number; urgency: string; topic: string | null }` (M1-S3-T02)
  - `PushPayload` in `src/push/payload.ts`: `interface PushPayload { text: string; messageId: string | null; topic: string | null; sequence: number | null }` (M1-S3-T01)
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }` (M1-S1-T02)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>` (M1-S1-T02)

**Goal.** Every answer of a provider gives a result and a reason, and the gateway retries after 1, 2, 4, 8 and 16 seconds. The reason `unregistered` removes the device, and the reason `rejected` stops the retries.

**Steps**
1. Create `src/push/results.ts` with `classifyAnswer`, `RetryPlan`, `createRetryPlan` and `sendWithRetries`. The function `classifyAnswer` maps a status to a `PushResult` with the result and the reason of table 2.
2. A status from 200 to 299 gives the result `sent`. The statuses 404 and 410 give the reason `unregistered`, the status 429 gives `rate_limited`, the statuses 400, 401, 403, 405 and 413 give `rejected`, and a status from 500 to 599 gives `error`.
3. A request without an answer gives the result `"unknown"` with no reason.
4. The function `sendWithRetries` sends one request and retries after 1, 2, 4, 8 and 16 seconds when the result is `"unknown"` or the reason is `"error"`. It stops after the fifth retry.
5. The reason `rejected` ends the retries after the first answer, and the reason `rate_limited` waits for the seconds of the `Retry-After` header of the answer.
6. The reason `unregistered` removes the device from `DeviceStore` and calls `removePendingEventsOfDevice` for that device.
7. Every attempt runs the check of the endpoint again, because the caller of the sender checks the endpoint before each request.
8. The plan keeps the number of the attempt, so a second push notification starts again at the first delay.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-24: each answer gives its result and its reason` | `tests/push-results.test.ts` | The status `201` gives the result `sent`, the status `410` gives `rejected` with the reason `unregistered`, the status `429` gives `rate_limited`, the status `403` gives `rejected`, the status `503` gives `error` and the status `301` gives `rejected`. |
| `PSH-25: the reason unregistered removes the device` | same | After the answer `410`, the device store holds no device `d1` and the queue holds no pending event of `d1`. |
| `PSH-26: the reason rejected stops the retries` | same | After the answer `403` and 60 seconds, the test push service receives no second request. |
| `PSH-27 PSH-28: the retries come after 1, 2, 4, 8 and 16 seconds` | same | The test push service receives the requests after `1`, `2`, `4`, `8` and `16` seconds, and it receives no sixth request. |
| `PSH-29: the reason rate_limited waits for the header` | same | After the answer `429` with the header `Retry-After: 5`, the next request comes after `5` seconds. |

**Acceptance**

```sh
bun test tests/push-results.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/push/results.ts` writes no device token to a log.
- [ ] The retries of one push notification do not delay another push notification.

### M1-S3-T04 Check a web push subscription and match it

- Size: medium
- Depends on: M1-S1-T02, M1-S1-T12
- Implements: PSH-30, PSH-31, PSH-32, PSH-33, PSH-34, PSH-35, PSH-36, PSH-37
- Read: docs/specs/push/push.md section 4.6 "The representation of a web push subscription"; docs/specs/push/push.md section 4.7 "The matching of a subscription to a device"
- Files: create `src/push/subscription.ts`; change `src/push/devices.ts`; create `tests/subscription.test.ts`
- Gives:
  - `WebPushSubscription` in `src/push/subscription.ts`: `interface WebPushSubscription { endpoint: string; expirationTime: number | null; keys: { p256dh: string; auth: string } }`
  - `parseSubscription` in `src/push/subscription.ts`: `parseSubscription(text: string): Outcome<WebPushSubscription>`
  - `checkSubscription` in `src/push/subscription.ts`: `checkSubscription(subscription: WebPushSubscription, allowlist: string[]): Outcome<void>`
  - `subscriptionToken` in `src/push/subscription.ts`: `subscriptionToken(subscription: WebPushSubscription): string`
  - `matchDeviceBySubscription` in `src/push/subscription.ts`: `matchDeviceBySubscription(store: DeviceStore, token: string, account: string): Promise<Outcome<DeviceRecord | null>>`
- Uses:
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }` (M1-S1-T02)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>` (M1-S1-T02)

**Goal.** A web push subscription becomes the token of a device, and the gateway checks its shape, scheme, host and keys. The platform of the device is `webpush`, and an endpoint of another account removes that device.

**Steps**
1. Create `src/push/subscription.ts` with `WebPushSubscription`, `parseSubscription`, `checkSubscription`, `subscriptionToken` and `matchDeviceBySubscription`.
2. The function `parseSubscription` reads the JSON text of a subscription. A text that is not a JSON object gives `failure("invalid", "The subscription is not a JSON object.")`.
3. The function `checkSubscription` needs an `endpoint`, a `p256dh` key of 65 bytes and an `auth` secret of at least 16 bytes. A subscription without one of them gets `problem(400, "Invalid subscription", "The subscription has no endpoint, no valid key or no valid secret.")`.
4. The scheme of the endpoint is `https`, the host of the endpoint is a name of the allowlist and not an IP address. Each failed check gets a problem with the status 400.
5. The function `subscriptionToken` gives the JSON text of the `endpoint` and the `keys` object, and it keeps the key `expirationTime` when the browser sends it.
6. The registration of a web push device in `src/push/devices.ts` runs `parseSubscription` and `checkSubscription` before it stores the token.
7. The function `matchDeviceBySubscription` reads the devices of `DeviceStore` and gives the `DeviceRecord` of another account that holds the same token.
8. A registration whose endpoint is the token of a device of another account removes that device and calls `removePendingEventsOfDevice` for it.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-30: the token holds the endpoint and the keys` | `tests/subscription.test.ts` | The token of a registered web push device holds the `endpoint` `https://push.test/e1` and the `keys` object with `p256dh` and `auth`. |
| `PSH-31: an invalid subscription gets 400` | same | A subscription without an `endpoint` gives the status `400`, a `p256dh` key of 64 bytes gives `400`, and an `auth` secret of 15 bytes gives `400`. |
| `PSH-32: a subscription with an expiration time is accepted` | same | A subscription with the key `expirationTime` gives the status `201`, and the stored token holds that key. |
| `PSH-33: a registration matches the device identifier` | same | A second registration of `d1` with the endpoint `https://push.test/e2` gives the status `200` and the record of `d1` holds the second endpoint. |
| `PSH-34: an endpoint of another account removes that device` | same | After the registration of `d2` for `a2` with the endpoint `https://push.test/e1` of `d1`, the record of `a1` holds no device `d1`. |
| `PSH-35: a scheme other than https gets 400` | same | A subscription with the endpoint `http://push.test/e1` gives the status `400`. |
| `PSH-36: a host outside the allowlist gets 400` | same | With an allowlist without the host `push.test`, a subscription with the endpoint `https://push.test/e1` gives the status `400`. |
| `PSH-37: an IP host gets 400` | same | A subscription with the endpoint `https://192.0.2.1/e1` gives the status `400`. |

**Acceptance**

```sh
bun test tests/subscription.test.ts
bun run check
```

Expected: `8 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/push/subscription.ts` writes no subscription to a log.
- [ ] The token of a web push device holds no field besides the endpoint, the keys and the expiration time.

### M1-S3-T05 Resolve the endpoint and check it again

- Size: medium
- Depends on: M1-S3-T04
- Implements: PSH-38, PSH-39, PSH-40
- Read: docs/specs/push/push.md section 4.8 "The checks of a web push endpoint"; docs/build/conventions.md section 7 "The revalidation of an endpoint"
- Files: create `src/push/endpoint.ts`; change `src/push/devices.ts`; create `tests/endpoint.test.ts`
- Gives:
  - `DnsLookup` in `src/push/endpoint.ts`: `type DnsLookup = (host: string) => Promise<Outcome<string[]>>`
  - `resolveEndpoint` in `src/push/endpoint.ts`: `resolveEndpoint(subscription: WebPushSubscription, lookup: DnsLookup): Promise<Outcome<string[]>>`
  - `checkEndpointBeforeSend` in `src/push/endpoint.ts`: `checkEndpointBeforeSend(subscription: WebPushSubscription, allowlist: string[], lookup: DnsLookup): Promise<Outcome<void>>`
- Uses:
  - `WebPushSubscription` in `src/push/subscription.ts`: `interface WebPushSubscription { endpoint: string; expirationTime: number | null; keys: { p256dh: string; auth: string } }` (M1-S3-T04)
  - `checkSubscription` in `src/push/subscription.ts`: `checkSubscription(subscription: WebPushSubscription, allowlist: string[]): Outcome<void>` (M1-S3-T04)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** The gateway resolves the host of an endpoint and refuses an address that is private, loopback or link-local. It runs the whole check again before each send.

**Steps**
1. Create `src/push/endpoint.ts` with `DnsLookup`, `resolveEndpoint` and `checkEndpointBeforeSend`. The lookup is a function that a test replaces.
2. The function `resolveEndpoint` asks the `DnsLookup` for the addresses of the host of the `WebPushSubscription` and gives them.
3. The function `checkEndpointBeforeSend` runs `checkSubscription` and then `resolveEndpoint`. An address that is private, loopback or link-local gives `failure("blocked", "The endpoint resolves to a private, loopback or link-local address.")`.
4. The registration of a web push device runs `checkEndpointBeforeSend` after `checkSubscription`, so a blocked address gives `problem(400, "Blocked endpoint", "The endpoint resolves to a private, loopback or link-local address.")`.
5. The gateway runs `checkEndpointBeforeSend` before each send and before each retry. A failed check sends no request and records the result `"unknown"`.
6. The device stays registered after a failed check before a send, because the endpoint can resolve to a public address again.
7. The lookup of a test returns the addresses that the test chooses, so no test needs a name server.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-38: a private address gets 400` | `tests/endpoint.test.ts` | With a lookup that gives `127.0.0.1` for the host `push.test`, a registration with the endpoint `https://push.test/e1` gives the status `400`. |
| `PSH-39: the check runs again before each send` | same | After a restart with an allowlist without the host `push.test`, a publish to the account sends no request to the test push service. |
| `PSH-40: a failed check records unknown` | same | The gateway records the result `unknown`, it sends no request, and the device stays registered. |

**Acceptance**

```sh
bun test tests/endpoint.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/push/endpoint.ts` reads no file and no environment setting.
- [ ] The check of an endpoint runs for every attempt of a push notification.

### M1-S3-T06 Send the Web Push request

- Size: medium
- Depends on: M1-S3-T03, M1-S3-T05
- Implements: PSH-41, PSH-42, PSH-43, PSH-44, PSH-45, PSH-46, PSH-47, PSH-48
- Read: docs/specs/push/push.md section 4.9 "The Web Push request"; docs/specs/push/push.md section 4.5 "The results of a provider and the retries"
- Files: create `src/push/webpush.ts`; change `src/config.ts`; create `tests/webpush.test.ts`; create `tests/vapid.test.ts`
- Gives:
  - `encryptPayload` in `src/push/webpush.ts`: `encryptPayload(payload: PushPayload, subscription: WebPushSubscription): Promise<Outcome<Uint8Array>>`
  - `vapidHeader` in `src/push/webpush.ts`: `vapidHeader(subject: string, audience: string, publicKey: string, privateKey: CryptoKey, expiresAt: number): Promise<Outcome<string>>`
  - `createWebPushAdapter` in `src/push/webpush.ts`: `createWebPushAdapter(config: Config, fetchFn: typeof fetch, clock: Clock, lookup: DnsLookup): PushSender`
- Uses:
  - `Config` in `src/config.ts`: `interface Config // every setting of the gateway with its default` (M1-S1-T01)
  - `Clock` in `src/clock.ts`: `interface Clock { now(): number }` (M1-S1-T01)
  - `DnsLookup` in `src/push/endpoint.ts`: `type DnsLookup = (host: string) => Promise<Outcome<string[]>>` (M1-S3-T05)
  - `PushSender` in `src/push/fallback.ts`: `interface PushSender { send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> }` (M1-S3-T02)
  - `PushPayload` in `src/push/payload.ts`: `interface PushPayload { text: string; messageId: string | null; topic: string | null; sequence: number | null }` (M1-S3-T01)
  - `PushOptions` in `src/push/fallback.ts`: `interface PushOptions { ttlSeconds: number; urgency: string; topic: string | null }` (M1-S3-T02)
  - `PushResult` in `src/push/fallback.ts`: `interface PushResult { result: string; reason: string | null; status: number | null; retryAfter: number | null }` (M1-S3-T02)
  - `WebPushSubscription` in `src/push/subscription.ts`: `interface WebPushSubscription { endpoint: string; expirationTime: number | null; keys: { p256dh: string; auth: string } }` (M1-S3-T04)
  - `checkEndpointBeforeSend` in `src/push/endpoint.ts`: `checkEndpointBeforeSend(subscription: WebPushSubscription, allowlist: string[], lookup: DnsLookup): Promise<Outcome<void>>` (M1-S3-T05)
  - `loadConfig` in `src/config.ts`: `loadConfig(env: Record<string, string | undefined>): Outcome<Config>` (M1-S1-T01)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** The adapter encrypts the payload, signs the request and sends it to the endpoint of the subscription. The gateway checks the endpoint again before each send and records the result of the provider.

**Steps**
1. Create `src/push/webpush.ts` with `encryptPayload`, `vapidHeader` and `createWebPushAdapter`. The adapter sends one request to the endpoint for each push notification.
2. The function `encryptPayload` encrypts the payload with the keys of the subscription. A payload above 3993 bytes before the encryption gives `failure("too_large", "The payload is larger than 3993 bytes.")`.
3. The request carries the headers `TTL`, `Urgency` and `Authorization`. The value of `Urgency` is `high` and the value of `Authorization` comes from `vapidHeader`.
4. The value of `TTL` is the number of whole seconds until the expiry time of the message, and it is never below 0.
5. The header `Topic` is the topic of the message alert when the topic matches `[A-Za-z0-9_-]{1,32}`, and the request has no `Topic` header otherwise.
6. The adapter runs `checkEndpointBeforeSend` before each attempt, and a failed check sends no request and gives the result `"unknown"`.
7. A request with no activity for 10 seconds ends, and the adapter gives the result `"unknown"`.
8. `loadConfig` refuses a VAPID subject that is not a URL, a public key that is not 65 bytes and a private key that is not 32 bytes, and its message names the setting.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `PSH-41: the test push service decrypts the payload` | `tests/webpush.test.ts` | The test push service decrypts the recorded body with the keys of the subscription and reads the text `display-marker-5`. |
| `PSH-42: the payload before the encryption is at most 3993 bytes` | same | A message with a display text of 128 characters on a topic of 64 characters gives a payload of at most `3993` bytes before the encryption. |
| `PSH-43: the TTL header is the seconds until the expiry` | same | A message with the time to live `60` gives a request with the header `TTL` of the value `60` or `59`. |
| `PSH-44: the Urgency header is high` | same | The request to the test push service holds the header `Urgency` with the value `high`. |
| `PSH-45: a request without an answer ends after 10 seconds` | same | With a push service that sends no answer, the request ends after `10` seconds and the result is `unknown`. |
| `PSH-46: the Topic header is the topic` | same | A message on the topic `alerts` gives a request with the header `Topic` of the value `alerts`. |
| `PSH-47: a topic that does not fit gives no Topic header` | same | A message on the topic `team.alerts` gives a request without a `Topic` header. |
| `PSH-48: an invalid VAPID setting stops the start` | `tests/vapid.test.ts` | A public key of 64 bytes stops the start and the output names `VAPID_PUBLIC_KEY`, and a private key of 31 bytes stops the start and names `VAPID_PRIVATE_KEY_FILE`. |

**Acceptance**

```sh
bun test tests/webpush.test.ts tests/vapid.test.ts
bun run check
```

Expected: `8 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/push/webpush.ts` writes no private key and no subscription to a log.
- [ ] The adapter sends no request whose endpoint check failed.

### M1-S3-T07 Serve the files and the manifest of the web app

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T03
- Implements: WEB-1, WEB-2, WEB-3, WEB-4, WEB-5
- Read: docs/specs/web-app/web-app.md section 4.1 "The files of the web app"; docs/specs/web-app/web-app.md section 4.2 "The manifest of Tukyr"
- Files: create `src/webapp/files.ts`; create `src/webapp/public/index.html`; create `src/webapp/public/manifest.json`; create `src/webapp/public/icons/icon-{192,512}.png`; create `tests/fixtures/webapp-files.ts`; create `tests/webapp-files.test.ts`
- Gives:
  - `serveWebAppFile` in `src/webapp/files.ts`: `serveWebAppFile(request: Request, dir: string): Promise<Outcome<Response>>`
  - `webAppRoutes` in `src/webapp/files.ts`: `webAppRoutes(router: Router, dir: string, config: Config): void`
- Uses:
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }` (M1-S1-T03)
  - `Config` in `src/config.ts`: `interface Config // every setting of the gateway with its default` (M1-S1-T01)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)

**Goal.** The gateway serves the seven files of the web app and the manifest of Tukyr with its two icons. Each file has its content type, and a connection that is not encrypted gets no file.

**Steps**
1. Create `src/webapp/files.ts` with `serveWebAppFile` and `webAppRoutes`. The paths and the content types are the rows of table 1 of the web app specification.
2. The function `serveWebAppFile` reads one file below the directory of the web app and answers it with its content type. A path outside the directory gives `problem(404, "Not found", "There is no file at this path.")`.
3. The function `webAppRoutes` adds the seven paths to the `Router`, and `/vapid-public-key.json` answers a JSON object with the key `public_key` of the `Config`.
4. A request whose URL has the scheme `http` gets `problem(400, "Not encrypted", "The web app needs an encrypted connection.")` and no file.
5. The manifest holds the name `Tukyr`, the short name `Tukyr`, the display `standalone`, the start URL `/` and the scope `/`.
6. The manifest names two icons with the purpose `any`, one of 192 pixels and one of 512 pixels.
7. The two icons are the renderings of `docs/brand/logo.svg` at 192 and 512 pixels.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-1: each path has its content type` | `tests/webapp-files.test.ts` | Each of the seven paths answers with the content type of table 1, and `/sw.js` answers `text/javascript`. |
| `WEB-2: the VAPID key is a JSON object` | same | The answer of `/vapid-public-key.json` is a JSON object with the key `public_key`. |
| `WEB-3: a connection that is not encrypted gets no file` | same | A request with the scheme `http` gives the status `400` and no body of a file. |
| `WEB-4: the manifest has the five members` | same | The manifest holds the name `Tukyr`, the short name `Tukyr`, the display `standalone`, the start URL `/` and the scope `/`. |
| `WEB-5: the manifest names two PNG icons` | same | The manifest names the icons `/icons/icon-192.png` and `/icons/icon-512.png`, and each file starts with the bytes `89 50 4E 47`. |

**Acceptance**

```sh
bun test tests/webapp-files.test.ts
bun run check
```

Expected: `5 pass`, `0 fail`; exit code 0

**Done when**
- [ ] Both icons are the renderings of the logo of Tukyr at 192 and 512 pixels.
- [ ] `serveWebAppFile` reads no file outside the directory of the web app.

### M1-S3-T08 Sign a person in with a bound token

- Size: medium
- Depends on: M1-S1-T01, M1-S1-T04, M1-S1-T05
- Implements: WEB-7, WEB-8, WEB-9, WEB-10, WEB-11, WEB-12, WEB-13, WEB-14
- Read: docs/specs/web-app/web-app.md section 4.3 "The sign-in"; docs/build/conventions.md section 6 "Simulated and real checks"
- Files: create `src/webapp/signin.ts`; create `tests/signin.test.ts`
- Gives:
  - `SigninRequest` in `src/webapp/signin.ts`: `interface SigninRequest { state: string; nonce: string; verifier: string; redirectUri: string; createdAt: number }`
  - `SigninSession` in `src/webapp/signin.ts`: `interface SigninSession { id: string; account: string; token: string; expiresAt: number }`
  - `startSignin` in `src/webapp/signin.ts`: `startSignin(config: Config, clock: Clock, keys: CryptoKeyPair, pending: Map<string, SigninRequest>): Outcome<Response>`
  - `finishSignin` in `src/webapp/signin.ts`: `finishSignin(request: Request, config: Config, clock: Clock, keys: CryptoKeyPair, fetchFn: typeof fetch, pending: Map<string, SigninRequest>): Promise<Outcome<SigninSession>>`
  - `signinProof` in `src/webapp/signin.ts`: `signinProof(htm: string, htu: string, clock: Clock, keys: CryptoKeyPair): Promise<Outcome<string>>`
- Uses:
  - `Config` in `src/config.ts`: `interface Config // every setting of the gateway with its default` (M1-S1-T01)
  - `Clock` in `src/clock.ts`: `interface Clock { now(): number }` (M1-S1-T01)
  - `verifyToken` in `src/auth/tokens.ts`: `verifyToken(token: string, config: Config, keys: IssuerKeys, clock: Clock): Promise<Outcome<TokenClaims>>` (M1-S1-T05)
  - `TokenClaims` in `src/auth/tokens.ts`: `interface TokenClaims { subject: string; audience: string; scopes: string[]; expiresAt: number; notBefore: number; jkt: string }` (M1-S1-T05)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)

**Goal.** The gateway signs a person in with the authorization code flow of the token issuer and keeps the connection token in memory. The page never receives the token.

**Steps**
1. Create `src/webapp/signin.ts` with `SigninRequest`, `SigninSession`, `startSignin`, `finishSignin` and `signinProof`. The route `/auth/login` answers a redirect to the authorization endpoint of the issuer.
2. The redirect carries the query parameters `client_id`, `redirect_uri`, `state`, `nonce`, `code_challenge` and `code_challenge_method` with the value `S256`.
3. The function `startSignin` keeps the `SigninRequest` in memory for 600 seconds, and the verifier of the code challenge never leaves the gateway.
4. The function `finishSignin` checks the `state` of the callback. A callback with another state gets `problem(400, "Invalid state", "The state of the callback does not match the sign-in request.")` and creates no session.
5. The function `finishSignin` sends the code, the code verifier, the client secret and the redirect URI to the token endpoint, and it adds the proof of `signinProof`.
6. The token of the answer goes through `verifyToken`, and a token whose `TokenClaims` hold no `cnf.jkt` claim gets `problem(401, "Unbound token", "The connection token is not bound to a key.")`.
7. The answer sets the cookie `__Host-session` with the attributes `Secure`, `HttpOnly`, `SameSite=Lax` and `Path=/`, and the `SigninSession` keeps the token in memory.
8. No answer of the gateway and no file of the web app holds the connection token.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-7: the login path redirects to the issuer` | `tests/signin.test.ts` | A request to `/auth/login` answers a redirect to the authorization endpoint of the test issuer. |
| `WEB-8: the redirect carries its six parameters` | same | The query of the redirect holds `client_id`, `redirect_uri`, `state`, `nonce`, `code_challenge` and `code_challenge_method`. |
| `WEB-9 WEB-11: the token request carries the verifier and a proof` | same | The token request holds the code verifier, the client secret, the redirect URI and a proof of possession in the header `DPoP`. |
| `WEB-10: a callback with another state creates no session` | same | A second callback with another `state` gives the status `400` and creates no sign-in session. |
| `WEB-12: a token without a binding creates no session` | same | A callback whose connection token has no `cnf.jkt` claim gives the status `401` and creates no sign-in session. |
| `WEB-13: the cookie has its four attributes` | same | The header `Set-Cookie` holds `__Host-session` with `Secure`, `HttpOnly`, `SameSite=Lax` and `Path=/`. |
| `WEB-14: no answer holds the connection token` | same | No answer of the sign-in holds a `token` field, and the page holds no token. |

**Acceptance**

```sh
bun test tests/signin.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/webapp/signin.ts` keeps the code verifier in memory and writes it to no file.
- [ ] The sign-in session keeps no token in a cookie.

### M1-S3-T09 End the sign-in and tell the page its state

- Size: medium
- Depends on: M1-S3-T08
- Implements: WEB-15, WEB-16, WEB-17, WEB-21, WEB-22, GTW-20
- Read: docs/specs/web-app/web-app.md section 4.3 "The sign-in"; docs/specs/web-app/web-app.md section 4.5 "The states of the page"
- Files: change `src/webapp/signin.ts`; change `src/webapp/files.ts`; create `tests/signin-sessions.test.ts`
- Gives:
  - `SigninSessions` in `src/webapp/signin.ts`: `interface SigninSessions { add(session: SigninSession): void; get(id: string): SigninSession | null; remove(id: string): void; size(): number }`
  - `openSigninSessions` in `src/webapp/signin.ts`: `openSigninSessions(): SigninSessions`
  - `endSignin` in `src/webapp/signin.ts`: `endSignin(sessions: SigninSessions, request: Request): Outcome<Response>`
  - `PageHint` in `src/webapp/signin.ts`: `interface PageHint { signedIn: boolean; failed: boolean }`
  - `pageHint` in `src/webapp/signin.ts`: `pageHint(request: Request, sessions: SigninSessions): PageHint`
- Uses:
  - `SigninSession` in `src/webapp/signin.ts`: `interface SigninSession { id: string; account: string; token: string; expiresAt: number }` (M1-S3-T08)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)

**Goal.** A person ends the sign-in, and the gateway tells the page whether it has a session and whether the token request failed. The sessions stay in memory, so a restart ends every sign-in.

**Steps**
1. Add `SigninSessions`, `openSigninSessions`, `endSignin`, `PageHint` and `pageHint` to `src/webapp/signin.ts`. The sessions stay in memory and never go to the data directory.
2. The function `endSignin` answers `POST /auth/logout`. It removes the `SigninSession` from `SigninSessions` and sets a cookie that deletes `__Host-session`.
3. The gateway makes one attempt at the token endpoint and sends no second request for one callback.
4. A failed token request creates no session, and the answer redirects the person to `/?signin=failed`.
5. The function `pageHint` gives the `PageHint` of a request, and it tells whether the request has a valid session.
6. The hint sets `failed` when the query holds `signin=failed` and the request has no session.
7. The answer of `/` in `src/webapp/files.ts` carries the hint and no token.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-15: the logout deletes the session and the cookie` | `tests/signin-sessions.test.ts` | After `POST /auth/logout`, the sessions hold no session and the answer sets a cookie that deletes `__Host-session`. |
| `WEB-16: the gateway makes one attempt at the token endpoint` | same | With a token endpoint that answers `500`, the gateway sends one token request and no second request. |
| `WEB-17: a failed token request gives no session` | same | With a token endpoint that answers `500`, the gateway creates no session and redirects to `/?signin=failed`. |
| `WEB-21: the hint tells the page that it has a session` | same | A request to `/` with a session cookie gives `signedIn` true, and a request without a cookie gives `signedIn` false. |
| `WEB-22: the hint tells the page that the token request failed` | same | A request to `/?signin=failed` without a cookie gives `failed` true, and the same request with a cookie gives `failed` false. |
| `GTW-20: a restart ends every sign-in` | same | After a restart of the gateway, a registration with the old cookie gives the status `401` and the data directory holds no session. |

**Acceptance**

```sh
bun test tests/signin-sessions.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] `src/webapp/signin.ts` writes no session to the data directory.
- [ ] The hint of the page carries no token and no identifier of a session.

### M1-S3-T10 Register a notifier for the web app

- Size: medium
- Depends on: M1-S3-T04, M1-S3-T05, M1-S3-T09
- Implements: WEB-18, WEB-19, WEB-20
- Read: docs/specs/web-app/web-app.md section 4.6 "The permission, the subscription and the registration"; docs/specs/push/push.md section 4.7 "The matching of a subscription to a device"
- Files: create `src/webapp/registration.ts`; create `tests/webapp-registration.test.ts`
- Gives:
  - `webappRegistration` in `src/webapp/registration.ts`: `webappRegistration(router: Router, sessions: SigninSessions, devices: DeviceStore, config: Config): void`
- Uses:
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }` (M1-S1-T03)
  - `SigninSessions` in `src/webapp/signin.ts`: `interface SigninSessions { add(session: SigninSession): void; get(id: string): SigninSession | null; remove(id: string): void; size(): number }` (M1-S3-T09)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `Config` in `src/config.ts`: `interface Config // every setting of the gateway with its default` (M1-S1-T01)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)
  - `checkSubscription` in `src/push/subscription.ts`: `checkSubscription(subscription: WebPushSubscription, allowlist: string[]): Outcome<void>` (M1-S3-T04)
  - `subscriptionToken` in `src/push/subscription.ts`: `subscriptionToken(subscription: WebPushSubscription): string` (M1-S3-T04)
  - `matchDeviceBySubscription` in `src/push/subscription.ts`: `matchDeviceBySubscription(store: DeviceStore, token: string, account: string): Promise<Outcome<DeviceRecord | null>>` (M1-S3-T04)
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>` (M1-S1-T02)
  - `checkEndpointBeforeSend` in `src/push/endpoint.ts`: `checkEndpointBeforeSend(subscription: WebPushSubscription, allowlist: string[], lookup: DnsLookup): Promise<Outcome<void>>` (M1-S3-T05)

**Goal.** The gateway registers a notifier for the account of a sign-in session, and it refuses a request from another origin. A request without a session gets no notifier, and the subscription becomes the token of the device.

**Steps**
1. Create `src/webapp/registration.ts` with `webappRegistration`. The route is `POST /v1/webapp/registration`, and it reads the session of the cookie from `SigninSessions`.
2. A request without a valid sign-in session gets `problem(401, "Unauthorized", "The sign-in session is absent or not valid.")`.
3. A request whose `Origin` header is not the origin of the gateway gets `problem(403, "Forbidden", "The origin of the request is not the origin of the gateway.")`.
4. The route reads the subscription of the body, runs `checkSubscription` and then `checkEndpointBeforeSend`. A failed check gives the status 400.
5. The token of the device is the value of `subscriptionToken`, and the platform of the device is `webpush`.
6. The function `matchDeviceBySubscription` finds a device of another account with the same token. The route removes that device from `DeviceStore` and calls `removePendingEventsOfDevice` for it.
7. The route stores a notifier without key packages for the account of the session, and it answers the status 201 for a new device identifier and 200 for a known one.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-18: a registration without a cookie gets 401` | `tests/webapp-registration.test.ts` | A registration to `/v1/webapp/registration` without a cookie gives the status `401`. |
| `WEB-19: an origin of another site is refused` | same | A registration with the `Origin` header `https://other.test` gives the status `403`. |
| `WEB-20: a valid registration stores a notifier` | same | A valid registration stores a notifier for the account `a1` and answers the status `201`, and a second registration of the same device answers `200`. |

**Acceptance**

```sh
bun test tests/webapp-registration.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The registration route writes no subscription to a log.
- [ ] The route registers no device for an account other than the account of the session.

### M1-S3-T11 Show the state of the page

- Size: medium
- Depends on: M1-S3-T07, M1-S3-T09
- Implements: WEB-6, WEB-23, WEB-24, WEB-26, WEB-27, WEB-29, WEB-30
- Read: docs/specs/web-app/web-app.md section 4.5 "The states of the page"; docs/specs/web-app/web-app.md section 4.4 "The Home Screen on iOS"
- Files: create `src/webapp/public/app.js`; change `src/webapp/public/index.html`; create `tests/webapp-page.test.ts`
- Gives:
  - `PageEnv` in `src/webapp/public/app.js`: `interface PageEnv { ios: boolean; installed: boolean; pushApi: boolean; permission: string; registered: boolean; workerReady: boolean; vapidLoaded: boolean }`
  - `PageState` in `src/webapp/public/app.js`: `type PageState = "install" | "unsupported" | "signin_failed" | "signin" | "denied" | "ready" | "on" | "failed"`
  - `pageState` in `src/webapp/public/app.js`: `pageState(env: PageEnv, hint: PageHint): PageState`
  - `pageMessage` in `src/webapp/public/app.js`: `pageMessage(state: PageState): string`
  - `pageControl` in `src/webapp/public/app.js`: `pageControl(state: PageState): string | null`
- Uses:
  - `PageHint` in `src/webapp/signin.ts`: `interface PageHint { signedIn: boolean; failed: boolean }` (M1-S3-T09)

**Goal.** The page shows the message and the control of its state, and it links its manifest and registers its service worker. The page stores no connection token.

**Steps**
1. Create `src/webapp/public/app.js` with `PageEnv`, `PageState`, `pageState`, `pageMessage` and `pageControl`. The states and their conditions are the rows of table 2 of the web app specification.
2. The function `pageState` gives the first state whose condition is true for the `PageEnv` and the `PageHint`.
3. The page treats the web app as installed when `navigator.standalone` is true or the media query `(display-mode: standalone)` matches.
4. The function `pageMessage` gives the message of the state, and `pageControl` gives `Sign in`, `Enable notifications` or nothing.
5. The head of `src/webapp/public/index.html` links `/manifest.json`, and the page registers `/sw.js` with the scope `/`.
6. The control appears only after the service worker is registered and `/vapid-public-key.json` has answered.
7. The page stores no connection token: it writes only `device_id` to the local storage, and it sends no `Authorization` header.
8. The page shows the message of its state and the control of its state.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-6: the page links its manifest and registers its worker` | `tests/webapp-page.test.ts` | The head of the page links `/manifest.json`, and the script registers `/sw.js` with the scope `/`. |
| `WEB-23: the page stores no connection token` | same | After the page runs, the local storage holds only the key `device_id`, and the registration request has no `Authorization` header. |
| `WEB-24: an installed web app is not in the state install` | same | With `navigator.standalone` true, the page treats the web app as installed and the state is not `install`. |
| `WEB-26: the sign-in states show the control Sign in` | same | The states `signin` and `signin_failed` give the message of table 2 and the control `Sign in`. |
| `WEB-27: the ready states show the control Enable notifications` | same | The states `ready` and `failed` give the message of table 2 and the control `Enable notifications`. |
| `WEB-29: the control waits for the worker and the key` | same | Before the service worker is registered and the key of `/vapid-public-key.json` is loaded, the page shows no control. |
| `WEB-30: the state on shows its message` | same | The state `on` gives the message `Notifications are on for this device.` |

**Acceptance**

```sh
bun test tests/webapp-page.test.ts
bun run check
```

Expected: `7 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The page reads no cookie, because the cookie is `HttpOnly`.
- [ ] The page shows one message and at most one control.

### M1-S3-T12 Subscribe and register from the page

- Size: medium
- Depends on: M1-S3-T11
- Implements: WEB-31, WEB-32, WEB-33, WEB-34, WEB-35, WEB-36
- Read: docs/specs/web-app/web-app.md section 4.6 "The permission, the subscription and the registration"; docs/specs/push/push.md section 4.6 "The representation of a web push subscription"
- Files: change `src/webapp/public/app.js`; create `tests/webapp-subscribe.test.ts`
- Gives:
  - `BrowserLike` in `src/webapp/public/app.js`: `interface BrowserLike { permission(): Promise<string>; subscribe(options: object): Promise<object | null>; getSubscription(): Promise<object | null>; unsubscribe(): Promise<boolean> }`
  - `deviceIdentifier` in `src/webapp/public/app.js`: `deviceIdentifier(storage: Storage): string`
  - `subscribeAndRegister` in `src/webapp/public/app.js`: `subscribeAndRegister(browser: BrowserLike, storage: Storage, vapidKey: string, fetchFn: typeof fetch): Promise<Outcome<number>>`
- Uses: none

**Goal.** The page subscribes to push with the VAPID key of the gateway and registers a notifier with its device identifier. It subscribes again at every open with the permission granted.

**Steps**
1. Add `BrowserLike`, `deviceIdentifier` and `subscribeAndRegister` to `src/webapp/public/app.js`. The function `deviceIdentifier` reads `device_id` from the local storage and writes a new identifier when the key is absent.
2. The function `subscribeAndRegister` asks the `BrowserLike` for the permission and then for a subscription with `userVisibleOnly` true and the VAPID public key as the application server key.
3. If the browser refuses the subscription or the subscription has an `expirationTime` in the past, the page removes the subscription and asks for a new one.
4. The page sends the subscription as the `token` of a device registration with the platform `webpush` and the device identifier of `deviceIdentifier`.
5. The page sends the registration to `/v1/webapp/registration` with the cookie of its sign-in session and with no `Authorization` header.
6. The page subscribes and registers again each time it opens with the permission `granted`.
7. The page keeps the identifier in the local storage, so a second open sends the same `device_id`.
8. The page shows the state that follows from the status of the registration.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-31: every open with the permission registers again` | `tests/webapp-subscribe.test.ts` | Two opens with the permission `granted` send two registrations to `/v1/webapp/registration`. |
| `WEB-32: the options of the subscription hold the key` | same | The options of the subscription hold `userVisibleOnly` true and the `applicationServerKey` of the VAPID public key. |
| `WEB-33: a refused or expired subscription is replaced` | same | A refused subscription and a subscription with an `expirationTime` in the past give a new subscription with another endpoint. |
| `WEB-34: the registration holds the platform and the token` | same | The body of the registration holds the platform `webpush` and a `token` with the `endpoint` and the `keys` of the subscription. |
| `WEB-35: the registration carries the cookie` | same | The request of the registration holds the cookie `__Host-session` and no `Authorization` header. |
| `WEB-36: the device identifier stays the same` | same | The second registration holds the same `device_id` and the gateway answers the status `200`. |

**Acceptance**

```sh
bun test tests/webapp-subscribe.test.ts
bun run check
```

Expected: `6 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The page writes no token of a session to the local storage.
- [ ] The page sends one registration for one open.

### M1-S3-T13 Show the notification and run the demonstration

- Size: medium
- Depends on: M1-S3-T07, M1-S3-T12
- Implements: WEB-38, WEB-39, WEB-41
- Read: docs/specs/web-app/web-app.md section 4.7 "The display of a push notification"; docs/specs/web-app/web-app.md section 4.8 "The brand assets of Tukyr"
- Files: create `src/webapp/public/sw.js`; create `scripts/demo-s3.ts`; create `tests/service-worker.test.ts`
- Gives:
  - `notificationTitle` in `src/webapp/public/sw.js`: `notificationTitle(): string`
  - `notificationBody` in `src/webapp/public/sw.js`: `notificationBody(payload: unknown): string`
  - `notificationOptions` in `src/webapp/public/sw.js`: `notificationOptions(payload: unknown): object`
- Uses: none

**Goal.** The service worker shows a notification for every push event, with the title and the body of the payload. It shows no other field of the payload.

**Steps**
1. Create `src/webapp/public/sw.js` with `notificationTitle`, `notificationBody` and `notificationOptions`. The worker listens to the `push` event and to the `notificationclick` event.
2. The function `notificationTitle` gives the title `New message`.
3. The function `notificationBody` gives the `text` field of the payload, or the body `You have a new message.` when the payload is not a JSON object with a `text` field.
4. The function `notificationOptions` gives the body and no other field of the payload.
5. The worker shows a notification for every `push` event, also for a payload that it cannot read.
6. A tap on a notification focuses an open window of the web app or opens the start URL `/`.
7. The demonstration script `scripts/demo-s3.ts` starts a gateway with a test push service, publishes a message for a member without a session and for a notifier outside the group, and prints one line for each alert.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-38: the notification has the title and the text` | `tests/service-worker.test.ts` | A push payload with the text `display-marker-4` gives a notification with the title `New message` and the body `display-marker-4`. |
| `WEB-39: a payload that is not JSON gives the generic body` | same | A push message that is not JSON gives a notification with the title `New message` and the body `You have a new message.` |
| `WEB-41: the notification shows only the text field` | same | A payload with the fields `text`, `message_id` and `topic` gives a notification that shows only the text `display-marker-4`. |

**Acceptance**

```sh
bun test tests/service-worker.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The worker shows a notification for every push event, because iOS revokes the permission of a web app that shows none.
- [ ] The demonstration script reads no secret of a person.

## Carried

None.

## Not by test

| Requirement | How it is verified |
| --- | --- |
| WEB-25 | On an iPhone with iOS 16.4 or later, the person opens the page in a Safari tab and reads the message of the state `install`. |
| WEB-28 | On an iPhone, the person opens the web app from the Home Screen, sees no permission request and taps `Enable notifications`. |
| WEB-37 | On an iPhone, the person sends three push notifications to the web app and counts three notifications. |
| WEB-40 | On an iPhone, the person taps a notification and sees the web app come to the front. |

## Sprint check

```sh
bun run check
bun test tests/push-payload.test.ts tests/push-fallback.test.ts tests/push-results.test.ts tests/subscription.test.ts tests/endpoint.test.ts tests/webpush.test.ts tests/vapid.test.ts tests/webapp-files.test.ts tests/signin.test.ts tests/signin-sessions.test.ts tests/webapp-registration.test.ts tests/webapp-page.test.ts tests/webapp-subscribe.test.ts tests/service-worker.test.ts
```

Expected: exit code 0; `74 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches a message alert and an offline alert at the test push service.

```sh
bun run scripts/demo-s3.ts
```

Expected: `message alert sent for topic alerts` and `offline alert sent for notifier n1`

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M1-S3-T01 | none | The two payloads are plain functions over the message. |
| M1-S3-T02 | none | The fallback reads the queue, the sessions and the devices. |
| M1-S3-T03 | none | The classification and the retries are plain functions over the answer. |
| M1-S3-T04 | none | The subscription checks are plain functions over the request. |
| M1-S3-T05 | none | The endpoint check is a plain function over a replaceable lookup. |
| M1-S3-T06 | none | The Web Push request uses the built-in cryptography and fetch. |
| M1-S3-T07 | none | The files and the manifest are plain files of the web app. |
| M1-S3-T08 | none | The sign-in uses the built-in fetch and cryptography of the runtime. |
| M1-S3-T09 | none | The sessions and the hint of the page are plain modules. |
| M1-S3-T10 | none | The registration route is a plain module over the router and the store. |
| M1-S3-T11 | none | The states of the page are plain functions over the environment. |
| M1-S3-T12 | none | The subscription of the page is a plain function over a replaceable browser. |
| M1-S3-T13 | none | The service worker and the demonstration script need no skill. |
