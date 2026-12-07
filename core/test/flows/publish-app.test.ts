import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refuse } from "../../src/kinds/index.ts";
import { appCode, gitCache, publishApp, publishRefusal, type CodeHost, type PullApi } from "../../src/sandbox/index.ts";

// An app's code from the owner's Claude (`code.publish_app`, with `appCode`) on real git: the remotes are local bare repos, the
// pull request side a recorder. The repository is `acme-agents/<name>`, as an agents-org repository is on GitHub.

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

const sh = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out.trim();
};

const STARTER = { "package.json": '{ "name": "starter" }\n', "src/index.ts": "export {};\n", "catalog.html": "<p>catalog</p>\n", ".gitattributes": "catalog.html export-ignore\n.gitattributes export-ignore\n" };

async function rig(o: { starter?: Record<string, string> } = {}) {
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
    repos.add(`acme-agents/${name}`);
  };
  const repos = new Set<string>();
  const codeHost: CodeHost = {
    reach: async (r) => repos.has(r),
    defaultBranch: async () => "main",
    token: async () => ({ token: "", expiresAt: new Date(8.64e15) }),
    remote: (r) => join(remotes, `${r.split("/")[1]}.git`),
    openPulls: async (r, branch) => opened.filter((p) => p.repo === r && p.branch === branch && !p.closed).map((p) => ({ number: p.number, repo: r })),
  };
  const opened: { repo: string; branch: string; number: number; title: string; label: string; closed?: boolean }[] = [];
  const pulls: PullApi = {
    async open(repo, o) {
      const had = opened.find((p) => p.repo === repo && p.branch === o.branch && !p.closed);
      const pr = had ?? { repo, branch: o.branch, number: opened.length + 1, title: o.title, label: o.label };
      if (!had) opened.push(pr);
      return { number: pr.number, url: `https://github.com/${repo}/pull/${pr.number}` };
    },
    async supersede(repo, keep) {
      for (const p of opened) if (p.repo === repo && p.number !== keep) p.closed = true;
    },
  };
  const git = gitCache(join(dir, "cache"), codeHost);
  const code = appCode({ git, folders: () => [starterDir], head: async (r) => ((await codeHost.reach(r)) ? (await git.fetch(r)).head : undefined) });
  const deps = { git, codeHost, pulls, agentsOrgs: () => ["acme-agents"], productRepo: () => "Aiden-HQ/AidenHQ", instanceRepo: () => "acme-alpha/instance", starter: code.starter };
  const publish = publishApp(deps);
  const remoteFiles = async (repo: string, ref: string) => sh(dir, "git", "--git-dir", codeHost.remote(repo), "ls-tree", "-r", "--name-only", ref);
  const remoteText = (repo: string, ref: string, path: string) => sh(dir, "git", "--git-dir", codeHost.remote(repo), "show", `${ref}:${path}`);
  return { dir, create, codeHost, git, code, deps, publish, opened, remoteFiles, remoteText };
}
type Rig = Awaited<ReturnType<typeof rig>>;

/** The tool's arguments as propose_module builds them from a change set. */
async function argsFor(r: Rig, repo: string, base: string, files: Record<string, string>) {
  const set = await r.code.changes(repo, base, files);
  if ("kind" in set) throw new Error(set.why);
  return { repo, branch: "build/0123456789ab", title: "feat: tracker app", body: "plan", files: set.files.map(([path, text]) => ({ path, text })), ...(set.delete.length ? { delete: set.delete } : {}), ...(set.seed ? { seed: set.seed } : { base }) };
}

test("a new app: the repository is seeded with the starter, the change set is a pull request with the ship label", async () => {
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
  const a = await r.publish.prepare(undefined, await argsFor(r, "acme-agents/tracker", fresh.base, files));
  if ("kind" in a) throw new Error(a.why);
  expect(a.args.seed).toBe(fresh.base);
  const out = await r.publish.execute(a.args);
  expect(out).toMatchObject({ outcome: "delivered", result: { repo: "acme-agents/tracker", number: 1 } });
  // The default branch holds README and the starter (the seed); the branch holds the change on top of it.
  expect(await r.remoteFiles("acme-agents/tracker", "main")).toBe("README.md\npackage.json\nsrc/index.ts");
  expect(await r.remoteFiles("acme-agents/tracker", "build/0123456789ab")).toBe("README.md\npackage.json\nsrc/index.ts\nsrc/new.ts");
  expect(await r.remoteText("acme-agents/tracker", "build/0123456789ab", "src/index.ts")).toBe("export const x = 1;");
  expect(r.opened).toMatchObject([{ branch: "build/0123456789ab", label: "ship", title: "feat: tracker app" }]);
  // A retry lands the same commit and the same pull request.
  const again = await r.publish.execute(a.args);
  expect(again).toMatchObject({ outcome: "delivered", result: { number: 1, commit: (out as { result: { commit: string } }).result.commit } });
  expect(r.opened).toHaveLength(1);
  expect(await r.publish.status(a.args)).toMatchObject({ state: "delivered" });
});

test("an existing app: the repository's files are served, a change set lands on its head, and what was not served is kept", async () => {
  const r = await rig();
  await r.create("tracker", { "README.md": "# app\n", "src/a.ts": "a\n", "src/b.ts": "b\n", ".env": "KEPT=1\n", "dist/out.js": "built\n" });
  const start = await r.code.start("acme-agents/tracker");
  if ("kind" in start) throw new Error(start.why);
  // Never a file a folder does not carry: a credential file, build output.
  expect(start.files.map((f) => f.path)).toEqual(["README.md", "src/a.ts", "src/b.ts"]);
  const files = { "README.md": "# app\n", "src/a.ts": "a2\n" };
  const a = await r.publish.prepare(undefined, await argsFor(r, "acme-agents/tracker", start.base, files));
  if ("kind" in a) throw new Error(a.why);
  expect(a.args.delete).toEqual(["src/b.ts"]);
  expect(a.args.base).toBe(start.base);
  expect(await r.publish.execute(a.args)).toMatchObject({ outcome: "delivered" });
  // The removed file goes; the .env and dist the download never served stay.
  expect(await r.remoteFiles("acme-agents/tracker", "build/0123456789ab")).toBe(".env\nREADME.md\ndist/out.js\nsrc/a.ts");
  // Nothing changed: nothing is pushed and no pull request opens.
  const none = await r.publish.prepare(undefined, { ...(await argsFor(r, "acme-agents/tracker", start.base, Object.fromEntries(start.files.map((f) => [f.path, f.text])))), branch: "build/aaaaaaaaaaaa" });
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
  const a = await r.publish.prepare(undefined, await argsFor(r, "acme-agents/tracker", fresh.base, { ...files, "x.ts": "x\n" }));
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
  // An agent's task never publishes an app.
  expect(await r.publish.prepare({ task: "t" }, ok)).toMatchObject({ kind: "refused", code: "not_allowed" });
  const bad = async (patch: Record<string, unknown>) => {
    const out = await r.publish.prepare(undefined, { ...ok, ...patch });
    return "kind" in out ? out.code : "accepted";
  };
  expect(await bad({ repo: "other-org/tracker" })).toBe("outside_publish_app");
  expect(await bad({ repo: "acme-agents/Bad_Name" })).toBe("new_repo_name");
  expect(await bad({ base: "5".repeat(40) })).toBe("bad_proposal");
  expect(await bad({ seed: undefined })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: "../x", text: "x" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: ".git/config", text: "x" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: ".env", text: "x" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: "a.ts", text: "const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH';\n" }] })).toBe("bad_proposal");
  expect(await bad({ files: [{ path: "a.ts", text: "bin\u0000ary" }] })).toBe("bad_proposal");
  expect(await bad({ delete: ["../x"] })).toBe("bad_proposal");
  expect(await bad({ repo: "acme-agents/ghost" })).toBe("no_repo");
  expect(await bad({})).toBe("accepted");
  // An app's repository is on GitHub, never on this server.
  expect(publishRefusal({ ...ok, repo: "local/tracker" }, { agentsOrgs: () => ["local"], productRepo: () => undefined, instanceRepo: () => undefined })?.code).toBe("local_publish");
  // The product and instance repositories are never an app's.
  expect(publishRefusal({ ...ok, repo: "Aiden-HQ/AidenHQ" }, { agentsOrgs: () => ["Aiden-HQ"], productRepo: () => "Aiden-HQ/AidenHQ", instanceRepo: () => undefined })?.code).toBe("core_repo_publish");
  expect(refuse("x", "y").kind).toBe("refused");
});
