import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeDigest } from "@aidenhq/core-sdk";
import { refuse, WorkspaceId } from "../../src/kinds/index.ts";
import { appCode, codePush, githubPulls, gitCache, ownerTickets, PublishArgs, publishRefusal, repoRefusal, type CodeHost } from "../../src/sandbox/index.ts";
import type { Store } from "../../src/store/index.ts";
import type { WriteId } from "../../src/kinds/index.ts";
import { sh } from "../box-world.ts";

// An app's code from the owner's Claude (`code.publish_app`, with `appCode`) on real git: the remotes are local bare repos, the
// pull request side a recorder. The repository is `acme-agents/<name>`, as an agents-org repository is on GitHub.

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

const STARTER = { "package.json": '{ "name": "starter" }\n', "src/index.ts": "export {};\n", "catalog.html": "<p>catalog</p>\n", ".gitattributes": "catalog.html export-ignore\n.gitattributes export-ignore\n" };

async function rig(o: { starter?: Record<string, string>; signed?: "refused" | "lost" | "other-tree" | "hidden" | true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pubapp-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "remotes");
  mkdirSync(remotes);
  const starterDir = join(dir, "starter");
  for (const [p, t] of Object.entries(o.starter ?? STARTER)) {
    mkdirSync(join(starterDir, p, ".."), { recursive: true });
    writeFileSync(join(starterDir, p), t);
  }
  /** A repository as GitHub makes one with auto_init: a README on its default branch. */
  const create = async (name: string, files: Record<string, string> = { "README.md": "# app\n" }) => {
    const work = join(dir, `work-${name}`);
    await sh(dir, "git", "init", "-q", "-b", "main", work);
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(join(work, p, ".."), { recursive: true });
      writeFileSync(join(work, p), t);
    }
    await sh(work, "git", "add", "-A");
    await sh(work, "git", "commit", "-q", "-m", "initial");
    await sh(dir, "git", "clone", "-q", "--bare", work, join(remotes, `${name}.git`));
    // A rule nothing could read beforehand: GitHub refuses any commit not made by itself, in its own words.
    if (o.signed === "hidden") {
      const hook = join(remotes, `${name}.git`, "hooks", "pre-receive");
      writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] || continue; [ "$(git log -1 --format=%an $new)" = "GitHub" ] || { echo "remote: error: GH013: Repository rule violations found. Commits must have verified signatures." >&2; exit 1; }; done\n');
      await sh(dir, "chmod", "+x", hook);
    }
    repos.add(`acme-agents/${name}`);
  };
  const repos = new Set<string>();
  const codeHost: CodeHost = {
    reachable: async (r) => repos.has(r),
    as: async (_r, access) => (tokens.push(access), { token: "", as: "app" }),
    defaultBranch: async () => "main",
    token: async (_r, access) => (tokens.push(access), { token: "", expiresAt: new Date(8.64e15) }),
    remote: (r) => join(remotes, `${r.split("/")[1]}.git`),
    visibility: async () => "not-public",
    openPulls: async (r, branch) => opened.filter((p) => p.repo === r && p.branch === branch && !p.closed).map((p) => ({ number: p.number, repo: r })),
  };
  const opened: { repo: string; branch: string; number: number; title: string; closed?: boolean }[] = [];
  const tokens: string[] = [];
  const commits: string[] = [];
  const pulls: ReturnType<typeof githubPulls> = {
    async find(repo, branch) {
      return opened.find((p) => p.repo === repo && p.branch === branch && !p.closed)?.number;
    },
    async open(repo, o) {
      const had = opened.find((p) => p.repo === repo && p.branch === o.branch && !p.closed);
      const pr = had ?? { repo, branch: o.branch, number: opened.length + 1, title: o.title };
      if (!had) opened.push(pr);
      return { number: pr.number, url: `https://github.com/${repo}/pull/${pr.number}` };
    },
    async supersede(repo, keep) {
      for (const p of opened) if (p.repo === repo && p.number !== keep) p.closed = true;
    },
    requiresSignatures: async () => o.signed !== undefined && o.signed !== "hidden",
    // GitHub's own commit: made by someone else, so its sha is not the one git built; `lost`: it landed and the answer did not come back.
    async commitOnBranch(repo, c) {
      commits.push(c.branch);
      if (o.signed === "refused") return { refused: "Repository rule violations found" };
      const work = join(dir, `gh-${commits.length}`);
      await sh(dir, "git", "clone", "-q", "-b", c.branch, codeHost.remote(repo), work);
      for (const [p, t] of Object.entries(o.signed === "other-tree" ? { ...c.files, "extra.txt": "x\n" } : c.files)) {
        mkdirSync(join(work, p, ".."), { recursive: true });
        writeFileSync(join(work, p), t);
      }
      await sh(work, "git", "add", "-A");
      await sh(work, "git", "commit", "-q", "--author=GitHub <noreply@github.com>", "-m", c.message.split("\n")[0] ?? "");
      await sh(work, "git", "push", "-q", "origin", `HEAD:${c.branch}`);
      if (o.signed === "lost") return { unanswered: "the connection dropped" };
      return { sha: await sh(work, "git", "rev-parse", "HEAD"), tree: await sh(work, "git", "rev-parse", "HEAD^{tree}") };
    },
  };
  const git = gitCache(join(dir, "cache"), codeHost);
  const scope = { agentsOrgs: () => ["acme-agents"], productRepo: () => "Aiden-HQ/AidenHQ", instanceRepo: () => "acme-alpha/instance" };
  const code = appCode({ git, folders: () => [starterDir], head: async (r) => (repos.has(r) ? (await git.fetch(r)).head : undefined), destination: (r, existing) => repoRefusal(r, scope, { existing: existing === true }), validate: (a) => { const p = PublishArgs.safeParse(a); return p.success ? publishRefusal(p.data, scope) : undefined; } });
  const tickets = ownerTickets();
  const recorded: string[] = [];
  const deps = { git, codeHost, pulls, ...scope, starter: code.starter, tickets, published: async (repo: string, branch: string, opened?: { number: number; head?: string }) => void recorded.push(`${repo} ${branch}${opened ? ` #${opened.number}` : ""}`) };
  // `code.publish_app` as the code connection runs it: the write record is the one stored row (the executor reads it back by its digest).
  const ws = WorkspaceId.parse("00000000-0000-4000-8000-000000000001");
  let row: Record<string, unknown> | undefined;
  const store = { pool: { query: async () => ({ rows: row ? [row] : [], rowCount: row ? 1 : 0 }) } } as unknown as Store; // as: the app handler reads only the stored write
  const nothing = { platform: () => false, securityPrs: () => undefined, holderTools: () => [], listed: () => false, agentsOrgs: scope.agentsOrgs, productRepo: scope.productRepo, instanceRepo: scope.instanceRepo };
  const pushed = codePush({ store, git, codeHost, facts: { facts: async () => ({}) }, scope: nothing, app: { pulls, starter: code.starter, tickets, published: (...a) => deps.published(...a) } });
  const stored = (args: unknown) => {
    const w = { connection: "code", tool: "publish_app", account: null, args, rendered: null };
    row = { task_id: null, agent_id: null, ...w, digest: writeDigest(w) };
    return { ws, writeId: "w1" as WriteId, connection: "code", tool: "publish_app", args, effectKey: "k1" };
  };
  const publish = {
    prepare: (ref: unknown, args: unknown) => pushed.prepare(ref as never, { ws, connection: "code", tool: "publish_app", args } as never),
    execute: (args: unknown) => pushed.executor.execute(stored(args)),
    status: async (args: unknown) => (stored(args), pushed.executor.status?.({ ws, connection: "code", effectKey: "k1" })),
  };
  /** What the board does: a ticket for exactly these arguments, then the write's own check. */
  const prepare = async (args: unknown) => (tickets.issue(args), (await publish.prepare(undefined, args)) as { args: PublishArgs } | { kind: string; code: string; why: string });
  const remoteFiles = async (repo: string, ref: string) => sh(dir, "git", "--git-dir", codeHost.remote(repo), "ls-tree", "-r", "--name-only", ref);
  const remoteText = (repo: string, ref: string, path: string) => sh(dir, "git", "--git-dir", codeHost.remote(repo), "show", `${ref}:${path}`);
  return { dir, create, codeHost, git, code, deps, publish, prepare, opened, tokens, commits, recorded, remoteFiles, remoteText };
}
type Rig = Awaited<ReturnType<typeof rig>>;

/** The tool's arguments as propose_module builds them from a change set. */
async function argsFor(r: Rig, repo: string, base: string, files: Record<string, string>) {
  const set = await r.code.changes(repo, base, files);
  if ("kind" in set) throw new Error(set.why);
  return { repo, branch: "build/0123456789ab", title: "feat: tracker app", body: "plan", files: set.files.map(([path, text]) => ({ path, text })), ...(set.delete.length ? { delete: set.delete } : {}), ...(set.seed ? { seed: set.seed } : { base }) };
}

test("a new app: the repository is seeded with the starter, the change set is a pull request", async () => {
  const r = await rig();
  await r.create("tracker");
  const start = await r.code.start("acme-agents/tracker");
  // A repository that is only GitHub's README is not an app yet: the starter is what the owner's Claude gets.
  if ("kind" in start) throw new Error(start.why);
  expect(start.files.map((f) => f.path)).toEqual(["README.md"]);
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  // What the proposer saw: the starter less what its .gitattributes export-ignores.
  expect(fresh.files.map((f) => f.path)).toEqual(["package.json", "src/index.ts"]);
  const files = { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "src/index.ts": "export const x = 1;\n", "src/new.ts": "export {};\n" };
  const a = await r.prepare(await argsFor(r, "acme-agents/tracker", fresh.base, files));
  if ("kind" in a) throw new Error(a.why);
  expect(a.args.seed).toBe(fresh.base);
  const out = await r.publish.execute(a.args);
  expect(out).toMatchObject({ outcome: "delivered", result: { repo: "acme-agents/tracker", number: 1 } });
  // The default branch holds README and the starter (the seed); the branch holds the change on top of it.
  expect(await r.remoteFiles("acme-agents/tracker", "main")).toBe("README.md\npackage.json\nsrc/index.ts");
  expect(await r.remoteFiles("acme-agents/tracker", "build/0123456789ab")).toBe("README.md\npackage.json\nsrc/index.ts\nsrc/new.ts");
  expect(await r.remoteText("acme-agents/tracker", "build/0123456789ab", "src/index.ts")).toBe("export const x = 1;");
  expect(r.opened).toMatchObject([{ branch: "build/0123456789ab", title: "feat: tracker app" }]);
  // A retry lands the same commit and the same pull request.
  const again = await r.publish.execute(a.args);
  expect(again).toMatchObject({ outcome: "delivered", result: { number: 1, commit: (out as { result: { commit: string } }).result.commit } });
  expect(r.opened).toHaveLength(1);
  expect(await r.publish.status(a.args)).toMatchObject({ state: "delivered" });
});

test("an existing app: the repository's files are served, a change set lands on its head, and what was not served is kept", async () => {
  const r = await rig();
  await r.create("tracker", { "README.md": "# app\n", "src/a.ts": "a\n", "src/b.ts": "b\n", "-cfg.json": "c\n", ".env": "KEPT=1\n", "dist/out.js": "built\n" });
  const start = await r.code.start("acme-agents/tracker");
  if ("kind" in start) throw new Error(start.why);
  // Never a file a folder does not carry: a credential file, build output.
  expect(start.files.map((f) => f.path)).toEqual(["-cfg.json", "README.md", "src/a.ts", "src/b.ts"]);
  const files = { "-cfg.json": "c\n", "README.md": "# app\n", "src/a.ts": "a2\n" };
  const a = await r.prepare(await argsFor(r, "acme-agents/tracker", start.base, files));
  if ("kind" in a) throw new Error(a.why);
  expect(a.args.delete).toEqual(["src/b.ts"]);
  expect(a.args.base).toBe(start.base);
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "delivered" });
  // The removed file goes; the .env and dist the download never served stay.
  expect(await r.remoteFiles("acme-agents/tracker", "build/0123456789ab")).toBe("-cfg.json\n.env\nREADME.md\ndist/out.js\nsrc/a.ts");
  // Nothing changed: nothing is pushed and no pull request opens.
  const none = await r.prepare({ ...(await argsFor(r, "acme-agents/tracker", start.base, Object.fromEntries(start.files.map((f) => [f.path, f.text])))), branch: "build/aaaaaaaaaaaa" });
  if ("kind" in none) throw new Error(none.why);
  expect(await r.publish.execute(none.args)).toMatchObject({ outcome: "delivered", result: { note: expect.stringContaining("nothing of the app's own") } });
  expect(r.opened).toHaveLength(1);
});

test("a head that moved, a changed starter and a repository with work are refused for a fresh download", async () => {
  const r = await rig();
  await r.create("tracker");
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  // The base is neither the head nor the starter.
  expect(await r.code.changes("acme-agents/tracker", "1".repeat(40), {})).toMatchObject({ kind: "refused", code: "base_moved" });
  const files = Object.fromEntries(fresh.files.map((f) => [f.path, f.text]));
  const a = await r.prepare(await argsFor(r, "acme-agents/tracker", fresh.base, { ...files, "x.ts": "x\n" }));
  if ("kind" in a) throw new Error(a.why);
  // The starter moved under the proposal.
  const moved = await r.publish.execute({ ...a.args, seed: "2".repeat(40) });
  expect(moved).toMatchObject({ outcome: "failed", error: expect.stringContaining("starter changed") });
  // A repository that already has work takes no seed.
  await r.create("busy", { "README.md": "# busy\n", "app.ts": "x\n" });
  const busy = await r.publish.execute({ ...a.args, repo: "acme-agents/busy" });
  expect(busy).toMatchObject({ outcome: "failed", error: expect.stringContaining("already has work") });
  // An existing app's head that moved since the download.
  const head = await r.code.start("acme-agents/busy");
  if ("kind" in head) throw new Error(head.why);
  const stale = await r.publish.execute({ repo: "acme-agents/busy", branch: "build/ffffffffffff", title: "t", body: "", files: [{ path: "a.ts", text: "a\n" }], base: "3".repeat(40) });
  expect(stale).toMatchObject({ outcome: "failed", error: expect.stringContaining("moved since the proposal read it") });
});

test("only the owner's, only the agents org, within legacy's bounds", async () => {
  const r = await rig();
  await r.create("tracker");
  const ok = { repo: "acme-agents/tracker", branch: "build/0123456789ab", title: "t", body: "", files: [{ path: "a.ts", text: "a\n" }], seed: "4".repeat(40) };
  // An agent's task never publishes an app, and nothing the board did not issue a ticket for does: a module's own write, or an agent's.
  expect(await r.publish.prepare({ task: "t" }, ok)).toMatchObject({ kind: "refused", code: "not_allowed" });
  expect(await r.publish.prepare(undefined, ok)).toMatchObject({ kind: "refused", code: "not_allowed" });
  const bad = async (patch: Record<string, unknown>) => {
    const out = await r.prepare({ ...ok, ...patch });
    return "kind" in out ? out.code : "accepted";
  };
  expect(await bad({ repo: "other-org/tracker" })).toBe("outside_publish_app");
  expect(await bad({ repo: "acme-agents/Bad_Name" })).toBe("new_repo_name");
  expect(await bad({ base: "5".repeat(40) })).toBe("bad_proposal");
  expect(await bad({ seed: undefined })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: "../x", text: "x" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: ".git/config", text: "x" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: ".env", text: "x" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: ".git-credentials", text: "https://user:pw@github.com\n" }] })).toBe("bad_proposal");
  expect(await bad({ delete: [".git-credentials"] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: "a.ts", text: "const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH';\n" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: "a.ts", text: "bin\u0000ary" }] })).toBe("bad_proposal");
  expect(await bad({ delete: ["../x"] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: ".docker/config.json", text: '{ "auths": { "r.example": { "auth": "dXNlcjpwdw==" } } }\n' }] })).toBe("bad_proposal");
  // A name that holds a credential is refused without being quoted back.
  const named = await r.prepare({ ...ok, files: [{ path: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH.txt", text: "x" }] });
  expect(named).toMatchObject({ kind: "refused", code: "bad_proposal" });
  expect(JSON.stringify(named)).not.toContain("sk-ant");
  expect(await bad({ repo: "acme-agents/ghost" })).toBe("no_repo");
  expect(await bad({})).toBe("accepted");
  // An app's repository is on GitHub, never on this server.
  expect(publishRefusal({ ...ok, repo: "local/tracker" }, { agentsOrgs: () => ["local"], productRepo: () => undefined, instanceRepo: () => undefined })?.code).toBe("local_publish");
  // The product and instance repositories are never an app's.
  expect(publishRefusal({ ...ok, repo: "Aiden-HQ/AidenHQ" }, { agentsOrgs: () => ["Aiden-HQ"], productRepo: () => "Aiden-HQ/AidenHQ", instanceRepo: () => undefined })?.code).toBe("core_repo_publish");
  expect(refuse("x", "y").kind).toBe("refused");
});

test("a workflow file is pushed with the workflows permission, and nothing else is", async () => {
  const r = await rig({ starter: { ...STARTER, ".github/workflows/ci.yml": "name: ci\non: push\njobs: {}\n" } });
  await r.create("tracker");
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  expect(fresh.files.map((f) => f.path)).toContain(".github/workflows/ci.yml");
  const a = await r.prepare(await argsFor(r, "acme-agents/tracker", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "src/new.ts": "export {};\n" }));
  if ("kind" in a) throw new Error(a.why);
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "delivered" });
  // The seed carries the workflow, so it needs the permission; the change set (no workflow) does not.
  expect(r.tokens.filter((t) => t !== "read")).toEqual(["workflows", "write"]);
});

test("a repository that is not GitHub's single README commit takes no seed, and a file keeps its executable bit", async () => {
  const r = await rig();
  // A README-only tree that is the tip of a longer history: someone's repository.
  await r.create("history");
  const work = join(r.dir, "work-history");
  writeFileSync(join(work, "x"), "x");
  await sh(work, "git", "add", "-A");
  await sh(work, "git", "commit", "-q", "-m", "second");
  await sh(work, "git", "rm", "-q", "x");
  await sh(work, "git", "commit", "-q", "-m", "third");
  await sh(work, "git", "push", "-q", join(r.dir, "remotes", "history.git"), "HEAD:main");
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  const a = await r.prepare(await argsFor(r, "acme-agents/history", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "x.ts": "x\n" }));
  if ("kind" in a) throw new Error(a.why);
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "failed", error: expect.stringContaining("already has work") });
  // An existing app's executable script stays executable when its text changes, and a directory can become a file of its name.
  await r.create("tracker", { "README.md": "# app\n", "run.sh": "echo 1\n", "config/old.json": "{}\n" });
  await sh(join(r.dir, "work-tracker"), "chmod", "+x", "run.sh");
  await sh(join(r.dir, "work-tracker"), "git", "add", "-A");
  await sh(join(r.dir, "work-tracker"), "git", "commit", "-q", "-m", "exec");
  await sh(join(r.dir, "work-tracker"), "git", "push", "-q", join(r.dir, "remotes", "tracker.git"), "HEAD:main");
  const start = await r.code.start("acme-agents/tracker");
  if ("kind" in start) throw new Error(start.why);
  const b = await r.prepare(await argsFor(r, "acme-agents/tracker", start.base, { "README.md": "# app\n", "run.sh": "echo 2\n", config: "now a file\n" }));
  if ("kind" in b) throw new Error(b.why);
  expect(await r.publish.execute(b.args)).toMatchObject({ outcome: "delivered" });
  expect(await sh(r.dir, "git", "--git-dir", r.codeHost.remote("acme-agents/tracker"), "ls-tree", "build/0123456789ab", "run.sh")).toStartWith("100755 ");
  expect(await r.remoteText("acme-agents/tracker", "build/0123456789ab", "config")).toBe("now a file");
});

test("an app's pull request is the repository's own: a fork's branch of the same name is never reused or closed", async () => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const mine = { number: 5, head: { ref: "build/aaaaaaaaaaaa", repo: { full_name: "acme-agents/tracker" } }, base: { ref: "main" } };
  const fork = { number: 6, head: { ref: "build/0123456789ab", repo: { full_name: "stranger/tracker" } }, base: { ref: "main" } };
  const old = { number: 4, head: { ref: "build/bbbbbbbbbbbb", repo: { full_name: "acme-agents/tracker" } }, base: { ref: "main" } };
  const stranger = { number: 7, head: { ref: "build/cccccccccccc", repo: { full_name: "stranger/tracker" } }, base: { ref: "main" } };
  const fetchImpl = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", path: url.pathname + url.search, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (init?.method === "POST" && url.pathname.endsWith("/pulls")) return Response.json({ number: 9, html_url: "https://github.com/acme-agents/tracker/pull/9", head: { ref: "build/0123456789ab", repo: { full_name: "acme-agents/tracker" } }, base: { ref: "main" } }, { status: 201 });
    if (init?.method === "GET") return Response.json([mine, fork, old, stranger]);
    return Response.json({}, { status: 200 });
  }, { preconnect: () => undefined });
  const pulls = githubPulls({ codeHost: { as: async () => ({ token: "t", as: "app" }) }, fetchImpl, api: "https://api.test" });
  // The fork's pull request from the same branch name is not ours: a new one opens.
  expect(await pulls.open("acme-agents/tracker", { branch: "build/0123456789ab", base: "main", title: "t", body: "b" })).toEqual({ number: 9, url: "https://github.com/acme-agents/tracker/pull/9" });
  expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toBe(true);
  calls.length = 0;
  // Only the repository's own earlier build pull requests are closed.
  await pulls.supersede("acme-agents/tracker", 9);
  const closed = calls.filter((c) => c.method === "PATCH").map((c) => c.path);
  expect(closed).toEqual(["/repos/acme-agents/tracker/pulls/5", "/repos/acme-agents/tracker/pulls/4"]);
  // A newer proposal's pull request is never closed by an older one's.
  calls.length = 0;
  await pulls.supersede("acme-agents/tracker", 4);
  expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
  // The pull request found from a branch is the repository's own, never a fork's of that name.
  expect(await pulls.find("acme-agents/tracker", "build/aaaaaaaaaaaa")).toBe(5);
  expect(await pulls.find("acme-agents/tracker", "build/0123456789ab")).toBeUndefined();
});

test("a ticket is spent by one asking, and a branch that holds other work is left alone", async () => {
  const r = await rig();
  await r.create("tracker");
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  const args = await argsFor(r, "acme-agents/tracker", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "x.ts": "x\n" });
  r.deps.tickets.issue(args);
  expect(await r.publish.prepare(undefined, args)).toMatchObject({ args: { repo: "acme-agents/tracker" } });
  // A replay of the same write (a module's) finds the ticket spent.
  expect(await r.publish.prepare(undefined, args)).toMatchObject({ kind: "refused", code: "not_allowed" });
  const a = await r.prepare(args);
  if ("kind" in a) throw new Error(a.why);
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "delivered" });
  // A maintainer adds a commit to the build branch; a retry leaves it, and opens (finds) the pull request.
  const work = join(r.dir, "maint");
  await sh(r.dir, "git", "clone", "-q", "-b", "build/0123456789ab", r.codeHost.remote("acme-agents/tracker"), work);
  writeFileSync(join(work, "fix.txt"), "maintainer\n");
  await sh(work, "git", "add", "-A");
  await sh(work, "git", "commit", "-q", "-m", "maintainer fix");
  await sh(work, "git", "push", "-q", "origin", "HEAD:build/0123456789ab");
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "delivered", result: { number: 1 } });
  expect(await r.remoteFiles("acme-agents/tracker", "build/0123456789ab")).toContain("fix.txt");
  // Another history on that branch name is not ours to replace.
  await sh(work, "git", "checkout", "-q", "--orphan", "other");
  await sh(work, "git", "rm", "-rfq", ".");
  writeFileSync(join(work, "o.txt"), "o\n");
  await sh(work, "git", "add", "-A");
  await sh(work, "git", "commit", "-q", "-m", "other");
  await sh(work, "git", "push", "-q", "-f", "origin", "HEAD:build/0123456789ab");
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "failed", error: expect.stringContaining("already holds other work") });
});

test("the app deploys the branch the repository publishes to, and a repository outside the agents org is not read for a download", async () => {
  const r = await rig();
  await r.create("tracker");
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  const args = await argsFor(r, "acme-agents/tracker", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "x.ts": "x\n" });
  // The repository's default branch is main; an entry that deploys another branch could never build what lands.
  const a = await r.prepare({ ...args, deploy: "master" });
  if ("kind" in a) throw new Error(a.why);
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "failed", error: expect.stringContaining("deploys master") });
  const b = await r.prepare({ ...args, deploy: "main" });
  if ("kind" in b) throw new Error(b.why);
  expect(await r.publish.execute(b.args)).toMatchObject({ outcome: "delivered" });
  // Another organization's repository is never read for the owner's Claude, whatever the App can reach.
  await r.create("elsewhere");
  r.deps.codeHost.reachable = async () => true;
  expect(await r.code.start("other-org/elsewhere")).toMatchObject({ kind: "refused", code: "app_out_of_scope" });
});

test("an existing app's repository keeps its name whatever the rule for new ones, and a new app's must follow it", async () => {
  const r = await rig();
  await r.create("Legacy_App", { "README.md": "# app\n", "a.ts": "a\n" });
  const start = await r.code.start("acme-agents/Legacy_App");
  expect(start).toMatchObject({ files: [{ path: "README.md" }, { path: "a.ts" }] });
  const a = await r.prepare(await argsFor(r, "acme-agents/Legacy_App", (start as { base: string }).base, { "README.md": "# app\n", "a.ts": "b\n" }));
  expect(a).toMatchObject({ args: { repo: "acme-agents/Legacy_App" } });
  expect(await r.prepare({ repo: "acme-agents/Bad_Name", branch: "build/0123456789ab", title: "t", body: "", files: [], seed: "4".repeat(40) })).toMatchObject({ kind: "refused", code: "new_repo_name" });
});

test("a new app's pull request is recorded as the install's own before it opens, confirmed with its number, and again when only its status is asked", async () => {
  const r = await rig();
  await r.create("tracker");
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  const a = await r.prepare(await argsFor(r, "acme-agents/tracker", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "x.ts": "x\n" }));
  if ("kind" in a) throw new Error(a.why);
  // The branch is told first: the pull request does not exist yet. Its number follows once GitHub confirmed the open.
  const seen: number[] = [];
  r.deps.published = async (repo, branch, opened) => {
    seen.push(r.opened.length);
    r.recorded.push(`${repo} ${branch}${opened ? ` #${opened.number} ${opened.head?.length}` : ""}`);
  };
  const out = await r.publish.execute(a.args);
  expect(out).toMatchObject({ outcome: "delivered" });
  expect(seen).toEqual([0, 1]);
  expect(r.recorded).toEqual(["acme-agents/tracker build/0123456789ab", "acme-agents/tracker build/0123456789ab #1 40"]);
  // A lost answer is proved by the open pull request, whose number is recorded too; a record that cannot be made leaves it unproved.
  expect(await r.publish.status(a.args)).toMatchObject({ state: "delivered" });
  expect(r.recorded.at(-1)).toBe("acme-agents/tracker build/0123456789ab #1 undefined");
  r.deps.published = async () => {
    throw new Error("the code host is down");
  };
  expect(await r.publish.status(a.args)).toBe("unknown");
  // Nothing is opened for an app whose publication cannot be recorded; the retry opens it.
  const b = await r.prepare({ ...a.args, branch: "build/ffffffffffff" });
  if ("kind" in b) throw new Error(b.why);
  const before = r.opened.length;
  expect(await r.publish.execute(b.args)).toMatchObject({ outcome: "unknown", why: expect.stringContaining("code host is down") });
  expect(r.opened).toHaveLength(before);
});

test("a repository whose default branch requires signed commits takes the starter as GitHub's own commit, and the change set builds on it", async () => {
  const r = await rig({ signed: true });
  await r.create("tracker");
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  const a = await r.prepare(await argsFor(r, "acme-agents/tracker", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "src/new.ts": "export {};\n" }));
  if ("kind" in a) throw new Error(a.why);
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "delivered", result: { number: 1 } });
  expect(r.commits).toEqual(["main"]);
  // The default branch holds GitHub's commit (not the one git built); the branch builds on it.
  expect(await sh(r.dir, "git", "--git-dir", r.codeHost.remote("acme-agents/tracker"), "log", "-1", "--format=%an", "main")).toBe("GitHub");
  expect(await r.remoteFiles("acme-agents/tracker", "main")).toBe("README.md\npackage.json\nsrc/index.ts");
  expect(await sh(r.dir, "git", "--git-dir", r.codeHost.remote("acme-agents/tracker"), "rev-parse", "build/0123456789ab^")).toBe(await sh(r.dir, "git", "--git-dir", r.codeHost.remote("acme-agents/tracker"), "rev-parse", "main"));
  // A retry finds the seed in place and writes nothing more to the default branch.
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "delivered", result: { number: 1 } });
  expect(r.commits).toEqual(["main"]);
});

test("a signed seed GitHub refused, made with another tree, or answered for too late is told apart, and a rule nothing could read is met by the signed way", async () => {
  for (const [signed, want] of [["hidden", { outcome: "delivered" }], ["refused", { outcome: "failed", error: expect.stringContaining("Repository rule violations") }], ["other-tree", { outcome: "failed", error: expect.stringContaining("not the starter's") }], ["lost", { outcome: "delivered" }]] as const) {
    const r = await rig({ signed });
    await r.create("tracker");
    const fresh = await r.code.start(undefined);
    if ("kind" in fresh) throw new Error(fresh.why);
    const a = await r.prepare(await argsFor(r, "acme-agents/tracker", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "x.ts": "x\n" }));
    if ("kind" in a) throw new Error(a.why);
    // `lost`: the commit landed and the answer did not come back, so the branch read back proves it.
    expect(await r.publish.execute(a.args)).toMatchObject(want);
  }
});

test("a publication's credential is the App's where installed, else the owner's sign-in, and no fallback needs the App", async () => {
  const r = await rig();
  await r.create("tracker");
  const asked: string[] = [];
  r.deps.codeHost.reachable = async (_repo, o) => (asked.push(`reachable write=${o?.write === true}`), true);
  const fresh = await r.code.start(undefined);
  if ("kind" in fresh) throw new Error(fresh.why);
  const args = await argsFor(r, "acme-agents/tracker", fresh.base, { ...Object.fromEntries(fresh.files.map((f) => [f.path, f.text])), "x.ts": "x\n" });
  const a = await r.prepare(args);
  expect(a).toMatchObject({ args: { repo: "acme-agents/tracker" } });
  expect(asked).toEqual(["reachable write=true"]);
  // Neither the App nor a sign-in reaches it: one refusal, naming both.
  r.deps.codeHost.reachable = async () => false;
  expect(await r.prepare(args)).toMatchObject({ kind: "refused", code: "no_repo", why: expect.stringContaining("sign-in") });
});
