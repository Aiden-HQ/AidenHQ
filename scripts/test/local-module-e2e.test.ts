// A local module end to end (scripts/test/fixtures/local-echo): a service built from its own folder, an upstream connection,
// a warehouse source and an agent. Committed to a throwaway instance repo, it is filed through the apply planner (the card
// lists its authority and code), compiles to a content-tagged image with no host build, builds once in a stand-in build box
// from the exact commit, and a product upgrade that moves only the pin builds nothing again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { BUNDLE } from "./bundle.ts";
import { createApplyPlanner } from "../../kernel/src/apply-tier.ts";
import { applySides, checkoutTree } from "../../kernel/src/settings-change.ts";
import { ensureLocalImages } from "../../kernel/src/local-images.ts";
import { localApply } from "../../modules/codehost-local/src/apply.ts";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = join(product, "scripts/test/fixtures/local-echo");
const REPO = "local/acme-instance";
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();
const settings = { timezone: "UTC", owner_name: "Sam", owner_email: "o@example.com", product_repo: "acme/aidenhq" };

/** A throwaway instance repo on its main, then a branch that adds the fixture as modules/local-echo. */
function instance() {
  const dir = mkdtempSync(join(tmpdir(), "local-e2e-")), src = join(dir, "src");
  mkdirSync(src);
  writeFileSync(join(src, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, "warehouse"], settings }));
  git(src, "init", "-q"); git(src, "add", "-A"); git(src, "commit", "-qm", "init");
  git(src, "checkout", "-qb", "fleet/local-echo");
  cpSync(fixture, join(src, "modules/local-echo"), { recursive: true });
  git(src, "add", "-A"); git(src, "commit", "-qm", "local-echo");
  const bare = join(dir, "inst.git");
  git(dir, "clone", "-q", "--bare", src, bare);
  return { dir, src, bare, sha: git(src, "rev-parse", "HEAD") };
}

test("a local module with a built service, an upstream connection, a warehouse source and an agent: filed, compiled, built once", async () => {
  const i = instance();
  // Filed through the apply planner: the card lists the module's authority and its code; nothing compiles it on the host.
  const host = localApply({ bare: i.bare, instanceRepo: REPO });
  const planner = createApplyPlanner({
    instanceRepo: () => REPO, read: (s) => host.read(s), product: { onMain: async () => true, isAncestor: async () => true, log: async () => "" },
    modules: () => ({}), verifyRelease: async () => null, sides: applySides({ product, fetch: async () => {}, tree: checkoutTree(i.bare) }),
  });
  const plan = await planner({ args: { repo: REPO, branch: "fleet/local-echo", sha: i.sha } });
  assert.ok(plan.args.authority?.includes("code changes in local-echo (review)"), String(plan.args.authority));
  assert.ok(plan.args.authority?.some((l) => /^local-echo: .*(echo|docs|svc|egress|connection|service)/.test(l)), String(plan.args.authority));

  // Compiled from the instance tree: the service names its content tag (no host build), the upstream connection is served by the
  // connector (its key mounted there, no service of its own), the warehouse source gets its writer's login, and the agent its grants.
  const r = compile(product, i.src);
  const svc = r.compose.services["local-echo-svc"];
  assert.equal(svc.build, undefined);
  assert.equal(svc.pull_policy, "never");
  assert.match(String(svc.image), /^aidenhq-local\/local-echo-svc:[0-9a-f]{16}$/);
  assert.ok(!Object.keys(r.compose.services).some((k) => /^local-echo-docs/.test(k)));
  assert.deepEqual([r.connections.docs.url, r.connections.docs.remote.auth], ["http://connector:8080/c/docs/mcp", { mode: "header", header: "Authorization", secret_file: "/run/secrets/context7_api_key" }]);
  assert.ok(r.compose.services["connections-connector"].secrets.includes("context7_api_key"));
  assert.ok(JSON.stringify(svc).includes("WAREHOUSE_PASSWORD_FILE"), "the writer gets its warehouse login");
  assert.deepEqual([r.paperclip.agents.echoer.enabled_tools.echo, r.paperclip.agents.echoer.enabled_tools.docs], [["echo_say"], ["resolve-library-id", "get-library-docs"]]);
  assert.equal(r.paperclip.agents.echoer.name, "Echo");

  // Built once in a (stand-in) build box from git archive of the exact commit, then present.
  const work = join(i.dir, "work"), calls: string[] = [], loaded = new Set<string>();
  const call = async (route: string) => (calls.push(route), route === "/build" ? { container: "box-1" } : { released: true });
  const docker = async (args: string[]) => {
    if (args[0] === "image" && args[1] === "inspect" && String(args.at(-1)).startsWith("docker.io/moby/buildkit")) return { exitCode: 0, stdout: "[]", stderr: "" };
    if (args[0] === "image" && args[1] === "inspect") return loaded.has(String(args.at(-1))) ? { exitCode: 0, stdout: "sha256:x", stderr: "" } : { exitCode: 1, stdout: "", stderr: "No such image" };
    return { exitCode: 1, stdout: "", stderr: "the stand-in box stops after its call" };
  };
  const plan2 = { builder: r.localBuilds.builder, builds: r.localBuilds.builds };
  assert.equal(plan2.builds.length, 1);
  assert.equal(plan2.builds[0]!.context, "modules/local-echo/service");
  await assert.rejects(ensureLocalImages(plan2, { instanceDir: i.src, commit: i.sha, workDir: work, store: join(i.dir, "store"), call, docker }), /local image:/);
  assert.equal(calls[0], "/build", "it went to the build box, staged from the commit");

  // Once built (its artifact recorded, its tag naming that digest), a product upgrade that moves only the pin keeps the tag
  // (the builder is the one product input) and the apply's ensure finds it present: no build box.
  const b = plan2.builds[0]!;
  mkdirSync(join(i.dir, "store"), { recursive: true });
  writeFileSync(join(i.dir, "store", `${b.tag.slice("aidenhq-local/".length).replace(":", "@")}.json`), JSON.stringify({ tag: b.tag, input: b.input, digest: "sha256:x" }));
  loaded.add(b.tag);
  writeFileSync(join(i.src, "instance.yaml"), YAML.stringify({ ...YAML.parse(readFileSync(join(i.src, "instance.yaml"), "utf8")), product: "1".repeat(40) }));
  const upgraded = compile(product, i.src);
  assert.equal(upgraded.compose.services["local-echo-svc"].image, svc.image);
  calls.length = 0;
  assert.deepEqual(await ensureLocalImages({ builder: upgraded.localBuilds.builder, builds: upgraded.localBuilds.builds }, { instanceDir: i.src, commit: i.sha, workDir: work, store: join(i.dir, "store"), call, docker }), { built: [], present: [svc.image], rebuilt: [] });
  assert.deepEqual(calls, [], "nothing goes to a build box");
});
