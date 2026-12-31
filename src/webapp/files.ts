/**
 * The files of the web app and the manifest of Tukyr.
 *
 * The gateway serves the web app from its own origin. Table 1 of the web app
 * specification gives the path and the content type of each file:
 *
 * | Path | Content type |
 * | --- | --- |
 * | `/` | `text/html` |
 * | `/manifest.json` | `application/manifest+json` |
 * | `/sw.js` | `text/javascript` |
 * | `/app.js` | `text/javascript` |
 * | `/icons/icon-192.png` | `image/png` |
 * | `/icons/icon-512.png` | `image/png` |
 * | `/vapid-public-key.json` | `application/json` |
 *
 * `serveWebAppFile` reads one file below the directory of the web app and
 * answers it with its content type. It serves the six files of table 1 that
 * are files of the directory, and it reads no other file.
 *
 * `webAppRoutes` adds the seven paths of table 1 to the router. The path
 * `/vapid-public-key.json` is no file: it answers a JSON object with the key
 * `public_key` of the configuration.
 *
 * A connection that is not encrypted gets no file: a request whose URL has
 * another scheme than `https` gets the problem `400 Not encrypted`, and the
 * functions read no file for it (WEB-3).
 *
 * The answer of `/` carries the hint of the page (WEB-21, WEB-22). The hint
 * is the JSON of the `PageHint` of `pageHint` of `src/webapp/signin.ts`, in
 * the header `X-Tukyr-Page-Hint`:
 *
 * ```
 * X-Tukyr-Page-Hint: {"signedIn":true,"failed":false}
 * ```
 *
 * The body of the answer is the file `index.html` as it is, so that the page
 * is one file for every person. The page cannot read the cookie of its
 * session, because the cookie is `HttpOnly`. It fetches its own address,
 * `location.pathname + location.search`, with the credentials of its origin
 * (`credentials: "same-origin"`, the default of `fetch`), and it reads the
 * header of the answer: `JSON.parse(answer.headers.get("X-Tukyr-Page-Hint"))`.
 * The page fetches its own address and not `/`, because `failed` is true only
 * if the query holds `signin=failed`. The header holds no connection token
 * and no identifier of a session.
 *
 * The hint of a request depends on its cookie, so the answer of `/` also
 * carries `Cache-Control: no-store` and `Vary: Cookie`: a cache keeps no
 * answer of the page, and an answer that a cache kept for one person goes to
 * no other person. An answer of `/` on a connection that is not encrypted
 * carries no hint.
 *
 * This module reads no file outside the directory of the web app, writes
 * nothing and keeps no state.
 */

import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { Config } from "../config.ts";
import { problem } from "../http/answers.ts";
import type { Router } from "../http/router.ts";
import { success, unknown, type Outcome } from "../result.ts";
import { openSigninSessions, pageHint, type SigninSessions } from "./signin.ts";

/** One file of table 1: the path of the request, the file below the directory and the content type. */
interface WebAppFile {
  path: string;
  file: string;
  contentType: string;
}

/** The files of table 1 that the directory of the web app holds. */
const FILES: readonly WebAppFile[] = [
  { path: "/", file: "index.html", contentType: "text/html" },
  { path: "/manifest.json", file: "manifest.json", contentType: "application/manifest+json" },
  { path: "/sw.js", file: "sw.js", contentType: "text/javascript" },
  { path: "/app.js", file: "app.js", contentType: "text/javascript" },
  { path: "/icons/icon-192.png", file: "icons/icon-192.png", contentType: "image/png" },
  { path: "/icons/icon-512.png", file: "icons/icon-512.png", contentType: "image/png" },
];

/** The path of the VAPID public key of the gateway. */
const VAPID_PUBLIC_KEY_PATH = "/vapid-public-key.json";

/** The path of the page of the web app. */
const PAGE_PATH = "/";

/** The header of the answer of `/` that carries the hint of the page. */
const PAGE_HINT_HEADER = "X-Tukyr-Page-Hint";

/**
 * Reads one file of the web app and answers it with its content type.
 *
 * The outcome is a success with the answer of the request: the file, or a
 * problem document. A path that names no file of table 1, a path outside the
 * directory and a file that does not exist give
 * `problem(404, "Not found", "There is no file at this path.")`, and a request
 * whose URL has another scheme than `https` gives
 * `problem(400, "Not encrypted", "The web app needs an encrypted connection.")`
 * before any file is read.
 *
 * The outcome is `unknown` if the file cannot be read for another reason.
 */
export async function serveWebAppFile(request: Request, dir: string): Promise<Outcome<Response>> {
  const url = new URL(request.url);
  const unencrypted = unencryptedAnswer(url);
  if (unencrypted !== null) return success(unencrypted);

  const row = FILES.find((file) => file.path === url.pathname);
  if (row === undefined) return success(noFileAnswer());
  const path = resolve(dir, row.file);
  if (!isBelow(dir, path)) return success(noFileAnswer());

  try {
    const bytes = await readFile(path);
    return success(new Response(bytes, { headers: { "content-type": row.contentType } }));
  } catch (cause) {
    if (isMissingFile(cause)) return success(noFileAnswer());
    return unknown(cause instanceof Error ? cause.message : String(cause));
  }
}

/**
 * Adds the seven paths of table 1 to the router.
 *
 * The six files are served from `dir`, and `/vapid-public-key.json` answers
 * the JSON object `{ "public_key": config.vapidPublicKey }` with the content
 * type `application/json`.
 *
 * `sessions` holds the sign-in sessions of the gateway. The answer of `/`
 * carries the hint of `pageHint` for the request and for those sessions, in
 * the header `X-Tukyr-Page-Hint`, with `Cache-Control: no-store` and
 * `Vary: Cookie`. A caller that passes no sessions gets the hint of a gateway
 * that holds no session: `signedIn` is false.
 */
export function webAppRoutes(router: Router, dir: string, config: Config, sessions?: SigninSessions): void {
  for (const file of FILES) {
    if (file.path === PAGE_PATH) {
      router.add("GET", file.path, async (request) => pageAnswer(request, dir, sessions));
      continue;
    }
    router.add("GET", file.path, async (request) => fileAnswer(request, dir));
  }

  router.add("GET", VAPID_PUBLIC_KEY_PATH, async (request) => {
    const unencrypted = unencryptedAnswer(new URL(request.url));
    if (unencrypted !== null) return unencrypted;
    const body = JSON.stringify({ public_key: config.vapidPublicKey });
    return new Response(body, { headers: { "content-type": "application/json" } });
  });
}

/**
 * The answer of `/`: the page with the hint of the request.
 *
 * The page is the answer of `serveWebAppFile`, and its body stays the file
 * `index.html` as it is. The hint goes into the header `X-Tukyr-Page-Hint` of
 * the answer of an encrypted connection, with `Cache-Control: no-store` and
 * `Vary: Cookie`. An answer of another status than 200 carries no hint.
 */
async function pageAnswer(request: Request, dir: string, sessions: SigninSessions | undefined): Promise<Response> {
  const answer = await fileAnswer(request, dir);
  if (answer.status !== 200) return answer;

  const hint = pageHint(request, sessions ?? openSigninSessions());
  const headers = new Headers(answer.headers);
  headers.set(PAGE_HINT_HEADER, JSON.stringify(hint));
  headers.set("cache-control", "no-store");
  headers.set("vary", "cookie");
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}

/** The answer of a file: the answer of `serveWebAppFile`, or a problem if the file cannot be read. */
async function fileAnswer(request: Request, dir: string): Promise<Response> {
  const outcome = await serveWebAppFile(request, dir);
  if (outcome.ok) return outcome.value;
  return problem(500, "Internal Server Error", "The gateway could not read the file of the web app.");
}

/** The answer of a request whose connection is not encrypted, or `null` if the scheme is `https`. */
function unencryptedAnswer(url: URL): Response | null {
  if (url.protocol === "https:") return null;
  return problem(400, "Not encrypted", "The web app needs an encrypted connection.");
}

/** The answer of a path that has no file. */
function noFileAnswer(): Response {
  return problem(404, "Not found", "There is no file at this path.");
}

/** Tells whether `path` is below the directory `dir`. */
function isBelow(dir: string, path: string): boolean {
  const base = resolve(dir);
  return path.startsWith(base.endsWith(sep) ? base : base + sep);
}

/** Tells whether a failed read is the absence of the file. */
function isMissingFile(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return false;
  return cause.code === "ENOENT" || cause.code === "ENOTDIR";
}
