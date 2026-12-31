/**
 * The service worker of the web app.
 *
 * The worker listens to the `push` event and to the `notificationclick`
 * event (section 4.7 of the web app specification).
 *
 * For each `push` event it shows a notification with the title `New message`
 * and the `text` field of the push payload as its body (WEB-38). A payload
 * that is not a JSON object with a `text` field gives the body
 * `You have a new message.` (WEB-39). The notification carries the body and no
 * other field of the payload (WEB-41): the message identifier, the topic and
 * the sequence number of a message alert stay out of the notification.
 *
 * iOS revokes the notification permission of a web app that receives a push
 * and shows no notification. Thus the worker shows a notification for every
 * `push` event, also for a payload that it cannot read: it reads the payload
 * in a `try` block, and it calls `showNotification` in the event itself, not
 * after an `await`.
 *
 * A tap on a notification closes it and focuses an open window of the web app,
 * or opens the start URL `/` when no window is open (WEB-40).
 *
 * The worker is a classic script: the page registers `/sw.js` without the
 * type `module`, and a classic script has no `export`. The three functions
 * `notificationTitle`, `notificationBody` and `notificationOptions` are the
 * functions of this file that a test loads.
 *
 * The worker needs no import. A browser loads it from `/sw.js` with the scope
 * `/`, and the gateway serves it with the content type `text/javascript`.
 */

"use strict";

/** The title of every notification of the web app. */
const TITLE = "New message";

/** The body of a notification whose payload has no text. */
const GENERIC_BODY = "You have a new message.";

/** The start URL of the web app, which a tap on a notification opens when no window is open. */
const START_URL = "/";

/**
 * Gives the title of a notification.
 *
 * @returns {string}
 */
function notificationTitle() {
  return TITLE;
}

/**
 * Gives the body of a notification: the `text` field of the payload, or the
 * generic body when the payload is not a JSON object with a `text` field.
 *
 * A payload that is no object, an array, `null`, or an object whose `text` is
 * not a string gives the generic body.
 *
 * @param {unknown} payload The JSON value of the push payload.
 * @returns {string}
 */
function notificationBody(payload) {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return GENERIC_BODY;
  const text = payload.text;
  return typeof text === "string" ? text : GENERIC_BODY;
}

/**
 * Gives the options of a notification: its body and no other field of the
 * payload.
 *
 * @param {unknown} payload The JSON value of the push payload.
 * @returns {{ body: string }}
 */
function notificationOptions(payload) {
  return { body: notificationBody(payload) };
}

/**
 * Reads the JSON value of a push event, or `null` when the event carries no
 * data or data that is not JSON.
 *
 * The function never throws: a payload that the worker cannot read gives
 * `null`, and the notification of such a push carries the generic body.
 *
 * @param {{ data?: { json?: () => unknown } | null }} event
 * @returns {unknown}
 */
function readPayload(event) {
  try {
    const data = event.data;
    if (data === null || data === undefined || typeof data.json !== "function") return null;
    return data.json();
  } catch {
    return null;
  }
}

/**
 * Tells whether a window of the browser is a window of the web app: a window
 * whose address has the origin of the worker.
 *
 * @param {{ url?: unknown }} client
 * @returns {boolean}
 */
function isAppWindow(client) {
  if (typeof client.url !== "string") return false;
  try {
    return new URL(client.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

/**
 * Focuses an open window of the web app, or opens the start URL when no
 * window of the web app is open.
 *
 * @returns {Promise<unknown>}
 */
async function focusOrOpen() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) {
    if (!isAppWindow(client) || typeof client.focus !== "function") continue;
    try {
      return await client.focus();
    } catch {
      // The window cannot be focused: the next window, or a new one, is tried.
    }
  }
  return self.clients.openWindow(START_URL);
}

// A runtime that is no worker, for example a test that reads the functions of
// this file, has no `self` with listeners and runs no event.
if (typeof self !== "undefined" && self !== null && typeof self.addEventListener === "function") {
  self.addEventListener("push", (event) => {
    const payload = readPayload(event);
    // The notification is shown in the event itself, so that the browser counts it for this push.
    event.waitUntil(self.registration.showNotification(notificationTitle(), notificationOptions(payload)));
  });

  self.addEventListener("notificationclick", (event) => {
    const notification = event.notification;
    if (notification !== null && notification !== undefined && typeof notification.close === "function") {
      notification.close();
    }
    event.waitUntil(focusOrOpen());
  });
}
