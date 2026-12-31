import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRouter, type Router } from "../src/http/router.ts";
import type { Outcome } from "../src/result.ts";
import { serveWebAppFile, webAppRoutes } from "../src/webapp/files.ts";
import { createWebAppFixture } from "./fixtures/webapp-files.ts";

const ORIGIN = "https://gateway.test";
const UNENCRYPTED_ORIGIN = "http://gateway.test";

/** Table 1 of the web app specification: the path and the content type of each file. */
const TABLE_1: readonly { path: string; contentType: string }[] = [
  { path: "/", contentType: "text/html" },
  { path: "/manifest.json", contentType: "application/manifest+json" },
  { path: "/sw.js", contentType: "text/javascript" },
  { path: "/app.js", contentType: "text/javascript" },
  { path: "/icons/icon-192.png", contentType: "image/png" },
  { path: "/icons/icon-512.png", contentType: "image/png" },
  { path: "/vapid-public-key.json", contentType: "application/json" },
];

/** The problem document of a path that has no file. */
const NO_FILE = { type: "about:blank", title: "Not found", status: 404, detail: "There is no file at this path." };

/** The problem document of a connection that is not encrypted. */
const NOT_ENCRYPTED = {
  type: "about:blank",
  title: "Not encrypted",
  status: 400,
  detail: "The web app needs an encrypted connection.",
};

/** The files of the web app of the fixture and a router that serves them. */
interface WebApp {
  dir: string;
  router: Router;
  vapidPublicKey: string;
}

/** Runs a test against a directory of the files of the web app and removes the directory afterwards. */
async function withWebApp(run: (app: WebApp) => Promise<void>): Promise<void> {
  const fixture = createWebAppFixture();
  try {
    const router = createRouter();
    webAppRoutes(router, fixture.dir, fixture.config);
    await run({ dir: fixture.dir, router, vapidPublicKey: fixture.config.vapidPublicKey });
  } finally {
    fixture.cleanup();
  }
}

/** The JSON object of an answer, or an error if the answer is not a JSON object. */
async function jsonObject(answer: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await answer.text());
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The answer is not a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/** The answer of a request for a file, or an error if the file cannot be read. */
function answerOf(outcome: Outcome<Response>): Response {
  if (!outcome.ok) throw new Error("The file could not be read.");
  return outcome.value;
}

/** The width and the height in the header of a PNG image. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

test("WEB-1: each path has its content type", async () => {
  await withWebApp(async ({ dir, router }) => {
    for (const row of TABLE_1) {
      const answer = await router.handle(new Request(`${ORIGIN}${row.path}`));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toBe(row.contentType);
    }

    const worker = await router.handle(new Request(`${ORIGIN}/sw.js`));
    expect(worker.headers.get("content-type")).toBe("text/javascript");

    // The answer of `/` is the page of the directory, also with a query.
    const page = await router.handle(new Request(`${ORIGIN}/?signin=failed`));
    expect(await page.text()).toBe(await readFile(join(dir, "index.html"), "utf8"));

    // A path that names no file of table 1 and a path outside the directory get no file.
    const paths = ["/index.html", "/unknown.txt", "/../secret", "/icons/../../secret", "/%2e%2e/%2e%2e/secret"];
    for (const path of paths) {
      const answer = answerOf(await serveWebAppFile(new Request(`${ORIGIN}${path}`), dir));
      expect(answer.status).toBe(404);
      expect(answer.headers.get("content-type")).toBe("application/problem+json");
      expect(await jsonObject(answer)).toEqual(NO_FILE);
    }

    // The router answers the paths of table 1 only.
    const unknown = await router.handle(new Request(`${ORIGIN}/unknown.txt`));
    expect(unknown.status).toBe(404);
  });
});

test("WEB-2: the VAPID key is a JSON object", async () => {
  await withWebApp(async ({ router, vapidPublicKey }) => {
    const answer = await router.handle(new Request(`${ORIGIN}/vapid-public-key.json`));
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("application/json");

    const body = await jsonObject(answer);
    expect(Object.keys(body)).toEqual(["public_key"]);
    expect(body.public_key).toBe(vapidPublicKey);
  });
});

test("WEB-3: a connection that is not encrypted gets no file", async () => {
  await withWebApp(async ({ dir, router }) => {
    for (const row of TABLE_1) {
      const answer = await router.handle(new Request(`${UNENCRYPTED_ORIGIN}${row.path}`));
      expect(answer.status).toBe(400);
      expect(answer.headers.get("content-type")).toBe("application/problem+json");
      expect(await jsonObject(answer)).toEqual(NOT_ENCRYPTED);
    }

    // No file is read: a directory that does not exist gives the same answer.
    const answer = answerOf(await serveWebAppFile(new Request(`${UNENCRYPTED_ORIGIN}/`), join(dir, "absent")));
    expect(answer.status).toBe(400);
    expect(await jsonObject(answer)).toEqual(NOT_ENCRYPTED);
  });
});

test("WEB-4: the manifest has the five members", async () => {
  await withWebApp(async ({ router }) => {
    const answer = await router.handle(new Request(`${ORIGIN}/manifest.json`));
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("application/manifest+json");

    const manifest = await jsonObject(answer);
    expect(manifest.name).toBe("Tukyr");
    expect(manifest.short_name).toBe("Tukyr");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
  });
});

test("WEB-5: the manifest names two PNG icons", async () => {
  await withWebApp(async ({ router }) => {
    const manifest = await jsonObject(await router.handle(new Request(`${ORIGIN}/manifest.json`)));
    const icons = manifest.icons;
    if (!Array.isArray(icons)) throw new Error("The manifest names no list of icons.");
    const entries = icons as unknown[];

    expect(entries.map((icon) => (icon as Record<string, unknown>).src)).toEqual([
      "/icons/icon-192.png",
      "/icons/icon-512.png",
    ]);
    expect(entries.map((icon) => (icon as Record<string, unknown>).purpose)).toEqual(["any", "any"]);

    const sizes = [
      { path: "/icons/icon-192.png", size: 192 },
      { path: "/icons/icon-512.png", size: 512 },
    ];
    for (const { path, size } of sizes) {
      const answer = await router.handle(new Request(`${ORIGIN}${path}`));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toBe("image/png");

      const bytes = new Uint8Array(await answer.arrayBuffer());
      expect([...bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(pngSize(bytes)).toEqual({ width: size, height: size });
    }
  });
});
