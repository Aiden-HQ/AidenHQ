// The board's build id: a hash over the built web assets' names, exposed on the open /api/session so a tab left open across
// a deploy can tell the server's build from the one it booted with. Stable within one build.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { buildIdOf } from "../src/build.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";

const built = (names: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "board-build-"));
  mkdirSync(join(dir, "assets"));
  for (const name of names) writeFileSync(join(dir, "assets", name), "");
  writeFileSync(join(dir, "index.html"), "<!doctype html>");
  return dir;
};

const apps: ReturnType<typeof createApp>[] = [];
afterAll(() => apps.forEach((app) => app.close()));

const listen = (app: ReturnType<typeof createApp>) =>
  new Promise<number>((resolve) => app.listen(0, "127.0.0.1", () => resolve((app.address() as AddressInfo).port)));

const get = (port: number, path: string) =>
  new Promise<{ status: number; json: any }>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers: { host: "localhost:3120" } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : undefined }));
    })
      .on("error", reject)
      .end();
  });

describe("the board's build id", () => {
  it("is a hash of the asset names, stable within one build and different after a deploy", () => {
    const dir = built(["index-BxIncYgv.js", "index-ptXwg1fP.css", "Home-abc123.js"]);
    expect(buildIdOf(dir)).toBe(buildIdOf(dir));
    expect(buildIdOf(dir)).not.toBe(buildIdOf(built(["index-NewEntry1.js", "index-ptXwg1fP.css"])));
  });

  it("is exposed on the open /api/session, without a session", async () => {
    const dir = built(["index-BxIncYgv.js", "index-ptXwg1fP.css"]);
    const accounts = { sessionOf: async () => null, signOut: async () => {} } as never;
    const app = createApp({ paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: dir, timezone: "UTC", allowedHosts: ["localhost:3120"], accounts });
    apps.push(app);
    const port = await listen(app);
    const session = await get(port, "/api/session");
    expect(session.status).toBe(200);
    expect(session.json.build).toBe(buildIdOf(dir));
    // Stable within the same build: the same id on the next read.
    expect((await get(port, "/api/session")).json.build).toBe(session.json.build);
  });
});
