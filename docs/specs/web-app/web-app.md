# Web app

Domain: web-app
Identifier: WEB

## 1. Purpose

This specification tells how a person adds the web app of Tukyr to the Home Screen of an iPhone and receives push notifications with it.
It gives the files of the web app, the manifest of Tukyr, the sign-in through the gateway and the states of the page.
It also gives the notification permission, the subscription, the registration of a notifier and the display of a push notification.

## 2. Scope

This specification includes:

- the files that the gateway serves for the web app and the manifest of Tukyr
- the sign-in of the person through the gateway and the sign-in session
- the states of the page and the guidance for the Home Screen on iOS
- the notification permission, the subscription and the registration of a notifier
- the display of a push notification and the tap on a notification

This specification does not include:

- the checks and the storage of a device registration. Push notifications has them: PSH-1 to PSH-16.
- the push payload and the sending of a push notification. Push notifications has them: PSH-17 to PSH-52.
- the check of the connection token and the proof of possession. Session has them: SES-5 to SES-22.
- the format, the queue and the delivery of messages. Messaging has them: MSG-1 to MSG-47.
- a session, a message list and the reading of messages. No specification includes them.

## 3. Terms

| Term | Definition |
| --- | --- |
| access token | An access token is the token that a token issuer gives to a client for access to a resource server. A connection token is one kind of access token. |
| account | An account is the identity that owns devices and receives messages. |
| bound key | A bound key is the key that a token issuer binds to a token pair and names in the `cnf` claim of the ID token. |
| connection token | A connection token is the short-lived access token that a member presents to the gateway. |
| device | A device is a client installation that is registered to an account. |
| gateway | The gateway is the server process that accepts sessions and HTTP requests. |
| ID token | An ID token is the token of a token response that tells who signed in and which key the token issuer bound. |
| key thumbprint | A key thumbprint is the base64url of the SHA-256 hash of the canonical JSON of the required members of a public key, as RFC 7638 defines it. |
| listed issuer | A listed issuer is a token issuer that the configuration of the gateway names for the token exchange. |
| message alert | A message alert is the push notification that carries the message identifier, the topic and the sequence number of one message. |
| notifier | A notifier is a device that receives push notifications and holds no key. |
| notification permission | The notification permission is the permission of a web app to show notifications on a device. |
| offline alert | An offline alert is the generic push notification that tells a device of an account that a message waits for the account. |
| origin | An origin is the scheme, host and port that a client sends in the `Origin` header of a request. |
| push notification | A push notification is the notice that a provider shows on a device. |
| push payload | A push payload is the data that the gateway sends to a provider for one push notification. |
| service worker | A service worker is the background script of a web app that receives push messages and shows notifications. |
| sign-in session | A sign-in session is the server-side record that links a browser cookie to the account of a person who signed in. |
| token exchange | A token exchange is the request at the path `/v1/token` that turns a token pair of a listed issuer and two proofs of possession into a minted token. |
| token issuer | The token issuer is the OpenID Connect provider that signs the connection tokens. |
| token pair | A token pair is the access token and the ID token of one token response of a token issuer. |
| VAPID | VAPID is the standard that identifies the sender of a Web Push notification with a key pair. |
| web app | The web app is the page and the service worker that the gateway serves for push notifications on a phone. |
| web app manifest | A web app manifest is the JSON file that tells a browser how a website runs as an app from the Home Screen. |
| web push subscription | A web push subscription is the endpoint URL and the keys that a browser gives for push notifications. |

## 4. Concepts

### 4.1 The files of the web app

The gateway serves the files of the web app from its own origin.
Table 1 gives the path and the content type of each file.

Table 1: The files of the web app

| Path | Contents | Content type |
| --- | --- | --- |
| `/` | The page of the web app | `text/html` |
| `/manifest.json` | The web app manifest of Tukyr | `application/manifest+json` |
| `/sw.js` | The service worker | `text/javascript` |
| `/app.js` | The script of the page | `text/javascript` |
| `/icons/icon-192.png` | The icon of Tukyr of 192 by 192 pixels | `image/png` |
| `/icons/icon-512.png` | The icon of Tukyr of 512 by 512 pixels | `image/png` |
| `/vapid-public-key.json` | The VAPID public key of the gateway | `application/json` |

The page links its web app manifest in its head.
The page loads its script from `/app.js`.
The service worker at `/sw.js` has the scope `/`, and that scope covers the page.
A browser registers a service worker only on an `https` origin.
The two icons come from the logo of Tukyr.

### 4.2 The manifest of Tukyr

A web app manifest is the JSON file that tells a browser how a website runs as an app from the Home Screen.
The manifest of Tukyr has the name `Tukyr`, the short name `Tukyr`, the display `standalone`, the start URL `/` and the scope `/`.
It has two icons with the purpose `any`, and each icon comes from the logo of Tukyr.
Thus the Home Screen of an iPhone shows the name Tukyr and the logo of Tukyr.

### 4.3 The sign-in

The page holds no connection token.
The gateway signs the person in with the authorization code flow of the token issuer.
The page sends the person to `/auth/login`, and the gateway redirects to the authorization endpoint of the issuer.
The redirect carries the client identifier of the web app, the redirect URI, a `state`, a `nonce` and a `code_challenge`.
The issuer redirects to `/auth/callback` with a code, and the gateway exchanges the code at the token endpoint.
The gateway sends the code verifier, the client secret, the redirect URI and a proof of possession with the exchange.
The issuer binds the connection token to the key of that proof.
The gateway creates no sign-in session for a connection token without a `cnf.jkt` claim (WEB-12).
This is the sign-in whose scopes do not contain `bound_key`; section 4.9 tells the bound sign-in.
The gateway then creates a sign-in session and sets a cookie with the name `__Host-session`.
The cookie has the attributes `Secure`, `HttpOnly`, `SameSite=Lax` and `Path=/`.
The sign-in session keeps the connection token in the memory of the gateway, and the page never receives it.
The person ends the sign-in with `POST /auth/logout`, and the gateway deletes the sign-in session and the cookie.
The gateway makes one attempt at the token endpoint and does not retry it.
If the token request fails, the gateway creates no sign-in session and redirects the person to `/?signin=failed`.
The gateway tells the page at `/` whether the request has a sign-in session.
The gateway tells the page at `/` that the token request failed when the query holds `signin=failed` and the request has no sign-in session.
A sign-in belongs to the browser that started it, with and without `bound_key`; section 4.10 tells how the gateway binds it.

### 4.4 The Home Screen on iOS

A website becomes a Home Screen web app when it serves a web app manifest whose `display` member is `standalone`.
iOS 16.4 and later supports Web Push for such a web app.
A page that runs in a browser tab on iOS is not a Home Screen web app.
iOS has no `beforeinstallprompt` event, so a page cannot ask the browser for an install prompt.
Thus the page shows the steps for the Home Screen itself when it runs on iOS outside the Home Screen.
The steps are these:

1. Tap the Share button of Safari.
2. Tap Add to Home Screen.
3. Open the web app from the Home Screen.

The page finds iOS in the User-Agent string, because Safari has no `navigator.userAgentData`.
A Safari tab on an iPad reports a Macintosh platform, and the page treats `navigator.platform` `MacIntel` with more than one touch point as iOS.
The page treats the web app as installed if `navigator.standalone` is true or the media query `(display-mode: standalone)` matches.

### 4.5 The states of the page

The page is in one of the states of table 2.
The page uses the first row of table 2 whose condition is true.
The page cannot read the cookie, because the cookie is `HttpOnly`.
A browser has the Push API if `Notification` is defined, `navigator.serviceWorker` exists and `PushManager` exists in `window`.

Table 2: The states of the page

| State | Condition | Message |
| --- | --- | --- |
| `install` | The page runs on iOS and the web app is not installed. | `Add this website to your Home Screen, then open it from there.` |
| `unsupported` | The browser has no Push API. | `This browser cannot receive push notifications.` |
| `signin_failed` | The gateway tells the page that the token request failed, and the page has no sign-in session. | `Sign in failed. Try again.` |
| `signin` | The gateway has no sign-in session for the page. | `Sign in to receive notifications.` |
| `denied` | The permission is `denied`. | `Notifications are off. Turn them on in Settings.` |
| `ready` | The permission is `default`. | `Tap Enable notifications. Your device then asks for the permission.` |
| `on` | The permission is `granted` and the gateway answered the registration with status 200 or 201. | `Notifications are on for this device.` |
| `failed` | The permission is `granted` and the gateway answered the registration with another status. | `The registration failed. Try again.` |

### 4.6 The permission, the subscription and the registration

The page shows the control `Sign in` in the states `signin` and `signin_failed`.
A tap on the control `Sign in` sends the person to `/auth/login`.
The page shows the control `Enable notifications` in the states `ready` and `failed`.
A tap on `Enable notifications` makes the page ask for the notification permission.
If the browser grants the permission, the page subscribes to push and registers the device.
The page subscribes with `userVisibleOnly` true and the VAPID public key of the gateway as the application server key.
It sends the web push subscription, the device identifier and the platform `webpush` to the path `/v1/webapp/registration`.
The gateway registers a notifier for the account of the sign-in session.
The page keeps its device identifier in the local storage of the browser.
Each time the page opens with the permission `granted`, it asks the browser for a subscription and registers the device again.
The browser gives the existing subscription if it has the same options.
The browser refuses the request if a subscription with other options exists.
A subscription has expired if its `expirationTime` is in the past.
In both cases the page removes the subscription and asks the browser for a new one.
iOS has no `pushsubscriptionchange` event, and iOS can delete the data of a site that the person does not open for some time.
Thus a subscription can be gone at the next open, and the gateway replaces the token of the device.
A tap on the control in the state `failed` registers the device again.

### 4.7 The display of a push notification

The service worker listens to the `push` event and to the `notificationclick` event.
For each `push` event it shows a notification with the title `New message`.
The body of the notification is the `text` field of the push payload.
A message alert carries the display text of its message or the generic text of the gateway.
An offline alert carries the generic text of the gateway, and it names no message.
If the payload is not a JSON object with a `text` field, the body is `You have a new message.`.
A tap on the notification focuses an open window of the web app or opens the start URL of the web app.
iOS revokes the notification permission of a web app that receives a push and shows no notification.
Thus the service worker shows a notification for every `push` event, also for a payload that it cannot read.

### 4.8 The brand assets of Tukyr

The logo of Tukyr in `docs/brand/logo.svg` gives the two icons of the manifest.
The brand of Tukyr has a notification sound, and a service worker cannot play a sound.
Thus the sound is not a part of the notification of the web app in this specification.

### 4.9 The bound sign-in

The scopes of the sign-in come from the setting `OIDC_SIGNIN_SCOPES`.
The redirect of `/auth/login` carries them in its `scope` parameter.
If the setting is absent, the scopes are `OIDC_SCOPE` alone, as in section 4.3.
The scope `bound_key` among them turns on the bound sign-in.
The setting `OIDC_SIGNIN_CODE_HASH_CLAIM` is absent or holds `c_s256`.
Another value is not valid, and the gateway stops at start (GTW-2).

In a bound sign-in the issuer asserts the binding in the ID token of the token response, and the sign-in session holds no connection token:

- The redirect of `/auth/login` carries the parameter `dpop_jkt` with the key thumbprint of the public key of the proof of possession of the sign-in.
  Thus the code is bound to that key.
- The gateway sends a proof of possession of that key with the token request.
  If `OIDC_SIGNIN_CODE_HASH_CLAIM` is `c_s256`, the proof carries the claim `c_s256` with the base64url of the SHA-256 hash of the code.
- The gateway checks the token pair of the token response itself, with the entry of `TOKEN_EXCHANGE_ISSUERS` whose issuer is `OIDC_ISSUER`.
  It checks the access token and the ID token against that issuer, the `cnf` claim of the ID token, and the equal `jti` and `sub` claims of the two tokens.
- It checks that the `nonce` claim of the ID token is the `nonce` of the sign-in request.
- It checks that the key thumbprint of the `cnf` claim is the key thumbprint of the public key of the proof of possession that signed the token request.
- It creates no sign-in session if one of these checks fails.
- The sign-in session then keeps the account of the pair and the smaller expiry of the two tokens.
  It stays in the memory of the gateway, and the browser gets only the cookie.
- A bound sign-in runs no token exchange, and it mints no token.

A bound sign-in has no connection token, so WEB-12 holds for it through WEB-48: the gateway creates no sign-in session unless the issuer bound the pair to the key that signed the token request.

### 4.10 The browser of a sign-in

A sign-in belongs to the browser that started it, with and without `bound_key`.
Without that rule an attacker starts a sign-in, signs in at the issuer with their own account and makes a victim open the callback URL, and the browser of the victim is then signed in to the account of the attacker.

The gateway binds a sign-in to its browser with the cookie `__Host-signin`:

- The answer of `/auth/login` sets the cookie with 32 random bytes in base64url and with the attributes `Path=/`, `Secure`, `HttpOnly`, `SameSite=Lax` and `Max-Age=600`.
- If the request of `/auth/login` brings a well-formed `__Host-signin`, which is exactly 43 characters of canonical base64url, the gateway sets that value again with a new `Max-Age`.
  Thus two tabs of one browser both finish their sign-in.
  Any other request gets a new value.
- The sign-in request keeps only the SHA-256 hash of the value.
  The value is derived from neither the `state`, nor the `nonce`, nor the code verifier.
- The gateway compares the hash of the cookie of `/auth/callback` with the hash of the sign-in request in constant time, before it reads the code and before it sends a request to the issuer.
- A cookie that is absent, malformed, repeated with different values or the cookie of another browser gives the same answer as a callback whose `state` is unknown: status 400 and the title `Invalid state`.
  Such a callback leaves the sign-in request waiting, so that the browser that started the sign-in can still finish it.
- The callback does not delete the cookie.
  It expires by itself, and it is worthless without a `state` of the same browser.
- A start that is refused sets no cookie.
- The value and its hash are in no log, in no answer body and in no redirect URL.

## 5. Requirements

### The files of the web app

- **WEB-1** The gateway must serve each file of table 1 at its path with its content type.
- **WEB-2** The gateway must serve the VAPID public key in a JSON object with the key `public_key`.
- **WEB-3** The gateway must not serve a file of the web app on a connection that is not encrypted.
- **WEB-4** The web app manifest must have the name `Tukyr`, the short name `Tukyr`, `display` `standalone`, `start_url` `/` and `scope` `/`.
- **WEB-5** The web app manifest must have two PNG icons of 192 and 512 pixels that come from the logo of Tukyr.
- **WEB-6** The page must link its web app manifest and register the service worker with the scope `/`.

### The sign-in

- **WEB-7** The gateway must answer the path `/auth/login` with a redirect to the authorization endpoint of the token issuer.
- **WEB-8** The redirect of `/auth/login` must carry the client identifier, the redirect URI, a `state`, a `nonce` and a `code_challenge`.
- **WEB-9** The gateway must exchange the code of `/auth/callback` at the token endpoint with the code verifier and the client secret.
- **WEB-10** The gateway must reject a callback whose `state` does not match the sign-in request.
- **WEB-11** The gateway must send a proof of possession with the token request of the sign-in.
- **WEB-12** If the scopes of the sign-in do not contain `bound_key`, the gateway must create no sign-in session for a connection token without a `cnf.jkt` claim.
- **WEB-13** The gateway must set the cookie `__Host-session` with `Secure`, `HttpOnly`, `SameSite=Lax` and `Path=/`.
- **WEB-14** The gateway must keep the connection token of a sign-in session in memory and not send it to the browser.
- **WEB-15** The gateway must delete the sign-in session and the cookie on `POST /auth/logout`.
- **WEB-16** The gateway must make one attempt at the token endpoint of the sign-in and must not retry it.
- **WEB-17** If the token request fails, the gateway must create no sign-in session and redirect the person to `/?signin=failed`.
- **WEB-18** The gateway must answer the path `/v1/webapp/registration` with status 401 if the request has no valid sign-in session.
- **WEB-19** The gateway must reject a registration whose `Origin` header is not the origin of the gateway.
- **WEB-20** The gateway must register a notifier for the account of the sign-in session and answer with status 201 or 200.
- **WEB-21** The gateway must tell the page at `/` whether the request has a valid sign-in session.
- **WEB-22** The gateway must tell the page at `/` that the token request failed when the query holds `signin=failed`.
- **WEB-23** The page must not store a connection token in the browser.
- **WEB-42** The gateway must read the scopes of the sign-in from the setting `OIDC_SIGNIN_SCOPES`, and it must use `OIDC_SCOPE` alone if the setting is absent.
- **WEB-43** The redirect of `/auth/login` must carry the scopes of the sign-in in its `scope` parameter.
- **WEB-44** If the scopes of the sign-in contain `bound_key`, the redirect of `/auth/login` must carry the parameter `dpop_jkt` with the key thumbprint of the public key of the proof of possession of the sign-in.
- **WEB-45** If the setting `OIDC_SIGNIN_CODE_HASH_CLAIM` is `c_s256`, the proof of possession of the token request of the sign-in must carry the claim `c_s256` with the base64url of the SHA-256 hash of the code.
- **WEB-46** If the scopes of the sign-in contain `bound_key`, the gateway must check the access token and the ID token of the token response with the entry of `TOKEN_EXCHANGE_ISSUERS` whose issuer is `OIDC_ISSUER`, and it must create no sign-in session if no entry has that issuer or if a token of the pair is not valid for it.
- **WEB-47** If the scopes of the sign-in contain `bound_key`, the gateway must create no sign-in session if the `jti` claims of the two tokens are absent or differ, or if their `sub` claims differ.
- **WEB-48** If the scopes of the sign-in contain `bound_key`, the gateway must create no sign-in session if the ID token has no `cnf` claim or if the key thumbprint of its `cnf` claim is not the key thumbprint of the public key of the proof of possession that signed the token request.
- **WEB-49** If the scopes of the sign-in contain `bound_key`, the gateway must create no sign-in session if the ID token has no `nonce` claim or if its `nonce` differs from the `nonce` of the sign-in request.
- **WEB-50** If the scopes of the sign-in contain `bound_key`, the sign-in session must keep the account of the pair and the smaller expiry of the two tokens in the memory of the gateway, and the gateway must send only the cookie to the browser.
- **WEB-51** The gateway must not send an access token, an ID token or a proof of possession to the browser.
- **WEB-52** The gateway must answer `/auth/login` with the cookie `__Host-signin`, whose value is 32 random bytes in base64url and which has the attributes `Path=/`, `Secure`, `HttpOnly`, `SameSite=Lax` and `Max-Age=600`. A refused start must set no cookie.
- **WEB-53** If the request of `/auth/login` brings a well-formed `__Host-signin`, the gateway must set that value again with a new `Max-Age`; with any other cookie it must set a new value.
- **WEB-54** The gateway must keep only the SHA-256 hash of the value of `__Host-signin` in the sign-in request, and the value must be derived from neither the `state`, nor the `nonce`, nor the code verifier.
- **WEB-55** The gateway must reject a callback whose `__Host-signin` is absent, malformed, repeated with different values or not the cookie of the browser that started the sign-in, with the same answer as a callback whose `state` is unknown, and it must send no request to the issuer.
- **WEB-56** A callback that is rejected for its cookie must leave the sign-in request waiting, so that the browser that started the sign-in can finish it, and a sign-in request must be finished once.
- **WEB-57** The gateway must not delete the cookie `__Host-signin` at the callback.
- **WEB-58** The value of `__Host-signin` and its hash must be in no log, in no answer body and in no redirect URL.

### The states of the page

- **WEB-24** The page must treat the web app as installed if `navigator.standalone` is true or the media query `(display-mode: standalone)` matches.
- **WEB-25** In the states `install`, `unsupported` and `denied`, the page must show the message of table 2 and no control.
- **WEB-26** In the states `signin` and `signin_failed`, the page must show the message of table 2 and the control `Sign in`.
- **WEB-27** In the states `ready` and `failed`, the page must show the message of table 2 and the control `Enable notifications`.
- **WEB-28** The page must request the notification permission only from a tap on the control `Enable notifications`.
- **WEB-29** The page must show the control only after the service worker is registered and the VAPID key is loaded.
- **WEB-30** In the state `on`, the page must show the message of table 2.

### The subscription and the registration

- **WEB-31** Each time the page opens with the permission `granted`, the page must subscribe and register the device.
- **WEB-32** The page must subscribe with `userVisibleOnly` true and the VAPID public key of the gateway as the application server key.
- **WEB-33** If the browser refuses a subscription or the subscription has expired, the page must remove it and subscribe again.
- **WEB-34** The page must send the web push subscription as the `token` of a device registration with the platform `webpush`.
- **WEB-35** The page must send its registration to the path `/v1/webapp/registration` with the cookie of its sign-in session.
- **WEB-36** The page must keep its device identifier in the local storage and send it with every registration.

### The display of a push notification

- **WEB-37** The service worker must show a notification for every `push` event.
- **WEB-38** The notification must have the title `New message` and the `text` field of the push payload as its body.
- **WEB-39** If the push payload is not a JSON object with a `text` field, the service worker must show the body `You have a new message.`
- **WEB-40** When the person taps a notification, the service worker must focus the app or open it.
- **WEB-41** The service worker must show only the `text` field of the push payload and no other field of it.

## 6. Verification

| Requirement | Procedure |
| --- | --- |
| WEB-1 | Request each path of table 1 from the gateway. Make sure that each answer has the content type of table 1. |
| WEB-2 | Read `/vapid-public-key.json`. Make sure that the answer is a JSON object with the key `public_key`. |
| WEB-3 | Request `/` on a connection that is not encrypted. Make sure that the gateway does not serve the page. |
| WEB-4 | Read `/manifest.json`. Make sure that `name` is `Tukyr`, `short_name` is `Tukyr`, `display` is `standalone`, `start_url` is `/` and `scope` is `/`. |
| WEB-5 | Read `/manifest.json` and the two icon files. Make sure that the manifest names two PNG icons of 192 and 512 pixels and that both icons come from the logo of Tukyr. |
| WEB-6 | Open the page in a desktop browser. Make sure that the head links `/manifest.json` and that the service worker at `/sw.js` has the scope `/`. |
| WEB-7 | Request `/auth/login` with a test issuer. Make sure that the answer is a redirect to the authorization endpoint of the issuer. |
| WEB-8 | Follow the redirect of `/auth/login`. Make sure that its query holds the client identifier, the redirect URI, a `state`, a `nonce` and a `code_challenge`. |
| WEB-9, WEB-11 | Complete the sign-in with a test issuer that records the token request. Make sure that the request holds the code verifier, the client secret, the redirect URI and a proof of possession. |
| WEB-10 | Complete a sign-in and send a second callback with another `state`. Make sure that the gateway creates no sign-in session. |
| WEB-12 | Start the gateway without `bound_key` in the scopes of the sign-in. Send a callback whose connection token has no `cnf.jkt` claim. Make sure that the gateway creates no sign-in session and answers with status 401. |
| WEB-13 | Complete a sign-in and read the `Set-Cookie` header. Make sure that the cookie `__Host-session` has `Secure`, `HttpOnly`, `SameSite=Lax` and `Path=/`. |
| WEB-14 | Complete a sign-in and read every answer of the gateway and the page. Make sure that no answer holds a connection token. |
| WEB-15 | Complete a sign-in, send `POST /auth/logout` and read the answer. Make sure that the gateway deletes the sign-in session and the cookie. |
| WEB-16 | Start a test issuer whose token endpoint answers with status 500 and sign in. Make sure that the gateway sends one token request and no second request. |
| WEB-17 | Start a test issuer whose token endpoint answers with status 500 and sign in. Make sure that the gateway creates no sign-in session and redirects the person to `/?signin=failed`. |
| WEB-18 | Send a registration to `/v1/webapp/registration` without a cookie. Make sure that the answer has status 401. |
| WEB-19 | Send a registration with the `Origin` header of another origin. Make sure that the gateway rejects it. |
| WEB-20 | Send a valid registration with the cookie of a sign-in session. Make sure that the gateway registers a notifier for the account and answers with status 201 or 200. |
| WEB-21 | Request `/` with the cookie of a sign-in session and without a cookie. Make sure that the first answer tells the page that it has a session and the second answer tells it that it has none. |
| WEB-22 | Request `/?signin=failed` without a cookie. Make sure that the answer tells the page that the token request failed. Request `/?signin=failed` with the cookie of a sign-in session. Make sure that the answer does not tell the page that the token request failed. |
| WEB-23 | Open the page in a desktop browser, sign in and read the local storage and the cookies of the page. Make sure that no connection token is there. |
| WEB-24 | Open the page in a desktop browser that reports `navigator.standalone` true. Make sure that the page treats the web app as installed. |
| WEB-25 | On an iPhone with iOS 16.4 or later, open the page in a Safari tab. Make sure that the page shows `Add this website to your Home Screen, then open it from there.` and no control. |
| WEB-26 | Open the page in a desktop browser without a sign-in session. Make sure that the page shows `Sign in to receive notifications.` and the control `Sign in`. |
| WEB-27 | Open the page in a desktop browser with the Push API and the permission `default`. Sign in. Make sure that the page shows the control `Enable notifications` and `Tap Enable notifications. Your device then asks for the permission.` |
| WEB-28 | On an iPhone with iOS 16.4 or later, sign in and open the web app from the Home Screen. Make sure that iOS shows no permission request. Tap `Enable notifications`. Make sure that iOS asks for the notification permission. |
| WEB-29 | Open the page in a desktop browser with a slow network. Make sure that the control appears after the service worker is registered and `/vapid-public-key.json` has answered. |
| WEB-30 | Grant the permission in a desktop browser with the Push API. Make sure that the page shows `Notifications are on for this device.` |
| WEB-31 | On an iPhone with iOS 16.4 or later, sign in, tap `Enable notifications` and grant the permission. Make sure that the gateway receives a device registration. Close the web app and open it again. Make sure that the gateway receives a second registration. |
| WEB-32 | Grant the permission in a desktop browser with the Push API. Read the options of the subscription in the browser. Make sure that `userVisibleOnly` is true and `applicationServerKey` is the VAPID public key of the gateway. |
| WEB-33 | Start the gateway with another VAPID key pair. Open the page in a desktop browser that holds a subscription of the old key. Make sure that the page registers a subscription with the new key. Open the page with a subscription whose `expirationTime` is in the past. Make sure that the page registers a subscription with a new endpoint. |
| WEB-34 | Grant the permission in a desktop browser with the Push API. Read the device registration at the gateway. Make sure that the platform is `webpush` and the token holds the `endpoint` and the `keys` of the subscription of the browser. |
| WEB-35 | Sign in with a desktop browser and grant the permission. Read the request at the gateway. Make sure that the registration request has the cookie `__Host-session` and no `Authorization` header. |
| WEB-36 | Grant the permission in a desktop browser with the Push API. Read the `device_id` of the registration. Open the page again. Make sure that the second registration has the same `device_id` and the gateway answers with status 200. |
| WEB-37 | On an iPhone with iOS 16.4 or later, send three push notifications to the web app from the gateway. Make sure that the iPhone shows three notifications and keeps the permission. |
| WEB-38 | Send a push notification with the display text `display-marker-4` to the web app. Make sure that the notification has the title `New message` and the body `display-marker-4`. |
| WEB-39 | Send a push message that is not JSON to the subscription of the web app. Make sure that the notification has the title `New message` and the body `You have a new message.` |
| WEB-40 | On an iPhone with iOS 16.4 or later, send a push notification to the web app and tap it. Make sure that the web app opens or comes to the front. |
| WEB-41 | Send a push payload with the fields `text`, `message_id` and `topic` to the web app. Make sure that the notification shows only the `text` field. |
| WEB-42, WEB-43 | Start the gateway with `OIDC_SIGNIN_SCOPES=openid tukyr bound_key`. Follow the redirect of `/auth/login`. Make sure that its query holds `scope=openid tukyr bound_key`. Start the gateway without the setting. Make sure that the query holds `scope` with `OIDC_SCOPE` alone. |
| WEB-44 | Start the gateway with `OIDC_SIGNIN_SCOPES=tukyr bound_key`. Follow the redirect of `/auth/login`. Make sure that its query holds `dpop_jkt` with the key thumbprint of the public key of the proof of possession of the sign-in. Start the gateway without `bound_key` in the scopes. Make sure that the query has no `dpop_jkt`. |
| WEB-45 | Start the gateway with `OIDC_SIGNIN_CODE_HASH_CLAIM=c_s256` and complete a sign-in with a test issuer that records the token request. Decode the proof of possession of the `DPoP` header. Make sure that its `c_s256` claim is the base64url of the SHA-256 hash of the code of the callback. Start the gateway without the setting. Make sure that the proof has no `c_s256` claim. Start the gateway with `OIDC_SIGNIN_CODE_HASH_CLAIM=other`. Make sure that the gateway does not start. |
| WEB-46 | Start the gateway with `OIDC_SIGNIN_SCOPES=tukyr bound_key` and with a listed issuer whose issuer is `OIDC_ISSUER`. Complete a sign-in with a test issuer that gives a token pair. Make sure that the gateway creates a sign-in session. Repeat with no listed issuer for `OIDC_ISSUER`, with a token response without an ID token, and with an access token or an ID token that another key signed. Make sure that the gateway creates no sign-in session each time. |
| WEB-47 | Complete a bound sign-in whose ID token has another `jti` than its access token. Make sure that the gateway creates no sign-in session. Repeat with a token of the pair without `jti` and with an ID token with another `sub`. |
| WEB-48 | Complete a bound sign-in whose ID token has no `cnf` claim. Make sure that the gateway creates no sign-in session. Repeat with an ID token whose `cnf` claim names another key than the key of the proof of possession of the token request. |
| WEB-49 | Complete a bound sign-in whose ID token has the `nonce` of the sign-in request. Make sure that the gateway creates a sign-in session. Repeat with an ID token without `nonce` and with an ID token with another `nonce`. Make sure that the gateway creates no sign-in session. |
| WEB-50 | Complete a bound sign-in with an access token that expires in 10 minutes and an ID token that expires in 5 minutes. Read the sign-in session in the memory of the gateway and read the data directory. Make sure that the session keeps the account and the expiry of the ID token, that no file holds the session and that the answer of the callback holds only the cookie. Advance the clock by 6 minutes. Make sure that the session has ended. |
| WEB-51 | Complete a bound sign-in and read every answer of the gateway and the page. Make sure that no answer holds an access token, an ID token or a proof of possession. |
| WEB-52 | Request `/auth/login` and read the `Set-Cookie` header. Make sure that the cookie `__Host-signin` has a value of 43 characters of base64url and the attributes `Path=/`, `Secure`, `HttpOnly`, `SameSite=Lax` and `Max-Age=600`. Start a gateway whose redirect URI is not an `https` address and request `/auth/login`. Make sure that the answer has status 503 and sets no cookie. |
| WEB-53 | Request `/auth/login` with a well-formed `__Host-signin` cookie. Make sure that the answer sets the same value again. Request `/auth/login` with a malformed cookie. Make sure that the answer sets another value, and that this value finishes the sign-in. |
| WEB-54 | Complete a sign-in and read the sign-in request in the memory of the gateway. Make sure that it holds a hash and not the value of the cookie, and that the value is neither the `state` nor the `nonce` nor the code verifier. |
| WEB-55 | Start a sign-in in one browser and open its callback URL in a browser without a cookie and in a browser with the cookie of another sign-in. Make sure that each answer has status 400 and the title `Invalid state` with the detail of an unknown state, that no answer sets `__Host-session` and that the token endpoint received no request. Repeat for a sign-in with `bound_key` and a sign-in without it. |
| WEB-56 | After the callback of WEB-55, open the callback URL in the browser that started the sign-in. Make sure that the gateway creates a sign-in session. Open the callback URL again in that browser. Make sure that the answer has status 400. |
| WEB-57 | Start a sign-in in two tabs of one browser and finish the first. Make sure that the callback sets no cookie `__Host-signin` and that the second tab finishes its sign-in with the same cookie. |
| WEB-58 | Complete a sign-in and read the log, every answer body, every redirect URL and the data directory. Make sure that none of them holds the value of `__Host-signin` or its hash. |
