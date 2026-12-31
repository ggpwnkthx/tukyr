# Tukyr

Tukyr is a messaging gateway: one TypeScript process on the Bun runtime that serves the sessions of its members, its HTTP routes and the files of its web app.
It holds no key of a group and reads no message: it delivers the events of a group to its members and sends push notifications to the devices that have no session.

## Install

    bun install

## Settings

The gateway reads its settings from environment variables. These settings are required:

| Setting | Value |
| --- | --- |
| `DATA_DIR` | The directory of the data of the gateway. It is created when it does not exist. |
| `DATA_KEY_FILE` | A file of mode `0600` that holds the base64url of the key that seals the device tokens. |

A start that lacks a required setting, or that has a setting that is not valid, writes one line that names each setting and stops with the exit code 1.

Every other setting is optional and has a default. `src/config.ts` lists them all: `PORT` (8080), the token issuer (`OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_SCOPE`), `ORIGIN_ALLOWLIST`, `PUBLISH_POLICY`, `OPERATOR_KEYS`, `PUBLIC_ORIGIN` and the limits of the gateway. A few of them decide what the gateway accepts:

- Web Push needs `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY_FILE`, all three or none. Without them the gateway starts, writes the warning `push_disabled` and sends no push notification. If `PUSH_ADAPTERS` names `webpush`, the start fails without them.
- No session opens until `OIDC_ISSUER`, `OIDC_AUDIENCE` and `OIDC_SCOPE` are set.
- A session that carries an `Origin` header needs that origin in `ORIGIN_ALLOWLIST`.
- A service can publish only when a rule of `PUBLISH_POLICY` permits it.
- The routes of an operator need `OPERATOR_KEYS`.
- The path `/readyz` answers 503 until the keys of the token issuer can be read.

## Start and stop

    bun run start

`bun run src/main.ts` starts the same process. It writes one JSON object per line to its standard output.

The process stops on `SIGTERM` (`kill`) and on `SIGINT` (Ctrl+C): it accepts no new request, finishes the requests that are in flight, closes every session with code 1012 and exits with code 0.

## Checks

    bun run check
    bun test tests/gateway.test.ts
    bun run scripts/demo-m1-s1.ts

`bun run check` runs the type check and every test. The demonstrations are the six scripts `scripts/demo-*.ts`. The tests and the demonstrations use a test issuer and a test push service on the loopback interface: they need no provider and no credential of a person.

## TLS

The gateway listens without TLS, and it must be reached over HTTPS. A reverse proxy that ends TLS stands in front of it and forwards to the `PORT` of the gateway, the WebSocket upgrade of `/v1/connect` included.

Set `PUBLIC_ORIGIN` to the `https` origin at which the proxy is reached, for example `https://gateway.example`. The gateway then builds the requests of its modules with that origin, which a session, the files of the web app and the proofs of possession require. When `PUBLIC_ORIGIN` is set, the operator is responsible for the encryption in front of the gateway: it reads no forwarded header.
