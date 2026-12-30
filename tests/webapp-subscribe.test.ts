import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRouter, type Router } from "../src/http/router.ts";
import type { Outcome } from "../src/result.ts";
import { openDeviceStore, type DeviceRecord, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { webAppRoutes } from "../src/webapp/files.ts";
import { openSigninSessions, type SigninSessions } from "../src/webapp/signin.ts";
import { TEST_DATA_KEY, TEST_VAPID_PUBLIC_KEY } from "./fixtures/env.ts";
import { createWebAppFixture } from "./fixtures/webapp-files.ts";

const ORIGIN = "https://gateway.test";

/** The directory of the web app in the source tree. */
const PUBLIC_DIR = join(import.meta.dir, "..", "src", "webapp", "public");

/** The page and the script of the web app. */
const INDEX_PAGE = join(PUBLIC_DIR, "index.html");
const APP_SCRIPT = join(PUBLIC_DIR, "app.js");

/** The path of the registration of a notifier. */
const REGISTRATION_PATH = "/v1/webapp/registration";

/** The account of the sign-in session of the tests. */
const ACCOUNT = "a1";

/** The identifier of the sign-in session of the tests. */
const SESSION_ID = "session-of-the-test";

/** The connection token of the sign-in session, which stays in the memory of the gateway. */
const CONNECTION_TOKEN = "connection-token-of-the-test";

/** The cookie of the sign-in session. */
const SESSION_COOKIE = `__Host-session=${SESSION_ID}`;

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** The keys of a valid web push subscription. The `p256dh` key is the 65 byte public key of the test VAPID key pair. */
const SUBSCRIPTION_KEYS = { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET };

/** The endpoint of the first subscription of a browser of the tests. */
const FIRST_ENDPOINT = "https://push.test/e1";

/** The endpoint of a subscription that a browser of the tests already holds. */
const OLD_ENDPOINT = "https://push.test/old";

/** The message of the state `ready` and of the state `on`: table 2 of the web app specification. */
const READY_MESSAGE = "Tap Enable notifications. Your device then asks for the permission.";
const ON_MESSAGE = "Notifications are on for this device.";

/** The User-Agent of a desktop browser. */
const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** The replaceable browser of `subscribeAndRegister`: the `BrowserLike` of `src/webapp/public/app.js`. */
interface BrowserLike {
  permission(): Promise<string>;
  subscribe(options: object): Promise<object | null>;
  getSubscription(): Promise<object | null>;
  unsubscribe(): Promise<boolean>;
}

/** An element of the page that the script writes. */
interface PageElement {
  textContent: string;
  hidden: boolean;
  addEventListener(type: string, listener: () => void): void;
}

/** The registration of the service worker. */
interface PageWorker {
  pushManager: BrowserLike;
}

/** The window that the page runs in. */
interface PageView {
  navigator: {
    userAgent: string;
    platform: string;
    maxTouchPoints: number;
    serviceWorker: { register(url: string, options: { scope: string }): Promise<PageWorker> };
  };
  document: { getElementById(id: string): PageElement | null };
  localStorage: Storage;
  location: { pathname: string; search: string; assign(url: string): void };
  matchMedia(query: string): { matches: boolean };
  Notification: TestNotification;
  PushManager: unknown;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/** The functions that `src/webapp/public/app.js` gives to this card. */
interface PageModule {
  deviceIdentifier(storage: Storage): string;
  subscribeAndRegister(
    browser: BrowserLike,
    storage: Storage,
    vapidKey: string,
    fetchFn: typeof fetch,
  ): Promise<Outcome<number>>;
  startPage(view: PageView): Promise<void>;
}

/** A web push subscription as a browser gives it, with the method that removes it. */
interface TestSubscription {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string };
  unsubscribe(): Promise<boolean>;
}

/** What a browser of the tests holds when the page opens. */
interface HeldSubscription {
  endpoint: string;
  expirationTime?: number | null;
}

/** A request that a page sent, as the gateway received it. */
interface RecordedRequest {
  path: string;
  method: string;
  headers: Headers;
  body: string;
  /** The options that the page gave to `fetch`. */
  init: RequestInit | undefined;
  /** The status of the answer of the gateway. */
  status: number;
}

/** The body of a registration of the web app. */
interface RegistrationBody {
  device_id: string;
  platform: string;
  token: { endpoint: string; expirationTime: number | null; keys: { p256dh: string; auth: string } };
}

/**
 * A browser of the tests: it holds at most one subscription.
 *
 * A real browser gives the subscription it holds if the page asks for one with
 * the same options, and it refuses the request if the subscription has other
 * options. The browser of the tests refuses the next `refusals` requests.
 */
class TestBrowser implements BrowserLike {
  /** The permission that `permission` gives. */
  permissionAnswer = "granted";
  /** The subscription that the browser holds. */
  held: TestSubscription | null = null;
  /** The number of requests for a subscription that the browser still refuses. */
  refusals = 0;
  /** The number of subscriptions that the browser made. */
  made = 0;
  /** The number of subscriptions that the browser removed. */
  removed = 0;
  /** The number of calls of `permission`. */
  asked = 0;
  /** The options of every request for a subscription. */
  readonly options: object[] = [];

  constructor(held: HeldSubscription | null = null, refusals = 0) {
    this.refusals = refusals;
    if (held === null) return;
    this.held = {
      endpoint: held.endpoint,
      expirationTime: held.expirationTime ?? null,
      keys: SUBSCRIPTION_KEYS,
      unsubscribe: () => this.unsubscribe(),
    };
  }

  async permission(): Promise<string> {
    this.asked += 1;
    return this.permissionAnswer;
  }

  async subscribe(options: object): Promise<object | null> {
    this.options.push(options);
    if (this.refusals > 0) {
      this.refusals -= 1;
      throw new Error("A subscription with other options already exists.");
    }
    if (this.held !== null) return this.held;
    this.made += 1;
    this.held = {
      endpoint: `https://push.test/e${this.made}`,
      expirationTime: null,
      keys: SUBSCRIPTION_KEYS,
      unsubscribe: () => this.unsubscribe(),
    };
    return this.held;
  }

  async getSubscription(): Promise<object | null> {
    return this.held;
  }

  async unsubscribe(): Promise<boolean> {
    this.removed += 1;
    const held = this.held !== null;
    this.held = null;
    return held;
  }
}

/** The `Notification` of a browser of the tests. */
class TestNotification {
  /** The number of calls of `requestPermission`. */
  asked = 0;

  /**
   * @param permission The permission that the browser gives without a prompt.
   * @param answer The permission that the browser gives when the page asks for it.
   */
  constructor(
    public permission: string,
    private readonly answer: string = permission,
  ) {}

  async requestPermission(): Promise<string> {
    this.asked += 1;
    this.permission = this.answer;
    return this.permission;
  }
}

/** The local storage of a browser, which keeps its items in the order of the writes. */
class FakeStorage implements Storage {
  readonly items = new Map<string, string>();

  get length(): number {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }

  /** The keys of the items of the storage, in the order of the writes. */
  keys(): string[] {
    return [...this.items.keys()];
  }
}

/** An element of the page. */
class FakeElement implements PageElement {
  textContent = "";
  readonly listeners: (() => void)[] = [];

  constructor(
    readonly id: string,
    public hidden: boolean,
  ) {}

  addEventListener(type: string, listener: () => void): void {
    if (type === "click") this.listeners.push(listener);
  }

  click(): void {
    for (const listener of this.listeners) listener();
  }
}

/** The gateway that the pages of the tests talk to. */
interface Gateway {
  router: Router;
  devices: DeviceStore;
  sessions: SigninSessions;
  /** Every request that the pages sent, in the order of the sends. */
  requests: RecordedRequest[];
  /** The requests to the path of the registration. */
  registrations(): RecordedRequest[];
  /** Answers a request of a page as a browser answers it: with the cookie of the origin. */
  fetch(input: string | URL | Request, init: RequestInit | undefined, cookie: string | null): Promise<Response>;
  /** Removes the temporary directories. */
  close(): void;
}

/** A page that runs in a browser of the tests. */
interface OpenPage {
  storage: FakeStorage;
  message: FakeElement;
  control: FakeElement;
  /** The addresses that the page sent the person to. */
  assigned: string[];
  /** Runs the page. */
  start(): Promise<void>;
}

/** What a test tells the browser of a page. */
interface PageOptions {
  /** The local storage of the browser, which stays the same from one open to the next. */
  storage?: FakeStorage;
  /** The push manager of the registration of the service worker. */
  browser?: TestBrowser;
  /** The `Notification` of the browser. */
  notification?: TestNotification;
  /** The cookie of the sign-in session that the browser holds, or `null` for a browser without one. */
  cookie?: string | null;
}

/** Tells whether a value is the module of the script of the page. */
function isPageModule(value: unknown): value is PageModule {
  if (typeof value !== "object" || value === null) return false;
  const module = value as Record<string, unknown>;
  return (
    typeof module.deviceIdentifier === "function" &&
    typeof module.subscribeAndRegister === "function" &&
    typeof module.startPage === "function"
  );
}

/**
 * Loads the script of the page.
 *
 * The script is JavaScript, and the strict type check of the repository reads
 * no JavaScript file. The test declares the types of its functions and checks
 * at run time that the script gives each of them.
 */
async function loadPage(): Promise<PageModule> {
  const module: unknown = await import(pathToFileURL(APP_SCRIPT).href);
  if (!isPageModule(module)) {
    throw new Error("The script of the page gives no deviceIdentifier, subscribeAndRegister and startPage.");
  }
  return module;
}

/** The elements of the page, from the identifiers of `index.html`. */
function elementsOf(html: string): Map<string, FakeElement> {
  const elements = new Map<string, FakeElement>();
  for (const tag of html.match(/<[a-zA-Z][^>]*>/g) ?? []) {
    const id = /\sid="([^"]+)"/.exec(tag)?.[1];
    if (id === undefined) continue;
    elements.set(id, new FakeElement(id, /\shidden(?:\s|=|$)/.test(tag)));
  }
  return elements;
}

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** The one item of a list, or an error if the list has another number of items. */
function only<T>(items: T[]): T {
  if (items.length !== 1) throw new Error(`The list holds ${items.length} items and not one item.`);
  const item = items[0];
  if (item === undefined) throw new Error("The list holds no item.");
  return item;
}

/** Gives the event loop turns until the condition holds, at most 100 times. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !condition(); turn += 1) {
    await new Promise((done) => setTimeout(done, 0));
  }
}

/** Tells whether a value is the body of a registration of the web app. */
function isRegistration(value: unknown): value is RegistrationBody {
  if (typeof value !== "object" || value === null) return false;
  const body = value as Record<string, unknown>;
  if (typeof body.device_id !== "string" || typeof body.platform !== "string") return false;
  const token = body.token;
  if (typeof token !== "object" || token === null) return false;
  const subscription = token as Record<string, unknown>;
  if (typeof subscription.endpoint !== "string") return false;
  const keys = subscription.keys;
  return typeof keys === "object" && keys !== null;
}

/** The body of a request to the path of the registration. */
function bodyOf(request: RecordedRequest): RegistrationBody {
  const body: unknown = JSON.parse(request.body);
  if (!isRegistration(body)) throw new Error("The registration has no valid body.");
  return body;
}

/** The identifier of the session of the cookie `__Host-session` of a request, or `null`. */
function sessionIdOf(request: Request): string | null {
  const cookie = request.headers.get("cookie") ?? "";
  return /(?:^|;\s*)__Host-session=([^;]+)/.exec(cookie)?.[1] ?? null;
}

/**
 * Creates the gateway of the tests.
 *
 * The gateway serves the page, the VAPID key and the hint with the routes of
 * the web app. The route of the registration of the web app belongs to the
 * card M3-S2-T04, which is not part of this branch, so this gateway stands in
 * for it with the real router, the real sign-in sessions and the real store of
 * the devices: a request without a valid session gets the status 401, a new
 * device identifier gets the status 201 and a known device identifier gets
 * the status 200 (section 4.7 of the push specification). The token of the
 * device is the JSON text of the `endpoint` and the `keys` object of the
 * subscription (PSH-30).
 */
async function createGateway(): Promise<Gateway> {
  const fixture = createWebAppFixture();
  const directory = mkdtempSync(join(tmpdir(), "tukyr-webapp-subscribe-"));
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const devices = value(await openDeviceStore(value(await openRecordStore(directory, dataKey)), dataKey));

  const sessions = openSigninSessions();
  sessions.add({ id: SESSION_ID, account: ACCOUNT, token: CONNECTION_TOKEN, expiresAt: Number.MAX_SAFE_INTEGER });
  const router = createRouter();
  webAppRoutes(router, fixture.dir, fixture.config, sessions);
  const requests: RecordedRequest[] = [];

  router.add("POST", REGISTRATION_PATH, async (request) => {
    const id = sessionIdOf(request);
    const session = id === null ? null : sessions.get(id);
    if (session === null) return new Response(null, { status: 401 });

    const body: unknown = await request.json();
    if (!isRegistration(body) || body.platform !== "webpush") return new Response(null, { status: 400 });
    const key = `${session.account}/${body.device_id}`;
    const known = await devices.read(key);
    const record: DeviceRecord = {
      account: session.account,
      deviceId: body.device_id,
      platform: body.platform,
      kind: "notifier",
      token: JSON.stringify({ endpoint: body.token.endpoint, keys: body.token.keys }),
      keyPackages: [],
    };
    const saved = await devices.save(record);
    if (!saved.ok) return new Response(null, { status: 500 });

    const status = known.ok ? 200 : 201;
    return new Response(JSON.stringify({ status, kind: record.kind, device_id: record.deviceId }), {
      status,
      headers: { "content-type": "application/json" },
    });
  });

  return {
    router,
    devices,
    sessions,
    requests,
    registrations(): RecordedRequest[] {
      return requests.filter((request) => request.path === REGISTRATION_PATH);
    },
    async fetch(input, init, cookie): Promise<Response> {
      const url = input instanceof Request ? input.url : input;
      const request = new Request(new URL(url, ORIGIN).href, init);
      const headers = new Headers(request.headers);
      // A browser sends the cookie of the origin with a request that asks for the credentials of the origin,
      // and it sends the origin of a request that is not a GET.
      if (cookie !== null) headers.set("cookie", cookie);
      const sendsBody = request.method !== "GET" && request.method !== "HEAD";
      if (sendsBody) headers.set("origin", ORIGIN);
      const body = sendsBody ? await request.text() : undefined;
      const response = await router.handle(new Request(request.url, { method: request.method, headers, body }));
      requests.push({
        path: new URL(request.url).pathname,
        method: request.method,
        headers,
        body: body ?? "",
        init,
        status: response.status,
      });
      return response;
    },
    close(): void {
      fixture.cleanup();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/**
 * A `fetch` of the tests: it records every request and answers with the status
 * of the test.
 */
function recordingFetch(requests: RecordedRequest[], status: number): typeof fetch {
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input;
    const request = new Request(new URL(url, ORIGIN).href, init);
    requests.push({
      path: new URL(request.url).pathname,
      method: request.method,
      headers: request.headers,
      body: await request.text(),
      init,
      status,
    });
    return new Response(null, { status });
  };
  // The runtime declares `preconnect` beside `fetch`, so a function alone is no `typeof fetch`.
  return fetchFn as typeof fetch;
}

/** A `fetch` of the tests whose request gets no answer. */
function failingFetch(cause: string): typeof fetch {
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    void input;
    void init;
    throw new Error(cause);
  };
  return fetchFn as typeof fetch;
}

/** Opens a page in a browser of the tests. */
function openPage(gateway: Gateway, options: PageOptions = {}): OpenPage {
  const storage = options.storage ?? new FakeStorage();
  const browser = options.browser ?? new TestBrowser();
  const notification = options.notification ?? new TestNotification("default");
  const cookie = options.cookie === undefined ? SESSION_COOKIE : options.cookie;
  const elements = elementsOf(readFileSync(INDEX_PAGE, "utf8"));
  const assigned: string[] = [];

  const view: PageView = {
    navigator: {
      userAgent: DESKTOP_USER_AGENT,
      platform: "Linux x86_64",
      maxTouchPoints: 0,
      serviceWorker: {
        async register(): Promise<PageWorker> {
          return { pushManager: browser };
        },
      },
    },
    document: {
      getElementById(id: string): PageElement | null {
        return elements.get(id) ?? null;
      },
    },
    localStorage: storage,
    location: {
      pathname: "/",
      search: "",
      assign(url: string): void {
        assigned.push(url);
      },
    },
    matchMedia(): { matches: boolean } {
      return { matches: false };
    },
    Notification: notification,
    PushManager: class PushManager {},
    fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      return gateway.fetch(input, init, cookie);
    },
  };

  return {
    storage,
    message: elements.get("message") ?? new FakeElement("message", false),
    control: elements.get("control") ?? new FakeElement("control", false),
    assigned,
    start(): Promise<void> {
      return page.startPage(view);
    },
  };
}

const page = await loadPage();

test("WEB-31: every open with the permission registers again", async () => {
  const gateway = await createGateway();
  try {
    const storage = new FakeStorage();
    const browser = new TestBrowser();

    // Two opens of the page with the permission `granted` and one local storage.
    await openPage(gateway, { storage, browser, notification: new TestNotification("granted") }).start();
    await openPage(gateway, { storage, browser, notification: new TestNotification("granted") }).start();

    // Each open sends one registration, and the second open sends it to the same path.
    const registrations = gateway.registrations();
    expect(registrations).toHaveLength(2);
    for (const registration of registrations) {
      expect(registration.path).toBe(REGISTRATION_PATH);
      expect(registration.method).toBe("POST");
    }

    // The browser made one subscription, gave it to both opens and removed none.
    expect(browser.made).toBe(1);
    expect(browser.removed).toBe(0);
    expect(browser.options).toHaveLength(2);

    // An open with the permission `default` asks for no permission and sends no registration.
    const notification = new TestNotification("default", "granted");
    const fresh = new TestBrowser();
    const ready = openPage(gateway, { browser: fresh, notification });
    await ready.start();
    expect(gateway.registrations()).toHaveLength(2);
    expect(notification.asked).toBe(0);
    expect(fresh.options).toHaveLength(0);
    expect(ready.message.textContent).toBe(READY_MESSAGE);
    expect(ready.control.textContent).toBe("Enable notifications");
    expect(ready.control.hidden).toBe(false);

    // A tap on the control asks once for the permission, and then subscribes and registers once.
    ready.control.click();
    await waitFor(() => gateway.registrations().length === 3);
    expect(notification.asked).toBe(1);
    expect(fresh.options).toHaveLength(1);
    expect(ready.message.textContent).toBe(ON_MESSAGE);
    expect(ready.control.hidden).toBe(true);

    // A permission that the browser does not grant gives no subscription and no registration.
    const denied = new TestBrowser();
    denied.permissionAnswer = "denied";
    const requests: RecordedRequest[] = [];
    const outcome = await page.subscribeAndRegister(
      denied,
      new FakeStorage(),
      TEST_VAPID_PUBLIC_KEY,
      recordingFetch(requests, 201),
    );
    expect(outcome.kind).toBe("failure");
    expect(outcome.ok).toBe(false);
    if (outcome.kind === "failure") expect(outcome.reason).toBe("permission");
    expect(denied.options).toHaveLength(0);
    expect(requests).toHaveLength(0);
  } finally {
    gateway.close();
  }
});

test("WEB-32: the options of the subscription hold the key", async () => {
  const browser = new TestBrowser();
  const outcome = await page.subscribeAndRegister(
    browser,
    new FakeStorage(),
    TEST_VAPID_PUBLIC_KEY,
    recordingFetch([], 201),
  );
  expect(outcome).toEqual({ kind: "success", ok: true, value: 201 });

  expect(browser.options).toHaveLength(1);
  const options = browser.options[0] as { userVisibleOnly?: unknown; applicationServerKey?: unknown };
  expect(options.userVisibleOnly).toBe(true);
  expect(options.applicationServerKey).toBeInstanceOf(Uint8Array);

  // The application server key is the VAPID public key of the gateway, 65 bytes.
  const key = options.applicationServerKey as Uint8Array;
  expect(key).toHaveLength(65);
  expect(Buffer.from(key).toString("base64url")).toBe(TEST_VAPID_PUBLIC_KEY);

  // The page subscribes with the key that the gateway serves at `/vapid-public-key.json`.
  const gateway = await createGateway();
  try {
    const pageBrowser = new TestBrowser();
    await openPage(gateway, { browser: pageBrowser, notification: new TestNotification("granted") }).start();
    expect(pageBrowser.options).toHaveLength(1);
    expect(pageBrowser.options).toEqual(browser.options);
  } finally {
    gateway.close();
  }
});

test("WEB-33: a refused or expired subscription is replaced", async () => {
  // A browser that holds a subscription with other options refuses the request.
  const refused = new TestBrowser({ endpoint: OLD_ENDPOINT }, 1);
  const refusedRequests: RecordedRequest[] = [];
  const refusedOutcome = await page.subscribeAndRegister(
    refused,
    new FakeStorage(),
    TEST_VAPID_PUBLIC_KEY,
    recordingFetch(refusedRequests, 201),
  );
  expect(refusedOutcome).toEqual({ kind: "success", ok: true, value: 201 });
  expect(refused.options).toHaveLength(2);
  expect(refused.removed).toBe(1);
  expect(refused.held?.endpoint).toBe(FIRST_ENDPOINT);
  const refusedToken = bodyOf(only(refusedRequests)).token;
  expect(refusedToken.endpoint).toBe(FIRST_ENDPOINT);
  expect(refusedToken.endpoint).not.toBe(OLD_ENDPOINT);
  expect(refusedToken.keys).toEqual(SUBSCRIPTION_KEYS);

  // A subscription whose `expirationTime` is in the past has expired.
  const expired = new TestBrowser({ endpoint: OLD_ENDPOINT, expirationTime: Date.now() - 60_000 });
  const expiredRequests: RecordedRequest[] = [];
  const expiredOutcome = await page.subscribeAndRegister(
    expired,
    new FakeStorage(),
    TEST_VAPID_PUBLIC_KEY,
    recordingFetch(expiredRequests, 201),
  );
  expect(expiredOutcome).toEqual({ kind: "success", ok: true, value: 201 });
  expect(expired.options).toHaveLength(2);
  expect(expired.removed).toBe(1);
  expect(expired.held?.endpoint).toBe(FIRST_ENDPOINT);
  const expiredToken = bodyOf(only(expiredRequests)).token;
  expect(expiredToken.endpoint).toBe(FIRST_ENDPOINT);
  expect(expiredToken.endpoint).not.toBe(OLD_ENDPOINT);
  expect(expiredToken.expirationTime).toBeNull();
  expect(expiredToken.keys).toEqual(SUBSCRIPTION_KEYS);

  // A browser that refuses a second time gives no subscription, and the page sends no registration.
  const stubborn = new TestBrowser({ endpoint: OLD_ENDPOINT }, 2);
  const stubbornRequests: RecordedRequest[] = [];
  const stubbornOutcome = await page.subscribeAndRegister(
    stubborn,
    new FakeStorage(),
    TEST_VAPID_PUBLIC_KEY,
    recordingFetch(stubbornRequests, 201),
  );
  expect(stubbornOutcome.kind).toBe("failure");
  expect(stubbornOutcome.ok).toBe(false);
  expect(stubborn.options).toHaveLength(2);
  expect(stubbornRequests).toHaveLength(0);
});

test("WEB-34: the registration holds the platform and the token", async () => {
  const browser = new TestBrowser();
  const storage = new FakeStorage();
  const requests: RecordedRequest[] = [];
  const outcome = await page.subscribeAndRegister(browser, storage, TEST_VAPID_PUBLIC_KEY, recordingFetch(requests, 201));
  expect(outcome).toEqual({ kind: "success", ok: true, value: 201 });

  const registration = only(requests);
  expect(registration.path).toBe(REGISTRATION_PATH);
  expect(registration.method).toBe("POST");
  expect(registration.headers.get("content-type")).toBe("application/json");

  const body = bodyOf(registration);
  expect(body.platform).toBe("webpush");
  expect(body.token.endpoint).toBe(FIRST_ENDPOINT);
  expect(body.token.keys).toEqual(SUBSCRIPTION_KEYS);
  expect(body.device_id).toBe(page.deviceIdentifier(storage));
  expect(Object.keys(body).sort()).toEqual(["device_id", "platform", "token"]);

  // The status of the answer of the gateway is the value of the outcome, whatever the status is.
  const refused = await page.subscribeAndRegister(
    new TestBrowser(),
    new FakeStorage(),
    TEST_VAPID_PUBLIC_KEY,
    recordingFetch([], 401),
  );
  expect(refused).toEqual({ kind: "success", ok: true, value: 401 });

  // A request that gets no answer gives the outcome `unknown`.
  const unanswered = await page.subscribeAndRegister(
    new TestBrowser(),
    new FakeStorage(),
    TEST_VAPID_PUBLIC_KEY,
    failingFetch("The connection ended."),
  );
  expect(unanswered.kind).toBe("unknown");
  expect(unanswered.ok).toBe(false);
});

test("WEB-35: the registration carries the cookie", async () => {
  const gateway = await createGateway();
  try {
    const storage = new FakeStorage();
    await openPage(gateway, { storage, browser: new TestBrowser(), notification: new TestNotification("granted") }).start();

    const registration = only(gateway.registrations());
    expect(registration.path).toBe(REGISTRATION_PATH);
    expect(registration.method).toBe("POST");
    expect(registration.headers.get("cookie")).toBe(SESSION_COOKIE);
    expect(registration.headers.get("authorization")).toBeNull();

    // The page asks for the credentials of its origin, and it sends no `Authorization` header.
    expect(registration.init?.credentials).toBe("same-origin");
    expect(new Headers(registration.init?.headers).has("authorization")).toBe(false);
    for (const request of gateway.requests) expect(request.headers.get("authorization")).toBeNull();

    // The gateway accepted the cookie of the sign-in session.
    expect(registration.status).toBe(201);

    // The page writes the device identifier and no token of a session to the local storage.
    expect(storage.keys()).toEqual(["device_id"]);
    for (const item of storage.items.values()) expect(item).not.toContain(CONNECTION_TOKEN);
    for (const request of gateway.requests) expect(request.body).not.toContain(CONNECTION_TOKEN);
  } finally {
    gateway.close();
  }
});

test("WEB-36: the device identifier stays the same", async () => {
  const gateway = await createGateway();
  try {
    const storage = new FakeStorage();
    const browser = new TestBrowser();
    await openPage(gateway, { storage, browser, notification: new TestNotification("granted") }).start();
    const second = openPage(gateway, { storage, browser, notification: new TestNotification("granted") });
    await second.start();

    // The gateway answers the first registration with 201 and the second one with 200.
    const registrations = gateway.registrations();
    expect(registrations.map((registration) => registration.status)).toEqual([201, 200]);

    // Both registrations hold the device identifier of the local storage.
    const deviceId = page.deviceIdentifier(storage);
    for (const registration of registrations) expect(bodyOf(registration).device_id).toBe(deviceId);
    expect(second.message.textContent).toBe(ON_MESSAGE);

    // The gateway holds one notifier for the account of the session, with the token of the subscription.
    const record = value(await gateway.devices.read(`${ACCOUNT}/${deviceId}`));
    expect(record).toEqual({
      account: ACCOUNT,
      deviceId,
      platform: "webpush",
      kind: "notifier",
      token: JSON.stringify({ endpoint: FIRST_ENDPOINT, keys: SUBSCRIPTION_KEYS }),
      keyPackages: [],
    });

    // The identifier of a storage does not change, and another storage gets another identifier.
    expect(page.deviceIdentifier(storage)).toBe(deviceId);
    const other = new FakeStorage();
    const otherId = page.deviceIdentifier(other);
    expect(otherId).not.toBe(deviceId);
    expect(page.deviceIdentifier(other)).toBe(otherId);
    expect(other.keys()).toEqual(["device_id"]);
    expect(other.getItem("device_id")).toBe(otherId);
  } finally {
    gateway.close();
  }
});
