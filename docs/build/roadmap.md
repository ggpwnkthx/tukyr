# Roadmap

This file gives the milestones and sprints of the build plan of Tukyr, in the sequence of work.
Each requirement of `docs/specs/` is in exactly one sprint or in the section Deferred.
The plan builds one gateway process that delivers an encrypted message to the Home Screen web app of an iPhone.

How to read a sprint entry:

- `Requirements` uses the short form `REQ 1-9, 40; SYS 20-29`. It means REQ-1 to REQ-9, REQ-40 and SYS-20 to SYS-29.
- `Specifications` gives the files below `docs/specs/`.
- `Depends on` names the sprint that must be complete first. Sprints run in the sequence of this file.
- A sprint has 3 to 15 numbered task cards.
- `Deliveries` are statements that a test or a command shows. The sprint file must cover each of them.

## Summary

| Sprint | Title | Requirements |
| --- | --- | --- |
| M1-S1 | The gateway, the sessions and the devices | 85 |
| M1-S2 | The groups, the messages and the receipts | 81 |
| M1-S3 | The push fallback and the web app | 80 |
| Total | 3 sprints | 246 |

## M1 tukyr

Directory: docs/build/m1-tukyr/
Goal: A gateway accepts authenticated sessions, delivers the encrypted messages of the groups of its accounts and sends a push notification to the web app of an iPhone.
Exit demonstration: `bun run scripts/demo-s3.ts`
Expected result: `message alert sent for topic alerts` and `offline alert sent for notifier n1`

1. Run `bun install` in the repository.
2. Run `bun run check` and read the result of the type check and of the tests.
3. Run `bun run scripts/demo-s3.ts` and watch the lines of the result.

### M1-S1 The gateway, the sessions and the devices

- Goal: A gateway process starts from its environment, checks the connection token of a member, opens a session and registers a device.
- Requirements: GTW 1-11, 14-17, 21-23, 27-38; SES 1-2, 4-41; PSH 1-13, 15-16
- Specifications: docs/specs/gateway/gateway.md, docs/specs/session/session.md, docs/specs/push/push.md
- Depends on: none
- Deliveries:
  - A gateway starts from the environment and answers its health paths.
  - A request with a valid connection token and proof of possession passes the check, and each invalid token is refused.
  - A member opens a session that receives a heartbeat, and each limit closes a session with its code.
  - A client, a notifier and a tokenless device register, and a removed device leaves no pending event.
  - A signed operator request revokes an account, and the demonstration script shows a session and a registration.
- Carried: None.

### M1-S2 The groups, the messages and the receipts

- Goal: Members publish key packages, create groups and change them with commits, and a message reaches every member of a group in order.
- Requirements: GRP 1-35; MSG 1-36, 39-46; GTW 18-19
- Specifications: docs/specs/groups/groups.md, docs/specs/messaging/messaging.md, docs/specs/gateway/gateway.md
- Depends on: M1-S1
- Deliveries:
  - A member publishes key packages, and the gateway checks each one and keeps a pool.
  - A member creates a group, and a commit adds and removes members after the check of the key package list.
  - A service and a member send a message, and each failed check gives its status.
  - A message gets its identifier, its sequence number and one pending event for each member.
  - A member receives the events on its session, and its receipts remove them from the queue.
  - The demonstration script shows an encrypted message from one device to another.
- Carried: None.

### M1-S3 The push fallback and the web app

- Goal: A device without a session receives a push notification, and the web app of an iPhone shows it.
- Requirements: PSH 14, 17-48, 51-52; MSG 37-38, 47; WEB 1-41; GTW 20
- Specifications: docs/specs/push/push.md, docs/specs/messaging/messaging.md, docs/specs/web-app/web-app.md, docs/specs/gateway/gateway.md
- Depends on: M1-S2
- Deliveries:
  - A member without a session receives a message alert, and a device outside the group receives an offline alert.
  - The gateway sends a Web Push request that the test push service can decrypt, and it checks the endpoint again before each send.
  - A provider answer gives its result and its reason, and the gateway retries after the configured times.
  - The gateway serves the files of the web app and signs the person in with a bound connection token.
  - The page shows its state, subscribes and registers a notifier, and the service worker shows a notification.
  - The demonstration script shows a message alert and an offline alert.
- Carried: None.

## Deferred

| Requirement | Reason |
| --- | --- |
| GTW-12, GTW-13 | The metrics path is an operator convenience, and the first slice shows health and readiness. |
| GTW-24 to GTW-26 | The audit events need a person who reviews them, and the log lines of the first slice name each event. |
| GTW-39 to GTW-42 | The transport hardening needs a deployment with a proxy and a certificate, and no card of this plan has one. |
| SES-3 | The trusted proxy header needs a deployment behind a proxy, and the first slice runs without one. |
| PSH-49, PSH-50 | The adapters of APNs and FCM need credentials of the providers, and the first slice delivers through Web Push. |

## Partly deferred

| Requirement | Sprint | Part in the plan | Part that is deferred |
| --- | --- | --- | --- |
| PSH-17 | M1-S3 | The gateway sends a push notification through the adapter of the platform of a web push device. | The adapters of APNs and FCM are deferred with PSH-49 and PSH-50. |

## Checks by a person

| Requirement | From | What the person does |
| --- | --- | --- |
| WEB-25 | M1-S3 | On an iPhone with iOS 16.4 or later, the person opens the page in a Safari tab and reads the message of the state `install`. |
| WEB-28 | M1-S3 | On an iPhone, the person opens the web app from the Home Screen, sees no permission request and taps `Enable notifications`. |
| WEB-37 | M1-S3 | On an iPhone, the person sends three push notifications to the web app and counts three notifications. |
| WEB-40 | M1-S3 | On an iPhone, the person taps a notification and sees the web app come to the front. |
