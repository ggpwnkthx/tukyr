import { expect, test } from "bun:test";
import { createRouter } from "../src/http/router.ts";

test("GTW-37: an error answer is a problem document", async () => {
  const router = createRouter();

  const response = await router.handle(new Request("https://gateway.test/v1/unknown"));

  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  // The document holds the four keys of a problem document, and nothing else.
  const document: unknown = await response.json();
  expect(typeof document).toBe("object");
  expect(Object.keys(document as object).sort()).toEqual(["detail", "status", "title", "type"]);
  expect(document).toMatchObject({ status: 404, title: expect.any(String), detail: expect.any(String), type: expect.any(String) });
});
