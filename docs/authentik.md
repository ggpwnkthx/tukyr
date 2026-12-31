# authentik as the token issuer of Tukyr

This guide tells an operator how to configure authentik 2026.11.1 as the token issuer of Tukyr and how a service connects to the gateway.
It belongs to the token exchange of the gateway: `docs/specs/gateway/gateway.md` section 4.11 gives the exchange, and `docs/specs/decisions.md` section 7 gives its decisions.

**None of this guide was tested against a real authentik installation.**
Its statements about authentik come from the source code and the documentation of authentik 2026.11.1.
Check each value in a test installation before you use it in production: decode the tokens, read the discovery document of each provider and compare them with section 2.

## 1. What this guide covers

This guide includes:

- the tokens that the gateway expects from the issuer
- the providers of authentik and their settings
- the environment of the gateway
- the connection of a service, from its bootstrap to its offboarding
- the first registration of the device of an app
- the refusals of the gateway and their causes
- the order of a migration

This guide does not include:

- the installation of authentik and the flows of its users. The documentation of authentik has them.
- the checks of the exchange. `docs/specs/gateway/gateway.md` has them: GTW-43 to GTW-84.
- the sign-in of the web app. `docs/specs/web-app/web-app.md` has it: WEB-7 to WEB-58.

## 2. What the gateway expects from the issuer

The gateway accepts a token pair of a listed issuer: the access token and the ID token of one token response.
The table below gives the shape of the two tokens in authentik 2026.11.1.

| Token | Header | Claims |
| --- | --- | --- |
| Access token | `typ` is `JWT`, `alg` is `RS256` | `iss`, `sub`, `aud` (a string), `azp`, `scope`, `exp`, `iat`, `auth_time`, `acr`, `jti`, `uid`, and `nonce` in the authorization code grant. It has no `cnf` claim. |
| ID token | `typ` is `dpop+id_token` | `cnf` with a `jwk` member that holds the canonical public key of the bound key. The gateway also accepts a `jkt` member, the key thumbprint of the bound key, alone or beside the `jwk` of the same key. It has the same `jti` and the same `sub` as the access token. It has no `scope` claim. |

The gateway depends on three facts:

- **The pairing by `jti`.** The gateway pairs the access token and the ID token by their `jti` claim, and it refuses a pair whose `jti` claims are absent or differ (`Unpaired tokens`).
  authentik does not document this pairing.
  Its source of version 2026.11.1 shows it for the authorization code grant, the device code grant and the refresh grant: `views/token.py` encodes both tokens from one `IDToken`.
  If a later version of authentik drops the pairing, the gateway refuses every pair of that version.
- **The scope of the access token.** The gateway checks that the `scope` claim of the access token contains the scope `OIDC_SCOPE`.
  An ID token has no `scope` claim, so the gateway cannot check the scope on the ID token.
- **The type and the `cnf` claim of the ID token.** The gateway accepts only the type `dpop+id_token`.
  A pair that was made without the scope `bound_key` has an ID token of the type `JWT`, and the gateway refuses it as `Invalid ID token`.
  The `cnf` claim may hold a `jwk`, a `jkt` or both for the same key.
  A `jkt` is the key thumbprint that the issuer asserted, and the key of the binding proof must have that key thumbprint.
  authentik sends the `jwk`.
  A token of the type `dpop+id_token` without a `cnf` claim, or with a `cnf` claim that holds neither member, is refused as `Unbound token`.
  A `jwk` that is not a public key of a supported type, a `jkt` that is not a key thumbprint, and a `jwk` and a `jkt` of different keys are refused as `Unsupported binding key`.

The access token of authentik is never a connection token.
A session and a route of the gateway accept only a connection token of the type `at+jwt` that names the Ed25519 signature key of its member.
The access token of authentik has another type, and it names no key.

## 3. The providers

### 3.1 Two providers or one

The recommended layout has two OAuth2/OpenID providers:

| Provider | Client type | Who uses it |
| --- | --- | --- |
| The provider of the web sign-in | Confidential | The gateway, for the sign-in of a person in the web app. The gateway keeps the client secret in a file of mode `0600`. |
| The provider of the apps and the services | Public, with PKCE | The apps and the services, which keep no client secret. |

One public provider with PKCE for the web sign-in, the apps and the services is the simpler layout.
The web sign-in then sends no client secret, and the gateway needs no `OIDC_CLIENT_SECRET_FILE`.
This layout was not tested either.

The two providers must give the same subject for the same person: section 3.4 tells how.

### 3.2 The settings of each provider

The table below gives the settings of a provider.
The names are those of the administration interface of authentik; check them in the test installation.

| Setting | Value | Reason |
| --- | --- | --- |
| Issuer mode | Each provider has a different issuer. | The gateway tells the issuers apart by their `iss` claim. |
| Issuer | `https://auth.example/application/o/<slug>/`, with the trailing slash. | The `iss` claim of every token is this address. The `issuer` of `TOKEN_EXCHANGE_ISSUERS` and `OIDC_ISSUER` must be the exact value, the trailing slash included. |
| Client type | Confidential for the web sign-in, public for the apps and the services. | Section 3.1. |
| PKCE | Required, with the method `S256`, for a public provider. | A public client has no secret, so the code challenge protects the code. |
| Signing key | An RSA key. | The gateway verifies the signatures of the issuer with `OIDC_ALGORITHMS=RS256`. |
| Encryption key | None. | The gateway cannot read an encrypted ID token. |
| Scopes | The scope mappings of section 3.3. | The gateway needs the scope `tukyr`, the binding and, for a service, a refresh token. |
| Subject mode | A readable and stable mode, the same for every provider. | Section 3.4. |
| Access token validity | 30 minutes, which is a recommendation and is at most `TOKEN_MAX_LIFETIME_SECONDS` of the gateway (3600 seconds by default). The default of authentik is one hour (`hours=1`), which equals the default of `TOKEN_MAX_LIFETIME_SECONDS`. | The gateway refuses an access token whose lifetime is longer. A service exchanges a fresh pair about every half hour. |
| Refresh token validity | The time after which a service needs a new bootstrap. | Section 3.5. |
| Redirect URI | `https://gateway.example/auth/callback`, for the provider of the web sign-in. | The gateway receives the code of the sign-in at this address. |

Read the exact issuer and the addresses of the endpoints from the discovery document of the provider: `https://auth.example/application/o/<slug>/.well-known/openid-configuration`.
In authentik 2026.11.1 the addresses of the endpoints are the same for every provider:

- authorization: `https://auth.example/application/o/authorize/`
- token: `https://auth.example/application/o/token/`
- device authorization: `https://auth.example/application/o/device/`

The gateway reads the public keys of each issuer from the JWKS address of its metadata, and it verifies the certificate of that connection.
It refreshes the keys at least every hour and again when a token names an unknown key identifier.

### 3.3 The scopes

Attach these scope mappings to each provider:

| Scope mapping | Scope name | Why |
| --- | --- | --- |
| `goauthentik.io/providers/oauth2/scope-openid` (managed) | `openid` | The web sign-in asks for `openid`, and the provider returns an ID token for it. |
| `goauthentik.io/providers/oauth2/scope-bound_key` (managed) | `bound_key` | A client that asks for this scope gets a token pair whose ID token names the bound key in its `cnf` claim. |
| `goauthentik.io/providers/oauth2/scope-offline_access` (managed) | `offline_access` | A client that asks for this scope gets a refresh token. A service needs it; the web sign-in does not. |
| A scope mapping of your own | `tukyr` | The gateway checks that the `scope` claim of the access token contains `OIDC_SCOPE`, which is `tukyr` in this guide. |

A scope mapping takes effect only when the client asks for its scope:

- The web sign-in asks with `OIDC_SIGNIN_SCOPES`: section 4.
- A service asks in its device authorization request: section 5.2.

Check the result in the test installation: decode an access token and make sure that its `scope` claim contains `tukyr`.

### 3.4 The subject

The `sub` claim of a token pair is the account of Tukyr.
The subject mode of the provider decides which value the `sub` claim has.
Choose a mode with these three properties:

- **Readable.** An operator reads the account in the publish policy and in the revocation.
  The mode `username` is readable; the guide uses it in its examples.
- **Stable.** The value of a user never changes.
  Never rename a user: a new username is a new account in Tukyr, and the groups and the grants of the old account stay with the old account.
- **The same in every provider.** A person who signs in through the provider of the web sign-in and whose app uses the provider of the apps must get one account in Tukyr, not two.

The default mode of authentik derives the subject from the user ID.
The guide does not use it: its value is opaque, and a value that differs between two providers would give one person two accounts in Tukyr.
Check the subject of a decoded token of each provider in the test installation.

The subject of the user of a service is the identifier of the service in `PUBLISH_POLICY`.

### 3.5 The validity of the tokens

The access token validity of a provider is the lifetime of its access tokens.
The gateway refuses an access token whose lifetime `exp` minus `iat` is longer than `TOKEN_MAX_LIFETIME_SECONDS`, which is 3600 seconds by default.
Set the validity to 30 minutes: a service exchanges a fresh pair about every half hour, and a pair of 30 minutes is renewed at each exchange.
A lower value is possible, and the service then refreshes and exchanges more often.

The `refresh_token_validity` of a provider is the time during which a service refreshes its token pair without a person.
A shorter value means that a person approves a new bootstrap more often.
A longer value means that a stolen refresh token stays useful longer, although it still needs the bound key of section 5.1.

### 3.6 The users

- A person has one user in authentik.
- Every service has a user of its own.
  Two services never share one user: the publish policy could not tell them apart, and the offboarding of one service would cut the other.
- A service user has no interactive sign-in, and its password is not a secret of the service: the service authenticates with its key and its tokens.

### 3.7 The clocks

The gateway checks the time of a proof of possession, which is valid for 60 seconds, and the times `iat` and `exp` of the tokens.
The token endpoint of authentik checks the time of its proofs in the same way.
Keep the clocks of the gateway, of authentik and of every service in sync with NTP.
A clock that is ahead by more than a few seconds makes every proof fail.

## 4. The environment of the gateway

The example below uses two providers:

- the provider of the web sign-in: the application slug `tukyr-web` and the client identifier `tukyr-web`
- the provider of the apps and the services: the application slug `tukyr-app` and the client identifier `tukyr-app`
- the address of authentik: `https://auth.example`
- the address of the gateway: `https://gateway.example`
- the service `svc-deploy`, which publishes to the account `alice` on the topic `alerts`

```
DATA_DIR=/var/lib/tukyr
DATA_KEY_FILE=/run/secrets/tukyr-data-key
PUBLIC_ORIGIN=https://gateway.example
ORIGIN_ALLOWLIST=https://gateway.example

# The token issuer: the provider of the web sign-in.
OIDC_ISSUER=https://auth.example/application/o/tukyr-web/
OIDC_AUDIENCE=tukyr-web
OIDC_SCOPE=tukyr
OIDC_ALGORITHMS=RS256
OIDC_CLIENT_ID=tukyr-web
OIDC_CLIENT_SECRET_FILE=/run/secrets/tukyr-oidc-client-secret
OIDC_AUTHORIZATION_ENDPOINT=https://auth.example/application/o/authorize/
OIDC_TOKEN_ENDPOINT=https://auth.example/application/o/token/
OIDC_REDIRECT_URI=https://gateway.example/auth/callback
OIDC_SIGNIN_SCOPES=openid tukyr bound_key
OIDC_SIGNIN_CODE_HASH_CLAIM=c_s256

# The token exchange.
TOKEN_EXCHANGE_ISSUERS=[{"issuer":"https://auth.example/application/o/tukyr-web/","audience":"tukyr-web","token_types":["JWT"]},{"issuer":"https://auth.example/application/o/tukyr-app/","audience":"tukyr-app","token_types":["JWT"]}]
TOKEN_EXCHANGE_REQUESTS_PER_MINUTE=10

# The services that may publish.
PUBLISH_POLICY=[{"service":"svc-deploy","account":"alice","topics":["alerts"]}]
```

The settings of the exchange:

- `OIDC_ISSUER`, `OIDC_AUDIENCE` and `OIDC_SCOPE` name the provider of the web sign-in.
  The `audience` of an entry of `TOKEN_EXCHANGE_ISSUERS` is the value of the `aud` claim of the access token of that issuer, which is the client identifier of its provider in authentik 2026.11.1.
  Read it from a decoded access token of the test installation.
- The provider of the web sign-in is in `TOKEN_EXCHANGE_ISSUERS` as well: the bound sign-in checks its token pair with the entry whose issuer is `OIDC_ISSUER`, and it runs no exchange (`docs/specs/web-app/web-app.md` section 4.9).
- `token_types` is `["JWT"]` for both providers, because the access token of authentik has the type `JWT`.
  The default of `token_types` is `["at+jwt"]`, which authentik does not use.
- `OIDC_SIGNIN_SCOPES` holds `openid`, so that the provider returns an ID token, `tukyr`, which the exchange checks, and `bound_key`, which turns on the binding of the sign-in.
- `OIDC_SIGNIN_CODE_HASH_CLAIM=c_s256` makes the sign-in put the claim `c_s256` with the hash of its code into the proof of possession of the token request.
  authentik requires that claim for a bound authorization code grant and for the device code grant, and not for a refresh.
  The claim is in the proof, and it is not a parameter of the body.
- `PUBLIC_ORIGIN` is necessary when `TOKEN_EXCHANGE_ISSUERS` is set: it is the issuer of the minted tokens and the address of the `htu` claim of the proofs.
  The gateway does not start without it, and it must not be a listed issuer.
  `OIDC_SCOPE` must not be `device_registration`.

The sign-in of the web app must finish in the browser that started it, within ten minutes: the callback of another browser is refused with `Invalid state`.

With one public provider for everything, the environment has one entry in `TOKEN_EXCHANGE_ISSUERS`, `OIDC_ISSUER` and `OIDC_AUDIENCE` name that provider, and `OIDC_CLIENT_SECRET_FILE` is absent.

## 5. A service connects

A service is a server-side sender that publishes messages to accounts under the publish policy.
It needs a user of its own in authentik (section 3.6) and a rule in `PUBLISH_POLICY`.

### 5.1 The keys of a service

A service has two key pairs, and it keeps both private keys in its secret store:

| Key | Type | Purpose |
| --- | --- | --- |
| The bound key | An EC key (P-256) or an RSA key. Never an Ed25519 key: authentik binds no Ed25519 key. | authentik names this key in the `cnf` claim of the ID token. The service signs the binding proof with it. |
| The signature key | An Ed25519 key. | It is the key of the member in Tukyr. The service signs the signature proof and every proof of possession of a session with it. |

The key thumbprint of the signature key goes into the `signature_jkt` claim of the binding proof.

### 5.2 The bootstrap with the device code flow

The bootstrap needs a person once.
It gives the service its first token pair and its refresh token.

1. The service sends a device authorization request to `https://auth.example/application/o/device/`:

   ```
   client_id=tukyr-app
   scope=tukyr bound_key offline_access
   dpop_jkt=<key thumbprint of the bound key>
   ```

   The parameter `dpop_jkt` binds the device code to the bound key of the service.
2. The answer holds a `device_code`, a `user_code` and a verification address.
3. A person opens the verification address, signs in and approves the request.
4. The service polls the token endpoint `https://auth.example/application/o/token/` with the header `DPoP`:

   ```
   grant_type=urn:ietf:params:oauth:grant-type:device_code
   device_code=<device code>
   client_id=tukyr-app
   ```

   The proof of the header is signed by the bound key and carries the claim `c_s256` with the base64url of the SHA-256 hash of the device code.
5. The answer holds the access token, the ID token and the refresh token.
   The service stores the refresh token in its secret store.

A refresh request carries the proof of the bound key.
authentik requires no `c_s256` for a refresh.

### 5.3 The exchange and the session

The service exchanges each token pair for a minted token at the gateway:

```
POST /v1/token
Authorization: DPoP <access token>
DPoP: <signature proof>
Content-Type: application/json

{"id_token":"<ID token>","binding_proof":"<binding proof>"}
```

- The binding proof is signed by the bound key.
  Its claims are `htm` (`POST`), `htu` (`https://gateway.example/v1/token`), `iat`, `jti`, `ath` (the base64url of the SHA-256 hash of the access token) and `signature_jkt`.
- The signature proof is signed by the signature key, with the same `htm`, `htu`, `iat`, `jti` and `ath`.
- The body has no `device_id`: a service has no device.

The answer has status 200 and the keys `access_token`, `token_type` and `expires_in`.
The `access_token` is the minted token.
The service then opens a session at `/v1/connect` and sends an `authenticate` frame with the minted token in `token` and a proof of possession of the signature key in `proof`.

### 5.4 The refresh and the rotation

authentik rotates the refresh token at each refresh: the answer of a refresh request holds a new refresh token, and the old one is consumed.
The service follows these rules:

- It persists the new refresh token atomically before it uses the new token pair: it writes a new file and renames it over the old one, or it commits one transaction in its database.
- It never sends a consumed refresh token again.
- The grace period of the rotation is 30 seconds.
  A service that lost the answer of a refresh request may repeat the request with the old refresh token within that time, and never later.
- If a refresh fails, the service stops and asks a person for a new bootstrap. It does not guess.

### 5.5 The re-exchange

A minted token is short-lived, and the access token of the pair expires as well.
A service refreshes its token pair and exchanges it about every half hour.
It then sends a new `authenticate` frame with the new minted token on its open session (SES-29), or it opens a new session.
After a restart of the gateway every minted token is void: the service exchanges again and never sends the old token again.

### 5.6 The offboarding of a service

1. Deactivate the user of the service in authentik.
2. Revoke the refresh tokens of that user in authentik, so that a copy of a refresh token is useless.
3. Remove the rule of the service from `PUBLISH_POLICY`.
4. If the service or its keys may be compromised, revoke its account at the gateway: `POST /v1/accounts/{account}/revocation` with an operator credential.
   The gateway closes the sessions of the account and refuses its exchanges with `Account revoked`.
   Remove the revocation only after the service has a new bound key and a new bootstrap.

## 6. An app registers a new device

An app is a client device: it holds a signature key and can be a member of a group.
A new device has no connection token, and the gateway registers a device only for a member that presents a token.
The registration token of the exchange closes that circle.
It is valid for at most 60 seconds, only at `POST /v1/devices`, and only for the device identifier of its claim.

The order for a new device is this:

1. The app creates its two key pairs (section 5.1): the bound key and the Ed25519 signature key.
2. The app gets a token pair from the provider of the apps with the authorization code flow and PKCE.
   - The redirect address of the app is in the redirect URIs of the provider.
   - The authorization request carries `client_id`, `response_type=code`, `redirect_uri`, `code_challenge`, `code_challenge_method=S256`, `scope=openid tukyr bound_key` and `dpop_jkt=<key thumbprint of the bound key>`.
   - A person signs in, and the app receives the code at its redirect address.
   - The token request carries `grant_type=authorization_code`, `code`, `code_verifier`, `client_id` and `redirect_uri`, and the header `DPoP`.
     The proof is signed by the bound key and carries the claim `c_s256` with the base64url of the SHA-256 hash of the code.
   - The answer holds the access token and the ID token.
3. The app exchanges the pair for a registration token:

   ```
   POST /v1/token
   Authorization: DPoP <access token>
   DPoP: <signature proof>
   Content-Type: application/json

   {"id_token":"<ID token>","binding_proof":"<binding proof>","device_id":"<device identifier>","purpose":"device_registration"}
   ```

   The tokens, the proofs and the order of the checks are the same as in section 5.3.
   Only the last check differs: the device need not be registered.
4. The app registers its device with the registration token:

   ```
   POST /v1/devices
   Authorization: DPoP <registration token>
   DPoP: <proof of possession of the signature key>
   Content-Type: application/json

   {"device_id":"<device identifier>","platform":"<platform>","token":"<device token>","key_packages":[...]}
   ```

   The `device_id` must be the device identifier of the registration token.
   The gateway answers 403 for another device, 201 for a new device and 200 for a known device.
5. The app makes the normal exchange of section 5.3, without `purpose`, and gets its connection token.
6. The app opens a session at `/v1/connect` and sends an `authenticate` frame with the connection token, the device identifier and a proof of possession of the signature key.

The registration token is void after a restart of the gateway, like every minted token: the app then exchanges again.
A device that is registered makes the normal exchange only.
A normal exchange for a device that is not registered, or for a notifier, is refused with `Device not permitted`.
Another value of `purpose`, or the purpose `device_registration` without a `device_id` or with a `device_id` that holds a `/`, is refused with `Invalid exchange request`.

## 7. When the gateway refuses

The table below gives the cause of each refusal of the exchange.
The gateway answers with a problem document whose `title` is the title of the table.

| Status | Title | What to check |
| --- | --- | --- |
| 404 | `Not Found` | `TOKEN_EXCHANGE_ISSUERS` is absent or the path is wrong. |
| 400 | `Invalid exchange request` | The body has other keys than `id_token`, `binding_proof`, `device_id` and `purpose`, or a key is missing, or `purpose` holds another value than `device_registration`, or `purpose` is `device_registration` without a `device_id` or with a `device_id` that holds a `/`. |
| 401 | `Invalid access token` | The `issuer` or the `audience` of the entry, the type in `token_types`, the scope `tukyr`, the lifetime, the signature or the validity times. The token pair can also expire while the gateway handles the request: the detail is `The token pair has expired.`, and a fresh pair is needed. |
| 401 | `Invalid ID token` | The type of the ID token is not `dpop+id_token`, or the issuer, the audience, the signature, the lifetime or the validity times are wrong. A pair that was made without the scope `bound_key` has the type `JWT`. |
| 401 | `Unbound token` | The ID token has the type `dpop+id_token` and no `cnf` claim, or its `cnf` claim holds neither a `jwk` nor a `jkt`. |
| 401 | `Unsupported binding key` | The `cnf` claim holds a `jwk` that is not a public key of a supported type, a `jkt` that is not a key thumbprint, or a `jwk` and a `jkt` of different keys. Use an EC or RSA bound key. |
| 401 | `Unpaired tokens` | The two tokens have no `jti` claim or different `jti` claims. The version of authentik does not pair them. |
| 401 | `Subject mismatch` | The two tokens have different `sub` claims. |
| 401 | `Invalid binding proof` | The binding proof is not signed by the bound key of the ID token, or its `htm`, `htu`, `iat`, `jti`, `ath` or `signature_jkt` is wrong. Check the clocks. |
| 401 | `Invalid signature proof` | The signature proof is not signed by the key of `signature_jkt`, or one of its claims is wrong, or its `jti` was used before. |
| 403 | `Account revoked` | The account is revoked at the gateway. |
| 403 | `Device not permitted` | The request has no `purpose`, and the `device_id` names a device that is not registered to the account of the pair or names a notifier. |
| 403 | `Service not permitted` | No rule of `PUBLISH_POLICY` names the subject of the pair. |
| 429 | `Too Many Requests` | The account sends more than `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE` requests in one minute. |
| 503 | `Issuer unavailable` | The gateway cannot read the metadata or the keys of the listed issuer. Check the network, the address and the certificate. |
| 500 | `Internal Server Error` | A store of the gateway cannot tell whether the account of the pair is revoked or whether the device is a client device of the account. The gateway mints no token. |
| 403 | — | A device registration at `POST /v1/devices` with a registration token whose `device_id` claim names another device. |

The gateway does not start, and it names the setting, when `TOKEN_EXCHANGE_ISSUERS` is set without `PUBLIC_ORIGIN`, when `PUBLIC_ORIGIN` is a listed issuer, or when `OIDC_SCOPE` is `device_registration`.

## 8. Migration

Without `TOKEN_EXCHANGE_ISSUERS`, `OIDC_SIGNIN_SCOPES` and `OIDC_SIGNIN_CODE_HASH_CLAIM`, and with the default of `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE`, the gateway behaves as it does without these settings.
The path `/v1/token` answers 404, and the web sign-in uses `OIDC_SCOPE` alone.

A migration to authentik follows this order:

1. Configure authentik: the providers of section 3, the scope mappings, the users and the service users.
2. Decode a token pair of each provider and compare it with section 2.
3. Set `PUBLIC_ORIGIN` if it is not set, then `OIDC_ALGORITHMS=RS256`, `OIDC_ISSUER`, `OIDC_AUDIENCE` and `OIDC_SCOPE` for the provider of the web sign-in.
4. Set `OIDC_SIGNIN_SCOPES` with `bound_key`, and `OIDC_SIGNIN_CODE_HASH_CLAIM=c_s256`.
5. Set `TOKEN_EXCHANGE_ISSUERS` for both providers. The gateway then needs `PUBLIC_ORIGIN`, and it must not list `PUBLIC_ORIGIN` as an issuer.
6. Set `TOKEN_EXCHANGE_REQUESTS_PER_MINUTE` if the default of 10 does not fit.
7. Restart the gateway.
   Every sign-in session ends with the restart, and every minted token of the earlier process is void.
8. Sign in with a person and check the session of the web app.
9. Register a new device of an app with the registration token (section 6).
10. Bootstrap one service and check its exchange, its session and its refresh.

The way back is the same order without step 1 and step 2: remove `TOKEN_EXCHANGE_ISSUERS`, then the settings of the sign-in.
The gateway then needs a token issuer whose access token is a connection token of the type `at+jwt` with a `cnf.jkt` claim; the access token of authentik is not one.
