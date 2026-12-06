import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The side-by-side connection ports at the registry seam: each core/modules/<m>/manifest.yaml loads on the new core
// beside the untouched legacy module.yaml, and publishes the connections and tool rows its manifest declares.

const PORTED = ["channel-push", "glean", "google", "lightdash", "linear", "notion", "slack"];
const modules = new URL("../../modules/", import.meta.url).pathname;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const tags = (m: string) => {
  const y: unknown = Bun.YAML.parse(readFileSync(join(modules, m, "manifest.yaml"), "utf8"));
  const conns = typeof y === "object" && y !== null && "connections" in y && typeof y.connections === "object" && y.connections ? Object.entries(y.connections) : [];
  return conns.flatMap(([c, def]) => {
    const t = typeof def === "object" && def !== null && "tools" in def && typeof def.tools === "object" && def.tools ? def.tools : {};
    return (["read", "write", "destructive"] as const).flatMap((a) => {
      const list: unknown = Reflect.get(t, a);
      return Array.isArray(list) ? list.map((tool) => `${c}.${String(tool)}:${a}`) : [];
    });
  });
};

test("every ported connection module loads and publishes its tools and connections", async () => {
  h = await hostWorld({ dirs: { official: modules } });
  const rows = await h.q("select name, state, why from core.modules where name = any($1) order by name", [PORTED]);
  expect(rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why)}`)).toEqual([]);
  expect(rows.map((r) => String(r.name))).toEqual(PORTED);
  const published = await h.q("select t.connection || '.' || t.tool || ':' || t.access as t, t.signs from core.tools t join core.connections c on c.workspace_id = t.workspace_id and c.name = t.connection where c.module = any($1)", [PORTED]);
  const want = PORTED.flatMap(tags).sort();
  expect(published.map((r) => String(r.t)).sort()).toEqual(want);
  // The agent signature goes on the declared field of every message a connection sends.
  const signed = Object.fromEntries(published.filter((r) => r.signs).map((r) => [String(r.t).split(":")[0], String(r.signs)]));
  expect(signed).toEqual({ "google_workspace.gmail_send": "body", "google_workspace.calendar_create_event": "description", "google_workspace.calendar_update_event": "description", "linear.save_comment": "body", "slack.slack_send_message": "message", "slack.slack_schedule_message": "message", "slack_bot.slack_post": "text" });
  const status = Object.fromEntries((await h.q("select name, status from core.connections where module = any($1)", [PORTED])).map((r) => [String(r.name), String(r.status)]));
  // A vendor sign-in waits for its owner; a code connection is its own worker.
  expect(status).toMatchObject({ glean: "needs_connect", lightdash: "needs_connect", linear: "needs_connect", notion: "needs_connect", slack: "needs_connect", google_workspace: "needs_connect" });
  expect(status).toMatchObject({ slack_live: "connected", push: "connected" });
}, 60_000);
