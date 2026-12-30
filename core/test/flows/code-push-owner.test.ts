import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeHost } from "../../src/sandbox/index.ts";
import { boxRig, closeLive, engineer, pushed, refused, runCleanup, said, tip } from "./code-push-kit.ts";

// A repo the owner listed in github_human_repos (docs/design/github-identity.md): an agent's publish is one commit GitHub makes
// and signs as the owner's sign-in (createCommitOnBranch), its message without AI attribution. The code host's owner commit
// here is GitHub's in miniature on the local bare remote: a new commit of the files sent, authored by the owner.

afterEach(async () => {
  await closeLive();
  await runCleanup();
});

type Commit = Parameters<NonNullable<CodeHost["ownerCommit"]>>[1];

async function sh(gitDir: string, args: string[], o: { input?: Buffer | string; index?: string } = {}): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(["git", "--git-dir", gitDir, ...args], {
    stdin: o.input === undefined ? "ignore" : new Blob([typeof o.input === "string" ? o.input : new Uint8Array(o.input)]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Owner", GIT_AUTHOR_EMAIL: "owner@example.com", GIT_COMMITTER_NAME: "GitHub", GIT_COMMITTER_EMAIL: "noreply@github.com", ...(o.index ? { GIT_INDEX_FILE: o.index } : {}) },
  });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { code, out: out.trim() };
}

/** The local code host, with the owner's sign-in connected (`signedIn`) and an owner commit made as GitHub makes one. */
function asOwner(o: { signedIn: boolean; calls: Commit[]; refuse?: (c: Commit) => string | undefined }) {
  return (local: CodeHost): CodeHost => ({
    ...local,
    as: async (repo, access, ao) => (ao?.owner && o.signedIn ? { token: "owner-token", as: "owner" } : local.as(repo, access, ao)),
    ownerCommit: async (repo, c) => {
      o.calls.push(c);
      const no = o.refuse?.(c);
      if (no) return { refused: no };
      const gd = local.remote(repo);
      const ref = `refs/heads/${c.branch}`;
      if (c.create && (await sh(gd, ["update-ref", ref, c.expected, ""])).code !== 0) return { refused: "Reference already exists" };
      if ((await sh(gd, ["rev-parse", "--verify", "-q", ref])).out !== c.expected) return { refused: `Expected branch to point to "${c.expected}"` };
      const dir = mkdtempSync(join(tmpdir(), "owner-commit-"));
      try {
        const index = join(dir, "index");
        await sh(gd, ["read-tree", c.expected], { index });
        for (const [path, bytes] of Object.entries(c.files)) {
          const oid = (await sh(gd, ["hash-object", "-w", "--stdin"], { input: bytes })).out;
          await sh(gd, ["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`], { index });
        }
        for (const path of c.deletions) await sh(gd, ["update-index", "--force-remove", path], { index });
        const tree = (await sh(gd, ["write-tree"], { index })).out;
        const sha = (await sh(gd, ["commit-tree", tree, "-p", c.expected, "-F", "-"], { input: c.message })).out;
        await sh(gd, ["update-ref", ref, sha, c.expected]);
        return { sha };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  });
}

const show = async (r: { remotes: string }, format: string, sha: string) => (await sh(join(r.remotes, "demo.git"), ["log", "-1", `--format=${format}`, sha])).out;
// An uploaded head lives in the work clone, never on the remote.
const uploaded = async (r: { work: string }, sha: string) => (await sh(join(r.work, ".git"), ["log", "-1", "--format=%T", sha])).out;

test("a listed repo publishes as the owner's sign-in, without AI attribution, and publishes again onto GitHub's commit", async () => {
  const calls: Commit[] = [];
  const r = await boxRig({ ownerRepos: ["LOCAL/demo"], codeHost: asOwner({ signedIn: true, calls }) });
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  const head = await p.upload({ branch, files: { "src/a.ts": "a\n" }, message: "feat: add a\n\nWhy it matters.\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nSent by eng from [AidenHQ](https://aidenhq.ai)" });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("ok");
  // One commit GitHub made as the owner on a branch created at the base, of exactly the uploaded content.
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ branch, create: true, expected: r.base, message: "feat: add a\n\nWhy it matters.", deletions: [] });
  const first = await tip(r, branch);
  expect(first).not.toBe(head);
  expect(await show(r, "%an %T", first ?? "")).toBe(`Owner ${await uploaded(r, head)}`);
  expect((await pushed(r.x)).map((e) => e.body.head)).toEqual([first]);
  // The next round builds on the upload, not on GitHub's commit: its tip holds the same content, so the publish lands on it.
  const second = await p.upload({ branch, from: head, files: { "src/b.ts": "b\n" }, message: "fix: add b" });
  await p.push({ name: "p2", branch });
  expect(said(p.got.get("p2"))).toBe("ok");
  expect(calls[1]).toMatchObject({ create: false, expected: first, message: "fix: add b" });
  expect(Object.keys(calls[1]?.files ?? {})).toEqual(["src/b.ts"]);
  const now = await tip(r, branch);
  expect(await show(r, "%P %T", now ?? "")).toBe(`${first} ${await uploaded(r, second)}`);
}, 60_000);

test("a listed repo with no owner sign-in refuses before anything is sent; an unlisted one pushes as before", async () => {
  const calls: Commit[] = [];
  const r = await boxRig({ ownerRepos: ["local/demo"], codeHost: asOwner({ signedIn: false, calls }) });
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("owner_signin_needed");
  expect(p.got.get("p1")?.text).toContain("github_human_repos");
  expect(calls).toHaveLength(0);
  expect(await tip(r, branch)).toBeNull();
  expect(await r.x.q("select 1 from core.writes where connection = 'code'")).toHaveLength(0);
  await closeLive();

  // Unlisted: the uploaded head itself is pushed, with no commit made as the owner.
  const u = await boxRig({ ownerRepos: ["acme/other"], codeHost: asOwner({ signedIn: true, calls }) });
  const q = await engineer(u);
  const head = await q.upload({ branch: `agent/${q.number}/topic` });
  await q.push({ name: "p1", branch: `agent/${q.number}/topic` });
  expect(said(q.got.get("p1"))).toBe("ok");
  expect(await tip(u, `agent/${q.number}/topic`)).toBe(head);
  expect(calls).toHaveLength(0);
}, 60_000);

test("a listed repo records a repository-rule refusal from GitHub's owner commit", async () => {
  const calls: Commit[] = [];
  const why = "Repository rule violations found: GITHUB PUSH PROTECTION https://docs.github.com/code-security/secret-scanning/push-protection\n\n- Push cannot contain secrets\n  path: core/config.ts:7";
  const r = await boxRig({ ownerRepos: ["local/demo"], codeHost: asOwner({ signedIn: true, calls, refuse: () => why }) });
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("failed");
  const text = p.got.get("p1")?.text ?? "";
  expect(text).toContain("Repository rule violations found");
  expect(text).toContain("Push cannot contain secrets");
  expect(text).toContain("path: core/config.ts:7");
  expect(text).toContain("a person must resolve the rule");
  expect(text).not.toContain("merge the remote branch in or publish again");
  expect(await tip(r, branch)).toBeNull();
  expect(await refused(r.x)).toEqual([
    expect.objectContaining({
      task_id: p.task,
      body: expect.objectContaining({ repo: "local/demo", branch, code: "repository_rule", reason: expect.stringContaining("path: core/config.ts:7") }),
    }),
  ]);
}, 60_000);

test("a listed repo's non-rule owner-commit refusal records no publish refusal", async () => {
  const calls: Commit[] = [];
  const r = await boxRig({ ownerRepos: ["local/demo"], codeHost: asOwner({ signedIn: true, calls, refuse: () => 'Expected branch to point to "abc"' }) });
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(p.got.get("p1")?.text).toContain("Expected branch to point to");
  expect(await refused(r.x)).toEqual([]);
  expect(await tip(r, branch)).toBeNull();
}, 60_000);
