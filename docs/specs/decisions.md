# Decisions

This file lists the decisions that the requirements contain.
The writer of the specifications recommended the decisions that the design rules and the reference documents do not fix, and the orchestrator accepted them.
Each row gives the basis of its decision, thus a reader can see who made it.
The project owner can change each decision.

The column "Status" has one of these values:

- "Decided", with the date of the decision.
- "Needs the project owner". Only the project owner can decide the question. The row names the requirement that holds until then.

If a decision changes, change the requirements that the row names, then write the new date in the last column.
A number in this file does not change. The next free number is D-17.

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
