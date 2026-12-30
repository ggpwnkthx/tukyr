import { expect, test } from "bun:test";
import { readiness } from "../src/http/answers.ts";
import { createRouter } from "../src/http/router.ts";

const ORIGIN = "http://gateway.test";

test("GTW-33: an unknown path gives 404", async () => {
  const router = createRouter();

  const unknown = await router.handle(new Request(`${ORIGIN}/v1/unknown`));
  expect(unknown.status).toBe(404);
  expect(unknown.headers.get("content-type")).toBe("application/problem+json");

  // The router itself registers no path besides the health paths.
  const device = await router.handle(new Request(`${ORIGIN}/v1/devices`));
  expect(device.status).toBe(404);
});

test("GTW-34: a method that the path does not have gives 405", async () => {
  const router = createRouter();
  router.add("POST", "/v1/devices", async () => new Response(null, { status: 201 }));
  router.add("POST", "/v1/devices/{device_id}", async (_request, params) => Response.json(params));

  const get = await router.handle(new Request(`${ORIGIN}/v1/devices`));
  expect(get.status).toBe(405);
  expect(get.headers.get("allow")).toBe("POST");

  const post = await router.handle(new Request(`${ORIGIN}/v1/devices`, { method: "POST" }));
  expect(post.status).toBe(201);

  // A segment in braces gives its value in the parameters of the handler.
  const one = await router.handle(new Request(`${ORIGIN}/v1/devices/d1`, { method: "POST" }));
  expect(one.status).toBe(200);
  expect(await one.json()).toEqual({ device_id: "d1" });
});

test("GTW-35: a body over the limit gives 413", async () => {
  const router = createRouter();
  let handled = 0;
  router.add("POST", "/v1/messages", async (request) => {
    handled += 1;
    return new Response(await request.text(), { status: 200 });
  });

  const overLimit = await router.handle(
    new Request(`${ORIGIN}/v1/messages`, { method: "POST", body: "x".repeat(131073) }),
  );
  expect(overLimit.status).toBe(413);
  expect(handled).toBe(0);

  // A declared length over the limit is refused without a read of the body.
  const declared = new Request(`${ORIGIN}/v1/messages`, {
    method: "POST",
    headers: { "content-length": "131073" },
    body: "x".repeat(131073),
  });
  const refused = await router.handle(declared);
  expect(refused.status).toBe(413);
  expect(declared.bodyUsed).toBe(false);
  expect(handled).toBe(0);

  const atLimit = await router.handle(
    new Request(`${ORIGIN}/v1/messages`, { method: "POST", body: "x".repeat(131072) }),
  );
  expect(atLimit.status).toBe(200);
  expect(await atLimit.text()).toHaveLength(131072);
  expect(handled).toBe(1);
});

test("GTW-36: an answer with status 429 has Retry-After", async () => {
  const router = createRouter();
  router.add("POST", "/v1/messages", async () => new Response(null, { status: 429 }));
  router.add("GET", "/v1/messages", async () => new Response(null, { status: 200 }));

  const limited = await router.handle(new Request(`${ORIGIN}/v1/messages`, { method: "POST" }));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("1");

  const accepted = await router.handle(new Request(`${ORIGIN}/v1/messages`));
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get("retry-after")).toBeNull();
});

test("GTW-8 GTW-9 GTW-10: the health paths follow the readiness", async () => {
  const router = createRouter();

  readiness.alive = true;
  readiness.ready = false;
  readiness.issuerReadable = false;
  const alive = await router.handle(new Request(`${ORIGIN}/healthz`));
  expect(alive.status).toBe(200);
  expect(await alive.text()).toBe("");
  const starting = await router.handle(new Request(`${ORIGIN}/readyz`));
  expect(starting.status).toBe(503);
  expect(await starting.text()).toBe("");

  // The issuer is readable, and the gateway accepts sessions and requests.
  readiness.ready = true;
  readiness.issuerReadable = false;
  const unreadable = await router.handle(new Request(`${ORIGIN}/readyz`));
  expect(unreadable.status).toBe(503);

  readiness.issuerReadable = true;
  const ready = await router.handle(new Request(`${ORIGIN}/readyz`));
  expect(ready.status).toBe(200);
  expect(await ready.text()).toBe("");

  // The shutdown: the gateway accepts no session and no request.
  readiness.ready = false;
  const stopping = await router.handle(new Request(`${ORIGIN}/readyz`));
  expect(stopping.status).toBe(503);
});
