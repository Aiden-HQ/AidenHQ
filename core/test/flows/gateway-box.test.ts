import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AddressInfo } from "node:net";
import { LAUNCHER_HEADER } from "../../launcher/protocol.ts";
import { AttemptId, SandboxId, type AttemptRef } from "../../src/kinds/index.ts";
import { AppGap, codeHostFor, githubCodeHost, localCodeHost, repoScope, stagedRef, type AgentCalls, type AppGapKind, type CodeHost } from "../../src/sandbox/index.ts";
import { boxServer } from "../../launcher/forward.ts";
import { sh } from "../box-world.ts";
import { until } from "../until.ts";
import { cleanup, closeAll, LAUNCHER_KEY, makeRepo, MODEL, world, type World } from "../gateway-world.ts";

// The box half of the sandbox listener: git bundles and tokens, MCP grants, box ops, app sessions and the computer CLI.
// Every token and credential proof lives here; the model gateway's are in gateway-model.

afterEach(closeAll);

// A code host whose App reaches every repo, served from the bare repos under `dir`.
const appHost = (dir: string): CodeHost => ({ reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] });

// The launcher's box listener in front of the kernel, as the computer reaches it; returns its address.
async function boxListener(w: World) {
  const fwd = boxServer({ kernelUrl: w.http.url, key: LAUNCHER_KEY });
  await new Promise<void>((r) => fwd.listen(0, "127.0.0.1", r));
  cleanup.push(() => void fwd.close());
  return `http://127.0.0.1:${(fwd.address() as AddressInfo).port}`;
}

test("stale or foreign tokens get nothing", async () => {
  const w = await world();
  const routes: [string, string][] = [
    ["POST", "/api/v1/responses"],
    ["GET", "/api/v1/models"],
    ["POST", "/mcp"],
    ["GET", "/git/acme/app/bundle"],
    ["POST", "/git-token"],
  ];
  const call = (method: string, path: string, h: Record<string, string>) =>
    fetch(`${w.http.url}/sandbox${path}`, { method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...h }, ...(method === "POST" ? { body: JSON.stringify({ model: MODEL }) } : {}) });
  const other = w.id.mintSandboxToken(SandboxId.parse("sbx_ffffffffffffffffffffffff"), 1);
  const agent = w.id.mintAgentToken(AttemptId.parse("run-1"), 1);
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set gen = 2"));
  for (const [method, path] of routes) {
    // A verified token whose generation is not the row's, or whose box is gone, is told its session is over; one that doesn't verify, 401.
    for (const t of [w.token, other]) expect((await call(method, path, w.headers(t))).status).toBe(410);
    for (const t of [agent, "garbage"]) expect((await call(method, path, w.headers(t))).status).toBe(401);
    // Without the launcher's key, nothing is even looked at.
    expect((await call(method, path, { authorization: `Bearer ${w.id.mintSandboxToken(w.sbx, 2)}` })).status).toBe(403);
  }
  expect((await call("POST", "/hint", {})).status).toBe(403);
  expect(w.or.requests).toHaveLength(0);
  const gen2 = w.headers(w.id.mintSandboxToken(w.sbx, 2));
  expect((await call("GET", "/api/v1/models", gen2)).status).toBe(200);
  expect((await fetch(`${w.http.url}/sandbox/hint`, { method: "POST", headers: { [LAUNCHER_HEADER]: LAUNCHER_KEY }, body: JSON.stringify({ id: w.sbx, gen: 2, exitCode: 0 }) })).status).toBe(204);
  expect(w.woken()).toBe(1);
});

test("local repos need no code host account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-local-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const base = await makeRepo(join(dir, "demo.git"), 2);
  let tokens = 0;
  const local = localCodeHost(dir);
  const counting: CodeHost = { ...local, as: (r, a, o) => (tokens++, local.as(r, a, o)) };
  const w = await world({ spec: { repo: "local/demo", base: base[1] ?? "" }, codeHost: codeHostFor({ local: counting }), listed: (r) => r.startsWith("local/") });
  const r = await fetch(`${w.http.url}/sandbox/git/local/demo/bundle`, { headers: w.headers() });
  expect(r.status).toBe(200);
  const file = join(w.dir, "got.bundle");
  await Bun.write(file, r);
  expect(await sh(w.dir, "git", "bundle", "list-heads", file)).toContain(`${base[1]} refs/heads/main`);
  // The local arm hands git no credential: the empty token is all there is.
  expect(tokens).toBe(1);
  expect((await local.token("local/demo", "read")).token).toBe("");
});

test("bundles serve only the session's repos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-gh-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shas = await makeRepo(join(dir, "acme", "app.git"), 3);
  await makeRepo(join(dir, "acme", "lib.git"), 1);
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake: CodeHost = { reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const w = await world({ spec: { base: shas[0] ?? "", also: ["acme/lib"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }) });
  const get = (path: string) => fetch(`${w.http.url}/sandbox/git/${path}`, { headers: w.headers() });
  expect((await get("acme/secret/bundle")).status).toBe(403);
  expect((await get("acme/lib/bundle")).status).toBe(200);
  // A repo named in other capitals is the same repo (its fetch may fail here: the fake remote is a path, which is case-sensitive on Linux).
  expect((await get("Acme/Lib/bundle")).status).not.toBe(403);
  expect((await get("acme/app/bundle?have=nope")).status).toBe(400);
  // With `have`, the bundle needs it and carries only the newer commits.
  const r = await get(`acme/app/bundle?have=${shas[1]}`);
  expect(r.status).toBe(200);
  const file = join(w.dir, "inc.bundle");
  await Bun.write(file, r);
  // The bundle's header names what it needs (`-<sha>`): the box's commit, and nothing older travels.
  const header = (await Bun.file(file).text()).split("\n\n")[0] ?? "";
  expect(header).toContain(`-${shas[1]}`);
  expect(await sh(w.dir, "git", "bundle", "list-heads", file)).toContain(`${shas[2]} refs/heads/main`);
  // The box already holds the tip: it still gets a bundle it can fetch, as the runner does.
  const tip = await get(`acme/app/bundle?have=${shas[2]}`);
  expect(tip.status).toBe(200);
  const box = mkdtempSync(join(tmpdir(), "p6b-box-"));
  cleanup.push(() => rmSync(box, { recursive: true, force: true }));
  await sh(box, "git", "clone", "-q", join(dir, "acme", "app.git"), "repo");
  await Bun.write(join(box, "tip.bundle"), tip);
  await sh(join(box, "repo"), "git", "fetch", "-q", join(box, "tip.bundle"), "+refs/heads/*:refs/remotes/kernel/*");

  // The box holds the session branch's tip while main moved on: the bundle still carries the branch.
  await sh(join(dir, "acme", "app.git"), "git", "update-ref", "refs/heads/aidenhq/t1", shas[1] ?? "");
  const kept = await get(`acme/app/bundle?have=${shas[1]}`);
  await Bun.write(join(box, "kept.bundle"), kept);
  await sh(join(box, "repo"), "git", "fetch", "-q", join(box, "kept.bundle"), "+refs/heads/*:refs/remotes/kernel/*");
  expect(await sh(join(box, "repo"), "git", "rev-parse", "refs/remotes/kernel/aidenhq/t1")).toBe(shas[1] ?? "");

  // A base off the default branch travels under its own ref, so the box can check it out.
  const bare = join(dir, "acme", "app.git");
  const side = await sh(bare, "git", "commit-tree", `${shas[2]}^{tree}`, "-p", shas[2] ?? "", "-m", "side");
  await sh(bare, "git", "update-ref", "refs/heads/feat", side);
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set spec = jsonb_set(spec, '{base}', to_jsonb($1::text))", [side]));
  const off = await get("acme/app/bundle");
  await Bun.write(join(box, "off.bundle"), off);
  expect(await sh(box, "git", "bundle", "list-heads", join(box, "off.bundle"))).toContain(`${side} refs/aidenhq/base/${side}`);
  // A base only a PR ref holds is fetched by its sha.
  const pr = await sh(bare, "git", "commit-tree", `${shas[2]}^{tree}`, "-p", shas[2] ?? "", "-m", "pr");
  await sh(bare, "git", "update-ref", "refs/pull/1/head", pr);
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set spec = jsonb_set(spec, '{base}', to_jsonb($1::text))", [pr]));
  const viaPr = await get("acme/app/bundle");
  expect(viaPr.status).toBe(200);
  await Bun.write(join(box, "pr.bundle"), viaPr);
  expect(await sh(box, "git", "bundle", "list-heads", join(box, "pr.bundle"))).toContain(`${pr} refs/aidenhq/base/${pr}`);
});

// ADR 0024: an agent run's named repos come as a session's `also` do (the default branch); nothing else.
test("an agent box gets the bundles of its task's repos only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-agent-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shas = await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake = appHost(dir);
  const w = await world({ agent: { repos: ["acme/app"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }) });
  const get = (path: string) => fetch(`${w.http.url}/sandbox/git/${path}`, { headers: w.headers() });
  expect((await get("acme/secret/bundle")).status).toBe(403);
  const r = await get("acme/app/bundle");
  expect(r.status).toBe(200);
  // The read token is exactly the run's repos too: a listed repo it was not given gets none.
  const token = (repo: string) => w.post("/git-token", { repo });
  expect((await token("acme/app")).status).toBe(200);
  expect((await token("acme/secret")).status).toBe(403);
  const file = join(w.dir, "agent.bundle");
  await Bun.write(file, r);
  expect(await sh(w.dir, "git", "bundle", "list-heads", file)).toContain(`${shas.at(-1)} refs/heads/main`);
});

test("an agent's computer reads a repo its clone scope adds (the instance repo) and nothing more: no GitHub token, no upload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-clone-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "acme", "inst.git"), 1);
  const fake = appHost(dir);
  const w = await world({ agent: { repos: ["acme/app", "acme/inst"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (r) => r === "acme/app", clone: (r) => r.startsWith("acme/") });
  const get = (path: string) => fetch(`${w.http.url}/sandbox/git/${path}`, { headers: w.headers() });
  expect((await get("acme/inst/bundle")).status).toBe(200);
  expect((await get("acme/app/bundle")).status).toBe(200);
  const token = (repo: string) => w.post("/git-token", { repo });
  expect((await token("acme/app")).status).toBe(200);
  expect((await token("acme/inst")).status).toBe(403);
  // Without a clone scope the repo is as unreachable as ever.
  const plain = await world({ agent: { repos: ["acme/inst"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (r) => r === "acme/app" });
  expect((await fetch(`${plain.http.url}/sandbox/git/acme/inst/bundle`, { headers: plain.headers() })).status).toBe(403);
});

test("scope and provenance hold at use", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-scope-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shas = await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "other", "lib.git"), 1);
  const fake: CodeHost = { reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const codeHost = codeHostFor({ local: localCodeHost(dir), github: fake });
  const listed = (repo: string) => repo.startsWith("acme/");
  // The App covers it, but it is outside the legacy scope.
  expect(await repoScope("other/lib", { codeHost, listed })).toBe(false);
  expect(await repoScope("acme/app", { codeHost, listed })).toBe(true);
  expect(await repoScope("../etc", { codeHost, listed: () => true })).toBe(false);
  const w = await world({ spec: { base: shas[0] ?? "", also: ["other/lib"] }, codeHost, listed });
  expect((await fetch(`${w.http.url}/sandbox/git/other/lib/bundle`, { headers: w.headers() })).status).toBe(403);

  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'gh', 'pr_read', 'read')", [w.ws]);
    await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gh', 'pr_read')", [w.ws, w.agent]);
  });
  const client = await w.mcp();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["gh__pr_read"]);
  // Marked untrusted mid-session: the next calls see it at once.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await client.listTools()).tools).toEqual([]);
  const r = await client.callTool({ name: "gh__pr_read", arguments: {} });
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).toContain("unknown tool");
  expect(w.reads).toHaveLength(0);
});

test("a box's git token is a read token on one reachable repo, for a trusted session", async () => {
  const asked: [string, string][] = [];
  const fake: CodeHost = {
    reachable: async () => true, as: async () => ({ token: "", as: "app" }),
    defaultBranch: async () => "main",
    token: async (repo, access) => (asked.push([repo, access]), repo === "acme/broken" ? Promise.reject(new Error("the GitHub App is not installed")) : { token: `ghs_${repo.replace("/", "_")}`, expiresAt: new Date("2030-01-01T00:00:00Z") }),
    remote: (r) => r,
    openPulls: async () => [],
  };
  const codeHost = codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gt-"))), github: fake });
  const w = await world({ codeHost, listed: (repo) => repo.startsWith("acme/") || repo.startsWith("local/"), spec: { also: ["acme/other", "acme/broken"] } });
  const ask = (repo: unknown, h: Record<string, string> = w.headers()) => w.post("/git-token", { repo }, h);

  // Any repo in the legacy scope, not only the session's own, narrowed to one repository and to reading.
  const ok = await ask("acme/other");
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect(await ok.json()).toEqual({ token: "ghs_acme_other", expiresAt: "2030-01-01T00:00:00.000Z" });
  expect(asked).toEqual([["acme/other", "pulls"]]);

  // Outside the scope, malformed, local (no GitHub), a mint the App cannot make, and no sandbox token: no token, and the code host is not asked.
  expect((await ask("evil/repo")).status).toBe(403);
  expect((await ask("../etc")).status).toBe(400);
  expect((await ask(42)).status).toBe(400);
  expect((await ask("local/demo")).status).toBe(404);
  const broken = await ask("acme/broken");
  expect(broken.status).toBe(502);
  expect(await broken.text()).not.toContain("installed");
  expect((await ask("acme/app", { [LAUNCHER_HEADER]: LAUNCHER_KEY })).status).toBe(401);
  expect(asked).toEqual([["acme/other", "pulls"], ["acme/broken", "pulls"]]);

  // A session that holds code from outside its repository gets none, at once.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await ask("acme/other")).status).toBe(403);
  expect(asked).toHaveLength(2);
});

test("a box's gh without the App it needs says what the owner does, and the owner's GitHub connection says it too", async () => {
  // Signed in to GitHub with no App (or one not installed there): the session reaches the repos, but a box's `gh` gets only the App's token.
  const gaps: Record<string, AppGapKind> = { "acme/app": "not_set_up", "acme/other": "not_installed", "acme/narrow": "lacks" };
  const fake: CodeHost = {
    reachable: async (repo) => (repo === "acme/keyless" ? Promise.reject(new AppGap("broken", "GitHub refused the App's key")) : repo !== "acme/hidden"), as: async () => ({ token: "owner", as: "owner" }),
    defaultBranch: async () => "main",
    token: async (repo) => {
      const gap = gaps[repo];
      if (gap) throw new AppGap(gap, `no App for ${repo}`);
      return { token: "ghs_ok", expiresAt: new Date("2030-01-01T00:00:00Z") };
    },
    remote: (r) => r,
    openPulls: async () => [],
  };
  const needs: [string, AppGapKind | null][] = [];
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gap-"))), github: fake }), listed: (repo) => repo.startsWith("acme/"), appNeed: async (repo, gap) => void needs.push([repo, gap]), spec: { also: ["acme/other", "acme/narrow", "acme/keyless"] } });
  const ask = async (repo: string) => {
    const r = await w.post("/git-token", { repo }, w.headers());
    return { status: r.status, text: await r.text() };
  };
  const none = await ask("acme/app");
  expect(none).toEqual({ status: 403, text: "gh in agent computers needs the GitHub App: the owner creates it on the board at #/connections/setup/github?flow=app. Tell the owner; this is not a product bug." });
  expect((await ask("acme/other")).text).toContain("it is not installed on acme/other");
  expect((await ask("acme/narrow")).text).toContain("has not accepted the permissions");
  // Outside the owner's listing, or out of the install's reach: each refusal names its own fix, and no need is raised.
  expect((await ask("evil/repo")).text).toContain("the owner adds it in the GitHub module's settings");
  expect((await ask("acme/hidden")).text).toContain("signs in to GitHub on the board");
  // An App GitHub refuses fails even the reach check: it is still the App's own need, not "GitHub is down".
  expect(await ask("acme/keyless")).toEqual({ status: 502, text: expect.stringContaining("the owner removes it and creates it again") });
  // A repo the App serves, on a session whose own repo it is: a token, and the App's need clears.
  const fine = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gap-"))), github: fake }), listed: (repo) => repo.startsWith("acme/"), appNeed: async (repo, gap) => void needs.push([repo, gap]), spec: { repo: "acme/fine" } });
  expect((await fine.post("/git-token", { repo: "acme/fine" }, fine.headers())).status).toBe(200);
  expect(needs).toEqual([["acme/app", "not_set_up"], ["acme/other", "not_installed"], ["acme/narrow", "lacks"], ["acme/keyless", "broken"], ["acme/fine", null]]);
});

test("a box's token ask for a repository outside the list is a line on the github connection, cleared by a later ask that works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-scope-line-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let scope = ["acme/app"];
  const fake: CodeHost = {
    reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main",
    token: async (repo) => ({ token: `ghs_${repo.replace("/", "_")}`, expiresAt: new Date("2030-01-01T00:00:00Z") }),
    remote: (r) => r,
    openPulls: async () => [],
  };
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (repo) => scope.includes(repo), instanceRepo: "acme/instance", scopeNeed: true, spec: { also: ["other/lib"] } });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded')", [w.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{\"kind\":\"http\"}', 'connected')", [w.ws]);
  });
  const lines = async () =>
    z.array(z.object({ key: z.string().optional(), value: z.string(), hint: z.string().optional() })).nullable().parse((await w.db.store.pool.query("select lines from core.connections where workspace_id = $1 and name = 'github'", [w.ws])).rows[0]?.lines ?? null) ?? [];
  const ask = async (repo: string) => {
    const r = await w.post("/git-token", { repo }, w.headers());
    return { status: r.status, text: await r.text() };
  };
  const refused = await ask("other/lib");
  expect(refused.status).toBe(403);
  expect(refused.text).toContain("other/lib is not one of the repositories agents work on: the owner adds it in the GitHub module's settings");
  expect(await lines()).toEqual([{ key: "repos:other/lib", value: "other/lib is not one of the repositories agents work on: add it in the GitHub module's settings", hint: "#/agents/modules/github" }]);
  // The instance repository can never be added to the list: its refusal raises no line naming that setting.
  expect((await ask("acme/instance")).status).toBe(403);
  expect(await lines()).toHaveLength(1);
  // A caller the GitHub gate refuses gets the same refusal and records nothing: a third-party module's run and a
  // recipe-scoped one may name any repository, and each name would otherwise flood the connection and the owner.
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'strange', 'third-party', 'd', 'loaded')", [w.ws]);
    await tx.query("update core.agents set module = 'strange' where workspace_id = $1 and id = $2", [w.ws, w.agent]);
  });
  expect((await ask("other/unlisted")).status).toBe(403);
  expect((await lines()).map((l) => l.key)).toEqual(["repos:other/lib"]);
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.agents set module = null where workspace_id = $1 and id = $2", [w.ws, w.agent]);
    await tx.query("update core.tasks set tools = array['gh.pr_read'] where workspace_id = $1 and id = $2", [w.ws, w.task]);
  });
  expect((await ask("other/scoped")).status).toBe(403);
  expect((await lines()).map((l) => l.key)).toEqual(["repos:other/lib"]);
  await w.db.owner.tx((tx) => tx.query("update core.tasks set tools = null where workspace_id = $1 and id = $2", [w.ws, w.task]));
  // The owner adds it to the list: the next ask works, and the line goes.
  scope = ["acme/app", "other/lib"];
  expect((await ask("other/lib")).status).toBe(200);
  expect(await lines()).toEqual([]);
});

test("a repo that leaves the scope while its token is minting releases no credential", async () => {
  // The allowlist drops acme/other while GitHub is minting for it: the check before the mint passes, the one after it
  // must read the new scope. [R:core.box-no-credentials]
  let scope = ["acme/app", "acme/other"];
  let minted = 0;
  const fake: CodeHost = {
    reachable: async () => true, as: async () => ({ token: "", as: "app" }),
    defaultBranch: async () => "main",
    token: async (repo) => {
      minted++;
      // The owner's save commits while the mint is in flight.
      scope = ["acme/app"];
      return { token: `ghs_${repo.replace("/", "_")}`, expiresAt: new Date("2030-01-01T00:00:00Z") };
    },
    remote: (r) => r,
    openPulls: async () => [],
  };
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gt-"))), github: fake }), listed: (repo) => scope.includes(repo), spec: { also: ["acme/other"] } });
  const r = await w.post("/git-token", { repo: "acme/other" }, w.headers());
  expect(r.status).toBe(403);
  expect(await r.text()).not.toContain("ghs_");
  expect(minted).toBe(1);
});

test("a run's GitHub token is refused as legacy refused it: autonomy off, a third-party module's agent, a recipe-scoped run", async () => {
  const fake: CodeHost = { reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async (repo) => ({ token: `ghs_${repo}`, expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => r, openPulls: async () => [] };
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gt-"))), github: fake }), listed: () => true });
  const ask = async () => (await w.post("/git-token", { repo: "acme/app" }, w.headers())).status;
  expect(await ask()).toBe(200);
  // Autonomy is read from its row, in the gate's own transaction, not a view a save may not have reached yet.
  await w.db.owner.tx((tx) => tx.query("insert into core.settings (workspace_id, key, value) values ($1, 'autonomy', '\"off\"'::jsonb) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws]));
  expect(await ask()).toBe(403);
  await w.db.owner.tx((tx) => tx.query("update core.settings set value = '\"tier0\"'::jsonb where workspace_id = $1 and key = 'autonomy'", [w.ws]));
  expect(await ask()).toBe(200);
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'strange', 'third-party', 'd', 'loaded')", [w.ws]);
    await tx.query("update core.agents set module = 'strange' where workspace_id = $1 and id = $2", [w.ws, w.agent]);
  });
  expect(await ask()).toBe(403);
  await w.db.owner.tx((tx) => tx.query("update core.agents set module = null where workspace_id = $1 and id = $2", [w.ws, w.agent]));
  expect(await ask()).toBe(200);
  await w.db.owner.tx((tx) => tx.query("update core.tasks set tools = array['gh.pr_read'] where workspace_id = $1 and id = $2", [w.ws, w.task]));
  expect(await ask()).toBe(403);
  await w.db.owner.tx((tx) => tx.query("update core.tasks set tools = null where workspace_id = $1 and id = $2", [w.ws, w.task]));
  expect(await ask()).toBe(200);
  await w.db.owner.tx((tx) => tx.query("insert into core.inputs (workspace_id, agent_id, task_id, revision, key, sender, authority, body, tools) values ($1, $2, $3, 1, 'scoped', '{\"kind\":\"system\"}', 'owner', '{\"kind\":\"comment\"}', array['gh.pr_read'])", [w.ws, w.agent, w.task]));
  expect(await ask()).toBe(403);
});

test("a mark that lands during a read withholds its result", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let started = () => {};
  const inRead = new Promise<void>((r) => (started = r));
  const w = await world({ reads: async () => (started(), await held, "SECRET-DATA") });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'gh', 'pr_read', 'read')", [w.ws]);
    await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gh', 'pr_read')", [w.ws, w.agent]);
  });
  const client = await w.mcp();
  const call = client.callTool({ name: "gh__pr_read", arguments: {} });
  await inRead;
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  release();
  const r = await call;
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).not.toContain("SECRET-DATA");
});

test("read tools only, and none when untrusted", async () => {
  const w = await world({ reads: (_r, c) => ({ read: c.tool }) });
  await w.db.owner.tx(async (tx) => {
    for (const [conn, tool, access] of [["gh", "pr_read", "read"], ["gh", "pr_comment", "write"], ["core", "code_session", "write"], ["code", "push", "write"], ["core", "task_get", "read"]] as const) {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, $3, $4)", [w.ws, conn, tool, access]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4)", [w.ws, w.agent, conn, tool]);
    }
  });
  await w.db.owner.tx((tx) => tx.query("update core.tools set fenced = true where tool = 'pr_read'"));
  const client = await w.mcp();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["gh__pr_read"]);
  const ok = await client.callTool({ name: "gh__pr_read", arguments: { n: 1 } });
  expect(ok.isError).toBeFalsy();
  // A fenced tool's result reads to the harness as it would to the agent: marked as data.
  expect(JSON.stringify(ok.content)).toContain("pr_read");
  expect(JSON.stringify(ok.content)).toContain("<untrusted-data");
  // The call acts as the attempt that holds the work item now.
  expect(w.reads[0]?.ref.attempt).toBe(AttemptId.parse("run-1"));
  for (const name of ["gh__pr_comment", "core__code_session", "code__push"]) {
    const r = await client.callTool({ name, arguments: {} });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("unknown tool");
  }
  expect(w.reads).toHaveLength(1);
  // A successor not yet claimed: the harness retries.
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.pending set live_run = 'run-2'");
    await tx.query("update core.attempts set state = 'superseded'");
  });
  const between = await fetch(`${w.http.url}/sandbox/mcp`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  expect(between.status).toBe(503);
  // An untrusted session gets no tools at all.
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set untrusted = true"));
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-2', $2, $3, 's2', 'w1', 'owner', 1)", [w.ws, w.agent, w.task]);
  });
  expect((await (await w.mcp()).listTools()).tools).toEqual([]);
});

test("the App's token is narrowed to one repo and cached", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const calls: { method: string; path: string; body: unknown; auth: string }[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth });
    if (url.pathname === "/repos/acme/app/installation") return Response.json({ id: 7, permissions: { contents: "read", pull_requests: "read", metadata: "read" } });
    if (url.pathname === "/repos/acme/none/installation") return Response.json({}, { status: 404 });
    if (url.pathname === "/app/installations/7/access_tokens") return Response.json({ token: `ghs_${calls.length}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    if (url.pathname === "/graphql") {
      const ref = (JSON.parse(String(init?.body)) as { variables: { ref: string } }).variables.ref;
      if (ref === "refs/heads/broken") return Response.json({ data: null, errors: [{ message: "x" }] });
      if (ref === "refs/heads/hidden") return Response.json({ data: { repository: null } });
      return Response.json({ data: { repository: { ref: ref === "refs/heads/topic" ? { associatedPullRequests: { nodes: [{ number: 12, baseRepository: { nameWithOwner: "upstream/app" } }] } } : null } } });
    }
    return Response.json({}, { status: 500 });
  };
  const gh = githubCodeHost((n) => (n === "github-app/app_id" ? "123" : n === "github-app/key.pem" ? pem : undefined), { fetchImpl: Object.assign(fetchImpl, { preconnect: () => {} }), api: "https://api.test" });
  expect(await gh.reachable("acme/app")).toBe(true);
  expect(await gh.reachable("acme/none")).toBe(false);
  const t1 = await gh.token("acme/app", "read");
  const t2 = await gh.token("acme/app", "read");
  expect(t2.token).toBe(t1.token);
  // The connections' `install` account is the same client: it reads the same caches, so no second lookup or mint.
  expect((await gh.app.token("acme/app", { contents: "read" }))?.token).toBe(t1.token);
  const minted = calls.filter((c) => c.path.endsWith("/access_tokens"));
  expect(minted).toHaveLength(1);
  expect(calls.filter((c) => c.path.endsWith("/installation") && c.path.includes("acme/app"))).toHaveLength(1);
  expect(minted[0]?.body).toEqual({ repositories: ["app"], permissions: { contents: "read" } });
  // The JWT is the App's, signed RS256 with its key.
  const [h, p, s] = (minted[0]?.auth.slice("Bearer ".length) ?? "").split(".");
  expect(JSON.parse(Buffer.from(p ?? "", "base64url").toString())).toMatchObject({ iss: "123" });
  expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, s ?? "", "base64url")).toBe(true);
  await expect(gh.token("../x", "read")).rejects.toThrow("not a repository");
  // A branch's open PRs come from its head-ref association, into any repo of the network; an unreadable answer throws.
  expect(await gh.openPulls("acme/app", "topic")).toEqual([{ number: 12, repo: "upstream/app" }]);
  expect(await gh.openPulls("acme/app", "fresh")).toEqual([]);
  await expect(gh.openPulls("acme/app", "broken")).rejects.toThrow("could not list");
  await expect(gh.openPulls("acme/app", "hidden")).rejects.toThrow("could not be checked");
});

test("a box op asks as the attempt that holds the session, never for an untrusted or ended one", async () => {
  const w = await world();
  const r = await w.post("/v1/jobtools/module/design/login", { app: "acme", agent: "someone-else", task: "another-task" });
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  // The caller is the kernel's record of the attempt, whatever the body names.
  // The session's own record goes with it: its box, its repo, and whether it started at its default branch's head.
  expect(w.asked).toEqual([{ ref: w.ref, module: "design", op: "login", body: { app: "acme", agent: "someone-else", task: "another-task" }, session: { sandbox: w.sbx, gen: 1, repos: ["acme/app"], defaultBase: true } }]);
  expect((await w.post("/v1/jobtools/module/Design/login", {})).status).toBe(404);
  // Without the launcher's key, with another token, untrusted, or once the work item has no live attempt: nothing is asked.
  expect((await w.post("/v1/jobtools/module/design/login", {}, { authorization: `Bearer ${w.token}` })).status).toBe(403);
  expect((await w.post("/v1/jobtools/module/design/login", {}, w.headers(w.id.mintSandboxToken(w.sbx, 2)))).status).toBe(410);
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await w.post("/v1/jobtools/module/design/login", {})).status).toBe(403);
  await w.db.owner.tx((tx) => tx.query("delete from core.code_untrusted"));
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'exited'"));
  expect((await w.post("/v1/jobtools/module/design/login", {})).status).toBe(410);
  expect(w.asked).toHaveLength(1);
  // A session marked untrusted while the module answered gets nothing of the answer.
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'running'"));
  const marked = await w.post("/v1/jobtools/module/design/mark", {});
  expect(marked.status).toBe(403);
  expect(await marked.text()).toBe("forbidden");
});

test("an agent run's own computer asks box ops as a coding session does: its named repos, brought at their default branch", async () => {
  const w = await world({ agent: { repos: ["acme/app", "acme/docs"] } });
  const r = await w.post("/v1/jobtools/module/design/app-session", { app: "acme" });
  expect(r.status).toBe(200);
  expect(w.asked).toEqual([{ ref: w.ref, module: "design", op: "app-session", body: { app: "acme" }, session: { sandbox: w.sbx, gen: 1, repos: ["acme/app", "acme/docs"], defaultBase: true } }]);
  // A later box on the same workspace (or a relaunched generation) holds whatever earlier runs checked out: not the default base.
  await w.db.owner.tx((tx) => tx.query("insert into core.sandboxes (workspace_id, id, kind, work_item, state, spec, deadline_at, volume, created_at) select workspace_id, 'sbx_00000000000000000000000a', kind, work_item, 'collected', spec, deadline_at, volume, created_at - interval '1 hour' from core.sandboxes where id = $1", [w.sbx]));
  expect((await w.post("/v1/jobtools/module/design/app-session", { app: "acme" })).status).toBe(200);
  expect(w.asked.at(-1)?.session).toMatchObject({ defaultBase: false });
  // Never from an untrusted run.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await w.post("/v1/jobtools/module/design/app-session", { app: "acme" })).status).toBe(403);
  expect(w.asked).toHaveLength(2);
});

test("an agent run's streamed text reaches the live preview as the attempt that holds it; a coding session's never does", async () => {
  const got: { ref: AttemptRef; delta: string }[] = [];
  const w = await world({ agent: {}, stream: (ref, delta) => void got.push({ ref, delta }) });
  expect((await w.post("/stream", { text: "Checking the deploy" })).status).toBe(204);
  expect(got).toEqual([{ ref: w.ref, delta: "Checking the deploy" }]);
  expect((await w.post("/stream", { nope: 1 })).status).toBe(400);
  const code = await world({ stream: (ref, delta) => void got.push({ ref, delta }) });
  expect((await code.post("/stream", { text: "x" })).status).toBe(403);
  expect(got).toHaveLength(1);
});

test("a box's app session browses its app read-only through the gate, as the attempt's agent, while every check holds", async () => {
  const w = await world();
  // A stand-in gate: it asks the kernel about the session's token on every request, as the real one does (/v1/gate/app-session).
  const seen: { method: string; url: string; host: string | null; token: string | null; cookie: string | null; identity?: string }[] = [];
  const gate = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      if (req.headers.get("x-aidenhq-gate") !== "gate-secret") return new Response("unauthorized", { status: 401 });
      const token = req.headers.get("x-aidenhq-app-session");
      const host = req.headers.get("host");
      const s = token && host ? await w.sessions.check(token, host.replace(/\.app-session\.internal$/, "")) : undefined;
      seen.push({ method: req.method, url: new URL(req.url).pathname + new URL(req.url).search, host, token, cookie: req.headers.get("cookie"), ...(s ? { identity: s.identity } : {}) });
      if (!s) return new Response("unauthorized", { status: 401 });
      const h = new Headers({ "content-type": "text/html", "x-aidenhq-identity": s.identity });
      h.append("set-cookie", "theme=dark; Path=/");
      h.append("set-cookie", "aidenhq-app-session=forged; Path=/");
      return new Response("<h1>roadmap</h1>", { headers: h });
    },
  });
  w.gate.url = `http://127.0.0.1:${gate.port}`;
  try {
    let recheck = true;
    let rechecks = 0;
    const allowed = async () => (rechecks++, recheck);
    await w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'apps-platform', 'official', 'd', 'loaded', true)", [w.ws]);
      await tx.query("insert into core.apps (workspace_id, name, module, owner, decl, address) values ($1, 'roadmap', 'apps-platform', 'a', '{}', '10.232.0.2:8080')", [w.ws]);
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', 'code_session', 'write'), ($1, 'apps', 'app_view', 'read')", [w.ws]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'code_session'), ($1, $2, 'apps', 'app_view')", [w.ws, w.agent]);
    });
    const q = w.db.store.pool.query.bind(w.db.store.pool);
    const m = await w.sessions.mint(q, w.ref, { sandbox: w.sbx, gen: 1 }, "roadmap", allowed);
    if (!("cookie" in m)) throw new Error(m.refused);
    expect(m.cookie.name).toBe("aidenhq-app-session");
    expect(await w.sessions.mint(q, w.ref, { sandbox: w.sbx, gen: 1 }, "nope", allowed)).toEqual({ refused: "no enabled app nope" });
    const get = (path: string, h: Record<string, string> = {}, method = "GET") =>
      fetch(`${w.http.url}/sandbox/app-session/${path}`, { method, headers: { [LAUNCHER_HEADER]: LAUNCHER_KEY, cookie: `theme=light; aidenhq-app-session=${m.cookie.value}; better-auth.session_token=board`, "x-aidenhq-app-session": "forged", ...h } });

    const r = await get("roadmap/plans?week=2");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("<h1>roadmap</h1>");
    // The app's own cookie comes back; neither a cookie named like an AidenHQ credential nor the identity header ever does.
    expect(r.headers.getSetCookie()).toEqual(["theme=dark; Path=/"]);
    expect(r.headers.get("x-aidenhq-identity")).toBeNull();
    // Never cached: each load meets the per-request check.
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(seen[0]).toMatchObject({ method: "GET", url: "/plans?week=2", host: "roadmap.app-session.internal", token: m.cookie.value, cookie: "theme=light" });
    // The kernel's own read-only member identity, as the attempt's agent: the box never holds it.
    const claims = JSON.parse(Buffer.from((seen[0]?.identity ?? "").split(".")[1] ?? "", "base64url").toString());
    expect(claims).toMatchObject({ iss: "aidenhq-apps", aud: "roadmap", sub: "agent:a", kind: "agent", role: "member", methods: ["GET", "HEAD"], idp: "aidenhq-apps" });
    expect(await w.sessions.check(m.cookie.value, "roadmap")).toMatchObject({ origin: "http://roadmap.app-session.localhost:8200" });
    expect((await get("roadmap", {}, "HEAD")).status).toBe(200);

    // Only the launcher sends it; a write, another app's host, or no session is refused before the gate sees anything.
    const n = seen.length;
    expect((await fetch(`${w.http.url}/sandbox/app-session/roadmap/`, { headers: { cookie: `aidenhq-app-session=${m.cookie.value}` } })).status).toBe(403);
    expect(await w.sessions.relay(new Request("http://k/x", { method: "POST", headers: { cookie: `aidenhq-app-session=${m.cookie.value}` } }), "roadmap", "x")).toHaveProperty("status", 405);
    const other = await get("notes/");
    expect([other.status, await other.text()]).toEqual([401, "sign in first\n"]);
    const none = await get("roadmap/", { cookie: `aidenhq-app-session=ahqb_${"A".repeat(43)}` });
    expect([none.status, await none.text()]).toEqual([401, "sign in first\n"]);
    expect(seen).toHaveLength(n);

    // Each way a session ends signs it out for good: the attempt's app_view grant revoked, the module's word withdrawn, the
    // session marked untrusted, the box's work item held by another attempt.
    const ends: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["grant", () => w.db.owner.tx((tx) => tx.query("delete from core.grants where tool = 'app_view'")), () => w.db.owner.tx((tx) => tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'apps', 'app_view')", [w.ws, w.agent]))],
      ["module", async () => ((recheck = false), w.db.owner.tx((tx) => tx.query("select 1"))), async () => (recheck = true)],
      ["untrusted", () => w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task])), () => w.db.owner.tx((tx) => tx.query("delete from core.code_untrusted"))],
    ];
    for (const [why, end, undo] of ends) {
      // The module is asked again only after half a minute: a session minted just now is asked again at once when it ends.
      const s = await w.sessions.mint(q, w.ref, { sandbox: w.sbx, gen: 1 }, "roadmap", why === "module" ? async () => false : allowed);
      if (!("cookie" in s)) throw new Error(s.refused);
      expect([why, (await get("roadmap/", { cookie: `aidenhq-app-session=${s.cookie.value}` })).status]).toEqual([why, 200]);
      await end();
      if (why === "module") {
        expect(await w.sessions.check(s.cookie.value, "roadmap")).toBeDefined(); // within its half minute
        w.clock.skew += 31_000;
      }
      expect([why, (await get("roadmap/", { cookie: `aidenhq-app-session=${s.cookie.value}` })).status]).toEqual([why, 401]);
      await undo();
      expect([why, (await get("roadmap/", { cookie: `aidenhq-app-session=${s.cookie.value}` })).status]).toEqual([why, 401]);
    }
    await w.db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'exited'"));
    expect((await get("roadmap/")).status).toBe(401);
  } finally {
    await gate.stop(true);
  }
});

test("an agent box's MCP is its run's: every tool it offers, as the item's owner, one call at a time", async () => {
  const order: string[] = [];
  const as: string[] = [];
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const tools = [
    { name: "core__task_get", description: "read a task", inputSchema: { type: "object" }, ack: false },
    { name: "gh__pr_comment", description: "comment", inputSchema: { type: "object" }, ack: false },
    { name: "core__task_comment", description: "comment on a task", inputSchema: { type: "object" }, ack: true },
  ];
  const calls: AgentCalls = {
    tools: async (c) => (c.untrusted ? tools.filter((t) => t.name.startsWith("core__")) : tools),
    listed: async () => {}, released: async () => {}, unrecorded: async () => {},
    offers: async (c, name) => (c.untrusted ? tools.filter((t) => t.name.startsWith("core__")) : tools).some((t) => t.name === name),
    async call(c, name, args) {
      as.push(`${c.ref.attempt} ${c.item}${c.untrusted ? " untrusted" : ""}`);
      order.push(`start ${name}`);
      if (name === "gh__pr_comment") await held;
      order.push(`end ${name}`);
      return { text: `did ${name} ${JSON.stringify(args)}`, isError: false };
    },
  };
  const w = await world({ agentCalls: calls, agent: {} });
  const client = await w.mcp();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["core__task_get", "gh__pr_comment", "core__task_comment"]);
  // A call asked while another runs waits for it.
  const a = client.callTool({ name: "gh__pr_comment", arguments: { body: "x" } });
  await until("the first call starts", async () => order.length === 1);
  const b = client.callTool({ name: "core__task_get", arguments: {} });
  await Bun.sleep(200); // sleep: the second call would have started by now if it did not wait
  expect(order).toEqual(["start gh__pr_comment"]);
  // Marked untrusted while the second call waits: it starts as an untrusted run's call.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  release();
  const [ra, rb] = await Promise.all([a, b]);
  expect(order).toEqual(["start gh__pr_comment", "end gh__pr_comment", "start core__task_get", "end core__task_get"]);
  // A connection's write result ran while the mark landed: withheld like a read's.
  expect(ra.isError).toBe(true);
  expect(JSON.stringify(ra.content)).not.toContain("did gh__pr_comment");
  // The core's acknowledgement of its own write is released whatever happened since.
  expect(JSON.stringify((await client.callTool({ name: "core__task_comment", arguments: {} })).content)).toContain("did core__task_comment");
  expect(rb.isError).toBeFalsy();
  // Each call acts as the attempt that holds the box's work item now, as its token resolves when the call starts.
  expect(as).toEqual(["run-1 w1", "run-1 w1 untrusted", "run-1 w1 untrusted"]);
  // A task marked untrusted: only what an untrusted run is offered is listed.
  expect((await (await w.mcp()).listTools()).tools.map((t) => t.name)).toEqual(["core__task_get", "core__task_comment"]);
  // A successor not yet claimed: the harness retries.
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.pending set live_run = 'run-2'");
    await tx.query("update core.attempts set state = 'superseded'");
  });
  const between = await fetch(`${w.http.url}/sandbox/mcp`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  expect(between.status).toBe(503);
});

test("a mark that lands during an agent run's call withholds a connection tool's result", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let started = () => {};
  const inCall = new Promise<void>((r) => (started = r));
  let unrecorded = 0;
  const w = await world({
    agent: {},
    agentCalls: {
      tools: async (c) => (c.untrusted ? [] : [{ name: "gh__pr_read", description: "", inputSchema: {}, ack: false }]),
      listed: async () => {}, released: async () => {}, unrecorded: async () => void unrecorded++,
      offers: async (c, name) => !c.untrusted && name === "gh__pr_read",
      call: async () => (started(), await held, { text: "SECRET-DATA", isError: false }),
    },
  });
  const client = await w.mcp();
  const call = client.callTool({ name: "gh__pr_read", arguments: {} });
  await inCall;
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  release();
  const r = await call;
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).not.toContain("SECRET-DATA");
  // The box got an answer other than the call's recorded one: the run's record is marked not whole.
  expect(unrecorded).toBe(1);
});

test("an agent box whose attempt does not wait on it is told to ask again", async () => {
  const w = await world({ agent: {}, agentCalls: { tools: async () => undefined, listed: async () => {}, released: async () => {}, unrecorded: async () => {}, offers: async () => false, call: async () => ({ text: "", isError: true }) } });
  const r = await fetch(`${w.http.url}/sandbox/mcp`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  expect(r.status).toBe(503);
});

test("a coding session's box is never served as an agent run", async () => {
  let asked = 0;
  const w = await world({ agentCalls: { tools: async () => (asked++, []), listed: async () => {}, released: async () => {}, unrecorded: async () => {}, offers: async () => false, call: async () => (asked++, { text: "", isError: false }) } });
  await (await w.mcp()).listTools();
  expect(asked).toBe(0);
});

test("an agent run's `aidenhq publish` uploads its branch through the box listener, then calls its code.publish (reviewed when asked)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-publish-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake = appHost(dir);
  const called: { name: string; args: unknown }[] = [];
  const tools = ["code__publish", "code__publish_reviewed"].map((name) => ({ name, description: name, inputSchema: { type: "object" }, ack: false }));
  const agentCalls: AgentCalls = {
    tools: async () => tools,
    listed: async () => {}, released: async () => {}, unrecorded: async () => {},
    offers: async (_c, name) => tools.some((t) => t.name === name),
    call: async (_c, name, args) => (called.push({ name, args }), name === "code__publish" ? { text: "error: needs_review:\nthis push needs review", isError: true } : { text: "{\"repo\":\"acme/app\"}", isError: false }),
  };
  const w = await world({ agent: { repos: ["acme/app"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), agentCalls, listed: (r) => r === "acme/app" });
  const grant = (tool: string) =>
    w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', $2, 'write') on conflict do nothing", [w.ws, tool]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', $3)", [w.ws, w.agent, tool]);
    });
  const gateway = await boxListener(w);
  // The run's workspace: the clone the runner brought, a commit on a branch.
  const ws = join(dir, "workspace");
  await sh(dir, "git", "clone", "-q", join(dir, "acme", "app.git"), join(ws, "app"));
  await sh(join(ws, "app"), "git", "remote", "set-url", "origin", "aidenhq://acme/app");
  await sh(join(ws, "app"), "git", "checkout", "-q", "-b", "agent/1/fix");
  await Bun.write(join(ws, "app", "fix.txt"), "fixed\n");
  await sh(join(ws, "app"), "git", "add", "-A");
  await sh(join(ws, "app"), "git", "commit", "-q", "-m", "fix");
  const sha = await sh(join(ws, "app"), "git", "rev-parse", "HEAD");
  // The record self-review.ts leaves beside the clone's git data for a branch's head: `aidenhq publish` takes only a head with one.
  const reviewed = (dir: string, branch: string, head: string) => Bun.write(join(dir, ".git", `self-review-${createHash("sha256").update(branch).digest("hex")}.json`), JSON.stringify({ base: head, head, open: 0, runs: 1 }));
  // Run alongside the kernel in this process, so never a blocking spawn.
  const cli = async (repo: string, branch: string, verb = "publish") => {
    const p = Bun.spawn(["sh", join(import.meta.dir, "../../image/bin/aidenhq"), verb, repo, branch], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", AIDENHQ_SANDBOX_TOKEN: w.token, AIDENHQ_GATEWAY_URL: gateway, AIDENHQ_WORKSPACE: ws },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };

  // A head no self-review ran on is not sent: exit 2, nothing uploaded and no call made, until the record names exactly that head.
  const unreviewed = await cli("acme/app", "agent/1/fix");
  expect(unreviewed.code).toBe(2);
  expect(unreviewed.err).toContain(`acme/app agent/1/fix at ${sha.slice(0, 12)} has no self-review`);
  expect(unreviewed.err).toContain("nothing was published");
  expect(called).toEqual([]);
  await reviewed(join(ws, "app"), "agent/1/fix", "0".repeat(40));
  expect((await cli("acme/app", "agent/1/fix")).code).toBe(2);
  await reviewed(join(ws, "app"), "agent/1/fix", sha);
  // An agent that may not publish code stages nothing.
  const refused = await cli("acme/app", "agent/1/fix");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("may not publish code");
  await grant("publish");
  const r = await cli("acme/app", "agent/1/fix");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`acme/app agent/1/fix at ${sha.slice(0, 12)}`);
  // The branch is on the code host now: the clone's origin/<branch> says so (self-review reads it to tell a push onto an open PR).
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/remotes/origin/agent/1/fix")).toBe(sha);
  // The push needs review: the command asks code.publish, then code.publish_reviewed, for the repo and branch it uploaded.
  expect(called).toEqual([
    { name: "code__publish", args: { repo: "acme/app", branch: "agent/1/fix", head: sha } },
    { name: "code__publish_reviewed", args: { repo: "acme/app", branch: "agent/1/fix", head: sha } },
  ]);
  // Staged in the kernel's cache under this run and branch: what code.publish pushes.
  expect(await sh(dir, "git", "--git-dir", join(w.dir, "git", "acme", "app.git"), "rev-parse", stagedRef(w.sbx, "agent/1/fix"))).toBe(sha);

  // A repo outside the scope takes no upload, and no call is made.
  await sh(dir, "git", "clone", "-q", join(dir, "acme", "secret.git"), join(ws, "secret"));
  await sh(join(ws, "secret"), "git", "remote", "set-url", "origin", "aidenhq://acme/secret");
  await sh(join(ws, "secret"), "git", "commit", "-q", "--allow-empty", "-m", "x");
  await reviewed(join(ws, "secret"), "main", await sh(join(ws, "secret"), "git", "rev-parse", "HEAD"));
  const out = await cli("acme/secret", "main");
  expect(out.code).toBe(1);
  expect(out.err).toContain("acme/secret is not one of the repositories agents work on");
  // Nor does an untrusted run, nor a bundle that isn't one commit of the repo.
  const post = (body: BodyInit, t = w.token) => fetch(`${w.http.url}/sandbox/git/acme/app/publish?branch=agent/1/fix`, { method: "POST", headers: w.headers(t), body });
  expect((await post("not a bundle")).status).toBe(422);
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await post("not a bundle")).status).toBe(403);
  expect(called).toHaveLength(2);
});

test("an agent run's `aidenhq clone` makes or refreshes a clone from the kernel's bundle, and `ship checkout` puts a PR's head on ship-pr-<n>", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-clone-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const [first] = await makeRepo(join(dir, "acme", "app.git"), 1);
  if (!first) throw new Error("no commit made");
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake = appHost(dir);
  const w = await world({ agent: { repos: ["acme/app"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (r) => r === "acme/app" });
  const gateway = await boxListener(w);
  const ws = join(dir, "workspace");
  await sh(dir, "mkdir", "-p", ws);
  // GitHub's address for the repo is the bare repo here (a PR's head is fetched from github.com with the box's read token).
  const gitconfig = join(dir, "gitconfig");
  await Bun.write(gitconfig, `[url "file://${join(dir, "acme", "app.git")}"]\n\tinsteadOf = https://github.com/acme/app\n`);
  // The box's `gh` answers the PR's head repository: the repo itself, or the fork the test names.
  const bin = join(dir, "bin");
  await sh(dir, "mkdir", "-p", bin);
  await Bun.write(join(bin, "gh"), '#!/bin/sh\nprintf "%s\\tagent/5/fix\\n" "${FAKE_PR_HEAD_REPO:-acme/app}"\n');
  await sh(dir, "chmod", "755", join(bin, "gh"));
  let headRepo = "acme/app";
  const aidenhqIn = async (workspace: string, ...args: string[]) => {
    const p = Bun.spawn(["sh", join(import.meta.dir, "../../image/bin/aidenhq"), ...args], { stdout: "pipe", stderr: "pipe", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_PR_HEAD_REPO: headRepo, HOME: dir, GIT_CONFIG_GLOBAL: gitconfig, AIDENHQ_SANDBOX_TOKEN: w.token, AIDENHQ_GATEWAY_URL: gateway, AIDENHQ_WORKSPACE: workspace } });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  const aidenhq = (...args: string[]) => aidenhqIn(ws, ...args);

  // A folder of the repo's name taken by another repository: the clone goes to <org>--<name>, as the run's start does.
  const crowded = join(dir, "crowded");
  await sh(dir, "mkdir", "-p", join(crowded, "app"));
  await sh(join(crowded, "app"), "git", "init", "-q", "-b", "main");
  expect((await aidenhqIn(crowded, "clone", "acme/app")).out).toContain(`acme/app: cloned into ${join(crowded, "acme--app")}`);
  await sh(dir, "rm", "-rf", join(crowded, "acme--app"));
  expect((await aidenhqIn(crowded, "clone", "acme/app")).out).toContain(`cloned into ${join(crowded, "acme--app")}`);

  // No clone yet: one is made at /workspace/<name>, its origin the kernel's address.
  const made = await aidenhq("clone", "acme/app");
  expect(made.err).toBe("");
  expect(made.out).toContain(`acme/app: cloned into ${join(ws, "app")}`);
  expect(await sh(join(ws, "app"), "git", "config", "--get", "remote.origin.url")).toBe("aidenhq://acme/app");
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/remotes/origin/main")).toBe(first);
  // The remote moves on: a refresh brings origin/main, never touching the agent's own branch or files.
  const upstream = mkdtempSync(join(tmpdir(), "p6b-up-"));
  cleanup.push(() => rmSync(upstream, { recursive: true, force: true }));
  await sh(upstream, "git", "clone", "-q", join(dir, "acme", "app.git"), "w");
  const up = join(upstream, "w");
  await Bun.write(join(up, "g.txt"), "g\n");
  await sh(up, "git", "add", "-A");
  await sh(up, "git", "commit", "-q", "-m", "second");
  await sh(up, "git", "push", "-q", "origin", "main");
  const second = await sh(up, "git", "rev-parse", "HEAD");
  await sh(join(ws, "app"), "git", "checkout", "-q", "-b", "mine");
  const refreshed = await aidenhq("clone", "acme/app");
  expect(refreshed.out).toContain(`acme/app: origin/main is at ${second.slice(0, 12)} in ${join(ws, "app")}`);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/remotes/origin/main")).toBe(second);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine");
  expect((await aidenhq("clone", "--keep", "acme/app")).out).toContain("kept as it is");
  // The full address people paste is the same repository.
  expect((await aidenhq("clone", "--keep", " https://github.com/acme/app.git ")).out).toContain("acme/app: kept as it is");
  const gitlab = await aidenhq("clone", "https://gitlab.com/acme/app");
  expect(gitlab.code).toBe(2);
  expect(gitlab.err).toContain("for example acme/api or https://github.com/acme/api");
  // A repo outside the run's own is refused, and a bad name never reaches the kernel.
  const out = await aidenhq("clone", "acme/secret");
  expect(out.code).toBe(1);
  expect(out.err).toContain("was refused (403)");
  expect((await aidenhq("clone", "not-a-repo")).code).toBe(2);
  // A dot-prefixed repository name is the parser's to accept: the kernel refuses this one as outside the run's scope, never as a bad name.
  const dotted = await aidenhq("clone", "https://github.com/acme/.github");
  expect(dotted.code).toBe(1);
  expect(dotted.err).toContain("the bundle of acme/.github was refused (403)");

  // A PR's head: `refs/pull/5/head` of the repo, fetched with the box's read token and put on ship-pr-5.
  await sh(up, "git", "checkout", "-q", "-b", "pr");
  await Bun.write(join(up, "pr.txt"), "pr\n");
  await sh(up, "git", "add", "-A");
  await sh(up, "git", "commit", "-q", "-m", "pr work");
  const head = await sh(up, "git", "rev-parse", "HEAD");
  await sh(up, "git", "push", "-q", "origin", "HEAD:refs/pull/5/head");
  const link = "https://github.com/acme/app/pull/5";
  expect((await aidenhq("ship", "checkout", link, "b".repeat(40))).err).toContain("is at");
  // A fork's PR is outside code: never checked out in this box. A malformed argument is refused before anything is asked.
  headRepo = "evil/app";
  expect((await aidenhq("ship", "checkout", link, head)).err).toContain("a fork's code is outside code");
  headRepo = "acme/app";
  expect((await aidenhq("ship", "checkout", `${link}\nhttps://github.com/acme/app/pull/6`, head)).code).toBe(2);
  expect((await aidenhq("ship", "checkout", "https://githubxcom/acme/app/pull/5", head)).code).toBe(2);
  expect((await aidenhq("ship", "checkout", link, `${head}\n${head}`)).code).toBe(2);
  // Uncommitted work is never dropped.
  await Bun.write(join(ws, "app", "scratch.txt"), "x\n");
  expect((await aidenhq("ship", "checkout", link, head)).err).toContain("uncommitted changes");
  await sh(join(ws, "app"), "rm", "scratch.txt");
  // An ignored file the PR tracks would be overwritten without a word: refused as well.
  await Bun.write(join(ws, "app", ".git", "info", "exclude"), "pr.txt\n");
  await Bun.write(join(ws, "app", "pr.txt"), "mine\n");
  const clash = await aidenhq("ship", "checkout", link, head);
  expect(clash.code).toBe(2);
  expect(clash.err).toContain("an ignored file the PR tracks (pr.txt)");
  await sh(join(ws, "app"), "rm", "pr.txt");
  const got = await aidenhq("ship", "checkout", link, head);
  expect(got.err).toBe("");
  expect(got.out).toContain(`${link}: ship-pr-5 is checked out at ${head.slice(0, 12)}`);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "HEAD")).toBe(head);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe("ship-pr-5");
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/ship/base/pr-5")).toBe(head);
  // The PR's head branch is recorded too: the fix published from it is the same round to self-review.
  expect(await sh(join(ws, "app"), "git", "config", "--get", "ship.pr-5.branch")).toBe("agent/5/fix");
  // The PR moves on (a head the clone doesn't hold yet): the branch moves with it, no work of the agent's is lost.
  await sh(join(ws, "app"), "git", "checkout", "-q", "mine");
  await Bun.write(join(up, "pr2.txt"), "pr2\n");
  await sh(up, "git", "add", "-A");
  await sh(up, "git", "commit", "-q", "-m", "pr work 2");
  const head2 = await sh(up, "git", "rev-parse", "HEAD");
  await sh(up, "git", "push", "-q", "-f", "origin", "HEAD:refs/pull/5/head");
  expect((await aidenhq("ship", "checkout", link, head2)).out).toContain(`ship-pr-5 is checked out at ${head2.slice(0, 12)}`);
  // Commits on ship-pr-5 the head lacks are kept: a second checkout refuses until they are published from a branch of their own.
  await Bun.write(join(ws, "app", "mine.txt"), "m\n");
  await sh(join(ws, "app"), "git", "add", "-A");
  await sh(join(ws, "app"), "git", "commit", "-q", "-m", "mine");
  await sh(join(ws, "app"), "git", "checkout", "-q", "mine");
  expect((await aidenhq("ship", "checkout", link, head2)).err).toContain("has commits beyond");
  expect((await aidenhq("ship", "checkout", "https://github.com/acme/app/issues/5", head)).code).toBe(2);
}, 60_000);

test("an agent run's `aidenhq apply` stages the instance repository's branch only for code.apply, and needs no self-review", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-apply-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await makeRepo(join(dir, "acme", "inst.git"), 1);
  const fake = appHost(dir);
  const called: { name: string; args: unknown }[] = [];
  const agentCalls: AgentCalls = { tools: async () => [], listed: async () => {}, released: async () => {}, unrecorded: async () => {}, offers: async () => false, call: async (_c, name, args) => (called.push({ name, args }), { text: "{\"landed\":true}", isError: false }) };
  // The instance repository is outside every list a publish reaches (`listed`).
  const w = await world({ agent: {}, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), agentCalls, listed: () => false, instanceRepo: "acme/inst" });
  const grant = (tool: string) =>
    w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', $2, 'write') on conflict do nothing", [w.ws, tool]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', $3)", [w.ws, w.agent, tool]);
    });
  const gateway = await boxListener(w);
  const ws = join(dir, "workspace");
  await sh(dir, "git", "clone", "-q", join(dir, "acme", "inst.git"), join(ws, "inst"));
  await sh(join(ws, "inst"), "git", "remote", "set-url", "origin", "aidenhq://acme/inst");
  await sh(join(ws, "inst"), "git", "checkout", "-q", "-b", "fleet/kit");
  await Bun.write(join(ws, "inst", "modules", "kit", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\n");
  await sh(join(ws, "inst"), "git", "add", "-A");
  await sh(join(ws, "inst"), "git", "commit", "-q", "-m", "kit");
  const sha = await sh(join(ws, "inst"), "git", "rev-parse", "HEAD");
  const cli = async (verb: string) => {
    const p = Bun.spawn(["sh", join(import.meta.dir, "../../image/bin/aidenhq"), verb, "acme/inst", "fleet/kit"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", AIDENHQ_SANDBOX_TOKEN: w.token, AIDENHQ_GATEWAY_URL: gateway, AIDENHQ_WORKSPACE: ws },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  // Nothing granted: nothing staged. A publish grant never reaches the instance repository.
  expect((await cli("apply")).err).toContain("may not apply to the instance repository");
  await grant("publish");
  expect((await cli("apply")).err).toContain("may not apply to the instance repository");
  expect((await cli("publish")).err).toContain("self-review");
  await grant("apply");
  const r = await cli("apply");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`acme/inst fleet/kit at ${sha.slice(0, 12)}: {"landed":true}`);
  expect(called).toEqual([{ name: "code__apply", args: { repo: "acme/inst", branch: "fleet/kit", head: sha } }]);
  expect(await sh(dir, "git", "--git-dir", join(w.dir, "git", "acme", "inst.git"), "rev-parse", stagedRef(w.sbx, "fleet/kit"))).toBe(sha);
}, 60_000);

