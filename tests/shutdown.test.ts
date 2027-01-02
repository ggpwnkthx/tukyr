import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProofCheck } from "../src/auth/dpop.ts";
import { createIssuerKeys, type IssuerKeys } from "../src/auth/issuer.ts";
import { createTokenCheck } from "../src/auth/tokens.ts";
import type { Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Readiness } from "../src/http/answers.ts";
import { createRouter, type Router } from "../src/http/router.ts";
import { createServer, stopGateway, trackOpenSessions } from "../src/main.ts";
import { registerDevice } from "../src/push/devices.ts";
import type { Outcome } from "../src/result.ts";
import { createSessionRegistry, type SessionRegistry } from "../src/session/registry.ts";
import { openDeviceStore, type DeviceStore } from "../src/store/devices.ts";
import { openRecordStore } from "../src/store/records.ts";
import { createTestEnv, TEST_DATA_KEY, type TestEnv } from "./fixtures/env.ts";
import { createTestIssuer, type TestIssuer } from "./fixtures/issuer.ts";

const NOW = 1_700_000_000;

/** The value of an outcome that succeeded. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error("The outcome of the test is not a success.");
  return outcome.value;
}

/** A gateway that listens on the loopback interface and registers devices. */
interface Gateway {
  server: { listen(port: number): Promise<void>; stop(): Promise<void> };
  /** The address of the gateway: `http://127.0.0.1` and the port. */
  address: string;
  router: Router;
  devices: DeviceStore;
  registry: SessionRegistry;
  readiness: Readiness;
}

let clock: Clock;
let issuer: TestIssuer;
let environment: TestEnv;
let config: Config;
let keys: IssuerKeys;
let directories: string[];
let servers: Gateway["server"][];

beforeEach(async () => {
  clock = { now: () => NOW };
  issuer = await createTestIssuer(clock);
  environment = createTestEnv({ OIDC_ISSUER: issuer.url });
  config = value(loadConfig(environment.env));
  const readiness: Readiness = { alive: true, ready: false, issuerReadable: false };
  keys = createIssuerKeys(issuer.url, fetch, clock, readiness);
  expect((await keys.refresh()).ok).toBe(true);

  directories = [];
  servers = [];
});

afterEach(async () => {
  for (const server of servers) await server.stop();
  await issuer.close();
  environment.cleanup();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/** A port of the loopback interface that no server listens on. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 204 }) });
  const port = probe.port;
  await probe.stop(true);
  if (typeof port !== "number") throw new Error("The test found no free port.");
  return port;
}

/** Starts a gateway over a new data directory, with the real checks of the token and of the proof. */
async function startGateway(): Promise<Gateway> {
  const directory = mkdtempSync(join(tmpdir(), "tukyr-shutdown-"));
  directories.push(directory);
  const dataKey = await crypto.subtle.importKey(
    "raw",
    Buffer.from(TEST_DATA_KEY, "base64url"),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  const records = value(await openRecordStore(directory, dataKey));
  const devices: DeviceStore = value(await openDeviceStore(records, dataKey));
  const registry = trackOpenSessions(createSessionRegistry());
  const router = createRouter();
  const check = createTokenCheck(config, keys, clock);
  const possession = createProofCheck(check, clock);
  registerDevice(router, devices, check, possession, config, records);

  const readiness: Readiness = { alive: true, ready: true, issuerReadable: true };
  const server = createServer(config, router, readiness);
  servers.push(server);
  const port = await freePort();
  await server.listen(port);
  return { server, address: `http://127.0.0.1:${port}`, router, devices, registry, readiness };
}

/** Tells whether the gateway answers a request to the path `/healthz`. */
async function answers(gateway: Gateway): Promise<boolean> {
  try {
    const answer = await fetch(`${gateway.address}/healthz`);
    return answer.status === 200;
  } catch {
    return false;
  }
}

test("GTW-14: the in-flight requests finish before the stop", async () => {
  const gateway = await startGateway();
  expect(await answers(gateway)).toBe(true);

  // One request is in flight: its handler waits for the gate.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = (): void => undefined;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  gateway.router.add("GET", "/slow", async () => {
    started();
    await gate;
    return new Response("finished", { status: 200 });
  });

  const inFlight = fetch(`${gateway.address}/slow`);
  // The test does not wait for a handler that never starts.
  await Promise.race([begun, inFlight.catch(() => undefined)]);

  let settled = false;
  const stopping = stopGateway(gateway.server, gateway.registry).then((outcome) => {
    settled = true;
    return outcome;
  });

  try {
    // The gateway accepts no new request, and it does not stop while the request is in flight.
    expect(gateway.readiness.ready).toBe(false);
    await Bun.sleep(20);
    expect(settled).toBe(false);
    expect(await answers(gateway)).toBe(false);
  } finally {
    release();
  }

  // The request in flight is answered with status 200, and the gateway stops after the answer.
  const answer = await inFlight;
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("finished");
  expect(await stopping).toEqual({ kind: "success", ok: true, value: 0 });
  expect(settled).toBe(true);
  expect(await answers(gateway)).toBe(false);
});
