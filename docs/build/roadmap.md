# Roadmap

This file gives the milestones and sprints of the build plan of Tukyr, in the sequence of acceptance.
Each requirement of `docs/specs/` is in exactly one sprint or in the section Deferred.
The milestones M1 to M4 build one gateway process that delivers an encrypted message to the Home Screen web app of an iPhone.
The milestones M5 and M6 build a client library with which persons exchange private messages.

How to read a sprint entry:

- `Requirements` uses the short form `REQ 1-9, 40; SYS 20-29`. It means REQ-1 to REQ-9, REQ-40 and SYS-20 to SYS-29.
- `Specifications` gives the files below `docs/specs/`.
- `Depends on` names the acceptance gate of the sprint, not a start barrier for every card.
- A card starts when its own `Depends on` entries are complete, including entries in another sprint.
- Independent cards can run at the same time, and the messaging and notification milestones overlap.
- A sprint has 3 to 15 numbered task cards.
- `Deliveries` are statements that a test or a command shows. The sprint file must cover each of them.

## Summary

| Sprint | Title | Requirements |
| --- | --- | --- |
| M1-S1 | Foundation and authentication | 44 |
| M1-S2 | Sessions and devices | 41 |
| M2-S1 | Key packages and groups | 33 |
| M2-S2 | Messaging and receipts | 48 |
| M3-S1 | Push delivery | 38 |
| M3-S2 | Web application | 42 |
| M4-S1 | Token exchange and bound sign-in | 64 |
| M5-S1 | Identity keys and invite links | 41 |
| M5-S2 | Private conversations | 44 |
| M6-S1 | Group chats | 49 |
| Total | 10 sprints | 444 |

## M1 gateway

Directory: docs/build/m1-gateway/
Goal: A gateway starts, authenticates members and operators, opens sessions and registers and removes devices.
Exit demonstration: `bun run scripts/demo-m1-s2.ts`
Expected result: `session opened for account a1`, `device d1 registered`, `device d1 removed` and `gateway stopped`
Exit checks:

1. Run `bun install` in the repository.
2. Run `bun run check` and read the result of the type check and of the tests.
3. Run `bun run scripts/demo-m1-s2.ts` and watch the lines of the result.

### M1-S1 Foundation and authentication

- Goal: The gateway starts from its environment and checks connection tokens, proofs of possession and operator credentials.
- Requirements: GTW 1-11, 16-17, 21-23, 27-38; SES 8-22; PSH 11
- Specifications: docs/specs/gateway/gateway.md, docs/specs/session/session.md, docs/specs/push/push.md
- Depends on: none
- Deliveries:
  - The project stores its configuration and records and answers its health paths.
  - A valid connection token and proof of possession pass, and each invalid value is refused.
  - A signed operator request revokes an account, and the demonstration script shows the checks.
- Carried: None.

### M1-S2 Sessions and devices

- Goal: A member opens a bounded session, and each device kind registers and leaves no event after removal.
- Requirements: GTW 14-15; SES 1-2, 4-7, 23-41; PSH 1-10, 12-13, 15-16
- Specifications: docs/specs/gateway/gateway.md, docs/specs/session/session.md, docs/specs/push/push.md, docs/specs/messaging/messaging.md
- Depends on: M1-S1
- Deliveries:
  - A member opens a session that receives a heartbeat, and each limit closes it with its code.
  - A client, a notifier and a tokenless device register.
  - A removed device leaves no session and no pending event.
  - The gateway stops in order, and the demonstration script shows the sprint.
- Carried: None.

## M2 messaging

Directory: docs/build/m2-messaging/
Goal: Members create groups, publish encrypted messages and receive ordered events with receipts.
Exit demonstration: `bun run scripts/demo-m2-s2.ts`
Expected result: `message published for topic alerts` and `event 1 delivered to d2`
Exit checks:

1. Run `bun run check` and read the result of the type check and of the tests.
2. Run `bun run scripts/demo-m2-s2.ts` and watch the lines of the result.

### M2-S1 Key packages and groups

- Goal: Members publish key packages, create groups and change them with commits in event order.
- Requirements: GRP 1-27, 31-35; GTW 18
- Specifications: docs/specs/groups/groups.md, docs/specs/gateway/gateway.md
- Depends on: M1-S2
- Deliveries:
  - A member publishes key packages, and the gateway checks each one and keeps a pool.
  - A member creates a group, and a commit adds and removes members after the key package check.
  - The gateway numbers group events, marks a broken group and shows the sprint.
- Carried: None.

### M2-S2 Messaging and receipts

- Goal: A service and a member publish messages, and members receive ordered events and remove them with receipts.
- Requirements: MSG 1-36, 39-46; GRP 28-30; GTW 19
- Specifications: docs/specs/messaging/messaging.md, docs/specs/groups/groups.md, docs/specs/gateway/gateway.md
- Depends on: M2-S1
- Deliveries:
  - The gateway keeps grants, topic settings, pending events and sequence numbers.
  - A member receives events on its session, and its receipts remove them from the queue.
  - A service and a member publish a message, and each failed check gives its status.
  - A publish frame answers its sender, the last receipt drops the message copy and the script shows delivery.
- Carried: None.

## M3 notifications

Directory: docs/build/m3-notifications/
Goal: The gateway sends push alerts and the web app registers a notifier and shows the notification.
Exit demonstration: `bun run scripts/demo-m3-s2.ts`
Expected result: `notifier n1 registered`, `message published for topic alerts`, `message alert sent for topic alerts` and `offline alert sent for notifier n1`
Exit checks:

1. Run `bun run check` and read the result of the type check and of the tests.
2. Run `bun run scripts/demo-m3-s2.ts` and watch the lines of the result.

### M3-S1 Push delivery

- Goal: A device without a session receives the right alert through a checked endpoint and a retrying adapter.
- Requirements: PSH 14, 17-48, 51-52; MSG 37-38, 47
- Specifications: docs/specs/push/push.md, docs/specs/messaging/messaging.md
- Depends on: M1-S2
- Deliveries:
  - A member without a session receives a message alert, and a device outside the group receives an offline alert.
  - A provider answer gives its result and its reason, and the gateway retries after the configured times.
  - The gateway checks a web push subscription and its endpoint before each send.
  - The test push service decrypts the request, and the demonstration script shows both alerts.
- Carried: None.

### M3-S2 Web application

- Goal: The web app signs a person in, registers a notifier and shows the notification of a published message.
- Requirements: WEB 1-41; GTW 20
- Specifications: docs/specs/web-app/web-app.md, docs/specs/push/push.md, docs/specs/gateway/gateway.md
- Depends on: M3-S1
- Deliveries:
  - The gateway serves the files of the web app and signs a person in with a bound connection token.
  - The gateway registers a notifier for the account of the sign-in session.
  - The page shows its state, subscribes and registers, and the service worker shows a notification.
  - The demonstration script registers a notifier, publishes a message and sends its alerts.
- Carried: None.

## M4 token exchange

Directory: docs/build/m4-exchange/ (the sprint file is not written: the sprint was built from the decided design of the project owner of 2026-12-31)
Goal: A member gets a connection token from a token pair of a listed issuer, a new device registers with a registration token, and the web sign-in uses the binding that the issuer asserts.
Exit demonstration: none. The sprint was built from the decided design of the project owner of 2026-12-31, so it has no sprint file and no demonstration script.
Exit checks:

1. Run `bun run check` and read the result of the type check and of the tests.

### M4-S1 Token exchange and bound sign-in

- Goal: The gateway exchanges a token pair and two proofs of possession for a minted connection token or a registration token, and the bound sign-in checks its token pair itself.
- Requirements: GTW 43-84; SES 42-45; PSH 53; WEB 42-58
- Specifications: docs/specs/gateway/gateway.md, docs/specs/session/session.md, docs/specs/push/push.md, docs/specs/web-app/web-app.md
- Depends on: M3-S2
- Deliveries:
  - A valid token pair with both proofs gives a minted token, and each failed check gives its status and its title.
  - A minted token opens a session and passes a route, and a restart voids it.
  - A new device registers with a registration token, which no session and no other route accepts.
  - A bound sign-in creates a sign-in session only for a pair whose ID token carries the nonce of the sign-in request and the binding to the key of the token request.
  - A gateway without the four settings behaves as before.
- Carried: None.

## M5 private messages

Directory: docs/build/m5-private/
Goal: Two persons verify each other with an invite link and exchange encrypted messages through a client library.
Exit demonstration: `bun run scripts/demo-m5-s2.ts`
Expected result: `message request from a2`, `a2 received: hello from a1`, `a1 received: hello from a2`, `the gateway holds no text` and `message deleted after 60 seconds`

1. Run `bun run check` and read the result of the type check and of the tests.
2. Run the exit demonstration and read its lines.

### M5-S1 Identity keys and invite links

- Goal: Two persons trade an invite link, and the library refuses a member that only the gateway vouches for.
- Requirements: IDN 1-3, 5-11, 13-34, 36-39, 42-44; LIB 2; PSH 54
- Specifications: docs/specs/identity/identity.md, docs/specs/client/client-library.md, docs/specs/push/push.md
- Depends on: M4-S1
- Deliveries:
  - A key package carries its protocol part through the gateway.
  - The library makes an identity key and keeps it encrypted.
  - An account creates an invite, and one other account redeems it one time.
  - One link gives both persons the identity key of the other, and a false member is refused.
  - Both persons compute the same safety number.
- Carried: None.

### M5-S2 Private conversations

- Goal: Two applications exchange encrypted and disappearing text messages through the client library.
- Requirements: IDN 4, 12, 35, 40-41; LIB 1, 3-24, 26-41
- Specifications: docs/specs/identity/identity.md, docs/specs/client/client-library.md
- Depends on: M5-S1
- Deliveries:
  - The library gets a token, registers its device and holds a session.
  - Two members exchange a message with keys that the gateway does not hold.
  - Each message arrives one time after a fault, a retry or a restart.
  - A person decides about a message request and blocks an account.
  - A message disappears after its timer, and the script shows the sprint.
- Carried: None.

## M6 group chats

Directory: docs/build/m6-chats/
Goal: Up to 100 accounts exchange encrypted messages in a chat.
Exit demonstration: `bun run scripts/demo-m6-s1.ts`
Expected result: `chat created by a1`, `a2 and a3 joined the chat`, `message of a1 reached a2 and a3`, `a3 left the chat` and `message of a2 did not reach a3`

1. Run `bun run check` and read the result of the type check and of the tests.
2. Run the exit demonstration and read its lines.

### M6-S1 Group chats

- Goal: Up to 100 accounts exchange messages in a chat whose admins control the members.
- Requirements: LIB 25, 42; CHT 1-40; MSG 48-51; GRP 36-37; GTW 85
- Specifications: docs/specs/chats/group-chats.md, docs/specs/client/client-library.md, docs/specs/messaging/messaging.md, docs/specs/groups/groups.md, docs/specs/gateway/gateway.md
- Depends on: M5-S2
- Deliveries:
  - An admin creates a chat and adds an account that knows the admin.
  - An admin changes the roles, and an account leaves the chat.
  - Each member gets the messages, and the post policy stops the others.
  - A new member reads the ratchet tree and joins.
  - Each client refuses a change that breaks a rule, and the script shows a chat.
  - A person blocks an account, and the blocked account cannot see it.
  - A stop of the gateway during a commit leaves each group usable.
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
| PSH-17 | M3-S1 | The gateway sends a push notification through the adapter of the platform of a web push device. | The adapters of APNs and FCM are deferred with PSH-49 and PSH-50. |

## Checks by a person

| Requirement | From | What the person does |
| --- | --- | --- |
| WEB-25 | M3-S2 | On an iPhone with iOS 16.4 or later, the person opens the page in a Safari tab and reads the message of the state `install`. |
| WEB-28 | M3-S2 | On an iPhone, the person opens the web app from the Home Screen, sees no permission request and taps `Enable notifications`. |
| WEB-37 | M3-S2 | On an iPhone, the person sends three push notifications to the web app and counts three notifications. |
| WEB-40 | M3-S2 | On an iPhone, the person taps a notification and sees the web app come to the front. |
| GTW-50, GTW-53, GTW-57, WEB-46, PSH-53 | M4-S1 | The person follows `docs/authentik.md` in a test installation of authentik 2026.11.1, completes a sign-in, registers a new device and decodes the token pair: the access token has the type `JWT` and the scope `tukyr`, and the ID token has the type `dpop+id_token`, the same `jti`, the same `sub` and a `cnf` claim. |
| LIB-5 | M5-S2 | The person starts a client with a token pair of a real authentik 2026.11.1 and sees an open session. |
| IDN-37 | M5-S1 | Two persons read the safety number to each other from two devices. |
