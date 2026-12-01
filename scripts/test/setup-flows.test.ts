import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile, moduleReads, modulePages, organisations } from "../modules.ts";
import { HOSTED_JSON, MANIFESTS_JSON, hosted, hostedCommand, hostedJson, manifestsJson, manifests } from "../slack-manifest.ts";
import { HOSTED_BOT_SCOPES, HOSTED_USER_SCOPES, TOOL_SCOPES } from "../../modules/slack/connections/slack-mcp/src/scopes.ts";

const mods = join(dirname(fileURLToPath(import.meta.url)), "fixtures/mods");
const inst = (modules) => {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core", ...modules], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com" } }));
  mkdirSync(join(dir, "agents"));
  return dir;
};

test("setup flows compile with their module and refuse undeclared secrets", () => {
  const out = compile(mods, inst(["flowok"]));
  const [flow] = out.points.board.setup_flows;
  assert.equal(flow.module, "flowok");
  assert.deepEqual(flow.fields, [{ secret: "flowok_bot_token", label: "Bot token", pattern: "^[0-9]+$", help: "Digits only." }]);
  // The kernel pairs for the board (/v1/signin/flowok/pair) with the generated pair token; the board mounts no key.
  assert.ok(out.generatedSecrets.includes("flowok_pair_token"));
  assert.deepEqual(out.kernelModules.modules.flowok.signin.pair, { url: new URL(flow.pair_url).origin, auth_secret: "flowok_pair_token" });
  assert.ok(!(out.compose.services.board?.secrets ?? []).includes("flowok_pair_token"));
  assert.throws(() => compile(mods, inst(["flowbad"])), /names a secret without setup/);
});

test("a map secret's declared fields reach the kernel's setup entry (a key field's own cap)", () => {
  const out = compile(mods, inst(["mapok"]));
  const entry = out.kernelModules.setup.find((f: { secret: string }) => f.secret === "mapok_keys");
  assert.deepEqual(entry.fields, [{ name: "label", kind: "text" }, { name: "private_key", kind: "key", maxLength: 4096 }, { name: "passphrase", kind: "password" }]);
  // Two of a module's pages may declare the same secret only with one field table: the kernel takes one per secret.
  assert.throws(() => compile(mods, inst(["mapdup"])), /secret_maps mapdup_keys is declared again with other fields/);
  // A secret no page declares carries none: its kernel cap stays 300.
  const plain = compile(mods, inst(["flowok"])).kernelModules.setup.find((f: { secret: string }) => f.secret === "flowok_bot_token");
  assert.equal(plain.fields, undefined);
});

test("organisations: listed clients reach the board for enabled modules, and only public client values are accepted", () => {
  assert.deepEqual(compile(mods, inst(["flowok"])).points.board.organisations, [{ id: "acme", name: "Acme", domains: ["acme.example.com"], clients: [{ module: "flowok", secret: "flowok_client_id", value: "1234.5678" }] }]);
  assert.equal(compile(mods, inst(["flowadv"])).points.board.organisations, undefined);
  const defs = { m: { secrets: { provided: [{ name: "m_client_id", setup: { label: "Id", pattern: "^[0-9]+$", public_client: true } }, { name: "m_bot_token", setup: { label: "Bot", pattern: "^.+$" } }] } } };
  const org = (clients) => [{ id: "acme", name: "Acme", domains: ["acme.example.com"], clients }];
  assert.throws(() => organisations(org({ m_bot_token: "xoxb" }), defs, defs), /not a module secret marked public_client/);
  assert.throws(() => organisations(org({ m_client_id: "abc" }), defs, defs), /doesn't fit its pattern/);
  assert.deepEqual(organisations(org({ m_client_id: "42" }), defs, {}), []);
  assert.equal(organisations([{ ...org({ m_client_id: "42" })[0], note: "A client ID is public." }], defs, defs)[0].note, undefined);
  assert.throws(() => organisations([{ ...org({ m_client_id: "42" })[0], note: "x".repeat(501) }], defs, defs), /note is a text/);
  assert.throws(() => organisations([{ ...org({ m_client_id: "42" })[0], secrets: {} }], defs, defs), /unknown secrets/);
});

test("slack-live sends the manifest in slack-app-manifest.yml (node scripts/slack-manifest.ts --write)", () => {
  assert.equal(readFileSync(MANIFESTS_JSON, "utf8"), manifestsJson());
});

test("the hosted manifest is the advanced one over HTTP (node scripts/slack-manifest.ts --write)", () => {
  assert.equal(readFileSync(HOSTED_JSON, "utf8"), hostedJson());
  const h = hosted() as any, a = manifests().advanced as any;
  // Same scopes, bot and events as the advanced app; only the transport and the install's return differ.
  assert.deepEqual(h.oauth_config.scopes, a.oauth_config.scopes);
  assert.deepEqual(h.settings.event_subscriptions.bot_events, a.settings.event_subscriptions.bot_events);
  assert.equal(h.settings.socket_mode_enabled, false);
  assert.equal(h.settings.token_rotation_enabled, false);
  const urls = [h.settings.event_subscriptions.request_url, h.settings.interactivity.request_url, ...h.features.slash_commands.map((c: any) => c.url)];
  assert.deepEqual([...new Set(urls)], ["https://{{domain}}/slack/events"]);
  assert.deepEqual(h.oauth_config.redirect_urls, ["https://{{domain}}/slack/callback"]);
  // The one-click Connect asks exactly the manifest's bot scopes (slack-mcp src/scopes.ts).
  assert.deepEqual([...HOSTED_BOT_SCOPES].sort(), [...h.oauth_config.scopes.bot].sort());
  // ...and offers only the user scopes it declares (a scope the instance's app doesn't list would make Slack refuse the grant).
  assert.deepEqual([...HOSTED_USER_SCOPES].sort(), [...h.oauth_config.scopes.user].sort());
});

test("the hosted slash command is the same for the placeholder and for the slug it is filled with, cut to Slack's budget", () => {
  const slug = "north-america-customer-support"; // 29 characters: too long for /aiden- inside Slack's 32
  const rendered = hostedCommand();
  assert.match(rendered, /^\/aiden-\{\{slug\}\}$/);
  // A literal longer than the budget is cut exactly as the filled placeholder would be (25 characters), so slack-live's ownCommand,
  // which cuts its INSTANCE_NAME the same way, names the command the app was made with.
  assert.equal(hostedCommand(slug), `/aiden-${slug.slice(0, 25)}`);
  assert.ok(hostedCommand(slug).length <= 32);
  assert.equal(hostedCommand("Acme HQ").length > 0, true);
  assert.equal(hostedCommand(""), "/aiden");
});

test("the basic Slack app declares the user scope of every write tool it grants, and advanced stays a superset", () => {
  const { basic, advanced } = manifests();
  const user = (m: typeof basic) => new Set(((m.oauth_config as { scopes?: { user?: string[] } }).scopes?.user ?? []));
  const bot = (m: typeof basic) => new Set(((m.oauth_config as { scopes?: { bot?: string[] } }).scopes?.bot ?? []));
  const module = YAML.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "modules", "slack", "module.yaml"), "utf8"));
  const slack = module.connections.slack.tools;
  const grants: string[] = slack.write ?? [];
  // Every plain write the connection grants must be declared in basic: Slack refuses any scope the app doesn't list, so an
  // undeclared one can never be requested on Connect and Slack never lists the tool (the draft tool went missing this way).
  // Destructive tools are not covered: their scopes are added by hand on the app, not pre-selected.
  for (const tool of grants) {
    const scope = TOOL_SCOPES[tool];
    if (scope) assert.ok(user(basic).has(scope), `basic must declare ${scope}, the user scope ${tool} needs`);
  }
  assert.ok(user(basic).has(TOOL_SCOPES.slack_send_message_draft!));
  // The draft tool is the one plain write basic needs; declaring it is not granting it (Connect pre-selects reads only).
  assert.ok(!bot(basic).size, "basic declares no bot scopes");
  for (const scope of user(basic)) assert.ok(user(advanced).has(scope), `advanced must keep ${scope}`);
  for (const scope of ["chat:write", "chat:write.public", "chat:write.customize"]) assert.ok(bot(advanced).has(scope), `advanced must keep bot ${scope}`);
  assert.ok(grants.includes("slack_send_message_draft"));
});

test("board.pages: a module's Fleet page compiles onto its own connection, and a destructive view tool is refused", () => {
  const out = compile(mods, inst(["pageok"]));
  assert.deepEqual(out.points.board.pages, [{ id: "notes", title: "Notes", icon: "list", order: 10, connection: "pageok_mcp", view: "ui://pageok/page", tools: ["pageok_notes", "pageok_configure"], module: "pageok" }]);
  assert.deepEqual(out.connections.pageok_mcp.views, { "ui://pageok/page": ["pageok_notes", "pageok_configure"], "read:notes_today": ["pageok_notes"] });
  const conns = () => ({ pageok_mcp: { module: "pageok", tools: { read: ["pageok_notes"], write: [], destructive: ["pageok_wipe"] } } });
  const page = { id: "notes", module: "pageok", connection: "pageok_mcp", view: "ui://pageok/page", tools: ["pageok_notes"], settings: ["mine", "other"] };
  assert.throws(() => modulePages([page], conns(), {}, (_m, k) => k === "mine"), /setting other isn't declared by pageok or a module it requires/);
  assert.doesNotThrow(() => modulePages([{ ...page, view: "ui://pageok/page2" }], conns(), {}, () => true));
  // secret_maps: the module's own `setup:` secret, keys from one of its own settings.
  const mapped = (m: object) => [{ ...page, settings: [], secret_maps: [{ secret: "pageok_logins", keys_from: "targets.apps[].name", fields: [{ name: "user", label: "User", kind: "text" }], ...m }] }];
  const own = { setting: (_m: string, k: string) => k === "targets", secret: (_m: string, n: string) => n === "pageok_logins" };
  assert.doesNotThrow(() => modulePages(mapped({}), conns(), {}, () => true, own));
  assert.throws(() => modulePages(mapped({ secret: "other_secret" }), conns(), {}, () => true, own), /secret_maps other_secret isn't a `setup:` secret of pageok/);
  assert.throws(() => modulePages(mapped({ keys_from: "elsewhere.apps[].name" }), conns(), {}, () => true, own), /keys_from elsewhere.apps\[\].name isn't a setting of pageok/);
  assert.throws(() => modulePages([{ id: "notes", module: "pageok", connection: "pageok_mcp", view: "ui://pageok/page", tools: ["pageok_wipe"] }], conns()), /pageok_wipe isn't a read or write tool/);
  assert.throws(() => modulePages([{ id: "notes", module: "pageok", connection: "pageok_mcp", view: "ui://pageok/page", tools: ["pageok_configure"] }], { pageok_mcp: { module: "pageok", tools: { read: [], write: ["pageok_configure"], destructive: [] } } }, { "pageok.set": { tools: ["pageok_mcp.pageok_configure"] } }), /is write kind pageok.set's/);
});

test("board.reads: a read compiles onto its connection's views as read:<id>; a write tool is refused", () => {
  const conns = () => ({ pageok_mcp: { module: "pageok", tools: { read: ["pageok_notes"], write: ["pageok_configure"], destructive: [] } } });
  const c = conns();
  moduleReads([{ id: "x", module: "pageok", connection: "pageok_mcp", tool: "pageok_notes" }], c);
  assert.deepEqual(c.pageok_mcp.views, { "read:x": ["pageok_notes"] });
  assert.throws(() => moduleReads([{ id: "x", module: "pageok", connection: "pageok_mcp", tool: "pageok_configure" }], conns()), /board.reads x: pageok_configure isn't a read tool/);
  assert.throws(() => moduleReads([{ id: "x", module: "other", connection: "pageok_mcp", tool: "pageok_notes" }], conns()), /isn't one of its own/);
});

test("board.reach: a module's ways to reach an agent compile from its own settings ({agent} lists) and its own setup secret", () => {
  const dir = inst(["reachok"]);
  const y = YAML.parse(readFileSync(join(dir, "instance.yaml"), "utf8"));
  y.settings.reachok_agent_apps = [{ agent: "aria" }];
  y.settings.reachok_agent_addresses = [{ agent: "aria", address: "abotley@example.com" }];
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify(y));
  const out = compile(mods, dir);
  assert.deepEqual(out.points.board.reach.map((x: { id: string; module: string }) => [x.id, x.module]), [["reachok-app", "reachok"], ["reachok-email", "reachok"]]);
  // The {agent} lists pass their pattern by their `entry` field: nothing is dropped for the default.
  assert.deepEqual(out.warnings.filter((w: string) => w.includes("reachok")), []);
  // A row names one of its module's own settings and setup secrets.
  const text = readFileSync(join(mods, "modules/reachok/module.yaml"), "utf8");
  const bad = (row: object) => {
    const m = mkdtempSync(join(tmpdir(), "mods-"));
    cpSync(mods, m, { recursive: true });
    writeFileSync(join(m, "modules/reachok/module.yaml"), `${text.slice(0, text.indexOf("contributes:"))}contributes:\n  board.reach:\n    - ${JSON.stringify({ id: "x", label: "X", kind: "app", setting: "reachok_agent_apps", ...row })}\n`);
    return () => compile(m, inst(["reachok"]));
  };
  assert.throws(bad({ setting: "nope" }), /board\.reach x: setting nope isn't one of its own settings/);
  assert.throws(bad({ secret_map: "nope" }), /board\.reach x: secret_map nope isn't a `setup:` secret of reachok/);
});
