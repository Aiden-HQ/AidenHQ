// A sign-in's per-install address saved but no token means two different things: an abandoned first Connect (never connected) and a
// sign-in that worked and lost its token (a lapse). Only the board's record of a sign-in landing tells them apart, so a saved address
// alone never turns into a Reconnect banner (a re-added connection, or a first Connect the vendor's screen was closed on).
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { stringify } from "yaml";
import { createApp } from "../src/app.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { connectRows } from "../web/src/connections.js";
import { fakeRecords } from "./fake-records.js";

const dir = mkdtempSync(join(tmpdir(), "signin-lapsed-"));
writeFileSync(join(dir, "paperclip.yaml"), stringify({ mcp_servers: { acme: { url: "http://acme-mcp:8085/mcp", tools: { read: ["search"], write: [] } } } }));
writeFileSync(join(dir, "modules.json"), JSON.stringify([{ name: "acme", enabled: true, connections: ["acme"] }]));
const store = new Store(":memory:");
const app = createApp({
  paperclip: {} as Paperclip,
  records: fakeRecords(),
  store,
  log: pino({ level: "silent" }),
  allowedHosts: ["localhost:3120"],
  staticDir: "/nonexistent",
  timezone: "UTC",
  session: (req) => (req.headers.cookie === "signed-in" ? { accountId: "owner", role: "admin" as const } : null),
  // Its address is saved (configured) and it holds no token, with values to ask for on a Connect: the board's own "signed out" shape.
  signIns: [{ id: "acme", label: "Acme", connect: "/acme/connect", callback: "/acme/callback", redirect: "register", missing: "m", stopped: "s", fields: [{ secret: "ACME_URL", label: "Address", pattern: "^https://" }], auth: { status: async () => ({ state: "missing", configured: true, since: "2026-12-01T00:00:00Z" }), offers: async () => false } as never }],
});
let port = 0;
beforeAll(async () => {
  process.env.BOARD_PAPERCLIP_CONFIG = join(dir, "paperclip.yaml");
  process.env.BOARD_MODULES_FILE = join(dir, "modules.json");
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  port = (app.address() as AddressInfo).port;
});
afterAll(() => app.close());
const view = () =>
  new Promise<any>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path: "/api/settings/connections?fresh=1", headers: { host: "localhost:3120", cookie: "signed-in" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(JSON.parse(text)));
    });
    r.on("error", reject).end();
  });
const can = { signIn: true };

describe("a saved address with no token", () => {
  it("is never connected when no sign-in is known to have landed: it says Connect on the tile, and banners nothing", async () => {
    const d = await view();
    expect(d.connections[0].signIn).toMatchObject({ state: "missing" });
    expect(connectRows(d, can)).toEqual([]);
  });

  it("is a lapse once the board records a sign-in landing: it says Reconnect and banners", async () => {
    store.setMeta("signin_landed:acme", "2026-12-01T00:00:00.000Z");
    const d = await view();
    expect(d.connections[0].signIn).toMatchObject({ state: "expired" });
    expect(connectRows(d, can).map((x) => x.row.name)).toEqual(["acme"]);
  });
});
