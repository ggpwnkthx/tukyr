import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRouter } from "../src/http/router.ts";
import { webAppRoutes } from "../src/webapp/files.ts";
import { openSigninSessions, type PageHint } from "../src/webapp/signin.ts";
import { TEST_VAPID_PUBLIC_KEY } from "./fixtures/env.ts";
import { createWebAppFixture } from "./fixtures/webapp-files.ts";

const ORIGIN = "https://gateway.test";

/** The directory of the web app in the source tree. */
const PUBLIC_DIR = join(import.meta.dir, "..", "src", "webapp", "public");

/** The page and the script of the web app. */
const INDEX_PAGE = join(PUBLIC_DIR, "index.html");
const APP_SCRIPT = join(PUBLIC_DIR, "app.js");

/** The identifier of the sign-in session of the tests. */
const SESSION_ID = "session-of-the-test";

/** The connection token of the sign-in session, which stays in the memory of the gateway. */
const CONNECTION_TOKEN = "connection-token-of-the-test";

/** The cookie of the sign-in session. */
const SESSION_COOKIE = `__Host-session=${SESSION_ID}`;

/** The paths of the page. */
const PAGE_PATH = "/";
const VAPID_KEY_PATH = "/vapid-public-key.json";
const REGISTRATION_PATH = "/v1/webapp/registration";
const WORKER_PATH = "/sw.js";

/** The User-Agent of a Safari tab on an iPhone and of a Safari tab on an iPad. */
const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const IPAD_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

/** The User-Agent of a desktop browser. */
const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** The `auth` secret of a valid web push subscription: 16 bytes. */
const AUTH_SECRET = Buffer.alloc(16, 0x2a).toString("base64url");

/** A valid web push subscription on a host of the allowlist, as the browser gives it. */
const SUBSCRIPTION = {
  endpoint: "https://push.test/e1",
  expirationTime: null,
  keys: { p256dh: TEST_VAPID_PUBLIC_KEY, auth: AUTH_SECRET },
};

/** Table 2 of the web app specification: the message of each state. */
const TABLE_2 = {
  install: "Add this website to your Home Screen, then open it from there.",
  unsupported: "This browser cannot receive push notifications.",
  signin_failed: "Sign in failed. Try again.",
  signin: "Sign in to receive notifications.",
  denied: "Notifications are off. Turn them on in Settings.",
  ready: "Tap Enable notifications. Your device then asks for the permission.",
  on: "Notifications are on for this device.",
  failed: "The registration failed. Try again.",
};

/** The environment of the page: the `PageEnv` of `src/webapp/public/app.js`. */
interface PageEnv {
  ios: boolean;
  installed: boolean;
  pushApi: boolean;
  permission: string;
  registered: boolean;
  workerReady: boolean;
  vapidLoaded: boolean;
}

/** The state of the page: the `PageState` of `src/webapp/public/app.js`. */
type PageState = "install" | "unsupported" | "signin_failed" | "signin" | "denied" | "ready" | "on" | "failed";

/** An element of the page that the script writes. */
interface PageElement {
  textContent: string;
  hidden: boolean;
  addEventListener(type: string, listener: () => void): void;
}

/** The local storage of the browser. */
interface PageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The registration of the service worker. */
interface PageWorker {
  pushManager: { getSubscription(): Promise<object | null> };
}

/** The window that the page runs in. */
interface PageView {
  navigator: {
    userAgent: string;
    platform: string;
    maxTouchPoints: number;
    standalone?: boolean;
    serviceWorker?: { register(url: string, options: { scope: string }): Promise<PageWorker> };
  };
  document: { getElementById(id: string): PageElement | null };
  localStorage: PageStorage;
  location: { pathname: string; search: string; assign(url: string): void };
  matchMedia(query: string): { matches: boolean };
  Notification?: { permission: string };
  PushManager?: unknown;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** The functions that `src/webapp/public/app.js` gives. */
interface PageModule {
  pageState(env: PageEnv, hint: PageHint): PageState;
  pageMessage(state: PageState): string;
  pageControl(state: PageState): string | null;
  startPage(view: PageView): Promise<void>;
}

/** A request that the page sent. */
interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** The local storage of a browser, which keeps its items in the order of the writes. */
class FakeStorage implements PageStorage {
  readonly items = new Map<string, string>();

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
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

/** What a test tells the browser of a page. */
interface PageOptions {
  /** The User-Agent string, the platform and the touch points of the browser. */
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  /** The value of `navigator.standalone`. */
  standalone?: boolean;
  /** Whether the media query `(display-mode: standalone)` matches. */
  displayMode?: "standalone" | "browser";
  /** Whether the browser has the Push API. */
  pushApi?: boolean;
  /** The notification permission of the browser. */
  permission?: string;
  /** Whether the browser holds the cookie of a sign-in session. */
  signedIn?: boolean;
  /** The query of the address of the page. */
  query?: string;
  /** The subscription that the service worker registration holds. */
  subscription?: object | null;
  /** The status of the answer of the gateway to the registration. */
  registrationStatus?: number;
  /** The paths whose answer the test holds back until it releases it. */
  hold?: string[];
}

/** A page that runs in a browser of the tests. */
interface OpenPage {
  view: PageView;
  /** The identifiers of the elements of the page. */
  ids: string[];
  message: FakeElement;
  control: FakeElement;
  storage: FakeStorage;
  /** The requests that the page sent, in the order of the sends. */
  requests: RecordedRequest[];
  /** The calls of `navigator.serviceWorker.register`. */
  workerRegistrations: { url: string; options: { scope: string } }[];
  /** The media queries that the page asked. */
  mediaQueries: string[];
  /** The addresses that the page sent the person to. */
  assigned: string[];
  /** Runs the page. */
  start(): Promise<void>;
  /** Releases the answer of a path that the test holds back. */
  release(path: string): void;
  /** Waits until the answers of the gateway are ready and the page has read them. */
  settle(): Promise<void>;
  /** Removes the temporary directories of the browser. */
  close(): void;
}

/** Tells whether a value is the module of the script of the page. */
function isPageModule(value: unknown): value is PageModule {
  if (typeof value !== "object" || value === null) return false;
  const module = value as Record<string, unknown>;
  return (
    typeof module.pageState === "function" &&
    typeof module.pageMessage === "function" &&
    typeof module.pageControl === "function" &&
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
    throw new Error("The script of the page gives no pageState, pageMessage, pageControl and startPage.");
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

/** A promise that the test resolves. */
function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Gives a macrotask turn, so that the page runs the microtasks that wait for it. */
function turn(): Promise<void> {
  return new Promise((done) => setTimeout(done, 0));
}

/**
 * Opens a page in a browser of the tests.
 *
 * The browser serves the page and the VAPID key with the routes of the web
 * app of the gateway, so that the page reads the hint of `pageHint` from a
 * real answer. It answers the registration itself, because the route of the
 * registration belongs to the card M3-S2-T04.
 */
function openPage(options: PageOptions = {}): OpenPage {
  const fixture = createWebAppFixture();
  const sessions = openSigninSessions();
  sessions.add({ id: SESSION_ID, account: "a1", token: CONNECTION_TOKEN, expiresAt: Number.MAX_SAFE_INTEGER });
  const router = createRouter();
  webAppRoutes(router, fixture.dir, fixture.config, sessions);

  const signedIn = options.signedIn ?? true;
  const pushApi = options.pushApi ?? true;
  const permission = options.permission ?? "default";
  const subscription = options.subscription ?? null;
  const registrationStatus = options.registrationStatus ?? 201;
  const query = options.query ?? "";

  const elements = elementsOf(readFileSync(INDEX_PAGE, "utf8"));
  const storage = new FakeStorage();
  const requests: RecordedRequest[] = [];
  const workerRegistrations: { url: string; options: { scope: string } }[] = [];
  const mediaQueries: string[] = [];
  const assigned: string[] = [];
  const answers: Promise<unknown>[] = [];
  const gates = new Map<string, { promise: Promise<void>; resolve(): void }>();
  for (const path of options.hold ?? []) gates.set(path, deferred());

  /** The answer of the gateway to a request of the page. */
  function answerOf(path: string, url: string, headers: Headers): Promise<Response> {
    if (path === REGISTRATION_PATH) return Promise.resolve(new Response(null, { status: registrationStatus }));
    return router.handle(new Request(url, { headers }));
  }

  /** Holds back the answer of a path until the test releases it. */
  async function deliver(path: string, answer: Promise<Response>, request: RecordedRequest): Promise<Response> {
    const gate = gates.get(path);
    if (gate !== undefined) await gate.promise;
    const response = await answer;
    requests.push(request);
    return response;
  }

  const view: PageView = {
    navigator: {
      userAgent: options.userAgent ?? DESKTOP_USER_AGENT,
      platform: options.platform ?? "Linux x86_64",
      maxTouchPoints: options.maxTouchPoints ?? 0,
      standalone: options.standalone,
      serviceWorker: pushApi
        ? {
            register(url, workerOptions): Promise<PageWorker> {
              workerRegistrations.push({ url, options: workerOptions });
              const worker: PageWorker = {
                pushManager: { getSubscription: async (): Promise<object | null> => subscription },
              };
              const gate = gates.get(WORKER_PATH);
              return gate === undefined ? Promise.resolve(worker) : gate.promise.then(() => worker);
            },
          }
        : undefined,
    },
    document: {
      getElementById(id: string): PageElement | null {
        return elements.get(id) ?? null;
      },
    },
    localStorage: storage,
    location: {
      pathname: PAGE_PATH,
      search: query,
      assign(url: string): void {
        assigned.push(url);
      },
    },
    matchMedia(media: string): { matches: boolean } {
      mediaQueries.push(media);
      return { matches: media === "(display-mode: standalone)" && options.displayMode === "standalone" };
    },
    Notification: pushApi ? { permission } : undefined,
    PushManager: pushApi ? class PushManager {} : undefined,
    fetch(input: string, init?: RequestInit): Promise<Response> {
      const request = new Request(new URL(input, ORIGIN).href, init);
      const headers = new Headers(request.headers);
      // A browser sends the cookie of the sign-in session with a request of the origin.
      if (signedIn) headers.set("cookie", SESSION_COOKIE);
      const url = request.url;
      const path = new URL(url).pathname;
      const answer = answerOf(path, url, headers);
      answers.push(answer.catch(() => undefined));
      const recorded: RecordedRequest = { url, method: request.method, headers, body: "" };
      return deliver(path, answer, recorded).then(async (response) => {
        recorded.body = await request.text();
        return response;
      });
    },
  };

  return {
    view,
    ids: [...elements.keys()],
    message: elements.get("message") ?? new FakeElement("message", false),
    control: elements.get("control") ?? new FakeElement("control", false),
    storage,
    requests,
    workerRegistrations,
    mediaQueries,
    assigned,
    start(): Promise<void> {
      return page.startPage(view);
    },
    release(path: string): void {
      const gate = gates.get(path);
      if (gate === undefined) throw new Error(`No answer of ${path} is held back.`);
      gates.delete(path);
      gate.resolve();
    },
    async settle(): Promise<void> {
      await Promise.all(answers);
      await turn();
      await turn();
    },
    close(): void {
      fixture.cleanup();
    },
  };
}

/** The one item of a list, or an error if the list has another number of items. */
function only<T>(items: T[]): T {
  if (items.length !== 1) throw new Error(`The list holds ${items.length} items and not one item.`);
  const item = items[0];
  if (item === undefined) throw new Error("The list holds no item.");
  return item;
}

/** An environment of a page whose control is shown: the worker is ready and the key is loaded. */
function environment(overrides: Partial<PageEnv> = {}): PageEnv {
  return {
    ios: false,
    installed: false,
    pushApi: true,
    permission: "default",
    registered: false,
    workerReady: true,
    vapidLoaded: true,
    ...overrides,
  };
}

/** The hint of a page with a sign-in session. */
const SIGNED_IN: PageHint = { signedIn: true, failed: false };

const page = await loadPage();

test("WEB-6: the page links its manifest and registers its worker", async () => {
  const html = readFileSync(INDEX_PAGE, "utf8");
  const head = /<head[^>]*>([\s\S]*?)<\/head>/.exec(html)?.[1] ?? "";
  expect(head).toMatch(/<link\s+rel="manifest"\s+href="\/manifest\.json"\s*\/?>/);
  expect(head).toMatch(/<script\s+type="module"\s+src="\/app\.js"\s*><\/script>/);

  const open = openPage();
  try {
    await open.start();

    // The script that the page loads registers the worker with the scope of the page.
    expect(open.workerRegistrations).toEqual([{ url: "/sw.js", options: { scope: "/" } }]);

    // The page shows one message and one control.
    expect(open.ids).toEqual(["message", "control"]);
    expect(open.message.textContent).toBe(TABLE_2.ready);
    expect(open.control.textContent).toBe("Enable notifications");
    expect(open.control.hidden).toBe(false);

    // The page reads the hint of the gateway and the VAPID key from its own origin.
    const paths = open.requests.map((request) => new URL(request.url).pathname).sort();
    expect(paths).toEqual([PAGE_PATH, VAPID_KEY_PATH]);
  } finally {
    open.close();
  }
});

test("WEB-23: the page stores no connection token", async () => {
  const open = openPage({ permission: "granted", subscription: SUBSCRIPTION });
  try {
    await open.start();

    // The local storage holds the device identifier and nothing else.
    expect([...open.storage.items.keys()]).toEqual(["device_id"]);
    const deviceId = open.storage.getItem("device_id");
    expect(typeof deviceId).toBe("string");
    expect(deviceId).not.toBe("");
    for (const value of open.storage.items.values()) expect(value).not.toContain(CONNECTION_TOKEN);

    // The registration carries the cookie of the session and no `Authorization` header.
    const registration = only(open.requests.filter((request) => new URL(request.url).pathname === REGISTRATION_PATH));
    expect(registration.method).toBe("POST");
    expect(registration.headers.get("cookie")).toBe(SESSION_COOKIE);
    expect(registration.headers.get("authorization")).toBeNull();
    for (const request of open.requests) expect(request.headers.get("authorization")).toBeNull();
    expect(JSON.parse(registration.body)).toEqual({ device_id: deviceId, platform: "webpush", token: SUBSCRIPTION });

    // No request of the page carries the connection token, and the page shows it nowhere.
    for (const request of open.requests) {
      expect(request.url).not.toContain(CONNECTION_TOKEN);
      expect(request.body).not.toContain(CONNECTION_TOKEN);
    }
    expect(open.message.textContent).toBe(TABLE_2.on);
    expect(open.control.textContent).not.toContain(CONNECTION_TOKEN);
  } finally {
    open.close();
  }
});

test("WEB-24: an installed web app is not in the state install", async () => {
  // A Safari tab on an iPhone shows the steps for the Home Screen.
  const tab = openPage({ userAgent: IPHONE_USER_AGENT, platform: "iPhone", maxTouchPoints: 5 });
  try {
    await tab.start();
    expect(tab.message.textContent).toBe(TABLE_2.install);
    expect(tab.control.hidden).toBe(true);
    expect(tab.control.textContent).toBe("");
  } finally {
    tab.close();
  }

  // `navigator.standalone` is true in a web app that runs from the Home Screen.
  const installed = openPage({
    userAgent: IPHONE_USER_AGENT,
    platform: "iPhone",
    maxTouchPoints: 5,
    standalone: true,
  });
  try {
    await installed.start();
    expect(installed.message.textContent).not.toBe(TABLE_2.install);
    expect(installed.message.textContent).toBe(TABLE_2.ready);
  } finally {
    installed.close();
  }

  // A Safari tab on an iPad reports a Macintosh, and the media query matches in the web app.
  const ipad = openPage({
    userAgent: IPAD_USER_AGENT,
    platform: "MacIntel",
    maxTouchPoints: 5,
    displayMode: "standalone",
  });
  try {
    await ipad.start();
    expect(ipad.message.textContent).toBe(TABLE_2.ready);
    expect(ipad.mediaQueries).toEqual(["(display-mode: standalone)"]);
  } finally {
    ipad.close();
  }

  // A desktop browser is no iOS, and a Mac has one touch point.
  const desktop = openPage({ userAgent: IPAD_USER_AGENT, platform: "MacIntel", maxTouchPoints: 1 });
  try {
    await desktop.start();
    expect(desktop.message.textContent).toBe(TABLE_2.ready);
  } finally {
    desktop.close();
  }

  const ios = { ios: true, installed: true };
  expect(page.pageState(environment(ios), SIGNED_IN)).not.toBe("install");
  expect(page.pageState(environment({ ios: true, installed: false }), SIGNED_IN)).toBe("install");
  expect(page.pageState(environment({ ios: true, installed: true, pushApi: false }), SIGNED_IN)).toBe("unsupported");
});

test("WEB-26: the sign-in states show the control Sign in", async () => {
  const signin = page.pageState(environment(), { signedIn: false, failed: false });
  expect(signin).toBe("signin");
  expect(page.pageMessage(signin)).toBe(TABLE_2.signin);
  expect(page.pageControl(signin)).toBe("Sign in");

  const failed = page.pageState(environment(), { signedIn: false, failed: true });
  expect(failed).toBe("signin_failed");
  expect(page.pageMessage(failed)).toBe(TABLE_2.signin_failed);
  expect(page.pageControl(failed)).toBe("Sign in");

  // A page with a sign-in session is in no sign-in state, whatever the query says.
  expect(page.pageState(environment(), { signedIn: true, failed: true })).toBe("ready");

  const open = openPage({ signedIn: false });
  try {
    await open.start();
    expect(open.message.textContent).toBe(TABLE_2.signin);
    expect(open.control.textContent).toBe("Sign in");
    expect(open.control.hidden).toBe(false);

    // A tap on the control sends the person to the sign-in of the gateway.
    open.control.click();
    expect(open.assigned).toEqual(["/auth/login"]);
  } finally {
    open.close();
  }

  const retry = openPage({ signedIn: false, query: "?signin=failed" });
  try {
    await retry.start();
    expect(retry.message.textContent).toBe(TABLE_2.signin_failed);
    expect(retry.control.textContent).toBe("Sign in");
    expect(retry.control.hidden).toBe(false);
  } finally {
    retry.close();
  }
});

test("WEB-27: the ready states show the control Enable notifications", async () => {
  const ready = page.pageState(environment({ permission: "default" }), SIGNED_IN);
  expect(ready).toBe("ready");
  expect(page.pageMessage(ready)).toBe(TABLE_2.ready);
  expect(page.pageControl(ready)).toBe("Enable notifications");

  const failed = page.pageState(environment({ permission: "granted", registered: false }), SIGNED_IN);
  expect(failed).toBe("failed");
  expect(page.pageMessage(failed)).toBe(TABLE_2.failed);
  expect(page.pageControl(failed)).toBe("Enable notifications");

  // The other states show no control.
  const others: PageState[] = ["install", "unsupported", "denied", "on"];
  for (const state of others) expect(page.pageControl(state)).toBeNull();
  expect(page.pageState(environment({ permission: "denied" }), SIGNED_IN)).toBe("denied");
  expect(page.pageState(environment({ pushApi: false }), SIGNED_IN)).toBe("unsupported");

  const open = openPage({ permission: "default" });
  try {
    await open.start();
    expect(open.message.textContent).toBe(TABLE_2.ready);
    expect(open.control.textContent).toBe("Enable notifications");
    expect(open.control.hidden).toBe(false);
  } finally {
    open.close();
  }

  // A registration that the gateway answers with another status than 200 or 201 fails.
  const refused = openPage({ permission: "granted", subscription: SUBSCRIPTION, registrationStatus: 500 });
  try {
    await refused.start();
    expect(refused.message.textContent).toBe(TABLE_2.failed);
    expect(refused.control.textContent).toBe("Enable notifications");
    expect(refused.control.hidden).toBe(false);
  } finally {
    refused.close();
  }
});

test("WEB-29: the control waits for the worker and the key", async () => {
  const orders = [
    [WORKER_PATH, VAPID_KEY_PATH],
    [VAPID_KEY_PATH, WORKER_PATH],
  ];
  for (const [first, second] of orders) {
    if (first === undefined || second === undefined) throw new Error("The order of the answers is incomplete.");
    const open = openPage({ hold: [first, second] });
    try {
      const opening = open.start();
      await open.settle();
      expect(open.message.textContent).toBe(TABLE_2.ready);
      expect(open.control.hidden).toBe(true);
      expect(open.control.textContent).toBe("");

      // One of the two answers is there, and the other one is not.
      open.release(first);
      await open.settle();
      expect(open.control.hidden).toBe(true);
      expect(open.control.textContent).toBe("");

      open.release(second);
      await open.settle();
      expect(open.control.hidden).toBe(false);
      expect(open.control.textContent).toBe("Enable notifications");
      await opening;
    } finally {
      open.close();
    }
  }
});

test("WEB-30: the state on shows its message", async () => {
  expect(page.pageMessage("on")).toBe("Notifications are on for this device.");

  const on = page.pageState(environment({ permission: "granted", registered: true }), SIGNED_IN);
  expect(on).toBe("on");
  expect(page.pageMessage(on)).toBe("Notifications are on for this device.");
  expect(page.pageControl(on)).toBeNull();

  for (const status of [200, 201]) {
    const open = openPage({ permission: "granted", subscription: SUBSCRIPTION, registrationStatus: status });
    try {
      await open.start();
      expect(open.message.textContent).toBe("Notifications are on for this device.");
      expect(open.control.hidden).toBe(true);
      expect(open.control.textContent).toBe("");
    } finally {
      open.close();
    }
  }
});
