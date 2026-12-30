/**
 * A directory of the files of the web app for the tests.
 *
 * `createWebAppFixture` makes a temporary directory that holds every file of
 * table 1 of the web app specification, and it gives the configuration of the
 * gateway with the VAPID public key of the tests.
 *
 * The page, the manifest and the two icons are the files of
 * `src/webapp/public`. The script `/app.js` and the service worker `/sw.js`
 * belong to the cards M3-S2-T05 and M3-S2-T07: until they exist, the fixture
 * writes a placeholder for each of them, because the card M3-S2-T01 checks
 * the content type of their paths and not their content.
 */

import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../../src/config.ts";
import { createTestEnv } from "./env.ts";

export interface WebAppFixture {
  /** The directory that holds the files of the web app. */
  dir: string;
  /** The configuration of the gateway with the settings of the test environment. */
  config: Config;
  /** Removes the temporary directories. */
  cleanup(): void;
}

/** The directory of the web app in the source tree. */
const PUBLIC_DIR = join(import.meta.dir, "..", "..", "src", "webapp", "public");

/** The files of the web app that the fixture copies from the source tree. */
const COPIED_FILES = ["index.html", "manifest.json"];

/** The files of the web app that a later card creates, with the placeholder of the fixture. */
const PLACEHOLDERS: Record<string, string> = {
  "app.js": "// The script of the page belongs to the card M3-S2-T05.\n",
  "sw.js": "// The service worker belongs to the card M3-S2-T07.\n",
};

export function createWebAppFixture(): WebAppFixture {
  const dir = mkdtempSync(join(tmpdir(), "tukyr-webapp-"));
  const environment = createTestEnv();
  const outcome = loadConfig(environment.env);
  if (outcome.kind !== "success") throw new Error("The environment of the test is not valid.");

  for (const file of COPIED_FILES) {
    cpSync(join(PUBLIC_DIR, file), join(dir, file));
  }
  cpSync(join(PUBLIC_DIR, "icons"), join(dir, "icons"), { recursive: true });
  for (const [file, content] of Object.entries(PLACEHOLDERS)) {
    writeFileSync(join(dir, file), content);
  }

  return {
    dir,
    config: outcome.value,
    cleanup(): void {
      rmSync(dir, { recursive: true, force: true });
      environment.cleanup();
    },
  };
}
