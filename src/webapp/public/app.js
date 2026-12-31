/**
 * The script of the page of the web app.
 *
 * The page shows the message and the control of its state (WEB-25, WEB-26,
 * WEB-27, WEB-30). Table 2 of the web app specification gives the states, the
 * condition of each state and the message of each state. `pageState` gives the
 * first state whose condition is true for a `PageEnv` and a `PageHint`,
 * `pageMessage` gives the message of a state and `pageControl` gives the
 * control of a state: `Sign in`, `Enable notifications` or nothing.
 *
 * `startPage` runs the page. A browser calls it with its `window` when the
 * module loads, and a test calls it with a window of its own. It reads what
 * the browser offers:
 *
 * - it finds iOS in the User-Agent string, and it treats the platform
 *   `MacIntel` with more than one touch point as iOS, because a Safari tab on
 *   an iPad reports a Macintosh;
 * - it treats the web app as installed if `navigator.standalone` is true or
 *   the media query `(display-mode: standalone)` matches (WEB-24);
 * - it finds the Push API if `Notification` is defined, `navigator.serviceWorker`
 *   exists and `PushManager` exists in the window;
 * - it registers the service worker `/sw.js` with the scope `/` (WEB-6);
 * - it loads the VAPID public key of the gateway from
 *   `/vapid-public-key.json`;
 * - it reads the hint of the gateway from the header `X-Tukyr-Page-Hint` of
 *   the answer to its own address, `location.pathname + location.search`,
 *   because the cookie of the sign-in session is `HttpOnly` and the page
 *   cannot read it.
 *
 * The page shows its control only after the service worker is registered and
 * the VAPID key is loaded (WEB-29). A tap on `Sign in` sends the person to
 * `/auth/login`.
 *
 * The page holds no connection token (WEB-23). It reads no cookie, it writes
 * only `device_id` to the local storage, and every request sends the
 * credentials of the origin and no `Authorization` header.
 *
 * The page opens with the permission `granted`: `subscribeAndRegister` asks
 * the browser for a subscription with `userVisibleOnly` true and the VAPID
 * public key of the gateway, and it sends that subscription, the device
 * identifier of the page and the platform `webpush` to
 * `/v1/webapp/registration` (WEB-31, WEB-32, WEB-34, WEB-35, WEB-36). The
 * status of the answer tells whether the state is `on` or `failed`. A tap on
 * `Enable notifications` asks for the permission and then subscribes and
 * registers in the same way (WEB-28). An open never asks for the permission.
 *
 * The script needs no import. A browser loads it from `/app.js`, and the
 * gateway serves it with the content type `text/javascript`.
 */

/**
 * What the page knows about the browser and the gateway.
 *
 * @typedef {object} PageEnv
 * @property {boolean} ios The page runs on iOS.
 * @property {boolean} installed The web app runs from the Home Screen.
 * @property {boolean} pushApi The browser has the Push API.
 * @property {string} permission The notification permission: `default`, `granted` or `denied`.
 * @property {boolean} registered The gateway answered the registration with status 200 or 201.
 * @property {boolean} workerReady The service worker is registered.
 * @property {boolean} vapidLoaded The VAPID public key is loaded.
 */

/**
 * The states of the page: the column "State" of table 2 of the web app specification.
 *
 * @typedef {"install" | "unsupported" | "signin_failed" | "signin" | "denied" | "ready" | "on" | "failed"} PageState
 */

/**
 * What the gateway tells the page at `/`: the `PageHint` of `src/webapp/signin.ts`.
 *
 * @typedef {object} PageHint
 * @property {boolean} signedIn The request has a sign-in session.
 * @property {boolean} failed The token request of the sign-in failed.
 */

/** An element of the page that the script writes. */
/**
 * @typedef {object} PageElement
 * @property {string} textContent
 * @property {boolean} hidden
 * @property {(type: string, listener: () => void) => void} addEventListener
 */

/** The registration of the service worker. */
/**
 * @typedef {object} PageWorker
 * @property {{
 *   subscribe: (options: object) => Promise<object | null>,
 *   getSubscription: () => Promise<object | null>,
 * }} pushManager
 */

/**
 * What the page asks of a browser for its subscription: a replaceable browser,
 * so that a test can answer in place of a real one.
 *
 * @typedef {object} BrowserLike
 * @property {() => Promise<string>} permission Gives the notification permission, and asks for it if the browser may show a prompt.
 * @property {(options: object) => Promise<object | null>} subscribe Asks the browser for a subscription, and gives `null` or refuses if it cannot give one.
 * @property {() => Promise<object | null>} getSubscription Gives the subscription that the browser holds, or `null`.
 * @property {() => Promise<boolean>} unsubscribe Removes the subscription that the browser holds.
 */

/**
 * The outcome of `subscribeAndRegister`: the `Outcome<number>` of
 * `src/result.ts`, which the script of the page cannot import.
 *
 * A success carries the status of the answer of the gateway. A failure carries
 * a `reason` and a `message`, and an unknown outcome carries a `cause`: the
 * request went out and no answer came back.
 *
 * @typedef {{ kind: "success", ok: true, value: number }} PageSuccess
 * @typedef {{ kind: "failure", ok: false, reason: string, message: string }} PageFailure
 * @typedef {{ kind: "unknown", ok: false, cause: string }} PageUnknown
 * @typedef {PageSuccess | PageFailure | PageUnknown} Outcome
 */

/** The window that the page runs in: the `window` of a browser. */
/**
 * @typedef {object} PageView
 * @property {{
 *   userAgent: string,
 *   platform: string,
 *   maxTouchPoints: number,
 *   standalone?: boolean,
 *   serviceWorker?: { register: (url: string, options: { scope: string }) => Promise<PageWorker> },
 * }} navigator
 * @property {{ getElementById: (id: string) => PageElement | null }} document
 * @property {Storage} localStorage
 * @property {{ pathname: string, search: string, assign: (url: string) => void }} location
 * @property {(query: string) => { matches: boolean }} matchMedia
 * @property {{ permission: string, requestPermission: () => Promise<string> } | undefined} Notification
 * @property {unknown} PushManager
 * @property {typeof fetch} fetch
 */

/** The message of each state: the column "Message" of table 2 of the web app specification. */
const MESSAGES = {
  install: "Add this website to your Home Screen, then open it from there.",
  unsupported: "This browser cannot receive push notifications.",
  signin_failed: "Sign in failed. Try again.",
  signin: "Sign in to receive notifications.",
  denied: "Notifications are off. Turn them on in Settings.",
  ready: "Tap Enable notifications. Your device then asks for the permission.",
  on: "Notifications are on for this device.",
  failed: "The registration failed. Try again.",
};

/** The control that sends the person to the sign-in of the gateway. */
const SIGN_IN = "Sign in";

/** The control that asks for the notification permission. */
const ENABLE_NOTIFICATIONS = "Enable notifications";

/** The control of each state (WEB-25, WEB-26, WEB-27). */
const CONTROLS = {
  install: null,
  unsupported: null,
  signin_failed: SIGN_IN,
  signin: SIGN_IN,
  denied: null,
  ready: ENABLE_NOTIFICATIONS,
  on: null,
  failed: ENABLE_NOTIFICATIONS,
};

/** The identifier of the element that shows the message of the state. */
const MESSAGE_ID = "message";

/** The identifier of the element that shows the control of the state. */
const CONTROL_ID = "control";

/** The key of the device identifier in the local storage. */
const DEVICE_KEY = "device_id";

/** The path of the service worker and its scope. */
const WORKER_PATH = "/sw.js";
const WORKER_SCOPE = "/";

/** The path of the VAPID public key of the gateway. */
const VAPID_KEY_PATH = "/vapid-public-key.json";

/** The path of the registration of a notifier. */
const REGISTRATION_PATH = "/v1/webapp/registration";

/** The path that starts the sign-in. */
const LOGIN_PATH = "/auth/login";

/** The header of the answer of `/` that carries the hint of the page. */
const PAGE_HINT_HEADER = "X-Tukyr-Page-Hint";

/** The media query that matches a web app that runs from the Home Screen. */
const DISPLAY_MODE_QUERY = "(display-mode: standalone)";

/** The platform of a notifier of the web app. */
const PLATFORM = "webpush";

/** A request of the page gives up after this many milliseconds. */
const REQUEST_TIMEOUT_MS = 10_000;

/** iOS in a User-Agent string. */
const IOS_USER_AGENT = /iPad|iPhone|iPod/;

/** The permission of a browser that shows notifications. */
const GRANTED = "granted";

/** The hint of a page without a sign-in session. */
/** @type {PageHint} */
const NO_HINT = { signedIn: false, failed: false };

/**
 * Gives the state of the page: the first state of table 2 whose condition is
 * true for `env` and `hint`.
 *
 * The conditions are these, from the first row to the last row:
 *
 * - `install`: the page runs on iOS and the web app is not installed;
 * - `unsupported`: the browser has no Push API;
 * - `signin_failed`: the gateway tells the page that the token request
 *   failed, and the page has no sign-in session;
 * - `signin`: the gateway has no sign-in session for the page;
 * - `denied`: the permission is `denied`;
 * - `ready`: the permission is `default`;
 * - `on`: the permission is `granted` and the gateway answered the
 *   registration with status 200 or 201;
 * - `failed`: the permission is `granted` and the gateway answered the
 *   registration with another status.
 *
 * The last state is also the state of a permission that is none of `default`,
 * `granted` and `denied`, so that every environment has a state.
 *
 * @param {PageEnv} env
 * @param {PageHint} hint
 * @returns {PageState}
 */
export function pageState(env, hint) {
  if (env.ios && !env.installed) return "install";
  if (!env.pushApi) return "unsupported";
  if (hint.failed && !hint.signedIn) return "signin_failed";
  if (!hint.signedIn) return "signin";
  if (env.permission === "denied") return "denied";
  if (env.permission === "default") return "ready";
  if (env.permission === GRANTED && env.registered) return "on";
  return "failed";
}

/**
 * Gives the message of a state: the column "Message" of table 2.
 *
 * @param {PageState} state
 * @returns {string}
 */
export function pageMessage(state) {
  return MESSAGES[state];
}

/**
 * Gives the control of a state: `Sign in` in the states `signin` and
 * `signin_failed`, `Enable notifications` in the states `ready` and `failed`,
 * and nothing in the other states.
 *
 * @param {PageState} state
 * @returns {string | null}
 */
export function pageControl(state) {
  return CONTROLS[state];
}

/**
 * Runs the page in a window: it shows the message and the control of its
 * state, and it registers its service worker.
 *
 * The page shows nothing until it knows its state: it waits for the hint of
 * the gateway, and a page with the permission `granted` waits for the answer
 * of its registration. Then it shows the message of the state, and it shows
 * the control of the state once the service worker is registered and the VAPID
 * key is loaded.
 *
 * The returned promise resolves when the page has settled. A request that
 * fails or gives no answer in time leaves the page in the state that follows
 * from what it knows.
 *
 * @param {PageView} view
 * @returns {Promise<void>}
 */
export async function startPage(view) {
  const env = detectEnv(view);
  /** @type {PageHint | null} */
  let hint = null;
  /** @type {PageWorker | null} */
  let worker = null;
  /** The VAPID public key of the gateway, once it is loaded. */
  let vapidKey = "";
  // A page with the permission `granted` shows nothing until its registration has answered.
  let settled = env.permission !== GRANTED;
  // A registration that runs keeps a second tap from sending a second one.
  let registering = false;

  const render = () => {
    if (hint === null || !settled) return;
    const state = pageState(env, hint);
    const message = view.document.getElementById(MESSAGE_ID);
    if (message !== null) message.textContent = pageMessage(state);
    const control = view.document.getElementById(CONTROL_ID);
    if (control === null) return;
    const label = env.workerReady && env.vapidLoaded ? pageControl(state) : null;
    control.textContent = label === null ? "" : label;
    control.hidden = label === null;
  };

  /**
   * Subscribes to push and registers the notifier of the page.
   *
   * `ask` tells whether the page may ask for the notification permission: only
   * a tap on the control `Enable notifications` asks for it (WEB-28), and an
   * open reads the permission that the browser already gave.
   *
   * @param {boolean} ask
   * @returns {Promise<void>}
   */
  const register = async (ask) => {
    if (worker === null || vapidKey === "") return;
    const browser = browserOf(view, worker, ask);
    const outcome = await subscribeAndRegister(browser, view.localStorage, vapidKey, (input, init) =>
      view.fetch(input, init),
    );
    env.permission = readPermission(view);
    env.registered = outcome.ok && (outcome.value === 200 || outcome.value === 201);
  };

  const control = view.document.getElementById(CONTROL_ID);
  if (control !== null) {
    control.addEventListener("click", () => {
      if (hint === null || !settled || registering) return;
      if (pageControl(pageState(env, hint)) === SIGN_IN) {
        view.location.assign(LOGIN_PATH);
        return;
      }
      registering = true;
      void register(true).then(() => {
        registering = false;
        render();
      });
    });
  }

  const hintTask = readHint(view).then((read) => {
    hint = read;
    render();
  });
  const workerTask = registerWorker(view, env).then((registration) => {
    worker = registration;
    render();
  });
  const keyTask = loadVapidKey(view, env).then((key) => {
    vapidKey = key;
    render();
  });
  await Promise.all([hintTask, workerTask, keyTask]);

  if (!settled) {
    // Every open with the permission `granted` subscribes and registers again (WEB-31).
    await register(false);
    settled = true;
  }
  render();
}

/**
 * Reads the notification permission of the browser, or an empty string if the
 * browser has no `Notification`.
 *
 * @param {PageView} view
 * @returns {string}
 */
function readPermission(view) {
  return view.Notification === undefined ? "" : view.Notification.permission;
}

/**
 * Gives the browser of the page: the `BrowserLike` that `subscribeAndRegister`
 * asks.
 *
 * The permission comes from `Notification`. With `ask` false it is the
 * permission that the browser already gave, and with `ask` true the page asks
 * for it with `Notification.requestPermission`.
 *
 * A push manager without `subscribe` can only give the subscription that it
 * already holds, and the page registers that one.
 *
 * @param {PageView} view
 * @param {PageWorker} worker
 * @param {boolean} ask
 * @returns {BrowserLike}
 */
function browserOf(view, worker, ask) {
  const manager = worker.pushManager;
  const notification = view.Notification;
  return {
    permission: async () => {
      if (!ask || notification === undefined) return readPermission(view);
      return notification.requestPermission();
    },
    subscribe: (options) =>
      typeof manager.subscribe === "function" ? manager.subscribe(options) : manager.getSubscription(),
    getSubscription: () => manager.getSubscription(),
    unsubscribe: async () => {
      const held = await manager.getSubscription();
      if (held === null || typeof held.unsubscribe !== "function") return false;
      return held.unsubscribe();
    },
  };
}

/**
 * Reads what the browser offers.
 *
 * @param {PageView} view
 * @returns {PageEnv}
 */
function detectEnv(view) {
  const { navigator } = view;
  const notification = view.Notification;
  const standalone =
    navigator.standalone === true ||
    (typeof view.matchMedia === "function" && view.matchMedia(DISPLAY_MODE_QUERY).matches);
  return {
    ios: isIos(navigator),
    installed: standalone,
    pushApi:
      notification !== undefined && navigator.serviceWorker !== undefined && "PushManager" in view,
    permission: notification === undefined ? "" : notification.permission,
    registered: false,
    workerReady: false,
    vapidLoaded: false,
  };
}

/**
 * Tells whether the page runs on iOS.
 *
 * Safari has no `navigator.userAgentData`, so the User-Agent string tells
 * iOS. A Safari tab on an iPad reports the platform `MacIntel`, and more than
 * one touch point tells that iPad from a Mac.
 *
 * @param {PageView["navigator"]} navigator
 * @returns {boolean}
 */
function isIos(navigator) {
  if (IOS_USER_AGENT.test(navigator.userAgent)) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

/**
 * Gives the device identifier of the page and keeps it in the local storage
 * (WEB-36).
 *
 * The identifier is written under the key `device_id` when the storage does
 * not hold one, so that the next open sends the same identifier. A storage
 * that cannot be read or written keeps nothing, and the page then sends an
 * identifier that the next open replaces.
 *
 * @param {Storage} storage
 * @returns {string}
 */
export function deviceIdentifier(storage) {
  let id = null;
  try {
    id = storage.getItem(DEVICE_KEY);
  } catch {
    id = null;
  }
  if (typeof id === "string" && id !== "") return id;

  id = crypto.randomUUID();
  try {
    storage.setItem(DEVICE_KEY, id);
  } catch {
    // The browser keeps no identifier for this page.
  }
  return id;
}

/**
 * Reads the hint of the gateway from the answer to the address of the page.
 *
 * The cookie of the sign-in session is `HttpOnly`, so the page cannot read it.
 * It fetches its own address instead, with the query, because the gateway
 * tells that the token request failed only if the query holds `signin=failed`.
 * An answer without the hint, and a request that fails, give the hint of a
 * page without a sign-in session.
 *
 * @param {PageView} view
 * @returns {Promise<PageHint>}
 */
async function readHint(view) {
  try {
    const answer = await request(view, view.location.pathname + view.location.search);
    const header = answer.headers.get(PAGE_HINT_HEADER);
    if (header === null) return NO_HINT;
    const parsed = JSON.parse(header);
    if (typeof parsed !== "object" || parsed === null) return NO_HINT;
    return { signedIn: parsed.signedIn === true, failed: parsed.failed === true };
  } catch {
    return NO_HINT;
  }
}

/**
 * Registers the service worker of the page with the scope `/`.
 *
 * @param {PageView} view
 * @param {PageEnv} env
 * @returns {Promise<PageWorker | null>} The registration, or `null` if the browser has no service worker or refuses it.
 */
async function registerWorker(view, env) {
  const container = view.navigator.serviceWorker;
  if (container === undefined) return null;
  try {
    const registration = await container.register(WORKER_PATH, { scope: WORKER_SCOPE });
    env.workerReady = true;
    return registration;
  } catch {
    return null;
  }
}

/**
 * Loads the VAPID public key of the gateway.
 *
 * `env.vapidLoaded` is true once the answer holds a key. The function gives
 * the key, or an empty string if the gateway answered no key.
 *
 * @param {PageView} view
 * @param {PageEnv} env
 * @returns {Promise<string>}
 */
async function loadVapidKey(view, env) {
  try {
    const answer = await request(view, VAPID_KEY_PATH);
    if (!answer.ok) return "";
    const body = await answer.json();
    if (typeof body !== "object" || body === null) return "";
    const key = body.public_key;
    if (typeof key !== "string" || key === "") return "";
    env.vapidLoaded = true;
    return key;
  } catch {
    return "";
  }
}

/**
 * Subscribes to push with the VAPID key of the gateway and registers a
 * notifier with the device identifier of the page (WEB-31, WEB-32, WEB-34,
 * WEB-35, WEB-36).
 *
 * The function first asks the `BrowserLike` for the notification permission.
 * A permission that is not `granted` gives the failure `permission`, and no
 * subscription is asked for.
 *
 * Then it asks the browser for a subscription with `userVisibleOnly` true and
 * the VAPID public key as the application server key. A browser refuses the
 * request if a subscription with other options exists, and a subscription
 * whose `expirationTime` is in the past has expired. In both cases the page
 * removes the subscription and asks for a new one (WEB-33). The browser gets
 * one second attempt.
 *
 * The page then sends the subscription as the `token` of a device
 * registration with the platform `webpush` and the device identifier of
 * `deviceIdentifier` to `/v1/webapp/registration`. The request carries the
 * credentials of the origin, so that the browser sends the cookie of the
 * sign-in session, and it carries no `Authorization` header. The outcome is
 * a success with the status of the answer of the gateway, whatever that status
 * is, or `unknown` if the request went out and no answer came back.
 *
 * The function never rejects.
 *
 * @param {BrowserLike} browser
 * @param {Storage} storage
 * @param {string} vapidKey The VAPID public key of the gateway in base64url text.
 * @param {typeof fetch} fetchFn
 * @returns {Promise<Outcome>}
 */
export async function subscribeAndRegister(browser, storage, vapidKey, fetchFn) {
  let permission;
  try {
    permission = await browser.permission();
  } catch (cause) {
    return failureOutcome("permission", `The browser did not answer the request for the permission: ${describe(cause)}`);
  }
  if (permission !== GRANTED) {
    return failureOutcome("permission", "The browser did not grant the notification permission.");
  }

  let options;
  try {
    options = { userVisibleOnly: true, applicationServerKey: decodeKey(vapidKey) };
  } catch {
    return failureOutcome("vapid_key", "The VAPID public key of the gateway is not base64url text.");
  }

  let subscription;
  try {
    subscription = await askSubscription(browser, options);
  } catch (cause) {
    return failureOutcome("subscription", `The browser gave no subscription: ${describe(cause)}`);
  }
  if (subscription === null) {
    return failureOutcome("subscription", "The browser gave no subscription for the VAPID key of the gateway.");
  }

  let body;
  try {
    body = JSON.stringify({ device_id: deviceIdentifier(storage), platform: PLATFORM, token: subscription });
  } catch (cause) {
    return failureOutcome("subscription", `The subscription cannot be sent: ${describe(cause)}`);
  }

  let answer;
  try {
    answer = await fetchFn(REGISTRATION_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    return unknownOutcome(`The registration got no answer: ${describe(cause)}`);
  }
  return successOutcome(answer.status);
}

/**
 * Asks the browser for a subscription with the options of the page.
 *
 * A refusal of the browser and a subscription that has expired both lead to
 * the same step: the page removes the subscription that the browser holds and
 * asks for a new one. The browser gets one second attempt. A second refusal
 * and a subscription that has expired again give `null`.
 *
 * @param {BrowserLike} browser
 * @param {object} options
 * @returns {Promise<object | null>}
 */
async function askSubscription(browser, options) {
  let subscription = null;
  try {
    subscription = await browser.subscribe(options);
  } catch {
    // The browser refuses the subscription.
    subscription = null;
  }
  if (subscription !== null && !isExpired(subscription)) return subscription;

  const held = await browser.getSubscription();
  if (held !== null) await browser.unsubscribe();

  try {
    subscription = await browser.subscribe(options);
  } catch {
    return null;
  }
  return subscription !== null && !isExpired(subscription) ? subscription : null;
}

/**
 * Tells whether a subscription has expired: its `expirationTime` is in the
 * past. A browser that gives no `expirationTime` holds a subscription that
 * does not expire.
 *
 * @param {object} subscription
 * @returns {boolean}
 */
function isExpired(subscription) {
  if (!("expirationTime" in subscription)) return false;
  const expiration = subscription.expirationTime;
  return typeof expiration === "number" && expiration < Date.now();
}

/**
 * Decodes the base64url text of the VAPID public key into the bytes that the
 * Push API takes as the application server key.
 *
 * @param {string} vapidKey
 * @returns {Uint8Array}
 */
function decodeKey(vapidKey) {
  const base64 = vapidKey.replace(/-/g, "+").replace(/_/g, "/");
  const text = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
  return bytes;
}

/**
 * Gives the text of a cause: the message of an error, or the text of another
 * value.
 *
 * @param {unknown} cause
 * @returns {string}
 */
function describe(cause) {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Gives the outcome of a registration that the gateway answered with `status`.
 *
 * @param {number} status
 * @returns {PageSuccess}
 */
function successOutcome(status) {
  return { kind: "success", ok: true, value: status };
}

/**
 * Gives the outcome of a registration that did not reach the gateway.
 *
 * @param {string} reason
 * @param {string} message
 * @returns {PageFailure}
 */
function failureOutcome(reason, message) {
  return { kind: "failure", ok: false, reason, message };
}

/**
 * Gives the outcome of a registration whose request went out and whose answer
 * did not come back.
 *
 * @param {string} cause
 * @returns {PageUnknown}
 */
function unknownOutcome(cause) {
  return { kind: "unknown", ok: false, cause };
}

/**
 * Sends a request of the page to the gateway.
 *
 * Every request that `startPage` sends goes through this function. It carries
 * the credentials of the origin, so that the browser sends the cookie of the
 * sign-in session, and it carries no `Authorization` header: the page holds no
 * connection token (WEB-23). It gives up after ten seconds, so that a request
 * that gets no answer cannot leave the page without a state.
 * `subscribeAndRegister` sends the registration itself, with the same options.
 *
 * @param {PageView} view
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} [options]
 * @returns {Promise<Response>}
 */
function request(view, url, options = {}) {
  return view.fetch(url, {
    ...options,
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

// A browser runs the page when the module loads. A runtime without a window
// imports the functions of this module and runs no page.
if (typeof window !== "undefined" && window !== null) {
  void startPage(window);
}
