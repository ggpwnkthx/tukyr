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
 * only `device_id` to the local storage, and every request goes through
 * `request`, which sends the credentials of the origin and no `Authorization`
 * header.
 *
 * The page opens with the permission `granted` and a subscription that the
 * browser already holds: it sends that subscription, its device identifier and
 * the platform `webpush` to `/v1/webapp/registration`, and the status of the
 * answer tells whether the state is `on` or `failed`. Asking for the
 * permission and subscribing to push belong to the card M3-S2-T06, which
 * replaces `registerNotifier` with `subscribeAndRegister`.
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
 * @property {{ getSubscription: () => Promise<object | null> }} pushManager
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
 * @property {{ permission: string } | undefined} Notification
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
  const deviceId = ensureDeviceId(view.localStorage);
  /** @type {PageHint | null} */
  let hint = null;
  // A page with the permission `granted` shows nothing until its registration has answered.
  let settled = env.permission !== GRANTED;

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

  const control = view.document.getElementById(CONTROL_ID);
  if (control !== null) {
    control.addEventListener("click", () => {
      if (hint === null || !settled) return;
      if (pageControl(pageState(env, hint)) === SIGN_IN) view.location.assign(LOGIN_PATH);
    });
  }

  const hintTask = readHint(view).then((read) => {
    hint = read;
    render();
  });
  const workerTask = registerWorker(view, env).then((registration) => {
    render();
    return registration;
  });
  const keyTask = loadVapidKey(view, env).then(() => render());
  const [, worker] = await Promise.all([hintTask, workerTask, keyTask]);

  if (!settled) {
    env.registered = await registerNotifier(view, worker, deviceId);
    settled = true;
  }
  render();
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
 * Gives the device identifier of the page and keeps it in the local storage.
 *
 * The identifier is written under the key `device_id` when the storage does
 * not hold one. A storage that cannot be read or written keeps nothing, and
 * the page then sends an identifier that the next open replaces.
 *
 * @param {Storage} storage
 * @returns {string}
 */
function ensureDeviceId(storage) {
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
 * Registers the notifier of the page with the gateway.
 *
 * The page sends the subscription that the browser already holds, its device
 * identifier and the platform `webpush` to `/v1/webapp/registration`. The
 * registration counts if the gateway answers with status 200 or 201.
 *
 * The card M3-S2-T06 replaces this function with `subscribeAndRegister`,
 * which asks for the permission and subscribes to push before it registers.
 *
 * @param {PageView} view
 * @param {PageWorker | null} worker
 * @param {string} deviceId
 * @returns {Promise<boolean>}
 */
async function registerNotifier(view, worker, deviceId) {
  if (worker === null) return false;
  try {
    const subscription = await worker.pushManager.getSubscription();
    if (subscription === null) return false;
    const answer = await request(view, REGISTRATION_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: deviceId, platform: PLATFORM, token: subscription }),
    });
    return answer.status === 200 || answer.status === 201;
  } catch {
    return false;
  }
}

/**
 * Sends a request of the page to the gateway.
 *
 * Every request of the page goes through this function. It carries the
 * credentials of the origin, so that the browser sends the cookie of the
 * sign-in session, and it carries no `Authorization` header: the page holds no
 * connection token (WEB-23). It gives up after ten seconds, so that a request
 * that gets no answer cannot leave the page without a state.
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
