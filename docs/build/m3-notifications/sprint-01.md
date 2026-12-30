# M3-S1 Push delivery

Milestone: M3 notifications
Sprint: M3-S1
Depends on: M1-S2
Requirements: PSH 14, 17-48, 51-52; MSG 37-38, 47
Specifications: docs/specs/push/push.md, docs/specs/messaging/messaging.md
Tasks: 6
New dependencies: none

## Goal

A device without a session receives a message alert, and a device outside the group receives an offline alert.
The gateway checks the endpoint again, records the provider result and retries.
A script shows one message alert and one offline alert at a test push service.

## Prerequisites

Each card starts after its own dependencies. The M1-S2 acceptance gate must pass before this sprint completes.

```sh
bun run check
```

Expected: exit code 0

## Deliveries

- D1: A member without a session receives a message alert, and a device outside the group receives an offline alert (M3-S1-T01, M3-S1-T02)
- D2: A provider answer gives its result and its reason, and the gateway retries after the configured times (M3-S1-T03)
- D3: The gateway checks a web push subscription and its endpoint before each send (M3-S1-T04, M3-S1-T05)
- D4: The test push service decrypts the request, and the demonstration script shows both alerts (M3-S1-T06)

## Tasks

### M3-S1-T01 Build the payload of a push notification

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

### M3-S1-T02 Request the alerts of a message

- Size: medium
- Depends on: M3-S1-T01, M1-S2-T02, M2-S2-T05
- Implements: MSG-37, MSG-38, MSG-47, PSH-14, PSH-17, PSH-20, PSH-23, PSH-52
- Read: docs/specs/messaging/messaging.md section 4.10 "Push fallback"; docs/specs/push/push.md section 4.4 "The adapters and the two kinds of push notification"
- Files: create `src/push/fallback.ts`; create `tests/push-fallback.test.ts`
- Gives:
  - `PushOptions` in `src/push/fallback.ts`: `interface PushOptions { ttlSeconds: number; urgency: string; topic: string | null }`
  - `PushResult` in `src/push/fallback.ts`: `interface PushResult { result: string; reason: string | null; status: number | null; retryAfter: number | null }`
  - `PushSender` in `src/push/fallback.ts`: `interface PushSender { send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> }`
  - `requestMessageAlerts` in `src/push/fallback.ts`: `requestMessageAlerts(records: RecordStore, registry: SessionRegistry, devices: DeviceStore, adapters: Map<string, PushSender>, revocations: RevocationStore, clock: Clock, message: MessageRecord, group: GroupRecord): Promise<Outcome<number>>`
  - `requestOfflineAlerts` in `src/push/fallback.ts`: `requestOfflineAlerts(records: RecordStore, registry: SessionRegistry, devices: DeviceStore, adapters: Map<string, PushSender>, revocations: RevocationStore, message: MessageRecord, group: GroupRecord): Promise<Outcome<number>>`
  - `createAlertPublisher` in `src/push/fallback.ts`: `createAlertPublisher(records: RecordStore, registry: SessionRegistry, devices: DeviceStore, adapters: Map<string, PushSender>, revocations: RevocationStore, clock: Clock, readGroup: (id: string) => Promise<Outcome<GroupRecord>>): (message: MessageRecord) => Promise<void>`
- Uses:
  - `RecordStore` in `src/store/records.ts`: `interface RecordStore { read(kind: string, id: string): Promise<Outcome<string>>; write(kind: string, id: string, value: string): Promise<Outcome<void>>; remove(kind: string, id: string): Promise<Outcome<void>>; list(kind: string): Promise<Outcome<string[]>> }` (M1-S1-T02)
  - `SessionRegistry` in `src/session/registry.ts`: `interface SessionRegistry { add(session: Session): void; ofDevice(account: string, deviceId: string): Session[]; ofAccount(account: string): Session[]; remove(session: Session): void }` (M1-S2-T02)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `DeviceRecord` in `src/store/devices.ts`: `interface DeviceRecord { account: string; deviceId: string; platform: string; kind: string; token: string | null; keyPackages: string[] }` (M1-S1-T02)
  - `RevocationStore` in `src/store/revocations.ts`: `interface RevocationStore { add(account: string): Promise<Outcome<void>>; remove(account: string): Promise<Outcome<void>>; isRevoked(account: string): Promise<Outcome<boolean>> }` (M1-S1-T07)
  - `GroupRecord` in `src/groups/groups.ts`: `interface GroupRecord { id: string; kind: string; accounts: string[]; service: string | null; epoch: number; members: string[]; broken: boolean }` (M2-S1-T03)
  - `MessageRecord` in `src/messaging/publish.ts`: `interface MessageRecord { id: string; sender: string; recipient: string; channel: string; groupId: string; topic: string; sequence: number; expiresAt: number; message: string }` (M2-S2-T05)
  - `PushPayload` in `src/push/payload.ts`: `interface PushPayload { text: string; messageId: string | null; topic: string | null; sequence: number | null }` (M3-S1-T01)
  - `messageAlertPayload` in `src/push/payload.ts`: `messageAlertPayload(messageId: string, topic: string, sequence: number, displayText: string | null): PushPayload` (M3-S1-T01)
  - `offlineAlertPayload` in `src/push/payload.ts`: `offlineAlertPayload(): PushPayload` (M3-S1-T01)
  - `checkDisplayText` in `src/push/payload.ts`: `checkDisplayText(text: string | null): Outcome<string | null>` (M3-S1-T01)
  - `Clock` in `src/clock.ts`: `interface Clock { now(): number }` (M1-S1-T01)

**Goal.** A member of a group without a session gets a message alert, and a device outside the group gets an offline alert. A device of the platform `none` and a revoked account get no push notification. A publisher hook requests both alert kinds for each new message.

**Steps**
1. Create `src/push/fallback.ts` with `PushOptions`, `PushResult`, `PushSender`, `requestMessageAlerts`, `requestOfflineAlerts` and `createAlertPublisher`. One request is one record of `RecordStore` with the kind `alert-request`.
2. `requestMessageAlerts` selects group members without a session and sends through the adapter of each device platform.
3. A message alert uses `messageAlertPayload`, `checkDisplayText` and the newest sequence for one device and topic.
4. `requestOfflineAlerts` selects recipient devices outside the group and sends `offlineAlertPayload` to no member or tokenless device.
5. `RevocationStore` blocks both alert kinds, and a receipt later than 30 seconds requests one message alert.
6. `createAlertPublisher` reads the group of a new message, calls both request functions and returns after their results are recorded.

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
- [ ] `createAlertPublisher` sends no alert for a message that has no group.

### M3-S1-T03 Classify the answer of a provider and retry

- Size: medium
- Depends on: M3-S1-T02
- Implements: PSH-24, PSH-25, PSH-26, PSH-27, PSH-28, PSH-29
- Read: docs/specs/push/push.md section 4.5 "The results of a provider and the retries"; docs/build/conventions.md section 6 "Simulated and real checks"
- Files: create `src/push/results.ts`; create `tests/push-results.test.ts`
- Gives:
  - `classifyAnswer` in `src/push/results.ts`: `classifyAnswer(status: number | null, retryAfter: number | null): PushResult`
  - `RetryPlan` in `src/push/results.ts`: `interface RetryPlan { delays: number[]; attempt: number }`
  - `createRetryPlan` in `src/push/results.ts`: `createRetryPlan(): RetryPlan`
  - `sendWithRetries` in `src/push/results.ts`: `sendWithRetries(sender: PushSender, device: DeviceRecord, payload: PushPayload, options: PushOptions, plan: RetryPlan, sleep: (seconds: number) => Promise<void>): Promise<Outcome<PushResult>>`
- Uses:
  - `PushSender` in `src/push/fallback.ts`: `interface PushSender { send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> }` (M3-S1-T02)
  - `PushResult` in `src/push/fallback.ts`: `interface PushResult { result: string; reason: string | null; status: number | null; retryAfter: number | null }` (M3-S1-T02)
  - `PushOptions` in `src/push/fallback.ts`: `interface PushOptions { ttlSeconds: number; urgency: string; topic: string | null }` (M3-S1-T02)
  - `PushPayload` in `src/push/payload.ts`: `interface PushPayload { text: string; messageId: string | null; topic: string | null; sequence: number | null }` (M3-S1-T01)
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

### M3-S1-T04 Check a web push subscription and match it

- Size: medium
- Depends on: M1-S1-T02, M1-S2-T05, M1-S2-T07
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

### M3-S1-T05 Resolve the endpoint and check it again

- Size: medium
- Depends on: M3-S1-T04
- Implements: PSH-38, PSH-39, PSH-40
- Read: docs/specs/push/push.md section 4.8 "The checks of a web push endpoint"; docs/build/conventions.md section 7 "The revalidation of an endpoint"
- Files: create `src/push/endpoint.ts`; change `src/push/devices.ts`; create `tests/endpoint.test.ts`
- Gives:
  - `DnsLookup` in `src/push/endpoint.ts`: `type DnsLookup = (host: string) => Promise<Outcome<string[]>>`
  - `resolveEndpoint` in `src/push/endpoint.ts`: `resolveEndpoint(subscription: WebPushSubscription, lookup: DnsLookup): Promise<Outcome<string[]>>`
  - `checkEndpointBeforeSend` in `src/push/endpoint.ts`: `checkEndpointBeforeSend(subscription: WebPushSubscription, allowlist: string[], lookup: DnsLookup): Promise<Outcome<void>>`
- Uses:
  - `WebPushSubscription` in `src/push/subscription.ts`: `interface WebPushSubscription { endpoint: string; expirationTime: number | null; keys: { p256dh: string; auth: string } }` (M3-S1-T04)
  - `checkSubscription` in `src/push/subscription.ts`: `checkSubscription(subscription: WebPushSubscription, allowlist: string[]): Outcome<void>` (M3-S1-T04)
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

### M3-S1-T06 Send the Web Push request

- Size: medium
- Depends on: M3-S1-T03, M3-S1-T05
- Implements: PSH-41, PSH-42, PSH-43, PSH-44, PSH-45, PSH-46, PSH-47, PSH-48
- Read: docs/specs/push/push.md section 4.9 "The Web Push request"; docs/specs/push/push.md section 4.5 "The results of a provider and the retries"
- Files: create `src/push/webpush.ts`; change `src/config.ts`; create `scripts/demo-m3-s1.ts`; create `tests/webpush.test.ts`; create `tests/vapid.test.ts`
- Gives:
  - `encryptPayload` in `src/push/webpush.ts`: `encryptPayload(payload: PushPayload, subscription: WebPushSubscription): Promise<Outcome<Uint8Array>>`
  - `vapidHeader` in `src/push/webpush.ts`: `vapidHeader(subject: string, audience: string, publicKey: string, privateKey: CryptoKey, expiresAt: number): Promise<Outcome<string>>`
  - `createWebPushAdapter` in `src/push/webpush.ts`: `createWebPushAdapter(config: Config, fetchFn: typeof fetch, clock: Clock, lookup: DnsLookup): PushSender`
  - `runPushDemo` in `scripts/demo-m3-s1.ts`: `runPushDemo(): Promise<void>`
- Uses:
  - `Config` in `src/config.ts`: `interface Config // every setting of the gateway with its default` (M1-S1-T01)
  - `Clock` in `src/clock.ts`: `interface Clock { now(): number }` (M1-S1-T01)
  - `DnsLookup` in `src/push/endpoint.ts`: `type DnsLookup = (host: string) => Promise<Outcome<string[]>>` (M3-S1-T05)
  - `PushSender` in `src/push/fallback.ts`: `interface PushSender { send(device: DeviceRecord, payload: PushPayload, options: PushOptions): Promise<Outcome<PushResult>> }` (M3-S1-T02)
  - `PushPayload` in `src/push/payload.ts`: `interface PushPayload { text: string; messageId: string | null; topic: string | null; sequence: number | null }` (M3-S1-T01)
  - `PushOptions` in `src/push/fallback.ts`: `interface PushOptions { ttlSeconds: number; urgency: string; topic: string | null }` (M3-S1-T02)
  - `PushResult` in `src/push/fallback.ts`: `interface PushResult { result: string; reason: string | null; status: number | null; retryAfter: number | null }` (M3-S1-T02)
  - `WebPushSubscription` in `src/push/subscription.ts`: `interface WebPushSubscription { endpoint: string; expirationTime: number | null; keys: { p256dh: string; auth: string } }` (M3-S1-T04)
  - `checkEndpointBeforeSend` in `src/push/endpoint.ts`: `checkEndpointBeforeSend(subscription: WebPushSubscription, allowlist: string[], lookup: DnsLookup): Promise<Outcome<void>>` (M3-S1-T05)
  - `loadConfig` in `src/config.ts`: `loadConfig(env: Record<string, string | undefined>): Outcome<Config>` (M1-S1-T01)
  - `failure` in `src/result.ts`: `failure(reason: string, message: string): Failure` (M1-S1-T01)

**Goal.** The adapter encrypts the payload, signs the request and sends it to the endpoint of the subscription. The gateway checks the endpoint again before each send and records the result of the provider. A script shows both alert kinds at a test push service.

**Steps**
1. Create `src/push/webpush.ts` with `encryptPayload`, `vapidHeader` and `createWebPushAdapter`. The adapter sends one request to the endpoint for each push notification.
2. The function `encryptPayload` encrypts the payload with the keys of the subscription. A payload above 3993 bytes before the encryption gives `failure("too_large", "The payload is larger than 3993 bytes.")`.
3. Build `TTL`, `Urgency`, `Authorization` and `Topic`. Use whole seconds, `high`, `vapidHeader` and the topic pattern `[A-Za-z0-9_-]{1,32}`.
4. The adapter runs `checkEndpointBeforeSend` before each attempt, and a failed check sends no request and gives the result `"unknown"`.
5. A request with no activity for 10 seconds ends, and the adapter gives the result `"unknown"`.
6. `loadConfig` refuses an invalid VAPID subject, public key or private key, and its message names the setting.
7. Create `scripts/demo-m3-s1.ts` with `runPushDemo`. It starts a test push service, sends both payloads through `createWebPushAdapter` and prints the two alert lines.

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
- [ ] `scripts/demo-m3-s1.ts` uses no subscription of a person.

## Carried

None.

## Not by test

None.

## Sprint check

```sh
bun run check
bun test tests/push-payload.test.ts tests/push-fallback.test.ts tests/push-results.test.ts tests/subscription.test.ts tests/endpoint.test.ts tests/webpush.test.ts tests/vapid.test.ts
```

Expected: exit code 0; `37 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches both alerts at the test push service.

```sh
bun run scripts/demo-m3-s1.ts
```

Expected: `message alert sent for topic alerts` and `offline alert sent for notifier n1`

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M3-S1-T01 | none | The two payloads are plain functions over the message. |
| M3-S1-T02 | none | The fallback reads the queue, the sessions and the devices. |
| M3-S1-T03 | none | The classification and the retries are plain functions over the answer. |
| M3-S1-T04 | none | The subscription checks are plain functions over the request. |
| M3-S1-T05 | none | The endpoint check is a plain function over a replaceable lookup. |
| M3-S1-T06 | none | The Web Push request uses the built-in cryptography and fetch. |
