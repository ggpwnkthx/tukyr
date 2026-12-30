/**
 * The entry module of the gateway process.
 *
 * `createServer` serves the routes of a router over HTTP. The caller passes
 * the port of the configuration to `listen`. `stop` makes the gateway refuse
 * new requests and stops after the requests that are in flight.
 */

import type { Config } from "./config.ts";
import { problem, type Readiness } from "./http/answers.ts";
import type { Router } from "./http/router.ts";

/**
 * Creates the HTTP server of the gateway.
 *
 * The server answers a request with the answer of the router. A request that
 * the router does not answer gives status 500 as a problem document. The
 * server writes nothing to the console.
 *
 * `readiness` is the readiness of the process: `stop` sets its `ready` to
 * `false`, so that `/readyz` answers with status 503 during the shutdown
 * (GTW-10). The health paths of the router follow the `readiness` of
 * `src/http/answers.ts`, and a caller passes that object.
 */
export function createServer(
  config: Config,
  router: Router,
  readiness: Readiness,
): { listen(port: number): Promise<void>; stop(): Promise<void> } {
  let server: Bun.Server<unknown> | undefined;

  return {
    async listen(port: number): Promise<void> {
      if (server !== undefined) throw new Error("The server listens already.");
      server = Bun.serve({
        port,
        fetch(request: Request): Promise<Response> {
          return router.handle(request);
        },
        error(): Response {
          return problem(500, "Internal Server Error", "The gateway could not answer the request.");
        },
      });
    },

    async stop(): Promise<void> {
      readiness.ready = false;
      const current = server;
      if (current === undefined) return;
      server = undefined;
      // The server accepts no new connection, and the promise resolves after
      // the requests that are in flight.
      await current.stop();
    },
  };
}
