# Conventions

This page gives the rules that every task card of the build plan of Tukyr obeys.
The executor of a card reads this page before the card.
The project owner reads this page to see which checks a card proposes and which checks a person does.

## 1. The check command

The full check command of the project is `bun run check`.
The command runs the type check of section 2 and every test of the repository.
The last command of the acceptance of every card is `bun run check`.
Reason: one command tells the executor and the reviewer whether the whole project is intact.

| Rule | Reason |
| --- | --- |
| A card runs its own test file first and `bun run check` last. | A narrow command shows the fault of the card, and the full command shows the state of the project. |
| A card writes the expected exit status and the expected output of each command. | A reviewer compares the output with the proposal without guessing. |
| No command of this plan was run while the plan was written. | The product does not exist yet, so every result is a proposal. |

## 2. The strict type check

The type check is the strict mode of TypeScript with `noUncheckedIndexedAccess` and `noImplicitOverride`.
A source file declares no `any` and no non-null assertion.
Reason: a strict type check finds the faults that a test of a narrow path does not reach.

## 3. The layout of the source tree

The gateway is one process on the Bun runtime, and it has no second service.
The directory `src` holds the gateway, and its directory `src/client` holds the client library.
The client library runs in a browser, so it imports no module of Bun or of Node.
From the gateway it imports only `src/result.ts` and `src/clock.ts`.
The package `ts-mls` is the only runtime dependency, and only the client library uses it.
The directory `tests` holds the tests and the fixtures, and the directory `scripts` holds the demonstration scripts.
The data directory of a run is outside the source tree.
A card creates at most five source files and at most two components.
Reason: a small card is reviewable, and a vertical slice stays in one place.

## 4. The proposed interfaces

Every interface in a card is a design, and no interface of this plan exists yet.
A card gives each name one time, and a later card copies the entry of `Gives` into `Uses` without a change.
A step names a file of `Files` or a file of `Uses`, and it names no other path.
Reason: a copy of the entry keeps the signature of a name identical in every card that uses it.

## 5. Valid device fixtures

A test that registers a device uses a fixture of a valid device.
The fixtures live in `tests/fixtures`.

| Fixture | Contents | Reason |
| --- | --- | --- |
| A valid client device | A device identifier, the platform `webpush`, a valid web push subscription and one key package. | A client device needs key packages and a token, and a test that omits one gets a rejected registration. |
| A valid notifier | A device identifier, the platform `webpush` and a valid web push subscription. | A notifier holds no key, so a registration without key packages is valid. |
| A valid tokenless device | A device identifier, the platform `none` and no token. | A tokenless device is isolated, and a fixture with an empty token would match another device. |
| A valid web push subscription | An `https` endpoint on a host of the allowlist, a `p256dh` key of 65 bytes and an `auth` secret of 16 bytes. | The checks of section 7 reject every other subscription. |

Reason: a fixture that passes every check lets a test show the behavior of the card and not the checks of the registration.

## 6. Simulated and real checks

A test uses a test issuer, a test push service and a replaceable clock.
The test push service records each request and answers with the status that the test chooses.
A real provider, a real browser subscription and an iPhone need a person.
A card that needs a real provider names the requirement in the table `Not by test` of its sprint.
Reason: a simulated check is repeatable, and a real check has a cost and a credential that a test must not hold.

## 6.1 The size of the test suite

The project owner keeps the test suite small.
A test exists only for a numbered requirement or a limit of a specification, and its name starts with that number.
One requirement has one test, and one test can check several requirements.
A limit is checked on both sides in the same test.
A repaired fault gets no test of its own: the test of the requirement that it broke checks the case.
A card of a finished sprint can name a test that was joined with another one or removed later.

## 7. The revalidation of an endpoint

The gateway checks the endpoint of a web push subscription when a device registers and again before each send.
A card that sends a push notification runs the check again for every attempt.
Reason: a host can resolve to another address after the registration, and the gateway sends a request to that address.

## 8. The brand assets of the product

The two icons of the web app manifest come from `docs/brand/logo.svg`.
The project holds that logo and the notification sound in `docs/brand/notification/`.
The reference repository Symurg holds no brand asset.
The notification sound of the brand is not a part of the notification of the web app.
Reason: the logo is the identity of the product, and a service worker cannot play a sound.

## 9. The state of this plan

The specifications and this plan are a draft for review.
No command of this plan was run, and no result of a command is a fact.
The project owner decides the rows of `docs/specs/decisions.md` with the status `Needs the project owner`.
Reason: a passing static check of the documents is not a proof that the product works.

## 10. Scheduling and file ownership

- The sprint field `Depends on` is an acceptance gate for completion and not a start barrier for every card.
  Reason: independent cards can start as soon as their own prerequisites are complete.
- A card starts when each card in its `Depends on` field is complete, including a card in another sprint.
  Reason: cross-sprint work stays dependency driven and the messaging and notification milestones can overlap.
- A card that changes a file after another card depends on the earlier writer of that file.
  Reason: two cards cannot safely change one file at the same time.
- A demonstration card depends on every card that supplies its registration, publication, delivery or display path.
  Reason: a runnable demonstration needs each integration that it claims to show.
- Each milestone exit check runs `bun run check` and the demonstration of the milestone.
  Reason: the exit gate shows the state of the whole project and the behavior of the milestone.
