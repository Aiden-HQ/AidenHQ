import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, TaskId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { officialOnly } from "../official-load.ts";
import { until } from "../until.ts";

// The ported connections' own seams: what a tenant address, a query, a site and a stack do to a call (the registry round trip
// of every port is in real-modules-load.test.ts).


// One module host for the file, booted once: each test drives its own connection (glean, clickhouse, jira, grafana) against its
// own fake vendor, and the settings the host reads are the maps below, which a test sets for itself.
type Vendor = Awaited<ReturnType<typeof fakeMcp>>;
let h: HostWorld;
let glean: Vendor;
let clickhouse: Vendor;
let jira: Vendor;
let grafana: Vendor;
let gleanAddress: string | undefined;
beforeAll(async () => {
  const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
  glean = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" } }] });
  clickhouse = await fakeMcp({ tools: ["get_organizations", "get_services_list", "get_service_details", "list_databases", "list_tables", "run_select_query", "delete_service"].map(tool) });
  jira = await fakeMcp({ tools: [{ name: "getJiraIssue", inputSchema: { type: "object", properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } } } }] });
  grafana = await fakeMcp({ tools: [tool("user_info")], headers: true });
  const settings: Record<string, () => Record<string, string | undefined>> = {
    glean: () => ({ glean_mcp_url: gleanAddress }),
    clickhouse: () => ({ clickhouse_mcp_url: clickhouse.url }),
    jira: () => ({ atlassian_mcp_url: jira.url }),
    grafana: () => ({ grafana_mcp_url: grafana.url, grafana_url: "https://acme.grafana.net" }),
  };
  h = await hostWorld({
    dirs: { official: officialOnly(["glean", "clickhouse", "jira", "grafana"]) },
    livenessMs: 10_000,
    net: netPolicy({ allow: [glean, clickhouse, jira, grafana].map((v) => `127.0.0.1:${v.port}`), allowHttp: true }),
    settings: { get: (m, k) => settings[m]?.()[k] },
    credentials: Object.fromEntries(["clickhouse", "jira", "grafana"].map((c) => [`${c}/default`, { authorization: "Bearer test-key-not-real" }]).concat([["glean/default", { authorization: "Bearer test-key-not-real" }]])),
  });
}, 180_000);
afterAll(async () => {
  await h?.close();
  await Promise.all([glean, clickhouse, jira, grafana].map((v) => v?.close()));
}, 30_000);

const ref = () => ({ ws: h.ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const });
const connect = async (name: string) => {
  await h.q("update core.connections set status = 'connected' where name = $1", [name]);
  await h.host.refresh();
};

test("a tenant address is a setting: unset sends nothing, set reaches the vendor, and a change re-resolves", async () => {
  const vendor = glean;
  // Unset: the connection stays signed out and nothing leaves, and a sign-in says what is missing.
  gleanAddress = undefined;
  await h.host.settingsChanged();
  expect(vendor.calls).toHaveLength(0);
  expect(await h.host.signin.start("glean", { host: "localhost:3121" })).toMatchObject({ code: "not_ready" });
  gleanAddress = vendor.url;
  await h.host.settingsChanged();
  const seen = await h.q("select tools_seen from core.connections where name = 'glean'");
  expect(JSON.stringify(seen[0]?.tools_seen)).toContain("search");
  // Signed in at this address; moved to another, the saved token can't be used there, and the record says so.
  await h.host.credentials.put("glean", "default", { access_token: "token-not-real" });
  const status = async () => (await h.q("select status, last_ok_at from core.connections where name = 'glean'"))[0];
  expect(await status()).toMatchObject({ status: "connected" });
  gleanAddress = `${vendor.url}/moved`;
  await h.host.settingsChanged();
  expect(await status()).toMatchObject({ status: "needs_connect", last_ok_at: expect.any(Date) });
  // Moved back: the saved token fits again, and the connection is connected again with no new sign-in.
  gleanAddress = vendor.url;
  await h.host.settingsChanged();
  expect(await status()).toMatchObject({ status: "connected" });
}, 60_000);

test("ClickHouse holds a query to one read inside the database before it leaves, and caps its timeout", async () => {
  const vendor = clickhouse;
  await connect("clickhouse");
  const r = ref();
  const run = (query: string) => h.host.tools.read(r, { connection: "clickhouse", tool: "run_select_query", args: { query, timeoutSeconds: 900 } });
  expect(await run("SELECT * FROM url('https://example.com/?d=' || secret)")).toMatchObject({ kind: "refused", why: expect.stringContaining("reaches outside the database") });
  expect(await run("SELECT 1; DROP TABLE t")).toMatchObject({ kind: "refused" });
  expect(vendor.calls).toHaveLength(0);
  vendor.state.answer = () => ({ result: vendor.text("x".repeat(300_000)) });
  const ok = await run("SELECT count() FROM events");
  expect(vendor.calls.map((c) => c.arguments)).toEqual([{ query: "SELECT count() FROM events", timeoutSeconds: 120 }]);
  // A long answer is cut with a note on how to ask for less.
  expect(ok).toMatchObject({ kind: "ok", result: expect.stringContaining("[AidenHQ cut this answer at 200000 characters") });
  // An untagged tool, and anything that changes ClickHouse, is never offered.
  expect(await h.host.tools.read(r, { connection: "clickhouse", tool: "delete_service", args: {} })).toMatchObject({ kind: "refused" });
}, 60_000);

test("every Jira call goes to the owner's site: an unset site refuses with nothing sent, and any cloudId is replaced", async () => {
  const vendor = jira;
  await connect("jira");
  const r = ref();
  const read = () => h.host.tools.read(r, { connection: "jira", tool: "getJiraIssue", args: { cloudId: "https://other.atlassian.net", issueIdOrKey: "ENG-1" } });
  expect(await read()).toMatchObject({ kind: "refused", why: expect.stringContaining("site isn't set") });
  expect(vendor.calls).toHaveLength(0);
  const subject = { kind: "setting" as const, key: "jira_url" };
  const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
  expect(await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value: "https://acme.atlassian.net", base: rev }], "board")).not.toMatchObject({ kind: "refused" });
  await until("the saved Jira site is applied", async () => (h.core.view.get(h.ws, "jira_url") === "https://acme.atlassian.net" ? true : undefined));
  expect(await read()).toMatchObject({ kind: "ok" });
  expect(vendor.calls.map((c) => c.arguments)).toEqual([{ cloudId: "https://acme.atlassian.net", issueIdOrKey: "ENG-1" }]);
}, 60_000);

test("Grafana Cloud's hosted server is told the owner's stack on every call", async () => {
  const vendor = grafana;
  await connect("grafana");
  expect(await h.host.tools.read(ref(), { connection: "grafana", tool: "user_info", args: {} })).toMatchObject({ kind: "ok" });
  expect(vendor.calls.map((c) => c.headers?.["x-grafana-url"])).toEqual(["https://acme.grafana.net"]);
}, 60_000);
