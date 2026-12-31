import { expect, test } from "bun:test";
import { problem } from "../src/http/answers.ts";

test("GTW-37: an error answer is a problem document", async () => {
  const response = problem(404, "Not found", "No route.");

  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  expect(await response.json()).toEqual({
    type: "about:blank",
    title: "Not found",
    status: 404,
    detail: "No route.",
  });
});
