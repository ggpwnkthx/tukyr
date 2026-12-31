/**
 * The final demonstration of the web app (MSG-40, PSH-41, WEB-20).
 *
 * `runWebAppDemo` of `scripts/demo-m3-s2.ts` runs the whole path of the
 * sprint in one process: the page subscribes and registers the notifier `n1`,
 * the service `p1` publishes a message on the topic `alerts`, and the push
 * fallback sends the message alert for the member `d1` and the offline alert
 * for the notifier `n1` through the adapter of Web Push. The test records the
 * lines that the script prints and checks the four lines of the sprint plan.
 */

import { expect, spyOn, test } from "bun:test";
import { runWebAppDemo } from "../scripts/demo-m3-s2.ts";

test("MSG-40 PSH-41 WEB-20: the final demonstration registers publishes and pushes", async () => {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    lines.push(values.map((value) => String(value)).join(" "));
  });
  try {
    await runWebAppDemo();
  } finally {
    log.mockRestore();
  }

  expect(lines).toEqual([
    "notifier n1 registered",
    "message published for topic alerts",
    "message alert sent for topic alerts",
    "offline alert sent for notifier n1",
  ]);
});
