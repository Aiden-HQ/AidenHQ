import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseManifest, toolsOf, type Manifest } from "@aidenhq/core-sdk";

// The side-by-side connection ports against what they replace: a protocol 2 manifest per connection module keeps every tool
// tag of the legacy module.yaml (a move is named here), signs only fields its fixture lists, and has no step left
// for a person. The registry round trip is test/flows/ported-connections.test.ts.

const product = join(import.meta.dir, "../../..");
const PORTED = ["channel-push", "channel-telegram", "clickhouse", "github", "glean", "google", "hubspot", "jira", "lightdash", "linear", "microsoft", "notion", "primer", "slack", "telegram", "whatsapp"];
// Legacy tags that moved to another connection of the same module.
const MOVED: Record<string, string> = { "slack_live.slack_post": "slack_bot.slack_post", "github.github_issue_link": "github_report_link.github_issue_link" };
// Legacy tags dropped on purpose: channel binding is gone (owner decision, 2026-12-10), and its context and memory tools with it.
const DROPPED = new Set(["slack_live.slack_channel_context", "slack_live.channel_memory"]);
// Legacy tags raised on purpose: a Slack post reaches people, so the AI reviewer reads every one.
const RAISED: Record<string, "destructive"> = { "slack_live.slack_post": "destructive" };

const Fixture = z.object({ connection: z.string(), unverified: z.string().optional(), tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).loose() })) });

const read = (file: string): unknown => Bun.YAML.parse(readFileSync(file, "utf8"));
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const manifestOf = (m: string): Manifest => {
  const p = parseManifest(read(join(product, "core/modules", m, "manifest.yaml")), "official");
  if (!p.ok) throw new Error(`${m}: ${p.errors.join("; ")}`);
  return p.manifest;
};

describe("ported connection modules", () => {
  test("each manifest loads with no step left for a person", () => {
    for (const m of PORTED) expect(manifestOf(m).name).toBe(m);
  });

  test("every legacy tool tag, review rule and signed field is kept or named as moved", () => {
    for (const m of PORTED) {
      const legacy = read(join(product, "modules", m, "module.yaml"));
      const ported = manifestOf(m);
      const conns = isMap(legacy) && isMap(legacy.connections) ? legacy.connections : {};
      for (const [c, def] of Object.entries(conns)) {
        if (!isMap(def) || !isMap(def.tools)) continue;
        for (const access of ["read", "write", "destructive"] as const) {
          for (const t of list(def.tools[access])) {
            if (DROPPED.has(`${c}.${t}`)) continue;
            const at = MOVED[`${c}.${t}`] ?? `${c}.${t}`;
            const [pc = "", pt = ""] = at.split(".");
            const row = ported.connections?.[pc] ? toolsOf(ported.connections[pc]).find((r) => r.tool === pt) : undefined;
            // The legacy `write` list held tools the kernel now treats as writes; a read stays a read.
            expect(row?.access ?? `missing: ${c}.${t}`).toBe(RAISED[`${c}.${t}`] ?? access);
            if (isMap(def.tools.signed) && typeof def.tools.signed[t] === "string") expect(row?.signs).toBe(def.tools.signed[t]);
            if (list(def.tools.named).includes(t)) expect(row?.named).toBe(true);
            if (list(def.tools.unreviewed).includes(t)) expect(row?.review).toBe("none");
            if (isMap(def.tools.owner) && t in def.tools.owner) expect(row?.review).toBe(String(def.tools.owner[t]));
          }
        }
      }
    }
  });

  test("a Slack search that names no workspace runs in every connected one", () => {
    const c = manifestOf("slack").connections?.slack;
    expect(c?.accounts).toBe("many");
    expect(c?.tools.sweep).toEqual(["slack_search_public", "slack_search_public_and_private", "slack_search_channels", "slack_search_users"]);
  });

  test("a signed tool names a field its fixture lists, and a fixture lists every tagged tool of its connection", () => {
    const dir = join(product, "core/test/fixtures/upstream");
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const fx = Fixture.parse(JSON.parse(readFileSync(join(dir, f), "utf8")));
      const owner = PORTED.map(manifestOf).find((m) => m.connections?.[fx.connection]);
      const c = owner?.connections?.[fx.connection];
      expect(c).toBeDefined();
      if (!c) continue;
      expect(fx.tools.map((t) => t.name).sort()).toEqual(toolsOf(c).map((t) => t.tool).sort());
      // A dotted signed field (`body.value`) names a property inside an object argument.
      const at = (schema: unknown, path: string[]): unknown => (path.length === 0 ? schema : at(typeof schema === "object" && schema !== null && "properties" in schema && typeof schema.properties === "object" && schema.properties !== null ? Reflect.get(schema.properties, path[0] ?? "") : undefined, path.slice(1)));
      // A `sweep` tool takes the kernel's `account` selector only while the vendor's own schema holds no `account`: with one the sweep
      // would silently run on a single account.
      for (const t of c.tools.sweep ?? []) expect(fx.tools.find((x) => x.name === t)?.inputSchema.properties ?? {}).not.toHaveProperty("account");
      for (const t of toolsOf(c)) if (t.signs) expect(at(fx.tools.find((x) => x.name === t.tool)?.inputSchema, t.signs.split("."))).toMatchObject({ type: "string" });
    }
  });
});
