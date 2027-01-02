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
- The token exchange `POST /v1/token` exists only when `TOKEN_EXCHANGE_ISSUERS` lists an issuer. Without the setting the path answers 404. The setting needs `PUBLIC_ORIGIN`, which is the issuer of the minted tokens, and it must not list `PUBLIC_ORIGIN` as an issuer.

### The token exchange

A token issuer such as authentik gives an access token that names no key, so the gateway cannot use it as a connection token.
The token exchange turns the access token and the ID token of one token response, with two proofs of possession, into a short-lived connection token that the gateway mints itself.
With `"purpose": "device_registration"` and a `device_id` in the body, it gives a registration token for the first registration of a device: it is valid for at most 60 seconds, only at `POST /v1/devices` and only for that device.
Four optional settings belong to the exchange and to the sign-in of the web app.
With none of them set, the gateway behaves as it does without them.

| Setting | Default | What it does |
| --- | --- | --- |
| `TOKEN_EXCHANGE_ISSUERS` | absent | A JSON list of the issuers whose token pairs the exchange accepts, for example `[{"issuer":"https://auth.example/application/o/tukyr-app/","audience":"tukyr-app","token_types":["JWT"]}]`. `issuer` is the exact value of the `iss` claim, and `audience` is the value that the `aud` claim of the access token must contain. `token_types` is the allowlist of the `typ` header of the access token at the exchange; its default is `["at+jwt"]`, and authentik needs `["JWT"]`. If the setting is absent, the exchange does not exist and `POST /v1/token` answers 404. If it is set, `PUBLIC_ORIGIN` is required and must not be a listed issuer, and `OIDC_SCOPE` must not be `device_registration`. |
| `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE` | 10 | The maximum number of exchange requests of one account in one minute. |
| `OIDC_SIGNIN_SCOPES` | absent, which means `OIDC_SCOPE` alone | The space separated scopes of the web sign-in. `bound_key` among them turns on the issuer-asserted binding of the sign-in. |
| `OIDC_SIGNIN_CODE_HASH_CLAIM` | absent | The name of the claim that carries the hash of the code in the token request of the sign-in. The only value is `c_s256`. |

The guide [authentik as the token issuer](docs/authentik.md) tells an operator how to configure authentik 2026.11.1 for the exchange and how a service connects.
The guide was written from the source and the documentation of authentik, and none of it was tested against a real authentik installation.

## Start and stop

    bun run start

`bun run src/main.ts` starts the same process. It writes one JSON object per line to its standard output.

The process stops on `SIGTERM` (`kill`) and on `SIGINT` (Ctrl+C): it accepts no new request, finishes the requests that are in flight, closes every session with code 1012 and exits with code 0.

## Checks

    bun run check
    bun test tests/gateway.test.ts
    bun run scripts/demo-m1-s1.ts

`bun run check` runs the type check and every test. The demonstrations are the nine scripts `scripts/demo-*.ts`: `demo-m1-s1.ts`, `demo-m1-s2.ts`, `demo-m2-s1.ts`, `demo-m2-s2.ts`, `demo-m3-s1.ts`, `demo-m3-s2.ts`, `demo-m5-s1.ts`, `demo-m5-s2.ts` and `demo-m6-s1.ts`. The tests and the demonstrations use a test issuer and a test push service on the loopback interface: they need no provider and no credential of a person.

## TLS

The gateway listens without TLS, and it must be reached over HTTPS. A reverse proxy that ends TLS stands in front of it and forwards to the `PORT` of the gateway, the WebSocket upgrade of `/v1/connect` included.

Set `PUBLIC_ORIGIN` to the `https` origin at which the proxy is reached, for example `https://gateway.example`. The gateway then builds the requests of its modules with that origin, which a session, the files of the web app and the proofs of possession require. When `PUBLIC_ORIGIN` is set, the operator is responsible for the encryption in front of the gateway: it reads no forwarded header.
