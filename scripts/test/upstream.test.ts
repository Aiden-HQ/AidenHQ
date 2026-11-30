// A connection's `upstream` (scripts/compiler/upstream.ts) compiles to its own service on the product's remote-mcp image, with
// its keys, read endpoint, sign-in and the module's vault dir; Glean and Lightdash are declared that way; hand wiring is refused.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { expandUpstreams } from "../compiler/upstream.ts";
import { authorityDiff } from "../compiler/authority.ts";

const product = join(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(tmpdir(), "upstream-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("Glean and Lightdash compile to remote-mcp services, signed in through the kernel", () => {
  mkdirSync(join(tmp, "agents"), { recursive: true });
  writeFileSync(join(tmp, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["glean", "lightdash"], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com" } }));
  const r = compile(product, tmp);
  const glean = r.compose.services["glean-mcp"];
  assert.equal(glean.image, "aidenhq/remote-mcp:local");
  assert.match(String(glean.build), /services\/remote-mcp$/);
  // Its sign-in state stays where Glean's was (modules/glean): a connected install keeps its token.
  assert.ok(glean.volumes.includes("${AIDENHQ_SECRETS_DIR}/modules/glean:/state"));
  assert.ok(glean.networks["mod-glean-egress"] !== undefined);
  assert.deepEqual([...glean.secrets].sort(), ["glean_auth_token", "glean_mcp_read_token", "glean_mcp_url", "glean_service_key"]);
  const remote = JSON.parse(glean.environment.REMOTE_MCP);
  assert.equal(glean.environment.REMOTE_MCP_URL_FILE, "/run/secrets/glean_mcp_url");
  assert.equal(remote.auth, "oauth");
  assert.match(remote.lead.search, /^The company-wide index/);
  assert.equal(glean.environment.READ_TOOLS, "search,read_document,employee_search,meeting_lookup,code_search,chat,user_activity,memory_schema");
  assert.ok(!Object.keys(glean.networks).some((n) => n.includes("board")));
  assert.deepEqual(r.connections.glean, { ...r.connections.glean, url: "http://glean-mcp:8080/mcp", auth_secret: "glean_service_key" });
  assert.deepEqual(r.jobcaps["glean-read"], { ...r.jobcaps["glean-read"], url: "http://glean-mcp:8080/mcp/read", bearer_secret: "glean_mcp_read_token" });
  assert.deepEqual(r.kernelModules.modules.glean.signin, { auth: { url: "http://glean-mcp:8080", auth_secret: "glean_auth_token" } });

  const ld = r.compose.services["lightdash-mcp"];
  assert.equal(ld.image, "aidenhq/remote-mcp:local");
  assert.equal(ld.environment.REMOTE_MCP_URL, "https://app.lightdash.cloud/api/v1/mcp");
  assert.deepEqual(r.connections.lightdash.tools.destructive, ["run_sql"]);
  assert.ok(r.connections.lightdash.tools.read.includes("query") && r.connections.lightdash.tools.read.includes("run_metric_query"));
  assert.deepEqual(r.kernelModules.modules.lightdash.signin.auth, { url: "http://lightdash-mcp:8080", auth_secret: "lightdash_auth_token" });
  assert.deepEqual(readdirSync(join(product, "modules/lightdash")).sort(), ["README.md", "module.yaml"]);
});

test("an upstream connection refuses hand wiring and a sign-in that can't connect", () => {
  const acme = (over: Record<string, unknown> = {}, conn: Record<string, unknown> = {}) => ({
    name: "acme",
    settings: { acme_url: { default: "https://mcp.acme.example/mcp" } },
    contributes: { "board.signins": [{ id: "acme", label: "Acme", connection: "acme", connect_url: "/acme/connect", callback: "/acme/callback", missing: "m", stopped: "s" }] },
    connections: { acme: { upstream: { url: "${settings.acme_url}", auth: "oauth", deny: ["admin"] }, tools: { read: ["search"], write: [], destructive: ["drop_all"] }, ...conn } },
    jobcaps: [{ id: "acme-read", connection: "acme", tools: "read" }],
    ...over,
  });
  const out = expandUpstreams("acme", acme());
  assert.equal(out.contributes["board.signins"][0].status_url, "http://acme-mcp:8080/auth/status");
  assert.equal(out.contributes["board.signins"][0].connection, undefined);
  assert.equal(out.services.run["acme-mcp"].env.REMOTE_MCP_URL, "${settings.acme_url}");
  // A header key from the module's own secret, with no sign-in and no board address.
  const header = expandUpstreams("acme", acme({ contributes: {}, secrets: { provided: [{ name: "acme_key" }] } }, { upstream: { url: "https://mcp.acme.example/mcp", auth: { header: "x-api-key", secret: "acme_key" } } }));
  assert.deepEqual(JSON.parse(header.services.run["acme-mcp"].env.REMOTE_MCP).auth, { header: "x-api-key", secret_file: "${secrets.acme_key}" });
  assert.equal(header.services.run["acme-mcp"].env.BOARD_URL, undefined);
  for (const [def, why] of [
    [acme({}, { url: "http://x:1/mcp" }), /url is generated/],
    [acme({ jobcaps: [{ id: "acme-read", connection: "acme", tools: "read", read_url: "http://acme-mcp:8080/mcp/read" }] }), /generated/],
    [acme({ services: { run: { "acme-mcp": { image: "x@sha256:" + "0".repeat(64) } } } }), /generated for it/],
    [acme({ services: { run: { other: { upstream: "acme" } } } }), /never written/],
    [acme({ contributes: {} }), /needs a board.signins entry/],
    [acme({}, { upstream: { url: "http://mcp.acme.example/mcp", auth: "oauth" } }), /https/],
    [acme({}, { upstream: { url: "${settings.other}", auth: "oauth" } }), /isn't one of acme's settings/],
    [acme({}, { upstream: { url: "https://mcp.acme.example/mcp", auth: "none" } }), /auth is oauth or/],
    [acme({}, { upstream: { url: "https://mcp.acme.example/mcp", auth: "oauth", headers: { a: "b" } } }), /headers isn't a field/],
  ] as const) assert.throws(() => expandUpstreams("acme", def as never), why);
});

test("an upstream is new authority (its generated service's egress and vault dir); a move is a review line; its timeout reaches the kernel", () => {
  const conn = (url: string) => ({ name: "acme", connections: { acme: { upstream: { url, auth: "oauth" }, tools: { read: ["search"], write: [] } } } });
  const added = authorityDiff("acme", { name: "acme" }, conn("https://mcp.acme.example/mcp"), false).changes;
  assert.ok(added.some((c) => c.owner && /runs a remote MCP service at mcp\.acme\.example/.test(c.what)), JSON.stringify(added));
  const moved = authorityDiff("acme", conn("https://mcp.acme.example/mcp"), conn("https://mcp2.acme.example/mcp"), false).changes;
  assert.ok(moved.some((c) => !c.owner && /upstream moves to mcp2\.acme\.example/.test(c.what)), JSON.stringify(moved));
  const timed = expandUpstreams("acme", { name: "acme", connections: { acme: { upstream: { url: "https://mcp.acme.example/mcp", auth: { header: "x-k", secret: "k" }, timeout_s: 600 }, tools: { read: [], write: [] } } }, generated_secrets: ["k"] });
  assert.equal(timed.connections.acme.tool_timeout_sec, 630);
});
