import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TreeEntry } from "../kinds/index.ts";
import { repoParts, type CodeHost } from "./codehost.ts";

// The kernel's bare cache of each repo a session uses (`<dir>/git/<owner>/<repo>.git`), fetched with a read token
// handed to git through GIT_ASKPASS from the environment, never on argv or in a log. Boxes get bundles made from it.
export type GitCache = {
  // `want`: a commit the session is pinned to that no branch may hold (a PR's head), fetched by its sha if missing.
  fetch(repo: string, want?: string): Promise<{ head: string; defaultBranch: string }>;
  // A bundle file of `refs` (full ref names that exist in the cache, plus `HEAD`), and `extra` commits reachable under
  // their own refs; without the objects `have` already holds. The caller removes the file once sent.
  bundle(repo: string, refs: string[], o?: { have?: string; extra?: string[] }): Promise<{ file: string; done(): void }>;
  has(repo: string, ref: string): Promise<boolean>;
  // The commit a ref names, or undefined.
  resolve(repo: string, ref: string): Promise<string | undefined>;
  // Whether a commit is on one of the repo's own branches: a commit fetched only by its sha (a fork's PR head) is not.
  reachable(repo: string, sha: string): Promise<boolean>;
  readFile(repo: string, sha: string, path: string): Promise<Buffer | undefined>;
  // Every entry under the folder `dir` at `sha` (fetched first if the cache lacks it), with its path inside `dir`, its
  // git mode, and its size and bytes when it is a regular file; undefined when the commit has no such folder. Past
  // `maxBytes` of files in all, no bytes are read.
  tree(repo: string, sha: string, dir: string, maxBytes: number): Promise<TreeEntry[] | undefined>;
  // A tar of the tree at `sha` under `prefix` (no `.git`), fetched by its sha if missing. Symbolic links are left out: a box
  // context carries regular files only, and a link is never followed. The caller removes the file once used.
  archive(repo: string, sha: string, prefix: string): Promise<{ file: string; done(): void }>;
};

export const SHA = /^[0-9a-f]{40}$/;
const GIT_MS = 10 * 60_000;
const ASKPASS = `#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) printf '%s\\n' "$AIDENHQ_GIT_TOKEN" ;; esac\n`;

export function gitCache(dir: string, codeHost: CodeHost): GitCache {
  const root = join(dir, "git");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const askpass = join(root, ".askpass");
  writeFileSync(askpass, ASKPASS, { mode: 0o700 });
  const tmp = join(root, ".tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  // One fetch per repo at a time; bundles of the same repo wait for it.
  const locks = new Map<string, Promise<unknown>>();
  const serial = <T>(repo: string, f: () => Promise<T>): Promise<T> => {
    const prev = locks.get(repo) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(f);
    locks.set(repo, next);
    return next;
  };
  const pathOf = (repo: string) => {
    const [owner, name] = repoParts(repo);
    return join(root, owner, `${name}.git`);
  };
  const env = (token = "") => ({
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: askpass,
    AIDENHQ_GIT_TOKEN: token,
  });
  const git = async (repo: string, args: string[], token?: string): Promise<{ code: number; out: Buffer; err: string }> => {
    // A transfer with no progress for two minutes aborts itself, and git is killed at the deadline; a helper still holding a pipe
    // after that is not waited for, so one stall never holds the repo's queue.
    const p = Bun.spawn(["git", "--git-dir", pathOf(repo), "-c", "credential.helper=", "-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=120", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: env(token),
      timeout: GIT_MS,
      killSignal: "SIGKILL",
    });
    const readers = [p.stdout.getReader(), p.stderr.getReader()];
    const drain = async (r: ReadableStreamDefaultReader<Uint8Array>) => {
      const parts: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await r.read();
        if (done) return Buffer.concat(parts);
        parts.push(value);
      }
    };
    const both = Promise.all(readers.map(drain));
    const code = await p.exited;
    const drained = await Promise.race([both, Bun.sleep(5_000).then(() => undefined)]);
    if (!drained) {
      for (const r of readers) void r.cancel().catch(() => undefined);
      return { code: code === 0 ? -1 : code, out: Buffer.alloc(0), err: "git's output did not end after it exited" };
    }
    return { code, out: drained[0] ?? Buffer.alloc(0), err: (drained[1] ?? Buffer.alloc(0)).toString("utf8") };
  };
  const ok = async (repo: string, args: string[], token?: string): Promise<string> => {
    const r = await git(repo, args, token);
    // git's own words, with any token it might echo removed.
    if (r.code !== 0) throw new Error(`git ${args[0]} on ${repo} failed: ${(token ? r.err.replaceAll(token, "***") : r.err).trim().slice(0, 300)}`);
    return r.out.toString("utf8").trim();
  };
  const has = async (repo: string, rev: string) => (await git(repo, ["rev-parse", "--verify", "-q", `${rev}^{commit}`])).code === 0;

  const fetchRepo = (repo: string, want?: string) =>
    serial(repo, async () => {
      mkdirSync(pathOf(repo), { recursive: true, mode: 0o700 });
      await ok(repo, ["init", "-q", "--bare"]);
      const defaultBranch = await codeHost.defaultBranch(repo);
      if (defaultBranch.startsWith("-") || (await git(repo, ["check-ref-format", `refs/heads/${defaultBranch}`])).code !== 0) throw new Error(`${repo}'s default branch has a name git refuses`);
      const { token } = await codeHost.token(repo, "read");
      await ok(repo, ["fetch", "-q", "--prune", "--no-tags", "--", codeHost.remote(repo), "+refs/heads/*:refs/heads/*"], token);
      if (want && SHA.test(want) && !(await has(repo, want))) await git(repo, ["fetch", "-q", "--no-tags", "--", codeHost.remote(repo), want], token);
      await ok(repo, ["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`]);
      return { head: await ok(repo, ["rev-parse", "HEAD"]), defaultBranch };
    });

  return {
    fetch: fetchRepo,
    has: (repo, ref) => has(repo, ref),
    async resolve(repo, ref) {
      const r = await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
      const sha = r.out.toString("utf8").trim();
      return r.code === 0 && SHA.test(sha) ? sha : undefined;
    },
    async reachable(repo, sha) {
      if (!SHA.test(sha)) return false;
      const r = await git(repo, ["for-each-ref", "--count=1", "--contains", sha, "--format=%(refname)", "refs/heads/"]);
      return r.code === 0 && r.out.toString("utf8").trim() !== "";
    },
    bundle: (repo, refs, o = {}) =>
      serial(repo, async () => {
        const extra = (o.extra ?? []).filter((s) => SHA.test(s));
        // A commit that is not on any bundled ref travels under its own ref, so the box can check it out.
        for (const s of extra) await ok(repo, ["update-ref", `refs/aidenhq/base/${s}`, s]);
        const all = [...refs, ...extra.map((s) => `refs/aidenhq/base/${s}`)];
        let exclude: string[] = [];
        if (o.have && SHA.test(o.have) && (await has(repo, o.have))) {
          // git leaves out a ref with nothing new past the exclusion, so an exclusion is used only when every ref keeps a
          // commit: first the box's commit, then its parents (a ref at the box's tip travels again), else the whole history.
          const parents = (await ok(repo, ["rev-list", "--parents", "-n", "1", o.have])).split(" ").slice(1);
          for (const ex of [[`^${o.have}`], parents.map((p) => `^${p}`)]) {
            if (!ex.length) continue;
            let keeps = true;
            for (const r of all) {
              if (!keeps || Number(await ok(repo, ["rev-list", "--count", r, ...ex])) > 0) continue;
              // An extra commit the box already holds needs no ref of its own.
              keeps = !refs.includes(r) && (await git(repo, ["merge-base", "--is-ancestor", r, o.have])).code === 0;
            }
            if (keeps) {
              exclude = ex;
              break;
            }
          }
        }
        const d = mkdtempSync(join(tmp, "b-"));
        const file = join(d, "repo.bundle");
        await ok(repo, ["bundle", "create", "-q", file, ...all, ...exclude]);
        return { file, done: () => rmSync(d, { recursive: true, force: true }) };
      }),
    async tree(repo, sha, dir, maxBytes) {
      if (!SHA.test(sha) || dir.startsWith("-") || dir.startsWith("/") || dir.split("/").includes("..")) return undefined;
      if (!(await has(repo, sha))) await fetchRepo(repo, sha);
      const prefix = `${dir.replace(/\/+$/, "")}/`;
      const listed = await git(repo, ["--literal-pathspecs", "ls-tree", "-r", "-l", "-z", "--full-tree", sha, "--", prefix]);
      if (listed.code !== 0) throw new Error(`git ls-tree on ${repo} failed: ${listed.err.trim().slice(0, 300)}`);
      const lines = listed.out.toString("utf8").split("\0").filter(Boolean);
      if (!lines.length) return undefined;
      const listedEntries = lines.map((line) => {
        const tab = line.indexOf("\t");
        const [mode = "", type = "", oid = "", size = ""] = line.slice(0, tab).split(/ +/);
        return { path: line.slice(tab + 1).slice(prefix.length), mode, oid, file: type === "blob" && (mode === "100644" || mode === "100755"), size: Number(size) };
      });
      const total = listedEntries.reduce((n, e) => n + (e.file ? e.size : 0), 0);
      const out: TreeEntry[] = [];
      for (const e of listedEntries) {
        if (!e.file) out.push({ path: e.path, mode: e.mode });
        else if (total > maxBytes) out.push({ path: e.path, mode: e.mode, size: e.size });
        else {
          const blob = await git(repo, ["cat-file", "blob", e.oid]);
          if (blob.code !== 0) throw new Error(`git cat-file on ${repo} failed: ${blob.err.trim().slice(0, 300)}`);
          out.push({ path: e.path, mode: e.mode, size: e.size, bytes: blob.out });
        }
      }
      return out;
    },
    archive: async (repo, sha, prefix) => {
      if (!SHA.test(sha)) throw new Error(`${sha} is not a full commit sha`);
      if (!(await has(repo, sha))) await fetchRepo(repo, sha);
      // The commit's own bytes: the repo's `.gitattributes` may not drop a file from the archive or rewrite one (info/attributes
      // outranks every in-tree attribute).
      mkdirSync(join(pathOf(repo), "info"), { recursive: true });
      writeFileSync(join(pathOf(repo), "info", "attributes"), "* -export-ignore -export-subst -ident -text -eol -filter -working-tree-encoding\n");
      const tree = await git(repo, ["ls-tree", "-r", "-z", "--full-tree", sha]);
      if (tree.code !== 0) throw new Error(`git ls-tree on ${repo} failed: ${tree.err.trim().slice(0, 300)}`);
      const links = tree.out
        .toString("utf8")
        .split("\0")
        .flatMap((e) => (e.startsWith("120000 ") ? [e.slice(e.indexOf("\t") + 1)] : []));
      const d = mkdtempSync(join(tmp, "a-"));
      const file = join(d, "tree.tar");
      try {
        await ok(repo, ["archive", "--format=tar", `--prefix=${prefix}`, "-o", file, sha, "--", ".", ...links.map((l) => `:(top,literal,exclude)${l}`)]);
      } catch (e) {
        rmSync(d, { recursive: true, force: true });
        throw e;
      }
      return { file, done: () => rmSync(d, { recursive: true, force: true }) };
    },
    async readFile(repo, sha, path) {
      if (!SHA.test(sha) || path.startsWith("-")) return undefined;
      const r = await git(repo, ["cat-file", "blob", `${sha}:${path}`]);
      return r.code === 0 ? r.out : undefined;
    },
  };
}
