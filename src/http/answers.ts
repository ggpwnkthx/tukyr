/**
 * The answers of the gateway that do not belong to one route.
 *
 * `problem` is the error answer of the gateway: a problem document with the
 * content type `application/problem+json` (GTW-37).
 *
 * `readiness` is the state of the process that the health paths follow. The
 * router reads it, the issuer keys set `issuerReadable`, and the server sets
 * `ready` to `false` when it stops. It starts with `ready` false, because the
 * gateway answers `/readyz` with status 503 during the start (GTW-10).
 */

/** Tells whether the process is alive, accepts requests and can read its token issuer. */
export interface Readiness {
  alive: boolean;
  ready: boolean;
  issuerReadable: boolean;
}

/** The readiness of this process. */
export const readiness: Readiness = {
  alive: true,
  ready: false,
  issuerReadable: false,
};

/**
 * An error answer with the content type `application/problem+json`.
 *
 * The document holds the keys `type`, `title`, `status` and `detail`. The
 * `type` is `about:blank`, the type of a problem that only its title and its
 * status describe.
 */
export function problem(status: number, title: string, detail: string): Response {
  return new Response(JSON.stringify({ type: "about:blank", title, status, detail }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}
