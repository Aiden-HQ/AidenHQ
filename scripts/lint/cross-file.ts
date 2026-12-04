// Constants and generated files that must agree across files: each check reads the files and fails with the difference.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { check as test, assert, read, root } from "./lib.ts";
import { SHARED, repo } from "../sync-shared.ts";
import { REVIEWER_CODE } from "../../modules/github/service/src/evalgate.ts";
import { HOSTED_JSON, MANIFESTS_JSON, hosted, hostedJson, manifestsJson, manifests } from "../slack-manifest.ts";
import { HOSTED_BOT_SCOPES, HOSTED_USER_SCOPES, TOOL_SCOPES } from "../../modules/slack/connections/slack-mcp/src/scopes.ts";

const here = fileURLToPath(root);
const googleMcp = "modules/google/connections/google-workspace-mcp/";
const scopesIn = (path: string) => {
  const list = /const SCOPES = \[([^\]]*)\]/.exec(read(path))![1]!;
  return [...list.replace(/^\s*\/\/.*$/gm, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
};

// The Google connection's scopes (src/google.ts SCOPES) are asked for in three more places.
test("the host fallback (src/auth.ts) asks for the same scopes", () => {
  assert.deepEqual(scopesIn(`${googleMcp}src/auth.ts`), scopesIn(`${googleMcp}src/google.ts`));
});

test("the setup page's console_scopes (module.yaml) list the same scopes", () => {
  const listed = /console_scopes:\n((?:\s+- \S+\n)+)/.exec(read("modules/google/module.yaml"))![1]!;
  assert.deepEqual([...listed.matchAll(/- (\S+)/g)].map((m) => m[1]), scopesIn(`${googleMcp}src/google.ts`));
});

// A status reason the engine can write but github-mcp's STATUS_STATE lacks makes every status post for it a 422 (spend_limit did).
test("every status reason the engine writes is one github-mcp and the kernel's schema accept, and each failure is a verdict code", () => {
  const engine = read("modules/code-review/service/src/engine.ts");
  const render = read("modules/github/connections/github-mcp/src/review-render.ts");
  const accepted = new Set([...render.match(/STATUS_STATE = \{([^}]*)\}/)![1]!.matchAll(/(\w+):/g)].map((m) => m[1]));
  const set = (name: string) => [...engine.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]`))![1]!.matchAll(/"(\w+)"/g)].map((m) => m[1]!);
  const written = [...set("SUCCESS"), ...set("FAILING"), "findings", "rechecking"];
  const kernel = new Set(JSON.parse(read("modules/code-review/schemas/status.json")).properties.reason.enum);
  assert.deepEqual([...kernel].sort(), [...accepted].sort(), "the kernel's status schema and github-mcp's STATUS_STATE list the same reasons");
  assert.deepEqual([...new Set(written)].sort(), [...accepted].sort(), "the engine writes every reason STATUS_STATE lists, and no other");
  const codes = new Set([...engine.matchAll(/\bcode: "(\w+)"/g)].map((m) => m[1]!));
  for (const c of [...set("FAILING"), "findings"]) assert.ok(codes.has(c), `${c} is not a verdict code the engine emits`);
});


test("every plugin in plugins.json is pinned exactly", () => {
  const { plugins } = JSON.parse(read("modules/engine-opencode/plugins.json"));
  assert.ok(plugins.length > 0);
  const deps = JSON.parse(read("modules/engine-opencode/package.json")).dependencies;
  assert.deepEqual(Object.fromEntries(plugins.map((p: string) => [p.slice(0, p.lastIndexOf("@")), p.slice(p.lastIndexOf("@") + 1)])), deps, "package.json (and its lock) pin exactly plugins.json");
  for (const p of plugins) assert.match(p, /^(@[a-z0-9-]+\/)?[a-z0-9.-]+@\d+\.\d+\.\d+$/, `${p} is not name@x.y.z`);
});


// Each service is its own Docker build context and holds a byte-identical copy of the shared code.
test("every service's copy of shared code is the shared one (run node scripts/sync-shared.ts)", () => {
  for (const [canonical, copies] of Object.entries(SHARED)) {
    const want = readFileSync(join(repo, canonical), "utf8");
    for (const c of copies as string[]) assert.equal(readFileSync(join(repo, c), "utf8"), want, `${c} differs from ${canonical}: run \`node scripts/sync-shared.ts\` and commit the copies`);
  }
});

// A stale pattern (a .mjs that became .ts) would take the renamed file out of the eval and out of its reuse key.
test("every REVIEWER_CODE pattern matches a tracked file", () => {
  const tracked = execFileSync("git", ["ls-files"], { cwd: here, encoding: "utf8" }).split("\n");
  assert.deepEqual(REVIEWER_CODE.filter((r) => !tracked.some((f) => r.test(f))).map(String), []);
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


test("the basic Slack app declares the user scope of every write tool it grants, and advanced stays a superset", () => {
  const { basic, advanced } = manifests();
  const user = (m: typeof basic) => new Set(((m.oauth_config as { scopes?: { user?: string[] } }).scopes?.user ?? []));
  const bot = (m: typeof basic) => new Set(((m.oauth_config as { scopes?: { bot?: string[] } }).scopes?.bot ?? []));
  const module = YAML.parse(read("modules/slack/module.yaml"));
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
