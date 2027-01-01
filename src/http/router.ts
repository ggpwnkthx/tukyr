/**
 * The router of the gateway.
 *
 * A route is a method and a path. A segment of the path in braces, for example
 * `/v1/devices/{device_id}`, matches one segment of the request and gives its
 * value in `params`. The router matches the routes in the order of their
 * registration, and a later `add` of the same method and path replaces the
 * handler of the earlier one.
 *
 * The router answers every request whose handler does not answer it:
 * 404 for a path that no route has, 405 for a method that the path does not
 * have, and 413 for a body that is larger than its limit (GTW-33, GTW-34,
 * GTW-35). That limit is 128 KiB, or the `bodyLimitBytes` of `createRouter`.
 * A route that passes a fourth argument to `add` takes that number of bytes
 * as its own limit of the body, which lets the handler of the route read a
 * larger body than the router and refuse it with a message of its own.
 * It adds the header `Retry-After` to every answer with status 429 (GTW-36),
 * and the headers of `tokenAnswerHeaders` to every answer to a request that
 * carries an `Authorization` header (GTW-38).
 * It reads no file and starts no timer.
 *
 * The router registers the health paths `/healthz` and `/readyz`, which follow
 * the `readiness` of `answers.ts`, and no other path.
 */

import { DEFAULT_HTTP_BODY_LIMIT_BYTES } from "../config.ts";
import { problem, readiness } from "./answers.ts";

/** A function that answers a request of a route. */
export type Handler = (request: Request, params: Record<string, string>) => Promise<Response>;

/** The routes of the gateway. */
export interface Router {
  /**
   * Adds a route. `bodyLimitBytes` is the largest body that the route accepts;
   * it is the limit of the router when it is absent.
   */
  add(method: string, path: string, handler: Handler, bodyLimitBytes?: number): void;
  handle(request: Request): Promise<Response>;
}

/** The value of the header `Retry-After` of an answer with status 429. */
const RETRY_AFTER_SECONDS = "1";

const WHOLE_NUMBER = /^\d+$/;

interface Route {
  method: string;
  /** The segments of the path, with the braces of a parameter. */
  segments: string[];
  handler: Handler;
  /** The largest body that the route accepts, in bytes. */
  limit: number;
}

/**
 * Creates a router with the health paths and no other route.
 *
 * The largest body that the router accepts is `bodyLimitBytes`: the setting
 * `HTTP_BODY_LIMIT_BYTES` of the configuration, which defaults to 128 KiB.
 */
export function createRouter(bodyLimitBytes: number = DEFAULT_HTTP_BODY_LIMIT_BYTES): Router {
  const routes: Route[] = [];

  const router: Router = {
    add(method: string, path: string, handler: Handler, routeLimit: number = bodyLimitBytes): void {
      const route: Route = { method: method.toUpperCase(), segments: parsePath(path), handler, limit: routeLimit };
      const earlier = routes.findIndex(
        (candidate) => candidate.method === route.method && sameSegments(candidate.segments, route.segments),
      );
      if (earlier === -1) {
        routes.push(route);
      } else {
        routes[earlier] = route;
      }
    },

    async handle(request: Request): Promise<Response> {
      return withHeaders(await answer(request), tokenAnswerHeaders(request));
    },
  };

  /** The answer of the routes, before the headers of an answer to a token request. */
  async function answer(request: Request): Promise<Response> {
    const segments = new URL(request.url).pathname.split("/");
    const method = request.method.toUpperCase();
    const allowed: string[] = [];
    let matched: Route | undefined;
    let params: Record<string, string> | null = null;
    for (const route of routes) {
      const found = match(route.segments, segments);
      if (found === null) continue;
      if (route.method === method) {
        matched = route;
        params = found;
        break;
      }
      if (!allowed.includes(route.method)) allowed.push(route.method);
    }

    // The route that matches the request takes its own limit of the body, so that a route that reads a larger body than the router reads it with a limit of its own. A request that matches no route takes the limit of the router.
    const body = await checkBody(request, matched?.limit ?? bodyLimitBytes);
    if ("refused" in body) {
      return body.refused === 413
        ? problem(413, "Content Too Large", `The body is larger than ${matched?.limit ?? bodyLimitBytes} bytes.`)
        : problem(400, "Bad Request", "The body of the request cannot be read.");
    }

    let response: Response;
    if (matched !== undefined && params !== null) {
      response = await matched.handler(body.accepted, params);
    } else if (allowed.length > 0) {
      const notAllowed = problem(405, "Method Not Allowed", "The path does not support this method.");
      notAllowed.headers.set("Allow", allowed.join(", "));
      return notAllowed;
    } else {
      response = problem(404, "Not Found", "The gateway has no route for this path.");
    }

    if (response.status === 429) return withRetryAfter(response);
    return response;
  }

  router.add("GET", "/healthz", async () => healthAnswer(readiness.alive));
  router.add("GET", "/readyz", async () => healthAnswer(readiness.ready && readiness.issuerReadable));

  return router;
}

/** A health answer has an empty body: 200 when the path is healthy, 503 otherwise. */
function healthAnswer(healthy: boolean): Response {
  return new Response(null, { status: healthy ? 200 : 503 });
}

/** The request that the handler answers, or the status of the refusal. */
type BodyCheck = { accepted: Request } | { refused: 413 | 400 };

/**
 * Checks the size of the body of a request against `limit` bytes.
 *
 * A request whose `Content-Length` is over the limit is refused without a read
 * of its body. A request without a valid `Content-Length` is read up to one
 * byte over the limit: if it is larger, the router cancels the body and
 * refuses the request, and otherwise the handler gets a request with the
 * bytes that the router read.
 */
async function checkBody(request: Request, limit: number): Promise<BodyCheck> {
  const declared = request.headers.get("content-length");
  if (declared !== null && WHOLE_NUMBER.test(declared)) {
    return Number(declared) > limit ? { refused: 413 } : { accepted: request };
  }

  const body = request.body;
  if (body === null) return { accepted: request };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return { refused: 413 };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return { refused: 400 };
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { accepted: new Request(request, { body: bytes }) };
}

function withRetryAfter(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Retry-After", RETRY_AFTER_SECONDS);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The headers of an answer to a request that carries a connection token.
 *
 * A request that carries an `Authorization` header gets the header
 * `cache-control` with the value `no-store`, so that no cache stores an answer
 * that depends on a token (GTW-38). A request without the header gets no
 * header. The router adds these headers to every answer of such a request.
 */
export function tokenAnswerHeaders(request: Request): Record<string, string> {
  return request.headers.get("authorization") === null ? {} : { "cache-control": "no-store" };
}

/** A copy of an answer with the given headers, which replace a header of the same name. */
function withHeaders(response: Response, added: Record<string, string>): Response {
  if (Object.keys(added).length === 0) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(added)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Splits a path of a route into its segments.
 *
 * A segment is a literal or a parameter in braces with a name. The path starts
 * with a slash, and the names of the parameters of one path are distinct.
 */
function parsePath(path: string): string[] {
  if (!path.startsWith("/")) throw new Error("The path of a route starts with a slash.");
  const segments = path.split("/");
  const names = new Set<string>();
  for (const segment of segments) {
    if (!segment.includes("{") && !segment.includes("}")) continue;
    const name = segment.startsWith("{") && segment.endsWith("}") ? segment.slice(1, -1) : "";
    if (name === "" || names.has(name)) {
      throw new Error("A parameter of a route is a whole segment in braces, and its name is new.");
    }
    names.add(name);
  }
  return segments;
}

function sameSegments(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

/**
 * Matches the segments of a request with the segments of a route.
 *
 * Gives the parameters of the match, or `null` if the segments differ. A
 * parameter matches one segment that is not empty.
 */
function match(pattern: string[], segments: string[]): Record<string, string> | null {
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < pattern.length; index += 1) {
    const expected = pattern[index];
    const actual = segments[index];
    if (expected === undefined || actual === undefined) return null;
    if (expected.startsWith("{") && expected.endsWith("}")) {
      if (actual === "") return null;
      params[expected.slice(1, -1)] = decodeSegment(actual);
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
