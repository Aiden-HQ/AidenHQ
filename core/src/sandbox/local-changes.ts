import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { repoParts } from "./codehost.ts";

// Change requests on the bare repos of org `local` (ported from legacy `modules/codehost-local/src/host.ts`): a change is git
// refs in its repo (`refs/changes/<n>/{head,base,opened,meta,merged,closed}`), never a table. Only the kernel runs git here,
// with hooks, fsmonitor and ext transports off and no global or system config; repo code never runs. A merge squashes the
// change onto the default branch by compare-and-swap, under the repo's lock, and only once its caller's `verify` accepts
// the head it lands.

const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "-c", "protocol.ext.allow=never", "-c", "safe.bareRepository=explicit"];
const IDENTITY = { GIT_AUTHOR_NAME: "AidenHQ", GIT_AUTHOR_EMAIL: "agent@aidenhq.invalid", GIT_COMMITTER_NAME: "AidenHQ", GIT_COMMITTER_EMAIL: "agent@aidenhq.invalid" };
const ZERO = "0".repeat(40);
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*\.lock$)[\w./-]{1,200}$/;

export type LocalChange = { number: number; head: string; base: string; state: "open" | "merged" | "closed"; branch: string; title: string };
export type LocalChanges = {
  create(repo: string): Promise<{ created: boolean }>;
  // The open change of `branch` moves to the branch's tip; else a new change opens from it.
  open(repo: string, branch: string, text: { title?: string; body?: string }, task: string | null): Promise<LocalChange & { opened: boolean }>;
  read(repo: string, n: number): Promise<LocalChange>;
  // The branch's tip, or undefined when the repo has no such branch.
  tip(repo: string, branch: string): Promise<string | undefined>;
  // Closes the open change `n` (its head ref stays; a branch pushed again opens a new change). Throws when it is not open.
  close(repo: string, n: number): Promise<LocalChange>;
  // Lands change `n` at exactly `head` once `verify(head)` (called under the lock) answers no reason; else throws the reason.
  // Answers the squashed commit, the default branch it landed on and that branch's tip before.
  land(repo: string, n: number, head: string, verify: (head: string) => Promise<string | undefined>): Promise<{ sha: string; branch: string; before: string }>;
};

export class LocalRefused extends Error {}

const GIT_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" };
// One git command on the bare repo `gitDir`: its trimmed output and exit code, or a thrown error unless the code is in `ok`.
async function gitRun(gitDir: string, args: string[], input: string | undefined, env: Record<string, string>, ok: number[]): Promise<{ out: string; code: number }> {
  const p = Bun.spawn(["git", ...SAFE, "--git-dir", gitDir, ...args], { stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe", env: { ...GIT_ENV, ...env } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0 && !ok.includes(code)) throw new Error(`git ${args[0] ?? ""} failed: ${err.trim().slice(0, 300)}`);
  return { out: out.trim(), code };
}

export function localChanges(dir: string): LocalChanges {
  const bare = (repo: string) => {
    const [owner, name] = repoParts(repo);
    if (owner !== "local") throw new LocalRefused(`${repo} is not a repository on this server`);
    return join(dir, `${name}.git`);
  };
  const run = (repo: string, args: string[], o: { input?: string; env?: Record<string, string>; ok?: number[] } = {}) => gitRun(bare(repo), args, o.input, o.env ?? {}, o.ok ?? []);
  const g = async (repo: string, args: string[], o: { input?: string; env?: Record<string, string> } = {}) => (await run(repo, args, o)).out;
  const rev = async (repo: string, ref: string) => (await run(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { ok: [1] })).out;
  const exists = (repo: string) => existsSync(join(bare(repo), "HEAD"));
  const defaultBranch = async (repo: string) => (await g(repo, ["symbolic-ref", "HEAD"])).replace(/^refs\/heads\//, "");
  const refs = (repo: string, lines: string[]) => g(repo, ["update-ref", "--stdin"], { input: `start\n${lines.join("\n")}\nprepare\ncommit\n` });
  const numbers = async (repo: string) =>
    [...new Set((await g(repo, ["for-each-ref", "--format=%(refname)", "refs/changes/"])).split("\n").map((r) => Number(/^refs\/changes\/(\d+)\//.exec(r)?.[1])).filter((n) => n > 0))].sort((a, b) => a - b);
  const meta = async (repo: string, n: number): Promise<Record<string, unknown>> => {
    const r = await run(repo, ["cat-file", "blob", `refs/changes/${n}/meta`], { ok: [128] });
    try {
      const j: unknown = JSON.parse(r.out || "{}");
      return typeof j === "object" && j !== null && !Array.isArray(j) ? Object.fromEntries(Object.entries(j)) : {};
    } catch {
      return {};
    }
  };
  // One write at a time per repo, so two merges or opens never race the refs.
  const locks = new Map<string, Promise<unknown>>();
  const locked = <T>(repo: string, fn: () => Promise<T>): Promise<T> => {
    const k = repo.toLowerCase();
    const next = (locks.get(k) ?? Promise.resolve()).then(fn, fn);
    locks.set(k, next.catch(() => undefined));
    return next;
  };
  const need = (repo: string) => {
    if (!exists(repo)) throw new LocalRefused(`${repo} isn't on this server: create it first`);
  };

  async function read(repo: string, n: number): Promise<LocalChange> {
    need(repo);
    const head = await rev(repo, `refs/changes/${n}/head`);
    if (!head) throw new LocalRefused(`${repo} has no change ${n}`);
    const merged = await rev(repo, `refs/changes/${n}/merged`);
    const closed = merged ? "" : await rev(repo, `refs/changes/${n}/closed`);
    const main = await rev(repo, `refs/heads/${await defaultBranch(repo)}`);
    const base = main ? (await run(repo, ["merge-base", main, head], { ok: [1] })).out : "";
    const m = await meta(repo, n);
    return { number: n, head, base, state: merged ? "merged" : closed ? "closed" : "open", branch: String(m.branch ?? ""), title: String(m.title ?? "") };
  }

  return {
    async create(repo) {
      return locked(repo, async () => {
        if (exists(repo)) return { created: false };
        mkdirSync(dir, { recursive: true });
        // Made whole in a scratch folder and renamed into place, so a repo half made is never taken for one that exists.
        const work = mkdtempSync(join(dir, ".new-"));
        try {
          const at = async (args: string[], input?: string, env: Record<string, string> = {}) => (await gitRun(work, args, input, env, [])).out;
          await at(["init", "--quiet", "--bare", "-b", "main", work]);
          const readme = await at(["hash-object", "-w", "--stdin"], `# ${repoParts(repo)[1]}\n`);
          const tree = await at(["mktree"], `100644 blob ${readme}\tREADME.md\n`);
          await at(["update-ref", "refs/heads/main", await at(["commit-tree", tree, "-m", "Initial commit"], undefined, IDENTITY), ZERO]);
          renameSync(work, bare(repo));
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
        return { created: true };
      });
    },
    open(repo, branch, text, task) {
      return locked(repo, async () => {
        need(repo);
        if (!BRANCH.test(branch)) throw new LocalRefused(`${branch} is not a branch name`);
        const into = await defaultBranch(repo);
        if (branch === into) throw new LocalRefused(`a change merges into ${into}: open it from another branch`);
        const head = await rev(repo, `refs/heads/${branch}`);
        if (!head) throw new LocalRefused(`${repo} has no branch ${branch}: push it first`);
        const tip = await rev(repo, `refs/heads/${into}`);
        const named = { ...(text.title?.trim() ? { title: text.title.trim().slice(0, 300) } : {}), ...(text.body?.trim() ? { body: text.body.slice(0, 20_000) } : {}) };
        for (const n of (await numbers(repo)).reverse()) {
          const c = await read(repo, n);
          if (c.branch !== branch || c.state !== "open") continue;
          const lines = [`update refs/changes/${n}/head ${head}`, ...(tip ? [`update refs/changes/${n}/base ${tip}`] : [])];
          if (Object.keys(named).length) lines.push(`update refs/changes/${n}/meta ${await g(repo, ["hash-object", "-w", "--stdin"], { input: JSON.stringify({ ...(await meta(repo, n)), ...named }) })}`);
          await refs(repo, lines);
          return { ...(await read(repo, n)), opened: false };
        }
        const n = ((await numbers(repo)).at(-1) ?? 0) + 1;
        const m = await g(repo, ["hash-object", "-w", "--stdin"], { input: JSON.stringify({ title: branch, body: "", ...named, branch, base: into, task, opened_at: new Date().toISOString() }) });
        await refs(repo, [`create refs/changes/${n}/head ${head}`, ...(tip ? [`create refs/changes/${n}/base ${tip}`, `create refs/changes/${n}/opened ${tip}`] : []), `create refs/changes/${n}/meta ${m}`]);
        return { ...(await read(repo, n)), opened: true };
      });
    },
    read,
    async tip(repo, branch) {
      need(repo);
      if (!BRANCH.test(branch)) throw new LocalRefused(`${branch} is not a branch name`);
      return (await rev(repo, `refs/heads/${branch}`)) || undefined;
    },
    close(repo, n) {
      return locked(repo, async () => {
        const c = await read(repo, n);
        if (c.state !== "open") throw new LocalRefused(`change ${n} of ${repo} is ${c.state}`);
        await refs(repo, [`create refs/changes/${n}/closed ${c.head}`]);
        return { ...c, state: "closed" };
      });
    },
    land(repo, n, head, verify) {
      return locked(repo, async () => {
        const c = await read(repo, n);
        if (c.state !== "open") throw new LocalRefused(`change ${n} of ${repo} is ${c.state}`);
        if (c.head !== head) throw new LocalRefused(`change ${n} of ${repo} moved since it was asked for (head-moved): it is ${c.head.slice(0, 12)} now; ask again for its new head`);
        const why = await verify(head);
        if (why) throw new LocalRefused(`checks-not-green: ${why}`);
        const def = await defaultBranch(repo);
        const main = await rev(repo, `refs/heads/${def}`);
        if (!main || !c.base) throw new LocalRefused(`change ${n} of ${repo} shares no history with ${def}`);
        const merged = await run(repo, ["merge-tree", "--write-tree", `--merge-base=${c.base}`, main, head], { ok: [1] });
        if (merged.code === 1) throw new LocalRefused(`change ${n} of ${repo} conflicts with ${def} as it is now (conflict): merge ${def} into it and publish again`);
        const body = await g(repo, ["log", "-1", "--format=%B", head]);
        const title = c.title.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 300) || c.branch;
        const sha = await g(repo, ["commit-tree", merged.out.split("\n")[0] ?? EMPTY_TREE, "-p", main, "-m", `${title} (change ${n})\n\n${body}`], { env: IDENTITY });
        // The compare-and-swap: a default branch that moved since it was read lands nothing.
        await refs(repo, [`update refs/heads/${def} ${sha} ${main}`, `create refs/changes/${n}/merged ${sha}`]).catch(() => {
          throw new LocalRefused(`${def} of ${repo} moved while change ${n} merged (conflict): ask again`);
        });
        await run(repo, ["update-ref", "-d", `refs/heads/${c.branch}`, head], { ok: [1, 128] });
        return { sha, branch: def, before: main };
      });
    },
  };
}
