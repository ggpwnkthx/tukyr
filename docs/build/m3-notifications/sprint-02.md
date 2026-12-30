# M3-S2 Web application

Milestone: M3 notifications
Sprint: M3-S2
Depends on: M3-S1
Requirements: WEB 1-41; GTW 20
Specifications: docs/specs/web-app/web-app.md, docs/specs/push/push.md, docs/specs/gateway/gateway.md
Tasks: 7
New dependencies: none

## Goal

The gateway serves the web app, signs a person in and registers a notifier for the account of the session.
The page shows its state, subscribes and registers, and the service worker shows a notification.
A script registers a notifier, publishes a message and sends its alerts.

## Prerequisites

Each card starts after its own dependencies. The M3-S1 acceptance gate must pass before this sprint completes.

```sh
bun run check
```

Expected: exit code 0

## Deliveries

- D1: The gateway serves the files of the web app and signs a person in with a bound connection token (M3-S2-T01, M3-S2-T02, M3-S2-T03)
- D2: The gateway registers a notifier for the account of the sign-in session (M3-S2-T04)
- D3: The page shows its state, subscribes and registers, and the service worker shows a notification (M3-S2-T05, M3-S2-T06, M3-S2-T07)
- D4: The demonstration script registers a notifier, publishes a message and sends its alerts (M3-S2-T07)

## Tasks

### M3-S2-T01 Serve the files and the manifest of the web app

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

### M3-S2-T02 Sign a person in with a bound token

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

### M3-S2-T03 End the sign-in and tell the page its state

- Size: medium
- Depends on: M3-S2-T01, M3-S2-T02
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
  - `SigninSession` in `src/webapp/signin.ts`: `interface SigninSession { id: string; account: string; token: string; expiresAt: number }` (M3-S2-T02)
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

### M3-S2-T04 Register a notifier for the web app

- Size: medium
- Depends on: M3-S1-T04, M3-S1-T05, M3-S2-T03
- Implements: WEB-18, WEB-19, WEB-20
- Read: docs/specs/web-app/web-app.md section 4.6 "The permission, the subscription and the registration"; docs/specs/push/push.md section 4.7 "The matching of a subscription to a device"
- Files: create `src/webapp/registration.ts`; create `tests/webapp-registration.test.ts`
- Gives:
  - `webappRegistration` in `src/webapp/registration.ts`: `webappRegistration(router: Router, sessions: SigninSessions, devices: DeviceStore, config: Config): void`
- Uses:
  - `Router` in `src/http/router.ts`: `interface Router { add(method: string, path: string, handler: Handler): void; handle(request: Request): Promise<Response> }` (M1-S1-T03)
  - `SigninSessions` in `src/webapp/signin.ts`: `interface SigninSessions { add(session: SigninSession): void; get(id: string): SigninSession | null; remove(id: string): void; size(): number }` (M3-S2-T03)
  - `DeviceStore` in `src/store/devices.ts`: `interface DeviceStore { save(record: DeviceRecord): Promise<Outcome<void>>; read(key: string): Promise<Outcome<DeviceRecord>>; remove(key: string): Promise<Outcome<void>>; list(account: string): Promise<Outcome<DeviceRecord[]>>; byToken(token: string): Promise<Outcome<DeviceRecord[]>> }` (M1-S1-T02)
  - `Config` in `src/config.ts`: `interface Config // every setting of the gateway with its default` (M1-S1-T01)
  - `problem` in `src/http/answers.ts`: `problem(status: number, title: string, detail: string): Response` (M1-S1-T03)
  - `checkSubscription` in `src/push/subscription.ts`: `checkSubscription(subscription: WebPushSubscription, allowlist: string[]): Outcome<void>` (M3-S1-T04)
  - `subscriptionToken` in `src/push/subscription.ts`: `subscriptionToken(subscription: WebPushSubscription): string` (M3-S1-T04)
  - `matchDeviceBySubscription` in `src/push/subscription.ts`: `matchDeviceBySubscription(store: DeviceStore, token: string, account: string): Promise<Outcome<DeviceRecord | null>>` (M3-S1-T04)
  - `removePendingEventsOfDevice` in `src/messaging/queue.ts`: `removePendingEventsOfDevice(records: RecordStore, account: string, deviceId: string): Promise<Outcome<number>>` (M1-S1-T02)
  - `checkEndpointBeforeSend` in `src/push/endpoint.ts`: `checkEndpointBeforeSend(subscription: WebPushSubscription, allowlist: string[], lookup: DnsLookup): Promise<Outcome<void>>` (M3-S1-T05)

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

### M3-S2-T05 Show the state of the page

- Size: medium
- Depends on: M3-S2-T01, M3-S2-T03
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
  - `PageHint` in `src/webapp/signin.ts`: `interface PageHint { signedIn: boolean; failed: boolean }` (M3-S2-T03)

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

### M3-S2-T06 Subscribe and register from the page

- Size: medium
- Depends on: M3-S2-T05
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

### M3-S2-T07 Show the notification and run the demonstration

- Size: medium
- Depends on: M3-S2-T01, M3-S2-T04, M3-S2-T06, M3-S1-T06, M2-S2-T08
- Implements: WEB-38, WEB-39, WEB-41
- Secondary: MSG-40, PSH-41, WEB-20
- Read: docs/specs/web-app/web-app.md section 4.6 "The permission, the subscription and the registration"; docs/specs/web-app/web-app.md section 4.7 "The display of a push notification"; docs/specs/web-app/web-app.md section 4.8 "The brand assets of Tukyr"; docs/specs/messaging/messaging.md section 4.10 "Push fallback"; docs/specs/messaging/messaging.md section 4.12 "The answers to a member"; docs/specs/push/push.md section 4.9 "The Web Push request"
- Files: create `src/webapp/public/sw.js`; create `scripts/demo-m3-s2.ts`; create `tests/service-worker.test.ts`; create `tests/final-demo.test.ts`
- Gives:
  - `notificationTitle` in `src/webapp/public/sw.js`: `notificationTitle(): string`
  - `notificationBody` in `src/webapp/public/sw.js`: `notificationBody(payload: unknown): string`
  - `notificationOptions` in `src/webapp/public/sw.js`: `notificationOptions(payload: unknown): object`
  - `runWebAppDemo` in `scripts/demo-m3-s2.ts`: `runWebAppDemo(): Promise<void>`
- Uses:
  - `webappRegistration` in `src/webapp/registration.ts`: `webappRegistration(router: Router, sessions: SigninSessions, devices: DeviceStore, config: Config): void` (M3-S2-T04)
  - `subscribeAndRegister` in `src/webapp/public/app.js`: `subscribeAndRegister(browser: BrowserLike, storage: Storage, vapidKey: string, fetchFn: typeof fetch): Promise<Outcome<number>>` (M3-S2-T06)
  - `publishRoutes` in `src/messaging/publish.ts`: `publishRoutes(router: Router, check: TokenCheck, services: PublishServices): void` (M2-S2-T08)
  - `createAlertPublisher` in `src/push/fallback.ts`: `createAlertPublisher(records: RecordStore, registry: SessionRegistry, devices: DeviceStore, adapters: Map<string, PushSender>, revocations: RevocationStore, clock: Clock, readGroup: (id: string) => Promise<Outcome<GroupRecord>>): (message: MessageRecord) => Promise<void>` (M3-S1-T02)
  - `createWebPushAdapter` in `src/push/webpush.ts`: `createWebPushAdapter(config: Config, fetchFn: typeof fetch, clock: Clock, lookup: DnsLookup): PushSender` (M3-S1-T06)

**Goal.** The service worker shows a notification for every push event, with the title and the body of the payload. It shows no other field of the payload. The final script registers a notifier, publishes a message and sends its alerts.

**Steps**
1. Create `src/webapp/public/sw.js` with `notificationTitle`, `notificationBody` and `notificationOptions`. The worker listens to the `push` event and to the `notificationclick` event.
2. The function `notificationTitle` gives the title `New message`.
3. The function `notificationBody` gives the `text` field of the payload, or the body `You have a new message.` when the payload is not a JSON object with a `text` field.
4. The function `notificationOptions` gives the body and no other field of the payload.
5. The worker shows a notification for every `push` event, also for a payload that it cannot read.
6. A tap on a notification focuses an open window of the web app or opens the start URL `/`.
7. Create `scripts/demo-m3-s2.ts` with `runWebAppDemo`. It registers notifier `n1` through `subscribeAndRegister` and `webappRegistration`.
8. The script installs `publishRoutes` with `createAlertPublisher` and `createWebPushAdapter`, publishes one message and prints the registration, publish and push lines.

**Tests**

| Test name | File | Asserts |
| --- | --- | --- |
| `WEB-38: the notification has the title and the text` | `tests/service-worker.test.ts` | A push payload with the text `display-marker-4` gives a notification with the title `New message` and the body `display-marker-4`. |
| `WEB-39: a payload that is not JSON gives the generic body` | same | A push message that is not JSON gives a notification with the title `New message` and the body `You have a new message.` |
| `WEB-41: the notification shows only the text field` | same | A payload with the fields `text`, `message_id` and `topic` gives a notification that shows only the text `display-marker-4`. |
| `MSG-40 PSH-41 WEB-20: the final demonstration registers publishes and pushes` | `tests/final-demo.test.ts` | `runWebAppDemo` prints `notifier n1 registered`, `message published for topic alerts`, `message alert sent for topic alerts` and `offline alert sent for notifier n1`. |

**Acceptance**

```sh
bun test tests/service-worker.test.ts
bun test tests/final-demo.test.ts
bun run check
```

Expected: `3 pass`, `0 fail`; `1 pass`, `0 fail`; exit code 0

**Done when**
- [ ] The worker shows a notification for every push event, because iOS revokes the permission of a web app that shows none.
- [ ] `scripts/demo-m3-s2.ts` reads no secret of a person.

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
bun test tests/webapp-files.test.ts tests/signin.test.ts tests/signin-sessions.test.ts tests/webapp-registration.test.ts tests/webapp-page.test.ts tests/webapp-subscribe.test.ts tests/service-worker.test.ts tests/final-demo.test.ts
```

Expected: exit code 0; `38 pass`, `0 fail`

## Demonstration

A person runs the script of the sprint and watches registration, publication and push delivery.

```sh
bun run scripts/demo-m3-s2.ts
```

Expected: `notifier n1 registered`, `message published for topic alerts`, `message alert sent for topic alerts` and `offline alert sent for notifier n1`

## Skills

Baseline for each task: none.
Sprint list: none

| Task | Skills | Why |
| --- | --- | --- |
| M3-S2-T01 | none | The files and the manifest are plain files of the web app. |
| M3-S2-T02 | none | The sign-in uses the built-in fetch and cryptography of the runtime. |
| M3-S2-T03 | none | The sessions and the hint of the page are plain modules. |
| M3-S2-T04 | none | The registration route is a plain module over the router and the store. |
| M3-S2-T05 | none | The states of the page are plain functions over the environment. |
| M3-S2-T06 | none | The subscription of the page is a plain function over a replaceable browser. |
| M3-S2-T07 | none | The service worker and the demonstration script need no skill. |
