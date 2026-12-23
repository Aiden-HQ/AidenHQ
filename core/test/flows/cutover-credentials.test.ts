import { afterAll, afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectionsFor, credentialsCheck, importLegacy, verifyImport } from "../../src/cutover/index.ts";
import { connectionDir, type NetPolicy } from "../../src/modhost/index.ts";
import { createSettings, NO_MODULES, urlProblem } from "../../src/settings/index.ts";
import { credentialsPort, fullVault, manifestOf } from "../cutover-credentials.ts";
import { world } from "../fixture.ts";
import { EVENTS as KERNEL_EVENTS, dropImportedTemplate, importedWorld, KERNEL, type Imported } from "../cutover-world.ts";

setDefaultTimeout(60_000);

// Legacy's sign-ins carried into the new core's vault through the module host, and verification of each: synthetic tokens
// only, each holding a sentinel that must never surface in a report, an error or the console.

const SECRET = "SENTINEL-do-not-print";
const FAR = Date.now() + 30 * 86_400_000;

const NOTION = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: notion
title: Notion
description: test
connections:
  notion:
    transport: { kind: mcp, url: "https://mcp.notion.example/mcp", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [whoami], write: [], destructive: [] }
    health: { tool: whoami }
`);
const LINEAR = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: linear
title: Linear
description: test
connections:
  linear:
    transport: { kind: mcp, url: "https://mcp.linear.example/mcp", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
`);
const GLEAN = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: glean
title: Glean
description: test
connections:
  glean:
    transport: { kind: mcp, url: "\${settings.glean_mcp_url}", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
`);
const SLACK = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: slack
title: Slack
description: test
connections:
  slack:
    transport: { kind: mcp, url: "https://mcp.slack.example/mcp", auth: { oauth: { register: preregistered, client: { id_secret: slack_client_id }, scopes: { always: [] }, resource: false, endpoints: { authorize: "https://slack.example/a", token: "https://slack.example/t" } } } }
    tools: { read: [], write: [], destructive: [] }
    accounts: many
  slack_bot:
    transport: { kind: http, base: "https://slack.example/api", auth: { header: authorization, secret: slack_live_bot_token, prefix: "Bearer " } }
    tools: { read: [], write: [], destructive: [] }
secrets:
  slack_live_bot_token: { header: authorization, prefix: "Bearer ", hosts: [slack.example], shape: { pattern: "^xoxb-.+$" } }
`);
const GOOGLE = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: google
title: Google
description: test
connections:
  google_workspace:
    transport: { kind: http, base: "https://www.googleapis.example", auth: { oauth: { register: preregistered, client: { id_secret: google_client_id, secret_secret: google_client_secret }, scopes: { always: [] }, resource: false, endpoints: { authorize: "https://accounts.example/a", token: "https://oauth2.example/token" } } } }
    tools: { read: [gmail_search], write: [], destructive: [] }
    accounts: many
    health: { tool: gmail_search }
`);

const token = (o: Record<string, unknown> = {}) => JSON.stringify({ access_token: `at-${SECRET}`, refresh_token: `rt-${SECRET}`, expires_at: FAR, client_id: "c1", token_endpoint: "https://t.example/token", ...o });

let open: Imported | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function carry(o: { probe?: (c: string) => { kind: "ok" | "skipped" | "failed"; why?: string } } = {}) {
  open = await importedWorld();
  const i = open;
  const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  const file = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  file("modules/connections/notion/token.json", token({ endpoint: "https://mcp.notion.example/mcp", resource: "https://mcp.notion.example/mcp" }));
  // An older copy of the same connection in the module's own folder: superseded by the connector's.
  file("modules/notion/token.json", token({ access_token: "older" }));
  file("modules/connections/linear/token.json", token({ endpoint: "https://old.linear.example/sse", resource: "https://old.linear.example/sse" }));
  file("modules/connections/glean/token.json", token({ endpoint: "https://co.glean.example/mcp/default" }));
  file("modules/connections/aianalytics.1/token.json", token());
  file("modules/slack/workspaces.json", JSON.stringify({ primary: "T2", workspaces: { T1: JSON.parse(token({ team_id: "T1" })), T2: JSON.parse(token({ team_id: "T2" })) } }));
  // Two addresses that name the same account letters get distinct accounts; the file's own client is overridden by the pasted one.
  file("modules/google/google_oauth.json", JSON.stringify({ client_id: "stale-client", primary: "a@x.test", accounts: { "a@x.test": { refresh_token: `g1-${SECRET}`, scopes: ["s1", "s2"] }, "b+x@x.test": { refresh_token: `g2-${SECRET}`, scopes: [] }, "b-x@x.test": { refresh_token: `g3-${SECRET}`, scopes: [], client_id: "own-client" } } }));
  file("google_client_id", "g-client\n");
  file("google_client_secret", `gs-${SECRET}\n`);
  file("slack_live_bot_token", `xoxb-${SECRET}\n`);
  file("slack_client_id", "123.456\n");
  file("slack_signing_secret", "");
  file("paperclip_board_key", `internal-${SECRET}`);
  // Legacy had Google signed out itself.
  i.mini.insert(KERNEL, "connection_state", { key: "google_workspace:expired", module: "google", cause: "expired", account: "", detail: "x", url: null, since: 1, told: 0 });
  // A scope problem on Notion is not a sign-out.
  i.mini.insert(KERNEL, "connection_state", { key: "notion:scope:x", module: "notion", cause: "scope", account: "", detail: "x", url: null, since: 1, told: 0 });
  // The connection the owner added in legacy.
  i.mini.insert(KERNEL, "listed_connections", { name: "aianalytics", def: "{}", revision: 1, updated_at: "2026-11-01T00:00:00Z" });
  const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [NOTION, LINEAR, GLEAN, SLACK, GOOGLE], ...(o.probe ? { probe: o.probe } : {}) });
  const run = () => importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
  return { i, port, run };
}

const tokenOf = (i: Imported, c: string, a: string) => JSON.parse(i.vault.get(`${connectionDir(i.w.ws, c)}/${a}.json`) ?? "null") as Record<string, unknown> | null;

describe("carrying legacy's sign-ins", () => {
  test("each sign-in and key goes in bound, under the account its events carry, and what can't is named with why", async () => {
    const logged = spyOn(console, "error");
    const { i, run } = await carry();
    await run();
    expect(await i.q("select connection, account, is_default from core.connection_accounts where connection <> 'chat' order by 1, 2")).toEqual([
      { connection: "google_workspace", account: "b-x-x.test", is_default: false },
      { connection: "google_workspace", account: "b-x-x.test-2", is_default: false },
      { connection: "google_workspace", account: "default", is_default: true },
      { connection: "notion", account: "default", is_default: true },
      { connection: "slack", account: "default", is_default: true },
      { connection: "slack", account: "t1", is_default: false },
      { connection: "slack_bot", account: "default", is_default: true },
    ]);
    // The connector's copy, bound to the new connection's destination, with what a refresh needs.
    expect(tokenOf(i, "notion", "default")).toMatchObject({ access_token: `at-${SECRET}`, refresh_token: `rt-${SECRET}`, expires_at: FAR, client_id: "c1", token_endpoint: "https://t.example/token", endpoint: "https://mcp.notion.example/mcp", resource: "https://mcp.notion.example/mcp", auth: "oauth" });
    // Slack's primary workspace is the default account.
    expect(tokenOf(i, "slack", "default")?.refresh_token).toBe(`rt-${SECRET}`);
    // Google keeps no access token: an expired one the first use refreshes, with the client it signed in with.
    expect(tokenOf(i, "google_workspace", "default")).toMatchObject({ access_token: "-", expires_at: 1, refresh_token: `g1-${SECRET}`, scope: "s1 s2", client_id: "g-client", client_secret: `gs-${SECRET}`, token_endpoint: "https://oauth2.example/token", endpoint: "https://www.googleapis.example" });
    // An account's own client goes with its own (absent) secret, never the pasted one.
    const own = tokenOf(i, "google_workspace", "b-x-x.test-2");
    expect(own?.client_id).toBe("own-client");
    expect(own?.client_secret).toBeUndefined();
    // Pasted keys under the module's names; a key header is the bot connection's sign-in too; an empty file is nothing.
    expect(i.vault.get("secrets/google/google_client_id")).toBe("g-client");
    expect(i.vault.get("secrets/slack/slack_live_bot_token")).toBe(`xoxb-${SECRET}`);
    expect(tokenOf(i, "slack_bot", "default")?.access_token).toBe(`xoxb-${SECRET}`);
    expect(i.vault.get("secrets/slack/slack_signing_secret")).toBeUndefined();
    expect(await i.q("select ref, why from cutover.report where kind = 'connection' order by ref")).toEqual([
      { ref: "aianalytics", why: "a connection you added yourself in legacy: add it again in Settings → Connections" },
      { ref: "glean/default", why: "legacy kept no value for the setting glean_mcp_url, which the new connection reads: set it and connect again" },
      { ref: "google_workspace/b-x-x.test", why: "legacy itself had it signed out (expired): carried as it was; connect it again" },
      { ref: "google_workspace/b-x-x.test-2", why: "legacy itself had it signed out (expired): carried as it was; connect it again" },
      { ref: "google_workspace/default", why: "legacy itself had it signed out (expired): carried as it was; connect it again" },
      { ref: "linear/default", why: "its sign-in is for https://old.linear.example/sse; the new connection reads https://mcp.linear.example/mcp: connect it again" },
    ]);
    // A second run changes nothing, and logs no sign-in again.
    const before = [...i.vault.all.entries()].sort();
    const signins = async () => (await i.q("select count(*)::int as n from events.log where kind = 'connection.account'"))[0]?.n;
    const once = await signins();
    await run();
    expect([...i.vault.all.entries()].sort()).toEqual(before);
    expect(await signins()).toBe(once);
    // No value surfaces in the report, the id map or the console.
    const rows = JSON.stringify(await i.q("select * from cutover.report union all select workspace_id, kind, legacy_id, new_id, 'tail', at from cutover.idmap"));
    expect(rows).not.toContain(SECRET);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
    logged.mockRestore();
  });

  test("a legacy token file that does not parse is named by file, never quoted", async () => {
    const { i } = await carry();
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    mkdirSync(join(dir, "modules/connections/notion"), { recursive: true });
    writeFileSync(join(dir, "modules/connections/notion/token.json"), `{"access_token": ${SECRET}`);
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [NOTION] });
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
    expect(await i.q("select ref, why from cutover.report where kind = 'connection' and ref like 'modules/%'")).toEqual([{ ref: "modules/connections/notion/token.json", why: "modules/connections/notion/token.json is not JSON" }]);
  });

  test("a connection whose address is an unset setting takes it from legacy's vault file of that name", async () => {
    open = await importedWorld();
    const i = open;
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    mkdirSync(join(dir, "modules/connections/glean"), { recursive: true });
    writeFileSync(join(dir, "modules/connections/glean/token.json"), token());
    writeFileSync(join(dir, "glean_mcp_url"), "https://co.glean.example/mcp/default\n");
    const values = new Map<string, unknown>();
    // The settings as the step uses them: read the current value, save a change (the kernel's view then follows it).
    // as: the two calls `saveIfDiffers` makes, over a map the port's registry reads.
    const settings = {
      read: async (_ws: unknown, subjects: { key: string }[]) => subjects.map((x) => ({ value: values.get(x.key) ?? "", rev: 0 })),
      save: async (_ws: unknown, b: { changes: { subject: { key: string }; value: unknown }[] }) => (b.changes.forEach((c) => values.set(c.subject.key, c.value)), {}),
    } as unknown as ReturnType<typeof createSettings>;
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [GLEAN], settings: values });
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings, only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
    expect(values.get("glean_mcp_url")).toBe("https://co.glean.example/mcp/default");
    expect(tokenOf(i, "glean", "default")).toMatchObject({ endpoint: "https://co.glean.example/mcp/default", resource: "https://co.glean.example/mcp/default" });
    expect(await i.q("select ref from cutover.report where kind = 'connection'")).toEqual([]);
  });
});

const AUDITOR = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: auditor
title: Auditor
description: test
settings:
  auditor_url: { title: Address, type: url, default: "" }
  auditor_client_id: { title: Client id, default: "" }
connections:
  auditor:
    transport: { kind: mcp, url: "\${settings.auditor_url}", headers: { x-client-id: "\${settings.auditor_client_id}" }, auth: { header: x-client-secret, secret: auditor_secret } }
    tools: { read: [], write: [], destructive: [] }
`);

describe("a pasted key whose connection's address and header are settings", () => {
  test("is saved bound to the address and header legacy kept, so it reads signed in", async () => {
    open = await importedWorld();
    const i = open;
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    writeFileSync(join(dir, "auditor_url"), "https://auditor.example/mcp\n");
    writeFileSync(join(dir, "auditor_client_id"), "client-1\n");
    writeFileSync(join(dir, "auditor_secret"), `s-${SECRET}\n`);
    const values = new Map<string, unknown>();
    const settings = {
      read: async (_ws: unknown, subjects: { key: string }[]) => subjects.map((x) => ({ value: values.get(x.key) ?? "", rev: 0 })),
      save: async (_ws: unknown, b: { changes: { subject: { key: string }; value: unknown }[] }) => (b.changes.forEach((c) => values.set(c.subject.key, c.value)), {}),
    } as unknown as ReturnType<typeof createSettings>;
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [AUDITOR], settings: values });
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings, only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
    expect(values.get("auditor_client_id")).toBe("client-1");
    expect(tokenOf(i, "auditor", "default")).toMatchObject({ endpoint: "https://auditor.example/mcp" });
    expect(await port.get("auditor")).toMatchObject({ value: `s-${SECRET}` });
  });
});

const PRIMER = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: primer
title: Primer
description: test
connections:
  primer:
    transport: { kind: mcp, url: "\${settings.primer_mcp_url}", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
settings:
  primer_mcp_url: { title: Primer MCP address, required: true, type: url }
`);
const JIRA = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: jira
title: Jira
description: test
connections:
  jira:
    transport: { kind: mcp, url: "\${settings.atlassian_mcp_url}", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
settings:
  atlassian_mcp_url: { title: Atlassian MCP address, default: "https://mcp.atlassian.com/v2/mcp", type: url }
  jira_url: { title: Atlassian site, required: true, type: url }
`);
describe("a sign-in made at another address", () => {
  const CLICKHOUSE = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: clickhouse
title: ClickHouse
description: test
connections:
  clickhouse:
    transport: { kind: mcp, url: "\${settings.clickhouse_mcp_url}", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
settings:
  clickhouse_mcp_url: { title: ClickHouse MCP address, default: "https://mcp.clickhouse.cloud/mcp", type: url, host: "*.clickhouse.cloud" }
`);
  // The settings as the step uses them, over a map the port's registry reads; a refusal is the real URL rule's.
  const settingsOver = (values: Map<string, unknown>, host: Record<string, string | undefined>) =>
    // as: the two calls `saveIfDiffers` makes.
    ({
      read: async (_ws: unknown, subjects: { key: string }[]) => subjects.map((x) => ({ value: values.get(x.key) ?? "", rev: 0 })),
      save: async (_ws: unknown, b: { changes: { subject: { key: string }; value: unknown }[] }) => {
        const c = b.changes[0]!;
        const why = urlProblem(c.value, host[c.subject.key]);
        if (why) return { kind: "refused", why };
        values.set(c.subject.key, c.value);
        return {};
      },
    }) as unknown as ReturnType<typeof createSettings>;

  async function run(files: Record<string, string>, values: Map<string, unknown>) {
    open = await importedWorld();
    const i = open;
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [CLICKHOUSE, PRIMER, JIRA], settings: values });
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: settingsOver(values, { clickhouse_mcp_url: "*.clickhouse.cloud" }), only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
    return i;
  }

  test("the address legacy used becomes the setting, and the token goes there instead of being named to connect again", async () => {
    const values = new Map<string, unknown>([["clickhouse_mcp_url", "https://mcp.clickhouse.cloud/mcp"]]);
    const i = await run({ "modules/connections/clickhouse/token.json": token({ endpoint: "https://eu.mcp.clickhouse.cloud/mcp", resource: "https://eu.mcp.clickhouse.cloud/mcp" }) }, values);
    expect(values.get("clickhouse_mcp_url")).toBe("https://eu.mcp.clickhouse.cloud/mcp");
    expect(tokenOf(i, "clickhouse", "default")).toMatchObject({ access_token: `at-${SECRET}`, endpoint: "https://eu.mcp.clickhouse.cloud/mcp" });
    expect(await i.q("select ref from cutover.report where kind = 'connection'")).toEqual([]);
  });

  test("an address the setting refuses stays unsaved, and the sign-in is named to connect again with why", async () => {
    const values = new Map<string, unknown>([["clickhouse_mcp_url", "https://mcp.clickhouse.cloud/mcp"]]);
    const i = await run({ "modules/connections/clickhouse/token.json": token({ endpoint: "https://elsewhere.example/mcp" }) }, values);
    expect(values.get("clickhouse_mcp_url")).toBe("https://mcp.clickhouse.cloud/mcp");
    expect(tokenOf(i, "clickhouse", "default")).toBeNull();
    const [row] = await i.q("select why from cutover.report where kind = 'connection' and ref = 'clickhouse/default'");
    expect(String(row?.why)).toContain("its sign-in is for https://elsewhere.example/mcp; the new connection reads https://mcp.clickhouse.cloud/mcp (setting clickhouse_mcp_url would not take it: the host must be a clickhouse.cloud address");
  });

  test("a connection with no address yet takes the one its sign-in was made at", async () => {
    const values = new Map<string, unknown>();
    const i = await run({ "modules/connections/primer/token.json": token({ endpoint: "https://primer.example.com/mcp" }) }, values);
    expect(values.get("primer_mcp_url")).toBe("https://primer.example.com/mcp");
    expect(tokenOf(i, "primer", "default")).toMatchObject({ access_token: `at-${SECRET}`, endpoint: "https://primer.example.com/mcp" });
    expect(await i.q("select ref from cutover.report where kind = 'connection'")).toEqual([]);
  });
});

describe("address settings legacy kept in its vault", () => {
  test("Jira's site and a Primer address with no sign-in are saved from their vault files; a value the owner already set stands", async () => {
    const values = new Map<string, unknown>([["atlassian_mcp_url", "https://mcp.atlassian.com/v2/mcp"], ["primer_mcp_url", "https://own.example.com/mcp"]]);
    open = await importedWorld();
    const i = open;
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    for (const [rel, text] of Object.entries({ "jira_url": "https://acme.atlassian.net\n", "primer_mcp_url": "https://legacy.example.com/mcp\n", "modules/connections/jira/token.json": token({ endpoint: "https://mcp.atlassian.com/v2/mcp" }) })) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [PRIMER, JIRA], settings: values });
    const settings = {
      read: async (_ws: unknown, subjects: { key: string }[]) => subjects.map((x) => ({ value: values.get(x.key) ?? "", rev: 0 })),
      save: async (_ws: unknown, b: { changes: { subject: { key: string }; value: unknown }[] }) => (b.changes.forEach((c) => values.set(c.subject.key, c.value)), {}),
    } as unknown as ReturnType<typeof createSettings>;
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings, only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
    expect(values.get("jira_url")).toBe("https://acme.atlassian.net");
    expect(values.get("primer_mcp_url")).toBe("https://own.example.com/mcp");
    expect(tokenOf(i, "jira", "default")).toMatchObject({ endpoint: "https://mcp.atlassian.com/v2/mcp" });
  });
});

describe("a held kernel", () => {
  test("never refreshes a sign-in: a token about to expire serves as it is, an expired one reads as signed out", async () => {
    open = await importedWorld();
    const i = open;
    let asked = 0;
    // as: only `request` is reached, by a refresh, which a held kernel never makes.
    const net = { allowHttp: false, resolve: async () => [], request: async () => (asked++, { status: 500, headers: {}, body: Buffer.from("") }) } as unknown as NetPolicy;
    let held = true;
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [NOTION], held: () => held, net });
    const save = (expires: number) => port.put("notion", "default", { access_token: `at-${SECRET}`, refresh_token: "r", expires_at: expires, client_id: "c", token_endpoint: "https://t.example/token" });
    await save(Date.now() + 30_000);
    expect(await port.get("notion")).toMatchObject({ value: `at-${SECRET}` });
    await save(Date.now() - 1000);
    expect(await port.get("notion")).toBeUndefined();
    expect(asked).toBe(0);
    // Open, the same expired token is refreshed; the vendor's 500 is an outage, never a sign-out.
    held = false;
    await expect(port.get("notion")).rejects.toThrow("Notion could not renew its sign-in");
    expect(asked).toBe(1);
  });
});

describe("verifying the carried sign-ins", () => {
  test("every carried account is held bound; a good token is probed by its health read, an expiring one never", async () => {
    const { i, port, run } = await carry();
    await run();
    const carried = () => credentialsCheck({ ws: i.w.ws, store: i.w.core.store, vault: i.vault, credentials: port, now: () => new Date() });
    const states = await carried();
    expect(states.find((s) => s.connection === "notion")).toEqual({ connection: "notion", account: "default", probe: "ok" });
    // Google's token is expired until its first use: never probed, so nothing refreshes before the commit point.
    expect(states.find((s) => s.connection === "google_workspace" && s.account === "default")).toEqual({ connection: "google_workspace", account: "default", probe: "skipped" });
    expect(port.probes).toEqual(["notion"]);
    const check = async () => (await verifyImport(i.owner, i.src, { vault: i.vault, carried })).checks.find((c) => c.name === "credentials");
    expect(await check()).toEqual({ name: "credentials", ok: true, stop: false, detail: "ok" });
    // A token not bound to the connection's destination, and one the kernel no longer holds, fail by name.
    i.vault.put(`${connectionDir(i.w.ws, "slack")}/t1.json`, JSON.stringify({ access_token: "x", endpoint: "https://elsewhere.example" }));
    await i.q("delete from core.connection_accounts where connection = 'slack_bot'");
    const failed = await check();
    expect(failed?.ok).toBe(false);
    expect(failed?.detail).toContain("slack/t1: its token is not bound to the connection's destination");
    expect(failed?.detail).toContain("slack_bot/default: no account row");
  });

  test("a sign-in legacy itself had signed out is not probed", async () => {
    const { i, port, run } = await carry();
    await run();
    await i.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'connection', 'notion/default', 'legacy itself had it signed out (expired): carried as it was; connect it again', 'tail')", [i.w.ws]);
    const states = await credentialsCheck({ ws: i.w.ws, store: i.w.core.store, vault: i.vault, credentials: port, now: () => new Date() });
    expect(states.find((s) => s.connection === "notion")).toEqual({ connection: "notion", account: "default", probe: "skipped" });
    expect(port.probes).toEqual([]);
  });

  test("a carried sign-in is checked against its borrowers' fingerprint, and the folded shape still names it", async () => {
    open = await importedWorld();
    const i = open;
    const pair = (hosts: string[]) => manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: pair
title: Pair
description: test
connections:
  pair_lend:
    transport: { kind: mcp, url: "https://pair.example/mcp", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [whoami], write: [], destructive: [] }
    health: { tool: whoami }
  pair_use:
    transport: { kind: http, base: "https://pair.example/api", auth: { credential: pair_lend } }
    tools: { read: [], write: [], destructive: [] }${hosts.length ? `\n    hosts: [${hosts.map((h) => JSON.stringify(h)).join(", ")}]` : ""}
`);
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [pair([])] });
    await port.put("pair_lend", "default", { access_token: `at-${SECRET}`, expires_at: FAR });
    await i.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'credential', 'legacy-pair', 'pair_lend/default')", [i.w.ws]);
    const carried = (p: typeof port) => credentialsCheck({ ws: i.w.ws, store: i.w.core.store, vault: i.vault, credentials: p, now: () => new Date() });
    expect(await carried(port)).toEqual([{ connection: "pair_lend", account: "default", probe: "ok" }]);
    // A borrower that moved or widened is a new destination: the token is not bound to it.
    const wide = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [pair(["api.example"])] });
    expect(await carried(wide)).toEqual([{ connection: "pair_lend", account: "default", problem: "its token is not bound to the connection's destination", probe: "skipped" }]);
    // The folded shape the runtime restamps on read still names the destination it was saved under.
    const saved = JSON.parse(i.vault.get(`${connectionDir(i.w.ws, "pair_lend")}/default.json`) ?? "null") as Record<string, unknown>;
    const folded = createHash("sha256").update(JSON.stringify([saved.tenant ?? "", [["pair_use", "https://pair.example/api", ""]]])).digest("hex");
    i.vault.put(`${connectionDir(i.w.ws, "pair_lend")}/default.json`, JSON.stringify({ ...saved, tenant: folded, borrowers: undefined }));
    expect(await carried(port)).toEqual([{ connection: "pair_lend", account: "default", probe: "ok" }]);
  });

  test("a probe that fails fails verification, unless the import already named the connection to connect again", async () => {
    const { i, port, run } = await carry({ probe: (c) => (c === "notion" || c === "google_workspace" ? { kind: "failed" as const, why: "401 unauthorized" } : { kind: "ok" as const }) });
    await run();
    const carried = () => credentialsCheck({ ws: i.w.ws, store: i.w.core.store, vault: i.vault, credentials: port, now: () => new Date() });
    const check = (await verifyImport(i.owner, i.src, { vault: i.vault, carried })).checks.find((c) => c.name === "credentials");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("notion/default: whoami failed: 401 unauthorized");
    // Retried once before it counts.
    expect(port.probes).toEqual(["notion", "notion"]);
    // A connection the import names as carried to its own service (its server starts once the core is open) is exempt like one named to connect again.
    await i.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'primer_carried', 'notion/default', 'carried to its own server', 'tail')", [i.w.ws]);
    const after = (await verifyImport(i.owner, i.src, { vault: i.vault, carried })).checks.find((c) => c.name === "credentials");
    expect(after?.detail ?? "").not.toContain("notion/default: whoami failed");
  });

  test("without the kernel's check, carried sign-ins fail verification by name", async () => {
    const { i, run } = await carry();
    await run();
    const check = (await verifyImport(i.owner, i.src, { vault: i.vault })).checks.find((c) => c.name === "credentials");
    expect(check?.detail).toContain("credentials: no kernel to check the carried sign-ins");
  });
});

describe("what the review asked of carried sign-ins", () => {
  test("an operator's account names the default sign-in; a sign-in legacy let expire with no refresh is named, not connected", async () => {
    open = await importedWorld();
    const i = open;
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    mkdirSync(join(dir, "modules/connections/notion"), { recursive: true });
    writeFileSync(join(dir, "modules/connections/notion/token.json"), token({ endpoint: "https://mcp.notion.example/mcp", resource: "https://mcp.notion.example/mcp" }));
    mkdirSync(join(dir, "modules/connections/linear"), { recursive: true });
    writeFileSync(join(dir, "modules/connections/linear/token.json"), token({ refresh_token: undefined, expires_at: 1000, endpoint: "https://mcp.linear.example/mcp", resource: "https://mcp.linear.example/mcp" }));
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [NOTION, LINEAR] });
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port, connections: { notion: { source: "notion", account: "work" } } });
    expect(await i.q("select connection, account from core.connection_accounts where connection in ('notion', 'linear') order by 1, 2")).toEqual([{ connection: "notion", account: "work" }]);
    expect(await i.q("select ref, why from cutover.report where kind = 'connection' order by ref")).toEqual([{ ref: "linear/default", why: "its sign-in expired in legacy and cannot be refreshed: connect it again" }]);
  });

  test("imported events go under the account their Slack team or Google mailbox names", async () => {
    open = await importedWorld();
    const i = open;
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    mkdirSync(join(dir, "modules/slack"), { recursive: true });
    mkdirSync(join(dir, "modules/google"), { recursive: true });
    writeFileSync(join(dir, "modules/slack/workspaces.json"), JSON.stringify({ bot: "T1", workspaces: { T1: JSON.parse(token()), T2: JSON.parse(token()) } }));
    writeFileSync(join(dir, "modules/google/google_oauth.json"), JSON.stringify({ client_id: "c", primary: "a@x.test", accounts: { "a@x.test": { refresh_token: "r1", scopes: [] }, "b@x.test": { refresh_token: "r2", scopes: [] } } }));
    const ev = (seq: number, connection: string, resource: string, data: Record<string, unknown> = {}) =>
      i.mini.insert(KERNEL_EVENTS, "events", { seq, connection, resource, id: `e${seq}`, object: `e${seq}`, kind: "message", author: "U1", bot: 0, held: 0, release: "", body: JSON.stringify({ resource, id: `e${seq}`, kind: "message", text: "hi", author: "U1", data }), at: Date.now() - 60_000 });
    ev(100, "slack", "C1");
    ev(101, "slack", "C2", { team: "T2" });
    ev(102, "google_workspace", "a@x.test");
    ev(103, "google_workspace", "b@x.test:someone@y.test");
    await i.w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'slack', 'slack', 'src_slack', now()), ($1, 'gmail', 'google', 'src_gmail', now()) on conflict do nothing", [i.w.ws]);
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", {
      now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["events"], legacyVault: dir, vault: i.vault,
      connections: { attesting: { source: "test", account: "acct" }, slack: { source: "slack", account: "default" }, google_workspace: { source: "gmail", account: "default" } },
    });
    const rows = await i.q("select body->>'id' as id, body->>'account' as account from events.log where workspace_id = $1 and body->>'id' like 'e1%' order by 1", [i.w.ws]);
    expect(rows).toEqual([
      { id: "e100", account: "default" },
      { id: "e101", account: "t2" },
      { id: "e102", account: "default" },
      { id: "e103", account: "b-x.test" },
    ]);
  });
});

describe("Slack against the release's own manifest", () => {
  test("legacy's sign-ins, bot token and app-level token carry, bound as the live Slack module (Socket Mode, a borrowing slack_user) reads them", async () => {
    open = await importedWorld();
    const i = open;
    const real = manifestOf(readFileSync(new URL("../../modules/slack/manifest.yaml", import.meta.url), "utf8"));
    const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
    mkdirSync(join(dir, "modules/slack"), { recursive: true });
    writeFileSync(join(dir, "modules/slack/workspaces.json"), JSON.stringify({ bot: "T1", primary: "T1", workspaces: { T1: JSON.parse(token({ endpoint: "https://mcp.slack.com/mcp" })) } }));
    writeFileSync(join(dir, "slack_live_bot_token"), `xoxb-${"1".repeat(24)}-${SECRET}\n`);
    writeFileSync(join(dir, "slack_live_app_token"), `xapp-${"1".repeat(24)}-${SECRET}\n`);
    writeFileSync(join(dir, "slack_client_id"), "123.456\n");
    const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [real] });
    await importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
    expect(await i.q("select connection, account from core.connection_accounts where connection like 'slack%' order by 1, 2")).toEqual([
      { connection: "slack", account: "default" },
      { connection: "slack_bot", account: "default" },
    ]);
    // Socket Mode's key is carried under the new secret's name, so the listen opens with no paste.
    expect(i.vault.get("secrets/slack/slack_live_app_token")).toBe(`xapp-${"1".repeat(24)}-${SECRET}`);
    expect(await i.q("select ref from cutover.report where kind = 'connection'")).toEqual([]);
    // Bound to the destination of slack and of slack_user, which borrows it: nothing to connect again.
    const states = await credentialsCheck({ ws: i.w.ws, store: i.w.core.store, vault: i.vault, credentials: port, now: () => new Date() });
    expect(states.filter((x) => x.problem)).toEqual([]);
    expect(states.map((x) => `${x.connection}/${x.account}`).sort()).toEqual(["slack/default", "slack_bot/default"]);
  });
});

// A lender whose sign-in one borrowing connection sends, as `slack_user` borrows `slack`.
function borrowing(o: { hosts?: string[]; second?: boolean; lendingUrl?: string } = {}) {
  const hosts = o.hosts ? `\n    hosts: [${o.hosts.map((h) => `"${h}"`).join(", ")}]` : "";
  return manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: borrowing
title: Borrowing
description: test
connections:
  slack:
    transport: { kind: mcp, url: "${o.lendingUrl ?? "https://mcp.example/mcp"}", auth: { oauth: { register: preregistered, client: { id_secret: lending_id }, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
    accounts: many
  slack_user:
    transport: { kind: http, base: "https://api.example", auth: { credential: slack } }
    tools: { read: [], write: [], destructive: [] }
    accounts: many${hosts}${o.second ? `
  slack_user_too:
    transport: { kind: http, base: "https://other.example/api", auth: { credential: slack } }
    tools: { read: [], write: [], destructive: [] }
    accounts: many` : ""}
`);
}

describe("a saved sign-in whose borrowing connections move", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
  });
  const fresh = async () => {
    const w = await world();
    closers.push(() => w.close());
    return { w, vault: fullVault() };
  };
  const borrowed = (w: Awaited<ReturnType<typeof fresh>>["w"]) => `${connectionDir(w.ws, "slack")}/default.json`;
  const save = (port: Awaited<ReturnType<typeof credentialsPort>>) =>
    port.put("slack", "default", { access_token: "at-lending", refresh_token: "rt-lending", expires_at: FAR, client_id: "c1", token_endpoint: "https://t.example/token" });

  test("a revision that adds a borrower's declared host asks for a sign-in instead of sending the saved grant there", async () => {
    const { w, vault } = await fresh();
    const port = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [borrowing()] });
    await save(port);
    const widened = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [borrowing({ hosts: ["api.example"] })] });
    expect(await widened.get("slack")).toBeUndefined();
    expect(await widened.unbound("slack")).toBe(true);
    // A saved token whose borrower fingerprint is folded into the lender's tenant.
    const legacy = createHash("sha256").update(JSON.stringify(["", [["slack_user", "https://api.example", ""]]])).digest("hex");
    const token = JSON.parse(vault.get(borrowed(w)) ?? "null");
    vault.put(borrowed(w), JSON.stringify({ ...token, tenant: legacy, borrowers: undefined }));
    // A folded hash cannot prove only a host moved, so it is not reused for the widened destination either.
    expect(await widened.get("slack")).toBeUndefined();
    expect(await widened.unbound("slack")).toBe(true);
  });

  test("a new borrower destination, or a changed lender address, still asks for a sign-in", async () => {
    const { w, vault } = await fresh();
    const one = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [borrowing()] });
    await save(one);
    const added = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [borrowing({ second: true })] });
    expect(await added.get("slack")).toBeUndefined();
    expect(await added.unbound("slack")).toBe(true);
    const elsewhere = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [borrowing({ lendingUrl: "https://other.example/mcp" })] });
    expect(await elsewhere.get("slack")).toBeUndefined();
    expect(await elsewhere.unbound("slack")).toBe(true);
  });

  test("a token saved under the folded hash is restamped to the current shape when it is read", async () => {
    const { w, vault } = await fresh();
    const port = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [borrowing()] });
    await save(port);
    const legacy = createHash("sha256").update(JSON.stringify(["", [["slack_user", "https://api.example", ""]]])).digest("hex");
    const token = JSON.parse(vault.get(borrowed(w)) ?? "null");
    vault.put(borrowed(w), JSON.stringify({ ...token, tenant: legacy, borrowers: undefined }));
    const same = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [borrowing()] });
    expect(await same.get("slack")).toMatchObject({ value: "at-lending" });
    const migrated = JSON.parse(vault.get(borrowed(w)) ?? "null");
    expect(migrated.borrowers).toBe(same.binding("slack").borrowers);
    expect(migrated.tenant).toBeUndefined();
  });
});

describe("the connections map", () => {
  test("is derived from the manifests: the summoning source, `default` for a sign-in, `local` for a worker, an override wins", async () => {
    const m = new Map([
      ["google", manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: google
title: G
description: t
connections:
  google_workspace:
    transport: { kind: http, base: "https://g.example", auth: { oauth: { register: preregistered, client: { id_secret: google_client_id }, scopes: { always: [] }, resource: false, endpoints: { authorize: "https://a.example", token: "https://t.example" } } } }
    tools: { read: [r], write: [], destructive: [] }
sources:
  docs: { connection: google_workspace, reads: [r] }
  gmail: { connection: google_workspace, reads: [r], summon: {} }
`)],
      ["intake", manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: intake
title: I
description: t
connections:
  intake:
    transport: { kind: worker }
    tools: { read: [], write: [], destructive: [] }
`)],
    ]);
    open = await importedWorld();
    const { map, missing } = await connectionsFor(open.src.root, m, { attesting: { source: "test", account: "acct" } });
    expect(map).toEqual({ attesting: { source: "test", account: "acct" } });
    expect(missing).toEqual([]);
    const { deriveConnections } = await import("../../src/cutover/index.ts");
    expect(deriveConnections(m, ["google_workspace", "intake", "gone"])).toEqual({
      map: { google_workspace: { source: "gmail", account: "default" }, intake: { source: "intake", account: "local" } },
      missing: [{ connection: "gone", why: "no module of the new core declares this connection" }],
    });
  });
});
