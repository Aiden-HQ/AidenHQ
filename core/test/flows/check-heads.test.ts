import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindCheckFns } from "../../src/code/index.ts";
import { checkResult, runCheck, verifyReceipt, type CodeHost } from "../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// `checks.heads` and `checks.app_repos`: what a module that starts checks at the current head reads: each repo's branch tip
// (a repo the code host cannot reach answers its own error, the others still answer) and the repos the install's apps build from.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const TIP = "b".repeat(40);

function stub(root: string) {
  const dir = join(root, "scanner");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "recipe"), { recursive: true });
  writeFileSync(join(dir, "recipe", "run.sh"), "true\n");
  writeFileSync(join(dir, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: scanner\ntitle: scanner\ndescription: A module written by a test.\nworker: { entry: src/main.ts }\nconnections:\n  scanner:\n    transport: { kind: worker }\n    tools: { read: [heads, apps] }\nchecks:\n  scan: { recipe: recipe, argv: [sh, /aidenhq-judge/run.sh], timeout_min: 5, title: scan }\n`);
  writeFileSync(join(dir, "src", "main.ts"), `export default { tools: { scanner: { heads: (input, ctx) => ctx.host("checks.heads", input), apps: (input, ctx) => ctx.host("checks.app_repos", input) } } };\n`);
}

test("heads are each repo's branch tip, with an unreachable repo's own error; app repos are the enabled apps' with a repo", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-heads-"));
  stub(root);
  h = await hostWorld({ dirs: { official: root }, livenessMs: 10_000 });
  const store = h.core.store, limits = h.core.settings.limits;
  const reach: CodeHost = { reach: async (r) => r !== "acme/gone", reachable: async (r) => r !== "acme/gone", as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => `https://example.test/${r}.git`, openPulls: async () => [] };
  const git = { fetch: async () => ({ head: TIP, defaultBranch: "trunk" }), resolve: async (_repo: string, ref: string) => (ref === "trunk" || ref === "dev" ? TIP : undefined) };
  bindCheckFns(h.host, { store, ws: h.ws, codeHost: reach, listed: () => true, git, checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt("s".repeat(40), r, b), kept: async () => undefined } });
  const ask = async (tool: string, input: unknown) => h!.host.workers.invoke("scanner", `tool:scanner.${tool}`, input, 10_000, { bound: { connection: "scanner", account: "default" } });
  expect(await ask("heads", { repos: [{ repo: "acme/api" }, { repo: "acme/api", branch: "dev" }, { repo: "acme/api", branch: "nope" }, { repo: "acme/gone" }] })).toEqual({
    ok: true,
    value: [{ repo: "acme/api", sha: TIP }, { repo: "acme/api", sha: TIP, branch: "dev" }, { repo: "acme/api", error: "acme/api has no branch nope", branch: "nope" }, { repo: "acme/gone", error: "acme/gone is not a repository this install's checks may read" }],
  });
  const apps = [["notes", { repo: "acme/notes", branch: "dev" }, true], ["own", { own_repo: "acme/own" }, true], ["bare", {}, true], ["off", { repo: "acme/off" }, false]] as const;
  for (const [name, decl, enabled] of apps) await store.pool.query("insert into core.apps (workspace_id, name, module, owner, decl, enabled) values ($1, $2, 'scanner', 'owner', $3, $4)", [h.ws, name, JSON.stringify(decl), enabled]);
  expect(await ask("apps", {})).toEqual({ ok: true, value: [{ app: "notes", repo: "acme/notes", branch: "dev" }, { app: "own", repo: "acme/own", branch: "main" }] });
});

test("a module that is not official sees only the app repos its checks may read", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-apps-"));
  stub(root);
  h = await hostWorld({ dirs: { official: mkdtempSync(join(tmpdir(), "ahq-none-")), local: root }, livenessMs: 10_000 });
  const store = h.core.store, limits = h.core.settings.limits;
  const reach: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => `https://example.test/${r}.git`, openPulls: async () => [] };
  bindCheckFns(h.host, { store, ws: h.ws, codeHost: reach, listed: (r) => r === "acme/notes", checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt("s".repeat(40), r, b), kept: async () => undefined } });
  for (const [name, repo] of [["notes", "acme/notes"], ["secret", "acme/private"]] as const) await store.pool.query("insert into core.apps (workspace_id, name, module, owner, decl, enabled) values ($1, $2, 'scanner', 'owner', $3, true)", [h.ws, name, JSON.stringify({ repo })]);
  const apps = await h.host.workers.invoke("scanner", "tool:scanner.apps", {}, 10_000, { bound: { connection: "scanner", account: "default" } });
  expect(apps).toEqual({ ok: true, value: [{ app: "notes", repo: "acme/notes", branch: "main" }] });
});
