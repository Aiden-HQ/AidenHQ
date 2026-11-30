// The launcher's logic: the box's Codex config, admission, repo-checkout. Docker itself is proven live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WARM_MS, admit, compatKey, controlAllowed, emitsServer, engineFolder, jobServers, Jobs, mcpBlock, stale, tokenHash, unemittedServers } from "../lib.ts";
import { BUILDER_IMAGE, BUILDER_REF, buildMounts, buildRunArgs } from "../builder.ts";

const GW = "http://10.231.2.1:8200";
test("the box's Codex config lists only granted connections, through the gateway, keyed by the job token", () => {
  const conns = { apps: { tool_timeout_sec: 600 }, slack: { tool_timeout_sec: 300 }, paperclip_tasks: { tool_timeout_sec: 300 } };
  const b = mcpBlock(jobServers({ apps: ["app_list"], paperclip_tasks: ["task_finish"] }, conns, GW));
  assert.match(b, /\[mcp_servers\.apps\]\nurl = "http:\/\/10\.231\.2\.1:8200\/c\/apps\/mcp"\nenv_http_headers = \{ "X-Agent-Key" = "AIDENHQ_RUN_TOKEN" \}\nenabled_tools = \["app_list"\]\nstartup_timeout_sec = 20\ntool_timeout_sec = 600/);
  // The tasks tools too: no stdio bridge in the box any more.
  assert.match(b, /\[mcp_servers\.paperclip_tasks\]\nurl = "http:\/\/10\.231\.2\.1:8200\/c\/paperclip_tasks\/mcp"/);
  assert.doesNotMatch(b, /slack|command/);
});

test("one list: a server is listed only with tools, a connection entry and a Codex-safe name, and the preflight reads that list", () => {
  const conns = { apps: {}, github: {}, jira: {}, slack: {} };
  const tools = { apps: ["app_list"], github: [] };
  const missing = (declared, t, c) => unemittedServers(declared, jobServers(t, c, GW));
  assert.deepEqual(missing(["apps"], tools, conns), []); // present: listed
  assert.deepEqual(missing(["github"], tools, conns), ["github"]); // an empty tools entry is no server
  assert.deepEqual(missing(["jira"], tools, conns), ["jira"]); // no tools entry at all
  assert.deepEqual(missing(["slack"], { slack: ["search"] }, conns), []); // present, tools in the frozen set
  assert.deepEqual(missing(["slack"], { slack: ["search"] }, {}), ["slack"]); // no connection entry
  assert.deepEqual(missing(["slack.mcp"], { "slack.mcp": ["search"] }, { "slack.mcp": {} }), ["slack.mcp"]); // a name Codex refuses
  assert.deepEqual(missing(["apps", "github", "slack"], tools, conns), ["github", "slack"]);
  // A name that only exists on Object.prototype is not a present server.
  assert.deepEqual(missing(["toString"], {}, conns), ["toString"]);
  assert.deepEqual(missing(["constructor"], { constructor: ["x"] }, conns), ["constructor"]);
  assert.equal(emitsServer("toString", tools, conns), false);
  // A null connection entry is no entry.
  assert.deepEqual(missing(["slack"], { slack: ["search"] }, { slack: null }), ["slack"]);
  assert.deepEqual(jobServers({ github: ["github_issue_read"] }, { github: { tool_timeout_sec: 60 } }, "http://gw"), [{ name: "github", url: "http://gw/c/github/mcp", token_env: "AIDENHQ_RUN_TOKEN", tools: ["github_issue_read"], tool_timeout_s: 60 }]);
});

test("admission: room → go; full → evict the least recently used idle box; all busy → wait; idle boxes are reaped", () => {
  const boxes = new Map([["a", { lastUsed: 5, busy: 0 }], ["b", { lastUsed: 1, busy: 1 }], ["c", { lastUsed: 3, busy: 0 }]]);
  assert.equal(admit(boxes, 6), null);
  assert.equal(admit(boxes, 3), "c");
  boxes.get("a").busy = 1; boxes.get("c").busy = 1;
  assert.equal(admit(boxes, 3), "wait");
  boxes.get("c").busy = 0;
  assert.deepEqual(stale(boxes, 10, 100), ["c"]);
});

test("repo-checkout sends the job's own token to the gateway", () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-checkout-"));
  const record = join(dir, "sent");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "curl"), '#!/bin/sh\nfor a in "$@"; do case "$a" in X-Agent-Key:*) printf "%s" "${a#X-Agent-Key: }" > "$RECORD" ;; esac; done\nprintf \'{"ok":true}\\n\'\n', { mode: 0o755 });
  const script = join(dirname(fileURLToPath(import.meta.url)), "../images/agent-base/repo-checkout");
  const run = (token) => spawnSync("sh", [script, "acme-agents/roadmap-keeper", "a".repeat(40)], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RECORD: record, AIDENHQ_RUN_TOKEN: token } });
  const ok = run("ahqj_job.sig");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readFileSync(record, "utf8"), "ahqj_job.sig");
  const none = run("");
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /no job token/);
  rmSync(dir, { recursive: true, force: true });
});

test("a task's box is leased to one job at a time: a late renew or release of an earlier lease touches nothing; parked, its token opens nothing", () => {
  const jobs = new Jobs();
  jobs.add({ container: "box", agentId: "a1", issueId: "t1", kernel: true, tokenHash: tokenHash("ahqj_one"), job: "j1", gen: 1, compat: "k" }, 0);
  assert.ok(jobs.renew("box", { issueId: "t1", gen: 1 }, 1));
  jobs.revoke("box");
  assert.equal(jobs.byKernelToken("ahqj_one"), undefined, "the job's token is revoked at its release");
  jobs.park("box", 2);
  assert.equal(jobs.leased("box", 3), false, "a parked box holds no lease: admission may evict it, the idle reaper takes it");
  assert.deepEqual(jobs.lapsed(10 ** 12), [], "a parked box is no lapsed lease");
  assert.equal(jobs.renew("box", { issueId: "t1", gen: 1 }, 3), undefined, "nothing renews a parked box");
  jobs.lease("box", { job: "j2", tokenHash: tokenHash("ahqj_two"), roles: [] }, 4);
  assert.equal(jobs.get("box").gen, 2);
  assert.equal(jobs.current("box", 1), false, "the first job's late release is not this lease");
  assert.equal(jobs.renew("box", { issueId: "t1", gen: 1 }, 5), undefined);
  assert.ok(jobs.renew("box", { issueId: "t1", gen: 2 }, 5));
  assert.equal(jobs.byKernelToken("ahqj_two").container, "box");
  // A record saved before leases had generations is generation 0, so its kernel's release (no gen) still ends it.
  jobs.add({ container: "old", issueId: "t2", kernel: true }, WARM_MS);
  assert.equal(jobs.current("old", undefined), true);
  // The idle reaper takes a parked box WARM_MS after it was parked, never a leased one.
  const boxes = new Map([["box", { lastUsed: 0, busy: 0 }], ["old", { lastUsed: 0, busy: 0 }]]);
  jobs.park("box", 0);
  assert.deepEqual(stale(boxes, WARM_MS, WARM_MS + 1, (n) => jobs.leased(n, WARM_MS + 1)), ["box"]);
});

test("a parked box fits the next job only with the same run line and the very sources it mounted", () => {
  const dir = mkdtempSync(join(tmpdir(), "compat-"));
  const ws = join(dir, "PEN-1"), engine = join(dir, "engine");
  mkdirSync(ws); mkdirSync(engine);
  const args = (img: string) => ["run", "-v", `${ws}:/workspace`, "-v", `${engine}:/opt/aidenhq/engine:ro`, img, "sleep", "infinity"];
  const k = compatKey(args("sha256:1"));
  assert.equal(compatKey(args("sha256:1")), k);
  assert.notEqual(compatKey(args("sha256:2")), k, "an image rebuilt under its tag is a new box");
  // A mount's source removed and made again (aidenhq cleanup, the disk sweep, an apply replacing the engine module).
  rmSync(engine, { recursive: true }); mkdirSync(engine);
  assert.notEqual(compatKey(args("sha256:1")), k);
  rmSync(engine, { recursive: true });
  assert.throws(() => compatKey(args("sha256:1")), "a source that is gone is no fit");
  rmSync(dir, { recursive: true, force: true });
});

test("an engine runs from the tree its module is applied from; only the product's own vendor-calling engine gets the Claude login", () => {
  const roots = { product: "/srv/aidenhq", instance: "/srv/instance", sources: "/srv/sources" };
  assert.equal(engineFolder("claude", { box: true, tree: "product", dir: "modules/engine-claude" }, roots, true), "/srv/aidenhq/modules/engine-claude");
  assert.equal(engineFolder("echo", { box: true, tree: "instance", dir: "modules/echo" }, roots, false), "/srv/instance/modules/echo");
  assert.equal(engineFolder("twin", { box: true, tree: "sources", dir: `trees/${"a".repeat(40)}-0f1e/twin` }, roots, false), `/srv/sources/trees/${"a".repeat(40)}-0f1e/twin`);
  // A local or a marketplace module's engine that calls its vendor itself runs without the owner's login; asked for it: refused.
  assert.throws(() => engineFolder("echo", { box: true, tree: "instance", dir: "modules/echo" }, roots, true), (e) => e.status === 400 && /Claude login/.test(e.message));
  assert.throws(() => engineFolder("codex", { box: true, tree: "product", dir: "modules/engine-codex", gateway: true }, roots, true), /Claude login/);
  for (const bad of [{ box: true, dir: "modules/x" }, { box: true, tree: "host", dir: "modules/x" }, { box: true, tree: "instance", dir: "../etc" }, { box: true, tree: "sources", dir: "trees/x/../../y" }, { tree: "product", dir: "modules/x" }])
    assert.throws(() => engineFolder("x", bad, roots, false), /doesn't run in a box/, JSON.stringify(bad));
  assert.throws(() => engineFolder("echo", { box: true, tree: "instance", dir: "modules/echo" }, { product: "/srv/aidenhq" }, false), /instance tree/);
});

test("a build box: the spike's flags, our tag and labels, only its own folders, and only the kernel's key opens it", () => {
  const tag = "aidenhq-local/echo-svc:0123456789abcdef";
  const mounts = buildMounts({ resolvConf: "/r", context: "/w/builds/b-0/ctx", out: "/w/builds/b-0/out" });
  assert.deepEqual(mounts, ["/r:/etc/resolv.conf:ro", "/w/builds/b-0/ctx:/ctx:ro", "/w/builds/b-0/out:/out"]);
  const a = buildRunArgs({ name: "aidenhq-computer-x", network: "aidenhq-computers", limits: { memory: "6g", cpus: 2, pids: 1024 }, mounts, build: "b-0", tag, builder: BUILDER_IMAGE });
  const at = (f: string) => a[a.indexOf(f) + 1];
  assert.deepEqual([a.includes("--runtime=runsc"), at("--user"), at("--cap-drop"), at("--entrypoint"), at("--output")], [true, "1000:1000", "ALL", "buildctl-daemonless.sh", `type=docker,name=${tag},dest=/out/image.tar`]);
  assert.deepEqual(a.filter((x, i) => a[i - 1] === "--cap-add"), ["SETUID", "SETGID"]);
  assert.ok(a.includes("label:aidenhq.keep=true") && a.includes("label:aidenhq.local=1") && a.includes("--metadata-file"));
  // No socket, no other mount, and no-new-privileges stays off (rootless BuildKit's newuidmap needs it off).
  assert.deepEqual(a.filter((x, i) => a[i - 1] === "-v"), mounts);
  assert.ok(!a.some((x) => /no-new-privileges|docker\.sock|--privileged/.test(x)));
  assert.match(BUILDER_IMAGE, BUILDER_REF);
  for (const r of ["moby/buildkit:latest", `docker.io/evil/buildkit:v1@sha256:${"0".repeat(64)}`, "docker.io/moby/buildkit:v1"]) assert.doesNotMatch(r, BUILDER_REF);
  assert.equal(controlAllowed("k", "POST", "/build", { kernel: "k" }), true);
  assert.equal(controlAllowed("p", "POST", "/build", { kernel: "k", progress: "p" }), false);
});
