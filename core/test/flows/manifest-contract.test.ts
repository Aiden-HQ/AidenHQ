import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest, toolsOf } from "@aidenhq/core-sdk";
import { z } from "zod";
import { declsOf } from "../../src/board/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// What the shipped modules' own manifests promise, read from the real core/modules: reads are reads, sends are reviewed,
// setup text and scope groups say something, every worker tool is declared, and a secret-map connection reports its map.
const MODULES = join(import.meta.dir, "../../modules");
const manifestOf = (module: string) => {
  const r = parseManifest(Bun.YAML.parse(readFileSync(join(MODULES, module, "manifest.yaml"), "utf8")), "official");
  if (!r.ok) throw new Error(`${module}: ${r.errors.join("; ")}`);
  return r.manifest;
};

// The read-verb lint (scripts/verify-security.sh): every tool a vendor MCP connection tags `read` reads like a read
// (the connection's own tools are written by the module, not passed through from a vendor).
// A name passes when its first word (split on `_` and `-` and camelCase, vendor prefix words stripped) is a reading verb,
// or it is in the reviewed exceptions below. Add an exception only after reading the tool.
const PREFIX = ["slack", "primer", "grafana", "github", "notion", "gmail", "drive", "calendar", "outlook", "onedrive", "telegram", "whatsapp", "linear", "jira"];
const READS = /^(get|list|read|search|query|find|lookup|fetch|describe|show|check|analyze|diff|download|export|discover|whoami|resolve)$/;
const GRAFANA = ["alerting_rules_read", "alerting_silences_read", "generate_deeplink", "render_grafana_app", "suggest_loki_alloy_label_config", "user_info", "validate_provisioning_file"];
const EXCEPTIONS: Record<string, string[]> = {
  clickhouse: ["run_select_query"],
  glean: ["employee_search", "meeting_lookup", "code_search", "chat", "user_activity", "memory_schema"],
  grafana: GRAFANA,
  mcp_grafana: GRAFANA,
  github_official: ["issue_read", "pull_request_read"],
  hubspot: ["tool_guidance"],
  primer: ["primer_record_changes", "primer_widget_get"],
  jira: ["atlassianUserInfo"],
  lightdash: ["grep_fields", "run_metric_query", "render_chart"],
  linear: ["extract_images"],
  notion: ["notion-ai-search", "notion-connector-search", "notion-memory-search", "notion-view-version", "notion-wait-session", "notion-calendar-list-calendars", "notion-calendar-list-events", "notion-calendar-list-coworkers-events", "notion-calendar-list-contacts", "notion-calendar-list-calendar-resources"],
};
const ReadManifest = z.object({ connections: z.record(z.string(), z.object({ transport: z.object({ kind: z.string() }).loose().optional(), tools: z.object({ read: z.array(z.string()).optional(), named: z.array(z.string()).optional() }).loose().optional() }).loose()).optional() }).loose();

test("every read tag of every vendor MCP connection is a reading verb or a reviewed exception", () => {
  const bad: string[] = [];
  let checked = 0;
  for (const m of readdirSync(MODULES)) {
    const file = join(MODULES, m, "manifest.yaml");
    if (!existsSync(file)) continue;
    for (const [conn, def] of Object.entries(ReadManifest.parse(Bun.YAML.parse(readFileSync(file, "utf8"))).connections ?? {})) {
      if (def.transport?.kind !== "mcp") continue;
      for (const tool of [...(def.tools?.read ?? []), ...(def.tools?.named ?? [])]) {
        checked += 1;
        const words = tool.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[_-]/).filter((w) => !PREFIX.includes(w));
        if (conn.endsWith("grafana") && /exec|patch|handler|sql|investigation|assistant|gcx/i.test(tool)) bad.push(`${conn}.${tool} (a refused family)`);
        if (!READS.test(words[0] ?? "") && !(EXCEPTIONS[conn] ?? []).includes(tool)) bad.push(`${conn}.${tool}`);
      }
    }
  }
  expect(checked).toBeGreaterThan(100);
  expect(bad).toEqual([]);
});

// A page's settings proposal makes no write: the tool the page calls to propose a change for the Board's Save is read-class
// (a write would record the owner's write on every edit of the draft); only an agent's own `*_configure` saves, as a write.
test("every settings proposal a shipped page calls is a read", () => {
  const bad: string[] = [];
  let checked = 0;
  for (const m of readdirSync(MODULES)) {
    if (!existsSync(join(MODULES, m, "manifest.yaml"))) continue;
    const manifest = manifestOf(m);
    for (const page of Object.values(manifest.pages ?? {})) {
      const conn = manifest.connections?.[page.connection];
      const tools = conn ? toolsOf(conn) : [];
      for (const name of page.tools.filter((t) => /_(configure|propose)$/.test(t))) {
        checked += 1;
        if (tools.find((t) => t.tool === name)?.access !== "read") bad.push(`${m}.${name}`);
      }
    }
  }
  expect(checked).toBeGreaterThanOrEqual(6);
  expect(bad).toEqual([]);
});

// Every irreversible send is read (an email, a Slack message or DM as the owner, a Telegram or WhatsApp message) at Tier 1, the AI
// reviewer's, with no owner card; only a label or a read mark goes unreviewed. The declarations keep that: each send is destructive
// and its review is `ai` (a `${settings.*}` review resolves to ai or the owner's switch, never to none).
const SENDS: Record<string, string[]> = {
  google: ["gmail_send"],
  slack: ["slack_user.post", "slack_bot.slack_post"],
  telegram: ["telegram_send", "telegram_reply"],
  whatsapp: ["whatsapp_send", "whatsapp_reply"],
  microsoft: ["outlook_send"],
};

test("every irreversible send is the AI reviewer's, none unreviewed", () => {
  for (const [module, sends] of Object.entries(SENDS)) {
    // A send names its tool, or `<connection>.<tool>` where several connections hold a tool of that name.
    const tools = Object.entries(manifestOf(module).connections ?? {}).flatMap(([name, c]) => toolsOf(c).map((t) => ({ ...t, ref: `${name}.${t.tool}` })));
    for (const send of sends) {
      const t = tools.find((x) => x.ref === send || x.tool === send);
      expect([module, send, t?.access]).toEqual([module, send, "destructive"]);
      expect([module, send, t?.review === "none"]).toEqual([module, send, false]);
    }
  }
});

// A label change, a read mark or a reversible restore runs at once (`tools.unreviewed`); every other Google write is reviewed.
test("only a label, a read mark, a reversible restore and the module's own summary store run with no review among Google's writes", () => {
  const writes = Object.values(manifestOf("google").connections ?? {}).flatMap((c) => toolsOf(c)).filter((t) => t.access !== "read");
  expect(writes.filter((t) => t.review === "none" || t.access === "write").map((t) => t.tool).sort()).toEqual(["doc_summary_save", "gmail_label", "gmail_mark_read", "gmail_restore_to_inbox", "gmail_untrash"]);
  expect(writes.length).toBeGreaterThan(10);
});

// The setup steps tell the person what to do: the text lives once in each manifest, and the markers a step uses are the ones
// the Board fills (`{redirect_url}`, `{callback_note}`, `{scopes}`), never an unknown placeholder.
test("only the markers the Board fills appear in a step's text", () => {
  for (const module of ["google", "slack", "microsoft", "hubspot", "telegram", "whatsapp", "channel-telegram", "channel-push"])
    for (const f of manifestOf(module).setup_flows ?? []) for (const s of f.steps) for (const m of (s.text ?? "").matchAll(/\{([^}]*)\}/g)) expect(m[1]).toMatch(/^(redirect_url|callback_note|scopes|settings\.[a-z0-9_]+|#[a-z][a-z0-9_]*)$/);
});

// What each shipped module's Connect offers the owner to pick (the picker reads these).
const groupsOf = (...modules: string[]) => declsOf(modules.map((name) => ({ name, manifest: manifestOf(name) })), undefined).flatMap((d) => d.signin?.groups ?? []);

test("every optional scope group of a shipped module has words of its own, and Connect has a pick to offer", () => {
  for (const module of ["slack", "microsoft", "github", "jira"]) {
    const groups = groupsOf(module);
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) expect(g.label).not.toBe(g.id);
  }
});

test("GitHub's CI group starts ticked while the ci module that requires it is loaded, and not otherwise", () => {
  expect(groupsOf("github").find((g) => g.id === "ci")?.on).toBe(false);
  expect(groupsOf("github", "ci").find((g) => g.id === "ci")?.on).toBe(true);
});

// A worker's tool the manifest lists but its `hook:tools` leaves out reaches the model with no description and an empty
// schema (modhost/tools.ts refreshOne), so no agent knows what it does or what to pass. Every tool of a worker connection
// is declared, with a description and a schema.
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

test("every tool a worker connection lists is declared with a description and a schema", async () => {
  const bare: string[] = [];
  let checked = 0;
  for (const mod of readdirSync(MODULES).sort()) {
    const file = join(MODULES, mod, "manifest.yaml");
    if (!existsSync(file)) continue;
    const manifest: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
    const entry = isObj(manifest) && isObj(manifest.worker) && typeof manifest.worker.entry === "string" ? manifest.worker.entry : undefined;
    if (!isObj(manifest) || !entry) continue;
    const worker: unknown = (await import(join(MODULES, mod, entry))).default;
    const hook = isObj(worker) && isObj(worker.hooks) && typeof worker.hooks.tools === "function" ? worker.hooks.tools : undefined;
    const declared: unknown = hook ? await hook({}, {}) : {};
    for (const [connection, c] of Object.entries(isObj(manifest.connections) ? manifest.connections : {})) {
      if (!isObj(c) || !isObj(c.transport) || c.transport.kind !== "worker") continue;
      const tools = isObj(c.tools) ? [...names(c.tools.read), ...names(c.tools.named), ...names(c.tools.write), ...names(c.tools.destructive)] : [];
      const mine = isObj(declared) && isObj(declared[connection]) ? declared[connection] : {};
      for (const tool of tools) {
        checked++;
        const d = isObj(mine) ? mine[tool] : undefined;
        if (!isObj(d) || typeof d.description !== "string" || !d.description || !isObj(d.input_schema)) bare.push(`${mod} ${connection}.${tool}`);
      }
    }
  }
  expect(checked).toBeGreaterThan(100);
  expect(bare).toEqual([]);
}, 60_000);

// A connection signed by a secret map (one entry per agent's own app) has no default entry: its check reads the map.
let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

const MAPPED = `protocol: 2
version: 1.0.0
core: ^3.0.0
name: mapped
title: Mapped
description: A module whose one connection is signed by a secret map.
http: { hosts: [vendor.test] }
secrets:
  app_keys: { header: authorization, prefix: "Bearer ", hosts: [vendor.test], shape: { fields: [{ name: bot_token }] } }
connections:
  mapped_app:
    transport: { kind: http, base: "https://vendor.test/api", auth: { kind: secret_map, header: authorization, prefix: "Bearer ", secret_map: app_keys, field: bot_token } }
    accounts: many
    tools: { read: [items] }
`;
const ENTRY = JSON.stringify({ aria: { bot_token: "xoxb-aria-0123456789-0123456789" } });

async function mappedWorld(): Promise<{ w: HostWorld; status: () => Promise<unknown> }> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-mapped-"));
  mkdirSync(join(dir, "mapped"));
  writeFileSync(join(dir, "mapped/manifest.yaml"), MAPPED);
  const w = (h = await hostWorld({ dirs: { official: dir } }));
  return { w, status: async () => (await w.q("select status from core.connections where name = 'mapped_app'"))[0]?.status };
}

test("a secret-map connection is connected while its map holds an entry, and needs connecting when it holds none", async () => {
  const { w, status } = await mappedWorld();
  w.vault.put("secrets/mapped/app_keys", ENTRY);
  expect(await w.host.signin.check("mapped_app")).toEqual({ ok: true });
  expect(await status()).toBe("connected");
  w.vault.put("secrets/mapped/app_keys", "{}");
  expect(await w.host.signin.check("mapped_app")).toMatchObject({ ok: false });
  expect(await status()).toBe("needs_connect");
});

test("a secret-map connection left needs_connect is connected by the next load while its map holds an entry, and stays so when it holds none", async () => {
  const { w, status } = await mappedWorld();
  await w.q("update core.connections set status = 'needs_connect' where name = 'mapped_app'");
  const reload = async () => {
    const again = await w.restart();
    await again.close();
  };
  await reload();
  expect(await status()).toBe("needs_connect");
  w.vault.put("secrets/mapped/app_keys", ENTRY);
  await reload();
  expect(await status()).toBe("connected");
  // A first entry saved on the page connects it without a load.
  w.vault.put("secrets/mapped/app_keys", "{}");
  await w.q("update core.connections set status = 'needs_connect' where name = 'mapped_app'");
  expect(await w.host.secrets.ownerSaveEntry("mapped", "app_keys", "aria", { bot_token: "xoxb-aria-0123456789-0123456789" })).toEqual({ ok: true });
  expect(await status()).toBe("connected");
  // An owner's disconnect can't empty a map (its entries are removed on its own page), so none can be undone by a load.
  expect(await w.host.signin.disconnect("mapped_app", "aria")).toMatchObject({ kind: "refused", code: "no_signin" });
  expect(await status()).toBe("connected");
});

test("a JSON-map secret lists its keys and writes one entry at a time", async () => {
  // Built here so the file holds no token-shaped literal.
  const token = (who: string) => ["xoxb", who, "0123456789", "0123456789"].join("-");
  const { w } = await mappedWorld();
  const maps = w.host.secrets;
  w.vault.put("secrets/mapped/app_keys", "{}");
  expect(maps.keys("mapped", "app_keys")).toEqual([]);
  await maps.ownerSaveEntry("mapped", "app_keys", "aria", { bot_token: token("aria") });
  await maps.ownerSaveEntry("mapped", "app_keys", "bob", { bot_token: token("bob") });
  expect(maps.keys("mapped", "app_keys")).toEqual(["aria", "bob"]);
  await maps.ownerSaveEntry("mapped", "app_keys", "aria", null);
  expect([maps.keys("mapped", "app_keys"), JSON.parse(w.vault.vault.get("secrets/mapped/app_keys") ?? "{}")]).toEqual([["bob"], { bob: { bot_token: token("bob") } }]);
  expect(await maps.ownerSaveEntry("mapped", "app_keys", "Bad Key", null)).toMatchObject({ code: "invalid" });
});
