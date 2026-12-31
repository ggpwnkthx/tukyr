import { expect, test } from "bun:test";
import { systemClock, type Clock } from "../src/clock.ts";

test("GTW-16: the clock is replaceable", () => {
  const manual: Clock = {
    now(): number {
      return 1000;
    },
  };
  expect(manual.now()).toBe(1000);

  const wholeSeconds = Math.floor(Date.now() / 1000);
  expect(Math.abs(systemClock().now() - wholeSeconds)).toBeLessThanOrEqual(2);
});
