// The board's build id: the main entry chunk's hashed filename from the built index.html, exposed on the open /api/session
// so a tab left open across a deploy can tell the server's build from the one it booted with. Stable within one build.
import { mkdtempSync, writeFileSync } from "node:fs";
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

const built = (entry: string) => {
  const dir = mkdtempSync(join(tmpdir(), "board-build-"));
  writeFileSync(join(dir, "index.html"), `<!doctype html><script type="module" crossorigin src="/assets/${entry}"></script>`);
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
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
    })
      .on("error", reject)
      .end();
  });

describe("the board's build id", () => {
  it("is the entry chunk's hashed name, stable within one build and different after a deploy", () => {
    const dir = built("index-BxIncYgv.js");
    expect(buildIdOf(dir)).toBe("index-BxIncYgv.js");
    expect(buildIdOf(dir)).toBe(buildIdOf(dir));
    expect(buildIdOf(built("index-NewEntry1.js"))).not.toBe("index-BxIncYgv.js");
  });

  it("is exposed on the open /api/session, without a session", async () => {
    const dir = built("index-BxIncYgv.js");
    const accounts = { sessionOf: async () => null, signOut: async () => {} } as never;
    const app = createApp({ paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: dir, timezone: "UTC", allowedHosts: ["localhost:3120"], accounts });
    apps.push(app);
    const port = await listen(app);
    const session = await get(port, "/api/session");
    expect(session.status).toBe(200);
    expect(session.json.build).toBe("index-BxIncYgv.js");
    // Stable within the same build: the same id on the next read.
    expect((await get(port, "/api/session")).json.build).toBe("index-BxIncYgv.js");
  });
});
