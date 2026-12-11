import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseManifest, toolsOf, type Manifest } from "@aidenhq/core-sdk";

// The connection modules: a protocol 2 manifest per connection module signs only fields its fixture lists and has no step left
// for a person. The registry round trip is test/flows/ported-connections.test.ts.

const product = join(import.meta.dir, "../../..");
const PORTED = ["channel-push", "channel-telegram", "clickhouse", "github", "glean", "google", "hubspot", "jira", "lightdash", "linear", "microsoft", "notion", "primer", "slack", "telegram", "whatsapp"];
const Fixture = z.object({ connection: z.string(), unverified: z.string().optional(), tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).loose() })) });

const read = (file: string): unknown => Bun.YAML.parse(readFileSync(file, "utf8"));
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
