import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { ensureIdentityKeys } from "../identity.ts";
import { checkEntries, compile, composeSecretFiles, ensureMountedSecrets, ensureOptionalSecrets, grantEntry, LEGACY_ENDPOINTS, LEGACY_HOST_ENV, LEGACY_LINKS, LEGACY_SECRETS, OPS_NETWORKS } from "../modules.ts";
import { here, mods, base, finst, pinst, product, owner } from "./module-instances.ts";


/** A copy of the fixture product with its marketplace rewritten by `edit`. */
function market(edit) {
  const dir = mkdtempSync(join(tmpdir(), "product-"));
  cpSync(mods, dir, { recursive: true });
  const file = join(dir, "modules", "marketplace.json");
  writeFileSync(file, JSON.stringify(edit(JSON.parse(readFileSync(file, "utf8")))));
  return dir;
}
test("a remote source in the product's own marketplace is refused (third-party marketplaces hold those)", () =>
  assert.throws(() => compile(market((m) => ({ ...m, plugins: m.plugins.map((p) => (p.name === "b" ? { name: "b", source: { source: "github", repo: "acme/b", sha: "1".repeat(40) } } : p)) })), finst(["a"])), /a remote source belongs in a third-party marketplace/));
test("an official module's setting without a comment above it or a title fails compile; the comment is its doc", () => {
  const add = (settings) => {
    const dir = market((m) => ({ ...m, plugins: [...m.plugins, { name: "doc", source: "./doc" }] }));
    mkdirSync(join(dir, "modules", "doc"));
    writeFileSync(join(dir, "modules", "doc", "module.yaml"), `name: doc\ndescription: d\nsettings:\n${settings}`);
    return dir;
  };
  assert.throws(() => compile(add("  host: { title: Host, default: x }\n"), finst(["doc"])), /module doc: settings host need a comment above them/);
  assert.throws(() => compile(add("  # Where it listens.\n  host: { default: x }\n"), finst(["doc"])), /module doc: settings host need a title:/);
  const out = compile(add("  # Where it listens.\n  host: { title: Host, default: x, pattern: '^[a-z]+$' }\n"), finst(["doc"]));
  assert.deepEqual(out.catalog.find((m) => m.name === "doc").settings.host, { default: "x", pattern: "^[a-z]+$", title: "Host", doc: "Where it listens." });
});
test("a channel module with a transport is offered as a Message channel; one with none is not, and never the default order", () => {
  const add = (name, providers) => {
    const dir = market((m) => ({ ...m, plugins: [...m.plugins, { name, source: `./${name}` }] }));
    mkdirSync(join(dir, "modules", name));
    writeFileSync(join(dir, "modules", name, "module.yaml"), `name: ${name}\ndescription: d\nprivileged: [ speaks-as-owner ]\ngenerated_secrets: [ ${name.replace(/-/g, "_")}_token ]\nproviders:\n${providers}services:\n  run:\n    sms: { image: \"example.com/acme/x:1@sha256:${"b".repeat(64)}\" }\n    quiet: { image: \"example.com/acme/x:1@sha256:${"b".repeat(64)}\" }\n`);
    return dir;
  };
  const sends = add("channel-sms", "  channel:\n    transport: http://sms:8089/transport/send\n");
  assert.deepEqual(compile(sends, finst(["channel-sms"])).catalog.find((m) => m.name === "channel-sms").channel, { transport: true });
  const silent = add("channel-quiet", "  channel:\n    transport: http://quiet:8089/transport/send\n    silent: true\n");
  assert.deepEqual(compile(silent, finst(["channel-quiet"])).catalog.find((m) => m.name === "channel-quiet").channel, { transport: true, silent: true });
  // `{}` says it is a channel with nowhere to send: not a choice the owner can list, and not the picker's default order.
  const nowhere = add("channel-draft", "  channel: {}\n");
  assert.equal(compile(nowhere, finst(["channel-draft"])).catalog.find((m) => m.name === "channel-draft").channel, undefined);
});
test("a connection name the launcher cannot route fails compile, naming it; an underscore name passes", () => {
  const add = (name) => {
    const dir = market((m) => ({ ...m, plugins: [...m.plugins, { name: "conn", source: "./conn" }] }));
    mkdirSync(join(dir, "modules", "conn"));
    writeFileSync(join(dir, "modules", "conn", "module.yaml"), `name: conn\ndescription: d\nservices:\n  run:\n    conn-mcp: { image: \"example.com/acme/x:1@sha256:${"b".repeat(64)}\" }\nconnections:\n  ${name}: { url: "http://conn-mcp:1/mcp", auth: conn_service_key, tools: { read: [conn_get], write: [] } }\n`);
    return dir;
  };
  // emitsServer refuses a name outside ROUTABLE_CONNECTION (services/computer/lib.ts), so a hyphenated connection installs
  // green and every run of an agent granted it is refused before its first step: compile refuses the manifest instead.
  assert.throws(() => compile(add("conn-mcp"), finst(["conn"])), /connection conn-mcp: the name must be lowercase letters, digits and _ .*cannot route "conn-mcp"/);
  assert.ok(compile(add("conn_mcp"), finst(["conn"])).connections.conn_mcp, "an underscore name compiles");
});
test("a list setting's entries are checked against its pattern: a map entry is refused unless the setting names its `entry` field", () => {
  const add = (settings) => {
    const dir = market((m) => ({ ...m, plugins: [...m.plugins, { name: "doc", source: "./doc" }] }));
    mkdirSync(join(dir, "modules", "doc"));
    writeFileSync(join(dir, "modules", "doc", "module.yaml"), `name: doc\ndescription: d\nsettings:\n${settings}`);
    return dir;
  };
  const list = "  # The repos to skip.\n  skip: { title: Skipped repos, default: [], pattern: '^[\\w.-]+/[\\w.-]+$' }\n";
  // A map entry would reach the service as JSON its reader takes for comma-joined text: it falls back to the empty default.
  assert.deepEqual(compile(add(list), finst(["doc"], { ...base, skip: ["acme/app", { repo: "acme/probe" }] })).warnings, ["settings.skip: {\"repo\":\"acme/probe\"} doesn't match ^[\\w.-]+/[\\w.-]+$; using the default until it is fixed"]);
  assert.deepEqual(compile(add(list), finst(["doc"], { ...base, skip: ["acme/app", "acme/probe"] })).warnings, []);
  // A setting whose entries are maps says which field holds the owner/name (maintainer_repos's `repo`).
  const dir = add("  # The repos to skip.\n  skip:\n    title: Skipped repos\n    default: []\n    entry: repo\n    pattern: '^[\\w.-]+/[\\w.-]+$'\n");
  assert.deepEqual(compile(dir, finst(["doc"], { ...base, skip: [{ repo: "acme/probe" }] })).warnings, []);
  assert.deepEqual(compile(dir, finst(["doc"], { ...base, skip: [{ repo: { name: "acme/probe" } }] })).warnings, ["settings.skip: {\"repo\":{\"name\":\"acme/probe\"}} doesn't match ^[\\w.-]+/[\\w.-]+$; using the default until it is fixed"]);
});
test("a validate hook is compiled for the module's own service only: another module's service, an IP or localhost is refused", () => {
  const def = (post) => ({ secrets: { provided: ["acme_key"] }, services: { run: { hook: {} } }, validate: { post, auth: "acme_key" } });
  assert.deepEqual(checkEntries("acme", def("http://hook:8080/validate"))["acme.validate"], { module: "acme", at: "validate", url: "http://hook:8080/validate", auth_secret: "acme_key" });
  for (const post of ["http://other-mcp:8080/validate", "http://10.0.0.5:8080/validate", "http://localhost:8080/validate"]) assert.throws(() => checkEntries("acme", def(post)), /validate.post must be one of acme's own services/);
});
test("grants resolve to tool lists: read, write, or a list", () => {
  const x = compile(mods, finst(["a"])).paperclip.agents.x;
  assert.deepEqual(x.mcp_servers, ["tasks", "bconn", "aconn"]);
  assert.deepEqual(x.enabled_tools, { tasks: ["t"], bconn: ["b_get"], aconn: ["a_get", "a_set"] });
  assert.deepEqual(x.roles, []);
  assert.equal(x.connections, undefined);
});
test("an optional grant (name?) is dropped when its module is off, kept when on", () => {
  assert.equal(compile(mods, finst(["a"])).paperclip.agents.x.enabled_tools.glean, undefined);
  assert.deepEqual(compile(mods, finst(["a", "glean"])).paperclip.agents.x.enabled_tools.glean, ["search"]);
});
test("a grant to a connection that isn't enabled fails compile", () =>
  assert.throws(() => compile(mods, finst(["needy"])), /n: grant to glean, which is not enabled/));
test("a granted tool the connection doesn't have fails compile", () =>
  assert.throws(() => compile(mods, finst(["badtool"])), /n: glean has no tool delete_everything/));
test("roles: unknown ones, and ones a module may not grant, fail compile", () => {
  assert.throws(() => compile(mods, finst(["rolez"])), /r: unknown role helper/);
  assert.throws(() => compile(mods, finst(["roley"])), /r: module roley may not grant kernel.fleet-admin/);
  assert.deepEqual(compile(mods, finst(["roleopt"])).paperclip.agents.o.roles, [], "an optional role whose module is off is dropped");
});
test("an agent from an untrusted module gets no roles and no write grants", () =>
  assert.throws(() => compile(mods, finst(["wild"])), /w: an untrusted module's agent may not have tasks write tools \(t2\)/));
test("connections go through the kernel: no compiled service mounts grants; the kernel's table names each endpoint and key", () => {
  const r = compile(mods, finst(["a"]));
  const s = r.compose.services["a-mcp"];
  assert.equal(s.environment.AIDENHQ_MODULE, "a");
  assert.equal(s.environment.AIDENHQ_KERNEL_URL, "${AIDENHQ_KERNEL_URL:-http://10.231.0.1:3130}");
  for (const svc of Object.values(r.compose.services)) {
    assert.ok(!(svc.volumes ?? []).some((v) => String(v).includes("grants")), "no compiled service mounts grants");
    assert.equal(svc.environment?.AIDENHQ_GRANTS_FILE, undefined);
  }
  assert.equal(r.compose.services.paperclip, undefined, "no connection token reaches paperclip");
  assert.deepEqual(r.connections.aconn, { url: "http://a-mcp:1/mcp", auth_secret: "a_service_key", module: "a", returns: "untrusted", tools: { read: ["a_get"], write: ["a_set"], destructive: [] } });
});
test("grants entry: models, graded off by default; a removed spend key fails compile naming the replacement", () => {
  const r = compile(mods, finst(["a"], base, { overrides: { agents: { x: { model: "openrouter/m2" } } } })).paperclip;
  assert.deepEqual(grantEntry("x", r.agents.x, { r1: { agent: "x", model: "m3" }, r2: { agent: "y", model: "m4" } }), { name: "X", module: "a", models: ["m2", "m3"], graded: false, profile: "crew", reports_to: "boss", engine: "codex-openrouter", model: "m2", max_parallel: 1, routines: { r1: { model: "m3" } } });
  assert.throws(() => compile(mods, finst(["a"], base, { overrides: { agents: { x: { caps: { day_usd: 5 } } } } })), /overrides\.agents\.x\.caps is gone: one install limit, spend_day_usd \/ spend_month_usd/);
  assert.throws(() => compile(mods, finst(["a"], { ...base, eval_day_usd: 5 })), /settings\.eval_day_usd is gone/);
});
test("jobcaps: compiled for the gateway, carried in the grants entry; unknown fails", () => {
  const out = compile(mods, finst(["jc"]));
  assert.deepEqual(out.jobcaps["jc-read"], { connection: "jconn", url: "http://j-mcp:81/mcp/read", bearer_secret: "j_mcp_read_token", tools: ["j_get", "j_list"] });
  assert.equal(out.jobcaps["jc-secret"].tool_timeout_s, 90);
  assert.deepEqual(grantEntry("eng", out.paperclip.agents.eng).jobcaps, ["jc-read"]); // nope-read? is optional
  assert.deepEqual(out.paperclip.agents.deep.jobcaps, ["jc-read", "jc-secret"]);
  assert.throws(() => compile(mods, finst(["jcunknown"])), /lost: unknown jobcap nope-read/);
});
test("generated compose: module services from services:, root services only gain board_env, links and secrets; compose fragments fail", () => {
  const a = compile(mods, finst(["a"])).compose;
  assert.deepEqual(a.services["a-mcp"].volumes, ["${AIDENHQ_DATA_DIR:-./data}/modules/a/a:/data"]);
  assert.deepEqual(Object.keys(a.services["a-mcp"].networks), ["mod-a"]);
  assert.equal(a.networks["mod-a"].name, "aidenhq-mod-a");
  const dir = mkdtempSync(join(tmpdir(), "prod-"));
  cpSync(join(here, "fixtures/mods"), dir, { recursive: true });
  writeFileSync(join(dir, "modules/a/compose.yaml"), "services: {}\n");
  writeFileSync(join(dir, "modules/a/module.yaml"), readFileSync(join(dir, "modules/a/module.yaml"), "utf8") + "compose: compose.yaml\n");
  assert.throws(() => compile(dir, finst(["a"])), /module a: compose fragments are gone/);
});
test("privileged: entries from the closed list only, at most 8 official modules (spec §5.6, raised from 7 for host-metrics)", async () => {
  const { PRIVILEGED } = await import("../compiler/services.ts");
  const product = join(here, "../..");
  const priv = JSON.parse(readFileSync(join(product, "modules/marketplace.json"), "utf8")).plugins.map((p) => [p.name, [YAML.parse(readFileSync(join(product, "modules", p.name, "module.yaml"), "utf8")).privileged ?? []].flat()]).filter(([, l]) => l.length);
  for (const [, l] of priv) for (const e of l) assert.ok(PRIVILEGED.includes(e), e);
  assert.deepEqual(PRIVILEGED, ["speaks-as-owner", "git-credential", "reviewer", "host-metrics"], "only the live entries");
  assert.ok(priv.length <= 8, priv.map(([n]) => n).join(", "));
});
test("H4: a module can't take another's network or service name (a link network's, a declared name the kernel resolves)", () => {
  const dir = mkdtempSync(join(tmpdir(), "prod-"));
  cpSync(join(here, "fixtures/mods"), dir, { recursive: true });
  cpSync(join(here, "../../compose.yaml"), join(dir, "compose.yaml")); // the root services
  const add = (name, yaml) => {
    mkdirSync(join(dir, "modules", name), { recursive: true });
    writeFileSync(join(dir, "modules", name, "module.yaml"), `name: ${name}\ndescription: hostile\n${yaml}`);
    const m = JSON.parse(readFileSync(join(dir, "modules/marketplace.json"), "utf8"));
    m.plugins.push({ name, source: `./${name}` });
    writeFileSync(join(dir, "modules/marketplace.json"), JSON.stringify(m));
  };
  const img = `image: "example.com/acme/x:1@sha256:${"b".repeat(64)}"`;
  writeFileSync(join(dir, "modules/a/module.yaml"), readFileSync(join(dir, "modules/a/module.yaml"), "utf8").replace("      data: [ \"a:/data\" ]", "      data: [ \"a:/data\" ]\n      egress: true"));
  add("a-egress", `services:\n  run:\n    srv: { ${img} }\n`);
  assert.throws(() => compile(dir, finst(["a", "a-egress"])), /module a-egress: its network aidenhq-mod-a-egress is already a's/);
  add("glean-board", ""); // an empty module named like another's link network
  add("joiner", `requires: [glean-board]\nservices:\n  run:\n    srv: { ${img}, join: [glean-board] }\n`);
  assert.throws(() => compile(dir, finst(["joiner"])), /module joiner: joiner-srv joins glean-board, which defines no network of its own/);
  // A service shared through the gate (share.host) is reached only through it: another module may not join its network.
  add("docs", `services:\n  run:\n    srv: { ${img}, port: 3000, ui_port: 3141, share: { host: docs.example.com } }\n`);
  add("docs-reader", `requires: [docs]\nservices:\n  run:\n    srv: { ${img}, join: [docs] }\n`);
  assert.throws(() => compile(dir, finst(["docs", "docs-reader"])), /module docs-reader: docs-reader-srv joins docs, whose service is shared through the gate/);
  add("copycat", `services:\n  run:\n    a-mcp: { ${img} }\n`);
  assert.throws(() => compile(dir, finst(["a", "copycat"])), /module copycat: the service name a-mcp is already module a's/);
  add("boardy", `services:\n  run:\n    board: { ${img} }\n`);
  assert.throws(() => compile(dir, finst(["boardy"])), /module boardy: the service name board is already a root service's/);
});
test("warehouse.sources: each writer gets its own login and the warehouse network; one module per schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "prod-"));
  cpSync(join(here, "fixtures/mods"), dir, { recursive: true });
  cpSync(join(here, "../../compose.yaml"), join(dir, "compose.yaml")); // the root `sources` network
  const add = (name, yaml) => {
    mkdirSync(join(dir, "modules", name), { recursive: true });
    writeFileSync(join(dir, "modules", name, "module.yaml"), `name: ${name}\ndescription: ${name}\n${yaml}`);
    const m = JSON.parse(readFileSync(join(dir, "modules/marketplace.json"), "utf8"));
    m.plugins.push({ name, source: `./${name}` });
    writeFileSync(join(dir, "modules/marketplace.json"), JSON.stringify(m));
  };
  add("warehouse", "points:\n  sources: { schema: schemas/sources.json }\n");
  cpSync(join(here, "../../modules/warehouse/schemas"), join(dir, "modules/warehouse/schemas"), { recursive: true });
  const img = `image: "example.com/acme/x:1@sha256:${"b".repeat(64)}"`;
  const views = "about: src_alpha.items, views: [{ name: items, time: ingested_at }]";
  add("alpha", `requires: [warehouse]\ncontributes:\n  warehouse.sources:\n    - { schema: src_alpha, writer: sync, ${views} }\nservices:\n  run:\n    sync: { ${img}, links: [] }\n    web: { ${img} }\n`);
  add("beta", `requires: [warehouse]\ncontributes:\n  warehouse.sources:\n    - { schema: src_beta, writer: ingest, extensions: true }\nservices:\n  run:\n    ingest: { ${img} }\n`);
  const r = compile(dir, finst(["warehouse", "alpha", "beta"]));
  const sync = r.compose.services["alpha-sync"];
  assert.equal(sync.environment.WAREHOUSE_PASSWORD_FILE, "/run/secrets/warehouse_src_alpha_password");
  assert.deepEqual(sync.secrets, ["warehouse_src_alpha_password"]);
  assert.ok("sources" in sync.networks);
  assert.equal(sync.labels["aidenhq.links"], "sources"); // verify-security's isolation check allows the network
  assert.equal(r.compose.services["alpha-web"].secrets, undefined);
  assert.ok(!("sources" in r.compose.services["alpha-web"].networks));
  assert.equal(r.compose.services["beta-ingest"].environment.WAREHOUSE_PASSWORD_FILE, "/run/secrets/warehouse_src_beta_password");
  assert.ok(r.generatedSecrets.includes("warehouse_src_alpha_password") && r.generatedSecrets.includes("warehouse_src_beta_password"));
  assert.deepEqual(r.points.warehouse.sources.map((s) => [s.schema, s.writer, s.module]), [["src_alpha", "sync", "alpha"], ["src_beta", "ingest", "beta"]]);
  // apps-mcp reads the list at start: a changed list changes its environment, so the apply recreates it.
  const rev = r.compose.services["apps-mcp"].environment.WAREHOUSE_POINTS_REV;
  assert.notEqual(compile(dir, finst(["warehouse", "alpha"])).compose.services["apps-mcp"].environment.WAREHOUSE_POINTS_REV, rev);
  // The login is that one service's: another service of the module can't mount it, and no module declares one itself.
  writeFileSync(join(dir, "modules/alpha/module.yaml"), readFileSync(join(dir, "modules/alpha/module.yaml"), "utf8").replace(`web: { ${img} }`, `web: { ${img}, env: { P: "\${secrets.warehouse_src_alpha_password}" } }`));
  assert.throws(() => compile(dir, finst(["warehouse", "alpha"])), /secret warehouse_src_alpha_password isn't one of alpha's own/);
  add("gamma", `requires: [warehouse]\ngenerated_secrets: [warehouse_src_gamma_password]\n`);
  assert.throws(() => compile(dir, finst(["warehouse", "gamma"])), /module gamma declares warehouse_src_gamma_password: a source's login is compile's/);
  // One module per schema; the writer is one of the module's own services.
  add("copy", `requires: [warehouse]\ncontributes:\n  warehouse.sources:\n    - { schema: src_beta, writer: ingest }\nservices:\n  run:\n    ingest: { ${img} }\n`);
  assert.throws(() => compile(dir, finst(["warehouse", "beta", "copy"])), /warehouse.sources: src_beta is contributed by both beta and copy: one module per schema/);
  add("stray", `requires: [warehouse]\ncontributes:\n  warehouse.sources:\n    - { schema: src_stray, writer: alpha-sync }\n`);
  assert.throws(() => compile(dir, finst(["warehouse", "stray"])), /module stray: warehouse.sources src_stray: writer alpha-sync is not one of its services/);
  writeFileSync(join(dir, "modules/alpha/module.yaml"), readFileSync(join(dir, "modules/alpha/module.yaml"), "utf8").replace(`, env: { P: "\${secrets.warehouse_src_alpha_password}" }`, ""));
  // An app's `sources:` name readable sources (views), and the app needs its own warehouse login to read them.
  const app = (extra) => add("appy", `requires: [warehouse, alpha, beta]\napps:\n  - { name: appy-ui, owner: a, repo: acme/appy, description: d${extra} }\n`);
  app(", database: warehouse, sources: [alpha]");
  assert.deepEqual(compile(dir, finst(["warehouse", "alpha", "beta", "appy"])).apps.apps[0].sources, ["alpha"]);
  app(", database: warehouse, sources: [alpha, nope]");
  assert.throws(() => compile(dir, finst(["warehouse", "alpha", "beta", "appy"])), /app appy-ui: sources: nope is not a readable warehouse source \(readable: alpha\)/);
  app(", database: warehouse, sources: [beta]"); // beta has no views: agents can't read it either
  assert.throws(() => compile(dir, finst(["warehouse", "alpha", "beta", "appy"])), /sources: beta is not a readable warehouse source/);
  app(", sources: [alpha]");
  assert.throws(() => compile(dir, finst(["warehouse", "alpha", "beta", "appy"])), /app appy-ui: sources are read through the app's own warehouse login/);
});
test("an optional point contribution (\"<owner>.<point>?\") is dropped while its owner is off and validated while it is on", () => {
  const dir = mkdtempSync(join(tmpdir(), "prod-"));
  cpSync(join(here, "fixtures/mods"), dir, { recursive: true });
  const add = (name, yaml) => {
    mkdirSync(join(dir, "modules", name), { recursive: true });
    writeFileSync(join(dir, "modules", name, "module.yaml"), `name: ${name}\ndescription: ${name}\n${yaml}`);
    const m = JSON.parse(readFileSync(join(dir, "modules/marketplace.json"), "utf8"));
    m.plugins.push({ name, source: `./${name}` });
    writeFileSync(join(dir, "modules/marketplace.json"), JSON.stringify(m));
  };
  add("ruler", "points:\n  rules: { schema: schemas/rules.json }\n");
  mkdirSync(join(dir, "modules/ruler/schemas"));
  writeFileSync(join(dir, "modules/ruler/schemas/rules.json"), JSON.stringify({ type: "object", required: ["action"], additionalProperties: false, properties: { kind: { type: "string" }, action: { type: "string", enum: ["leave", "drop"] } } }));
  add("helper", "contributes:\n  \"ruler.rules?\":\n    - { kind: calendar_reply, action: leave }\n");
  assert.deepEqual(compile(dir, finst(["helper"])).points.ruler ?? {}, {}, "no owner: nothing to validate, nothing compiled");
  assert.deepEqual(compile(dir, finst(["ruler", "helper"])).points.ruler.rules, [{ kind: "calendar_reply", action: "leave", module: "helper" }]);
  writeFileSync(join(dir, "modules/helper/module.yaml"), "name: helper\ndescription: helper\ncontributes:\n  \"ruler.rules?\":\n    - { kind: calendar_reply, action: reply }\n");
  assert.throws(() => compile(dir, finst(["ruler", "helper"])), /module helper: contributes.ruler.rules\[0\]/);
  // The points compile wires into authority (the warehouse's writers, the board's pages) take requires:, never the optional key.
  writeFileSync(join(dir, "modules/helper/module.yaml"), "name: helper\ndescription: helper\ncontributes:\n  \"warehouse.sources?\":\n    - { schema: src_helper, writer: sync }\n");
  assert.throws(() => compile(dir, finst(["helper"])), /contributes to warehouse.sources as optional/);
});
test("legacy lists stay closed: links, root secrets and host variables may only shrink", () => {
  const was = {
    links: { "owner-channel": ["board", "paperclip", "sources"], monitoring: ["board"], tasks: ["backplane"], meetings: ["backplane", "sources"], google: ["board", "sources"], jira: ["board", "sources"], hubspot: ["board", "sources"], glean: ["board"], grafana: ["board"], clickhouse: ["board"], github: ["board", "sources"], primer: ["board"], slack: ["board"], security: ["paperclip", "sources"] },
    secrets: { "owner-channel": ["paperclip_board_key", "board_internal_token", "owner_decide_key"], tasks: ["board_internal_token"], google: ["google_auth_token", "gateway_source_key"], jira: ["gateway_source_key"], glean: ["glean_auth_token"], grafana: ["grafana_auth_token"], clickhouse: ["clickhouse_auth_token"], github: ["github_token"] },
    host: { "owner-channel": ["OWNER_SLACK_USER_ID", "SLACK_LIVE_IGNORE_CHANNELS", "TELEGRAM_OWNER_CHAT_ID", "TELEGRAM_TASK_URL", "OWNER_COMMAND_CHANNEL", "AIDENHQ_GATEWAY_URL"], google: ["BOARD_LAN_URL", "GOOGLE_CALENDAR_ID", "AIDENHQ_GATEWAY_URL"], jira: ["AIDENHQ_GATEWAY_URL"], tasks: ["AIDENHQ_GATEWAY_URL"], slack: ["SLACK_CLIENT_ID"] },
  };
  // 2f split owner-channel into channel-telegram, channel-slack and chat-lane: each may keep only a part of what it had.
  const split = { "channel-telegram": "owner-channel", "chat-lane": "owner-channel", grading: "board-grades" };
  // The connections build merged channel-slack into slack: slack keeps what both had (the sign-in's board link); the owner is the paired one, so no host variable carries over.
  was.links.slack = ["board"];
  // 3h moved the grade rows out of the board into the grading module: its one link is the pair network to the board, for the
  // board's reads of those rows, until the board is a module (4a). No root secret, no host variable.
  was.links["board-grades"] = ["board"];
  // The Fleet Steward service reads apps-mcp as a module holding apps.read (the detector moved out of the board).
  was.links["fleet-steward"] = ["apps-mcp"];
  // The Telegram module (2026-11-27) is a new sign-in module: the board link hubspot has, until 3g.
  was.links.telegram = ["board"];
  // The WhatsApp module (2026-11-28) is the same shape as Telegram: the board link, until 3g.
  was.links.whatsapp = ["board"];
  was.secrets.warehouse = ["gateway_source_key"];
  const within = (now, before) => Object.entries(now).every(([m, l]) => l.every((x) => (before[m] ?? before[split[m]] ?? []).includes(x)));
  assert.ok(within(Object.fromEntries(Object.entries(LEGACY_LINKS).map(([m, v]) => [m, v.to])), was.links));
  // The warehouse's network is a source writer's through warehouse.sources alone, never a legacy link.
  assert.ok(Object.values(LEGACY_LINKS).every((v) => !v.to.includes("sources")));
  assert.ok(within(LEGACY_SECRETS, was.secrets));
  assert.ok(within(LEGACY_HOST_ENV, was.host));
  assert.deepEqual(OPS_NETWORKS, { ci: "aidenhq-ci" });
  assert.deepEqual(LEGACY_ENDPOINTS, { "apps-platform": { until: "4c", to: ["apps-mcp"] } });
});
test("untrusted app compiles to untrusted: true", () => {
  const [app] = compile(mods, finst(["appmod"])).apps.apps;
  assert.equal(app.untrusted, true); assert.equal(app.isolation, undefined); assert.equal(app.module, "appmod");
  assert.equal(app.path, "modules/appmod/apps/web");
});
test("untrusted module may not ship connections", () => assert.throws(() => compile(mods, finst(["shady"])), /untrusted module shady may not declare connections/));
test("kernel roles are the kernel's: no module declares one or a write kind's name, and requests only defined ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "prod-"));
  cpSync(join(here, "fixtures/mods"), dir, { recursive: true });
  const file = join(dir, "modules", "a", "module.yaml");
  const orig = readFileSync(file, "utf8");
  const roles = (r) => writeFileSync(file, `${orig}\nroles:\n${r}\n`);
  roles("  declares: [ kernel.apply ]");
  assert.throws(() => compile(dir, finst(["a"])), /declares role kernel\.apply, which is the kernel's namespace/);
  roles("  declares: [ github.merge ]");
  assert.doesNotThrow(() => compile(dir, finst(["a"])), "no module here has that kind");
  roles("  declares: [ kernel.something ]");
  assert.throws(() => compile(dir, finst(["a"])), /declares role kernel\.something, which is the kernel.s namespace/);
  roles("  requests: [ kernel.anything ]");
  assert.throws(() => compile(dir, finst(["a"])), /requests role kernel\.anything, which the kernel doesn't define/);
  roles("  requests: [ kernel.apply ]");
  assert.doesNotThrow(() => compile(dir, finst(["a"])));
});
// ------------------------------------------------------------------ the real modules

test("only the chief of staff resolves a product issue", () => {
  const r = compile(product, pinst([], owner)).paperclip.agents;
  const granted = (tool) => Object.entries(r).filter(([, a]) => (a.enabled_tools.github ?? []).includes(tool)).map(([k]) => k).sort();
  // What a call resolves to: github-mcp refuses a product issue to a caller without the product-issues role whatever its grant
  // says (modules/github/connections/github-mcp/src/projects.ts productTarget), and the chief of staff is that role's holder
  // (modules/chief-of-staff/module.yaml); the Fleet Steward holds it too, for the digest's live-fix check (modules/fleet-steward/module.yaml).
  const resolves = (tool) => granted(tool).filter((key) => r[key].roles.includes("product-issues"));
  assert.deepEqual(r["chief-of-staff"].enabled_tools.github.filter((t) => t.startsWith("github_product_issue")), ["github_product_issue", "github_product_issue_status"]);
  // Filing is the destructive write no shorthand reaches, so no other agent even holds it.
  assert.deepEqual(granted("github_product_issue"), ["chief-of-staff"]);
  assert.deepEqual(resolves("github_product_issue"), ["chief-of-staff"]);
  assert.deepEqual(resolves("github_product_issue_status"), ["chief-of-staff", "fleet-steward"]);
});

test("an instance that still sets a removed setting fails compile, naming it", () => {
  assert.throws(() => compile(product, pinst([], { ...owner, notify_daily_cap: 10 })), /settings\.notify_daily_cap was removed.*Delete it from instance\.yaml/);
  assert.throws(() => compile(product, pinst([], { ...owner, upstream: "off" })), /settings\.upstream was removed/);
  // The agent-signing rename: an instance still setting the old key is told, rather than silently reverting to the default footer.
  assert.throws(() => compile(product, pinst([], { ...owner, summon_signature: "Sent by {agent}" })), /settings\.summon_signature was removed.*renamed to `agent_signature`/);
});
test("a retired key an enabled module still declares is that module's: compile keeps it", () => {
  // A marketplace module may still declare and use a name this release retired from an official module (history_days, say):
  // the retired-key check is scoped to what is enabled, so that module's instance compiles with its own history_days, and the
  // key is refused only when nothing enabled declares it.
  const dir = market((m) => ({ ...m, plugins: [...m.plugins, { name: "mdays", source: "./mdays" }] }));
  mkdirSync(join(dir, "modules", "mdays"));
  writeFileSync(join(dir, "modules", "mdays", "module.yaml"), "name: mdays\ndescription: d\nsettings:\n  # How far back it reads.\n  history_days: { title: Days of history, default: 365 }\n");
  const declared = { ...owner, history_days: 90 };
  assert.equal(compile(dir, finst(["mdays"], declared)).catalog.find((m) => m.name === "mdays").settings.history_days.default, 365);
  assert.throws(() => compile(dir, finst([], declared)), /settings\.history_days was removed/);
});

test("a saved grant override under a renamed connection follows the rename, with a warning", () => {
  // The board's grants editor writes overrides.agents.<key>.connections.<connection>; a connection renamed in a release must
  // not turn that saved key into a grant to a connection that no longer exists (which fails the whole compile).
  const saved = { overrides: { agents: { "server-manager": { connections: { "server-manager": ["server_manager_config"] } } } } };
  const r = compile(product, pinst(["server-manager"], owner, saved));
  assert.deepEqual(r.paperclip.agents["server-manager"].enabled_tools.server_manager, ["server_manager_config"], "the saved grant lands on server_manager");
  assert.deepEqual(r.paperclip.agents["server-manager"].enabled_tools["server-manager"], undefined, "no grant to the old name");
  assert.ok(r.warnings.some((w) => /overrides\.agents\.server-manager\.connections\.server-manager was renamed to server_manager/.test(w)), JSON.stringify(r.warnings));
});
test("optional secrets are created only where the secrets dir is really there (never into a locked vault's bare mountpoint)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sec-"));
  assert.deepEqual(ensureOptionalSecrets(dir, ["telegram_notify_bot_token"], "slack_live_mcp_token"), [], "no known secret yet: looks like an unmounted vault");
  writeFileSync(join(dir, "slack_live_mcp_token"), "x");
  assert.deepEqual(ensureOptionalSecrets(dir, ["telegram_notify_bot_token"], "slack_live_mcp_token"), ["telegram_notify_bot_token"]);
  assert.equal(readFileSync(join(dir, "telegram_notify_bot_token"), "utf8"), "");
  assert.deepEqual(ensureOptionalSecrets(dir, ["primer_service_key"], "slack_live_mcp_token", true), ["primer_service_key"]);
  assert.match(readFileSync(join(dir, "primer_service_key"), "utf8"), /^[0-9a-f]{64}$/);
});
test("an install with no model key: an optional mounted secret starts empty, a missing auth secret fails loudly", () => {
  const r = compile(product, pinst([], owner));
  const mounts = composeSecretFiles(YAML.parse(readFileSync(join(product, "compose.yaml"), "utf8")), r.compose);
  assert.equal(mounts.openrouter_key, undefined, "no container mounts the model key: only the kernel's gateway reads it");
  const dir = mkdtempSync(join(tmpdir(), "sec-"));
  writeFileSync(join(dir, "paperclip_auth_secret"), "x");
  writeFileSync(join(dir, "telegram_service_key"), ""); // made empty earlier: still generated
  ensureOptionalSecrets(dir, r.generatedSecrets, "paperclip_auth_secret", true);
  assert.match(readFileSync(join(dir, "telegram_service_key"), "utf8"), /^[0-9a-f]{64}$/);
  const optional = [...r.optionalSecrets, ...r.askedSecrets];
  const { created, missing } = ensureMountedSecrets(dir, mounts, optional, "paperclip_auth_secret");
  assert.ok(!created.includes("openrouter_key"));
  // A missing auth secret is never made empty: it is named, with what mounts it.
  const jwt = missing.find((m) => m.secret === "paperclip_agent_jwt_secret");
  assert.ok(jwt && jwt.services.includes("paperclip"), JSON.stringify(missing));
  assert.ok(!missing.some((m) => optional.includes(m.secret)));
  assert.throws(() => readFileSync(join(dir, "paperclip_agent_jwt_secret")));
  // A fresh host after scripts/bootstrap.sh and compile's own steps misses nothing: the bundle, and setup's default (+ google).
  for (const extra of [[], ["google"]]) {
    const g = compile(product, pinst(extra, owner));
    const m = composeSecretFiles(YAML.parse(readFileSync(join(product, "compose.yaml"), "utf8")), g.compose);
    const fresh = mkdtempSync(join(tmpdir(), "sec-"));
    for (const [, n] of readFileSync(join(product, "scripts/bootstrap.sh"), "utf8").matchAll(/^(?:gen_secret|placeholder) ([a-z_]+)\s/gm)) writeFileSync(join(fresh, n), "x");
    ensureOptionalSecrets(fresh, g.optionalSecrets, "paperclip_auth_secret");
    ensureOptionalSecrets(fresh, g.generatedSecrets, "paperclip_auth_secret", true);
    ensureIdentityKeys(fresh);
    assert.deepEqual(ensureMountedSecrets(fresh, m, [...g.optionalSecrets, ...g.askedSecrets], "paperclip_auth_secret").missing, [], extra.join());
  }
});
test("google_send_needs_owner: off keeps gmail_send with the AI reviewer, on reserves it for the owner", () => {
  const owned = (extra: Record<string, unknown>) => compile(product, pinst(["google"], { ...owner, ...extra })).connections.google_workspace.tools.owner;
  assert.equal(owned({}), undefined);
  assert.deepEqual(owned({ google_send_needs_owner: "on" }), ["gmail_send"]);
});
test("autonomy: off by default, reaches the compiled config, a bad value fails; the reviewer key is generated, no decide key", () => {
  assert.equal(compile(product, pinst([], owner)).paperclip.autonomy, "off");
  assert.equal(compile(product, pinst([], { ...owner, autonomy: "tier0" })).paperclip.autonomy, "tier0");
  assert.throws(() => compile(product, pinst([], { ...owner, autonomy: "yes" })), /autonomy/);
  const generated = compile(product, pinst([], owner)).generatedSecrets;
  assert.ok(generated.includes("reviewer_key") && !generated.some((g) => /decide_key/.test(g)));
});
test("an instance overrides an agent's routing description and title; a blank, multiline or over-long one is refused", () => {
  const agents = (o: object) => compile(mods, finst(["a"], base, { overrides: { agents: { x: o } } })).paperclip.agents.x;
  const own = agents({});
  assert.deepEqual([own.title, own.description], ["Does A", "A fixture agent."]);
  const mine = agents({ title: "Keeps the fixture's code honest.", description: "  Reviews and fixes the fixture's code.  " });
  assert.deepEqual([mine.title, mine.description], ["Keeps the fixture's code honest.", "Reviews and fixes the fixture's code."], "trimmed, and the instance's text wins");
  // One field alone leaves the other as it was: an override never empties a required description or its title default.
  const desc = agents({ description: "Reviews the fixture's code." });
  assert.deepEqual([desc.title, desc.description], ["Does A", "Reviews the fixture's code."]);
  const title = agents({ title: "Fixture reviewer" });
  assert.deepEqual([title.title, title.description], ["Fixture reviewer", "A fixture agent."]);
  // The bound covers the longest shipped module title (178 characters), so Reset to default can write any module's own title back.
  assert.equal(agents({ title: "x".repeat(178) }).title, "x".repeat(178));
  for (const bad of [{ description: "" }, { description: "   " }, { description: "two\nlines" }, { title: "x".repeat(201) }, { description: "x".repeat(1001) }, { title: 7 }])
    assert.throws(() => agents(bad), /override agents\.x\.(title|description): (a title|a description) is (non-empty text|one line, without control characters|at most [\d,]+ characters)/, JSON.stringify(bad));
});
