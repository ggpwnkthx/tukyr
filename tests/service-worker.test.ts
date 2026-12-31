/**
 * The display of a push notification by the service worker (WEB-38, WEB-39,
 * WEB-41).
 *
 * The service worker `src/webapp/public/sw.js` is a classic script, because
 * the page registers it without the type `module`. The test reads its text
 * and runs it with a `self` of its own, as a browser runs the script with the
 * global scope of the worker: the script adds its listeners to that `self`,
 * and the test sends it `push` events and reads the notifications that the
 * worker shows.
 *
 * The data of a `push` event is the data of a browser: an object whose method
 * `json` gives the JSON value of the push payload and throws when the payload
 * is not JSON.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The service worker of the web app. */
const WORKER_SCRIPT = join(import.meta.dir, "..", "src", "webapp", "public", "sw.js");

/** The origin of the web app of the tests. */
const ORIGIN = "https://gateway.test";

/** The title of every notification (WEB-38). */
const TITLE = "New message";

/** The body of a notification whose payload has no text (WEB-39). */
const GENERIC_BODY = "You have a new message.";

/** The display text of the payloads of the tests. */
const DISPLAY_MARKER = "display-marker-4";

/** The functions that `src/webapp/public/sw.js` gives to this card. */
interface WorkerModule {
  notificationTitle(): string;
  notificationBody(payload: unknown): string;
  notificationOptions(payload: unknown): object;
}

/** One notification that the worker showed. */
interface ShownNotification {
  title: string;
  options: Record<string, unknown>;
}

/** The data of a `push` event. */
interface EventData {
  json?: () => unknown;
}

/** The data of a `push` event, as a browser gives it. */
class PushData implements EventData {
  constructor(private readonly content: string) {}

  text(): string {
    return this.content;
  }

  json(): unknown {
    return JSON.parse(this.content);
  }
}

/** The event that the test sends to the worker. */
interface WorkerEvent {
  data: EventData | null;
  notification: { close(): void } | null;
  waitUntil(promise: Promise<unknown>): void;
}

/** The listener of an event of the worker. */
type WorkerListener = (event: WorkerEvent) => void;

/** The global scope of the worker of the tests. */
interface WorkerScope {
  addEventListener(type: string, listener: WorkerListener): void;
  registration: { showNotification(title: string, options: object): Promise<void> };
  clients: {
    matchAll(options: { type: string; includeUncontrolled: boolean }): Promise<object[]>;
    openWindow(url: string): Promise<null>;
  };
  location: { origin: string };
}

/** The worker of the tests: its scope, the notifications it shows and the events it receives. */
class FakeWorker {
  /** The notifications that the worker showed, in the order of the calls. */
  readonly shown: ShownNotification[] = [];
  /** The global scope of the worker. */
  readonly self: WorkerScope;

  private readonly listeners = new Map<string, WorkerListener[]>();

  constructor() {
    this.self = {
      addEventListener: (type, listener) => {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
      },
      registration: {
        showNotification: async (title, options) => {
          this.shown.push({ title, options: { ...options } });
        },
      },
      // The tests of this file send no `notificationclick` event, so the worker asks for no window.
      clients: {
        matchAll: async () => [],
        openWindow: async () => null,
      },
      location: { origin: ORIGIN },
    };
  }

  /** Sends a `push` event whose data is the text of the payload, or no data when the text is `null`. */
  async push(text: string | null): Promise<void> {
    await this.pushWith(text === null ? null : new PushData(text));
  }

  /** Sends a `push` event with the given data. */
  async pushWith(data: WorkerEvent["data"]): Promise<void> {
    await this.dispatch("push", { data, notification: null });
  }

  /** Sends an event to the listeners of the worker and waits for the promises that they keep alive. */
  private async dispatch(type: string, event: Omit<WorkerEvent, "waitUntil">): Promise<void> {
    const pending: Promise<unknown>[] = [];
    const full: WorkerEvent = {
      ...event,
      waitUntil(promise: Promise<unknown>): void {
        pending.push(promise);
      },
    };
    const listeners = this.listeners.get(type) ?? [];
    if (listeners.length === 0) throw new Error(`The worker listens to no ${type} event.`);
    for (const listener of listeners) listener(full);
    await Promise.all(pending);
  }
}

/** Tells whether a value is the module of the service worker. */
function isWorkerModule(value: unknown): value is WorkerModule {
  if (typeof value !== "object" || value === null) return false;
  const module = value as Record<string, unknown>;
  return (
    typeof module.notificationTitle === "function" &&
    typeof module.notificationBody === "function" &&
    typeof module.notificationOptions === "function"
  );
}

/**
 * Loads the service worker with the global scope of a worker of the tests.
 *
 * The script is a classic script: it has no `export`, and its functions are
 * the declarations of the script. The test runs the text of the script in a
 * function whose parameter is `self`, and takes the three functions from the
 * end of that function. The strict type check of the repository reads no
 * JavaScript file, so the test declares the types of the functions and checks
 * at run time that the script gives each of them.
 */
function loadWorker(scope: WorkerScope): WorkerModule {
  const source = readFileSync(WORKER_SCRIPT, "utf8");
  const load = new Function("self", `${source}\nreturn { notificationTitle, notificationBody, notificationOptions };`) as (
    self: WorkerScope,
  ) => unknown;
  const module = load(scope);
  if (!isWorkerModule(module)) {
    throw new Error("The service worker gives no notificationTitle, notificationBody and notificationOptions.");
  }
  return module;
}

test("WEB-38: the notification has the title and the text", async () => {
  const worker = new FakeWorker();
  const module = loadWorker(worker.self);

  await worker.push(JSON.stringify({ text: DISPLAY_MARKER }));

  expect(worker.shown).toEqual([{ title: TITLE, options: { body: DISPLAY_MARKER } }]);
  expect(module.notificationTitle()).toBe(TITLE);
  expect(module.notificationBody({ text: DISPLAY_MARKER })).toBe(DISPLAY_MARKER);
  expect(module.notificationOptions({ text: DISPLAY_MARKER })).toEqual({ body: DISPLAY_MARKER });
});

test("WEB-39: a payload that is not JSON gives the generic body", async () => {
  const worker = new FakeWorker();
  const module = loadWorker(worker.self);

  // A push message that is not JSON: the worker cannot read it and shows the generic body.
  await worker.push("this is not JSON");
  expect(worker.shown).toEqual([{ title: TITLE, options: { body: GENERIC_BODY } }]);

  // A push event without data shows a notification as well.
  await worker.push(null);
  expect(worker.shown).toEqual([
    { title: TITLE, options: { body: GENERIC_BODY } },
    { title: TITLE, options: { body: GENERIC_BODY } },
  ]);

  // A payload that is JSON but no object with a `text` field gives the generic body.
  for (const payload of [null, "display-marker-4", 4, [DISPLAY_MARKER], { message_id: "m1" }, { text: 4 }, { text: null }]) {
    expect(module.notificationBody(payload)).toBe(GENERIC_BODY);
    expect(module.notificationOptions(payload)).toEqual({ body: GENERIC_BODY });
  }

  // A push event whose data has no `json` method shows a notification as well.
  await worker.pushWith({});
  expect(worker.shown).toHaveLength(3);
  expect(worker.shown[2]).toEqual({ title: TITLE, options: { body: GENERIC_BODY } });
});

test("WEB-41: the notification shows only the text field", async () => {
  const worker = new FakeWorker();
  const module = loadWorker(worker.self);
  const payload = { text: DISPLAY_MARKER, message_id: "message-marker-4", topic: "topic-marker-4" };

  await worker.push(JSON.stringify(payload));

  expect(worker.shown).toHaveLength(1);
  const notification = worker.shown[0];
  if (notification === undefined) throw new Error("The worker showed no notification.");
  expect(notification.title).toBe(TITLE);
  expect(Object.keys(notification.options)).toEqual(["body"]);
  expect(notification.options.body).toBe(DISPLAY_MARKER);
  expect(JSON.stringify(notification)).not.toContain("message-marker-4");
  expect(JSON.stringify(notification)).not.toContain("topic-marker-4");

  // The options of a payload with more fields hold the body alone.
  expect(module.notificationOptions(payload)).toEqual({ body: DISPLAY_MARKER });
  expect(module.notificationOptions({ ...payload, sequence: 4 })).toEqual({ body: DISPLAY_MARKER });
});
