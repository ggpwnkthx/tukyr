/**
 * The entry module of the gateway process.
 *
 * `createServer` serves the routes of a router over HTTP. The caller passes
 * the port of the configuration to `listen`. `stop` makes the gateway refuse
 * new requests and stops after the requests that are in flight.
 *
 * `stopGateway` is the stop of the gateway on a stop signal: the server
 * finishes the requests that are in flight and then every open session is
 * closed with code 1012. `trackOpenSessions` wraps a session registry, so
 * that the stop can read every open session of the registry.
 */

import type { Config } from "./config.ts";
import { problem, type Readiness } from "./http/answers.ts";
import type { Router } from "./http/router.ts";
import { failure, success, unknown, type Outcome } from "./result.ts";
import type { Session } from "./session/handshake.ts";
import type { SessionRegistry } from "./session/registry.ts";

/** The code of a close of a session whose service restarts (GTW-15). */
const CLOSE_SERVICE_RESTART = 1012;

/**
 * The open sessions of every registry that `trackOpenSessions` gave.
 *
 * `SessionRegistry` can name the open sessions of one account and of one
 * device, and it cannot name every open session. The stop needs every open
 * session, so a registry that is passed to `stopGateway` is a registry that
 * `trackOpenSessions` wrapped. An entry goes when its registry is gone.
 */
const openSessions = new WeakMap<SessionRegistry, Set<Session>>();

/**
 * Wraps a session registry, so that `stopGateway` can close every open session
 * of the registry.
 *
 * The wrapper is the registry that the routes of the sessions and the stop
 * receive: it does what the registry does and it remembers the sessions that
 * the registry keeps. A session leaves the wrapper when it is removed from
 * the registry, and `stopGateway` forgets the sessions that are closed
 * without the registry.
 */
export function trackOpenSessions(registry: SessionRegistry): SessionRegistry {
  const sessions = new Set<Session>();

  const tracked: SessionRegistry = {
    add(session: Session): void {
      registry.add(session);
      // The registry keeps a session in the state `open` only, and it keeps it once.
      if (session.state === "open") sessions.add(session);
    },

    ofDevice(account: string, deviceId: string): Session[] {
      return registry.ofDevice(account, deviceId);
    },

    ofAccount(account: string): Session[] {
      return registry.ofAccount(account);
    },

    remove(session: Session): void {
      registry.remove(session);
      sessions.delete(session);
    },
  };
  openSessions.set(tracked, sessions);
  return tracked;
}

/**
 * Stops the gateway in order and gives the number of the sessions that it
 * closed.
 *
 * The server accepts no new request and finishes the requests that are in
 * flight (GTW-14). Then every open session of the registry is closed with
 * code 1012 and removed from the registry (GTW-15). A session that is no
 * longer open is removed from the registry and is not counted.
 *
 * The registry must be a registry that `trackOpenSessions` wrapped. A
 * registry whose open sessions cannot be read gives the failure `unreadable`,
 * and then nothing is stopped.
 *
 * The function starts no timer. A heartbeat of a session that the stop closed
 * clears its timer at its next tick, because its session is no longer open.
 */
export async function stopGateway(
  server: { stop(): Promise<void> },
  registry: SessionRegistry,
): Promise<Outcome<number>> {
  const sessions = openSessions.get(registry);
  if (sessions === undefined) {
    return failure("unreadable", "The open sessions of the registry cannot be read.");
  }

  try {
    // The server accepts no new connection, and the promise resolves after
    // the requests that are in flight.
    await server.stop();
  } catch {
    return unknown("The server of the gateway cannot be stopped.");
  }

  let closed = 0;
  try {
    for (const session of sessions) {
      sessions.delete(session);
      if (session.state !== "open") {
        registry.remove(session);
        continue;
      }
      session.close(CLOSE_SERVICE_RESTART);
      registry.remove(session);
      closed += 1;
    }
  } catch {
    return unknown("The gateway cannot tell whether it closed every open session.");
  }
  return success(closed);
}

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
