import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SandboxId, WorkspaceId } from "../../src/kinds/index.ts";
import { computersOpts, githubCodeHost } from "../../src/code/index.ts";
import { codeHostFor, codePush, gitCache, localCodeHost, openPrFacts, type CodeHost, type PublishFacts } from "../../src/sandbox/index.ts";
import { itemOwner } from "../../src/work/index.ts";
import { grant } from "../grant.ts";
import { type World } from "../fixture.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { stagedRef } from "../staged-ref.ts";
import { until } from "../until.ts";
import { fileVault } from "../file-vault.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// Shared by the code-push tests: real git, and the remotes (local bare repos) a publish or a proposal lands in.

/** What a test registers to undo, run in reverse by the file's afterEach. */
export const cleanup: (() => void | Promise<void>)[] = [];
export const runCleanup = async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
};

export const run = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out.trim();
};
export const git = (cwd: string, ...args: string[]) => run(cwd, "git", ...args);

// The remotes (local/demo, local/instance) and a work clone at their one base commit.
export async function remotesAt(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const work = join(dir, "work");
  await git(dir, "init", "-q", "-b", "main", work);
  await Bun.write(join(work, "VERSION"), "v0\n");
  await git(work, "add", "-A");
  await git(work, "commit", "-q", "-m", "base");
  const base = await git(work, "rev-parse", "HEAD");
  for (const r of ["demo", "instance"]) await git(dir, "clone", "-q", "--bare", work, join(remotes, `${r}.git`));
  await git(work, "fetch", "-q", join(remotes, "demo.git"), "+refs/heads/*:refs/remotes/origin/*");
  return { dir, remotes, work, base };
}

/** The loop world of the test now running; its afterEach closes it (a test that boots a second one closes the first and clears this). */
export const live: { l?: LoopWorld | undefined } = {};
export const closeLive = async () => {
  await live.l?.close();
  live.l = undefined;
};

export type Box = Awaited<ReturnType<typeof boxRig>>;
type BoxOpts = { kernelWiring?: boolean; facts?: PublishFacts; codeHost?: (local: CodeHost) => CodeHost; securityPrs?: (repo: string) => boolean | undefined; productRepo?: string; agentsOrgs?: string[]; platform?: boolean; review?: "approve" | "reject"; holders?: string[]; ownerRepos?: string[] };
export async function boxRig(o: BoxOpts = {}) {
  const { dir, remotes, work, base } = await remotesAt("publish-");
  const local = localCodeHost(remotes);
  const codeHost = o.codeHost ? o.codeHost(codeHostFor({ local })) : codeHostFor({ local });
  const reviews: string[] = [];
  const reviewed: unknown[] = [];
  const unlisted = new Set<string>();
  const scope = { listed: (repo: string) => (repo.startsWith("local/") || (o.productRepo !== undefined && repo.toLowerCase() === o.productRepo.toLowerCase())) && !unlisted.has(repo), agentsOrgs: () => o.agentsOrgs ?? [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => o.productRepo, platform: () => o.platform ?? false, securityPrs: o.securityPrs ?? (() => undefined), holderTools: () => o.holders ?? ["security.finding_verdict"], ...(o.ownerRepos ? { ownerRepos: () => o.ownerRepos ?? [] } : {}) };
  // The release kernel's own wiring: the options `runKernel` builds from its environment (the launcher's address and key file, the
  // local code host under the data dir, the publish facts), instead of the literal ones.
  const keyFile = join(dir, "launcher-key");
  await Bun.write(keyFile, "k\n");
  const wired = o.kernelWiring
    ? computersOpts(
        { AIDENHQ_COMPUTER_IMAGE: "img", AIDENHQ_LAUNCHER_URL: "http://127.0.0.1:9", AIDENHQ_LAUNCHER_BOX_URL: "http://10.231.10.1:8200", AIDENHQ_LAUNCHER_KEY_FILE: keyFile },
        { vault: fileVault(join(dir, "vault")), github: githubCodeHost(() => undefined), models: { catalog: () => "cold" } as never, dataDir: dir, agentsOrgs: () => [], instanceRepo: () => "local/instance", productRepo: () => undefined },
      )
    : undefined;
  const x = (live.l = await loopWorld({
    manualBoxes: true,
    review: async (r) => (reviews.push(r.write.tool), reviewed.push(r.write.args), { decision: o.review ?? "approve", reason: "test" }),
    sandbox: wired ? { codeHost: wired.codeHost, dataDir: dir, scope: wired.scope, ...(wired.publish ? { publish: wired.publish } : {}) } : { codeHost, dataDir: dir, scope, publish, ...(o.facts ? { facts: o.facts } : {}) },
  }));
  return { x, dir, work, base, remotes, reviews, reviewed, unlisted, codeHost, scope, publish, cache: gitCache(dir, codeHost) };
}

// An Engineer granted both publishes, its run's attempt waiting on its agent box: `upload` is `aidenhq publish` in its computer
// (commits on `branch`, bundled and staged as the upload route stages them), `push` the box's calls, each answer kept by name.
export async function engineer(r: Box) {
  const a = await r.x.agent("eng");
  for (const t of ["publish", "publish_reviewed"]) await r.x.tx((x) => grant(x, a, "code", t));
  const task = await r.x.task(a, { title: "Fix local/demo" });
  const row = await until("the run waits on its box", async () => (await r.x.q("select s.id, s.work_item from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  const sbx = SandboxId.parse(row.id);
  const item = String(row.work_item);
  const owner = await r.x.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(r.x.ws), item));
  const ac = r.x.core.agentCalls;
  if (!owner.ref || !ac) throw new Error("no attempt or no agent calls");
  const caller = { ws: WorkspaceId.parse(r.x.ws), sandbox: sbx, gen: 1, kind: "session" as const, ref: owner.ref, item, untrusted: false, envelope: null };
  const number = z.coerce.number().parse((await r.x.q("select number from core.tasks where id = $1", [task]))[0].number);
  const heads = new Map<string, string>();
  const upload = async (u: { repo?: string; branch: string; files?: Record<string, string>; raw?: { dir: string; name: Buffer; text: string }[]; from?: string; merge?: string; message?: string }) => {
    await git(r.work, "checkout", "-q", "-B", u.branch, u.from ?? r.base);
    if (u.merge) await git(r.work, "merge", "-q", "--no-edit", u.merge);
    for (const [f, text] of Object.entries(u.files ?? { VERSION: `${u.branch}\n` })) {
      await mkdir(dirname(join(r.work, f)), { recursive: true });
      await Bun.write(join(r.work, f), text);
      await git(r.work, "add", "-A");
      await git(r.work, "commit", "-q", "-m", u.message ?? `${u.branch} ${f}`);
    }
    for (const f of u.raw ?? []) {
      await mkdir(join(r.work, f.dir), { recursive: true });
      writeFileSync(Buffer.concat([Buffer.from(`${join(r.work, f.dir)}/`), f.name]), f.text);
      await git(r.work, "add", "-A");
      await git(r.work, "commit", "-q", "-m", `${u.branch} raw path`);
    }
    const head = await git(r.work, "rev-parse", "HEAD");
    await git(r.work, "update-ref", `refs/aidenhq/publish/${head}`, head);
    const file = join(r.dir, `${head}.bundle`);
    await git(r.work, "bundle", "create", "-q", file, `refs/aidenhq/publish/${head}`, `^${r.base}`);
    const repo = u.repo ?? "local/demo";
    await r.cache.fetch(repo);
    expect(await r.cache.stage(repo, file, stagedRef(sbx, u.branch))).toBe(head);
    heads.set(`${repo} ${u.branch}`, head);
    return head;
  };
  const got = new Map<string, { text: string; isError: boolean }>();
  const push = async (...cs: { name: string; tool?: string; branch: string; repo?: string }[]) => {
    for (const c of cs) {
      const repo = c.repo ?? "local/demo";
      got.set(c.name, await ac.call(caller, `code__${c.tool ?? "publish"}`, { repo, branch: c.branch, head: heads.get(`${repo} ${c.branch}`) ?? "0".repeat(40) }));
    }
  };
  return { agent: a, task, number, sbx, upload, push, got };
}
export const said = (o: { text: string; isError: boolean } | undefined) => (o && !o.isError ? "ok" : /^error: ([^:\n]+):/.exec(o?.text ?? "")?.[1]);
export const pushed = (x: World) => x.q("select body from events.log where kind = 'code.pushed'");
export const refused = (x: World) => x.events("code.publish_refused");

export const tip = async (r: { remotes: string }, branch: string, repo = "demo") => {
  const p = Bun.spawn(["git", "--git-dir", join(r.remotes, `${repo}.git`), "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { stdout: "pipe" });
  const out = (await new Response(p.stdout).text()).trim();
  return (await p.exited) === 0 ? out : null;
};
export const executor = (r: Box) => codePush({ store: r.x.core.store, git: r.cache, codeHost: r.codeHost, facts: openPrFacts(r.codeHost), scope: { ...r.scope, ...r.publish } }).executor;
